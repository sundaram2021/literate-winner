// ---------------------------------------------------------------------------
// src/weapons/Ballistics.js — spread, tracing, penetration, damage.
//
// Everything between "the trigger broke" and "the target took damage" lives
// here. WeaponSystem owns state and animation; this file owns physics contact.
//
// DESIGN NOTES WORTH THE READ
//
// * Spread is sampled with `discPoint` from mathx, which is uniform in AREA.
//   The naive `rng() * angle` samples uniformly in RADIUS, which piles ~2x the
//   density into the middle of the cone — weapons sampled that way feel
//   mysteriously accurate at the centre and players describe them as "sticky".
//
// * Shotgun patterns are NOT a random cone. A real pattern has structure: a
//   dense core and two progressively sparser rings, each pellet jittered off
//   its nominal slot. That structure is why a shotgun reads as consistent at
//   close range and unreliable at distance, and it is completely lost if you
//   just roll 9 random points.
//
// * Penetration goes through `ctx.physics.penetrate`, which returns the exact
//   thickness traversed per layer and charges energy accordingly. We emit
//   `hit:surface` for the ENTRY and, when the round exits, again for the EXIT
//   with a flipped normal — so drywall gets spall on both faces, which is one
//   of those details nobody consciously notices and everybody feels.
//
// * Damage falls off on a smoothstep between the near and far range, is scaled
//   by the hitbox multiplier and by the fraction of muzzle energy the round has
//   left, then reduced by armour. Headshots are a hitbox multiplier, not a
//   special case, so a round that punched through a wall first still headshots
//   for less — which is correct and is what makes penetration a trade.
//
// ALLOCATION: every vector, basis and payload used per shot is preallocated.
// The one deliberate exception is the `hit:actor` payload, which is allocated
// fresh — the HUD killfeed legitimately retains those for several seconds, and
// Physics.js makes the same call for the same reason. It happens at most once
// per bullet that connects, never per frame.
// ---------------------------------------------------------------------------

import * as THREE from 'three';
import { MASK } from '../world/Physics.js';
import { clamp, clamp01, lerp, smoothstep, discPoint, TAU } from '../core/mathx.js';

/* ------------------------------------------------------------------ scratch */
const _origin = new THREE.Vector3();
const _dir = new THREE.Vector3();
const _right = new THREE.Vector3();
const _up = new THREE.Vector3();
const _tmp = new THREE.Vector3();
const _disc = { x: 0, y: 0 };
const _end = new THREE.Vector3();
const _flip = new THREE.Vector3();

const HITBOX_MUL = {
  head: 3.2, neck: 2.4, torso: 1.0, chest: 1.0, body: 1.0,
  arm: 0.75, arms: 0.75, leg: 0.75, legs: 0.75, limb: 0.75, hand: 0.6, foot: 0.6,
};

/** Ring of reusable `hit:surface` payloads — VFX consumes these synchronously. */
function makeSurfaceRing(n) {
  const ring = [];
  for (let i = 0; i < n; i++) {
    ring.push({
      point: new THREE.Vector3(), normal: new THREE.Vector3(),
      material: 'concrete', surface: 'concrete',
      incoming: new THREE.Vector3(), energy: 0,
      exit: false, weapon: null, actor: null, penetrated: false,
    });
  }
  return ring;
}

export class Ballistics {
  constructor(ctx) {
    this.ctx = ctx;
    this._surfRing = makeSurfaceRing(24);
    this._surfCursor = 0;
    this._tracerCount = 0;
    // pooled projectiles for launcher-type weapons (true travel, gravity, drag)
    this.projectiles = [];
    this._projPool = [];
    for (let i = 0; i < 24; i++) this._projPool.push(this._makeProjectile());
    this.stats = { shotsFired: 0, hits: 0, headshots: 0, penetrations: 0 };
  }

  _makeProjectile() {
    return {
      active: false, pos: new THREE.Vector3(), prev: new THREE.Vector3(),
      vel: new THREE.Vector3(), gravity: 9.0, drag: 0.02, radius: 0.03,
      life: 0, maxLife: 6, damage: 0, radiusDamage: 0, blastRadius: 0,
      def: null, owner: null, mesh: null, armTime: 0,
    };
  }

  _nextSurf() {
    const s = this._surfRing[this._surfCursor];
    this._surfCursor = (this._surfCursor + 1) % this._surfRing.length;
    return s;
  }

  /* ==================================================================== spread */

  /**
   * Current cone half-angle in radians.
   *
   * Contributions, all authored per weapon in `def.spread`:
   *   base        the floor when perfectly still and hip-firing
   *   ads         multiplier at full ADS (0.14 = a seventh of the hip cone)
   *   move        added, scaled by speed01 — running ruins accuracy
   *   air         added while airborne
   *   crouch      multiplier while crouched
   *   bloom       added per consecutive shot, up to `bloomMax`
   *   max         hard ceiling so nothing ever fires backwards
   */
  spreadFor(def, state) {
    const s = (def && def.spread) || {};
    const base = s.base === undefined ? 0.016 : s.base;
    let a = base;
    a *= lerp(1, s.ads === undefined ? 0.16 : s.ads, clamp01(state.adsFactor));
    a += (s.move === undefined ? 0.030 : s.move) * clamp01(state.speed01);
    if (state.airborne) a += s.air === undefined ? 0.026 : s.air;
    if (state.crouched) a *= s.crouch === undefined ? 0.78 : s.crouch;
    if (state.sliding) a *= s.slide === undefined ? 1.8 : s.slide;
    a += clamp(state.bloom || 0, 0, s.bloomMax === undefined ? 0.055 : s.bloomMax);
    return clamp(a, 0, s.max === undefined ? 0.22 : s.max);
  }

  /**
   * Write a spread-perturbed direction into `out`.
   * `rSample` and `aSample` let the shotgun impose its own pattern structure
   * instead of sampling the disc; pass undefined for a normal round.
   */
  applySpread(dirIn, halfAngle, out, rSample, aSample) {
    out.copy(dirIn).normalize();
    if (!(halfAngle > 1e-5)) return out;
    // Any stable perpendicular basis. Choosing the axis by the smallest
    // component avoids the degenerate cross product when aiming straight up.
    if (Math.abs(out.y) < 0.9) _tmp.set(0, 1, 0); else _tmp.set(1, 0, 0);
    _right.crossVectors(_tmp, out).normalize();
    _up.crossVectors(out, _right).normalize();

    let dx, dy;
    if (rSample === undefined) {
      const rng = this.ctx.rng || Math.random;
      discPoint(rng, _disc);
      dx = _disc.x; dy = _disc.y;
    } else {
      dx = Math.cos(aSample) * rSample;
      dy = Math.sin(aSample) * rSample;
    }
    // tan() rather than the angle itself: at 12 degrees the difference is
    // already visible as the cone being narrower than authored.
    const t = Math.tan(halfAngle);
    out.addScaledVector(_right, dx * t);
    out.addScaledVector(_up, dy * t);
    return out.normalize();
  }

  /* ===================================================================== fire */

  /**
   * Fire one round (or one shotgun shell's worth of pellets).
   *
   * @param {object} def    weapon definition
   * @param {THREE.Vector3} origin  muzzle-ish origin (the EYE, so hitscan
   *        matches the crosshair; the tracer is drawn from the real muzzle)
   * @param {THREE.Vector3} dir     aim direction, normalised
   * @param {object} state  { adsFactor, speed01, crouched, airborne, sliding,
   *                          bloom, muzzle:Vector3 }
   * @returns {number} how many pellets connected with an actor
   */
  fire(def, origin, dir, state) {
    const pellets = (def && def.pellets) || 1;
    const half = this.spreadFor(def, state);
    let connected = 0;
    this.stats.shotsFired++;

    if (pellets > 1) {
      // ---- structured shotgun pattern -------------------------------------
      const rng = this.ctx.rng || Math.random;
      // slot 0 is the core; the rest sit on two rings at 45% and 88% of the cone
      for (let i = 0; i < pellets; i++) {
        let r, a;
        if (i === 0) {
          r = rng() * 0.16;
          a = rng() * TAU;
        } else {
          const inner = i <= Math.ceil((pellets - 1) * 0.45);
          const ringN = inner ? Math.ceil((pellets - 1) * 0.45) : (pellets - 1) - Math.ceil((pellets - 1) * 0.45);
          const idx = inner ? i - 1 : i - 1 - Math.ceil((pellets - 1) * 0.45);
          const nominal = inner ? 0.45 : 0.88;
          r = clamp01(nominal + (rng() * 2 - 1) * 0.17);
          a = ((idx + 0.5) / Math.max(1, ringN)) * TAU + (rng() * 2 - 1) * 0.55
            + (inner ? 0 : 0.4);
        }
        this.applySpread(dir, half, _dir, r, a);
        // Only trace the flight of a couple of pellets, otherwise a shotgun
        // blast is a laser show.
        connected += this._trace(def, origin, _dir, state, i < 2 && i % 2 === 0, 1 / pellets);
      }
    } else {
      this.applySpread(dir, half, _dir, undefined, undefined);
      this._tracerCount++;
      const everyN = (def && def.tracerEvery) || 3;
      const tracer = (this._tracerCount % everyN) === 0;
      connected += this._trace(def, origin, _dir, state, tracer, 1);
    }
    return connected;
  }

  /**
   * Trace one round through the world, applying damage and emitting events.
   * @returns 1 if it hit an actor, else 0
   */
  _trace(def, origin, dir, state, wantTracer, share) {
    const physics = this.ctx.physics;
    const events = this.ctx.events;
    const bal = (def && def.ballistics) || {};
    const maxDist = bal.maxDist === undefined ? 240 : bal.maxDist;
    const energy0 = bal.energy === undefined ? 100 : bal.energy;
    const mask = (MASK.WORLD | MASK.ACTOR | MASK.DEBRIS);

    _origin.copy(origin);
    _end.copy(_origin).addScaledVector(dir, maxDist);

    let hitActor = 0;

    if (!physics || typeof physics.penetrate !== 'function') {
      // Physics is a stub — still fire the tracer so the game is playable.
      if (wantTracer) this._tracer(def, state, _end);
      return 0;
    }

    const layers = physics.penetrate(_origin, dir, maxDist, energy0, mask);

    if (!layers || layers.length === 0) {
      if (wantTracer) this._tracer(def, state, _end);
      return 0;
    }

    // The tracer terminates at the last point the round reached.
    const last = layers[layers.length - 1];
    _end.copy(last.stopped ? last.exitPoint : last.exitPoint);
    if (wantTracer) this._tracer(def, state, _end);

    for (let i = 0; i < layers.length; i++) {
      const rec = layers[i];
      const energyFrac = clamp01(rec.energyBefore / Math.max(1e-3, energy0));

      if (rec.actor) {
        hitActor = 1;
        this._damageActor(def, rec, dir, energyFrac, share, state);
        // Flesh also gets impact events so blood VFX and audio fire.
        this._emitSurface(def, rec.point, rec.normal, dir, 'flesh', rec.energyBefore, false, rec.actor);
        if (rec.exited && !rec.stopped) {
          _flip.copy(dir).multiplyScalar(-1);
          this._emitSurface(def, rec.exitPoint, _flip, dir, 'flesh', rec.energyAfter, true, rec.actor);
        }
        continue;
      }

      this._emitSurface(def, rec.point, rec.normal, dir, rec.surface, rec.energyBefore, false, null);
      if (rec.exited && !rec.stopped) {
        this.stats.penetrations++;
        // Exit spall on the FAR side: the normal points back along travel.
        _flip.copy(dir).multiplyScalar(-1);
        this._emitSurface(def, rec.exitPoint, _flip, dir, rec.surface, rec.energyAfter, true, null);
      }
      // Push loose debris the round passes through.
      if (rec.body && rec.body.applyImpulseAt) {
        const j = (bal.impulse === undefined ? 3.2 : bal.impulse) * energyFrac * share;
        try {
          rec.body.applyImpulseAt(dir.x * j, dir.y * j, dir.z * j,
            rec.point.x, rec.point.y, rec.point.z);
          rec.body.wake && rec.body.wake();
        } catch (e) { /* body contract drift */ }
      }
    }
    void events;
    return hitActor;
  }

  /* ================================================================== damage */

  _damageActor(def, rec, dir, energyFrac, share, state) {
    const dmg = (def && def.damage) || {};
    const dist = rec.dist;
    const near = dmg.rangeNear === undefined ? 26 : dmg.rangeNear;
    const far = dmg.rangeFar === undefined ? 60 : dmg.rangeFar;
    const dMax = dmg.max === undefined ? 30 : dmg.max;
    const dMin = dmg.min === undefined ? 16 : dmg.min;

    // Distance falloff on a smoothstep — a linear ramp has a visible kink at
    // both ends that players read as a bug in the damage numbers.
    const t = smoothstep(far > near ? (dist - near) / (far - near) : (dist > near ? 1 : 0));
    let amount = lerp(dMax, dMin, t);

    const hb = rec.hitbox;
    const name = hb && hb.name ? String(hb.name).toLowerCase() : 'torso';
    let mul = HITBOX_MUL[name];
    if (mul === undefined) mul = (hb && Number.isFinite(hb.damageMul)) ? hb.damageMul : 1;
    const isHeadshot = name === 'head' || name === 'neck';
    amount *= mul;

    // Energy already spent punching through cover reduces terminal damage.
    amount *= lerp(dmg.penFloor === undefined ? 0.42 : dmg.penFloor, 1, energyFrac);
    amount *= share;

    // Armour. Read whichever field the actor exposes; fail safe to no armour.
    const actor = rec.actor;
    const armour = Number.isFinite(actor.armour) ? actor.armour
      : Number.isFinite(actor.armor) ? actor.armor : 0;
    if (armour > 0 && !isHeadshot) {
      const pierce = clamp01(dmg.armourPierce === undefined ? 0.35 : dmg.armourPierce);
      const reduce = clamp01(armour / 100) * (1 - pierce)
        * (dmg.armourScale === undefined ? 0.55 : dmg.armourScale);
      amount *= 1 - reduce;
    }

    amount = Math.max(1, amount);

    let isKill = false;
    if (typeof actor.applyDamage === 'function') {
      try {
        actor.applyDamage(amount, rec.point, dir);
      } catch (e) { /* AI contract drift — never let it stop the shot */ }
    } else if (Number.isFinite(actor.health)) {
      actor.health -= amount;
    }
    if (Number.isFinite(actor.health) && actor.health <= 0) isKill = true;
    if (actor.alive === false) isKill = true;

    this.stats.hits++;
    if (isHeadshot) this.stats.headshots++;

    // Fresh payload: killfeed entries retain this for seconds. See header.
    const payload = {
      actor,
      point: rec.point.clone(),
      normal: rec.normal.clone(),
      damage: amount,
      isHeadshot,
      isKill,
      distance: dist,
      weapon: def || null,
      hitbox: name,
      penetrated: energyFrac < 0.999,
      byPlayer: true,
    };
    this.ctx.events?.emit('hit:actor', payload);
    if (isKill) {
      this.ctx.events?.emit('actor:death', { actor, byPlayer: true, headshot: isHeadshot });
      this.ctx.events?.emit('score', {
        amount: isHeadshot ? 150 : 100,
        reason: isHeadshot ? 'headshot' : 'kill',
      });
    } else {
      this.ctx.events?.emit('actor:damaged', { actor, damage: amount, fromDir: dir });
    }
    // Ragdoll / blood are VFX's business; hand it the surface event too.
    try { this.ctx.vfx?.blood?.(rec.point, rec.normal); } catch (e) { /* stub */ }
    void state;
  }

  /* ================================================================== events */

  _emitSurface(def, point, normal, incoming, surface, energy, isExit, actor) {
    const p = this._nextSurf();
    p.point.copy(point);
    p.normal.copy(normal);
    p.incoming.copy(incoming);
    p.material = surface || 'concrete';
    p.surface = p.material;
    p.energy = energy;
    p.exit = !!isExit;
    p.penetrated = !!isExit;
    p.weapon = def || null;
    p.actor = actor || null;
    this.ctx.events?.emit('hit:surface', p);
    try { this.ctx.vfx?.impact?.(p.point, p.normal, p.material, p.energy); } catch (e) { /* stub */ }
    try {
      if (!actor) this.ctx.vfx?.decal?.(p.point, p.normal, p.material);
    } catch (e) { /* stub */ }
  }

  /**
   * Route a tracer through VFX. Only ~1 in 3 rounds get one (`tracerEvery`),
   * because every round having one reads as a laser beam rather than as
   * incandescent copper.
   */
  _tracer(def, state, to) {
    const from = (state && state.muzzle) || _origin;
    const speed = (def && def.tracerSpeed) || 340;
    try { this.ctx.vfx?.tracer?.(from, to, speed, def); } catch (e) { /* stub */ }
  }

  /* ============================================================= projectiles */

  /**
   * Spawn a true projectile — used by launcher-class weapons (and available to
   * any def with `projectile: {...}`). Gravity, quadratic drag, swept collision.
   */
  spawnProjectile(def, origin, dir, speed, opts) {
    const p = this._projPool.length ? this._projPool.pop() : this._makeProjectile();
    const o = opts || {};
    p.active = true;
    p.pos.copy(origin);
    p.prev.copy(origin);
    p.vel.copy(dir).normalize().multiplyScalar(speed);
    p.gravity = o.gravity === undefined ? 9.0 : o.gravity;
    p.drag = o.drag === undefined ? 0.02 : o.drag;
    p.radius = o.radius === undefined ? 0.03 : o.radius;
    p.life = 0;
    p.maxLife = o.maxLife === undefined ? 6 : o.maxLife;
    p.damage = o.damage === undefined ? 90 : o.damage;
    p.blastRadius = o.blastRadius === undefined ? 4.5 : o.blastRadius;
    p.armTime = o.armTime === undefined ? 0.04 : o.armTime;
    p.def = def || null;
    p.owner = o.owner || null;
    this.projectiles.push(p);
    return p;
  }

  fixedUpdate(dt) {
    const physics = this.ctx.physics;
    for (let i = this.projectiles.length - 1; i >= 0; i--) {
      const p = this.projectiles[i];
      p.life += dt;
      p.prev.copy(p.pos);
      // quadratic drag, applied as an exponential decay on speed
      const sp = p.vel.length();
      if (sp > 1e-4 && p.drag > 0) {
        const k = Math.exp(-p.drag * sp * dt);
        p.vel.multiplyScalar(k);
      }
      p.vel.y -= p.gravity * dt;
      p.pos.addScaledVector(p.vel, dt);

      let done = p.life >= p.maxLife;
      if (!done && physics && physics.raycast) {
        _tmp.copy(p.pos).sub(p.prev);
        const d = _tmp.length();
        if (d > 1e-5) {
          _dir.copy(_tmp).multiplyScalar(1 / d);
          const h = physics.raycast(p.prev, _dir, d + p.radius, MASK.WORLD | MASK.ACTOR, p.owner);
          if (h && p.life > p.armTime) {
            this._detonate(p, h.point, h.normal, h.surface, h.actor);
            done = true;
          }
        }
      }
      if (done) {
        if (p.life >= p.maxLife) this._detonate(p, p.pos, null, 'air', null);
        p.active = false;
        this.projectiles.splice(i, 1);
        if (this._projPool.length < 48) this._projPool.push(p);
      }
    }
  }

  _detonate(p, point, normal, surface, actor) {
    const physics = this.ctx.physics;
    if (p.blastRadius > 0) {
      this.ctx.events?.emit('explosion', {
        position: point.clone(), radius: p.blastRadius, damage: p.damage, source: 'projectile',
      });
      try { this.ctx.vfx?.explosion?.(point, p.blastRadius); } catch (e) { /* stub */ }
      try {
        physics?.applyExplosion?.(point, p.blastRadius, p.blastRadius * 220, p.damage,
          { source: p.owner });
      } catch (e) { /* stub */ }
    } else if (actor) {
      this._emitSurface(p.def, point, normal || _flip.set(0, 1, 0), p.vel, 'flesh', 100, false, actor);
    } else {
      this._emitSurface(p.def, point, normal || _flip.set(0, 1, 0), p.vel, surface || 'concrete', 100, false, null);
    }
  }

  reset() {
    for (const p of this.projectiles) { p.active = false; if (this._projPool.length < 48) this._projPool.push(p); }
    this.projectiles.length = 0;
    this._tracerCount = 0;
  }

  dispose() { this.reset(); }
}

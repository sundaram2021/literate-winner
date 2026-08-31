// ---------------------------------------------------------------------------
// src/ai/Actor.js — one enemy soldier: body, gun, damage model, death.
//
// The Actor is the mechanical half of an enemy. The Brain decides, the Actor
// executes: it runs the capsule against the world, turns the body, feeds the
// animation input block, fires bullets, takes damage and hands itself to the
// ragdoll when it dies.
//
// RATES
//   fixedUpdate(1/120)  accumulates and steps movement at 60 Hz near / 30 Hz far
//   animate(dt)         called once per rendered frame by AISystem, LOD-gated
//   brain.tick()        10-14 Hz, driven by AISystem
//
// ALLOCATION: every vector is owned. The only per-event allocations are the
// `hit:actor` / `actor:death` payloads, which are genuinely event-rate (and which
// HUD killfeeds legitimately retain, so pooling them would be a bug).
// ---------------------------------------------------------------------------

import * as THREE from 'three';
import { clamp, clamp01, damp, lerp, wrapAngle } from '../core/mathx.js';
import { CharacterModel } from './CharacterModel.js';
import { Brain, ST } from './Brain.js';
import { HITBOX_MUL } from './definitions.js';

const MASK_WORLD = 1;
const MASK_ACTOR = 2;
const MASK_PLAYER = 4;

const _v = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _v3 = new THREE.Vector3();
const _v4 = new THREE.Vector3();

let _nextId = 1;

export class Actor {
  constructor(ctx, ai, def) {
    this.ctx = ctx;
    this.ai = ai;
    this.def = def;
    this.id = _nextId++;
    this.rng = ai.makeStream();

    // ── body ────────────────────────────────────────────────────────────────
    this.position = new THREE.Vector3();    // FEET, per the physics convention
    this.velocity = new THREE.Vector3();
    this.yaw = 0;
    this.pitch = 0;
    this.yawRate = 0;
    this.speed = 0;
    this.height = def.height;
    this.radius = def.radius;
    this.eyeHeight = def.eyeHeight;
    this.grounded = true;
    this.crouched = false;
    this.crouch01 = 0;

    // ── health ──────────────────────────────────────────────────────────────
    this.maxHealth = def.health;
    this.health = def.health;
    this.armour = def.armour;
    this.alive = true;
    this.removed = false;
    this.hitboxesDisabled = false;
    this.ragdoll = null;
    this.deathTime = 0;
    this.killedByPlayer = false;

    // ── gun state (the brain owns ammo / bursts) ────────────────────────────
    this.reloadProgress = -1;
    this.throwProgress = -1;
    this.vaultProgress = -1;
    this.laserActive = false;
    this.lastFireTime = -99;
    this.meleeCooldown = 0;

    // ── model ───────────────────────────────────────────────────────────────
    this.model = new CharacterModel(ctx, def);
    this.model.attach(ai.root);

    // ── brain ───────────────────────────────────────────────────────────────
    this.squad = null;
    this.brain = new Brain(this);

    // ── movement scratch ────────────────────────────────────────────────────
    this._moveAccum = 0;
    this._moveStep = 1 / 60;
    this._desired = new THREE.Vector3();
    this._prevPos = new THREE.Vector3();
    this._animDist = 0;         // metres travelled since the last animate()
    this._groundL = 0;
    this._groundR = 0;
    this._groundScan = 0;
    this.lodLevel = 0;
    this.distToCamera = 0;

    // ── hitboxes ────────────────────────────────────────────────────────────
    // Declared explicitly and tracked to BONES, so a headshot means the bullet
    // actually passed through the helmet the player was looking at — not through
    // a capsule floating where the head would be if the soldier were standing
    // upright. Physics would auto-register a 3-capsule fallback; we do better.
    const rig = this.model.rig;
    const bn = rig.byName;
    const bulk = def.model.bulk === undefined ? 1 : def.model.bulk;
    const s = def.scale;
    this.hitboxes = [
      { name: 'head', kind: 'capsule', radius: 0.115 * s, height: 0.24 * s,
        offset: { x: 0, y: -0.02 * s, z: 0 }, object3D: bn.head, damageMul: HITBOX_MUL.head },
      { name: 'neck', kind: 'capsule', radius: 0.075 * s, height: 0.10 * s,
        offset: { x: 0, y: 0, z: 0 }, object3D: bn.neck, damageMul: HITBOX_MUL.neck },
      { name: 'chest', kind: 'capsule', radius: 0.185 * bulk * s, height: 0.20 * s,
        offset: { x: 0, y: 0, z: 0 }, object3D: bn.spine2, damageMul: HITBOX_MUL.chest },
      { name: 'stomach', kind: 'capsule', radius: 0.165 * bulk * s, height: 0.14 * s,
        offset: { x: 0, y: 0, z: 0 }, object3D: bn.spine1, damageMul: HITBOX_MUL.stomach },
      { name: 'pelvis', kind: 'capsule', radius: 0.155 * bulk * s, height: 0.12 * s,
        offset: { x: 0, y: -0.06 * s, z: 0 }, object3D: bn.pelvis, damageMul: HITBOX_MUL.pelvis },
      { name: 'armL', kind: 'capsule', radius: 0.072 * s, height: 0.30 * s,
        offset: { x: 0, y: -0.30 * s, z: 0 }, object3D: bn.upperArmL, damageMul: HITBOX_MUL.armL },
      { name: 'armR', kind: 'capsule', radius: 0.072 * s, height: 0.30 * s,
        offset: { x: 0, y: -0.30 * s, z: 0 }, object3D: bn.upperArmR, damageMul: HITBOX_MUL.armR },
      { name: 'legL', kind: 'capsule', radius: 0.098 * bulk * s, height: 0.46 * s,
        offset: { x: 0, y: -0.46 * s, z: 0 }, object3D: bn.thighL, damageMul: HITBOX_MUL.legL },
      { name: 'legR', kind: 'capsule', radius: 0.098 * bulk * s, height: 0.46 * s,
        offset: { x: 0, y: -0.46 * s, z: 0 }, object3D: bn.thighR, damageMul: HITBOX_MUL.legR },
      { name: 'shinL', kind: 'capsule', radius: 0.082 * bulk * s, height: 0.42 * s,
        offset: { x: 0, y: -0.42 * s, z: 0 }, object3D: bn.shinL, damageMul: HITBOX_MUL.legL },
      { name: 'shinR', kind: 'capsule', radius: 0.082 * bulk * s, height: 0.42 * s,
        offset: { x: 0, y: -0.42 * s, z: 0 }, object3D: bn.shinR, damageMul: HITBOX_MUL.legR },
    ];
    this._hbHandles = null;
    void rig;
  }

  /** Place and activate. */
  spawn(pos, yaw) {
    this.position.copy(pos);
    this.velocity.set(0, 0, 0);
    this.yaw = yaw || 0;
    this.health = this.maxHealth;
    this.alive = true;
    this.removed = false;
    this.hitboxesDisabled = false;
    this.model.group.visible = true;
    this.model.setTransform(this.position, this.yaw);
    this._prevPos.copy(this.position);
    this.brain.lastPos.copy(this.position);
    this.registerHitboxes();
    return this;
  }

  /**
   * Register the bone-tracked hitboxes with physics immediately. Physics would
   * otherwise pick them up on its 8 Hz auto-scan, which leaves a soldier
   * un-shootable for up to 125 ms after spawning — long enough to notice.
   */
  registerHitboxes() {
    const ph = this.ctx.physics;
    if (!ph || !ph.addActorCollider || this._hbHandles) return;
    this._hbHandles = [];
    for (let i = 0; i < this.hitboxes.length; i++) {
      const d = this.hitboxes[i];
      this._hbHandles.push(ph.addActorCollider(this, {
        name: d.name, kind: d.kind, radius: d.radius, height: d.height,
        offset: d.offset, object3D: d.object3D, damageMul: d.damageMul,
        mask: MASK_ACTOR, surface: 'flesh',
      }));
    }
  }

  removeHitboxes() {
    const ph = this.ctx.physics;
    if (ph && ph.removeActor) ph.removeActor(this);
    this._hbHandles = null;
  }

  // ══════════════════════════════════════════════════════════════════════════
  // MOVEMENT — fixed rate, LOD-strided
  // ══════════════════════════════════════════════════════════════════════════
  fixedUpdate(dt) {
    if (!this.alive) { this.deathTime += dt; return; }
    if (this.meleeCooldown > 0) this.meleeCooldown -= dt;
    this._moveAccum += dt;
    const step = this._moveStep;
    if (this._moveAccum < step) return;
    const sdt = this._moveAccum;
    this._moveAccum = 0;
    this._step(sdt);
  }

  _step(dt) {
    const it = this.brain.intent;
    const def = this.def;

    // ── desired horizontal velocity ────────────────────────────────────────
    let wantX = 0, wantZ = 0;
    if (it.hasMove && it.moveSpeed > 0.01) {
      let dx = it.moveTo.x - this.position.x;
      let dz = it.moveTo.z - this.position.z;
      const d = Math.hypot(dx, dz);
      if (d > 0.04) {
        dx /= d; dz /= d;
        const crouchNow = it.crouch;
        const base = crouchNow ? def.speedCrouch
          : lerp(def.speedWalk, def.speedRun, clamp01(it.moveSpeed));
        const spd = base * clamp(it.moveSpeed * 1.35, 0.25, 1);
        wantX = dx * spd; wantZ = dz * spd;
      }
    }

    // accelerate toward it (never snap: instant velocity changes read as robotic)
    const acc = def.accel * dt;
    const vx = this.velocity.x, vz = this.velocity.z;
    let nx = vx + clamp(wantX - vx, -acc, acc);
    let nz = vz + clamp(wantZ - vz, -acc, acc);
    if (wantX === 0 && wantZ === 0) {
      const f = Math.max(0, 1 - dt * 12);
      nx *= f; nz *= f;
      if (Math.abs(nx) < 0.02) nx = 0;
      if (Math.abs(nz) < 0.02) nz = 0;
    }
    this.velocity.x = nx;
    this.velocity.z = nz;
    this.velocity.y += -22 * dt;
    if (this.velocity.y < -55) this.velocity.y = -55;

    // ── capsule against the world ──────────────────────────────────────────
    const ph = this.ctx.physics;
    this.crouch01 = damp(this.crouch01, it.crouch ? 1 : 0, 8, dt);
    const capH = lerp(this.height, this.height * 0.66, this.crouch01);
    if (ph && ph.moveCapsule) {
      const r = ph.moveCapsule(this.position, this.velocity, this.radius, capH, dt, {
        stepOffset: 0.42, snap: 0.3, mask: MASK_WORLD,
      });
      this.grounded = r.grounded;
      if (r.grounded && this.velocity.y < 0) this.velocity.y = 0;
      this.hitWall = r.hitWall;
    } else {
      this.position.x += this.velocity.x * dt;
      this.position.z += this.velocity.z * dt;
      this.grounded = true;
      this.velocity.y = 0;
    }
    this.speed = Math.hypot(this.velocity.x, this.velocity.z);

    // ── body yaw ───────────────────────────────────────────────────────────
    let wantYaw = this.yaw;
    if (it.hasFace) {
      wantYaw = Math.atan2(-it.faceDir.x, -it.faceDir.z);
    } else if (it.hasAim && this.brain.band >= 1) {
      // engaged: the body faces the target so the aim layer stays inside its
      // joint limits instead of pinning against them
      _v.set(it.aimAt.x - this.position.x, 0, it.aimAt.z - this.position.z);
      wantYaw = Math.atan2(-_v.x, -_v.z);
      // ...unless we are running somewhere, in which case blend toward travel
      if (this.speed > def.speedWalk * 1.15) {
        const travel = Math.atan2(-this.velocity.x, -this.velocity.z);
        wantYaw += wrapAngle(travel - wantYaw) * 0.55;
      }
    } else if (this.speed > 0.25) {
      wantYaw = Math.atan2(-this.velocity.x, -this.velocity.z);
    }
    const dyaw = wrapAngle(wantYaw - this.yaw);
    const maxTurn = def.turnRate * dt;
    const applied = clamp(dyaw, -maxTurn, maxTurn);
    this.yaw = wrapAngle(this.yaw + applied);
    this.yawRate = damp(this.yawRate, applied / dt, 10, dt);

    // ── melee ──────────────────────────────────────────────────────────────
    if (it.melee && this.meleeCooldown <= 0) this._doMelee();

    // ── ground probe under each foot, cheap and low rate ───────────────────
    this._groundScan -= dt;
    if (this._groundScan <= 0) {
      this._groundScan = 0.1;
      this._probeGround();
    }
  }

  /**
   * Per-foot ground height so the legs adapt to stairs and rubble. NavGrid's
   * heightAt is an O(1) grid lookup, which is why this can run per foot at 10 Hz
   * for twenty soldiers without appearing in a profile.
   */
  _probeGround() {
    const nav = this.ctx.level && this.ctx.level.navMesh;
    if (!nav || !nav.heightAt) { this._groundL = 0; this._groundR = 0; return; }
    const c = Math.cos(this.yaw), s = Math.sin(this.yaw);
    const off = 0.10;
    // left foot is at local -X: world offset = (c*-off, 0, -s*-off) under rot.y
    let h = nav.heightAt(this.position.x - c * off, this.position.z + s * off, this.position.y);
    this._groundL = h === null ? 0 : clamp(h - this.position.y, -0.35, 0.45);
    h = nav.heightAt(this.position.x + c * off, this.position.z - s * off, this.position.y);
    this._groundR = h === null ? 0 : clamp(h - this.position.y, -0.35, 0.45);
  }

  // ══════════════════════════════════════════════════════════════════════════
  // ANIMATION FEED — once per rendered frame
  // ══════════════════════════════════════════════════════════════════════════
  animate(dt) {
    const m = this.model;
    if (!this.alive) {
      m.in.dead = true;
      if (this.ragdoll && this.ragdoll.active) {
        // the ragdoll owns the pose; it also keeps `position` under the body
        m.driveFromRagdoll(this.ragdoll);
      } else if (this.deathTime < 2.2) {
        // no ragdoll available (pool exhausted): scripted collapse instead of a
        // corpse frozen mid-stride
        m.setTransform(this.position, this.yaw);
        m.collapse(this.deathTime, this._killDirX, this.position.y);
      }
      return;
    }
    const it = this.brain.intent;
    const s = m.in;

    // distance travelled since the last animate() — this is what drives the gait
    this._animDist = this.position.distanceTo(this._prevPos);
    // ignore teleports / step-ups: a 1 m jump in one frame is not a stride
    if (this._animDist > 0.6) this._animDist = 0;
    this._prevPos.copy(this.position);

    s.speed = this.speed;
    s.moved = this._animDist;
    s.fwd = 0;
    s.side = 0;
    if (this.speed > 0.05) {
      const c = Math.cos(this.yaw), sn = Math.sin(this.yaw);
      s.fwd = -(this.velocity.x * -sn + this.velocity.z * -c);
      s.side = this.velocity.x * c - this.velocity.z * sn;
    }
    s.crouch = this.crouch01;
    s.weaponUp = it.weaponUp;
    s.yawRate = this.yawRate;
    s.reloadT = this.reloadProgress;
    s.throwT = this.throwProgress;
    s.vaultT = this.vaultProgress;
    s.peek = it.peek;
    s.cower = it.cower;
    s.firing = clamp01((this.ctx.engine ? this.ctx.engine.time : 0) - this.lastFireTime < 0.25 ? 1 : 0);
    s.groundL = this._groundL;
    s.groundR = this._groundR;
    s.hasAim = it.hasAim;
    if (it.hasAim) s.aim.copy(it.aimAt);
    s.hasLook = it.hasLook;
    if (it.hasLook) s.look.copy(it.lookAt);
    s.lod = this.lodLevel;

    m.setTransform(this.position, this.yaw);
    m.update(dt);
  }

  // ══════════════════════════════════════════════════════════════════════════
  // FIRING
  // ══════════════════════════════════════════════════════════════════════════
  /**
   * Fire one round with a cone half-angle of `spread` radians.
   * The bullet is an instant trace: AI bullets do not need travel time, but they
   * DO need to be blocked by the same geometry the player hides behind, which is
   * why this goes through physics rather than a distance check.
   */
  fireShot(spread, blind) {
    const ctx = this.ctx;
    const def = this.def;
    const w = def.weapon;
    const m = this.model;
    this.lastFireTime = ctx.engine ? ctx.engine.time : 0;

    // muzzle position from the actual posed weapon bone
    _v.copy(m.muzzle);
    _v2.copy(m.muzzleDir);
    // aim from the muzzle at the belief point, not down the weapon's own axis:
    // the weapon lags the aim slightly and we do not want that lag to be a miss
    const bp = this.brain.aimValid ? this.brain.aimPoint : null;
    if (bp) {
      _v2.set(bp.x - _v.x, bp.y - _v.y, bp.z - _v.z);
      const l = _v2.length() || 1;
      _v2.multiplyScalar(1 / l);
    }
    // scatter inside the cone (deterministic, from this actor's stream)
    const a = this.rng() * Math.PI * 2;
    const r = Math.sqrt(this.rng()) * Math.tan(spread);
    // build a basis around the aim direction
    _v3.set(0, 1, 0);
    if (Math.abs(_v2.y) > 0.95) _v3.set(1, 0, 0);
    _v4.crossVectors(_v2, _v3).normalize();
    _v3.crossVectors(_v4, _v2).normalize();
    _v2.addScaledVector(_v4, Math.cos(a) * r).addScaledVector(_v3, Math.sin(a) * r).normalize();

    const range = Math.min(w.falloffEnd * 1.4, 220);
    const ph = ctx.physics;
    let hit = null;
    if (ph && ph.raycast) {
      hit = ph.raycast(_v, _v2, range, MASK_WORLD | MASK_PLAYER, this);
    }

    // ── effects ────────────────────────────────────────────────────────────
    ctx.vfx?.muzzleFlash?.(m.rig.bones[20].matrixWorld, w);
    if (this.rng() < w.tracerChance) {
      _v4.copy(_v).addScaledVector(_v2, hit ? hit.dist : range);
      ctx.vfx?.tracer?.(_v, _v4, w.muzzleVel);
    }
    ctx.audio?.playAt?.(w.sound, _v, { volume: 1 });
    ctx.events?.emit('ai:fire', {
      actor: this, origin: _v, dir: _v2, weapon: w, spread, blind: !!blind,
    });
    // gunshots are the loudest thing in the game: everyone hears them
    this.ai.emitSound(_v, 60, 'gunshot', this);
    m.kickRecoil(w.name === 'dmr' ? 0.30 : w.name === 'lmg' ? 0.16 : 0.11,
      this.rng.chance(0.5) ? 1 : -1);

    if (!hit) return;

    if (hit.actor && hit.actor === ctx.player) {
      let dmg = w.damage;
      // range falloff
      const d = hit.dist;
      if (d > w.falloffStart) {
        const t = clamp01((d - w.falloffStart) / Math.max(1, w.falloffEnd - w.falloffStart));
        dmg *= lerp(1, w.falloffMul, t);
      }
      _v3.copy(_v2);
      ctx.player.applyDamage?.(dmg, _v3, 'ai');
      ctx.vfx?.blood?.(hit.point, hit.normal);
    } else {
      ctx.vfx?.impact?.(hit.point, hit.normal, hit.surface, 45);
      ctx.events?.emit('hit:surface', {
        point: hit.point, normal: hit.normal, material: hit.surface,
        incoming: _v2, energy: 45,
      });
      // near-miss feedback: a round cracking past the player's head should be
      // audible and should shake them, even though it did no damage
      const pl = ctx.player;
      if (pl && pl.position) {
        _v3.set(pl.position.x, pl.position.y + (pl.eyeHeight || 1.6), pl.position.z);
        const miss = this._pointLineDistance(_v3, _v, _v2, hit.dist);
        if (miss < 1.4) {
          ctx.audio?.playAt?.('bullet_whiz', _v3, { volume: 1 - miss / 1.4 });
          ctx.events?.emit('ai:nearmiss', { actor: this, distance: miss, fromDir: _v2 });
        }
      }
    }
  }

  _pointLineDistance(p, o, dir, maxT) {
    const px = p.x - o.x, py = p.y - o.y, pz = p.z - o.z;
    let t = px * dir.x + py * dir.y + pz * dir.z;
    if (t < 0) t = 0; else if (t > maxT) t = maxT;
    const cx = px - dir.x * t, cy = py - dir.y * t, cz = pz - dir.z * t;
    return Math.sqrt(cx * cx + cy * cy + cz * cz);
  }

  _doMelee() {
    const ctx = this.ctx;
    const pl = ctx.player;
    if (!pl || !pl.position) return;
    this.meleeCooldown = 1.6;
    const d = this.position.distanceTo(pl.position);
    if (d > this.def.meleeRange + 0.5) return;
    _v.set(pl.position.x - this.position.x, 0, pl.position.z - this.position.z).normalize();
    // must be roughly facing them — no back-stabs through the shoulder blades
    const fwdX = -Math.sin(this.yaw), fwdZ = -Math.cos(this.yaw);
    if (fwdX * _v.x + fwdZ * _v.z < 0.35) return;
    pl.applyDamage?.(this.def.meleeDamage, _v, 'melee');
    ctx.audio?.playAt?.('melee_hit', pl.position, {});
    ctx.events?.emit('ai:melee', { actor: this, damage: this.def.meleeDamage });
    this.model.kickRecoil(0.22, 1);
  }

  /** Ballistic grenade toss at `target`, as a real physics body. */
  throwGrenade(target) {
    const ctx = this.ctx;
    const ph = ctx.physics;
    _v.copy(this.model.gripR);
    _v.y += 0.15;
    _v2.set(target.x - _v.x, 0, target.z - _v.z);
    const horiz = _v2.length();
    const dy = (target.y + 0.4) - _v.y;
    // solve a 42-degree lob for the horizontal distance, then correct for height
    const g = 22;
    const th = 42 * Math.PI / 180;
    const tanT = Math.tan(th);
    const denom = 2 * Math.cos(th) * Math.cos(th) * (horiz * tanT - dy);
    let v0 = denom > 0.01 ? Math.sqrt((g * horiz * horiz) / denom) : Math.sqrt(g * horiz);
    if (!isFinite(v0)) v0 = 12;
    v0 = clamp(v0, 4, 26);
    if (horiz > 0.01) _v2.multiplyScalar(1 / horiz);
    _v3.set(_v2.x * Math.cos(th) * v0, Math.sin(th) * v0, _v2.z * Math.cos(th) * v0);

    ctx.events?.emit('grenade:thrown', { position: _v.clone(), velocity: _v3.clone(), byAI: true });
    if (ph && ph.acquireBody) {
      const b = ph.acquireBody();
      b.setSphere(0.048, 0.42);
      b.position.copy(_v);
      b.velocity.copy(_v3);
      b.angular.set(this.rng.range(-12, 12), this.rng.range(-8, 8), this.rng.range(-12, 12));
      b.restitution = 0.38;
      b.friction = 0.6;
      b.surface = 'metal_painted';
      b.kind = 'grenade';
      b.persistent = true;
      b.lifetime = 12;
      ph.addBody(b);
      this.ai.trackGrenade(b, 2.35, this);
    } else {
      this.ai.trackGrenade(null, 2.35, this, target);
    }
  }

  // ══════════════════════════════════════════════════════════════════════════
  // DAMAGE
  // ══════════════════════════════════════════════════════════════════════════
  /**
   * @param {number} dmg   base damage
   * @param {THREE.Vector3} point world impact point
   * @param {THREE.Vector3} dir   travel direction of the projectile
   * @param {object} [opts] { hitbox, region, byPlayer, energy, source }
   */
  applyDamage(dmg, point, dir, opts) {
    if (!this.alive) return 0;
    const ctx = this.ctx;
    const def = this.def;

    // ── which part was hit? ────────────────────────────────────────────────
    let region = opts && (opts.region || (opts.hitbox && opts.hitbox.name));
    let mul = opts && opts.hitbox && opts.hitbox.damageMul;
    if (!region) region = this._regionFromPoint(point);
    if (mul === undefined || mul === null) mul = HITBOX_MUL[region] || 1;

    const isHead = region === 'head';
    let out = dmg * mul;

    // ── armour ─────────────────────────────────────────────────────────────
    // Body armour is a big flat reduction; the head is only lightly protected,
    // so a helmet ping still hurts and a headshot still ends the argument. That
    // asymmetry is what makes "flank it or hit the head" a real decision on the
    // Heavy rather than a damage sponge.
    if (isHead) out *= (1 - def.armourHead);
    else if (region === 'chest' || region === 'stomach') out *= (1 - this.armour);
    else out *= (1 - this.armour * 0.45);

    this.health -= out;
    const kill = this.health <= 0;
    const byPlayer = !opts || opts.byPlayer !== false;
    if (byPlayer) this.killedByPlayer = true;

    // ── reactions ──────────────────────────────────────────────────────────
    const brain = this.brain;
    brain.suppress(clamp01(out / 45) + 0.35);
    // being shot from an unseen angle is how a player gets found
    if (brain.awareness < 0.95) brain.awareness = Math.min(1, brain.awareness + 0.55);
    if (!brain.hasLkp || brain.lkpAge > 0.6) {
      const pl = ctx.player;
      if (pl && pl.position) {
        brain.lkp.copy(pl.position);
        brain.lkpAge = 0;
        brain.hasLkp = true;
      } else if (dir) {
        brain.lkp.set(point.x - dir.x * 12, this.position.y, point.z - dir.z * 12);
        brain.lkpAge = 0;
        brain.hasLkp = true;
      }
    }
    if (dir && !kill) {
      this.model.kickFlinch(dir, region, clamp01(out / 30) * (isHead ? 1.0 : 0.7));
    }
    if (this.squad) this.squad.onMemberHit(this, out);

    // ── events ─────────────────────────────────────────────────────────────
    ctx.events?.emit('hit:actor', {
      actor: this,
      point: point ? point.clone() : this.position.clone(),
      normal: dir ? dir.clone().negate() : new THREE.Vector3(0, 1, 0),
      damage: out,
      region,
      isHeadshot: isHead,
      isKill: kill,
      archetype: def.id,
    });
    ctx.events?.emit('actor:damaged', {
      actor: this, damage: out, fromDir: dir || null, region, health: this.health,
    });
    ctx.vfx?.blood?.(point || this.position, dir ? _v.copy(dir).negate() : undefined);

    if (isHead) {
      // helmet ping / spark: the headshot must be unmistakable
      const hasHelmet = def.model.helmet === 'mich' || def.model.helmet === 'ballistic';
      ctx.audio?.playAt?.(hasHelmet ? 'helmet_ping' : 'headshot', point || this.position, {});
      if (hasHelmet) ctx.vfx?.impact?.(point || this.position, dir ? _v.copy(dir).negate() : undefined, 'metal', 70);
    }

    if (kill) this.die(point, dir, (opts && opts.energy) || 100, byPlayer);
    return out;
  }

  /** Fallback region classification when the caller did not pass a hitbox. */
  _regionFromPoint(point) {
    if (!point) return 'chest';
    const rel = (point.y - this.position.y) / Math.max(0.5, this.height);
    if (rel > 0.86) return 'head';
    if (rel > 0.80) return 'neck';
    if (rel > 0.62) return 'chest';
    if (rel > 0.50) return 'stomach';
    if (rel > 0.42) return 'pelvis';
    return point.x > this.position.x ? 'legR' : 'legL';
  }

  // ══════════════════════════════════════════════════════════════════════════
  // DEATH
  // ══════════════════════════════════════════════════════════════════════════
  die(point, dir, energy, byPlayer) {
    if (!this.alive) return;
    this.alive = false;
    this.health = 0;
    this.deathTime = 0;
    this.hitboxesDisabled = true;
    this.laserActive = false;
    this.brain._enter(ST.DEAD);
    this.model.in.dead = true;
    if (this.squad) this.squad.onMemberDown(this);

    const ctx = this.ctx;
    ctx.events?.emit('actor:death', {
      actor: this, byPlayer: !!byPlayer, archetype: this.def.id,
      score: this.def.score, position: this.position.clone(),
      isHeadshot: point ? this._regionFromPoint(point) === 'head' : false,
    });
    ctx.events?.emit('score', { amount: this.def.score, reason: 'kill:' + this.def.id });
    ctx.audio?.playAt?.('death_' + this.def.id, this.position, {});

    // ── ragdoll ────────────────────────────────────────────────────────────
    const ph = ctx.physics;
    _v.copy(point || this.position);
    _v2.copy(dir || _v3.set(0, 0, 1));
    // a headshot gets a snappier, harder impulse
    const head = point ? this._regionFromPoint(point) === 'head' : false;
    const e = clamp(energy * (head ? 1.9 : 1), 20, 220) * this.def.massScale;
    // which way the body should fold if we end up on the scripted collapse path
    const c = Math.cos(this.yaw), sn = Math.sin(this.yaw);
    this._killDirX = clamp(_v2.x * c - _v2.z * sn, -1, 1);
    if (this._killDirX > -0.2 && this._killDirX < 0.2) {
      this._killDirX = this.rng.chance(0.5) ? 0.45 : -0.45;
    }
    if (ph && ph.spawnRagdoll) {
      this.ragdoll = ph.spawnRagdoll(this, _v, _v2, e);
      this._hbHandles = null;      // spawnRagdoll already removed them
    }
    if (!this.ragdoll) this.removeHitboxes();
    // ── dropped weapon ─────────────────────────────────────────────────────
    this._dropWeapon();
  }

  _dropWeapon() {
    const ctx = this.ctx;
    const ph = ctx.physics;
    const m = this.model;
    if (!ph || !ph.acquireBody) return;
    let mesh = this.ai.acquirePickupMesh(m.pickupGeometry(), m.pickupMaterial());
    if (!mesh) return;
    _v.copy(m.gripR);
    mesh.position.copy(_v);
    m.rig.bones[20].getWorldQuaternion(mesh.quaternion);
    const b = ph.acquireBody();
    b.setBox(0.05, 0.09, 0.36, 3.4);
    b.position.copy(_v);
    b.quaternion.copy(mesh.quaternion);
    b.velocity.set(this.rng.range(-1.2, 1.2), this.rng.range(0.4, 1.4), this.rng.range(-1.2, 1.2));
    b.angular.set(this.rng.range(-5, 5), this.rng.range(-5, 5), this.rng.range(-5, 5));
    b.restitution = 0.22;
    b.friction = 0.72;
    b.surface = 'gun_metal';
    b.kind = 'weapon';
    b.mesh = mesh;
    b.removeMeshOnDestroy = true;
    b.lifetime = 60;
    ph.addBody(b);
    this.droppedWeapon = b;
  }

  dispose() {
    this.removed = true;
    this.removeHitboxes();
    if (this.ragdoll && this.ctx.physics && this.ctx.physics.removeRagdoll) {
      this.ctx.physics.removeRagdoll(this.ragdoll);
    }
    this.ragdoll = null;
    this.model.dispose();
  }
}

export { _nextId as _actorIdCounter };

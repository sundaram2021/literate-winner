// ---------------------------------------------------------------------------
// src/weapons/Grenade.js — cookable frag grenades on real rigid bodies.
//
// A grenade is not a hitscan and not a scripted arc: it is a genuine sphere
// handed to `ctx.physics.acquireBody()` with mass, restitution and friction, so
// it bounces off a wall, rolls down a step, comes to rest against a sandbag and
// detonates where it actually ended up. That unpredictability is the entire
// appeal of the weapon, and faking it with a parabola is immediately obvious.
//
// COOKING. Holding the grenade key starts the 3.0 s fuse BEFORE the throw. The
// fuse never restarts, so a cooked grenade detonates sooner after landing —
// and cooking too long kills you, which is the risk that makes it a decision.
// The HUD gets `grenade:cook` every frame while cooking so it can draw a timer.
//
// A grenade body is `persistent`, so the physics body cap (which recycles
// oldest-first) can never evict a live grenade in favour of a shell casing.
// ---------------------------------------------------------------------------

import * as THREE from 'three';
import { MASK } from '../world/Physics.js';
import { clamp, clamp01 } from '../core/mathx.js';
import { buildGrenade } from './models/index.js';

const _v = new THREE.Vector3();
const _v2 = new THREE.Vector3();

const FUSE = 3.0;            // seconds from pin pull to detonation
const THROW_SPEED = 17.0;    // m/s at full power
const LOB_SPEED = 7.0;       // m/s underhand
const BLAST_RADIUS = 6.2;
const BLAST_DAMAGE = 135;
const BLAST_FORCE = 1500;

export class GrenadeSystem {
  constructor(ctx) {
    this.ctx = ctx;
    this.count = 3;            // grenades in hand
    this.maxCount = 4;
    this.live = [];            // active thrown grenades
    this._pool = [];
    this.cooking = false;
    this.cookTime = 0;
    this.holdMesh = null;      // the grenade in the viewmodel's left hand
    this._matSet = null;
    this._worldGeo = null;
    this._worldMat = null;
    this._cookPayload = { time: 0, fuse: FUSE, remaining: FUSE, count: 3 };
    this._disposed = false;
    // Bound once — a grenade is rarer than a casing, but the pattern is the
    // same and a shared handler keeps the throw path allocation-free too.
    this._onBounce = (b, impulse, nx, ny, nz, surface) => {
      if (impulse < 0.35) return;
      const rec = b.userData;
      if (rec) rec.bounces++;
      try {
        this.ctx.audio?.playAt?.('grenade_bounce', b.position, {
          volume: clamp(impulse * 0.5, 0.15, 1), surface,
        });
      } catch (e) { /* audio may be a stub */ }
      void nx; void ny; void nz;
    };
  }

  /**
   * Build the shared world-side grenade mesh geometry once. Called by
   * WeaponSystem.init() with the viewmodel material set so the thrown grenade
   * is the same object the player was just holding.
   */
  init(matSet) {
    this._matSet = matSet;
    try {
      const built = buildGrenade(matSet, false);
      // Flatten to a single geometry + material so each live grenade is one
      // draw call in the world scene.
      const meshes = [];
      built.group.traverse((o) => { if (o.isMesh) meshes.push(o); });
      if (meshes.length) {
        this._worldGeo = meshes[0].geometry;
        this._worldMat = meshes[0].material;
        for (let i = 1; i < meshes.length; i++) meshes[i].geometry.dispose();
      }
      this._worldTris = this._worldGeo ? this._worldGeo.attributes.position.count / 3 : 0;
    } catch (e) {
      this._worldGeo = new THREE.IcosahedronGeometry(0.032, 1);
      this._worldMat = matSet ? matSet.metal : new THREE.MeshStandardMaterial();
    }
    return this;
  }

  /* ==================================================================== cook */

  /** Begin cooking. Returns false if out of grenades or already cooking. */
  beginCook() {
    if (this.cooking || this.count <= 0) return false;
    this.cooking = true;
    this.cookTime = 0;
    this.ctx.events?.emit('grenade:cook:start', { count: this.count, fuse: FUSE });
    try { this.ctx.audio?.play?.('grenade_pin'); } catch (e) { /* stub */ }
    return true;
  }

  /** Abort a cook without throwing (weapon switch, death). Grenade is kept. */
  cancelCook() {
    if (!this.cooking) return;
    this.cooking = false;
    this.cookTime = 0;
    this.ctx.events?.emit('grenade:cook:cancel', {});
  }

  /** 0..1 how far through the fuse the cook has gone. */
  get cook01() { return clamp01(this.cookTime / FUSE); }

  /**
   * Release. `power` 0..1 blends the underhand lob into the overhand throw.
   * @returns true if a grenade left the hand
   */
  release(origin, dir, power) {
    if (!this.cooking) return false;
    this.cooking = false;
    if (this.count <= 0) return false;
    this.count--;
    const p = clamp01(power === undefined ? 1 : power);
    const speed = LOB_SPEED + (THROW_SPEED - LOB_SPEED) * p;
    const remaining = Math.max(0.10, FUSE - this.cookTime);
    this._spawn(origin, dir, speed, remaining);
    this.cookTime = 0;
    return true;
  }

  /** Blow up in the player's hand. Called when a cook runs out the fuse. */
  _cookOut() {
    this.cooking = false;
    if (this.count > 0) this.count--;
    const pos = _v.set(0, 0, 0);
    const pl = this.ctx.player;
    if (pl && pl.position) { pos.copy(pl.position); pos.y += 1.1; }
    this.cookTime = 0;
    this._explode(pos, null);
  }

  /* =================================================================== spawn */

  _spawn(origin, dir, speed, fuseRemaining) {
    const physics = this.ctx.physics;
    if (!physics || typeof physics.acquireBody !== 'function') {
      // No physics: still detonate where it would roughly have landed, so the
      // weapon is never a dead input.
      _v.copy(origin).addScaledVector(dir, 8);
      this._explode(_v, null);
      return null;
    }
    const body = physics.acquireBody();
    body.setSphere(0.032, 0.40);
    body.position.copy(origin);
    body.velocity.copy(dir).normalize().multiplyScalar(speed);
    // Inherit the player's own momentum — throwing while sprinting should
    // genuinely throw further.
    const pv = this.ctx.player && this.ctx.player.velocity;
    if (pv) body.velocity.addScaledVector(pv, 0.55);
    const rng = this.ctx.rng || Math.random;
    body.angular.set((rng() * 2 - 1) * 16, (rng() * 2 - 1) * 16, (rng() * 2 - 1) * 16);
    body.restitution = 0.34;
    body.friction = 0.62;
    body.rollFriction = 0.16;
    body.linearDamping = 0.02;
    body.angularDamping = 0.12;
    body.surface = 'metal';
    body.kind = 'grenade';
    body.mask = MASK.DEBRIS;
    body.persistent = true;          // never evicted by casing spam
    body.collideBodies = true;
    body.lifetime = Infinity;

    // world-scene mesh, synced by PhysicsSystem.update via body.mesh
    let mesh = null;
    if (this._worldGeo && this.ctx.scene) {
      mesh = this._pool.length ? this._pool.pop() : new THREE.Mesh(this._worldGeo, this._worldMat);
      mesh.visible = true;
      mesh.castShadow = true;
      mesh.position.copy(origin);
      this.ctx.scene.add(mesh);
      body.mesh = mesh;
      body.removeMeshOnDestroy = false;
    }

    const rec = { body, mesh, fuse: fuseRemaining, exploded: false, bounces: 0 };
    body.userData = rec;
    // Impact audio on every meaningful bounce, throttled by impulse.
    body.onContact = this._onBounce;

    physics.addBody(body);
    this.live.push(rec);

    this.ctx.events?.emit('grenade:thrown', {
      position: origin.clone(), velocity: body.velocity.clone(), fuse: fuseRemaining,
    });
    try { this.ctx.audio?.play?.('grenade_throw'); } catch (e) { /* stub */ }
    return rec;
  }

  /* ================================================================== update */

  update(dt) {
    if (this.cooking) {
      this.cookTime += dt;
      const p = this._cookPayload;
      p.time = this.cookTime;
      p.remaining = Math.max(0, FUSE - this.cookTime);
      p.count = this.count;
      this.ctx.events?.emit('grenade:cook', p);
      if (this.cookTime >= FUSE) this._cookOut();
    }
  }

  fixedUpdate(dt) {
    for (let i = this.live.length - 1; i >= 0; i--) {
      const rec = this.live[i];
      rec.fuse -= dt;
      if (rec.fuse <= 0 && !rec.exploded) {
        rec.exploded = true;
        _v2.copy(rec.body.position);
        this._retire(rec);
        this.live.splice(i, 1);
        this._explode(_v2, rec.body);
      }
    }
  }

  _retire(rec) {
    const physics = this.ctx.physics;
    try { physics?.removeBody?.(rec.body); } catch (e) { /* ignore */ }
    rec.body.onContact = null;
    rec.body.userData = null;
    if (rec.mesh) {
      rec.mesh.visible = false;
      if (rec.mesh.parent) rec.mesh.parent.remove(rec.mesh);
      if (this._pool.length < 12) this._pool.push(rec.mesh);
    }
    rec.mesh = null;
  }

  _explode(position, source) {
    const pos = position.clone();
    this.ctx.events?.emit('explosion', {
      position: pos, radius: BLAST_RADIUS, damage: BLAST_DAMAGE, source: 'grenade',
    });
    try { this.ctx.vfx?.explosion?.(pos, BLAST_RADIUS); } catch (e) { /* stub */ }
    try { this.ctx.audio?.playAt?.('explosion', pos, { volume: 1 }); } catch (e) { /* stub */ }
    // applyExplosion does the LOS test per target, so a grenade round the
    // corner neither damages nor shoves anything through the wall.
    try {
      this.ctx.physics?.applyExplosion?.(pos, BLAST_RADIUS, BLAST_FORCE, BLAST_DAMAGE, {
        losMask: MASK.WORLD, upBias: 0.42, source,
      });
    } catch (e) { /* stub */ }
    // The player is an actor too, so applyExplosion already damaged them; but
    // if physics is stubbed, do it here so a self-cook still kills.
    if (!this.ctx.physics || typeof this.ctx.physics.applyExplosion !== 'function') {
      const pl = this.ctx.player;
      if (pl && pl.position && pl.applyDamage) {
        _v.copy(pl.position); _v.y += 1.0;
        const d = _v.distanceTo(pos);
        if (d < BLAST_RADIUS) {
          _v.sub(pos).normalize();
          pl.applyDamage(BLAST_DAMAGE * (1 - d / BLAST_RADIUS), _v, 'explosion');
        }
      }
    }
  }

  /** Pick up ammo. */
  addGrenades(n) {
    this.count = Math.min(this.maxCount, this.count + (n || 1));
    return this.count;
  }

  reset() {
    for (let i = this.live.length - 1; i >= 0; i--) this._retire(this.live[i]);
    this.live.length = 0;
    this.cooking = false;
    this.cookTime = 0;
  }

  dispose() {
    if (this._disposed) return;
    this._disposed = true;
    this.reset();
    for (const m of this._pool) { if (m.parent) m.parent.remove(m); }
    this._pool.length = 0;
    try { this._worldGeo?.dispose?.(); } catch (e) { /* ignore */ }
    this._worldGeo = null;
  }
}

export { FUSE as GRENADE_FUSE, BLAST_RADIUS as GRENADE_RADIUS };

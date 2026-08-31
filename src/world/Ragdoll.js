// src/world/Ragdoll.js — articulated death ragdoll.
//
// Deliberately NOT a rigid-body chain. It is a position-based-dynamics (PBD) particle
// skeleton: 15 joint particles + distance/range constraints solved Gauss-Seidel.
// PBD is unconditionally stable under stiff constraints, which is exactly what a
// ragdoll needs — it cannot explode, and joint limits are trivially expressible as
// min/max distances between particles two joints apart ("cone-twist-lite").
// Rigid transforms for the ~11 visual segments are derived from the particles.
import * as THREE from 'three';

// particle indices
export const P = {
  PELVIS: 0, CHEST: 1, HEAD: 2,
  SHL: 3, ELL: 4, HAL: 5,
  SHR: 6, ELR: 7, HAR: 8,
  HIPL: 9, KNL: 10, FTL: 11,
  HIPR: 12, KNR: 13, FTR: 14,
};
const NP = 15;

// rest pose, local space: +X right, +Y up, +Z forward. Feet on y=0, ~1.8 m tall.
const REST = new Float64Array([
   0.000, 0.980,  0.000,   // pelvis
   0.000, 1.380,  0.000,   // chest
   0.000, 1.660,  0.010,   // head
  -0.190, 1.440,  0.000,   // shoulder L
  -0.225, 1.150,  0.030,   // elbow L
  -0.245, 0.890,  0.070,   // hand L
   0.190, 1.440,  0.000,   // shoulder R
   0.225, 1.150,  0.030,   // elbow R
   0.245, 0.890,  0.070,   // hand R
  -0.105, 0.925,  0.000,   // hip L
  -0.115, 0.520,  0.015,   // knee L
  -0.115, 0.085,  0.045,   // foot L
   0.105, 0.925,  0.000,   // hip R
   0.115, 0.520,  0.015,   // knee R
   0.115, 0.085,  0.045,   // foot R
]);

const RADIUS = new Float64Array([
  0.135, 0.150, 0.110,
  0.070, 0.060, 0.055,
  0.070, 0.060, 0.055,
  0.095, 0.080, 0.072,
  0.095, 0.080, 0.072,
]);

const MASS = new Float64Array([
  13, 17, 5.2,
  2.9, 2.2, 1.4,
  2.9, 2.2, 1.4,
  8.0, 4.6, 1.9,
  8.0, 4.6, 1.9,
]);

// Rigid bone links: [a, b]. Solved to exact rest length.
const BONES = [
  [P.PELVIS, P.CHEST], [P.CHEST, P.HEAD],
  [P.CHEST, P.SHL], [P.SHL, P.ELL], [P.ELL, P.HAL],
  [P.CHEST, P.SHR], [P.SHR, P.ELR], [P.ELR, P.HAR],
  [P.PELVIS, P.HIPL], [P.HIPL, P.KNL], [P.KNL, P.FTL],
  [P.PELVIS, P.HIPR], [P.HIPR, P.KNR], [P.KNR, P.FTR],
  // trunk rigidity: makes the torso behave as one shape instead of a floppy rope
  [P.SHL, P.SHR], [P.HIPL, P.HIPR],
  [P.PELVIS, P.SHL], [P.PELVIS, P.SHR],
  [P.CHEST, P.HIPL], [P.CHEST, P.HIPR],
];

// Joint limits as [a, b, minFrac, maxFrac] of the rest distance between a and b.
// Two joints apart => limits the intervening joint's bend angle. This is the whole
// "cone-twist-lite" trick and it is what keeps limbs from folding through themselves.
const LIMITS = [
  [P.SHL, P.HAL, 0.40, 0.99],   // elbow L
  [P.SHR, P.HAR, 0.40, 0.99],   // elbow R
  [P.HIPL, P.FTL, 0.42, 0.99],  // knee L
  [P.HIPR, P.FTR, 0.42, 0.99],  // knee R
  [P.PELVIS, P.HEAD, 0.74, 1.01],   // neck flex
  [P.HEAD, P.SHL, 0.62, 1.16],      // neck lateral
  [P.HEAD, P.SHR, 0.62, 1.16],
  [P.PELVIS, P.ELL, 0.52, 1.12],    // shoulder cone
  [P.PELVIS, P.ELR, 0.52, 1.12],
  [P.CHEST, P.KNL, 0.46, 1.06],     // hip cone
  [P.CHEST, P.KNR, 0.46, 1.06],
  [P.CHEST, P.FTL, 0.42, 1.05],
  [P.CHEST, P.FTR, 0.42, 1.05],
];

// Minimum separations so limbs do not interpenetrate (min-only constraints).
const SPREAD = [
  [P.KNL, P.KNR, 0.17], [P.FTL, P.FTR, 0.17],
  [P.HAL, P.HAR, 0.20],
  [P.HAL, P.PELVIS, 0.20], [P.HAR, P.PELVIS, 0.20],
  [P.HAL, P.KNL, 0.16], [P.HAR, P.KNR, 0.16],
];

// Visual segments: name -> [a, b, radius]. `pelvis` is synthesised from the hip axis.
const SEGMENTS = [
  ['pelvis',    P.PELVIS, -1,      0.145],
  ['torso',     P.PELVIS, P.CHEST, 0.150],
  ['head',      P.CHEST,  P.HEAD,  0.110],
  ['upperArmL', P.SHL,    P.ELL,   0.068],
  ['lowerArmL', P.ELL,    P.HAL,   0.056],
  ['upperArmR', P.SHR,    P.ELR,   0.068],
  ['lowerArmR', P.ELR,    P.HAR,   0.056],
  ['upperLegL', P.HIPL,   P.KNL,   0.092],
  ['lowerLegL', P.KNL,    P.FTL,   0.076],
  ['upperLegR', P.HIPR,   P.KNR,   0.092],
  ['lowerLegR', P.KNR,    P.FTR,   0.076],
];

// ── module scratch ──────────────────────────────────────────────────────────────
const _v = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _up = new THREE.Vector3(0, 1, 0);
const _hit = { point: new THREE.Vector3(), normal: new THREE.Vector3(), dist: 0, surface: 'default' };
let _defaultPhysics = null;

/** PhysicsSystem calls this so the documented Ragdoll.fromActor(a,p,d,e) signature works. */
export function setDefaultPhysics(p) { _defaultPhysics = p; }

const MAX_SPEED = 24;          // m/s hard clamp — the single most important anti-explode guard
const MAX_CORRECTION = 0.22;   // m per constraint per iteration
const SETTLE_SPEED = 0.075;    // mean particle speed considered "still"
const SETTLE_TICKS = 42;

export class Ragdoll {
  constructor() {
    this.px = new Float64Array(NP);   // current position
    this.py = new Float64Array(NP);
    this.pz = new Float64Array(NP);
    this.ox = new Float64Array(NP);   // previous position (verlet-style, gives us velocity)
    this.oy = new Float64Array(NP);
    this.oz = new Float64Array(NP);
    this.vx = new Float64Array(NP);
    this.vy = new Float64Array(NP);
    this.vz = new Float64Array(NP);
    this.invMass = new Float64Array(NP);
    this.radius = new Float64Array(NP);
    this.restBone = new Float64Array(BONES.length);
    this.restLimit = new Float64Array(LIMITS.length);

    // derived visual segments (allocated once)
    this.segments = [];
    for (let i = 0; i < SEGMENTS.length; i++) {
      this.segments.push({
        name: SEGMENTS[i][0],
        radius: SEGMENTS[i][3],
        length: 0.1,
        position: new THREE.Vector3(),
        quaternion: new THREE.Quaternion(),
        a: new THREE.Vector3(),
        b: new THREE.Vector3(),
      });
    }

    this.actor = null;
    this.physics = null;
    this.active = false;
    this.frozen = false;
    this.broken = false;       // unrecoverable pose (spawned inside geometry)
    this.settleTimer = 0;
    this.age = 0;
    this.mask = 1;                 // collide against MASK.WORLD
    this.groundFriction = 0.62;
    this.airDamping = 1.4;
    this.iterations = 8;
    this.bounds = new THREE.Box3();
    this.center = new THREE.Vector3();
    this._boneMap = null;
    for (let i = 0; i < NP; i++) this.radius[i] = RADIUS[i];
  }

  /** Reset into the rest pose at (x,y,z) with the given yaw. y is the FEET height. */
  setPose(x, y, z, yaw) {
    const c = Math.cos(yaw), s = Math.sin(yaw);
    for (let i = 0; i < NP; i++) {
      const lx = REST[i * 3], ly = REST[i * 3 + 1], lz = REST[i * 3 + 2];
      // yaw about Y: world = (c*lx + s*lz, ly, -s*lx + c*lz)
      const wx = x + c * lx + s * lz;
      const wy = y + ly;
      const wz = z - s * lx + c * lz;
      this.px[i] = wx; this.py[i] = wy; this.pz[i] = wz;
      this.ox[i] = wx; this.oy[i] = wy; this.oz[i] = wz;
      this.vx[i] = 0; this.vy[i] = 0; this.vz[i] = 0;
      this.invMass[i] = 1 / MASS[i];
      this.radius[i] = RADIUS[i];
    }
    for (let i = 0; i < BONES.length; i++) this.restBone[i] = this._dist(BONES[i][0], BONES[i][1]);
    for (let i = 0; i < LIMITS.length; i++) this.restLimit[i] = this._dist(LIMITS[i][0], LIMITS[i][1]);
    this.active = true;
    this.frozen = false;
    this.broken = false;
    this.settleTimer = 0;
    this.age = 0;
    this._updateSegments();
    return this;
  }

  _dist(a, b) {
    const dx = this.px[a] - this.px[b], dy = this.py[a] - this.py[b], dz = this.pz[a] - this.pz[b];
    return Math.sqrt(dx * dx + dy * dy + dz * dz) || 1e-4;
  }

  /**
   * Build a ragdoll from a dying actor.
   * @param {object} actor  needs `position` (feet) and ideally `yaw`
   * @param {THREE.Vector3} hitPoint world impact point
   * @param {THREE.Vector3} hitDir   normalised travel direction of the projectile
   * @param {number} energy          ~100 for a rifle round
   * @param {PhysicsSystem} [physics]
   */
  static fromActor(actor, hitPoint, hitDir, energy = 100, physics = null) {
    const phys = physics || _defaultPhysics;
    const rd = (phys && phys._acquireRagdoll) ? phys._acquireRagdoll() : new Ragdoll();
    rd.physics = phys;
    rd.actor = actor || null;

    const pos = (actor && actor.position) ? actor.position : _v.set(0, 0, 0);
    let feetY = pos.y;
    // Actors sometimes report a centre rather than feet. If the reported y is around
    // mid-body height above the ground below, assume centre and drop to feet.
    if (actor && actor.eyeHeight) feetY = pos.y;
    const yaw = (actor && typeof actor.yaw === 'number') ? actor.yaw : 0;
    rd.setPose(pos.x, feetY, pos.z, yaw);
    rd.mask = 1;
    rd.applyHitImpulse(hitPoint, hitDir, energy);
    if (actor) actor.ragdoll = rd;
    if (phys && phys.addRagdoll) phys.addRagdoll(rd);
    return rd;
  }

  /**
   * Kick the skeleton. Impulse is distributed with a tight falloff around the hit
   * point so a headshot snaps the head back and a chest shot folds the torso.
   */
  applyHitImpulse(hitPoint, hitDir, energy = 100) {
    const hx = hitPoint ? hitPoint.x : this.px[P.CHEST];
    const hy = hitPoint ? hitPoint.y : this.py[P.CHEST];
    const hz = hitPoint ? hitPoint.z : this.pz[P.CHEST];
    let dx = hitDir ? hitDir.x : 0, dy = hitDir ? hitDir.y : 0, dz = hitDir ? hitDir.z : 1;
    const dl = Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (dl < 1e-6) { dx = 0; dy = 0; dz = 1; } else { dx /= dl; dy /= dl; dz /= dl; }

    // Game-feel impulse, not ballistics: real bullets barely move a body.
    const J = Math.min(60, Math.max(4, energy)) * 0.34;
    // slight upward bias so bodies lift off their feet and topple rather than slide
    const uy = 0.30;

    for (let i = 0; i < NP; i++) {
      const ddx = this.px[i] - hx, ddy = this.py[i] - hy, ddz = this.pz[i] - hz;
      const d2 = ddx * ddx + ddy * ddy + ddz * ddz;
      const w = 1 / (1 + 9 * d2);            // ~1 at the hit point, 0.1 at 30 cm
      const s = (J * w + J * 0.10) * this.invMass[i];
      let nvx = this.vx[i] + dx * s;
      let nvy = this.vy[i] + (dy + uy) * s;
      let nvz = this.vz[i] + dz * s;
      const m = Math.sqrt(nvx * nvx + nvy * nvy + nvz * nvz);
      if (m > 14) { const k = 14 / m; nvx *= k; nvy *= k; nvz *= k; }
      this.vx[i] = nvx; this.vy[i] = nvy; this.vz[i] = nvz;
    }
    this.frozen = false;
    this.settleTimer = 0;
  }

  /** Explosion / area impulse in world space. */
  applyRadialImpulse(cx, cy, cz, radius, force) {
    const r2 = radius * radius;
    let touched = false;
    for (let i = 0; i < NP; i++) {
      const dx = this.px[i] - cx, dy = this.py[i] - cy, dz = this.pz[i] - cz;
      const d2 = dx * dx + dy * dy + dz * dz;
      if (d2 > r2) continue;
      const d = Math.sqrt(d2) || 1e-4;
      const fall = 1 - d / radius;
      const s = force * fall * fall * this.invMass[i];
      this.vx[i] += (dx / d) * s;
      this.vy[i] += (dy / d + 0.55) * s;
      this.vz[i] += (dz / d) * s;
      touched = true;
    }
    if (touched) { this.frozen = false; this.settleTimer = 0; this._clampSpeeds(); }
    return touched;
  }

  _clampSpeeds() {
    for (let i = 0; i < NP; i++) {
      const m = Math.sqrt(this.vx[i] * this.vx[i] + this.vy[i] * this.vy[i] + this.vz[i] * this.vz[i]);
      if (m > MAX_SPEED) { const k = MAX_SPEED / m; this.vx[i] *= k; this.vy[i] *= k; this.vz[i] *= k; }
    }
  }

  // ── simulation ───────────────────────────────────────────────────────────────
  step(dt, gy) {
    if (!this.active || this.frozen) return;
    this.age += dt;

    const damp = 1 / (1 + this.airDamping * dt);
    for (let i = 0; i < NP; i++) {
      this.vy[i] += gy * dt;
      this.vx[i] *= damp; this.vy[i] *= damp; this.vz[i] *= damp;
      this.ox[i] = this.px[i]; this.oy[i] = this.py[i]; this.oz[i] = this.pz[i];
      this.px[i] += this.vx[i] * dt;
      this.py[i] += this.vy[i] * dt;
      this.pz[i] += this.vz[i] * dt;
    }

    // Collisions FIRST, bones LAST. If collision runs last it wins the final say and
    // leaves the bones stretched, which is how PBD ragdolls end up looking like taffy
    // when they land in a corner. Solving bones last means the pose is always
    // articulated-correct and any residual interpenetration is fixed next tick.
    const iters = this.iterations;
    for (let it = 0; it < iters; it++) {
      this._solveCollision();
      this._solveLimits();
      this._solveSpread();
      this._solveBones();
    }
    // hard re-projection if anything still looks stretched (landed inside geometry)
    if (!this.isSane()) for (let it = 0; it < 12; it++) this._solveBones();

    // velocity from the constraint-corrected positions (this is what makes PBD stable)
    const inv = 1 / dt;
    let speedSum = 0;
    for (let i = 0; i < NP; i++) {
      let nvx = (this.px[i] - this.ox[i]) * inv;
      let nvy = (this.py[i] - this.oy[i]) * inv;
      let nvz = (this.pz[i] - this.oz[i]) * inv;
      const m = Math.sqrt(nvx * nvx + nvy * nvy + nvz * nvz);
      if (m > MAX_SPEED) { const k = MAX_SPEED / m; nvx *= k; nvy *= k; nvz *= k; }
      if (!isFinite(nvx) || !isFinite(nvy) || !isFinite(nvz)) { nvx = nvy = nvz = 0; }
      if (!isFinite(this.px[i])) { this.px[i] = this.ox[i]; }
      if (!isFinite(this.py[i])) { this.py[i] = this.oy[i]; }
      if (!isFinite(this.pz[i])) { this.pz[i] = this.oz[i]; }
      this.vx[i] = nvx; this.vy[i] = nvy; this.vz[i] = nvz;
      speedSum += m;
    }

    if (speedSum / NP < SETTLE_SPEED) {
      this.settleTimer++;
      if (this.settleTimer >= SETTLE_TICKS) {
        this.frozen = true;
        for (let i = 0; i < NP; i++) { this.vx[i] = 0; this.vy[i] = 0; this.vz[i] = 0; }
      }
    } else {
      this.settleTimer = 0;
    }

    this._updateSegments();
  }

  _solveBones() {
    for (let k = 0; k < BONES.length; k++) {
      const a = BONES[k][0], b = BONES[k][1];
      this._distanceConstraint(a, b, this.restBone[k], this.restBone[k]);
    }
  }

  _solveLimits() {
    for (let k = 0; k < LIMITS.length; k++) {
      const L = LIMITS[k];
      const rest = this.restLimit[k];
      this._distanceConstraint(L[0], L[1], rest * L[2], rest * L[3]);
    }
  }

  _solveSpread() {
    for (let k = 0; k < SPREAD.length; k++) {
      const S = SPREAD[k];
      this._distanceConstraint(S[0], S[1], S[2], Infinity);
    }
  }

  /** clamp |a-b| into [min,max]; equal min/max gives a rigid bone. */
  _distanceConstraint(a, b, min, max) {
    let dx = this.px[b] - this.px[a];
    let dy = this.py[b] - this.py[a];
    let dz = this.pz[b] - this.pz[a];
    let d = Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (d < 1e-7) { dx = 0; dy = 1e-4; dz = 0; d = 1e-4; }
    let err = 0;
    if (d < min) err = d - min;
    else if (d > max) err = d - max;
    else return;
    if (err > MAX_CORRECTION) err = MAX_CORRECTION;
    else if (err < -MAX_CORRECTION) err = -MAX_CORRECTION;
    const wa = this.invMass[a], wb = this.invMass[b];
    const wsum = wa + wb;
    if (wsum <= 0) return;
    const s = err / (d * wsum);
    const cx = dx * s, cy = dy * s, cz = dz * s;
    this.px[a] += cx * wa; this.py[a] += cy * wa; this.pz[a] += cz * wa;
    this.px[b] -= cx * wb; this.py[b] -= cy * wb; this.pz[b] -= cz * wb;
  }

  _solveCollision() {
    const phys = this.physics;
    for (let i = 0; i < NP; i++) {
      const r = this.radius[i];
      let px = this.px[i], py = this.py[i], pz = this.pz[i];
      if (phys && phys.resolveSphereAgainstWorld) {
        // pushes the sphere out of every nearby collider; returns the dominant normal
        const pushed = phys.resolveSphereAgainstWorld(px, py, pz, r, this.mask, _hit);
        if (pushed) {
          const nx = _hit.normal.x, ny = _hit.normal.y, nz = _hit.normal.z;
          px = _hit.point.x; py = _hit.point.y; pz = _hit.point.z;
          this.px[i] = px; this.py[i] = py; this.pz[i] = pz;
          // Coulomb-ish friction: bleed the tangential component of this tick's motion
          const mx = px - this.ox[i], my = py - this.oy[i], mz = pz - this.oz[i];
          const dn = mx * nx + my * ny + mz * nz;
          const tx = mx - nx * dn, ty = my - ny * dn, tz = mz - nz * dn;
          const f = this.groundFriction;
          this.ox[i] = px - (nx * dn + tx * (1 - f));
          this.oy[i] = py - (ny * dn + ty * (1 - f));
          this.oz[i] = pz - (nz * dn + tz * (1 - f));
        }
      } else {
        // no physics reference: fall back to a y=0 floor so we still never sink
        if (py - r < 0) {
          this.py[i] = r;
          const mx = px - this.ox[i], mz = pz - this.oz[i];
          this.ox[i] = px - mx * (1 - this.groundFriction);
          this.oy[i] = this.py[i];
          this.oz[i] = pz - mz * (1 - this.groundFriction);
        }
      }
    }
  }

  // ── output ───────────────────────────────────────────────────────────────────
  _updateSegments() {
    const bb = this.bounds;
    bb.makeEmpty();
    for (let i = 0; i < NP; i++) {
      _v.set(this.px[i], this.py[i], this.pz[i]);
      bb.expandByPoint(_v);
    }
    bb.getCenter(this.center);

    // synthetic pelvis target: midpoint of the hip axis
    const hipMx = (this.px[P.HIPL] + this.px[P.HIPR]) * 0.5;
    const hipMy = (this.py[P.HIPL] + this.py[P.HIPR]) * 0.5;
    const hipMz = (this.pz[P.HIPL] + this.pz[P.HIPR]) * 0.5;

    for (let i = 0; i < SEGMENTS.length; i++) {
      const def = SEGMENTS[i];
      const seg = this.segments[i];
      const a = def[1], b = def[2];
      let ax = this.px[a], ay = this.py[a], az = this.pz[a];
      let bx, by, bz;
      if (b < 0) {
        // pelvis stub: from the pelvis particle down to the hip midpoint, min length
        bx = hipMx; by = hipMy; bz = hipMz;
        const dx = bx - ax, dy = by - ay, dz = bz - az;
        const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
        if (d < 0.14) {
          // degenerate — point it away from the chest instead
          let ex = ax - this.px[P.CHEST], ey = ay - this.py[P.CHEST], ez = az - this.pz[P.CHEST];
          const el = Math.sqrt(ex * ex + ey * ey + ez * ez) || 1;
          bx = ax + (ex / el) * 0.16; by = ay + (ey / el) * 0.16; bz = az + (ez / el) * 0.16;
        }
      } else {
        bx = this.px[b]; by = this.py[b]; bz = this.pz[b];
      }
      seg.a.set(ax, ay, az);
      seg.b.set(bx, by, bz);
      seg.position.set((ax + bx) * 0.5, (ay + by) * 0.5, (az + bz) * 0.5);
      _v.set(bx - ax, by - ay, bz - az);
      const len = _v.length();
      seg.length = len;
      if (len > 1e-5) {
        _v.multiplyScalar(1 / len);
        seg.quaternion.setFromUnitVectors(_up, _v);
      }
    }
  }

  /**
   * Write the pose onto the actor's visual representation. Accepts, in order of
   * preference: `actor.ragdollBones` (name -> Object3D), `actor.bones`,
   * `actor.segments` (array in SEGMENTS order), or just moves `actor.mesh`/`actor.root`
   * to the ragdoll centre so a placeholder mesh still follows the body.
   */
  applyToActor(actor) {
    const a = actor || this.actor;
    if (!a) return false;
    const map = a.ragdollBones || a.bones || this._boneMap;
    let wrote = false;
    if (map) {
      for (let i = 0; i < this.segments.length; i++) {
        const seg = this.segments[i];
        const obj = map[seg.name];
        if (!obj) continue;
        if (obj.parent && obj.parent.matrixWorld) {
          // bones usually live under a rig; convert through the parent
          obj.position.copy(seg.position);
          obj.quaternion.copy(seg.quaternion);
          obj.parent.worldToLocal(obj.position);
        } else {
          obj.position.copy(seg.position);
          obj.quaternion.copy(seg.quaternion);
        }
        if (obj.userData && obj.userData.ragdollScaleY) obj.scale.y = seg.length / obj.userData.ragdollScaleY;
        obj.updateMatrix();
        wrote = true;
      }
    }
    if (Array.isArray(a.segments) && a.segments.length >= this.segments.length) {
      for (let i = 0; i < this.segments.length; i++) {
        const obj = a.segments[i];
        if (!obj || !obj.position) continue;
        obj.position.copy(this.segments[i].position);
        obj.quaternion.copy(this.segments[i].quaternion);
        wrote = true;
      }
    }
    if (!wrote) {
      const root = a.root || a.mesh || a.group || a.object3D;
      if (root && root.position) {
        root.position.set(this.px[P.PELVIS], this.py[P.PELVIS] - REST[P.PELVIS * 3 + 1], this.pz[P.PELVIS]);
        wrote = true;
      }
    }
    // keep the logical position roughly under the body so audio/vfx queries make sense
    if (a.position && a.position.set) {
      a.position.set(this.px[P.PELVIS], Math.max(0, this.py[P.PELVIS] - 0.98), this.pz[P.PELVIS]);
    }
    return wrote;
  }

  /** register a name->Object3D map explicitly (for rigs the actor does not expose). */
  bindBones(map) { this._boneMap = map; return this; }

  /** particle world position into `out`. */
  getParticle(i, out) { return out.set(this.px[i], this.py[i], this.pz[i]); }

  /** mean particle speed — used by the self-test and the settle heuristic. */
  meanSpeed() {
    let s = 0;
    for (let i = 0; i < NP; i++) {
      s += Math.sqrt(this.vx[i] * this.vx[i] + this.vy[i] * this.vy[i] + this.vz[i] * this.vz[i]);
    }
    return s / NP;
  }

  /** true if any particle has gone non-finite or absurdly far — used as a tripwire. */
  isSane() {
    for (let i = 0; i < NP; i++) {
      if (!isFinite(this.px[i]) || !isFinite(this.py[i]) || !isFinite(this.pz[i])) return false;
    }
    // bones must not have stretched more than 40%
    for (let k = 0; k < BONES.length; k++) {
      const d = this._dist(BONES[k][0], BONES[k][1]);
      if (d > this.restBone[k] * 1.4 + 0.02) return false;
    }
    return true;
  }

  release() {
    this.active = false;
    this.frozen = true;
    if (this.actor && this.actor.ragdoll === this) this.actor.ragdoll = null;
    this.actor = null;
  }
}

export const RAGDOLL_PARTICLE_COUNT = NP;
export const RAGDOLL_SEGMENT_NAMES = SEGMENTS.map((s) => s[0]);

// src/world/RigidBody.js — dynamic rigid bodies + sequential-impulse contact pool.
//
// Zero allocation after construction: every body owns its vectors, the contact pool is
// flat typed arrays sized once. Nothing here allocates inside fixedUpdate.
import * as THREE from 'three';

export const SHAPE_BOX = 0;
export const SHAPE_SPHERE = 1;

let _nextId = 1;

// ── module scratch ──────────────────────────────────────────────────────────────
const _rA = new Float64Array(3);
const _rB = new Float64Array(3);
const _tmp = new Float64Array(3);
const _tmp2 = new Float64Array(3);

const BOX_CORNER = new Float64Array([
  -1, -1, -1, 1, -1, -1, -1, 1, -1, 1, 1, -1,
  -1, -1, 1, 1, -1, 1, -1, 1, 1, 1, 1, 1,
]);

/**
 * A box or sphere rigid body. Orientation is a full quaternion (bodies tumble).
 * `surface` is a canonical surface family name used for impact audio/vfx.
 */
export class RigidBody {
  constructor() {
    this.id = _nextId++;
    this.shape = SHAPE_SPHERE;

    this.position = new THREE.Vector3();
    this.quaternion = new THREE.Quaternion();
    this.velocity = new THREE.Vector3();
    this.angular = new THREE.Vector3();

    // previous transform, for render interpolation
    this.prevPosition = new THREE.Vector3();
    this.prevQuaternion = new THREE.Quaternion();

    this.half = new THREE.Vector3(0.1, 0.1, 0.1); // box half-extents
    this.radius = 0.1;                            // sphere radius
    this.bound = 0.18;                            // bounding-sphere radius

    this.mass = 1;
    this.invMass = 1;
    this.invI = new THREE.Vector3(1, 1, 1);       // local diagonal inverse inertia

    this.restitution = 0.25;
    this.friction = 0.55;
    this.rollFriction = 0.05;   // rolling resistance while in contact
    this.linearDamping = 0.02;
    this.angularDamping = 0.06;
    this.gravityScale = 1;

    this.mask = 8;             // MASK.DEBRIS
    this.collideBodies = true;
    this.surface = 'metal';
    this.kind = 'debris';      // 'grenade' | 'casing' | 'debris' | 'weapon'
    this.persistent = false;   // exempt from oldest-first recycling
    this.userData = null;
    this.mesh = null;          // optional Object3D synced in update()
    this.onContact = null;     // (body, impulse, nx,ny,nz, surface) => void
    this.onRest = null;

    this.active = true;
    this.sleeping = false;
    this.sleepTimer = 0;
    this.motion = 1;          // EMA of recent motion, drives sleeping
    this.bornTick = 0;
    this.lifetime = Infinity;
    this.age = 0;

    // cached world rotation matrix (row-major)
    this.r = new Float64Array(9);
    this.aabb = new Float64Array(6);
    this._contacted = false;
    this.updateRotation();
  }

  // ── setup ────────────────────────────────────────────────────────────────────
  setBox(hx, hy, hz, mass) {
    this.shape = SHAPE_BOX;
    this.half.set(hx, hy, hz);
    this.bound = Math.sqrt(hx * hx + hy * hy + hz * hz);
    this.setMass(mass);
    return this;
  }

  setSphere(r, mass) {
    this.shape = SHAPE_SPHERE;
    this.radius = r;
    this.bound = r;
    this.setMass(mass);
    return this;
  }

  setMass(mass) {
    this.mass = mass;
    if (mass <= 0 || !isFinite(mass)) {
      this.invMass = 0;
      this.invI.set(0, 0, 0);
      return this;
    }
    this.invMass = 1 / mass;
    if (this.shape === SHAPE_BOX) {
      const h = this.half;
      // I = m/3 * (hj^2 + hk^2) for half-extents
      const ix = (mass / 3) * (h.y * h.y + h.z * h.z);
      const iy = (mass / 3) * (h.x * h.x + h.z * h.z);
      const iz = (mass / 3) * (h.x * h.x + h.y * h.y);
      this.invI.set(ix > 0 ? 1 / ix : 0, iy > 0 ? 1 / iy : 0, iz > 0 ? 1 / iz : 0);
    } else {
      const i = 0.4 * mass * this.radius * this.radius;
      const inv = i > 0 ? 1 / i : 0;
      this.invI.set(inv, inv, inv);
    }
    return this;
  }

  reset() {
    this.velocity.set(0, 0, 0);
    this.angular.set(0, 0, 0);
    this.quaternion.set(0, 0, 0, 1);
    this.sleeping = false;
    this.sleepTimer = 0;
    this.motion = 1;
    this.active = true;
    this.age = 0;
    this.lifetime = Infinity;
    this.persistent = false;
    this.mesh = null;
    this.userData = null;
    this.onContact = null;
    this.onRest = null;
    this.updateRotation();
    return this;
  }

  // ── transforms ───────────────────────────────────────────────────────────────
  updateRotation() {
    const q = this.quaternion;
    const x = q.x, y = q.y, z = q.z, w = q.w;
    const x2 = x + x, y2 = y + y, z2 = z + z;
    const xx = x * x2, xy = x * y2, xz = x * z2;
    const yy = y * y2, yz = y * z2, zz = z * z2;
    const wx = w * x2, wy = w * y2, wz = w * z2;
    const r = this.r;
    r[0] = 1 - (yy + zz); r[1] = xy - wz;       r[2] = xz + wy;
    r[3] = xy + wz;       r[4] = 1 - (xx + zz); r[5] = yz - wx;
    r[6] = xz - wy;       r[7] = yz + wx;       r[8] = 1 - (xx + yy);
  }

  /** local vector -> world vector (rotation only). Writes out[0..2]. */
  rotToWorld(lx, ly, lz, out) {
    const r = this.r;
    out[0] = r[0] * lx + r[1] * ly + r[2] * lz;
    out[1] = r[3] * lx + r[4] * ly + r[5] * lz;
    out[2] = r[6] * lx + r[7] * ly + r[8] * lz;
    return out;
  }

  /** world vector -> local vector (transpose). Writes out[0..2]. */
  rotToLocal(wx, wy, wz, out) {
    const r = this.r;
    out[0] = r[0] * wx + r[3] * wy + r[6] * wz;
    out[1] = r[1] * wx + r[4] * wy + r[7] * wz;
    out[2] = r[2] * wx + r[5] * wy + r[8] * wz;
    return out;
  }

  /** i in 0..7 -> world position of box corner i. Writes out[0..2]. */
  corner(i, out) {
    const k = i * 3;
    const h = this.half;
    this.rotToWorld(BOX_CORNER[k] * h.x, BOX_CORNER[k + 1] * h.y, BOX_CORNER[k + 2] * h.z, out);
    out[0] += this.position.x;
    out[1] += this.position.y;
    out[2] += this.position.z;
    return out;
  }

  updateAABB() {
    const a = this.aabb, p = this.position;
    if (this.shape === SHAPE_SPHERE) {
      const r = this.radius;
      a[0] = p.x - r; a[1] = p.y - r; a[2] = p.z - r;
      a[3] = p.x + r; a[4] = p.y + r; a[5] = p.z + r;
    } else {
      const r = this.r, h = this.half;
      const ex = Math.abs(r[0]) * h.x + Math.abs(r[1]) * h.y + Math.abs(r[2]) * h.z;
      const ey = Math.abs(r[3]) * h.x + Math.abs(r[4]) * h.y + Math.abs(r[5]) * h.z;
      const ez = Math.abs(r[6]) * h.x + Math.abs(r[7]) * h.y + Math.abs(r[8]) * h.z;
      a[0] = p.x - ex; a[1] = p.y - ey; a[2] = p.z - ez;
      a[3] = p.x + ex; a[4] = p.y + ey; a[5] = p.z + ez;
    }
  }

  /** world inverse-inertia applied to a world vector: out = R * invI * R^T * v */
  invIMul(vx, vy, vz, out) {
    this.rotToLocal(vx, vy, vz, _tmp2);
    _tmp2[0] *= this.invI.x; _tmp2[1] *= this.invI.y; _tmp2[2] *= this.invI.z;
    return this.rotToWorld(_tmp2[0], _tmp2[1], _tmp2[2], out);
  }

  // ── forces ───────────────────────────────────────────────────────────────────
  /**
   * Wake the body. Deliberately does NOT reset `motion` to 1: doing so makes waking
   * contagious — a woken body looks "fast" to its neighbours, wakes them, and the pile
   * sustains an epidemic of wakefulness even though every velocity is ~1 mm/s.
   * A body woken by a real impulse gets its motion from the impulse itself.
   */
  wake() {
    if (this.invMass === 0) return;
    this.sleeping = false;
    this.sleepTimer = 0;
  }

  applyImpulse(ix, iy, iz) {
    if (this.invMass === 0) return;
    this.velocity.x += ix * this.invMass;
    this.velocity.y += iy * this.invMass;
    this.velocity.z += iz * this.invMass;
    this.wake();
  }

  /** impulse at a world point (generates spin). */
  applyImpulseAt(ix, iy, iz, px, py, pz) {
    if (this.invMass === 0) return;
    this.velocity.x += ix * this.invMass;
    this.velocity.y += iy * this.invMass;
    this.velocity.z += iz * this.invMass;
    const rx = px - this.position.x, ry = py - this.position.y, rz = pz - this.position.z;
    const tx = ry * iz - rz * iy, ty = rz * ix - rx * iz, tz = rx * iy - ry * ix;
    this.invIMul(tx, ty, tz, _tmp);
    this.angular.x += _tmp[0];
    this.angular.y += _tmp[1];
    this.angular.z += _tmp[2];
    this.wake();
  }

  // ── integration ──────────────────────────────────────────────────────────────
  integrateVelocity(dt, gy) {
    if (this.sleeping || this.invMass === 0) return;
    this.velocity.y += gy * this.gravityScale * dt;
    const ld = 1 / (1 + this.linearDamping * dt * 10);
    const ad = 1 / (1 + this.angularDamping * dt * 10);
    this.velocity.multiplyScalar(ld);
    this.angular.multiplyScalar(ad);
    // hard speed caps: cheap insurance against solver blowups
    const v2 = this.velocity.lengthSq();
    if (v2 > 3600) this.velocity.multiplyScalar(60 / Math.sqrt(v2));
    const w2 = this.angular.lengthSq();
    if (w2 > 2500) this.angular.multiplyScalar(50 / Math.sqrt(w2));
  }

  integratePosition(dt) {
    if (this.sleeping || this.invMass === 0) return;
    this.position.x += this.velocity.x * dt;
    this.position.y += this.velocity.y * dt;
    this.position.z += this.velocity.z * dt;
    const w = this.angular, q = this.quaternion;
    const hx = w.x * dt * 0.5, hy = w.y * dt * 0.5, hz = w.z * dt * 0.5;
    const qx = q.x, qy = q.y, qz = q.z, qw = q.w;
    q.x = qx + (hx * qw + hy * qz - hz * qy);
    q.y = qy + (hy * qw + hz * qx - hx * qz);
    q.z = qz + (hz * qw + hx * qy - hy * qx);
    q.w = qw + (-hx * qx - hy * qy - hz * qz);
    const n = Math.sqrt(q.x * q.x + q.y * q.y + q.z * q.z + q.w * q.w);
    if (n > 1e-9) { const s = 1 / n; q.x *= s; q.y *= s; q.z *= s; q.w *= s; }
    else q.set(0, 0, 0, 1);
    this.updateRotation();
  }

  /**
   * Returns true when the body has just gone to sleep.
   * Sleeping is driven by an exponential moving average of motion rather than the
   * instantaneous velocity: a settled pile still produces occasional single-tick
   * solver spikes, and testing the raw velocity lets one spike reset the timer
   * forever, so nothing ever sleeps.
   */
  trySleep(dt, linThresh, angThresh, holdTime) {
    if (this.sleeping || this.invMass === 0) return false;
    const m = this.velocity.length() + 0.35 * this.angular.length();
    const k = Math.min(1, dt * 10);           // ~0.1 s time constant
    this.motion += (m - this.motion) * k;
    if (this.motion < linThresh && this.angular.lengthSq() < angThresh * angThresh) {
      this.sleepTimer += dt;
      if (this.sleepTimer >= holdTime) {
        this.sleeping = true;
        this.velocity.set(0, 0, 0);
        this.angular.set(0, 0, 0);
        this.motion = 0;
        if (this.onRest) this.onRest(this);
        return true;
      }
    } else {
      // decay rather than reset, so a lone spike only delays sleep
      this.sleepTimer -= dt * 3;
      if (this.sleepTimer < 0) this.sleepTimer = 0;
    }
    return false;
  }

  /** write interpolated transform onto an Object3D (call from update(), not fixedUpdate). */
  writeTransform(obj, alpha) {
    if (!obj) return;
    obj.position.lerpVectors(this.prevPosition, this.position, alpha);
    obj.quaternion.copy(this.prevQuaternion).slerp(this.quaternion, alpha);
  }

  savePrev() {
    this.prevPosition.copy(this.position);
    this.prevQuaternion.copy(this.quaternion);
  }
}

// ── contact pool ────────────────────────────────────────────────────────────────
// Sequential impulses with Baumgarte bias, restitution cutoff, two-axis Coulomb
// friction and warm-start-free accumulation. Flat arrays => zero allocation.

const CF = 20; // floats per contact
const IDX = {
  NX: 0, NY: 1, NZ: 2,      // normal, points from A toward B (push-B-out direction)
  PX: 3, PY: 4, PZ: 5,      // contact point (world)
  DEPTH: 6,
  RESTITUTION: 7, FRICTION: 8,
  JN: 9, JT1: 10, JT2: 11,
  T1X: 12, T1Y: 13, T1Z: 14,
  T2X: 15, T2Y: 16, T2Z: 17,
  KN: 18, VN0: 19,
};

export class ContactPool {
  constructor(max = 1400) {
    this.max = max;
    this.n = 0;
    this.f = new Float64Array(max * CF);
    this.a = new Array(max).fill(null); // body A (null => static world)
    this.b = new Array(max).fill(null); // body B (never null)
  }

  reset() { this.n = 0; }

  /**
   * @param {RigidBody|null} a static world when null
   * @param {RigidBody} b
   * normal points from A to B.
   */
  add(a, b, nx, ny, nz, px, py, pz, depth, restitution, friction) {
    if (this.n >= this.max) return false;
    const i = this.n * CF, f = this.f;
    this.a[this.n] = a;
    this.b[this.n] = b;
    f[i + IDX.NX] = nx; f[i + IDX.NY] = ny; f[i + IDX.NZ] = nz;
    f[i + IDX.PX] = px; f[i + IDX.PY] = py; f[i + IDX.PZ] = pz;
    f[i + IDX.DEPTH] = depth;
    f[i + IDX.RESTITUTION] = restitution;
    f[i + IDX.FRICTION] = friction;
    f[i + IDX.JN] = 0; f[i + IDX.JT1] = 0; f[i + IDX.JT2] = 0;
    // tangent basis
    let t1x, t1y, t1z;
    if (Math.abs(nx) > 0.57735) { t1x = ny; t1y = -nx; t1z = 0; }
    else { t1x = 0; t1y = nz; t1z = -ny; }
    let l = Math.sqrt(t1x * t1x + t1y * t1y + t1z * t1z);
    if (l < 1e-9) { t1x = 1; t1y = 0; t1z = 0; l = 1; }
    t1x /= l; t1y /= l; t1z /= l;
    f[i + IDX.T1X] = t1x; f[i + IDX.T1Y] = t1y; f[i + IDX.T1Z] = t1z;
    f[i + IDX.T2X] = ny * t1z - nz * t1y;
    f[i + IDX.T2Y] = nz * t1x - nx * t1z;
    f[i + IDX.T2Z] = nx * t1y - ny * t1x;
    this.n++;
    return true;
  }

  /** effective mass along axis (ax,ay,az) for the contact at slot ci. */
  _kAxis(ci, ax, ay, az) {
    const i = ci * CF, f = this.f;
    const a = this.a[ci], b = this.b[ci];
    const px = f[i + IDX.PX], py = f[i + IDX.PY], pz = f[i + IDX.PZ];
    let k = 0;
    if (a && a.invMass > 0) {
      k += a.invMass;
      const rx = px - a.position.x, ry = py - a.position.y, rz = pz - a.position.z;
      const cx = ry * az - rz * ay, cy = rz * ax - rx * az, cz = rx * ay - ry * ax;
      a.invIMul(cx, cy, cz, _rA);
      // (I^-1 (r x n)) x r . n  ==  |proj|
      const dx = _rA[1] * rz - _rA[2] * ry;
      const dy = _rA[2] * rx - _rA[0] * rz;
      const dz = _rA[0] * ry - _rA[1] * rx;
      k += dx * ax + dy * ay + dz * az;
    }
    if (b && b.invMass > 0) {
      k += b.invMass;
      const rx = px - b.position.x, ry = py - b.position.y, rz = pz - b.position.z;
      const cx = ry * az - rz * ay, cy = rz * ax - rx * az, cz = rx * ay - ry * ax;
      b.invIMul(cx, cy, cz, _rB);
      const dx = _rB[1] * rz - _rB[2] * ry;
      const dy = _rB[2] * rx - _rB[0] * rz;
      const dz = _rB[0] * ry - _rB[1] * rx;
      k += dx * ax + dy * ay + dz * az;
    }
    return k > 1e-9 ? k : 1e-9;
  }

  /** relative velocity of B w.r.t. A at the contact point, along (ax,ay,az). */
  _relVel(ci, ax, ay, az) {
    const i = ci * CF, f = this.f;
    const a = this.a[ci], b = this.b[ci];
    const px = f[i + IDX.PX], py = f[i + IDX.PY], pz = f[i + IDX.PZ];
    let vx = 0, vy = 0, vz = 0;
    if (b) {
      const rx = px - b.position.x, ry = py - b.position.y, rz = pz - b.position.z;
      const w = b.angular;
      vx += b.velocity.x + (w.y * rz - w.z * ry);
      vy += b.velocity.y + (w.z * rx - w.x * rz);
      vz += b.velocity.z + (w.x * ry - w.y * rx);
    }
    if (a) {
      const rx = px - a.position.x, ry = py - a.position.y, rz = pz - a.position.z;
      const w = a.angular;
      vx -= a.velocity.x + (w.y * rz - w.z * ry);
      vy -= a.velocity.y + (w.z * rx - w.x * rz);
      vz -= a.velocity.z + (w.x * ry - w.y * rx);
    }
    return vx * ax + vy * ay + vz * az;
  }

  _applyImpulse(ci, jx, jy, jz) {
    const i = ci * CF, f = this.f;
    const px = f[i + IDX.PX], py = f[i + IDX.PY], pz = f[i + IDX.PZ];
    const b = this.b[ci], a = this.a[ci];
    if (b && b.invMass > 0) {
      b.velocity.x += jx * b.invMass;
      b.velocity.y += jy * b.invMass;
      b.velocity.z += jz * b.invMass;
      const rx = px - b.position.x, ry = py - b.position.y, rz = pz - b.position.z;
      b.invIMul(ry * jz - rz * jy, rz * jx - rx * jz, rx * jy - ry * jx, _rB);
      b.angular.x += _rB[0]; b.angular.y += _rB[1]; b.angular.z += _rB[2];
    }
    if (a && a.invMass > 0) {
      a.velocity.x -= jx * a.invMass;
      a.velocity.y -= jy * a.invMass;
      a.velocity.z -= jz * a.invMass;
      const rx = px - a.position.x, ry = py - a.position.y, rz = pz - a.position.z;
      a.invIMul(ry * jz - rz * jy, rz * jx - rx * jz, rx * jy - ry * jx, _rA);
      a.angular.x -= _rA[0]; a.angular.y -= _rA[1]; a.angular.z -= _rA[2];
    }
  }

  /** cache effective masses and pre-impact normal velocities. Call once per tick. */
  prepare(restThreshold) {
    const f = this.f;
    for (let c = 0; c < this.n; c++) {
      const i = c * CF;
      const nx = f[i + IDX.NX], ny = f[i + IDX.NY], nz = f[i + IDX.NZ];
      f[i + IDX.KN] = this._kAxis(c, nx, ny, nz);
      const vn = this._relVel(c, nx, ny, nz);
      // restitution only for genuine impacts, otherwise resting boxes buzz forever
      f[i + IDX.VN0] = vn < -restThreshold ? vn : 0;
    }
  }

  solve(dt, iterations, beta, slop, maxCorrection) {
    const f = this.f;
    const n = this.n;
    if (n === 0) return;
    for (let it = 0; it < iterations; it++) {
      for (let c = 0; c < n; c++) {
        const i = c * CF;
        const nx = f[i + IDX.NX], ny = f[i + IDX.NY], nz = f[i + IDX.NZ];
        const depth = f[i + IDX.DEPTH];
        const kn = f[i + IDX.KN];

        // ---- normal
        const vn = this._relVel(c, nx, ny, nz);
        let bias = 0;
        const pen = depth - slop;
        if (pen > 0) bias = -Math.min(maxCorrection, (beta / dt) * pen);
        const target = -f[i + IDX.RESTITUTION] * f[i + IDX.VN0];
        let lambda = -(vn - target + bias) / kn;
        const oldJn = f[i + IDX.JN];
        let newJn = oldJn + lambda;
        if (newJn < 0) newJn = 0;
        lambda = newJn - oldJn;
        f[i + IDX.JN] = newJn;
        if (lambda !== 0) this._applyImpulse(c, nx * lambda, ny * lambda, nz * lambda);

        // ---- friction (two tangents, cone clamped by the accumulated normal impulse)
        const mu = f[i + IDX.FRICTION];
        const maxF = mu * newJn;
        if (maxF > 0) {
          const t1x = f[i + IDX.T1X], t1y = f[i + IDX.T1Y], t1z = f[i + IDX.T1Z];
          const t2x = f[i + IDX.T2X], t2y = f[i + IDX.T2Y], t2z = f[i + IDX.T2Z];
          const k1 = this._kAxis(c, t1x, t1y, t1z);
          const k2 = this._kAxis(c, t2x, t2y, t2z);
          let j1 = f[i + IDX.JT1] - this._relVel(c, t1x, t1y, t1z) / k1;
          let j2 = f[i + IDX.JT2] - this._relVel(c, t2x, t2y, t2z) / k2;
          const m = Math.sqrt(j1 * j1 + j2 * j2);
          if (m > maxF) { const s = maxF / m; j1 *= s; j2 *= s; }
          const d1 = j1 - f[i + IDX.JT1];
          const d2 = j2 - f[i + IDX.JT2];
          f[i + IDX.JT1] = j1; f[i + IDX.JT2] = j2;
          if (d1 !== 0 || d2 !== 0) {
            this._applyImpulse(c,
              t1x * d1 + t2x * d2,
              t1y * d1 + t2y * d2,
              t1z * d1 + t2z * d2);
          }
        }
      }
    }
    // report impacts to listeners once, using the total normal impulse
    for (let c = 0; c < n; c++) {
      const i = c * CF;
      const j = f[i + IDX.JN];
      const b = this.b[c];
      if (b) { b._contacted = true; if (b.onContact && j > 0.05) b.onContact(b, j, f[i + IDX.NX], f[i + IDX.NY], f[i + IDX.NZ]); }
      const a = this.a[c];
      if (a) { a._contacted = true; if (a.onContact && j > 0.05) a.onContact(a, j, -f[i + IDX.NX], -f[i + IDX.NY], -f[i + IDX.NZ]); }
    }
  }

  /** total normal impulse magnitude accumulated this tick (diagnostics / self-test). */
  totalNormalImpulse() {
    let s = 0;
    for (let c = 0; c < this.n; c++) s += this.f[c * CF + IDX.JN];
    return s;
  }
}

export const CONTACT_FLOATS = CF;
export const CONTACT_IDX = IDX;

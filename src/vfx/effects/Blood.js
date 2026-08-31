// src/vfx/effects/Blood.js
//
// Restrained on purpose. The brief is a mist and a spatter, not a fountain:
//
//   * a FINE MIST CONE opposing the bullet direction (i.e. spraying back out of
//     the entry wound), dense, short-lived, and dark — arterial red reads as
//     cartoon paint, venous/oxygenated-in-air blood is much darker
//   * a small number of DROPLETS that fall under gravity and leave a decal where
//     they land — these are traced with a physics ray at spawn time, once, so the
//     landing decal is placed correctly with no per-frame cost
//   * a WALL SPATTER decal behind the target if there is a surface within ~2 m,
//     aligned so its directional fan points away from the shooter
//
// Everything scales with damage. A graze produces a puff; a headshot produces the
// full set.

import * as THREE from 'three';
import { S, basis, cone } from './common.js';
import { PUFF } from './atlas.js';
import { MASK } from '../../world/Physics.js';

const _n = new THREE.Vector3();
const _back = new THREE.Vector3();
const _down = new THREE.Vector3(0, -1, 0);
const _upV = new THREE.Vector3(0, 1, 0);
const _p = new THREE.Vector3();

// Authored in sRGB. Deliberately dark and slightly desaturated.
const BLOOD_A = [0.36, 0.045, 0.035];
const BLOOD_B = [0.17, 0.022, 0.020];

export class Blood {
  constructor(ctx, ps, em, decals) {
    this.ctx = ctx;
    this.ps = ps;
    this.em = em;
    this.decals = decals;
    this.scale = 1;
  }

  setScale(s) {
    this.scale = s;
  }

  /**
   * @param {THREE.Vector3} point   wound position
   * @param {THREE.Vector3} normal  surface normal at the wound; for an actor hit
   *        this is the direction back toward the shooter
   * @param {number} [intensity=1]  0.4 graze .. 2 headshot
   * @param {THREE.Vector3|null} [incoming] bullet direction
   */
  spawn(point, normal, intensity = 1, incoming = null) {
    const rng = this.ctx?.rng;
    if (!rng || !point) return;
    const k = Math.max(0.25, Math.min(2.2, intensity));

    _n.copy(normal && normal.lengthSq() > 1e-8 ? normal : _down).normalize();
    // The mist opposes the bullet: back along the incoming direction if we have
    // it, otherwise along the surface normal.
    if (incoming && incoming.lengthSq() > 1e-8) {
      _back.copy(incoming).multiplyScalar(-1).normalize();
    } else {
      _back.copy(_n);
    }

    const t = this.ps.time;
    const em = this.em;

    // ------------------------------------------------------------- mist ----
    // Tight cone, fast, tiny particles that vanish quickly. Alpha-blended (not
    // additive) so it darkens rather than glows.
    const bloodG = this.ps.get('blood');
    em.begin(bloodG, t);
    const nMist = Math.max(4, Math.round(16 * this.scale * k));
    for (let i = 0; i < nMist; i++) {
      cone(rng, _back, 0.62, S.a, 0.55, i === 0);
      const sp = (2.0 + rng() * 6.0) * (0.6 + k * 0.5);
      const sz = 0.010 + rng() * 0.026;
      em.next()
        .pos(point.x, point.y, point.z)
        .vel(S.a.x * sp, S.a.y * sp + 0.4, S.a.z * sp)
        .life(0.18 + rng() * 0.30, 6.0)
        .size(sz, sz * 2.4, 0.004, 0)
        .colA(BLOOD_A[0] * 1.3, BLOOD_A[1] * 1.4, BLOOD_A[2] * 1.4, 1.0)
        .colB(BLOOD_B[0], BLOOD_B[1], BLOOD_B[2], 0.75)
        .misc(PUFF.GLOW, 1, 0, 0.5);
    }

    // A single soft dark puff behind the mist gives it body at range.
    em.begin(this.ps.get('dust'), t);
    const nP = Math.max(1, Math.round(2 * this.scale * k));
    for (let i = 0; i < nP; i++) {
      cone(rng, _back, 0.7, S.a, 0.6, i === 0);
      const sp = 1.0 + rng() * 2.2;
      const sz = 0.10 * k * (0.7 + rng() * 0.8);
      em.next()
        .pos(point.x, point.y, point.z)
        .vel(S.a.x * sp, S.a.y * sp, S.a.z * sp)
        .life(0.30 + rng() * 0.30, 5.0)
        .size(sz * 0.5, sz * 2.2, 0, (rng() - 0.5) * 3)
        .colA(BLOOD_A[0] * 0.9, BLOOD_A[1], BLOOD_A[2], 1.0)
        .colB(BLOOD_B[0] * 0.7, BLOOD_B[1], BLOOD_B[2], 0.45)
        .misc(PUFF.DUST0, PUFF.DUST_FRAMES, rng() * 6.28, 0.35);
    }

    // ---------------------------------------------------- falling droplets --
    // Ballistic, stretched, and each one gets a landing decal resolved by ONE
    // raycast at spawn (never per frame). Cheap, and it means blood ends up on
    // the floor under the body instead of floating.
    const phys = this.ctx?.physics;
    const nDrop = Math.max(2, Math.round(6 * this.scale * k));
    em.begin(bloodG, t);
    for (let i = 0; i < nDrop; i++) {
      cone(rng, _back, 1.1, S.a, 0.4, i === 0);
      const sp = 1.4 + rng() * 4.0;
      const vx = S.a.x * sp;
      const vy = S.a.y * sp + 1.2;
      const vz = S.a.z * sp;
      const life = 0.45 + rng() * 0.55;
      const sz = 0.014 + rng() * 0.020;
      em.next()
        .pos(point.x, point.y, point.z)
        .vel(vx, vy, vz)
        .life(life, 0.35)
        .size(sz, sz * 0.8, 0.006, 0)
        .colA(BLOOD_A[0], BLOOD_A[1], BLOOD_A[2], 1.0)
        .colB(BLOOD_B[0], BLOOD_B[1], BLOOD_B[2], 1)
        .misc(PUFF.GLOW, 1, 0, 1.0);

      // Where does it land? Analytic ballistic endpoint, then one downward ray.
      if (phys?.raycast && this.decals && i < 4) {
        const dragK = 0.35;
        const g = -22;
        const tt = life;
        const e = Math.exp(-dragK * tt);
        _p.set(
          point.x + (vx / dragK) * (1 - e),
          point.y + ((vy - g / dragK) / dragK) * (1 - e) + (g / dragK) * tt,
          point.z + (vz / dragK) * (1 - e)
        );
        const hit = phys.raycast(_p, _down, 3.0, MASK.WORLD);
        if (hit) {
          this.decals.place(hit.point, hit.normal, 'blood_pool', 0.6 + rng() * 0.8);
        }
      }
    }

    // ------------------------------------------------------- wall spatter ---
    // Only when there is genuinely a wall to catch it, within ~2 m along the
    // bullet's continuing path.
    if (this.decals && phys?.raycast && k > 0.55) {
      if (incoming && incoming.lengthSq() > 1e-8) S.dir.copy(incoming).normalize();
      else S.dir.copy(_n).multiplyScalar(-1).normalize();
      _p.copy(point).addScaledVector(S.dir, 0.06);
      const hit = phys.raycast(_p, S.dir, 2.1, MASK.WORLD);
      if (hit) {
        // Align the decal's directional fan with the travel direction projected
        // onto the wall, so the cast-off droplets point the right way.
        S.b.copy(S.dir).addScaledVector(hit.normal, -S.dir.dot(hit.normal));
        const fall = 1 - hit.dist / 2.1;
        this.decals.place(hit.point, hit.normal, 'blood_spatter', (0.55 + fall * 0.85) * Math.min(1.5, k), S.b);
      }
    }
  }

  /** Larger pool under a corpse — called on actor:death. */
  pool(position, radius = 0.5) {
    const rng = this.ctx?.rng;
    const phys = this.ctx?.physics;
    if (!rng || !this.decals || !position) return;
    const n = Math.max(2, Math.round(4 * this.scale));
    for (let i = 0; i < n; i++) {
      _p.set(
        position.x + (rng() - 0.5) * radius * 2,
        position.y + 1.0,
        position.z + (rng() - 0.5) * radius * 2
      );
      if (phys?.raycast) {
        const hit = phys.raycast(_p, _down, 2.4, MASK.WORLD);
        if (hit) {
          this.decals.place(hit.point, hit.normal, 'blood_pool', 1.1 + rng() * 1.2);
          continue;
        }
      }
      _p.y = position.y + 0.02;
      this.decals.place(_p, _upV, 'blood_pool', 1.0);
    }
  }
}

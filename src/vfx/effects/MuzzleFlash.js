// src/vfx/effects/MuzzleFlash.js
//
// A muzzle flash is five things happening in 60 ms, not one sprite:
//
//   1. a bright HDR core at the crown (emissive 8–20 so the bloom threshold of
//      0.9 is comfortably tripped)
//   2. two to four ASYMMETRIC star/petal flares at random roll — asymmetry and
//      per-shot roll are what stop it looking like a looping animation
//   3. a fast-expanding smoke puff of unburnt powder
//   4. hot sparks and burning powder grains thrown forward
//   5. A REAL POINT LIGHT with a ~40 ms falloff.
//
// Item 5 is the single biggest win in this whole file. A flash that does not
// light the wall beside you reads as a decal pasted on the screen; the same
// flash with a dynamic light reads as a gun going off in a room.
//
// The first-person flash renders in `viewmodelScene` (authored in VIEW space,
// camera at the origin) and gets its own light pool there, so it lights the
// weapon itself. AI muzzle flashes render in the world scene and light the world.

import * as THREE from 'three';
import { S, basis, cone } from './common.js';
import { PUFF } from './atlas.js';

const _pos = new THREE.Vector3();
const _fwd = new THREE.Vector3();
const _up = new THREE.Vector3();
const _right = new THREE.Vector3();

export class MuzzleFlash {
  /**
   * @param {object} ctx
   * @param {object} rig  { ps, em, lights }  world-space rig
   * @param {object} vm   { ps, em, lights }  viewmodel-space rig (may be null)
   */
  constructor(ctx, rig, vm) {
    this.ctx = ctx;
    this.rig = rig;
    this.vm = vm;
    this.scale = 1;
    this._shot = 0;
  }

  setScale(s) {
    this.scale = s;
  }

  /**
   * @param {THREE.Matrix4} matrix  muzzle transform. Interpreted in world space
   *        for `space === 'world'` and in VIEW space for `space === 'view'`
   *        (which is how WeaponSystem authors the viewmodel).
   * @param {object} weapon  weapon or def; reads `suppressed`, `muzzleScale`,
   *        `flashColor`, `caliber`
   * @param {'world'|'view'} space
   */
  fire(matrix, weapon, space = 'world') {
    const rng = this.ctx?.rng;
    if (!rng || !matrix) return;
    const view = space === 'view';
    const rig = view ? this.vm : this.rig;
    if (!rig || !rig.ps) return;

    const def = weapon?.def || weapon || null;
    const suppressed = !!(def?.suppressed ?? weapon?.suppressed);
    const cal = def?.muzzleScale ?? def?.caliber ?? 1;

    const e = matrix.elements;
    // Column 2 of the basis is the barrel axis (-Z is forward in three's
    // convention, so the muzzle should be authored looking down -Z).
    _right.set(e[0], e[1], e[2]).normalize();
    _up.set(e[4], e[5], e[6]).normalize();
    _fwd.set(-e[8], -e[9], -e[10]).normalize();
    _pos.set(e[12], e[13], e[14]);

    const shot = this._shot++;
    // Per-shot variation. Every magnitude here jitters, so no two flashes are
    // the same shape — the classic failure is a flash that pulses identically.
    const vary = 0.72 + rng() * 0.56;
    const sup = suppressed ? 0.20 : 1.0;
    const base = cal * vary * sup;
    const t = rig.ps.time;
    const em = rig.em;

    // ---------------------------------------------------------------- core ---
    // One bright, short, slightly forward-offset HDR blob. Suppressed weapons
    // get a much dimmer, tighter core (most of the gas is being cooled).
    const flareG = rig.ps.get(view ? 'flareVM' : 'flare');
    em.begin(flareG, t);
    const coreSize = (view ? 0.085 : 0.20) * base;
    const coreHdr = (suppressed ? 3.5 : 11.0 + rng() * 9.0) * (view ? 1.0 : 1.0);
    em.next()
      .pos(_pos.x + _fwd.x * coreSize * 0.4, _pos.y + _fwd.y * coreSize * 0.4, _pos.z + _fwd.z * coreSize * 0.4)
      .vel(_fwd.x * 0.6, _fwd.y * 0.6, _fwd.z * 0.6)
      .life(0.045 + rng() * 0.020, 0)
      .size(coreSize * 0.55, coreSize * 1.5, 0, 0)
      .colA(1.0, 0.94, 0.78, coreHdr)
      .colB(1.0, 0.58, 0.20, 1)
      .misc(PUFF.GLOW, 1, rng() * 6.28, 0);

    // --------------------------------------------------------------- petals --
    const nPetal = suppressed ? 1 : 2 + ((shot * 7 + (rng() * 3) | 0) % 3);
    for (let i = 0; i < nPetal; i++) {
      const sz = (view ? 0.13 : 0.34) * base * (0.55 + rng() * 0.95);
      const fwdOff = (0.02 + rng() * 0.07) * base;
      // Random roll about the barrel axis, and a slight off-axis tilt so the
      // star is never a flat symmetric decal facing the camera.
      const roll = rng() * Math.PI * 2;
      cone(rng, _fwd, 0.22, S.a, 0.6, true);
      em.next()
        .pos(_pos.x + _fwd.x * fwdOff, _pos.y + _fwd.y * fwdOff, _pos.z + _fwd.z * fwdOff)
        .vel(S.a.x * 1.4, S.a.y * 1.4, S.a.z * 1.4)
        .life(0.030 + rng() * 0.030, 0)
        .size(sz * 0.35, sz * (1.1 + rng() * 0.7), 0, (rng() - 0.5) * 8)
        .colA(1.0, 0.88 - rng() * 0.12, 0.55 - rng() * 0.25, (suppressed ? 2.2 : 7.0 + rng() * 7.0))
        .colB(1.0, 0.42, 0.10, 1)
        .misc(PUFF.FLARE, 1, roll, 0);
    }

    // ---------------------------------------------------------------- smoke --
    const smokeG = rig.ps.get(view ? 'smokeVM' : 'smoke');
    if (smokeG) {
      em.begin(smokeG, t);
      const nS = Math.max(1, Math.round((suppressed ? 4 : 2) * this.scale));
      for (let i = 0; i < nS; i++) {
        cone(rng, _fwd, 0.55, S.a, 0.6, i === 0);
        const sp = (view ? 0.9 : 2.6) * (0.5 + rng() * 1.2) * (suppressed ? 0.8 : 1);
        const sz = (view ? 0.09 : 0.22) * base * (0.7 + rng() * 0.9) * (suppressed ? 1.5 : 1);
        em.next()
          .pos(_pos.x + _fwd.x * 0.03, _pos.y + _fwd.y * 0.03, _pos.z + _fwd.z * 0.03)
          .vel(S.a.x * sp, S.a.y * sp + (view ? 0.15 : 0.4), S.a.z * sp)
          .life(0.35 + rng() * 0.6, 5.5)
          .size(sz * 0.4, sz * (3.0 + rng() * 1.6), 0, (rng() - 0.5) * 2.6)
          .colA(0.82, 0.80, 0.76, 1.15)
          .colB(0.56, 0.55, 0.54, 0.42)
          .misc(PUFF.SMOKE0, PUFF.SMOKE_FRAMES, rng() * 6.28, view ? 0.0 : -0.03);
      }
    }

    // --------------------------------------------------------------- sparks --
    if (!suppressed) {
      const sparkG = rig.ps.get(view ? 'flareVM' : 'spark');
      em.begin(sparkG, t);
      const nSp = Math.max(2, Math.round((view ? 5 : 8) * this.scale * vary));
      for (let i = 0; i < nSp; i++) {
        cone(rng, _fwd, 0.42, S.a, 0.5, i === 0);
        const sp = (view ? 2.2 : 7.0) * (0.4 + rng() * 1.4);
        const sz = (view ? 0.010 : 0.024) * base * (0.6 + rng() * 1.0);
        em.next()
          .pos(_pos.x + _fwd.x * 0.02, _pos.y + _fwd.y * 0.02, _pos.z + _fwd.z * 0.02)
          .vel(S.a.x * sp, S.a.y * sp, S.a.z * sp)
          .life(0.10 + rng() * 0.32, 3.4)
          .size(sz, sz * 0.3, 0.008, 0)
          .colA(1.0, 0.80, 0.42, 6.0 + rng() * 7.0)
          .colB(1.0, 0.26, 0.05, 1)
          .misc(PUFF.STREAK, 1, 0, view ? 0.25 : 1.0);
      }
    }

    // ---------------------------------------------------------------- light --
    // 40 ms spike. Two lights: one in the viewmodel scene (lights the weapon)
    // and one in the world (lights the wall). Suppressed weapons still emit a
    // faint one — a suppressor cuts the flash, it does not eliminate it.
    const lightHdr = (suppressed ? 0.9 : 6.5) * cal * vary;
    if (view) {
      if (this.vm.lights) {
        S.pos.copy(_pos).addScaledVector(_fwd, 0.06);
        this.vm.lights.fire(S.pos, 0xffc07a, lightHdr * 1.6, 1.4 * cal, 0.042, 2);
      }
      // The world still has to be lit by a first-person shot, and the world
      // muzzle position is (near enough) the camera position pushed forward.
      if (this.rig?.lights && this.ctx?.camera) {
        this.ctx.camera.getWorldDirection(S.dir);
        S.pos.copy(this.ctx.camera.position).addScaledVector(S.dir, 0.55);
        this.rig.lights.fire(S.pos, 0xffb877, lightHdr * 3.4, 9.0 * cal, 0.045, 2);
      }
    } else if (this.rig?.lights) {
      S.pos.copy(_pos).addScaledVector(_fwd, 0.12);
      this.rig.lights.fire(S.pos, 0xffb877, lightHdr * 2.6, 7.5 * cal, 0.045, 1);
    }
  }
}

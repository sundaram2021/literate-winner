// src/vfx/effects/Impacts.js — surface-driven bullet impacts.
//
// This module is where the world stops feeling like a grey box. Every canonical
// surface family gets a genuinely different response — not the same puff in a
// different colour — because a round hitting sheet metal and a round hitting a
// sandbag look nothing alike, and the player reads material from the impact long
// before they read it from the texture.
//
//   concrete / brick   grey-white dust puff + a slow lingering cloud + chips
//                      thrown along the reflection vector + crater decal
//   plaster            far more dust, almost no chips, bigger paler hole
//   metal / steel      orange spark shower, velocity-stretched, with CPU-side
//                      BOUNCING sparks, a hot ping flash and a scratch decal
//   wood               splinters (long stretched flecks) + brown dust
//   sand / dirt        one big soft puff that drifts, zero sparks
//   glass              shard burst + crack decal, cracking progressively
//   water              splash crown + droplets + expanding ripple decal
//   foliage            leaf flecks, no dust cloud
//
// Bouncing sparks are the one place CPU simulation is genuinely required — an
// analytic trajectory cannot know about the floor. They run in a small fixed pool
// (120) with staggered raycasts so the cost is ~40 rays/frame at peak, and they
// write their live state into a CPU_MODE particle class.

import * as THREE from 'three';
import { S, basis, cone, reflect, surfaceFX, hash01 } from './common.js';
import { PUFF } from './atlas.js';
import { MASK } from '../../world/Physics.js';

const _v = new THREE.Vector3();
const _p = new THREE.Vector3();
const _n = new THREE.Vector3();

/* --------------------------------------------------- CPU bouncing sparks ---- */

const SPARK_CAP = 120;

class BouncingSparks {
  constructor(ctx) {
    this.ctx = ctx;
    this.cap = SPARK_CAP;
    this.pos = new Float32Array(this.cap * 3);
    this.vel = new Float32Array(this.cap * 3);
    this.age = new Float32Array(this.cap);
    this.life = new Float32Array(this.cap);
    this.size = new Float32Array(this.cap);
    this.hdr = new Float32Array(this.cap);
    this.alive = new Uint8Array(this.cap);
    this.bounces = new Uint8Array(this.cap);
    this.head = 0;
    this.count = 0;
    this.group = null;
    this._frame = 0;
    // slot -> particle instance index, so a CPU spark keeps the same instance
    this.slot = new Int32Array(this.cap).fill(-1);
  }

  attach(group) {
    this.group = group;
    // Permanently bind slot i to instance i. CPU_MODE instances never recycle
    // through the ring, so no allocation and no dirty-range bookkeeping beyond
    // one contiguous upload of the whole (tiny) buffer.
    for (let i = 0; i < this.cap; i++) this.slot[i] = i;
  }

  spawn(px, py, pz, vx, vy, vz, life, size, hdr) {
    const i = this.head;
    this.head = this.head + 1 === this.cap ? 0 : this.head + 1;
    if (!this.alive[i]) this.count++;
    this.alive[i] = 1;
    const i3 = i * 3;
    this.pos[i3] = px;
    this.pos[i3 + 1] = py;
    this.pos[i3 + 2] = pz;
    this.vel[i3] = vx;
    this.vel[i3 + 1] = vy;
    this.vel[i3 + 2] = vz;
    this.age[i] = 0;
    this.life[i] = life;
    this.size[i] = size;
    this.hdr[i] = hdr;
    this.bounces[i] = 0;
  }

  update(dt) {
    if (!this.group || this.count === 0) return;
    const phys = this.ctx?.physics;
    const g = -22;
    const frame = this._frame++;
    const arrP = this.group.arrays.iPos;
    const arrV = this.group.arrays.iVel;
    const arrL = this.group.arrays.iLife;
    const arrS = this.group.arrays.iSize;
    const arrA = this.group.arrays.iColA;
    const arrB = this.group.arrays.iColB;
    const arrM = this.group.arrays.iMisc;
    let live = 0;

    for (let i = 0; i < this.cap; i++) {
      if (!this.alive[i]) continue;
      const i3 = i * 3;
      const i4 = i * 4;
      this.age[i] += dt;
      if (this.age[i] >= this.life[i]) {
        this.alive[i] = 0;
        this.count--;
        arrS[i4] = 0;
        arrS[i4 + 1] = 0;
        continue;
      }
      live++;

      // integrate with air drag — sparks are tiny and decelerate hard
      let vx = this.vel[i3];
      let vy = this.vel[i3 + 1];
      let vz = this.vel[i3 + 2];
      const drag = 1 / (1 + 2.6 * dt);
      vy += g * dt;
      vx *= drag;
      vy *= drag;
      vz *= drag;

      const dx = vx * dt;
      const dy = vy * dt;
      const dz = vz * dt;
      let px = this.pos[i3];
      let py = this.pos[i3 + 1];
      let pz = this.pos[i3 + 2];

      // Staggered collision: every third frame, sweeping three frames of travel.
      // A spark that tunnels for one frame is invisible; 40 rays/frame is not.
      if (phys?.raycast && this.bounces[i] < 3 && (i + frame) % 3 === 0) {
        const step = Math.sqrt(dx * dx + dy * dy + dz * dz) * 3;
        if (step > 0.008) {
          _p.set(px, py, pz);
          _v.set(dx, dy, dz).normalize();
          const hit = phys.raycast(_p, _v, step, MASK.WORLD);
          if (hit) {
            _n.copy(hit.normal);
            px = hit.point.x + _n.x * 0.012;
            py = hit.point.y + _n.y * 0.012;
            pz = hit.point.z + _n.z * 0.012;
            // reflect, lose most of the energy, scatter
            const vn = vx * _n.x + vy * _n.y + vz * _n.z;
            const rest = 0.34;
            vx = (vx - 2 * vn * _n.x) * rest;
            vy = (vy - 2 * vn * _n.y) * rest;
            vz = (vz - 2 * vn * _n.z) * rest;
            const h = hash01(i * 977 + frame);
            vx += (h - 0.5) * 1.4;
            vy += hash01(i * 131 + frame) * 0.9;
            vz += (hash01(i * 613 + frame) - 0.5) * 1.4;
            this.bounces[i]++;
            // each bounce costs remaining life — bounced sparks die out fast
            this.age[i] += this.life[i] * 0.18;
          } else {
            px += dx;
            py += dy;
            pz += dz;
          }
        } else {
          px += dx;
          py += dy;
          pz += dz;
        }
      } else {
        px += dx;
        py += dy;
        pz += dz;
      }

      this.pos[i3] = px;
      this.pos[i3 + 1] = py;
      this.pos[i3 + 2] = pz;
      this.vel[i3] = vx;
      this.vel[i3 + 1] = vy;
      this.vel[i3 + 2] = vz;

      // write live state into the CPU_MODE particle class
      const u = this.age[i] / this.life[i];
      arrP[i3] = px;
      arrP[i3 + 1] = py;
      arrP[i3 + 2] = pz;
      arrV[i3] = vx;
      arrV[i3 + 1] = vy;
      arrV[i3 + 2] = vz;
      arrL[i4] = u;
      arrL[i4 + 1] = 1;
      arrL[i4 + 2] = 0;
      arrL[i4 + 3] = 0;
      const sz = this.size[i];
      arrS[i4] = sz;
      arrS[i4 + 1] = sz * 0.25;
      arrS[i4 + 2] = 0.006; // velocity stretch
      arrS[i4 + 3] = 0;
      // cools from white-hot toward deep red as it loses energy
      const cool = 1 - this.bounces[i] * 0.22;
      arrA[i4] = 1.0;
      arrA[i4 + 1] = 0.78 * cool;
      arrA[i4 + 2] = 0.40 * cool * cool;
      arrA[i4 + 3] = this.hdr[i] * cool;
      arrB[i4] = 1.0;
      arrB[i4 + 1] = 0.24;
      arrB[i4 + 2] = 0.05;
      arrB[i4 + 3] = 1;
      arrM[i4] = PUFF.STREAK;
      arrM[i4 + 1] = 1;
      arrM[i4 + 2] = 0;
      arrM[i4 + 3] = 1;
    }

    this.group.live = this.cap;
    this.group.markAllDirty();
    return live;
  }

  clear() {
    this.alive.fill(0);
    this.count = 0;
    this.head = 0;
    if (this.group) {
      this.group.arrays.iSize.fill(0);
      this.group.markAllDirty();
    }
  }
}

/* ---------------------------------------------------------------- impacts --- */

export class Impacts {
  /**
   * @param {object} ctx
   * @param {import('../ParticleSystem.js').ParticleSystem} ps
   * @param {import('../ParticleSystem.js').Emitter} em
   * @param {import('../DecalManager.js').DecalManager} decals
   * @param {import('./LightPool.js').LightPool} lights
   */
  constructor(ctx, ps, em, decals, lights) {
    this.ctx = ctx;
    this.ps = ps;
    this.em = em;
    this.decals = decals;
    this.lights = lights;
    this.scale = 1;
    this.sparks = new BouncingSparks(ctx);
    this._glassHits = new Map(); // progressive shattering, keyed by quantised cell
    this._glassKeys = [];
  }

  attach() {
    this.sparks.attach(this.ps.get('cpuSpark'));
  }

  setScale(s) {
    this.scale = s;
  }

  /** Integer count scaled by quality and energy, always at least `min`. */
  _n(base, energy01, min = 1) {
    return Math.max(min, Math.round(base * this.scale * (0.35 + energy01 * 0.9)));
  }

  /**
   * @param {THREE.Vector3} point
   * @param {THREE.Vector3} normal
   * @param {string} surface   canonical family name
   * @param {number} energy    "rifle units" — 5.56 leaves the muzzle at ~100
   * @param {THREE.Vector3|null} incoming  bullet direction (unit, into surface)
   */
  spawn(point, normal, surface, energy, incoming) {
    const rng = this.ctx?.rng;
    if (!rng || !point || !normal) return;
    const fx = surfaceFX(surface);
    const e = Math.max(0.05, Math.min(2.4, (energy || 60) / 90));
    const e01 = Math.min(1, e);

    _n.copy(normal);
    if (_n.lengthSq() < 1e-8) _n.set(0, 1, 0);
    _n.normalize();

    // Reflection vector: chips and sparks leave along it, not along the normal.
    // Grazing hits therefore spray sideways, which is what sells ricochets.
    if (incoming && incoming.lengthSq() > 1e-8) {
      S.dir.copy(incoming).normalize();
      reflect(S.dir, _n);
    } else {
      // No bullet direction supplied: treat the shot as normal-incident. S.dir is
      // shared scratch, so it MUST be written — leaving a stale value from an
      // earlier impact would spray glass shards in an unrelated direction.
      S.dir.copy(_n).multiplyScalar(-1);
      S.refl.copy(_n);
    }
    const graze = incoming ? 1 - Math.abs(S.dir.dot(_n)) : 0.2;

    switch (surface) {
      case 'metal':
      case 'steel':
        this._metal(point, _n, fx, e, e01, graze);
        break;
      case 'glass':
        this._glass(point, _n, fx, e, e01);
        break;
      case 'water':
        this._water(point, _n, fx, e, e01);
        break;
      case 'sand':
      case 'sandbag':
      case 'dirt':
        this._soft(point, _n, fx, e, e01);
        break;
      case 'wood':
        this._wood(point, _n, fx, e, e01);
        break;
      case 'foliage':
        this._foliage(point, _n, fx, e, e01);
        break;
      case 'flesh':
        // Blood.js owns this; a light dust-free mist is spawned there.
        break;
      default:
        this._masonry(point, _n, fx, e, e01, graze);
        break;
    }

    // ---- decal ----
    const type = fx.decal;
    if (type && this.decals) {
      const sc =
        type === 'crack' ? 0.7 + e01 * 0.6 :
        type === 'ripple' ? 0.6 + e01 * 0.8 :
        0.75 + e01 * 0.55;
      this.decals.place(point, _n, type, sc, incoming ? S.refl : null);
    }
  }

  /* ------------------------------------------------------------- masonry --- */
  _masonry(p, n, fx, e, e01, graze) {
    const rng = this.ctx.rng;
    const em = this.em;
    const t = this.ps.time;
    const d = fx.dust;
    const cc = fx.chipCol;

    // 1) The impact puff: fast, tight, bright — pulverised material leaving at
    //    speed. Spawned slightly off the surface so it never half-buries itself.
    const dustG = this.ps.get('dust');
    em.begin(dustG, t);
    const nPuff = this._n(5, e01, 2);
    for (let i = 0; i < nPuff; i++) {
      cone(rng, n, 0.95, S.a, 0.7, i === 0);
      const sp = (2.2 + rng() * 5.5) * (0.5 + e01 * 0.8);
      const sz = fx.puffSize * (0.55 + rng() * 0.9) * (0.7 + e01 * 0.6);
      em.next()
        .pos(p.x + n.x * 0.04, p.y + n.y * 0.04, p.z + n.z * 0.04)
        .vel(S.a.x * sp, S.a.y * sp + 0.5, S.a.z * sp)
        .life(0.32 + rng() * 0.4, 5.5 + rng() * 3)
        .size(sz * 0.35, sz * 2.5, 0, (rng() - 0.5) * 3.2)
        .colA(d[0] * 1.12, d[1] * 1.10, d[2] * 1.06, 1.0)
        .colB(d[0] * 0.62, d[1] * 0.60, d[2] * 0.58, 0.85)
        .misc(PUFF.DUST0, PUFF.DUST_FRAMES, rng() * 6.28, 0.22);
    }

    // 2) The lingering cloud: slow, large, near-buoyant. This is what makes a
    //    firefight in a concrete building look like a firefight, and it costs
    //    almost nothing because it is three big particles.
    if (fx.cloud > 0.2) {
      const smokeG = this.ps.get('smoke');
      em.begin(smokeG, t);
      const nC = this._n(2.2 * fx.cloud, e01, 1);
      for (let i = 0; i < nC; i++) {
        cone(rng, n, 1.3, S.a, 0.5, i === 0);
        const sp = 0.5 + rng() * 1.1;
        const sz = fx.puffSize * (1.5 + rng() * 1.4) * fx.cloud;
        em.next()
          .pos(p.x + n.x * 0.09, p.y + n.y * 0.09, p.z + n.z * 0.09)
          .vel(S.a.x * sp, S.a.y * sp + 0.28, S.a.z * sp)
          .life(1.5 + rng() * 1.8, 1.6)
          .size(sz * 0.5, sz * 2.6, 0, (rng() - 0.5) * 0.7)
          .colA(d[0], d[1], d[2], 0.95)
          .colB(d[0] * 0.72, d[1] * 0.72, d[2] * 0.74, 0.42)
          .misc(PUFF.SMOKE0, PUFF.SMOKE_FRAMES, rng() * 6.28, -0.02);
      }
    }

    // 3) Chips along the reflection vector, tumbling.
    const debG = this.ps.get('debris');
    em.begin(debG, t);
    const nChip = this._n(7 * fx.chips, e01, 2);
    for (let i = 0; i < nChip; i++) {
      cone(rng, S.refl, 0.55 + graze * 0.5, S.a, 0.8, i === 0);
      const sp = (4 + rng() * 11) * (0.5 + e01);
      const sz = 0.014 + rng() * 0.030;
      em.next()
        .pos(p.x + n.x * 0.02, p.y + n.y * 0.02, p.z + n.z * 0.02)
        .vel(S.a.x * sp, S.a.y * sp + 1.2, S.a.z * sp)
        .life(0.8 + rng() * 0.9, 0.5)
        .size(sz, sz * 0.85, 0, (rng() - 0.5) * 26)
        .colA(cc[0], cc[1], cc[2], 0.9)
        .colB(cc[0] * 0.7, cc[1] * 0.7, cc[2] * 0.7, 1)
        .misc(PUFF.FLECK, 1, rng() * 6.28, 1);
    }

    // 4) A handful of sparks even on stone — the jacket fragments and glows.
    if (fx.sparks > 0.02 && e01 > 0.25) {
      this._sparkBurst(p, n, this._n(4 * fx.sparks, e01, 0), e01, 0.85);
    }
  }

  /* --------------------------------------------------------------- metal --- */
  _metal(p, n, fx, e, e01, graze) {
    const rng = this.ctx.rng;
    const em = this.em;
    const t = this.ps.time;

    // Hot ping flash: two frames of near-white HDR at the contact point. This
    // plus the light is what makes metal read as metal.
    const flashG = this.ps.get('spark');
    em.begin(flashG, t);
    em.next()
      .pos(p.x + n.x * 0.02, p.y + n.y * 0.02, p.z + n.z * 0.02)
      .vel(0, 0, 0)
      .life(0.075, 0)
      .size(0.30 * (0.6 + e01 * 0.8), 0.05, 0, 0)
      .colA(1.0, 0.93, 0.74, 16.0)
      .colB(1.0, 0.52, 0.14, 1)
      .misc(PUFF.GLOW, 1, rng() * 6.28, 0);

    // Spark shower: velocity-stretched GPU sparks along the reflection vector.
    this._sparkBurst(p, n, this._n(26 * fx.sparks, e01, 6), e01, 1.6);

    // Bouncing sparks (CPU). Only a fraction — they are the expensive ones, and
    // a few genuinely bouncing sparks read as "all of them bounce".
    const nB = Math.max(1, Math.round(5 * this.scale * (0.4 + e01)));
    for (let i = 0; i < nB; i++) {
      cone(rng, S.refl, 0.7 + graze * 0.4, S.a, 0.7, i === 0);
      const sp = 5 + rng() * 12;
      this.sparks.spawn(
        p.x + n.x * 0.02, p.y + n.y * 0.02, p.z + n.z * 0.02,
        S.a.x * sp, S.a.y * sp + 1.5, S.a.z * sp,
        0.55 + rng() * 0.85,
        0.026 + rng() * 0.022,
        7 + rng() * 6
      );
    }

    // A wisp of grey — vaporised paint and metal oxide, not a dust cloud.
    const dustG = this.ps.get('dust');
    em.begin(dustG, t);
    const nP = this._n(2, e01, 1);
    for (let i = 0; i < nP; i++) {
      cone(rng, n, 1.1, S.a, 0.6, i === 0);
      const sp = 1.4 + rng() * 2.6;
      const sz = fx.puffSize * (0.8 + rng() * 0.9);
      em.next()
        .pos(p.x + n.x * 0.05, p.y + n.y * 0.05, p.z + n.z * 0.05)
        .vel(S.a.x * sp, S.a.y * sp + 0.6, S.a.z * sp)
        .life(0.35 + rng() * 0.4, 4.5)
        .size(sz * 0.4, sz * 2.0, 0, (rng() - 0.5) * 2)
        .colA(0.60, 0.60, 0.62, 1.0)
        .colB(0.42, 0.42, 0.45, 0.55)
        .misc(PUFF.DUST0, PUFF.DUST_FRAMES, rng() * 6.28, 0.1);
    }

    // Dynamic light — cheap, brief, and it is what puts the impact in the room.
    if (this.lights && e01 > 0.2) {
      S.pos.copy(p).addScaledVector(n, 0.12);
      this.lights.fire(S.pos, 0xffb257, 3.2 + e01 * 5.0, 3.2 + e01 * 2.0, 0.085, 0);
    }
  }

  /** Shared velocity-stretched GPU spark burst. */
  _sparkBurst(p, n, count, e01, sizeMul) {
    if (count <= 0) return;
    const rng = this.ctx.rng;
    const em = this.em;
    em.begin(this.ps.get('spark'), this.ps.time);
    for (let i = 0; i < count; i++) {
      cone(rng, S.refl, 0.85, S.a, 0.55, i === 0);
      const sp = (7 + rng() * 22) * (0.5 + e01 * 0.9);
      const sz = (0.020 + rng() * 0.028) * sizeMul;
      const hot = rng();
      em.next()
        .pos(p.x + n.x * 0.02, p.y + n.y * 0.02, p.z + n.z * 0.02)
        .vel(S.a.x * sp, S.a.y * sp + 1.8, S.a.z * sp)
        .life(0.14 + rng() * 0.42, 3.2 + rng() * 3)
        .size(sz, sz * 0.3, 0.010, 0)
        .colA(1.0, 0.72 + hot * 0.22, 0.28 + hot * 0.30, 6.0 + hot * 8.0)
        .colB(1.0, 0.22, 0.04, 1)
        .misc(PUFF.STREAK, 1, 0, 1.15);
    }
  }

  /* ---------------------------------------------------------------- wood --- */
  _wood(p, n, fx, e, e01) {
    const rng = this.ctx.rng;
    const em = this.em;
    const t = this.ps.time;
    const d = fx.dust;
    const cc = fx.chipCol;

    // Splinters: long, thin, velocity-stretched flecks. Stretch is what makes
    // them read as splinters instead of gravel.
    em.begin(this.ps.get('debris'), t);
    const nS = this._n(12 * fx.chips, e01, 4);
    for (let i = 0; i < nS; i++) {
      cone(rng, S.refl, 0.7, S.a, 0.7, i === 0);
      const sp = (5 + rng() * 13) * (0.5 + e01);
      const sz = 0.012 + rng() * 0.026;
      em.next()
        .pos(p.x + n.x * 0.02, p.y + n.y * 0.02, p.z + n.z * 0.02)
        .vel(S.a.x * sp, S.a.y * sp + 1.6, S.a.z * sp)
        .life(0.9 + rng() * 1.1, 0.75)
        .size(sz, sz * 0.8, 0, (rng() - 0.5) * 34)
        .colA(cc[0] * 1.15, cc[1] * 1.1, cc[2] * 1.05, 0.95)
        .colB(cc[0] * 0.65, cc[1] * 0.6, cc[2] * 0.55, 1)
        .misc(PUFF.FLECK, 1, rng() * 6.28, 1);
    }

    em.begin(this.ps.get('dust'), t);
    const nP = this._n(4, e01, 2);
    for (let i = 0; i < nP; i++) {
      cone(rng, n, 1.0, S.a, 0.7, i === 0);
      const sp = 1.8 + rng() * 3.5;
      const sz = fx.puffSize * (0.7 + rng() * 1.0);
      em.next()
        .pos(p.x + n.x * 0.04, p.y + n.y * 0.04, p.z + n.z * 0.04)
        .vel(S.a.x * sp, S.a.y * sp + 0.4, S.a.z * sp)
        .life(0.5 + rng() * 0.6, 4.0)
        .size(sz * 0.4, sz * 2.2, 0, (rng() - 0.5) * 2.4)
        .colA(d[0] * 1.1, d[1] * 1.05, d[2], 1.0)
        .colB(d[0] * 0.6, d[1] * 0.55, d[2] * 0.5, 0.7)
        .misc(PUFF.DUST0, PUFF.DUST_FRAMES, rng() * 6.28, 0.14);
    }
  }

  /* ------------------------------------------------------- sand and dirt --- */
  _soft(p, n, fx, e, e01) {
    const rng = this.ctx.rng;
    const em = this.em;
    const t = this.ps.time;
    const d = fx.dust;

    // One big soft plume that keeps drifting. No sparks, no sharp chips: the
    // absence of sparks is a large part of what identifies the material.
    em.begin(this.ps.get('dust'), t);
    const nP = this._n(7, e01, 3);
    for (let i = 0; i < nP; i++) {
      cone(rng, n, 0.75, S.a, 0.6, i === 0);
      const sp = (1.6 + rng() * 4.2) * (0.5 + e01 * 0.7);
      const sz = fx.puffSize * (0.8 + rng() * 1.2);
      em.next()
        .pos(p.x + n.x * 0.05, p.y + n.y * 0.05, p.z + n.z * 0.05)
        .vel(S.a.x * sp, S.a.y * sp + 0.9, S.a.z * sp)
        .life(0.9 + rng() * 1.3, 2.4)
        .size(sz * 0.35, sz * 3.0, 0, (rng() - 0.5) * 1.6)
        .colA(d[0] * 1.15, d[1] * 1.1, d[2] * 1.05, 1.0)
        .colB(d[0] * 0.68, d[1] * 0.62, d[2] * 0.55, 0.72)
        .misc(PUFF.DUST0, PUFF.DUST_FRAMES, rng() * 6.28, 0.16);
    }
    // Coarse grains arcing out, dense enough to read as ejecta.
    em.begin(this.ps.get('debris'), t);
    const nG = this._n(9 * fx.chips, e01, 3);
    for (let i = 0; i < nG; i++) {
      cone(rng, n, 0.85, S.a, 0.7, i === 0);
      const sp = (3 + rng() * 8) * (0.5 + e01);
      const sz = 0.008 + rng() * 0.016;
      em.next()
        .pos(p.x + n.x * 0.03, p.y + n.y * 0.03, p.z + n.z * 0.03)
        .vel(S.a.x * sp, S.a.y * sp + 2.4, S.a.z * sp)
        .life(0.7 + rng() * 0.7, 0.35)
        .size(sz, sz, 0, (rng() - 0.5) * 18)
        .colAC(S.col.setRGB(fx.chipCol[0], fx.chipCol[1], fx.chipCol[2]), 0.95)
        .colB(fx.chipCol[0] * 0.6, fx.chipCol[1] * 0.55, fx.chipCol[2] * 0.5, 1)
        .misc(PUFF.FLECK, 1, rng() * 6.28, 1);
    }
    // Lingering low haze, only for bigger hits.
    if (e01 > 0.4) {
      em.begin(this.ps.get('smoke'), t);
      em.next()
        .pos(p.x + n.x * 0.12, p.y + n.y * 0.12, p.z + n.z * 0.12)
        .vel(n.x * 0.4, n.y * 0.4 + 0.2, n.z * 0.4)
        .life(2.2 + rng() * 1.4, 1.5)
        .size(fx.puffSize * 1.2, fx.puffSize * 5.0, 0, (rng() - 0.5) * 0.5)
        .colA(d[0] * 0.95, d[1] * 0.9, d[2] * 0.85, 0.9)
        .colB(d[0] * 0.7, d[1] * 0.68, d[2] * 0.66, 0.30)
        .misc(PUFF.SMOKE0, PUFF.SMOKE_FRAMES, rng() * 6.28, 0.0);
    }
  }

  /* --------------------------------------------------------------- glass --- */
  _glass(p, n, fx, e, e01) {
    const rng = this.ctx.rng;
    const em = this.em;
    const t = this.ps.time;

    // Shard burst: flecks going BOTH ways (glass fails in tension on the far
    // side too), stretched, catching the light hard.
    em.begin(this.ps.get('debris'), t);
    const nS = this._n(16 * fx.chips, e01, 6);
    for (let i = 0; i < nS; i++) {
      const backward = rng() < 0.62;
      S.b.copy(backward ? S.refl : S.dir);
      if (S.b.lengthSq() < 1e-6) S.b.copy(n);
      cone(rng, S.b, 0.9, S.a, 0.6, true);
      const sp = (4 + rng() * 14) * (0.5 + e01);
      const sz = 0.010 + rng() * 0.026;
      em.next()
        .pos(p.x, p.y, p.z)
        .vel(S.a.x * sp, S.a.y * sp + 0.8, S.a.z * sp)
        .life(0.9 + rng() * 1.0, 0.4)
        .size(sz, sz * 0.9, 0.004, (rng() - 0.5) * 40)
        .colA(1.05, 1.12, 1.18, 2.4)
        .colB(0.72, 0.80, 0.85, 1)
        .misc(PUFF.FLECK, 1, rng() * 6.28, 1);
    }

    // Fine glass powder — a brief bright sparkle cloud.
    em.begin(this.ps.get('spark'), t);
    const nD = this._n(10, e01, 4);
    for (let i = 0; i < nD; i++) {
      cone(rng, n, 1.4, S.a, 0.5, i === 0);
      const sp = 2 + rng() * 7;
      em.next()
        .pos(p.x, p.y, p.z)
        .vel(S.a.x * sp, S.a.y * sp, S.a.z * sp)
        .life(0.25 + rng() * 0.4, 4)
        .size(0.010 + rng() * 0.012, 0.002, 0.004, 0)
        .colA(0.92, 1.0, 1.10, 3.2)
        .colB(0.75, 0.85, 0.95, 1)
        .misc(PUFF.GLOW, 1, 0, 1);
    }

    // Progressive shattering: subsequent hits within 0.6 m of the same pane
    // place larger, overlapping crack decals until the pane reads as destroyed.
    const key =
      (Math.round(p.x * 1.6) * 73856093) ^
      (Math.round(p.y * 1.6) * 19349663) ^
      (Math.round(p.z * 1.6) * 83492791);
    let hits = this._glassHits.get(key) || 0;
    hits++;
    if (hits > 6) hits = 6;
    if (this._glassHits.size > 96) {
      // bounded: drop the oldest keys rather than growing without limit
      const k0 = this._glassKeys.shift();
      if (k0 !== undefined) this._glassHits.delete(k0);
    }
    if (!this._glassHits.has(key)) this._glassKeys.push(key);
    this._glassHits.set(key, hits);
    if (hits > 1 && this.decals) {
      for (let i = 1; i < Math.min(hits, 4); i++) {
        S.b.copy(p);
        S.b.x += (rng() - 0.5) * 0.35;
        S.b.y += (rng() - 0.5) * 0.35;
        S.b.z += (rng() - 0.5) * 0.35;
        this.decals.place(S.b, n, 'crack', 0.8 + hits * 0.22);
      }
    }
  }

  /* --------------------------------------------------------------- water --- */
  _water(p, n, fx, e, e01) {
    const rng = this.ctx.rng;
    const em = this.em;
    const t = this.ps.time;

    // Splash crown: a ring of stretched droplets leaving at a shallow angle,
    // plus a vertical column. That silhouette is what reads as "water".
    em.begin(this.ps.get('spark'), t);
    const nC = this._n(18, e01, 8);
    for (let i = 0; i < nC; i++) {
      const a = (i / nC) * Math.PI * 2 + rng() * 0.5;
      const tilt = 0.55 + rng() * 0.5;
      basis(n);
      S.a.copy(n).multiplyScalar(tilt);
      S.a.addScaledVector(S.tan, Math.cos(a) * (1 - tilt * 0.5));
      S.a.addScaledVector(S.bit, Math.sin(a) * (1 - tilt * 0.5));
      S.a.normalize();
      const sp = (2.5 + rng() * 5.5) * (0.6 + e01 * 0.8);
      em.next()
        .pos(p.x, p.y + 0.01, p.z)
        .vel(S.a.x * sp, S.a.y * sp + 1.2, S.a.z * sp)
        .life(0.45 + rng() * 0.5, 0.5)
        .size(0.016 + rng() * 0.030, 0.006, 0.005, 0)
        .colA(0.86, 0.94, 0.98, 1.5)
        .colB(0.70, 0.82, 0.88, 0.9)
        .misc(PUFF.GLOW, 1, 0, 1);
    }
    // The column / crown body as soft alpha puffs.
    em.begin(this.ps.get('dust'), t);
    const nB = this._n(4, e01, 2);
    for (let i = 0; i < nB; i++) {
      cone(rng, n, 0.35, S.a, 0.8, i === 0);
      const sp = 2.4 + rng() * 3.4;
      const sz = fx.puffSize * (0.5 + rng() * 0.7);
      em.next()
        .pos(p.x, p.y + 0.02, p.z)
        .vel(S.a.x * sp, S.a.y * sp + 1.6, S.a.z * sp)
        .life(0.5 + rng() * 0.5, 2.0)
        .size(sz * 0.4, sz * 1.9, 0, (rng() - 0.5) * 1.5)
        .colA(0.88, 0.94, 0.97, 1.25)
        .colB(0.74, 0.82, 0.86, 0.55)
        .misc(PUFF.DUST0, PUFF.DUST_FRAMES, rng() * 6.28, 0.75);
    }
  }

  /* ------------------------------------------------------------- foliage --- */
  _foliage(p, n, fx, e, e01) {
    const rng = this.ctx.rng;
    const em = this.em;
    em.begin(this.ps.get('debris'), this.ps.time);
    const nL = this._n(10 * fx.chips, e01, 4);
    const cc = fx.chipCol;
    for (let i = 0; i < nL; i++) {
      cone(rng, S.refl, 1.2, S.a, 0.5, i === 0);
      const sp = 1.5 + rng() * 4.5;
      const sz = 0.018 + rng() * 0.035;
      em.next()
        .pos(p.x, p.y, p.z)
        .vel(S.a.x * sp, S.a.y * sp + 0.4, S.a.z * sp)
        .life(1.4 + rng() * 1.4, 1.9)
        .size(sz, sz * 1.1, 0, (rng() - 0.5) * 12)
        .colA(cc[0] * 1.2, cc[1] * 1.15, cc[2] * 1.1, 0.9)
        .colB(cc[0] * 0.55, cc[1] * 0.6, cc[2] * 0.45, 1)
        .misc(PUFF.FLECK, 1, rng() * 6.28, 0.35);
    }
  }

  update(dt) {
    this.sparks.update(dt);
  }

  clear() {
    this.sparks.clear();
    this._glassHits.clear();
    this._glassKeys.length = 0;
  }
}

// src/vfx/effects/Ambient.js — atmosphere. The cheapest large win available.
//
// Airborne particulate is one of the "AAA" criteria in the architecture doc, and
// it costs almost nothing:
//
//   * FLOATING DUST MOTES — one 6000-particle FIELD class that wraps around the
//     camera, so it covers the whole level for a fixed budget. Brightness is
//     modulated in the vertex shader by a banded noise perpendicular to the sun,
//     which fakes light shafts: motes light up where a shaft falls and dim in
//     shadow. Instant depth and scale.
//   * FOOTSTEP / SLIDE DUST — kicked up by the player, surface-tinted.
//   * LANDING PUFF — a ring of dust on a hard landing.
//   * NEAR-MISS BULLET CRACK — a fast puff plus a couple of stretched sparks
//     beside the player's head when a round passes close. A real readability cue:
//     you feel the round go past instead of just losing health.
//   * HEAT SHIMMER — a wide, extremely faint, slowly rising distortion-ish plume
//     registered on hot spots (burning wrecks).
//   * EMBERS and WIND-DRIVEN PAPER skittering along the ground.

import * as THREE from 'three';
import { S, basis, cone, surfaceFX } from './common.js';
import { PUFF } from './atlas.js';

const _up = new THREE.Vector3(0, 1, 0);
const _p = new THREE.Vector3();
const _v = new THREE.Vector3();

export class Ambient {
  constructor(ctx, ps, em) {
    this.ctx = ctx;
    this.ps = ps;
    this.em = em;
    this.scale = 1;
    this.fieldSize = new THREE.Vector3(70, 26, 70);
    this._seeded = false;
    this._t = 0;
    this._nextPaper = 1.5;
    this._nextEmber = 0.7;
    // Hot spots that emit shimmer + smoke (burning wrecks). Registered by the
    // level or director via VFXSystem.addHeatSource().
    this.heat = [];
    this._nextHeat = 0;
  }

  setScale(s) {
    this.scale = s;
  }

  /** Fill the mote field once. These particles LOOP forever — spawned, never respawned. */
  seedMotes(bounds) {
    if (this._seeded) return;
    const g = this.ps.get('motes');
    const rng = this.ctx?.rng;
    if (!g || !rng) return;

    if (bounds && !bounds.isEmpty?.()) {
      bounds.getSize(_v);
      this.fieldSize.set(
        Math.min(120, Math.max(40, _v.x * 0.75)),
        Math.min(34, Math.max(14, _v.y * 0.9)),
        Math.min(120, Math.max(40, _v.z * 0.75))
      );
    }
    g.uniforms.uFieldSize.value.copy(this.fieldSize);

    const n = Math.max(400, Math.round(g.capacity * Math.min(1, this.scale)));
    const em = this.em;
    const fs = this.fieldSize;
    for (let i = 0; i < n; i++) {
      // Uniform in the wrap box, centred on origin; the shader re-centres on the
      // camera every frame.
      const x = (rng() - 0.5) * fs.x;
      const y = (rng() - 0.5) * fs.y;
      const z = (rng() - 0.5) * fs.z;
      // Slow lazy drift plus a touch of settling. Long lifetime + LOOP means the
      // trajectory repeats seamlessly.
      const life = 14 + rng() * 22;
      const sp = 0.06 + rng() * 0.20;
      const a = rng() * Math.PI * 2;
      const big = rng() < 0.10; // a few larger, brighter flecks read as fibres
      const sz = big ? 0.030 + rng() * 0.055 : 0.008 + rng() * 0.018;
      // Warm dust in golden-hour light: never neutral grey.
      const warm = 0.85 + rng() * 0.15;
      // Phase offset per mote. LOOP wraps the life fraction forever, so without
      // a spread of spawn times every mote of a given lifetime would restart on
      // the same frame — a visible synchronised blink across the whole field.
      em.begin(g, -rng() * life);
      em.next()
        .pos(x, y, z)
        .vel(Math.cos(a) * sp, -0.012 - rng() * 0.035, Math.sin(a) * sp)
        .life(life, 0, i * 0.017)
        .size(sz, sz * (0.8 + rng() * 0.5), 0, 0)
        .colA(1.0, 0.88 * warm, 0.68 * warm, big ? 2.0 : 1.15)
        .colB(1.0, 0.86, 0.70, big ? 0.55 : 0.34)
        .misc(PUFF.GLOW, 1, 0, 0);
    }
    // A field never dies, so the ring never recycles: pin live to what we filled.
    g.live = n;
    g.markAllDirty();
    this._seeded = true;
  }

  /** Keep the mote wrap box centred on the camera. */
  follow(cameraPos, sunDirWorld) {
    const g = this.ps.get('motes');
    if (!g) return;
    g.uniforms.uFieldCenter.value.copy(cameraPos);
    if (sunDirWorld) g.uniforms.uSunDirW.value.copy(sunDirWorld);
  }

  /* ----------------------------------------------------------- footsteps --- */

  footstep(position, surface, running) {
    const rng = this.ctx?.rng;
    if (!rng || !position) return;
    const fx = surfaceFX(surface);
    // Hard surfaces barely puff; sand and dirt throw up a real cloud.
    const amt = 0.25 + (1 - fx.hard) * 1.6;
    if (amt < 0.3) return;
    const n = Math.max(1, Math.round((running ? 3 : 2) * amt * this.scale));
    const d = fx.dust;
    const em = this.em;
    em.begin(this.ps.get('dust'), this.ps.time);
    for (let i = 0; i < n; i++) {
      const a = rng() * Math.PI * 2;
      const sp = (0.35 + rng() * 0.9) * (running ? 1.6 : 1);
      const sz = 0.10 + rng() * 0.16 * amt;
      em.next()
        .pos(position.x + (rng() - 0.5) * 0.14, position.y + 0.03, position.z + (rng() - 0.5) * 0.14)
        .vel(Math.cos(a) * sp, 0.25 + rng() * 0.4, Math.sin(a) * sp)
        .life(0.7 + rng() * 0.9, 2.4)
        .size(sz * 0.4, sz * 2.6, 0, (rng() - 0.5) * 1.2)
        .colA(d[0] * 1.05, d[1], d[2] * 0.98, 0.95)
        .colB(d[0] * 0.72, d[1] * 0.70, d[2] * 0.66, 0.30)
        .misc(PUFF.DUST0, PUFF.DUST_FRAMES, rng() * 6.28, 0.08);
    }
  }

  /** Dust dragged behind a slide. Called continuously while sliding. */
  slide(position, velocity, surface, dt) {
    const rng = this.ctx?.rng;
    if (!rng || !position) return;
    const fx = surfaceFX(surface);
    const n = Math.max(1, Math.round(2 * this.scale));
    const d = fx.dust;
    const em = this.em;
    const sp0 = velocity ? velocity.length() : 4;
    em.begin(this.ps.get('dust'), this.ps.time);
    for (let i = 0; i < n; i++) {
      const a = rng() * Math.PI * 2;
      const sz = 0.14 + rng() * 0.20;
      // Thrown backward relative to travel — a slide leaves a wake.
      em.next()
        .pos(position.x + (rng() - 0.5) * 0.3, position.y + 0.06, position.z + (rng() - 0.5) * 0.3)
        .vel(
          (velocity ? -velocity.x * 0.12 : 0) + Math.cos(a) * 0.6,
          0.35 + rng() * 0.5,
          (velocity ? -velocity.z * 0.12 : 0) + Math.sin(a) * 0.6
        )
        .life(0.8 + rng() * 1.1, 2.0)
        .size(sz * 0.4, sz * 3.0, 0, (rng() - 0.5) * 1.0)
        .colA(d[0] * 1.05, d[1], d[2] * 0.98, 1.0)
        .colB(d[0] * 0.7, d[1] * 0.68, d[2] * 0.64, 0.34)
        .misc(PUFF.DUST0, PUFF.DUST_FRAMES, rng() * 6.28, 0.06);
    }
  }

  land(position, impact, surface) {
    const rng = this.ctx?.rng;
    if (!rng || !position) return;
    const k = Math.min(1.6, Math.max(0.1, impact / 9));
    if (k < 0.18) return;
    const fx = surfaceFX(surface);
    const d = fx.dust;
    const em = this.em;
    em.begin(this.ps.get('dust'), this.ps.time);
    const n = Math.max(3, Math.round(9 * k * this.scale));
    for (let i = 0; i < n; i++) {
      const a = (i / n) * Math.PI * 2 + rng() * 0.5;
      const sp = (1.6 + rng() * 2.6) * k;
      const sz = (0.14 + rng() * 0.18) * (0.7 + k);
      em.next()
        .pos(position.x + Math.cos(a) * 0.14, position.y + 0.04, position.z + Math.sin(a) * 0.14)
        .vel(Math.cos(a) * sp, 0.35 + rng() * 0.5, Math.sin(a) * sp)
        .life(0.8 + rng() * 1.0, 2.6)
        .size(sz * 0.35, sz * 3.0, 0, (rng() - 0.5) * 1.4)
        .colA(d[0] * 1.08, d[1] * 1.02, d[2], 1.0)
        .colB(d[0] * 0.7, d[1] * 0.68, d[2] * 0.64, 0.34)
        .misc(PUFF.DUST0, PUFF.DUST_FRAMES, rng() * 6.28, 0.08);
    }
  }

  /**
   * Bullet crack: a round passing close to the player's head. `point` is the
   * closest point on the round's path, `dir` its direction.
   */
  nearMiss(point, dir, closeness) {
    const rng = this.ctx?.rng;
    if (!rng || !point) return;
    const k = Math.min(1, Math.max(0.15, closeness));
    const em = this.em;
    // A vapour-trail wisp along the path — very short, very faint, stretched.
    em.begin(this.ps.get('dust'), this.ps.time);
    const n = Math.max(1, Math.round(3 * this.scale));
    for (let i = 0; i < n; i++) {
      _v.copy(dir || _up);
      const t = (i / n - 0.5) * 1.6;
      em.next()
        .pos(point.x + _v.x * t, point.y + _v.y * t, point.z + _v.z * t)
        .vel(_v.x * 1.2 + (rng() - 0.5), _v.y * 1.2 + (rng() - 0.5) * 0.6, _v.z * 1.2 + (rng() - 0.5))
        .life(0.18 + rng() * 0.16, 7.0)
        .size(0.035, 0.20, 0, (rng() - 0.5) * 3)
        .colA(0.90, 0.89, 0.87, 1.5 * k)
        .colB(0.75, 0.75, 0.76, 0.30 * k)
        .misc(PUFF.DUST0, PUFF.DUST_FRAMES, rng() * 6.28, 0.0);
    }
    // Two hot flecks so the crack registers on a bright background too.
    em.begin(this.ps.get('spark'), this.ps.time);
    for (let i = 0; i < 2; i++) {
      _v.copy(dir || _up);
      em.next()
        .pos(point.x, point.y, point.z)
        .vel(_v.x * 12 + rng.gauss(0, 2), _v.y * 12 + rng.gauss(0, 2), _v.z * 12 + rng.gauss(0, 2))
        .life(0.06 + rng() * 0.06, 4)
        .size(0.020, 0.004, 0.012, 0)
        .colA(1.0, 0.92, 0.78, 3.0 * k)
        .colB(1.0, 0.5, 0.2, 1)
        .misc(PUFF.STREAK, 1, 0, 0.2);
    }
  }

  /* ---------------------------------------------------------- heat sources -- */

  addHeat(position, radius = 0.8, strength = 1) {
    if (this.heat.length >= 8) return null;
    const h = { pos: position.clone(), radius, strength, t: 0 };
    this.heat.push(h);
    return h;
  }

  clearHeat() {
    this.heat.length = 0;
  }

  _emitHeat(dt) {
    const rng = this.ctx?.rng;
    if (!rng || this.heat.length === 0) return;
    const em = this.em;
    const t = this.ps.time;

    for (let i = 0; i < this.heat.length; i++) {
      const h = this.heat[i];
      const p = h.pos;

      // Shimmer: very wide, very faint, rising fast. It does not refract (that
      // needs a post pass we do not own) but a low-contrast rising plume over a
      // hot surface reads convincingly as heat haze.
      em.begin(this.ps.get('dust'), t);
      const nS = Math.max(1, Math.round(2 * this.scale * h.strength));
      for (let k = 0; k < nS; k++) {
        const a = rng() * Math.PI * 2;
        const r = rng() * h.radius;
        em.next()
          .pos(p.x + Math.cos(a) * r, p.y + 0.05, p.z + Math.sin(a) * r)
          .vel((rng() - 0.5) * 0.25, 1.5 + rng() * 1.4, (rng() - 0.5) * 0.25)
          .life(1.0 + rng() * 0.9, 1.1)
          .size(h.radius * 0.7, h.radius * 2.4, 0, (rng() - 0.5) * 0.6)
          .colA(1.0, 0.94, 0.86, 0.35)
          .colB(1.0, 0.96, 0.92, 0.10)
          .misc(PUFF.DUST0, PUFF.DUST_FRAMES, rng() * 6.28, -0.06);
      }

      // Drifting black smoke off a burning wreck.
      em.begin(this.ps.get('smoke'), t);
      const nK = Math.max(1, Math.round(1.5 * this.scale * h.strength));
      for (let k = 0; k < nK; k++) {
        const a = rng() * Math.PI * 2;
        const r = rng() * h.radius * 0.7;
        em.next()
          .pos(p.x + Math.cos(a) * r, p.y + 0.2, p.z + Math.sin(a) * r)
          .vel((rng() - 0.5) * 0.5 + 0.35, 1.5 + rng() * 1.2, (rng() - 0.5) * 0.5)
          .life(3.5 + rng() * 3.0, 0.42)
          .size(h.radius * 0.8, h.radius * 5.5, 0, (rng() - 0.5) * 0.5)
          .colA(0.16, 0.145, 0.14, 1.1)
          .colB(0.30, 0.30, 0.31, 0.34)
          .misc(PUFF.SMOKE0, PUFF.SMOKE_FRAMES, rng() * 6.28, -0.11);
      }

      // Embers lifting off the fire.
      if (rng() < 0.5 * this.scale) {
        em.begin(this.ps.get('spark'), t);
        const a = rng() * Math.PI * 2;
        em.next()
          .pos(p.x + Math.cos(a) * h.radius * 0.5, p.y + 0.15, p.z + Math.sin(a) * h.radius * 0.5)
          .vel((rng() - 0.5) * 0.8 + 0.3, 1.8 + rng() * 2.0, (rng() - 0.5) * 0.8)
          .life(1.6 + rng() * 2.2, 0.55)
          .size(0.022 + rng() * 0.020, 0.006, 0.004, 0)
          .colA(1.0, 0.52, 0.14, 5.0 + rng() * 4)
          .colB(0.8, 0.10, 0.02, 1)
          .misc(PUFF.GLOW, 1, 0, -0.25);
      }
    }
  }

  /**
   * Wind-driven paper / light debris skittering along the ground near the player.
   * Deliberately sparse and irregular — constant motion everywhere reads as a
   * screensaver, an occasional scrap catching the wind reads as a place.
   */
  _emitPaper() {
    const rng = this.ctx?.rng;
    const player = this.ctx?.player;
    if (!rng) return;
    const cam = this.ctx?.camera;
    const origin = player?.position || cam?.position;
    if (!origin) return;

    const em = this.em;
    em.begin(this.ps.get('debris'), this.ps.time);
    const a = rng() * Math.PI * 2;
    const r = 6 + rng() * 16;
    const gx = origin.x + Math.cos(a) * r;
    const gz = origin.z + Math.sin(a) * r;
    let gy = origin.y - (player ? 0 : 1.6);
    if (this.ctx?.physics?.groundHeightAt) {
      const h = this.ctx.physics.groundHeightAt(gx, gz, gy + 3);
      if (Number.isFinite(h)) gy = h;
    }
    // Wind direction is stable for the level: scraps all move the same way,
    // which is what makes it read as wind and not as random noise.
    const wa = 0.8;
    const wx = Math.cos(wa);
    const wz = Math.sin(wa);
    const n = 1 + ((rng() * 3) | 0);
    for (let i = 0; i < n; i++) {
      const sp = 2.2 + rng() * 3.4;
      const sz = 0.035 + rng() * 0.065;
      em.next()
        .pos(gx + (rng() - 0.5) * 0.8, gy + 0.05 + rng() * 0.2, gz + (rng() - 0.5) * 0.8)
        .vel(wx * sp + rng.gauss(0, 0.7), 0.7 + rng() * 1.1, wz * sp + rng.gauss(0, 0.7))
        .life(2.2 + rng() * 2.2, 1.35)
        .size(sz, sz * 1.15, 0, (rng() - 0.5) * 9)
        .colA(0.72, 0.68, 0.60, 1.0)
        .colB(0.55, 0.52, 0.47, 0.85)
        .misc(PUFF.FLECK, 1, rng() * 6.28, 0.55);
    }
  }

  update(dt) {
    this._t += dt;
    this._nextPaper -= dt;
    if (this._nextPaper <= 0) {
      this._nextPaper = 1.6 + (this.ctx?.rng ? this.ctx.rng() * 4.5 : 2);
      if (this.scale > 0.35) this._emitPaper();
    }
    this._nextHeat -= dt;
    if (this._nextHeat <= 0) {
      this._nextHeat = 0.10;
      this._emitHeat(dt);
    }
  }
}

// src/vfx/effects/atlas.js — procedurally generated sprite atlases for the VFX
// particle system. No binary assets: every pixel here is computed.
//
// Two pages:
//
//   PAGE A "puffs"  (4x4 cells)
//     0..7   smoke evolution flipbook (billowing puff, dissipating)
//     8..11  dust puff flipbook (softer, flatter, dirtier)
//     12     soft round glow            (spark cores, motes, embers)
//     13     horizontal streak          (velocity-stretched sparks, tracers)
//     14     irregular debris fleck     (chips, splinters, glass shards)
//     15     asymmetric petal flare     (muzzle flash star)
//
//   PAGE B "fire"   (4x4 cells) — 16-frame fireball flipbook with the colour
//     ramp (white -> yellow -> orange -> deep red -> black smoke) BAKED INTO RGB,
//     so a single additive draw already carries the temperature gradient. The
//     per-particle tint then grades the whole thing rather than inventing it.
//
// RGB carries luminance/temperature detail, A carries the coverage mask. Alpha is
// forced to exactly 0 at every cell border, so a quad edge can never show up as a
// faint square — the single most common giveaway of cheap particle work.

import * as THREE from 'three';
import { makeRNG, makeNoise2D } from '../../core/rng.js';

/* ------------------------------------------------------------------ helpers -- */

const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
const smooth = (a, b, t) => {
  if (b === a) return t < a ? 0 : 1;
  let x = (t - a) / (b - a);
  x = clamp01(x);
  return x * x * (3 - 2 * x);
};
const mix = (a, b, t) => a + (b - a) * t;

// Reused across every cell paint. Nothing in this module allocates per-pixel.
const _px = new Float32Array(4);

/**
 * Paint one atlas cell. `fn(u, v, out)` writes r,g,b,a into `out` (0..1).
 * A radial border fade is applied unconditionally afterwards.
 */
function paintCell(buf, atlasSize, col, row, cell, fn) {
  const x0 = col * cell;
  const y0 = row * cell;
  for (let j = 0; j < cell; j++) {
    const v = (j + 0.5) / cell;
    const dy = v - 0.5;
    const rowBase = (y0 + j) * atlasSize;
    for (let i = 0; i < cell; i++) {
      const u = (i + 0.5) / cell;
      const dx = u - 0.5;
      _px[0] = 0;
      _px[1] = 0;
      _px[2] = 0;
      _px[3] = 0;
      fn(u, v, _px);
      const d = Math.sqrt(dx * dx + dy * dy);
      const edge = 1 - smooth(0.435, 0.4995, d);
      const a = clamp01(_px[3]) * edge;
      const p = (rowBase + x0 + i) * 4;
      buf[p] = clamp01(_px[0]) * 255;
      buf[p + 1] = clamp01(_px[1]) * 255;
      buf[p + 2] = clamp01(_px[2]) * 255;
      buf[p + 3] = a * 255;
    }
  }
}

/** Noise sampled on a circle so features wrap seamlessly in the angular domain. */
function polarNoise(noise, ang, freq, off, oct) {
  return noise.fbm(Math.cos(ang) * freq + off, Math.sin(ang) * freq + off * 0.37, oct, 2.07, 0.55);
}

/* ---------------------------------------------------------------- page A ---- */

function smokeFrame(noise, f, frames) {
  // Closure state per frame so the noise domain differs frame to frame and the
  // flipbook reads as a puff *evolving* rather than a puff scaling.
  const t = frames > 1 ? f / (frames - 1) : 0;
  const baseR = mix(0.155, 0.415, Math.pow(t, 0.62));
  const wob = mix(0.30, 0.72, t); // edge breaks up as it dissipates
  const dens = Math.pow(1 - t, 0.55);
  const dz = f * 3.77;
  return (u, v, out) => {
    const dx = u - 0.5;
    const dy = v - 0.5;
    const d = Math.sqrt(dx * dx + dy * dy);
    const ang = Math.atan2(dy, dx);

    // Scalloped silhouette: two angular octaves plus a low-frequency lobe so the
    // puff is never circular.
    const s1 = polarNoise(noise, ang, 1.9, dz, 3);
    const s2 = polarNoise(noise, ang, 4.7, dz + 11.3, 2);
    const R = baseR * (1 + wob * (s1 * 0.7 + s2 * 0.42));

    // Interior billow — this is the difference between "puff" and "grey blob".
    const bl = noise.fbm(dx * 5.2 + dz, dy * 5.2 - dz, 4, 2.11, 0.55) * 0.5 + 0.5;
    let a = 1 - smooth(R * 0.18, R, d);
    a *= 0.42 + bl * 0.92;
    // punch holes in the outer shell as it dissipates
    a *= 1 - smooth(0.35, 1.0, (d / Math.max(1e-4, R)) * (0.35 + t * 0.85)) * (0.25 + t * 0.6);
    a = clamp01(a) * dens;

    // Luminance detail. Warm-neutral, never pure white — cordite smoke is dirty.
    const lum = 0.52 + bl * 0.46 - t * 0.10;
    out[0] = lum * 1.0;
    out[1] = lum * 0.985;
    out[2] = lum * 0.955;
    out[3] = a;
  };
}

function dustFrame(noise, f, frames) {
  const t = frames > 1 ? f / (frames - 1) : 0;
  const baseR = mix(0.19, 0.43, Math.pow(t, 0.5));
  const dens = Math.pow(1 - t, 0.42);
  const dz = 40.5 + f * 5.1;
  return (u, v, out) => {
    const dx = u - 0.5;
    const dy = v - 0.5;
    const d = Math.sqrt(dx * dx + dy * dy);
    const ang = Math.atan2(dy, dx);
    const s1 = polarNoise(noise, ang, 1.35, dz, 3);
    const R = baseR * (1 + 0.42 * s1);
    const gr = noise.fbm(dx * 7.5 + dz, dy * 7.5, 4, 2.2, 0.6) * 0.5 + 0.5;
    let a = 1 - smooth(0.0, R, d);
    a = Math.pow(a, 1.35) * (0.5 + gr * 0.8);
    a = clamp01(a) * dens;
    // grainier, warmer than smoke — pulverised mineral, not combustion product
    const lum = 0.62 + gr * 0.4;
    out[0] = lum;
    out[1] = lum * 0.955;
    out[2] = lum * 0.885;
    out[3] = a;
  };
}

function glowCell(u, v, out) {
  const dx = u - 0.5;
  const dy = v - 0.5;
  const d = Math.sqrt(dx * dx + dy * dy) / 0.44;
  const core = Math.pow(clamp01(1 - d), 2.6);
  const halo = Math.pow(clamp01(1 - d), 1.05) * 0.35;
  out[0] = 1;
  out[1] = 1;
  out[2] = 1;
  out[3] = clamp01(core + halo);
}

function streakCell(u, v, out) {
  const dx = (u - 0.5) / 0.46;
  const dy = (v - 0.5) / 0.085;
  const along = clamp01(1 - Math.abs(dx));
  const across = Math.pow(clamp01(1 - Math.abs(dy)), 1.7);
  // hot head at +x tapering to nothing at -x
  const taper = Math.pow(clamp01((dx + 1) * 0.5), 1.9);
  const head = Math.pow(clamp01(1 - Math.hypot((u - 0.5 - 0.36) / 0.09, (v - 0.5) / 0.09)), 2.0);
  const a = clamp01(along * across * taper * 0.9 + head);
  out[0] = 1;
  out[1] = 1;
  out[2] = 1;
  out[3] = a;
}

function fleckCell(noise) {
  return (u, v, out) => {
    const dx = u - 0.5;
    const dy = v - 0.5;
    const d = Math.sqrt(dx * dx + dy * dy);
    const ang = Math.atan2(dy, dx);
    // Faceted angular radius: chips are polygonal, not round.
    const facets = 6;
    const q = Math.floor((ang / (Math.PI * 2) + 0.5) * facets) / facets;
    const rr = 0.20 + (noise.fbm(q * 9.3 + 77, q * 4.1 - 13, 2, 2, 0.5) * 0.5 + 0.5) * 0.18;
    const a = 1 - smooth(rr * 0.94, rr, d);
    const sh = noise.fbm(dx * 14 + 3, dy * 14 - 5, 3, 2.1, 0.55) * 0.5 + 0.5;
    const lum = 0.35 + sh * 0.7;
    out[0] = lum;
    out[1] = lum * 0.96;
    out[2] = lum * 0.9;
    out[3] = clamp01(a);
  };
}

function flareCell(noise) {
  return (u, v, out) => {
    const dx = u - 0.5;
    const dy = v - 0.5;
    const d = Math.sqrt(dx * dx + dy * dy);
    const ang = Math.atan2(dy, dx);
    // Five asymmetric petals of unequal length. A symmetric star reads as a decal.
    let petal = 0;
    for (let k = 0; k < 5; k++) {
      const th = (k / 5) * Math.PI * 2 + (noise.fbm(k * 3.1, 1.7, 2, 2, 0.5) * 0.55);
      const len = 0.30 + (noise.fbm(k * 7.7 + 21, 5.3, 2, 2, 0.5) * 0.5 + 0.5) * 0.16;
      const w = 0.16 + (noise.fbm(k * 2.3 + 9, 11.1, 2, 2, 0.5) * 0.5 + 0.5) * 0.22;
      let da = ang - th;
      da = Math.atan2(Math.sin(da), Math.cos(da));
      const lobe = Math.pow(clamp01(1 - Math.abs(da) / (w * Math.PI)), 1.6);
      petal = Math.max(petal, lobe * (1 - smooth(len * 0.15, len, d)));
    }
    const core = Math.pow(clamp01(1 - d / 0.16), 2.2);
    const a = clamp01(petal * 0.92 + core);
    out[0] = 1;
    out[1] = mix(0.86, 1.0, core);
    out[2] = mix(0.62, 0.98, core);
    out[3] = a;
  };
}

/* ---------------------------------------------------------------- page B ---- */

// Blackbody-ish ramp, authored in sRGB. Deliberately reaches a dirty near-black
// smoke at the cold end instead of fading to transparent grey.
const FIRE_RAMP = [
  [0.055, 0.048, 0.046],
  [0.30, 0.075, 0.030],
  [0.72, 0.155, 0.030],
  [1.0, 0.36, 0.055],
  [1.0, 0.64, 0.16],
  [1.0, 0.90, 0.52],
  [1.0, 0.985, 0.93],
];

function fireRamp(t, out) {
  const n = FIRE_RAMP.length - 1;
  const x = clamp01(t) * n;
  const i = Math.min(n - 1, Math.floor(x));
  const f = x - i;
  const a = FIRE_RAMP[i];
  const b = FIRE_RAMP[i + 1];
  out[0] = mix(a[0], b[0], f);
  out[1] = mix(a[1], b[1], f);
  out[2] = mix(a[2], b[2], f);
}

function fireFrame(noise, f, frames) {
  const t = frames > 1 ? f / (frames - 1) : 0;
  const baseR = mix(0.135, 0.44, Math.pow(t, 0.5));
  const turb = mix(0.28, 0.95, t);
  const cool = Math.pow(t, 0.8); // whole thing cools as the flipbook advances
  const dens = t < 0.82 ? 1 : 1 - smooth(0.82, 1.0, t) * 0.65;
  const dz = f * 6.13;
  return (u, v, out) => {
    const dx = u - 0.5;
    const dy = v - 0.5;
    const d = Math.sqrt(dx * dx + dy * dy);
    const ang = Math.atan2(dy, dx);

    const s1 = polarNoise(noise, ang, 2.3, dz, 3);
    const s2 = polarNoise(noise, ang, 6.1, dz + 33, 2);
    const R = baseR * (1 + turb * (s1 * 0.62 + s2 * 0.38));

    // 3-octave interior turbulence, advected upward with frame index so the
    // fireball churns instead of pulsing.
    const tb =
      noise.fbm(dx * 6.0 + dz * 0.7, dy * 6.0 - dz * 1.3, 4, 2.13, 0.56) * 0.5 + 0.5;

    let a = 1 - smooth(R * 0.05, R, d);
    a *= 0.35 + tb * 1.05;
    a = clamp01(a) * dens;
    if (a <= 0.001) {
      out[3] = 0;
      return;
    }

    // Temperature: hottest at the core, cooled by frame index and turbulence.
    const radial = clamp01(1 - d / Math.max(1e-4, R));
    let temp = Math.pow(radial, 0.75) * (1.05 - cool * 0.92) + tb * 0.30 - cool * 0.16;
    temp = clamp01(temp);
    fireRamp(temp, out);
    out[3] = a;
  };
}

/* ------------------------------------------------------------------- build -- */

function makeTexture(buf, size, name) {
  const tex = new THREE.DataTexture(buf, size, size, THREE.RGBAFormat, THREE.UnsignedByteType);
  tex.name = name;
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.generateMipmaps = true;
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.anisotropy = 2;
  tex.needsUpdate = true;
  return tex;
}

export const PUFF = {
  SMOKE0: 0,
  SMOKE_FRAMES: 8,
  DUST0: 8,
  DUST_FRAMES: 4,
  GLOW: 12,
  STREAK: 13,
  FLECK: 14,
  FLARE: 15,
  COLS: 4,
  ROWS: 4,
};

export const FIRE = { FRAME0: 0, FRAMES: 16, COLS: 4, ROWS: 4 };

/**
 * Build both atlas pages. `budget` picks the resolution: mipmapping means the
 * cost of a large page is texture memory, not fill rate, so 'high' is cheap.
 */
export function buildVFXAtlas(seed = 0x5eed17, budget = 'high') {
  const rng = makeRNG(seed);
  const noise = makeNoise2D(rng);

  // 768 rather than 1024: cells are 192 px, which after mipmapping is
  // indistinguishable on screen for a billboard, and it cuts atlas synthesis time
  // (the whole thing is fBm per pixel) by nearly half at boot.
  const puffSize = budget === 'low' ? 256 : budget === 'medium' ? 512 : 768;
  const fireSize = budget === 'low' ? 256 : 512;
  const pc = puffSize / PUFF.COLS;
  const fc = fireSize / FIRE.COLS;

  const puffBuf = new Uint8Array(puffSize * puffSize * 4);
  for (let f = 0; f < PUFF.SMOKE_FRAMES; f++) {
    const idx = PUFF.SMOKE0 + f;
    paintCell(puffBuf, puffSize, idx % PUFF.COLS, (idx / PUFF.COLS) | 0, pc,
      smokeFrame(noise, f, PUFF.SMOKE_FRAMES));
  }
  for (let f = 0; f < PUFF.DUST_FRAMES; f++) {
    const idx = PUFF.DUST0 + f;
    paintCell(puffBuf, puffSize, idx % PUFF.COLS, (idx / PUFF.COLS) | 0, pc,
      dustFrame(noise, f, PUFF.DUST_FRAMES));
  }
  paintCell(puffBuf, puffSize, PUFF.GLOW % 4, (PUFF.GLOW / 4) | 0, pc, glowCell);
  paintCell(puffBuf, puffSize, PUFF.STREAK % 4, (PUFF.STREAK / 4) | 0, pc, streakCell);
  paintCell(puffBuf, puffSize, PUFF.FLECK % 4, (PUFF.FLECK / 4) | 0, pc, fleckCell(noise));
  paintCell(puffBuf, puffSize, PUFF.FLARE % 4, (PUFF.FLARE / 4) | 0, pc, flareCell(noise));

  const fireBuf = new Uint8Array(fireSize * fireSize * 4);
  for (let f = 0; f < FIRE.FRAMES; f++) {
    paintCell(fireBuf, fireSize, f % FIRE.COLS, (f / FIRE.COLS) | 0, fc,
      fireFrame(noise, f, FIRE.FRAMES));
  }

  return {
    puff: makeTexture(puffBuf, puffSize, 'vfx.atlas.puff'),
    fire: makeTexture(fireBuf, fireSize, 'vfx.atlas.fire'),
  };
}

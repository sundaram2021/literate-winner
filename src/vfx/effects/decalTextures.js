// src/vfx/effects/decalTextures.js — decal textures the MaterialLibrary does not
// ship: explosion scorch, water ripple, and glass cracking.
//
// MaterialLibrary owns `decal_bullet_concrete`, `decal_bullet_metal` and
// `decal_blood` (all with normal maps) and those are used as-is. These three are
// generated here because they are VFX-only and nothing else in the game needs
// them. Same rules as the library's decals:
//
//   * premultiplied alpha, alpha exactly 0 at the border
//   * a NORMAL MAP so the decal shades itself instead of reading as a sticker
//   * a roughness map so it breaks up the host surface's specular
//
// Pure typed-array synthesis. No canvas, no DOM, no binary data.

import * as THREE from 'three';
import { makeRNG, makeNoise2D } from '../../core/rng.js';

const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
const smooth = (a, b, t) => {
  if (b === a) return t < a ? 0 : 1;
  let x = clamp01((t - a) / (b - a));
  return x * x * (3 - 2 * x);
};
const mix = (a, b, t) => a + (b - a) * t;

/** Sobel a height field into a tangent-space normal map (RGB, 0.5 = flat). */
function normalFrom(height, size, strength, out) {
  for (let j = 0; j < size; j++) {
    const jm = j > 0 ? j - 1 : 0;
    const jp = j < size - 1 ? j + 1 : size - 1;
    for (let i = 0; i < size; i++) {
      const im = i > 0 ? i - 1 : 0;
      const ip = i < size - 1 ? i + 1 : size - 1;
      const dx =
        (height[jm * size + ip] + 2 * height[j * size + ip] + height[jp * size + ip]) -
        (height[jm * size + im] + 2 * height[j * size + im] + height[jp * size + im]);
      const dy =
        (height[jp * size + im] + 2 * height[jp * size + i] + height[jp * size + ip]) -
        (height[jm * size + im] + 2 * height[jm * size + i] + height[jm * size + ip]);
      let nx = -dx * strength;
      let ny = -dy * strength;
      const nz = 1;
      const l = Math.sqrt(nx * nx + ny * ny + nz * nz);
      nx /= l;
      ny /= l;
      const p = (j * size + i) * 4;
      out[p] = (nx * 0.5 + 0.5) * 255;
      out[p + 1] = (ny * 0.5 + 0.5) * 255;
      out[p + 2] = (nz / l * 0.5 + 0.5) * 255;
      out[p + 3] = 255;
    }
  }
}

function texture(buf, size, name, srgb) {
  const t = new THREE.DataTexture(buf, size, size, THREE.RGBAFormat, THREE.UnsignedByteType);
  t.name = name;
  t.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  t.magFilter = THREE.LinearFilter;
  t.minFilter = THREE.LinearMipmapLinearFilter;
  t.generateMipmaps = true;
  t.wrapS = THREE.ClampToEdgeWrapping;
  t.wrapT = THREE.ClampToEdgeWrapping;
  t.needsUpdate = true;
  return t;
}

/** Radial cutoff shared by every decal here — guarantees no visible quad edge. */
function border(u, v) {
  const d = Math.hypot(u - 0.5, v - 0.5);
  return 1 - smooth(0.42, 0.4985, d);
}

/* ------------------------------------------------------------------ scorch -- */
/**
 * A blast scorch is not a black circle. It is a dense sooted core, a ragged
 * mid-zone of partial deposit, and long radial streaks where the pressure wave
 * dragged soot outward across the surface.
 */
export function scorchDecal(size, rng, noise) {
  const albedo = new Uint8Array(size * size * 4);
  const rough = new Uint8Array(size * size * 4);
  const height = new Float32Array(size * size);
  const normal = new Uint8Array(size * size * 4);

  // Streak directions, precomputed so the fill loop stays cheap.
  const STREAKS = 22;
  const sAng = new Float32Array(STREAKS);
  const sLen = new Float32Array(STREAKS);
  const sWid = new Float32Array(STREAKS);
  for (let k = 0; k < STREAKS; k++) {
    sAng[k] = rng() * Math.PI * 2;
    sLen[k] = rng.range(0.20, 0.46);
    sWid[k] = rng.range(0.035, 0.13);
  }

  for (let j = 0; j < size; j++) {
    const v = (j + 0.5) / size;
    for (let i = 0; i < size; i++) {
      const u = (i + 0.5) / size;
      const dx = u - 0.5;
      const dy = v - 0.5;
      const d = Math.hypot(dx, dy);
      const ang = Math.atan2(dy, dx);

      const wob = noise.fbm(Math.cos(ang) * 1.7, Math.sin(ang) * 1.7, 4, 2.1, 0.55);
      const coreR = 0.135 * (1 + wob * 0.42);
      const midR = 0.33 * (1 + wob * 0.30);

      const core = 1 - smooth(coreR * 0.4, coreR * 1.25, d);
      const mid = (1 - smooth(midR * 0.5, midR, d)) * 0.62;

      let streak = 0;
      for (let k = 0; k < STREAKS; k++) {
        let da = ang - sAng[k];
        da = Math.atan2(Math.sin(da), Math.cos(da));
        const lobe = clamp01(1 - Math.abs(da) / (sWid[k] * Math.PI));
        streak = Math.max(streak, lobe * lobe * (1 - smooth(coreR, sLen[k], d)));
      }

      const grain = noise.fbm(u * 8.5, v * 8.5, 5, 2.14, 0.56) * 0.5 + 0.5;
      const patch = noise.fbm(u * 3.1 + 17, v * 3.1 - 9, 4, 2.2, 0.6) * 0.5 + 0.5;

      let a = clamp01(core + mid * (0.35 + patch * 1.1) + streak * 0.55 * (0.3 + grain));
      a = Math.pow(a, 1.15) * border(u, v);

      // Soot is very dark but never pure black (albedo floor ~0.03).
      const soot = mix(0.055, 0.135, grain) - core * 0.02;
      // A halo of heat-bleached, ashy material outside the sooted core.
      const ash = clamp01((1 - core) * mid) * 0.5;
      const r = clamp01(soot + ash * 0.30);
      const g = clamp01(soot * 0.96 + ash * 0.27);
      const b = clamp01(soot * 0.92 + ash * 0.22);

      const p = (j * size + i) * 4;
      // premultiplied
      albedo[p] = r * a * 255;
      albedo[p + 1] = g * a * 255;
      albedo[p + 2] = b * a * 255;
      albedo[p + 3] = a * 255;

      // Soot is matte and dead; the ash halo is slightly less so.
      const rg = clamp01(0.93 - ash * 0.18 + (grain - 0.5) * 0.10);
      rough[p] = rg * 255;
      rough[p + 1] = rg * 255;
      rough[p + 2] = rg * 255;
      rough[p + 3] = a * 255;

      // Very shallow relief: pitting in the core, otherwise flat.
      height[j * size + i] = -core * 0.55 - grain * 0.12 * a;
    }
  }
  normalFrom(height, size, size * 0.02, normal);
  return {
    map: texture(albedo, size, 'vfx.decal.scorch', true),
    normalMap: texture(normal, size, 'vfx.decal.scorch.n', false),
    roughnessMap: texture(rough, size, 'vfx.decal.scorch.r', false),
  };
}

/* ------------------------------------------------------------------ ripple -- */
/**
 * Water ripple: two concentric crests with a thin bright lip. Mostly a normal
 * map — the albedo is nearly clear, so the environment reflection does the work.
 */
export function rippleDecal(size, rng, noise) {
  const albedo = new Uint8Array(size * size * 4);
  const rough = new Uint8Array(size * size * 4);
  const height = new Float32Array(size * size);
  const normal = new Uint8Array(size * size * 4);

  for (let j = 0; j < size; j++) {
    const v = (j + 0.5) / size;
    for (let i = 0; i < size; i++) {
      const u = (i + 0.5) / size;
      const dx = u - 0.5;
      const dy = v - 0.5;
      const d = Math.hypot(dx, dy);
      const ang = Math.atan2(dy, dx);
      const wob = noise.fbm(Math.cos(ang) * 2.4, Math.sin(ang) * 2.4, 3, 2.1, 0.5) * 0.09;

      const r1 = 0.42 + wob;
      const r2 = 0.30 + wob * 0.8;
      const r3 = 0.19 + wob * 0.6;
      const crest = (rr, w) => Math.exp(-((d - rr) * (d - rr)) / (2 * w * w));

      const c1 = crest(r1, 0.028);
      const c2 = crest(r2, 0.036) * 0.7;
      const c3 = crest(r3, 0.045) * 0.4;
      const h = c1 + c2 + c3;

      let a = clamp01(h * 1.35) * border(u, v);
      // A faint white foam lip on the leading crest only.
      const foam = clamp01(c1 * 1.6 - 0.35);
      const l = 0.62 + foam * 0.34;

      const p = (j * size + i) * 4;
      const aa = clamp01(a * (0.30 + foam * 0.85));
      albedo[p] = l * aa * 255;
      albedo[p + 1] = l * 1.01 * aa * 255;
      albedo[p + 2] = l * 1.04 * aa * 255;
      albedo[p + 3] = aa * 255;

      const rg = clamp01(0.12 + foam * 0.5);
      rough[p] = rg * 255;
      rough[p + 1] = rg * 255;
      rough[p + 2] = rg * 255;
      rough[p + 3] = 255;

      height[j * size + i] = h;
    }
  }
  normalFrom(height, size, size * 0.055, normal);
  return {
    map: texture(albedo, size, 'vfx.decal.ripple', true),
    normalMap: texture(normal, size, 'vfx.decal.ripple.n', false),
    roughnessMap: texture(rough, size, 'vfx.decal.ripple.r', false),
  };
}

/* ------------------------------------------------------------------- crack -- */
/**
 * Glass cracking: a punched-out hole, concentric conchoidal rings, and radial
 * fractures that branch. Drawn as line segments into a height field so the
 * normal map gives every crack a real V-groove.
 */
export function crackDecal(size, rng, noise) {
  const albedo = new Uint8Array(size * size * 4);
  const rough = new Uint8Array(size * size * 4);
  const height = new Float32Array(size * size);
  const normal = new Uint8Array(size * size * 4);
  const ink = new Float32Array(size * size);

  const C = size * 0.5;
  const put = (x, y, w, amt) => {
    const r = Math.max(0.7, w);
    const x0 = Math.max(0, Math.floor(x - r));
    const x1 = Math.min(size - 1, Math.ceil(x + r));
    const y0 = Math.max(0, Math.floor(y - r));
    const y1 = Math.min(size - 1, Math.ceil(y + r));
    for (let j = y0; j <= y1; j++) {
      for (let i = x0; i <= x1; i++) {
        const dd = Math.hypot(i + 0.5 - x, j + 0.5 - y) / r;
        if (dd >= 1) continue;
        const val = amt * (1 - dd) * (1 - dd);
        const k = j * size + i;
        if (val > ink[k]) ink[k] = val;
      }
    }
  };
  const seg = (x0, y0, x1, y1, w, amt) => {
    const n = Math.max(2, Math.ceil(Math.hypot(x1 - x0, y1 - y0)));
    for (let s = 0; s <= n; s++) {
      const t = s / n;
      put(mix(x0, x1, t), mix(y0, y1, t), w * (1 - t * 0.35), amt);
    }
  };

  // radial fractures, branching
  const RAD = 11;
  for (let k = 0; k < RAD; k++) {
    let a = (k / RAD) * Math.PI * 2 + rng.gauss(0, 0.16);
    let x = C + Math.cos(a) * size * 0.055;
    let y = C + Math.sin(a) * size * 0.055;
    const total = size * rng.range(0.16, 0.44);
    const steps = 9;
    let w = size * 0.017;
    for (let s = 0; s < steps; s++) {
      const nx = x + Math.cos(a) * (total / steps);
      const ny = y + Math.sin(a) * (total / steps);
      seg(x, y, nx, ny, w, 1);
      // branch
      if (s > 2 && rng.chance(0.30)) {
        const ba = a + rng.sign() * rng.range(0.35, 0.85);
        const bl = total * rng.range(0.15, 0.4);
        seg(nx, ny, nx + Math.cos(ba) * bl, ny + Math.sin(ba) * bl, w * 0.6, 0.75);
      }
      x = nx;
      y = ny;
      a += rng.gauss(0, 0.13);
      w *= 0.88;
    }
  }
  // concentric conchoidal rings
  for (let k = 0; k < 4; k++) {
    const rr = size * (0.075 + k * 0.075) * rng.range(0.9, 1.12);
    const n = 96;
    let px = 0;
    let py = 0;
    for (let s = 0; s <= n; s++) {
      const a = (s / n) * Math.PI * 2;
      const wob = 1 + noise.fbm(Math.cos(a) * 2.2 + k * 5, Math.sin(a) * 2.2, 3, 2.1, 0.5) * 0.22;
      const x = C + Math.cos(a) * rr * wob;
      const y = C + Math.sin(a) * rr * wob;
      if (s > 0) seg(px, py, x, y, size * 0.0085, 0.62 - k * 0.07);
      px = x;
      py = y;
    }
  }

  for (let j = 0; j < size; j++) {
    const v = (j + 0.5) / size;
    for (let i = 0; i < size; i++) {
      const u = (i + 0.5) / size;
      const k = j * size + i;
      const d = Math.hypot(u - 0.5, v - 0.5);
      const hole = 1 - smooth(0.030, 0.060, d);
      const cr = clamp01(ink[k]);

      // Crack faces catch light: bright, near-white, slightly cool.
      let a = clamp01(cr * 0.85 + hole);
      a *= border(u, v);
      const l = mix(0.72, 0.95, cr) * (1 - hole * 0.75);

      const p = k * 4;
      albedo[p] = l * a * 255;
      albedo[p + 1] = l * 1.01 * a * 255;
      albedo[p + 2] = l * 1.05 * a * 255;
      albedo[p + 3] = a * 255;

      const rg = clamp01(0.18 + cr * 0.45 + hole * 0.3);
      rough[p] = rg * 255;
      rough[p + 1] = rg * 255;
      rough[p + 2] = rg * 255;
      rough[p + 3] = 255;

      height[k] = -cr * 0.9 - hole * 1.4;
    }
  }
  normalFrom(height, size, size * 0.03, normal);
  return {
    map: texture(albedo, size, 'vfx.decal.crack', true),
    normalMap: texture(normal, size, 'vfx.decal.crack.n', false),
    roughnessMap: texture(rough, size, 'vfx.decal.crack.r', false),
  };
}

/** Build all three. Called once from DecalManager. */
export function buildVFXDecalTextures(seed = 0xd3ca1, size = 256) {
  const rng = makeRNG(seed);
  const noise = makeNoise2D(rng);
  return {
    scorch: scorchDecal(size, rng, noise),
    ripple: rippleDecal(Math.min(size, 192), rng, noise),
    crack: crackDecal(size, rng, noise),
  };
}

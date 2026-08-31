// src/vfx/effects/common.js — shared scratch, cone sampling and the surface
// response table. Everything here is preallocated: this module is imported by the
// highest-frequency code paths in the game and is not allowed to allocate.

import * as THREE from 'three';

export const S = {
  a: new THREE.Vector3(),
  b: new THREE.Vector3(),
  c: new THREE.Vector3(),
  d: new THREE.Vector3(),
  e: new THREE.Vector3(),
  refl: new THREE.Vector3(),
  tan: new THREE.Vector3(),
  bit: new THREE.Vector3(),
  dir: new THREE.Vector3(),
  pos: new THREE.Vector3(),
  col: new THREE.Color(),
  col2: new THREE.Color(),
  m4: new THREE.Matrix4(),
  q: new THREE.Quaternion(),
};

const _up = new THREE.Vector3(0, 1, 0);
const _side = new THREE.Vector3(1, 0, 0);

/** Build an orthonormal basis around `n` into S.tan / S.bit. */
export function basis(n) {
  S.tan.copy(Math.abs(n.y) > 0.9 ? _side : _up).cross(n);
  if (S.tan.lengthSq() < 1e-8) S.tan.set(1, 0, 0);
  S.tan.normalize();
  S.bit.crossVectors(n, S.tan).normalize();
}

/**
 * Sample a direction inside a cone around `axis`. `spread` is the half-angle in
 * radians; `bias` > 1 pushes samples toward the axis. Writes into `out`.
 * Assumes `basis(axis)` was called (or call with buildBasis = true).
 */
export function cone(rng, axis, spread, out, bias = 1, buildBasis = true) {
  if (buildBasis) basis(axis);
  const r = Math.pow(rng(), bias) * spread;
  const a = rng() * Math.PI * 2;
  const sr = Math.sin(r);
  out.copy(axis).multiplyScalar(Math.cos(r));
  out.addScaledVector(S.tan, Math.cos(a) * sr);
  out.addScaledVector(S.bit, Math.sin(a) * sr);
  return out;
}

/** Reflect `incoming` about `normal` into S.refl (and return it). */
export function reflect(incoming, normal) {
  const d = incoming.dot(normal);
  S.refl.copy(incoming).addScaledVector(normal, -2 * d);
  if (S.refl.lengthSq() < 1e-8) S.refl.copy(normal);
  return S.refl.normalize();
}

/**
 * Canonical surface families -> impact response. All colours authored in sRGB,
 * physically plausible albedo (0.03 .. 0.9), nothing pure white or pure black.
 *
 *  dust      [r,g,b] puff tint
 *  cloud     lingering-cloud strength 0..1
 *  chips     debris fleck count multiplier
 *  sparks    spark count multiplier (0 = none)
 *  wet       splash behaviour
 *  hard      how tight/fast the puff is (hard surfaces spall, soft ones bloom)
 */
export const SURFACE_FX = {
  concrete: { dust: [0.74, 0.72, 0.68], cloud: 1.0, chips: 1.0, sparks: 0.10, hard: 0.9, decal: 'bullet_concrete', puffSize: 0.30, chipCol: [0.52, 0.50, 0.47] },
  brick: { dust: [0.72, 0.55, 0.46], cloud: 0.95, chips: 1.1, sparks: 0.12, hard: 0.85, decal: 'bullet_concrete', puffSize: 0.30, chipCol: [0.55, 0.34, 0.26] },
  plaster: { dust: [0.88, 0.86, 0.82], cloud: 1.35, chips: 0.9, sparks: 0.0, hard: 0.3, decal: 'bullet_plaster', puffSize: 0.42, chipCol: [0.80, 0.78, 0.74] },
  asphalt: { dust: [0.46, 0.45, 0.44], cloud: 0.9, chips: 0.9, sparks: 0.05, hard: 0.7, decal: 'bullet_concrete', puffSize: 0.30, chipCol: [0.22, 0.22, 0.23] },
  gravel: { dust: [0.62, 0.58, 0.52], cloud: 1.0, chips: 1.5, sparks: 0.06, hard: 0.5, decal: 'bullet_sand', puffSize: 0.36, chipCol: [0.42, 0.39, 0.35] },
  metal: { dust: [0.55, 0.56, 0.58], cloud: 0.22, chips: 0.35, sparks: 1.0, hard: 0.95, decal: 'bullet_metal', puffSize: 0.13, chipCol: [0.55, 0.56, 0.58] },
  steel: { dust: [0.52, 0.54, 0.57], cloud: 0.18, chips: 0.30, sparks: 1.3, hard: 1.0, decal: 'bullet_metal', puffSize: 0.12, chipCol: [0.52, 0.54, 0.57] },
  wood: { dust: [0.60, 0.44, 0.28], cloud: 0.55, chips: 1.6, sparks: 0.0, hard: 0.4, decal: 'bullet_wood', puffSize: 0.20, chipCol: [0.44, 0.30, 0.17] },
  glass: { dust: [0.80, 0.85, 0.88], cloud: 0.20, chips: 2.0, sparks: 0.0, hard: 0.3, decal: 'crack', puffSize: 0.12, chipCol: [0.72, 0.80, 0.84] },
  sand: { dust: [0.82, 0.72, 0.52], cloud: 1.6, chips: 0.5, sparks: 0.0, hard: 0.1, decal: 'bullet_sand', puffSize: 0.52, chipCol: [0.68, 0.58, 0.40] },
  sandbag: { dust: [0.72, 0.66, 0.50], cloud: 1.5, chips: 0.6, sparks: 0.0, hard: 0.12, decal: 'bullet_sand', puffSize: 0.46, chipCol: [0.58, 0.52, 0.40] },
  dirt: { dust: [0.52, 0.42, 0.31], cloud: 1.45, chips: 0.8, sparks: 0.0, hard: 0.15, decal: 'bullet_sand', puffSize: 0.48, chipCol: [0.34, 0.27, 0.19] },
  fabric: { dust: [0.55, 0.52, 0.46], cloud: 0.45, chips: 0.3, sparks: 0.0, hard: 0.05, decal: null, puffSize: 0.22, chipCol: [0.45, 0.42, 0.38] },
  rubber: { dust: [0.24, 0.23, 0.23], cloud: 0.35, chips: 0.5, sparks: 0.0, hard: 0.2, decal: 'bullet_concrete', puffSize: 0.18, chipCol: [0.16, 0.16, 0.17] },
  foliage: { dust: [0.42, 0.52, 0.26], cloud: 0.30, chips: 1.8, sparks: 0.0, hard: 0.03, decal: null, puffSize: 0.24, chipCol: [0.30, 0.44, 0.18] },
  water: { dust: [0.72, 0.80, 0.82], cloud: 0.35, chips: 0.0, sparks: 0.0, hard: 0.02, decal: 'ripple', puffSize: 0.30, chipCol: [0.70, 0.80, 0.84] },
  flesh: { dust: [0.42, 0.10, 0.09], cloud: 0.25, chips: 0.0, sparks: 0.0, hard: 0.1, decal: 'blood_pool', puffSize: 0.16, chipCol: [0.35, 0.07, 0.06] },
  default: { dust: [0.68, 0.66, 0.62], cloud: 0.8, chips: 0.9, sparks: 0.08, hard: 0.7, decal: 'bullet_concrete', puffSize: 0.28, chipCol: [0.48, 0.46, 0.43] },
};

export function surfaceFX(name) {
  return SURFACE_FX[name] || SURFACE_FX.default;
}

/** Spark palette — hot iron, authored so the HDR multiplier lands in bloom. */
export const SPARK_HOT = [1.0, 0.86, 0.52];
export const SPARK_COOL = [1.0, 0.30, 0.06];

/** Deterministic 0..1 hash for per-particle variety without touching the rng. */
export function hash01(n) {
  let x = (n * 0x27d4eb2d) >>> 0;
  x ^= x >>> 15;
  x = (x * 0x85ebca6b) >>> 0;
  x ^= x >>> 13;
  return (x >>> 0) / 4294967296;
}

// ---------------------------------------------------------------------------
// props/backdrop.js — everything beyond the play bounds.
//
// The single fastest way to make a map look like a student project is to let the
// player see where the world stops. This module builds three concentric shells,
// all outside the playable 110 x 90 m, all cheap, none of them casting or
// receiving shadows:
//
//   ring 1 (35-95 m out)   the rest of the town: real massing with parapets,
//                          water tanks and roof clutter, still lit properly and
//                          still reading as buildings.
//   ring 2 (110-230 m out) flatter silhouette blocks, plus the minaret and the
//                          mosque dome that give the skyline its landmark.
//   ring 3 (330-520 m out) a low, soft ridge line of desert hills, which the
//                          exponential fog turns into a pure value gradient.
//
// Heights are deliberately uneven and the ring is deliberately gappy — a solid
// even wall of boxes reads as a wall of boxes.
// ---------------------------------------------------------------------------

import * as THREE from 'three';
import {
  uvBox, chamferBox, cylinder, cone, mergeGeos, xf, plane, parapet, Mesher,
  applyVertexColorAO,
} from '../geo.js';
import { waterTank, satDish, antennaMast } from './clutter.js';
import { roofVent } from './urban.js';

/**
 * Sand terrain plate. A single big plane with a low-frequency swell so the ground
 * outside the play area is not a mathematically flat table — that flatness is
 * visible for hundreds of metres and immediately kills the sense of place.
 */
export function desertPlate(rng, size = 900, seg = 46, playHalfX = 60, playHalfZ = 50) {
  const g = plane(size, size, {
    segments: seg,
    height: (x, z) => {
      const r = Math.max(Math.abs(x) / playHalfX, Math.abs(z) / playHalfZ);
      // perfectly flat inside the play area, then rising swells outside it
      const k = Math.max(0, Math.min(1, (r - 1.0) / 2.4));
      const s = Math.sin(x * 0.013) * Math.cos(z * 0.011) * 2.6
        + Math.sin(x * 0.041 + 1.7) * Math.sin(z * 0.033) * 0.9
        + Math.sin(x * 0.006 - 0.5) * 4.2;
      return -0.16 + k * k * (s + 3.0 * k);
    },
  });
  return g;
}

/**
 * A generic town block: massing, parapet, a stepped set-back and roof clutter.
 * `detail` scales how much of the clutter is worth building at this distance.
 */
export function townBlock(rng, w, h, d, detail = 1) {
  const parts = [];
  const mainH = h;
  parts.push(xf(uvBox(w, mainH, d, { uOff: rng() * 4, vOff: rng() * 4, skip: ['ny'] }),
    { pos: [0, mainH / 2, 0] }));
  // parapet ring
  const pH = 0.42 + rng() * 0.3;
  for (const [len, yaw, off] of [
    [w, 0, [0, 0, d / 2 - 0.11]], [w, Math.PI, [0, 0, -d / 2 + 0.11]],
    [d, Math.PI / 2, [w / 2 - 0.11, 0, 0]], [d, -Math.PI / 2, [-w / 2 + 0.11, 0, 0]],
  ]) {
    const p = parapet(len, pH, 0.22, { stone: 1.3 });
    xf(p, { yaw, pos: [off[0], mainH, off[2]] });
    parts.push(p);
  }
  // a set-back upper storey on some blocks — silhouette variety
  if (rng.chance(0.45)) {
    const uw = w * rng.range(0.45, 0.75), ud = d * rng.range(0.5, 0.8);
    const uh = rng.range(1.8, 3.6);
    parts.push(xf(uvBox(uw, uh, ud, { uOff: rng() * 3, skip: ['ny'] }),
      { pos: [rng.range(-1, 1) * (w - uw) * 0.3, mainH + uh / 2, rng.range(-1, 1) * (d - ud) * 0.3] }));
    const p2 = parapet(uw, 0.35, 0.18, { stone: 1.2 });
    xf(p2, { pos: [rng.range(-1, 1) * (w - uw) * 0.3, mainH + uh, rng.range(-1, 1) * (d - ud) * 0.3 + ud / 2 - 0.09] });
    parts.push(p2);
  }
  // punched window grid: recessed boxes, cheaper than real openings and the
  // shadow they cast is what makes a distant facade read as inhabited.
  if (detail > 0.4) {
    const cols = Math.max(1, Math.floor(w / 2.6));
    const rows = Math.max(1, Math.floor((mainH - 1.4) / 2.5));
    for (let c = 0; c < cols; c++) {
      for (let r = 0; r < rows; r++) {
        if (rng.chance(0.16)) continue;
        const y = 1.5 + r * 2.5;
        const x = -w / 2 + (w * (c + 0.5)) / cols;
        for (const [sz, dep] of [[1, d / 2], [-1, -d / 2]]) {
          parts.push(xf(uvBox(0.95, 1.25, 0.24),
            { pos: [x, y, dep - sz * 0.12] }));
        }
      }
    }
  }
  const g = mergeGeos(parts);
  applyVertexColorAO(g, { ground: 0, groundFade: 1.1, groundAmount: 0.35, min: 0.42 });
  return g;
}

/** Flat silhouette slab for the far ring — three quads, no interior detail. */
export function silhouetteBlock(rng, w, h, d) {
  const parts = [xf(uvBox(w, h, d, { uOff: rng() * 5, skip: ['ny'] }), { pos: [0, h / 2, 0] })];
  if (rng.chance(0.6)) {
    parts.push(xf(uvBox(w + 0.5, 0.5, d + 0.5), { pos: [0, h + 0.25, 0] }));
  }
  if (rng.chance(0.35)) {
    const bw = w * rng.range(0.3, 0.6);
    parts.push(xf(uvBox(bw, rng.range(2, 6), d * rng.range(0.4, 0.8)),
      { pos: [rng.range(-0.3, 0.3) * w, h + 2, 0] }));
  }
  return mergeGeos(parts);
}

/**
 * Minaret + mosque dome. The one true landmark on the skyline: a tall vertical
 * against a horizontal town, and the thing that tells the player at a glance
 * where they are in the world.
 */
export function minaret(rng, H = 34) {
  const parts = [];
  const baseH = 5.0, baseW = 4.2;
  parts.push(xf(uvBox(baseW, baseH, baseW, { skip: ['ny'] }), { pos: [0, baseH / 2, 0] }));
  parts.push(xf(uvBox(baseW + 0.5, 0.4, baseW + 0.5), { pos: [0, baseH, 0] }));
  const shaftH = H - baseH - 8;
  parts.push(xf(cone(1.55, 1.28, shaftH, 12, { openEnded: true }), { pos: [0, baseH + shaftH / 2, 0] }));
  // string courses up the shaft — vital scale cue at distance
  for (let i = 1; i < 5; i++) {
    const y = baseH + (shaftH * i) / 5;
    const r = 1.55 - (1.55 - 1.28) * (i / 5);
    parts.push(xf(cone(r + 0.13, r + 0.10, 0.28, 12, { openEnded: true }), { pos: [0, y, 0] }));
  }
  // muezzin gallery
  const gY = baseH + shaftH;
  parts.push(xf(cone(2.5, 2.35, 0.5, 14), { pos: [0, gY + 0.25, 0] }));
  parts.push(xf(cone(2.4, 2.4, 1.15, 14, { openEnded: true }), { pos: [0, gY + 1.05, 0] }));
  for (let i = 0; i < 14; i++) {
    const a = (i / 14) * Math.PI * 2;
    parts.push(xf(uvBox(0.16, 1.0, 0.16), { pos: [Math.cos(a) * 2.28, gY + 1.0, Math.sin(a) * 2.28] }));
  }
  parts.push(xf(cone(2.45, 2.45, 0.2, 14), { pos: [0, gY + 1.7, 0] }));
  // upper stage + cap
  parts.push(xf(cone(1.15, 1.0, 3.6, 12, { openEnded: true }), { pos: [0, gY + 3.5, 0] }));
  parts.push(xf(cone(1.35, 0.05, 3.1, 12, { bottom: false }), { pos: [0, gY + 6.85, 0] }));
  parts.push(xf(cone(0.09, 0.02, 1.3, 6), { pos: [0, gY + 9.0, 0] }));
  const g = mergeGeos(parts);
  applyVertexColorAO(g, { ground: 0, groundFade: 2.0, groundAmount: 0.3, min: 0.5 });
  return g;
}

export function mosqueDome(rng, R = 6.0) {
  const parts = [];
  const wallH = 7.0;
  parts.push(xf(uvBox(R * 2.4, wallH, R * 2.4, { skip: ['ny'] }), { pos: [0, wallH / 2, 0] }));
  parts.push(xf(uvBox(R * 2.6, 0.45, R * 2.6), { pos: [0, wallH, 0] }));
  parts.push(xf(cone(R * 1.05, R * 0.98, 1.1, 16, { openEnded: true }), { pos: [0, wallH + 0.8, 0] }));
  // onion dome from stacked frustums
  const rings = 7;
  const prof = [1.0, 1.06, 1.02, 0.9, 0.7, 0.44, 0.16, 0.0];
  const domeH = R * 1.15;
  for (let i = 0; i < rings; i++) {
    const y0 = wallH + 1.3 + (domeH * i) / rings;
    parts.push(xf(cone(prof[i] * R, prof[i + 1] * R, domeH / rings, 18, { openEnded: true }),
      { pos: [0, y0 + domeH / (rings * 2), 0] }));
  }
  parts.push(xf(cone(0.16, 0.05, 1.5, 8), { pos: [0, wallH + 1.3 + domeH + 0.7, 0] }));
  return mergeGeos(parts);
}

/**
 * Distant hill ridge as a closed fan of triangles around the play space. Very
 * low poly on purpose: at 400 m through fog it is a value, not a shape.
 */
export function hillRing(rng, rInner = 330, rOuter = 560, seg = 84) {
  const m = new Mesher();
  const hs = [];
  for (let i = 0; i < seg; i++) {
    const t = (i / seg) * Math.PI * 2;
    hs.push(
      18 + Math.sin(t * 2.1) * 12 + Math.sin(t * 5.3 + 1.1) * 9
      + Math.sin(t * 11.7 + 2.4) * 4.5 + rng.range(-3, 3),
    );
  }
  const rr = [];
  for (let i = 0; i < seg; i++) rr.push(rInner * (0.86 + 0.3 * (0.5 + 0.5 * Math.sin(i * 1.7))));
  for (let i = 0; i < seg; i++) {
    const j = (i + 1) % seg;
    const a0 = (i / seg) * Math.PI * 2, a1 = (j / seg) * Math.PI * 2;
    const p0 = new THREE.Vector3(Math.cos(a0) * rr[i], hs[i], Math.sin(a0) * rr[i]);
    const p1 = new THREE.Vector3(Math.cos(a1) * rr[j], hs[j], Math.sin(a1) * rr[j]);
    const q0 = new THREE.Vector3(Math.cos(a0) * rOuter, hs[i] * 1.9 + 12, Math.sin(a0) * rOuter);
    const q1 = new THREE.Vector3(Math.cos(a1) * rOuter, hs[j] * 1.9 + 12, Math.sin(a1) * rOuter);
    const f0 = new THREE.Vector3(Math.cos(a0) * (rr[i] - 60), -2, Math.sin(a0) * (rr[i] - 60));
    const f1 = new THREE.Vector3(Math.cos(a1) * (rr[j] - 60), -2, Math.sin(a1) * (rr[j] - 60));
    m.planarQuad(f0, f1, p1, p0);
    m.planarQuad(p0, p1, q1, q0);
  }
  const g = m.geometry();
  g.computeVertexNormals();
  return g;
}

/**
 * Populate the mid ring with real town blocks and dress their roofs. Writes into
 * a Sink so the whole backdrop merges into a handful of draw calls.
 */
export function buildTownRing(sink, rng, opts = {}) {
  const inner = opts.inner || { x: 62, z: 52 };
  const placed = [];
  const mats = ['plaster_wall', 'plaster_wall', 'concrete_wall', 'brick'];
  const N = opts.count || 54;
  for (let i = 0; i < N; i++) {
    const a = (i / N) * Math.PI * 2 + rng.range(-0.03, 0.03);
    const band = rng();
    const rad = 1.0 + band * band * 0.85 + rng.range(0, 0.12);
    const x = Math.cos(a) * inner.x * rad * rng.range(1.0, 1.25);
    const z = Math.sin(a) * inner.z * rad * rng.range(1.0, 1.3);
    if (Math.abs(x) < inner.x * 0.98 && Math.abs(z) < inner.z * 0.98) continue;
    const near = 1 - Math.min(1, (Math.hypot(x, z) - 60) / 120);
    const w = rng.range(7, 17), d = rng.range(7, 16);
    const h = rng.range(4.5, 7) + (rng.chance(0.28) ? rng.range(3, 8) : 0);
    const yaw = rng.range(-0.35, 0.35) + (rng.chance(0.5) ? Math.PI / 2 : 0);
    const mat = rng.pick(mats);
    const g = townBlock(rng, w, h, d, near);
    xf(g, { yaw, pos: [x, -0.1, z] });
    sink.add(mat, g);
    placed.push({ x, z, h, w, d, yaw });
    // roof dressing on the closest ring only
    if (near > 0.55) {
      if (rng.chance(0.5)) {
        sink.inst('bd_tank', 'metal_rusted', () => waterTank(rng), {
          pos: [x + rng.range(-w, w) * 0.25, h, z + rng.range(-d, d) * 0.25], yaw: rng() * 6.28,
        });
      }
      if (rng.chance(0.55)) {
        sink.inst('bd_dish', 'metal_brushed', () => satDish(rng), {
          pos: [x + rng.range(-w, w) * 0.3, h, z + rng.range(-d, d) * 0.3], yaw: rng() * 6.28,
        });
      }
      if (rng.chance(0.35)) {
        sink.inst('bd_mast', 'metal_brushed', () => antennaMast(rng, rng.range(2.4, 4.6)), {
          pos: [x + rng.range(-w, w) * 0.3, h, z + rng.range(-d, d) * 0.3], yaw: rng() * 6.28,
        });
      }
      if (rng.chance(0.7)) {
        sink.inst('bd_vent', 'metal_rusted', () => roofVent(rng), {
          pos: [x + rng.range(-w, w) * 0.3, h, z + rng.range(-d, d) * 0.3], yaw: rng() * 6.28,
        });
      }
    }
  }
  // far silhouette ring
  const M = opts.farCount || 70;
  for (let i = 0; i < M; i++) {
    const a = (i / M) * Math.PI * 2 + rng.range(-0.05, 0.05);
    const rad = rng.range(115, 250);
    const x = Math.cos(a) * rad, z = Math.sin(a) * rad * 1.1;
    const g = silhouetteBlock(rng, rng.range(9, 26), rng.range(4, 13), rng.range(9, 24));
    xf(g, { yaw: rng.range(-0.5, 0.5), pos: [x, -0.3, z] });
    sink.add(rng.chance(0.6) ? 'plaster_wall' : 'concrete_wall', g);
  }
  return placed;
}

// ---------------------------------------------------------------------------
// props/clutter.js — the small stuff that turns a blockout into a place.
//
// Every factory returns either a BufferGeometry (single-material props, ready to
// instance) or a `{ materialName: geometry }` map (multi-material props, placed
// via Sink.instParts). Origins are at the BASE and centred in XZ so a placement
// matrix is just position + yaw.
//
// UVs are in metres throughout — see geo.js.
// ---------------------------------------------------------------------------

import * as THREE from 'three';
import {
  uvBox, chamferBox, cylinder, cone, tube, mergeGeos, xf, uvShift, setColor,
  applyVertexColorAO, sheet, plane, Mesher,
} from '../geo.js';

/* ============================================================ wooden crates */

/**
 * Slatted produce crate. Real crates are frames, not solid cubes: corner posts,
 * horizontal slats with gaps you can see daylight through, and a lid that never
 * quite fits. The gaps are what make a stack of these read as carpentry.
 */
export function crate(rng, w = 0.62, h = 0.5, d = 0.62, opts = {}) {
  const parts = [];
  const post = 0.05;
  for (const sx of [-1, 1]) {
    for (const sz of [-1, 1]) {
      parts.push(xf(uvBox(post, h, post, { uOff: rng() * 2 }),
        { pos: [sx * (w / 2 - post / 2), h / 2, sz * (d / 2 - post / 2)] }));
    }
  }
  const nSlat = opts.slats || 3;
  const slatH = 0.075;
  for (let i = 0; i < nSlat; i++) {
    const y = 0.055 + (i * (h - 0.12)) / Math.max(1, nSlat - 1);
    const jitter = rng.range(-0.012, 0.012);
    parts.push(xf(uvBox(w, slatH, 0.024, { uOff: rng() * 2, vOff: rng() * 2 }),
      { pos: [0, y + jitter, d / 2 - 0.012], euler: [0, 0, rng.range(-0.02, 0.02)] }));
    parts.push(xf(uvBox(w, slatH, 0.024, { uOff: rng() * 2 }), { pos: [0, y, -d / 2 + 0.012] }));
    parts.push(xf(uvBox(0.024, slatH, d - post * 2, { uOff: rng() * 2 }), { pos: [w / 2 - 0.012, y, 0] }));
    parts.push(xf(uvBox(0.024, slatH, d - post * 2, { uOff: rng() * 2 }), { pos: [-w / 2 + 0.012, y, 0] }));
  }
  // base boards
  for (let i = 0; i < 3; i++) {
    parts.push(xf(uvBox(w - 0.02, 0.02, (d - 0.04) / 3.4, { uOff: rng() * 2 }),
      { pos: [0, 0.03, -d / 2 + 0.04 + (i * (d - 0.08)) / 2.4] }));
  }
  if (opts.lid !== false && rng.chance(0.55)) {
    parts.push(xf(uvBox(w + 0.03, 0.026, d + 0.03, { uOff: rng() * 2 }),
      { pos: [rng.range(-0.04, 0.04), h + 0.013, rng.range(-0.04, 0.04)], yaw: rng.range(-0.09, 0.09) }));
  }
  const g = mergeGeos(parts);
  applyVertexColorAO(g, { ground: 0, groundFade: 0.22, groundAmount: 0.5, down: 0.3, min: 0.3 });
  return g;
}

/** Heavy military ammo/supply crate — solid, banded, stencilled. */
export function ammoCrate(rng) {
  const w = 0.92, h = 0.42, d = 0.44;
  const body = chamferBox(w, h, d, 0.02, { uOff: rng() * 2, vOff: rng() * 2 });
  xf(body, { pos: [0, h / 2, 0] });
  const parts = [body];
  for (const sz of [-1, 1]) {
    parts.push(xf(uvBox(w + 0.01, 0.03, 0.05), { pos: [0, h * 0.32, sz * d * 0.29] }));
  }
  const g = mergeGeos(parts);
  applyVertexColorAO(g, { ground: 0, groundFade: 0.2, groundAmount: 0.5, down: 0.25, min: 0.32 });
  const metal = mergeGeos([
    xf(uvBox(0.09, 0.045, 0.02), { pos: [w / 2 - 0.005, h * 0.55, 0], euler: [0, Math.PI / 2, 0] }),
    xf(uvBox(0.09, 0.045, 0.02), { pos: [-w / 2 + 0.005, h * 0.55, 0], euler: [0, Math.PI / 2, 0] }),
    xf(uvBox(0.16, 0.03, 0.025), { pos: [0, h + 0.01, d / 2 - 0.03] }),
  ]);
  return { wood_crate: g, metal_painted: metal };
}

/* ================================================================== barrels */

/**
 * Oil drum. Two rolling hoops and a recessed top rim — the hoops are the whole
 * silhouette, and a drum without them is a cylinder.
 */
export function drum(rng, r = 0.29, h = 0.88) {
  const parts = [];
  parts.push(xf(cylinder(r, h, 16, { openEnded: true, uOff: rng() * 2 }), { pos: [0, h / 2, 0] }));
  for (const f of [0.3, 0.68]) {
    parts.push(xf(cylinder(r + 0.022, 0.05, 16, { openEnded: true }), { pos: [0, h * f, 0] }));
  }
  parts.push(xf(cylinder(r * 0.97, 0.045, 16, { bottom: false }), { pos: [0, h - 0.02, 0] }));
  parts.push(xf(cylinder(r * 0.97, 0.04, 16), { pos: [0, 0.02, 0] }));
  parts.push(xf(cylinder(0.045, 0.03, 8), { pos: [r * 0.55, h + 0.01, 0] }));
  const g = mergeGeos(parts);
  applyVertexColorAO(g, { ground: 0, groundFade: 0.3, groundAmount: 0.55, down: 0.2, min: 0.3 });
  return g;
}

/** Plastic water butt — colour accent, and a different silhouette to the drums. */
export function waterButt(rng) {
  const r = 0.33, h = 0.95;
  const parts = [
    xf(cone(r * 0.92, r, h * 0.86, 14, { openEnded: true }), { pos: [0, h * 0.43, 0] }),
    xf(cone(r, r * 0.72, h * 0.16, 14, { bottom: false }), { pos: [0, h * 0.93, 0] }),
    xf(cylinder(r * 0.5, 0.05, 12), { pos: [0, h * 1.0, 0] }),
  ];
  for (let i = 0; i < 4; i++) {
    parts.push(xf(cylinder(r * (0.94 + i * 0.02), 0.028, 14, { openEnded: true }),
      { pos: [0, 0.16 + i * 0.19, 0] }));
  }
  const g = mergeGeos(parts);
  applyVertexColorAO(g, { ground: 0, groundFade: 0.3, groundAmount: 0.5, min: 0.32 });
  return g;
}

/* ================================================================ sandbags */

/**
 * A single sandbag: a squashed, slightly asymmetric lozenge. The asymmetry and
 * the pinched ends are essential — a symmetric capsule reads as a pill, and a
 * stack of identical pills reads as a texture swatch, not as filled hessian.
 */
export function sandbag(rng, l = 0.52, w = 0.30, h = 0.17) {
  const m = new Mesher();
  const rings = 7, seg = 9;
  const jitter = [];
  for (let i = 0; i <= rings; i++) {
    const row = [];
    for (let k = 0; k <= seg; k++) row.push(1 + rng.range(-0.09, 0.09));
    jitter.push(row);
  }
  const rows = [];
  for (let i = 0; i <= rings; i++) {
    const t = i / rings;
    const x = (t - 0.5) * l;
    // pinched at the ends, fat in the middle, with the seam sagging
    const bulge = Math.pow(Math.sin(t * Math.PI), 0.62);
    const row = [];
    for (let k = 0; k <= seg; k++) {
      const a = (k / seg) * Math.PI * 2;
      const j = jitter[i][k];
      const cy = Math.cos(a), sz = Math.sin(a);
      // flatten the bottom (it is sitting on something) and the top (weight above)
      const flat = 1 - 0.30 * Math.pow(Math.abs(cy), 2.2);
      const y = cy * h * bulge * j * flat + h * 0.5;
      const z = sz * w * 0.5 * bulge * j;
      row.push(m.vert(x, y, z, 0, 1, 0, x + t * 0.1, (k / seg) * 0.9));
    }
    rows.push(row);
  }
  for (let i = 0; i < rings; i++) {
    for (let k = 0; k < seg; k++) {
      m.quad(rows[i][k], rows[i][k + 1], rows[i + 1][k + 1], rows[i + 1][k]);
    }
  }
  // cap the pinched ends
  for (const [i, sgn] of [[0, -1], [rings, 1]]) {
    const cIdx = m.vert((i / rings - 0.5) * l, h * 0.5, 0, sgn, 0, 0, 0.5, 0.5);
    for (let k = 0; k < seg; k++) {
      if (sgn > 0) m.tri(cIdx, rows[i][k], rows[i][k + 1]);
      else m.tri(cIdx, rows[i][k + 1], rows[i][k]);
    }
  }
  const g = m.geometry();
  g.computeVertexNormals();
  applyVertexColorAO(g, { ground: 0, groundFade: h * 1.1, groundAmount: 0.55, min: 0.32 });
  return g;
}

/** A bag that has split and spilled its sand — history, not decoration. */
export function burstSandbag(rng) {
  const bag = sandbag(rng, 0.5, 0.28, 0.11);
  xf(bag, { euler: [0, rng() * 6.28, rng.range(0.1, 0.35)] });
  const spill = plane(0.95, 0.7, {
    segments: 5,
    height: (x, z) => Math.max(0, 0.075 * (1 - Math.hypot(x / 0.48, z / 0.35) ** 1.6)) + 0.004,
  });
  xf(spill, { pos: [0.32, 0, 0] });
  return { sandbag: bag, sand_ground: spill };
}

/* ================================================================= pallets */

export function pallet(rng) {
  const w = 1.2, d = 0.8, h = 0.14;
  const parts = [];
  for (let i = 0; i < 3; i++) {
    parts.push(xf(uvBox(0.1, h - 0.04, d, { uOff: rng() * 2 }),
      { pos: [-w / 2 + 0.05 + i * ((w - 0.1) / 2), (h - 0.04) / 2, 0] }));
  }
  for (let i = 0; i < 6; i++) {
    parts.push(xf(uvBox(w, 0.022, 0.09, { uOff: rng() * 2 }),
      { pos: [0, h - 0.011, -d / 2 + 0.045 + (i * (d - 0.09)) / 5] }));
  }
  for (let i = 0; i < 3; i++) {
    parts.push(xf(uvBox(w, 0.02, 0.1, { uOff: rng() * 2 }),
      { pos: [0, 0.01, -d / 2 + 0.05 + i * ((d - 0.1) / 2)] }));
  }
  const g = mergeGeos(parts);
  applyVertexColorAO(g, { ground: 0, groundFade: 0.12, groundAmount: 0.5, down: 0.35, min: 0.3 });
  return g;
}

/* =================================================================== tyres */

export function tyre(rng, R = 0.34, r = 0.115) {
  const path = [];
  const seg = 14;
  for (let i = 0; i <= seg; i++) {
    const a = (i / seg) * Math.PI * 2;
    path.push(new THREE.Vector3(Math.cos(a) * R, 0, Math.sin(a) * R));
  }
  const g = tube(path, r, 8, {});
  xf(g, { pos: [0, r, 0] });
  applyVertexColorAO(g, { ground: 0, groundFade: 0.2, groundAmount: 0.5, min: 0.28 });
  return g;
}

/* ================================================================== debris */

/** Angular concrete chunk, for instanced rubble scatter. */
export function rubbleChunk(rng, s = 0.3) {
  const g = uvBox(s * rng.range(0.6, 1.5), s * rng.range(0.4, 0.9), s * rng.range(0.6, 1.5), {
    uOff: rng() * 4, vOff: rng() * 4,
  });
  xf(g, { euler: [rng.range(-0.4, 0.4), rng() * 6.28, rng.range(-0.4, 0.4)], pos: [0, s * 0.2, 0] });
  applyVertexColorAO(g, { ground: 0, groundFade: s * 0.9, groundAmount: 0.55, min: 0.3 });
  return g;
}

/** Half brick — the single most common object in a bombed street. */
export function brickChunk(rng) {
  const g = uvBox(rng.range(0.10, 0.22), 0.065, 0.105, { uOff: rng() * 3, vOff: rng() * 3 });
  xf(g, { euler: [rng.range(-0.25, 0.25), rng() * 6.28, rng.range(-0.25, 0.25)], pos: [0, 0.033, 0] });
  applyVertexColorAO(g, { ground: 0, groundFade: 0.07, groundAmount: 0.5, min: 0.3 });
  return g;
}

/** Twisted rebar stub poking out of broken concrete. */
export function rebar(rng, len = 0.8) {
  const path = [];
  const n = 6;
  let x = 0, z = 0;
  for (let i = 0; i <= n; i++) {
    const t = i / n;
    x += rng.range(-0.05, 0.05) * t;
    z += rng.range(-0.05, 0.05) * t;
    path.push(new THREE.Vector3(x, t * len, z));
  }
  return tube(path, 0.011, 5, {});
}

/** Scattered paper / cardboard sheet lying flat with a curled corner. */
export function paperSheet(rng) {
  const w = rng.range(0.16, 0.3), d = rng.range(0.2, 0.34);
  const g = plane(w, d, {
    segments: 3,
    height: (x, z) => 0.004 + Math.max(0, (x / w + 0.5) - 0.6) * 0.09 + Math.max(0, (z / d + 0.5) - 0.7) * 0.06,
  });
  xf(g, { yaw: rng() * 6.28 });
  return g;
}

/** Spent brass. Instanced in the hundreds around the fighting positions. */
export function shellCasing(rng) {
  const g = mergeGeos([
    xf(cylinder(0.0045, 0.039, 6, { bottom: false }), { pos: [0, 0, 0] }),
    xf(cone(0.0045, 0.0038, 0.006, 6), { pos: [0, 0.0225, 0] }),
    xf(cylinder(0.0052, 0.005, 6), { pos: [0, -0.017, 0] }),
  ]);
  xf(g, { euler: [Math.PI / 2 + rng.range(-0.06, 0.06), rng() * 6.28, 0], pos: [0, 0.0046, 0] });
  return g;
}

/**
 * Loose scree — a flat, sparse gravel skirt used at the foot of damaged walls.
 * Cheaper than rubbleChunk instances and reads correctly at grazing angles.
 */
export function screeSkirt(rng, len, width = 0.9, height = 0.11) {
  const g = plane(len, width, {
    segments: Math.max(2, Math.round(len / 0.7)),
    height: (x, z) => {
      const t = 1 - Math.min(1, Math.abs(z) / (width * 0.5));
      return 0.006 + height * Math.pow(t, 1.7) * (0.55 + 0.45 * Math.sin(x * 3.1 + z * 5.7));
    },
  });
  applyVertexColorAO(g, { ground: 0, groundFade: height * 1.4, groundAmount: 0.4, min: 0.4 });
  return g;
}

/* ============================================================== furniture */

/** Toppled wooden chair — one of those props that instantly implies people. */
export function chair(rng) {
  const parts = [];
  const s = 0.42;
  for (const [sx, sz] of [[-1, -1], [1, -1], [-1, 1], [1, 1]]) {
    const back = sz > 0;
    parts.push(xf(uvBox(0.035, back ? 0.86 : 0.44, 0.035, { uOff: rng() * 2 }),
      { pos: [sx * s * 0.42, (back ? 0.86 : 0.44) / 2, sz * s * 0.42] }));
  }
  parts.push(xf(uvBox(s, 0.03, s), { pos: [0, 0.44, 0] }));
  parts.push(xf(uvBox(s - 0.05, 0.09, 0.025), { pos: [0, 0.70, s * 0.42] }));
  parts.push(xf(uvBox(s - 0.05, 0.09, 0.025), { pos: [0, 0.84, s * 0.42] }));
  const g = mergeGeos(parts);
  xf(g, { euler: [rng.range(1.3, 1.7), rng() * 6.28, rng.range(-0.3, 0.3)], pos: [0, 0.2, 0] });
  return g;
}

/** Trestle table with a sagging tarp cover — market stall furniture. */
export function trestleTable(rng) {
  const w = 1.7, d = 0.78, h = 0.78;
  const legs = [];
  for (const sx of [-1, 1]) {
    for (const sz of [-1, 1]) {
      legs.push(xf(uvBox(0.055, h, 0.055, { uOff: rng() * 2 }),
        { pos: [sx * (w / 2 - 0.1), h / 2, sz * (d / 2 - 0.08)], euler: [0, 0, sx * 0.03] }));
    }
  }
  legs.push(xf(uvBox(w - 0.16, 0.04, 0.05), { pos: [0, h * 0.3, d / 2 - 0.08] }));
  legs.push(xf(uvBox(w - 0.16, 0.04, 0.05), { pos: [0, h * 0.3, -d / 2 + 0.08] }));
  for (let i = 0; i < 5; i++) {
    legs.push(xf(uvBox(w, 0.026, d / 5.2, { uOff: rng() * 2, vOff: rng() * 2 }),
      { pos: [0, h + 0.013, -d / 2 + d / 10.4 + (i * d * 0.8) / 4] }));
  }
  const wood = mergeGeos(legs);
  applyVertexColorAO(wood, { ground: 0, groundFade: 0.2, groundAmount: 0.45, down: 0.3, min: 0.32 });
  return wood;
}

/* ============================================================= wall detail */

/** Wall-mounted conduit run with brackets. Kills flat wall syndrome for free. */
export function conduitRun(len, opts = {}) {
  const r = opts.radius || 0.028;
  const parts = [];
  const path = [new THREE.Vector3(-len / 2, 0, 0), new THREE.Vector3(len / 2, 0, 0)];
  parts.push(tube(path, r, 6, {}));
  if (opts.second) parts.push(xf(tube(path, r * 0.7, 6, {}), { pos: [0, -r * 2.4, 0] }));
  const n = Math.max(2, Math.round(len / 1.5));
  for (let i = 0; i < n; i++) {
    const x = -len / 2 + 0.3 + (i * (len - 0.6)) / Math.max(1, n - 1);
    parts.push(xf(uvBox(0.03, r * 2.6, 0.06), { pos: [x, -r * (opts.second ? 1.2 : 0), -0.04] }));
    parts.push(xf(uvBox(0.055, 0.055, 0.02), { pos: [x, -r * (opts.second ? 1.2 : 0), -0.07] }));
  }
  return mergeGeos(parts);
}

/** Junction box / meter cabinet. */
export function junctionBox(rng, w = 0.3, h = 0.4, d = 0.14) {
  const parts = [
    xf(chamferBox(w, h, d, 0.012, {}), { pos: [0, 0, 0] }),
    xf(uvBox(w * 0.82, h * 0.78, 0.012), { pos: [0, 0, d / 2 + 0.004] }),
    xf(cylinder(0.012, 0.09, 6), { pos: [w * 0.3, -h / 2 - 0.04, 0] }),
  ];
  return mergeGeos(parts);
}

/** Air-conditioning unit — grille, fan cowl, drip stain bracket. */
export function acUnit(rng) {
  const w = 0.78, h = 0.56, d = 0.34;
  const body = mergeGeos([
    xf(chamferBox(w, h, d, 0.015, {}), { pos: [0, 0, 0] }),
    xf(uvBox(w * 0.9, 0.03, d * 0.9), { pos: [0, h / 2 + 0.015, 0] }),
    // wall brackets
    xf(uvBox(0.05, 0.05, d * 0.8), { pos: [-w * 0.36, -h / 2 - 0.02, 0] }),
    xf(uvBox(0.05, 0.05, d * 0.8), { pos: [w * 0.36, -h / 2 - 0.02, 0] }),
    xf(uvBox(0.04, 0.28, 0.04), { pos: [-w * 0.36, -h / 2 - 0.16, -d * 0.3], euler: [0.5, 0, 0] }),
    xf(uvBox(0.04, 0.28, 0.04), { pos: [w * 0.36, -h / 2 - 0.16, -d * 0.3], euler: [0.5, 0, 0] }),
  ]);
  const grille = mergeGeos([
    xf(cylinder(w * 0.3, 0.02, 16), { pos: [0, 0, d / 2 + 0.012], euler: [Math.PI / 2, 0, 0] }),
  ]);
  applyVertexColorAO(body, { down: 0.3, min: 0.4 });
  return { metal_painted: body, steel_grate: grille };
}

/** Rooftop water tank on a stand — top-tier silhouette element. */
export function waterTank(rng, r = 0.72, h = 1.15) {
  const legs = [];
  const standH = 0.5;
  for (let i = 0; i < 4; i++) {
    const a = (i / 4) * Math.PI * 2 + Math.PI / 4;
    legs.push(xf(uvBox(0.06, standH, 0.06),
      { pos: [Math.cos(a) * r * 0.72, standH / 2, Math.sin(a) * r * 0.72] }));
  }
  legs.push(xf(uvBox(r * 1.5, 0.05, 0.08), { pos: [0, standH - 0.1, 0] }));
  legs.push(xf(uvBox(0.08, 0.05, r * 1.5), { pos: [0, standH - 0.1, 0] }));
  const tank = mergeGeos([
    xf(cylinder(r, h, 16, { openEnded: true }), { pos: [0, standH + h / 2, 0] }),
    xf(cone(r, r * 0.55, 0.22, 16, { bottom: false }), { pos: [0, standH + h + 0.11, 0] }),
    xf(cylinder(r * 0.99, 0.03, 16), { pos: [0, standH + 0.015, 0] }),
    xf(cylinder(r * 0.24, 0.09, 10), { pos: [0, standH + h + 0.25, 0] }),
    xf(cylinder(r + 0.02, 0.04, 16, { openEnded: true }), { pos: [0, standH + h * 0.45, 0] }),
  ]);
  const outPipe = tube([
    new THREE.Vector3(r * 0.8, standH + 0.12, 0),
    new THREE.Vector3(r * 1.25, standH + 0.12, 0),
    new THREE.Vector3(r * 1.25, 0, 0),
  ], 0.028, 6, {});
  const all = mergeGeos([...legs, tank, outPipe]);
  applyVertexColorAO(all, { ground: 0, groundFade: 0.5, groundAmount: 0.4, down: 0.25, min: 0.35 });
  return all;
}

/** Satellite dish on a pole — cheap, instantly readable, great silhouette. */
export function satDish(rng, r = 0.42) {
  const m = new Mesher();
  const rings = 4, seg = 14;
  const depth = r * 0.32;
  const rows = [];
  for (let i = 0; i <= rings; i++) {
    const rr = (i / rings) * r;
    const y = (rr * rr) / (4 * depth);
    const row = [];
    for (let k = 0; k <= seg; k++) {
      const a = (k / seg) * Math.PI * 2;
      row.push(m.vert(Math.cos(a) * rr, y, Math.sin(a) * rr, 0, -1, 0, Math.cos(a) * rr, Math.sin(a) * rr));
    }
    rows.push(row);
  }
  for (let i = 0; i < rings; i++) {
    for (let k = 0; k < seg; k++) {
      m.quad(rows[i][k], rows[i + 1][k], rows[i + 1][k + 1], rows[i][k + 1]);
      m.quad(rows[i][k + 1], rows[i + 1][k + 1], rows[i + 1][k], rows[i][k]);
    }
  }
  const dish = m.geometry();
  dish.computeVertexNormals();
  const pole = mergeGeos([
    xf(cylinder(0.032, 0.9, 8), { pos: [0, 0.45, 0] }),
    xf(uvBox(0.09, 0.09, 0.03), { pos: [0, 0.02, 0] }),
    xf(tube([new THREE.Vector3(0, 0.9, 0), new THREE.Vector3(0, 0.98, -r * 0.75)], 0.016, 5, {}), {}),
    xf(cylinder(0.045, 0.07, 8), { pos: [0, 0.99, -r * 0.75] }),
  ]);
  const g = mergeGeos([xf(dish, { euler: [1.15, 0, 0], pos: [0, 0.92, 0] }), pole]);
  return g;
}

/** Whip antenna cluster. */
export function antennaMast(rng, h = 3.2) {
  const parts = [
    xf(cone(0.055, 0.03, h, 6), { pos: [0, h / 2, 0] }),
    xf(uvBox(0.22, 0.05, 0.22), { pos: [0, 0.02, 0] }),
  ];
  for (let i = 0; i < 3; i++) {
    const y = h * (0.45 + i * 0.18);
    const a = rng() * 6.28;
    parts.push(xf(cylinder(0.012, 0.55, 5), {
      pos: [Math.cos(a) * 0.02, y, Math.sin(a) * 0.02], euler: [0, a, 1.4],
    }));
  }
  // guy wires
  for (let i = 0; i < 3; i++) {
    const a = (i / 3) * Math.PI * 2;
    parts.push(tube([
      new THREE.Vector3(0, h * 0.82, 0),
      new THREE.Vector3(Math.cos(a) * h * 0.34, h * 0.42, Math.sin(a) * h * 0.34),
      new THREE.Vector3(Math.cos(a) * h * 0.5, 0.05, Math.sin(a) * h * 0.5),
    ], 0.006, 4, {}));
  }
  return mergeGeos(parts);
}

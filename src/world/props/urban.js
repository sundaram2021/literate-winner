// ---------------------------------------------------------------------------
// props/urban.js — market street furniture, facade dressing and the cable web.
//
// Cables and awnings do more for an outdoor map than any other prop class: they
// break up the sky, they layer the frame at every depth, and they cost almost
// nothing. Every catenary here is solved properly (geo.catenary) rather than
// faked with a straight line or a parabola.
// ---------------------------------------------------------------------------

import * as THREE from 'three';
import {
  uvBox, chamferBox, cylinder, cone, tube, pipe, catenary, mergeGeos, xf,
  applyVertexColorAO, sheet, plane, frameRect, balusters, corrugated, Mesher,
} from '../geo.js';

/* ============================================================ market stall */

/**
 * Steel-tube market stall frame with a collapsed corner. Half of these in the
 * map have lost a leg and dropped their canopy, which is what tells the story:
 * this street was trading yesterday and is a battlefield today.
 */
export function stallFrame(rng, w = 2.6, d = 1.7, h = 2.25, collapsed = false) {
  const tubes = [];
  const r = 0.028;
  const legs = [[-1, -1], [1, -1], [-1, 1], [1, 1]];
  const drop = collapsed ? rng.int(0, 3) : -1;
  const hAt = (i) => (i === drop ? h * 0.30 : h);
  legs.forEach(([sx, sz], i) => {
    const hh = hAt(i);
    tubes.push(pipe([
      new THREE.Vector3(sx * w / 2, 0, sz * d / 2),
      new THREE.Vector3(sx * w / 2 + (i === drop ? rng.range(-0.2, 0.2) : 0), hh, sz * d / 2),
    ], r, { radialSeg: 6 }));
  });
  // top rails follow the (possibly dropped) corner heights
  const top = legs.map(([sx, sz], i) => new THREE.Vector3(sx * w / 2, hAt(i), sz * d / 2));
  const rails = [[0, 1], [2, 3], [0, 2], [1, 3]];
  for (const [a, b] of rails) tubes.push(pipe([top[a], top[b]], r * 0.9, { radialSeg: 6 }));
  // lower shelf rail
  for (const [a, b] of [[0, 1], [2, 3]]) {
    tubes.push(pipe([
      new THREE.Vector3(top[a].x, 0.72, top[a].z), new THREE.Vector3(top[b].x, 0.72, top[b].z),
    ], r * 0.8, { radialSeg: 5 }));
  }
  const frame = mergeGeos(tubes);
  applyVertexColorAO(frame, { ground: 0, groundFade: 0.4, groundAmount: 0.4, min: 0.35 });

  // canopy: a sagging sheet pinned to the four (uneven) corners
  const canopy = sheet(w + 0.5, d + 0.4, 0.16, 0.10, 7, 5);
  const pos = canopy.getAttribute('position');
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i), z = pos.getZ(i);
    // bilinear blend of the corner heights so a dropped leg drags the fabric
    const u = Math.min(1, Math.max(0, x / (w + 0.5) + 0.5));
    const v = Math.min(1, Math.max(0, z / (d + 0.4) + 0.5));
    const y00 = hAt(0), y10 = hAt(1), y01 = hAt(2), y11 = hAt(3);
    const y = (y00 * (1 - u) + y10 * u) * (1 - v) + (y01 * (1 - u) + y11 * u) * v;
    pos.setY(i, pos.getY(i) + y + 0.02);
  }
  canopy.computeVertexNormals();
  return { metal_rusted: frame, tarp_fabric: canopy };
}

/**
 * Shop awning over a doorway: two struts, a front bar and a drooping valance.
 * Also the single best foreground-occlusion element in the market — it slices
 * the top of the frame and gives instant depth layering.
 */
export function awning(rng, w = 2.4, proj = 1.25, y = 2.6, collapsed = false) {
  const tilt = collapsed ? rng.range(0.5, 0.9) : 0.22;
  const frontY = y - Math.sin(tilt) * proj;
  const struts = [];
  for (const sx of [-1, 1]) {
    struts.push(pipe([
      new THREE.Vector3(sx * w / 2, y, 0.04),
      new THREE.Vector3(sx * w / 2, frontY, proj),
    ], 0.022, { radialSeg: 5 }));
    struts.push(pipe([
      new THREE.Vector3(sx * w / 2, y - 0.55, 0.04),
      new THREE.Vector3(sx * w / 2, frontY + 0.03, proj * 0.82),
    ], 0.016, { radialSeg: 5 }));
  }
  struts.push(pipe([
    new THREE.Vector3(-w / 2, frontY, proj), new THREE.Vector3(w / 2, frontY, proj),
  ], 0.02, { radialSeg: 5 }));
  const frame = mergeGeos(struts);

  const fab = sheet(w, proj, 0.05, 0.09, 6, 3);
  const pos = fab.getAttribute('position');
  for (let i = 0; i < pos.count; i++) {
    const t = Math.min(1, Math.max(0, pos.getZ(i) / proj + 0.5));
    pos.setY(i, pos.getY(i) + y + (frontY - y) * t);
    pos.setZ(i, t * proj);
  }
  fab.computeVertexNormals();
  // valance: the ragged hanging edge
  const val = sheet(w, 0.34, 0.03, 0.02, 6, 2);
  xf(val, { euler: [Math.PI / 2, 0, 0], pos: [0, frontY - 0.17, proj] });
  return { metal_rusted: frame, tarp_fabric: mergeGeos([fab, val]) };
}

/**
 * Roller shutter, part-open. The corrugation catches the raking sun in bands,
 * which is exactly the kind of high-frequency light/dark that makes a facade
 * read as expensive.
 */
export function rollerShutter(rng, w = 1.9, h = 2.3, open = 0.35) {
  const closed = h * (1 - open);
  const g = corrugated(w, closed, 0.02, 0.13, {});
  xf(g, { euler: [Math.PI / 2, 0, 0], pos: [0, h - closed / 2, 0] });
  const housing = xf(uvBox(w + 0.14, 0.22, 0.2, {}), { pos: [0, h + 0.11, 0.02] });
  const rails = mergeGeos([
    xf(uvBox(0.06, h, 0.1), { pos: [-w / 2 - 0.03, h / 2, 0] }),
    xf(uvBox(0.06, h, 0.1), { pos: [w / 2 + 0.03, h / 2, 0] }),
    xf(uvBox(w, 0.06, 0.12), { pos: [0, h - closed, 0.01] }),
  ]);
  return mergeGeos([g, housing, rails]);
}

/**
 * Painted timber door in its frame. THE colour accent of the market — a
 * saturated teal door in a wall of ochre plaster is what stops the frame being
 * monochrome mud, and it doubles as a wayfinding landmark.
 */
export function door(rng, w = 0.95, h = 2.1) {
  const leaf = mergeGeos([
    xf(uvBox(w - 0.06, h - 0.06, 0.05, { uOff: rng() * 2 }), { pos: [0, h / 2, 0] }),
    // recessed panels
    xf(uvBox(w * 0.36, h * 0.32, 0.012), { pos: [-w * 0.22, h * 0.68, 0.03] }),
    xf(uvBox(w * 0.36, h * 0.32, 0.012), { pos: [w * 0.22, h * 0.68, 0.03] }),
    xf(uvBox(w * 0.36, h * 0.34, 0.012), { pos: [-w * 0.22, h * 0.27, 0.03] }),
    xf(uvBox(w * 0.36, h * 0.34, 0.012), { pos: [w * 0.22, h * 0.27, 0.03] }),
  ]);
  const frame = xf(frameRect(w + 0.1, h + 0.06, 0.08, 0.14), { pos: [0, (h + 0.06) / 2 - 0.03, 0] });
  const g = mergeGeos([leaf, frame]);
  applyVertexColorAO(g, { ground: 0, groundFade: 0.2, groundAmount: 0.35, min: 0.4 });
  const hw = mergeGeos([
    xf(cylinder(0.017, 0.13, 6), { pos: [w * 0.38, h * 0.47, 0.06], euler: [1.57, 0, 0] }),
    xf(uvBox(0.05, 0.11, 0.02), { pos: [w * 0.38, h * 0.47, 0.032] }),
  ]);
  return { wood_plank: g, metal_brushed: hw };
}

/**
 * Window assembly: painted frame, dirty glass, sill with a drip nose, and a
 * lintel. Windows are where an interior sells or fails — a bare hole reads as a
 * hole, and 12 cm of reveal plus a sill reads as a building.
 */
export function window2(rng, w = 1.1, h = 1.35, broken = false) {
  const frame = xf(frameRect(w, h, 0.075, 0.09, { mullion: true, transom: true, transomY: h * 0.16 }), {});
  const sill = mergeGeos([
    xf(chamferBox(w + 0.26, 0.07, 0.24, 0.012, {}), { pos: [0, -h / 2 - 0.035, 0.05] }),
  ]);
  const lintel = xf(chamferBox(w + 0.30, 0.13, 0.16, 0.015, {}), { pos: [0, h / 2 + 0.065, 0.02] });
  const glass = xf(plane(w - 0.14, h - 0.14, {}), { euler: [Math.PI / 2, 0, 0], pos: [0, 0, -0.01] });
  return {
    metal_painted: frame,
    concrete_rough: mergeGeos([sill, lintel]),
    [broken ? 'glass_broken' : 'glass_dirty']: glass,
  };
}

/** Small cantilevered balcony with a rail — vertical interest on a flat facade. */
export function balcony(rng, w = 2.2, proj = 0.85) {
  const slab = xf(chamferBox(w, 0.14, proj, 0.02, {}), { pos: [0, 0, proj / 2] });
  const brackets = [];
  for (const sx of [-1, 1]) {
    brackets.push(xf(uvBox(0.09, 0.4, proj * 0.8),
      { pos: [sx * (w / 2 - 0.14), -0.27, proj * 0.42], euler: [0.55, 0, 0] }));
  }
  const rail = [];
  const rh = 0.95;
  rail.push(xf(balusters(w - 0.1, rh, Math.round((w - 0.1) / 0.14), 0.016, {}),
    { pos: [0, 0.07, proj - 0.05] }));
  rail.push(xf(cylinder(0.026, w - 0.06, 8, { openEnded: true }),
    { pos: [0, rh + 0.07, proj - 0.05], euler: [0, 0, Math.PI / 2] }));
  rail.push(xf(cylinder(0.02, w - 0.06, 8, { openEnded: true }),
    { pos: [0, rh * 0.45, proj - 0.05], euler: [0, 0, Math.PI / 2] }));
  for (const sx of [-1, 1]) {
    rail.push(xf(balusters(proj - 0.1, rh, 5, 0.016, {}),
      { pos: [sx * (w / 2 - 0.05), 0.07, proj / 2], yaw: Math.PI / 2 }));
    rail.push(xf(cylinder(0.026, proj - 0.06, 8, { openEnded: true }),
      { pos: [sx * (w / 2 - 0.05), rh + 0.07, proj / 2 - 0.02], euler: [Math.PI / 2, 0, 0] }));
  }
  const conc = mergeGeos([slab, ...brackets]);
  applyVertexColorAO(conc, { down: 0.35, min: 0.42 });
  return { concrete_rough: conc, metal_rusted: mergeGeos(rail) };
}

/* ============================================================ power & cable */

/**
 * Concrete/timber utility pole with a crossarm, insulators and a service drop.
 * The pole tops are the anchors for the whole overhead cable web.
 */
export function utilityPole(rng, h = 7.2, arms = 2) {
  const parts = [];
  parts.push(xf(cone(0.13, 0.085, h, 8, { uOff: rng() * 2 }), { pos: [0, h / 2, 0] }));
  parts.push(xf(cylinder(0.22, 0.18, 10), { pos: [0, 0.09, 0] }));
  const ins = [];
  for (let a = 0; a < arms; a++) {
    const y = h - 0.35 - a * 0.72;
    const len = 1.5 - a * 0.22;
    parts.push(xf(uvBox(len, 0.09, 0.11, { uOff: rng() * 2 }), { pos: [0, y, 0] }));
    parts.push(xf(uvBox(0.06, 0.32, 0.07), { pos: [len * 0.28, y - 0.2, 0], euler: [0, 0, 0.6] }));
    parts.push(xf(uvBox(0.06, 0.32, 0.07), { pos: [-len * 0.28, y - 0.2, 0], euler: [0, 0, -0.6] }));
    for (const sx of [-1, 0, 1]) {
      if (sx === 0 && a > 0) continue;
      ins.push(xf(cone(0.05, 0.038, 0.11, 8), { pos: [sx * len * 0.44, y + 0.10, 0] }));
      ins.push(xf(cylinder(0.014, 0.09, 6), { pos: [sx * len * 0.44, y + 0.045, 0] }));
    }
  }
  // stray hardware
  parts.push(xf(uvBox(0.2, 0.28, 0.14), { pos: [0.16, h * 0.42, 0.12] }));
  const wood = mergeGeos(parts);
  applyVertexColorAO(wood, { ground: 0, groundFade: 0.6, groundAmount: 0.4, min: 0.36 });
  return { wood_plank: wood, glass_dirty: mergeGeos(ins) };
}

/**
 * A run of sagging power line between two world points. `sag` in metres.
 * Returns one geometry ready to merge into the cable mesh.
 */
export function powerLine(a, b, sag = 0.9, r = 0.018, segs = 14) {
  return tube(catenary(a, b, sag, segs), r, 4, {});
}

/**
 * Severed cable hanging from a fixing: falls almost vertically, then coils on
 * the ground. Reads as damage rather than as decoration and is a superb
 * foreground occluder in a doorway or under the bridge.
 */
export function severedCable(rng, from, len = 3.2, r = 0.016) {
  const pts = [];
  const n = 12;
  const swayA = rng() * 6.28;
  const sway = rng.range(0.15, 0.55);
  for (let i = 0; i <= n; i++) {
    const t = i / n;
    const s = Math.sin(t * 2.1) * sway * t;
    pts.push(new THREE.Vector3(
      from.x + Math.cos(swayA) * s,
      from.y - len * t + Math.sin(t * Math.PI) * 0.06,
      from.z + Math.sin(swayA) * s,
    ));
  }
  return tube(pts, r, 4, {});
}

/* ================================================================= signage */

/**
 * Shop sign / hoarding board on brackets. Uses `emissive_warn` sparingly for a
 * couple of hazard boards; most are painted metal, which is what carries the
 * saturated accent colours.
 */
export function signBoard(rng, w = 1.6, h = 0.5, tilt = 0) {
  const board = xf(uvBox(w, h, 0.035, { uOff: rng() * 2, vOff: rng() * 2 }), {});
  const brk = mergeGeos([
    xf(uvBox(0.04, 0.06, 0.22), { pos: [-w * 0.35, 0, -0.12] }),
    xf(uvBox(0.04, 0.06, 0.22), { pos: [w * 0.35, 0, -0.12] }),
    xf(uvBox(0.06, h * 0.9, 0.03), { pos: [-w * 0.35, 0, -0.23] }),
    xf(uvBox(0.06, h * 0.9, 0.03), { pos: [w * 0.35, 0, -0.23] }),
  ]);
  const g = mergeGeos([board, brk]);
  if (tilt) xf(g, { euler: [0, 0, tilt] });
  return g;
}

/** Hanging perpendicular blade sign — great silhouette against a lit wall. */
export function bladeSign(rng, w = 0.75, h = 1.1) {
  const arm = mergeGeos([
    xf(cylinder(0.022, 0.5, 6), { pos: [0, 0, 0.25], euler: [Math.PI / 2, 0, 0] }),
    xf(uvBox(0.07, 0.07, 0.05), { pos: [0, 0, 0.01] }),
    xf(tube([new THREE.Vector3(0, -0.3, 0.05), new THREE.Vector3(0, -0.02, 0.42)], 0.012, 4, {}), {}),
  ]);
  const board = xf(uvBox(0.03, h, w, { uOff: rng() * 2 }), { pos: [0, -h / 2 - 0.03, 0.28] });
  return mergeGeos([arm, board]);
}

/* ================================================================== lights */

/**
 * Street lamp: raked mast, gooseneck, shade. Non-emissive body; the emissive
 * lens and the actual light are attached separately by the level, and only where
 * a local light genuinely earns its place in the budget.
 */
export function streetLamp(rng, h = 5.4, reach = 1.5) {
  const path = [
    new THREE.Vector3(0, 0, 0),
    new THREE.Vector3(0, h * 0.72, 0),
    new THREE.Vector3(0, h * 0.94, reach * 0.28),
    new THREE.Vector3(reach * 0.55, h, reach * 0.62),
    new THREE.Vector3(reach, h * 0.985, reach),
  ];
  const mast = pipe(path, 0.055, { radialSeg: 7 });
  const base = mergeGeos([
    xf(cone(0.19, 0.13, 0.34, 10), { pos: [0, 0.17, 0] }),
    xf(uvBox(0.09, 0.24, 0.05), { pos: [0.14, 0.4, 0] }),
  ]);
  const head = mergeGeos([
    xf(cone(0.11, 0.2, 0.2, 10, { bottom: false }), { pos: [reach, h * 0.985 - 0.11, reach] }),
  ]);
  const lens = xf(cylinder(0.185, 0.03, 10), { pos: [reach, h * 0.985 - 0.215, reach] });
  return { metal_painted: mergeGeos([mast, base, head]), emissive_warn: lens };
}

/** Bare bulb on a flex, hanging in a market interior or a tunnel. */
export function hangingLamp(rng, dropLen = 0.7) {
  const flex = tube([
    new THREE.Vector3(0, 0, 0),
    new THREE.Vector3(0.02, -dropLen * 0.5, 0.01),
    new THREE.Vector3(0, -dropLen, 0),
  ], 0.008, 4, {});
  const shade = xf(cone(0.16, 0.05, 0.13, 10, { bottom: false }), { pos: [0, -dropLen - 0.05, 0] });
  const bulb = xf(cone(0.055, 0.03, 0.09, 8), { pos: [0, -dropLen - 0.15, 0] });
  return { metal_rusted: mergeGeos([flex, shade]), emissive_warn: bulb };
}

/** Caged emergency lamp for the drainage tunnels. */
export function bulkheadLamp(rng) {
  const body = mergeGeos([
    xf(uvBox(0.12, 0.3, 0.1), { pos: [0, 0, -0.05] }),
    xf(cone(0.115, 0.095, 0.16, 10, { openEnded: true }), { pos: [0, 0, 0.06], euler: [Math.PI / 2, 0, 0] }),
  ]);
  const cage = [];
  for (let i = 0; i < 5; i++) {
    const a = -1.1 + (i / 4) * 2.2;
    cage.push(tube([
      new THREE.Vector3(Math.sin(a) * 0.1, Math.cos(a) * 0.1, 0.0),
      new THREE.Vector3(Math.sin(a) * 0.075, Math.cos(a) * 0.075, 0.14),
    ], 0.006, 4, {}));
  }
  const lens = xf(cylinder(0.088, 0.02, 10), { pos: [0, 0, 0.12], euler: [Math.PI / 2, 0, 0] });
  return { metal_rusted: mergeGeos([body, ...cage]), emissive_warn: lens };
}

/* ============================================================== small kit */

/** Kerb stone run with chamfered top arris and joints between stones. */
export function kerbRun(len, h = 0.14, w = 0.22, stone = 1.0) {
  const n = Math.max(1, Math.round(len / stone));
  const parts = [];
  for (let i = 0; i < n; i++) {
    const sl = len / n - 0.01;
    parts.push(xf(chamferBox(sl, h, w, 0.018, { uOff: i * 0.41, bottom: false }),
      { pos: [-len / 2 + (i + 0.5) * (len / n), h / 2, 0] }));
  }
  const g = mergeGeos(parts);
  applyVertexColorAO(g, { ground: 0, groundFade: 0.09, groundAmount: 0.35, min: 0.45 });
  return g;
}

/** Bollard. Instanced along the market street edge. */
export function bollard(rng, h = 0.72) {
  return mergeGeos([
    xf(cone(0.085, 0.07, h, 10, { uOff: rng() * 2 }), { pos: [0, h / 2, 0] }),
    xf(cone(0.075, 0.03, 0.06, 10, { bottom: false }), { pos: [0, h + 0.03, 0] }),
    xf(cylinder(0.115, 0.05, 10), { pos: [0, 0.025, 0] }),
  ]);
}

/** Storm drain grate set into the road. */
export function drainGrate(rng, w = 0.5, d = 0.7) {
  const frame = mergeGeos([
    xf(uvBox(w + 0.1, 0.05, 0.05), { pos: [0, 0, d / 2 + 0.025] }),
    xf(uvBox(w + 0.1, 0.05, 0.05), { pos: [0, 0, -d / 2 - 0.025] }),
    xf(uvBox(0.05, 0.05, d), { pos: [w / 2 + 0.025, 0, 0] }),
    xf(uvBox(0.05, 0.05, d), { pos: [-w / 2 - 0.025, 0, 0] }),
  ]);
  const bars = [];
  const n = 7;
  for (let i = 0; i < n; i++) {
    bars.push(xf(uvBox(w, 0.03, 0.025), { pos: [0, -0.012, -d / 2 + (d * (i + 0.5)) / n] }));
  }
  return mergeGeos([frame, ...bars]);
}

/** Standpipe / tap on a wall with a puddle stain — implies daily life. */
export function standpipe(rng) {
  return mergeGeos([
    xf(cylinder(0.024, 1.05, 7), { pos: [0, 0.52, 0] }),
    xf(tube([
      new THREE.Vector3(0, 1.02, 0), new THREE.Vector3(0, 1.1, 0),
      new THREE.Vector3(0, 1.1, 0.16), new THREE.Vector3(0, 1.0, 0.18),
    ], 0.018, 5, {}), {}),
    xf(cylinder(0.05, 0.022, 8), { pos: [0, 1.12, 0.02] }),
    xf(uvBox(0.07, 0.07, 0.05), { pos: [0, 0.55, -0.05] }),
    xf(cylinder(0.055, 0.06, 8), { pos: [0, 0.02, 0] }),
  ]);
}

/**
 * Clothes line strung with a few hanging cloths. Cheap, immediately human, and
 * a superb mid-ground occluder that catches rim light beautifully.
 */
export function clothesLine(rng, a, b, sag = 0.35) {
  const path = catenary(a, b, sag, 14);
  const line = tube(path, 0.007, 4, {});
  const cloths = [];
  const n = rng.int(2, 4);
  for (let i = 0; i < n; i++) {
    const t = 0.18 + (i / Math.max(1, n - 1)) * 0.64 + rng.range(-0.05, 0.05);
    const idx = Math.min(path.length - 1, Math.max(0, Math.round(t * (path.length - 1))));
    const p = path[idx];
    const w = rng.range(0.5, 0.85), h = rng.range(0.55, 1.0);
    const c = sheet(w, 0.06, 0.0, 0.0, 3, 1);
    // hang it: rotate the sheet into a vertical drape with a slight twist
    const cp = c.getAttribute('position');
    for (let k = 0; k < cp.count; k++) {
      const x = cp.getX(k), z = cp.getZ(k);
      cp.setXYZ(k, x, -h * (0.5 + z / 0.12) * 0 + (z > 0 ? -h : 0),
        Math.sin(x * 2.2) * 0.05 + z * 0.4);
    }
    const drape = sheet(w, h, 0.05, 0.0, 4, 3);
    xf(drape, { euler: [Math.PI / 2 + rng.range(-0.1, 0.1), rng.range(-0.25, 0.25), 0], pos: [p.x, p.y - h / 2, p.z] });
    cloths.push(drape);
  }
  return { metal_brushed: line, tarp_fabric: mergeGeos(cloths) };
}

/* ============================================================== roof stuff */

/** Roof vent stack. */
export function roofVent(rng, h = 0.55) {
  return mergeGeos([
    xf(cylinder(0.09, h, 10, { openEnded: true }), { pos: [0, h / 2, 0] }),
    xf(cone(0.15, 0.05, 0.12, 10, { bottom: false }), { pos: [0, h + 0.06, 0] }),
    xf(uvBox(0.3, 0.05, 0.3), { pos: [0, 0.025, 0] }),
  ]);
}

/** Rooftop parapet drainage scupper + downpipe. */
export function downpipe(rng, h = 6.0) {
  const parts = [
    tube([new THREE.Vector3(0, h, 0), new THREE.Vector3(0, 0.3, 0)], 0.045, 6, {}),
    xf(tube([
      new THREE.Vector3(0, 0.3, 0), new THREE.Vector3(0, 0.16, 0),
      new THREE.Vector3(0, 0.13, 0.2),
    ], 0.045, 6, {}), {}),
  ];
  const n = Math.max(2, Math.round(h / 1.8));
  for (let i = 0; i < n; i++) {
    const y = 0.6 + (i * (h - 1.0)) / Math.max(1, n - 1);
    parts.push(xf(cylinder(0.058, 0.05, 8, { openEnded: true }), { pos: [0, y, 0] }));
    parts.push(xf(uvBox(0.03, 0.03, 0.09), { pos: [0, y, -0.08] }));
  }
  return mergeGeos(parts);
}

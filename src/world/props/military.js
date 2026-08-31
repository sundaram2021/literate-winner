// ---------------------------------------------------------------------------
// props/military.js — the customs / checkpoint compound kit.
//
// These are the map's hard-cover vocabulary: HESCO gabions, jersey barriers,
// shipping containers, the guard tower and the floodlight masts. They are also
// where most of the map's saturated colour lives (rust-red and faded-blue
// containers, green tarps), deliberately placed on the sun side of the compound
// so they read as accents against the ochre rather than as noise.
// ---------------------------------------------------------------------------

import * as THREE from 'three';
import {
  uvBox, chamferBox, cylinder, cone, tube, pipe, catenary, mergeGeos, xf,
  applyVertexColorAO, sheet, plane, balusters, corrugated, ladder, helix,
  stairs, parapet, Mesher,
} from '../geo.js';
import { sandbag } from './clutter.js';

/* ============================================================ HESCO gabion */

/**
 * HESCO bastion unit: a welded wire mesh cage lined with geotextile and filled
 * with graded fill. Modelled as a slightly bulged fill block (fill always
 * pillows out between the mesh panels) plus the visible wire lattice — that
 * bulge is the read, and a plain box instead of it is the classic tell.
 */
export function hesco(rng, w = 1.4, h = 1.15, d = 1.05) {
  // bulged fill body
  const m = new Mesher();
  const segs = 5;
  const bulge = 0.045;
  const B = (u, v) => Math.sin(u * Math.PI) * Math.sin(v * Math.PI) * bulge;
  const face = (fn, nrm) => {
    const rows = [];
    for (let j = 0; j <= segs; j++) {
      const row = [];
      for (let i = 0; i <= segs; i++) {
        const p = fn(i / segs, j / segs);
        row.push(m.vert(p.x, p.y, p.z, nrm[0], nrm[1], nrm[2], p.x + p.z, p.y));
      }
      rows.push(row);
    }
    for (let j = 0; j < segs; j++) {
      for (let i = 0; i < segs; i++) m.quad(rows[j][i], rows[j][i + 1], rows[j + 1][i + 1], rows[j + 1][i]);
    }
  };
  const hw = w / 2, hd = d / 2;
  face((u, v) => new THREE.Vector3(-hw + u * w, v * h, hd + B(u, v)), [0, 0, 1]);
  face((u, v) => new THREE.Vector3(hw - u * w, v * h, -hd - B(u, v)), [0, 0, -1]);
  face((u, v) => new THREE.Vector3(hw + B(u, v), v * h, hd - u * d), [1, 0, 0]);
  face((u, v) => new THREE.Vector3(-hw - B(u, v), v * h, -hd + u * d), [-1, 0, 0]);
  face((u, v) => new THREE.Vector3(-hw + u * w, h + B(u, v) * 0.6, -hd + v * d), [0, 1, 0]);
  const fill = m.geometry();
  fill.computeVertexNormals();
  applyVertexColorAO(fill, { ground: 0, groundFade: 0.35, groundAmount: 0.45, min: 0.34 });

  // wire cage: vertical + horizontal members on the four sides
  const wires = [];
  const wr = 0.011;
  const nV = 5, nH = 4;
  for (const [ax, off] of [['x', hd + bulge + 0.01], ['x', -hd - bulge - 0.01]]) {
    for (let i = 0; i <= nV; i++) {
      const x = -hw + (w * i) / nV;
      wires.push(tube([new THREE.Vector3(x, 0.02, off), new THREE.Vector3(x, h + 0.01, off)], wr, 4, {}));
    }
    for (let j = 0; j <= nH; j++) {
      const y = 0.04 + (j * (h - 0.06)) / nH;
      wires.push(tube([new THREE.Vector3(-hw, y, off), new THREE.Vector3(hw, y, off)], wr, 4, {}));
    }
  }
  for (const off of [hw + bulge + 0.01, -hw - bulge - 0.01]) {
    for (let i = 0; i <= 4; i++) {
      const z = -hd + (d * i) / 4;
      wires.push(tube([new THREE.Vector3(off, 0.02, z), new THREE.Vector3(off, h + 0.01, z)], wr, 4, {}));
    }
    for (let j = 0; j <= nH; j++) {
      const y = 0.04 + (j * (h - 0.06)) / nH;
      wires.push(tube([new THREE.Vector3(off, y, -hd), new THREE.Vector3(off, y, hd)], wr, 4, {}));
    }
  }
  return { gravel: fill, metal_brushed: mergeGeos(wires) };
}

/* =========================================================== jersey barrier */

/**
 * Precast jersey barrier with the real profile: wide splayed toe, a break at the
 * safety-shape knuckle, then a narrow top. Also lifting eyes and the tapered
 * ends that let them interlock. This silhouette is instantly recognisable and
 * the sloped faces mean it always shows two different values in raking light.
 */
export function jerseyBarrier(rng, len = 2.2) {
  const m = new Mesher();
  // half-profile (x, y) from the ground up the sloped face
  const prof = [
    [0.30, 0.00], [0.30, 0.08], [0.185, 0.33], [0.12, 0.62], [0.115, 0.82],
  ];
  const hl = len / 2;
  const taper = 0.055;
  const P = (x, y, z) => new THREE.Vector3(x, y, z);
  const push = (sx) => {
    for (let i = 0; i < prof.length - 1; i++) {
      const [x0, y0] = prof[i], [x1, y1] = prof[i + 1];
      const a = P(sx * x0, y0, -hl + taper * (1 - y0 / 0.82) * 0);
      const b = P(sx * x1, y1, -hl);
      const c = P(sx * x1, y1, hl);
      const d = P(sx * x0, y0, hl);
      const nx = sx * (y1 - y0), ny = -(x1 - x0) * sx;
      const nl = Math.hypot(nx, ny) || 1;
      const nrm = P(nx / nl * sx * sx, ny / nl, 0);
      const pts = sx > 0 ? [P(a.x, a.y, -hl), b, c, d] : [d, c, b, P(a.x, a.y, -hl)];
      m.planarQuad(pts[0], pts[1], pts[2], pts[3], { normal: nrm, vOff: y0 });
    }
  };
  push(1);
  push(-1);
  // top
  const tw = prof[prof.length - 1][0], th = prof[prof.length - 1][1];
  m.planarQuad(P(-tw, th, -hl), P(tw, th, -hl), P(tw, th, hl), P(-tw, th, hl), { normal: P(0, 1, 0) });
  // ends
  for (const [zz, sgn] of [[hl, 1], [-hl, -1]]) {
    for (let i = 0; i < prof.length - 1; i++) {
      const [x0, y0] = prof[i], [x1, y1] = prof[i + 1];
      const pts = sgn > 0
        ? [P(-x0, y0, zz), P(x0, y0, zz), P(x1, y1, zz), P(-x1, y1, zz)]
        : [P(x0, y0, zz), P(-x0, y0, zz), P(-x1, y1, zz), P(x1, y1, zz)];
      m.planarQuad(pts[0], pts[1], pts[2], pts[3], { normal: P(0, 0, sgn) });
    }
  }
  const g = m.geometry();
  const eyes = [];
  for (const sz of [-1, 1]) {
    eyes.push(xf(cylinder(0.028, 0.09, 8, { openEnded: true }),
      { pos: [0, th + 0.02, sz * len * 0.22], euler: [Math.PI / 2, 0, 0] }));
  }
  const all = mergeGeos([g, ...eyes]);
  applyVertexColorAO(all, { ground: 0, groundFade: 0.3, groundAmount: 0.45, min: 0.33 });
  return all;
}

/* ================================================================ razorwire */

/** Concertina razor wire coil, laid along +X. */
export function razorWire(rng, len = 3.0, r = 0.35) {
  const turns = Math.max(3, Math.round(len / 0.42));
  const g = helix(r, len, turns, 0.009, turns * 9, 3);
  xf(g, { euler: [0, Math.PI / 2, 0], pos: [0, r, 0] });
  // the blades: short cross-bars every so often, which is what makes it read as
  // razor wire rather than as a slinky.
  const blades = [];
  const n = Math.min(40, turns * 3);
  for (let i = 0; i < n; i++) {
    const t = i / n;
    const a = t * turns * Math.PI * 2;
    const x = -len / 2 + len * t;
    blades.push(xf(uvBox(0.012, 0.034, 0.006), {
      pos: [x, r + Math.cos(a) * r, Math.sin(a) * r], euler: [a, 0, 0],
    }));
  }
  return mergeGeos([g, ...blades]);
}

/* =============================================================== container */

/**
 * 20-ft ISO shipping container. The corrugation is real geometry (it must be —
 * it is the entire visual identity of the object), plus corner castings, door
 * gear and a roof with a slight crown. Climbable: the level stacks them and
 * marks the colliders.
 */
export function container(rng, L = 6.06, W = 2.44, H = 2.59) {
  const parts = [];
  const wallT = 0.05;
  // corrugated long sides
  for (const sz of [-1, 1]) {
    const c = corrugated(L - 0.16, H - 0.22, 0.026, 0.30, { thickness: 0.02 });
    xf(c, { euler: [Math.PI / 2, 0, 0], pos: [0, H / 2, sz * (W / 2 - 0.02)] });
    if (sz < 0) xf(c, { euler: [0, Math.PI, 0] });
    parts.push(c);
  }
  // end walls: doors at +X, corrugated panel at -X
  const back = corrugated(W - 0.16, H - 0.22, 0.026, 0.30, { thickness: 0.02 });
  xf(back, { euler: [Math.PI / 2, 0, 0], pos: [0, 0, 0] });
  xf(back, { euler: [0, Math.PI / 2, 0], pos: [-L / 2 + 0.02, H / 2, 0] });
  parts.push(back);
  // door leaves
  for (const sz of [-1, 1]) {
    const leaf = corrugated((W - 0.2) / 2, H - 0.26, 0.02, 0.22, { thickness: 0.02 });
    xf(leaf, { euler: [Math.PI / 2, 0, 0] });
    xf(leaf, { euler: [0, -Math.PI / 2, 0], pos: [L / 2 - 0.02, H / 2, sz * (W - 0.2) / 4] });
    parts.push(leaf);
  }
  // frame rails + corner posts + castings
  const rail = 0.09;
  for (const sy of [rail / 2, H - rail / 2]) {
    for (const sz of [-1, 1]) {
      parts.push(xf(uvBox(L, rail, rail), { pos: [0, sy, sz * (W / 2 - rail / 2)] }));
    }
    for (const sx of [-1, 1]) {
      parts.push(xf(uvBox(rail, rail, W - rail * 2), { pos: [sx * (L / 2 - rail / 2), sy, 0] }));
    }
  }
  for (const sx of [-1, 1]) {
    for (const sz of [-1, 1]) {
      parts.push(xf(uvBox(rail, H, rail),
        { pos: [sx * (L / 2 - rail / 2), H / 2, sz * (W / 2 - rail / 2)] }));
      for (const sy of [0.08, H - 0.08]) {
        parts.push(xf(chamferBox(0.17, 0.16, 0.15, 0.02, {}),
          { pos: [sx * (L / 2 - 0.085), sy, sz * (W / 2 - 0.075)] }));
      }
    }
  }
  // roof with a crown so it does not read as a perfectly flat lid
  parts.push(xf(plane(L - 0.16, W - 0.16, {
    segments: 4,
    height: (x, z) => 0.035 * (1 - (z / (W * 0.5)) ** 2),
  }), { pos: [0, H - 0.05, 0] }));
  // floor underside
  parts.push(xf(plane(L - 0.16, W - 0.16, { flip: true }), { pos: [0, 0.06, 0] }));

  const body = mergeGeos(parts);
  applyVertexColorAO(body, { ground: 0, groundFade: 0.4, groundAmount: 0.4, min: 0.36 });

  // door hardware in a different material so it catches a hot specular
  const gear = [];
  for (const sz of [-1, 1]) {
    for (const off of [0.28, 0.62]) {
      const zz = sz * (W / 2 - 0.1) * off;
      gear.push(xf(cylinder(0.025, H - 0.4, 7, { openEnded: true }),
        { pos: [L / 2 + 0.03, H / 2, zz] }));
      gear.push(xf(uvBox(0.1, 0.13, 0.06), { pos: [L / 2 + 0.05, H * 0.52, zz] }));
      gear.push(xf(uvBox(0.05, 0.05, 0.16), { pos: [L / 2 + 0.03, H * 0.86, zz] }));
      gear.push(xf(uvBox(0.05, 0.05, 0.16), { pos: [L / 2 + 0.03, H * 0.14, zz] }));
    }
  }
  return { metal_painted: body, metal_rusted: mergeGeos(gear) };
}

/* ============================================================== guard tower */

/**
 * Timber-and-steel observation tower. Splayed legs (a vertical-legged tower
 * looks like scaffolding), cross bracing on every bay, a sandbagged platform
 * with an open firing slot toward the canal, and a corrugated pitched roof for
 * the silhouette. Returns parts + the metadata the level needs to author the
 * platform collider and the ladder climb link.
 */
export function guardTower(rng, opts = {}) {
  const H = opts.height == null ? 7.0 : opts.height;
  const base = opts.base == null ? 3.0 : opts.base;
  const top = opts.top == null ? 2.5 : opts.top;
  const wood = [];
  const metal = [];
  const legs = [[-1, -1], [1, -1], [-1, 1], [1, 1]];
  const legAt = (sx, sz, y) => {
    const t = y / H;
    const s = (base * (1 - t) + top * t) / 2;
    return new THREE.Vector3(sx * s, y, sz * s);
  };
  for (const [sx, sz] of legs) {
    wood.push(pipe([legAt(sx, sz, -0.1), legAt(sx, sz, H)], 0.075, { radialSeg: 6 }));
  }
  // horizontal ring beams + X bracing per bay
  const bays = 3;
  for (let b = 0; b <= bays; b++) {
    const y = (b / bays) * H;
    for (let i = 0; i < 4; i++) {
      const a = legs[i], c = legs[(i === 0 ? 1 : i === 1 ? 3 : i === 3 ? 2 : 0)];
      wood.push(pipe([legAt(a[0], a[1], y), legAt(c[0], c[1], y)], 0.05, { radialSeg: 5 }));
    }
    if (b < bays) {
      const y1 = ((b + 1) / bays) * H;
      for (let i = 0; i < 4; i++) {
        const a = legs[i], c = legs[(i === 0 ? 1 : i === 1 ? 3 : i === 3 ? 2 : 0)];
        metal.push(pipe([legAt(a[0], a[1], y), legAt(c[0], c[1], y1)], 0.024, { radialSeg: 4 }));
        metal.push(pipe([legAt(c[0], c[1], y), legAt(a[0], a[1], y1)], 0.024, { radialSeg: 4 }));
      }
    }
  }
  // platform deck
  const half = top / 2 + 0.35;
  for (let i = 0; i < 9; i++) {
    wood.push(xf(uvBox(half * 2, 0.06, (half * 2) / 9.4, { uOff: i * 0.7 }),
      { pos: [0, H + 0.03, -half + (half * 2 * (i + 0.5)) / 9] }));
  }
  wood.push(xf(uvBox(half * 2 + 0.1, 0.09, 0.12), { pos: [0, H - 0.06, half] }));
  wood.push(xf(uvBox(half * 2 + 0.1, 0.09, 0.12), { pos: [0, H - 0.06, -half] }));
  wood.push(xf(uvBox(0.12, 0.09, half * 2), { pos: [half, H - 0.06, 0] }));
  wood.push(xf(uvBox(0.12, 0.09, half * 2), { pos: [-half, H - 0.06, 0] }));

  // waist-high walls with a firing slot on the -X side (facing the canal)
  const wallH = 1.05;
  for (const side of ['+z', '-z', '+x', '-x']) {
    if (side === '-x') {
      // low sill only — the firing slot
      wood.push(xf(uvBox(0.1, 0.55, half * 2), { pos: [-half + 0.05, H + 0.06 + 0.275, 0] }));
      metal.push(xf(cylinder(0.028, half * 2, 7, { openEnded: true }),
        { pos: [-half + 0.05, H + 1.25, 0], euler: [Math.PI / 2, 0, 0] }));
      for (const sz of [-1, 0, 1]) {
        metal.push(xf(cylinder(0.025, 0.68, 6), { pos: [-half + 0.05, H + 0.9, sz * half * 0.8] }));
      }
      continue;
    }
    const along = half * 2;
    const g = corrugated(along, 0.1, 0.018, 0.14, { thickness: 0.014 });
    if (side === '+z' || side === '-z') {
      xf(g, { euler: [Math.PI / 2, 0, 0] });
      xf(g, { pos: [0, 0, 0] });
      const w = uvBox(along, wallH, 0.09);
      xf(w, { pos: [0, H + 0.06 + wallH / 2, (side === '+z' ? 1 : -1) * (half - 0.045)] });
      wood.push(w);
    } else {
      const w = uvBox(0.09, wallH, along);
      xf(w, { pos: [(half - 0.045), H + 0.06 + wallH / 2, 0] });
      wood.push(w);
    }
    g.dispose();
  }

  // pitched corrugated roof on four posts
  const roofY = H + 2.35;
  for (const [sx, sz] of legs) {
    wood.push(xf(uvBox(0.08, 2.3, 0.08), { pos: [sx * (half - 0.08), H + 1.2, sz * (half - 0.08)] }));
  }
  const roof = [];
  for (const sz of [-1, 1]) {
    const p = corrugated(half * 2 + 0.5, half + 0.35, 0.03, 0.2, { thickness: 0.018 });
    xf(p, { euler: [sz * 0.30, 0, 0], pos: [0, roofY + 0.12, sz * (half * 0.55 + 0.15)] });
    roof.push(p);
  }
  roof.push(xf(uvBox(half * 2 + 0.55, 0.09, 0.14), { pos: [0, roofY + 0.30, 0] }));

  const lad = ladder(H + 0.1, 0.46, 0.30, { standoff: 0.12 });
  xf(lad, { yaw: Math.PI / 2, pos: [top / 2 + 0.42, 0, 0] });

  return {
    wood_plank: mergeGeos(wood),
    metal_rusted: mergeGeos([...metal, lad]),
    steel_grate: mergeGeos(roof),
    meta: { platformY: H + 0.06, half, ladderX: top / 2 + 0.5, roofY: roofY + 0.35 },
  };
}

/* =========================================================== floodlight mast */

/**
 * Floodlight mast: lattice column, a head with four fittings, and a cable drop
 * to a ground box. Only one of these in the map gets a real shadow-casting
 * light; the rest are geometry, which is the honest way to stay inside a 5-light
 * shadow budget while still having a lit-looking compound.
 */
export function floodMast(rng, H = 8.0, heads = 4) {
  const parts = [];
  const legs = [];
  const s0 = 0.34, s1 = 0.16;
  const at = (sx, sz, y) => {
    const t = y / H;
    const s = s0 * (1 - t) + s1 * t;
    return new THREE.Vector3(sx * s, y, sz * s);
  };
  const corners = [[-1, -1], [1, -1], [1, 1], [-1, 1]];
  for (const [sx, sz] of corners) parts.push(pipe([at(sx, sz, 0), at(sx, sz, H)], 0.035, { radialSeg: 5 }));
  const bays = Math.round(H / 1.0);
  for (let b = 0; b <= bays; b++) {
    const y = (b / bays) * H;
    for (let i = 0; i < 4; i++) {
      const a = corners[i], c = corners[(i + 1) % 4];
      parts.push(pipe([at(a[0], a[1], y), at(c[0], c[1], y)], 0.014, { radialSeg: 4 }));
      if (b < bays) {
        const y1 = ((b + 1) / bays) * H;
        parts.push(pipe([at(a[0], a[1], y), at(c[0], c[1], y1)], 0.014, { radialSeg: 4 }));
      }
    }
  }
  parts.push(xf(chamferBox(0.9, 0.22, 0.9, 0.03, {}), { pos: [0, 0.11, 0] }));
  // head frame
  parts.push(xf(uvBox(1.5, 0.07, 0.07), { pos: [0, H + 0.1, 0] }));
  parts.push(xf(uvBox(0.07, 0.07, 1.1), { pos: [0, H + 0.1, 0] }));
  const lenses = [];
  for (let i = 0; i < heads; i++) {
    const a = (i / heads) * Math.PI * 2 + Math.PI / 4;
    const px = Math.cos(a) * 0.6, pz = Math.sin(a) * 0.42;
    const yaw = a + Math.PI;
    parts.push(xf(uvBox(0.42, 0.3, 0.16), { pos: [px, H + 0.32, pz], euler: [0.55, yaw, 0] }));
    parts.push(xf(uvBox(0.06, 0.2, 0.06), { pos: [px, H + 0.16, pz] }));
    lenses.push(xf(plane(0.36, 0.24, {}), { euler: [Math.PI / 2 - 0.55, yaw, 0], pos: [px + Math.cos(yaw) * 0.0, H + 0.24, pz] }));
  }
  const cable = tube(catenary(
    new THREE.Vector3(0.1, H - 0.1, 0.1), new THREE.Vector3(0.42, 0.5, 0.42), 0.15, 10,
  ), 0.014, 4, {});
  parts.push(cable);
  parts.push(xf(chamferBox(0.32, 0.42, 0.2, 0.015, {}), { pos: [0.5, 0.21, 0.5] }));
  return { metal_brushed: mergeGeos(parts), emissive_warn: mergeGeos(lenses) };
}

/* =============================================================== boom gate */

export function boomGate(rng, len = 4.6, up = false) {
  const post = mergeGeos([
    xf(chamferBox(0.34, 1.15, 0.3, 0.02, {}), { pos: [0, 0.575, 0] }),
    xf(uvBox(0.42, 0.06, 0.38), { pos: [0, 0.02, 0] }),
    xf(cylinder(0.06, 0.3, 8, { openEnded: true }), { pos: [0, 1.05, 0], euler: [Math.PI / 2, 0, 0] }),
  ]);
  const ang = up ? -1.32 : 0.02;
  const boomParts = [
    xf(uvBox(len, 0.11, 0.09), { pos: [len / 2, 0, 0] }),
  ];
  // hazard chevrons as separate slim boxes so they catch a different value
  for (let i = 0; i < 7; i++) {
    boomParts.push(xf(uvBox(len / 15, 0.115, 0.095), { pos: [0.3 + i * (len / 7.4), 0, 0] }));
  }
  boomParts.push(xf(cylinder(0.02, len * 0.8, 5, { openEnded: true }),
    { pos: [len * 0.45, -0.2, 0], euler: [0, 0, Math.PI / 2] }));
  for (let i = 0; i < 4; i++) {
    boomParts.push(xf(cylinder(0.012, 0.22, 4), { pos: [0.5 + i * (len / 4.6), -0.11, 0] }));
  }
  const boom = mergeGeos(boomParts);
  xf(boom, { euler: [0, 0, ang], pos: [0.16, 1.05, 0] });
  return mergeGeos([post, boom]);
}

/* =============================================================== checkpoint */

/** Vehicle inspection canopy: steel frame + green tarp roof. */
export function canopy(rng, w = 7.0, d = 5.0, h = 3.4) {
  const frame = [];
  const legs = [[-1, -1], [1, -1], [-1, 1], [1, 1]];
  for (const [sx, sz] of legs) {
    frame.push(pipe([
      new THREE.Vector3(sx * w / 2, 0, sz * d / 2),
      new THREE.Vector3(sx * w / 2, h, sz * d / 2),
    ], 0.06, { radialSeg: 6 }));
    frame.push(pipe([
      new THREE.Vector3(sx * w / 2, h - 0.7, sz * d / 2),
      new THREE.Vector3(sx * (w / 2 - 0.7), h, sz * d / 2),
    ], 0.03, { radialSeg: 4 }));
  }
  for (const sz of [-1, 1]) {
    frame.push(pipe([
      new THREE.Vector3(-w / 2, h, sz * d / 2), new THREE.Vector3(w / 2, h, sz * d / 2),
    ], 0.05, { radialSeg: 5 }));
  }
  for (const sx of [-1, 1]) {
    frame.push(pipe([
      new THREE.Vector3(sx * w / 2, h, -d / 2), new THREE.Vector3(sx * w / 2, h, d / 2),
    ], 0.05, { radialSeg: 5 }));
  }
  // purlins
  for (let i = 1; i < 4; i++) {
    const z = -d / 2 + (d * i) / 4;
    frame.push(pipe([new THREE.Vector3(-w / 2, h + 0.1, z), new THREE.Vector3(w / 2, h + 0.1, z)], 0.028, { radialSeg: 4 }));
  }
  const tarp = sheet(w + 0.6, d + 0.5, 0.20, 0.26, 8, 6);
  xf(tarp, { pos: [0, h + 0.16, 0] });
  const skirt = sheet(w + 0.6, 0.55, 0.04, 0.02, 8, 2);
  xf(skirt, { euler: [Math.PI / 2, 0, 0], pos: [0, h - 0.1, d / 2 + 0.25] });
  return { metal_painted: mergeGeos(frame), tarp_fabric: mergeGeos([tarp, skirt]) };
}

/** Sandbag emplacement: a curved, stepped wall of individually placed bags. */
export function sandbagWall(sink, rng, cx, cy, cz, len, layers, yaw, curve = 0.0) {
  const bagL = 0.52, bagH = 0.155, bagW = 0.30;
  const n = Math.max(1, Math.round(len / (bagL * 0.92)));
  const cos = Math.cos(yaw), sin = Math.sin(yaw);
  let placed = 0;
  for (let l = 0; l < layers; l++) {
    const stagger = (l % 2) * bagL * 0.5;
    const rows = (l >= layers - 1) ? 1 : (l < 1 ? 2 : 1);
    const inset = l * 0.035;
    for (let r = 0; r < rows; r++) {
      for (let i = 0; i < n; i++) {
        const t = (i + 0.5) / n - 0.5;
        const lx = t * len + stagger - (stagger > 0 ? bagL * 0.25 : 0);
        if (Math.abs(lx) > len / 2 + bagL * 0.3) continue;
        const bow = curve * (1 - (2 * t) * (2 * t));
        const lz = bow + (r - (rows - 1) / 2) * bagW * 0.98 + inset * (r === 0 ? 1 : -1);
        const wx = cx + lx * cos - lz * sin;
        const wz = cz + lx * sin + lz * cos;
        const wy = cy + bagH * 0.5 + l * bagH * 1.62;
        // burst / sagging bags at the top course
        const rot = yaw + rng.range(-0.09, 0.09) + (curve ? -bow * 0.5 : 0);
        sink.inst('sandbag', 'sandbag', () => sandbag(rng), {
          pos: [wx, wy - bagH * 0.5, wz],
          euler: [rng.range(-0.05, 0.05), rot, rng.range(-0.06, 0.06)],
          scale: [1, rng.range(0.9, 1.06), rng.range(0.94, 1.06)],
        });
        placed++;
      }
    }
  }
  const totalH = layers * bagH * 1.62;
  sink.colliderAt(cx, cy + totalH / 2, cz,
    len + bagL * 0.4, totalH, bagW * 2.4 + Math.abs(curve) * 1.2, 'dirt', { yaw: yaw || undefined });
  return { height: totalH, placed };
}

/** Fuel bowser / jerrycan rack — small, dense, industrial. */
export function jerryRack(rng) {
  const parts = [];
  const w = 1.2, d = 0.42, h = 0.9;
  for (const sx of [-1, 1]) {
    for (const sz of [-1, 1]) {
      parts.push(xf(uvBox(0.035, h, 0.035), { pos: [sx * w / 2, h / 2, sz * d / 2] }));
    }
  }
  for (const y of [0.06, h * 0.55, h]) {
    parts.push(xf(uvBox(w, 0.03, 0.03), { pos: [0, y, d / 2] }));
    parts.push(xf(uvBox(w, 0.03, 0.03), { pos: [0, y, -d / 2] }));
  }
  const cans = [];
  for (let i = 0; i < 4; i++) {
    const x = -w / 2 + 0.19 + i * 0.28;
    if (i === 2) continue;
    cans.push(xf(chamferBox(0.17, 0.46, 0.34, 0.02, {}), { pos: [x, 0.29, 0] }));
    cans.push(xf(uvBox(0.14, 0.05, 0.08), { pos: [x, 0.54, -0.08] }));
  }
  return { metal_rusted: mergeGeos(parts), metal_painted: mergeGeos(cans) };
}

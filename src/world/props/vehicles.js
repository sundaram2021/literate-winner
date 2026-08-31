// ---------------------------------------------------------------------------
// props/vehicles.js
//
// Two hero vehicles, both doing double duty as hard cover and as colour anchors:
//   * a burnt-out sedan tipped onto its side in the market street (charred black,
//     the darkest value in the map, which is what gives the ochre street a
//     contrast anchor);
//   * a faded-blue flatbed truck in the compound (the strongest cool accent in
//     the frame, deliberately placed on the sun side so it reads).
//
// Bodywork is built from chamfered boxes with a tapered greenhouse rather than
// smooth lofted surfaces: at gameplay distance the chamfer highlights do all the
// work, and the triangle cost is a twentieth.
// ---------------------------------------------------------------------------

import * as THREE from 'three';
import {
  uvBox, chamferBox, cylinder, cone, tube, mergeGeos, xf,
  applyVertexColorAO, plane, Mesher, corrugated, sheet,
} from '../geo.js';

/** Wheel with a rim, valve and a flat spot where it meets the ground. */
function wheel(rng, R = 0.33, W = 0.22, flat = 0.0) {
  const parts = [];
  const seg = 14;
  const m = new Mesher();
  const rows = [];
  for (const zz of [-W / 2, W / 2]) {
    const row = [];
    for (let i = 0; i <= seg; i++) {
      const a = (i / seg) * Math.PI * 2;
      let rr = R;
      const cy = Math.sin(a);
      if (flat > 0 && cy < -0.86) rr = R * (1 - flat);
      row.push(m.vert(Math.cos(a) * rr, Math.sin(a) * rr, zz,
        Math.cos(a), Math.sin(a), 0, a * R, zz));
    }
    rows.push(row);
  }
  for (let i = 0; i < seg; i++) m.quad(rows[0][i], rows[0][i + 1], rows[1][i + 1], rows[1][i]);
  // sidewalls
  for (const [k, sgn] of [[1, 1], [0, -1]]) {
    const c = m.vert(0, 0, sgn * W / 2, 0, 0, sgn, 0, 0);
    for (let i = 0; i < seg; i++) {
      if (sgn > 0) m.tri(c, rows[k][i], rows[k][i + 1]);
      else m.tri(c, rows[k][i + 1], rows[k][i]);
    }
  }
  parts.push(m.geometry());
  const g = mergeGeos(parts);
  const rim = mergeGeos([
    xf(cylinder(R * 0.56, W * 0.5, 12), { pos: [0, 0, 0], euler: [Math.PI / 2, 0, 0] }),
    xf(cylinder(R * 0.2, W * 0.62, 8), { pos: [0, 0, 0], euler: [Math.PI / 2, 0, 0] }),
  ]);
  return { rubber: g, metal_brushed: rim };
}

/**
 * Four-door sedan. `burnt` strips the glass, hollows the greenhouse and blows the
 * bonnet open, and `onSide` tips the whole thing onto its left flank so it works
 * as chest-high hard cover.
 */
export function sedan(rng, opts = {}) {
  const burnt = opts.burnt !== false;
  const L = 4.35, W = 1.78, sillY = 0.42, roofY = 1.42;
  const body = [];
  const glassParts = [];
  const rustParts = [];

  // lower body: sill -> waistline, with the wheel arches cut as separate blocks
  body.push(xf(chamferBox(L, 0.52, W, 0.06, {}), { pos: [0, sillY + 0.26, 0] }));
  // bonnet & boot decks
  body.push(xf(chamferBox(L * 0.30, 0.12, W * 0.94, 0.04, {}), { pos: [L * 0.33, sillY + 0.56, 0] }));
  body.push(xf(chamferBox(L * 0.22, 0.12, W * 0.94, 0.04, {}), { pos: [-L * 0.38, sillY + 0.55, 0] }));
  // greenhouse: a tapered box (narrower and shorter than the body)
  const ghL = L * 0.44, ghW = W * 0.86, ghH = roofY - (sillY + 0.52);
  const m = new Mesher();
  const P = (x, y, z) => new THREE.Vector3(x, y, z);
  const y0 = sillY + 0.52, y1 = roofY;
  const t = 0.80;   // roof taper
  const rl = ghL * 0.72;
  const quads = [
    // sides
    [P(ghL / 2, y0, ghW / 2), P(-ghL / 2, y0, ghW / 2), P(-rl / 2, y1, ghW * t / 2), P(rl / 2, y1, ghW * t / 2)],
    [P(-ghL / 2, y0, -ghW / 2), P(ghL / 2, y0, -ghW / 2), P(rl / 2, y1, -ghW * t / 2), P(-rl / 2, y1, -ghW * t / 2)],
    // windscreen / rear screen
    [P(ghL / 2, y0, -ghW / 2), P(ghL / 2, y0, ghW / 2), P(rl / 2, y1, ghW * t / 2), P(rl / 2, y1, -ghW * t / 2)],
    [P(-ghL / 2, y0, ghW / 2), P(-ghL / 2, y0, -ghW / 2), P(-rl / 2, y1, -ghW * t / 2), P(-rl / 2, y1, ghW * t / 2)],
    // roof
    [P(-rl / 2, y1, ghW * t / 2), P(rl / 2, y1, ghW * t / 2), P(rl / 2, y1, -ghW * t / 2), P(-rl / 2, y1, -ghW * t / 2)],
  ];
  // pillars stay as opaque metal; the panels between them are glass (or gone)
  for (let i = 0; i < quads.length; i++) {
    const q = quads[i];
    if (i === 4) { m.planarQuad(q[0], q[1], q[2], q[3]); continue; }
    // inset frame: a 9 cm border of metal, the middle is the aperture
    const c = new THREE.Vector3().add(q[0]).add(q[1]).add(q[2]).add(q[3]).multiplyScalar(0.25);
    const inner = q.map((p) => new THREE.Vector3().lerpVectors(p, c, 0.16));
    for (let k = 0; k < 4; k++) {
      m.planarQuad(q[k], q[(k + 1) % 4], inner[(k + 1) % 4], inner[k]);
    }
    if (!burnt) {
      const gm = new Mesher();
      gm.planarQuad(inner[0], inner[1], inner[2], inner[3]);
      glassParts.push(gm.geometry());
    }
  }
  const gh = m.geometry();
  gh.computeVertexNormals();
  body.push(gh);

  // bumpers, arches, mirrors
  for (const sx of [1, -1]) {
    body.push(xf(chamferBox(0.16, 0.24, W * 0.98, 0.04, {}), { pos: [sx * (L / 2 - 0.06), sillY + 0.16, 0] }));
  }
  for (const sx of [1, -1]) {
    for (const sz of [1, -1]) {
      // wheel arch lip
      const arch = tube((() => {
        const pts = [];
        for (let i = 0; i <= 8; i++) {
          const a = Math.PI * (i / 8);
          pts.push(new THREE.Vector3(sx * L * 0.29 + Math.cos(a) * 0.42, sillY - 0.02 + Math.sin(a) * 0.40, sz * (W / 2 - 0.01)));
        }
        return pts;
      })(), 0.035, 5, {});
      body.push(arch);
    }
  }
  body.push(xf(uvBox(0.06, 0.1, 0.16), { pos: [L * 0.16, roofY - 0.22, W / 2 + 0.06] }));
  body.push(xf(uvBox(0.06, 0.1, 0.16), { pos: [L * 0.16, roofY - 0.22, -W / 2 - 0.06] }));

  if (burnt) {
    // bonnet sprung open, exposing a scorched engine bay
    rustParts.push(xf(chamferBox(L * 0.30, 0.06, W * 0.9, 0.03, {}),
      { pos: [L * 0.42, sillY + 0.80, 0], euler: [0, 0, -0.62] }));
    rustParts.push(xf(uvBox(L * 0.26, 0.34, W * 0.7), { pos: [L * 0.33, sillY + 0.30, 0] }));
    // a door hanging off
    rustParts.push(xf(chamferBox(1.0, 0.86, 0.05, 0.02, {}),
      { pos: [-L * 0.06, sillY + 0.42, W / 2 + 0.16], euler: [0, -0.42, 0.06] }));
  }

  const bodyGeo = mergeGeos(body);
  applyVertexColorAO(bodyGeo, { ground: sillY - 0.1, groundFade: 0.5, groundAmount: 0.4, down: 0.3, min: 0.3 });

  // wheels
  const wheels = { rubber: [], metal_brushed: [] };
  for (const sx of [1, -1]) {
    for (const sz of [1, -1]) {
      const w = wheel(rng, 0.33, 0.22, burnt ? 0.22 : 0);
      const tr = { pos: [sx * L * 0.29, 0.33, sz * (W / 2 - 0.09)], euler: [0, 0, 0] };
      wheels.rubber.push(xf(w.rubber, { ...tr, euler: [Math.PI / 2, 0, 0] }));
      wheels.metal_brushed.push(xf(w.metal_brushed, tr));
    }
  }

  const out = {
    metal_painted: bodyGeo,
    metal_rusted: mergeGeos(rustParts),
    rubber: mergeGeos(wheels.rubber),
    metal_brushed: mergeGeos(wheels.metal_brushed),
  };
  if (glassParts.length) out.glass_dirty = mergeGeos(glassParts);

  if (opts.onSide) {
    const roll = opts.onSide < 0 ? -1.50 : 1.50;
    for (const k in out) {
      if (!out[k]) continue;
      xf(out[k], { euler: [roll, 0, 0], pos: [0, 0.92, 0] });
    }
  }
  return out;
}

/**
 * Faded-blue flatbed truck. Boxy cab, a timber flatbed with slatted drop-sides,
 * six wheels and a tarp-covered load — a strong, readable silhouette and the
 * single most saturated cool object in the map.
 */
export function flatbedTruck(rng) {
  const paint = [];
  const wood = [];
  const rust = [];
  const glass = [];
  const rubberG = [];
  const rims = [];

  const chassisY = 0.68;
  const L = 6.4, W = 2.26;

  // chassis rails
  for (const sz of [-1, 1]) {
    paint.push(xf(uvBox(L, 0.18, 0.12), { pos: [0, chassisY - 0.09, sz * (W / 2 - 0.28)] }));
  }
  // cab
  const cabL = 1.95, cabH = 1.62;
  paint.push(xf(chamferBox(cabL, cabH, W, 0.05, {}), { pos: [L / 2 - cabL / 2 - 0.1, chassisY + cabH / 2, 0] }));
  // bonnet
  paint.push(xf(chamferBox(1.05, 0.72, W * 0.92, 0.05, {}), { pos: [L / 2 + 0.38, chassisY + 0.36, 0] }));
  paint.push(xf(chamferBox(0.14, 0.9, W * 0.96, 0.03, {}), { pos: [L / 2 + 0.94, chassisY + 0.45, 0] }));
  // windscreen + side glass apertures
  const wsX = L / 2 - cabL - 0.1 + cabL * 0.05;
  glass.push(xf(plane(W * 0.86, 0.78, {}), { euler: [Math.PI / 2, Math.PI / 2, 0.16], pos: [L / 2 - 0.14, chassisY + cabH - 0.5, 0] }));
  for (const sz of [-1, 1]) {
    glass.push(xf(plane(1.0, 0.62, {}), { euler: [Math.PI / 2, 0, 0], pos: [L / 2 - cabL / 2 - 0.05, chassisY + cabH - 0.48, sz * (W / 2 + 0.005)] }));
  }
  // window frames around them
  paint.push(xf(uvBox(cabL, 0.09, W + 0.02), { pos: [L / 2 - cabL / 2 - 0.1, chassisY + cabH - 0.13, 0] }));
  paint.push(xf(uvBox(cabL, 0.11, W + 0.02), { pos: [L / 2 - cabL / 2 - 0.1, chassisY + cabH - 0.84, 0] }));
  paint.push(xf(uvBox(0.1, 0.72, W + 0.02), { pos: [L / 2 - cabL - 0.04, chassisY + cabH - 0.48, 0] }));
  // roof lip + sun visor
  paint.push(xf(uvBox(cabL + 0.1, 0.05, W + 0.1), { pos: [L / 2 - cabL / 2 - 0.1, chassisY + cabH + 0.03, 0] }));
  rust.push(xf(uvBox(0.34, 0.03, W * 0.9), { pos: [L / 2 - 0.02, chassisY + cabH + 0.02, 0], euler: [0, 0, -0.16] }));
  // grille & lamps
  rust.push(xf(uvBox(0.05, 0.42, W * 0.5), { pos: [L / 2 + 1.01, chassisY + 0.42, 0] }));
  for (const sz of [-1, 1]) {
    rust.push(xf(cylinder(0.11, 0.08, 10), { pos: [L / 2 + 0.99, chassisY + 0.44, sz * W * 0.36], euler: [0, 0, Math.PI / 2] }));
  }
  // front bumper + step
  rust.push(xf(uvBox(0.18, 0.2, W + 0.1), { pos: [L / 2 + 1.02, chassisY - 0.06, 0] }));
  for (const sz of [-1, 1]) {
    rust.push(xf(uvBox(0.5, 0.05, 0.24), { pos: [L / 2 - cabL / 2, chassisY - 0.2, sz * (W / 2 + 0.06)] }));
  }
  // exhaust stack
  rust.push(xf(cylinder(0.055, 1.9, 8, { openEnded: true }), { pos: [L / 2 - cabL - 0.14, chassisY + 0.95, W / 2 - 0.06] }));

  // flatbed deck
  const bedL = L - cabL - 0.5, bedX = -0.5 - 0.1;
  for (let i = 0; i < 10; i++) {
    wood.push(xf(uvBox(bedL, 0.05, W / 10.4, { uOff: i * 0.4 }),
      { pos: [bedX - bedL / 2 + bedL / 2, chassisY + 0.03, -W / 2 + (W * (i + 0.5)) / 10] }));
  }
  // drop-sides: slatted, one dropped open
  for (const sz of [-1, 1]) {
    if (sz > 0) {
      for (let i = 0; i < 3; i++) {
        wood.push(xf(uvBox(bedL, 0.16, 0.04, { uOff: i * 0.6 }),
          { pos: [bedX, chassisY + 0.16 + i * 0.19, sz * (W / 2 - 0.02)] }));
      }
    } else {
      for (let i = 0; i < 3; i++) {
        wood.push(xf(uvBox(bedL, 0.16, 0.04, { uOff: i * 0.6 }),
          { pos: [bedX, chassisY - 0.28 + i * 0.02, sz * (W / 2 + 0.28 - i * 0.19)], euler: [1.42, 0, 0] }));
      }
    }
  }
  // headboard
  for (let i = 0; i < 5; i++) {
    wood.push(xf(uvBox(0.05, 0.16, W, { uOff: i * 0.5 }),
      { pos: [bedX + bedL / 2 - 0.03, chassisY + 0.16 + i * 0.19, 0] }));
  }
  for (const sz of [-1, 1]) {
    rust.push(xf(uvBox(0.06, 1.0, 0.06), { pos: [bedX + bedL / 2 - 0.03, chassisY + 0.55, sz * (W / 2 - 0.05)] }));
  }
  // tarp-covered load
  const load = sheet(bedL * 0.62, W - 0.12, 0.14, 0.20, 7, 5);
  xf(load, { pos: [bedX - 0.3, chassisY + 0.78, 0] });
  const loadBlock = xf(chamferBox(bedL * 0.6, 0.62, W - 0.2, 0.06, {}), { pos: [bedX - 0.3, chassisY + 0.38, 0] });
  const tarpSkirt = [];
  for (const sz of [-1, 1]) {
    const s = sheet(bedL * 0.62, 0.5, 0.05, 0.02, 7, 2);
    xf(s, { euler: [Math.PI / 2, 0, 0], pos: [bedX - 0.3, chassisY + 0.55, sz * (W / 2 - 0.05)] });
    tarpSkirt.push(s);
  }

  // wheels: single front, twin rear
  const axles = [[L / 2 - cabL * 0.5 + 0.28, 1], [-1.55, 2], [-2.55, 2]];
  for (const [ax, twin] of axles) {
    for (const sz of [-1, 1]) {
      for (let t = 0; t < twin; t++) {
        const zz = sz * (W / 2 - 0.16 - t * 0.3);
        const w = wheel(rng, 0.47, 0.26, 0.06);
        rubberG.push(xf(w.rubber, { euler: [Math.PI / 2, 0, 0], pos: [ax, 0.47, zz] }));
        rims.push(xf(w.metal_brushed, { pos: [ax, 0.47, zz] }));
      }
    }
    // mudguard
    for (const sz of [-1, 1]) {
      if (twin === 1) continue;
      rust.push(xf(plane(1.1, 0.6, {
        segments: 3,
        height: (x) => -0.16 * (1 - (x / 0.55) ** 2),
      }), { pos: [ax, 1.0, sz * (W / 2 - 0.3)] }));
    }
  }

  const paintGeo = mergeGeos(paint);
  applyVertexColorAO(paintGeo, { ground: 0.2, groundFade: 0.7, groundAmount: 0.35, down: 0.3, min: 0.32 });
  const woodGeo = mergeGeos(wood);
  applyVertexColorAO(woodGeo, { down: 0.25, min: 0.4 });

  return {
    metal_painted: paintGeo,
    metal_rusted: mergeGeos([...rust, loadBlock]),
    wood_plank: woodGeo,
    tarp_fabric: mergeGeos([load, ...tarpSkirt]),
    glass_dirty: mergeGeos(glass),
    rubber: mergeGeos(rubberG),
    metal_brushed: mergeGeos(rims),
  };
}

/**
 * Motorbike / three-wheel cargo trike — small silhouette variety in the market,
 * and it fills the awkward middle scale between crates and cars.
 */
export function cargoTrike(rng) {
  const paint = [];
  const wood = [];
  const rubberG = [];
  const rims = [];
  paint.push(xf(chamferBox(0.62, 0.52, 0.6, 0.05, {}), { pos: [0.7, 0.72, 0] }));
  paint.push(xf(uvBox(0.5, 0.06, 0.52), { pos: [0.74, 1.0, 0] }));
  paint.push(xf(cylinder(0.05, 0.75, 8), { pos: [0.98, 0.9, 0], euler: [0, 0, -0.35] }));
  paint.push(xf(cylinder(0.022, 0.62, 6, { openEnded: true }), { pos: [1.12, 1.18, 0], euler: [Math.PI / 2, 0, 0] }));
  paint.push(xf(uvBox(1.3, 0.1, 0.5), { pos: [-0.1, 0.5, 0] }));
  for (let i = 0; i < 6; i++) {
    wood.push(xf(uvBox(1.28, 0.04, 0.24, { uOff: i * 0.3 }), { pos: [-0.1, 0.56, -0.62 + i * 0.25] }));
  }
  for (const sz of [-1, 1]) {
    for (let i = 0; i < 3; i++) {
      wood.push(xf(uvBox(1.3, 0.13, 0.03), { pos: [-0.1, 0.66 + i * 0.16, sz * 0.68] }));
    }
  }
  wood.push(xf(uvBox(0.04, 0.45, 1.38), { pos: [-0.76, 0.78, 0] }));
  const front = wheel(rng, 0.26, 0.09, 0.03);
  rubberG.push(xf(front.rubber, { euler: [Math.PI / 2, 0, 0], pos: [1.14, 0.26, 0] }));
  rims.push(xf(front.metal_brushed, { pos: [1.14, 0.26, 0] }));
  for (const sz of [-1, 1]) {
    const w = wheel(rng, 0.28, 0.11, 0.05);
    rubberG.push(xf(w.rubber, { euler: [Math.PI / 2, 0, 0], pos: [-0.2, 0.28, sz * 0.62] }));
    rims.push(xf(w.metal_brushed, { pos: [-0.2, 0.28, sz * 0.62] }));
  }
  return {
    metal_painted: mergeGeos(paint),
    wood_plank: mergeGeos(wood),
    rubber: mergeGeos(rubberG),
    metal_brushed: mergeGeos(rims),
  };
}

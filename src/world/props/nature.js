// ---------------------------------------------------------------------------
// props/nature.js — the only green in a sun-scorched town, used surgically.
//
// The palette is warm ochre, so foliage is one of the two cool/saturated levers
// available (the other is paint). It is therefore placed for COMPOSITION, not
// for realism-by-the-yard: a date palm silhouetted against the low sun at the end
// of the market street, weeds in the wet centre of the canal where water
// actually collects, and dead scrub on the dry banks.
//
// All foliage uses the `foliage` material, which is alpha-cut and double-sided
// with a fake back-scatter emissive — so leaf cards lit from behind glow rather
// than turning into black cutouts.
// ---------------------------------------------------------------------------

import * as THREE from 'three';
import {
  uvBox, cylinder, cone, tube, mergeGeos, xf, plane, Mesher, applyVertexColorAO,
} from '../geo.js';

/** One tapered, drooping palm frond built from a spine of leaflet cards. */
function frond(rng, len = 2.4, droop = 0.55) {
  const m = new Mesher();
  const n = 11;
  const pts = [];
  for (let i = 0; i <= n; i++) {
    const t = i / n;
    pts.push(new THREE.Vector3(t * len, -droop * t * t * len * 0.35, 0));
  }
  // leaflets alternating either side of the spine, shortening toward the tip
  for (let i = 1; i < n; i++) {
    const t = i / n;
    const p = pts[i], q = pts[i + 1];
    const dir = new THREE.Vector3().subVectors(q, p).normalize();
    const w = (0.34 + 0.30 * Math.sin(t * Math.PI)) * (1 - t * 0.45);
    for (const sgn of [1, -1]) {
      const tip = new THREE.Vector3(
        p.x + dir.x * w * 0.5, p.y + dir.y * w * 0.5 - w * 0.45, sgn * w,
      );
      const base = new THREE.Vector3(p.x, p.y, sgn * 0.012);
      const base2 = new THREE.Vector3(q.x, q.y, sgn * 0.012);
      const mid = new THREE.Vector3(
        (base.x + tip.x) * 0.5, (base.y + tip.y) * 0.5 + w * 0.16, sgn * w * 0.55,
      );
      m.planarTri(base, mid, tip);
      m.planarTri(base, base2, mid);
    }
  }
  const leaf = m.geometry();
  leaf.computeVertexNormals();
  const spine = tube(pts, 0.022, 4, {});
  return { foliage: leaf, spine };
}

/**
 * Date palm. Fibrous trunk built from stacked, slightly offset frustums (real
 * palm trunks are a spiral of old frond bases, never a smooth cylinder), and a
 * crown of 9-12 fronds at varying pitches.
 */
export function palm(rng, H = 7.2) {
  const trunkParts = [];
  const segs = Math.max(6, Math.round(H / 0.55));
  const lean = rng.range(-0.11, 0.11);
  const leanA = rng() * 6.28;
  let px = 0, pz = 0;
  const top = new THREE.Vector3();
  for (let i = 0; i < segs; i++) {
    const t0 = i / segs, t1 = (i + 1) / segs;
    const y0 = t0 * H, y1 = t1 * H;
    const r0 = 0.30 - 0.13 * t0, r1 = 0.30 - 0.13 * t1;
    const bx = Math.cos(leanA) * lean * H * t0 * t0;
    const bz = Math.sin(leanA) * lean * H * t0 * t0;
    const bx1 = Math.cos(leanA) * lean * H * t1 * t1;
    const bz1 = Math.sin(leanA) * lean * H * t1 * t1;
    const g = cone(r0, r1, y1 - y0, 9, { openEnded: true, uOff: i * 0.3, vOff: y0 });
    xf(g, { pos: [(bx + bx1) / 2, (y0 + y1) / 2, (bz + bz1) / 2] });
    trunkParts.push(g);
    // frond-base collar ring, alternating to give the spiral read
    if (i % 1 === 0 && i < segs - 1) {
      const ring = cone(r0 + 0.055, r0 + 0.01, 0.16, 9, { openEnded: true, a0: i * 0.7 });
      xf(ring, { pos: [bx, y0 + 0.08, bz], euler: [0.06, i * 0.7, 0] });
      trunkParts.push(ring);
    }
    px = bx1; pz = bz1;
    top.set(bx1, y1, bz1);
  }
  const leaves = [];
  const nF = rng.int(9, 12);
  for (let i = 0; i < nF; i++) {
    const a = (i / nF) * Math.PI * 2 + rng.range(-0.2, 0.2);
    const pitch = rng.range(-0.12, 0.72);
    const f = frond(rng, rng.range(2.1, 3.1), rng.range(0.4, 0.85));
    xf(f.foliage, { euler: [0, a, -pitch], pos: [top.x, top.y - 0.1, top.z] });
    xf(f.spine, { euler: [0, a, -pitch], pos: [top.x, top.y - 0.1, top.z] });
    leaves.push(f.foliage);
    trunkParts.push(f.spine);
  }
  // a couple of dead, hanging fronds under the crown — reads as neglect
  for (let i = 0; i < 3; i++) {
    const a = rng() * 6.28;
    const f = frond(rng, rng.range(1.4, 2.0), 1.5);
    xf(f.foliage, { euler: [0, a, -1.25], pos: [top.x, top.y - 0.25, top.z] });
    xf(f.spine, { euler: [0, a, -1.25], pos: [top.x, top.y - 0.25, top.z] });
    trunkParts.push(f.spine);
    trunkParts.push(f.foliage);   // dead: bake it into the woody material
  }
  const trunk = mergeGeos(trunkParts);
  applyVertexColorAO(trunk, { ground: 0, groundFade: 0.7, groundAmount: 0.4, min: 0.36 });
  return { wood_plank: trunk, foliage: mergeGeos(leaves) };
}

/**
 * Dry scrub bush — crossed alpha cards plus a few woody stems. The classic
 * cross-quad bush, but with FIVE cards at irregular angles and varying heights
 * rather than the tell-tale two at 90 degrees.
 */
export function scrub(rng, s = 0.8) {
  const cards = [];
  const n = 5;
  for (let i = 0; i < n; i++) {
    const a = (i / n) * Math.PI + rng.range(-0.3, 0.3);
    const w = s * rng.range(0.8, 1.3), h = s * rng.range(0.6, 1.05);
    const g = plane(w, h, { segments: 2 });
    xf(g, { euler: [Math.PI / 2 + rng.range(-0.2, 0.2), a, 0], pos: [rng.range(-0.1, 0.1) * s, h * 0.48, rng.range(-0.1, 0.1) * s] });
    cards.push(g);
  }
  const stems = [];
  for (let i = 0; i < 4; i++) {
    const a = rng() * 6.28;
    stems.push(tube([
      new THREE.Vector3(0, 0, 0),
      new THREE.Vector3(Math.cos(a) * s * 0.18, s * 0.4, Math.sin(a) * s * 0.18),
    ], 0.012, 4, {}));
  }
  const foli = mergeGeos(cards);
  applyVertexColorAO(foli, { ground: 0, groundFade: s * 0.5, groundAmount: 0.5, min: 0.3 });
  return { foliage: foli, wood_plank: mergeGeos(stems) };
}

/**
 * Reed / weed tuft, for the wet centre of the canal. Individual blades rather
 * than cards, because at the canal floor the player is 2 m away and cards read
 * as cards at that distance.
 */
export function reeds(rng, h = 0.85, count = 12) {
  const m = new Mesher();
  for (let i = 0; i < count; i++) {
    const a = rng() * 6.28;
    const r = rng() * 0.16;
    const bx = Math.cos(a) * r, bz = Math.sin(a) * r;
    const hh = h * rng.range(0.5, 1.25);
    const bend = rng.range(0.15, 0.6);
    const ba = rng() * 6.28;
    const w = 0.016 * rng.range(0.7, 1.4);
    const n = 4;
    let prevL = null, prevR = null;
    for (let k = 0; k <= n; k++) {
      const t = k / n;
      const y = t * hh;
      const off = bend * t * t * hh * 0.4;
      const x = bx + Math.cos(ba) * off, z = bz + Math.sin(ba) * off;
      const ww = w * (1 - t * 0.85);
      const nx = Math.cos(ba + 1.57), nz = Math.sin(ba + 1.57);
      const l = m.vert(x - nx * ww, y, z - nz * ww, Math.cos(ba), 0.3, Math.sin(ba), t * hh, 0);
      const rr = m.vert(x + nx * ww, y, z + nz * ww, Math.cos(ba), 0.3, Math.sin(ba), t * hh, ww * 2);
      if (prevL != null) m.quad(prevL, prevR, rr, l);
      prevL = l; prevR = rr;
    }
  }
  const g = m.geometry();
  g.computeVertexNormals();
  applyVertexColorAO(g, { ground: 0, groundFade: h * 0.35, groundAmount: 0.55, min: 0.28 });
  return g;
}

/** Weeds sprouting from a crack — used along kerbs and the canal expansion joints. */
export function crackWeeds(rng, len = 0.5) {
  return reeds(rng, 0.3, 6);
}

/**
 * Potted plant / oil-drum planter. The one piece of deliberate, cared-for green
 * in the map, placed by a market doorway. Contrast of intent, not just colour.
 */
export function planter(rng) {
  const pot = mergeGeos([
    xf(cone(0.24, 0.3, 0.46, 12, { openEnded: true }), { pos: [0, 0.23, 0] }),
    xf(cone(0.31, 0.29, 0.05, 12, { bottom: false }), { pos: [0, 0.455, 0] }),
    xf(cylinder(0.24, 0.03, 12), { pos: [0, 0.02, 0] }),
  ]);
  const soil = xf(plane(0.55, 0.55, {
    segments: 3,
    height: (x, z) => 0.42 - 0.03 * (x * x + z * z) * 4,
  }), {});
  const leaves = scrub(rng, 0.62);
  xf(leaves.foliage, { pos: [0, 0.42, 0] });
  return {
    metal_rusted: pot,
    gravel: soil,
    foliage: leaves.foliage,
    wood_plank: xf(leaves.wood_plank, { pos: [0, 0.42, 0] }),
  };
}

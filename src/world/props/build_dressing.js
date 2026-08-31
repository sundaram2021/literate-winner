// ---------------------------------------------------------------------------
// props/build_dressing.js — the last 20% that does 80% of the work.
//
//   * The overhead cable web. Real catenaries between the market poles, across
//     the street, over the canal and into the compound. Cheapest possible way to
//     break up the sky, layer the frame at every depth, and give every hero
//     sightline a foreground occluder.
//   * Debris placed where PHYSICS would put it: at the foot of damaged walls, in
//     the lee of cover, washed into the canal's low point, pooled in doorways.
//   * The burnt sedan, which is the market's hard cover and its darkest value.
//   * Shell casings and blood-free battle history around the fighting positions.
//   * The lights: one shadow-casting flickering floodlight, plus a handful of
//     shadowless local lamps that each earn their place.
// ---------------------------------------------------------------------------

import * as THREE from 'three';
import {
  uvBox, chamferBox, cylinder, cone, tube, pipe, mergeGeos, xf, plane, catenary,
  rubblePile, applyVertexColorAO, Mesher, sheet, uvShift,
} from '../geo.js';
import { L } from './layout.js';
import {
  rubbleChunk, brickChunk, shellCasing, paperSheet, screeSkirt, rebar, crate,
  drum, pallet, tyre, chair, burstSandbag,
} from './clutter.js';
import { powerLine, severedCable, clothesLine } from './urban.js';
import { sedan, cargoTrike } from './vehicles.js';
import { scrub } from './nature.js';

const V = (x, y, z) => new THREE.Vector3(x, y, z);

/* ============================================================ cable web */

/**
 * Every span here is a solved hyperbolic cosine (geo.catenary). The sag values
 * are tuned per span length so the whole web reads as one consistently tensioned
 * system rather than a set of unrelated droops — that consistency is what makes
 * it look observed rather than invented.
 */
export function buildCables(sink, rng) {
  const spans = [];
  const drops = [];
  const poles = sink.poleLine || [];

  // 1) trunk line down the market street, pole to pole, 3 conductors
  for (let i = 0; i < poles.length - 1; i++) {
    const a = poles[i], b = poles[i + 1];
    const dz = Math.abs(b.z - a.z);
    for (let k = 0; k < 3; k++) {
      const off = (k - 1) * 0.62;
      const y = a.h + 0.55 - Math.abs(off) * 0.06;
      spans.push(powerLine(
        V(a.x + off, y, a.z), V(b.x + off, y + rng.range(-0.12, 0.12), b.z),
        dz * 0.055 + rng.range(0, 0.15), 0.017, 16,
      ));
    }
    // one lower service conductor, saggier
    spans.push(powerLine(
      V(a.x, a.h - 0.6, a.z), V(b.x, b.h - 0.6, b.z), dz * 0.085, 0.013, 14,
    ));
  }

  // 2) service drops crossing the street to the west row, at head height —
  //    these are the foreground occluders when looking up the street
  for (let i = 0; i < poles.length; i++) {
    const p = poles[i];
    const toWest = L.westRow.x1 + 0.1;
    const yb = rng.range(4.2, 6.4);
    spans.push(powerLine(V(p.x, p.h - 0.2, p.z), V(toWest, yb, p.z + rng.range(-2.2, 2.2)),
      (p.x - toWest) * -0.09 + 0.5, 0.014, 16));
    // and east to the market row
    const toEast = L.eastRow.x0 - 0.1;
    spans.push(powerLine(V(p.x, p.h - 0.45, p.z), V(toEast, rng.range(3.6, 6.0), p.z + rng.range(-2.5, 2.5)),
      0.55, 0.013, 14));
  }

  // 3) THE canal crossings. Three spans over the trench, so from the canal floor
  //    you always have a cable somewhere in the upper frame.
  for (const [z, sag, y] of [[-30.0, 1.5, 7.2], [-4.0, 1.9, 6.4], [26.5, 1.6, 7.6]]) {
    spans.push(powerLine(V(L.eastRow.x1 + 0.2, y, z), V(L.yard.x0 + 5.0, L.yardY + y - 0.9, z + rng.range(-1.5, 1.5)),
      sag, 0.019, 22));
    spans.push(powerLine(V(L.eastRow.x1 + 0.2, y - 0.7, z + 0.5), V(L.yard.x0 + 5.0, L.yardY + y - 1.8, z + 1.0),
      sag * 1.2, 0.014, 22));
  }
  // a snapped one, hanging into the canal — reads as damage, and it is the
  // single best foreground element for the shot down the trench
  {
    const from = V(L.eastRow.x1 + 0.2, 6.6, -17.5);
    const pts = [];
    for (let i = 0; i <= 18; i++) {
      const t = i / 18;
      pts.push(V(from.x + t * 7.5, from.y - Math.pow(t, 1.7) * 10.4, from.z + Math.sin(t * 2.6) * 1.4));
    }
    spans.push(tube(pts, 0.019, 5, {}));
    // and where it lies coiled on the apron
    const coil = [];
    for (let i = 0; i <= 46; i++) {
      const a = i * 0.42;
      const r = 0.55 + Math.sin(i * 0.31) * 0.25;
      coil.push(V(L.eastRow.x1 + 7.6 + Math.cos(a) * r, -3.6 + Math.sin(i * 0.7) * 0.05, -16.0 + Math.sin(a) * r));
    }
    spans.push(tube(coil, 0.019, 4, {}));
  }

  // 4) compound: floodmast feeds and a line to the customs block
  spans.push(powerLine(V(9.0, L.yardY + 8.2, -38.0), V(12.5, L.yardY + 6.6, -31.0), 0.4, 0.014, 12));
  spans.push(powerLine(V(12.5, L.yardY + 6.6, -31.0), V(16.2, L.yardY + 5.0, -16.0), 0.6, 0.014, 14));
  spans.push(powerLine(V(30.0, L.yardY + 5.0, -8.0), V(34.5, L.yardY + 7.8, -22.0), 0.9, 0.014, 16));
  spans.push(powerLine(V(30.0, L.yardY + 5.2, -6.0), V(44.0, L.yardY + 8.6, 6.0), 1.4, 0.014, 18));

  // 5) severed cables dangling from every breach and lintel we care about
  for (const p of [
    V(L.eastRow.x1 - 0.4, 5.9, -12.2), V(L.eastRow.x1 - 0.4, 6.2, -22.6),
    V(L.eastRow.x0 + 0.4, 2.7, -33.5), V(L.westRow.x1 - 0.3, 3.2, 6.0),
    V(L.eastRow.x1 - 0.3, 3.3, 3.0), V(L.customs.x0 + 0.3, L.yardY + 4.6, -12.0),
  ]) {
    drops.push(severedCable(rng, p, rng.range(1.4, 3.4), rng.range(0.013, 0.022)));
  }

  sink.add('metal_rusted', mergeGeos(spans));
  sink.add('rubber', mergeGeos(drops));

  // clothes lines across the street between the two rows — human scale, and
  // superb rim-lit mid-ground layering when the sun is behind them
  for (const z of [-36.5, -20.0, 4.5, 27.5]) {
    const cl = clothesLine(rng,
      V(L.westRow.x1 + 0.2, rng.range(4.0, 5.6), z),
      V(L.eastRow.x0 - 0.2, rng.range(3.6, 5.2), z + rng.range(-1.5, 1.5)), 1.1);
    sink.add('metal_brushed', cl.metal_brushed);
    sink.add(rng.pick(['tarp_fabric', 'acc_bluetarp', 'acc_greentarp']), cl.tarp_fabric);
  }
}

/* ============================================================ hero props */

export function buildHeroProps(sink, rng) {
  // --- burnt-out sedan on its side, market street, used as hard cover
  const h = sink.heroSedan || { x: L.street.x1 - 3.6, z: -12.5, yaw: 0.42 };
  const car = sedan(rng, { burnt: true, onSide: 1 });
  for (const k in car) xf(car[k], { yaw: h.yaw, pos: [h.x, 0.02, h.z] });
  sink.add('acc_charred', car.metal_painted);
  sink.add('metal_rusted', car.metal_rusted);
  sink.add('rubber', car.rubber);
  sink.add('metal_brushed', car.metal_brushed);
  // collider: chest-high hard cover
  sink.colliderAt(h.x, 0.75, h.z, 4.4, 1.5, 1.85, 'metal', { yaw: h.yaw, climbable: true });
  // scorch: a darkened ground patch and a scatter of glass + burnt debris
  const sc = plane(7.0, 5.0, {
    segments: 5,
    height: (x, z) => 0.004 * (1 - Math.hypot(x / 3.5, z / 2.5)),
  });
  xf(sc, { yaw: h.yaw, pos: [h.x, 0.012, h.z] });
  sink.add('acc_charred', sc);
  for (let i = 0; i < 40; i++) {
    const a = rng() * 6.28, r = Math.pow(rng(), 0.55) * 4.0;
    sink.inst('gchip' + (i % 3), 'glass_broken', () => {
      const g = plane(rng.range(0.05, 0.14), rng.range(0.05, 0.13), {});
      return xf(g, { euler: [rng.range(-0.2, 0.2), rng() * 6.28, rng.range(-0.2, 0.2)] });
    }, { pos: [h.x + Math.cos(a) * r, 0.016, h.z + Math.sin(a) * r], yaw: rng() * 6.28 });
  }
  for (let i = 0; i < 14; i++) {
    const a = rng() * 6.28, r = Math.pow(rng(), 0.6) * 3.6;
    sink.inst('rchunk' + (i % 4), 'concrete_rough', () => rubbleChunk(rng, rng.range(0.15, 0.34)), {
      pos: [h.x + Math.cos(a) * r, 0.02, h.z + Math.sin(a) * r], yaw: rng() * 6.28,
    });
  }
  // a wheel that came off, and a fallen door plate
  sink.inst('tyre', 'rubber', () => tyre(rng), { pos: [h.x - 2.6, 0.02, h.z + 2.9], euler: [1.5, 0.6, 0] });

  // --- a cargo trike tipped over further up the street
  {
    const tk = cargoTrike(rng);
    for (const k in tk) xf(tk[k], { euler: [0, -1.1, 1.35], pos: [L.street.x0 + 2.8, 0.55, 18.5] });
    sink.add('acc_teal', tk.metal_painted);
    sink.add('wood_plank', tk.wood_plank);
    sink.add('rubber', tk.rubber);
    sink.add('metal_brushed', tk.metal_brushed);
    sink.colliderAt(L.street.x0 + 2.8, 0.5, 18.5, 1.7, 1.0, 2.4, 'metal', { yaw: -1.1 });
    for (let i = 0; i < 7; i++) {
      sink.inst('crate1', 'wood_crate', () => crate(rng), {
        pos: [L.street.x0 + 2.8 + rng.gauss(0, 1.4), 0.02, 18.5 + rng.gauss(0, 1.3)],
        euler: [rng.chance(0.5) ? rng.range(-1.6, 1.6) : 0, rng() * 6.28, 0],
      });
    }
  }
}

/* ============================================================= debris pass */

/**
 * Debris placement rules, applied instead of a uniform scatter:
 *   1. Rubble collects at the FOOT of a damaged wall, in a wedge, not in a ring.
 *   2. Loose light objects (paper, glass) collect in the LEE of solid cover.
 *   3. Everything washes toward the canal's low point.
 *   4. Casings pool at firing positions, not everywhere.
 */
export function buildDebris(sink, rng) {
  const C = L.canal;

  // 1) wall-foot wedges along both market rows
  const wallLines = [
    { x: L.westRow.x1 + 0.55, out: 1, z0: L.play.z0 + 2, z1: L.play.z1 - 2 },
    { x: L.eastRow.x0 - 0.55, out: -1, z0: L.play.z0 + 2, z1: L.play.z1 - 2 },
    { x: L.eastRow.x1 + 0.55, out: 1, z0: L.play.z0 + 2, z1: L.play.z1 - 2 },
  ];
  for (const line of wallLines) {
    for (let z = line.z0; z < line.z1; z += rng.range(2.2, 6.0)) {
      const n = rng.int(5, 14);
      for (let i = 0; i < n; i++) {
        // wedge: dense at the wall, thinning outward
        const d = Math.pow(rng(), 1.9) * 2.4;
        const x = line.x + line.out * d;
        const zz = z + rng.gauss(0, 1.5);
        const which = rng();
        if (which < 0.45) {
          sink.inst('rchunk' + (i % 4), 'concrete_rough', () => rubbleChunk(rng, rng.range(0.12, 0.4)), {
            pos: [x, 0.02, zz], yaw: rng() * 6.28,
          });
        } else if (which < 0.82) {
          sink.inst('bchk' + (i % 4), 'brick', () => brickChunk(rng), {
            pos: [x, 0.02, zz], yaw: rng() * 6.28, euler: [rng.range(-0.2, 0.2), rng() * 6.28, rng.range(-0.2, 0.2)],
          });
        } else {
          sink.inst('paper' + (i % 4), 'acc_offwhite', () => paperSheet(rng), {
            pos: [x, 0.015, zz], yaw: rng() * 6.28,
          });
        }
      }
      if (rng.chance(0.35)) {
        const s = screeSkirt(rng, rng.range(2.4, 5.0), 1.4, 0.14);
        xf(s, { yaw: line.out > 0 ? Math.PI / 2 : -Math.PI / 2, pos: [line.x + line.out * 0.7, 0.008, z] });
        sink.add('gravel', s);
      }
    }
  }

  // 2) lee-side pooling: light debris downwind (south) of every solid collider
  //    we can cheaply identify — the stall/crate/drum clusters already placed.
  const seeds = [];
  for (const c of sink.colliders) {
    const sy = c.max.y - c.min.y;
    if (sy < 0.5 || sy > 2.6) continue;
    const sx = c.max.x - c.min.x, sz = c.max.z - c.min.z;
    if (sx > 9 || sz > 9 || sx < 0.4 || sz < 0.4) continue;
    if (c.min.y < -3 || c.min.y > 2) continue;
    seeds.push(c);
    if (seeds.length > 160) break;
  }
  for (let i = 0; i < seeds.length; i += 2) {
    const c = seeds[i];
    const cx = (c.min.x + c.max.x) / 2, cz = (c.min.z + c.max.z) / 2;
    const n = rng.int(2, 6);
    for (let k = 0; k < n; k++) {
      const off = rng.range(0.45, 1.5);
      const x = cx + rng.gauss(0, 0.5), z = cz - off;   // lee = -Z
      if (rng.chance(0.55)) {
        sink.inst('paper' + (k % 4), 'acc_offwhite', () => paperSheet(rng), { pos: [x, c.min.y + 0.012, z], yaw: rng() * 6.28 });
      } else {
        sink.inst('bchk' + (k % 4), 'brick', () => brickChunk(rng), { pos: [x, c.min.y + 0.02, z], yaw: rng() * 6.28 });
      }
    }
  }

  // 3) washed into the canal: the channel bed collects everything
  for (let i = 0; i < 40; i++) {
    const z = rng.range(C.z0 + 2, C.z1 - 2);
    const x = rng.range(C.chanX0 - 0.3, C.chanX1 + 0.3);
    const which = rng();
    if (which < 0.35) {
      sink.inst('rchunk' + (i % 4), 'concrete_rough', () => rubbleChunk(rng, rng.range(0.12, 0.36)), {
        pos: [x, C.chanY + 0.02, z], yaw: rng() * 6.28,
      });
    } else if (which < 0.6) {
      sink.inst('tyre', 'rubber', () => tyre(rng), { pos: [x, C.chanY + 0.03, z], euler: [1.5, rng() * 6.28, 0] });
    } else if (which < 0.8) {
      sink.inst('pallet', 'wood_plank', () => pallet(rng), {
        pos: [x, C.chanY + 0.02, z], euler: [rng.range(-0.1, 0.1), rng() * 6.28, rng.range(-0.1, 0.1)],
      });
    } else {
      sink.inst('crate2', 'wood_crate', () => crate(rng), {
        pos: [x, C.chanY + 0.02, z], euler: [rng.range(-1.6, 1.6), rng() * 6.28, 0],
      });
    }
  }
  // silt/debris dams where the piers interrupt the flow
  for (const [px, pz] of L.bridge.piers) {
    const s = screeSkirt(rng, 2.4, 1.8, 0.22);
    xf(s, { yaw: Math.PI / 2, pos: [px, C.floorY + 0.01, pz + 1.8] });
    sink.add('gravel', s);
  }

  // 4) casings + spent belts at the fighting positions only
  const firingPos = [
    [8.9, L.yardY, -24.0], [8.9, L.yardY, 30.0], [15.5, L.yardY, 20.0],
    [L.tower.x + 1.4, L.yardY + 7.1, L.tower.z], [31.0, L.yardY, 26.0],
    [L.eastRow.x1 - 1.2, L.upperY + 0.02, -35.0], [L.eastRow.x1 - 1.2, L.upperY + 0.02, -14.0],
    [L.bridge.x0 + 2.0, L.bridge.deckY + 0.02, L.bridge.z1 - 1.2],
    [L.street.x1 - 3.0, 0.02, -14.5],
  ];
  for (const [fx, fy, fz] of firingPos) {
    const n = rng.int(22, 46);
    for (let i = 0; i < n; i++) {
      const a = rng() * 6.28, r = Math.pow(rng(), 0.5) * 1.5;
      sink.inst('case' + (i % 4), 'metal_brushed', () => shellCasing(rng), {
        pos: [fx + Math.cos(a) * r, fy + 0.005, fz + Math.sin(a) * r], yaw: rng() * 6.28,
      });
    }
  }

  // 5) blast scorch patches: dark ground decals as real (offset) geometry
  for (const [sx, sy, sz2, r] of [
    [-16.0, 0.012, -30.0, 2.2], [-25.0, 0.012, 6.0, 1.7], [1.6, C.floorY + 0.012, -8.0, 2.6],
    [12.0, L.yardY + 0.042, -6.0, 2.0], [-11.5, 0.012, 24.0, 1.5], [2.0, C.floorY + 0.012, 22.0, 1.9],
  ]) {
    const g = plane(r * 2.6, r * 2.6, {
      segments: 5,
      height: (x, z) => -0.05 * Math.max(0, 1 - Math.hypot(x, z) / r) ** 1.6,
    });
    xf(g, { yaw: rng() * 6.28, pos: [sx, sy, sz2] });
    sink.add('acc_charred', g);
    const sk = screeSkirt(rng, r * 2.2, r * 1.4, 0.1);
    xf(sk, { yaw: rng() * 6.28, pos: [sx, sy, sz2] });
    sink.add('gravel', sk);
    for (let i = 0; i < 12; i++) {
      const a = rng() * 6.28, rr = r * (0.7 + rng() * 1.3);
      sink.inst('rchunk' + (i % 4), 'concrete_rough', () => rubbleChunk(rng, rng.range(0.1, 0.3)), {
        pos: [sx + Math.cos(a) * rr, sy + 0.01, sz2 + Math.sin(a) * rr], yaw: rng() * 6.28,
      });
    }
    if (rng.chance(0.6)) {
      const rb = rebar(rng, rng.range(0.4, 0.9));
      xf(rb, { euler: [rng.range(-0.6, 0.6), rng() * 6.28, rng.range(-0.6, 0.6)], pos: [sx + rng.range(-1, 1), sy, sz2 + rng.range(-1, 1)] });
      sink.add('metal_rusted', rb);
    }
  }

  // 6) toppled furniture spilling out of the market halls onto the street
  for (let i = 0; i < 8; i++) {
    sink.inst('chair', 'wood_plank', () => chair(rng), {
      pos: [L.eastRow.x0 - rng.range(0.8, 3.5), 0.02, rng.range(L.play.z0 + 4, L.play.z1 - 4)], yaw: rng() * 6.28,
    });
  }
}

/* ================================================================== lights */

/**
 * The light budget, spent deliberately.
 *
 * The sun (owned by Lighting.js) is the ONLY shadow-casting light that matters,
 * plus exactly one here: the compound floodlight, because a flickering hard
 * shadow raking across HESCO and containers is worth its cost on its own.
 * Everything else is shadowless and small-radius: warm interior spill from two
 * market doorways so the openings read as depth rather than as black holes, warm
 * lamps in the two tunnel mouths, and one cool bounce under the bridge so the
 * canal's shadow interior stays readable instead of crushing to black.
 */
export function buildLights(sink, rng) {
  const lights = [];
  const S = (hex) => new THREE.Color().setHex(hex, THREE.SRGBColorSpace);

  // --- 1. the hero: flickering floodlight in the compound (SHADOW CASTER)
  const fa = sink.floodAt || { x: 34.5, y: L.yardY + 8.3, z: -22.0 };
  const flood = new THREE.SpotLight(0xffe2b4, 40.0, 34, 0.72, 0.45, 1.6);
  flood.name = 'CompoundFlood';
  flood.position.set(fa.x, fa.y, fa.z);
  flood.castShadow = true;
  flood.shadow.mapSize.set(1024, 1024);
  flood.shadow.bias = -0.0009;
  flood.shadow.normalBias = 0.03;
  flood.shadow.radius = 3;
  flood.shadow.camera.near = 0.6;
  flood.shadow.camera.far = 40;
  const ft = new THREE.Object3D();
  ft.position.set(fa.x - 15.0, L.yardY, fa.z + 9.0);
  flood.target = ft;
  sink.extras.push(ft);
  lights.push(flood);

  // a second head on the same mast, aimed down the canal wall, no shadow
  const flood2 = new THREE.SpotLight(0xffd9a4, 16.0, 30, 0.62, 0.5, 1.8);
  flood2.name = 'CompoundFlood2';
  flood2.position.set(fa.x, fa.y - 0.2, fa.z);
  const ft2 = new THREE.Object3D();
  ft2.position.set(L.canal.wallX0, -3.0, fa.z - 12.0);
  flood2.target = ft2;
  sink.extras.push(ft2);
  lights.push(flood2);

  // --- 2. warm interior spill from two market doorways (no shadow)
  for (const [x, y, z, i] of [
    [L.eastRow.x0 + 1.6, 2.2, -35.0, 5.5],
    [L.eastRow.x0 + 1.6, 2.2, -17.5, 4.5],
    [L.eastRow.x0 + 1.4, L.upperY + 2.0, -20.5, 3.2],
    [L.customs.x0 + 6.4, L.yardY + 3.7, -11.0, 4.0],
  ]) {
    const p = new THREE.PointLight(0xffbb6a, i, 9.0, 2.0);
    p.name = 'InteriorSpill';
    p.position.set(x, y, z);
    lights.push(p);
  }

  // --- 3. tunnel emergency lamps (no shadow, tight radius)
  for (const [x, y, z] of [
    [1.2, L.canal.floorY + 2.6, L.canal.z0 - 3.6],
    [1.2, L.canal.floorY + 2.6, L.canal.z1 + 3.6],
    [6.6, L.canal.floorY + 1.9, L.culvert.z],
  ]) {
    const p = new THREE.PointLight(0xffc456, 3.6, 8.0, 2.0);
    p.name = 'TunnelLamp';
    p.position.set(x, y, z);
    lights.push(p);
  }

  // --- 4. cool bounce under the bridge, so the money shot's shadow interior
  //        holds detail instead of crushing. This is a cheat and a good one.
  const bounce = new THREE.PointLight(0x8fb6d8, 3.2, 22.0, 1.4);
  bounce.name = 'CanalBounce';
  bounce.position.set(-1.0, L.bridge.deckY - 2.6, (L.bridge.z0 + L.bridge.z1) / 2);
  lights.push(bounce);

  const bounce2 = new THREE.PointLight(0x9fc0e0, 2.0, 18.0, 1.4);
  bounce2.name = 'CanalBounce2';
  bounce2.position.set(1.6, L.canal.floorY + 2.0, -18.0);
  lights.push(bounce2);

  for (const l of lights) sink.light(l);
  return { flood, flood2, lights };
}

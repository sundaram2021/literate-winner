// ---------------------------------------------------------------------------
// level/layout.js — AL-RAQIB CROSSING: the single source of truth for geometry.
//
// Every number the map is built from lives here, named, so the canal wall, the
// bridge abutment and the nav bounds can never drift out of agreement. The map
// is three north-south lanes with the canal down the middle:
//
//        X:  -54 ......... -22 ..... -12 .. -9.4 ...... 4.2 . 7 ....... 50
//            |  west row  | street |  east  | canal apron | wall | compound |
//            |  (market)  |        |  row   |   + floor   |      | (customs)|
//
// The sun rakes almost due north (+Z) at 17 degrees, i.e. straight down the
// canal axis, which is what makes the bridge throw parallel light bars across
// the canal floor. Every elevation below is chosen against that shear.
// ---------------------------------------------------------------------------

import * as THREE from 'three';

export const L = {
  // ------------------------------------------------------------------ world
  world: { x0: -58, x1: 58, z0: -50, z1: 50, y0: -8, y1: 28 },
  play: { x0: -55, x1: 53, z0: -46, z1: 46 },

  streetY: 0.0,
  yardY: 0.4,

  // ------------------------------------------------------------------ canal
  canal: {
    z0: -45, z1: 45,
    kerbX0: -9.95, kerbX1: -9.4, kerbY: 0.16,   // low mantle-able lip
    apronX0: -9.4, apronX1: -1.0,               // 8.4 m run, 4.6 m drop = 28.7 deg
    floorX0: -1.0, floorX1: 4.2,
    floorY: -4.6,
    chanX0: 0.35, chanX1: 3.40, chanY: -4.78,
    waterY: -4.44,
    wallX0: 4.2, wallX1: 5.0, wallTop: 0.4,
    copeX1: 7.0,
    endWallT: 2.2,
  },

  // ----------------------------------------------------------------- bridge
  bridge: {
    z0: 11.5, z1: 22.5,
    x0: -11.0, x1: 7.0,
    deckY: 1.35, thick: 0.60,                   // underside 0.75
    parapetH: 1.05,
    gaps: [13.4, 14.9, 19.6, 21.0],             // transverse slot centres (Z)
    gapW: 0.32,
    holeX0: -4.6, holeX1: 1.2, holeZ0: 15.7, holeZ1: 18.5,
    piers: [[-3.2, 17.0], [2.2, 17.0]],
    rampWX0: -20.0, rampWX1: -11.0,             // west approach, 0 -> 1.35
    rampEX0: 7.0, rampEX1: 13.5,                // east approach, 1.35 -> 0.4
  },

  // ------------------------------------------------------------- market row
  street: { x0: -38.0, x1: -22.0 },             // asphalt carriageway
  walkway: { x0: -12.0, x1: -9.4 },             // canal-side pavement
  westRow: { x0: -52.0, x1: -38.0 },
  eastRow: { x0: -22.0, x1: -12.0 },

  // Buildings: [zMin, zMax, height, material, roofKind]
  west: [
    { z0: -44, z1: -31, h: 7.4, mat: 'plaster_wall', tank: true },
    { z0: -29, z1: -17, h: 9.8, mat: 'brick', tank: true, dish: true },
    { z0: -15, z1: -1, h: 6.6, mat: 'acc_ochre', dish: true },
    { z0: 2, z1: 16, h: 8.6, mat: 'plaster_wall', mast: true },
    { z0: 19, z1: 33, h: 6.2, mat: 'acc_cool', tank: true },
  ],
  east: [
    { z0: -42, z1: -28, h: 7.0, mat: 'plaster_wall', hall: true, upper: true, roofLadder: true },
    { z0: -25, z1: -10, h: 7.0, mat: 'acc_ochre', hall: true, upper: true, breach: true },
    { z0: -7, z1: 8, h: 5.6, mat: 'brick', hall: true, extStair: true },
    { z0: 25, z1: 37, h: 6.8, mat: 'plaster_wall', hall: true, dish: true },
  ],
  upperY: 3.6,          // first-floor slab top in the east row
  floorT: 0.35,

  // --------------------------------------------------------------- compound
  yard: { x0: 5.0, x1: 50.0, z0: -44.0, z1: 42.0 },
  customs: { x0: 16, x1: 30, z0: -18, z1: -4, h: 5.2 },
  tower: { x: 12.5, z: -31.0, h: 7.0, base: 3.2, top: 2.6 },
  stack: { x0: 24, z0: 3 },
  canopyAt: { x: 13.5, z: 26.5 },

  // ------------------------------------------------------------- crosscuts
  culvert: { z: -20.0, w: 2.6, h: 2.4, x0: 4.2, x1: 9.8, stairX1: 12.6 },
  eastStair: { z0: 6.0, x0: 4.2, x1: 6.6, steps: 16, rise: 0.3125, run: 0.34 },
  pipeCross: { z: -38.0, r: 0.72, y: 0.55 },
  footBridge: { z: 33.0, w: 1.7, y: 0.62 },
  eastLadders: [-12.0, 26.0],

  // ------------------------------------------------------------------- sun
  // to-sun direction; almost due +Z so light streams down the canal and the
  // street, and the bridge shadow shears 3.4 m west / 16.7 m south per 5.35 m.
  sunToSun: new THREE.Vector3(0.19, 0.30, 0.935).normalize(),
};

/** Ramp step tables: a visually smooth slope with a stepped collider under it. */
export function slopeSteps(x0, x1, y0, y1, rise = 0.16) {
  const n = Math.max(1, Math.round(Math.abs(y1 - y0) / rise));
  const out = [];
  for (let i = 0; i < n; i++) {
    const a = x0 + ((x1 - x0) * i) / n;
    const b = x0 + ((x1 - x0) * (i + 1)) / n;
    // top surface at the MIDPOINT of the ideal slope across this tread, so the
    // collider never deviates from the visible surface by more than rise/2
    const y = y0 + ((y1 - y0) * (i + 0.5)) / n;
    out.push({ a, b, y });
  }
  return out;
}

export const ACCENTS = {
  // name            base material    tint (sRGB)  keepMap
  acc_teal: ['metal_painted', 0x2f9a8c, false],
  acc_azure: ['metal_painted', 0x4b7ea8, false],
  acc_rustred: ['metal_painted', 0x9c4229, false],
  acc_green: ['metal_painted', 0x55743c, false],
  acc_charred: ['metal_painted', 0x241f1b, false],
  acc_offwhite: ['metal_painted', 0xbdb7a6, false],
  acc_doorteal: ['wood_plank', 0x2f8278, false],
  acc_doorblue: ['wood_plank', 0x35597e, false],
  acc_ochre: ['plaster_wall', 0xc79a63, true],
  acc_cool: ['plaster_wall', 0x99a5a2, true],
  acc_greentarp: ['tarp_fabric', 0xb9c47a, true],
  acc_bluetarp: ['tarp_fabric', 0x5f88a2, false],
  // stagnant canal water; Level._mat additionally strips the ORM maps and drops
  // the roughness so this is the one genuinely reflective surface in the map.
  acc_water: ['concrete_floor', 0x22423c, false],
};

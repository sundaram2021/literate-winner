// ---------------------------------------------------------------------------
// props/build_terrain.js — ground planes, perimeter sealing and the backdrop.
//
// Two jobs, both invisible when done right:
//   1. Give every lane a correctly-tiled, correctly-tagged ground surface with
//      real transitions between them (kerbs, gutter strips, sand drift over
//      asphalt) rather than three coplanar rectangles butted together.
//   2. Seal the play area so the player can never see the edge of the world,
//      using in-fiction devices — a collapsed terrace, a rubble berm, a HESCO
//      line — and then stack three backdrop shells behind them.
// ---------------------------------------------------------------------------

import * as THREE from 'three';
import {
  uvBox, chamferBox, cylinder, cone, mergeGeos, xf, plane, joint, parapet,
  crackedWall, rubblePile, applyVertexColorAO, skirting, Mesher, uvShift,
} from '../geo.js';
import { L } from './layout.js';
import { kerbRun, drainGrate } from './urban.js';
import { screeSkirt, rubbleChunk, brickChunk } from './clutter.js';
import {
  desertPlate, buildTownRing, minaret, mosqueDome, hillRing,
} from './backdrop.js';

/** Ground plates for the three lanes, plus the transitions between them. */
export function buildGround(sink, rng) {
  const C = L.canal;

  // ---- market lane: sand hardstanding either side of the asphalt street
  const mk = (x0, x1, z0, z1, mat, y = 0) => {
    const g = plane(x1 - x0, z1 - z0, { segments: Math.max(1, Math.round((x1 - x0) / 8)) });
    xf(g, { pos: [(x0 + x1) / 2, y, (z0 + z1) / 2] });
    uvShift(g, (x0 + x1) / 2, (z0 + z1) / 2);
    sink.add(mat, g);
  };
  mk(L.play.x0, L.street.x0, L.play.z0, L.play.z1, 'sand_ground');
  mk(L.street.x1, C.kerbX1, L.play.z0, L.play.z1, 'sand_ground');

  // asphalt carriageway with a crowned camber and a gutter each side
  const cw = plane(L.street.x1 - L.street.x0, L.play.z1 - L.play.z0, {
    segments: 24,
    height: (x) => 0.055 * (1 - (x / ((L.street.x1 - L.street.x0) / 2)) ** 2),
  });
  xf(cw, { pos: [(L.street.x0 + L.street.x1) / 2, 0.002, 0] });
  uvShift(cw, (L.street.x0 + L.street.x1) / 2, 0);
  sink.add('asphalt', cw);

  // kerbs + gutter drains
  for (const [x, yaw] of [[L.street.x0 - 0.11, Math.PI / 2], [L.street.x1 + 0.11, -Math.PI / 2]]) {
    const k = kerbRun(L.play.z1 - L.play.z0, 0.14, 0.22, 1.1);
    xf(k, { yaw, pos: [x, 0, 0] });
    sink.add('concrete_rough', k);
  }
  for (let z = L.play.z0 + 7; z < L.play.z1; z += 13.5) {
    sink.inst('drain', 'steel_grate', () => drainGrate(rng), {
      pos: [L.street.x0 + 0.5, 0.03, z + rng.range(-1, 1)],
    });
  }

  // ---- compound yard: gravel, very slightly higher than the street
  mk(C.copeX1, L.yard.x1, L.yard.z0, L.yard.z1, 'gravel', L.yardY);

  // ---- colliders: a small number of big slabs, tagged per surface
  sink.collider([L.play.x0 - 3, -1.2, L.play.z0 - 3], [L.street.x0, 0.0, L.play.z1 + 3], 'sand');
  sink.collider([L.street.x0, -1.2, L.play.z0 - 3], [L.street.x1, 0.055, L.play.z1 + 3], 'concrete');
  sink.collider([L.street.x1, -1.2, L.play.z0 - 3], [C.kerbX1, 0.0, L.play.z1 + 3], 'sand');
  sink.collider([C.copeX1, -1.2, L.yard.z0 - 3], [L.yard.x1 + 4, L.yardY, L.yard.z1 + 3], 'dirt');

  // sand drift creeping over the asphalt from the south — direction of the
  // prevailing wind, and it stops the street/sand boundary reading as a seam
  for (let i = 0; i < 14; i++) {
    const z = rng.range(L.play.z0 + 2, L.play.z1 - 2);
    const fromWest = rng.chance(0.5);
    const w = rng.range(2.5, 7.5), d = rng.range(1.6, 4.5);
    const x = fromWest ? L.street.x0 + w * 0.35 : L.street.x1 - w * 0.35;
    const g = plane(w, d, {
      segments: 4,
      height: (px, pz) => {
        const t = Math.max(0, 1 - Math.hypot(px / (w * 0.5), pz / (d * 0.5)));
        return 0.004 + 0.075 * Math.pow(t, 1.5);
      },
    });
    xf(g, { yaw: rng.range(-0.4, 0.4), pos: [x, 0.05, z] });
    uvShift(g, x, z);
    sink.add('sand_ground', g);
  }
}

/**
 * Perimeter. The play space is closed on all four sides by something that
 * belongs in the fiction, and each closure is at a different height so the
 * skyline never flattens.
 */
export function buildPerimeter(sink, rng) {
  const C = L.canal;

  // --- WEST: a terrace of collapsed shopfronts behind the west market row
  for (let z = L.play.z0; z < L.play.z1; z += 8.5) {
    const zl = Math.min(8.2, L.play.z1 - z);
    const h = rng.range(4.4, 8.2);
    const { geo } = crackedWall(zl, h, rng, { thickness: 0.5, damage: rng.range(0.2, 0.5) });
    xf(geo, { yaw: Math.PI / 2, pos: [L.play.x0 + 0.25, 0, z + zl / 2] });
    sink.add(rng.chance(0.5) ? 'plaster_wall' : 'brick', geo);
    sink.colliderAt(L.play.x0 - 0.6, h / 2, z + zl / 2, 2.2, h, zl, 'concrete');
    // rubble skirt at the foot — gravity put it there, so we do too
    const s = screeSkirt(rng, zl * 0.9, 1.5, 0.16);
    xf(s, { yaw: Math.PI / 2, pos: [L.play.x0 + 1.2, 0.005, z + zl / 2] });
    sink.add('gravel', s);
  }

  // --- SOUTH: a bombed-out block, and the canal's south retaining wall
  for (let x = L.play.x0; x < C.kerbX1; x += 9) {
    const w = Math.min(8.7, C.kerbX1 - x);
    const h = rng.range(3.2, 7.0);
    const { geo } = crackedWall(w, h, rng, { thickness: 0.55, damage: 0.55, minKeep: 0.3 });
    xf(geo, { pos: [x + w / 2, 0, L.play.z0 - 0.3] });
    sink.add(rng.chance(0.55) ? 'brick' : 'plaster_wall', geo);
    sink.colliderAt(x + w / 2, h / 2, L.play.z0 - 1.1, w, h, 2.0, 'concrete');
    const s = screeSkirt(rng, w * 0.9, 1.7, 0.2);
    xf(s, { pos: [x + w / 2, 0.005, L.play.z0 + 1.0] });
    sink.add('gravel', s);
    if (rng.chance(0.5)) {
      sink.inst('rubblepile', 'concrete_rough', () => rubblePile(rng, 22, 1.7, 0.7), {
        pos: [x + rng.range(1, w - 1), 0.01, L.play.z0 + rng.range(1.2, 2.6)], yaw: rng() * 6.28,
      });
    }
  }

  // --- NORTH: market street closed by a collapsed apartment slab
  for (let x = L.play.x0; x < C.kerbX1; x += 9.5) {
    const w = Math.min(9.2, C.kerbX1 - x);
    const h = rng.range(4.8, 9.4);
    const { geo } = crackedWall(w, h, rng, { thickness: 0.5, damage: 0.32 });
    xf(geo, { yaw: Math.PI, pos: [x + w / 2, 0, L.play.z1 + 0.3] });
    sink.add(rng.chance(0.45) ? 'plaster_wall' : 'acc_ochre', geo);
    sink.colliderAt(x + w / 2, h / 2, L.play.z1 + 1.1, w, h, 2.0, 'concrete');
    const s = screeSkirt(rng, w * 0.9, 1.5, 0.17);
    xf(s, { yaw: Math.PI, pos: [x + w / 2, 0.005, L.play.z1 - 1.0] });
    sink.add('gravel', s);
  }

  // --- EAST + compound edges: precast wall panels on posts, then HESCO beyond
  const panelH = 3.1;
  for (const [ax, z0, z1, yaw] of [
    [L.yard.x1, L.yard.z0, L.yard.z1, 0],
  ]) {
    for (let z = z0; z < z1; z += 3.0) {
      const zl = Math.min(2.94, z1 - z);
      const lean = rng.chance(0.12) ? rng.range(-0.09, 0.09) : 0;
      const g = uvBox(0.16, panelH, zl, { skip: ['px'] });
      xf(g, { euler: [0, yaw, lean], pos: [ax, panelH / 2, z + zl / 2] });
      sink.add('concrete_wall', g);
      const post = xf(chamferBox(0.30, panelH + 0.22, 0.26, 0.02, {}),
        { pos: [ax, (panelH + 0.22) / 2, z] });
      sink.add('concrete_rough', post);
    }
    sink.collider([ax - 0.4, L.yardY, z0 - 1], [ax + 0.5, L.yardY + panelH, z1 + 1], 'concrete');
  }
  for (const [z, yaw] of [[L.yard.z0, 0], [L.yard.z1, 0]]) {
    for (let x = C.copeX1; x < L.yard.x1; x += 3.0) {
      const xl = Math.min(2.94, L.yard.x1 - x);
      const g = uvBox(xl, panelH, 0.16, { skip: ['ny'] });
      xf(g, { pos: [x + xl / 2, L.yardY + panelH / 2, z] });
      sink.add('concrete_wall', g);
    }
    sink.collider([C.copeX1 - 1, L.yardY, z - 0.4], [L.yard.x1 + 1, L.yardY + panelH, z + 0.4], 'concrete');
  }

  // ceiling collider: stops grenades / ragdolls escaping the map upward
  sink.collider([L.play.x0 - 6, L.world.y1 - 0.5, L.play.z0 - 6],
    [L.play.x1 + 6, L.world.y1, L.play.z1 + 6], 'concrete', { noNav: true });
}

/** The three backdrop shells. Written into a SEPARATE sink (no shadows, no AO). */
export function buildBackdrop(sink, rng) {
  sink.add('sand_ground', desertPlate(rng, 980, 48, 60, 50));
  buildTownRing(sink, rng, { inner: { x: 62, z: 54 }, count: 56, farCount: 74 });

  // landmark: minaret + dome, placed north-north-west so it sits just off the
  // canal axis when the player looks down the lane into the sun
  const mn = minaret(rng, 35);
  xf(mn, { pos: [-96, 0, 132] });
  sink.add('plaster_wall', mn);
  const dm = mosqueDome(rng, 6.4);
  xf(dm, { pos: [-112, 0, 124] });
  sink.add('acc_cool', dm);
  const mn2 = minaret(rng, 26);
  xf(mn2, { pos: [156, 0, -84] });
  sink.add('plaster_wall', mn2);

  // a couple of tall chimneys for skyline rhythm
  for (const [x, z, h] of [[64, 150, 30], [-172, -58, 26]]) {
    const ch = mergeGeos([
      xf(cone(2.2, 1.1, h, 12, { openEnded: true }), { pos: [0, h / 2, 0] }),
      xf(cone(1.35, 1.3, 1.2, 12, { openEnded: true }), { pos: [0, h + 0.5, 0] }),
      xf(uvBox(6, 3, 6), { pos: [0, 1.5, 0] }),
    ]);
    xf(ch, { pos: [x, 0, z] });
    sink.add('brick', ch);
  }

  sink.add('sand_ground', hillRing(rng, 340, 620, 88));
}

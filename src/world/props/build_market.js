// ---------------------------------------------------------------------------
// props/build_market.js — Lane A. Two storeys of market street.
//
// Design rules applied throughout:
//   * The sun is almost due +Z, so every NORTH-facing surface blazes and every
//     east/west face is in shadow. The street therefore runs north-south and the
//     buildings are broken into staggered blocks so the frame is a rhythm of hot
//     gable ends against a shadowed canyon. Looking north up the street is
//     looking into the sun: silhouettes, glare, god rays.
//   * Every wall-to-floor and wall-to-wall junction gets a skirting, a pipe run,
//     a rubble skirt or a chamfer. There are no bare two-plane intersections.
//   * Openings get reveals, sills and lintels. Roofs get parapets and coping.
//   * The east row's interiors are real: you enter from the street and shoot out
//     of first-floor windows onto the canal.
// ---------------------------------------------------------------------------

import * as THREE from 'three';
import {
  uvBox, chamferBox, cylinder, cone, tube, pipe, mergeGeos, xf, plane, joint,
  arch, stairs, ladder, parapet, balusters, rubblePile, crackedWall, skirting,
  applyVertexColorAO, Mesher, uvShift, wallWithOpening, openingReveal, frameRect,
  catenary, sheet, corrugated,
} from '../geo.js';
import { L } from './layout.js';
import {
  crate, drum, pallet, tyre, rubbleChunk, brickChunk, rebar, screeSkirt,
  paperSheet, chair, trestleTable, conduitRun, junctionBox, acUnit, waterTank,
  satDish, antennaMast, waterButt,
} from './clutter.js';
import {
  stallFrame, awning, rollerShutter, door, window2, balcony, utilityPole,
  signBoard, bladeSign, streetLamp, hangingLamp, kerbRun, bollard, standpipe,
  clothesLine, roofVent, downpipe,
} from './urban.js';
import { palm, scrub, planter } from './nature.js';

const V = (x, y, z) => new THREE.Vector3(x, y, z);

/* ------------------------------------------------------------------ helpers */

/**
 * A facade wall with punched openings, full reveals, sills and lintels.
 * `holes` are in facade-local coordinates: u along the wall, y from its base.
 */
function facade(sink, rng, opts) {
  const { x, z, len, h, yaw, mat, thick = 0.42, holes = [], base = 0 } = opts;
  const w = wallWithOpening(len, h, thick, holes.map((o) => ({
    x: o.u, w: o.w, y0: o.y0, y1: o.y1,
  })), {});
  xf(w, { yaw, pos: [x, base, z] });
  sink.add(mat, w);
  // reveals + sills + lintels, in a harder material so the opening reads
  const trim = [];
  const glassParts = [];
  const paint = [];
  for (const o of holes) {
    const cy = base + (o.y0 + o.y1) / 2;
    const rv = openingReveal(o.w / 2, (o.y1 - o.y0) / 2, thick + 0.02, { sillSlope: 0.035 });
    xf(rv, { yaw, pos: [x + Math.cos(yaw) * o.u, cy, z - Math.sin(yaw) * o.u] });
    trim.push(rv);
    // lintel over, projecting sill under
    const lin = chamferBox(o.w + 0.36, 0.17, thick + 0.13, 0.02, {});
    xf(lin, { yaw, pos: [x + Math.cos(yaw) * o.u, base + o.y1 + 0.085, z - Math.sin(yaw) * o.u] });
    trim.push(lin);
    if (o.kind !== 'door' && o.kind !== 'open') {
      const sill = chamferBox(o.w + 0.4, 0.08, thick + 0.2, 0.015, {});
      xf(sill, { yaw, pos: [x + Math.cos(yaw) * o.u, base + o.y0 - 0.04, z - Math.sin(yaw) * o.u] });
      trim.push(sill);
    }
    // fittings
    const wx = x + Math.cos(yaw) * o.u, wz = z - Math.sin(yaw) * o.u;
    if (o.kind === 'window' || o.kind === 'broken') {
      const parts = window2(rng, o.w - 0.08, o.y1 - o.y0 - 0.08, o.kind === 'broken');
      xf(parts.metal_painted, { yaw, pos: [wx, cy, wz] });
      sink.add(rng.chance(0.45) ? 'acc_teal' : 'metal_painted', parts.metal_painted);
      xf(parts.concrete_rough, { yaw, pos: [wx, cy, wz] });
      sink.add('concrete_rough', parts.concrete_rough);
      const gk = o.kind === 'broken' ? 'glass_broken' : 'glass_dirty';
      if (parts[gk]) { xf(parts[gk], { yaw, pos: [wx, cy, wz] }); sink.add(gk, parts[gk]); }
    } else if (o.kind === 'door') {
      const d = door(rng, o.w - 0.1, o.y1 - o.y0 - 0.06);
      const ang = o.ajar ? (rng.chance(0.5) ? 0.9 : -0.75) : 0;
      const hingeU = o.u - (o.w - 0.1) / 2;
      const hx = x + Math.cos(yaw) * hingeU, hz = z - Math.sin(yaw) * hingeU;
      for (const k in d) {
        const g = d[k];
        xf(g, { pos: [(o.w - 0.1) / 2, 0, 0] });
        xf(g, { euler: [0, yaw + ang, 0], pos: [hx, base + o.y0, hz] });
      }
      sink.add(rng.chance(0.6) ? 'acc_doorteal' : 'acc_doorblue', d.wood_plank);
      sink.add('metal_brushed', d.metal_brushed);
    } else if (o.kind === 'shutter') {
      const s = rollerShutter(rng, o.w - 0.06, o.y1 - o.y0, rng.range(0.15, 0.65));
      xf(s, { yaw, pos: [wx + Math.sin(yaw) * 0.0, base + o.y0, wz] });
      xf(s, { pos: [0, 0, 0] });
      sink.add(rng.chance(0.5) ? 'metal_rusted' : 'acc_rustred', s);
    }
  }
  sink.add('concrete_rough', mergeGeos(trim));
  return w;
}

/** Parapet ring + coping around a flat roof, and the roof slab itself. */
function roofCap(sink, rng, x0, x1, z0, z1, y, opts = {}) {
  const slab = plane(x1 - x0 - 0.1, z1 - z0 - 0.1, { segments: 3 });
  xf(slab, { pos: [(x0 + x1) / 2, y, (z0 + z1) / 2] });
  uvShift(slab, (x0 + x1) / 2, (z0 + z1) / 2);
  sink.add('concrete_rough', slab);
  const pH = opts.h == null ? 0.62 : opts.h;
  const gap = opts.gap || null;
  for (const [len, yaw, px, pz] of [
    [x1 - x0, 0, (x0 + x1) / 2, z1 - 0.13],
    [x1 - x0, Math.PI, (x0 + x1) / 2, z0 + 0.13],
    [z1 - z0, Math.PI / 2, x1 - 0.13, (z0 + z1) / 2],
    [z1 - z0, -Math.PI / 2, x0 + 0.13, (z0 + z1) / 2],
  ]) {
    const p = parapet(len, pH, 0.26, { stone: 1.15 });
    xf(p, { yaw, pos: [px, y, pz] });
    sink.add(opts.mat || 'concrete_rough', p);
  }
  sink.collider([x0, y, z1 - 0.28], [x1, y + pH + 0.1, z1], 'concrete');
  sink.collider([x0, y, z0], [x1, y + pH + 0.1, z0 + 0.28], 'concrete');
  sink.collider([x1 - 0.28, y, z0], [x1, y + pH + 0.1, z1], 'concrete');
  sink.collider([x0, y, z0], [x0 + 0.28, y + pH + 0.1, z1], 'concrete');
  // gutter fillet inside the parapet: no bare 90 degree junction on the roof
  for (const [len, yaw, px, pz] of [
    [x1 - x0, Math.PI, (x0 + x1) / 2, z1 - 0.28],
    [x1 - x0, 0, (x0 + x1) / 2, z0 + 0.28],
  ]) {
    const s = skirting(len, 0.14, 0.13);
    xf(s, { yaw, pos: [px, y, pz] });
    sink.add('concrete_rough', s);
  }
  return pH;
}

/* ======================================================== the market lane */

export function buildMarket(sink, rng) {
  const S = L.street, E = L.eastRow, W = L.westRow;

  /* ---------------- WEST ROW: shopfronts on the street, solid behind ------ */
  for (let bi = 0; bi < L.west.length; bi++) {
    const b = L.west[bi];
    const zc = (b.z0 + b.z1) / 2, zl = b.z1 - b.z0;

    // street facade (faces +X, i.e. east — in shadow, so it reads as a value
    // plate; the shopfront openings are its only bright accents)
    const holes = [];
    const nBays = Math.max(2, Math.round(zl / 4.2));
    for (let i = 0; i < nBays; i++) {
      const u = -zl / 2 + (zl * (i + 0.5)) / nBays;
      const kind = rng.chance(0.4) ? 'shutter' : (rng.chance(0.5) ? 'open' : 'door');
      holes.push({ u, w: kind === 'door' ? 1.05 : 2.3, y0: 0.06, y1: kind === 'door' ? 2.15 : 2.5, kind, ajar: rng.chance(0.5) });
    }
    for (let fl = 1; fl * 3.0 + 1.0 < b.h; fl++) {
      for (let i = 0; i < nBays; i++) {
        if (rng.chance(0.18)) continue;
        const u = -zl / 2 + (zl * (i + 0.5)) / nBays + rng.range(-0.3, 0.3);
        holes.push({ u, w: 1.15, y0: fl * 3.0 + 0.55, y1: fl * 3.0 + 1.95, kind: rng.chance(0.3) ? 'broken' : 'window' });
      }
    }
    facade(sink, rng, { x: W.x1 - 0.21, z: zc, len: zl, h: b.h, yaw: Math.PI / 2, mat: b.mat, holes });

    // north + south gable ends: the NORTH one is the blazing lit plane
    for (const [z, yaw] of [[b.z1 - 0.21, 0], [b.z0 + 0.21, Math.PI]]) {
      const gh = [];
      const gl = W.x1 - W.x0;
      for (let fl = 0; fl * 3.0 + 1.0 < b.h; fl++) {
        for (let i = 0; i < 3; i++) {
          if (rng.chance(0.35)) continue;
          gh.push({
            u: -gl / 2 + (gl * (i + 0.5)) / 3 + rng.range(-0.4, 0.4),
            w: 1.0, y0: fl * 3.0 + 0.8, y1: fl * 3.0 + 2.0,
            kind: rng.chance(0.25) ? 'broken' : 'window',
          });
        }
      }
      facade(sink, rng, { x: (W.x0 + W.x1) / 2, z, len: gl, h: b.h, yaw, mat: b.mat, holes: gh });
    }
    // solid mass behind the facade
    const core = uvBox(W.x1 - W.x0 - 0.84, b.h, zl - 0.84, { skip: ['ny'] });
    xf(core, { pos: [(W.x0 + W.x1) / 2, b.h / 2, zc] });
    sink.add(b.mat, core);
    sink.colliderAt((W.x0 + W.x1) / 2 - 0.1, b.h / 2, zc, W.x1 - W.x0 + 0.2, b.h, zl, 'concrete');

    const pH = roofCap(sink, rng, W.x0, W.x1, b.z0, b.z1, b.h, { h: rng.range(0.5, 0.8) });
    sink.collider([W.x0, b.h - 0.4, b.z0], [W.x1, b.h, b.z1], 'concrete');

    // roof dressing — silhouette variety is the whole point
    const rx = () => rng.range(W.x0 + 1.4, W.x1 - 1.4);
    const rz = () => rng.range(b.z0 + 1.4, b.z1 - 1.4);
    if (b.tank) {
      sink.inst('wtank', 'metal_rusted', () => waterTank(rng), { pos: [rx(), b.h, rz()], yaw: rng() * 6.28 });
    }
    if (b.dish) {
      sink.inst('sdish', 'metal_brushed', () => satDish(rng), { pos: [rx(), b.h, rz()], yaw: rng.range(-2.4, -1.2) });
    }
    if (b.mast) {
      sink.inst('amast', 'metal_brushed', () => antennaMast(rng, rng.range(3.2, 5.0)), { pos: [rx(), b.h, rz()] });
    }
    for (let i = 0; i < rng.int(1, 3); i++) {
      sink.inst('rvent', 'metal_rusted', () => roofVent(rng), { pos: [rx(), b.h, rz()], yaw: rng() * 6.28 });
    }
    if (rng.chance(0.6)) {
      sink.inst('wbutt', 'acc_azure', () => waterButt(rng), { pos: [rx(), b.h, rz()], yaw: rng() * 6.28 });
    }
    // clothes lines between the parapets
    if (rng.chance(0.7)) {
      const cl = clothesLine(rng,
        V(W.x0 + 1.0, b.h + 1.5, rz()), V(W.x1 - 1.0, b.h + 1.35, rz()), 0.4);
      sink.add('metal_brushed', cl.metal_brushed);
      sink.add(rng.chance(0.5) ? 'acc_bluetarp' : 'tarp_fabric', cl.tarp_fabric);
    }
    // AC units + conduit + downpipe on the street facade
    for (let i = 0; i < rng.int(2, 4); i++) {
      sink.instParts('ac', () => acUnit(rng), {
        euler: [0, Math.PI / 2, 0], pos: [W.x1 + 0.2, rng.range(3.2, b.h - 1.2), rz()],
      });
    }
    const cd = conduitRun(zl * 0.8, { radius: 0.03, second: rng.chance(0.5) });
    xf(cd, { yaw: Math.PI / 2, pos: [W.x1 + 0.06, rng.range(2.8, b.h - 0.8), zc] });
    sink.add('metal_rusted', cd);
    const dp = downpipe(rng, b.h);
    xf(dp, { pos: [W.x1 + 0.09, 0, b.z1 - 0.4] });
    sink.add('metal_rusted', dp);
    // awnings and signage over the shopfronts
    for (const hh of holes) {
      if (hh.y0 > 1 || rng.chance(0.45)) continue;
      const a = awning(rng, hh.w + 0.5, rng.range(1.0, 1.6), hh.y1 + 0.35, rng.chance(0.35));
      for (const k in a) xf(a[k], { yaw: Math.PI / 2, pos: [W.x1 + 0.14, 0, zc + hh.u] });
      sink.add('metal_rusted', a.metal_rusted);
      sink.add(rng.pick(['tarp_fabric', 'acc_greentarp', 'acc_bluetarp']), a.tarp_fabric);
    }
    if (rng.chance(0.75)) {
      const s = signBoard(rng, rng.range(1.3, 2.6), rng.range(0.42, 0.62), rng.chance(0.25) ? rng.range(-0.3, 0.3) : 0);
      xf(s, { yaw: Math.PI / 2, pos: [W.x1 + 0.38, rng.range(2.9, 3.9), zc + rng.range(-zl / 3, zl / 3)] });
      sink.add(rng.pick(['acc_teal', 'acc_rustred', 'metal_rusted', 'acc_offwhite']), s);
    }
    if (rng.chance(0.5)) {
      const s = bladeSign(rng, rng.range(0.6, 0.95), rng.range(0.9, 1.4));
      xf(s, { yaw: Math.PI / 2, pos: [W.x1 + 0.1, rng.range(3.4, 4.6), zc + rng.range(-zl / 3, zl / 3)] });
      sink.add(rng.chance(0.5) ? 'acc_teal' : 'metal_rusted', s);
    }
    if (rng.chance(0.55)) {
      const bl = balcony(rng, rng.range(1.9, 2.8), 0.9);
      for (const k in bl) xf(bl[k], { yaw: Math.PI / 2, pos: [W.x1 + 0.02, 3.4 + (rng.chance(0.4) ? 3.0 : 0), zc + rng.range(-zl / 3, zl / 3)] });
      sink.add('concrete_rough', bl.concrete_rough);
      sink.add(rng.chance(0.4) ? 'acc_teal' : 'metal_rusted', bl.metal_rusted);
    }
  }

  /* ---------------- EAST ROW: enterable, with firing lines onto the canal - */
  for (let bi = 0; bi < L.east.length; bi++) {
    const b = L.east[bi];
    const zc = (b.z0 + b.z1) / 2, zl = b.z1 - b.z0;
    const hasUpper = !!b.upper && b.h > 5.2;
    const upY = L.upperY;

    // WEST facade (onto the street): market hall openings + first-floor windows
    const wHoles = [];
    if (b.hall) {
      wHoles.push({ u: -zl * 0.26, w: 2.8, y0: 0.06, y1: 2.6, kind: 'open' });
      wHoles.push({ u: zl * 0.22, w: 2.4, y0: 0.06, y1: 2.6, kind: 'open' });
      wHoles.push({ u: zl * 0.44, w: 1.05, y0: 0.06, y1: 2.15, kind: 'door', ajar: true });
    }
    if (hasUpper) {
      for (let i = 0; i < 3; i++) {
        wHoles.push({ u: -zl / 2 + (zl * (i + 0.5)) / 3, w: 1.15, y0: upY + 0.75, y1: upY + 2.15, kind: rng.chance(0.35) ? 'broken' : 'window' });
      }
    }
    facade(sink, rng, { x: E.x0 + 0.21, z: zc, len: zl, h: b.h, yaw: -Math.PI / 2, mat: b.mat, holes: wHoles });

    // EAST facade (onto the canal): THE firing line. Big first-floor openings.
    const eHoles = [];
    for (let i = 0; i < 3; i++) {
      const u = -zl / 2 + (zl * (i + 0.5)) / 3;
      eHoles.push({ u, w: 1.05, y0: 0.9, y1: 2.1, kind: rng.chance(0.5) ? 'broken' : 'window' });
      if (hasUpper) {
        eHoles.push({ u, w: 1.35, y0: upY + 0.7, y1: upY + 2.3, kind: rng.chance(0.7) ? 'broken' : 'window' });
      }
    }
    if (b.breach) {
      // a blown-out corner: the single best firing position in the market
      eHoles.push({ u: zl / 2 - 1.9, w: 3.2, y0: upY + 0.35, y1: upY + 2.9, kind: 'open' });
    }
    facade(sink, rng, { x: E.x1 - 0.21, z: zc, len: zl, h: b.h, yaw: Math.PI / 2, mat: b.mat, holes: eHoles });

    // gable ends (the north one takes the full sun)
    for (const [z, yaw, lit] of [[b.z1 - 0.21, 0, true], [b.z0 + 0.21, Math.PI, false]]) {
      const gl = E.x1 - E.x0;
      const gh = [];
      if (hasUpper && rng.chance(0.8)) {
        gh.push({ u: rng.range(-2, 2), w: 1.1, y0: upY + 0.8, y1: upY + 2.1, kind: 'window' });
      }
      if (rng.chance(0.5)) gh.push({ u: rng.range(-2, 2), w: 1.0, y0: 0.9, y1: 2.0, kind: 'broken' });
      facade(sink, rng, { x: (E.x0 + E.x1) / 2, z, len: gl, h: b.h, yaw, mat: lit ? 'plaster_wall' : b.mat, holes: gh });
      sink.colliderAt((E.x0 + E.x1) / 2, b.h / 2, z, gl, b.h, 0.5, 'concrete');
    }
    sink.collider([E.x0, 0, b.z0], [E.x0 + 0.45, b.h, b.z1], 'concrete');
    sink.collider([E.x1 - 0.45, 0, b.z0], [E.x1, b.h, b.z1], 'concrete');

    // ---- interior: ground slab, first-floor slab, stair, partition
    sink.collider([E.x0, -1.0, b.z0], [E.x1, 0.0, b.z1], 'concrete');
    const gf = plane(E.x1 - E.x0 - 0.9, zl - 0.9, { segments: 2 });
    xf(gf, { pos: [(E.x0 + E.x1) / 2, 0.01, zc] });
    uvShift(gf, (E.x0 + E.x1) / 2, zc);
    sink.add('concrete_floor', gf);
    // skirting all round the ground floor: kills the interior corner
    for (const [len, yaw, px, pz] of [
      [zl - 0.9, -Math.PI / 2, E.x0 + 0.45, zc], [zl - 0.9, Math.PI / 2, E.x1 - 0.45, zc],
      [E.x1 - E.x0 - 0.9, 0, (E.x0 + E.x1) / 2, b.z0 + 0.45],
      [E.x1 - E.x0 - 0.9, Math.PI, (E.x0 + E.x1) / 2, b.z1 - 0.45],
    ]) {
      const s = skirting(len, 0.15, 0.06);
      xf(s, { yaw, pos: [px, 0.01, pz] });
      sink.add('concrete_rough', s);
    }

    if (hasUpper) {
      // slab with a stair void at the south end
      const voidZ0 = b.z0 + 0.9, voidZ1 = b.z0 + 4.4;
      for (const [za, zb] of [[b.z0 + 0.45, voidZ0], [voidZ1, b.z1 - 0.45]]) {
        if (zb - za < 0.2) continue;
        const g = uvBox(E.x1 - E.x0 - 0.9, L.floorT, zb - za, {});
        xf(g, { pos: [(E.x0 + E.x1) / 2, upY - L.floorT / 2, (za + zb) / 2] });
        applyVertexColorAO(g, { down: 0.42, min: 0.3 });
        sink.add('concrete_floor', g);
        sink.colliderAt((E.x0 + E.x1) / 2, upY - L.floorT / 2, (za + zb) / 2,
          E.x1 - E.x0 - 0.9, L.floorT, zb - za, 'concrete');
      }
      // exposed floor joists over the void — beautiful shadow caster
      for (let i = 0; i < 7; i++) {
        const g = uvBox(E.x1 - E.x0 - 1.0, 0.16, 0.08, {});
        xf(g, { pos: [(E.x0 + E.x1) / 2, upY - L.floorT - 0.08, voidZ0 + (i + 0.5) * ((voidZ1 - voidZ0) / 7)] });
        sink.add('wood_plank', g);
      }
      // stair up
      const steps = Math.round(upY / 0.19);
      const rise = upY / steps, run = 0.27;
      const st = stairs(steps, rise, run, 1.15, {});
      xf(st, { pos: [E.x0 + 1.4, 0.01, voidZ0 + 0.2] });
      sink.add('concrete_floor', st);
      for (let i = 0; i < steps; i++) {
        sink.collider([E.x0 + 0.8, -0.4, voidZ0 + 0.2 + i * run],
          [E.x0 + 2.0, (i + 1) * rise, voidZ0 + 0.2 + (i + 1) * run], 'concrete', { walkable: true });
      }
      // upper-floor partition wall with a doorway (interior depth layering)
      const pw = wallWithOpening(zl - 1.2, b.h - upY - 0.2, 0.24,
        [{ x: -1.2, w: 1.0, y0: 0, y1: 2.05 }], {});
      xf(pw, { yaw: Math.PI / 2, pos: [E.x0 + 4.6, upY, zc + 0.2] });
      sink.add('plaster_wall', pw);
      sink.collider([E.x0 + 4.4, upY, b.z0 + 0.6], [E.x0 + 4.9, b.h - 0.2, zc - 0.9], 'concrete');
      sink.collider([E.x0 + 4.4, upY, zc + 1.4], [E.x0 + 4.9, b.h - 0.2, b.z1 - 0.6], 'concrete');
      // hanging bulb inside
      sink.instParts('hlamp', () => hangingLamp(rng, 0.8), { pos: [E.x0 + 6.4, b.h - 0.35, zc + rng.range(-2, 2)] });
      sink.reverb([E.x0, upY, b.z0], [E.x1, b.h, b.z1], 'small');
    }
    sink.reverb([E.x0, 0, b.z0], [E.x1, hasUpper ? upY : b.h, b.z1], 'small');

    // ---- roof
    const pH = roofCap(sink, rng, E.x0, E.x1, b.z0, b.z1, b.h, { h: rng.range(0.55, 0.85) });
    sink.collider([E.x0 + 0.3, b.h - 0.45, b.z0 + 0.3], [E.x1 - 0.3, b.h, b.z1 - 0.3], 'concrete');
    if (b.dish) sink.inst('sdish', 'metal_brushed', () => satDish(rng), { pos: [E.x0 + 3, b.h, zc], yaw: -1.8 });
    for (let i = 0; i < rng.int(1, 3); i++) {
      sink.inst('rvent', 'metal_rusted', () => roofVent(rng), {
        pos: [rng.range(E.x0 + 1.5, E.x1 - 1.5), b.h, rng.range(b.z0 + 1.5, b.z1 - 1.5)], yaw: rng() * 6.28,
      });
    }
    sink.inst('wtank', 'metal_rusted', () => waterTank(rng), {
      pos: [rng.range(E.x0 + 1.8, E.x1 - 1.8), b.h, rng.range(b.z0 + 1.8, b.z1 - 1.8)], yaw: rng() * 6.28,
    });

    // ---- roof access
    if (b.roofLadder) {
      const h = b.h - upY + pH + 0.4;
      const lad = ladder(h, 0.46, 0.3, { standoff: 0.12 });
      xf(lad, { yaw: 0, pos: [E.x0 + 1.2, upY, b.z0 + 0.7] });
      sink.add('metal_rusted', lad);
      sink.collider([E.x0 + 0.9, upY, b.z0 + 0.5], [E.x0 + 1.5, upY + h, b.z0 + 0.9],
        'metal', { climbable: true, thin: true, noNav: true });
      sink.climbs.push({ x: E.x0 + 1.2, z: b.z0 + 1.4, y0: upY, y1: b.h });
    }
    if (b.extStair) {
      // external stair on the street face straight to the roof
      const steps = Math.round(b.h / 0.2);
      const rise = b.h / steps, run = 0.29;
      const st = stairs(steps, rise, run, 1.25, {});
      xf(st, { pos: [E.x0 - 0.8, 0.01, b.z0 + 0.9] });
      sink.add('concrete_floor', st);
      for (let i = 0; i < steps; i++) {
        sink.collider([E.x0 - 1.45, -0.4, b.z0 + 0.9 + i * run],
          [E.x0 - 0.15, (i + 1) * rise, b.z0 + 0.9 + (i + 1) * run], 'concrete', { walkable: true });
      }
      // landing + a rail
      const land = xf(chamferBox(1.8, 0.2, 1.6, 0.03, {}), { pos: [E.x0 - 0.55, b.h - 0.1, b.z0 + 0.9 + steps * run + 0.75] });
      sink.add('concrete_rough', land);
      sink.colliderAt(E.x0 - 0.55, b.h - 0.1, b.z0 + 0.9 + steps * run + 0.75, 1.8, 0.4, 1.6, 'concrete');
      const rail = [];
      for (let i = 0; i <= steps; i += 5) {
        rail.push(xf(cylinder(0.024, 1.02, 6), { pos: [E.x0 - 1.4, i * rise + 0.51, b.z0 + 0.9 + i * run] }));
      }
      rail.push(pipe([V(E.x0 - 1.4, 1.02, b.z0 + 0.9), V(E.x0 - 1.4, b.h + 1.02, b.z0 + 0.9 + steps * run)], 0.024, { radialSeg: 6 }));
      sink.add('acc_teal', mergeGeos(rail));
    }
    if (b.breach) {
      // rubble ramp from the ground floor to the first floor through the breach
      const rz = b.z1 - 3.4;
      for (let i = 0; i < 9; i++) {
        const t = (i + 0.5) / 9;
        sink.colliderAt(E.x1 - 2.2, upY * t - 0.3, rz - 3.2 + t * 3.4, 3.0, 0.6, 0.55,
          'dirt', { walkable: true, climbable: true });
      }
      const heap = rubblePile(rng, 46, 3.0, upY + 0.3);
      xf(heap, { pos: [E.x1 - 2.4, 0.02, rz - 1.6] });
      sink.add('concrete_rough', heap);
      for (let i = 0; i < 10; i++) {
        sink.inst('rbr' + (i % 4), 'brick', () => brickChunk(rng), {
          pos: [E.x1 - 2.4 + rng.range(-2, 2), 0.03, rz - 1.6 + rng.range(-2.4, 2.4)], yaw: rng() * 6.28,
        });
      }
      // and the outside spill through the east wall
      const sp = screeSkirt(rng, 4.2, 2.4, 0.4);
      xf(sp, { yaw: Math.PI / 2, pos: [E.x1 + 1.2, 0.01, rz - 1.0] });
      sink.add('gravel', sp);
    }

    // ---- market hall interior dressing (visible from the street: depth!)
    if (b.hall) {
      for (let i = 0; i < rng.int(3, 6); i++) {
        sink.inst('table', 'wood_plank', () => trestleTable(rng), {
          pos: [rng.range(E.x0 + 1.6, E.x1 - 1.6), 0.01, rng.range(b.z0 + 1.6, b.z1 - 1.6)],
          yaw: rng.chance(0.5) ? 0 : Math.PI / 2,
        });
      }
      for (let i = 0; i < rng.int(4, 9); i++) {
        const x = rng.range(E.x0 + 1.2, E.x1 - 1.2), z = rng.range(b.z0 + 1.2, b.z1 - 1.2);
        const stack = rng.int(1, 3);
        for (let k = 0; k < stack; k++) {
          sink.inst('crate' + (k % 3), 'wood_crate', () => crate(rng), {
            pos: [x + rng.range(-0.07, 0.07), 0.02 + k * 0.51, z + rng.range(-0.07, 0.07)], yaw: rng() * 6.28,
          });
        }
        sink.colliderAt(x, 0.02 + stack * 0.255, z, 0.7, stack * 0.51, 0.7, 'wood', { climbable: stack >= 2 });
      }
      for (let i = 0; i < rng.int(1, 3); i++) {
        sink.inst('chair', 'wood_plank', () => chair(rng), {
          pos: [rng.range(E.x0 + 1.5, E.x1 - 1.5), 0.02, rng.range(b.z0 + 1.5, b.z1 - 1.5)], yaw: rng() * 6.28,
        });
      }
      sink.instParts('hlamp', () => hangingLamp(rng, 0.9), {
        pos: [(E.x0 + E.x1) / 2, (hasUpper ? L.upperY : b.h) - L.floorT - 0.1, zc],
      });
    }
  }

  /* ---------------- STREET DRESSING ------------------------------------- */
  buildStreet(sink, rng);
}

/* -------------------------------------------------------------- the street */

function buildStreet(sink, rng) {
  const S = L.street, C = L.canal;

  // market stalls down the east kerb of the street, half of them collapsed
  for (let z = L.play.z0 + 6; z < L.play.z1 - 6; z += rng.range(4.6, 8.5)) {
    if (z > L.bridge.z0 - 3 && z < L.bridge.z1 + 3) continue;
    const x = S.x1 - rng.range(1.4, 3.2);
    const collapsed = rng.chance(0.45);
    const st = stallFrame(rng, rng.range(2.2, 3.2), rng.range(1.5, 2.0), rng.range(2.1, 2.5), collapsed);
    for (const k in st) xf(st[k], { yaw: rng.range(-0.25, 0.25), pos: [x, 0.02, z] });
    sink.add('metal_rusted', st.metal_rusted);
    sink.add(rng.pick(['tarp_fabric', 'acc_greentarp', 'acc_bluetarp', 'tarp_fabric']), st.tarp_fabric);
    sink.colliderAt(x, 0.4, z, 2.8, 0.8, 1.9, 'metal', { thin: true });
    // spilled produce crates around it
    for (let i = 0; i < rng.int(2, 5); i++) {
      sink.inst('crate' + (i % 3), 'wood_crate', () => crate(rng), {
        pos: [x + rng.gauss(0, 1.1), 0.02, z + rng.gauss(0, 1.0)],
        euler: [rng.chance(0.3) ? rng.range(-1.6, 1.6) : 0, rng() * 6.28, 0],
      });
    }
    if (rng.chance(0.5)) {
      sink.inst('pallet', 'wood_plank', () => pallet(rng), {
        pos: [x + rng.range(-1.8, 1.8), 0.02, z + rng.range(-1.6, 1.6)],
        euler: [rng.chance(0.4) ? 1.45 : 0, rng() * 6.28, 0],
      });
    }
  }

  // bollards + kerb weeds along the canal-side walkway
  for (let z = L.play.z0 + 3; z < L.play.z1 - 3; z += 3.4) {
    if (rng.chance(0.2)) continue;
    sink.inst('bollard', 'concrete_rough', () => bollard(rng), { pos: [L.walkway.x0 + 0.5, 0, z] });
    sink.colliderAt(L.walkway.x0 + 0.5, 0.36, z, 0.24, 0.72, 0.24, 'concrete');
  }

  // utility poles + the overhead cable web (see build_dressing for the spans)
  const poleZ = [];
  for (let z = L.play.z0 + 5; z < L.play.z1 - 4; z += 11.5) {
    const x = S.x1 + 0.9;
    const p = utilityPole(rng, rng.range(6.6, 7.8), rng.int(1, 2));
    xf(p.wood_plank, { yaw: Math.PI / 2 + rng.range(-0.1, 0.1), pos: [x, 0, z] });
    xf(p.glass_dirty, { yaw: Math.PI / 2, pos: [x, 0, z] });
    sink.add('wood_plank', p.wood_plank);
    sink.add('glass_dirty', p.glass_dirty);
    sink.colliderAt(x, 3.5, z, 0.28, 7.0, 0.28, 'wood');
    poleZ.push({ x, z, h: 6.6 });
  }
  sink.poleLine = poleZ;

  // street lamps: one every other pole, geometry only (no light budget spent)
  for (let i = 0; i < poleZ.length; i += 2) {
    const p = poleZ[i];
    const lp = streetLamp(rng, 5.4, 1.6);
    for (const k in lp) xf(lp[k], { yaw: -Math.PI / 2, pos: [S.x0 - 0.7, 0, p.z + 3.0] });
    sink.add(rng.chance(0.4) ? 'acc_teal' : 'metal_painted', lp.metal_painted);
    sink.add('emissive_warn', lp.emissive_warn);
    sink.colliderAt(S.x0 - 0.7, 2.7, p.z + 3.0, 0.24, 5.4, 0.24, 'metal');
  }

  // the hero prop: a burnt-out sedan on its side, used as hard cover
  sink.heroSedan = { x: S.x1 - 3.6, z: -12.5, yaw: 0.42 };

  // a date palm at the north end of the street, silhouetted against the sun
  for (const [x, z, h] of [[S.x0 + 2.4, 30.5, 7.6], [L.walkway.x0 + 1.4, 20.0, 6.4], [S.x1 - 2.0, -40.0, 8.2]]) {
    const p = palm(rng, h);
    xf(p.wood_plank, { pos: [x, 0, z] });
    xf(p.foliage, { pos: [x, 0, z] });
    sink.add('wood_plank', p.wood_plank);
    sink.add('foliage', p.foliage);
    sink.colliderAt(x, h * 0.5, z, 0.5, h, 0.5, 'wood');
  }

  // scrub in the gutters + planters by two doorways
  for (let i = 0; i < 26; i++) {
    const side = rng.chance(0.5);
    const x = side ? S.x0 - rng.range(0.1, 1.1) : S.x1 + rng.range(0.1, 1.1);
    sink.instParts('scrub' + (i % 3), () => scrub(rng, rng.range(0.45, 0.95)), {
      pos: [x, 0.01, rng.range(L.play.z0 + 2, L.play.z1 - 2)], yaw: rng() * 6.28,
    });
  }
  for (const [x, z] of [[L.eastRow.x0 - 0.9, -34.0], [L.westRow.x1 + 0.9, 8.0]]) {
    sink.instParts('planter', () => planter(rng), { pos: [x, 0.02, z], yaw: rng() * 6.28 });
    sink.colliderAt(x, 0.24, z, 0.62, 0.48, 0.62, 'metal');
  }

  // standpipes + junction boxes on the facades: wall-junction detail
  for (let i = 0; i < 7; i++) {
    const eastSide = rng.chance(0.5);
    const x = eastSide ? L.eastRow.x0 - 0.02 : L.westRow.x1 + 0.02;
    const yaw = eastSide ? -Math.PI / 2 : Math.PI / 2;
    const z = rng.range(L.play.z0 + 4, L.play.z1 - 4);
    if (rng.chance(0.5)) {
      const sp = standpipe(rng);
      xf(sp, { yaw, pos: [x, 0, z] });
      sink.add('metal_rusted', sp);
    } else {
      const jb = junctionBox(rng, 0.34, 0.46, 0.16);
      xf(jb, { yaw, pos: [x, rng.range(1.3, 2.0), z] });
      sink.add('metal_brushed', jb);
    }
  }

  // tyre stacks, drums and pallets pushed against the walls where they'd end up
  for (let i = 0; i < 12; i++) {
    const eastSide = rng.chance(0.5);
    const x = (eastSide ? L.eastRow.x0 - 0.7 : L.westRow.x1 + 0.7) + rng.range(-0.3, 0.3);
    const z = rng.range(L.play.z0 + 3, L.play.z1 - 3);
    if (rng.chance(0.45)) {
      const n = rng.int(2, 4);
      for (let k = 0; k < n; k++) {
        sink.inst('tyre', 'rubber', () => tyre(rng), { pos: [x, 0.02 + k * 0.22, z], yaw: rng() * 6.28 });
      }
      sink.colliderAt(x, 0.02 + n * 0.11, z, 0.68, n * 0.22, 0.68, 'dirt');
    } else {
      sink.inst('drum', 'metal_rusted', () => drum(rng), { pos: [x, 0.02, z], yaw: rng() * 6.28 });
      sink.colliderAt(x, 0.46, z, 0.6, 0.9, 0.6, 'metal');
    }
  }
}

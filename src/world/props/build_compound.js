// ---------------------------------------------------------------------------
// props/build_compound.js — Lane C. The customs / checkpoint compound.
//
// Read from the canal, this lane is a raised gravel yard behind a 5 m concrete
// wall, with a hard vertical rhythm: guard tower, floodlight masts, container
// stack, customs block. All of it stands above the trench, so the whole lane is
// silhouette against sky when seen from Lane B — which is why the heights are
// staggered (7 / 8 / 5.5 / 5.2 m) rather than uniform.
//
// It is also where the map's saturated colour lives. Rust-red, faded-blue and
// green containers plus a blue truck sit on the SUN side, so they read as
// deliberate accents against the ochre instead of as mud.
// ---------------------------------------------------------------------------

import * as THREE from 'three';
import {
  uvBox, chamferBox, cylinder, cone, tube, pipe, mergeGeos, xf, plane, joint,
  stairs, ladder, parapet, balusters, rubblePile, skirting, applyVertexColorAO,
  Mesher, uvShift, wallWithOpening, openingReveal, catenary, sheet, corrugated,
} from '../geo.js';
import { L } from './layout.js';
import {
  hesco, jerseyBarrier, razorWire, container, guardTower, floodMast, boomGate,
  canopy, sandbagWall, jerryRack,
} from './military.js';
import {
  crate, ammoCrate, drum, pallet, tyre, rubbleChunk, screeSkirt, chair,
  conduitRun, junctionBox, acUnit, waterTank, satDish, antennaMast, waterButt,
  burstSandbag, paperSheet,
} from './clutter.js';
import { window2, signBoard, kerbRun, roofVent, downpipe, hangingLamp } from './urban.js';
import { flatbedTruck } from './vehicles.js';
import { scrub } from './nature.js';

const V = (x, y, z) => new THREE.Vector3(x, y, z);

export function buildCompound(sink, rng) {
  const Y = L.yardY;
  const yard = L.yard;

  /* ---------------------------------------------------- concrete hardstanding
     A slab apron over part of the gravel, with expansion joints, so the yard is
     not one uniform texture. */
  {
    const x0 = 8.0, x1 = 34.0, z0 = -2.0, z1 = 24.0;
    const g = plane(x1 - x0, z1 - z0, { segments: 8 });
    xf(g, { pos: [(x0 + x1) / 2, Y + 0.03, (z0 + z1) / 2] });
    uvShift(g, (x0 + x1) / 2, (z0 + z1) / 2);
    sink.add('concrete_floor', g);
    sink.collider([x0, Y - 0.6, z0], [x1, Y + 0.03, z1], 'concrete');
    for (let x = x0 + 5; x < x1; x += 5) {
      const j = joint(z1 - z0, 0.04, 0.026);
      xf(j, { yaw: Math.PI / 2, pos: [x, Y + 0.03, (z0 + z1) / 2] });
      sink.add('concrete_floor', j);
    }
    for (let z = z0 + 5; z < z1; z += 5) {
      const j = joint(x1 - x0, 0.04, 0.026);
      xf(j, { pos: [(x0 + x1) / 2, Y + 0.03, z] });
      sink.add('concrete_floor', j);
    }
    // kerb where slab meets gravel — again, no bare butt joint
    for (const [len, yaw, px, pz] of [
      [x1 - x0, 0, (x0 + x1) / 2, z1], [x1 - x0, Math.PI, (x0 + x1) / 2, z0],
      [z1 - z0, Math.PI / 2, x1, (z0 + z1) / 2],
    ]) {
      const k = kerbRun(len, 0.1, 0.2, 1.2);
      xf(k, { yaw, pos: [px, Y, pz] });
      sink.add('concrete_rough', k);
    }
  }

  /* ------------------------------------------------------------ customs block */
  {
    const B = L.customs;
    const holes = {
      west: [
        { u: -3.4, w: 1.1, y0: 0.15, y1: 2.2, kind: 'door' },
        { u: 0.6, w: 1.6, y0: 1.05, y1: 2.35, kind: 'window' },
        { u: 4.2, w: 1.6, y0: 1.05, y1: 2.35, kind: 'broken' },
      ],
      east: [
        { u: -4.0, w: 2.4, y0: 1.0, y1: 2.5, kind: 'window' },
        { u: 0.0, w: 2.4, y0: 1.0, y1: 2.5, kind: 'window' },
        { u: 4.0, w: 2.4, y0: 1.0, y1: 2.5, kind: 'broken' },
      ],
    };
    const mkWall = (x, z, len, yaw, hs) => {
      const w = wallWithOpening(len, B.h, 0.4, hs.map((o) => ({ x: o.u, w: o.w, y0: o.y0, y1: o.y1 })), {});
      xf(w, { yaw, pos: [x, Y, z] });
      sink.add('concrete_wall', w);
      const trim = [];
      for (const o of hs) {
        const cy = Y + (o.y0 + o.y1) / 2;
        const wx = x + Math.cos(yaw) * o.u, wz = z - Math.sin(yaw) * o.u;
        const rv = openingReveal(o.w / 2, (o.y1 - o.y0) / 2, 0.42, {});
        xf(rv, { yaw, pos: [wx, cy, wz] });
        trim.push(rv);
        trim.push(xf(chamferBox(o.w + 0.4, 0.19, 0.55, 0.02, {}), { yaw, pos: [wx, Y + o.y1 + 0.095, wz] }));
        if (o.kind !== 'door') {
          trim.push(xf(chamferBox(o.w + 0.44, 0.09, 0.6, 0.015, {}), { yaw, pos: [wx, Y + o.y0 - 0.045, wz] }));
        }
        if (o.kind === 'window' || o.kind === 'broken') {
          const p = window2(rng, o.w - 0.08, o.y1 - o.y0 - 0.08, o.kind === 'broken');
          xf(p.metal_painted, { yaw, pos: [wx, cy, wz] });
          sink.add('acc_teal', p.metal_painted);
          const gk = o.kind === 'broken' ? 'glass_broken' : 'glass_dirty';
          if (p[gk]) { xf(p[gk], { yaw, pos: [wx, cy, wz] }); sink.add(gk, p[gk]); }
          // window bars: this is a customs post, not a house
          const bars = [];
          for (let i = 0; i < 4; i++) {
            bars.push(xf(cylinder(0.016, o.y1 - o.y0 - 0.1, 6), {
              yaw, pos: [wx + Math.cos(yaw + Math.PI / 2) * (-o.w / 2 + 0.2 + i * ((o.w - 0.4) / 3)) + Math.cos(yaw) * 0.22,
                cy, wz - Math.sin(yaw + Math.PI / 2) * (-o.w / 2 + 0.2 + i * ((o.w - 0.4) / 3)) - Math.sin(yaw) * 0.22],
            }));
          }
          sink.add('metal_rusted', mergeGeos(bars));
        }
      }
      sink.add('concrete_rough', mergeGeos(trim));
    };
    mkWall(B.x0 + 0.2, (B.z0 + B.z1) / 2, B.z1 - B.z0, -Math.PI / 2, holes.west);
    mkWall(B.x1 - 0.2, (B.z0 + B.z1) / 2, B.z1 - B.z0, Math.PI / 2, holes.east);
    for (const [z, yaw] of [[B.z1 - 0.2, 0], [B.z0 + 0.2, Math.PI]]) {
      mkWall((B.x0 + B.x1) / 2, z, B.x1 - B.x0, yaw, [
        { u: rng.range(-3, 3), w: 1.5, y0: 1.05, y1: 2.35, kind: rng.chance(0.4) ? 'broken' : 'window' },
      ]);
      sink.colliderAt((B.x0 + B.x1) / 2, Y + B.h / 2, z, B.x1 - B.x0, B.h, 0.5, 'concrete');
    }
    sink.collider([B.x0, Y, B.z0], [B.x0 + 0.45, Y + B.h, B.z1], 'concrete');
    sink.collider([B.x1 - 0.45, Y, B.z0], [B.x1, Y + B.h, B.z1], 'concrete');
    // floor + roof
    const fl = plane(B.x1 - B.x0 - 0.9, B.z1 - B.z0 - 0.9, { segments: 2 });
    xf(fl, { pos: [(B.x0 + B.x1) / 2, Y + 0.06, (B.z0 + B.z1) / 2] });
    uvShift(fl, (B.x0 + B.x1) / 2, (B.z0 + B.z1) / 2);
    sink.add('concrete_floor', fl);
    sink.collider([B.x0, Y - 0.6, B.z0], [B.x1, Y + 0.06, B.z1], 'concrete');
    for (const [len, yaw, px, pz] of [
      [B.z1 - B.z0 - 0.9, -Math.PI / 2, B.x0 + 0.45, (B.z0 + B.z1) / 2],
      [B.z1 - B.z0 - 0.9, Math.PI / 2, B.x1 - 0.45, (B.z0 + B.z1) / 2],
      [B.x1 - B.x0 - 0.9, 0, (B.x0 + B.x1) / 2, B.z0 + 0.45],
      [B.x1 - B.x0 - 0.9, Math.PI, (B.x0 + B.x1) / 2, B.z1 - 0.45],
    ]) {
      const s = skirting(len, 0.16, 0.07);
      xf(s, { yaw, pos: [px, Y + 0.06, pz] });
      sink.add('concrete_rough', s);
    }
    // interior: counter, partition, chairs, scattered paperwork
    const counter = mergeGeos([
      xf(chamferBox(0.7, 1.1, 6.0, 0.03, {}), { pos: [B.x0 + 4.0, Y + 0.61, (B.z0 + B.z1) / 2] }),
      xf(chamferBox(0.95, 0.1, 6.3, 0.02, {}), { pos: [B.x0 + 4.0, Y + 1.21, (B.z0 + B.z1) / 2] }),
    ]);
    sink.add('wood_plank', counter);
    sink.colliderAt(B.x0 + 4.0, Y + 0.6, (B.z0 + B.z1) / 2, 0.9, 1.2, 6.2, 'wood', { climbable: true });
    for (let i = 0; i < 4; i++) {
      sink.inst('chair', 'wood_plank', () => chair(rng), {
        pos: [rng.range(B.x0 + 1.2, B.x1 - 1.2), Y + 0.07, rng.range(B.z0 + 1.2, B.z1 - 1.2)], yaw: rng() * 6.28,
      });
    }
    for (let i = 0; i < 26; i++) {
      sink.inst('paper' + (i % 4), 'acc_offwhite', () => paperSheet(rng), {
        pos: [rng.range(B.x0 + 0.9, B.x1 - 0.9), Y + 0.07, rng.range(B.z0 + 0.9, B.z1 - 0.9)], yaw: rng() * 6.28,
      });
    }
    sink.instParts('hlamp', () => hangingLamp(rng, 0.7), { pos: [B.x0 + 6.5, Y + B.h - 0.5, (B.z0 + B.z1) / 2] });
    sink.reverb([B.x0, Y, B.z0], [B.x1, Y + B.h, B.z1], 'small');

    // roof: slab, parapet, plant, and a sat dish. Reachable from the containers.
    const rf = plane(B.x1 - B.x0 - 0.1, B.z1 - B.z0 - 0.1, { segments: 3 });
    xf(rf, { pos: [(B.x0 + B.x1) / 2, Y + B.h, (B.z0 + B.z1) / 2] });
    uvShift(rf, (B.x0 + B.x1) / 2, (B.z0 + B.z1) / 2);
    sink.add('concrete_rough', rf);
    sink.collider([B.x0, Y + B.h - 0.4, B.z0], [B.x1, Y + B.h, B.z1], 'concrete');
    for (const [len, yaw, px, pz] of [
      [B.x1 - B.x0, 0, (B.x0 + B.x1) / 2, B.z1 - 0.13],
      [B.x1 - B.x0, Math.PI, (B.x0 + B.x1) / 2, B.z0 + 0.13],
      [B.z1 - B.z0, Math.PI / 2, B.x1 - 0.13, (B.z0 + B.z1) / 2],
      [B.z1 - B.z0, -Math.PI / 2, B.x0 + 0.13, (B.z0 + B.z1) / 2],
    ]) {
      const p = parapet(len, 0.7, 0.26, { stone: 1.2 });
      xf(p, { yaw, pos: [px, Y + B.h, pz] });
      sink.add('concrete_rough', p);
      sink.colliderAt(px, Y + B.h + 0.4, pz, yaw % Math.PI === 0 ? len : 0.3, 0.8, yaw % Math.PI === 0 ? 0.3 : len, 'concrete');
    }
    sink.inst('sdish', 'metal_brushed', () => satDish(rng), { pos: [B.x0 + 2.4, Y + B.h, B.z0 + 2.6], yaw: -2.1 });
    sink.inst('amast', 'metal_brushed', () => antennaMast(rng, 4.4), { pos: [B.x1 - 1.6, Y + B.h, B.z1 - 1.6] });
    for (let i = 0; i < 3; i++) {
      sink.instParts('ac', () => acUnit(rng), { euler: [0, -Math.PI / 2, 0], pos: [B.x0 - 0.2, Y + rng.range(2.6, 4.2), rng.range(B.z0 + 2, B.z1 - 2)] });
    }
    const dp = downpipe(rng, B.h);
    xf(dp, { pos: [B.x0 - 0.1, Y, B.z1 - 0.5] });
    sink.add('metal_rusted', dp);
    const cd = conduitRun(10, { radius: 0.032, second: true });
    xf(cd, { yaw: -Math.PI / 2, pos: [B.x0 - 0.06, Y + 3.4, (B.z0 + B.z1) / 2] });
    sink.add('metal_rusted', cd);
    const sg = signBoard(rng, 3.4, 0.7);
    xf(sg, { yaw: -Math.PI / 2, pos: [B.x0 - 0.35, Y + B.h - 0.9, (B.z0 + B.z1) / 2] });
    sink.add('acc_teal', sg);
  }

  /* -------------------------------------------------------------- guard tower */
  {
    const T = L.tower;
    const gt = guardTower(rng, { height: T.h, base: T.base, top: T.top });
    const meta = gt.meta;
    for (const k in gt) {
      if (k === 'meta') continue;
      xf(gt[k], { yaw: Math.PI, pos: [T.x, Y, T.z] });
      sink.add(k === 'steel_grate' ? 'acc_rustred' : k, gt[k]);
    }
    // legs
    for (const [sx, sz] of [[-1, -1], [1, -1], [-1, 1], [1, 1]]) {
      sink.colliderAt(T.x + sx * T.base * 0.35, Y + T.h / 2, T.z + sz * T.base * 0.35, 0.28, T.h, 0.28, 'wood');
    }
    // platform + walls
    sink.colliderAt(T.x, Y + meta.platformY - 0.1, T.z, meta.half * 2, 0.35, meta.half * 2, 'wood');
    for (const [dx, dz, sx, sz] of [[0, meta.half, meta.half * 2, 0.2], [0, -meta.half, meta.half * 2, 0.2],
      [-meta.half, 0, 0.2, meta.half * 2]]) {
      sink.colliderAt(T.x + dx, Y + meta.platformY + 0.55, T.z + dz, sx, 1.1, sz, 'wood');
    }
    // the firing-slot side (now facing -X toward the canal after the yaw)
    sink.colliderAt(T.x + meta.half, Y + meta.platformY + 0.3, T.z, 0.2, 0.6, meta.half * 2, 'wood');
    // roof
    sink.colliderAt(T.x, Y + meta.roofY - 0.15, T.z, meta.half * 2.4, 0.3, meta.half * 2.4, 'metal');
    // ladder (yawed to -X side)
    sink.collider([T.x - meta.ladderX - 0.3, Y, T.z - 0.32], [T.x - meta.ladderX + 0.05, Y + T.h, T.z + 0.32],
      'metal', { climbable: true, thin: true, noNav: true });
    sink.climbs.push({ x: T.x - meta.ladderX - 0.9, z: T.z, y0: Y, y1: Y + meta.platformY });
    // sandbags on the platform, and a pair of ammo crates
    sandbagWall(sink, rng, T.x + meta.half - 0.35, Y + meta.platformY, T.z, meta.half * 1.7, 2, 0, 0.12);
    sink.instParts('ammo', () => ammoCrate(rng), { pos: [T.x - 0.6, Y + meta.platformY, T.z + 0.8], yaw: 0.3 });
    sink.reverb([T.x - meta.half, Y + meta.platformY, T.z - meta.half],
      [T.x + meta.half, Y + meta.roofY, T.z + meta.half], 'small');
  }

  /* ---------------------------------------------------------- container stack
     Three on the ground, two on top, offset so the stack has a step you can
     mantle and a shaded slot you can hide in. Colours: rust-red, faded blue,
     green — the map's saturation reservoir. */
  {
    const CL = 6.06, CW = 2.44, CH = 2.59;
    const cx = L.stack.x0, cz = L.stack.z0;
    const cols = ['acc_rustred', 'acc_azure', 'acc_green', 'acc_rustred', 'acc_azure'];
    const place = [
      [cx + CL / 2, cz + CW / 2, 0, 0],
      [cx + CL / 2, cz + CW * 1.55, 0, 0],
      [cx + CL / 2 + CL + 0.4, cz + CW / 2, 0, 0.03],
      [cx + CL / 2 + 0.9, cz + CW * 1.0, CH + 0.05, 0.015],
      [cx + CL / 2 + CL * 0.4, cz + CW * 2.1, CH + 0.05, -0.02],
    ];
    for (let i = 0; i < place.length; i++) {
      const [px, pz, py, yaw] = place[i];
      const parts = container(rng, CL, CW, CH);
      for (const k in parts) xf(parts[k], { yaw, pos: [px, Y + py, pz] });
      sink.add(cols[i], parts.metal_painted);
      sink.add('metal_rusted', parts.metal_rusted);
      sink.colliderAt(px, Y + py + CH / 2, pz, CL, CH, CW, 'metal', { yaw: yaw || undefined, climbable: true });
      // roof puddle rust + junk on the top layer
      if (py > 0 && rng.chance(0.7)) {
        sink.inst('drum', 'metal_rusted', () => drum(rng), {
          pos: [px + rng.range(-2, 2), Y + py + CH, pz + rng.range(-0.7, 0.7)], yaw: rng() * 6.28,
        });
      }
    }
    // climbing route up: pallet stack -> crate -> lower container -> upper
    let py = Y;
    for (let k = 0; k < 4; k++) {
      sink.inst('pallet', 'wood_plank', () => pallet(rng), {
        pos: [cx - 0.9, py, cz + CW * 0.6], yaw: rng.range(-0.1, 0.1),
      });
      py += 0.145;
    }
    sink.colliderAt(cx - 0.9, Y + (py - Y) / 2, cz + CW * 0.6, 1.2, py - Y, 0.8, 'wood', { climbable: true });
    for (let k = 0; k < 2; k++) {
      sink.inst('crate0', 'wood_crate', () => crate(rng, 0.7, 0.6, 0.7), {
        pos: [cx - 0.85, py + k * 0.61, cz + CW * 0.6 + rng.range(-0.05, 0.05)], yaw: rng.range(-0.2, 0.2),
      });
    }
    sink.colliderAt(cx - 0.85, py + 0.61, cz + CW * 0.6, 0.75, 1.22, 0.75, 'wood', { climbable: true });
    // a plank from the lower container roof to the upper one
    const pl = uvBox(2.4, 0.06, 0.5, {});
    xf(pl, { euler: [0, 0.25, -0.35], pos: [cx + CL * 0.55, Y + CH + 0.4, cz + CW * 1.9] });
    sink.add('wood_plank', pl);
    for (let i = 0; i < 6; i++) {
      const t = (i + 0.5) / 6;
      sink.colliderAt(cx + CL * 0.55 - 1.1 + t * 2.2, Y + CH + 0.05 + t * 0.78, cz + CW * 1.9 - 0.3 + t * 0.55,
        0.45, 0.4, 0.5, 'wood', { walkable: true, climbable: true });
    }
    sink.climbs.push({ x: cx - 0.9, z: cz + CW * 0.6 - 1.2, y0: Y, y1: Y + CH });
    sink.climbs.push({ x: cx + CL * 0.55, z: cz + CW * 1.9, y0: Y + CH, y1: Y + CH * 2 + 0.05 });
  }

  /* ------------------------------------------------------------ HESCO chicane
     Two runs forming a vehicle chicane, which is also the yard's main infantry
     cover line. Razor wire along the tops. */
  const hescoRuns = [
    { x: 10.5, z: -8.0, len: 13.0, yaw: 0, layers: 2 },
    { x: 19.0, z: 8.5, len: 15.0, yaw: Math.PI / 2, layers: 2 },
    { x: 36.5, z: -14.0, len: 18.0, yaw: Math.PI / 2, layers: 1 },
    { x: 26.0, z: -34.0, len: 16.0, yaw: 0, layers: 2 },
  ];
  for (const r of hescoRuns) {
    const W = 1.42, H = 1.15, D = 1.05;
    const n = Math.max(1, Math.round(r.len / W));
    for (let l = 0; l < r.layers; l++) {
      const count = l === 0 ? n : n - 1;
      for (let i = 0; i < count; i++) {
        const t = (i + 0.5) / count - 0.5;
        const lx = t * (count * W);
        const wx = r.x + Math.cos(r.yaw) * lx;
        const wz = r.z - Math.sin(r.yaw) * lx;
        sink.instParts('hesco', () => hesco(rng, W, H, D), {
          pos: [wx, Y + l * (H + 0.02), wz], yaw: r.yaw + rng.range(-0.02, 0.02),
        });
      }
    }
    const totalH = r.layers * (H + 0.02);
    sink.colliderAt(r.x, Y + totalH / 2, r.z, Math.cos(r.yaw) ? r.len : D * 1.1, totalH,
      Math.cos(r.yaw) ? D * 1.1 : r.len, 'dirt', { climbable: r.layers < 2 });
    // razor wire on top
    for (let i = 0; i < Math.round(r.len / 3); i++) {
      const t = (i + 0.5) / Math.round(r.len / 3) - 0.5;
      const lx = t * r.len;
      sink.inst('razor', 'metal_brushed', () => razorWire(rng, 3.0, 0.34), {
        pos: [r.x + Math.cos(r.yaw) * lx, Y + totalH, r.z - Math.sin(r.yaw) * lx], yaw: r.yaw,
      });
    }
  }

  /* ------------------------------------------------------- jersey serpentine */
  {
    const path = [];
    for (let i = 0; i < 16; i++) {
      const t = i / 15;
      const x = 8.8 + t * 24;
      const z = -30 + Math.sin(t * Math.PI * 2.1) * 5.5 + t * 6;
      path.push([x, z, Math.atan2(0, 1) + Math.cos(t * Math.PI * 2.1) * 0.5]);
    }
    for (const [x, z, yaw] of path) {
      sink.inst('jersey', 'concrete_rough', () => jerseyBarrier(rng, 2.2), {
        pos: [x, Y, z], yaw: yaw + Math.PI / 2 + rng.range(-0.03, 0.03),
      });
      sink.colliderAt(x, Y + 0.41, z, 0.7, 0.82, 2.3, 'concrete',
        { yaw: yaw + Math.PI / 2, climbable: true });
    }
  }

  /* -------------------------------------------------- sandbag emplacements */
  sandbagWall(sink, rng, 8.6, Y, -24.0, 5.4, 5, Math.PI / 2, 0.7);
  sandbagWall(sink, rng, 8.6, Y, 30.0, 4.6, 5, Math.PI / 2, 0.6);
  sandbagWall(sink, rng, 15.5, Y, 20.0, 5.0, 4, 0.35, 0.55);
  sandbagWall(sink, rng, 31.0, Y, 26.0, 6.0, 4, Math.PI / 2, -0.6);
  for (let i = 0; i < 9; i++) {
    sink.instParts('burstbag', () => burstSandbag(rng), {
      pos: [rng.range(8.5, 34), Y + 0.02, rng.range(-34, 32)], yaw: rng() * 6.28,
    });
  }

  /* ------------------------------------------------- canopy, gate, floodlights */
  {
    const K = L.canopyAt;
    const cp = canopy(rng, 7.4, 5.2, 3.5);
    xf(cp.metal_painted, { pos: [K.x, Y, K.z] });
    xf(cp.tarp_fabric, { pos: [K.x, Y, K.z] });
    sink.add('acc_offwhite', cp.metal_painted);
    sink.add('acc_greentarp', cp.tarp_fabric);
    for (const [sx, sz] of [[-1, -1], [1, -1], [-1, 1], [1, 1]]) {
      sink.colliderAt(K.x + sx * 3.7, Y + 1.75, K.z + sz * 2.6, 0.26, 3.5, 0.26, 'metal');
    }
    sink.instParts('jerry', () => jerryRack(rng), { pos: [K.x - 2.6, Y, K.z - 1.6], yaw: 0.2 });
    sink.colliderAt(K.x - 2.6, Y + 0.45, K.z - 1.6, 1.3, 0.9, 0.5, 'metal');
    for (let i = 0; i < 5; i++) {
      sink.instParts('ammo', () => ammoCrate(rng), {
        pos: [K.x + rng.range(-2.5, 2.5), Y + (i < 2 ? 0.43 : 0), K.z + rng.range(-1.8, 1.8)], yaw: rng() * 6.28,
      });
    }
  }
  {
    const bg = boomGate(rng, 4.8, false);
    xf(bg, { yaw: Math.PI / 2, pos: [9.6, Y, 17.5] });
    sink.add('acc_offwhite', bg);
    sink.colliderAt(9.6, Y + 0.58, 17.5, 0.4, 1.15, 0.4, 'concrete');
    sink.colliderAt(9.6, Y + 1.05, 20.0, 0.2, 0.2, 4.8, 'metal', { thin: true, noNav: true });
  }
  // floodlight masts. Only the compound one gets a real (shadowing) light —
  // the others are pure geometry, which is how the 5-light budget stays honest.
  const mastAt = [[9.0, -38.0, 8.4], [34.5, -22.0, 8.0], [17.5, 30.0, 7.6], [44.0, 6.0, 8.8]];
  for (let i = 0; i < mastAt.length; i++) {
    const [x, z, h] = mastAt[i];
    const fm = floodMast(rng, h, 4);
    xf(fm.metal_brushed, { yaw: rng() * 6.28, pos: [x, Y, z] });
    xf(fm.emissive_warn, { pos: [x, Y, z] });
    sink.add('metal_brushed', fm.metal_brushed);
    sink.add('emissive_warn', fm.emissive_warn);
    sink.colliderAt(x, Y + h / 2, z, 0.8, h, 0.8, 'metal');
    if (i === 1) sink.floodAt = { x, y: Y + h + 0.3, z };
  }

  /* ------------------------------------------------------------- blue truck */
  {
    const tk = flatbedTruck(rng);
    const tx = 21.5, tz = 14.5, tyaw = 2.35;
    for (const k in tk) xf(tk[k], { yaw: tyaw, pos: [tx, Y, tz] });
    sink.add('acc_azure', tk.metal_painted);
    sink.add('metal_rusted', tk.metal_rusted);
    sink.add('wood_plank', tk.wood_plank);
    sink.add('acc_greentarp', tk.tarp_fabric);
    sink.add('glass_dirty', tk.glass_dirty);
    sink.add('rubber', tk.rubber);
    sink.add('metal_brushed', tk.metal_brushed);
    sink.colliderAt(tx, Y + 1.0, tz, 7.6, 2.0, 2.4, 'metal', { yaw: tyaw, climbable: true });
    sink.colliderAt(tx + Math.cos(tyaw) * 1.4, Y + 2.2, tz - Math.sin(tyaw) * 1.4, 2.0, 1.4, 2.3, 'metal', { yaw: tyaw });
  }

  /* --------------------------------------------------------- yard scatter */
  for (let i = 0; i < 24; i++) {
    const x = rng.range(yard.x0 + 4, yard.x1 - 3);
    const z = rng.range(yard.z0 + 3, yard.z1 - 3);
    if (x > L.customs.x0 - 1 && x < L.customs.x1 + 1 && z > L.customs.z0 - 1 && z < L.customs.z1 + 1) continue;
    const r = rng();
    if (r < 0.3) {
      const n = rng.int(1, 3);
      for (let k = 0; k < n; k++) {
        sink.inst('drum', 'metal_rusted', () => drum(rng), { pos: [x, Y + k * 0.9, z], yaw: rng() * 6.28 });
      }
      sink.colliderAt(x, Y + n * 0.45, z, 0.6, n * 0.9, 0.6, 'metal', { climbable: n > 1 });
    } else if (r < 0.55) {
      const n = rng.int(2, 5);
      for (let k = 0; k < n; k++) {
        sink.inst('tyre', 'rubber', () => tyre(rng), { pos: [x, Y + k * 0.22, z], yaw: rng() * 6.28 });
      }
      sink.colliderAt(x, Y + n * 0.11, z, 0.68, n * 0.22, 0.68, 'dirt');
    } else if (r < 0.78) {
      const n = rng.int(1, 3);
      for (let k = 0; k < n; k++) {
        sink.instParts('ammo', () => ammoCrate(rng), { pos: [x, Y + k * 0.43, z], yaw: rng.range(-0.2, 0.2) });
      }
      sink.colliderAt(x, Y + n * 0.215, z, 0.95, n * 0.43, 0.5, 'wood', { climbable: n > 1 });
    } else {
      sink.instParts('scrub' + (i % 3), () => scrub(rng, rng.range(0.4, 0.8)), { pos: [x, Y, z], yaw: rng() * 6.28 });
    }
  }

  // gravel berms against the perimeter wall, so it never meets the ground raw
  for (let z = yard.z0 + 2; z < yard.z1; z += 7.5) {
    const s = screeSkirt(rng, 7.0, 2.2, 0.32);
    xf(s, { yaw: -Math.PI / 2, pos: [yard.x1 - 1.2, Y + 0.01, z + 3.5] });
    sink.add('gravel', s);
  }

  sink.reverb([L.canal.copeX1, Y, yard.z0], [yard.x1, Y + 12, yard.z1], 'outdoor');
}

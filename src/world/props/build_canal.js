// ---------------------------------------------------------------------------
// props/build_canal.js — Lane B. The concrete channel, the collapsed vehicle
// bridge, the drainage tunnels and every route into and out of the trench.
//
// THE MONEY SHOT, art-directed deliberately:
//   The sun sits 17 degrees up and almost due +Z, i.e. straight down the canal.
//   The bridge deck (underside 0.75 m) is 5.35 m above the canal floor, so the
//   shadow shears 16.7 m south and 3.4 m west. That places the deck's hard
//   shadow rectangle on the floor at Z -5.2 .. 5.8, X -14.4 .. 3.6 — dead centre
//   of the channel, 25 m in front of the player's spawn.
//   Because the shear is almost pure Z, the four transverse deck slots project
//   as PARALLEL BARS of the same width as the slots (a shear does not scale),
//   and the blown-out deck section projects one big pool of light between them.
//   The two piers add vertical shadow columns, and a 60 cm strip along the east
//   wall base stays lit, which is what stops the trench going to mud.
//
// Everything else in here exists to serve that frame: the apron gives a clean
// receiving surface, the water gives a sky reflection to break the ochre, and
// the tunnel mouths at both ends give the lane a dark terminus instead of a
// visible cut-off.
// ---------------------------------------------------------------------------

import * as THREE from 'three';
import {
  uvBox, chamferBox, cylinder, cone, tube, pipe, mergeGeos, xf, plane, joint,
  arch, stairs, ladder, parapet, balusters, rubblePile, crackedWall,
  applyVertexColorAO, skirting, Mesher, uvShift, catenary, sheet,
} from '../geo.js';
import { L, slopeSteps } from './layout.js';
import { rubbleChunk, rebar, screeSkirt, drum, conduitRun } from './clutter.js';
import { bulkheadLamp, kerbRun } from './urban.js';
import { reeds, scrub } from './nature.js';

const V = (x, y, z) => new THREE.Vector3(x, y, z);

/* ========================================================== the channel */

export function buildCanal(sink, rng) {
  const C = L.canal;
  const zLen = C.z1 - C.z0;
  const zMid = (C.z0 + C.z1) / 2;

  // ---- west coping walkway lip (low, mantle-able, defines the edge crisply)
  const kerb = kerbRun(zLen, C.kerbY, C.kerbX1 - C.kerbX0, 1.4);
  xf(kerb, { yaw: Math.PI / 2, pos: [(C.kerbX0 + C.kerbX1) / 2, 0, zMid] });
  sink.add('concrete_rough', kerb);
  sink.collider([C.kerbX0, 0, C.z0], [C.kerbX1, C.kerbY, C.z1], 'concrete', { climbable: true, walkable: true });

  // ---- west apron: one long sloped plane, with expansion joints and patches
  {
    const m = new Mesher();
    const step = 6.0;
    for (let z = C.z0; z < C.z1; z += step) {
      const z1 = Math.min(C.z1, z + step);
      m.planarQuad(
        V(C.apronX0, 0, z), V(C.apronX0, 0, z1),
        V(C.apronX1, C.floorY, z1), V(C.apronX1, C.floorY, z),
        { normal: V(-(C.floorY), 0, 0).setY(C.apronX1 - C.apronX0).normalize(), uOff: 0, vOff: z },
      );
    }
    const g = m.geometry();
    g.computeVertexNormals();
    sink.add('concrete_floor', g);
  }
  // expansion joints across the apron every 6 m (real geometry, not a line)
  const apronLen = Math.hypot(C.apronX1 - C.apronX0, C.floorY);
  const apronPitch = Math.atan2(-C.floorY, C.apronX1 - C.apronX0);
  for (let z = C.z0 + 3; z < C.z1; z += 6.0) {
    const j = joint(apronLen, 0.04, 0.026);
    xf(j, { euler: [0, Math.PI / 2, apronPitch], pos: [(C.apronX0 + C.apronX1) / 2, C.floorY / 2, z] });
    sink.add('concrete_floor', j);
  }
  // stepped colliders under the visible slope
  for (const s of slopeSteps(C.apronX0, C.apronX1, 0, C.floorY, 0.16)) {
    sink.collider([Math.min(s.a, s.b), s.y - 0.9, C.z0], [Math.max(s.a, s.b), s.y, C.z1],
      'concrete', { walkable: true });
  }

  // ---- canal floor + drainage channel
  {
    const f1 = plane(C.chanX0 - C.floorX0, zLen, { segments: 8 });
    xf(f1, { pos: [(C.floorX0 + C.chanX0) / 2, C.floorY, zMid] });
    uvShift(f1, 0, zMid);
    sink.add('concrete_floor', f1);
    const f2 = plane(C.floorX1 - C.chanX1, zLen, { segments: 8 });
    xf(f2, { pos: [(C.chanX1 + C.floorX1) / 2, C.floorY, zMid] });
    uvShift(f2, 0, zMid);
    sink.add('concrete_floor', f2);
    // channel: two chamfer flanks and a bed
    const m = new Mesher();
    for (let z = C.z0; z < C.z1; z += 8) {
      const z1 = Math.min(C.z1, z + 8);
      m.planarQuad(V(C.chanX0, C.floorY, z), V(C.chanX0, C.floorY, z1),
        V(C.chanX0 + 0.35, C.chanY, z1), V(C.chanX0 + 0.35, C.chanY, z), { vOff: z });
      m.planarQuad(V(C.chanX1 - 0.35, C.chanY, z), V(C.chanX1 - 0.35, C.chanY, z1),
        V(C.chanX1, C.floorY, z1), V(C.chanX1, C.floorY, z), { vOff: z });
      m.planarQuad(V(C.chanX0 + 0.35, C.chanY, z), V(C.chanX0 + 0.35, C.chanY, z1),
        V(C.chanX1 - 0.35, C.chanY, z1), V(C.chanX1 - 0.35, C.chanY, z), { vOff: z });
    }
    const g = m.geometry();
    g.computeVertexNormals();
    applyVertexColorAO(g, { ground: C.chanY, groundFade: 0.4, groundAmount: 0.42, min: 0.4 });
    sink.add('concrete_rough', g);
  }
  sink.collider([C.floorX0, C.floorY - 1.4, C.z0], [C.chanX0, C.floorY, C.z1], 'concrete');
  sink.collider([C.chanX1, C.floorY - 1.4, C.z0], [C.floorX1, C.floorY, C.z1], 'concrete');
  sink.collider([C.chanX0, C.chanY - 1.4, C.z0], [C.chanX1, C.chanY + 0.02, C.z1], 'water');

  // ---- standing water. A dark, low-roughness plane: the ONLY mirror in the
  // map, so it hands back a strip of cool sky and instantly breaks the ochre.
  {
    const w = plane(C.chanX1 - C.chanX0 - 0.1, zLen - 0.2, { segments: 6 });
    xf(w, { pos: [(C.chanX0 + C.chanX1) / 2, C.waterY, zMid] });
    uvShift(w, 0, zMid);
    sink.add('acc_water', w);
    // algae / scum rafts so the surface is not a uniform sheet
    for (let i = 0; i < 26; i++) {
      const z = rng.range(C.z0 + 1, C.z1 - 1);
      const rw = rng.range(0.4, 1.5), rd = rng.range(0.5, 2.6);
      const g = plane(rw, rd, {
        segments: 2,
        height: () => 0.006,
      });
      xf(g, { yaw: rng() * 6.28, pos: [rng.range(C.chanX0 + 0.5, C.chanX1 - 0.5), C.waterY, z] });
      sink.add('foliage', g);
    }
    // reeds where silt collects, i.e. at the channel edges
    for (let i = 0; i < 34; i++) {
      const side = rng.chance(0.5) ? C.chanX0 + rng.range(0.05, 0.5) : C.chanX1 - rng.range(0.05, 0.5);
      sink.inst('reeds' + (i % 3), 'foliage', () => reeds(rng, rng.range(0.6, 1.05), 14), {
        pos: [side, C.chanY, rng.range(C.z0 + 2, C.z1 - 2)], yaw: rng() * 6.28,
      });
    }
  }

  // ---- east retaining wall: the big flat plane that catches the raking sun
  {
    const h = C.wallTop - C.floorY;
    for (let z = C.z0; z < C.z1; z += 4.0) {
      const zl = Math.min(4.0, C.z1 - z);
      const g = uvBox(C.wallX1 - C.wallX0, h, zl, { skip: ['px', 'py', 'ny'], vOff: 0, uOff: z });
      xf(g, { pos: [(C.wallX0 + C.wallX1) / 2, C.floorY + h / 2, z + zl / 2] });
      sink.add('concrete_wall', g);
      // vertical form-tie joint between every panel: real 3 cm reveal
      const j = uvBox(0.05, h, 0.05, { skip: ['px'] });
      xf(j, { pos: [C.wallX0 - 0.01, C.floorY + h / 2, z] });
      sink.add('concrete_rough', j);
    }
    // horizontal string course + weep pipes (staining anchors)
    const sc = xf(chamferBox(0.12, 0.14, C.z1 - C.z0, 0.02, {}),
      { pos: [C.wallX0 - 0.04, C.floorY + h * 0.62, (C.z0 + C.z1) / 2] });
    sink.add('concrete_rough', sc);
    for (let z = C.z0 + 2; z < C.z1; z += 5.5) {
      const p = pipe([V(C.wallX0 + 0.05, C.floorY + h * 0.62 + 0.2, z), V(C.wallX0 - 0.18, C.floorY + h * 0.62 + 0.2, z)], 0.035, { radialSeg: 6 });
      sink.add('metal_rusted', p);
    }
    // skirting fillet where the wall meets the floor: no bare 90 degree corner
    const sk = skirting(C.z1 - C.z0, 0.20, 0.16);
    xf(sk, { yaw: -Math.PI / 2, pos: [C.wallX0, C.floorY, (C.z0 + C.z1) / 2] });
    sink.add('concrete_rough', sk);
    sink.collider([C.wallX0, C.floorY, C.z0], [C.wallX1, C.wallTop, C.z1], 'concrete');
  }

  // ---- east coping walk + guardrail
  {
    const cope = plane(C.copeX1 - C.wallX1, C.z1 - C.z0, { segments: 8 });
    xf(cope, { pos: [(C.wallX1 + C.copeX1) / 2, L.yardY, zMid] });
    uvShift(cope, 0, zMid);
    sink.add('concrete_floor', cope);
    sink.collider([C.wallX1, L.yardY - 1.0, C.z0], [C.copeX1, L.yardY, C.z1], 'concrete');
    // coping stones overhanging the wall — the crisp lit edge above the trench
    const n = Math.round((C.z1 - C.z0) / 1.2);
    const stones = [];
    for (let i = 0; i < n; i++) {
      stones.push(xf(chamferBox(1.0, 0.14, (C.z1 - C.z0) / n - 0.012, 0.02, { uOff: i * 0.4, bottom: false }),
        { pos: [C.wallX0 + 0.28, L.yardY + 0.07, C.z0 + (i + 0.5) * ((C.z1 - C.z0) / n)] }));
    }
    sink.add('concrete_rough', mergeGeos(stones));
    // guardrail: two rails on posts, with sections missing
    const rail = [];
    const rz0 = C.z0 + 1, rz1 = C.z1 - 1;
    const missing = [[-26, -19], [4, 12]];
    const isGone = (z) => missing.some(([a, b]) => z > a && z < b);
    for (let z = rz0; z < rz1; z += 2.0) {
      if (isGone(z)) continue;
      rail.push(xf(cylinder(0.032, 1.06, 7), { pos: [C.wallX1 + 0.22, L.yardY + 0.53, z] }));
    }
    for (let z = rz0; z < rz1; z += 2.0) {
      if (isGone(z) || isGone(z + 2)) continue;
      for (const y of [1.02, 0.55]) {
        rail.push(pipe([V(C.wallX1 + 0.22, L.yardY + y, z), V(C.wallX1 + 0.22, L.yardY + y, z + 2.0)], 0.026, { radialSeg: 6 }));
      }
    }
    sink.add('metal_rusted', mergeGeos(rail));
    sink.collider([C.wallX1 + 0.1, L.yardY, rz0], [C.wallX1 + 0.34, L.yardY + 1.06, rz1], 'metal', { thin: true, noNav: true });
  }

  // ---- damage: spalled concrete, blast craters, rubble at the wall base
  for (let i = 0; i < 26; i++) {
    const z = rng.range(C.z0 + 2, C.z1 - 2);
    const onWall = rng.chance(0.45);
    if (onWall) {
      const y = rng.range(C.floorY + 0.4, C.wallTop - 0.6);
      const r = rng.range(0.28, 0.95);
      const g = plane(r * 2, r * 2, {
        segments: 3,
        height: (px, pz) => -0.09 * Math.max(0, 1 - Math.hypot(px, pz) / r) ** 1.4,
      });
      xf(g, { euler: [0, 0, -Math.PI / 2], pos: [C.wallX0 - 0.01, y, z] });
      sink.add('concrete_rough', g);
      if (rng.chance(0.4)) {
        const rb = rebar(rng, rng.range(0.3, 0.7));
        xf(rb, { euler: [0, rng() * 6.28, -1.3 + rng.range(-0.3, 0.3)], pos: [C.wallX0 - 0.05, y, z] });
        sink.add('metal_rusted', rb);
      }
    } else {
      sink.inst('rub' + (i % 4), 'concrete_rough', () => rubblePile(rng, 16, 1.2, 0.42), {
        pos: [rng.range(C.floorX0 + 0.3, C.chanX0 - 0.2), C.floorY, z], yaw: rng() * 6.28,
      });
    }
  }
  const sk2 = screeSkirt(rng, C.z1 - C.z0, 1.1, 0.13);
  xf(sk2, { yaw: Math.PI / 2, pos: [C.wallX0 - 0.55, C.floorY + 0.005, zMid] });
  sink.add('gravel', sk2);
  // silt fan where the apron meets the floor
  const sk3 = screeSkirt(rng, C.z1 - C.z0, 1.4, 0.1);
  xf(sk3, { yaw: -Math.PI / 2, pos: [C.apronX1 + 0.6, C.floorY + 0.005, zMid] });
  sink.add('sand_ground', sk3);

  // scattered drums washed down the channel
  for (const [x, z, roll] of [[-0.2, -14.5, 1.5], [2.6, 6.0, 0], [1.1, -33.0, 1.42], [3.6, 28.0, 0]]) {
    sink.inst('drum_c', 'metal_rusted', () => drum(rng), {
      pos: [x, C.floorY + (roll ? 0.29 : 0), z], euler: [roll, rng() * 6.28, 0],
    });
    if (roll) sink.colliderAt(x, C.floorY + 0.29, z, 0.9, 0.58, 0.58, 'metal');
    else sink.colliderAt(x, C.floorY + 0.44, z, 0.58, 0.88, 0.58, 'metal');
  }
}

/* =========================================================== drain tunnels */

export function buildTunnels(sink, rng) {
  const C = L.canal;
  const bore = { w: 4.6, h: 3.6 };
  const depth = 11.0;

  for (const [zEdge, dir] of [[C.z0, -1], [C.z1, 1]]) {
    const zFace = zEdge;
    // headwall across the full channel width, with the arch punched through
    const hwTop = 2.6;
    const hwY0 = C.floorY;
    const cx = (C.floorX0 + C.floorX1) / 2 - 0.4;
    const segs = [
      [C.apronX0 - 1.5, cx - bore.w / 2],
      [cx + bore.w / 2, C.copeX1],
    ];
    for (const [a, b] of segs) {
      const g = uvBox(b - a, hwTop - hwY0, C.endWallT, { uOff: a });
      xf(g, { pos: [(a + b) / 2, (hwY0 + hwTop) / 2, zFace + dir * C.endWallT / 2] });
      sink.add('concrete_wall', g);
      sink.colliderAt((a + b) / 2, (hwY0 + hwTop) / 2, zFace + dir * C.endWallT / 2,
        b - a, hwTop - hwY0, C.endWallT, 'concrete');
    }
    // spandrel above the bore
    const spY0 = C.floorY + bore.h;
    const sp = uvBox(bore.w, Math.max(0.2, hwTop - spY0), C.endWallT, {});
    xf(sp, { pos: [cx, (spY0 + hwTop) / 2, zFace + dir * C.endWallT / 2] });
    sink.add('concrete_wall', sp);
    sink.colliderAt(cx, (spY0 + hwTop) / 2, zFace + dir * C.endWallT / 2,
      bore.w, Math.max(0.2, hwTop - spY0), C.endWallT, 'concrete', { noNav: true });

    // the arch ring itself
    const ar = arch(bore.w, bore.h, C.endWallT + 0.05, 12, { thickness: 0.42 });
    xf(ar, { pos: [cx, C.floorY, zFace + dir * C.endWallT / 2] });
    sink.add('concrete_rough', ar);

    // the bore: a real tunnel you can walk into, going out of the play space
    const m = new Mesher();
    const zA = zFace + dir * C.endWallT;
    const zB = zFace + dir * depth;
    const r = bore.w / 2;
    const spring = bore.h - r;
    const prof = [];
    prof.push(new THREE.Vector2(-r, 0));
    prof.push(new THREE.Vector2(-r, spring));
    for (let i = 1; i < 12; i++) {
      const a = Math.PI - (i / 12) * Math.PI;
      prof.push(new THREE.Vector2(Math.cos(a) * r, spring + Math.sin(a) * r));
    }
    prof.push(new THREE.Vector2(r, spring));
    prof.push(new THREE.Vector2(r, 0));
    for (let i = 0; i < prof.length - 1; i++) {
      const p0 = prof[i], p1 = prof[i + 1];
      const nx = -(p1.y - p0.y), ny = p1.x - p0.x;
      const nl = Math.hypot(nx, ny) || 1;
      const n = V(nx / nl, ny / nl, 0).multiplyScalar(dir > 0 ? 1 : 1);
      const A = V(cx + p0.x, C.floorY + p0.y, zA), B = V(cx + p1.x, C.floorY + p1.y, zA);
      const D = V(cx + p0.x, C.floorY + p0.y, zB), E = V(cx + p1.x, C.floorY + p1.y, zB);
      if (dir > 0) m.planarQuad(B, A, D, E, { normal: n });
      else m.planarQuad(A, B, E, D, { normal: n });
    }
    // invert floor + a back wall so it is not an infinite hole
    m.planarQuad(V(cx - r, C.floorY - 0.18, zA), V(cx + r, C.floorY - 0.18, zA),
      V(cx + r, C.floorY - 0.18, zB), V(cx - r, C.floorY - 0.18, zB), { normal: V(0, 1, 0) });
    const back = uvBox(bore.w, bore.h, 0.5, {});
    xf(back, { pos: [cx, C.floorY + bore.h / 2, zB + dir * 0.25] });
    const g = m.geometry();
    g.computeVertexNormals();
    applyVertexColorAO(g, { ground: C.floorY, groundFade: 1.3, groundAmount: 0.55, down: 0.45, min: 0.16 });
    sink.add('concrete_rough', g);
    sink.add('concrete_wall', back);

    // walkable invert + side walls
    sink.collider([cx - r, C.floorY - 1.2, Math.min(zA, zB)], [cx + r, C.floorY - 0.16, Math.max(zA, zB)], 'water');
    sink.collider([cx - r - 0.6, C.floorY - 1, Math.min(zA, zB)], [cx - r, C.floorY + bore.h, Math.max(zA, zB)], 'concrete');
    sink.collider([cx + r, C.floorY - 1, Math.min(zA, zB)], [cx + r + 0.6, C.floorY + bore.h, Math.max(zA, zB)], 'concrete');
    sink.collider([cx - r, C.floorY + bore.h, Math.min(zA, zB)], [cx + r, C.floorY + bore.h + 0.6, Math.max(zA, zB)], 'concrete', { noNav: true });
    sink.collider([cx - r, C.floorY - 1, Math.min(zB, zB + dir * 0.6)], [cx + r, C.floorY + bore.h, Math.max(zB, zB + dir * 0.6)], 'concrete');

    // dressing: silt fan out of the mouth, debris grille bars, conduit, lamps
    const fan = plane(bore.w * 1.4, 4.5, {
      segments: 4,
      height: (px, pz) => 0.10 * Math.max(0, 1 - Math.hypot(px / (bore.w * 0.7), pz / 2.2)) ** 1.3,
    });
    xf(fan, { pos: [cx, C.floorY + 0.005, zFace - dir * 2.6] });
    sink.add('sand_ground', fan);

    const bars = [];
    for (let i = 0; i < 6; i++) {
      const x = cx - r + 0.5 + i * ((bore.w - 1.0) / 5);
      if (i === 2 || i === 3) continue;       // the bars someone cut through
      bars.push(pipe([V(x, C.floorY - 0.1, zA + dir * 0.3), V(x, C.floorY + bore.h * 0.86, zA + dir * 0.3)], 0.038, { radialSeg: 6 }));
    }
    bars.push(pipe([V(cx - r, C.floorY + bore.h * 0.55, zA + dir * 0.3), V(cx + r, C.floorY + bore.h * 0.55, zA + dir * 0.3)], 0.032, { radialSeg: 6 }));
    sink.add('metal_rusted', mergeGeos(bars));

    const cd = conduitRun(depth - 1.5, { radius: 0.03, second: true });
    xf(cd, { yaw: Math.PI / 2, pos: [cx - r + 0.16, C.floorY + bore.h * 0.72, (zA + zB) / 2] });
    sink.add('metal_rusted', cd);

    // emergency lamps: geometry + emissive lens, plus ONE cheap point light each
    for (let i = 0; i < 3; i++) {
      const z = zA + dir * (1.6 + i * 3.2);
      const lamp = bulkheadLamp(rng);
      const m4 = { euler: [0, dir > 0 ? Math.PI / 2 : -Math.PI / 2, 0], pos: [cx - r + 0.1, C.floorY + bore.h * 0.78, z] };
      sink.instParts('tunlamp', () => bulkheadLamp(rng), m4);
    }
    sink.reverb(
      [cx - r - 0.6, C.floorY - 1, Math.min(zA, zB) - 0.5],
      [cx + r + 0.6, C.floorY + bore.h + 0.6, Math.max(zA, zB) + 0.5], 'tunnel',
    );
  }
}

/* ================================================================== bridge */

export function buildBridge(sink, rng) {
  const C = L.canal;
  const B = L.bridge;
  const under = B.deckY - B.thick;
  const zLen = B.z1 - B.z0;

  /* ---------------- deck: slabs between the transverse slots, with the
     collapsed section omitted. Each slab is authored separately so the slot
     edges are real geometry with real thickness (a texture line would not cast
     the bars this whole composition is built around). */
  const cuts = [B.z0];
  for (const g of B.gaps) { cuts.push(g - B.gapW / 2, g + B.gapW / 2); }
  cuts.push(B.z1);
  const deckPieces = [];
  const rebarBits = [];
  for (let i = 0; i < cuts.length - 1; i += 2) {
    const za = cuts[i], zb = cuts[i + 1];
    if (zb - za < 0.05) continue;
    // split around the blast hole in X
    const spans = (zb > B.holeZ0 && za < B.holeZ1)
      ? [[B.x0, B.holeX0], [B.holeX1, B.x1]]
      : [[B.x0, B.x1]];
    const zs = (zb > B.holeZ0 && za < B.holeZ1)
      ? [[za, Math.min(zb, B.holeZ0)], [Math.max(za, B.holeZ1), zb]]
      : [];
    for (const [xa, xb] of spans) {
      if (xb - xa < 0.05) continue;
      const g = uvBox(xb - xa, B.thick, zb - za, { uOff: xa, vOff: za });
      xf(g, { pos: [(xa + xb) / 2, under + B.thick / 2, (za + zb) / 2] });
      deckPieces.push(g);
      sink.colliderAt((xa + xb) / 2, under + B.thick / 2, (za + zb) / 2,
        xb - xa, B.thick, zb - za, 'concrete');
    }
    // and the two strips of deck north/south of the hole within this bay
    for (const [za2, zb2] of zs) {
      if (zb2 - za2 < 0.05) continue;
      const g = uvBox(B.holeX1 - B.holeX0, B.thick, zb2 - za2, { uOff: B.holeX0, vOff: za2 });
      xf(g, { pos: [(B.holeX0 + B.holeX1) / 2, under + B.thick / 2, (za2 + zb2) / 2] });
      deckPieces.push(g);
      sink.colliderAt((B.holeX0 + B.holeX1) / 2, under + B.thick / 2, (za2 + zb2) / 2,
        B.holeX1 - B.holeX0, B.thick, zb2 - za2, 'concrete');
    }
  }
  const deck = mergeGeos(deckPieces);
  applyVertexColorAO(deck, { down: 0.32, min: 0.34 });
  sink.add('concrete_floor', deck);

  // ragged, rebar-toothed edge around the blast hole
  for (let i = 0; i < 34; i++) {
    const onX = rng.chance(0.5);
    const p = onX
      ? V(rng.chance(0.5) ? B.holeX0 : B.holeX1, under + rng.range(0.05, B.thick), rng.range(B.holeZ0, B.holeZ1))
      : V(rng.range(B.holeX0, B.holeX1), under + rng.range(0.05, B.thick), rng.chance(0.5) ? B.holeZ0 : B.holeZ1);
    const rb = rebar(rng, rng.range(0.35, 1.1));
    xf(rb, { euler: [rng.range(0.8, 1.6), rng() * 6.28, rng.range(-0.5, 0.5)], pos: [p.x, p.y, p.z] });
    rebarBits.push(rb);
  }
  sink.add('metal_rusted', mergeGeos(rebarBits));
  for (let i = 0; i < 12; i++) {
    sink.inst('bchunk' + (i % 4), 'concrete_rough', () => rubbleChunk(rng, rng.range(0.2, 0.5)), {
      pos: [rng.range(B.holeX0 - 0.6, B.holeX1 + 0.6), under + B.thick, rng.range(B.holeZ0 - 0.6, B.holeZ1 + 0.6)],
      yaw: rng() * 6.28,
    });
  }

  /* ---------------- longitudinal girders under the deck. These are what turn
     the underside from a flat ceiling into a coffered, shadow-banded soffit —
     the surface the player is looking straight at from the canal floor. */
  const girders = [];
  const gx = [B.x0 + 1.4, -6.0, -1.0, 3.6, B.x1 - 1.4];
  for (const x of gx) {
    girders.push(xf(uvBox(0.34, 0.62, zLen, { uOff: x }), { pos: [x, under - 0.31, (B.z0 + B.z1) / 2] }));
    // bottom flange
    girders.push(xf(chamferBox(0.62, 0.12, zLen, 0.02, {}), { pos: [x, under - 0.68, (B.z0 + B.z1) / 2] }));
  }
  // transverse diaphragms
  for (let z = B.z0 + 1.4; z < B.z1 - 1.0; z += 2.8) {
    girders.push(xf(uvBox(B.x1 - B.x0 - 2.4, 0.34, 0.22, { uOff: z }), { pos: [(B.x0 + B.x1) / 2, under - 0.42, z] }));
  }
  const gg = mergeGeos(girders);
  applyVertexColorAO(gg, { down: 0.5, min: 0.2 });
  sink.add('concrete_wall', gg);
  for (const x of gx) {
    sink.collider([x - 0.31, under - 0.74, B.z0], [x + 0.31, under, B.z1], 'concrete', { noNav: true });
  }

  /* ---------------- piers in the channel: vertical shadow columns, and the
     only mid-canal cover there is. */
  for (const [px, pz] of B.piers) {
    const pw = 1.5, pd = 2.6;
    const h = under - 0.74 - C.floorY;
    const shaft = mergeGeos([
      xf(chamferBox(pw, h, pd, 0.05, { bottom: false }), { pos: [px, C.floorY + h / 2, pz] }),
      // splayed base (a pier without one looks like a stick in the mud)
      xf(chamferBox(pw + 0.5, 0.42, pd + 0.5, 0.05, {}), { pos: [px, C.floorY + 0.21, pz] }),
      // capital under the girders
      xf(chamferBox(pw + 0.7, 0.30, pd + 0.7, 0.04, {}), { pos: [px, C.floorY + h - 0.15, pz] }),
    ]);
    applyVertexColorAO(shaft, { ground: C.floorY, groundFade: 0.9, groundAmount: 0.5, min: 0.3 });
    sink.add('concrete_wall', shaft);
    sink.colliderAt(px, C.floorY + h / 2, pz, pw + 0.5, h, pd + 0.5, 'concrete');
    // water stain / scour debris at the foot
    sink.inst('pierrub', 'gravel', () => rubblePile(rng, 20, 1.6, 0.35), {
      pos: [px + rng.range(-0.4, 0.4), C.floorY, pz - 1.9], yaw: rng() * 6.28,
    });
  }

  /* ---------------- abutments and approach ramps */
  // west abutment sits on the market side, top at the deck soffit
  sink.add('concrete_wall', (() => {
    const h = under;
    const g = mergeGeos([
      xf(uvBox(2.6, h, zLen + 1.6, { uOff: 0 }), { pos: [B.x0 - 1.3, h / 2, (B.z0 + B.z1) / 2] }),
      xf(chamferBox(2.9, 0.22, zLen + 1.9, 0.03, {}), { pos: [B.x0 - 1.3, h + 0.11, (B.z0 + B.z1) / 2] }),
    ]);
    applyVertexColorAO(g, { ground: 0, groundFade: 0.8, groundAmount: 0.4, min: 0.35 });
    return g;
  })());
  sink.colliderAt(B.x0 - 1.3, under / 2, (B.z0 + B.z1) / 2, 2.6, under, zLen + 1.6, 'concrete');
  // wing walls flaring back into the market ground
  for (const sz of [-1, 1]) {
    const wl = 3.4;
    const g = uvBox(wl, under, 0.5, {});
    xf(g, { pos: [B.x0 - 2.6 - wl / 2 + 0.6, under / 2 - 0.15, (B.z0 + B.z1) / 2 + sz * (zLen / 2 + 0.6)] });
    sink.add('concrete_rough', g);
    sink.colliderAt(B.x0 - 2.6 - wl / 2 + 0.6, under / 2 - 0.15, (B.z0 + B.z1) / 2 + sz * (zLen / 2 + 0.6), wl, under, 0.5, 'concrete');
  }

  // east abutment on the compound side
  {
    const h = under - L.yardY;
    const g = mergeGeos([
      xf(uvBox(2.2, h + L.yardY, zLen + 1.6, {}), { pos: [B.x1 + 1.1, (h + L.yardY) / 2, (B.z0 + B.z1) / 2] }),
      xf(chamferBox(2.5, 0.22, zLen + 1.9, 0.03, {}), { pos: [B.x1 + 1.1, under + 0.11, (B.z0 + B.z1) / 2] }),
    ]);
    applyVertexColorAO(g, { ground: L.yardY, groundFade: 0.8, groundAmount: 0.4, min: 0.35 });
    sink.add('concrete_wall', g);
    sink.colliderAt(B.x1 + 1.1, (under + L.yardY) / 2 - 0.2, (B.z0 + B.z1) / 2, 2.2, under - L.yardY + 0.6, zLen + 1.6, 'concrete');
  }

  // approach ramps: visible slope + stepped collider, asphalt on top
  const rampGeom = (x0, x1, y0, y1, mat) => {
    const m = new Mesher();
    m.planarQuad(V(x0, y0, B.z0), V(x0, y0, B.z1), V(x1, y1, B.z1), V(x1, y1, B.z0), {});
    // side cheeks so the ramp is a solid embankment, not a floating ribbon
    for (const [z, sgn] of [[B.z0, -1], [B.z1, 1]]) {
      m.planarQuad(V(x0, y0, z), V(x1, y1, z), V(x1, Math.min(y0, y1) - 1.2, z), V(x0, Math.min(y0, y1) - 1.2, z),
        { normal: V(0, 0, sgn) });
    }
    const g = m.geometry();
    g.computeVertexNormals();
    sink.add(mat, g);
    for (const s of slopeSteps(x0, x1, y0, y1, 0.14)) {
      sink.collider([Math.min(s.a, s.b), s.y - 1.4, B.z0], [Math.max(s.a, s.b), s.y, B.z1], 'concrete', { walkable: true });
    }
  };
  rampGeom(B.rampWX0, B.rampWX1, L.streetY, B.deckY, 'asphalt');
  rampGeom(B.rampEX1, B.rampEX0, L.yardY, B.deckY, 'asphalt');
  // road surface on the deck itself
  {
    const road = plane(B.x1 - B.x0, zLen, { segments: 6 });
    xf(road, { pos: [(B.x0 + B.x1) / 2, B.deckY + 0.002, (B.z0 + B.z1) / 2] });
    uvShift(road, 0, B.z0);
    sink.add('asphalt', road);
    // centre line as two narrow strips, worn
    for (let z = B.z0 + 0.6; z < B.z1; z += 2.4) {
      if (rng.chance(0.25)) continue;
      const s = xf(uvBox(0.14, 0.01, 1.3, {}), { pos: [(B.x0 + B.x1) / 2 - 2.0, B.deckY + 0.01, z] });
      sink.add('acc_offwhite', s);
    }
  }

  /* ---------------- parapets. Balusters at 0.62 m give a second, finer set of
     bars on the canal floor beneath, at a different frequency from the deck
     slots — which is exactly the layered light-and-shade the frame needs. */
  for (const [z, sgn] of [[B.z0 + 0.28, -1], [B.z1 - 0.28, 1]]) {
    const blown = sgn < 0;                     // south parapet lost a section
    const runs = blown ? [[B.x0, -5.2], [1.8, B.x1]] : [[B.x0, B.x1]];
    for (const [xa, xb] of runs) {
      const len = xb - xa;
      const base = xf(uvBox(len, 0.34, 0.30, { uOff: xa }), { pos: [(xa + xb) / 2, B.deckY + 0.17, z] });
      sink.add('concrete_rough', base);
      const n = Math.max(2, Math.round(len / 0.62));
      const bal = balusters(len - 0.2, B.parapetH - 0.46, n, 0.045, {
        missing: blown ? [1, 2, n - 3] : (rng.chance(0.8) ? [Math.floor(n * 0.4)] : []),
      });
      xf(bal, { pos: [(xa + xb) / 2, B.deckY + 0.34, z] });
      sink.add('concrete_wall', bal);
      const cap = xf(chamferBox(len, 0.16, 0.36, 0.022, {}),
        { pos: [(xa + xb) / 2, B.deckY + B.parapetH - 0.08, z] });
      sink.add('concrete_rough', cap);
      sink.collider([xa, B.deckY, z - 0.19], [xb, B.deckY + B.parapetH, z + 0.19], 'concrete');
    }
    if (blown) {
      // the missing chunk, fallen into the canal
      for (let i = 0; i < 5; i++) {
        sink.inst('pchunk', 'concrete_rough', () => rubbleChunk(rng, rng.range(0.3, 0.7)), {
          pos: [rng.range(-5.0, 1.6), C.floorY, z - rng.range(2, 12)], yaw: rng() * 6.28,
        });
      }
    }
  }

  /* ---------------- the fallen slab: a scramble route from the canal floor up
     into the blast hole, so the high-risk lane has a high-reward exit. */
  {
    const sl = 6.6, sw = 3.1, st = 0.5;
    const pitch = -0.72;                       // leaning back against the deck
    const topY = under + 0.05;
    const g = mergeGeos([
      xf(chamferBox(sl, st, sw, 0.04, {}), {}),
      xf(uvBox(sl * 0.9, 0.06, 0.1), { pos: [0, st / 2, sw * 0.3] }),
    ]);
    const cx = -2.2, cz = B.holeZ0 - 2.0;
    xf(g, { euler: [pitch, 0.22, 0], pos: [cx, (C.floorY + topY) / 2 + 0.1, cz] });
    applyVertexColorAO(g, { ground: C.floorY, groundFade: 1.2, groundAmount: 0.4, min: 0.35 });
    sink.add('concrete_floor', g);
    // stepped climbable collider along the slab
    const n = 12;
    for (let i = 0; i < n; i++) {
      const t = (i + 0.5) / n;
      const y = C.floorY + (topY - C.floorY) * t;
      const z = cz + Math.cos(pitch) * sl * (t - 0.5);
      sink.colliderAt(cx, y - 0.35, z, sw, 0.7, (sl / n) * 1.25, 'concrete',
        { climbable: true, walkable: true });
    }
    // rebar and rubble where it punched into the floor
    sink.inst('slabrub', 'gravel', () => rubblePile(rng, 24, 2.0, 0.5), {
      pos: [cx, C.floorY, cz - Math.cos(pitch) * sl * 0.5], yaw: rng() * 6.28,
    });
  }

  /* ---------------- hanging severed cables through the hole: THE foreground
     occluder for the shot looking up at the bridge from the canal floor. */
  const hangs = [];
  for (let i = 0; i < 7; i++) {
    const from = V(rng.range(B.holeX0, B.holeX1), under - 0.1, rng.range(B.holeZ0, B.holeZ1));
    const len = rng.range(1.6, 4.4);
    const pts = [];
    const n = 10;
    const sa = rng() * 6.28, sw = rng.range(0.2, 0.9);
    for (let k = 0; k <= n; k++) {
      const t = k / n;
      pts.push(V(from.x + Math.cos(sa) * sw * t * t, from.y - len * t, from.z + Math.sin(sa) * sw * t * t));
    }
    hangs.push(tube(pts, rng.range(0.012, 0.024), 4, {}));
  }
  // and a drooping service bundle slung along the soffit
  hangs.push(tube(catenary(V(B.x0 + 0.4, under - 0.9, B.z0 + 1.2), V(B.x1 - 0.4, under - 0.9, B.z0 + 1.2), 0.55, 16), 0.05, 6, {}));
  hangs.push(tube(catenary(V(B.x0 + 0.4, under - 0.8, B.z1 - 1.2), V(B.x1 - 0.4, under - 0.8, B.z1 - 1.2), 0.42, 16), 0.035, 5, {}));
  sink.add('metal_rusted', mergeGeos(hangs));

  // graffiti-ish patch panels on the abutment: value + hue variation on the
  // biggest flat surface in the lane
  for (let i = 0; i < 6; i++) {
    const g = plane(rng.range(0.8, 2.4), rng.range(0.6, 1.6), {});
    xf(g, { euler: [0, 0, Math.PI / 2], pos: [B.x0 - 2.6 + 0.01, rng.range(0.5, under - 0.5), rng.range(B.z0, B.z1)] });
    sink.add(rng.chance(0.5) ? 'acc_teal' : 'acc_rustred', g);
  }

  sink.reverb([B.x0, C.floorY - 1, B.z0 - 2], [B.x1, under, B.z1 + 2], 'hall');
}

/* =============================================================== crosscuts */

export function buildCrosscuts(sink, rng) {
  const C = L.canal;

  /* ---- 1. culvert: canal floor -> tunnel east -> stair chamber -> yard */
  {
    const K = L.culvert;
    const cy = C.floorY;
    const zc = K.z;
    // bore through the retaining wall and on into the compound fill
    const m = new Mesher();
    const r = K.w / 2, spring = K.h - r;
    const prof = [];
    prof.push(new THREE.Vector2(-r, 0), new THREE.Vector2(-r, spring));
    for (let i = 1; i < 10; i++) {
      const a = Math.PI - (i / 10) * Math.PI;
      prof.push(new THREE.Vector2(Math.cos(a) * r, spring + Math.sin(a) * r));
    }
    prof.push(new THREE.Vector2(r, spring), new THREE.Vector2(r, 0));
    for (let i = 0; i < prof.length - 1; i++) {
      const p0 = prof[i], p1 = prof[i + 1];
      const nz = -(p1.y - p0.y), ny = p1.x - p0.x;
      const nl = Math.hypot(nz, ny) || 1;
      m.planarQuad(
        V(K.x0, cy + p0.y, zc + p0.x), V(K.x1, cy + p0.y, zc + p0.x),
        V(K.x1, cy + p1.y, zc + p1.x), V(K.x0, cy + p1.y, zc + p1.x),
        { normal: V(0, ny / nl, nz / nl) },
      );
    }
    m.planarQuad(V(K.x0, cy - 0.02, zc - r), V(K.x1, cy - 0.02, zc - r),
      V(K.x1, cy - 0.02, zc + r), V(K.x0, cy - 0.02, zc + r), { normal: V(0, 1, 0) });
    const g = m.geometry();
    g.computeVertexNormals();
    applyVertexColorAO(g, { ground: cy, groundFade: 1.2, groundAmount: 0.5, down: 0.45, min: 0.16 });
    sink.add('concrete_rough', g);
    const ar = arch(K.w, K.h, 0.5, 10, { thickness: 0.3 });
    xf(ar, { yaw: Math.PI / 2, pos: [K.x0 + 0.1, cy, zc] });
    sink.add('concrete_wall', ar);

    sink.collider([K.x0 - 0.4, cy - 1.2, zc - r], [K.stairX1, cy, zc + r], 'concrete');
    sink.collider([K.x0 - 0.4, cy, zc - r - 0.6], [K.stairX1, cy + K.h, zc - r], 'concrete');
    sink.collider([K.x0 - 0.4, cy, zc + r], [K.stairX1, cy + K.h, zc + r + 0.6], 'concrete');
    sink.collider([K.x0, cy + K.h, zc - r], [K.x1, cy + K.h + 0.5, zc + r], 'concrete', { noNav: true });

    // stair chamber up to the yard
    const rise = (L.yardY - cy) / 17;
    const st = stairs(17, rise, 0.30, K.w - 0.2, {});
    xf(st, { yaw: Math.PI / 2, pos: [K.x1 + 0.2, cy, zc] });
    sink.add('concrete_floor', st);
    for (let i = 0; i < 17; i++) {
      sink.collider([K.x1 + 0.2 + i * 0.30, cy - 0.5, zc - r + 0.1],
        [K.x1 + 0.5 + i * 0.30, cy + (i + 1) * rise, zc + r - 0.1], 'concrete', { walkable: true });
    }
    // chamber walls + a hatch surround at the top
    for (const sz of [-1, 1]) {
      const g2 = uvBox(K.stairX1 - K.x1 + 0.6, L.yardY - cy + 1.2, 0.5, {});
      xf(g2, { pos: [(K.x1 + K.stairX1) / 2 + 0.3, (cy + L.yardY) / 2, zc + sz * (r + 0.25)] });
      sink.add('concrete_wall', g2);
      sink.colliderAt((K.x1 + K.stairX1) / 2 + 0.3, (cy + L.yardY) / 2, zc + sz * (r + 0.25),
        K.stairX1 - K.x1 + 0.6, L.yardY - cy + 1.2, 0.5, 'concrete');
    }
    const rim = xf(parapet(K.w + 0.6, 0.5, 0.24, { stone: 0.9 }), { yaw: Math.PI / 2, pos: [K.stairX1 + 0.2, L.yardY, zc] });
    sink.add('concrete_rough', rim);
    for (const sz of [-1, 1]) {
      const p = xf(parapet(1.9, 0.5, 0.24, { stone: 0.9 }), { pos: [(K.x1 + K.stairX1) / 2 + 0.45, L.yardY, zc + sz * (r + 0.25)] });
      sink.add('concrete_rough', p);
      sink.colliderAt((K.x1 + K.stairX1) / 2 + 0.45, L.yardY + 0.25, zc + sz * (r + 0.25), 1.9, 0.5, 0.26, 'concrete');
    }
    sink.instParts('tunlamp', () => bulkheadLamp(rng), {
      euler: [0, 0, 0], pos: [K.x0 + 1.6, cy + K.h * 0.8, zc - r + 0.1],
    });
    sink.instParts('tunlamp', () => bulkheadLamp(rng), {
      euler: [0, Math.PI, 0], pos: [K.x0 + 4.4, cy + K.h * 0.8, zc + r - 0.1],
    });
    sink.reverb([K.x0 - 0.5, cy - 1, zc - r - 0.7], [K.stairX1, L.yardY, zc + r + 0.7], 'tunnel');
  }

  /* ---- 2. east stair: a flight cut into the retaining wall */
  {
    const S = L.eastStair;
    const st = stairs(S.steps, S.rise, S.run, S.x1 - S.x0 - 0.2, {});
    xf(st, { pos: [(S.x0 + S.x1) / 2, C.floorY, S.z0] });
    sink.add('concrete_floor', st);
    for (let i = 0; i < S.steps; i++) {
      sink.collider([S.x0 + 0.1, C.floorY - 0.5, S.z0 + i * S.run],
        [S.x1 - 0.1, C.floorY + (i + 1) * S.rise, S.z0 + (i + 1) * S.run], 'concrete', { walkable: true });
    }
    // the notch cheek walls
    for (const sz of [0, 1]) {
      const zz = S.z0 + sz * S.steps * S.run;
      const g = uvBox(S.x1 - S.x0, C.wallTop - C.floorY, 0.4, {});
      xf(g, { pos: [(S.x0 + S.x1) / 2, (C.floorY + C.wallTop) / 2, zz + (sz ? 0.2 : -0.2)] });
      sink.add('concrete_wall', g);
      sink.colliderAt((S.x0 + S.x1) / 2, (C.floorY + C.wallTop) / 2, zz + (sz ? 0.2 : -0.2),
        S.x1 - S.x0, C.wallTop - C.floorY, 0.4, 'concrete');
    }
    // handrail on the open side
    const rail = [];
    for (let i = 0; i <= S.steps; i += 4) {
      rail.push(xf(cylinder(0.024, 1.0, 6), { pos: [S.x0 + 0.12, C.floorY + i * S.rise + 0.5, S.z0 + i * S.run] }));
    }
    rail.push(pipe([
      V(S.x0 + 0.12, C.floorY + 1.0, S.z0), V(S.x0 + 0.12, C.floorY + S.steps * S.rise + 1.0, S.z0 + S.steps * S.run),
    ], 0.022, { radialSeg: 6 }));
    sink.add('metal_rusted', mergeGeos(rail));
  }

  /* ---- 3. east wall ladders */
  for (const z of L.eastLadders) {
    const h = C.wallTop - C.floorY + 0.35;
    const lad = ladder(h, 0.46, 0.30, { standoff: 0.13 });
    xf(lad, { yaw: -Math.PI / 2, pos: [C.wallX0 - 0.02, C.floorY, z] });
    sink.add('metal_rusted', lad);
    sink.collider([C.wallX0 - 0.24, C.floorY, z - 0.3], [C.wallX0, C.floorY + h, z + 0.3],
      'metal', { climbable: true, thin: true, noNav: true });
    sink.climbs.push({ x: C.wallX0 - 0.9, z, y0: C.floorY, y1: L.yardY });
  }

  /* ---- 4. the pipe crossing: a big service main bridging the trench low down */
  {
    const P = L.pipeCross;
    const path = catenary(V(C.kerbX0 - 1.2, P.y + 0.1, P.z), V(C.copeX1 - 1.0, P.y + 0.25, P.z), 0.35, 16);
    const main = tube(path, P.r, 12, { caps: true });
    applyVertexColorAO(main, { down: 0.4, min: 0.3 });
    sink.add('metal_rusted', main);
    // saddle supports on the banks and one pier in the channel
    for (const [x, y0] of [[C.kerbX0 - 1.0, 0], [C.copeX1 - 1.2, L.yardY]]) {
      const g = mergeGeos([
        xf(uvBox(0.7, P.y - y0 + 0.2, 0.7), { pos: [x, y0 + (P.y - y0) / 2, P.z] }),
        xf(cone(P.r + 0.1, P.r + 0.1, 0.24, 12, { openEnded: true, arc: Math.PI }), { pos: [x, P.y, P.z], euler: [Math.PI / 2, 0, 0] }),
      ]);
      sink.add('concrete_rough', g);
      sink.colliderAt(x, y0 + (P.y - y0) / 2, P.z, 0.7, P.y - y0 + 0.2, 0.7, 'concrete');
    }
    const pierH = P.y - 0.6 - C.floorY;
    sink.add('concrete_wall', xf(chamferBox(0.9, pierH, 0.9, 0.04, {}), { pos: [1.6, C.floorY + pierH / 2, P.z] }));
    sink.colliderAt(1.6, C.floorY + pierH / 2, P.z, 0.9, pierH, 0.9, 'concrete');
    // walk plates strapped to the top, plus a single handrail
    const plates = [];
    const rail = [];
    for (let i = 0; i < path.length - 1; i++) {
      const a = path[i], b = path[i + 1];
      const seg = (b.x - a.x);
      plates.push(xf(uvBox(seg * 1.05, 0.05, 0.9, { uOff: i * 0.6 }),
        { pos: [(a.x + b.x) / 2, (a.y + b.y) / 2 + P.r + 0.02, P.z] }));
      sink.collider([Math.min(a.x, b.x), (a.y + b.y) / 2 + P.r - 0.5, P.z - 0.45],
        [Math.max(a.x, b.x), (a.y + b.y) / 2 + P.r + 0.05, P.z + 0.45], 'metal', { walkable: true });
      if (i % 3 === 0) {
        rail.push(xf(cylinder(0.02, 1.0, 6), { pos: [a.x, a.y + P.r + 0.5, P.z + 0.44] }));
      }
    }
    rail.push(tube(catenary(V(C.kerbX0 - 1.2, P.y + P.r + 1.05, P.z + 0.44), V(C.copeX1 - 1.0, P.y + P.r + 1.2, P.z + 0.44), 0.3, 14), 0.02, 5, {}));
    sink.add('steel_grate', mergeGeos(plates));
    sink.add('metal_rusted', mergeGeos(rail));
    // step up from the kerb
    for (let i = 0; i < 3; i++) {
      sink.add('concrete_rough', xf(chamferBox(0.9, 0.2, 1.1, 0.02, {}),
        { pos: [C.kerbX0 - 2.0 + i * 0.45, 0.1 + i * 0.2, P.z] }));
      sink.colliderAt(C.kerbX0 - 2.0 + i * 0.45, 0.1 + i * 0.2, P.z, 0.9, 0.2 + i * 0.2, 1.1, 'concrete', { walkable: true });
    }
  }

  /* ---- 5. north footbridge: narrow steel deck, the safe crossing */
  {
    const F = L.footBridge;
    const x0 = C.kerbX0 - 0.8, x1 = C.copeX1 - 1.4;
    const beams = [];
    for (const sz of [-1, 1]) {
      beams.push(xf(uvBox(x1 - x0, 0.34, 0.12, {}), { pos: [(x0 + x1) / 2, F.y - 0.2, F.z + sz * F.w / 2] }));
    }
    for (let i = 0; i <= 10; i++) {
      const x = x0 + ((x1 - x0) * i) / 10;
      beams.push(xf(uvBox(0.1, 0.12, F.w), { pos: [x, F.y - 0.12, F.z] }));
    }
    const deck = plane(x1 - x0, F.w, { segments: 3 });
    xf(deck, { pos: [(x0 + x1) / 2, F.y, F.z] });
    uvShift(deck, (x0 + x1) / 2, F.z);
    sink.add('steel_grate', deck);
    sink.add('metal_painted', mergeGeos(beams));
    sink.collider([x0, F.y - 0.6, F.z - F.w / 2], [x1, F.y, F.z + F.w / 2], 'metal', { walkable: true });
    const rail = [];
    for (const sz of [-1, 1]) {
      for (let i = 0; i <= 8; i++) {
        const x = x0 + ((x1 - x0) * i) / 8;
        rail.push(xf(cylinder(0.024, 1.02, 6), { pos: [x, F.y + 0.51, F.z + sz * (F.w / 2 - 0.05)] }));
      }
      rail.push(pipe([V(x0, F.y + 1.02, F.z + sz * (F.w / 2 - 0.05)), V(x1, F.y + 1.02, F.z + sz * (F.w / 2 - 0.05))], 0.024, { radialSeg: 6 }));
      rail.push(pipe([V(x0, F.y + 0.52, F.z + sz * (F.w / 2 - 0.05)), V(x1, F.y + 0.52, F.z + sz * (F.w / 2 - 0.05))], 0.018, { radialSeg: 5 }));
      sink.collider([x0, F.y, F.z + sz * (F.w / 2 - 0.12)], [x1, F.y + 1.05, F.z + sz * (F.w / 2 + 0.02)], 'metal', { thin: true, noNav: true });
    }
    sink.add('metal_painted', mergeGeos(rail));
    // ramps up to it from both banks
    for (const [xa, xb, ya] of [[C.kerbX0 - 2.6, x0, L.streetY], [x1, C.copeX1 + 1.4, L.yardY]]) {
      const m = new Mesher();
      const y0 = xa < 0 ? ya : F.y, y1 = xa < 0 ? F.y : ya;
      m.planarQuad(V(xa, y0, F.z - F.w / 2), V(xa, y0, F.z + F.w / 2), V(xb, y1, F.z + F.w / 2), V(xb, y1, F.z - F.w / 2), {});
      const g = m.geometry();
      g.computeVertexNormals();
      sink.add('concrete_rough', g);
      for (const s of slopeSteps(xa, xb, y0, y1, 0.13)) {
        sink.collider([Math.min(s.a, s.b), s.y - 0.9, F.z - F.w / 2], [Math.max(s.a, s.b), s.y, F.z + F.w / 2], 'concrete', { walkable: true });
      }
    }
  }

  sink.reverb([C.apronX0 - 1, C.floorY - 1, C.z0], [C.copeX1, 1.5, C.z1], 'hall');
}

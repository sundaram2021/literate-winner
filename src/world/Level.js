// ---------------------------------------------------------------------------
// Level.js — AL-RAQIB CROSSING
//
// A sun-scorched Middle-Eastern border town at golden hour, ~110 x 90 m of
// playable space split into three north-south lanes by a concrete flood canal:
//
//   Lane A (west)    two-storey market street. Enterable interiors, collapsed
//                    awnings, stall frames, a burnt-out sedan on its side, and
//                    first-floor windows that look straight down the canal.
//   Lane B (centre)  the canal. Sunken channel, walkable west apron, 5 m
//                    retaining wall to the east, standing water, drainage
//                    tunnels at both ends, and a part-collapsed vehicle bridge
//                    overhead. High risk, high reward, and the map's hero frame.
//   Lane C (east)    the customs checkpoint. Raised gravel yard behind the canal
//                    wall: HESCO, jersey barriers, sandbag emplacements, a
//                    climbable container stack, a guard tower and floodmasts.
//
// Six cross-cuts at five different elevations tie the lanes into a loop:
//   bridge deck (+1.35), foot bridge (+0.62), pipe crossing (+0.55),
//   culvert tunnel (-4.6 -> +0.4), east stair + two wall ladders, and a rooftop
//   route across the market that drops onto the bridge approach.
//
// THIS FILE IS THE ORCHESTRATOR ONLY. The geometry lives in src/world/props/*
// and the helper library in src/world/geo.js.
//
// Merging strategy: every static surface is accumulated per material into a
// Sink, then merged with BufferGeometryUtils into ONE mesh per material; every
// prop repeated 8+ times becomes an InstancedMesh. See `stats` for the result.
// ---------------------------------------------------------------------------

import * as THREE from 'three';
import { Sink, mergeGeos, bakeAOFromBoxes, xf, uvBox } from './geo.js';
import { NavGrid } from './NavGrid.js';
import { L, ACCENTS } from './props/layout.js';
import { buildGround, buildPerimeter, buildBackdrop } from './props/build_terrain.js';
import { buildCanal, buildTunnels, buildBridge, buildCrosscuts } from './props/build_canal.js';
import { buildMarket } from './props/build_market.js';
import { buildCompound } from './props/build_compound.js';
import { buildCables, buildHeroProps, buildDebris, buildLights } from './props/build_dressing.js';

/**
 * Materials whose merged mesh gets collider-driven vertex AO baked in. Skipped
 * for the backdrop (too far to matter) and for tiny/alpha surfaces where the
 * darkening would read as dirt rather than as occlusion.
 */
const AO_BAKE = new Set([
  'concrete_wall', 'concrete_floor', 'concrete_rough', 'plaster_wall', 'brick',
  'asphalt', 'gravel', 'sand_ground', 'acc_ochre', 'acc_cool', 'wood_plank',
  'metal_painted', 'acc_teal', 'acc_azure', 'acc_rustred', 'acc_green',
]);

/**
 * Materials that must NOT cast shadows. `sand_ground` and `asphalt` are used
 * exclusively for ground plates here, and a flat plane casting into itself is
 * pure shadow acne for zero visual gain. `gravel` deliberately stays a caster —
 * it is also the HESCO gabion fill, and those are 1.2 m walls.
 */
const NO_CAST = new Set([
  'acc_water', 'emissive_warn', 'glass_dirty', 'sand_ground', 'asphalt',
]);

export class Level {
  constructor(ctx) {
    this.ctx = ctx;
    this.rng = ctx.rng;
    this.root = null;
    this.data = null;
    this._mats = new Map();
    this._owned = { geometries: [], materials: [], textures: [] };
    this.stats = {
      drawCalls: 0, triangles: 0, meshes: 0, instancedMeshes: 0,
      instances: 0, colliders: 0, coverPoints: 0, navMs: 0, buildMs: 0,
    };
  }

  // ------------------------------------------------------------------ mats
  /**
   * Every material used by level geometry is a CLONE of a MaterialLibrary
   * material with `vertexColors` enabled — the library's instances are shared and
   * must never be mutated, and the baked corner AO lives in vertex colours.
   *
   * Accent names (see layout.ACCENTS) additionally drop the albedo map and set a
   * flat sRGB tint, keeping the base surface's normal / roughness / metalness /
   * AO maps. That gives real painted objects: saturated colour with genuine
   * paint-chip roughness breakup and dent normals, which is what lets a
   * rust-red container and a faded-blue truck sit in an ochre map without
   * looking like flat-shaded primitives.
   */
  _mat(name) {
    const hit = this._mats.get(name);
    if (hit) return hit;
    const acc = ACCENTS[name];
    const base = acc ? acc[0] : name;
    const m = this.ctx.materials.clone(base);
    m.name = 'lvl_' + name;
    m.vertexColors = true;
    if (acc) {
      const [, hex, keepMap] = acc;
      if (!keepMap) m.map = null;
      m.color.setHex(hex, THREE.SRGBColorSpace);
    }
    if (name === 'acc_water') {
      // stagnant water: the only mirror in the map. Low roughness so it hands
      // back a strip of cool sky, which is what breaks the ochre monochrome.
      m.map = null;
      m.roughnessMap = null;
      m.metalnessMap = null;
      m.aoMap = null;
      m.roughness = 0.11;
      m.metalness = 0.02;
      m.envMapIntensity = 1.85;
      m.normalScale.set(0.42, 0.42);
      m.color.setHex(0x22423c, THREE.SRGBColorSpace);
    }
    if (name === 'acc_charred') {
      m.roughness = 1.0;
      m.envMapIntensity = 0.18;
    }
    m.needsUpdate = true;
    this._mats.set(name, m);
    this._owned.materials.push(m);
    return m;
  }

  // ----------------------------------------------------------------- build
  async build() {
    const t0 = now();
    const rng = this.rng;
    const root = new THREE.Group();
    root.name = 'AL_RAQIB_CROSSING';
    this.root = root;

    const sink = new Sink(this.ctx);
    const bg = new Sink(this.ctx);

    const step = async (label, fn) => {
      fn();
      if (this.ctx.debug?.enabled) this.ctx.debug.log('level:' + label);
      await yieldToLoop();
    };

    await step('ground', () => buildGround(sink, rng));
    await step('perimeter', () => buildPerimeter(sink, rng));
    await step('canal', () => buildCanal(sink, rng));
    await step('tunnels', () => buildTunnels(sink, rng));
    await step('bridge', () => buildBridge(sink, rng));
    await step('market', () => buildMarket(sink, rng));
    await step('compound', () => buildCompound(sink, rng));
    await step('crosscuts', () => buildCrosscuts(sink, rng));
    await step('cables', () => buildCables(sink, rng));
    await step('heroprops', () => buildHeroProps(sink, rng));
    await step('debris', () => buildDebris(sink, rng));
    await step('backdrop', () => buildBackdrop(bg, rng));

    const lightRig = buildLights(sink, rng);

    // ---------------------------------------------------------------- bounds
    const bounds = new THREE.Box3(
      new THREE.Vector3(L.world.x0, L.world.y0, L.world.z0),
      new THREE.Vector3(L.world.x1, L.world.y1, L.world.z1),
    );
    const navBounds = new THREE.Box3(
      new THREE.Vector3(L.play.x0, L.canal.chanY - 1.5, L.play.z0),
      new THREE.Vector3(L.play.x1, 22, L.play.z1),
    );

    // ------------------------------------------------------------- meshing
    await step('merge:world', () => this._emit(sink, root, { ao: true, shadows: true }));
    await step('merge:backdrop', () => this._emit(bg, root, { ao: false, shadows: false, backdrop: true }));

    // extras (light targets, the flicker driver)
    for (const e of sink.extras) root.add(e);
    root.add(this._flickerDriver(lightRig));

    // ----------------------------------------------------------------- nav
    const tn = now();
    const nav = new NavGrid(navBounds, sink.colliders, {
      cell: 0.6, stepMax: 0.52, agentHeight: 1.82, agentRadius: 0.34, maxSlopeDrop: 1.3,
    });
    nav.build();
    // ladders / mantles authored alongside the geometry
    for (const c of sink.climbs) nav.addClimb(c.x, c.z, c.y0, c.y1, 2.0);
    // rooftop route links: market roof to roof, and container stack to customs
    const roofLinks = [
      [L.eastRow.x0 + 5, L.east[0].z1 - 1, L.east[0].h, L.eastRow.x0 + 5, L.east[1].z0 + 1, L.east[1].h],
      [L.eastRow.x0 + 5, L.east[1].z1 - 1, L.east[1].h, L.eastRow.x0 + 5, L.east[2].z0 + 1, L.east[2].h],
      [L.stack.x0 + 9, L.stack.z0 + 1.2, L.yardY + 5.23, L.customs.x1 - 1.5, L.customs.z1 - 1.5, L.yardY + L.customs.h],
      [L.eastRow.x1 - 1.5, L.east[2].z1 - 1, L.east[2].h, L.bridge.rampWX1 - 2.0, L.bridge.z0 + 2, L.bridge.deckY],
    ];
    for (const [ax, az, ay, bx2, bz, by] of roofLinks) {
      const a = nav._nodeNear(ax, az, ay, 2.4, 1.5);
      const b = nav._nodeNear(bx2, bz, by, 2.6, 1.6);
      nav.addLink(a, b, 6.0);
    }
    this.stats.navMs = Math.round(now() - tn);
    this.stats.coverPoints = nav.coverPoints.length;
    await yieldToLoop();

    // -------------------------------------------------------------- spawns
    const spawns = this._spawns(nav);

    // --------------------------------------------------------- reverb zones
    const reverbZones = sink.reverbZones.slice();
    // catch-all outdoor zone last, so specific zones win when a test iterates
    reverbZones.push({
      box: new THREE.Box3(
        new THREE.Vector3(L.play.x0, -1, L.play.z0), new THREE.Vector3(L.canal.kerbX1, 12, L.play.z1),
      ),
      preset: 'outdoor',
    });

    this.stats.colliders = sink.colliders.length;
    this.stats.buildMs = Math.round(now() - t0);
    if (this.ctx.debug?.enabled) this.ctx.debug.log('level stats', this.stats, 'nav', nav.stats);

    // ------------------------------------------------------------------ out
    const sunDir = L.sunToSun.clone().multiplyScalar(-1).normalize();
    this.data = {
      root,
      colliders: sink.colliders,
      spawns,
      navMesh: nav,
      lights: sink.lights,
      reverbZones,
      bounds,
      sunDir,
      // extras (harmless to the contract, useful to the other systems)
      name: 'AL-RAQIB CROSSING',
      stats: this.stats,
      lanes: {
        market: new THREE.Box3(new THREE.Vector3(L.play.x0, -1, L.play.z0), new THREE.Vector3(L.canal.kerbX1, 12, L.play.z1)),
        canal: new THREE.Box3(new THREE.Vector3(L.canal.apronX0, L.canal.chanY, L.canal.z0), new THREE.Vector3(L.canal.copeX1, 3, L.canal.z1)),
        compound: new THREE.Box3(new THREE.Vector3(L.canal.copeX1, 0, L.yard.z0), new THREE.Vector3(L.yard.x1, 14, L.yard.z1)),
      },
    };
    return this.data;
  }

  /* ------------------------------------------------------------- meshing */

  /**
   * Merge one Sink into meshes. Static geometry becomes one mesh per material;
   * instanced props become one InstancedMesh per (prop, material) pair.
   */
  _emit(sink, root, opts) {
    const boxes = opts.ao
      ? sink.colliders
        .filter((c) => !c.yaw
          && (c.max.x - c.min.x) < 30 && (c.max.z - c.min.z) < 30
          && (c.max.y - c.min.y) < 30)
        .map((c) => ({ min: c.min, max: c.max }))
      : null;

    for (const [name, list] of sink.groups) {
      const geo = mergeGeos(list);
      const pos = geo.getAttribute('position');
      if (!pos || pos.count === 0) { geo.dispose(); continue; }
      if (boxes && AO_BAKE.has(name)) {
        bakeAOFromBoxes(geo, boxes, { radius: 1.45, amount: 1.0, min: 0.34, selfEps: 0.04 });
      }
      geo.computeBoundingSphere();
      geo.computeBoundingBox();
      const mesh = new THREE.Mesh(geo, this._mat(name));
      mesh.name = 'merged_' + name;
      mesh.castShadow = !!opts.shadows && !NO_CAST.has(name);
      mesh.receiveShadow = !!opts.shadows;
      mesh.matrixAutoUpdate = false;
      mesh.updateMatrix();
      root.add(mesh);
      this._owned.geometries.push(geo);
      this.stats.meshes++;
      this.stats.drawCalls++;
      this.stats.triangles += (geo.index ? geo.index.count : pos.count) / 3;
    }

    for (const [key, rec] of sink.instances) {
      const n = rec.mats.length;
      if (!n) { rec.geo.dispose(); continue; }
      const pos = rec.geo.getAttribute('position');
      if (!pos || pos.count === 0) { rec.geo.dispose(); continue; }
      rec.geo.computeBoundingSphere();
      rec.geo.computeBoundingBox();
      // Below 4 copies an InstancedMesh is not worth its overhead, but it is
      // still one draw call either way, so keep the code path uniform.
      const im = new THREE.InstancedMesh(rec.geo, this._mat(rec.mat), n);
      im.name = 'inst_' + key;
      for (let i = 0; i < n; i++) im.setMatrixAt(i, rec.mats[i]);
      if (rec.anyTint) {
        for (let i = 0; i < n; i++) {
          const t = rec.tints[i];
          im.setColorAt(i, t ? t : WHITE);
        }
        if (im.instanceColor) im.instanceColor.needsUpdate = true;
      }
      im.instanceMatrix.needsUpdate = true;
      im.castShadow = !!opts.shadows && !NO_CAST.has(rec.mat);
      im.receiveShadow = !!opts.shadows;
      im.frustumCulled = true;
      im.computeBoundingSphere?.();
      root.add(im);
      this._owned.geometries.push(rec.geo);
      this.stats.instancedMeshes++;
      this.stats.drawCalls++;
      this.stats.instances += n;
      this.stats.triangles += ((rec.geo.index ? rec.geo.index.count : pos.count) / 3) * n;
    }
  }

  /**
   * The flicker driver.
   *
   * Level has no update hook in the engine contract, so the animation is hung
   * off `onBeforeRender` of a real, already-paid-for mesh (a small junction box
   * on the floodmast) with frustum culling disabled so the callback always
   * fires. Costs one draw call and animates the map's only local shadow caster —
   * a failing sodium floodlight stuttering across HESCO and containers, which is
   * worth far more than it costs.
   */
  _flickerDriver(rig) {
    const g = uvBox(0.26, 0.34, 0.14);
    const fa = rig.flood.position;
    xf(g, { pos: [fa.x + 0.55, L.yardY + 0.9, fa.z + 0.55] });
    const mesh = new THREE.Mesh(g, this._mat('metal_brushed'));
    mesh.name = 'flicker_driver';
    mesh.frustumCulled = false;
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    this._owned.geometries.push(g);
    const base = rig.flood.intensity;
    const base2 = rig.flood2.intensity;
    let t = 0;
    let last = -1;
    mesh.onBeforeRender = () => {
      const now2 = (typeof performance !== 'undefined' ? performance.now() : Date.now()) * 0.001;
      if (last < 0) last = now2;
      t += Math.min(0.1, now2 - last);
      last = now2;
      // A dying gas-discharge lamp: mostly on, with fast irregular dropouts.
      // Deterministic in t, so the visual-regression harness still matches.
      const s = Math.sin(t * 9.1) * 0.5 + Math.sin(t * 23.7) * 0.3 + Math.sin(t * 61.3) * 0.2;
      const dip = s < -0.55 ? (s + 0.55) * 1.7 : 0;
      const warm = 0.86 + 0.14 * Math.sin(t * 3.1);
      const k = Math.max(0.12, warm + dip);
      rig.flood.intensity = base * k;
      rig.flood2.intensity = base2 * (0.5 + 0.5 * k);
    };
    this.stats.drawCalls++;
    this.stats.triangles += 12;
    return mesh;
  }

  /* -------------------------------------------------------------- spawns */

  /**
   * Player spawn is the most cinematic opening shot in the map:
   *
   * Standing on the canal's west kerb at Z = -28, looking almost due north up
   * the trench. Foreground: a leaning stall frame and a snapped power cable
   * crossing the frame. Mid-ground: the sunken channel with its strip of
   * reflected sky, the burnt sedan on the street to the left, the two bridge
   * piers. Background: the part-collapsed bridge with its shadow bars laid
   * across the canal floor, the guard tower and container stack to the right,
   * the minaret on the skyline, and the low sun dead ahead throwing god rays
   * straight down the lane.
   *
   * Yaw follows Player's convention: forward = (-sin yaw, 0, -cos yaw).
   */
  _spawns(nav) {
    const fwd = new THREE.Vector3(0.235, 0, 0.972).normalize();
    const yaw = Math.atan2(-fwd.x, -fwd.z);
    const player = {
      pos: new THREE.Vector3(L.canal.kerbX0 - 1.35, 0.06, -28.0),
      yaw,
    };

    // 16 enemy spawns, spread across all three lanes and four elevations.
    const raw = [
      // --- Lane A: market street + interiors + rooftops
      [-30.0, 0.05, 22.0, -2.9],
      [-16.5, 0.05, -35.5, 1.4],
      [-17.5, L.upperY + 0.05, -14.0, 1.9],
      [-16.0, L.upperY + 0.05, -37.0, 2.4],
      [-32.5, 0.05, -22.0, -2.6],
      [-17.0, L.east[2].h + 0.05, 2.0, 2.2],
      [-45.0, L.west[1].h + 0.05, -23.0, 1.8],
      // --- Lane B: canal floor, apron, tunnels, bridge deck
      [1.4, L.canal.floorY + 0.05, -36.0, -3.0],
      [2.6, L.canal.floorY + 0.05, 30.0, 3.0],
      [-4.2, -2.3, -6.0, -2.2],
      [-6.0, L.bridge.deckY + 0.05, 17.0, -1.6],
      [3.2, L.bridge.deckY + 0.05, 20.5, 1.7],
      // --- Lane C: compound at yard, container and tower elevations
      [10.5, L.yardY + 0.05, -24.5, -1.6],
      [20.0, L.yardY + 0.05, 8.5, -1.9],
      [L.stack.x0 + 4.0, L.yardY + 5.28, L.stack.z0 + 1.2, -1.7],
      [L.tower.x + 0.6, L.yardY + L.tower.h + 0.12, L.tower.z, -1.55],
      [22.5, L.yardY + L.customs.h + 0.06, -11.0, -1.75],
      [42.0, L.yardY + 0.05, -30.0, -2.4],
    ];
    const enemies = [];
    for (const [x, y, z, ey] of raw) {
      const p = new THREE.Vector3(x, y, z);
      // snap to the nav surface where one exists, so nobody spawns 20 cm inside
      // a slab or 20 cm above it
      const node = nav.sample(p);
      if (node >= 0) {
        const np = nav.nodePosition(node, new THREE.Vector3());
        if (Math.abs(np.y - y) < 1.2) p.y = np.y + 0.05;
      }
      enemies.push({ pos: p, yaw: ey });
    }
    return { player, enemies };
  }

  /* ------------------------------------------------------------- dispose */

  dispose() {
    if (this.root) {
      this.root.traverse((o) => {
        if (o.isInstancedMesh) o.dispose?.();
      });
      this.root.parent?.remove(this.root);
    }
    for (const g of this._owned.geometries) { try { g.dispose(); } catch (e) { /* ignore */ } }
    for (const m of this._owned.materials) { try { m.dispose(); } catch (e) { /* ignore */ } }
    this._owned.geometries.length = 0;
    this._owned.materials.length = 0;
    this._mats.clear();
    if (this.data?.navMesh) this.data.navMesh.dispose();
    this.root = null;
    this.data = null;
  }
}

const WHITE = new THREE.Color(1, 1, 1);

function now() {
  return (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
}
function yieldToLoop() {
  return new Promise((r) => setTimeout(r, 0));
}

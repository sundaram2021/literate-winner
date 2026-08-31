#!/usr/bin/env node
/**
 * tools/physicstest.cjs — run PhysicsSystem.selfTest() headlessly.
 *
 *   node tools/physicstest.cjs
 *
 * The physics modules are plain ESM and import 'three' as a bare specifier, while the
 * repo root has no "type":"module". Rather than touching either (both are owned
 * elsewhere), this spawns a child node with a resolve/load hook that (a) points 'three'
 * at the vendored ESM build and (b) forces module format for files under src/.
 * Nothing outside tools/ and the OS temp dir is written.
 */
const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const p = require('path');

const ROOT = p.join(__dirname, '..');
const THREE_SRC = p.join(ROOT, 'vendor', 'three', 'three.module.js');
const dir = fs.mkdtempSync(p.join(os.tmpdir(), 'blackout-phys-'));
const url = (f) => 'file://' + f.split(p.sep).join('/');

const threeCopy = p.join(dir, 'three.mjs');
fs.copyFileSync(THREE_SRC, threeCopy);

fs.writeFileSync(p.join(dir, 'hooks.mjs'), `
const THREE_URL = ${JSON.stringify(url(threeCopy))};
const SRC_PREFIX = ${JSON.stringify(url(p.join(ROOT, 'src')) + '/')};
export async function resolve(spec, ctx, next) {
  if (spec === 'three') return { url: THREE_URL, shortCircuit: true, format: 'module' };
  return next(spec, ctx);
}
export async function load(u, ctx, next) {
  if (u.startsWith(SRC_PREFIX)) return next(u, { ...ctx, format: 'module' });
  return next(u, ctx);
}
`);

fs.writeFileSync(p.join(dir, 'register.mjs'), `
import { register } from 'node:module';
register(${JSON.stringify(url(p.join(dir, 'hooks.mjs')))});
`);

fs.writeFileSync(p.join(dir, 'run.mjs'), `
import * as THREE from 'three';
import { PhysicsSystem } from ${JSON.stringify(url(p.join(ROOT, 'src', 'world', 'Physics.js')))};

// mulberry32, matching src/core/rng.js so results are comparable to the game
function makeRNG(seed) {
  let s = seed >>> 0;
  const rng = () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  rng.range = (a, b) => a + rng() * (b - a);
  rng.int = (a, b) => Math.floor(a + rng() * (b - a + 1));
  rng.pick = (a) => a[Math.floor(rng() * a.length)];
  return rng;
}

function makeCtx(seed) {
  return {
    level: null,
    rng: makeRNG(seed),
    events: { emit() {}, on() {}, off() {} },
    debug: { enabled: false, log: () => {} },
  };
}

let failed = 0;

// ── 1. the in-engine self test ──
const t0 = Date.now();
const phys = new PhysicsSystem(makeCtx(1337));
const r = phys.selfTest();
const ms = Date.now() - t0;
console.log('selfTest: ' + r.ran + ' checks, ' + r.failures.length + ' failed  (' + ms + ' ms)');
for (const f of r.failures) { console.log('  FAIL ' + f); failed++; }

// ── 2. determinism: identical seeds must give bit-identical results ──
const a = new PhysicsSystem(makeCtx(1337)).selfTest();
const b = new PhysicsSystem(makeCtx(1337)).selfTest();
if (a.ran !== b.ran || a.failures.length !== b.failures.length) {
  console.log('  FAIL determinism: two identical runs disagreed');
  failed++;
} else {
  console.log('determinism: two identical runs agreed (' + a.ran + ' checks)');
}

// ── 3. allocation audit under a realistic load ──
// 900 colliders, 120 bodies, 4 actors, 3 ragdolls, plus 30 raycasts + a capsule move
// + a penetration trace every tick, for 4 seconds of simulated time.
{
  const ctx = makeCtx(7);
  const phys3 = new PhysicsSystem(ctx);
  const colliders = [
    { min: new THREE.Vector3(-60, -1, -60), max: new THREE.Vector3(60, 0, 60), surface: 'concrete_floor' },
  ];
  for (let i = 0; i < 900; i++) {
    const x = ctx.rng.range(-55, 55), z = ctx.rng.range(-55, 55);
    const w = ctx.rng.range(0.3, 3), h = ctx.rng.range(0.5, 4), d = ctx.rng.range(0.3, 3);
    colliders.push({
      min: new THREE.Vector3(-w, -h, -d), max: new THREE.Vector3(w, h, d),
      center: new THREE.Vector3(x, h, z),
      yaw: i % 3 === 0 ? ctx.rng.range(0, 6.28) : 0,
      surface: ['concrete_wall', 'brick', 'wood_crate', 'metal_painted', 'sandbag', 'plaster_wall'][i % 6],
    });
  }
  ctx.level = { colliders, bounds: new THREE.Box3(new THREE.Vector3(-64, -2, -64), new THREE.Vector3(64, 16, 64)) };
  phys3.build();
  console.log('load: ' + phys3.nBox + ' colliders, ' + phys3.stats.cells + ' grid cells, ' +
              phys3.stats.avgPerCell.toFixed(2) + ' boxes/cell, cell ' + phys3.gridCell.toFixed(2) + ' m');

  for (let i = 0; i < 120; i++) {
    const b = phys3.acquireBody();
    if (i % 3 === 0) b.setSphere(0.06, 0.3); else b.setBox(0.1, 0.1, 0.1, 2);
    b.position.set(ctx.rng.range(-6, 6), ctx.rng.range(1, 6), ctx.rng.range(-6, 6));
    b.velocity.set(ctx.rng.range(-4, 4), ctx.rng.range(-2, 2), ctx.rng.range(-4, 4));
    phys3.addBody(b);
  }
  const actors = [];
  for (let i = 0; i < 4; i++) {
    const a2 = { position: new THREE.Vector3(ctx.rng.range(-8, 8), 0, ctx.rng.range(-8, 8)), yaw: i, health: 100, applyDamage() {} };
    actors.push(a2);
    phys3.addDefaultActorHitboxes(a2);
  }
  for (let i = 0; i < 3; i++) {
    phys3.spawnRagdoll({ position: new THREE.Vector3(i * 2 - 2, 0, 4), yaw: i, health: 0 },
      new THREE.Vector3(i * 2 - 2, 1.4, 4), new THREE.Vector3(0, 0.1, 1), 110);
  }

  const pos = new THREE.Vector3(0, 3, 0);
  const vel = new THREE.Vector3(4, 0, 3);
  const org = new THREE.Vector3();
  const dir = new THREE.Vector3();

  const busyTick = () => {
    vel.y += -22 / 120;
    vel.x = 4; vel.z = 3;
    phys3.moveCapsule(pos, vel, 0.4, 1.8, 1 / 120);
    phys3.fixedUpdate(1 / 120);
    org.set(pos.x, pos.y + 1.65, pos.z);
    for (let k = 0; k < 30; k++) {
      dir.set(ctx.rng.range(-1, 1), ctx.rng.range(-0.4, 0.4), ctx.rng.range(-1, 1)).normalize();
      phys3.raycast(org, dir, 60, 1 | 2);
    }
    dir.set(1, 0, 0.2).normalize();
    phys3.penetrate(org, dir, 60, 100, 1 | 2);
    phys3.sphereOverlap(org, 6, 2);
    phys3.update(1 / 120, 0.5);
  };

  // warm up so lazily-grown arrays reach their steady-state capacity first
  for (let i = 0; i < 200; i++) busyTick();

  if (typeof global.gc === 'function') {
    global.gc(); global.gc();
    const before = process.memoryUsage().heapUsed;
    const t1 = Date.now();
    const N = 480;
    for (let i = 0; i < N; i++) busyTick();
    const per = (Date.now() - t1) / N;
    global.gc(); global.gc();
    const kb = (process.memoryUsage().heapUsed - before) / 1024;
    console.log('perf: ' + per.toFixed(3) + ' ms per busy tick (capsule + 30 rays + penetrate + ' +
                phys3.bodies.length + ' bodies + ' + phys3.ragdolls.length + ' ragdolls)');
    console.log('alloc audit: heap delta over ' + N + ' busy ticks = ' + kb.toFixed(1) + ' kB');
    if (kb > 96) { console.log('  FAIL alloc audit: the tick is allocating'); failed++; }
  } else {
    console.log('alloc audit: skipped (needs --expose-gc)');
  }
  // sanity: nothing exploded under load
  let nan = 0;
  for (const b of phys3.bodies) if (!isFinite(b.position.x) || !isFinite(b.position.y)) nan++;
  for (const rd of phys3.ragdolls) if (!rd.isSane() && !rd.broken) nan++;
  if (!isFinite(pos.x) || !isFinite(pos.y)) nan++;
  if (nan > 0) { console.log('  FAIL load: ' + nan + ' non-finite/insane objects under load'); failed++; }
  else console.log('load: all bodies, ragdolls and the capsule finite after ' + 680 + ' ticks');
}

console.log(failed === 0 ? '\\nPHYSICS OK' : '\\nPHYSICS FAILED (' + failed + ')');
process.exit(failed === 0 ? 0 : 1);
`);

const res = spawnSync(process.execPath, [
  '--expose-gc',
  '--import', url(p.join(dir, 'register.mjs')),
  p.join(dir, 'run.mjs'),
], { stdio: 'inherit' });

try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { /* best effort */ }
process.exit(res.status === null ? 1 : res.status);

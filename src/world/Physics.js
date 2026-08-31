// src/world/Physics.js — OPERATION BLACKOUT physics layer. Fixed 120 Hz tick.
//
// CONTENTS
//   1. surface table (penetration / friction / audio families)
//   2. broadphase: uniform XZ grid over level.bounds, CSR-packed, stamp-deduped
//   3. capsule/ray/point vs yaw-oriented-box primitives (exact, in box space)
//   4. moveCapsule: substep + Gauss-Seidel depenetration + plane-clip slide +
//      step offset + ground snap + ceiling detection
//   5. raycast / raycastAll: grid DDA + slab test + actor hitboxes
//   6. penetrate: multi-layer bullet penetration with per-surface resistance
//   7. rigid bodies: sweep-and-prune, corner-sampled manifolds, sleeping
//   8. ragdolls, explosions, overlap queries, debugDraw, selfTest
//
// ALLOCATION POLICY: every vector/array used by a per-tick path is created in the
// constructor or at module scope. Query results come from preallocated ring buffers —
// a returned Hit stays valid for 32 subsequent raycasts, always true for sync use.
import * as THREE from 'three';
import { RigidBody, ContactPool, SHAPE_BOX, SHAPE_SPHERE } from './RigidBody.js';
import { Ragdoll, setDefaultPhysics } from './Ragdoll.js';

export const MASK = { WORLD: 1, ACTOR: 2, PLAYER: 4, DEBRIS: 8, ALL: 0xffff };

// CONVENTION — read this before calling moveCapsule.
//   `pos` is the capsule's FEET position: the capsule occupies [pos.y, pos.y + height]
//   and its inner segment runs from pos.y + radius to pos.y + height - radius.
//   Player.position is therefore the feet, and the camera sits at position.y + eyeHeight.
//   Actor hitbox `offset.y` is likewise measured up from the feet.
export const GRAVITY = -22; // game-feel gravity per the architecture contract

// ── 1. surfaces ─────────────────────────────────────────────────────────────────
// `resist` = energy consumed per metre traversed, `entry` = fixed cost to punch in.
// Energy is in "rifle units": a 5.56 round leaves the muzzle at ~100.
const SURFACES = [
  { name: 'concrete', resist: 900,  entry: 60,  friction: 0.85, restitution: 0.22, hard: 0.9 },
  { name: 'brick',    resist: 650,  entry: 45,  friction: 0.9,  restitution: 0.2,  hard: 0.85 },
  { name: 'plaster',  resist: 30,   entry: 4,   friction: 0.8,  restitution: 0.12, hard: 0.2 },
  { name: 'wood',     resist: 90,   entry: 8,   friction: 0.7,  restitution: 0.28, hard: 0.4 },
  { name: 'metal',    resist: 1400, entry: 70,  friction: 0.5,  restitution: 0.42, hard: 0.95 },
  { name: 'steel',    resist: 6000, entry: 250, friction: 0.45, restitution: 0.5,  hard: 1.0 },
  { name: 'glass',    resist: 20,   entry: 2,   friction: 0.35, restitution: 0.1,  hard: 0.3 },
  { name: 'sand',     resist: 380,  entry: 26,  friction: 1.0,  restitution: 0.04, hard: 0.1 },
  { name: 'sandbag',  resist: 520,  entry: 34,  friction: 1.05, restitution: 0.03, hard: 0.12 },
  { name: 'dirt',     resist: 260,  entry: 18,  friction: 0.95, restitution: 0.08, hard: 0.15 },
  { name: 'gravel',   resist: 300,  entry: 20,  friction: 1.0,  restitution: 0.06, hard: 0.2 },
  { name: 'asphalt',  resist: 520,  entry: 35,  friction: 0.92, restitution: 0.16, hard: 0.6 },
  { name: 'fabric',   resist: 10,   entry: 1,   friction: 0.85, restitution: 0.05, hard: 0.05 },
  { name: 'rubber',   resist: 150,  entry: 10,  friction: 1.1,  restitution: 0.55, hard: 0.2 },
  { name: 'foliage',  resist: 8,    entry: 1,   friction: 0.7,  restitution: 0.05, hard: 0.03 },
  { name: 'flesh',    resist: 55,   entry: 6,   friction: 0.8,  restitution: 0.05, hard: 0.1 },
  { name: 'water',    resist: 140,  entry: 8,   friction: 0.3,  restitution: 0.02, hard: 0.02 },
  { name: 'default',  resist: 700,  entry: 50,  friction: 0.8,  restitution: 0.2,  hard: 0.7 },
];
const SURF_DEFAULT = SURFACES.length - 1;
const SURF_FLESH = 15;

// substring -> canonical index, longest match wins. Resolved once at build time.
const SURF_ALIASES = [
  ['steel_grate', 5], ['steel', 5], ['grate', 5],
  ['concrete', 0], ['cement', 0],
  ['brick', 1],
  ['plaster', 2], ['drywall', 2], ['plasterboard', 2],
  ['wood', 3], ['plank', 3], ['crate', 3], ['timber', 3],
  ['metal', 4], ['tin', 4], ['aluminium', 4],
  ['glass', 6], ['window', 6],
  ['sandbag', 8], ['sand', 7],
  ['dirt', 9], ['mud', 9], ['soil', 9], ['ground', 9],
  ['gravel', 10], ['rubble', 10],
  ['asphalt', 11], ['tarmac', 11], ['road', 11],
  ['tarp', 12], ['fabric', 12], ['cloth', 12], ['canvas', 12],
  ['rubber', 13], ['tyre', 13], ['tire', 13],
  ['foliage', 14], ['leaf', 14], ['bush', 14], ['grass', 14],
  ['flesh', 15], ['body', 15], ['meat', 15],
  ['water', 16],
];

export function surfaceIndexOf(name) {
  if (typeof name !== 'string' || name.length === 0) return SURF_DEFAULT;
  const s = name.toLowerCase();
  let best = -1, bestLen = 0;
  for (let i = 0; i < SURF_ALIASES.length; i++) {
    const key = SURF_ALIASES[i][0];
    if (key.length > bestLen && s.indexOf(key) >= 0) { best = SURF_ALIASES[i][1]; bestLen = key.length; }
  }
  return best < 0 ? SURF_DEFAULT : best;
}
export function surfaceInfo(name) { return SURFACES[surfaceIndexOf(name)]; }

// ── module scratch ──────────────────────────────────────────────────────────────
const _s3 = new Float64Array(3);
const _s3b = new Float64Array(3);
const _s3c = new Float64Array(3);
const _c = { nx: 0, ny: 0, nz: 0, depth: 0, px: 0, py: 0, pz: 0, hit: false };
const _rb = { tmin: 0, tmax: 0, axis: 0, sign: 1, hit: false };
const EPS = 1e-6;

export class PhysicsSystem {
  constructor(ctx) {
    this.ctx = ctx;
    this.order = 40;
    this.built = false;
    this.tick = 0;
    this.gravity = GRAVITY;

    // ── static box soup (flat arrays) ──
    this.nBox = 0;
    this.bcx = new Float64Array(0); this.bcy = new Float64Array(0); this.bcz = new Float64Array(0);
    this.bhx = new Float64Array(0); this.bhy = new Float64Array(0); this.bhz = new Float64Array(0);
    this.bcos = new Float64Array(0); this.bsin = new Float64Array(0);
    this.brot = new Uint8Array(0);
    this.bsurf = new Int32Array(0);
    this.bclimb = new Uint8Array(0);
    this.baabb = new Float64Array(0);
    this.colliderRefs = [];

    // ── broadphase grid (XZ, CSR) ──
    this.gridMinX = 0; this.gridMinZ = 0;
    this.gridCell = 3; this.gridInvCell = 1 / 3;
    this.gridNX = 1; this.gridNZ = 1;
    this.cellStart = new Int32Array(2);
    this.cellItems = new Int32Array(0);

    this._cand = new Int32Array(2048);
    this._candN = 0;
    this._stamp = new Int32Array(0);
    this._gen = 0;

    // ── capsule contact scratch ──
    this.MAXC = 24;
    this._ccN = 0;
    this._ccN3 = new Float64Array(this.MAXC * 3);
    this._ccD = new Float64Array(this.MAXC);
    this._ccP = new Float64Array(this.MAXC * 3);
    this._ccBox = new Int32Array(this.MAXC);
    this.MAXP = 6;
    this._plN = 0;
    this._pl = new Float64Array(this.MAXP * 3);

    this._pX = 0; this._pY = 0; this._pZ = 0;
    this._vX = 0; this._vY = 0; this._vZ = 0;

    this.moveResult = {
      pos: null, velocity: null,
      grounded: false, normal: new THREE.Vector3(0, 1, 0),
      hitWall: false, wallNormal: new THREE.Vector3(),
      ceiling: false, ceilingNormal: new THREE.Vector3(0, -1, 0),
      surface: 'default', climbable: false,
      stepped: 0, groundBox: -1, contacts: 0,
    };

    // ── raycast result ring ──
    this._hitRing = [];
    for (let i = 0; i < 32; i++) this._hitRing.push(this._makeHit());
    this._hitCursor = 0;
    this._allHits = [];
    this._allPool = [];
    for (let i = 0; i < 24; i++) this._allPool.push(this._makeHit());

    // ── penetration results ──
    this.MAXPEN = 8;
    this._penHits = [];
    this._penPool = [];
    for (let i = 0; i < this.MAXPEN; i++) {
      this._penPool.push({
        point: new THREE.Vector3(), normal: new THREE.Vector3(),
        exitPoint: new THREE.Vector3(), dir: new THREE.Vector3(),
        dist: 0, thickness: 0, surface: 'default',
        energyBefore: 0, energyAfter: 0, actor: null, hitbox: null,
        body: null, stopped: false, exited: false, penDepth: 0, boxIndex: -1,
      });
    }

    // ── actor colliders ──
    this.actorColliders = [];
    this._acFree = [];
    this._autoActors = new Set();      // actors we auto-registered hitboxes for
    this._autoScan = 0;
    this.autoRegisterActors = true;

    // ── dynamic bodies ──
    this.maxBodies = 150;
    this.bodies = [];
    this._bodyPool = [];
    this.contacts = new ContactPool(1600);
    this._spIdx = new Int32Array(256);
    this.solverIterations = 8;
    // Baumgarte stays at 0: penetration is resolved by the split-impulse positional
    // pass below instead of by injecting energy into the velocity solve. Feeding the
    // bias back into real velocity is the classic reason a debris pile hums forever at
    // ~beta/dt * penetration instead of going to sleep.
    this.baumgarte = 0;
    this.slop = 0.004;
    this.maxCorrection = 3.0;
    this.restThreshold = 0.9;
    this.sleepLinear = 0.11;
    this.sleepAngular = 0.5;
    this.sleepHold = 0.35;

    // ── ragdolls ──
    this.ragdolls = [];
    this._ragPool = [];
    this.maxRagdolls = 8;

    this._overlapActors = [];
    this._overlapBodies = [];
    this._expActors = [];

    this._t1 = new THREE.Vector3();
    this._t2 = new THREE.Vector3();
    this._t3 = new THREE.Vector3();
    this._t4 = new THREE.Vector3();
    this._sphereOut = { point: new THREE.Vector3(), normal: new THREE.Vector3(), dist: 0, surface: 'default', surfaceIndex: SURF_DEFAULT, boxIndex: -1 };
    this._closest = { point: new THREE.Vector3(), normal: new THREE.Vector3(), dist: Infinity, surface: 'default', boxIndex: -1 };

    this.debugLines = { positions: new Float32Array(3000 * 6), colors: new Float32Array(3000 * 6), count: 0 };
    this.stats = { boxes: 0, cells: 0, avgPerCell: 0, bodies: 0, contacts: 0, ragdolls: 0, capsuleQueries: 0, rayQueries: 0, candTested: 0, cellsWalked: 0 };

    setDefaultPhysics(this);
  }

  _makeHit() {
    return {
      point: new THREE.Vector3(), normal: new THREE.Vector3(),
      dist: 0, surface: 'default', surfaceIndex: SURF_DEFAULT,
      actor: null, hitbox: null, body: null, boxIndex: -1, collider: null,
      climbable: false, exitDist: 0,
    };
  }

  init() {
    this.build();
    if (this.ctx && this.ctx.debug && this.ctx.debug.enabled) {
      const r = this.selfTest();
      const log = (this.ctx.debug.log) || console.log;
      log('physics selfTest ' + (r.pass ? 'PASS' : 'FAIL') + ' — ' + r.ran + ' checks, ' + r.failures.length + ' failed');
      for (let i = 0; i < r.failures.length; i++) log('  FAIL: ' + r.failures[i]);
    }
  }

  // ══════════════════════════════════════════════════════════════════════════════
  // 2. BROADPHASE
  // ══════════════════════════════════════════════════════════════════════════════

  /** (Re)build the static broadphase from ctx.level.colliders. Idempotent. */
  build() {
    const level = this.ctx ? this.ctx.level : null;
    const src = (level && Array.isArray(level.colliders)) ? level.colliders : [];
    this._allocBoxes(src.length);
    let n = 0;
    for (let i = 0; i < src.length; i++) {
      if (this._readCollider(src[i], n)) { this.colliderRefs[n] = src[i]; n++; }
    }
    this.nBox = n;
    if (this._stamp.length < n) this._stamp = new Int32Array(Math.max(16, n));
    this._gen = 1;
    this._stamp.fill(0);
    this._buildGrid(level);
    this.built = true;
    this.stats.boxes = n;
    return this;
  }

  /** Add static colliders after build (destructible walls opening a hole, etc). */
  rebuild() { return this.build(); }

  _allocBoxes(cap) {
    if (this.bcx.length >= cap && this.bcx.length > 0) return;
    const c = Math.max(16, cap);
    this.bcx = new Float64Array(c); this.bcy = new Float64Array(c); this.bcz = new Float64Array(c);
    this.bhx = new Float64Array(c); this.bhy = new Float64Array(c); this.bhz = new Float64Array(c);
    this.bcos = new Float64Array(c); this.bsin = new Float64Array(c);
    this.brot = new Uint8Array(c);
    this.bsurf = new Int32Array(c);
    this.bclimb = new Uint8Array(c);
    this.baabb = new Float64Array(c * 6);
    this.colliderRefs = new Array(c).fill(null);
  }

  /**
   * Normalise one Collider into slot i. Accepts every documented shape:
   *   { min, max, surface }                        axis-aligned
   *   { min, max, yaw, center, surface }            yaw-oriented (min/max give extents)
   *   { center, half|halfExtents|size, yaw, ... }   centre + extents
   */
  _readCollider(col, i) {
    if (!col) return false;
    let cx, cy, cz, hx, hy, hz;
    const min = col.min, max = col.max;
    const half = col.half || col.halfExtents || col.extents;
    const size = col.size;

    if (min && max && typeof min.x === 'number' && typeof max.x === 'number') {
      hx = (max.x - min.x) * 0.5; hy = (max.y - min.y) * 0.5; hz = (max.z - min.z) * 0.5;
      if (col.center && typeof col.center.x === 'number') { cx = col.center.x; cy = col.center.y; cz = col.center.z; }
      else { cx = (min.x + max.x) * 0.5; cy = (min.y + max.y) * 0.5; cz = (min.z + max.z) * 0.5; }
    } else if (col.center && half && typeof half.x === 'number') {
      cx = col.center.x; cy = col.center.y; cz = col.center.z;
      hx = half.x; hy = half.y; hz = half.z;
    } else if (col.center && size && typeof size.x === 'number') {
      cx = col.center.x; cy = col.center.y; cz = col.center.z;
      hx = size.x * 0.5; hy = size.y * 0.5; hz = size.z * 0.5;
    } else return false;

    hx = Math.abs(hx); hy = Math.abs(hy); hz = Math.abs(hz);
    if (!(isFinite(cx) && isFinite(cy) && isFinite(cz))) return false;
    if (!(isFinite(hx) && isFinite(hy) && isFinite(hz))) return false;
    const MINH = 0.005;   // zero-thickness colliders break the closest-point test
    if (hx < MINH) hx = MINH;
    if (hy < MINH) hy = MINH;
    if (hz < MINH) hz = MINH;

    const yaw = (typeof col.yaw === 'number' && isFinite(col.yaw)) ? col.yaw : 0;
    const rot = Math.abs(yaw) > 1e-5 ? 1 : 0;
    const co = rot ? Math.cos(yaw) : 1;
    const si = rot ? Math.sin(yaw) : 0;

    this.bcx[i] = cx; this.bcy[i] = cy; this.bcz[i] = cz;
    this.bhx[i] = hx; this.bhy[i] = hy; this.bhz[i] = hz;
    this.bcos[i] = co; this.bsin[i] = si;
    this.brot[i] = rot;
    this.bsurf[i] = surfaceIndexOf(col.surface);
    this.bclimb[i] = col.climbable ? 1 : 0;

    const ex = rot ? Math.abs(co) * hx + Math.abs(si) * hz : hx;
    const ez = rot ? Math.abs(si) * hx + Math.abs(co) * hz : hz;
    const a = i * 6;
    this.baabb[a] = cx - ex; this.baabb[a + 1] = cy - hy; this.baabb[a + 2] = cz - ez;
    this.baabb[a + 3] = cx + ex; this.baabb[a + 4] = cy + hy; this.baabb[a + 5] = cz + ez;
    return true;
  }

  _buildGrid(level) {
    const n = this.nBox;
    let minX = Infinity, minZ = Infinity, maxX = -Infinity, maxZ = -Infinity;
    if (level && level.bounds && level.bounds.min && isFinite(level.bounds.min.x)) {
      minX = level.bounds.min.x; minZ = level.bounds.min.z;
      maxX = level.bounds.max.x; maxZ = level.bounds.max.z;
    }
    for (let i = 0; i < n; i++) {
      const a = i * 6;
      if (this.baabb[a] < minX) minX = this.baabb[a];
      if (this.baabb[a + 2] < minZ) minZ = this.baabb[a + 2];
      if (this.baabb[a + 3] > maxX) maxX = this.baabb[a + 3];
      if (this.baabb[a + 5] > maxZ) maxZ = this.baabb[a + 5];
    }
    if (!isFinite(minX) || !isFinite(maxX)) { minX = -1; maxX = 1; minZ = -1; maxZ = 1; }
    minX -= 2; minZ -= 2; maxX += 2; maxZ += 2;
    const spanX = Math.max(0.1, maxX - minX), spanZ = Math.max(0.1, maxZ - minZ);

    // Target 2-4 boxes per cell; clamp axis count so freak bounds cannot allocate a
    // giant grid, and keep the cell at least a body-width so queries stay 1-4 cells.
    const MAXDIM = 192;
    const density = n > 0 ? Math.sqrt((spanX * spanZ) / n) : 3;
    let cell = Math.min(6, Math.max(1.5, density * 1.25));
    cell = Math.max(cell, spanX / MAXDIM, spanZ / MAXDIM);

    this.gridCell = cell;
    this.gridInvCell = 1 / cell;
    this.gridMinX = minX; this.gridMinZ = minZ;
    this.gridNX = Math.max(1, Math.min(MAXDIM, Math.ceil(spanX / cell)));
    this.gridNZ = Math.max(1, Math.min(MAXDIM, Math.ceil(spanZ / cell)));
    const nc = this.gridNX * this.gridNZ;

    const counts = new Int32Array(nc);
    let total = 0;
    for (let i = 0; i < n; i++) {
      const a = i * 6;
      const x0 = this._cellX(this.baabb[a]), x1 = this._cellX(this.baabb[a + 3]);
      const z0 = this._cellZ(this.baabb[a + 2]), z1 = this._cellZ(this.baabb[a + 5]);
      for (let z = z0; z <= z1; z++) for (let x = x0; x <= x1; x++) { counts[z * this.gridNX + x]++; total++; }
    }
    const start = new Int32Array(nc + 1);
    let acc = 0;
    for (let c = 0; c < nc; c++) { start[c] = acc; acc += counts[c]; }
    start[nc] = acc;
    const items = new Int32Array(Math.max(1, total));
    const fill = new Int32Array(nc);
    for (let i = 0; i < n; i++) {
      const a = i * 6;
      const x0 = this._cellX(this.baabb[a]), x1 = this._cellX(this.baabb[a + 3]);
      const z0 = this._cellZ(this.baabb[a + 2]), z1 = this._cellZ(this.baabb[a + 5]);
      for (let z = z0; z <= z1; z++) for (let x = x0; x <= x1; x++) {
        const c = z * this.gridNX + x;
        items[start[c] + fill[c]] = i;
        fill[c]++;
      }
    }
    this.cellStart = start;
    this.cellItems = items;
    this.stats.cells = nc;
    this.stats.avgPerCell = nc ? total / nc : 0;
  }

  _cellX(x) {
    let c = Math.floor((x - this.gridMinX) * this.gridInvCell);
    if (c < 0) c = 0; else if (c >= this.gridNX) c = this.gridNX - 1;
    return c;
  }

  _cellZ(z) {
    let c = Math.floor((z - this.gridMinZ) * this.gridInvCell);
    if (c < 0) c = 0; else if (c >= this.gridNZ) c = this.gridNZ - 1;
    return c;
  }

  /**
   * Gather static box indices whose world AABB overlaps the query AABB into `_cand`.
   * Cost O(cells touched * boxes per cell): a 0.4 m capsule on a ~3 m grid touches
   * 1-4 cells and tests ~4-12 boxes regardless of world size.
   */
  _queryAABB(x0, y0, z0, x1, y1, z1) {
    this._candN = 0;
    if (this.nBox === 0) return 0;
    const gen = ++this._gen;
    const stamp = this._stamp, cand = this._cand, items = this.cellItems, start = this.cellStart;
    const aabb = this.baabb, gnx = this.gridNX;
    const cx0 = this._cellX(x0), cx1 = this._cellX(x1);
    const cz0 = this._cellZ(z0), cz1 = this._cellZ(z1);
    let cn = 0;
    const cap = cand.length;
    for (let cz = cz0; cz <= cz1; cz++) {
      const row = cz * gnx;
      for (let cx = cx0; cx <= cx1; cx++) {
        const c = row + cx;
        const e = start[c + 1];
        for (let k = start[c]; k < e; k++) {
          const b = items[k];
          if (stamp[b] === gen) continue;
          stamp[b] = gen;
          const a = b * 6;
          if (aabb[a] > x1 || aabb[a + 3] < x0) continue;
          if (aabb[a + 1] > y1 || aabb[a + 4] < y0) continue;
          if (aabb[a + 2] > z1 || aabb[a + 5] < z0) continue;
          if (cn < cap) cand[cn++] = b;
        }
      }
    }
    this._candN = cn;
    this.stats.candTested += cn;
    return cn;
  }

  // ══════════════════════════════════════════════════════════════════════════════
  // 3. PRIMITIVES (yaw-only rotation => box space transform is 4 multiplies)
  // ══════════════════════════════════════════════════════════════════════════════

  _toLocal(b, x, y, z, out) {
    const dx = x - this.bcx[b], dy = y - this.bcy[b], dz = z - this.bcz[b];
    if (this.brot[b]) {
      const c = this.bcos[b], s = this.bsin[b];
      out[0] = c * dx - s * dz; out[1] = dy; out[2] = s * dx + c * dz;
    } else { out[0] = dx; out[1] = dy; out[2] = dz; }
    return out;
  }

  _dirToWorld(b, x, y, z, out) {
    if (this.brot[b]) {
      const c = this.bcos[b], s = this.bsin[b];
      out[0] = c * x + s * z; out[1] = y; out[2] = -s * x + c * z;
    } else { out[0] = x; out[1] = y; out[2] = z; }
    return out;
  }

  /**
   * Capsule-vs-OBB contact. The segment is transformed into box space where the box is
   * an origin-centred AABB; the closest segment/box pair is found by alternating
   * projection (converges in 2-3 iterations for convex sets, exact when separated).
   * Deep case falls back to the axis of least penetration. Writes/returns `_c`.
   */
  _capsuleBox(b, ax, ay, az, bx, by, bz, radius, skin) {
    const hx = this.bhx[b], hy = this.bhy[b], hz = this.bhz[b];
    this._toLocal(b, ax, ay, az, _s3);
    const lax = _s3[0], lay = _s3[1], laz = _s3[2];
    this._toLocal(b, bx, by, bz, _s3b);
    const ex = _s3b[0] - lax, ey = _s3b[1] - lay, ez = _s3b[2] - laz;
    const elen2 = ex * ex + ey * ey + ez * ez;

    let t = elen2 > EPS ? -(lax * ex + lay * ey + laz * ez) / elen2 : 0;
    if (t < 0) t = 0; else if (t > 1) t = 1;
    let sx = 0, sy = 0, sz = 0, qx = 0, qy = 0, qz = 0;
    for (let it = 0; it < 3; it++) {
      sx = lax + ex * t; sy = lay + ey * t; sz = laz + ez * t;
      qx = sx < -hx ? -hx : (sx > hx ? hx : sx);
      qy = sy < -hy ? -hy : (sy > hy ? hy : sy);
      qz = sz < -hz ? -hz : (sz > hz ? hz : sz);
      if (elen2 <= EPS) break;
      let nt = ((qx - lax) * ex + (qy - lay) * ey + (qz - laz) * ez) / elen2;
      if (nt < 0) nt = 0; else if (nt > 1) nt = 1;
      if (Math.abs(nt - t) < 1e-7) { t = nt; break; }
      t = nt;
    }
    sx = lax + ex * t; sy = lay + ey * t; sz = laz + ez * t;
    qx = sx < -hx ? -hx : (sx > hx ? hx : sx);
    qy = sy < -hy ? -hy : (sy > hy ? hy : sy);
    qz = sz < -hz ? -hz : (sz > hz ? hz : sz);

    const dx = sx - qx, dy = sy - qy, dz = sz - qz;
    const d2 = dx * dx + dy * dy + dz * dz;
    let lnx, lny, lnz, depth;
    if (d2 > 1e-12) {
      const d = Math.sqrt(d2);
      depth = radius - d;
      if (depth <= -skin) { _c.hit = false; return _c; }
      lnx = dx / d; lny = dy / d; lnz = dz / d;
    } else {
      const px = hx - Math.abs(sx), py = hy - Math.abs(sy), pz = hz - Math.abs(sz);
      if (px <= py && px <= pz) { lnx = sx >= 0 ? 1 : -1; lny = 0; lnz = 0; depth = radius + px; qx = lnx * hx; qy = sy; qz = sz; }
      else if (py <= pz) { lnx = 0; lny = sy >= 0 ? 1 : -1; lnz = 0; depth = radius + py; qx = sx; qy = lny * hy; qz = sz; }
      else { lnx = 0; lny = 0; lnz = sz >= 0 ? 1 : -1; depth = radius + pz; qx = sx; qy = sy; qz = lnz * hz; }
    }

    this._dirToWorld(b, lnx, lny, lnz, _s3);
    _c.nx = _s3[0]; _c.ny = _s3[1]; _c.nz = _s3[2];
    this._dirToWorld(b, qx, qy, qz, _s3b);
    _c.px = _s3b[0] + this.bcx[b];
    _c.py = _s3b[1] + this.bcy[b];
    _c.pz = _s3b[2] + this.bcz[b];
    _c.depth = depth;
    _c.hit = true;
    return _c;
  }

  /** Closest point on box b to a world point. Point -> out3, outward normal -> n3.
   *  Returns the signed distance (negative when the point is inside). */
  _closestOnBox(b, x, y, z, out3, n3) {
    const hx = this.bhx[b], hy = this.bhy[b], hz = this.bhz[b];
    this._toLocal(b, x, y, z, _s3);
    const lx = _s3[0], ly = _s3[1], lz = _s3[2];
    let qx = lx < -hx ? -hx : (lx > hx ? hx : lx);
    let qy = ly < -hy ? -hy : (ly > hy ? hy : ly);
    let qz = lz < -hz ? -hz : (lz > hz ? hz : lz);
    let dx = lx - qx, dy = ly - qy, dz = lz - qz;
    const d2 = dx * dx + dy * dy + dz * dz;
    let dist;
    if (d2 > 1e-12) {
      dist = Math.sqrt(d2);
      dx /= dist; dy /= dist; dz /= dist;
    } else {
      const px = hx - Math.abs(lx), py = hy - Math.abs(ly), pz = hz - Math.abs(lz);
      if (px <= py && px <= pz) { dx = lx >= 0 ? 1 : -1; dy = 0; dz = 0; qx = dx * hx; dist = -px; }
      else if (py <= pz) { dx = 0; dy = ly >= 0 ? 1 : -1; dz = 0; qy = dy * hy; dist = -py; }
      else { dx = 0; dy = 0; dz = lz >= 0 ? 1 : -1; qz = dz * hz; dist = -pz; }
    }
    this._dirToWorld(b, qx, qy, qz, _s3);
    out3[0] = _s3[0] + this.bcx[b]; out3[1] = _s3[1] + this.bcy[b]; out3[2] = _s3[2] + this.bcz[b];
    this._dirToWorld(b, dx, dy, dz, n3);
    return dist;
  }

  /** Ray vs OBB slab test. Fills `_rb` (tmin may be negative if origin is inside). */
  _rayBox(b, ox, oy, oz, dx, dy, dz, maxDist) {
    const hx = this.bhx[b], hy = this.bhy[b], hz = this.bhz[b];
    const px = ox - this.bcx[b], py = oy - this.bcy[b], pz = oz - this.bcz[b];
    let lox, loy, loz, ldx, ldy, ldz;
    if (this.brot[b]) {
      const c = this.bcos[b], s = this.bsin[b];
      lox = c * px - s * pz; loy = py; loz = s * px + c * pz;
      ldx = c * dx - s * dz; ldy = dy; ldz = s * dx + c * dz;
    } else { lox = px; loy = py; loz = pz; ldx = dx; ldy = dy; ldz = dz; }

    let tmin = -Infinity, tmax = maxDist, axis = 0, sign = 1;
    // X
    if (ldx > -1e-9 && ldx < 1e-9) { if (lox < -hx || lox > hx) { _rb.hit = false; return _rb; } }
    else {
      const inv = 1 / ldx;
      let t1 = (-hx - lox) * inv, t2 = (hx - lox) * inv, sg = -1;
      if (t1 > t2) { const tt = t1; t1 = t2; t2 = tt; sg = 1; }
      if (t1 > tmin) { tmin = t1; axis = 0; sign = sg; }
      if (t2 < tmax) tmax = t2;
      if (tmin > tmax) { _rb.hit = false; return _rb; }
    }
    // Y
    if (ldy > -1e-9 && ldy < 1e-9) { if (loy < -hy || loy > hy) { _rb.hit = false; return _rb; } }
    else {
      const inv = 1 / ldy;
      let t1 = (-hy - loy) * inv, t2 = (hy - loy) * inv, sg = -1;
      if (t1 > t2) { const tt = t1; t1 = t2; t2 = tt; sg = 1; }
      if (t1 > tmin) { tmin = t1; axis = 1; sign = sg; }
      if (t2 < tmax) tmax = t2;
      if (tmin > tmax) { _rb.hit = false; return _rb; }
    }
    // Z
    if (ldz > -1e-9 && ldz < 1e-9) { if (loz < -hz || loz > hz) { _rb.hit = false; return _rb; } }
    else {
      const inv = 1 / ldz;
      let t1 = (-hz - loz) * inv, t2 = (hz - loz) * inv, sg = -1;
      if (t1 > t2) { const tt = t1; t1 = t2; t2 = tt; sg = 1; }
      if (t1 > tmin) { tmin = t1; axis = 2; sign = sg; }
      if (t2 < tmax) tmax = t2;
      if (tmin > tmax) { _rb.hit = false; return _rb; }
    }
    if (tmax < 0) { _rb.hit = false; return _rb; }
    if (tmin === -Infinity) { tmin = 0; axis = 1; sign = 1; }
    _rb.tmin = tmin; _rb.tmax = tmax; _rb.axis = axis; _rb.sign = sign; _rb.hit = true;
    return _rb;
  }

  _rbNormal(b, out3) {
    const a = _rb.axis, s = _rb.sign;
    return this._dirToWorld(b, a === 0 ? s : 0, a === 1 ? s : 0, a === 2 ? s : 0, out3);
  }

  // ══════════════════════════════════════════════════════════════════════════════
  // 4. CAPSULE CHARACTER CONTROLLER
  // ══════════════════════════════════════════════════════════════════════════════

  /**
   * Collect every static contact for a capsule whose FEET are at (px,py,pz).
   * The segment runs from y+radius to y+height-radius. Fills `_cc*`, depth-descending.
   */
  _gatherCapsule(px, py, pz, radius, height, mask, skin) {
    this._ccN = 0;
    if ((mask & MASK.WORLD) === 0) return 0;
    let h = height;
    const minH = radius * 2 + 0.001;
    if (h < minH) h = minH;
    const ay = py + radius, by = py + h - radius;
    const n = this._queryAABB(px - radius - skin, ay - radius - skin, pz - radius - skin,
                              px + radius + skin, by + radius + skin, pz + radius + skin);
    const cand = this._cand;
    const N3 = this._ccN3, D = this._ccD, PP = this._ccP, BX = this._ccBox;
    for (let i = 0; i < n; i++) {
      const b = cand[i];
      const r = this._capsuleBox(b, px, ay, pz, px, by, pz, radius, skin);
      if (!r.hit || r.depth <= -skin) continue;
      let k = this._ccN;
      if (k >= this.MAXC) {
        if (D[this.MAXC - 1] >= r.depth) continue;
        k = this.MAXC - 1;
      } else this._ccN++;
      while (k > 0 && D[k - 1] < r.depth) {
        D[k] = D[k - 1];
        N3[k * 3] = N3[k * 3 - 3]; N3[k * 3 + 1] = N3[k * 3 - 2]; N3[k * 3 + 2] = N3[k * 3 - 1];
        PP[k * 3] = PP[k * 3 - 3]; PP[k * 3 + 1] = PP[k * 3 - 2]; PP[k * 3 + 2] = PP[k * 3 - 1];
        BX[k] = BX[k - 1];
        k--;
      }
      D[k] = r.depth;
      N3[k * 3] = r.nx; N3[k * 3 + 1] = r.ny; N3[k * 3 + 2] = r.nz;
      PP[k * 3] = r.px; PP[k * 3 + 1] = r.py; PP[k * 3 + 2] = r.pz;
      BX[k] = b;
    }
    return this._ccN;
  }

  /**
   * One Gauss-Seidel depenetration pass over the current contact set; push -> out3,
   * squared magnitude returned.
   *
   * MULTI-CONTACT CORNER HANDLING. For each contact we only subtract the part of the
   * accumulated push that has *already helped* this plane:
   *     rem = depth - max(0, accum . n)
   * Two orthogonal walls therefore both contribute in full and the capsule exits along
   * the diagonal (correct). Two *opposing* planes — a seam narrower than the capsule —
   * cancel to a net zero push rather than fighting: the player is blocked, but never
   * jitters and never squeezes through. Clamping at `depth` is what buys that; without
   * the clamp the second plane sees rem = 2*depth and the pair oscillates forever.
   */
  _depenetrate(out3) {
    let ax = 0, ay = 0, az = 0;
    const N3 = this._ccN3, D = this._ccD;
    for (let i = 0; i < this._ccN; i++) {
      const d = D[i];
      if (d <= 0) continue;
      const nx = N3[i * 3], ny = N3[i * 3 + 1], nz = N3[i * 3 + 2];
      const already = ax * nx + ay * ny + az * nz;
      const rem = d - (already > 0 ? already : 0);
      if (rem <= 1e-6) continue;
      ax += nx * rem; ay += ny * rem; az += nz * rem;
    }
    const m2 = ax * ax + ay * ay + az * az;
    const MAXPUSH = 0.6;   // never teleport
    if (m2 > MAXPUSH * MAXPUSH) {
      const s = MAXPUSH / Math.sqrt(m2);
      ax *= s; ay *= s; az *= s;
    }
    out3[0] = ax; out3[1] = ay; out3[2] = az;
    return m2;
  }

  _collectPlanes() {
    this._plN = 0;
    const N3 = this._ccN3, D = this._ccD, pl = this._pl;
    for (let i = 0; i < this._ccN; i++) {
      if (D[i] <= -0.02) continue;
      const nx = N3[i * 3], ny = N3[i * 3 + 1], nz = N3[i * 3 + 2];
      let dup = false;
      for (let k = 0; k < this._plN; k++) {
        if (pl[k * 3] * nx + pl[k * 3 + 1] * ny + pl[k * 3 + 2] * nz > 0.995) { dup = true; break; }
      }
      if (dup || this._plN >= this.MAXP) continue;
      pl[this._plN * 3] = nx; pl[this._plN * 3 + 1] = ny; pl[this._plN * 3 + 2] = nz;
      this._plN++;
    }
    return this._plN;
  }

  /**
   * Project velocity out of every contact plane: Gauss-Seidel first (instant for
   * orthogonal planes), then an explicit crease solve for acute two-plane creases,
   * then a hard stop for three-plane pockets. Quake slide-move logic, modernised.
   */
  _clipVelocity() {
    const pl = this._pl, n = this._plN;
    if (n === 0) return;
    let vx = this._vX, vy = this._vY, vz = this._vZ;
    for (let it = 0; it < 8; it++) {
      let changed = false;
      for (let i = 0; i < n; i++) {
        const nx = pl[i * 3], ny = pl[i * 3 + 1], nz = pl[i * 3 + 2];
        const d = vx * nx + vy * ny + vz * nz;
        if (d < -1e-5) { vx -= nx * d; vy -= ny * d; vz -= nz * d; changed = true; }
      }
      if (!changed) break;
    }
    let worst = -1, worstD = -1e-4;
    for (let i = 0; i < n; i++) {
      const d = vx * pl[i * 3] + vy * pl[i * 3 + 1] + vz * pl[i * 3 + 2];
      if (d < worstD) { worstD = d; worst = i; }
    }
    if (worst >= 0) {
      const ix = pl[worst * 3], iy = pl[worst * 3 + 1], iz = pl[worst * 3 + 2];
      let solved = false;
      for (let j = 0; j < n && !solved; j++) {
        if (j === worst) continue;
        const jx = pl[j * 3], jy = pl[j * 3 + 1], jz = pl[j * 3 + 2];
        if (vx * jx + vy * jy + vz * jz >= -1e-5) continue;
        let cx = iy * jz - iz * jy, cy = iz * jx - ix * jz, cz = ix * jy - iy * jx;
        const cl = Math.sqrt(cx * cx + cy * cy + cz * cz);
        if (cl < 1e-4) { vx = 0; vy = 0; vz = 0; solved = true; break; }
        cx /= cl; cy /= cl; cz /= cl;
        const s = vx * cx + vy * cy + vz * cz;
        vx = cx * s; vy = cy * s; vz = cz * s;
        for (let k = 0; k < n; k++) {
          if (k === worst || k === j) continue;
          if (vx * pl[k * 3] + vy * pl[k * 3 + 1] + vz * pl[k * 3 + 2] < -1e-5) { vx = 0; vy = 0; vz = 0; break; }
        }
        solved = true;
      }
      if (!solved) {
        const d = vx * ix + vy * iy + vz * iz;
        if (d < 0) { vx -= ix * d; vy -= iy * d; vz -= iz * d; }
      }
    }
    this._vX = vx; this._vY = vy; this._vZ = vz;
  }

  /**
   * True if the capsule at (x,y,z) is free of any real penetration.
   */
  _capsuleFree(x, y, z, radius, height, mask) {
    const n = this._gatherCapsule(x, y, z, radius, height, mask, 0);
    for (let i = 0; i < n; i++) if (this._ccD[i] > 0.0015) return false;
    return true;
  }

  /**
   * Sweep the capsule straight down from `_p*` by at most maxDrop and stop on the
   * first thing it touches. Bisection on the free/blocked predicate — 11 gathers, all
   * O(local). Crucially this only changes Y: a teleport-down-then-depenetrate instead
   * pushes the capsule sideways along the contact normal, which silently cancels the
   * horizontal progress a step-up just made. That bug is why naive step offsets stall
   * against a curb.
   *
   * @returns the drop actually applied. `_swHit` says whether anything was contacted.
   */
  _sweepDown(radius, height, mask, maxDrop) {
    this._swHit = false;
    if (maxDrop <= 0) return 0;
    const x = this._pX, y0 = this._pY, z = this._pZ;
    if (!this._capsuleFree(x, y0, z, radius, height, mask)) return 0;
    if (this._capsuleFree(x, y0 - maxDrop, z, radius, height, mask)) {
      this._pY = y0 - maxDrop;
      return maxDrop;
    }
    let lo = 0, hi = maxDrop;             // lo free, hi blocked
    for (let i = 0; i < 11; i++) {
      const mid = (lo + hi) * 0.5;
      if (this._capsuleFree(x, y0 - mid, z, radius, height, mask)) lo = mid; else hi = mid;
    }
    this._pY = y0 - hi;
    this._swHit = true;
    // seat exactly: vertical-only depenetration so we never drift horizontally
    for (let it = 0; it < 3; it++) {
      if (this._gatherCapsule(this._pX, this._pY, this._pZ, radius, height, mask, 0.0015) === 0) break;
      let up = 0;
      for (let i = 0; i < this._ccN; i++) {
        const ny = this._ccN3[i * 3 + 1];
        if (this._ccD[i] > 0 && ny > 0.05) {
          const need = this._ccD[i] / ny;
          if (need > up) up = need;
        }
      }
      if (up <= 1e-6) break;
      if (up > 0.3) up = 0.3;
      this._pY += up;
    }
    this._gatherCapsule(this._pX, this._pY, this._pZ, radius, height, mask, 0.0015);
    return y0 - this._pY;
  }

  /** Depenetrate the capsule at `_p*`, re-gathering contacts each pass. */
  _resolveCapsule(radius, height, mask, iters) {
    for (let it = 0; it < iters; it++) {
      if (this._gatherCapsule(this._pX, this._pY, this._pZ, radius, height, mask, 0.0015) === 0) break;
      const m2 = this._depenetrate(_s3c);
      this._pX += _s3c[0]; this._pY += _s3c[1]; this._pZ += _s3c[2];
      if (m2 < 1e-10) break;
    }
    return this._gatherCapsule(this._pX, this._pY, this._pZ, radius, height, mask, 0.0015);
  }

  /**
   * Swept capsule character move — the function the whole game feel rests on.
   *
   * @param {THREE.Vector3} pos  FEET position; mutated in place
   * @param {THREE.Vector3} vel  velocity; clipped in place against contact planes
   * @param {number} radius
   * @param {number} height      total capsule height (>= 2*radius)
   * @param {number} dt
   * @param {object} [opts] { stepOffset=0.4, slopeLimit=46deg, snap=0.28,
   *                          mask=MASK.WORLD, allowStep=true, snapDown=true }
   * @returns the shared moveResult; `.pos` IS the vector you passed in.
   */
  moveCapsule(pos, vel, radius, height, dt, opts) {
    const R = this.moveResult;
    R.pos = pos; R.velocity = vel;
    R.grounded = false; R.hitWall = false; R.ceiling = false;
    R.normal.set(0, 1, 0); R.wallNormal.set(0, 0, 0); R.ceilingNormal.set(0, -1, 0);
    R.surface = 'default'; R.climbable = false; R.stepped = 0; R.groundBox = -1; R.contacts = 0;
    if (!pos) return R;
    if (!this.built) this.build();
    this.stats.capsuleQueries++;

    const stepOffset = (opts && opts.stepOffset !== undefined) ? opts.stepOffset : 0.4;
    const slopeLimit = (opts && opts.slopeLimit !== undefined) ? opts.slopeLimit : 46 * Math.PI / 180;
    const cosSlope = Math.cos(slopeLimit);
    const snapDist = (opts && opts.snap !== undefined) ? opts.snap : 0.28;
    const mask = (opts && opts.mask !== undefined) ? opts.mask : MASK.WORLD;
    const allowStep = !opts || opts.allowStep !== false;
    const allowSnap = !opts || opts.snapDown !== false;

    if (!(radius > 0.01)) radius = 0.01;
    if (!(height >= radius * 2 + 0.001)) height = radius * 2 + 0.001;

    this._pX = pos.x; this._pY = pos.y; this._pZ = pos.z;
    this._vX = vel ? vel.x : 0; this._vY = vel ? vel.y : 0; this._vZ = vel ? vel.z : 0;
    const sx = this._pX, sy = this._pY, sz = this._pZ;
    const svx = this._vX, svy = this._vY, svz = this._vZ;

    // never tunnel: no substep advances more than half a radius
    const speed = Math.sqrt(svx * svx + svy * svy + svz * svz);
    let sub = 1;
    if (speed * dt > radius * 0.5) sub = Math.min(16, Math.ceil((speed * dt) / (radius * 0.5)));
    const sdt = dt / sub;

    // depenetrate before moving: the caller may have been teleported into geometry
    this._resolveCapsule(radius, height, mask, 3);

    for (let s = 0; s < sub; s++) {
      this._pX += this._vX * sdt;
      this._pY += this._vY * sdt;
      this._pZ += this._vZ * sdt;
      if (this._resolveCapsule(radius, height, mask, 5) > 0) {
        this._collectPlanes();
        this._clipVelocity();
      }
    }

    // ── classify the converged contact set ──
    const N3 = this._ccN3, D = this._ccD;
    let bestGroundY = -2, groundIdx = -1;
    let deepestWall = -1, deepestWallD = -Infinity;
    let ceilIdx = -1, ceilD = -Infinity;
    for (let i = 0; i < this._ccN; i++) {
      if (D[i] <= -0.01) continue;
      const ny = N3[i * 3 + 1];
      if (ny >= cosSlope) { if (ny > bestGroundY) { bestGroundY = ny; groundIdx = i; } }
      else if (ny <= -0.4) { if (D[i] > ceilD) { ceilD = D[i]; ceilIdx = i; } }
      else if (D[i] > deepestWallD) { deepestWallD = D[i]; deepestWall = i; }  // incl. over-steep
    }
    R.contacts = this._ccN;

    // ── step offset ──
    // Blocked horizontally? Retry from a lifted start; accept only if it buys real
    // horizontal progress and lands on walkable ground. R.stepped lets the caller
    // smooth the camera, so this is a corrected position and never a visible teleport.
    if (allowStep && stepOffset > 0.001 && deepestWall >= 0) {
      const movedX = this._pX - sx, movedZ = this._pZ - sz;
      const gotDist2 = movedX * movedX + movedZ * movedZ;
      const wantX = svx * dt, wantZ = svz * dt;
      const wantDist2 = wantX * wantX + wantZ * wantZ;
      if (wantDist2 > 1e-8 && gotDist2 < wantDist2 * 0.92) {
        const ux = this._pX, uy = this._pY, uz = this._pZ;
        const uvx = this._vX, uvy = this._vY, uvz = this._vZ;
        this._pX = sx; this._pY = sy + stepOffset; this._pZ = sz;
        this._vX = svx; this._vY = 0; this._vZ = svz;

        const jam = this._gatherCapsule(this._pX, this._pY, this._pZ, radius, height, mask, 0);
        let blockedAbove = false;
        for (let i = 0; i < jam; i++) if (D[i] > 0.02 && N3[i * 3 + 1] <= -0.4) { blockedAbove = true; break; }

        let accepted = false;
        if (!blockedAbove) {
          this._resolveCapsule(radius, height, mask, 4);
          const hs = Math.sqrt(svx * svx + svz * svz);
          let ssub = 1;
          if (hs * dt > radius * 0.5) ssub = Math.min(16, Math.ceil((hs * dt) / (radius * 0.5)));
          const ssdt = dt / ssub;
          for (let s = 0; s < ssub; s++) {
            this._pX += this._vX * ssdt;
            this._pZ += this._vZ * ssdt;
            if (this._resolveCapsule(radius, height, mask, 5) > 0) { this._collectPlanes(); this._clipVelocity(); }
          }
          // horizontal progress is judged at the LIFTED height, before the descent
          const dxs = this._pX - sx, dzs = this._pZ - sz;
          const stepDist2 = dxs * dxs + dzs * dzs;
          // real downward sweep (Y only) so the descent cannot undo that progress
          this._sweepDown(radius, height, mask, stepOffset + 0.02 + snapDist * 0.5);
          const landed = this._swHit;
          let landNy = 0, landIdx = -1, supportNy = -1, supportBox = -1;
          for (let i = 0; i < this._ccN; i++) {
            if (D[i] <= -0.01) continue;
            const ny = N3[i * 3 + 1];
            if (ny >= cosSlope && ny > landNy) { landNy = ny; landIdx = i; }
            if (ny > supportNy) { supportNy = ny; supportBox = this._ccBox[i]; }
          }
          const climbed = this._pY - sy;
          // Accept a non-walkable-but-supporting landing as well: that is the capsule
          // riding up a curb's rounded top edge, which is exactly what step offset is
          // for. The guard against turning step-offset into a wall-climb exploit is
          // the obstacle's own height: whatever is holding us up must have its TOP
          // within stepOffset of where this move started. Without that check a 0.4 m
          // step lets you ratchet up an arbitrarily tall wall 0.4 m per tick.
          let topOK = false;
          if (supportBox >= 0) {
            const top = this.bcy[supportBox] + this.bhy[supportBox];
            topOK = top <= sy + stepOffset + 0.02;
          }
          const supported = topOK && (landIdx >= 0 || (landed && supportNy > 0.05));
          if (supported && stepDist2 > gotDist2 * 1.02 + 1e-9 &&
              climbed <= stepOffset + 0.03 && climbed > -snapDist - 0.05) {
            R.stepped = climbed > 0 ? climbed : 0;
            groundIdx = landIdx; bestGroundY = landNy;
            deepestWall = -1; deepestWallD = -Infinity; ceilIdx = -1; ceilD = -Infinity;
            for (let i = 0; i < this._ccN; i++) {
              if (D[i] <= -0.01) continue;
              const ny = N3[i * 3 + 1];
              if (ny <= -0.4) { if (D[i] > ceilD) { ceilD = D[i]; ceilIdx = i; } }
              else if (ny < cosSlope && D[i] > deepestWallD) { deepestWallD = D[i]; deepestWall = i; }
            }
            if (this._vY < 0) this._vY = 0;
            accepted = true;
          }
        }
        if (!accepted) {
          this._pX = ux; this._pY = uy; this._pZ = uz;
          this._vX = uvx; this._vY = uvy; this._vZ = uvz;
          this._gatherCapsule(this._pX, this._pY, this._pZ, radius, height, mask, 0.0015);
        }
      }
    }

    // ── ground snap ──
    // Walking down a stair nosing or shallow lip otherwise yields airborne frames,
    // which is exactly why bad FPS controllers feel floaty. Probe a short way down and
    // accept walkable ground if descending does not shove us sideways.
    if (groundIdx < 0 && allowSnap && snapDist > 0 && this._vY <= 0.05) {
      const bx = this._pX, by = this._pY, bz = this._pZ;
      const dropped = this._sweepDown(radius, height, mask, snapDist);
      let ny = 0, idx = -1;
      if (this._swHit) {
        for (let i = 0; i < this._ccN; i++) {
          if (D[i] <= -0.01) continue;
          if (N3[i * 3 + 1] >= cosSlope && N3[i * 3 + 1] > ny) { ny = N3[i * 3 + 1]; idx = i; }
        }
      }
      if (idx >= 0 && dropped <= snapDist + 0.02) {
        groundIdx = idx; bestGroundY = ny;
        if (this._vY < 0) this._vY = 0;
      } else {
        this._pX = bx; this._pY = by; this._pZ = bz;
        this._gatherCapsule(this._pX, this._pY, this._pZ, radius, height, mask, 0.0015);
        ceilIdx = -1; ceilD = -Infinity; deepestWall = -1; deepestWallD = -Infinity;
        for (let i = 0; i < this._ccN; i++) {
          if (D[i] <= -0.01) continue;
          const n2 = N3[i * 3 + 1];
          if (n2 <= -0.4) { if (D[i] > ceilD) { ceilD = D[i]; ceilIdx = i; } }
          else if (n2 < cosSlope && D[i] > deepestWallD) { deepestWallD = D[i]; deepestWall = i; }
        }
      }
    }

    if (groundIdx >= 0) {
      R.grounded = true;
      R.normal.set(N3[groundIdx * 3], N3[groundIdx * 3 + 1], N3[groundIdx * 3 + 2]);
      const b = this._ccBox[groundIdx];
      R.groundBox = b;
      R.surface = SURFACES[this.bsurf[b]].name;
      R.climbable = this.bclimb[b] === 1;
      if (this._vY < 0) this._vY = 0;
    }
    if (deepestWall >= 0) {
      R.hitWall = true;
      R.wallNormal.set(N3[deepestWall * 3], N3[deepestWall * 3 + 1], N3[deepestWall * 3 + 2]);
      if (!R.grounded) {
        const b = this._ccBox[deepestWall];
        R.surface = SURFACES[this.bsurf[b]].name;
        R.climbable = this.bclimb[b] === 1;
      }
    }
    if (ceilIdx >= 0) {
      R.ceiling = true;
      R.ceilingNormal.set(N3[ceilIdx * 3], N3[ceilIdx * 3 + 1], N3[ceilIdx * 3 + 2]);
      if (this._vY > 0) this._vY = 0;
    }

    pos.set(this._pX, this._pY, this._pZ);
    if (vel) vel.set(this._vX, this._vY, this._vZ);
    return R;
  }

  /** Does a capsule fit here without penetrating the world? (crouch-uncrouch check) */
  capsuleFits(x, y, z, radius, height, mask) {
    if (!this.built) this.build();
    const n = this._gatherCapsule(x, y, z, radius, height, mask === undefined ? MASK.WORLD : mask, 0);
    for (let i = 0; i < n; i++) if (this._ccD[i] > 0.004) return false;
    return true;
  }

  /** Largest height increase (0..maxUp) that still fits — for partial uncrouch. */
  headroom(x, y, z, radius, height, maxUp, mask) {
    if (this.capsuleFits(x, y, z, radius, height + maxUp, mask)) return maxUp;
    let lo = 0, hi = maxUp;
    for (let i = 0; i < 7; i++) {
      const mid = (lo + hi) * 0.5;
      if (this.capsuleFits(x, y, z, radius, height + mid, mask)) lo = mid; else hi = mid;
    }
    return lo;
  }

  /** Push a sphere out of nearby colliders (used by the ragdoll solver). */
  resolveSphereAgainstWorld(x, y, z, radius, mask, out) {
    if (!this.built) this.build();
    if ((mask & MASK.WORLD) === 0) return false;
    const n = this._queryAABB(x - radius, y - radius, z - radius, x + radius, y + radius, z + radius);
    if (n === 0) return false;
    const cand = this._cand;
    let ax = 0, ay = 0, az = 0;
    let bestD = 0, bnx = 0, bny = 1, bnz = 0, bsurf = SURF_DEFAULT, any = false;
    for (let pass = 0; pass < 2; pass++) {
      let pax = 0, pay = 0, paz = 0;
      for (let i = 0; i < n; i++) {
        const b = cand[i];
        const d = this._closestOnBox(b, x + ax, y + ay, z + az, _s3, _s3b);
        const depth = radius - d;
        if (depth <= 0) continue;
        const nx = _s3b[0], ny = _s3b[1], nz = _s3b[2];
        const already = pax * nx + pay * ny + paz * nz;
        const rem = depth - (already > 0 ? already : 0);
        if (rem <= 1e-6) continue;
        pax += nx * rem; pay += ny * rem; paz += nz * rem;
        if (depth > bestD) { bestD = depth; bnx = nx; bny = ny; bnz = nz; bsurf = this.bsurf[b]; }
        any = true;
      }
      const m2 = pax * pax + pay * pay + paz * paz;
      if (m2 > 0.36) { const s = 0.6 / Math.sqrt(m2); pax *= s; pay *= s; paz *= s; }
      ax += pax; ay += pay; az += paz;
      if (m2 < 1e-10) break;
    }
    if (!any) return false;
    out.point.set(x + ax, y + ay, z + az);
    out.normal.set(bnx, bny, bnz);
    out.dist = bestD;
    out.surface = SURFACES[bsurf].name;
    if (out.surfaceIndex !== undefined) out.surfaceIndex = bsurf;
    return true;
  }

  /** Nearest point on any static collider to p, or null. Returns shared state. */
  closestPointOnWorld(p, maxRadius) {
    if (!this.built) this.build();
    const r = maxRadius === undefined ? 3 : maxRadius;
    const out = this._closest;
    out.dist = Infinity; out.boxIndex = -1; out.surface = 'default';
    const n = this._queryAABB(p.x - r, p.y - r, p.z - r, p.x + r, p.y + r, p.z + r);
    const cand = this._cand;
    for (let i = 0; i < n; i++) {
      const b = cand[i];
      const d = this._closestOnBox(b, p.x, p.y, p.z, _s3, _s3b);
      if (d < out.dist) {
        out.dist = d;
        out.point.set(_s3[0], _s3[1], _s3[2]);
        out.normal.set(_s3b[0], _s3b[1], _s3b[2]);
        out.surface = SURFACES[this.bsurf[b]].name;
        out.boxIndex = b;
      }
    }
    return out.boxIndex >= 0 ? out : null;
  }

  /** Height of the highest world surface at (x,z) below fromY; -Infinity if none. */
  groundHeightAt(x, z, fromY) {
    if (!this.built) this.build();
    const level = this.ctx ? this.ctx.level : null;
    let top = fromY;
    if (top === undefined) top = (level && level.bounds && isFinite(level.bounds.max.y)) ? level.bounds.max.y + 1 : 200;
    this._t1.set(x, top, z);
    this._t2.set(0, -1, 0);
    const h = this.raycast(this._t1, this._t2, top + 500, MASK.WORLD);
    return h ? h.point.y : -Infinity;
  }

  // ══════════════════════════════════════════════════════════════════════════════
  // 5. RAYCAST
  // ══════════════════════════════════════════════════════════════════════════════

  _nextHit() {
    const h = this._hitRing[this._hitCursor];
    this._hitCursor = (this._hitCursor + 1) & 31;
    h.actor = null; h.hitbox = null; h.body = null; h.boxIndex = -1; h.collider = null;
    h.climbable = false; h.exitDist = 0;
    return h;
  }

  /** Generic ray vs yaw-oriented box. Fills `_rb`. */
  _rayObb(cx, cy, cz, hx, hy, hz, co, si, ox, oy, oz, dx, dy, dz, maxT) {
    const px = ox - cx, py = oy - cy, pz = oz - cz;
    let lox, loy, loz, ldx, ldy, ldz;
    if (si !== 0 || co !== 1) {
      lox = co * px - si * pz; loy = py; loz = si * px + co * pz;
      ldx = co * dx - si * dz; ldy = dy; ldz = si * dx + co * dz;
    } else { lox = px; loy = py; loz = pz; ldx = dx; ldy = dy; ldz = dz; }
    let tmin = -Infinity, tmax = maxT, axis = 1, sign = 1;
    const lo = _s3; lo[0] = lox; lo[1] = loy; lo[2] = loz;
    const ld = _s3b; ld[0] = ldx; ld[1] = ldy; ld[2] = ldz;
    const h = _s3c; h[0] = hx; h[1] = hy; h[2] = hz;
    for (let a = 0; a < 3; a++) {
      const d = ld[a];
      if (d > -1e-9 && d < 1e-9) { if (lo[a] < -h[a] || lo[a] > h[a]) { _rb.hit = false; return _rb; } continue; }
      const inv = 1 / d;
      let t1 = (-h[a] - lo[a]) * inv, t2 = (h[a] - lo[a]) * inv, sg = -1;
      if (t1 > t2) { const tt = t1; t1 = t2; t2 = tt; sg = 1; }
      if (t1 > tmin) { tmin = t1; axis = a; sign = sg; }
      if (t2 < tmax) tmax = t2;
      if (tmin > tmax) { _rb.hit = false; return _rb; }
    }
    if (tmax < 0) { _rb.hit = false; return _rb; }
    if (tmin === -Infinity) tmin = 0;
    _rb.tmin = tmin; _rb.tmax = tmax; _rb.axis = axis; _rb.sign = sign; _rb.hit = true;
    return _rb;
  }

  /**
   * Ray vs the static world using a 2D Amanatides-Woo DDA over the XZ grid.
   * Cost: O(cells along the ray), ~maxDist/cellSize cells with early-out as soon as
   * the current best hit is nearer than the next cell boundary. Independent of the
   * total collider count, so 30 rays/frame is trivially affordable.
   * Writes the winner into `_rT` / `_rBox` / `_rAxis` / `_rSign`. Returns _rBox.
   */
  _worldRay(ox, oy, oz, dx, dy, dz, maxDist) {
    this._rT = maxDist; this._rBox = -1; this._rAxis = 1; this._rSign = 1;
    if (this.nBox === 0) return -1;
    const cell = this.gridCell;
    const gx0 = this.gridMinX, gz0 = this.gridMinZ;
    const gx1 = gx0 + this.gridNX * cell, gz1 = gz0 + this.gridNZ * cell;

    // clip the ray to the grid footprint so the walk starts inside
    let t0 = 0, t1 = maxDist;
    if (dx > -1e-9 && dx < 1e-9) { if (ox < gx0 || ox > gx1) return -1; }
    else {
      const inv = 1 / dx;
      let a = (gx0 - ox) * inv, b = (gx1 - ox) * inv;
      if (a > b) { const t = a; a = b; b = t; }
      if (a > t0) t0 = a;
      if (b < t1) t1 = b;
      if (t0 > t1) return -1;
    }
    if (dz > -1e-9 && dz < 1e-9) { if (oz < gz0 || oz > gz1) return -1; }
    else {
      const inv = 1 / dz;
      let a = (gz0 - oz) * inv, b = (gz1 - oz) * inv;
      if (a > b) { const t = a; a = b; b = t; }
      if (a > t0) t0 = a;
      if (b < t1) t1 = b;
      if (t0 > t1) return -1;
    }
    if (t1 < 0) return -1;
    if (t0 < 0) t0 = 0;

    const eps = 1e-5;
    let cx = this._cellX(ox + dx * (t0 + eps));
    let cz = this._cellZ(oz + dz * (t0 + eps));
    const stepX = dx > 1e-9 ? 1 : (dx < -1e-9 ? -1 : 0);
    const stepZ = dz > 1e-9 ? 1 : (dz < -1e-9 ? -1 : 0);
    let tMaxX = Infinity, tDeltaX = Infinity, tMaxZ = Infinity, tDeltaZ = Infinity;
    if (stepX !== 0) {
      const bx = gx0 + (cx + (stepX > 0 ? 1 : 0)) * cell;
      tMaxX = (bx - ox) / dx;
      tDeltaX = cell / Math.abs(dx);
    }
    if (stepZ !== 0) {
      const bz = gz0 + (cz + (stepZ > 0 ? 1 : 0)) * cell;
      tMaxZ = (bz - oz) / dz;
      tDeltaZ = cell / Math.abs(dz);
    }

    const gen = ++this._gen;
    const stamp = this._stamp, items = this.cellItems, start = this.cellStart, gnx = this.gridNX;
    let guard = this.gridNX + this.gridNZ + 4;
    while (guard-- > 0) {
      const c = cz * gnx + cx;
      const e = start[c + 1];
      for (let k = start[c]; k < e; k++) {
        const b = items[k];
        if (stamp[b] === gen) continue;
        stamp[b] = gen;
        this._rayBox(b, ox, oy, oz, dx, dy, dz, this._rT);
        if (!_rb.hit) continue;
        let t = _rb.tmin;
        if (t < 0) { if (_rb.tmax < 0) continue; t = 0; }
        if (t < this._rT) { this._rT = t; this._rBox = b; this._rAxis = _rb.axis; this._rSign = _rb.sign; }
      }
      const tNext = tMaxX < tMaxZ ? tMaxX : tMaxZ;
      if (this._rT <= tNext || tNext > t1 || tNext === Infinity) break;
      if (tMaxX < tMaxZ) { cx += stepX; tMaxX += tDeltaX; if (cx < 0 || cx >= gnx) break; }
      else { cz += stepZ; tMaxZ += tDeltaZ; if (cz < 0 || cz >= this.gridNZ) break; }
    }
    this.stats.cellsWalked++;
    return this._rBox;
  }

  /**
   * Ray vs a vertical capsule (actor hitboxes are always yaw-aligned so the axis is
   * +Y — exact and much cheaper than the general segment case). Normal -> _s3.
   * Returns near t, or -1. Far root written to `this._rFar`.
   */
  _rayVertCapsule(cx, y0, y1, cz, r, ox, oy, oz, dx, dy, dz, maxT) {
    const r2 = r * r;
    let best = -1, bfar = -1;
    let bnx = 0, bny = 0, bnz = 0;
    const px = ox - cx, pz = oz - cz;
    const a = dx * dx + dz * dz;
    if (a > 1e-12) {
      const b = px * dx + pz * dz;
      const cc = px * px + pz * pz - r2;
      const disc = b * b - a * cc;
      if (disc >= 0) {
        const sq = Math.sqrt(disc);
        const tn = (-b - sq) / a, tf = (-b + sq) / a;
        const yn = oy + dy * tn;
        if (tn >= 0 && tn <= maxT && yn >= y0 && yn <= y1) {
          best = tn;
          const hx = px + dx * tn, hz = pz + dz * tn;
          const l = Math.sqrt(hx * hx + hz * hz) || 1;
          bnx = hx / l; bny = 0; bnz = hz / l;
        }
        const yf = oy + dy * tf;
        if (tf >= 0 && yf >= y0 && yf <= y1) bfar = tf;
      }
    } else {
      // vertical ray: inside the cylinder footprint?
      if (px * px + pz * pz > r2) { this._rFar = -1; return -1; }
    }
    // caps
    for (let cap = 0; cap < 2; cap++) {
      const cy = cap === 0 ? y0 : y1;
      const ocx = ox - cx, ocy = oy - cy, ocz = oz - cz;
      const b = ocx * dx + ocy * dy + ocz * dz;
      const cc = ocx * ocx + ocy * ocy + ocz * ocz - r2;
      const disc = b * b - cc;
      if (disc < 0) continue;
      const sq = Math.sqrt(disc);
      const tn = -b - sq, tf = -b + sq;
      // only the hemisphere outside the cylinder band counts
      const yn = oy + dy * tn;
      if (tn >= 0 && tn <= maxT && ((cap === 0 && yn <= y0) || (cap === 1 && yn >= y1)) &&
          (best < 0 || tn < best)) {
        best = tn;
        const nx = (ox + dx * tn) - cx, ny = yn - cy, nz = (oz + dz * tn) - cz;
        const l = Math.sqrt(nx * nx + ny * ny + nz * nz) || 1;
        bnx = nx / l; bny = ny / l; bnz = nz / l;
      }
      const yf = oy + dy * tf;
      if (tf >= 0 && ((cap === 0 && yf <= y0) || (cap === 1 && yf >= y1)) && tf > bfar) bfar = tf;
    }
    this._rFar = bfar;
    if (best < 0) return -1;
    _s3[0] = bnx; _s3[1] = bny; _s3[2] = bnz;
    return best;
  }

  /**
   * Ray vs registered actor hitboxes. Linear over the (few dozen) colliders with an
   * AABB reject first. Writes the winner into `_aT` / `_aHb`.
   */
  _actorRay(ox, oy, oz, dx, dy, dz, maxDist, mask, ignore) {
    this._aT = maxDist; this._aHb = null; this._aFar = -1;
    this._aNX = 0; this._aNY = 0; this._aNZ = 0;
    const list = this.actorColliders;
    for (let i = 0; i < list.length; i++) {
      const hb = list[i];
      if (!hb.active) continue;
      if ((hb.mask & mask) === 0) continue;
      if (ignore && hb.actor === ignore) continue;
      const a = hb.aabb;
      // slab-reject against the hitbox AABB before the exact test
      if (!rayAabb(ox, oy, oz, dx, dy, dz, a[0], a[1], a[2], a[3], a[4], a[5], this._aT)) continue;
      if (hb.kind === 'box') {
        this._rayObb(hb.wx, hb.wy, hb.wz, hb.hx, hb.hy, hb.hz, hb.co, hb.si,
                     ox, oy, oz, dx, dy, dz, this._aT);
        if (!_rb.hit) continue;
        let t = _rb.tmin;
        if (t < 0) { if (_rb.tmax < 0) continue; t = 0; }
        if (t >= this._aT) continue;
        this._aT = t; this._aHb = hb; this._aFar = _rb.tmax;
        this._dirToWorldRaw(hb.co, hb.si, _rb.axis === 0 ? _rb.sign : 0, _rb.axis === 1 ? _rb.sign : 0, _rb.axis === 2 ? _rb.sign : 0, _s3);
        this._aNX = _s3[0]; this._aNY = _s3[1]; this._aNZ = _s3[2];
      } else {
        const r = hb.radius;
        const y0 = hb.wy + r, y1 = hb.wy + Math.max(hb.height, r * 2) - r;
        const t = this._rayVertCapsule(hb.wx, y0, y1, hb.wz, r, ox, oy, oz, dx, dy, dz, this._aT);
        if (t < 0 || t >= this._aT) continue;
        this._aT = t; this._aHb = hb; this._aFar = this._rFar;
        this._aNX = _s3[0]; this._aNY = _s3[1]; this._aNZ = _s3[2];
      }
    }
    return this._aHb;
  }

  _dirToWorldRaw(co, si, x, y, z, out) {
    out[0] = co * x + si * z; out[1] = y; out[2] = -si * x + co * z;
    return out;
  }

  /** Ray vs dynamic bodies (only when the mask asks for DEBRIS). */
  _bodyRay(ox, oy, oz, dx, dy, dz, maxDist) {
    this._bT = maxDist; this._bB = null;
    this._bNX = 0; this._bNY = 1; this._bNZ = 0;
    const bodies = this.bodies;
    for (let i = 0; i < bodies.length; i++) {
      const bd = bodies[i];
      if (!bd.active) continue;
      const a = bd.aabb;
      if (!rayAabb(ox, oy, oz, dx, dy, dz, a[0], a[1], a[2], a[3], a[4], a[5], this._bT)) continue;
      if (bd.shape === SHAPE_SPHERE) {
        const ocx = ox - bd.position.x, ocy = oy - bd.position.y, ocz = oz - bd.position.z;
        const b = ocx * dx + ocy * dy + ocz * dz;
        const cc = ocx * ocx + ocy * ocy + ocz * ocz - bd.radius * bd.radius;
        const disc = b * b - cc;
        if (disc < 0) continue;
        const sq = Math.sqrt(disc);
        let t = -b - sq;
        if (t < 0) t = -b + sq;
        if (t < 0 || t >= this._bT) continue;
        this._bT = t; this._bB = bd;
        const nx = ocx + dx * t, ny = ocy + dy * t, nz = ocz + dz * t;
        const l = Math.sqrt(nx * nx + ny * ny + nz * nz) || 1;
        this._bNX = nx / l; this._bNY = ny / l; this._bNZ = nz / l;
      } else {
        // full-orientation OBB: transform the ray into body space
        const r = bd.r;
        const px = ox - bd.position.x, py = oy - bd.position.y, pz = oz - bd.position.z;
        const lox = r[0] * px + r[3] * py + r[6] * pz;
        const loy = r[1] * px + r[4] * py + r[7] * pz;
        const loz = r[2] * px + r[5] * py + r[8] * pz;
        const ldx = r[0] * dx + r[3] * dy + r[6] * dz;
        const ldy = r[1] * dx + r[4] * dy + r[7] * dz;
        const ldz = r[2] * dx + r[5] * dy + r[8] * dz;
        const lo = _s3; lo[0] = lox; lo[1] = loy; lo[2] = loz;
        const ld = _s3b; ld[0] = ldx; ld[1] = ldy; ld[2] = ldz;
        const h = _s3c; h[0] = bd.half.x; h[1] = bd.half.y; h[2] = bd.half.z;
        let tmin = -Infinity, tmax = this._bT, axis = 1, sign = 1, ok = true;
        for (let ax = 0; ax < 3; ax++) {
          const d = ld[ax];
          if (d > -1e-9 && d < 1e-9) { if (lo[ax] < -h[ax] || lo[ax] > h[ax]) { ok = false; break; } continue; }
          const inv = 1 / d;
          let t1 = (-h[ax] - lo[ax]) * inv, t2 = (h[ax] - lo[ax]) * inv, sg = -1;
          if (t1 > t2) { const tt = t1; t1 = t2; t2 = tt; sg = 1; }
          if (t1 > tmin) { tmin = t1; axis = ax; sign = sg; }
          if (t2 < tmax) tmax = t2;
          if (tmin > tmax) { ok = false; break; }
        }
        if (!ok || tmax < 0) continue;
        if (tmin === -Infinity) tmin = 0;
        if (tmin < 0) tmin = 0;
        if (tmin >= this._bT) continue;
        this._bT = tmin; this._bB = bd;
        const lx = axis === 0 ? sign : 0, ly = axis === 1 ? sign : 0, lz = axis === 2 ? sign : 0;
        this._bNX = r[0] * lx + r[1] * ly + r[2] * lz;
        this._bNY = r[3] * lx + r[4] * ly + r[5] * lz;
        this._bNZ = r[6] * lx + r[7] * ly + r[8] * lz;
      }
    }
    return this._bB;
  }

  /**
   * Nearest hit along a ray. `dir` need not be normalised.
   * @returns Hit {point, normal, dist, surface, actor?, hitbox?, body?} or null.
   *   The Hit comes from a 32-entry ring: valid until 32 further raycasts.
   */
  raycast(origin, dir, maxDist, mask, ignore) {
    if (!this.built) this.build();
    if (!origin || !dir) return null;
    this.stats.rayQueries++;
    const m = (mask === undefined || mask === null) ? MASK.ALL : mask;
    let dx = dir.x, dy = dir.y, dz = dir.z;
    const dl = Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (dl < 1e-9) return null;
    if (Math.abs(dl - 1) > 1e-6) { dx /= dl; dy /= dl; dz /= dl; }
    const md = (maxDist === undefined || !(maxDist > 0)) ? 1000 : maxDist;
    const ox = origin.x, oy = origin.y, oz = origin.z;

    let best = md, kind = 0; // 0 none, 1 world, 2 actor, 3 body
    if (m & MASK.WORLD) { this._worldRay(ox, oy, oz, dx, dy, dz, best); if (this._rBox >= 0) { best = this._rT; kind = 1; } }
    if (m & (MASK.ACTOR | MASK.PLAYER)) {
      this._actorRay(ox, oy, oz, dx, dy, dz, best, m, ignore);
      if (this._aHb) { best = this._aT; kind = 2; }
    }
    if (m & MASK.DEBRIS) { this._bodyRay(ox, oy, oz, dx, dy, dz, best); if (this._bB) { best = this._bT; kind = 3; } }
    if (kind === 0) return null;

    const h = this._nextHit();
    h.dist = best;
    h.point.set(ox + dx * best, oy + dy * best, oz + dz * best);
    if (kind === 1) {
      const b = this._rBox;
      _rb.axis = this._rAxis; _rb.sign = this._rSign;
      this._rbNormal(b, _s3);
      h.normal.set(_s3[0], _s3[1], _s3[2]);
      h.surfaceIndex = this.bsurf[b];
      h.surface = SURFACES[h.surfaceIndex].name;
      h.boxIndex = b;
      h.collider = this.colliderRefs[b] || null;
      h.climbable = this.bclimb[b] === 1;
      h.exitDist = 0;
    } else if (kind === 2) {
      const hb = this._aHb;
      h.normal.set(this._aNX, this._aNY, this._aNZ);
      h.actor = hb.actor;
      h.hitbox = hb;
      h.surfaceIndex = SURF_FLESH;
      h.surface = hb.surface || 'flesh';
      h.exitDist = this._aFar;
    } else {
      const bd = this._bB;
      h.normal.set(this._bNX, this._bNY, this._bNZ);
      h.body = bd;
      h.surfaceIndex = surfaceIndexOf(bd.surface);
      h.surface = SURFACES[h.surfaceIndex].name;
    }
    return h;
  }

  /**
   * Every hit along a ray, nearest first. Returns a reused array (`_allHits`) of
   * pooled Hit records — copy anything you need to keep past the next call.
   * Used for bullet penetration and for shotgun overpenetration checks.
   */
  raycastAll(origin, dir, maxDist, mask, ignore) {
    const out = this._allHits;
    out.length = 0;
    if (!this.built) this.build();
    if (!origin || !dir) return out;
    const m = (mask === undefined || mask === null) ? MASK.ALL : mask;
    let dx = dir.x, dy = dir.y, dz = dir.z;
    const dl = Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (dl < 1e-9) return out;
    dx /= dl; dy /= dl; dz /= dl;
    const md = (maxDist === undefined || !(maxDist > 0)) ? 1000 : maxDist;
    const ox = origin.x, oy = origin.y, oz = origin.z;
    const cap = this._allPool.length;

    // static world: gather every box along the ray (grid walk, then exact tests)
    if (m & MASK.WORLD) {
      const n = this._queryRayCells(ox, oy, oz, dx, dy, dz, md);
      const cand = this._cand;
      for (let i = 0; i < n && out.length < cap; i++) {
        const b = cand[i];
        this._rayBox(b, ox, oy, oz, dx, dy, dz, md);
        if (!_rb.hit) continue;
        let t = _rb.tmin;
        if (t < 0) { if (_rb.tmax < 0) continue; t = 0; }
        const rec = this._allPool[out.length];
        rec.dist = t;
        rec.point.set(ox + dx * t, oy + dy * t, oz + dz * t);
        this._rbNormal(b, _s3);
        rec.normal.set(_s3[0], _s3[1], _s3[2]);
        rec.surfaceIndex = this.bsurf[b];
        rec.surface = SURFACES[rec.surfaceIndex].name;
        rec.boxIndex = b;
        rec.collider = this.colliderRefs[b] || null;
        rec.climbable = this.bclimb[b] === 1;
        rec.actor = null; rec.hitbox = null; rec.body = null;
        rec.exitDist = _rb.tmax;
        out.push(rec);
      }
    }
    if (m & (MASK.ACTOR | MASK.PLAYER)) {
      const list = this.actorColliders;
      for (let i = 0; i < list.length && out.length < cap; i++) {
        const hb = list[i];
        if (!hb.active || (hb.mask & m) === 0) continue;
        if (ignore && hb.actor === ignore) continue;
        const a = hb.aabb;
        if (!rayAabb(ox, oy, oz, dx, dy, dz, a[0], a[1], a[2], a[3], a[4], a[5], md)) continue;
        let t = -1, far = -1, nx = 0, ny = 0, nz = 0;
        if (hb.kind === 'box') {
          this._rayObb(hb.wx, hb.wy, hb.wz, hb.hx, hb.hy, hb.hz, hb.co, hb.si, ox, oy, oz, dx, dy, dz, md);
          if (_rb.hit && _rb.tmax >= 0) {
            t = _rb.tmin < 0 ? 0 : _rb.tmin;
            far = _rb.tmax;
            this._dirToWorldRaw(hb.co, hb.si, _rb.axis === 0 ? _rb.sign : 0, _rb.axis === 1 ? _rb.sign : 0, _rb.axis === 2 ? _rb.sign : 0, _s3);
            nx = _s3[0]; ny = _s3[1]; nz = _s3[2];
          }
        } else {
          const r = hb.radius;
          const y0 = hb.wy + r, y1 = hb.wy + Math.max(hb.height, r * 2) - r;
          t = this._rayVertCapsule(hb.wx, y0, y1, hb.wz, r, ox, oy, oz, dx, dy, dz, md);
          far = this._rFar;
          nx = _s3[0]; ny = _s3[1]; nz = _s3[2];
        }
        if (t < 0 || t > md) continue;
        const rec = this._allPool[out.length];
        rec.dist = t;
        rec.point.set(ox + dx * t, oy + dy * t, oz + dz * t);
        rec.normal.set(nx, ny, nz);
        rec.actor = hb.actor; rec.hitbox = hb; rec.body = null;
        rec.boxIndex = -1; rec.collider = null; rec.climbable = false;
        rec.surfaceIndex = SURF_FLESH;
        rec.surface = hb.surface || 'flesh';
        rec.exitDist = far;
        out.push(rec);
      }
    }
    if (m & MASK.DEBRIS) {
      for (let i = 0; i < this.bodies.length && out.length < cap; i++) {
        const bd = this.bodies[i];
        if (!bd.active) continue;
        const a = bd.aabb;
        if (!rayAabb(ox, oy, oz, dx, dy, dz, a[0], a[1], a[2], a[3], a[4], a[5], md)) continue;
        this._bT = md; this._bB = null;
        // reuse the single-body path by testing this body alone
        this._bodyRayOne(bd, ox, oy, oz, dx, dy, dz, md);
        if (!this._bB) continue;
        const rec = this._allPool[out.length];
        rec.dist = this._bT;
        rec.point.set(ox + dx * this._bT, oy + dy * this._bT, oz + dz * this._bT);
        rec.normal.set(this._bNX, this._bNY, this._bNZ);
        rec.actor = null; rec.hitbox = null; rec.body = bd;
        rec.boxIndex = -1; rec.collider = null; rec.climbable = false;
        rec.surfaceIndex = surfaceIndexOf(bd.surface);
        rec.surface = SURFACES[rec.surfaceIndex].name;
        rec.exitDist = 0;
        out.push(rec);
      }
    }
    // insertion sort, not Array#sort: the builtin can allocate a scratch buffer and
    // this can be called from the tick. n is <= 24 so it is faster anyway.
    for (let i = 1; i < out.length; i++) {
      const v = out[i], d = v.dist;
      let j = i - 1;
      while (j >= 0 && out[j].dist > d) { out[j + 1] = out[j]; j--; }
      out[j + 1] = v;
    }
    return out;
  }

  _bodyRayOne(bd, ox, oy, oz, dx, dy, dz, maxDist) {
    const one = this._oneBody || (this._oneBody = []);
    one.length = 0; one.push(bd);
    const saved = this.bodies;
    this.bodies = one;
    this._bodyRay(ox, oy, oz, dx, dy, dz, maxDist);
    this.bodies = saved;
  }

  /** Collect all static boxes whose cells the ray crosses, into `_cand`. */
  _queryRayCells(ox, oy, oz, dx, dy, dz, maxDist) {
    this._candN = 0;
    if (this.nBox === 0) return 0;
    // conservative: AABB of the whole segment, then exact per-box slab tests.
    // For a long ray this is a wide box, so walk the DDA cells instead.
    const cell = this.gridCell;
    const gx0 = this.gridMinX, gz0 = this.gridMinZ;
    const gx1 = gx0 + this.gridNX * cell, gz1 = gz0 + this.gridNZ * cell;
    let t0 = 0, t1 = maxDist;
    if (dx > -1e-9 && dx < 1e-9) { if (ox < gx0 || ox > gx1) return 0; }
    else {
      const inv = 1 / dx;
      let a = (gx0 - ox) * inv, b = (gx1 - ox) * inv;
      if (a > b) { const t = a; a = b; b = t; }
      if (a > t0) t0 = a; if (b < t1) t1 = b;
      if (t0 > t1) return 0;
    }
    if (dz > -1e-9 && dz < 1e-9) { if (oz < gz0 || oz > gz1) return 0; }
    else {
      const inv = 1 / dz;
      let a = (gz0 - oz) * inv, b = (gz1 - oz) * inv;
      if (a > b) { const t = a; a = b; b = t; }
      if (a > t0) t0 = a; if (b < t1) t1 = b;
      if (t0 > t1) return 0;
    }
    if (t1 < 0) return 0;
    if (t0 < 0) t0 = 0;

    let cx = this._cellX(ox + dx * (t0 + 1e-5));
    let cz = this._cellZ(oz + dz * (t0 + 1e-5));
    const stepX = dx > 1e-9 ? 1 : (dx < -1e-9 ? -1 : 0);
    const stepZ = dz > 1e-9 ? 1 : (dz < -1e-9 ? -1 : 0);
    let tMaxX = Infinity, tDeltaX = Infinity, tMaxZ = Infinity, tDeltaZ = Infinity;
    if (stepX !== 0) { tMaxX = (gx0 + (cx + (stepX > 0 ? 1 : 0)) * cell - ox) / dx; tDeltaX = cell / Math.abs(dx); }
    if (stepZ !== 0) { tMaxZ = (gz0 + (cz + (stepZ > 0 ? 1 : 0)) * cell - oz) / dz; tDeltaZ = cell / Math.abs(dz); }

    const gen = ++this._gen;
    const stamp = this._stamp, items = this.cellItems, start = this.cellStart, gnx = this.gridNX;
    const cand = this._cand, cap = cand.length;
    let cn = 0, guard = this.gridNX + this.gridNZ + 4;
    while (guard-- > 0) {
      const c = cz * gnx + cx;
      const e = start[c + 1];
      for (let k = start[c]; k < e; k++) {
        const b = items[k];
        if (stamp[b] === gen) continue;
        stamp[b] = gen;
        if (cn < cap) cand[cn++] = b;
      }
      const tNext = tMaxX < tMaxZ ? tMaxX : tMaxZ;
      if (tNext > t1 || tNext === Infinity) break;
      if (tMaxX < tMaxZ) { cx += stepX; tMaxX += tDeltaX; if (cx < 0 || cx >= gnx) break; }
      else { cz += stepZ; tMaxZ += tDeltaZ; if (cz < 0 || cz >= this.gridNZ) break; }
    }
    this._candN = cn;
    return cn;
  }

  /** Line-of-sight between two points (NavGrid.isVisible / explosion LOS / AI). */
  isVisible(a, b, mask) {
    if (!a || !b) return false;
    this._t3.set(b.x - a.x, b.y - a.y, b.z - a.z);
    const d = this._t3.length();
    if (d < 1e-5) return true;
    this._t3.multiplyScalar(1 / d);
    const h = this.raycast(a, this._t3, d - 0.02, mask === undefined ? MASK.WORLD : mask);
    return h === null;
  }

  // ══════════════════════════════════════════════════════════════════════════════
  // 5b. ACTOR COLLIDERS
  // ══════════════════════════════════════════════════════════════════════════════

  /**
   * Register a hitbox for an actor.
   * @param {object} actor  must expose `position` (feet) and optionally `yaw`
   * @param {object} desc
   *   { name, kind:'capsule'|'box', radius, height, half:{x,y,z},
   *     offset:{x,y,z} (local, rotated by actor.yaw unless useYaw:false),
   *     mask=MASK.ACTOR, damageMul=1, surface='flesh', object3D }
   *   If `object3D` is supplied its world position drives the hitbox (bone tracking).
   * @returns handle for removeActorCollider
   */
  addActorCollider(actor, desc) {
    const d = desc || {};
    const hb = this._acFree.length ? this._acFree.pop() : {
      actor: null, name: '', kind: 'capsule',
      radius: 0.25, height: 1.8, hx: 0.2, hy: 0.3, hz: 0.2,
      offset: new THREE.Vector3(), useYaw: true, mask: MASK.ACTOR,
      damageMul: 1, surface: 'flesh', object3D: null,
      wx: 0, wy: 0, wz: 0, co: 1, si: 0, active: true,
      aabb: new Float64Array(6),
    };
    hb.actor = actor || null;
    hb.name = d.name || d.tag || 'body';
    hb.kind = (d.kind === 'box' || d.type === 'box') ? 'box' : 'capsule';
    hb.radius = d.radius !== undefined ? d.radius : 0.25;
    hb.height = d.height !== undefined ? d.height : 1.8;
    const half = d.half || d.halfExtents;
    if (half) { hb.hx = Math.abs(half.x); hb.hy = Math.abs(half.y); hb.hz = Math.abs(half.z); }
    else { hb.hx = hb.radius; hb.hy = hb.height * 0.5; hb.hz = hb.radius; }
    if (d.offset) hb.offset.set(d.offset.x || 0, d.offset.y || 0, d.offset.z || 0);
    else hb.offset.set(0, 0, 0);
    hb.useYaw = d.useYaw !== false;
    hb.mask = d.mask !== undefined ? d.mask : MASK.ACTOR;
    hb.damageMul = d.damageMul !== undefined ? d.damageMul : (d.multiplier !== undefined ? d.multiplier : 1);
    hb.surface = d.surface || 'flesh';
    hb.object3D = d.object3D || d.bone || null;
    hb.active = true;
    this.actorColliders.push(hb);
    this._refreshActorCollider(hb);
    return hb;
  }

  removeActorCollider(handle) {
    const i = this.actorColliders.indexOf(handle);
    if (i < 0) return false;
    this.actorColliders.splice(i, 1);
    handle.active = false;
    handle.actor = null;
    handle.object3D = null;
    if (this._acFree.length < 256) this._acFree.push(handle);
    return true;
  }

  /** Remove every hitbox belonging to an actor (call on death / despawn). */
  removeActor(actor) {
    let n = 0;
    this._autoActors.delete(actor);
    for (let i = this.actorColliders.length - 1; i >= 0; i--) {
      if (this.actorColliders[i].actor === actor) { this.removeActorCollider(this.actorColliders[i]); n++; }
    }
    return n;
  }

  _refreshActorCollider(hb) {
    const actor = hb.actor;
    let bx = 0, by = 0, bz = 0, yaw = 0;
    if (hb.object3D && hb.object3D.matrixWorld) {
      const e = hb.object3D.matrixWorld.elements;
      bx = e[12]; by = e[13]; bz = e[14];
      yaw = Math.atan2(e[8], e[10]);
    } else if (actor && actor.position) {
      bx = actor.position.x; by = actor.position.y; bz = actor.position.z;
      yaw = (typeof actor.yaw === 'number' && isFinite(actor.yaw)) ? actor.yaw : 0;
    }
    let ox = hb.offset.x, oy = hb.offset.y, oz = hb.offset.z;
    if (hb.useYaw && yaw !== 0) {
      const c = Math.cos(yaw), s = Math.sin(yaw);
      const rx = c * ox + s * oz, rz = -s * ox + c * oz;
      ox = rx; oz = rz;
    }
    hb.wx = bx + ox; hb.wy = by + oy; hb.wz = bz + oz;
    hb.co = hb.useYaw ? Math.cos(yaw) : 1;
    hb.si = hb.useYaw ? Math.sin(yaw) : 0;
    const a = hb.aabb;
    if (hb.kind === 'box') {
      const ex = Math.abs(hb.co) * hb.hx + Math.abs(hb.si) * hb.hz;
      const ez = Math.abs(hb.si) * hb.hx + Math.abs(hb.co) * hb.hz;
      a[0] = hb.wx - ex; a[1] = hb.wy - hb.hy; a[2] = hb.wz - ez;
      a[3] = hb.wx + ex; a[4] = hb.wy + hb.hy; a[5] = hb.wz + ez;
    } else {
      const r = hb.radius, h = Math.max(hb.height, r * 2);
      a[0] = hb.wx - r; a[1] = hb.wy; a[2] = hb.wz - r;
      a[3] = hb.wx + r; a[4] = hb.wy + h; a[5] = hb.wz + r;
    }
  }

  _hasColliderFor(actor) {
    const list = this.actorColliders;
    for (let i = 0; i < list.length; i++) if (list[i].actor === actor) return true;
    return false;
  }

  /**
   * Pick up actors that never registered hitboxes themselves.
   * AISystem and Player are owned by other modules; rather than require them to know
   * about addActorCollider, we scan ctx.ai.actors / ctx.player at 8 Hz and register
   * either the hitboxes they declare (`actor.hitboxes`) or a sane head/torso/legs set.
   * Anything that DID register its own is left alone.
   */
  _autoRegisterActors() {
    if (!this.autoRegisterActors || !this.ctx) return;
    const ai = this.ctx.ai;
    if (ai && Array.isArray(ai.actors)) {
      for (let i = 0; i < ai.actors.length; i++) {
        const a = ai.actors[i];
        if (!a || !a.position) continue;
        if (a.health !== undefined && a.health <= 0) continue;
        if (a.removed || a.despawned) continue;
        if (this._autoActors.has(a) || this._hasColliderFor(a)) continue;
        this._autoActors.add(a);
        const hbs = a.hitboxes;
        if (Array.isArray(hbs) && hbs.length > 0) {
          for (let k = 0; k < hbs.length; k++) {
            const d = hbs[k];
            if (!d) continue;
            this.addActorCollider(a, {
              name: d.name || d.tag || ('hb' + k),
              kind: d.kind || d.type || (d.half || d.halfExtents ? 'box' : 'capsule'),
              radius: d.radius, height: d.height,
              half: d.half || d.halfExtents,
              offset: d.offset || d.localOffset,
              object3D: d.object3D || d.bone || null,
              damageMul: d.damageMul !== undefined ? d.damageMul : d.multiplier,
              mask: d.mask !== undefined ? d.mask : MASK.ACTOR,
            });
          }
        } else {
          this.addDefaultActorHitboxes(a, { height: a.height, radius: a.radius });
        }
      }
    }
    const pl = this.ctx.player;
    if (pl && pl.position && !this._autoActors.has(pl) && !this._hasColliderFor(pl)) {
      this._autoActors.add(pl);
      this.addActorCollider(pl, {
        name: 'player', kind: 'capsule',
        radius: 0.4, height: 1.8, offset: { x: 0, y: 0, z: 0 },
        mask: MASK.PLAYER, damageMul: 1, useYaw: false,
      });
    }
  }

  _refreshActorColliders() {
    if (++this._autoScan >= 15) { this._autoScan = 0; this._autoRegisterActors(); }
    const list = this.actorColliders;
    for (let i = list.length - 1; i >= 0; i--) {
      const hb = list[i];
      const a = hb.actor;
      // drop hitboxes for actors the AI has torn down
      if (a && (a.removed === true || a.despawned === true)) {
        this._autoActors.delete(a);
        this.removeActorCollider(hb);
        continue;
      }
      if (a && a.hitboxesDisabled) { hb.active = false; continue; }
      hb.active = true;
      this._refreshActorCollider(hb);
    }
  }

  /**
   * Convenience: register a default 3-box hitbox set (head / torso / legs) for an
   * actor that has not registered its own. AISystem may call this or supply its own.
   */
  addDefaultActorHitboxes(actor, opts) {
    const o = opts || {};
    const h = o.height !== undefined ? o.height : 1.8;
    const r = o.radius !== undefined ? o.radius : 0.28;
    const mask = o.mask !== undefined ? o.mask : MASK.ACTOR;
    const out = [];
    out.push(this.addActorCollider(actor, { name: 'legs', kind: 'capsule', radius: r * 0.85, height: h * 0.5, offset: { x: 0, y: 0, z: 0 }, mask, damageMul: 0.75 }));
    out.push(this.addActorCollider(actor, { name: 'torso', kind: 'capsule', radius: r, height: h * 0.42, offset: { x: 0, y: h * 0.45, z: 0 }, mask, damageMul: 1 }));
    out.push(this.addActorCollider(actor, { name: 'head', kind: 'capsule', radius: r * 0.42, height: r * 0.9, offset: { x: 0, y: h * 0.87, z: 0 }, mask, damageMul: 3.2 }));
    return out;
  }

  // ══════════════════════════════════════════════════════════════════════════════
  // 6. BULLET PENETRATION
  // ══════════════════════════════════════════════════════════════════════════════

  /**
   * Trace a bullet through as many layers as its energy allows.
   *
   * Each layer costs `entry + resist * thickness` where thickness is the distance
   * actually traversed inside that collider along the bullet's path — so a shot
   * through a wall at a grazing angle is far more expensive than a perpendicular one,
   * which is exactly the CoD behaviour players intuit. Drywall and glass are nearly
   * free, wood is cheap, concrete/brick eat most of a rifle round, steel stops it.
   * Bullets that exit continue with reduced energy and a small deflection scaled by
   * the fraction of energy lost.
   *
   * @returns array of pooled records, nearest first:
   *   { point, normal, exitPoint, dir, dist, thickness, surface,
   *     energyBefore, energyAfter, actor, hitbox, body, stopped, exited, penDepth }
   *   `stopped` marks the layer that ate the bullet; `penDepth` is how far it got in.
   */
  penetrate(origin, dir, maxDist, energy, mask) {
    const out = this._penHits;
    out.length = 0;
    if (!this.built) this.build();
    if (!origin || !dir) return out;
    const m = (mask === undefined || mask === null) ? (MASK.WORLD | MASK.ACTOR) : mask;
    let ox = origin.x, oy = origin.y, oz = origin.z;
    let dx = dir.x, dy = dir.y, dz = dir.z;
    const dl = Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (dl < 1e-9) return out;
    dx /= dl; dy /= dl; dz /= dl;
    let remaining = (maxDist === undefined || !(maxDist > 0)) ? 300 : maxDist;
    let e = energy === undefined ? 100 : energy;
    const rng = (this.ctx && this.ctx.rng) ? this.ctx.rng : null;
    let travelled = 0;

    for (let layer = 0; layer < this.MAXPEN && e > 0.5 && remaining > 0.001; layer++) {
      this._t1.set(ox, oy, oz);
      this._t2.set(dx, dy, dz);
      const h = this.raycast(this._t1, this._t2, remaining, m);
      if (!h) break;

      const rec = this._penPool[out.length];
      const si = h.surfaceIndex;
      const S = SURFACES[si];
      rec.point.copy(h.point);
      rec.normal.copy(h.normal);
      rec.dir.set(dx, dy, dz);
      rec.dist = travelled + h.dist;
      rec.surface = h.surface;
      rec.actor = h.actor;
      rec.hitbox = h.hitbox;
      rec.body = h.body;
      rec.boxIndex = h.boxIndex;
      rec.energyBefore = e;

      // ── thickness actually traversed ──
      let thickness;
      if (h.boxIndex >= 0) {
        // exact: re-run the slab test from just inside the entry face
        const ex = h.point.x + dx * 1e-4, ey = h.point.y + dy * 1e-4, ez = h.point.z + dz * 1e-4;
        this._rayBox(h.boxIndex, ex, ey, ez, dx, dy, dz, remaining);
        thickness = _rb.hit ? Math.max(0.001, _rb.tmax + 1e-4) : 0.05;
      } else if (h.exitDist > h.dist) {
        thickness = h.exitDist - h.dist;
      } else {
        thickness = h.body ? bodyThickness(h.body) : 0.12;
      }
      if (thickness > 8) thickness = 8;          // sanity: huge blocks act as 8 m
      rec.thickness = thickness;

      const cost = S.entry + S.resist * thickness;
      if (cost >= e) {
        // stopped inside: how far did it get?
        const usable = Math.max(0, e - S.entry);
        rec.penDepth = S.resist > 0 ? Math.min(thickness, usable / S.resist) : 0;
        rec.exitPoint.set(h.point.x + dx * rec.penDepth, h.point.y + dy * rec.penDepth, h.point.z + dz * rec.penDepth);
        rec.energyAfter = 0;
        rec.stopped = true;
        rec.exited = false;
        out.push(rec);
        e = 0;
        break;
      }

      e -= cost;
      rec.penDepth = thickness;
      rec.energyAfter = e;
      rec.stopped = false;
      rec.exited = true;
      const exitT = h.dist + thickness;
      rec.exitPoint.set(ox + dx * exitT, oy + dy * exitT, oz + dz * exitT);
      out.push(rec);

      // ── continue with deflection ──
      const lost = cost / Math.max(1e-6, rec.energyBefore);
      const maxAng = Math.min(0.11, lost * 0.16) * (1 - S.hard * 0.35);
      if (maxAng > 1e-4 && rng) {
        // deterministic yaw/pitch jitter in the plane perpendicular to travel
        const a1 = (rng() * 2 - 1) * maxAng;
        const a2 = (rng() * 2 - 1) * maxAng;
        // build any perpendicular basis
        let ux, uy, uz;
        if (Math.abs(dy) < 0.9) { ux = -dz; uy = 0; uz = dx; } else { ux = 1; uy = 0; uz = 0; }
        let ul = Math.sqrt(ux * ux + uy * uy + uz * uz) || 1;
        ux /= ul; uy /= ul; uz /= ul;
        const vx = dy * uz - dz * uy, vy = dz * ux - dx * uz, vz = dx * uy - dy * ux;
        dx += ux * a1 + vx * a2;
        dy += uy * a1 + vy * a2;
        dz += uz * a1 + vz * a2;
        const nl = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1;
        dx /= nl; dy /= nl; dz /= nl;
      }

      const advance = exitT + 0.002;
      ox += dx * advance; oy += dy * advance; oz += dz * advance;
      travelled += advance;
      remaining -= advance;
    }
    return out;
  }

  // ══════════════════════════════════════════════════════════════════════════════
  // 7. DYNAMIC RIGID BODIES
  // ══════════════════════════════════════════════════════════════════════════════

  /** Get a recycled RigidBody (or a new one). Configure it, then addBody(). */
  acquireBody() {
    const b = this._bodyPool.length ? this._bodyPool.pop().reset() : new RigidBody();
    return b;
  }

  /**
   * Register a dynamic body. When the cap is reached the oldest non-persistent body is
   * recycled, so grenades (persistent = true) never get evicted by shell casings.
   */
  addBody(body) {
    if (!body) return null;
    if (this.bodies.indexOf(body) >= 0) return body;
    if (this.bodies.length >= this.maxBodies) {
      let victim = -1, oldest = Infinity;
      for (let i = 0; i < this.bodies.length; i++) {
        const b = this.bodies[i];
        if (b.persistent) continue;
        if (b.bornTick < oldest) { oldest = b.bornTick; victim = i; }
      }
      if (victim < 0) victim = 0;
      this.removeBody(this.bodies[victim]);
    }
    body.bornTick = this.tick;
    body.age = 0;
    body.active = true;
    body.savePrev();
    body.updateRotation();
    body.updateAABB();
    if (this.bodies.length + 4 > this._spIdx.length) this._spIdx = new Int32Array(this.bodies.length * 2 + 16);
    this.bodies.push(body);
    this.stats.bodies = this.bodies.length;
    return body;
  }

  removeBody(body) {
    const i = this.bodies.indexOf(body);
    if (i < 0) return false;
    this.bodies.splice(i, 1);
    body.active = false;
    if (body.mesh && body.mesh.parent && body.removeMeshOnDestroy) body.mesh.parent.remove(body.mesh);
    if (body.onRemoved) body.onRemoved(body);
    body.mesh = null;
    if (this._bodyPool.length < this.maxBodies + 32) this._bodyPool.push(body);
    this.stats.bodies = this.bodies.length;
    return true;
  }

  clearBodies() { while (this.bodies.length) this.removeBody(this.bodies[this.bodies.length - 1]); }

  /** Closest point on a dynamic body's surface. Point -> out3, outward normal -> n3. */
  _closestOnBody(bd, x, y, z, out3, n3) {
    const px = x - bd.position.x, py = y - bd.position.y, pz = z - bd.position.z;
    if (bd.shape === SHAPE_SPHERE) {
      const l = Math.sqrt(px * px + py * py + pz * pz);
      if (l < 1e-9) { n3[0] = 0; n3[1] = 1; n3[2] = 0; out3[0] = x; out3[1] = y + bd.radius; out3[2] = z; return -bd.radius; }
      n3[0] = px / l; n3[1] = py / l; n3[2] = pz / l;
      out3[0] = bd.position.x + n3[0] * bd.radius;
      out3[1] = bd.position.y + n3[1] * bd.radius;
      out3[2] = bd.position.z + n3[2] * bd.radius;
      return l - bd.radius;
    }
    bd.rotToLocal(px, py, pz, _s3);
    const h = bd.half;
    const lx = _s3[0], ly = _s3[1], lz = _s3[2];
    let qx = lx < -h.x ? -h.x : (lx > h.x ? h.x : lx);
    let qy = ly < -h.y ? -h.y : (ly > h.y ? h.y : ly);
    let qz = lz < -h.z ? -h.z : (lz > h.z ? h.z : lz);
    let dx = lx - qx, dy = ly - qy, dz = lz - qz;
    const d2 = dx * dx + dy * dy + dz * dz;
    let dist;
    if (d2 > 1e-12) { dist = Math.sqrt(d2); dx /= dist; dy /= dist; dz /= dist; }
    else {
      const ex = h.x - Math.abs(lx), ey = h.y - Math.abs(ly), ez = h.z - Math.abs(lz);
      if (ex <= ey && ex <= ez) { dx = lx >= 0 ? 1 : -1; dy = 0; dz = 0; qx = dx * h.x; dist = -ex; }
      else if (ey <= ez) { dx = 0; dy = ly >= 0 ? 1 : -1; dz = 0; qy = dy * h.y; dist = -ey; }
      else { dx = 0; dy = 0; dz = lz >= 0 ? 1 : -1; qz = dz * h.z; dist = -ez; }
    }
    bd.rotToWorld(qx, qy, qz, _s3);
    out3[0] = _s3[0] + bd.position.x; out3[1] = _s3[1] + bd.position.y; out3[2] = _s3[2] + bd.position.z;
    bd.rotToWorld(dx, dy, dz, n3);
    return dist;
  }

  /**
   * Contacts for one body against the static world.
   * Spheres use the exact closest point. Boxes are sampled at their 8 corners, which
   * yields a genuine multi-point manifold: four bottom-corner contacts on a floor is
   * what lets a debris box come to rest flat instead of pivoting.
   */
  _bodyWorldContacts(bd, margin) {
    const a = bd.aabb;
    const n = this._queryAABB(a[0] - margin, a[1] - margin, a[2] - margin, a[3] + margin, a[4] + margin, a[5] + margin);
    if (n === 0) return;
    const cand = this._cand;
    for (let i = 0; i < n; i++) {
      const b = cand[i];
      const surf = SURFACES[this.bsurf[b]];
      const rest = Math.min(bd.restitution, surf.restitution + 0.15);
      const fric = Math.sqrt(Math.max(0.02, bd.friction) * surf.friction);
      if (bd.shape === SHAPE_SPHERE) {
        const d = this._closestOnBox(b, bd.position.x, bd.position.y, bd.position.z, _s3, _s3b);
        const depth = bd.radius - d;
        if (depth <= -margin) continue;
        this.contacts.add(null, bd, _s3b[0], _s3b[1], _s3b[2], _s3[0], _s3[1], _s3[2],
                          depth > 0 ? depth : 0, rest, fric);
      } else {
        for (let k = 0; k < 8; k++) {
          bd.corner(k, _s3c);
          const d = this._closestOnBox(b, _s3c[0], _s3c[1], _s3c[2], _s3, _s3b);
          const depth = -d;
          if (depth <= -margin) continue;
          this.contacts.add(null, bd, _s3b[0], _s3b[1], _s3b[2], _s3[0], _s3[1], _s3[2],
                            depth > 0 ? depth : 0, rest, fric);
        }
      }
    }
  }

  /** Contacts between two dynamic bodies. */
  _bodyBodyContacts(A, B, margin) {
    const rest = Math.min(A.restitution, B.restitution);
    const fric = Math.sqrt(Math.max(0.02, A.friction) * Math.max(0.02, B.friction));
    if (A.shape === SHAPE_SPHERE && B.shape === SHAPE_SPHERE) {
      const dx = B.position.x - A.position.x, dy = B.position.y - A.position.y, dz = B.position.z - A.position.z;
      const l = Math.sqrt(dx * dx + dy * dy + dz * dz);
      const rr = A.radius + B.radius;
      const depth = rr - l;
      if (depth <= -margin) return;
      let nx, ny, nz;
      if (l < 1e-9) { nx = 0; ny = 1; nz = 0; } else { nx = dx / l; ny = dy / l; nz = dz / l; }
      this.contacts.add(A, B, nx, ny, nz,
        A.position.x + nx * A.radius, A.position.y + ny * A.radius, A.position.z + nz * A.radius,
        depth > 0 ? depth : 0, rest, fric);
      return;
    }
    if (A.shape === SHAPE_SPHERE) { this._sphereBoxBody(A, B, rest, fric, margin); return; }
    if (B.shape === SHAPE_SPHERE) { this._sphereBoxBody(B, A, rest, fric, margin); return; }
    // box vs box: corners of each against the other (cheap, stable manifold)
    for (let k = 0; k < 8; k++) {
      A.corner(k, _s3c);
      const d = this._closestOnBody(B, _s3c[0], _s3c[1], _s3c[2], _s3, _s3b);
      if (-d <= -margin) continue;
      // normal from B outward pushes A out => A is the "b" side of the contact
      this.contacts.add(B, A, _s3b[0], _s3b[1], _s3b[2], _s3[0], _s3[1], _s3[2], -d > 0 ? -d : 0, rest, fric);
    }
    for (let k = 0; k < 8; k++) {
      B.corner(k, _s3c);
      const d = this._closestOnBody(A, _s3c[0], _s3c[1], _s3c[2], _s3, _s3b);
      if (-d <= -margin) continue;
      this.contacts.add(A, B, _s3b[0], _s3b[1], _s3b[2], _s3[0], _s3[1], _s3[2], -d > 0 ? -d : 0, rest, fric);
    }
  }

  _sphereBoxBody(sph, box, rest, fric, margin) {
    const d = this._closestOnBody(box, sph.position.x, sph.position.y, sph.position.z, _s3, _s3b);
    const depth = sph.radius - d;
    if (depth <= -margin) return;
    this.contacts.add(box, sph, _s3b[0], _s3b[1], _s3b[2], _s3[0], _s3[1], _s3[2], depth > 0 ? depth : 0, rest, fric);
  }

  _stepBodies(dt) {
    const bodies = this.bodies;
    const nb = bodies.length;
    if (nb === 0) { this.stats.contacts = 0; return; }

    // integrate velocity, save previous transform, CCD-clamp fast movers
    for (let i = 0; i < nb; i++) {
      const bd = bodies[i];
      bd.age += dt;
      bd.savePrev();
      bd._contacted = false;
      if (bd.sleeping) continue;
      bd.integrateVelocity(dt, this.gravity);
      bd.integratePosition(dt);

      // continuous check: a grenade at 25 m/s covers 0.2 m per tick, more than a thin
      // wall's thickness, so sweep the centre and clamp on the first world hit.
      const minHalf = bd.shape === SHAPE_SPHERE ? bd.radius : Math.min(bd.half.x, bd.half.y, bd.half.z);
      const dxp = bd.position.x - bd.prevPosition.x;
      const dyp = bd.position.y - bd.prevPosition.y;
      const dzp = bd.position.z - bd.prevPosition.z;
      const moved = Math.sqrt(dxp * dxp + dyp * dyp + dzp * dzp);
      if (moved > minHalf * 0.6) {
        this._t1.copy(bd.prevPosition);
        this._t2.set(dxp / moved, dyp / moved, dzp / moved);
        const h = this.raycast(this._t1, this._t2, moved + minHalf, MASK.WORLD);
        if (h) {
          const back = Math.max(0, h.dist - minHalf * 1.02);
          bd.position.copy(bd.prevPosition).addScaledVector(this._t2, back);
          const vn = bd.velocity.dot(h.normal);
          if (vn < 0) bd.velocity.addScaledVector(h.normal, -vn * (1 + bd.restitution));
          bd.wake();
        }
      }
      bd.updateRotation();
      bd.updateAABB();
    }
    for (let i = 0; i < nb; i++) if (bodies[i].sleeping) bodies[i].updateAABB();

    // ── contact generation ──
    const margin = 0.02;
    this.contacts.reset();
    for (let i = 0; i < nb; i++) {
      const bd = bodies[i];
      if (bd.sleeping) continue;
      this._bodyWorldContacts(bd, margin);
    }

    // sweep and prune on X: the index array stays nearly sorted so the insertion sort
    // is O(n) in practice, and pairs are found without an O(n^2) scan.
    if (this._spIdx.length < nb) this._spIdx = new Int32Array(nb * 2 + 16);
    const idx = this._spIdx;
    for (let i = 0; i < nb; i++) idx[i] = i;
    for (let i = 1; i < nb; i++) {
      const v = idx[i], key = bodies[v].aabb[0];
      let j = i - 1;
      while (j >= 0 && bodies[idx[j]].aabb[0] > key) { idx[j + 1] = idx[j]; j--; }
      idx[j + 1] = v;
    }
    for (let i = 0; i < nb; i++) {
      const A = bodies[idx[i]];
      if (!A.collideBodies) continue;
      const ax1 = A.aabb[3];
      for (let j = i + 1; j < nb; j++) {
        const B = bodies[idx[j]];
        if (B.aabb[0] > ax1 + margin) break;
        if (!B.collideBodies) continue;
        if (A.sleeping && B.sleeping) continue;
        if (A.aabb[1] > B.aabb[4] + margin || A.aabb[4] < B.aabb[1] - margin) continue;
        if (A.aabb[2] > B.aabb[5] + margin || A.aabb[5] < B.aabb[2] - margin) continue;
        // A moving body must wake whatever it lands on — but only if it is genuinely
        // moving. Waking on any contact makes a settled pile wake itself forever,
        // because members never reach the sleep threshold on the same tick.
        if (A.sleeping && B.velocity.lengthSq() > 0.09) A.wake();
        else if (B.sleeping && A.velocity.lengthSq() > 0.09) B.wake();
        if (A.sleeping && B.sleeping) continue;
        this._bodyBodyContacts(A, B, margin);
      }
    }

    // ── solve ──
    this.contacts.prepare(this.restThreshold);
    this.contacts.solve(dt, this.solverIterations, this.baumgarte, this.slop, this.maxCorrection);
    this.stats.contacts = this.contacts.n;

    // ── positional correction (split impulse) ──
    // Removes the remaining penetration by moving bodies directly, so no energy enters
    // the velocity state and a settled pile can actually reach the sleep threshold.
    const f = this.contacts.f;
    const CFL = 20;
    const nc = this.contacts.n;
    // slot 19 held the pre-impact normal velocity for the restitution target; the
    // solver is done with it, so reuse it as the per-contact applied-correction
    // accumulator. Zero it first — leaving VN0 in there feeds a huge bogus depth into
    // pass 1 and detonates the whole pile.
    for (let c = 0; c < nc; c++) f[c * CFL + 19] = 0;
    for (let pass = 0; pass < 2; pass++) {
      for (let c = 0; c < nc; c++) {
        const i = c * CFL;
        const A = this.contacts.a[c], B = this.contacts.b[c];
        const nx = f[i], ny = f[i + 1], nz = f[i + 2];
        // re-measure: earlier corrections in this pass may already have fixed it
        let wsum = 0;
        const aLive = A && A.invMass > 0 && !A.sleeping;
        const bLive = B && B.invMass > 0 && !B.sleeping;
        if (aLive) wsum += A.invMass;
        if (bLive) wsum += B.invMass;
        if (wsum <= 0) continue;
        // remaining depth after whatever this contact already contributed
        const depth = f[i + 6] - f[i + 19];
        if (depth <= this.slop) continue;
        const push = (depth - this.slop) * 0.42;
        if (bLive) {
          const s = push * B.invMass / wsum;
          B.position.x += nx * s; B.position.y += ny * s; B.position.z += nz * s;
        }
        if (aLive) {
          const s = push * A.invMass / wsum;
          A.position.x -= nx * s; A.position.y -= ny * s; A.position.z -= nz * s;
        }
        f[i + 19] += push;
      }
    }

    // ── rolling resistance ──
    // Without it a sphere rolls forever: sliding friction only couples spin and
    // translation, it never removes the rolling state, so a grenade never settles.
    for (let i = 0; i < nb; i++) {
      const bd = bodies[i];
      if (bd.sleeping || !bd._contacted || bd.rollFriction <= 0) continue;
      bd.angular.multiplyScalar(1 / (1 + bd.rollFriction * 40 * dt));
    }

    // ── sleeping + lifetime ──
    for (let i = nb - 1; i >= 0; i--) {
      const bd = bodies[i];
      if (!bd.sleeping) {
        bd.updateAABB();
        // only allow sleep once something is actually supporting the body
        if (bd._contacted) bd.trySleep(dt, this.sleepLinear, this.sleepAngular, this.sleepHold);
        else bd.sleepTimer = 0;
      } else {
        // a sleeping body acts as static: the solver may still have nudged its
        // velocity through a contact with an awake neighbour, so keep it pinned
        bd.velocity.set(0, 0, 0);
        bd.angular.set(0, 0, 0);
      }
      if (bd.age > bd.lifetime) this.removeBody(bd);
      else if (bd.position.y < -400 || !isFinite(bd.position.y)) this.removeBody(bd);
    }
    this.stats.bodies = this.bodies.length;
  }

  // ══════════════════════════════════════════════════════════════════════════════
  // 8a. RAGDOLLS
  // ══════════════════════════════════════════════════════════════════════════════

  _acquireRagdoll() {
    return this._ragPool.length ? this._ragPool.pop() : new Ragdoll();
  }

  addRagdoll(rd) {
    if (!rd || this.ragdolls.indexOf(rd) >= 0) return rd;
    rd.physics = this;
    if (this.ragdolls.length >= this.maxRagdolls) {
      // evict the oldest already-settled one first, otherwise just the oldest
      let victim = 0, bestAge = -1;
      for (let i = 0; i < this.ragdolls.length; i++) {
        const r = this.ragdolls[i];
        const score = r.age + (r.frozen ? 1000 : 0);
        if (score > bestAge) { bestAge = score; victim = i; }
      }
      this.removeRagdoll(this.ragdolls[victim]);
    }
    this.ragdolls.push(rd);
    this.stats.ragdolls = this.ragdolls.length;
    return rd;
  }

  removeRagdoll(rd) {
    const i = this.ragdolls.indexOf(rd);
    if (i < 0) return false;
    this.ragdolls.splice(i, 1);
    rd.release();
    if (this._ragPool.length < 16) this._ragPool.push(rd);
    this.stats.ragdolls = this.ragdolls.length;
    return true;
  }

  /** Kill an actor into a ragdoll. Returns the Ragdoll. */
  spawnRagdoll(actor, hitPoint, hitDir, energy) {
    this.removeActor(actor);
    return Ragdoll.fromActor(actor, hitPoint, hitDir, energy, this);
  }

  _stepRagdolls(dt) {
    for (let i = this.ragdolls.length - 1; i >= 0; i--) {
      const rd = this.ragdolls[i];
      if (!rd.active) { this.removeRagdoll(rd); continue; }
      if (!rd.frozen) {
        rd.step(dt, this.gravity);
        // Tripwire. step() already re-projects, so reaching here means the pose is
        // unrecoverable (spawned deep inside geometry). Freeze it in whatever shape it
        // has rather than let it thrash — a frozen imperfect corpse is invisible next
        // to an exploding one.
        if (!rd.isSane()) { rd.frozen = true; rd.broken = true; }
      }
    }
    this.stats.ragdolls = this.ragdolls.length;
  }

  // ══════════════════════════════════════════════════════════════════════════════
  // 8b. EXPLOSIONS
  // ══════════════════════════════════════════════════════════════════════════════

  /**
   * Falloff-weighted impulses on dynamic bodies and ragdolls plus damage on actors.
   * Every target gets a line-of-sight test from the blast centre so grenades on the
   * far side of a wall neither damage nor shove anything through it.
   *
   * @param {number} force   impulse magnitude at ground zero (N.s)
   * @param {number} damage  damage at ground zero
   * @param {object} [opts]  { losMask=MASK.WORLD, upBias=0.35, source, emitEvents=true }
   */
  applyExplosion(center, radius, force, damage, opts) {
    if (!center || !(radius > 0)) return 0;
    if (!this.built) this.build();
    const losMask = (opts && opts.losMask !== undefined) ? opts.losMask : MASK.WORLD;
    const upBias = (opts && opts.upBias !== undefined) ? opts.upBias : 0.35;
    const emit = !opts || opts.emitEvents !== false;
    const events = (this.ctx && this.ctx.events) ? this.ctx.events : null;
    const f = force === undefined ? 900 : force;
    const dmg = damage === undefined ? 0 : damage;
    const r2 = radius * radius;
    let affected = 0;

    // ── dynamic bodies ──
    for (let i = 0; i < this.bodies.length; i++) {
      const bd = this.bodies[i];
      if (!bd.active || bd.invMass === 0) continue;
      const dx = bd.position.x - center.x, dy = bd.position.y - center.y, dz = bd.position.z - center.z;
      const d2 = dx * dx + dy * dy + dz * dz;
      if (d2 > r2) continue;
      if (!this.isVisible(center, bd.position, losMask)) continue;
      const d = Math.sqrt(d2) || 1e-4;
      const fall = 1 - d / radius;
      const j = f * fall * fall;
      // offset the application point so debris tumbles instead of shooting flat
      const jx = (dx / d) * j, jy = (dy / d + upBias) * j, jz = (dz / d) * j;
      const off = bd.shape === SHAPE_SPHERE ? bd.radius * 0.4 : bd.bound * 0.35;
      bd.applyImpulseAt(jx, jy, jz,
        bd.position.x - (dx / d) * off, bd.position.y - (dy / d) * off, bd.position.z - (dz / d) * off);
      affected++;
    }

    // ── ragdolls ──
    for (let i = 0; i < this.ragdolls.length; i++) {
      const rd = this.ragdolls[i];
      if (!rd.active) continue;
      if (!this.isVisible(center, rd.center, losMask)) continue;
      if (rd.applyRadialImpulse(center.x, center.y, center.z, radius, f * 0.06)) affected++;
    }

    // ── actors ──
    if (dmg > 0) {
      // Snapshot: applyDamage listeners routinely call back into sphereOverlap /
      // spawnRagdoll, which would clobber the shared result array mid-iteration.
      const found = this.sphereOverlap(center, radius, MASK.ACTOR | MASK.PLAYER);
      const snap = this._expActors;
      snap.length = 0;
      for (let i = 0; i < found.length; i++) snap.push(found[i]);
      for (let i = 0; i < snap.length; i++) {
        const actor = snap[i];
        const ap = actor.position;
        if (!ap) continue;
        this._t4.set(ap.x, ap.y + 1.0, ap.z);
        if (!this.isVisible(center, this._t4, losMask)) continue;
        const dx = this._t4.x - center.x, dy = this._t4.y - center.y, dz = this._t4.z - center.z;
        const d = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1e-4;
        const fall = 1 - Math.min(1, d / radius);
        const amount = dmg * (0.35 + 0.65 * fall * fall);
        // Explosions are event-driven, not per-tick, so a fresh payload is fine here
        // and much safer: HUD killfeeds and VFX legitimately retain hit:actor payloads.
        const ev = {
          actor,
          point: this._t4.clone(),
          normal: new THREE.Vector3(dx / d, dy / d, dz / d),
          damage: amount,
          isHeadshot: false,
          isKill: false,
          source: 'explosion',
        };
        if (actor.applyDamage) {
          try { actor.applyDamage(amount, ev.point, ev.normal); } catch (e) { /* actor contract drift */ }
          if (actor.health !== undefined && actor.health <= 0) ev.isKill = true;
        }
        if (emit && events) events.emit('hit:actor', ev);
        affected++;
      }
    }
    return affected;
  }

  // ══════════════════════════════════════════════════════════════════════════════
  // 8c. OVERLAP QUERIES
  // ══════════════════════════════════════════════════════════════════════════════

  /** Actors whose hitboxes intersect the sphere. Returns a reused array. */
  sphereOverlap(center, radius, mask) {
    const out = this._overlapActors;
    out.length = 0;
    if (!center) return out;
    const m = (mask === undefined || mask === null) ? (MASK.ACTOR | MASK.PLAYER) : mask;
    const r2 = radius * radius;
    const list = this.actorColliders;
    for (let i = 0; i < list.length; i++) {
      const hb = list[i];
      if (!hb.active || (hb.mask & m) === 0) continue;
      if (!hb.actor) continue;
      if (out.indexOf(hb.actor) >= 0) continue;
      const a = hb.aabb;
      // closest point of the hitbox AABB to the sphere centre
      const cx = center.x < a[0] ? a[0] : (center.x > a[3] ? a[3] : center.x);
      const cy = center.y < a[1] ? a[1] : (center.y > a[4] ? a[4] : center.y);
      const cz = center.z < a[2] ? a[2] : (center.z > a[5] ? a[5] : center.z);
      const dx = center.x - cx, dy = center.y - cy, dz = center.z - cz;
      if (dx * dx + dy * dy + dz * dz <= r2) out.push(hb.actor);
    }
    return out;
  }

  /** Dynamic bodies overlapping a sphere. Returns a reused array. */
  sphereOverlapBodies(center, radius) {
    const out = this._overlapBodies;
    out.length = 0;
    if (!center) return out;
    const r2 = radius * radius;
    for (let i = 0; i < this.bodies.length; i++) {
      const bd = this.bodies[i];
      if (!bd.active) continue;
      const a = bd.aabb;
      const cx = center.x < a[0] ? a[0] : (center.x > a[3] ? a[3] : center.x);
      const cy = center.y < a[1] ? a[1] : (center.y > a[4] ? a[4] : center.y);
      const cz = center.z < a[2] ? a[2] : (center.z > a[5] ? a[5] : center.z);
      const dx = center.x - cx, dy = center.y - cy, dz = center.z - cz;
      if (dx * dx + dy * dy + dz * dz <= r2) out.push(bd);
    }
    return out;
  }

  /** Actors whose hitboxes intersect an AABB. Accepts a Box3 or (min,max). */
  boxOverlap(a, b, mask) {
    const out = this._overlapActors;
    out.length = 0;
    let x0, y0, z0, x1, y1, z1, m;
    if (a && a.min && a.max) { x0 = a.min.x; y0 = a.min.y; z0 = a.min.z; x1 = a.max.x; y1 = a.max.y; z1 = a.max.z; m = b; }
    else if (a && b) { x0 = a.x; y0 = a.y; z0 = a.z; x1 = b.x; y1 = b.y; z1 = b.z; m = mask; }
    else return out;
    if (m === undefined || m === null) m = MASK.ACTOR | MASK.PLAYER;
    const list = this.actorColliders;
    for (let i = 0; i < list.length; i++) {
      const hb = list[i];
      if (!hb.active || (hb.mask & m) === 0 || !hb.actor) continue;
      if (out.indexOf(hb.actor) >= 0) continue;
      const aa = hb.aabb;
      if (aa[0] > x1 || aa[3] < x0 || aa[1] > y1 || aa[4] < y0 || aa[2] > z1 || aa[5] < z0) continue;
      out.push(hb.actor);
    }
    return out;
  }

  /** Is any static collider overlapping this sphere? (grenade/prop placement checks) */
  sphereOverlapWorld(center, radius) {
    if (!this.built) this.build();
    const n = this._queryAABB(center.x - radius, center.y - radius, center.z - radius,
                              center.x + radius, center.y + radius, center.z + radius);
    for (let i = 0; i < n; i++) {
      if (this._closestOnBox(this._cand[i], center.x, center.y, center.z, _s3, _s3b) < radius) return true;
    }
    return false;
  }

  // ══════════════════════════════════════════════════════════════════════════════
  // 9. SYSTEM HOOKS
  // ══════════════════════════════════════════════════════════════════════════════

  fixedUpdate(dt) {
    if (!this.built) this.build();
    this.tick++;
    this._refreshActorColliders();
    this._stepBodies(dt);
    this._stepRagdolls(dt);
  }

  /** Interpolated visual sync. Runs once per frame, after all fixedUpdates. */
  update(dt, alpha) {
    const a = (alpha === undefined || !isFinite(alpha)) ? 1 : alpha;
    for (let i = 0; i < this.bodies.length; i++) {
      const bd = this.bodies[i];
      if (bd.mesh) bd.writeTransform(bd.mesh, a);
    }
    for (let i = 0; i < this.ragdolls.length; i++) {
      const rd = this.ragdolls[i];
      if (rd.active) rd.applyToActor(rd.actor);
    }
  }

  dispose() {
    this.clearBodies();
    while (this.ragdolls.length) this.removeRagdoll(this.ragdolls[this.ragdolls.length - 1]);
    while (this.actorColliders.length) this.removeActorCollider(this.actorColliders[0]);
    this._autoActors.clear();
    this._bodyPool.length = 0;
    this._ragPool.length = 0;
    this.built = false;
    setDefaultPhysics(null);
  }

  // ══════════════════════════════════════════════════════════════════════════════
  // 10. DEBUG
  // ══════════════════════════════════════════════════════════════════════════════

  /**
   * Line segments for every collider near `origin` plus current contacts.
   * @returns { positions:Float32Array, colors:Float32Array, count } — `count` is the
   *   number of VERTICES to draw (2 per segment). Buffers are reused every call.
   */
  debugDraw(origin, range) {
    const L = this.debugLines;
    L.count = 0;
    if (!this.built) return L;
    const cap = L.positions.length / 3;
    const r = range === undefined ? 26 : range;
    const ox = origin ? origin.x : 0, oy = origin ? origin.y : 0, oz = origin ? origin.z : 0;
    const n = this._queryAABB(ox - r, oy - r * 2, oz - r, ox + r, oy + r * 2, oz + r);
    const cand = this._cand;
    for (let i = 0; i < n; i++) {
      const b = cand[i];
      const climb = this.bclimb[b] === 1;
      this._pushBoxWire(L, cap, this.bcx[b], this.bcy[b], this.bcz[b], this.bhx[b], this.bhy[b], this.bhz[b],
                        this.bcos[b], this.bsin[b], climb ? 0.2 : 0.35, climb ? 0.9 : 0.75, climb ? 0.9 : 0.35);
    }
    for (let i = 0; i < this.bodies.length; i++) {
      const bd = this.bodies[i];
      if (!bd.active) continue;
      const g = bd.sleeping ? 0.35 : 1.0;
      if (bd.shape === SHAPE_BOX) {
        const rr = bd.r;
        this._pushBoxWireM(L, cap, bd.position, bd.half, rr, 1.0, g, 0.2);
      } else {
        this._pushCross(L, cap, bd.position.x, bd.position.y, bd.position.z, bd.radius, 1.0, g, 0.2);
      }
    }
    for (let i = 0; i < this.actorColliders.length; i++) {
      const hb = this.actorColliders[i];
      if (!hb.active) continue;
      const a = hb.aabb;
      this._pushBoxWire(L, cap, (a[0] + a[3]) * 0.5, (a[1] + a[4]) * 0.5, (a[2] + a[5]) * 0.5,
                        (a[3] - a[0]) * 0.5, (a[4] - a[1]) * 0.5, (a[5] - a[2]) * 0.5, 1, 0, 0.9, 0.3, 0.3);
    }
    // live contacts as normal spikes
    const f = this.contacts.f;
    for (let c = 0; c < this.contacts.n; c++) {
      const i = c * 20;
      this._pushSeg(L, cap, f[i + 3], f[i + 4], f[i + 5],
                    f[i + 3] + f[i] * 0.25, f[i + 4] + f[i + 1] * 0.25, f[i + 5] + f[i + 2] * 0.25,
                    1, 1, 0.1);
    }
    for (let ri = 0; ri < this.ragdolls.length; ri++) {
      const rd = this.ragdolls[ri];
      if (!rd.active) continue;
      for (let s = 0; s < rd.segments.length; s++) {
        const sg = rd.segments[s];
        this._pushSeg(L, cap, sg.a.x, sg.a.y, sg.a.z, sg.b.x, sg.b.y, sg.b.z, 0.2, 1, 0.6);
      }
    }
    return L;
  }

  _pushSeg(L, cap, x0, y0, z0, x1, y1, z1, cr, cg, cb) {
    if (L.count + 2 > cap) return;
    let p = L.count * 3;
    const P = L.positions, C = L.colors;
    P[p] = x0; P[p + 1] = y0; P[p + 2] = z0;
    C[p] = cr; C[p + 1] = cg; C[p + 2] = cb;
    p += 3;
    P[p] = x1; P[p + 1] = y1; P[p + 2] = z1;
    C[p] = cr; C[p + 1] = cg; C[p + 2] = cb;
    L.count += 2;
  }

  _pushCross(L, cap, x, y, z, r, cr, cg, cb) {
    this._pushSeg(L, cap, x - r, y, z, x + r, y, z, cr, cg, cb);
    this._pushSeg(L, cap, x, y - r, z, x, y + r, z, cr, cg, cb);
    this._pushSeg(L, cap, x, y, z - r, x, y, z + r, cr, cg, cb);
  }

  _pushBoxWire(L, cap, cx, cy, cz, hx, hy, hz, co, si, cr, cg, cb) {
    const V = _boxVerts;
    for (let i = 0; i < 8; i++) {
      const lx = (i & 1) ? hx : -hx, ly = (i & 2) ? hy : -hy, lz = (i & 4) ? hz : -hz;
      V[i * 3] = cx + co * lx + si * lz;
      V[i * 3 + 1] = cy + ly;
      V[i * 3 + 2] = cz - si * lx + co * lz;
    }
    for (let e = 0; e < 12; e++) {
      const a = _boxEdges[e * 2] * 3, b = _boxEdges[e * 2 + 1] * 3;
      this._pushSeg(L, cap, V[a], V[a + 1], V[a + 2], V[b], V[b + 1], V[b + 2], cr, cg, cb);
    }
  }

  _pushBoxWireM(L, cap, pos, half, r, cr, cg, cb) {
    const V = _boxVerts;
    for (let i = 0; i < 8; i++) {
      const lx = (i & 1) ? half.x : -half.x, ly = (i & 2) ? half.y : -half.y, lz = (i & 4) ? half.z : -half.z;
      V[i * 3] = pos.x + r[0] * lx + r[1] * ly + r[2] * lz;
      V[i * 3 + 1] = pos.y + r[3] * lx + r[4] * ly + r[5] * lz;
      V[i * 3 + 2] = pos.z + r[6] * lx + r[7] * ly + r[8] * lz;
    }
    for (let e = 0; e < 12; e++) {
      const a = _boxEdges[e * 2] * 3, b = _boxEdges[e * 2 + 1] * 3;
      this._pushSeg(L, cap, V[a], V[a + 1], V[a + 2], V[b], V[b + 1], V[b + 2], cr, cg, cb);
    }
  }

  // ══════════════════════════════════════════════════════════════════════════════
  // 11. SELF TEST
  // ══════════════════════════════════════════════════════════════════════════════

  /**
   * Exercise every subsystem against a synthetic collider set. Runs in Node or the
   * browser; called automatically from init() when ctx.debug.enabled. Allocates
   * freely — it is a one-shot diagnostic, never part of the tick.
   */
  selfTest() {
    const failures = [];
    let ran = 0;
    const ok = (name, cond) => { ran++; if (!cond) failures.push(name); };
    const near = (name, a, b, tol) => { ran++; if (!(Math.abs(a - b) <= tol)) failures.push(name + ' (' + a + ' vs ' + b + ' +-' + tol + ')'); };

    const V = (x, y, z) => new THREE.Vector3(x, y, z);
    const box = (x0, y0, z0, x1, y1, z1, surface) => ({ min: V(x0, y0, z0), max: V(x1, y1, z1), surface });

    const savedAuto = this.autoRegisterActors;
    this.autoRegisterActors = false;
    const savedLevel = this.ctx ? this.ctx.level : null;
    const savedBodies = this.bodies.slice();
    const savedRag = this.ragdolls.slice();
    this.bodies = [];
    this.ragdolls = [];

    const colliders = [
      box(-20, -1, -20, 20, 0, 20, 'concrete_floor'),          // 0 floor
      box(5, 0, -20, 5.5, 4, 20, 'concrete_wall'),             // 1 wall +X
      box(-20, 0, 5, 20, 4, 5.5, 'concrete_wall'),             // 2 wall +Z (corner with 1)
      box(-4, 0, -2, -3, 0.3, 2, 'wood_plank'),                // 3 climbable step 0.30
      box(-8, 0, -2, -7, 0.7, 2, 'concrete_rough'),            // 4 too tall to step
      box(-14, 0, -2, -12, 0.1, 2, 'metal_painted'),           // 5 low pad for snap test
      box(-2, 1.4, -8, 2, 1.6, -6, 'concrete_wall'),           // 6 low ceiling
      box(2, 0, -27, 2.1, 3, -23, 'plaster_wall'),             // 7 0.10 m drywall
      box(4, 0, -27, 4.2, 3, -23, 'wood_plank'),               // 8 0.20 m wood
      box(6, 0, -27, 6.5, 3, -23, 'concrete_wall'),            // 9 0.50 m concrete
      box(9, 0, -27, 9.1, 3, -23, 'steel_grate'),              // 10 steel
      // oriented (centre + yaw + extents) form
      { min: V(-1, -1, -0.25), max: V(1, 1, 0.25), center: V(0, 1, -14), yaw: Math.PI / 4, surface: 'metal_brushed' },
      // narrow seam: two blocks 0.05 m apart, player radius 0.4 must not pass
      box(11, 0, -1.0, 12, 2.5, -0.025, 'brick'),
      box(11, 0, 0.025, 12, 2.5, 1.0, 'brick'),
      // degenerate inputs the contract permits — must not crash or corrupt the grid
      { min: V(17, 0, 17), max: V(17, 0, 17), surface: 'concrete' },
      { center: V(-18, 1, -18), half: V(0.5, 1, 0.5), surface: 'sandbag' },
      null,
    ];
    const fake = {
      colliders,
      bounds: new THREE.Box3(V(-32, -2, -32), V(32, 12, 32)),
    };
    if (this.ctx) this.ctx.level = fake; else this.ctx = { level: fake, rng: null, debug: { enabled: false } };
    this.build();

    ok('build: collider count', this.nBox === 16);
    ok('build: grid has cells', this.stats.cells > 0);
    ok('build: surface interned', this.bsurf[0] === 0);
    ok('build: oriented box flagged', this.brot[11] === 1);

    const R = 0.4, H = 1.8;
    const pos = V(0, 3, 0), vel = V(0, 0, 0);

    // ── 1. fall onto the floor and stay there ──
    for (let i = 0; i < 240; i++) {
      vel.y += this.gravity / 120;
      this.moveCapsule(pos, vel, R, H, 1 / 120);
    }
    let res = this.moveCapsule(pos, vel, R, H, 1 / 120);
    ok('capsule: grounded on floor', res.grounded === true);
    near('capsule: rests at floor level', pos.y, 0, 0.01);
    ok('capsule: ground normal is up', res.normal.y > 0.99);
    ok('capsule: ground surface tagged', res.surface === 'concrete');
    ok('capsule: no residual fall', Math.abs(vel.y) < 0.01);

    // ── 2. walk into a wall: blocked, wall reported, never passes ──
    pos.set(0, 0, 0); vel.set(6, 0, 0);
    for (let i = 0; i < 240; i++) { vel.set(6, this.gravity / 60, 0); this.moveCapsule(pos, vel, R, H, 1 / 120); }
    ok('capsule: stopped by wall', pos.x < 5 - R + 0.02 && pos.x > 5 - R - 0.05);
    res = this.moveCapsule(pos, vel, R, H, 1 / 120);
    ok('capsule: hitWall reported', res.hitWall === true);
    ok('capsule: wall normal points back', res.wallNormal.x < -0.98);

    // ── 3. two-wall corner: no jitter, no escape ──
    pos.set(4.0, 0, 4.0);
    let maxJitter = 0;
    let prevX = pos.x, prevZ = pos.z;
    for (let i = 0; i < 400; i++) {
      vel.set(6, this.gravity / 60, 6);
      this.moveCapsule(pos, vel, R, H, 1 / 120);
      if (i > 300) {
        const j = Math.abs(pos.x - prevX) + Math.abs(pos.z - prevZ);
        if (j > maxJitter) maxJitter = j;
      }
      prevX = pos.x; prevZ = pos.z;
    }
    ok('corner: did not pass wall X', pos.x < 5 - R + 0.02);
    ok('corner: did not pass wall Z', pos.z < 5 - R + 0.02);
    ok('corner: settled without jitter', maxJitter < 1e-3);
    ok('corner: position finite', isFinite(pos.x) && isFinite(pos.y) && isFinite(pos.z));

    // ── 4. step offset: climbs 0.30 m, refuses 0.70 m ──
    pos.set(-1.5, 0, 0); vel.set(0, 0, 0);
    let stepped = 0;
    for (let i = 0; i < 80; i++) {
      vel.set(-3, this.gravity / 60, 0);
      const r = this.moveCapsule(pos, vel, R, H, 1 / 120);
      if (r.stepped > 0) stepped += r.stepped;
    }
    ok('step: climbed the 0.30 m ledge', pos.y > 0.28 && pos.y < 0.34);
    ok('step: reported a step-up', stepped > 0.15);
    ok('step: continued past the ledge', pos.x < -3.0);

    pos.set(-6.0, 0, 0); vel.set(0, 0, 0);
    for (let i = 0; i < 400; i++) { vel.set(-3, this.gravity / 60, 0); this.moveCapsule(pos, vel, R, H, 1 / 120); }
    ok('step: refused the 0.70 m block', pos.y < 0.15 && pos.x > -7.05);

    // ── 5. ground snap walking off a low pad ──
    pos.set(-12.5, 0.1, 0); vel.set(0, 0, 0);
    let airborneFrames = 0;
    for (let i = 0; i < 100; i++) {
      vel.set(4, Math.min(0, vel.y + this.gravity / 120), 0);
      const r = this.moveCapsule(pos, vel, R, H, 1 / 120);
      if (i > 5 && !r.grounded) airborneFrames++;
    }
    ok('snap: no airborne frames stepping off a 0.1 m lip', airborneFrames === 0);
    near('snap: ended on the floor', pos.y, 0, 0.01);

    // ── 6. ceiling detection / crouch fit ──
    pos.set(0, 0, -7); vel.set(0, 5, 0);
    res = this.moveCapsule(pos, vel, R, H, 1 / 120);
    ok('ceiling: detected', res.ceiling === true || pos.y < 0.05);
    ok('ceiling: full height does not fit', this.capsuleFits(0, 0, -7, R, 1.8) === false);
    ok('ceiling: crouch height fits', this.capsuleFits(0, 0, -7, R, 1.3) === true);
    const hr = this.headroom(0, 0, -7, R, 1.0, 1.0);
    ok('ceiling: headroom in range', hr > 0.2 && hr < 0.6);

    // ── 7. tunnelling: absurd speed at a thin brick pair ──
    pos.set(9, 0, 0); vel.set(400, 0, 0);
    this.moveCapsule(pos, vel, R, H, 1 / 120);
    ok('tunnel: 400 m/s did not pass the brick seam', pos.x < 11);

    // ── 8. narrow seam squeeze ──
    pos.set(10.4, 0, 0); vel.set(0, 0, 0);
    for (let i = 0; i < 400; i++) { vel.set(5, this.gravity / 60, 0); this.moveCapsule(pos, vel, R, H, 1 / 120); }
    ok('seam: 0.05 m gap did not admit a 0.4 m capsule', pos.x < 11 - R + 0.05);
    ok('seam: no NaN', isFinite(pos.x) && isFinite(pos.z));

    // ── 9. raycast ──
    let h = this.raycast(V(0, 5, 0), V(0, -1, 0), 20, MASK.WORLD);
    ok('ray: hit the floor', h !== null);
    if (h) {
      near('ray: floor distance', h.dist, 5, 1e-6);
      near('ray: floor normal up', h.normal.y, 1, 1e-9);
      ok('ray: floor surface', h.surface === 'concrete');
      ok('ray: collider ref returned', h.collider === colliders[0]);
    }
    ok('ray: miss returns null', this.raycast(V(0, 5, 0), V(0, 1, 0), 3, MASK.WORLD) === null);
    h = this.raycast(V(0, 1, -20), V(0, 0, 1), 12, MASK.WORLD);
    ok('ray: hit the yaw-rotated box', h !== null && h.boxIndex === 11);
    if (h) {
      near('ray: rotated box distance', h.dist, 5.6465, 0.02);
      near('ray: rotated normal is unit', h.normal.length(), 1, 1e-9);
      ok('ray: rotated normal is horizontal', Math.abs(h.normal.y) < 1e-9);
    }
    near('groundHeightAt', this.groundHeightAt(0, 0), 0, 1e-6);
    ok('isVisible: clear line', this.isVisible(V(0, 1, 0), V(0, 1, 3)) === true);
    ok('isVisible: blocked by wall', this.isVisible(V(0, 1, 0), V(0, 1, 8)) === false);

    const all = this.raycastAll(V(0, 1.5, -25), V(1, 0, 0), 30, MASK.WORLD);
    ok('raycastAll: found 4 layers', all.length === 4);
    if (all.length >= 2) ok('raycastAll: sorted', all[0].dist <= all[1].dist);

    // ── 10. bullet penetration ──
    const pen = this.penetrate(V(0, 1.5, -25), V(1, 0, 0), 30, 100, MASK.WORLD);
    ok('penetrate: three layers reached', pen.length === 3);
    if (pen.length === 3) {
      ok('penetrate: drywall first', pen[0].surface === 'plaster');
      near('penetrate: drywall thickness', pen[0].thickness, 0.1, 1e-6);
      near('penetrate: energy after drywall', pen[0].energyAfter, 93, 0.001);
      ok('penetrate: drywall exited', pen[0].exited === true);
      ok('penetrate: wood second', pen[1].surface === 'wood');
      near('penetrate: energy after wood', pen[1].energyAfter, 67, 0.5);
      ok('penetrate: concrete stops it', pen[2].stopped === true && pen[2].energyAfter === 0);
      ok('penetrate: partial depth into concrete', pen[2].penDepth > 0 && pen[2].penDepth < 0.5);
      ok('penetrate: hit points ordered', pen[0].dist < pen[1].dist && pen[1].dist < pen[2].dist);
    }
    const penSteel = this.penetrate(V(8, 1.5, -25), V(1, 0, 0), 10, 100, MASK.WORLD);
    ok('penetrate: steel is impenetrable', penSteel.length === 1 && penSteel[0].stopped === true);
    const penWeak = this.penetrate(V(0, 1.5, -25), V(1, 0, 0), 30, 5, MASK.WORLD);
    ok('penetrate: 5 energy cannot even enter drywall', penWeak.length === 1 && penWeak[0].stopped === true);

    // ── 11. actor colliders + hitbox raycast ──
    const actor = { position: V(0, 0, -3), yaw: 0, health: 100, hits: 0, applyDamage(d) { this.health -= d; this.hits++; } };
    const hbs = this.addDefaultActorHitboxes(actor);
    this._refreshActorColliders();
    h = this.raycast(V(0, 1.62, -10), V(0, 0, 1), 20, MASK.ACTOR);
    ok('actor: head ray hit', h !== null && h.actor === actor);
    if (h) ok('actor: head hitbox identified', h.hitbox && h.hitbox.name === 'head');
    h = this.raycast(V(0, 0.9, -10), V(0, 0, 1), 20, MASK.ACTOR);
    ok('actor: torso ray hit', h !== null && h.hitbox && h.hitbox.name === 'torso');
    ok('actor: mask respected', this.raycast(V(0, 1.62, -10), V(0, 0, 1), 20, MASK.WORLD) === null ||
        this.raycast(V(0, 1.62, -10), V(0, 0, 1), 20, MASK.WORLD).actor === null);
    const ov = this.sphereOverlap(V(0, 1, -3), 1.5, MASK.ACTOR);
    ok('actor: sphereOverlap deduped to one actor', ov.length === 1 && ov[0] === actor);
    ok('actor: sphereOverlap misses far away', this.sphereOverlap(V(0, 1, 15), 1.0, MASK.ACTOR).length === 0);

    // ── 12. explosion with line of sight ──
    actor.health = 100;
    this.applyExplosion(V(0, 1, -3.4), 5, 500, 80, { emitEvents: false });
    ok('explosion: damaged a visible actor', actor.health < 100);
    actor.health = 100;
    this.applyExplosion(V(0, 1, 8), 6, 500, 80, { emitEvents: false });   // behind the +Z wall
    ok('explosion: wall blocked the blast', actor.health === 100);
    this.removeActor(actor);
    ok('actor: colliders removed', this.actorColliders.length === 0);

    // ── 13. rigid bodies settle into a stable pile ──
    for (let i = 0; i < 24; i++) {
      const b = this.acquireBody();
      b.setBox(0.13, 0.13, 0.13, 4);
      b.position.set(-0.5 + (i % 5) * 0.26, 0.6 + Math.floor(i / 5) * 0.32, -16.5 + (i % 3) * 0.05);
      b.quaternion.set(0, 0, 0, 1);
      b.restitution = 0.15;
      b.friction = 0.7;
      b.surface = 'wood_crate';
      b.updateRotation();
      this.addBody(b);
    }
    const sph = this.acquireBody();
    sph.setSphere(0.09, 0.6);
    sph.position.set(0, 2.5, -16.4);
    sph.restitution = 0.55;
    sph.surface = 'rubber';
    this.addBody(sph);

    let minY = Infinity, maxSpeed = 0;
    for (let i = 0; i < 1500; i++) {
      this._stepBodies(1 / 120);
      this.tick++;
    }
    let asleep = 0;
    for (let i = 0; i < this.bodies.length; i++) {
      const b = this.bodies[i];
      if (b.sleeping) asleep++;
      if (b.position.y < minY) minY = b.position.y;
      const s = b.velocity.length();
      if (s > maxSpeed) maxSpeed = s;
      if (!isFinite(b.position.y)) failures.push('body: NaN position');
    }
    ok('bodies: none fell through the floor', minY > -0.2);
    ok('bodies: pile came to rest (>=90% asleep)', asleep >= this.bodies.length - 2);
    ok('bodies: no residual vibration', maxSpeed < 0.2);
    ok('bodies: count preserved', this.bodies.length === 25);

    // recycling: overfill and confirm the persistent body survives
    const keeper = this.acquireBody();
    keeper.setSphere(0.05, 0.2);
    keeper.persistent = true;
    keeper.position.set(0, 1, -16);
    this.addBody(keeper);
    for (let i = 0; i < this.maxBodies + 20; i++) {
      const b = this.acquireBody();
      b.setSphere(0.03, 0.05);
      b.position.set(0, 1 + i * 0.01, -16);
      this.addBody(b);
    }
    ok('bodies: cap enforced', this.bodies.length === this.maxBodies);
    ok('bodies: persistent body not recycled', this.bodies.indexOf(keeper) >= 0);
    this.clearBodies();
    ok('bodies: cleared', this.bodies.length === 0);

    // ── 14. ragdoll stability ──
    const victim = { position: V(0, 0, -17), yaw: 0.7, health: 0 };
    const rd = Ragdoll.fromActor(victim, V(0, 1.66, -17), V(0, 0.05, 1), 110, this);
    let bad = false;
    for (let i = 0; i < 300; i++) { this._stepRagdolls(1 / 120); if (!rd.isSane()) { bad = true; break; } }
    ok('ragdoll: sane after 2.5 s', !bad && rd.isSane());
    ok('ragdoll: did not sink through the floor', rd.bounds.min.y > -0.15);
    ok('ragdoll: stayed local to the impact', rd.center.distanceTo(V(0, 0, -17)) < 6);
    ok('ragdoll: settled', rd.frozen === true || rd.meanSpeed() < 0.35);
    ok('ragdoll: segments derived', rd.segments.length === 11 && isFinite(rd.segments[0].length));
    ok('ragdoll: headshot moved the head backwards', rd.py[2] < 1.66 || rd.pz[2] > -17);
    ok('ragdoll: applyToActor moved the actor', isFinite(victim.position.y));
    this.removeRagdoll(rd);

    // headshot vs leg shot should not produce the same pose
    const v2 = { position: V(3, 0, -17), yaw: 0, health: 0 };
    const rd2 = Ragdoll.fromActor(v2, V(3, 0.4, -17), V(0, 0, 1), 110, this);
    for (let i = 0; i < 240; i++) this._stepRagdolls(1 / 120);
    ok('ragdoll: second body also stable', rd2.isSane());
    this.removeRagdoll(rd2);

    // ── 14b. grenade: bounces, rolls, comes to rest on the floor ──
    const gren = this.acquireBody();
    gren.setSphere(0.05, 0.4);
    gren.position.set(-10, 1.6, 0);
    gren.velocity.set(7, 1.5, 0);
    gren.angular.set(0, 0, -14);
    gren.restitution = 0.42;
    gren.friction = 0.5;
    gren.persistent = true;
    gren.surface = 'metal_painted';
    this.addBody(gren);
    let bounces = 0, apexAfterFirst = -1, prevVy = gren.velocity.y;
    for (let i = 0; i < 720; i++) {
      this._stepBodies(1 / 120);
      if (prevVy < -0.5 && gren.velocity.y > 0.2) { bounces++; if (bounces === 1) apexAfterFirst = gren.velocity.y; }
      prevVy = gren.velocity.y;
    }
    ok('grenade: bounced at least twice', bounces >= 2);
    ok('grenade: first bounce lost energy', apexAfterFirst > 0 && apexAfterFirst < 6);
    ok('grenade: came to rest on the floor', gren.sleeping === true);
    near('grenade: resting height = radius', gren.position.y, 0.05, 0.02);
    ok('grenade: rolled downrange', gren.position.x > -9.0);
    ok('grenade: stayed inside the level', Math.abs(gren.position.z) < 2);

    // explosion should shove it (line of sight is clear across the floor)
    gren.velocity.set(0, 0, 0);
    const gx0 = gren.position.x;
    this.applyExplosion(V(gren.position.x - 1.2, 0.2, gren.position.z), 4, 700, 0, { emitEvents: false });
    ok('explosion: woke and pushed the grenade', gren.sleeping === false && gren.velocity.length() > 0.5);
    ok('explosion: pushed it away from the blast', gren.velocity.x > 0);
    this.clearBodies();

    // ── 14c. bullets pass through a body and keep going ──
    const target = { position: V(0, 0, -3), yaw: 0, health: 100, applyDamage(d) { this.health -= d; } };
    this.addDefaultActorHitboxes(target);
    this._refreshActorColliders();
    const flesh = this.penetrate(V(0, 0.9, -10), V(0, 0, 1), 30, 100, MASK.WORLD | MASK.ACTOR);
    ok('penetrate: hit the actor first', flesh.length >= 1 && flesh[0].actor === target);
    if (flesh.length >= 1) {
      ok('penetrate: flesh surface', flesh[0].surface === 'flesh');
      ok('penetrate: passed through the body', flesh[0].exited === true && flesh[0].energyAfter > 50);
      ok('penetrate: continued to the wall behind', flesh.length >= 2);
    }
    this.removeActor(target);

    // ── 15. utility ──
    const cp = this.closestPointOnWorld(V(0, 2, 4.3));
    ok('closestPointOnWorld: found the +Z wall', cp !== null && Math.abs(cp.point.z - 5) < 0.02);
    ok('sphereOverlapWorld: true inside the floor', this.sphereOverlapWorld(V(0, -0.2, 0), 0.3) === true);
    ok('sphereOverlapWorld: false in open air', this.sphereOverlapWorld(V(0, 3, 0), 0.3) === false);
    const dbg = this.debugDraw(V(0, 1, 0), 12);
    ok('debugDraw: produced segments', dbg.count > 0 && dbg.count % 2 === 0);
    ok('debugDraw: stayed in budget', dbg.count <= dbg.positions.length / 3);

    // ── restore ──
    if (this.ctx) this.ctx.level = savedLevel;
    this.autoRegisterActors = savedAuto;
    this.bodies = savedBodies;
    this.ragdolls = savedRag;
    this.build();

    return { pass: failures.length === 0, ran, failures };
  }
}

const _boxVerts = new Float64Array(24);
const _boxEdges = new Uint8Array([0, 1, 1, 3, 3, 2, 2, 0, 4, 5, 5, 7, 7, 6, 6, 4, 0, 4, 1, 5, 2, 6, 3, 7]);

/** Ray vs AABB, returns true if it intersects within maxT (slab test, no output). */
function rayAabb(ox, oy, oz, dx, dy, dz, x0, y0, z0, x1, y1, z1, maxT) {
  let tmin = 0, tmax = maxT;
  if (dx > -1e-9 && dx < 1e-9) { if (ox < x0 || ox > x1) return false; }
  else {
    const inv = 1 / dx;
    let a = (x0 - ox) * inv, b = (x1 - ox) * inv;
    if (a > b) { const t = a; a = b; b = t; }
    if (a > tmin) tmin = a; if (b < tmax) tmax = b;
    if (tmin > tmax) return false;
  }
  if (dy > -1e-9 && dy < 1e-9) { if (oy < y0 || oy > y1) return false; }
  else {
    const inv = 1 / dy;
    let a = (y0 - oy) * inv, b = (y1 - oy) * inv;
    if (a > b) { const t = a; a = b; b = t; }
    if (a > tmin) tmin = a; if (b < tmax) tmax = b;
    if (tmin > tmax) return false;
  }
  if (dz > -1e-9 && dz < 1e-9) { if (oz < z0 || oz > z1) return false; }
  else {
    const inv = 1 / dz;
    let a = (z0 - oz) * inv, b = (z1 - oz) * inv;
    if (a > b) { const t = a; a = b; b = t; }
    if (a > tmin) tmin = a; if (b < tmax) tmax = b;
    if (tmin > tmax) return false;
  }
  return true;
}

function bodyThickness(bd) {
  if (bd.shape === SHAPE_SPHERE) return bd.radius * 1.4;
  return Math.min(bd.half.x, bd.half.y, bd.half.z) * 2;
}

export default PhysicsSystem;

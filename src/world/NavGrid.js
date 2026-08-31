// ---------------------------------------------------------------------------
// NavGrid — navigation, line-of-sight and tactical cover for AL-RAQIB CROSSING
//
// A 2.5D grid rather than a nav-mesh, because this map's traversable space is a
// small number of near-horizontal surfaces stacked over each other (canal floor,
// street, bridge deck, rooftops, tower platform) and a grid gives us three
// things a nav-mesh would make expensive:
//
//   * per-cell height and headroom, so the AI knows it is under the bridge;
//   * O(1) point queries, which the AI does thousands of times a second;
//   * a trivially correct multi-layer representation — up to LAYERS surfaces per
//     cell, so nav exists BOTH on the bridge deck and on the canal floor beneath
//     it. Single-layer grids are why so many web FPS AI walks off ledges.
//
// Contract (ARCHITECTURE.md):
//   sample(pos) -> cellIndex
//   path(from, to) -> Vector3[] | null
//   isVisible(a, b) -> boolean
//   coverNear(pos, threatPos, radius) -> Vector3 | null
//
// Everything is authored from the explicit collider list. Nothing is derived
// from triangle soup.
// ---------------------------------------------------------------------------

import * as THREE from 'three';

const LAYERS = 5;               // stacked walkable surfaces per cell
const F_WALK = 1;               // cell/layer is standable
const F_LEDGE = 2;              // borders a drop > 1.2 m — AI should not sprint here
const F_COVER = 4;              // a cover point references this node
const F_WATER = 8;              // standing water: noisy, slow, avoid if possible

const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _c = new THREE.Vector3();

/** Binary min-heap keyed on a Float32Array of scores. */
class Heap {
  constructor(score) {
    this.h = [];
    this.score = score;
  }
  get size() { return this.h.length; }
  clear() { this.h.length = 0; }
  push(n) {
    const h = this.h, s = this.score;
    h.push(n);
    let i = h.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (s[h[p]] <= s[h[i]]) break;
      const t = h[p]; h[p] = h[i]; h[i] = t;
      i = p;
    }
  }
  pop() {
    const h = this.h, s = this.score;
    const top = h[0];
    const last = h.pop();
    if (h.length) {
      h[0] = last;
      let i = 0;
      for (;;) {
        const l = i * 2 + 1, r = l + 1;
        let m = i;
        if (l < h.length && s[h[l]] < s[h[m]]) m = l;
        if (r < h.length && s[h[r]] < s[h[m]]) m = r;
        if (m === i) break;
        const t = h[m]; h[m] = h[i]; h[i] = t;
        i = m;
      }
    }
    return top;
  }
}

export class NavGrid {
  /**
   * @param {THREE.Box3} bounds  play-area bounds
   * @param {Array} colliders    LevelData.colliders
   * @param {object} opts        { cell, stepMax, agentHeight, agentRadius, waterY }
   */
  constructor(bounds, colliders, opts = {}) {
    this.bounds = bounds.clone();
    this.colliders = colliders || [];
    this.cell = opts.cell || 0.6;
    this.stepMax = opts.stepMax == null ? 0.52 : opts.stepMax;
    this.agentHeight = opts.agentHeight == null ? 1.85 : opts.agentHeight;
    this.agentRadius = opts.agentRadius == null ? 0.34 : opts.agentRadius;
    this.maxSlopeDrop = opts.maxSlopeDrop == null ? 1.25 : opts.maxSlopeDrop;

    this.minX = this.bounds.min.x;
    this.minZ = this.bounds.min.z;
    this.nx = Math.max(1, Math.ceil((this.bounds.max.x - this.minX) / this.cell));
    this.nz = Math.max(1, Math.ceil((this.bounds.max.z - this.minZ) / this.cell));
    this.nCells = this.nx * this.nz;
    this.nNodes = this.nCells * LAYERS;

    this.surfY = new Float32Array(this.nNodes);
    this.headroom = new Float32Array(this.nNodes);
    this.flags = new Uint8Array(this.nNodes);
    this.count = new Uint8Array(this.nCells);

    // A* scratch
    this._g = new Float32Array(this.nNodes);
    this._f = new Float32Array(this.nNodes);
    this._from = new Int32Array(this.nNodes);
    this._stamp = new Int32Array(this.nNodes);
    this._closed = new Uint8Array(this.nNodes);
    this._epoch = 0;
    this._open = new Heap(this._f);

    // explicit links (ladders, mantles) node -> [{to,cost}]
    this.links = new Map();

    this.coverPoints = [];
    this._coverGrid = new Map();
    this._coverCell = 4.0;

    this._bucket = new Map();
    this._bcell = 3.0;
    this._losQuery = 0;
    this._losSeen = null;

    this.stats = { walkable: 0, nodes: 0, cover: 0, ms: 0 };
  }

  // ======================================================================
  // build
  // ======================================================================

  build() {
    const t0 = now();
    this._bucketColliders();
    this._extractSurfaces();
    this._markLedges();
    this._buildCoverPoints();
    this.stats.ms = Math.round(now() - t0);
    return this;
  }

  /** Coarse XZ bucketing, with the collider clipped to the nav bounds first. */
  _bucketColliders() {
    this._bucket.clear();
    const B = this._bcell;
    const bx0 = this.bounds.min.x - 8, bx1 = this.bounds.max.x + 8;
    const bz0 = this.bounds.min.z - 8, bz1 = this.bounds.max.z + 8;
    this._solids = [];
    for (const c of this.colliders) {
      const e = this._extent(c);
      if (e.max.x < bx0 || e.min.x > bx1 || e.max.z < bz0 || e.min.z > bz1) continue;
      const id = this._solids.length;
      this._solids.push(c);
      const i0 = Math.max(Math.floor((Math.max(e.min.x, bx0)) / B), Math.floor(bx0 / B));
      const i1 = Math.min(Math.floor((Math.min(e.max.x, bx1)) / B), Math.floor(bx1 / B));
      const j0 = Math.max(Math.floor((Math.max(e.min.z, bz0)) / B), Math.floor(bz0 / B));
      const j1 = Math.min(Math.floor((Math.min(e.max.z, bz1)) / B), Math.floor(bz1 / B));
      for (let i = i0; i <= i1; i++) {
        for (let j = j0; j <= j1; j++) {
          const k = i * 4093 + j;
          let arr = this._bucket.get(k);
          if (!arr) { arr = []; this._bucket.set(k, arr); }
          arr.push(id);
        }
      }
    }
    this._losSeen = new Int32Array(this._solids.length).fill(-1);
  }

  /** World-space AABB of a collider, accounting for yaw-only rotation. */
  _extent(c) {
    if (!c.yaw) return { min: c.min, max: c.max };
    const cx = (c.min.x + c.max.x) * 0.5, cz = (c.min.z + c.max.z) * 0.5;
    const hx = (c.max.x - c.min.x) * 0.5, hz = (c.max.z - c.min.z) * 0.5;
    const s = Math.abs(Math.sin(c.yaw)), co = Math.abs(Math.cos(c.yaw));
    const ex = hx * co + hz * s, ez = hx * s + hz * co;
    return {
      min: { x: cx - ex, y: c.min.y, z: cz - ez },
      max: { x: cx + ex, y: c.max.y, z: cz + ez },
    };
  }

  _bucketAt(x, z) {
    return this._bucket.get(Math.floor(x / this._bcell) * 4093 + Math.floor(z / this._bcell));
  }

  /** Is (x,z) inside the collider's footprint (yaw-aware)? */
  _inFootprint(c, x, z, inset = 0) {
    if (!c.yaw) {
      return x >= c.min.x + inset && x <= c.max.x - inset
        && z >= c.min.z + inset && z <= c.max.z - inset;
    }
    const cx = (c.min.x + c.max.x) * 0.5, cz = (c.min.z + c.max.z) * 0.5;
    const co = Math.cos(-c.yaw), si = Math.sin(-c.yaw);
    const dx = x - cx, dz = z - cz;
    const lx = dx * co - dz * si, lz = dx * si + dz * co;
    const hx = (c.max.x - c.min.x) * 0.5 - inset, hz = (c.max.z - c.min.z) * 0.5 - inset;
    return Math.abs(lx) <= hx && Math.abs(lz) <= hz;
  }

  /**
   * For every cell, find the stacked set of standable surfaces.
   *
   * A surface qualifies when: it is the top of a collider big enough to stand on
   * (thin wall caps and railings are rejected by footprint size or an explicit
   * noNav flag), it is not buried inside another solid, and the free space above
   * it is at least agentHeight.
   */
  _extractSurfaces() {
    const tops = [];
    const bots = [];
    const yMin = this.bounds.min.y - 1;
    const yMax = this.bounds.max.y + 1;
    let walk = 0, nodes = 0;

    for (let j = 0; j < this.nz; j++) {
      const z = this.minZ + (j + 0.5) * this.cell;
      for (let i = 0; i < this.nx; i++) {
        const x = this.minX + (i + 0.5) * this.cell;
        const cell = j * this.nx + i;
        const arr = this._bucketAt(x, z);
        if (!arr) { this.count[cell] = 0; continue; }
        tops.length = 0;
        bots.length = 0;
        for (let a = 0; a < arr.length; a++) {
          const c = this._solids[arr[a]];
          if (!this._inFootprint(c, x, z)) continue;
          bots.push({ y: c.min.y, c });
          if (c.noNav) continue;
          // An explicit `walkable` flag overrides the footprint test: ramp and
          // stair colliders are authored as narrow treads under a smooth visual
          // slope, and rejecting them would leave every slope in the map
          // unreachable while still (correctly) rejecting thin wall caps.
          if (!c.walkable) {
            const sx = c.max.x - c.min.x, sz = c.max.z - c.min.z;
            if (Math.min(sx, sz) < 0.5) continue;    // too narrow to stand on
          }
          if (c.max.y < yMin || c.max.y > yMax) continue;
          tops.push({ y: c.max.y, c });
        }
        if (!tops.length) { this.count[cell] = 0; continue; }
        tops.sort((p, q) => p.y - q.y);

        let n = 0;
        for (let t = 0; t < tops.length && n < LAYERS; t++) {
          const y = tops[t].y;
          if (t > 0 && y - tops[t - 1].y < 0.06) continue;  // coplanar duplicate
          // buried inside a solid?
          let buried = false;
          for (let b = 0; b < bots.length; b++) {
            const c = bots[b].c;
            if (c.max.y > y + 0.06 && c.min.y < y - 0.06) { buried = true; break; }
          }
          if (buried) continue;
          // ceiling = lowest solid bottom strictly above
          let ceil = yMax + 40;
          for (let b = 0; b < bots.length; b++) {
            const by = bots[b].y;
            if (by > y + 0.05 && by < ceil) ceil = by;
          }
          const head = ceil - y;
          if (head < this.agentHeight) continue;
          const node = cell * LAYERS + n;
          this.surfY[node] = y;
          this.headroom[node] = Math.min(head, 40);
          let f = F_WALK;
          const surf = tops[t].c.surface;
          if (surf === 'water') f |= F_WATER;
          this.flags[node] = f;
          n++;
          walk++;
        }
        this.count[cell] = n;
        nodes += n;
      }
    }
    this.stats.walkable = walk;
    this.stats.nodes = nodes;
  }

  /** Flag nodes that sit next to a real drop, so the AI can avoid the lip. */
  _markLedges() {
    for (let j = 0; j < this.nz; j++) {
      for (let i = 0; i < this.nx; i++) {
        const cell = j * this.nx + i;
        const n = this.count[cell];
        for (let l = 0; l < n; l++) {
          const node = cell * LAYERS + l;
          const y = this.surfY[node];
          let ledge = false;
          for (let d = 0; d < 4 && !ledge; d++) {
            const ni = i + (d === 0 ? 1 : d === 1 ? -1 : 0);
            const nj = j + (d === 2 ? 1 : d === 3 ? -1 : 0);
            if (ni < 0 || nj < 0 || ni >= this.nx || nj >= this.nz) { ledge = true; break; }
            const nb = this._bestLayer(nj * this.nx + ni, y, 1e9);
            if (nb < 0) { ledge = true; break; }
            if (y - this.surfY[nb] > this.maxSlopeDrop) ledge = true;
          }
          if (ledge) this.flags[node] |= F_LEDGE;
        }
      }
    }
  }

  /** The layer in `cell` whose height is closest to `y` within `tol`. */
  _bestLayer(cell, y, tol) {
    const n = this.count[cell];
    let best = -1, bd = tol;
    for (let l = 0; l < n; l++) {
      const node = cell * LAYERS + l;
      const d = Math.abs(this.surfY[node] - y);
      if (d < bd) { bd = d; best = node; }
    }
    return best;
  }

  // ======================================================================
  // queries
  // ======================================================================

  cellIndex(x, z) {
    const i = Math.floor((x - this.minX) / this.cell);
    const j = Math.floor((z - this.minZ) / this.cell);
    if (i < 0 || j < 0 || i >= this.nx || j >= this.nz) return -1;
    return j * this.nx + i;
  }

  /** Contract entry point: nearest walkable node to a world position. */
  sample(pos) {
    const cell = this.cellIndex(pos.x, pos.z);
    if (cell < 0) return -1;
    let node = this._bestLayer(cell, pos.y, 2.4);
    if (node >= 0) return node;
    // widen: search the 5x5 neighbourhood for something plausible
    const i0 = Math.floor((pos.x - this.minX) / this.cell);
    const j0 = Math.floor((pos.z - this.minZ) / this.cell);
    let best = -1, bd = 1e9;
    for (let r = 1; r <= 4 && best < 0; r++) {
      for (let dj = -r; dj <= r; dj++) {
        for (let di = -r; di <= r; di++) {
          if (Math.max(Math.abs(di), Math.abs(dj)) !== r) continue;
          const i = i0 + di, j = j0 + dj;
          if (i < 0 || j < 0 || i >= this.nx || j >= this.nz) continue;
          const c = j * this.nx + i;
          const n = this.count[c];
          for (let l = 0; l < n; l++) {
            const nd = c * LAYERS + l;
            const dy = Math.abs(this.surfY[nd] - pos.y);
            const dd = dy * 3 + r * this.cell;
            if (dd < bd) { bd = dd; best = nd; }
          }
        }
      }
    }
    return best;
  }

  nodeCell(node) { return Math.floor(node / LAYERS); }

  nodePosition(node, out = new THREE.Vector3()) {
    const cell = Math.floor(node / LAYERS);
    const i = cell % this.nx, j = Math.floor(cell / this.nx);
    return out.set(
      this.minX + (i + 0.5) * this.cell,
      this.surfY[node],
      this.minZ + (j + 0.5) * this.cell,
    );
  }

  isWalkable(node) { return node >= 0 && (this.flags[node] & F_WALK) !== 0; }

  heightAt(x, z, near = 0) {
    const cell = this.cellIndex(x, z);
    if (cell < 0) return null;
    const n = this._bestLayer(cell, near, 1e9);
    return n < 0 ? null : this.surfY[n];
  }

  /** Bidirectional traversal link (ladder, mantle, drop-down). */
  addLink(a, b, cost) {
    if (a < 0 || b < 0 || a === b) return false;
    const push = (from, to) => {
      let arr = this.links.get(from);
      if (!arr) { arr = []; this.links.set(from, arr); }
      if (!arr.some((l) => l.to === to)) arr.push({ to, cost });
    };
    push(a, b);
    push(b, a);
    return true;
  }

  /**
   * Register a ladder / climbable collider as a traversal link. Finds a standable
   * node at the foot and one at the head and wires them together, so A* can route
   * the AI up the guard tower instead of declaring the platform unreachable.
   */
  addClimb(x, z, yBottom, yTop, searchRadius = 1.6) {
    const foot = this._nodeNear(x, z, yBottom, searchRadius, 1.0);
    const head = this._nodeNear(x, z, yTop, searchRadius, 1.2);
    if (foot < 0 || head < 0) return false;
    return this.addLink(foot, head, (yTop - yBottom) * 2.2 + 1.5);
  }

  _nodeNear(x, z, y, radius, yTol) {
    const r = Math.ceil(radius / this.cell);
    const i0 = Math.floor((x - this.minX) / this.cell);
    const j0 = Math.floor((z - this.minZ) / this.cell);
    let best = -1, bd = 1e9;
    for (let dj = -r; dj <= r; dj++) {
      for (let di = -r; di <= r; di++) {
        const i = i0 + di, j = j0 + dj;
        if (i < 0 || j < 0 || i >= this.nx || j >= this.nz) continue;
        const cell = j * this.nx + i;
        const n = this.count[cell];
        for (let l = 0; l < n; l++) {
          const nd = cell * LAYERS + l;
          const dy = Math.abs(this.surfY[nd] - y);
          if (dy > yTol) continue;
          const d = dy * 4 + Math.hypot(di, dj) * this.cell;
          if (d < bd) { bd = d; best = nd; }
        }
      }
    }
    return best;
  }

  // ======================================================================
  // A*
  // ======================================================================

  /** Step/slope test between two adjacent nodes. */
  _canStep(a, b) {
    const dy = this.surfY[b] - this.surfY[a];
    if (dy > this.stepMax) return false;              // too high to step up
    if (dy < -this.maxSlopeDrop) return false;        // too far to drop
    if (this.headroom[b] < this.agentHeight) return false;
    return true;
  }

  /**
   * A* over (cell, layer) nodes with 8-way connectivity plus explicit links.
   * Diagonals require both orthogonal neighbours to be traversable, which stops
   * the AI cutting a corner through a doorway jamb.
   */
  path(from, to) {
    const start = this.sample(from);
    let goal = this.sample(to);
    if (start < 0 || goal < 0) return null;
    if (start === goal) return [this.nodePosition(goal, new THREE.Vector3())];

    const ep = ++this._epoch;
    const stamp = this._stamp, g = this._g, f = this._f, prev = this._from, closed = this._closed;
    const open = this._open;
    open.clear();
    const nx = this.nx, nz = this.nz;

    const gx = (Math.floor(goal / LAYERS) % nx), gz = Math.floor(Math.floor(goal / LAYERS) / nx);
    const gy = this.surfY[goal];
    const cs = this.cell;
    const h = (node) => {
      const cell = Math.floor(node / LAYERS);
      const i = cell % nx, j = Math.floor(cell / nx);
      const dx = (i - gx) * cs, dz = (j - gz) * cs;
      const dy = this.surfY[node] - gy;
      return Math.hypot(dx, dz) + Math.abs(dy) * 0.6;
    };

    stamp[start] = ep; g[start] = 0; f[start] = h(start); prev[start] = -1; closed[start] = 0;
    open.push(start);

    let found = -1;
    let guard = 0;
    const GUARD = Math.min(180000, this.nNodes * 2);
    while (open.size) {
      if (++guard > GUARD) break;
      const cur = open.pop();
      if (closed[cur]) continue;
      closed[cur] = 1;
      if (cur === goal) { found = cur; break; }
      const cell = Math.floor(cur / LAYERS);
      const ci = cell % nx, cj = Math.floor(cell / nx);
      const cy = this.surfY[cur];

      for (let d = 0; d < 8; d++) {
        const di = DI[d], dj = DJ[d];
        const ni = ci + di, nj = cj + dj;
        if (ni < 0 || nj < 0 || ni >= nx || nj >= nz) continue;
        const ncell = nj * nx + ni;
        const nb = this._bestLayer(ncell, cy, this.stepMax + 0.35);
        if (nb < 0 || !(this.flags[nb] & F_WALK)) continue;
        if (!this._canStep(cur, nb)) continue;
        if (d >= 4) {
          // diagonal: require both orthogonal shoulders
          const s1 = this._bestLayer(cj * nx + ni, cy, this.stepMax + 0.35);
          const s2 = this._bestLayer(nj * nx + ci, cy, this.stepMax + 0.35);
          if (s1 < 0 || s2 < 0) continue;
          if (!this._canStep(cur, s1) || !this._canStep(cur, s2)) continue;
        }
        const dyAbs = Math.abs(this.surfY[nb] - cy);
        let cost = (d >= 4 ? 1.41421 : 1) * cs + dyAbs * 0.9;
        if (this.flags[nb] & F_LEDGE) cost += 0.45;
        if (this.flags[nb] & F_WATER) cost += 0.9;
        this._relax(cur, nb, cost, ep, h, open);
      }
      const links = this.links.get(cur);
      if (links) for (const l of links) this._relax(cur, l.to, l.cost, ep, h, open);
    }

    if (found < 0) {
      // Unreachable: fall back on the closest node we actually expanded, so the
      // AI still makes forward progress instead of standing still.
      let best = -1, bh = 1e9;
      for (let n = 0; n < this.nNodes; n++) {
        if (stamp[n] !== ep || !closed[n]) continue;
        const hh = h(n);
        if (hh < bh) { bh = hh; best = n; }
      }
      if (best < 0 || best === start) return null;
      found = best;
      goal = best;
    }

    // reconstruct
    const nodes = [];
    let n = found;
    while (n >= 0) { nodes.push(n); n = prev[n]; }
    nodes.reverse();

    const pts = nodes.map((k) => this.nodePosition(k, new THREE.Vector3()));
    // Snap the ends to the real request so the AI does not visibly jink to a
    // cell centre at the start and end of every path.
    if (pts.length) {
      pts[0].set(from.x, this.surfY[start], from.z);
      if (found === this.sample(to)) {
        pts[pts.length - 1].set(to.x, this.surfY[found], to.z);
      }
    }
    return this._stringPull(pts);
  }

  _relax(cur, nb, cost, ep, h, open) {
    const stamp = this._stamp, g = this._g, f = this._f, prev = this._from, closed = this._closed;
    const ng = g[cur] + cost;
    if (stamp[nb] !== ep) {
      stamp[nb] = ep; closed[nb] = 0; g[nb] = ng; f[nb] = ng + h(nb); prev[nb] = cur;
      open.push(nb);
    } else if (!closed[nb] && ng < g[nb]) {
      g[nb] = ng; f[nb] = ng + h(nb); prev[nb] = cur;
      open.push(nb);
    }
  }

  /**
   * String-pulling. Greedily skip waypoints while a straight walk between the
   * anchor and the candidate stays on connected, similar-height ground. Grid
   * paths without this look like a Roomba; with it they look like a soldier.
   */
  _stringPull(pts) {
    if (pts.length <= 2) return pts;
    const out = [pts[0]];
    let anchor = 0;
    while (anchor < pts.length - 1) {
      let next = anchor + 1;
      for (let j = pts.length - 1; j > anchor + 1; j--) {
        if (this._walkableLine(pts[anchor], pts[j])) { next = j; break; }
      }
      out.push(pts[next]);
      anchor = next;
    }
    return out;
  }

  _walkableLine(a, b) {
    const dx = b.x - a.x, dz = b.z - a.z;
    const dist = Math.hypot(dx, dz);
    if (dist < 1e-4) return true;
    const steps = Math.ceil(dist / (this.cell * 0.6));
    let py = a.y;
    for (let s = 1; s <= steps; s++) {
      const t = s / steps;
      const x = a.x + dx * t, z = a.z + dz * t;
      const cell = this.cellIndex(x, z);
      if (cell < 0) return false;
      const node = this._bestLayer(cell, py, this.stepMax + 0.2);
      if (node < 0 || !(this.flags[node] & F_WALK)) return false;
      if (Math.abs(this.surfY[node] - py) > this.stepMax) return false;
      py = this.surfY[node];
    }
    return Math.abs(py - b.y) < this.stepMax + 0.3;
  }

  // ======================================================================
  // line of sight
  // ======================================================================

  /**
   * Segment vs. the collider set. Colliders shorter than 0.35 m and those marked
   * `thin` (railings, cables, kerbs) are transparent: a soldier can see over a
   * kerb, and treating every kerb as a wall makes AI perception feel drunk.
   */
  isVisible(a, b) {
    const solids = this._solids;
    if (!solids) return true;
    const seen = this._losSeen;
    const q = ++this._losQuery;
    const B = this._bcell;
    const dx = b.x - a.x, dz = b.z - a.z;
    const dist = Math.hypot(dx, dz);
    const steps = Math.max(1, Math.ceil(dist / B) + 1);
    for (let s = 0; s <= steps; s++) {
      const t = s / steps;
      const x = a.x + dx * t, z = a.z + dz * t;
      const arr = this._bucket.get(Math.floor(x / B) * 4093 + Math.floor(z / B));
      if (!arr) continue;
      for (let k = 0; k < arr.length; k++) {
        const id = arr[k];
        if (seen[id] === q) continue;
        seen[id] = q;
        const c = solids[id];
        if (c.thin) continue;
        if (c.max.y - c.min.y < 0.35) continue;
        if (segmentHitsCollider(a, b, c)) return false;
      }
    }
    return true;
  }

  /** Convenience: eye-height LOS between two floor positions. */
  isVisibleEye(a, b, eyeA = 1.6, eyeB = 1.45) {
    _a.set(a.x, a.y + eyeA, a.z);
    _b.set(b.x, b.y + eyeB, b.z);
    return this.isVisible(_a, _b);
  }

  // ======================================================================
  // cover
  // ======================================================================

  /**
   * Precomputed cover points, harvested from collider edges at build time.
   *
   * For every collider that stands 0.7-3.2 m above the ground beside it, we walk
   * its perimeter and drop a point 0.55 m out from each face, keeping only points
   * that land on walkable ground low enough for the collider to actually cover an
   * agent. Each point stores its outward normal, so `coverNear` can reject cover
   * that faces the wrong way in O(1) before paying for a LOS test.
   */
  _buildCoverPoints() {
    const out = this.coverPoints;
    out.length = 0;
    const OFF = 0.55;
    const SPACING = 1.15;
    const COVER_CAP = 3200;
    for (const c of this._solids) {
      if (c.noNav && !c.climbable) { /* still usable as cover */ }
      const sy = c.max.y - c.min.y;
      if (sy < 0.6) continue;
      const e = this._extent(c);
      const w = e.max.x - e.min.x, d = e.max.z - e.min.z;
      if (w > 26 || d > 26) continue;             // walls/buildings: edges only
      if (w < 0.15 && d < 0.15) continue;
      for (let side = 0; side < 4; side++) {
        const along = (side < 2) ? w : d;
        const n = Math.max(1, Math.round(along / SPACING));
        for (let k = 0; k < n; k++) {
          const t = (k + 0.5) / n;
          let px, pz, nxv, nzv;
          if (side === 0) { px = e.min.x + w * t; pz = e.max.z + OFF; nxv = 0; nzv = 1; }
          else if (side === 1) { px = e.min.x + w * t; pz = e.min.z - OFF; nxv = 0; nzv = -1; }
          else if (side === 2) { px = e.max.x + OFF; pz = e.min.z + d * t; nxv = 1; nzv = 0; }
          else { px = e.min.x - OFF; pz = e.min.z + d * t; nxv = -1; nzv = 0; }
          const cell = this.cellIndex(px, pz);
          if (cell < 0) continue;
          const node = this._bestLayer(cell, c.min.y + 0.3, 1.6);
          if (node < 0 || !(this.flags[node] & F_WALK)) continue;
          const gy = this.surfY[node];
          const rel = c.max.y - gy;
          if (rel < 0.65 || rel > 3.4) continue;   // no cover / not cover, a wall face
          this.flags[node] |= F_COVER;
          out.push({
            pos: new THREE.Vector3(px, gy, pz),
            nrm: new THREE.Vector3(nxv, 0, nzv),
            height: rel,
            node,
            crouch: rel < 1.35,
          });
          if (out.length >= COVER_CAP) break;
        }
        if (out.length >= COVER_CAP) break;
      }
      if (out.length >= COVER_CAP) break;
    }
    // spatial hash for coverNear
    this._coverGrid.clear();
    const CC = this._coverCell;
    for (let i = 0; i < out.length; i++) {
      const p = out[i].pos;
      const k = Math.floor(p.x / CC) * 6151 + Math.floor(p.z / CC);
      let arr = this._coverGrid.get(k);
      if (!arr) { arr = []; this._coverGrid.set(k, arr); }
      arr.push(i);
    }
    this.stats.cover = out.length;
  }

  /**
   * Best position within `radius` of `pos` that breaks line of sight to
   * `threatPos`. Scored on: does it actually break LOS (hard requirement), how
   * well the cover faces the threat, distance from the agent, and a bonus for
   * standing (rather than crouch-only) cover.
   */
  coverNear(pos, threatPos, radius = 12) {
    const CC = this._coverCell;
    const i0 = Math.floor((pos.x - radius) / CC), i1 = Math.floor((pos.x + radius) / CC);
    const j0 = Math.floor((pos.z - radius) / CC), j1 = Math.floor((pos.z + radius) / CC);
    const r2 = radius * radius;
    let best = null, bestScore = -1e9;
    const tx = threatPos.x, tz = threatPos.z;
    for (let i = i0; i <= i1; i++) {
      for (let j = j0; j <= j1; j++) {
        const arr = this._coverGrid.get(i * 6151 + j);
        if (!arr) continue;
        for (let k = 0; k < arr.length; k++) {
          const cp = this.coverPoints[arr[k]];
          const dx = cp.pos.x - pos.x, dz = cp.pos.z - pos.z;
          const d2 = dx * dx + dz * dz;
          if (d2 > r2) continue;
          // the cover must be between the point and the threat: the outward
          // normal should point roughly AT the threat.
          const tdx = tx - cp.pos.x, tdz = tz - cp.pos.z;
          const tl = Math.hypot(tdx, tdz) || 1;
          const facing = (cp.nrm.x * tdx + cp.nrm.z * tdz) / tl;
          if (facing < 0.25) continue;
          let score = facing * 3.0 - Math.sqrt(d2) * 0.28 + (cp.crouch ? 0 : 1.1);
          if (score < bestScore) continue;
          _c.set(cp.pos.x, cp.pos.y + (cp.crouch ? 0.95 : 1.55), cp.pos.z);
          _b.set(tx, threatPos.y + 1.5, tz);
          if (this.isVisible(_c, _b)) continue;    // not actually covered
          bestScore = score;
          best = cp;
        }
      }
    }
    return best ? best.pos.clone() : null;
  }

  /** All cover points within radius — handy for squad spread. */
  coverPointsNear(pos, radius, out = []) {
    const CC = this._coverCell;
    const i0 = Math.floor((pos.x - radius) / CC), i1 = Math.floor((pos.x + radius) / CC);
    const j0 = Math.floor((pos.z - radius) / CC), j1 = Math.floor((pos.z + radius) / CC);
    const r2 = radius * radius;
    for (let i = i0; i <= i1; i++) {
      for (let j = j0; j <= j1; j++) {
        const arr = this._coverGrid.get(i * 6151 + j);
        if (!arr) continue;
        for (const k of arr) {
          const cp = this.coverPoints[k];
          if (cp.pos.distanceToSquared(pos) <= r2) out.push(cp);
        }
      }
    }
    return out;
  }

  /** Random walkable point, deterministic given the rng. Used for spawning. */
  randomWalkable(rng, near = null, radius = 1e9) {
    for (let tries = 0; tries < 400; tries++) {
      const cell = Math.floor(rng() * this.nCells);
      const n = this.count[cell];
      if (!n) continue;
      const node = cell * LAYERS + Math.floor(rng() * n);
      if (!(this.flags[node] & F_WALK)) continue;
      const p = this.nodePosition(node, new THREE.Vector3());
      if (near && p.distanceTo(near) > radius) continue;
      return p;
    }
    return null;
  }

  dispose() {
    this._bucket.clear();
    this._coverGrid.clear();
    this.links.clear();
    this.coverPoints.length = 0;
    this._solids = null;
  }
}

const DI = [1, -1, 0, 0, 1, 1, -1, -1];
const DJ = [0, 0, 1, -1, 1, -1, 1, -1];

/** Segment vs. AABB / yaw-OBB. */
function segmentHitsCollider(a, b, c) {
  if (!c.yaw) return segmentHitsAABB(a.x, a.y, a.z, b.x, b.y, b.z, c.min, c.max);
  const cx = (c.min.x + c.max.x) * 0.5, cz = (c.min.z + c.max.z) * 0.5;
  const co = Math.cos(-c.yaw), si = Math.sin(-c.yaw);
  const ax = a.x - cx, az = a.z - cz;
  const bx = b.x - cx, bz = b.z - cz;
  const lax = ax * co - az * si, laz = ax * si + az * co;
  const lbx = bx * co - bz * si, lbz = bx * si + bz * co;
  const hx = (c.max.x - c.min.x) * 0.5, hz = (c.max.z - c.min.z) * 0.5;
  _a.set(-hx, c.min.y, -hz);
  _b.set(hx, c.max.y, hz);
  return segmentHitsAABB(lax, a.y, laz, lbx, b.y, lbz, _a, _b);
}

function segmentHitsAABB(ax, ay, az, bx, by, bz, min, max) {
  let t0 = 0, t1 = 1;
  const dx = bx - ax, dy = by - ay, dz = bz - az;
  // X
  if (Math.abs(dx) < 1e-9) { if (ax < min.x || ax > max.x) return false; }
  else {
    let n = (min.x - ax) / dx, f = (max.x - ax) / dx;
    if (n > f) { const t = n; n = f; f = t; }
    if (n > t0) t0 = n;
    if (f < t1) t1 = f;
    if (t0 > t1) return false;
  }
  if (Math.abs(dy) < 1e-9) { if (ay < min.y || ay > max.y) return false; }
  else {
    let n = (min.y - ay) / dy, f = (max.y - ay) / dy;
    if (n > f) { const t = n; n = f; f = t; }
    if (n > t0) t0 = n;
    if (f < t1) t1 = f;
    if (t0 > t1) return false;
  }
  if (Math.abs(dz) < 1e-9) { if (az < min.z || az > max.z) return false; }
  else {
    let n = (min.z - az) / dz, f = (max.z - az) / dz;
    if (n > f) { const t = n; n = f; f = t; }
    if (n > t0) t0 = n;
    if (f < t1) t1 = f;
    if (t0 > t1) return false;
  }
  return true;
}

export { segmentHitsCollider, segmentHitsAABB, F_WALK, F_LEDGE, F_COVER, F_WATER, LAYERS };

function now() {
  return (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
}

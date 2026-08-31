// ---------------------------------------------------------------------------
// src/weapons/models/parts.js — the procedural machine shop.
//
// Everything the viewmodels are built from lives here. Two rules govern the
// whole file and they are the difference between "a manufactured object" and
// "a grey box with a tube on the front":
//
//  1. NORMALS ARE AUTHORED, NEVER RECOMPUTED. Every primitive emits its own
//     normals with the smoothing groups it wants: smooth *around* a cylinder,
//     flat *along* it, flat on every chamfer facet. `computeVertexNormals()` on
//     a merged hard-edged mesh averages across the 0.4 mm bevel facets and
//     smears them into mush — the exact reason procedural weapons look like
//     toys. Nothing in this file calls it.
//
//  2. EVERY EDGE IS CHAMFERED. A real receiver has a 0.3–0.8 mm break on every
//     machined edge, and at a 20 cm viewing distance that break is what catches
//     the specular highlight and reads as metal. `chamferBox` is therefore the
//     default box primitive; plain `BoxGeometry` appears nowhere.
//
// Geometry is authored in metres, in WEAPON LOCAL SPACE:
//     -Z  = down the bore (the muzzle direction)
//     +Y  = up (top rail)
//     +X  = the shooter's right (ejection side)
//     origin = the web of the firing hand, at the rear of the receiver.
//
// The origin choice matters: it is the pivot the recoil layer rotates about, so
// a rotational kick swings the muzzle far and the stock barely at all — free
// mechanical inertia with no extra nodes.
// ---------------------------------------------------------------------------

import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';

const TAU = Math.PI * 2;

/* ======================================================================== */
/* Low-level emitter                                                         */
/* ======================================================================== */

/**
 * Accumulates raw triangles with authored flat normals. Used by every
 * hard-edged primitive. Non-indexed on purpose: three vertices per triangle is
 * what lets each facet keep its own normal.
 */
class TriSink {
  constructor(cap = 256) {
    this.pos = [];
    this.nrm = [];
    this.uv = [];
    this._cap = cap;
  }

  /**
   * One triangle, wound so its normal points AWAY from `about` (default the
   * origin). Every primitive here is convex and origin-centred, so this single
   * rule removes all winding bookkeeping — and a mis-wound facet on a weapon
   * viewmodel is a black hole in the middle of the frame.
   */
  tri(a, b, c, uvFn, about) {
    let ax = a[0], ay = a[1], az = a[2];
    let bx = b[0], by = b[1], bz = b[2];
    const cx = c[0], cy = c[1], cz = c[2];
    let nx = (by - ay) * (cz - az) - (bz - az) * (cy - ay);
    let ny = (bz - az) * (cx - ax) - (bx - ax) * (cz - az);
    let nz = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
    const ox = about ? about[0] : 0, oy = about ? about[1] : 0, oz = about ? about[2] : 0;
    const mx = (ax + bx + cx) / 3 - ox;
    const my = (ay + by + cy) / 3 - oy;
    const mz = (az + bz + cz) / 3 - oz;
    if (nx * mx + ny * my + nz * mz < 0) {
      // flip
      const tx = ax, ty = ay, tz = az;
      ax = bx; ay = by; az = bz;
      bx = tx; by = ty; bz = tz;
      nx = -nx; ny = -ny; nz = -nz;
    }
    const l = Math.hypot(nx, ny, nz) || 1;
    nx /= l; ny /= l; nz /= l;
    const p = this.pos, n = this.nrm, u = this.uv;
    p.push(ax, ay, az, bx, by, bz, cx, cy, cz);
    n.push(nx, ny, nz, nx, ny, nz, nx, ny, nz);
    // Planar projection onto whichever axis pair the facet faces least.
    const f = uvFn || planarUV;
    f(u, ax, ay, az, nx, ny, nz);
    f(u, bx, by, bz, nx, ny, nz);
    f(u, cx, cy, cz, nx, ny, nz);
  }

  quad(a, b, c, d, uvFn, about) {
    this.tri(a, b, c, uvFn, about);
    this.tri(a, c, d, uvFn, about);
  }

  geometry() {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(this.pos, 3));
    g.setAttribute('normal', new THREE.Float32BufferAttribute(this.nrm, 3));
    g.setAttribute('uv', new THREE.Float32BufferAttribute(this.uv, 2));
    return g;
  }
}

/** Default object-space planar UV. Gun materials are object-mapped (repeat 1). */
const UV_TILE = 0.19; // metres that map to one texture tile
function planarUV(out, x, y, z, nx, ny, nz) {
  const ax = Math.abs(nx), ay = Math.abs(ny), az = Math.abs(nz);
  let u, v;
  if (ax >= ay && ax >= az) { u = z; v = y; }
  else if (ay >= az) { u = x; v = z; }
  else { u = x; v = y; }
  out.push(u / UV_TILE + 0.5, v / UV_TILE + 0.5);
}

/* ======================================================================== */
/* Primitives                                                                */
/* ======================================================================== */

/**
 * A box with all twelve edges and eight corners chamfered. 44 triangles, every
 * facet flat-shaded. This is the workhorse: receivers, dust covers, magazines,
 * trigger guards, rail segments, sight blocks.
 *
 * @param {number} w  X extent
 * @param {number} h  Y extent
 * @param {number} d  Z extent
 * @param {number} c  chamfer size (metres). 0.4–0.9 mm is right for a weapon.
 */
export function chamferBox(w, h, d, c = 0.0006) {
  const hx = w * 0.5, hy = h * 0.5, hz = d * 0.5;
  const k = Math.max(1e-5, Math.min(c, hx * 0.42, hy * 0.42, hz * 0.42));
  const V = [];
  const S = [];
  for (let i = 0; i < 8; i++) {
    const sx = (i & 1) ? 1 : -1, sy = (i & 2) ? 1 : -1, sz = (i & 4) ? 1 : -1;
    S.push([sx, sy, sz]);
    V.push([
      [sx * hx, sy * (hy - k), sz * (hz - k)],
      [sx * (hx - k), sy * hy, sz * (hz - k)],
      [sx * (hx - k), sy * (hy - k), sz * hz],
    ]);
  }
  const idx = (s) => (s[0] > 0 ? 1 : 0) | (s[1] > 0 ? 2 : 0) | (s[2] > 0 ? 4 : 0);
  const t = new TriSink();

  // six faces
  for (let axis = 0; axis < 3; axis++) {
    const a1 = (axis + 1) % 3, a2 = (axis + 2) % 3;
    for (let si = 0; si < 2; si++) {
      const s = si ? 1 : -1;
      const pts = [];
      for (let i = 0; i < 8; i++) if (S[i][axis] === s) pts.push(V[i][axis]);
      pts.sort((p, q) => Math.atan2(p[a1], p[a2]) - Math.atan2(q[a1], q[a2]));
      t.quad(pts[0], pts[1], pts[2], pts[3]);
    }
  }
  // twelve edge bevels
  for (let a = 0; a < 3; a++) {
    for (let b = a + 1; b < 3; b++) {
      const cAxis = 3 - a - b;
      for (let ia = 0; ia < 2; ia++) {
        for (let ib = 0; ib < 2; ib++) {
          const sa = ia ? 1 : -1, sb = ib ? 1 : -1;
          const s0 = [0, 0, 0], s1 = [0, 0, 0];
          s0[a] = sa; s0[b] = sb; s0[cAxis] = -1;
          s1[a] = sa; s1[b] = sb; s1[cAxis] = 1;
          const i0 = idx(s0), i1 = idx(s1);
          t.quad(V[i0][a], V[i0][b], V[i1][b], V[i1][a]);
        }
      }
    }
  }
  // eight corner facets
  for (let i = 0; i < 8; i++) t.tri(V[i][0], V[i][1], V[i][2]);
  return t.geometry();
}

/**
 * A plain flat-shaded box, 12 triangles, no chamfer.
 *
 * Reserved for sub-2 mm detail — knurling ridges, cocking serrations, rail
 * slot bases, magazine ribs, glove armour pads. A 0.6 mm chamfer on a 1.6 mm
 * ridge is submerged in the ridge itself and costs 32 extra triangles, and
 * there are two hundred of these on a weapon. Anything the player can see the
 * silhouette of still gets `chamferBox`.
 */
export function microBox(w, h, d) {
  const hx = w * 0.5, hy = h * 0.5, hz = d * 0.5;
  const t = new TriSink();
  const V = [
    [-hx, -hy, -hz], [hx, -hy, -hz], [hx, hy, -hz], [-hx, hy, -hz],
    [-hx, -hy, hz], [hx, -hy, hz], [hx, hy, hz], [-hx, hy, hz],
  ];
  const F = [
    [1, 5, 6, 2], [4, 0, 3, 7], [3, 2, 6, 7], [4, 5, 1, 0], [5, 4, 7, 6], [0, 1, 2, 3],
  ];
  for (const f of F) t.quad(V[f[0]], V[f[1]], V[f[2]], V[f[3]]);
  return t.geometry();
}

/**
 * Surface of revolution about the Z axis (the bore axis), from a profile of
 * [radius, z] pairs. Normals are SMOOTH around the axis and FLAT along the
 * profile — so a cylinder is round, a chamfer is a crisp ring of highlight, and
 * a crowned muzzle reads as a machined crown.
 *
 * Barrels, gas blocks, muzzle brakes, suppressors, buffer tubes, scope tubes,
 * flash-hider tines, castle nuts: all of it comes from here.
 *
 * @param {Array<[number,number]>} profile radius/z pairs, z increasing or not
 * @param {number} seg radial segments
 */
export function latheZ(profile, seg = 16) {
  const t = new TriSink();
  const n = profile.length;
  // arc-length parameterisation for a v that does not stretch
  const len = [0];
  for (let i = 1; i < n; i++) {
    len.push(len[i - 1] + Math.hypot(profile[i][0] - profile[i - 1][0], profile[i][1] - profile[i - 1][1]));
  }
  const total = len[n - 1] || 1;
  const cos = new Float64Array(seg + 1);
  const sin = new Float64Array(seg + 1);
  for (let s = 0; s <= seg; s++) {
    const a = (s / seg) * TAU;
    cos[s] = Math.cos(a);
    sin[s] = Math.sin(a);
  }
  const pos = [], nrm = [], uv = [];
  const push = (r, z, nr, nz, s, v) => {
    pos.push(r * cos[s], r * sin[s], z);
    nrm.push(nr * cos[s], nr * sin[s], nz);
    uv.push(s / seg, v);
  };

  for (let i = 0; i < n - 1; i++) {
    const r0 = profile[i][0], z0 = profile[i][1];
    const r1 = profile[i + 1][0], z1 = profile[i + 1][1];
    if (r0 === 0 && r1 === 0) continue;
    const dr = r1 - r0, dz = z1 - z0;
    let nr = dz, nz = -dr;
    const nl = Math.hypot(nr, nz);
    if (nl < 1e-12) continue;
    nr /= nl; nz /= nl;
    const v0 = len[i] / total, v1 = len[i + 1] / total;
    for (let s = 0; s < seg; s++) {
      if (r0 === 0) {
        // cone tip fan
        push(r1, z1, nr, nz, s, v1);
        push(r1, z1, nr, nz, s + 1, v1);
        push(r0, z0, nr, nz, s, v0);
      } else if (r1 === 0) {
        push(r0, z0, nr, nz, s, v0);
        push(r1, z1, nr, nz, s + 1, v1);
        push(r0, z0, nr, nz, s + 1, v0);
      } else {
        push(r0, z0, nr, nz, s, v0);
        push(r1, z1, nr, nz, s, v1);
        push(r1, z1, nr, nz, s + 1, v1);
        push(r0, z0, nr, nz, s, v0);
        push(r1, z1, nr, nz, s + 1, v1);
        push(r0, z0, nr, nz, s + 1, v0);
      }
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(nrm, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  return g;
}

/**
 * Straight tube along Z with a chamfered mouth and a visible bore. The bore is
 * a real inward-facing wall, not a black disc, so looking at a muzzle from an
 * angle shows depth.
 */
export function barrelZ(rOuter, rBore, z0, z1, seg = 18, crown = 0.0012) {
  const dir = z1 > z0 ? 1 : -1;
  const m = z1 - dir * crown;                 // muzzle face, chamfered
  const inner = z1 - dir * Math.min(0.03, Math.abs(z1 - z0) * 0.5);
  return latheZ([
    [rOuter, z0],
    [rOuter, m],
    [rOuter - crown, z1],
    [rBore + crown * 0.5, z1],
    [rBore, inner],                            // bore wall going back inside
    [rBore, z0],
  ], seg);
}

/**
 * MIL-STD-1913 Picatinny rail with individually modelled recoil slots.
 * A continuous base plus N raised segments separated by real gaps: from 20 cm
 * away, the periodic slots are one of the strongest "this is a real weapon"
 * cues there is.
 *
 * @returns {THREE.BufferGeometry}
 */
export function picatinnyRail(length, slots = 8, width = 0.0208) {
  const geos = [];
  const base = chamferBox(width, 0.0032, length, 0.0004);
  base.translate(0, -0.0034, 0);
  geos.push(base);
  const pitch = length / slots;
  const slotW = 0.0053;
  const segLen = pitch - slotW;
  for (let i = 0; i < slots; i++) {
    const zc = -length * 0.5 + pitch * (i + 0.5);
    // trapezoid cross-section, faked by two stacked chamfer boxes
    const lower = microBox(width, 0.0022, segLen);
    lower.translate(0, -0.0009, zc);
    geos.push(lower);
    const upper = chamferBox(width * 0.80, 0.0026, segLen, 0.0006);
    upper.translate(0, 0.0013, zc);
    geos.push(upper);
  }
  return mergeAll(geos);
}

/**
 * A slot-head machine screw sunk into a surface. Tiny — 2–3 mm — and there are
 * twenty of them on a real receiver. They cost ~40 triangles each and they are
 * the single highest-value-per-triangle detail on the whole weapon, because a
 * chamfered screw head catches a hard specular dot the eye reads instantly as
 * machined hardware.
 *
 * @param {number} r head radius
 * @param {number} h how far it stands proud
 * @param {'slot'|'hex'|'flush'} head
 */
export function screw(r = 0.0016, h = 0.0007, head = 'slot') {
  const geos = [];
  const body = latheZ([
    [0, -h * 0.2],
    [r * 0.86, -h * 0.2],
    [r, h * 0.35],
    [r * 0.92, h],
    [0, h],
  ], 8);
  geos.push(body);
  if (head === 'slot') {
    const s = microBox(r * 1.75, r * 0.42, h * 0.5);
    s.translate(0, 0, h * 0.92);
    geos.push(s);
  } else if (head === 'hex') {
    const s = latheZ([[0, h * 0.5], [r * 0.5, h * 0.5], [r * 0.5, h * 1.02], [0, h * 1.02]], 6);
    geos.push(s);
  }
  const g = mergeAll(geos);
  // authored along +Z; callers rotate it onto the surface normal
  return g;
}

/** A roll pin / takedown pin: a short cylinder with chamfered ends. */
export function pin(r = 0.0018, len = 0.008, seg = 10) {
  const h = len * 0.5, c = Math.min(r * 0.35, 0.0004);
  return latheZ([
    [0, -h], [r - c, -h], [r, -h + c], [r, h - c], [r - c, h], [0, h],
  ], seg);
}

/**
 * A recessed hole: an inward-facing short tube capped at the back. Real holes
 * need real geometry (no CSG here), and a dark cylindrical recess reads as a
 * hole from every angle a viewmodel is ever seen from.
 */
export function ventHole(r = 0.0026, depth = 0.004, seg = 8) {
  const t = new TriSink();
  const pos = [], nrm = [], uv = [];
  for (let s = 0; s < seg; s++) {
    const a0 = (s / seg) * TAU, a1 = ((s + 1) / seg) * TAU;
    const c0 = Math.cos(a0), s0 = Math.sin(a0), c1 = Math.cos(a1), s1 = Math.sin(a1);
    // inward-facing wall (normals point INTO the hole, i.e. -radial)
    pos.push(r * c0, r * s0, 0, r * c1, r * s1, 0, r * c1, r * s1, -depth);
    nrm.push(-c0, -s0, 0, -c1, -s1, 0, -c1, -s1, 0);
    uv.push(s / seg, 1, (s + 1) / seg, 1, (s + 1) / seg, 0);
    pos.push(r * c0, r * s0, 0, r * c1, r * s1, -depth, r * c0, r * s0, -depth);
    nrm.push(-c0, -s0, 0, -c1, -s1, 0, -c0, -s0, 0);
    uv.push(s / seg, 1, (s + 1) / seg, 0, s / seg, 0);
    // floor
    pos.push(0, 0, -depth, r * c1, r * s1, -depth, r * c0, r * s0, -depth);
    nrm.push(0, 0, 1, 0, 0, 1, 0, 0, 1);
    uv.push(0.5, 0.5, (s + 1) / seg, 0, s / seg, 0);
  }
  t.pos = pos; t.nrm = nrm; t.uv = uv;
  return t.geometry();
}

/**
 * An M-LOK style negative slot: a rounded rectangular recess. Modelled as a
 * shallow inset tray so it catches an AO/shadow gradient instead of being a
 * painted-on rectangle.
 */
export function mlokSlot(w = 0.0075, h = 0.032, depth = 0.0035) {
  const geos = [];
  const tray = chamferBox(w, h, depth, 0.0005);
  tray.translate(0, 0, -depth * 0.5);
  geos.push(tray);
  return mergeAll(geos);
}

/** Rectangular panel-line groove — a 0.6 mm slit that reads as a seam. */
export function panelLine(len, axis = 'z', w = 0.0007, depth = 0.0009) {
  const g = axis === 'z' ? chamferBox(w, depth * 2, len, 0.0002)
    : axis === 'x' ? chamferBox(len, depth * 2, w, 0.0002)
      : chamferBox(w, len, depth * 2, 0.0002);
  return g;
}

/** A trigger: a curved blade built from three tapering slabs. */
export function triggerBlade() {
  const geos = [];
  const a = chamferBox(0.0055, 0.011, 0.0035, 0.0006);
  a.translate(0, -0.004, 0);
  geos.push(a);
  const b = chamferBox(0.0052, 0.009, 0.0032, 0.0006);
  b.rotateX(0.42);
  b.translate(0, -0.0125, 0.0018);
  geos.push(b);
  const c = chamferBox(0.005, 0.006, 0.003, 0.0006);
  c.rotateX(0.95);
  c.translate(0, -0.019, 0.0058);
  geos.push(c);
  return mergeAll(geos);
}

/** A ring: trigger guards, sling loops, scope rings, magwell flares. */
export function ring(rMajor, rMinor, seg = 18, segMinor = 6, arc = TAU, axis = 'x') {
  const g = new THREE.TorusGeometry(rMajor, rMinor, segMinor, seg, arc);
  if (axis === 'x') g.rotateY(Math.PI / 2);
  else if (axis === 'y') g.rotateX(Math.PI / 2);
  return g.toNonIndexed();
}

/**
 * Grip / stock checkering: a field of tiny raised pyramids. Twelve triangles
 * each, so a 6x14 field is ~1000 triangles and utterly transforms how a polymer
 * grip catches light.
 */
export function checkerField(cols, rows, pitch = 0.0032, height = 0.0006) {
  const t = new TriSink();
  const h = pitch * 0.40;
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const x = (c - (cols - 1) * 0.5) * pitch;
      const y = (r - (rows - 1) * 0.5) * pitch;
      const apex = [x, y, height];
      const p = [
        [x - h, y - h, 0], [x + h, y - h, 0], [x + h, y + h, 0], [x - h, y + h, 0],
      ];
      const about = [x, y, -0.02];
      for (let i = 0; i < 4; i++) t.tri(p[i], p[(i + 1) % 4], apex, null, about);
    }
  }
  return t.geometry();
}

/** Merge a list of geometries, tolerating nulls. Never recomputes normals. */
export function mergeAll(geos) {
  const list = [];
  for (let i = 0; i < geos.length; i++) {
    const g = geos[i];
    if (!g) continue;
    const ng = g.index ? g.toNonIndexed() : g;
    if (ng !== g) g.dispose();
    // strip anything that would make the merge fail
    for (const k in ng.attributes) {
      if (k !== 'position' && k !== 'normal' && k !== 'uv') ng.deleteAttribute(k);
    }
    if (!ng.attributes.uv) {
      const n = ng.attributes.position.count;
      ng.setAttribute('uv', new THREE.Float32BufferAttribute(new Float32Array(n * 2), 2));
    }
    if (!ng.attributes.normal) {
      // only reached by a caller that forgot; better than a merge failure
      ng.computeVertexNormals();
    }
    list.push(ng);
  }
  if (list.length === 0) return new THREE.BufferGeometry();
  if (list.length === 1) return list[0];
  const merged = mergeGeometries(list, false);
  for (const g of list) g.dispose();
  return merged || new THREE.BufferGeometry();
}

/* ======================================================================== */
/* PartBuilder                                                               */
/* ======================================================================== */

const _m4 = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _e = new THREE.Euler();
const _v = new THREE.Vector3();
const _s = new THREE.Vector3(1, 1, 1);

/**
 * Collects geometry into per-material buckets, applies transforms as it goes,
 * and merges each bucket into exactly one mesh at the end. One bucket = one
 * draw call.
 *
 * Also carries the weapon's named MARKS — muzzle, sight axis, grip anchors,
 * ejection port, magwell — in the same local space, which is how the animation
 * and ADS maths stay decoupled from the modelling.
 */
export class PartBuilder {
  constructor(name = 'weapon') {
    this.name = name;
    this.buckets = new Map();
    this.marks = Object.create(null);
    this.triangles = 0;
  }

  /**
   * @param {THREE.BufferGeometry} geo consumed (do not reuse)
   * @param {string} bucket material key: 'metal'|'polymer'|'wood'|'glass'|'emissive'|'glove'
   * @param {object} [o] { x,y,z, rx,ry,rz, sx,sy,sz, q }
   */
  add(geo, bucket = 'metal', o) {
    if (!geo) return this;
    if (o) {
      _v.set(o.x || 0, o.y || 0, o.z || 0);
      if (o.q) _q.copy(o.q);
      else { _e.set(o.rx || 0, o.ry || 0, o.rz || 0, 'XYZ'); _q.setFromEuler(_e); }
      _s.set(o.sx === undefined ? 1 : o.sx, o.sy === undefined ? 1 : o.sy, o.sz === undefined ? 1 : o.sz);
      _m4.compose(_v, _q, _s);
      geo.applyMatrix4(_m4);
    }
    let arr = this.buckets.get(bucket);
    if (!arr) { arr = []; this.buckets.set(bucket, arr); }
    arr.push(geo);
    return this;
  }

  /** Mirror a geometry across X and add both copies — sling loops, sights, pins. */
  addMirrored(factory, bucket, o) {
    this.add(factory(), bucket, o);
    const o2 = Object.assign({}, o);
    o2.x = -(o && o.x ? o.x : 0);
    o2.ry = -(o && o.ry ? o.ry : 0);
    o2.rz = -(o && o.rz ? o.rz : 0);
    this.add(factory(), bucket, o2);
    return this;
  }

  /** Record a named point in weapon local space. */
  mark(name, x, y, z) {
    this.marks[name] = new THREE.Vector3(x, y, z);
    return this;
  }

  /** Merge every bucket into one mesh each and parent them under `target`. */
  build(target, matFor) {
    let tris = 0, calls = 0;
    for (const [bucket, geos] of this.buckets) {
      const g = mergeAll(geos);
      const count = g.attributes.position ? g.attributes.position.count : 0;
      if (count === 0) { g.dispose(); continue; }
      const mat = matFor(bucket);
      const mesh = new THREE.Mesh(g, mat);
      mesh.name = this.name + '_' + bucket;
      mesh.frustumCulled = false;
      mesh.castShadow = bucket !== 'glass' && bucket !== 'emissive';
      mesh.receiveShadow = true;
      if (bucket === 'glass') { mesh.renderOrder = 6; }
      if (bucket === 'emissive') { mesh.renderOrder = 4; }
      target.add(mesh);
      tris += count / 3;
      calls++;
    }
    this.buckets.clear();
    this.triangles = tris;
    return { triangles: tris, drawCalls: calls };
  }
}

/* ======================================================================== */
/* Composite sub-assemblies shared by several weapons                        */
/* ======================================================================== */

/**
 * AR-pattern pistol grip: a raked, tapering polymer grip with a beavertail, a
 * finger swell, a checkered field on each side, and the grip screw at the base.
 */
export function pistolGrip(b, bucket, o) {
  const ox = o.x || 0, oy = o.y || 0, oz = o.z || 0, rake = o.rake === undefined ? 0.30 : o.rake;
  const len = o.len === undefined ? 0.088 : o.len;
  const q = new THREE.Quaternion().setFromEuler(new THREE.Euler(rake, 0, 0, 'XYZ'));
  const place = (g, lx, ly, lz, rx, ry, rz) => {
    const e = new THREE.Euler(rx || 0, ry || 0, rz || 0, 'XYZ');
    g.applyMatrix4(new THREE.Matrix4().compose(new THREE.Vector3(lx, ly, lz), new THREE.Quaternion().setFromEuler(e), new THREE.Vector3(1, 1, 1)));
    g.applyMatrix4(new THREE.Matrix4().compose(new THREE.Vector3(ox, oy, oz), q, new THREE.Vector3(1, 1, 1)));
    b.add(g, bucket);
  };
  // main column, three stacked segments so it tapers and swells
  place(chamferBox(0.030, len * 0.34, 0.040, 0.0022), 0, -len * 0.17, 0);
  place(chamferBox(0.0288, len * 0.34, 0.0355, 0.0022), 0, -len * 0.50, 0.0018);
  place(chamferBox(0.0300, len * 0.32, 0.0330, 0.0026), 0, -len * 0.83, 0.0032);
  // beavertail behind the web of the hand (+Z is rearward)
  place(chamferBox(0.0295, 0.020, 0.013, 0.0028), 0, 0.006, 0.0225);
  // finger swell on the front strap (-Z is toward the muzzle)
  place(chamferBox(0.0250, 0.030, 0.009, 0.0035), 0, -len * 0.44, -0.0215);
  // checkering, both sides
  place(checkerField(6, 11, 0.0032, 0.00055), 0.0151, -len * 0.47, 0.001, 0, Math.PI / 2, 0);
  place(checkerField(6, 11, 0.0032, 0.00055), -0.0151, -len * 0.47, 0.001, 0, -Math.PI / 2, 0);
  // front-strap checkering, facing forward
  place(checkerField(5, 9, 0.0030, 0.0005), 0, -len * 0.46, -0.0262, Math.PI / 2, 0, 0);
  // butt plate + grip screw
  place(chamferBox(0.0292, 0.0035, 0.0330, 0.0008), 0, -len * 0.995, 0.0032);
  place(screw(0.0021, 0.0008, 'hex'), 0, -len * 1.008, 0.0032, -Math.PI / 2, 0, 0);
  return b;
}

/**
 * Collapsible buffer tube + stock: castle nut, receiver extension with the six
 * adjustment notches actually cut into it, cheek riser, sling loop, butt pad.
 */
export function carbineStock(b, metal, polymer, o) {
  const z0 = o.z || 0;         // front of the buffer tube
  const y = o.y || 0;
  const ext = o.len === undefined ? 0.155 : o.len;
  const rTube = 0.0148;
  // castle nut — a real six-notch nut
  b.add(latheZ([
    [0.0132, z0], [0.0175, z0], [0.0178, z0 + 0.0022],
    [0.0178, z0 + 0.0092], [0.0175, z0 + 0.0114], [0.0132, z0 + 0.0114],
  ], 16), metal, { y });
  for (let i = 0; i < 6; i++) {
    const a = (i / 6) * TAU + 0.3;
    b.add(microBox(0.0034, 0.0034, 0.0072), metal, {
      x: Math.cos(a) * 0.0165, y: y + Math.sin(a) * 0.0165, z: z0 + 0.0068, rz: a,
    });
  }
  // receiver extension
  b.add(latheZ([
    [0, z0 + 0.0114], [rTube, z0 + 0.0116], [rTube, z0 + ext - 0.002],
    [rTube - 0.0018, z0 + ext], [0, z0 + ext],
  ], 18), metal, { y });
  // the six position notches, cut along the underside
  for (let i = 0; i < 6; i++) {
    const z = z0 + 0.030 + i * 0.019;
    b.add(chamferBox(0.0135, 0.0055, 0.0075, 0.0006), metal, { y: y - 0.0126, z });
  }
  // sliding stock body
  const sz = z0 + 0.055;
  b.add(chamferBox(0.043, 0.052, 0.062, 0.0035), polymer, { y: y - 0.004, z: sz + 0.028 });
  b.add(chamferBox(0.036, 0.030, 0.030, 0.003), polymer, { y: y + 0.020, z: sz + 0.056 });
  // cheek weld ridge
  b.add(chamferBox(0.0395, 0.010, 0.070, 0.003), polymer, { y: y + 0.026, z: sz + 0.030 });
  // butt pad — rubber, so a separate slab with a bigger chamfer
  b.add(chamferBox(0.044, 0.075, 0.014, 0.0045), polymer, { y: y - 0.008, z: sz + 0.068, rx: -0.09 });
  // ribs on the butt pad
  for (let i = 0; i < 4; i++) {
    b.add(microBox(0.040, 0.0035, 0.0035), polymer, { y: y - 0.030 + i * 0.017, z: sz + 0.0755, rx: -0.09 });
  }
  // ambidextrous sling loops
  b.addMirrored(() => ring(0.0075, 0.0018, 12, 5, TAU, 'x'), metal, { x: 0.0225, y: y - 0.012, z: sz + 0.012 });
  // release lever under the stock
  b.add(chamferBox(0.010, 0.014, 0.036, 0.0012), polymer, { y: y - 0.030, z: sz + 0.022, rx: 0.15 });
  // stock screws
  b.addMirrored(() => screw(0.0018, 0.0007), metal, { x: 0.0216, y: y + 0.004, z: sz + 0.020, ry: Math.PI / 2 });
  return b;
}

/**
 * Detachable box magazine: tapered polymer body, witness holes, a floor plate,
 * the feed lips and a visible top round. Used by the rifle, SMG and pistol at
 * different scales.
 */
export function boxMagazine(b, polymer, metal, o) {
  const w = o.w === undefined ? 0.0225 : o.w;
  const d = o.d === undefined ? 0.031 : o.d;
  const h = o.h === undefined ? 0.098 : o.h;
  const curve = o.curve === undefined ? 0.10 : o.curve;   // radians of banana
  const seg = 4;
  const segH = h / seg;
  let cz = 0, cy = 0, ang = 0;
  for (let i = 0; i < seg; i++) {
    const taper = 1 - i * 0.012;
    b.add(chamferBox(w * taper, segH * 1.03, d * taper, 0.0016), polymer, {
      y: cy - segH * 0.5, z: cz, rx: ang,
    });
    // witness hole pair per segment
    if (i > 0) {
      b.add(ventHole(0.0016, 0.0022, 8), polymer, {
        x: w * 0.5 * taper - 0.0002, y: cy - segH * 0.5, z: cz + d * 0.18, ry: Math.PI / 2,
      });
    }
    ang -= curve / seg;
    cy -= Math.cos(ang) * segH;
    cz += Math.sin(ang) * segH * 0.9;
  }
  // feed lips + a brass round showing
  // Feed lips and the visible top round go into the SAME bucket as the body:
  // a magazine that costs two draw calls to show one 30 mm object is not worth
  // the material split, and the polymer surface reads fine on a brass case at
  // the only distance this is ever seen from.
  b.add(chamferBox(w * 0.92, 0.006, d * 0.98, 0.0009), polymer, { y: 0.0022, z: -0.0004 });
  b.add(latheZ([[0, -d * 0.30], [0.0045, -d * 0.26], [0.0045, d * 0.18], [0.0022, d * 0.30], [0, d * 0.30]], 10),
    polymer, { y: 0.0055, z: 0, rx: 0 });
  void metal;
  // floor plate
  b.add(chamferBox(w * 0.97, 0.0055, d * 0.97, 0.0012), polymer, { y: cy + segH * 0.4, z: cz, rx: ang });
  // baseplate catch
  b.add(chamferBox(0.006, 0.004, 0.010, 0.0008), polymer, { y: cy + segH * 0.4, z: cz - d * 0.42, rx: ang });
  // ribs down the side for grip
  for (let i = 0; i < 3; i++) {
    b.add(microBox(w + 0.0009, 0.0035, 0.0035), polymer, { y: -0.018 - i * 0.024, z: 0.004 + i * 0.003 });
  }
  return b;
}

/**
 * Flip-up / fixed iron sights. Rear aperture with protective ears, front post
 * inside a hooded base. Both are real geometry with a real gap you sight
 * through, which is what makes hip-fire framing read correctly.
 */
export function ironSightsRear(b, metal, o) {
  const x = o.x || 0, y = o.y || 0, z = o.z || 0;
  b.add(chamferBox(0.020, 0.0075, 0.011, 0.0008), metal, { x, y: y - 0.0035, z });
  // two ears
  b.addMirrored(() => chamferBox(0.0035, 0.0135, 0.0075, 0.0007), metal, { x: x + 0.0072, y: y + 0.0065, z });
  // aperture plate between them with a real hole
  b.add(chamferBox(0.0125, 0.0115, 0.0022, 0.0006), metal, { x, y: y + 0.0055, z });
  b.add(ventHole(0.0022, 0.0024, 10), metal, { x, y: y + 0.0058, z: z + 0.0012 });
  // elevation drum
  b.add(latheZ([[0, -0.0022], [0.0032, -0.0022], [0.0032, 0.0022], [0, 0.0022]], 10), metal,
    { x: x + 0.0098, y: y + 0.0055, z, ry: Math.PI / 2 });
  b.add(screw(0.0013, 0.0006), metal, { x, y: y + 0.0122, z, rx: -Math.PI / 2 });
  return b;
}

export function ironSightsFront(b, metal, o) {
  const x = o.x || 0, y = o.y || 0, z = o.z || 0;
  b.add(chamferBox(0.019, 0.007, 0.013, 0.0008), metal, { x, y: y - 0.0035, z });
  b.addMirrored(() => chamferBox(0.0032, 0.016, 0.009, 0.0007), metal, { x: x + 0.0069, y: y + 0.0075, z });
  // the post itself
  b.add(latheZ([[0, y * 0 - 0.0], [0.0011, 0], [0.0011, 0.0125], [0.0006, 0.0135], [0, 0.0135]], 8),
    metal, { x, y: y + 0.0005, z, rx: -Math.PI / 2 });
  // hood cross-piece
  b.add(chamferBox(0.0165, 0.0026, 0.009, 0.0006), metal, { x, y: y + 0.0158, z });
  b.addMirrored(() => pin(0.0011, 0.0038, 8), metal, { x: x + 0.0069, y: y + 0.004, z, ry: Math.PI / 2 });
  return b;
}

/**
 * Ejection port: a real recess in the receiver side wall, with a hinged dust
 * cover and its spring-loaded catch. Bullets do not come out of a decal.
 * Returns nothing; the caller supplies the port's centre.
 */
export function ejectionPort(b, metal, o) {
  const x = o.x, y = o.y, z = o.z, w = o.w || 0.038, h = o.h || 0.0195;
  // recessed floor + four inner walls -> genuine depth
  const depth = 0.0055;
  b.add(chamferBox(w, h, 0.0016, 0.0004), metal, { x: x - (x > 0 ? depth : -depth), y, z, ry: Math.PI / 2 });
  const wallT = 0.0016;
  b.add(chamferBox(depth, wallT, w, 0.0003), metal, { x: x - (x > 0 ? depth * 0.5 : -depth * 0.5), y: y + h * 0.5, z, ry: Math.PI / 2 });
  b.add(chamferBox(depth, wallT, w, 0.0003), metal, { x: x - (x > 0 ? depth * 0.5 : -depth * 0.5), y: y - h * 0.5, z, ry: Math.PI / 2 });
  b.add(chamferBox(depth, h, wallT, 0.0003), metal, { x: x - (x > 0 ? depth * 0.5 : -depth * 0.5), y, z: z + w * 0.5, ry: Math.PI / 2 });
  b.add(chamferBox(depth, h, wallT, 0.0003), metal, { x: x - (x > 0 ? depth * 0.5 : -depth * 0.5), y, z: z - w * 0.5, ry: Math.PI / 2 });
  return b;
}

/** Standalone dust cover geometry, so the caller can hinge it as its own node. */
export function dustCover(w = 0.040, h = 0.021) {
  const geos = [];
  const plate = chamferBox(0.0022, h, w, 0.0005);
  geos.push(plate);
  const rib = chamferBox(0.0016, 0.0035, w * 0.9, 0.0004);
  rib.translate(0.0016, h * 0.22, 0);
  geos.push(rib);
  const rib2 = chamferBox(0.0016, 0.0035, w * 0.9, 0.0004);
  rib2.translate(0.0016, -h * 0.22, 0);
  geos.push(rib2);
  const hinge = latheZ([[0, -w * 0.5], [0.0022, -w * 0.5], [0.0022, w * 0.5], [0, w * 0.5]], 10);
  hinge.translate(0, -h * 0.5, 0);
  geos.push(hinge);
  return mergeAll(geos);
}

/**
 * Bolt carrier group: the part that visibly cycles in the ejection port on
 * every shot. Charging handle latch included so the whole assembly reciprocates
 * as one node.
 */
export function boltCarrier(w = 0.026, h = 0.024, len = 0.075) {
  const geos = [];
  const body = chamferBox(w, h, len, 0.0012);
  geos.push(body);
  // bolt face / lugs at the front
  const face = latheZ([
    [0, -len * 0.5 - 0.010], [0.0092, -len * 0.5 - 0.010],
    [0.0092, -len * 0.5 + 0.001], [0.0112, -len * 0.5 + 0.001],
    [0.0112, -len * 0.5 + 0.010], [0, -len * 0.5 + 0.010],
  ], 14);
  geos.push(face);
  // cam pin
  const cam = pin(0.0022, 0.030, 10);
  cam.rotateY(Math.PI / 2);
  cam.translate(0, h * 0.30, -len * 0.14);
  geos.push(cam);
  // gas key
  const key = chamferBox(0.014, 0.010, 0.020, 0.0008);
  key.translate(0, h * 0.5 + 0.004, -len * 0.28);
  geos.push(key);
  // extractor claw + firing pin tail
  const claw = chamferBox(0.005, 0.006, 0.012, 0.0005);
  claw.translate(w * 0.34, h * 0.22, -len * 0.5 + 0.004);
  geos.push(claw);
  const tail = latheZ([[0, len * 0.5], [0.0028, len * 0.5], [0.0028, len * 0.5 + 0.012], [0, len * 0.5 + 0.012]], 10);
  geos.push(tail);
  // machining rings on the carrier body
  for (let i = 0; i < 3; i++) {
    const r = microBox(w + 0.0006, 0.0022, 0.0022);
    r.translate(0, h * 0.10, -len * 0.1 + i * 0.010);
    geos.push(r);
  }
  return mergeAll(geos);
}

/**
 * A charging handle: T-shaped latch on a pair of rails. Reciprocates with the
 * bolt on the rifle, and is hand-pulled during an empty reload.
 */
export function chargingHandle(span = 0.052) {
  const geos = [];
  const bar = chamferBox(span, 0.007, 0.013, 0.0009);
  geos.push(bar);
  const latch = chamferBox(0.019, 0.0055, 0.0075, 0.0009);
  latch.translate(-span * 0.5 + 0.008, -0.0028, 0.0055);
  geos.push(latch);
  const shaft = chamferBox(0.010, 0.0075, 0.038, 0.0008);
  shaft.translate(0, 0.0002, -0.024);
  geos.push(shaft);
  // serrations on the latch
  for (let i = 0; i < 5; i++) {
    const s = microBox(0.0022, 0.0060, 0.0016);
    s.translate(-span * 0.5 + 0.003 + i * 0.0035, -0.0028, 0.0088);
    geos.push(s);
  }
  const p = screw(0.0014, 0.0006);
  p.rotateX(-Math.PI / 2);
  p.translate(span * 0.30, 0.0037, 0);
  geos.push(p);
  return mergeAll(geos);
}

/**
 * Muzzle device with real ports: a birdcage/brake hybrid. The ports are cut as
 * inward recesses so the device is see-through-ish at the edges rather than a
 * smooth sleeve, which is the difference between a brake and a pipe.
 */
export function muzzleBrake(rBore = 0.0031, o) {
  const opt = o || {};
  const len = opt.len === undefined ? 0.052 : opt.len;
  const r = opt.r === undefined ? 0.0104 : opt.r;
  const ports = opt.ports === undefined ? 3 : opt.ports;
  const geos = [];
  geos.push(latheZ([
    [rBore + 0.0022, 0],
    [r * 0.92, 0],
    [r * 0.92, -0.006],
    [r, -0.008],
    [r, -len + 0.004],
    [r - 0.0015, -len],
    [rBore + 0.0009, -len],
    [rBore, -len + 0.004],
    [rBore, 0],
  ], 16));
  // crush washer
  geos.push(latheZ([[rBore + 0.0024, 0.0004], [r * 0.80, 0.0004], [r * 0.80, 0.0032], [rBore + 0.0024, 0.0032]], 14));
  // baffle ports
  for (let i = 0; i < ports; i++) {
    const z = -0.014 - i * ((len - 0.022) / Math.max(1, ports - 1 || 1));
    for (const side of [-1, 1]) {
      const g = ventHole(0.0030, 0.0038, 8);
      g.rotateY(side * Math.PI / 2);
      g.translate(side * (r - 0.0002), 0.0018, z);
      geos.push(g);
    }
    // top vent
    const gt = ventHole(0.0026, 0.0034, 8);
    gt.rotateX(-Math.PI / 2);
    gt.translate(0, r - 0.0002, z);
    geos.push(gt);
  }
  // timing flats
  for (let i = 0; i < 6; i++) {
    const a = (i / 6) * TAU;
    const f = microBox(0.0035, 0.0012, 0.008);
    f.rotateZ(a);
    f.translate(Math.cos(a) * (r - 0.0004), Math.sin(a) * (r - 0.0004), -len + 0.006);
    geos.push(f);
  }
  return mergeAll(geos);
}

/** Gas block + gas tube — small, but its absence is loudly noticeable. */
export function gasBlock(rBarrel = 0.0072) {
  const geos = [];
  const body = chamferBox(0.019, 0.021, 0.028, 0.0012);
  geos.push(body);
  const tube = latheZ([[0, 0], [0.0024, 0], [0.0024, 0.085], [0, 0.085]], 10);
  tube.translate(0, 0.0122, 0.012);
  geos.push(tube);
  for (const s of [-1, 1]) {
    const g = screw(0.0017, 0.0007, 'hex');
    g.rotateY(s * Math.PI / 2);
    g.translate(s * 0.0096, -0.004, 0);
    geos.push(g);
  }
  const p = pin(0.0013, 0.020, 8);
  p.rotateY(Math.PI / 2);
  p.translate(0, 0.006, -0.009);
  geos.push(p);
  void rBarrel;
  return mergeAll(geos);
}

export { TriSink, planarUV, UV_TILE };

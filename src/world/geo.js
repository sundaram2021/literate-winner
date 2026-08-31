// ---------------------------------------------------------------------------
// geo.js — procedural geometry helper library for AL-RAQIB CROSSING
//
// Everything the level art is built from lives here. Three rules govern the API:
//
// 1. UVs ARE IN METRES. MaterialLibrary pre-configures every tiling material
//    with `repeat = 1 / tileSize`, so a 6 m x 3 m wall must be authored with
//    u in [0,6] and v in [0,3]. Every builder in this file obeys that, which is
//    why texel density is identical on a kerb stone and on a tower wall. Getting
//    this wrong is the single most visible "prototype blockout" tell there is.
//
// 2. EVERY GEOMETRY CARRIES A COLOR ATTRIBUTE. Vertex colours are used for cheap
//    baked AO (see applyVertexColorAO / bakeAOFromBoxes) and for per-instance
//    tonal variation. mergeGeometries requires a uniform attribute set, so the
//    builders always emit `color`, defaulted to white.
//
// 3. NOTHING ALLOCATES A MATERIAL. Materials come from MaterialLibrary only.
//
// Coordinate conventions: +X east, +Y up, +Z north. Yaw rotates about +Y.
// ---------------------------------------------------------------------------

import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';

const _v = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _e = new THREE.Euler();

export const EPS = 1e-6;

// ---------------------------------------------------------------------------
// raw builder — a tiny push-triangles accumulator used by the primitives
// ---------------------------------------------------------------------------

export class Mesher {
  constructor() {
    this.pos = [];
    this.nrm = [];
    this.uv = [];
    this.col = [];
    this.idx = [];
  }

  get vertexCount() { return this.pos.length / 3; }

  vert(x, y, z, nx, ny, nz, u, v, r = 1, g = 1, b = 1) {
    this.pos.push(x, y, z);
    this.nrm.push(nx, ny, nz);
    this.uv.push(u, v);
    this.col.push(r, g, b);
    return this.pos.length / 3 - 1;
  }

  tri(a, b, c) { this.idx.push(a, b, c); }

  quad(a, b, c, d) { this.idx.push(a, b, c, a, c, d); }

  /**
   * A planar quad from four corners, with a flat normal derived from the winding
   * and UVs projected onto the quad's own tangent frame in metres. This is the
   * workhorse: it means an arbitrary trapezoid (a slope apron, a leaning slab)
   * still gets correct, consistently scaled texture density.
   */
  planarQuad(p0, p1, p2, p3, opts = {}) {
    const n = opts.normal ? _v.copy(opts.normal) : faceNormal(p0, p1, p2, _v);
    const nx = n.x, ny = n.y, nz = n.z;
    // tangent frame: u along p0->p1, v perpendicular in-plane
    _v2.copy(p1).sub(p0);
    if (_v2.lengthSq() < EPS) _v2.set(1, 0, 0);
    const tu = _v2.clone().normalize();
    const tv = new THREE.Vector3().crossVectors(n, tu).normalize().multiplyScalar(-1);
    const du = opts.uOff || 0;
    const dv = opts.vOff || 0;
    const us = opts.uScale == null ? 1 : opts.uScale;
    const vs = opts.vScale == null ? 1 : opts.vScale;
    const c = opts.color;
    const cr = c ? c[0] : 1, cg = c ? c[1] : 1, cb = c ? c[2] : 1;
    const base = this.pos.length / 3;
    for (const p of [p0, p1, p2, p3]) {
      const rx = p.x - p0.x, ry = p.y - p0.y, rz = p.z - p0.z;
      const u = (rx * tu.x + ry * tu.y + rz * tu.z) * us + du;
      const vv = (rx * tv.x + ry * tv.y + rz * tv.z) * vs + dv;
      this.vert(p.x, p.y, p.z, nx, ny, nz, u, vv, cr, cg, cb);
    }
    this.quad(base, base + 1, base + 2, base + 3);
    return this;
  }

  planarTri(p0, p1, p2, opts = {}) {
    const n = opts.normal ? _v.copy(opts.normal) : faceNormal(p0, p1, p2, _v);
    const nx = n.x, ny = n.y, nz = n.z;
    _v2.copy(p1).sub(p0);
    if (_v2.lengthSq() < EPS) _v2.set(1, 0, 0);
    const tu = _v2.clone().normalize();
    const tv = new THREE.Vector3().crossVectors(n, tu).normalize().multiplyScalar(-1);
    const du = opts.uOff || 0, dv = opts.vOff || 0;
    const base = this.pos.length / 3;
    for (const p of [p0, p1, p2]) {
      const rx = p.x - p0.x, ry = p.y - p0.y, rz = p.z - p0.z;
      this.vert(p.x, p.y, p.z, nx, ny, nz,
        rx * tu.x + ry * tu.y + rz * tu.z + du,
        rx * tv.x + ry * tv.y + rz * tv.z + dv);
    }
    this.tri(base, base + 1, base + 2);
    return this;
  }

  geometry() {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(this.pos, 3));
    g.setAttribute('normal', new THREE.Float32BufferAttribute(this.nrm, 3));
    g.setAttribute('uv', new THREE.Float32BufferAttribute(this.uv, 2));
    g.setAttribute('color', new THREE.Float32BufferAttribute(this.col, 3));
    g.setIndex(this.idx);
    return g;
  }
}

function faceNormal(a, b, c, out) {
  const ax = b.x - a.x, ay = b.y - a.y, az = b.z - a.z;
  const bx = c.x - a.x, by = c.y - a.y, bz = c.z - a.z;
  out.set(ay * bz - az * by, az * bx - ax * bz, ax * by - ay * bx);
  const l = out.length();
  if (l < EPS) out.set(0, 1, 0); else out.multiplyScalar(1 / l);
  return out;
}

// ---------------------------------------------------------------------------
// primitives
// ---------------------------------------------------------------------------

const FACES = [
  // key,   normal,      uAxis,        vAxis
  ['px', [1, 0, 0], [0, 0, -1], [0, 1, 0]],
  ['nx', [-1, 0, 0], [0, 0, 1], [0, 1, 0]],
  ['py', [0, 1, 0], [1, 0, 0], [0, 0, 1]],
  ['ny', [0, -1, 0], [1, 0, 0], [0, 0, -1]],
  ['pz', [0, 0, 1], [1, 0, 0], [0, 1, 0]],
  ['nz', [0, 0, -1], [-1, 0, 0], [0, 1, 0]],
];

/**
 * Axis-aligned box centred on the origin with WORLD-SCALED UVs (metres).
 *
 * opts:
 *   skip:   array of face keys to omit ('px','nx','py','ny','pz','nz'). Omitting
 *           hidden faces is where most of the triangle budget is won — a wall in
 *           a terrace only ever needs three of its six faces.
 *   uOff/vOff: metre offset into the texture, so identical adjacent boxes do not
 *           tile in lockstep (a dead giveaway of instancing).
 *   color:  [r,g,b] vertex colour tint.
 */
export function uvBox(w, h, d, opts = {}) {
  const m = new Mesher();
  const hw = w * 0.5, hh = h * 0.5, hd = d * 0.5;
  const skip = opts.skip || null;
  const uOff = opts.uOff || 0, vOff = opts.vOff || 0;
  const c = opts.color;
  const cr = c ? c[0] : 1, cg = c ? c[1] : 1, cb = c ? c[2] : 1;
  for (const [key, n, ua, va] of FACES) {
    if (skip && skip.indexOf(key) >= 0) continue;
    // face centre
    const cx = n[0] * hw, cy = n[1] * hh, cz = n[2] * hd;
    // half extents along u and v
    const eu = Math.abs(ua[0]) * hw + Math.abs(ua[1]) * hh + Math.abs(ua[2]) * hd;
    const ev = Math.abs(va[0]) * hw + Math.abs(va[1]) * hh + Math.abs(va[2]) * hd;
    const base = m.vertexCount;
    for (const [su, sv] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) {
      const x = cx + ua[0] * eu * su + va[0] * ev * sv;
      const y = cy + ua[1] * eu * su + va[1] * ev * sv;
      const z = cz + ua[2] * eu * su + va[2] * ev * sv;
      m.vert(x, y, z, n[0], n[1], n[2], eu * su + uOff, ev * sv + vOff, cr, cg, cb);
    }
    m.quad(base, base + 1, base + 2, base + 3);
  }
  return m.geometry();
}

export const box = uvBox;

/**
 * Box with chamfered vertical edges (and optionally horizontal ones). Every
 * cast-concrete element in the real world has a 10-25 mm arris — kerbs, coping
 * stones, pillars, jersey barriers. Adding it is the difference between "CAD
 * primitive" and "cast object", because the chamfer catches a specular highlight
 * that traces the silhouette.
 */
export function chamferBox(w, h, d, c = 0.04, opts = {}) {
  const all = opts.all !== false; // chamfer top/bottom rims too
  const m = new Mesher();
  const hw = w * 0.5, hh = h * 0.5, hd = d * 0.5;
  const ix = hw - c, iz = hd - c;
  const iy = all ? hh - c : hh;
  const col = opts.color;
  const cr = col ? col[0] : 1, cg = col ? col[1] : 1, cb = col ? col[2] : 1;
  const uOff = opts.uOff || 0, vOff = opts.vOff || 0;

  // Self-correcting winding: compute the geometric normal and flip the quad if
  // it disagrees with the authored shading normal. Hand-deriving the winding for
  // twelve chamfer strips is exactly the kind of thing that ships one invisible
  // back-faced sliver, so the builder just checks.
  const face = (p, n, uAx, vAx) => {
    const g = faceNormal(p[0], p[1], p[2], _v);
    const q = (g.x * n[0] + g.y * n[1] + g.z * n[2] < 0) ? [p[1], p[0], p[3], p[2]] : p;
    const base = m.vertexCount;
    for (const pt of q) {
      const u = pt.x * uAx[0] + pt.y * uAx[1] + pt.z * uAx[2] + uOff;
      const v = pt.x * vAx[0] + pt.y * vAx[1] + pt.z * vAx[2] + vOff;
      m.vert(pt.x, pt.y, pt.z, n[0], n[1], n[2], u, v, cr, cg, cb);
    }
    m.quad(base, base + 1, base + 2, base + 3);
  };
  const P = (x, y, z) => new THREE.Vector3(x, y, z);
  const S = 1 / Math.SQRT2;

  // four main side faces (inset by chamfer at the vertical corners)
  face([P(hw, -iy, iz), P(hw, -iy, -iz), P(hw, iy, -iz), P(hw, iy, iz)], [1, 0, 0], [0, 0, -1], [0, 1, 0]);
  face([P(-hw, -iy, -iz), P(-hw, -iy, iz), P(-hw, iy, iz), P(-hw, iy, -iz)], [-1, 0, 0], [0, 0, 1], [0, 1, 0]);
  face([P(-ix, -iy, hd), P(ix, -iy, hd), P(ix, iy, hd), P(-ix, iy, hd)], [0, 0, 1], [1, 0, 0], [0, 1, 0]);
  face([P(ix, -iy, -hd), P(-ix, -iy, -hd), P(-ix, iy, -hd), P(ix, iy, -hd)], [0, 0, -1], [-1, 0, 0], [0, 1, 0]);
  // top / bottom
  face([P(-ix, hh, iz), P(ix, hh, iz), P(ix, hh, -iz), P(-ix, hh, -iz)], [0, 1, 0], [1, 0, 0], [0, 0, -1]);
  if (opts.bottom !== false) {
    face([P(-ix, -hh, -iz), P(ix, -hh, -iz), P(ix, -hh, iz), P(-ix, -hh, iz)], [0, -1, 0], [1, 0, 0], [0, 0, 1]);
  }

  // vertical corner chamfers
  const corners = [[1, 1, S, S], [1, -1, S, -S], [-1, -1, -S, -S], [-1, 1, -S, S]];
  for (const [sx, sz, nx, nz] of corners) {
    const a = P(sx * ix, -iy, sz * hd), b = P(sx * hw, -iy, sz * iz);
    const c2 = P(sx * hw, iy, sz * iz), d2 = P(sx * ix, iy, sz * hd);
    const pts = (sx * sz > 0) ? [a, b, c2, d2] : [b, a, d2, c2];
    face(pts, [nx, 0, nz], [sz * -nz, 0, sx * nx], [0, 1, 0]);
  }

  if (all) {
    // top rim chamfers (4 strips) — this is the highlight-catcher that matters
    const rim = [
      [[-ix, hh, iz], [ix, hh, iz], [ix, iy, hd], [-ix, iy, hd], [0, S, S]],
      [[ix, hh, -iz], [-ix, hh, -iz], [-ix, iy, -hd], [ix, iy, -hd], [0, S, -S]],
      [[ix, hh, iz], [ix, hh, -iz], [hw, iy, -iz], [hw, iy, iz], [S, S, 0]],
      [[-ix, hh, -iz], [-ix, hh, iz], [-hw, iy, iz], [-hw, iy, -iz], [-S, S, 0]],
    ];
    for (const r of rim) {
      face([P(...r[0]), P(...r[1]), P(...r[2]), P(...r[3])], r[4], [1, 0, 1], [0, 1, 0]);
    }
  }
  return m.geometry();
}

/**
 * Horizontal plane facing +Y, centred on origin, UVs in metres.
 *
 * WINDING: the quad corners are walked (x0,z0) -> (x1,z0) -> (x1,z1) -> (x0,z1),
 * which is CLOCKWISE seen from +Y, i.e. its geometric normal is -Y. Feeding that
 * order straight to `quad()` makes every ground plate BACK-FACING from above, so
 * with the default `side: FrontSide` the whole floor is culled and you see the
 * skybox's below-horizon colour through it (this shipped once — the ground read
 * as a flat ochre plane at every distance). The winding is therefore reversed
 * for the +Y case and left as authored for the flipped (-Y, ceiling) case.
 *
 * BACK SKIN: level builders use this both for floors (seen from above) and for
 * roof slabs (whose underside is the room's ceiling). A single-sided skin makes
 * one of those two cases a hole you can see the sky through, so a reverse-wound
 * skin with inverted normals is emitted by default. Pass `oneSided: true` for
 * plates that are provably never seen from the other side (the outer desert
 * shell, water surfaces) to save the triangles.
 */
export function plane(w, d, opts = {}) {
  const m = new Mesher();
  const hw = w * 0.5, hd = d * 0.5;
  const uOff = opts.uOff || 0, vOff = opts.vOff || 0;
  const seg = Math.max(1, opts.segments || 1);
  const flip = opts.flip ? -1 : 1;
  const twoSided = opts.oneSided !== true;
  // CW from +Y as authored, so the +Y skin needs the reversed index order.
  const front = (b) => (flip > 0 ? m.quad(b, b + 3, b + 2, b + 1) : m.quad(b, b + 1, b + 2, b + 3));
  const back = (b) => (flip > 0 ? m.quad(b, b + 1, b + 2, b + 3) : m.quad(b, b + 3, b + 2, b + 1));
  for (let j = 0; j < seg; j++) {
    for (let i = 0; i < seg; i++) {
      const x0 = -hw + (w * i) / seg, x1 = -hw + (w * (i + 1)) / seg;
      const z0 = -hd + (d * j) / seg, z1 = -hd + (d * (j + 1)) / seg;
      const pts = [[x0, z0], [x1, z0], [x1, z1], [x0, z1]];
      const ys = [0, 0, 0, 0];
      if (opts.height) for (let k = 0; k < 4; k++) ys[k] = opts.height(pts[k][0], pts[k][1]);
      const base = m.vertexCount;
      for (let k = 0; k < 4; k++) {
        m.vert(pts[k][0], ys[k], pts[k][1], 0, flip, 0, pts[k][0] + uOff, pts[k][1] + vOff);
      }
      front(base);
      if (twoSided) {
        const b2 = m.vertexCount;
        for (let k = 0; k < 4; k++) {
          m.vert(pts[k][0], ys[k], pts[k][1], 0, -flip, 0, pts[k][0] + uOff, pts[k][1] + vOff);
        }
        back(b2);
      }
    }
  }
  const g = m.geometry();
  // Height fields need real normals. The two skins never share a vertex index,
  // so each one derives its own (opposed) normals from its own winding.
  if (opts.height) g.computeVertexNormals();
  return g;
}

/** Vertical plane in the XY axis facing +Z. */
export function wallPlane(w, h, opts = {}) {
  const m = new Mesher();
  const hw = w * 0.5, hh = h * 0.5;
  const uOff = opts.uOff || 0, vOff = opts.vOff || 0;
  const n = opts.flip ? -1 : 1;
  const base = 0;
  const pts = n > 0
    ? [[-hw, -hh], [hw, -hh], [hw, hh], [-hw, hh]]
    : [[hw, -hh], [-hw, -hh], [-hw, hh], [hw, hh]];
  for (const [x, y] of pts) m.vert(x, y, 0, 0, 0, n, x * n + uOff, y + vOff);
  m.quad(base, base + 1, base + 2, base + 3);
  return m.geometry();
}

/** Cylinder along +Y, centred on origin. UVs: u = arc length, v = height. */
export function cylinder(r, h, seg = 12, opts = {}) {
  return cone(r, r, h, seg, opts);
}

/** Truncated cone along +Y. r0 at -h/2, r1 at +h/2. */
export function cone(r0, r1, h, seg = 12, opts = {}) {
  const m = new Mesher();
  const hh = h * 0.5;
  const uOff = opts.uOff || 0, vOff = opts.vOff || 0;
  const openEnded = !!opts.openEnded;
  const arc = opts.arc == null ? Math.PI * 2 : opts.arc;
  const closed = arc >= Math.PI * 2 - 1e-4;
  const slopeN = new THREE.Vector3();
  const nSeg = closed ? seg : seg;
  for (let i = 0; i < nSeg; i++) {
    const a0 = (i / seg) * arc + (opts.a0 || 0);
    const a1 = ((i + 1) / seg) * arc + (opts.a0 || 0);
    const c0 = Math.cos(a0), s0 = Math.sin(a0);
    const c1 = Math.cos(a1), s1 = Math.sin(a1);
    const u0 = (i / seg) * arc * Math.max(r0, r1) + uOff;
    const u1 = ((i + 1) / seg) * arc * Math.max(r0, r1) + uOff;
    // side quad
    const base = m.vertexCount;
    const dr = r0 - r1;
    const quads = [
      [r0 * c0, -hh, r0 * s0, c0, s0, u0, -hh],
      [r0 * c1, -hh, r0 * s1, c1, s1, u1, -hh],
      [r1 * c1, hh, r1 * s1, c1, s1, u1, hh],
      [r1 * c0, hh, r1 * s0, c0, s0, u0, hh],
    ];
    for (const [x, y, z, nx, nz, u, v] of quads) {
      slopeN.set(nx * h, dr, nz * h).normalize();
      m.vert(x, y, z, slopeN.x, slopeN.y, slopeN.z, u, v + vOff);
    }
    m.quad(base, base + 1, base + 2, base + 3);
    if (!openEnded) {
      if (r1 > EPS) {
        const b = m.vertexCount;
        m.vert(0, hh, 0, 0, 1, 0, uOff, vOff);
        m.vert(r1 * c0, hh, r1 * s0, 0, 1, 0, r1 * c0 + uOff, r1 * s0 + vOff);
        m.vert(r1 * c1, hh, r1 * s1, 0, 1, 0, r1 * c1 + uOff, r1 * s1 + vOff);
        m.tri(b, b + 1, b + 2);
      }
      if (r0 > EPS && opts.bottom !== false) {
        const b = m.vertexCount;
        m.vert(0, -hh, 0, 0, -1, 0, uOff, vOff);
        m.vert(r0 * c1, -hh, r0 * s1, 0, -1, 0, r0 * c1 + uOff, r0 * s1 + vOff);
        m.vert(r0 * c0, -hh, r0 * s0, 0, -1, 0, r0 * c0 + uOff, r0 * s0 + vOff);
        m.tri(b, b + 1, b + 2);
      }
    }
  }
  return m.geometry();
}

export function sphereGeo(r, seg = 12, rings = 8, opts = {}) {
  const m = new Mesher();
  const yMin = opts.yMin == null ? -1 : opts.yMin;
  const t0 = Math.acos(Math.min(1, Math.max(-1, -yMin)));
  for (let j = 0; j < rings; j++) {
    const p0 = (j / rings) * t0, p1 = ((j + 1) / rings) * t0;
    for (let i = 0; i < seg; i++) {
      const a0 = (i / seg) * Math.PI * 2, a1 = ((i + 1) / seg) * Math.PI * 2;
      const P = (p, a) => {
        const sp = Math.sin(p), cp = Math.cos(p);
        return [sp * Math.cos(a), cp, sp * Math.sin(a)];
      };
      const corners = [P(p0, a0), P(p0, a1), P(p1, a1), P(p1, a0)];
      const base = m.vertexCount;
      for (const c of corners) {
        m.vert(c[0] * r, c[1] * r, c[2] * r, c[0], c[1], c[2],
          Math.atan2(c[2], c[0]) * r, Math.acos(c[1]) * r);
      }
      m.quad(base, base + 1, base + 2, base + 3);
    }
  }
  return m.geometry();
}

/**
 * Swept tube along a polyline. Parallel-transport frames, so a sagging cable
 * does not twist. UVs: u = radial arc length, v = distance along the path in
 * metres — the whole point being that a 30 m cable and a 1 m conduit stub carry
 * the same texel density.
 */
export function tube(path, radius, radialSeg = 6, opts = {}) {
  const m = new Mesher();
  if (!path || path.length < 2) return m.geometry();
  const rFn = typeof radius === 'function' ? radius : () => radius;
  const N = path.length;
  const tangents = [];
  for (let i = 0; i < N; i++) {
    const a = path[Math.max(0, i - 1)], b = path[Math.min(N - 1, i + 1)];
    tangents.push(new THREE.Vector3().subVectors(b, a).normalize());
  }
  // seed a normal perpendicular to the first tangent
  let nrm = new THREE.Vector3(0, 1, 0);
  if (Math.abs(tangents[0].y) > 0.9) nrm.set(1, 0, 0);
  nrm.crossVectors(tangents[0], nrm).normalize();
  const frames = [];
  let arc = 0;
  const arcs = [0];
  for (let i = 0; i < N; i++) {
    if (i > 0) {
      // parallel transport
      const t0 = tangents[i - 1], t1 = tangents[i];
      const axis = new THREE.Vector3().crossVectors(t0, t1);
      const l = axis.length();
      if (l > 1e-5) {
        axis.multiplyScalar(1 / l);
        const ang = Math.atan2(l, t0.dot(t1));
        nrm = nrm.clone().applyAxisAngle(axis, ang);
      }
      arc += path[i].distanceTo(path[i - 1]);
      arcs.push(arc);
    }
    const bn = new THREE.Vector3().crossVectors(tangents[i], nrm).normalize();
    frames.push({ n: nrm.clone(), b: bn });
  }
  const closedRing = opts.openRing ? radialSeg : radialSeg;
  const ringVerts = [];
  for (let i = 0; i < N; i++) {
    const f = frames[i], p = path[i], r = rFn(i / (N - 1), i);
    const row = [];
    for (let k = 0; k <= closedRing; k++) {
      const a = (k / radialSeg) * Math.PI * 2;
      const ca = Math.cos(a), sa = Math.sin(a);
      const nx = f.n.x * ca + f.b.x * sa;
      const ny = f.n.y * ca + f.b.y * sa;
      const nz = f.n.z * ca + f.b.z * sa;
      row.push(m.vert(p.x + nx * r, p.y + ny * r, p.z + nz * r, nx, ny, nz,
        a * Math.max(r, 0.02), arcs[i]));
    }
    ringVerts.push(row);
  }
  for (let i = 0; i < N - 1; i++) {
    for (let k = 0; k < radialSeg; k++) {
      m.quad(ringVerts[i][k], ringVerts[i][k + 1], ringVerts[i + 1][k + 1], ringVerts[i + 1][k]);
    }
  }
  if (opts.caps) {
    for (const [i, sgn] of [[0, -1], [N - 1, 1]]) {
      const t = tangents[i], p = path[i], r = rFn(i / (N - 1), i);
      const cIdx = m.vert(p.x, p.y, p.z, t.x * sgn, t.y * sgn, t.z * sgn, 0, 0);
      const f = frames[i];
      const ring = [];
      for (let k = 0; k <= radialSeg; k++) {
        const a = (k / radialSeg) * Math.PI * 2;
        const ca = Math.cos(a), sa = Math.sin(a);
        const nx = f.n.x * ca + f.b.x * sa, ny = f.n.y * ca + f.b.y * sa, nz = f.n.z * ca + f.b.z * sa;
        ring.push(m.vert(p.x + nx * r, p.y + ny * r, p.z + nz * r, t.x * sgn, t.y * sgn, t.z * sgn,
          ca * r, sa * r));
      }
      for (let k = 0; k < radialSeg; k++) {
        if (sgn > 0) m.tri(cIdx, ring[k], ring[k + 1]);
        else m.tri(cIdx, ring[k + 1], ring[k]);
      }
    }
  }
  return m.geometry();
}

/** `pipe(path, radius)` — capped tube. The contract name. */
export function pipe(path, radius, opts = {}) {
  return tube(path, radius, opts.radialSeg || 8, { caps: true, ...opts });
}

/**
 * A real hyperbolic-cosine catenary between two points.
 *
 * `sag` is the vertical drop at mid-span in metres. Solving cosh properly (rather
 * than lerping a parabola) matters because the eye reads the *curvature ratio*
 * near the poles: a parabola is too round at the ends and a straight line is
 * instantly, glaringly wrong. Power lines are the cheapest high-value detail in
 * an outdoor map and they must be right.
 */
export function catenary(a, b, sag = 1, segs = 16) {
  const A = a.isVector3 ? a : new THREE.Vector3(a[0], a[1], a[2]);
  const B = b.isVector3 ? b : new THREE.Vector3(b[0], b[1], b[2]);
  const dx = B.x - A.x, dz = B.z - A.z;
  const span = Math.hypot(dx, dz);
  const out = [];
  if (span < 1e-4 || sag <= 1e-4) {
    for (let i = 0; i <= segs; i++) {
      out.push(new THREE.Vector3().lerpVectors(A, B, i / segs));
    }
    return out;
  }
  // Solve a from: a*(cosh(span/(2a)) - 1) = sag   (Newton on t = span/(2a))
  const s = sag / span;
  let t = Math.max(0.05, Math.sqrt(6 * s)); // parabolic seed
  for (let it = 0; it < 40; it++) {
    const f = (Math.cosh(t) - 1) / t - 2 * s;
    const df = (t * Math.sinh(t) - (Math.cosh(t) - 1)) / (t * t);
    if (Math.abs(df) < 1e-12) break;
    const nt = t - f / df;
    if (!isFinite(nt) || nt <= 1e-5) break;
    if (Math.abs(nt - t) < 1e-10) { t = nt; break; }
    t = nt;
  }
  const aa = span / (2 * t);
  const y0 = aa * Math.cosh(t);
  for (let i = 0; i <= segs; i++) {
    const f = i / segs;
    const x = (f - 0.5) * span;
    const drop = y0 - aa * Math.cosh(x / aa);
    out.push(new THREE.Vector3(
      A.x + dx * f,
      A.y + (B.y - A.y) * f - drop,
      A.z + dz * f,
    ));
  }
  return out;
}

/**
 * Arched opening / tunnel bore. Returns the SOLID ring (jamb reveal + soffit) of
 * a segmental arch: a rectangular tunnel of width w and springing height
 * (h - w/2), capped with a semicircle, extruded `depth` along +Z, with the inner
 * bore surface and a front/back face ring. Used for the drainage tunnels and for
 * every doorway reveal in the market.
 */
export function arch(w, h, depth, segs = 10, opts = {}) {
  const m = new Mesher();
  const hw = w * 0.5;
  const r = hw;
  const spring = Math.max(0.05, h - r);
  const t = opts.thickness == null ? 0.35 : opts.thickness;
  const hd = depth * 0.5;

  // profile of the inner bore, left jamb up over the crown and down the right
  const inner = [];
  inner.push(new THREE.Vector2(-hw, 0));
  inner.push(new THREE.Vector2(-hw, spring));
  for (let i = 1; i < segs; i++) {
    const a = Math.PI - (i / segs) * Math.PI;
    inner.push(new THREE.Vector2(Math.cos(a) * r, spring + Math.sin(a) * r));
  }
  inner.push(new THREE.Vector2(hw, spring));
  inner.push(new THREE.Vector2(hw, 0));

  // bore (inward-facing)
  for (let i = 0; i < inner.length - 1; i++) {
    const p0 = inner[i], p1 = inner[i + 1];
    const nx = -(p1.y - p0.y), ny = (p1.x - p0.x);
    const nl = Math.hypot(nx, ny) || 1;
    const n = new THREE.Vector3(nx / nl, ny / nl, 0);
    m.planarQuad(
      new THREE.Vector3(p1.x, p1.y, -hd), new THREE.Vector3(p0.x, p0.y, -hd),
      new THREE.Vector3(p0.x, p0.y, hd), new THREE.Vector3(p1.x, p1.y, hd),
      { normal: n },
    );
  }

  if (opts.ring !== false) {
    // outer profile = inner offset by t (the reveal/voussoir band)
    const outer = inner.map((p) => {
      const l = Math.hypot(p.x, p.y - spring) || 1;
      if (p.y <= spring + 1e-4) return new THREE.Vector2(p.x + Math.sign(p.x) * t, p.y);
      return new THREE.Vector2(p.x + (p.x / l) * t, spring + ((p.y - spring) / l) * t + (p.y - spring));
    });
    for (const [zz, sgn] of [[hd, 1], [-hd, -1]]) {
      for (let i = 0; i < inner.length - 1; i++) {
        const a = inner[i], b = inner[i + 1], c = outer[i + 1], d = outer[i];
        const pts = sgn > 0
          ? [new THREE.Vector3(a.x, a.y, zz), new THREE.Vector3(b.x, b.y, zz),
            new THREE.Vector3(c.x, c.y, zz), new THREE.Vector3(d.x, d.y, zz)]
          : [new THREE.Vector3(b.x, b.y, zz), new THREE.Vector3(a.x, a.y, zz),
            new THREE.Vector3(d.x, d.y, zz), new THREE.Vector3(c.x, c.y, zz)];
        m.planarQuad(pts[0], pts[1], pts[2], pts[3], { normal: new THREE.Vector3(0, 0, sgn) });
      }
    }
    // outer skin of the ring
    for (let i = 0; i < outer.length - 1; i++) {
      const p0 = outer[i], p1 = outer[i + 1];
      const nx = (p1.y - p0.y), ny = -(p1.x - p0.x);
      const nl = Math.hypot(nx, ny) || 1;
      m.planarQuad(
        new THREE.Vector3(p0.x, p0.y, -hd), new THREE.Vector3(p1.x, p1.y, -hd),
        new THREE.Vector3(p1.x, p1.y, hd), new THREE.Vector3(p0.x, p0.y, hd),
        { normal: new THREE.Vector3(nx / nl, ny / nl, 0) },
      );
    }
  }
  return m.geometry();
}

/**
 * Stair flight, first tread rising from y=0 at z=0 and marching toward +Z.
 * Includes the riser, tread, chamfered nosing and the two side stringers, which
 * is what stops stairs reading as a folded ribbon.
 */
export function stairs(steps, rise, run, width, opts = {}) {
  const m = new Mesher();
  const hw = width * 0.5;
  const nose = opts.nosing == null ? 0.025 : opts.nosing;
  const P = (x, y, z) => new THREE.Vector3(x, y, z);
  for (let i = 0; i < steps; i++) {
    const y0 = i * rise, y1 = (i + 1) * rise;
    const z0 = i * run, z1 = (i + 1) * run;
    // riser (facing -Z), pulled forward by the nosing overhang
    m.planarQuad(P(-hw, y0, z0 - nose), P(hw, y0, z0 - nose), P(hw, y1 - nose, z0 - nose), P(-hw, y1 - nose, z0 - nose),
      { normal: P(0, 0, -1), vOff: y0 });
    // nosing chamfer
    m.planarQuad(P(-hw, y1 - nose, z0 - nose), P(hw, y1 - nose, z0 - nose), P(hw, y1, z0), P(-hw, y1, z0),
      { normal: P(0, -0.5, -0.87).normalize(), vOff: y0 });
    // tread
    m.planarQuad(P(-hw, y1, z0), P(hw, y1, z0), P(hw, y1, z1 - nose), P(-hw, y1, z1 - nose),
      { normal: P(0, 1, 0), uOff: z0 });
    // stringers
    for (const sgn of [1, -1]) {
      m.planarQuad(
        sgn > 0 ? P(hw, 0, z0 - nose) : P(-hw, y1, z0 - nose),
        sgn > 0 ? P(hw, y1, z0 - nose) : P(-hw, 0, z0 - nose),
        sgn > 0 ? P(hw, y1, z1) : P(-hw, 0, z1),
        sgn > 0 ? P(hw, 0, z1) : P(-hw, y1, z1),
        { normal: P(sgn, 0, 0), uOff: z0 },
      );
    }
  }
  if (opts.underside !== false) {
    // a raking soffit slab so you never see through the flight from below
    const yTop = steps * rise, zEnd = steps * run;
    m.planarQuad(P(-hw, 0, -nose), P(-hw, yTop, zEnd), P(hw, yTop, zEnd), P(hw, 0, -nose),
      { normal: P(0, -0.86, 0.5).normalize() });
  }
  return m.geometry();
}

/**
 * Ladder rising along +Y, rungs across X, stiles at +-w/2. Includes stand-off
 * brackets so it does not look glued flat to the wall.
 */
export function ladder(h, w = 0.44, spacing = 0.30, opts = {}) {
  const parts = [];
  const stile = opts.stile == null ? 0.045 : opts.stile;
  const standoff = opts.standoff == null ? 0.11 : opts.standoff;
  for (const sx of [-1, 1]) {
    parts.push(xf(uvBox(stile * 2, h, stile * 2.4, { skip: ['ny'] }),
      { pos: [sx * w * 0.5, h * 0.5, standoff] }));
  }
  const n = Math.max(1, Math.floor((h - 0.2) / spacing));
  for (let i = 0; i < n; i++) {
    const y = 0.16 + i * spacing;
    parts.push(xf(cylinder(0.019, w, 8, { openEnded: true }), { rot: [0, 0, Math.PI / 2], pos: [0, y, standoff] }));
  }
  // wall brackets
  const nb = Math.max(2, Math.round(h / 1.9));
  for (let i = 0; i < nb; i++) {
    const y = 0.4 + (i * (h - 0.8)) / Math.max(1, nb - 1);
    for (const sx of [-1, 1]) {
      parts.push(xf(uvBox(0.05, 0.05, standoff + 0.06), { pos: [sx * w * 0.5, y, standoff * 0.5 - 0.03] }));
    }
  }
  return mergeGeos(parts);
}

/**
 * Pile of angular rubble chunks. Distribution is deliberately NOT uniform: the
 * pile is denser and taller at its centre with a scree skirt, because that is
 * where gravity actually leaves debris when a wall fails.
 */
export function rubblePile(rng, n = 18, radius = 1.4, height = 0.55) {
  const parts = [];
  for (let i = 0; i < n; i++) {
    // sqrt-biased radius so the centre is dense
    const t = Math.pow(rng(), 1.55);
    const rad = t * radius;
    const a = rng() * Math.PI * 2;
    const x = Math.cos(a) * rad, z = Math.sin(a) * rad;
    const drop = 1 - Math.pow(rad / radius, 1.35);
    const s = 0.09 + rng() * 0.20 * (0.5 + drop);
    const g = uvBox(s * rng.range(0.7, 1.6), s * rng.range(0.5, 1.0), s * rng.range(0.7, 1.6), {
      uOff: rng() * 3, vOff: rng() * 3,
    });
    xf(g, {
      pos: [x, Math.max(0.02, height * drop * rng.range(0.15, 1.0)) - s * 0.15, z],
      euler: [rng.range(-0.5, 0.5), rng() * 6.283, rng.range(-0.5, 0.5)],
    });
    parts.push(g);
  }
  const g = mergeGeos(parts);
  applyVertexColorAO(g, { ground: -0.05, groundFade: height * 1.6, groundAmount: 0.5, min: 0.30 });
  return g;
}

/**
 * Wall panel with a bitten, jagged top edge and optional blast breach. The top
 * edge is a 1D midpoint-displacement fractal, so a 12 m ruin and a 2 m garden
 * wall have the same *statistics* of damage rather than the same shape. Returns
 * { geo, profile } — profile is the sampled top-edge height, so callers can put
 * rubble and coping exactly where the break is.
 */
export function crackedWall(w, h, rng, opts = {}) {
  const thick = opts.thickness == null ? 0.3 : opts.thickness;
  const damage = opts.damage == null ? 0.35 : opts.damage;
  const segs = Math.max(4, Math.round(w / (opts.segLen || 0.55)));
  const prof = new Float32Array(segs + 1);
  const flat = opts.flatEnds !== false;
  for (let i = 0; i <= segs; i++) prof[i] = h;
  if (damage > 0.001) {
    // fractal bite: a few octaves of random notches
    let step = segs;
    let amp = h * damage;
    while (step > 1) {
      for (let i = 0; i < segs; i += step) {
        const mid = i + step / 2;
        if (mid > segs) break;
        const im = Math.round(mid);
        prof[im] = (prof[i] + prof[Math.min(segs, i + step)]) * 0.5 - rng() * amp;
      }
      step = Math.max(1, Math.floor(step / 2));
      amp *= 0.58;
    }
    for (let i = 0; i <= segs; i++) prof[i] = Math.max(h * (opts.minKeep == null ? 0.35 : opts.minKeep), prof[i]);
    if (flat) { prof[0] = h; prof[segs] = h; }
  }
  const m = new Mesher();
  const hw = w * 0.5, ht = thick * 0.5;
  const P = (x, y, z) => new THREE.Vector3(x, y, z);
  for (let i = 0; i < segs; i++) {
    const x0 = -hw + (w * i) / segs, x1 = -hw + (w * (i + 1)) / segs;
    const y0 = prof[i], y1 = prof[i + 1];
    // front / back
    m.planarQuad(P(x0, 0, ht), P(x1, 0, ht), P(x1, y1, ht), P(x0, y0, ht), { normal: P(0, 0, 1), uOff: x0 + hw });
    m.planarQuad(P(x1, 0, -ht), P(x0, 0, -ht), P(x0, y0, -ht), P(x1, y1, -ht), { normal: P(0, 0, -1), uOff: x0 + hw });
    // broken top
    m.planarQuad(P(x0, y0, ht), P(x1, y1, ht), P(x1, y1, -ht), P(x0, y0, -ht),
      { normal: P(0, 1, 0).normalize(), uOff: x0 + hw });
  }
  // ends
  for (const [xx, sgn] of [[hw, 1], [-hw, -1]]) {
    const yy = sgn > 0 ? prof[segs] : prof[0];
    m.planarQuad(P(xx, 0, -ht * sgn), P(xx, 0, ht * sgn), P(xx, yy, ht * sgn), P(xx, yy, -ht * sgn),
      { normal: P(sgn, 0, 0) });
  }
  const geo = m.geometry();
  return { geo, profile: prof, segs, width: w };
}

// ---------------------------------------------------------------------------
// transforms & merging
// ---------------------------------------------------------------------------

/**
 * In-place transform. Accepts pos/rot(euler xyz)/euler/yaw/scale in any mix.
 * Normals are transformed by the normal matrix, so non-uniform scale is safe.
 */
export function xf(geo, t = {}) {
  _m.identity();
  const pos = t.pos ? (Array.isArray(t.pos) ? _v.fromArray(t.pos) : _v.copy(t.pos)) : _v.set(0, 0, 0);
  const rot = t.euler || t.rot;
  if (rot) _e.set(rot[0] || 0, rot[1] || 0, rot[2] || 0, 'YXZ');
  else if (t.yaw) _e.set(0, t.yaw, 0, 'YXZ');
  else _e.set(0, 0, 0);
  _q.setFromEuler(_e);
  const s = t.scale == null ? 1 : t.scale;
  const sv = Array.isArray(s) ? _v2.fromArray(s) : _v2.set(s, s, s);
  _m.compose(pos.clone(), _q, sv.clone());
  geo.applyMatrix4(_m);
  return geo;
}

export function translate(geo, x, y, z) { geo.translate(x, y, z); return geo; }
export function rotateY(geo, a) { geo.rotateY(a); return geo; }

/** Shift the UVs, in metres. Kills lockstep tiling across repeated elements. */
export function uvShift(geo, du, dv) {
  const uv = geo.getAttribute('uv');
  if (!uv) return geo;
  for (let i = 0; i < uv.count; i++) uv.setXY(i, uv.getX(i) + du, uv.getY(i) + dv);
  uv.needsUpdate = true;
  return geo;
}

export function ensureColor(geo) {
  if (!geo.getAttribute('color')) {
    const n = geo.getAttribute('position').count;
    const arr = new Float32Array(n * 3).fill(1);
    geo.setAttribute('color', new THREE.BufferAttribute(arr, 3));
  }
  return geo;
}

/** Strip everything mergeGeometries would choke on, and normalise the set. */
export function normaliseGeo(geo) {
  ensureColor(geo);
  for (const k of Object.keys(geo.attributes)) {
    if (k !== 'position' && k !== 'normal' && k !== 'uv' && k !== 'color') geo.deleteAttribute(k);
  }
  if (!geo.getAttribute('normal')) geo.computeVertexNormals();
  if (!geo.getAttribute('uv')) {
    const n = geo.getAttribute('position').count;
    geo.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(n * 2), 2));
  }
  if (!geo.index) {
    const n = geo.getAttribute('position').count;
    const idx = new Uint32Array(n);
    for (let i = 0; i < n; i++) idx[i] = i;
    geo.setIndex(new THREE.BufferAttribute(idx, 1));
  }
  return geo;
}

export function mergeGeos(list) {
  const ok = [];
  for (const g of list) {
    if (!g) continue;
    const p = g.getAttribute('position');
    if (!p || p.count === 0) { g.dispose?.(); continue; }
    ok.push(normaliseGeo(g));
  }
  if (!ok.length) return new THREE.BufferGeometry();
  if (ok.length === 1) return ok[0];
  const merged = mergeGeometries(ok, false);
  for (const g of ok) g.dispose();
  return merged || new THREE.BufferGeometry();
}

/** Multiply a constant tint into a geometry's vertex colours. */
export function setColor(geo, r, g, b) {
  ensureColor(geo);
  const c = geo.getAttribute('color');
  for (let i = 0; i < c.count; i++) {
    c.setXYZ(i, c.getX(i) * r, c.getY(i) * g, c.getZ(i) * b);
  }
  c.needsUpdate = true;
  return geo;
}

// ---------------------------------------------------------------------------
// baked vertex AO
// ---------------------------------------------------------------------------

/**
 * Cheap analytic AO folded into vertex colours.
 *
 * `ground`   world Y treated as the contact plane. Vertices within `groundFade`
 *            of it get darkened up to `groundAmount` — this is the contact
 *            shadow that stops props floating, and it costs nothing.
 * `down`     extra darkening for downward-facing normals (soffits, undersides).
 * `spheres`  hand-placed occluders [{p, r, a}] for specific overhangs.
 */
export function applyVertexColorAO(geo, opts = {}) {
  ensureColor(geo);
  const pos = geo.getAttribute('position');
  const nrm = geo.getAttribute('normal');
  const col = geo.getAttribute('color');
  const ground = opts.ground;
  const fade = opts.groundFade == null ? 0.9 : opts.groundFade;
  const gAmt = opts.groundAmount == null ? 0.45 : opts.groundAmount;
  const down = opts.down == null ? 0 : opts.down;
  const min = opts.min == null ? 0.22 : opts.min;
  const spheres = opts.spheres || null;
  for (let i = 0; i < pos.count; i++) {
    let occ = 0;
    const y = pos.getY(i);
    if (ground != null && fade > 1e-5) {
      const t = (y - ground) / fade;
      if (t < 1) occ += gAmt * Math.pow(1 - Math.max(0, Math.min(1, t)), 1.6);
    }
    if (down > 0 && nrm) {
      const ny = nrm.getY(i);
      if (ny < 0) occ += down * (-ny);
    }
    if (spheres) {
      const x = pos.getX(i), z = pos.getZ(i);
      for (const s of spheres) {
        const d = Math.hypot(x - s.p.x, y - s.p.y, z - s.p.z);
        if (d < s.r) occ += (s.a == null ? 0.5 : s.a) * Math.pow(1 - d / s.r, 1.5);
      }
    }
    const k = Math.max(min, 1 - occ);
    col.setXYZ(i, col.getX(i) * k, col.getY(i) * k, col.getZ(i) * k);
  }
  col.needsUpdate = true;
  return geo;
}

/**
 * Grid-accelerated AO against a list of world boxes (in practice: the collider
 * list). For each vertex we look at nearby boxes, skip the one the vertex is
 * sitting on, and accumulate cosine-weighted, distance-falloff occlusion from
 * the rest. That places darkening EXACTLY where geometry meets geometry —
 * wall-to-floor junctions, inside doorway reveals, under the bridge deck — which
 * is the single strongest "this is solid, not floating" cue available for free.
 *
 * boxes: [{ min:{x,y,z}, max:{x,y,z} }]
 */
export function bakeAOFromBoxes(geo, boxes, opts = {}) {
  const R = opts.radius == null ? 1.5 : opts.radius;
  const amount = opts.amount == null ? 0.95 : opts.amount;
  const min = opts.min == null ? 0.30 : opts.min;
  const selfEps = opts.selfEps == null ? 0.035 : opts.selfEps;
  ensureColor(geo);
  const pos = geo.getAttribute('position');
  const nrm = geo.getAttribute('normal');
  const col = geo.getAttribute('color');
  if (!boxes || !boxes.length || !nrm) return geo;

  // uniform XZ hash at cell = R so at most 9 buckets are visited per vertex
  const CELL = Math.max(1, R);
  const grid = new Map();
  const key = (ix, iz) => ix * 73856093 ^ iz * 19349663;
  for (let b = 0; b < boxes.length; b++) {
    const bb = boxes[b];
    const i0 = Math.floor((bb.min.x - R) / CELL), i1 = Math.floor((bb.max.x + R) / CELL);
    const j0 = Math.floor((bb.min.z - R) / CELL), j1 = Math.floor((bb.max.z + R) / CELL);
    if ((i1 - i0) > 400 || (j1 - j0) > 400) continue; // skip giant ground slabs
    for (let i = i0; i <= i1; i++) {
      for (let j = j0; j <= j1; j++) {
        const k = key(i, j);
        let arr = grid.get(k);
        if (!arr) { arr = []; grid.set(k, arr); }
        arr.push(b);
      }
    }
  }

  const seen = new Int32Array(boxes.length).fill(-1);
  for (let i = 0; i < pos.count; i++) {
    const px = pos.getX(i), py = pos.getY(i), pz = pos.getZ(i);
    const nx = nrm.getX(i), ny = nrm.getY(i), nz = nrm.getZ(i);
    const arr = grid.get(key(Math.floor(px / CELL), Math.floor(pz / CELL)));
    if (!arr) continue;
    let occ = 0;
    for (let a = 0; a < arr.length; a++) {
      const bi = arr[a];
      if (seen[bi] === i) continue;
      seen[bi] = i;
      const bb = boxes[bi];
      const cx = px < bb.min.x ? bb.min.x : (px > bb.max.x ? bb.max.x : px);
      const cy = py < bb.min.y ? bb.min.y : (py > bb.max.y ? bb.max.y : py);
      const cz = pz < bb.min.z ? bb.min.z : (pz > bb.max.z ? bb.max.z : pz);
      const dx = cx - px, dy = cy - py, dz = cz - pz;
      const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
      if (d >= R) continue;
      if (d <= selfEps) continue;              // the surface we belong to
      const ndl = (dx * nx + dy * ny + dz * nz) / d;
      if (ndl <= 0.05) continue;               // box is behind this surface
      const f = 1 - d / R;
      occ += ndl * f * f;
    }
    const k = Math.max(min, 1 - Math.min(1, occ * amount));
    col.setXYZ(i, col.getX(i) * k, col.getY(i) * k, col.getZ(i) * k);
  }
  col.needsUpdate = true;
  return geo;
}

// ---------------------------------------------------------------------------
// composite helpers used all over the level art
// ---------------------------------------------------------------------------

/** Rectangular frame of four bars in the XY plane (window/door reveal, sign). */
export function frameRect(w, h, t, d, opts = {}) {
  const parts = [];
  parts.push(xf(uvBox(w, t, d), { pos: [0, h * 0.5 - t * 0.5, 0] }));
  parts.push(xf(uvBox(w, t, d), { pos: [0, -h * 0.5 + t * 0.5, 0] }));
  parts.push(xf(uvBox(t, h - t * 2, d), { pos: [-w * 0.5 + t * 0.5, 0, 0] }));
  parts.push(xf(uvBox(t, h - t * 2, d), { pos: [w * 0.5 - t * 0.5, 0, 0] }));
  if (opts.mullion) parts.push(xf(uvBox(t * 0.6, h - t * 2, d * 0.8), { pos: [0, 0, 0] }));
  if (opts.transom) parts.push(xf(uvBox(w - t * 2, t * 0.6, d * 0.8), { pos: [0, opts.transomY || 0, 0] }));
  return mergeGeos(parts);
}

/**
 * A wall with a rectangular hole, built as four surrounding panels plus the four
 * reveal surfaces of the opening. The reveals are the point: a punched opening
 * with zero thickness reads as a decal, and a 25 cm reveal reads as masonry.
 */
export function wallWithOpening(w, h, thick, holes, opts = {}) {
  const parts = [];
  const skipEnds = opts.skipEnds;
  // Slice the wall into vertical bands around the holes, then horizontal within.
  const xs = new Set([-w / 2, w / 2]);
  for (const ho of holes) { xs.add(ho.x - ho.w / 2); xs.add(ho.x + ho.w / 2); }
  const xa = [...xs].sort((a, b) => a - b);
  for (let i = 0; i < xa.length - 1; i++) {
    const x0 = xa[i], x1 = xa[i + 1];
    if (x1 - x0 < 1e-4) continue;
    const xm = (x0 + x1) * 0.5;
    const inHoles = holes.filter((ho) => xm > ho.x - ho.w / 2 - 1e-4 && xm < ho.x + ho.w / 2 + 1e-4);
    if (!inHoles.length) {
      parts.push(xf(uvBox(x1 - x0, h, thick, { uOff: x0 + w / 2, skip: skipEnds }),
        { pos: [xm, h * 0.5, 0] }));
      continue;
    }
    const ys = [0, h];
    for (const ho of inHoles) { ys.push(ho.y0, ho.y1); }
    ys.sort((a, b) => a - b);
    for (let j = 0; j < ys.length - 1; j++) {
      const y0 = ys[j], y1 = ys[j + 1];
      if (y1 - y0 < 1e-4) continue;
      const ym = (y0 + y1) * 0.5;
      const isHole = inHoles.some((ho) => ym > ho.y0 - 1e-4 && ym < ho.y1 + 1e-4);
      if (isHole) continue;
      parts.push(xf(uvBox(x1 - x0, y1 - y0, thick, { uOff: x0 + w / 2, vOff: y0, skip: skipEnds }),
        { pos: [xm, ym, 0] }));
    }
  }
  return mergeGeos(parts);
}

/** The reveal + lintel + sill liner for a rectangular opening. */
export function openingReveal(hw, hh, thick, opts = {}) {
  const m = new Mesher();
  const t = thick * 0.5;
  const P = (x, y, z) => new THREE.Vector3(x, y, z);
  const inset = opts.inset == null ? 0 : opts.inset;
  const x0 = -hw + inset, x1 = hw - inset, y0 = -hh + inset, y1 = hh - inset;
  // jambs (facing inward)
  m.planarQuad(P(x0, y0, -t), P(x0, y0, t), P(x0, y1, t), P(x0, y1, -t), { normal: P(1, 0, 0) });
  m.planarQuad(P(x1, y0, t), P(x1, y0, -t), P(x1, y1, -t), P(x1, y1, t), { normal: P(-1, 0, 0) });
  // soffit (lintel underside) and sill
  m.planarQuad(P(x0, y1, t), P(x1, y1, t), P(x1, y1, -t), P(x0, y1, -t), { normal: P(0, -1, 0) });
  const sillDrop = opts.sillSlope == null ? 0.03 : opts.sillSlope;
  m.planarQuad(P(x0, y0 - sillDrop, t), P(x0, y0, -t), P(x1, y0, -t), P(x1, y0 - sillDrop, t), { normal: P(0, 1, 0) });
  return m.geometry();
}

/**
 * Parapet + coping run along +X. Roof edges are where amateur maps die: a bare
 * slab edge against the sky is a straight line with no shadow, whereas a 40 cm
 * upstand with a projecting coping stone gives a hard shadow line, a highlight
 * and a readable silhouette.
 */
export function parapet(len, h = 0.5, t = 0.22, opts = {}) {
  const parts = [];
  parts.push(uvBox(len, h, t, { skip: ['ny'] }));
  const cw = opts.copingWidth == null ? t + 0.14 : opts.copingWidth;
  const ch = opts.copingHeight == null ? 0.08 : opts.copingHeight;
  const nStones = Math.max(1, Math.round(len / (opts.stone || 1.1)));
  for (let i = 0; i < nStones; i++) {
    const sl = len / nStones - 0.012;
    const x = -len / 2 + (i + 0.5) * (len / nStones);
    parts.push(xf(chamferBox(sl, ch, cw, 0.018, { bottom: false, uOff: i * 0.37 }),
      { pos: [x, h * 0.5 + ch * 0.5, 0] }));
  }
  const g = mergeGeos(parts);
  return xf(g, { pos: [0, h * 0.5, 0] });
}

/** Skirting / trim strip: kills the raw two-plane wall-to-floor intersection. */
export function skirting(len, h = 0.13, t = 0.055) {
  const m = new Mesher();
  const P = (x, y, z) => new THREE.Vector3(x, y, z);
  const hl = len * 0.5;
  m.planarQuad(P(-hl, 0, t), P(hl, 0, t), P(hl, h - 0.03, t), P(-hl, h - 0.03, t), { normal: P(0, 0, 1) });
  m.planarQuad(P(-hl, h - 0.03, t), P(hl, h - 0.03, t), P(hl, h, 0), P(-hl, h, 0), { normal: P(0, 0.5, 0.86) });
  m.planarQuad(P(-hl, 0, 0), P(-hl, 0, t), P(hl, 0, t), P(hl, 0, 0), { normal: P(0, -1, 0) });
  return m.geometry();
}

/**
 * Expansion-joint groove: a shallow V-channel of real geometry laid along +X on
 * a horizontal surface. Sits 2 mm proud of the host slab so it can never z-fight,
 * and the two opposed facets mean it picks up a genuine light/dark pair from any
 * sun angle instead of being a flat painted line.
 */
export function joint(len, w = 0.035, depth = 0.022) {
  const m = new Mesher();
  const P = (x, y, z) => new THREE.Vector3(x, y, z);
  const hl = len * 0.5, hw = w * 0.5;
  m.planarQuad(P(-hl, 0.002, -hw), P(hl, 0.002, -hw), P(hl, -depth, 0), P(-hl, -depth, 0),
    { normal: P(0, 0.6, 0.8).normalize() });
  m.planarQuad(P(-hl, -depth, 0), P(hl, -depth, 0), P(hl, 0.002, hw), P(-hl, 0.002, hw),
    { normal: P(0, 0.6, -0.8).normalize() });
  return m.geometry();
}

/** Fill a vertical slot with regular bars (railing balusters, tower louvres). */
export function balusters(len, h, count, r = 0.022, opts = {}) {
  const parts = [];
  for (let i = 0; i < count; i++) {
    const x = -len / 2 + (len * (i + 0.5)) / count;
    if (opts.missing && opts.missing.indexOf(i) >= 0) continue;
    parts.push(xf(cylinder(r, h, opts.seg || 6, { openEnded: true }), { pos: [x, h * 0.5, 0] }));
  }
  return mergeGeos(parts);
}

/** Corrugated sheet in the XZ plane (shack roofs, shutter doors, fences). */
export function corrugated(w, d, amp = 0.022, period = 0.16, opts = {}) {
  const m = new Mesher();
  const n = Math.max(2, Math.round(w / (period / 4)));
  const hd = d * 0.5;
  const y = (x) => Math.sin((x / period) * Math.PI * 2) * amp;
  const th = opts.thickness == null ? 0.012 : opts.thickness;
  for (let i = 0; i < n; i++) {
    const x0 = -w / 2 + (w * i) / n, x1 = -w / 2 + (w * (i + 1)) / n;
    const y0 = y(x0), y1 = y(x1);
    m.planarQuad(new THREE.Vector3(x0, y0, -hd), new THREE.Vector3(x1, y1, -hd),
      new THREE.Vector3(x1, y1, hd), new THREE.Vector3(x0, y0, hd), { uOff: x0 + w / 2 });
    m.planarQuad(new THREE.Vector3(x1, y1 - th, -hd), new THREE.Vector3(x0, y0 - th, -hd),
      new THREE.Vector3(x0, y0 - th, hd), new THREE.Vector3(x1, y1 - th, hd),
      { normal: new THREE.Vector3(0, -1, 0), uOff: x0 + w / 2 });
  }
  const g = m.geometry();
  g.computeVertexNormals();
  return g;
}

/**
 * Sagging fabric sheet (tarp, awning, canopy). Both axes droop parabolically
 * between their supports, which is the difference between "cloth" and "a plane
 * someone forgot to bend". Double-sided materials (tarp_fabric) mean one quad
 * layer is enough.
 */
export function sheet(w, d, sagW = 0.18, sagD = 0.10, segW = 6, segD = 4) {
  const m = new Mesher();
  const H = (x, z) => {
    const u = (x / w) * 2, v = (z / d) * 2;
    return -sagW * (1 - u * u) - sagD * (1 - v * v);
  };
  const rows = [];
  for (let j = 0; j <= segD; j++) {
    const row = [];
    const z = -d / 2 + (d * j) / segD;
    for (let i = 0; i <= segW; i++) {
      const x = -w / 2 + (w * i) / segW;
      row.push(m.vert(x, H(x, z), z, 0, 1, 0, x, z));
    }
    rows.push(row);
  }
  for (let j = 0; j < segD; j++) {
    for (let i = 0; i < segW; i++) {
      m.quad(rows[j][i], rows[j][i + 1], rows[j + 1][i + 1], rows[j + 1][i]);
    }
  }
  const g = m.geometry();
  g.computeVertexNormals();
  return g;
}
export const saggingSheet = sheet;

/** Helix — razor wire, cable coils, rebar spirals. */
export function helix(radius, length, turns, wireR = 0.008, segs = 96, radialSeg = 4) {
  const path = [];
  for (let i = 0; i <= segs; i++) {
    const t = i / segs;
    const a = t * turns * Math.PI * 2;
    path.push(new THREE.Vector3(Math.cos(a) * radius, Math.sin(a) * radius, -length / 2 + length * t));
  }
  return tube(path, wireR, radialSeg, {});
}

// ---------------------------------------------------------------------------
// Sink — the accumulator the whole level is authored into
// ---------------------------------------------------------------------------

/**
 * Collects geometry per material, instanced props per (key), colliders, lights
 * and reverb zones. One instance of this is threaded through every prop factory,
 * which is what keeps the final draw-call count in the dozens rather than the
 * thousands.
 */
export class Sink {
  constructor(ctx) {
    this.ctx = ctx;
    this.groups = new Map();   // matName -> geometry[]
    this.instances = new Map(); // key -> { mat, geo, mats: Matrix4[], tint: [] }
    this.colliders = [];
    this.lights = [];
    this.reverbZones = [];
    this.extras = [];          // meshes added verbatim (one-offs, animated)
    this.climbs = [];          // ladder/mantle traversal hints for NavGrid
    this.tris = 0;
    this._partsCache = new Map();
  }

  /**
   * Place a multi-material prop as instances. `factory()` returns a
   * `{ materialName: geometry }` map and is called at most once per key, so a
   * hundred jersey barriers cost two InstancedMeshes and two geometries.
   */
  instParts(key, factory, m, tint) {
    let cache = this._partsCache.get(key);
    if (!cache) { cache = factory(); this._partsCache.set(key, cache); }
    for (const name in cache) {
      if (!cache[name]) continue;
      this.inst(key + '#' + name, name, () => cache[name], m, tint);
    }
    return this;
  }

  /** Bake a multi-material prop into the merged static geometry instead. */
  addParts(factory, t) {
    const parts = typeof factory === 'function' ? factory() : factory;
    for (const name in parts) {
      if (!parts[name]) continue;
      const g = parts[name].clone();
      if (t) xf(g, t);
      this.add(name, g);
    }
    return this;
  }

  /** Add merged static geometry under a material name. */
  add(matName, geo) {
    if (!geo) return this;
    const p = geo.getAttribute && geo.getAttribute('position');
    if (!p || p.count === 0) return this;
    let a = this.groups.get(matName);
    if (!a) { a = []; this.groups.set(matName, a); }
    a.push(normaliseGeo(geo));
    return this;
  }

  addAll(matName, list) { for (const g of list) this.add(matName, g); return this; }

  /**
   * Register an instance. `geoFactory` is called at most once per key.
   * `m` is a Matrix4 or a {pos,yaw,euler,scale} descriptor.
   */
  inst(key, matName, geoFactory, m, tint) {
    let rec = this.instances.get(key);
    if (!rec) {
      const g = normaliseGeo(geoFactory());
      rec = { mat: matName, geo: g, mats: [], tints: [], anyTint: false };
      this.instances.set(key, rec);
    }
    let mat4;
    if (m && m.isMatrix4) mat4 = m.clone();
    else {
      mat4 = new THREE.Matrix4();
      const pos = m && m.pos ? (Array.isArray(m.pos) ? new THREE.Vector3().fromArray(m.pos) : m.pos.clone()) : new THREE.Vector3();
      const rot = (m && (m.euler || m.rot)) || null;
      const e = new THREE.Euler(rot ? (rot[0] || 0) : 0, rot ? (rot[1] || 0) : (m && m.yaw) || 0, rot ? (rot[2] || 0) : 0, 'YXZ');
      const s = m && m.scale != null ? m.scale : 1;
      const sv = Array.isArray(s) ? new THREE.Vector3().fromArray(s) : new THREE.Vector3(s, s, s);
      mat4.compose(pos, new THREE.Quaternion().setFromEuler(e), sv);
    }
    rec.mats.push(mat4);
    if (tint) { rec.anyTint = true; rec.tints.push(tint); } else rec.tints.push(null);
    return this;
  }

  /** Author a collider. min/max are arrays or Vector3. */
  collider(min, max, surface, opts = {}) {
    const mn = Array.isArray(min) ? new THREE.Vector3().fromArray(min) : min.clone();
    const mx = Array.isArray(max) ? new THREE.Vector3().fromArray(max) : max.clone();
    const c = { min: mn, max: mx, surface: surface || 'concrete' };
    if (opts.yaw) {
      c.yaw = opts.yaw;
      c.center = new THREE.Vector3().addVectors(mn, mx).multiplyScalar(0.5);
    }
    if (opts.climbable) c.climbable = true;
    if (opts.noNav) c.noNav = true;
    if (opts.thin) c.thin = true;
    // `walkable` marks a narrow ramp/stair tread that NavGrid must accept as a
    // standable surface despite failing its footprint-size test.
    if (opts.walkable) c.walkable = true;
    this.colliders.push(c);
    return c;
  }

  /** Centre/size form — much nicer to author with. */
  colliderAt(cx, cy, cz, sx, sy, sz, surface, opts = {}) {
    return this.collider(
      [cx - sx / 2, cy - sy / 2, cz - sz / 2],
      [cx + sx / 2, cy + sy / 2, cz + sz / 2],
      surface, opts,
    );
  }

  light(l) { this.lights.push(l); return l; }

  reverb(min, max, preset) {
    this.reverbZones.push({
      box: new THREE.Box3(
        Array.isArray(min) ? new THREE.Vector3().fromArray(min) : min,
        Array.isArray(max) ? new THREE.Vector3().fromArray(max) : max,
      ),
      preset,
    });
  }
}

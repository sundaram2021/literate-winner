// ---------------------------------------------------------------------------
// OPERATION BLACKOUT — procedural texture synthesis kernel
//
// Everything here works on Float32Array scalar fields at `size * size`, packed
// row-major, and treats the domain as a TORUS (all indexing wraps). That means
// every operator below — blur, sobel, line drawing, voronoi, noise — produces a
// seamlessly tiling result. Nothing in this file touches the DOM: fields are
// converted straight to THREE.DataTexture at the end.
//
// Convention notes that matter:
//  * Buffer row y=0 is DataTexture v=0, i.e. the BOTTOM of the surface. Gravity
//    therefore points toward DECREASING y. `drips()` runs that way, which is
//    why water staining reads correctly on a wall.
//  * Normals are OpenGL convention (green = +Y = +v). See normalFromHeight().
//  * Albedo fields are authored in sRGB 0..1 and written to an SRGBColorSpace
//    texture. Every other field is linear / NoColorSpace.
// ---------------------------------------------------------------------------

import * as THREE from 'three';

export const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
export const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
export const lerp = (a, b, t) => a + (b - a) * t;
export function smoothstep(e0, e1, x) {
  const d = e1 - e0;
  const t = clamp01(d === 0 ? (x < e0 ? 0 : 1) : (x - e0) / d);
  return t * t * (3 - 2 * t);
}
/** Smooth pulse: 0 outside [a,d], 1 inside [b,c]. */
export function band(a, b, c, d, x) {
  return smoothstep(a, b, x) * (1 - smoothstep(c, d, x));
}
export function newBuf(size, fill = 0) {
  const a = new Float32Array(size * size);
  if (fill !== 0) a.fill(fill);
  return a;
}
/** Wrap an integer index into [0,n). */
const W = (v, n) => ((v % n) + n) % n;
export { W as wrapIndex };

// ---------------------------------------------------------------------------
// Tileable gradient noise. The period is passed explicitly and hashed exactly,
// so fbm(u,v,freq) tiles perfectly over the unit square for any integer freq.
// (The engine's core makeNoise2D is a 256-period Perlin, which does NOT tile at
// arbitrary frequencies — that's the one thing we can't inherit, so this is the
// tiling-correct replacement built on the same seeded PRNG.)
// ---------------------------------------------------------------------------
export function makeTileNoise(rng) {
  const S0 = rng.int(1, 0x7ffffffe) | 1;
  const COS = new Float32Array(256);
  const SIN = new Float32Array(256);
  for (let i = 0; i < 256; i++) {
    const a = (i / 256) * Math.PI * 2;
    COS[i] = Math.cos(a);
    SIN[i] = Math.sin(a);
  }
  // Independent periods per axis. This is what lets us stretch noise 40:1 for
  // brushed metal or wood grain WITHOUT breaking the tile — the classic mistake
  // is to pre-scale the input coordinate (`fbm(u*0.05, v, f)`), which silently
  // destroys periodicity because u*0.05*f is no longer an integer multiple of
  // the period at u=1. Pass anisotropic FREQUENCIES instead of scaled coords.
  function hash(ix, iy, perX, perY, salt) {
    let x = ix % perX; if (x < 0) x += perX;
    let y = iy % perY; if (y < 0) y += perY;
    let n = (Math.imul(x, 374761393) + Math.imul(y, 668265263) + Math.imul(salt | 0, 2246822519) + S0) | 0;
    n = (n ^ (n >>> 13)) | 0;
    n = Math.imul(n, 1274126177);
    n = n ^ (n >>> 16);
    return n & 255;
  }
  /**
   * Raw gradient noise on a lattice with independent x/y periods, ~[-1,1].
   *
   * This is THE hot path of the whole boot — it runs tens of millions of times —
   * so the hash, the fade curve and the four corner evaluations are all inlined
   * by hand and the wrapped lattice indices are computed once per corner rather
   * than through a helper. It is ugly on purpose; it is worth about 2x on total
   * synthesis time versus the readable version.
   */
  function n2a(x, y, perX, perY) {
    const ix = Math.floor(x), iy = Math.floor(y);
    const fx = x - ix, fy = y - iy;
    // wrapped lattice coords for the 2x2 corner neighbourhood
    let x0 = ix % perX; if (x0 < 0) x0 += perX;
    let y0 = iy % perY; if (y0 < 0) y0 += perY;
    let x1 = x0 + 1; if (x1 >= perX) x1 -= perX;
    let y1 = y0 + 1; if (y1 >= perY) y1 -= perY;

    const ax = Math.imul(x0, 374761393), bx = Math.imul(x1, 374761393);
    const ay = Math.imul(y0, 668265263), by = Math.imul(y1, 668265263);

    let n = (ax + ay + S0) | 0;
    n = Math.imul(n ^ (n >>> 13), 1274126177); n ^= n >>> 16; n &= 255;
    const n00 = COS[n] * fx + SIN[n] * fy;

    n = (bx + ay + S0) | 0;
    n = Math.imul(n ^ (n >>> 13), 1274126177); n ^= n >>> 16; n &= 255;
    const gx = fx - 1;
    const n10 = COS[n] * gx + SIN[n] * fy;

    n = (ax + by + S0) | 0;
    n = Math.imul(n ^ (n >>> 13), 1274126177); n ^= n >>> 16; n &= 255;
    const gy = fy - 1;
    const n01 = COS[n] * fx + SIN[n] * gy;

    n = (bx + by + S0) | 0;
    n = Math.imul(n ^ (n >>> 13), 1274126177); n ^= n >>> 16; n &= 255;
    const n11 = COS[n] * gx + SIN[n] * gy;

    const u = fx * fx * fx * (fx * (fx * 6 - 15) + 10);
    const v = fy * fy * fy * (fy * (fy * 6 - 15) + 10);
    const a = n00 + (n10 - n00) * u;
    const b = n01 + (n11 - n01) * u;
    return (a + (b - a) * v) * 1.42;
  }
  const n2 = (x, y, per) => n2a(x, y, per, per);

  /**
   * Anisotropic fBm in ~[-1,1]. u,v in [0,1); fx,fy are INTEGER frequencies.
   * fx !== fy stretches the feature along one axis and still tiles exactly.
   */
  function fbmA(u, v, fx, fy, oct = 5, gain = 0.5) {
    let s = 0, a = 1, norm = 0;
    let px = Math.max(1, fx | 0), py = Math.max(1, fy | 0);
    for (let i = 0; i < oct; i++) {
      s += a * n2a(u * px, v * py, px, py);
      norm += a; a *= gain; px *= 2; py *= 2;
    }
    return s / norm;
  }
  const fbmA01 = (u, v, fx, fy, oct, gain) => clamp01(fbmA(u, v, fx, fy, oct, gain) * 0.5 + 0.5);
  const fbm = (u, v, freq = 8, oct = 5, gain = 0.5) => fbmA(u, v, freq, freq, oct, gain);
  const fbm01 = (u, v, freq, oct, gain) => clamp01(fbmA(u, v, freq, freq, oct, gain) * 0.5 + 0.5);

  /** Anisotropic ridged multifractal in [0,1] — rust, rock, cracked render. */
  function ridgedA(u, v, fx, fy, oct = 5, gain = 0.5) {
    let s = 0, a = 1, norm = 0;
    let px = Math.max(1, fx | 0), py = Math.max(1, fy | 0);
    for (let i = 0; i < oct; i++) {
      const n = 1 - Math.abs(n2a(u * px, v * py, px, py));
      s += a * n * n; norm += a; a *= gain; px *= 2; py *= 2;
    }
    return clamp01(s / norm);
  }
  const ridged = (u, v, freq = 8, oct = 5, gain = 0.5) => ridgedA(u, v, freq, freq, oct, gain);

  /** Billowed (absolute) fBm — puffy clouds of grime. */
  function billow(u, v, freq = 8, oct = 5, gain = 0.5) {
    let s = 0, a = 1, norm = 0, p = Math.max(1, freq | 0);
    for (let i = 0; i < oct; i++) { s += a * Math.abs(n2a(u * p, v * p, p, p)); norm += a; a *= gain; p *= 2; }
    return clamp01(s / norm);
  }

  /**
   * Tileable Worley, anisotropic. Returns f1 (distance to the nearest feature,
   * in cell units), f2, and id in [0,1) — a per-cell random handle, essential
   * for giving each pebble / brick / shard its own colour and roughness.
   */
  function worleyA(u, v, fx, fy, jitter = 1) {
    const FX = Math.max(1, fx | 0), FY = Math.max(1, fy | 0);
    const px = u * FX, py = v * FY;
    const cx = Math.floor(px), cy = Math.floor(py);
    let d1 = 1e9, d2 = 1e9, id = 0;
    for (let j = -1; j <= 1; j++) {
      for (let i = -1; i <= 1; i++) {
        const gx = cx + i, gy = cy + j;
        const ha = hash(gx, gy, FX, FY, 11), hb = hash(gx, gy, FX, FY, 29);
        const ax = gx + 0.5 + (ha / 255 - 0.5) * jitter;
        const ay = gy + 0.5 + (hb / 255 - 0.5) * jitter;
        const dx = ax - px, dy = ay - py;
        const d = dx * dx + dy * dy;
        if (d < d1) { d2 = d1; d1 = d; id = hash(gx, gy, FX, FY, 47) / 256; }
        else if (d < d2) d2 = d;
      }
    }
    return { f1: Math.sqrt(d1), f2: Math.sqrt(d2), id };
  }
  const worley = (u, v, freq, jitter = 1) => worleyA(u, v, freq, freq, jitter);

  /**
   * Domain warp that preserves tiling: the displacement is itself periodic, and
   * because the subsequent sample multiplies by an integer frequency, the offset
   * at u=1 differs from u=0 by exactly one period.
   */
  function warp(u, v, freq, amt, oct = 3) {
    return [u + amt * fbm(u, v, freq, oct), v + amt * fbm(u + 3.71, v + 8.13, freq, oct)];
  }
  function warpA(u, v, fx, fy, amt, oct = 3) {
    return [u + amt * fbmA(u, v, fx, fy, oct), v + amt * fbmA(u + 3.71, v + 8.13, fx, fy, oct)];
  }
  return {
    hash, n2, n2a, fbm, fbm01, fbmA, fbmA01,
    ridged, ridgedA, billow, worley, worleyA, warp, warpA,
  };
}

// ---------------------------------------------------------------------------
// Per-pixel fill
// ---------------------------------------------------------------------------
/** fn(u, v, x, y, i) -> value. u,v in [0,1). */
export function fill(dst, size, fn) {
  const inv = 1 / size;
  for (let y = 0, i = 0; y < size; y++) {
    const v = y * inv;
    for (let x = 0; x < size; x++, i++) dst[i] = fn(x * inv, v, x, y, i);
  }
  return dst;
}
/**
 * Fill a LOW-FREQUENCY field cheaply: evaluate at size/div and bilinearly
 * upsample with wrapping. A macro patchiness mask whose highest octave is around
 * frequency 32 carries no information at 1024², so paying 1 M multi-octave fBm
 * evaluations for it is pure waste — this is a 4x (div=2) or 16x (div=4) saving
 * on exactly the layers that do not need the resolution, and it is where almost
 * all of the boot-time budget was going.
 *
 * Only use it for fields whose top octave is well below size/div. Anything with
 * per-texel detail (aggregate, weave, machining) must use `fill`.
 */
export function fillLow(dst, size, div, fn) {
  const d = Math.max(1, div | 0);
  if (d === 1 || size / d < 8) return fill(dst, size, fn);
  const s = Math.max(8, Math.round(size / d));
  const small = new Float32Array(s * s);
  const invS = 1 / s;
  for (let y = 0, i = 0; y < s; y++) {
    const v = (y + 0.5) * invS;
    for (let x = 0; x < s; x++, i++) small[i] = fn((x + 0.5) * invS, v, x, y, i);
  }
  // Wrapping bilinear upsample. Column indices and weights are identical on
  // every row, so they are computed once into a pair of lookup arrays.
  const k = s / size;
  const cx0 = new Int32Array(size), cx1 = new Int32Array(size), cw = new Float32Array(size);
  for (let x = 0; x < size; x++) {
    const fx = (x + 0.5) * k - 0.5;
    const x0 = Math.floor(fx);
    cw[x] = fx - x0;
    cx0[x] = W(x0, s);
    cx1[x] = W(x0 + 1, s);
  }
  for (let y = 0; y < size; y++) {
    const fy = (y + 0.5) * k - 0.5;
    const y0 = Math.floor(fy), ty = fy - y0;
    const r0 = W(y0, s) * s, r1 = W(y0 + 1, s) * s;
    const row = y * size;
    for (let x = 0; x < size; x++) {
      const a = cx0[x], b = cx1[x], tx = cw[x];
      const t0 = small[r0 + a], t1 = small[r0 + b];
      const b0 = small[r1 + a], b1 = small[r1 + b];
      const top = t0 + (t1 - t0) * tx;
      const bot = b0 + (b1 - b0) * tx;
      dst[row + x] = top + (bot - top) * ty;
    }
  }
  return dst;
}

/** fn(u,v,x,y,i) -> [r,g,b]; writes into three parallel fields. */
export function fillRGB(r, g, b, size, fn) {
  const inv = 1 / size;
  const o = [0, 0, 0];
  for (let y = 0, i = 0; y < size; y++) {
    const v = y * inv;
    for (let x = 0; x < size; x++, i++) {
      fn(o, x * inv, v, x, y, i);
      r[i] = o[0]; g[i] = o[1]; b[i] = o[2];
    }
  }
}

// ---------------------------------------------------------------------------
// Blur / morphology (wrapping, separable, running-sum box → ~gaussian)
// ---------------------------------------------------------------------------
// A single reusable scratch buffer per size. blur / curvature / AO all want a
// same-size temporary, and allocating a fresh 4 MB Float32Array per call put more
// pressure on the GC than the filtering itself cost.
let _scratchA = null, _scratchB = null;
function scratchFor(n, which) {
  if (which === 1) {
    if (!_scratchA || _scratchA.length < n) _scratchA = new Float32Array(n);
    return _scratchA;
  }
  if (!_scratchB || _scratchB.length < n) _scratchB = new Float32Array(n);
  return _scratchB;
}
/** Release the scratch buffers (called once synthesis is finished). */
export function releaseScratch() { _scratchA = null; _scratchB = null; }

export function blur(a, size, radius, passes = 2, scratch = null) {
  const r = Math.max(1, Math.round(radius));
  if (radius < 0.5) return a;
  const tmp = scratch && scratch.length >= a.length ? scratch : scratchFor(a.length, 1);
  const inv = 1 / (2 * r + 1);
  for (let p = 0; p < passes; p++) {
    for (let y = 0; y < size; y++) {
      const row = y * size;
      let sum = 0;
      for (let k = -r; k <= r; k++) sum += a[row + W(k, size)];
      for (let x = 0; x < size; x++) {
        tmp[row + x] = sum * inv;
        sum += a[row + W(x + r + 1, size)] - a[row + W(x - r, size)];
      }
    }
    for (let x = 0; x < size; x++) {
      let sum = 0;
      for (let k = -r; k <= r; k++) sum += tmp[W(k, size) * size + x];
      for (let y = 0; y < size; y++) {
        a[y * size + x] = sum * inv;
        sum += tmp[W(y + r + 1, size) * size + x] - tmp[W(y - r, size) * size + x];
      }
    }
  }
  return a;
}
export function blurred(a, size, radius, passes = 2) {
  return blur(a.slice(), size, radius, passes);
}
/** Grey dilation — grows bright features. Used to thicken cracks / wear. */
export function dilate(a, size, radius = 1) {
  const r = Math.max(1, radius | 0);
  const tmp = new Float32Array(a.length);
  for (let y = 0; y < size; y++) {
    const row = y * size;
    for (let x = 0; x < size; x++) {
      let m = -1e9;
      for (let k = -r; k <= r; k++) { const v = a[row + W(x + k, size)]; if (v > m) m = v; }
      tmp[row + x] = m;
    }
  }
  for (let x = 0; x < size; x++) {
    for (let y = 0; y < size; y++) {
      let m = -1e9;
      for (let k = -r; k <= r; k++) { const v = tmp[W(y + k, size) * size + x]; if (v > m) m = v; }
      a[y * size + x] = m;
    }
  }
  return a;
}
export function erode(a, size, radius = 1) {
  invert(a); dilate(a, size, radius); invert(a); return a;
}

// ---------------------------------------------------------------------------
// Blend / tone operators (all in-place on dst)
// ---------------------------------------------------------------------------
export function multiply(dst, src, amt = 1) {
  for (let i = 0; i < dst.length; i++) dst[i] *= lerp(1, src[i], amt);
  return dst;
}
export function screen(dst, src, amt = 1) {
  for (let i = 0; i < dst.length; i++) {
    const s = 1 - (1 - dst[i]) * (1 - src[i] * amt);
    dst[i] = s;
  }
  return dst;
}
export function overlay(dst, src, amt = 1) {
  for (let i = 0; i < dst.length; i++) {
    const b = dst[i], s = src[i];
    const o = b < 0.5 ? 2 * b * s : 1 - 2 * (1 - b) * (1 - s);
    dst[i] = lerp(b, o, amt);
  }
  return dst;
}
export function addScaled(dst, src, k) {
  for (let i = 0; i < dst.length; i++) dst[i] += src[i] * k;
  return dst;
}
/** dst = mix(dst, value, mask*amt) — the workhorse layer op. */
export function mask(dst, value, m, amt = 1) {
  for (let i = 0; i < dst.length; i++) dst[i] = lerp(dst[i], value, clamp01(m[i]) * amt);
  return dst;
}
/** dst = mix(dst, src, mask*amt) */
export function maskArr(dst, src, m, amt = 1) {
  for (let i = 0; i < dst.length; i++) dst[i] = lerp(dst[i], src[i], clamp01(m[i]) * amt);
  return dst;
}
export function contrast(a, amount, pivot = 0.5) {
  for (let i = 0; i < a.length; i++) a[i] = clamp01((a[i] - pivot) * amount + pivot);
  return a;
}
export function levels(a, iLo, iHi, oLo = 0, oHi = 1) {
  const d = (iHi - iLo) || 1e-6;
  for (let i = 0; i < a.length; i++) a[i] = oLo + clamp01((a[i] - iLo) / d) * (oHi - oLo);
  return a;
}
export function invert(a) { for (let i = 0; i < a.length; i++) a[i] = 1 - a[i]; return a; }
export function clampBuf(a, lo = 0, hi = 1) {
  for (let i = 0; i < a.length; i++) a[i] = a[i] < lo ? lo : a[i] > hi ? hi : a[i];
  return a;
}
export function scaleBias(a, s, b) { for (let i = 0; i < a.length; i++) a[i] = a[i] * s + b; return a; }
/** Normalise to exactly [lo,hi]. Guards against a flat field. */
export function normalise(a, lo = 0, hi = 1) {
  let mn = Infinity, mx = -Infinity;
  for (let i = 0; i < a.length; i++) { const v = a[i]; if (v < mn) mn = v; if (v > mx) mx = v; }
  const d = mx - mn;
  if (d < 1e-9) { a.fill((lo + hi) * 0.5); return a; }
  const k = (hi - lo) / d;
  for (let i = 0; i < a.length; i++) a[i] = lo + (a[i] - mn) * k;
  return a;
}
export function bilinear(a, size, u, v) {
  const x = u * size - 0.5, y = v * size - 0.5;
  const x0 = Math.floor(x), y0 = Math.floor(y);
  const fx = x - x0, fy = y - y0;
  const i0 = W(y0, size) * size, i1 = W(y0 + 1, size) * size;
  const j0 = W(x0, size), j1 = W(x0 + 1, size);
  return lerp(lerp(a[i0 + j0], a[i0 + j1], fx), lerp(a[i1 + j0], a[i1 + j1], fx), fy);
}

// ---------------------------------------------------------------------------
// Derived maps — normals and AO come from the height field, never hand-authored
// ---------------------------------------------------------------------------
/**
 * Sobel-derived tangent-space normal, OpenGL convention (green = +Y).
 * `strength` is in height-units per texel; scale it with resolution so a 512
 * and a 1024 version of the same surface look the same.
 */
export function normalFromHeight(h, size, strength = 1) {
  const out = new Uint8Array(size * size * 4);
  const k = strength * (size / 512);
  for (let y = 0; y < size; y++) {
    const ym = W(y - 1, size) * size, y0 = y * size, yp = W(y + 1, size) * size;
    for (let x = 0; x < size; x++) {
      const xm = W(x - 1, size), xp = W(x + 1, size);
      const h00 = h[ym + xm], h10 = h[ym + x], h20 = h[ym + xp];
      const h01 = h[y0 + xm], h21 = h[y0 + xp];
      const h02 = h[yp + xm], h12 = h[yp + x], h22 = h[yp + xp];
      const dx = (h20 + 2 * h21 + h22) - (h00 + 2 * h01 + h02);
      const dy = (h02 + 2 * h12 + h22) - (h00 + 2 * h10 + h20);
      const nx = -dx * k, ny = -dy * k;
      const l = Math.sqrt(nx * nx + ny * ny + 1);
      const i = (y0 + x) * 4;
      out[i] = (nx / l * 0.5 + 0.5) * 255;
      out[i + 1] = (ny / l * 0.5 + 0.5) * 255;
      out[i + 2] = (1 / l * 0.5 + 0.5) * 255;
      out[i + 3] = 255;
    }
  }
  return out;
}

/**
 * Cheap multi-scale cavity AO: how far below the locally-smoothed surface a
 * texel sits. Two radii so both the mortar gaps and the fine aggregate pits get
 * darkened. This baked occlusion is a large part of why scanned art looks
 * *grounded* rather than decal-flat.
 */
export function aoFromHeight(h, size, radius = 10, strength = 1) {
  const ao = new Float32Array(h.length);
  const t = scratchFor(h.length, 2);
  // near scale
  t.set(h.subarray(0, h.length));
  blur(t, size, Math.max(1, radius * 0.25), 2);
  for (let i = 0; i < ao.length; i++) ao[i] = Math.min(0, h[i] - t[i]) * 5.0;
  // far scale
  t.set(h.subarray(0, h.length));
  blur(t, size, Math.max(2, radius), 2);
  for (let i = 0; i < ao.length; i++) {
    ao[i] = clamp01(1 + (ao[i] + Math.min(0, h[i] - t[i]) * 2.4) * strength);
  }
  return ao;
}

/**
 * Signed curvature (high-pass of height): >0 on convex ridges and corners,
 * <0 in creases. Positive side drives paint chipping and polish wear; negative
 * side drives dirt accumulation. Returned in ~[-1,1].
 */
export function curvature(h, size, radius = 3) {
  const c = new Float32Array(h.length);
  c.set(h.subarray(0, h.length));
  blur(c, size, radius, 2);
  for (let i = 0; i < c.length; i++) c[i] = h[i] - c[i];
  return normalise(c, -1, 1);
}
/** Convex-edge wear mask in [0,1]. */
export function edgeWear(h, size, radius = 3, gain = 1.6) {
  const c = curvature(h, size, radius);
  const w = new Float32Array(h.length);
  for (let i = 0; i < w.length; i++) w[i] = clamp01(c[i] * gain);
  return w;
}
/** Concave-crevice mask in [0,1] — where dirt lives. */
export function crevice(h, size, radius = 6, gain = 1.8) {
  const c = curvature(h, size, radius);
  const w = new Float32Array(h.length);
  for (let i = 0; i < w.length; i++) w[i] = clamp01(-c[i] * gain);
  return w;
}

// ---------------------------------------------------------------------------
// Stamping primitives (wrapping)
// ---------------------------------------------------------------------------
/** Soft radial stamp. mode: 'max' | 'min' | 'add' | 'mix'. */
export function stamp(a, size, cx, cy, r, amp, mode = 'max', falloff = 1) {
  if (r <= 0) return;
  const r2 = r * r;
  const x0 = Math.floor(cx - r) - 1, x1 = Math.ceil(cx + r) + 1;
  const y0 = Math.floor(cy - r) - 1, y1 = Math.ceil(cy + r) + 1;
  for (let y = y0; y <= y1; y++) {
    const row = W(y, size) * size;
    const dy = y - cy;
    for (let x = x0; x <= x1; x++) {
      const dx = x - cx;
      const d2 = dx * dx + dy * dy;
      if (d2 > r2) continue;
      let t = 1 - Math.sqrt(d2) / r;
      t = falloff === 1 ? t * t * (3 - 2 * t) : Math.pow(t, falloff);
      const i = row + W(x, size);
      const v = amp * t;
      if (mode === 'max') { if (v > a[i]) a[i] = v; }
      else if (mode === 'min') { if (v < a[i]) a[i] = v; }
      else if (mode === 'add') a[i] += v;
      else a[i] = lerp(a[i], amp, t);
    }
  }
}
/** Soft-edged wrapping line, stamped as a chain of discs. */
export function line(a, size, x0, y0, x1, y1, w, amp, mode = 'max', falloff = 1) {
  const dx = x1 - x0, dy = y1 - y0;
  const len = Math.hypot(dx, dy);
  const steps = Math.max(1, Math.ceil(len / Math.max(0.7, w * 0.55)));
  for (let s = 0; s <= steps; s++) {
    const t = s / steps;
    stamp(a, size, x0 + dx * t, y0 + dy * t, w, amp, mode, falloff);
  }
}
/** Axis-aligned soft rect (form-work seams, plank gaps, hazard stripes). */
export function rect(a, size, x0, y0, x1, y1, amp, soft = 1, mode = 'max') {
  const ix0 = Math.floor(x0) - soft - 1, ix1 = Math.ceil(x1) + soft + 1;
  const iy0 = Math.floor(y0) - soft - 1, iy1 = Math.ceil(y1) + soft + 1;
  for (let y = iy0; y <= iy1; y++) {
    const row = W(y, size) * size;
    const fy = band(y0 - soft, y0 + soft, y1 - soft, y1 + soft, y);
    if (fy <= 0) continue;
    for (let x = ix0; x <= ix1; x++) {
      const fx = band(x0 - soft, x0 + soft, x1 - soft, x1 + soft, x);
      if (fx <= 0) continue;
      const i = row + W(x, size);
      const v = amp * fx * fy;
      if (mode === 'max') { if (v > a[i]) a[i] = v; }
      else if (mode === 'min') { if (v < a[i]) a[i] = v; }
      else if (mode === 'add') a[i] += v;
      else a[i] = lerp(a[i], amp, fx * fy);
    }
  }
}

// ---------------------------------------------------------------------------
// Feature generators — the vocabulary of surface history
// ---------------------------------------------------------------------------
/**
 * Fine directional scratches. `angle` biases the direction (metal_brushed uses a
 * tight bias, concrete uses none). Returns a [0,1] mask.
 */
export function scratches(size, count, len, rng, opts = {}) {
  const { angle = null, spread = Math.PI, width = 0.9, amp = 1, curveAmt = 0.35, taper = true } = opts;
  const a = newBuf(size);
  for (let s = 0; s < count; s++) {
    let x = rng() * size, y = rng() * size;
    const th = (angle === null ? rng() * Math.PI * 2 : angle + rng.gauss(0, spread * 0.34));
    const L = len * rng.range(0.35, 1.6);
    const segs = Math.max(2, Math.round(L / 6));
    let dir = th;
    const w = width * rng.range(0.55, 1.7);
    const A = amp * rng.range(0.35, 1);
    for (let k = 0; k < segs; k++) {
      const step = L / segs;
      const nx = x + Math.cos(dir) * step, ny = y + Math.sin(dir) * step;
      const t = k / segs;
      const fade = taper ? Math.sin(Math.PI * clamp01(t)) * 0.75 + 0.25 : 1;
      line(a, size, x, y, nx, ny, w, A * fade, 'max', 1.6);
      x = nx; y = ny;
      dir += rng.gauss(0, curveAmt);
    }
  }
  return a;
}

/**
 * Branching hairline cracks via a biased random walk that spawns children.
 * Straight lines are the giveaway of fake procedural concrete; this branches.
 */
export function cracks(size, count, rng, opts = {}) {
  const { len = size * 0.5, width = 1.0, amp = 1, wander = 0.28, branch = 0.32, depth = 3, biasAngle = null } = opts;
  const a = newBuf(size);
  const walk = (x, y, dir, L, w, d, A) => {
    const segs = Math.max(3, Math.round(L / 5));
    for (let k = 0; k < segs; k++) {
      const step = L / segs;
      const nx = x + Math.cos(dir) * step, ny = y + Math.sin(dir) * step;
      const t = 1 - k / segs;
      line(a, size, x, y, nx, ny, Math.max(0.55, w * (0.4 + 0.6 * t)), A * (0.45 + 0.55 * t), 'max', 2.2);
      x = nx; y = ny;
      dir += rng.gauss(0, wander);
      if (d > 0 && rng.chance(branch / segs * 3)) {
        walk(x, y, dir + rng.sign() * rng.range(0.5, 1.2), L * rng.range(0.25, 0.55), w * 0.62, d - 1, A * 0.8);
      }
    }
  };
  for (let c = 0; c < count; c++) {
    const dir = biasAngle === null ? rng() * Math.PI * 2 : biasAngle + rng.gauss(0, 0.5);
    walk(rng() * size, rng() * size, dir, len * rng.range(0.6, 1.4), width * rng.range(0.8, 1.5), depth, amp);
  }
  return a;
}

/**
 * Gravity-driven staining. Seeds sit on (optionally) supplied source rows and
 * run DOWNWARD (decreasing buffer y == decreasing v), narrowing and fading.
 * This is the single cheapest trick for making a wall look real: dirt has a
 * direction, and that direction is down.
 */
export function drips(size, count, rng, noise, opts = {}) {
  const { len = size * 0.35, width = 3, amp = 1, sources = null, wobble = 0.6, freq = 40 } = opts;
  const a = newBuf(size);
  for (let d = 0; d < count; d++) {
    const x0 = rng() * size;
    const y0 = sources ? rng.pick(sources) * size : rng() * size;
    const L = len * rng.range(0.3, 1.5);
    const w0 = width * rng.range(0.5, 1.8);
    const A = amp * rng.range(0.3, 1);
    const segs = Math.max(4, Math.round(L / 3));
    let x = x0, y = y0;
    for (let k = 0; k < segs; k++) {
      const t = k / segs;
      const ny = y - L / segs;
      const nx = x + noise.n2(x * 0.06, y * 0.06, freq) * wobble;
      const w = w0 * (1 - t * 0.75) * (0.7 + 0.3 * noise.fbm01(x / size, y / size, 24, 2));
      line(a, size, x, y, nx, ny, Math.max(0.6, w), A * (1 - t) * (1 - t), 'max', 1.4);
      x = nx; y = ny;
    }
  }
  // slight lateral bleed, keeps them from looking like drawn strokes
  blur(a, size, Math.max(1, size / 340), 1);
  return a;
}

/**
 * Soft irregular blobs — grime pools, oil, water marks, salt bloom, spalls.
 *
 * The outline of each blob comes from a per-stain RADIAL RADIUS TABLE: 48
 * multi-octave samples around the circle, smoothly interpolated. That is the
 * same organic silhouette a per-pixel fBm warp would give, for ~48 noise
 * evaluations per stain instead of one per covered texel (which, at 1024² with
 * 20 stains, was tens of millions).
 */
export function stains(size, count, rng, noise, opts = {}) {
  const { rMin = size * 0.03, rMax = size * 0.16, amp = 1, warpAmt = 0.45, core = 0.35 } = opts;
  const a = newBuf(size);
  const NA = 48;
  const rad = new Float32Array(NA);
  for (let s = 0; s < count; s++) {
    const cx = rng() * size, cy = rng() * size;
    const R = rng.range(rMin, rMax);
    const A = amp * rng.range(0.35, 1);
    const ph = rng() * 6.283;
    const lobes = rng.int(2, 5);
    const seedU = rng(), seedV = rng();
    // radial outline, periodic in angle by construction
    let rMaxSeen = 0;
    for (let k = 0; k < NA; k++) {
      const th = (k / NA) * 6.283;
      const cu = seedU + Math.cos(th) * 0.31, cv = seedV + Math.sin(th) * 0.31;
      const n = noise.fbm(cu, cv, 6, 3);
      const wob = 1 + warpAmt * (Math.sin(th * lobes + ph) * 0.5 + n * 0.85);
      rad[k] = R * clamp(wob, 0.22, 1.9);
      if (rad[k] > rMaxSeen) rMaxSeen = rad[k];
    }
    const x0 = Math.floor(cx - rMaxSeen) - 1, x1 = Math.ceil(cx + rMaxSeen) + 1;
    const y0 = Math.floor(cy - rMaxSeen) - 1, y1 = Math.ceil(cy + rMaxSeen) + 1;
    const inv2pi = NA / 6.283185307;
    for (let y = y0; y <= y1; y++) {
      const row = W(y, size) * size;
      const dy = y - cy;
      for (let x = x0; x <= x1; x++) {
        const dx = x - cx;
        const d2 = dx * dx + dy * dy;
        if (d2 > rMaxSeen * rMaxSeen) continue;
        const dist = Math.sqrt(d2);
        // interpolate the radius table at this angle
        let th = Math.atan2(dy, dx);
        if (th < 0) th += 6.283185307;
        const fk = th * inv2pi;
        const k0 = Math.floor(fk) % NA;
        const rr = lerp(rad[k0], rad[(k0 + 1) % NA], fk - Math.floor(fk));
        if (dist > rr) continue;
        const t = 1 - smoothstep(rr * core, rr, dist);
        if (t <= 0) continue;
        const i = row + W(x, size);
        const v = A * t;
        if (v > a[i]) a[i] = v;
      }
    }
  }
  return a;
}

/**
 * Multi-octave grime field with a bias toward clumping. Evaluated at half
 * resolution — grime is by definition a low-frequency modulator, and every
 * caller multiplies it against a full-resolution feature mask.
 */
export function grunge(size, noise, freq = 6, oct = 4, warpAmt = 0.12) {
  const a = newBuf(size);
  fillLow(a, size, 4, (u, v) => {
    const [wu, wv] = noise.warp(u, v, Math.max(2, freq >> 1), warpAmt, 2);
    const g = noise.fbm01(wu, wv, freq, oct, 0.55);
    return clamp01(g * g * 1.5);
  });
  return a;
}

/** Voronoi cell fields. Returns {f1, edge, id} as three parallel fields. */
export function voronoiCells(size, freq, noise, jitter = 1) {
  const f1 = newBuf(size), edge = newBuf(size), id = newBuf(size);
  const inv = 1 / size;
  for (let y = 0, i = 0; y < size; y++) {
    const v = y * inv;
    for (let x = 0; x < size; x++, i++) {
      const w = noise.worley(x * inv, v, freq, jitter);
      f1[i] = w.f1;
      edge[i] = clamp01(w.f2 - w.f1);
      id[i] = w.id;
    }
  }
  return { f1, edge, id };
}

/**
 * Radial fracture field for shattered glass: concentric ring cracks plus radial
 * spokes emanating from one or more impact points, jittered so it does not read
 * as a spirograph.
 */
export function radialFractures(size, rng, centres, opts = {}) {
  const { spokes = 14, rings = 5, amp = 1, width = 1.1, reach = 0.75 } = opts;
  const a = newBuf(size);
  for (const c of centres) {
    const cx = c[0] * size, cy = c[1] * size;
    const R = reach * size * 0.5 * rng.range(0.7, 1.2);
    const n = spokes + rng.int(-4, 6);
    const angs = [];
    for (let s = 0; s < n; s++) angs.push((s / n) * Math.PI * 2 + rng.gauss(0, 0.16));
    for (const th of angs) {
      const L = R * rng.range(0.45, 1.1);
      const segs = 12;
      let x = cx, y = cy, dir = th;
      for (let k = 0; k < segs; k++) {
        const step = L / segs;
        const nx = x + Math.cos(dir) * step, ny = y + Math.sin(dir) * step;
        line(a, size, x, y, nx, ny, width * (1.3 - k / segs), amp * (1 - k / segs * 0.55), 'max', 2.4);
        x = nx; y = ny;
        dir += rng.gauss(0, 0.07);
      }
    }
    for (let r = 1; r <= rings; r++) {
      const rr = R * (r / rings) * rng.range(0.8, 1.15);
      const segs = Math.max(20, Math.round(rr * 0.5));
      let px = cx + rr, py = cy;
      for (let s = 1; s <= segs; s++) {
        const th = (s / segs) * Math.PI * 2;
        const jj = rr * (1 + 0.06 * Math.sin(th * 5 + r));
        const nx = cx + Math.cos(th) * jj, ny = cy + Math.sin(th) * jj;
        line(a, size, px, py, nx, ny, width * 0.85, amp * 0.7, 'max', 2.4);
        px = nx; py = ny;
      }
    }
  }
  return a;
}

// ---------------------------------------------------------------------------
// Field -> THREE.DataTexture
// ---------------------------------------------------------------------------
function finishTex(tex, opts) {
  const { repeat = 1, repeatY = null, aniso = 1, srgb = false, clampWrap = false } = opts;
  tex.wrapS = tex.wrapT = clampWrap ? THREE.ClampToEdgeWrapping : THREE.RepeatWrapping;
  tex.repeat.set(repeat, repeatY === null ? repeat : repeatY);
  tex.generateMipmaps = true;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.anisotropy = aniso;
  tex.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  tex.needsUpdate = true;
  return tex;
}

/** RGB(A) albedo texture. r/g/b authored in sRGB 0..1; `a` optional alpha field. */
export function albedoTexture(r, g, b, a, size, opts = {}) {
  const data = new Uint8Array(size * size * 4);
  const pm = opts.premultiply === true;
  for (let i = 0, j = 0; i < r.length; i++, j += 4) {
    const al = a ? clamp01(a[i]) : 1;
    const m = pm ? al : 1;
    data[j] = clamp01(r[i]) * m * 255;
    data[j + 1] = clamp01(g[i]) * m * 255;
    data[j + 2] = clamp01(b[i]) * m * 255;
    data[j + 3] = al * 255;
  }
  const t = new THREE.DataTexture(data, size, size, THREE.RGBAFormat, THREE.UnsignedByteType);
  return finishTex(t, { ...opts, srgb: true });
}

export function normalTexture(h, size, strength, opts = {}) {
  const data = normalFromHeight(h, size, strength);
  const t = new THREE.DataTexture(data, size, size, THREE.RGBAFormat, THREE.UnsignedByteType);
  return finishTex(t, { ...opts, srgb: false });
}

/**
 * Packed glTF-style ORM: R = ambient occlusion, G = roughness, B = metalness.
 * One texture bound to three material slots — a third of the samplers and, more
 * importantly, guarantees the three stay in registration with each other.
 */
export function ormTexture(ao, ro, me, size, opts = {}) {
  const data = new Uint8Array(size * size * 4);
  for (let i = 0, j = 0; i < ro.length; i++, j += 4) {
    data[j] = (ao ? clamp01(ao[i]) : 1) * 255;
    data[j + 1] = clamp01(ro[i]) * 255;
    data[j + 2] = (me ? clamp01(me[i]) : 0) * 255;
    data[j + 3] = 255;
  }
  const t = new THREE.DataTexture(data, size, size, THREE.RGBAFormat, THREE.UnsignedByteType);
  return finishTex(t, { ...opts, srgb: false });
}

/** Single-channel field as a texture (alpha maps, emissive masks, detail normals). */
export function greyTexture(a, size, opts = {}) {
  const data = new Uint8Array(size * size * 4);
  for (let i = 0, j = 0; i < a.length; i++, j += 4) {
    const v = clamp01(a[i]) * 255;
    data[j] = data[j + 1] = data[j + 2] = v;
    data[j + 3] = 255;
  }
  const t = new THREE.DataTexture(data, size, size, THREE.RGBAFormat, THREE.UnsignedByteType);
  return finishTex(t, opts);
}

// ---------------------------------------------------------------------------
// Surface — the container a synthesiser fills in, then bakes
// ---------------------------------------------------------------------------
export class Surface {
  constructor(size) {
    this.size = size;
    const n = size * size;
    this.h = new Float32Array(n);          // height, arbitrary units, ~[0,1]
    this.r = new Float32Array(n);          // albedo sRGB
    this.g = new Float32Array(n);
    this.b = new Float32Array(n);
    this.ro = new Float32Array(n).fill(0.8); // roughness
    this.me = new Float32Array(n);          // metalness
    this.a = null;                          // alpha (allocate via .alpha())
    this.ao = null;                         // baked AO (auto-derived if null)
    this.em = null;                         // emissive mask
  }
  alpha(fillV = 1) {
    if (!this.a) { this.a = new Float32Array(this.size * this.size); this.a.fill(fillV); }
    return this.a;
  }
  emissive(fillV = 0) {
    if (!this.em) { this.em = new Float32Array(this.size * this.size); this.em.fill(fillV); }
    return this.em;
  }
  /** Uniform base colour + roughness, so a synthesiser never starts from black. */
  base(rgb, rough = 0.8, metal = 0) {
    this.r.fill(rgb[0]); this.g.fill(rgb[1]); this.b.fill(rgb[2]);
    this.ro.fill(rough); this.me.fill(metal);
    return this;
  }
  /** Multiply albedo by a scalar field (shadowing, dirt, value variation). */
  tintMul(field, amt = 1) {
    const { r, g, b } = this;
    for (let i = 0; i < r.length; i++) {
      const k = lerp(1, field[i], amt);
      r[i] *= k; g[i] *= k; b[i] *= k;
    }
    return this;
  }
  /** Blend a flat colour in through a mask. */
  tintMask(rgb, field, amt = 1) {
    const { r, g, b } = this;
    for (let i = 0; i < r.length; i++) {
      const t = clamp01(field[i]) * amt;
      r[i] = lerp(r[i], rgb[0], t); g[i] = lerp(g[i], rgb[1], t); b[i] = lerp(b[i], rgb[2], t);
    }
    return this;
  }
  /** Blend a ramp(t)->[r,g,b] in through a mask — for rust, heat, fade. */
  tintRamp(ramp, field, amt = 1, tField = null) {
    const { r, g, b } = this;
    const c = [0, 0, 0];
    for (let i = 0; i < r.length; i++) {
      const t = clamp01(field[i]) * amt;
      if (t <= 0.001) continue;
      ramp(c, clamp01(tField ? tField[i] : field[i]));
      r[i] = lerp(r[i], c[0], t); g[i] = lerp(g[i], c[1], t); b[i] = lerp(b[i], c[2], t);
    }
    return this;
  }
  /** Push roughness toward a value through a mask. */
  roughMask(value, field, amt = 1) { mask(this.ro, value, field, amt); return this; }
  metalMask(value, field, amt = 1) { mask(this.me, value, field, amt); return this; }
  heightAdd(field, k) { addScaled(this.h, field, k); return this; }
  clampAll() {
    clampBuf(this.r); clampBuf(this.g); clampBuf(this.b);
    clampBuf(this.ro, 0.03, 1); clampBuf(this.me);
    if (this.a) clampBuf(this.a);
    return this;
  }
  /**
   * Final guard: real-world albedo never reaches 0 or 1. Squeezing into
   * [lo,hi] prevents the crushed-black / blown-white failure the critic checks
   * for, and keeps everything responsive to the light rig.
   */
  clampAlbedo(lo = 0.035, hi = 0.9) {
    const { r, g, b } = this;
    for (let i = 0; i < r.length; i++) {
      r[i] = lo + clamp01(r[i]) * (hi - lo);
      g[i] = lo + clamp01(g[i]) * (hi - lo);
      b[i] = lo + clamp01(b[i]) * (hi - lo);
    }
    return this;
  }
}

/**
 * Bake a Surface into textures.
 * opts: { normalStrength, aoRadius, aoStrength, repeat, repeatY, aniso,
 *         premultiply, clampWrap, bakeAOIntoAlbedo }
 *
 * NOTE ON aoMap: THREE binds aoMap to the UV set given by `texture.channel`.
 * Level geometry is NOT required to supply uv2 — we force channel 0 so the AO
 * rides the primary UVs. If a caller wants belt-and-braces (e.g. a material
 * used on geometry with no aoMap support at all), `bakeAOIntoAlbedo` folds a
 * low-strength copy of the occlusion into the colour map as well.
 */
export function bakeSurface(surf, opts = {}) {
  const {
    normalStrength = 2.2, aoRadius = 10, aoStrength = 1, aniso = 1,
    repeat = 1, repeatY = null, premultiply = false, clampWrap = false,
    bakeAOIntoAlbedo = 0.35,
  } = opts;
  const size = surf.size;
  surf.clampAll();
  const ao = surf.ao || aoFromHeight(surf.h, size, aoRadius, aoStrength);
  surf.ao = ao;

  if (bakeAOIntoAlbedo > 0) {
    const { r, g, b } = surf;
    for (let i = 0; i < r.length; i++) {
      const k = lerp(1, ao[i], bakeAOIntoAlbedo);
      r[i] *= k; g[i] *= k; b[i] *= k;
    }
  }

  const texOpts = { repeat, repeatY, aniso, clampWrap };
  const out = {
    map: albedoTexture(surf.r, surf.g, surf.b, surf.a, size, { ...texOpts, premultiply }),
    normalMap: normalTexture(surf.h, size, normalStrength, texOpts),
    orm: ormTexture(ao, surf.ro, surf.me, size, texOpts),
  };
  out.orm.channel = 0; // aoMap on uv0 — no uv2 requirement on level geometry
  if (surf.em) out.emissiveMap = greyTexture(surf.em, size, { ...texOpts, srgb: true });
  return out;
}

// ---------------------------------------------------------------------------
// Colour utilities — palette work in sRGB 0..1 triples
// ---------------------------------------------------------------------------
export const rgb = (r, g, b) => [r, g, b];
export const hex = (h) => [((h >> 16) & 255) / 255, ((h >> 8) & 255) / 255, (h & 255) / 255];
export function mixRGB(out, a, b, t) {
  out[0] = lerp(a[0], b[0], t); out[1] = lerp(a[1], b[1], t); out[2] = lerp(a[2], b[2], t);
  return out;
}
/** Build a ramp(out, t) from an array of [stop, [r,g,b]]. */
export function makeRamp(stops) {
  return (out, t) => {
    t = clamp01(t);
    for (let i = 1; i < stops.length; i++) {
      if (t <= stops[i][0] || i === stops.length - 1) {
        const a = stops[i - 1], b = stops[i];
        const d = (b[0] - a[0]) || 1e-6;
        return mixRGB(out, a[1], b[1], clamp01((t - a[0]) / d));
      }
    }
    return mixRGB(out, stops[0][1], stops[0][1], 0);
  };
}

/**
 * The BLACKOUT palette. Sun-bleached ochre and sand against cool grey concrete,
 * oxidised metal, dusty warm highlights — the MW campaign register. Anything a
 * synthesiser reaches for should come from here so the whole game grades
 * together instead of 27 surfaces each picking their own grey.
 */
export const PAL = {
  concreteLo: hex(0x4d4a45),
  concreteMid: hex(0x777167),
  concreteHi: hex(0x9c9486),
  dust: hex(0xb9a880),
  sandLo: hex(0x8f7a55),
  sandMid: hex(0xc0a678),
  sandHi: hex(0xdcc79a),
  ochre: hex(0xa8813f),
  plaster: hex(0xc9b795),
  plasterFade: hex(0xa89b7e),
  brickLo: hex(0x6b3a2c),
  brickMid: hex(0x8d4f38),
  brickHi: hex(0xa9714f),
  mortar: hex(0x9a9285),
  efflor: hex(0xd8d3c4),
  rustDark: hex(0x3d2118),
  rustMid: hex(0x7a3d1c),
  rustHot: hex(0xa8541f),
  rustPale: hex(0xb08055),
  steel: hex(0x8d9095),
  steelDark: hex(0x4a4d52),
  phosphate: hex(0x3a3b3d),
  paintTeal: hex(0x38574f),
  paintOlive: hex(0x51503a),
  paintYellow: hex(0xb59321),
  woodLo: hex(0x5c4229),
  woodMid: hex(0x8a6a41),
  woodHi: hex(0xb09268),
  woodGrey: hex(0x8d8677),
  tarpLo: hex(0x4b5546),
  tarpHi: hex(0x8b9075),
  burlapLo: hex(0x7a6b4e),
  burlapHi: hex(0xb5a577),
  asphaltLo: hex(0x2b2b2c),
  asphaltHi: hex(0x54534f),
  blood: hex(0x4e1211),
  bloodFresh: hex(0x7d1a15),
  foliageLo: hex(0x3b4a24),
  foliageHi: hex(0x7d8a45),
  hazardYellow: hex(0xc7a41b),
  polymer: hex(0x2e2f2c),
};

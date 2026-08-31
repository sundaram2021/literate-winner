// Wood: weathered planking and shipping-crate ply/board.
//
// The growth rings come from a DOMAIN-WARPED distance field, not from sin(x).
// Straight sinusoidal rings are the single most recognisable procedural-wood
// tell — real grain wanders, pinches around knots, and the ring spacing varies
// between early and late wood. Warping the coordinates before measuring the
// ring distance gives all three for free.

import {
  Surface, newBuf, fill, blur, blurred, stains, cracks, drips, grunge, scratches,
  clamp01, clamp, lerp, smoothstep, band, contrast, levels, mask, normalise,
  crevice, edgeWear, stamp, rect, line, PAL, makeRamp, mixRGB, fillLow,
} from './synth.js';

const WOOD_RAMP = makeRamp([
  [0.00, [0.20, 0.13, 0.08]],   // latewood, near-black in the ring
  [0.22, PAL.woodLo],
  [0.55, PAL.woodMid],
  [0.82, PAL.woodHi],
  [1.00, [0.80, 0.70, 0.54]],   // bleached earlywood
]);

/**
 * Grain field for one board.
 * @returns {{ring:Float32Array, fibre:Float32Array, knot:Float32Array}}
 * `ring` in [0,1] is the position within the annual ring; `fibre` is the long
 * fibre streaking; `knot` is the radial knot mask.
 */
function grainField(size, rng, noise, opts) {
  const { ringFreq = 26, alongV = true, knots = 3, warpAmt = 0.10 } = opts;
  const ring = newBuf(size), fibre = newBuf(size), knot = newBuf(size);

  // Knot centres, each with a radius and a strength.
  const K = [];
  for (let i = 0; i < knots; i++) {
    K.push([rng(), rng(), rng.range(0.02, 0.055), rng.range(0.6, 1)]);
  }

  const wrapD = (d) => (d > 0.5 ? d - 1 : d < -0.5 ? d + 1 : d);
  fill(ring, size, (u, v, x, y, i) => {
    // Along-grain axis is stretched so grain runs the length of the board.
    const gu = alongV ? u : v;      // across grain
    const gv = alongV ? v : u;      // along grain
    // Warp: low-frequency wander along the board + a pinch near each knot.
    // Anisotropic frequencies (11 across, 2 along) rather than scaled coords.
    let wu = gu + noise.fbmA(gu, gv, 11, 2, 3) * warpAmt;
    const wv = gv;
    let kAcc = 0;
    for (const [kx, ky, kr, ks] of K) {
      // wrapped deltas so a knot near the edge does not break the tile
      const dx = wrapD((alongV ? u : v) - kx), dy = wrapD((alongV ? v : u) - ky);
      const d = Math.hypot(dx, dy * 0.55);
      if (d < kr * 5) {
        const pull = ks * kr * 1.9 / (d + kr * 0.6);
        wu += pull * (dx > 0 ? 1 : -1) * 0.5;
        kAcc = Math.max(kAcc, 1 - smoothstep(kr * 0.55, kr * 1.5, d));
      }
    }
    knot[i] = kAcc;
    // Ring PHASE modulation, not frequency modulation. Multiplying the ring
    // frequency by a spatially varying factor destroys periodicity (and so the
    // tile); adding a low-frequency phase field gives the same year-to-year
    // ring-width variation while `wu * ringFreq` stays exactly periodic.
    const t = wu * ringFreq
      + noise.fbmA(wu, wv, 2, 1, 2) * 3.2
      + noise.fbmA(wu, wv, 24, 10, 3) * 0.9;
    const frac = t - Math.floor(t);
    // Latewood is a thin dark band at the end of each ring, not a symmetric sine.
    return clamp01(smoothstep(0.0, 0.30, frac) * (1 - smoothstep(0.72, 1.0, frac)));
  });

  const fA = Math.max(64, size >> 3), fB = Math.max(140, size >> 1);
  fill(fibre, size, (u, v) => {
    const gu = alongV ? u : v, gv = alongV ? v : u;
    return clamp01(
      noise.fbmA01(gu, gv, fA, Math.max(1, Math.round(fA * 0.055)), 3, 0.55) * 0.6 +
      noise.fbmA01(gu, gv, fB, Math.max(1, Math.round(fB * 0.02)), 2, 0.5) * 0.4
    );
  });

  return { ring, fibre, knot };
}

/**
 * @param variant 'plank' — weathered exterior boards, silvered, splintered
 *                'crate' — sawn softwood crate boards, cleaner, stencilled
 */
export function wood(size, rng, noise, variant = 'plank') {
  const s = new Surface(size);
  const isCrate = variant === 'crate';
  const nPlanks = isCrate ? 5 : 4;

  // --- Per-plank identity. Each board gets its own hue, value, roughness,
  // slight cupping and a height offset, because they were not cut from the same
  // tree and have not weathered identically. Without this it is wallpaper.
  const pl = [];
  for (let i = 0; i < nPlanks; i++) {
    pl.push({
      hue: rng.range(-0.06, 0.06),
      val: rng.range(0.78, 1.16),
      sat: rng.range(0.8, 1.15),
      rough: rng.range(-0.06, 0.09),
      cup: rng.range(-1, 1),
      z: rng.range(-0.02, 0.02),
      grey: rng.range(0, 1),            // how far this board has silvered
      ringF: rng.range(0.75, 1.35),
      flip: rng.chance(0.5) ? 1 : -1,
    });
  }

  // Plank index + local coordinate across the board.
  const pIdx = newBuf(size), pLocal = newBuf(size), gap = newBuf(size);
  const gapW = 0.032;
  fill(pIdx, size, (u, v, x, y, i) => {
    const f = u * nPlanks;
    const idx = Math.floor(f) % nPlanks;
    const lu = f - Math.floor(f);
    pLocal[i] = lu;
    gap[i] = 1 - band(0, gapW, 1 - gapW, 1, lu);
    return idx;
  });

  const G = grainField(size, rng, noise, {
    ringFreq: isCrate ? 34 : 24, alongV: true, knots: isCrate ? 5 : 4, warpAmt: 0.11,
  });

  // --- Height: cupped boards, raised grain (earlywood erodes faster than
  // latewood on weathered timber, so the rings stand out physically), saw marks.
  const saw = newBuf(size);
  const sawF = Math.max(50, size >> 3);
  fill(saw, size, (u, v) => noise.fbmA01(u, v, Math.max(1, Math.round(sawF * 0.06)), sawF, 2, 0.5));
  for (let i = 0; i < s.h.length; i++) {
    const p = pl[pIdx[i]];
    const lu = pLocal[i];
    const cup = p.cup * (1 - 4 * (lu - 0.5) * (lu - 0.5)) * 0.022;
    const raised = (1 - G.ring[i]) * (isCrate ? 0.012 : 0.030);   // latewood proud
    s.h[i] = 0.72 + p.z + cup + raised
      + (G.fibre[i] - 0.5) * (isCrate ? 0.012 : 0.020)
      + (saw[i] - 0.5) * 0.010
      - G.knot[i] * 0.02
      - gap[i] * 0.30;
  }
  // Knots are harder than the surrounding wood and end up proud, with a ring
  // of compressed fibre around them.
  for (let i = 0; i < s.h.length; i++) s.h[i] += G.knot[i] * G.knot[i] * 0.055;

  // --- Splitting: checks that run ALONG the grain (vertically here), opening at
  // the board ends. Cross-grain cracks would look wrong.
  const checks = cracks(size, isCrate ? 5 : 10, rng, {
    len: size * (isCrate ? 0.3 : 0.55), width: size / 800, amp: 1,
    wander: 0.06, branch: 0.22, depth: 2, biasAngle: Math.PI * 0.5,
  });
  for (let i = 0; i < s.h.length; i++) s.h[i] -= checks[i] * 0.075 * (1 - gap[i]);

  // --- Colour. Ring ramp, per-plank shift, then weathering.
  const cA = [0, 0, 0];
  for (let i = 0; i < s.r.length; i++) {
    const p = pl[pIdx[i]];
    // Ring position -> wood ramp. fibre modulates within the ring.
    const t = clamp01(G.ring[i] * 0.72 + G.fibre[i] * 0.34 - G.knot[i] * 0.45);
    WOOD_RAMP(cA, t);
    let r = cA[0], g = cA[1], b = cA[2];
    // per-plank hue rotation (cheap: shift the r/b balance) + value + saturation
    r *= (1 + p.hue) * p.val;
    b *= (1 - p.hue) * p.val;
    g *= p.val;
    const lum = r * 0.3 + g * 0.59 + b * 0.11;
    r = lerp(lum, r, p.sat); g = lerp(lum, g, p.sat); b = lerp(lum, b, p.sat);
    s.r[i] = r; s.g[i] = g; s.b[i] = b;
    // Roughness: latewood is dense and slightly smoother; earlywood is open and
    // rougher. Same field as the albedo — correlated by construction.
    s.ro[i] = clamp((isCrate ? 0.74 : 0.82) + (1 - G.ring[i]) * -0.10 + (G.fibre[i] - 0.5) * 0.10 + p.rough, 0.45, 0.98);
    s.me[i] = 0;
  }

  // --- Weathered silvering: UV-degraded lignin turns exposed faces grey. Applied
  // per-plank at different strengths and biased to the high, exposed surface.
  if (!isCrate) {
    const silverN = newBuf(size);
    fillLow(silverN, size, 3, (u, v) => {
      const [wu, wv] = noise.warp(u, v, 4, 0.2, 2);
      return noise.fbm01(wu, wv, 5, 4, 0.6);
    });
    const silver = newBuf(size);
    for (let i = 0; i < silver.length; i++) {
      const p = pl[pIdx[i]];
      silver[i] = clamp01((silverN[i] * 0.9 + 0.25) * p.grey * (0.4 + G.ring[i] * 0.8));
    }
    s.tintMask(PAL.woodGrey, silver, 0.62);
    mask(s.ro, 0.95, silver, 0.6);
  }

  // --- Splinters and fuzzed grain on the arrises: lighter, much rougher.
  const arris = edgeWear(s.h, size, Math.max(2, size / 180), 2.0);
  const splint = scratches(size, 52, size * 0.10, rng, {
    angle: Math.PI * 0.5, spread: 0.25, width: size / 900, amp: 1, curveAmt: 0.05,
  });
  const fuzz = newBuf(size);
  for (let i = 0; i < fuzz.length; i++) fuzz[i] = clamp01(Math.max(arris[i] * 1.2, splint[i] * 0.8));
  s.tintMask([0.74, 0.66, 0.52], fuzz, 0.30);
  mask(s.ro, 0.97, fuzz, 0.55);

  // --- Checks read dark and matte.
  s.tintMask([0.14, 0.11, 0.08], checks, 0.72);
  mask(s.ro, 0.96, checks, 0.6);

  // --- End-grain darkening at the top and bottom of every board: end grain
  // wicks water, so it is darker, greyer and rougher.
  const endGrain = newBuf(size);
  fill(endGrain, size, (u, v) => clamp01((1 - smoothstep(0.0, 0.09, v)) + (1 - smoothstep(0.0, 0.09, 1 - v))));
  s.tintMask([0.30, 0.24, 0.18], endGrain, 0.42);
  mask(s.ro, 0.96, endGrain, 0.55);

  // --- Nail / screw fixings near the board ends, each with a rust halo.
  const RUST = makeRamp([[0, PAL.rustDark], [0.5, PAL.rustMid], [1, PAL.rustHot]]);
  const nailRust = newBuf(size);
  for (let p = 0; p < nPlanks; p++) {
    for (const vv of [0.08, 0.5, 0.92]) {
      if (!rng.chance(isCrate ? 0.9 : 0.75)) continue;
      const cx = (p + rng.range(0.25, 0.75)) / nPlanks * size;
      const cy = (vv + rng.gauss(0, 0.012)) * size;
      const R = Math.max(1.5, size / 190);
      stamp(s.h, size, cx, cy, R * 1.6, 0.16, 'add', 1.2);
      stamp(s.h, size, cx, cy, R, 0.30, 'min', 0.9);       // countersunk
      stamp(nailRust, size, cx, cy, R * 3.4, 1, 'max', 2.2);
    }
  }
  s.tintRamp(RUST, nailRust, 0.42);
  mask(s.ro, 0.92, nailRust, 0.4);

  // --- Grime: in the plank gaps, in the crevices, and running downward.
  const grimeF = grunge(size, noise, 6, 5, 0.14);
  const gapDirt = blurred(gap, size, Math.max(2, size / 110), 2);
  s.tintMask([0.11, 0.09, 0.07], gap, 0.85);
  s.tintMask([0.18, 0.15, 0.12], gapDirt, 0.35);
  mask(s.ro, 0.96, gapDirt, 0.4);

  const crev = crevice(s.h, size, Math.max(3, size / 100), 1.9);
  for (let i = 0; i < crev.length; i++) crev[i] = clamp01(crev[i] * (0.5 + grimeF[i]));
  s.tintMask([0.19, 0.16, 0.12], crev, 0.40);

  const wet = drips(size, 30, rng, noise, {
    len: size * 0.28, width: size / 200, amp: 0.8, sources: [0.99, 0.5, 0.1],
  });
  for (let i = 0; i < wet.length; i++) wet[i] = clamp01(wet[i] * (0.4 + grimeF[i] * 1.1));
  s.tintMask([0.22, 0.18, 0.13], wet, 0.36);
  mask(s.ro, 0.70, wet, 0.3);

  // --- Crates get a stencil: two bars and a hazard triangle, sprayed, partly
  // worn off, so the crate reads as a manufactured shipping object.
  if (isCrate) {
    const stencil = newBuf(size);
    const bx0 = size * 0.14, bx1 = size * 0.86;
    rect(stencil, size, bx0, size * 0.30, bx1, size * 0.34, 1, 1.2, 'max');
    rect(stencil, size, bx0, size * 0.66, bx1, size * 0.695, 1, 1.2, 'max');
    // block glyphs: a row of solid rectangles reads as stencilled lettering at
    // distance and as a legible mark up close
    let gx = size * 0.20;
    for (let k = 0; k < 7; k++) {
      const w = size * rng.range(0.028, 0.055);
      const hgt = size * 0.055;
      rect(stencil, size, gx, size * 0.42, gx + w, size * 0.42 + hgt, 1, 1.1, 'max');
      // knock a slot out of the middle so it isn't a plain bar
      rect(stencil, size, gx + w * 0.3, size * 0.42 + hgt * 0.35, gx + w * 0.7, size * 0.42 + hgt * 0.65, 0, 1.0, 'mix');
      gx += w + size * 0.018;
    }
    // triangle outline
    const cx = size * 0.5, cy = size * 0.84, R = size * 0.075;
    for (let e = 0; e < 3; e++) {
      const a0 = -Math.PI / 2 + e * 2.094, a1 = -Math.PI / 2 + (e + 1) * 2.094;
      line(stencil, size, cx + Math.cos(a0) * R, cy + Math.sin(a0) * R,
        cx + Math.cos(a1) * R, cy + Math.sin(a1) * R, Math.max(1.2, size / 240), 1, 'max', 1.4);
    }
    // spray-paint erosion: the stencil is old, so break it up with grunge and
    // remove it entirely where the wood has splintered
    for (let i = 0; i < stencil.length; i++) {
      stencil[i] = clamp01(stencil[i] * (0.35 + grimeF[i] * 1.5) * (1 - fuzz[i] * 0.9) * (1 - gap[i]));
    }
    contrast(stencil, 1.5, 0.35);
    s.tintMask([0.11, 0.10, 0.09], stencil, 0.85);
    mask(s.ro, 0.66, stencil, 0.55);
    // ink sits in the grain, so it raises height a hair
    for (let i = 0; i < s.h.length; i++) s.h[i] += stencil[i] * 0.004;
  }

  s.clampAlbedo(0.04, 0.84);
  return s;
}

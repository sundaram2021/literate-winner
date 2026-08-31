// Glass: filthy intact glazing, and shattered glazing.
//
// Clean glass is almost nothing — a flat normal and roughness 0.03. All of the
// visual interest is the DIRT on it, so that is where the work goes: rain runs,
// dried spot residue, wiped arcs, taped repairs, and a grimy perimeter where the
// putty meets the pane. The roughness map does the heavy lifting; the albedo is
// nearly transparent, so a dirt mask that only touched albedo would vanish.

import {
  Surface, newBuf, fill, blur, blurred, stains, cracks, drips, grunge, scratches,
  radialFractures, voronoiCells,
  clamp01, clamp, lerp, smoothstep, band, contrast, levels, mask, normalise,
  crevice, edgeWear, stamp, rect, line, PAL, makeRamp, mixRGB, fillLow,
} from './synth.js';

// ---------------------------------------------------------------------------
// glass_dirty — intact but neglected
// ---------------------------------------------------------------------------
export function glassDirty(size, rng, noise) {
  const s = new Surface(size);
  const a = s.alpha(1);

  // --- Dirt layers, each with its own character.
  // 1. Broad haze: airborne dust bonded by years of damp. Low contrast.
  const haze = newBuf(size);
  fillLow(haze, size, 3, (u, v) => {
    const [wu, wv] = noise.warp(u, v, 4, 0.22, 2);
    return clamp01(noise.fbm01(wu, wv, 5, 5, 0.6) * 1.15 - 0.12);
  });
  // 2. Rain runs: narrow vertical channels where water has washed the haze off,
  //    leaving a clean streak with a dirty tide-mark at each edge.
  const runs = drips(size, 56, rng, noise, {
    len: size * 0.85, width: size / 260, amp: 1, sources: [0.99, 0.95], wobble: 0.35,
  });
  const runEdge = blurred(runs, size, Math.max(1, size / 260), 1);
  const tide = newBuf(size);
  for (let i = 0; i < tide.length; i++) tide[i] = clamp01((runEdge[i] - runs[i]) * 3.0);
  // 3. Dried rain spots: hard-edged mineral rings, the classic dirty-window read.
  const spots = newBuf(size);
  for (let k = 0, n = 260; k < n; k++) {
    const cx = rng() * size, cy = rng() * size;
    const R = Math.max(1.2, Math.abs(rng.gauss(0, size / 190)) + size / 500);
    stamp(spots, size, cx, cy, R * 1.5, 0.55, 'max', 2.6);   // soft residue
    stamp(spots, size, cx, cy, R, 0.95, 'max', 3.4);          // ring core
    stamp(spots, size, cx, cy, R * 0.55, 0.18, 'mix', 2.0);   // washed centre
  }
  // 4. Wipe arcs: somebody cleaned it once, badly, with a dry rag.
  const wipe = scratches(size, 10, size * 0.6, rng, { width: size / 90, amp: 1, curveAmt: 0.10 });
  blur(wipe, size, Math.max(2, size / 120), 2);
  // 5. Perimeter grime where the pane sits in its rebate.
  const frame = newBuf(size);
  fill(frame, size, (u, v) => {
    const e = Math.min(Math.min(u, 1 - u), Math.min(v, 1 - v));
    return 1 - smoothstep(0.0, 0.055, e);
  });

  const grimeF = grunge(size, noise, 7, 5, 0.12);

  // Composite dirt: additive with the wipe arcs REMOVING dirt.
  const dirt = newBuf(size);
  for (let i = 0; i < dirt.length; i++) {
    let d = haze[i] * 0.55 + spots[i] * 0.62 + tide[i] * 0.55 + frame[i] * 0.85;
    d *= 0.55 + grimeF[i] * 0.9;
    d -= runs[i] * 0.55;          // rain has washed these lines clean
    d -= wipe[i] * 0.35;
    dirt[i] = clamp01(d);
  }

  // --- Height: glass is float glass, so it is nearly flat, but it has a very
  // gentle roll from the manufacturing process, and the dirt itself has physical
  // thickness at this scale.
  const roll = newBuf(size);
  fillLow(roll, size, 4, (u, v) => noise.fbm01(u, v, 3, 3, 0.6));
  for (let i = 0; i < s.h.length; i++) {
    s.h[i] = 0.5 + (roll[i] - 0.5) * 0.010 + dirt[i] * 0.075 + spots[i] * 0.055;
  }

  // --- Colour: float glass has a faint green cast from iron content; the dirt is
  // a warm grey-brown. Albedo stays dark because the surface is transmissive —
  // colour comes mostly from the transmission path, not the diffuse term.
  for (let i = 0; i < s.r.length; i++) {
    const d = dirt[i];
    s.r[i] = lerp(0.055, 0.30, d) * (0.85 + grimeF[i] * 0.3);
    s.g[i] = lerp(0.070, 0.28, d) * (0.85 + grimeF[i] * 0.3);
    s.b[i] = lerp(0.062, 0.24, d) * (0.85 + grimeF[i] * 0.3);
    // THE key channel: clean glass 0.04, filthy glass 0.62. Roughness IS the dirt.
    s.ro[i] = clamp(0.035 + d * 0.60 + spots[i] * 0.12, 0.02, 0.80);
    s.me[i] = 0;
    // Dirt occludes transmission — alpha drives both opacity and, via the
    // material, the transmission mask.
    a[i] = clamp01(0.10 + d * 0.72);
  }
  // A couple of long survivor scratches, brighter and smoother than the dirt.
  const sc = scratches(size, 14, size * 0.4, rng, { width: size / 1200, amp: 1, curveAmt: 0.06 });
  s.tintMask([0.55, 0.56, 0.54], sc, 0.30);
  mask(s.ro, 0.30, sc, 0.5);
  for (let i = 0; i < s.h.length; i++) s.h[i] -= sc[i] * 0.006;

  s.clampAlbedo(0.02, 0.55);
  return s;
}

// ---------------------------------------------------------------------------
// glass_broken — shattered but still in the frame
// ---------------------------------------------------------------------------
export function glassBroken(size, rng, noise) {
  const s = new Surface(size);
  const a = s.alpha(1);

  // Two impact points, each throwing radial spokes and concentric rings, plus a
  // Worley network of secondary fracture so the whole pane is crazed rather than
  // only cracked where it was hit.
  const centres = [[rng.range(0.25, 0.45), rng.range(0.45, 0.7)], [rng.range(0.6, 0.82), rng.range(0.2, 0.45)]];
  const frac = radialFractures(size, rng, centres, {
    spokes: 18, rings: 6, amp: 1, width: Math.max(1, size / 480), reach: 0.95,
  });
  const cells = voronoiCells(size, Math.max(8, Math.round(size / 42)), noise, 1);
  const net = newBuf(size);
  for (let i = 0; i < net.length; i++) net[i] = 1 - smoothstep(0.0, 0.045, cells.edge[i]);
  // The secondary network is strongest near the impacts and fades outward.
  const prox = newBuf(size);
  fill(prox, size, (u, v) => {
    let m = 0;
    for (const c of centres) m = Math.max(m, 1 - smoothstep(0.05, 0.55, Math.hypot(u - c[0], v - c[1])));
    return m;
  });
  const crackAll = newBuf(size);
  for (let i = 0; i < crackAll.length; i++) {
    crackAll[i] = clamp01(Math.max(frac[i], net[i] * (0.25 + prox[i] * 1.1) - 0.1));
  }

  // Height: each shard is a slightly tilted plate — glass shards do not stay
  // coplanar. Tilt is keyed off the cell id so it is per-shard constant, and the
  // cracks themselves are deep V grooves.
  const tilt = newBuf(size);
  fill(tilt, size, (u, v, x, y, i) => {
    const id = cells.id[i];
    return (id - 0.5) * 2;
  });
  const crackWide = blurred(crackAll, size, Math.max(1, size / 400), 1);
  for (let i = 0; i < s.h.length; i++) {
    s.h[i] = 0.55 + tilt[i] * 0.020 * (0.3 + prox[i]) - crackAll[i] * 0.26 - crackWide[i] * 0.06;
  }
  // Missing shards: holes near the impact points where glass has fallen out.
  const holes = newBuf(size);
  for (const c of centres) {
    for (let k = 0; k < 5; k++) {
      const ang = rng() * 6.283, rr = rng.range(0.0, 0.14);
      stamp(holes, size, (c[0] + Math.cos(ang) * rr) * size, (c[1] + Math.sin(ang) * rr) * size,
        rng.range(size * 0.012, size * 0.05), 1, 'max', 1.6);
    }
  }
  // Snap holes to shard boundaries so the openings have straight glassy edges.
  for (let i = 0; i < holes.length; i++) holes[i] = holes[i] > 0.45 && cells.id[i] > 0.35 ? 1 : 0;
  blur(holes, size, 1, 1);
  for (let i = 0; i < holes.length; i++) holes[i] = clamp01((holes[i] - 0.4) * 4);

  // Dirt, as per glass_dirty but lighter — this pane is newly broken.
  const haze = newBuf(size);
  fillLow(haze, size, 3, (u, v) => {
    const [wu, wv] = noise.warp(u, v, 4, 0.2, 2);
    return clamp01(noise.fbm01(wu, wv, 6, 4, 0.6) * 1.1 - 0.2);
  });
  const grimeF = grunge(size, noise, 8, 4, 0.12);
  const frame = newBuf(size);
  fill(frame, size, (u, v) => 1 - smoothstep(0.0, 0.05, Math.min(Math.min(u, 1 - u), Math.min(v, 1 - v))));

  for (let i = 0; i < s.r.length; i++) {
    const d = clamp01(haze[i] * 0.5 + frame[i] * 0.7);
    // Fracture faces scatter light and go bright white — this is what makes
    // broken glass read instantly, and it must be in albedo AND roughness.
    const fr = clamp01(crackWide[i] * 1.4);
    s.r[i] = lerp(lerp(0.055, 0.26, d), 0.74, fr);
    s.g[i] = lerp(lerp(0.072, 0.25, d), 0.78, fr);
    s.b[i] = lerp(lerp(0.064, 0.22, d), 0.76, fr);
    s.ro[i] = clamp(lerp(0.045 + d * 0.45, 0.55, fr), 0.03, 0.85);
    s.me[i] = 0;
    a[i] = clamp01((0.09 + d * 0.5 + fr * 0.85) * (1 - holes[i]));
  }
  // dust on the exposed fracture edges
  s.tintMask(PAL.dust, crackAll, 0.18);

  s.clampAlbedo(0.02, 0.82);
  return s;
}

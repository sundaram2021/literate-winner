// Ground: wind-rippled sand, loose gravel, patched asphalt.
//
// Ground planes are the largest thing in frame and the player stares at them
// while moving, so they need genuine multi-scale height or they turn to mush.
// Each of these three has a real self-shadowing height field, and the roughness
// is driven from the same features so wet/compacted areas darken AND smooth.

import {
  Surface, newBuf, fill, blur, blurred, stains, cracks, drips, grunge, scratches,
  voronoiCells,
  clamp01, clamp, lerp, smoothstep, band, contrast, levels, mask, normalise,
  crevice, edgeWear, dilate, stamp, rect, line, PAL, makeRamp, mixRGB, fillLow,
} from './synth.js';

const SAND_RAMP = makeRamp([
  [0.0, [0.36, 0.29, 0.20]],
  [0.3, PAL.sandLo],
  [0.62, PAL.sandMid],
  [0.86, PAL.sandHi],
  [1.0, [0.90, 0.84, 0.68]],
]);

// ---------------------------------------------------------------------------
// sand_ground
// ---------------------------------------------------------------------------
export function sandGround(size, rng, noise) {
  const s = new Surface(size);

  // LARGE: dune form. MEDIUM: wind ripples, whose direction bends with the dune
  // slope (parallel ripples across a whole texture look stamped).
  const dune = newBuf(size);
  fillLow(dune, size, 4, (u, v) => {
    const [wu, wv] = noise.warp(u, v, 3, 0.25, 2);
    return noise.fbm01(wu, wv, 3, 4, 0.6);
  });
  // Wind ripples. The wave vector must be INTEGER in both axes or the ripple
  // field will not tile; the meander that stops them looking stamped comes from
  // a low-frequency PHASE perturbation rather than from rotating the direction.
  const RK_U = 38, RK_V = 21;
  const ripple = newBuf(size);
  fill(ripple, size, (u, v, x, y, i) => {
    const p = u * RK_U + v * RK_V
      + noise.fbm(u, v, 4, 3) * 4.5
      + noise.fbm(u, v, 24, 3) * 0.8;
    const fr = p - Math.floor(p);
    // asymmetric profile: gentle windward slope, sharp lee face
    const prof = fr < 0.68 ? smoothstep(0, 0.68, fr) : 1 - smoothstep(0.68, 1, fr);
    return prof * (0.55 + dune[i] * 0.7);
  });
  // FINE: individual grains, and a sparse scatter of small stones / shell debris.
  const grain = newBuf(size);
  fill(grain, size, (u, v) => noise.fbm01(u, v, Math.max(96, size >> 2), 3, 0.6));
  const pebFreq = Math.max(14, Math.round(size / 24));
  const peb = newBuf(size), pebId = newBuf(size);
  {
    const inv = 1 / size;
    for (let y = 0, i = 0; y < size; y++) {
      for (let x = 0; x < size; x++, i++) {
        const w = noise.worley(x * inv, y * inv, pebFreq, 1);
        const present = w.id > 0.72 ? 1 : 0;   // only a quarter of cells hold a stone
        peb[i] = present * (1 - smoothstep(0.05, 0.30, w.f1));
        pebId[i] = w.id;
      }
    }
  }

  for (let i = 0; i < s.h.length; i++) {
    s.h[i] = 0.50
      + (dune[i] - 0.5) * 0.30
      + ripple[i] * 0.075
      + (grain[i] - 0.5) * 0.022
      + peb[i] * 0.045;
  }

  // Footprints and tyre ruts: compressed depressions with a displaced rim. Sand
  // records history better than any other surface, so this is worth the cost.
  for (let k = 0, n = 20; k < n; k++) {
    const cx = rng() * size, cy = rng() * size;
    const R = rng.range(size / 40, size / 18);
    const ang = rng() * 6.283;
    // heel-to-toe pair
    for (const off of [-R * 0.55, R * 0.55]) {
      const px = cx + Math.cos(ang) * off, py = cy + Math.sin(ang) * off;
      stamp(s.h, size, px, py, R * 1.35, 0.10, 'add', 1.2);      // displaced rim
      stamp(s.h, size, px, py, R * 0.85, -0.085, 'add', 0.9);    // depression
    }
  }
  blur(s.h, size, Math.max(1, size / 700), 1);

  // Colour: the ramp keyed off dune height + grain, so ripple crests catch the
  // pale bleached tone and troughs stay in shadowed damp ochre.
  const damp = newBuf(size);
  fillLow(damp, size, 3, (u, v) => {
    const [wu, wv] = noise.warp(u, v, 5, 0.3, 2);
    return clamp01((noise.fbm01(wu, wv, 4, 4, 0.62) - 0.48) * 2.4);
  });
  const cA = [0, 0, 0];
  for (let i = 0; i < s.r.length; i++) {
    const t = clamp01(0.30 + dune[i] * 0.34 + ripple[i] * 0.28 + (grain[i] - 0.5) * 0.30);
    SAND_RAMP(cA, t);
    s.r[i] = cA[0]; s.g[i] = cA[1]; s.b[i] = cA[2];
    // Dry loose sand is very rough; damp sand is darker AND smoother.
    s.ro[i] = clamp(0.90 - damp[i] * 0.30 + (grain[i] - 0.5) * 0.08, 0.45, 0.99);
  }
  s.tintMask([0.34, 0.27, 0.18], damp, 0.42);

  // Stones: greyer, harder, smoother than the sand around them.
  const cB = [0, 0, 0];
  for (let i = 0; i < s.r.length; i++) {
    const p = peb[i];
    if (p < 0.01) continue;
    const g = 0.34 + pebId[i] * 0.34;
    s.r[i] = lerp(s.r[i], g * 1.05, p * 0.9);
    s.g[i] = lerp(s.g[i], g * 1.0, p * 0.9);
    s.b[i] = lerp(s.b[i], g * 0.92, p * 0.9);
    s.ro[i] = lerp(s.ro[i], 0.68, p * 0.8);
  }

  // AO in the ripple troughs and around every stone does most of the work of
  // making the surface feel like it has depth at grazing angles.
  const crev = crevice(s.h, size, Math.max(3, size / 90), 1.8);
  s.tintMask([0.30, 0.24, 0.16], crev, 0.28);

  s.clampAlbedo(0.06, 0.88);
  return s;
}

// ---------------------------------------------------------------------------
// gravel — Worley pebbles with enough height to self-shadow
// ---------------------------------------------------------------------------
export function gravel(size, rng, noise) {
  const s = new Surface(size);

  // Two pebble scales: coarse aggregate sitting on a bed of fines. The height
  // amplitude here is deliberately large — gravel needs to self-occlude, and
  // that is what the AO map and a strong normal give you.
  const f1 = Math.max(10, Math.round(size / 30));
  const f2 = Math.max(20, Math.round(size / 13));
  const big = newBuf(size), bigId = newBuf(size);
  const small = newBuf(size), smallId = newBuf(size);
  const fines = newBuf(size);
  {
    const inv = 1 / size;
    for (let y = 0, i = 0; y < size; y++) {
      const v = y * inv;
      for (let x = 0; x < size; x++, i++) {
        const u = x * inv;
        // warp the lookup so pebbles are irregular polyhedra, not circles
        const [wu, wv] = noise.warp(u, v, 20, 0.012, 2);
        const wA = noise.worley(wu, wv, f1, 1);
        const wB = noise.worley(wu + 0.37, wv + 0.11, f2, 1);
        // dome each cell: 1 at the centre, 0 at the boundary
        big[i] = clamp01(1 - wA.f1 / 0.52);
        bigId[i] = wA.id;
        small[i] = clamp01(1 - wB.f1 / 0.5);
        smallId[i] = wB.id;
        fines[i] = noise.fbm01(u, v, Math.max(80, size >> 2), 3, 0.6);
      }
    }
  }
  // Only ~65% of the big cells actually hold a stone, so the bed shows through.
  for (let i = 0; i < big.length; i++) if (bigId[i] < 0.34) big[i] *= 0.15;
  for (let i = 0; i < small.length; i++) if (smallId[i] < 0.25) small[i] *= 0.2;

  for (let i = 0; i < s.h.length; i++) {
    const dB = Math.sqrt(clamp01(big[i]));      // sqrt -> flatter top, steeper flank
    const dS = Math.sqrt(clamp01(small[i]));
    s.h[i] = 0.30
      + dB * 0.44
      + dS * 0.20 * (1 - dB * 0.6)
      + (fines[i] - 0.5) * 0.05;
  }

  // Colour: mixed-source aggregate — grey granite, warm limestone, a few dark
  // basalt stones — each stone one flat-ish tone with its own value and
  // roughness, plus a paler dusty crown.
  const cA = [0, 0, 0];
  const STONE = makeRamp([
    [0.0, [0.20, 0.19, 0.18]],
    [0.28, [0.38, 0.37, 0.35]],
    [0.55, [0.55, 0.52, 0.47]],
    [0.78, [0.63, 0.56, 0.44]],
    [1.0, [0.72, 0.68, 0.60]],
  ]);
  for (let i = 0; i < s.r.length; i++) {
    const dB = clamp01(big[i]), dS = clamp01(small[i]);
    // whichever stone owns this texel decides the colour
    const useBig = dB >= dS * 0.9;
    const id = useBig ? bigId[i] : smallId[i];
    const cover = Math.max(dB, dS);
    STONE(cA, clamp01(id * 0.95 + (fines[i] - 0.5) * 0.14));
    // bed of fines between the stones: darker, warmer, dusty
    const bedR = 0.30 + fines[i] * 0.16, bedG = 0.27 + fines[i] * 0.15, bedB = 0.23 + fines[i] * 0.12;
    const t = smoothstep(0.05, 0.4, cover);
    s.r[i] = lerp(bedR, cA[0], t);
    s.g[i] = lerp(bedG, cA[1], t);
    s.b[i] = lerp(bedB, cA[2], t);
    // Stones are smoother than the fines; darker stones are denser and smoother.
    s.ro[i] = clamp(lerp(0.95, 0.62 + (1 - id) * 0.12, t) + (fines[i] - 0.5) * 0.08, 0.45, 0.99);
  }

  // Dust settling on the upward crowns, and dark occlusion between stones. The
  // dust is a warm ochre — this is the ground of a dry, hot place.
  const crown = newBuf(size);
  const hb = blurred(s.h, size, Math.max(2, size / 40), 2);
  for (let i = 0; i < crown.length; i++) crown[i] = clamp01((s.h[i] - hb[i]) * 3.5);
  s.tintMask(PAL.dust, crown, 0.24);
  mask(s.ro, 0.97, crown, 0.35);

  const crev = crevice(s.h, size, Math.max(4, size / 40), 2.2);
  s.tintMask([0.13, 0.12, 0.10], crev, 0.55);
  mask(s.ro, 0.97, crev, 0.5);

  // A little damp in the deepest gaps.
  const damp = newBuf(size);
  fill(damp, size, (u, v, x, y, i) => clamp01((noise.fbm01(u, v, 4, 4, 0.6) - 0.5) * 2.4) * crev[i]);
  s.tintMask([0.16, 0.15, 0.13], damp, 0.4);
  mask(s.ro, 0.5, damp, 0.5);

  s.clampAlbedo(0.045, 0.84);
  return s;
}

// ---------------------------------------------------------------------------
// asphalt — fine aggregate, tar patches, tyre polish, dead paint lines
// ---------------------------------------------------------------------------
export function asphalt(size, rng, noise) {
  const s = new Surface(size);

  // Base: a dense bed of small chippings in bitumen. The chippings are exposed
  // where the binder has worn away and buried where it has bled to the surface.
  const chipFreq = Math.max(30, Math.round(size / 9));
  const chip = newBuf(size), chipId = newBuf(size), fines = newBuf(size);
  {
    const inv = 1 / size;
    for (let y = 0, i = 0; y < size; y++) {
      const v = y * inv;
      for (let x = 0; x < size; x++, i++) {
        const u = x * inv;
        const w = noise.worley(u, v, chipFreq, 1);
        chip[i] = clamp01(1 - w.f1 / 0.46);
        chipId[i] = w.id;
        fines[i] = noise.fbm01(u, v, Math.max(70, size >> 3), 3, 0.6);
      }
    }
  }
  // Binder coverage: where the tar is thick, the chippings are drowned.
  const binder = newBuf(size);
  fillLow(binder, size, 3, (u, v) => {
    const [wu, wv] = noise.warp(u, v, 4, 0.24, 2);
    return noise.fbm01(wu, wv, 5, 4, 0.6);
  });

  for (let i = 0; i < s.h.length; i++) {
    const exposed = clamp01(1 - binder[i] * 1.25);
    s.h[i] = 0.62 + Math.sqrt(clamp01(chip[i])) * 0.075 * exposed + (fines[i] - 0.5) * 0.020;
  }

  // Ravelling: patches where the surface has come apart entirely, chippings
  // pulled out leaving open pockets.
  const ravel = stains(size, 9, rng, noise, { rMin: size * 0.02, rMax: size * 0.085, amp: 1, warpFreq: 16, warpAmt: 0.7 });
  contrast(ravel, 2.4, 0.5);
  for (let i = 0; i < s.h.length; i++) s.h[i] -= ravel[i] * (0.05 + chip[i] * 0.09);

  // Alligator cracking + a tar-sealed crack that was repaired: a raised, glossy,
  // black snake of sealant crossing the surface. Very recognisable, very cheap.
  const alli = cracks(size, 9, rng, { len: size * 0.6, width: size / 700, amp: 1, wander: 0.42, branch: 0.55, depth: 3 });
  for (let i = 0; i < s.h.length; i++) s.h[i] -= alli[i] * 0.055;
  const seal = newBuf(size);
  {
    let x = rng() * size, y = 0, dir = Math.PI * 0.5 + rng.gauss(0, 0.3);
    for (let k = 0; k < 60; k++) {
      const nx = x + Math.cos(dir) * size / 55, ny = y + Math.sin(dir) * size / 55;
      line(seal, size, x, y, nx, ny, size / 90, 1, 'max', 1.3);
      x = nx; y = ny; dir += rng.gauss(0, 0.16);
      if (y > size * 1.05) break;
    }
  }
  blur(seal, size, Math.max(1, size / 300), 1);
  for (let i = 0; i < s.h.length; i++) s.h[i] += seal[i] * 0.035;

  // A cut-and-patch repair rectangle — a different, newer mix.
  const patch = newBuf(size);
  const px0 = size * rng.range(0.05, 0.4), py0 = size * rng.range(0.1, 0.5);
  rect(patch, size, px0, py0, px0 + size * rng.range(0.28, 0.45), py0 + size * rng.range(0.2, 0.35), 1, Math.max(1, size / 300), 'max');
  const patchEdge = newBuf(size);
  {
    const pb = blurred(patch, size, Math.max(2, size / 160), 2);
    for (let i = 0; i < patchEdge.length; i++) patchEdge[i] = clamp01(Math.abs(pb[i] - patch[i]) * 3.4);
  }
  for (let i = 0; i < s.h.length; i++) s.h[i] += patch[i] * 0.012 - patchEdge[i] * 0.035;

  // Colour: near-black bitumen with grey/warm chippings poking through. Fresh
  // asphalt is dark and matte; aged asphalt greys out and polishes.
  const age = newBuf(size);
  fillLow(age, size, 4, (u, v) => {
    const [wu, wv] = noise.warp(u, v, 3, 0.28, 2);
    return noise.fbm01(wu, wv, 3, 4, 0.62);
  });
  const cA = [0, 0, 0];
  for (let i = 0; i < s.r.length; i++) {
    const exposed = clamp01(chip[i] * (1 - binder[i] * 1.1) * 1.6);
    mixRGB(cA, PAL.asphaltLo, PAL.asphaltHi, clamp01(age[i] * 1.1 - 0.08));
    const stone = 0.30 + chipId[i] * 0.34;
    s.r[i] = lerp(cA[0], stone * 1.03, exposed * 0.72) * (0.9 + fines[i] * 0.2);
    s.g[i] = lerp(cA[1], stone * 1.0, exposed * 0.72) * (0.9 + fines[i] * 0.2);
    s.b[i] = lerp(cA[2], stone * 0.94, exposed * 0.72) * (0.9 + fines[i] * 0.2);
    s.ro[i] = clamp(0.80 + exposed * 0.14 - age[i] * 0.10, 0.40, 0.98);
    s.me[i] = 0;
  }
  // patch is younger: darker, blacker, less grey
  s.tintMask([0.11, 0.11, 0.115], patch, 0.42);
  mask(s.ro, 0.74, patch, 0.4);
  s.tintMask([0.08, 0.08, 0.085], patchEdge, 0.6);
  // sealant snake: blackest, glossiest thing on the surface
  s.tintMask([0.055, 0.055, 0.06], seal, 0.9);
  mask(s.ro, 0.32, seal, 0.85);
  // ravelled pockets are darker and rougher
  s.tintMask([0.12, 0.115, 0.11], ravel, 0.35);
  mask(s.ro, 0.97, ravel, 0.5);
  // cracks
  s.tintMask([0.07, 0.07, 0.07], alli, 0.6);

  // Tyre polish: two burnished wheel paths, darker and markedly smoother. The
  // strongest single cue that this is a road and not grey noise.
  const polish = newBuf(size);
  fillLow(polish, size, 3, (u, v) => {
    const w1 = 1 - smoothstep(0.0, 0.13, Math.abs(u - 0.27));
    const w2 = 1 - smoothstep(0.0, 0.13, Math.abs(u - 0.74));
    const wob = noise.fbm01(u, v, 5, 3, 0.6);
    return clamp01(Math.max(w1, w2) * (0.55 + wob * 0.8));
  });
  s.tintMask([0.13, 0.13, 0.135], polish, 0.30);
  mask(s.ro, 0.36, polish, 0.62);

  // Faded paint line remnants: a white edge line, mostly abraded away, and it
  // must be worn HARDEST inside the wheel paths.
  const paint = newBuf(size);
  rect(paint, size, size * 0.455, -2, size * 0.505, size + 2, 1, Math.max(1, size / 400), 'max');
  // dashed
  for (let y = 0; y < size; y++) {
    const on = ((y / size) * 6) % 1 < 0.55 ? 1 : 0;
    if (on) continue;
    for (let x = 0; x < size; x++) paint[y * size + x] = 0;
  }
  const wearN = newBuf(size);
  fill(wearN, size, (u, v) => noise.fbm01(u, v, 36, 4, 0.6));
  for (let i = 0; i < paint.length; i++) {
    paint[i] = clamp01(paint[i] * (wearN[i] * 1.8 - 0.35) * (1 - polish[i] * 0.55) * (1 - ravel[i]));
  }
  s.tintMask([0.72, 0.70, 0.64], paint, 0.82);
  mask(s.ro, 0.66, paint, 0.6);
  for (let i = 0; i < s.h.length; i++) s.h[i] += paint[i] * 0.010;

  // Dust and grit collecting in the crevices and at the kerb line.
  const grimeF = grunge(size, noise, 6, 5, 0.14);
  const crev = crevice(s.h, size, Math.max(3, size / 80), 2.0);
  for (let i = 0; i < crev.length; i++) crev[i] = clamp01(crev[i] * (0.5 + grimeF[i]));
  s.tintMask(PAL.dust, crev, 0.26);
  mask(s.ro, 0.97, crev, 0.45);

  // Oil drips down the centre of the lane: darkest, glossiest, correlated.
  const oil = stains(size, 6, rng, noise, { rMin: size * 0.015, rMax: size * 0.06, amp: 1, warpAmt: 0.8 });
  s.tintMask([0.055, 0.055, 0.058], oil, 0.55);
  mask(s.ro, 0.22, oil, 0.7);

  s.clampAlbedo(0.035, 0.80);
  return s;
}

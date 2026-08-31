// Metal family: painted steel, heavy rust, brushed steel, expanded-metal grate.
//
// The key idea across all of these is that metalness is a PER-PIXEL MAP, not a
// material constant. Industrial paint is a dielectric; where it has chipped off,
// the exposed steel is a conductor. Painting that boundary into the metalness
// channel — in exact registration with the albedo and roughness — is what makes
// chipped paint read as chipped paint rather than as a texture of chipped paint.

import {
  Surface, newBuf, fill, blur, blurred, stains, cracks, drips, grunge, scratches,
  clamp01, clamp, lerp, smoothstep, band, contrast, levels, mask, maskArr, normalise,
  crevice, edgeWear, dilate, stamp, rect, line, PAL, makeRamp, mixRGB, fillLow,
} from './synth.js';

const RUST = makeRamp([
  [0.00, PAL.rustDark],
  [0.28, [0.30, 0.15, 0.10]],
  [0.52, PAL.rustMid],
  [0.74, PAL.rustHot],
  [0.90, [0.72, 0.48, 0.26]],
  [1.00, PAL.rustPale],
]);

/** Shared multi-scale rust field. Ridged noise gives the flaky, crusty look. */
function rustField(size, rng, noise, coverage = 0.5) {
  const f = newBuf(size);
  fillLow(f, size, 2, (u, v) => {
    const [wu, wv] = noise.warp(u, v, 5, 0.22, 2);
    const big = noise.fbm01(wu, wv, 4, 4, 0.6);           // where rust has taken hold
    const mid = noise.ridged(wu, wv, 12, 4, 0.55);          // crusty scale
    const fine = noise.ridged(u, v, 44, 3, 0.5);            // pitting texture
    return clamp01((big * 0.62 + mid * 0.42 + fine * 0.18 - 0.42) * 2.0 + (coverage - 0.5) * 1.5);
  });
  return f;
}

// ---------------------------------------------------------------------------
// metal_painted — industrial paint over steel plate
// ---------------------------------------------------------------------------
export function metalPainted(size, rng, noise, paint = PAL.paintTeal) {
  const s = new Surface(size);

  // --- Substrate: rolled steel plate. Panel lines, a weld seam, bolt heads and
  // gentle oil-canning (the shallow dishing of a large thin panel).
  const oilCan = newBuf(size);
  fillLow(oilCan, size, 4, (u, v) => noise.fbm01(u, v, 3, 3, 0.6));
  for (let i = 0; i < s.h.length; i++) s.h[i] = 0.66 + (oilCan[i] - 0.5) * 0.055;

  const pw = Math.max(1, size / 300);
  // one horizontal and one vertical panel joint, offset from centre
  rect(s.h, size, -2, size * 0.62 - pw, size + 2, size * 0.62 + pw, 0.40, 1.2, 'min');
  rect(s.h, size, size * 0.28 - pw, -2, size * 0.28 + pw, size + 2, 0.42, 1.2, 'min');
  // weld bead running along the horizontal joint — beaded, not smooth
  for (let x = 0; x < size; x += Math.max(1, size / 220)) {
    const y = size * 0.62 + Math.sin(x * 0.09) * pw * 0.7;
    stamp(s.h, size, x, y, pw * 2.3, 0.80 + Math.sin(x * 0.55) * 0.05, 'max', 1.4);
  }
  // bolts / rivets on a jittered grid
  const bolts = [];
  for (let gy = 0; gy < 4; gy++) {
    for (let gx = 0; gx < 4; gx++) {
      if (!rng.chance(0.62)) continue;
      const cx = (gx + 0.5) / 4 * size + rng.gauss(0, size * 0.012);
      const cy = (gy + 0.5) / 4 * size + rng.gauss(0, size * 0.012);
      const R = size / 46;
      stamp(s.h, size, cx, cy, R * 1.35, 0.72, 'max', 1.0);   // washer
      stamp(s.h, size, cx, cy, R, 0.86, 'max', 0.7);           // head
      stamp(s.h, size, cx, cy, R * 0.34, 0.78, 'min', 0.8);    // hex dish
      bolts.push([cx, cy, R]);
    }
  }

  // --- Orange peel: the subtle dimpled texture of sprayed industrial paint.
  // Very low amplitude, high frequency — invisible as a pattern, essential to
  // stop the panel looking like a mirror-flat CG plane.
  const peel = newBuf(size);
  fill(peel, size, (u, v) => noise.fbm01(u, v, Math.max(56, size >> 3), 3, 0.5));
  for (let i = 0; i < s.h.length; i++) s.h[i] += (peel[i] - 0.5) * 0.012;

  // --- Chipping. Concentrated on convex edges (bolt heads, weld bead, panel
  // arrises) via edgeWear, plus scattered impact chips and scrape lines.
  const wear = edgeWear(s.h, size, Math.max(2, size / 190), 2.2);
  const chipBlobs = stains(size, 34, rng, noise, { rMin: size * 0.004, rMax: size * 0.022, amp: 1, warpFreq: 26, warpAmt: 0.7 });
  contrast(chipBlobs, 2.8, 0.5);
  const scrape = scratches(size, 40, size * 0.16, rng, { width: size / 700, amp: 1, curveAmt: 0.22 });
  const grimeF = grunge(size, noise, 6, 5, 0.14);

  const chip = newBuf(size);
  for (let i = 0; i < chip.length; i++) {
    chip[i] = clamp01(Math.max(
      wear[i] * (0.55 + grimeF[i] * 0.9) * 1.35,
      chipBlobs[i] * 0.95,
      scrape[i] * 0.75,
    ));
  }
  contrast(chip, 1.7, 0.42);
  // A halo just outside each chip where the paint is lifting but not yet gone.
  const chipHalo = blurred(chip, size, Math.max(1, size / 190), 2);
  const lifting = newBuf(size);
  for (let i = 0; i < lifting.length; i++) lifting[i] = clamp01((chipHalo[i] - chip[i]) * 2.6);

  // Paint film has thickness: where it's gone, the surface steps down slightly.
  for (let i = 0; i < s.h.length; i++) s.h[i] -= chip[i] * 0.026;

  // --- Base paint colour: sprayed, faded unevenly, with a slight sheen. Paint
  // over steel is a dielectric — metalness 0, roughness in the 0.35–0.6 band.
  const fade = newBuf(size);
  fillLow(fade, size, 4, (u, v) => {
    const [wu, wv] = noise.warp(u, v, 3, 0.25, 2);
    return noise.fbm01(wu, wv, 4, 4, 0.6);
  });
  const cA = [0, 0, 0];
  const paintPale = [
    clamp01(paint[0] * 0.55 + 0.42), clamp01(paint[1] * 0.55 + 0.42), clamp01(paint[2] * 0.55 + 0.40),
  ];
  for (let i = 0; i < s.r.length; i++) {
    mixRGB(cA, paint, paintPale, fade[i] * 0.75);
    const g = 0.94 + peel[i] * 0.13;
    s.r[i] = cA[0] * g; s.g[i] = cA[1] * g; s.b[i] = cA[2] * g;
    // chalked (faded) paint is rougher — correlated, not random
    s.ro[i] = clamp(0.40 + fade[i] * 0.26 + (peel[i] - 0.5) * 0.10, 0.28, 0.80);
    s.me[i] = 0.0;
  }
  // primer coat: a red-oxide layer peeks out at the edge of each chip
  s.tintMask([0.42, 0.22, 0.14], lifting, 0.55);
  mask(s.ro, 0.72, lifting, 0.6);

  // --- Exposed steel inside the chips: METAL, bright, moderately rough.
  s.tintMask([0.52, 0.53, 0.55], chip, 0.9);
  mask(s.ro, 0.44, chip, 0.85);
  mask(s.me, 1.0, chip, 0.95);

  // --- Rust creeping out of every chip. Rust is an oxide — dielectric again —
  // so it must pull metalness back DOWN, which is the detail people miss.
  const rustSeed = rustField(size, rng, noise, 0.42);
  const rust = newBuf(size);
  for (let i = 0; i < rust.length; i++) {
    rust[i] = clamp01(chipHalo[i] * 1.9 * rustSeed[i] * 1.5 + chip[i] * rustSeed[i] * 0.8);
  }
  contrast(rust, 1.6, 0.35);
  s.tintRamp(RUST, rust, 0.92, rustSeed);
  mask(s.ro, 0.93, rust, 0.85);
  mask(s.me, 0.06, rust, 0.85);
  for (let i = 0; i < s.h.length; i++) s.h[i] += rust[i] * (rustSeed[i] - 0.4) * 0.05;

  // --- Rust weeping downward from the chips and bolt heads — gravity again.
  const bleedSrc = bolts.map((b) => b[1] / size);
  bleedSrc.push(0.62, 0.63);
  const bleed = drips(size, 26, rng, noise, {
    len: size * 0.24, width: size / 200, amp: 0.9, sources: bleedSrc,
  });
  for (let i = 0; i < bleed.length; i++) bleed[i] = clamp01(bleed[i] * (0.4 + rustSeed[i] * 1.1));
  s.tintRamp(RUST, bleed, 0.55, rustSeed);
  mask(s.ro, 0.88, bleed, 0.55);
  mask(s.me, 0.05, bleed, 0.5);

  // --- Grime settling in the panel joints and around the bolts.
  const crev = crevice(s.h, size, Math.max(3, size / 110), 2.0);
  for (let i = 0; i < crev.length; i++) crev[i] = clamp01(crev[i] * (0.5 + grimeF[i]));
  s.tintMask([0.16, 0.15, 0.13], crev, 0.45);
  mask(s.ro, 0.92, crev, 0.5);
  // dust on the upward faces of the weld bead / bolts
  s.tintMask(PAL.dust, wear, 0.10);

  s.clampAlbedo(0.04, 0.85);
  return s;
}

// ---------------------------------------------------------------------------
// metal_rusted — a surface that is now mostly oxide
// ---------------------------------------------------------------------------
export function metalRusted(size, rng, noise) {
  const s = new Surface(size);

  // Multi-scale rust. Three ridged octaves at very different frequencies: the
  // large one decides where rust is deep, the middle one is the flaking scale,
  // the fine one is pitting.
  const deep = newBuf(size), scale = newBuf(size), pit = newBuf(size);
  fillLow(deep, size, 4, (u, v) => {
    const [wu, wv] = noise.warp(u, v, 4, 0.26, 2);
    return noise.fbm01(wu, wv, 3, 4, 0.62);
  });
  fillLow(scale, size, 2, (u, v) => {
    const [wu, wv] = noise.warp(u, v, 8, 0.10, 2);
    return noise.ridged(wu, wv, 14, 5, 0.52);
  });
  fill(pit, size, (u, v) => noise.ridged(u, v, Math.max(40, size >> 4), 4, 0.5));

  // Flake plates: worley cells whose edges have lifted. Rust does not dissolve,
  // it delaminates in plates, and this is the shape that reads as "rusted
  // through" rather than "brown noise".
  const flakeFreq = Math.max(10, Math.round(size / 40));
  const flake = newBuf(size), flakeId = newBuf(size);
  {
    const inv = 1 / size;
    for (let y = 0, i = 0; y < size; y++) {
      const v = y * inv;
      for (let x = 0; x < size; x++, i++) {
        const w = noise.worley(x * inv, v, flakeFreq, 0.95);
        flake[i] = smoothstep(0.0, 0.16, w.f2 - w.f1);  // 0 at plate boundary
        flakeId[i] = w.id;
      }
    }
  }

  // Height: base plate, minus deep corrosion craters, plus lifted flake plates.
  for (let i = 0; i < s.h.length; i++) {
    const d = deep[i];
    const lift = flake[i] * (0.35 + flakeId[i] * 0.65) * smoothstep(0.35, 0.8, d);
    s.h[i] = 0.62
      - smoothstep(0.55, 1.0, d) * 0.16                 // eaten away
      + lift * 0.075                                     // plate stands proud
      + (scale[i] - 0.5) * 0.06
      - pit[i] * pit[i] * 0.05
      + (1 - flake[i]) * -0.035;                         // dark gap between plates
  }
  // A few holes rusted right through.
  for (let k = 0, n = 3; k < n; k++) {
    const cx = rng() * size, cy = rng() * size, R = rng.range(size / 90, size / 40);
    stamp(s.h, size, cx, cy, R, 0.18, 'min', 0.7);
  }

  // Colour: a full oxide ramp keyed off a combination that varies smoothly
  // across the surface, so you get pale bloom on the high plates, hot orange on
  // freshly exposed metal, near-black in the deep craters.
  const t = newBuf(size);
  for (let i = 0; i < t.length; i++) {
    t[i] = clamp01(0.18 + scale[i] * 0.5 + flakeId[i] * 0.34 + (1 - deep[i]) * 0.30 - pit[i] * 0.22);
  }
  const cA = [0, 0, 0];
  for (let i = 0; i < s.r.length; i++) {
    RUST(cA, t[i]);
    const g = 0.90 + scale[i] * 0.2;
    s.r[i] = cA[0] * g; s.g[i] = cA[1] * g; s.b[i] = cA[2] * g;
    // Oxide is dielectric and very rough; the deep pale bloom is roughest.
    s.ro[i] = clamp(0.78 + (1 - t[i]) * 0.10 + pit[i] * 0.10, 0.62, 0.99);
    s.me[i] = 0.04;
  }

  // Surviving bare steel on the high points — metal, much smoother, cool grey.
  const highs = edgeWear(s.h, size, Math.max(2, size / 200), 2.0);
  const bare = newBuf(size);
  for (let i = 0; i < bare.length; i++) bare[i] = clamp01(highs[i] * (1 - smoothstep(0.3, 0.7, deep[i])) * 1.4 - 0.12);
  s.tintMask([0.46, 0.47, 0.49], bare, 0.75);
  mask(s.ro, 0.40, bare, 0.7);
  mask(s.me, 0.95, bare, 0.8);

  // Rust runs and streaking, downward.
  const bleed = drips(size, 44, rng, noise, { len: size * 0.3, width: size / 170, amp: 0.9 });
  s.tintRamp(RUST, bleed, 0.4, t);
  mask(s.ro, 0.92, bleed, 0.4);

  // Dark grime in the plate gaps.
  const crev = crevice(s.h, size, Math.max(3, size / 90), 2.1);
  s.tintMask([0.10, 0.075, 0.06], crev, 0.55);

  s.clampAlbedo(0.035, 0.80);
  return s;
}

// ---------------------------------------------------------------------------
// metal_brushed — directional finish
// ---------------------------------------------------------------------------
export function metalBrushed(size, rng, noise) {
  const s = new Surface(size);

  // Anisotropy is faked by stretching the noise domain hard on one axis: 40:1.
  // Three frequency bands so the finish has coarse grind lines, the main brush
  // texture, and a sub-texel shimmer.
  // 40:1 stretch expressed as ANISOTROPIC FREQUENCIES, not as a scaled input
  // coordinate: fbm(u*0.028, v, 8) does not tile, fbmA(u, v, 1, 8) does.
  const fB = Math.max(48, size >> 3), fC = Math.max(128, size >> 1);
  const streak = newBuf(size);
  fill(streak, size, (u, v) => {
    const a = noise.fbmA01(u, v, 1, 8, 3, 0.6);
    const b = noise.fbmA01(u, v, Math.max(1, Math.round(fB * 0.05)), fB, 3, 0.55);
    const c = noise.fbmA01(u, v, Math.max(1, Math.round(fC * 0.09)), fC, 2, 0.5);
    return clamp01(a * 0.35 + b * 0.42 + c * 0.23);
  });
  // Deeper, sparser grind scores in the same direction.
  const scores = scratches(size, 150, size * 0.9, rng, {
    angle: Math.PI * 0.5, spread: 0.10, width: size / 1100, amp: 1, curveAmt: 0.012, taper: false,
  });

  for (let i = 0; i < s.h.length; i++) {
    s.h[i] = 0.70 + (streak[i] - 0.5) * 0.030 - scores[i] * 0.018;
  }
  // Rolled-plate waviness so it isn't a perfect plane.
  const wav = newBuf(size);
  fillLow(wav, size, 4, (u, v) => noise.fbm01(u, v, 3, 3, 0.6));
  for (let i = 0; i < s.h.length; i++) s.h[i] += (wav[i] - 0.5) * 0.04;

  for (let i = 0; i < s.r.length; i++) {
    const k = 0.60 + streak[i] * 0.34;
    s.r[i] = PAL.steel[0] * k;
    s.g[i] = PAL.steel[1] * k;
    s.b[i] = PAL.steel[2] * k * 1.01;
    // Roughness follows the SAME streak field — that correlation is what sells
    // brushed metal, because the visible "grain" is a roughness grain.
    s.ro[i] = clamp(0.26 + (1 - streak[i]) * 0.30 + scores[i] * 0.22, 0.13, 0.68);
    s.me[i] = 1.0;
  }

  // Fingerprints / handling smudges: darker, slightly rougher, dielectric-ish.
  const smudge = stains(size, 9, rng, noise, { rMin: size * 0.02, rMax: size * 0.09, amp: 1, warpAmt: 0.7 });
  const grimeF = grunge(size, noise, 8, 4, 0.12);
  for (let i = 0; i < smudge.length; i++) smudge[i] = clamp01(smudge[i] * (0.3 + grimeF[i] * 1.3));
  s.tintMask([0.30, 0.30, 0.29], smudge, 0.35);
  mask(s.ro, 0.62, smudge, 0.5);
  mask(s.me, 0.55, smudge, 0.4);

  // A little rust in the low spots along the grain.
  const rustSeed = rustField(size, rng, noise, 0.16);
  const rust = newBuf(size);
  for (let i = 0; i < rust.length; i++) rust[i] = clamp01(rustSeed[i] * (1 - streak[i]) * 1.6 - 0.18);
  s.tintRamp(RUST, rust, 0.7, rustSeed);
  mask(s.ro, 0.9, rust, 0.75);
  mask(s.me, 0.08, rust, 0.8);

  s.clampAlbedo(0.05, 0.82);
  return s;
}

// ---------------------------------------------------------------------------
// steel_grate — expanded metal / bar grating with a real alpha cutout
// ---------------------------------------------------------------------------
export function steelGrate(size, rng, noise) {
  const s = new Surface(size);
  const a = s.alpha(0);

  // Bearing bars (thick, along v) crossed by twisted cross-rods (thin, along u).
  // Openings are rectangular with rounded corners, so alpha is a product of two
  // soft bands — and crucially the NORMAL has to match the alpha or the grate
  // edges catch light wrongly and the illusion dies.
  const barsU = 6;   // bearing bars across
  const barsV = 3;   // cross-rod pitch
  const barW = 0.30; // fraction of a cell that is solid, along u
  const rodW = 0.20;
  const soft = 1.6 / size;

  // Semicircular section profile, 1 at the crown of the bar, 0 at its edge.
  const profile = (d, halfW) => {
    const t = clamp01(d / halfW);
    return Math.sqrt(Math.max(0, 1 - t * t));
  };
  fill(s.h, size, (u, v, x, y, i) => {
    const cu = (u * barsU) % 1;
    const cv = (v * barsV) % 1;
    const du = Math.abs(cu - 0.5), dv = Math.abs(cv - 0.5);
    // 1 inside a bearing bar / cross rod, 0 in the opening
    const barM = 1 - smoothstep(barW * 0.5 - soft, barW * 0.5 + soft, du);
    const rodM = 1 - smoothstep(rodW * 0.5 - soft, rodW * 0.5 + soft, dv);
    const solid = clamp01(Math.max(barM, rodM));
    a[i] = solid;
    if (solid < 0.02) return 0.02;
    // Bearing bars sit proud of the cross rods; both are domed in section.
    const bulgeBar = barM * profile(du, barW * 0.5);
    const bulgeRod = rodM * profile(dv, rodW * 0.5) * 0.7;
    const surf = noise.fbm01(u, v, Math.max(48, size >> 3), 3, 0.55);
    return clamp01(0.40 + bulgeBar * 0.36 + bulgeRod * 0.20 + (surf - 0.5) * 0.05);
  });

  // Serration notches along the top edge of each bearing bar (anti-slip).
  const notchPitch = Math.max(3, Math.round(size / (barsU * 7)));
  for (let bu = 0; bu < barsU; bu++) {
    const cx = (bu + 0.5) / barsU * size;
    for (let y = 0; y < size; y += notchPitch) {
      if (!rng.chance(0.85)) continue;
      stamp(s.h, size, cx + rng.gauss(0, size / 400), y, size / (barsU * 9), 0.30, 'min', 1.4);
    }
  }
  // Re-assert alpha after the notch stamps (they only touch height).

  // Galvanised-then-weathered colour: cool zinc with rust at the welds and in
  // the trodden channel down the middle.
  const zinc = newBuf(size);
  fill(zinc, size, (u, v) => noise.fbmA01(u, v, 7, 18, 4, 0.55));
  const rustSeed = rustField(size, rng, noise, 0.34);
  const cA = [0, 0, 0];
  for (let i = 0; i < s.r.length; i++) {
    const k = 0.62 + zinc[i] * 0.38;
    s.r[i] = PAL.steel[0] * k * 0.94;
    s.g[i] = PAL.steel[1] * k * 0.96;
    s.b[i] = PAL.steel[2] * k;
    s.ro[i] = clamp(0.42 + (1 - zinc[i]) * 0.28, 0.30, 0.82);
    s.me[i] = 0.9;
  }
  const rust = newBuf(size);
  for (let i = 0; i < rust.length; i++) rust[i] = clamp01(rustSeed[i] * 1.5 - 0.28);
  s.tintRamp(RUST, rust, 0.85, rustSeed);
  mask(s.ro, 0.93, rust, 0.85);
  mask(s.me, 0.06, rust, 0.85);

  // Boot polish on the crown of each bearing bar: brighter, much smoother.
  const crown = edgeWear(s.h, size, Math.max(2, size / 150), 2.4);
  for (let i = 0; i < crown.length; i++) crown[i] *= a[i];
  s.tintMask([0.62, 0.63, 0.64], crown, 0.5);
  mask(s.ro, 0.22, crown, 0.65);
  mask(s.me, 1.0, crown, 0.7);

  // Dark grime in the corners where rod meets bar.
  const crev = crevice(s.h, size, Math.max(3, size / 80), 2.2);
  for (let i = 0; i < crev.length; i++) crev[i] *= a[i];
  s.tintMask([0.09, 0.085, 0.08], crev, 0.6);
  mask(s.ro, 0.95, crev, 0.6);

  // Harden alpha into a clean cut with a 1-texel soft border for MSAA/mip sanity.
  blur(a, size, 1, 1);
  for (let i = 0; i < a.length; i++) a[i] = clamp01((a[i] - 0.42) * 5 + 0.5);

  s.clampAlbedo(0.04, 0.82);
  return s;
}

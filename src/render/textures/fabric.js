// Fabric: a heavy PVC tarpaulin and a hessian sandbag.
//
// The weave has to exist at the highest frequency the texture can carry, or the
// material reads as painted plastic. On top of that goes the low-frequency SAG —
// cloth is the one surface whose macro form is entirely gravity — and then the
// dirt gradient: tops sun-bleached and dusty, bottoms wet and filthy.

import {
  Surface, newBuf, fill, blur, blurred, stains, cracks, drips, grunge, scratches,
  clamp01, clamp, lerp, smoothstep, band, contrast, levels, mask, normalise,
  crevice, edgeWear, stamp, rect, line, PAL, makeRamp, mixRGB, fillLow,
} from './synth.js';

/**
 * Plain-weave thread structure. Warp threads run in v, weft in u, and they
 * alternate over/under on a 2-texel-scale checker so the interlacing is real.
 * Returns { weave (height), thread (per-thread value), crossing (contact AO) }.
 */
function weave(size, noise, pitch, threadJitter = 0.35, tightness = 0.62) {
  const wv = newBuf(size), th = newBuf(size), cr = newBuf(size);
  fill(wv, size, (u, v, x, y, i) => {
    const fu = u * pitch, fv = v * pitch;
    const cu = fu - Math.floor(fu), cv = fv - Math.floor(fv);
    const iu = Math.floor(fu), iv = Math.floor(fv);
    // Round section for each thread
    const secU = Math.sin(Math.PI * clamp01(cu));
    const secV = Math.sin(Math.PI * clamp01(cv));
    // Over/under alternation
    const over = ((iu + iv) & 1) === 0;
    // Per-thread thickness variation (slubs in the yarn). Sampled mid-cell on a
    // lattice whose period IS the thread pitch, so the value is constant along
    // each thread, different for each thread, and periodic across the tile.
    const jU = 1 + noise.fbmA((iu + 0.5) / pitch, v, pitch, 3, 2) * threadJitter;
    const jV = 1 + noise.fbmA(u, (iv + 0.5) / pitch, 3, pitch, 2) * threadJitter;
    const hU = secU * jU, hV = secV * jV;
    const top = over ? hV : hU;
    const bot = over ? hU : hV;
    th[i] = over ? jV * 0.5 : jU * 0.5;
    // contact shadow where the two cross
    cr[i] = clamp01(1 - Math.max(secU, secV) * 1.25);
    return clamp01(top * tightness + bot * (1 - tightness) * 0.55);
  });
  return { weave: wv, thread: th, crossing: cr };
}

// ---------------------------------------------------------------------------
// tarp_fabric — PVC-coated polyester tarpaulin, lashed and sagging
// ---------------------------------------------------------------------------
export function tarpFabric(size, rng, noise) {
  const s = new Surface(size);

  // Coarse weave visible through the PVC coating.
  const W = weave(size, noise, Math.max(56, size >> 3), 0.28, 0.6);

  // SAG: the macro form. Broad catenary folds pulling toward the lashing points,
  // plus finer wrinkles radiating from them. This is what makes cloth cloth.
  const sag = newBuf(size);
  const eyelets = [[0.08, 0.08], [0.5, 0.05], [0.92, 0.09], [0.06, 0.5], [0.94, 0.52], [0.1, 0.93], [0.5, 0.96], [0.9, 0.91]];
  fillLow(sag, size, 3, (u, v) => {
    // distance to nearest lashing point -> tension
    let dmin = 9;
    for (const e of eyelets) dmin = Math.min(dmin, Math.hypot(u - e[0], v - e[1]));
    const tension = 1 - smoothstep(0.0, 0.4, dmin);
    const [wu, wv] = noise.warp(u, v, 4, 0.2, 2);
    const broad = noise.fbm01(wu, wv, 3, 3, 0.62);
    return clamp01(broad * (1 - tension * 0.65) + tension * 0.35);
  });
  // Directional creases: sharp-ridged folds, from ridged noise stretched along
  // an axis so they look like a sheet that has been folded and re-folded.
  const crease = newBuf(size);
  fillLow(crease, size, 2, (u, v) => {
    const a = noise.ridgedA(u, v, 3, 8, 4, 0.55);
    const b = noise.ridgedA(u + 0.3, v + 0.7, 8, 3, 4, 0.55);
    return clamp01(Math.max(a, b * 0.85) * 1.15 - 0.15);
  });

  for (let i = 0; i < s.h.length; i++) {
    s.h[i] = 0.44
      + (sag[i] - 0.5) * 0.34
      + crease[i] * 0.16
      + (W.weave[i] - 0.5) * 0.045
      - W.crossing[i] * 0.022;
  }
  // Eyelets: brass rings punched through, with a reinforced hem around each.
  const eyeMetal = newBuf(size);
  for (const e of eyelets) {
    const cx = e[0] * size, cy = e[1] * size, R = Math.max(2.5, size / 52);
    stamp(s.h, size, cx, cy, R * 1.5, 0.80, 'max', 1.1);
    stamp(s.h, size, cx, cy, R * 0.55, 0.14, 'min', 0.7);
    stamp(eyeMetal, size, cx, cy, R * 1.5, 1, 'max', 2.2);
    // stress wrinkles radiating out
    for (let k = 0; k < 7; k++) {
      const ang = rng() * 6.283, L = R * rng.range(3, 7);
      line(s.h, size, cx, cy, cx + Math.cos(ang) * L, cy + Math.sin(ang) * L, R * 0.5, 0.66, 'max', 1.6);
    }
  }
  // Reinforced hem band top and bottom (double-thickness, stitched).
  const hem = newBuf(size);
  fill(hem, size, (u, v) => clamp01((1 - smoothstep(0.02, 0.055, v)) + (1 - smoothstep(0.02, 0.055, 1 - v))));
  for (let i = 0; i < s.h.length; i++) s.h[i] += hem[i] * 0.045;
  // Stitch line inside the hem.
  const stitch = newBuf(size);
  for (const vv of [0.038, 0.962]) {
    const yy = vv * size;
    for (let x = 0; x < size; x += Math.max(2, Math.round(size / 150))) {
      stamp(stitch, size, x, yy, Math.max(1, size / 420), 1, 'max', 1.4);
    }
  }
  for (let i = 0; i < s.h.length; i++) s.h[i] += stitch[i] * 0.020;

  // Colour: military olive-green PVC, sun-bleached toward the top, with the
  // weave modulating value and a chalky bloom where UV has attacked the coating.
  const bleach = newBuf(size);
  fill(bleach, size, (u, v, x, y, i) => clamp01(smoothstep(0.2, 1.0, v) * 0.7 + sag[i] * 0.45 + crease[i] * 0.35));
  const cA = [0, 0, 0];
  for (let i = 0; i < s.r.length; i++) {
    mixRGB(cA, PAL.tarpLo, PAL.tarpHi, bleach[i]);
    const g = 0.86 + W.weave[i] * 0.26 + W.thread[i] * 0.10;
    s.r[i] = cA[0] * g; s.g[i] = cA[1] * g; s.b[i] = cA[2] * g;
    // Coated PVC is fairly smooth; where it has chalked it goes matte. The weave
    // itself modulates roughness because the thread crowns are burnished.
    s.ro[i] = clamp(0.52 + bleach[i] * 0.28 - W.weave[i] * 0.10, 0.32, 0.95);
    s.me[i] = 0;
  }
  // Fibre fuzz in the roughness only — abraded coating exposing polyester.
  const abrade = newBuf(size);
  const wearE = edgeWear(s.h, size, Math.max(2, size / 200), 2.2);
  const fuzzN = newBuf(size);
  fill(fuzzN, size, (u, v) => noise.fbm01(u, v, Math.max(90, size >> 2), 3, 0.6));
  for (let i = 0; i < abrade.length; i++) abrade[i] = clamp01(wearE[i] * 1.5 * (0.4 + fuzzN[i]) - 0.1);
  s.tintMask([0.62, 0.60, 0.50], abrade, 0.28);
  mask(s.ro, 0.97, abrade, 0.6);

  // Tears: a couple of rips with frayed edges, and a taped repair.
  for (let k = 0; k < 3; k++) {
    let x = rng() * size, y = rng() * size, dir = rng() * 6.283;
    for (let j = 0; j < 14; j++) {
      const nx = x + Math.cos(dir) * size / 60, ny = y + Math.sin(dir) * size / 60;
      line(s.h, size, x, y, nx, ny, Math.max(1, size / 400), 0.10, 'min', 1.4);
      x = nx; y = ny; dir += rng.gauss(0, 0.35);
    }
  }

  // Dirt: tops get dust, bottoms get mud and wet grime running down.
  const grimeF = grunge(size, noise, 6, 5, 0.14);
  const dust = newBuf(size);
  fill(dust, size, (u, v, x, y, i) => clamp01(smoothstep(0.3, 1.0, v) * (0.4 + grimeF[i] * 1.1) * (0.5 + crease[i]) ));
  s.tintMask(PAL.dust, dust, 0.30);
  mask(s.ro, 0.96, dust, 0.45);

  const mud = newBuf(size);
  fill(mud, size, (u, v, x, y, i) => clamp01((1 - smoothstep(0.0, 0.32, v)) * (0.45 + grimeF[i] * 1.2)));
  s.tintMask([0.20, 0.17, 0.12], mud, 0.5);
  mask(s.ro, 0.94, mud, 0.4);

  const wet = drips(size, 30, rng, noise, {
    len: size * 0.3, width: size / 200, amp: 0.85, sources: [0.96, 0.5],
  });
  s.tintMask([0.16, 0.15, 0.12], wet, 0.35);
  mask(s.ro, 0.62, wet, 0.35);

  // Crease shadows and crossing AO.
  const crev = crevice(s.h, size, Math.max(4, size / 60), 2.0);
  s.tintMask([0.16, 0.16, 0.13], crev, 0.35);

  // Brass eyelets: metal, warm, polished on the rim.
  s.tintMask([0.52, 0.42, 0.20], eyeMetal, 0.85);
  mask(s.ro, 0.36, eyeMetal, 0.8);
  mask(s.me, 0.9, eyeMetal, 0.85);

  s.clampAlbedo(0.04, 0.84);
  return s;
}

// ---------------------------------------------------------------------------
// sandbag — hessian / woven polypropylene, filled and slumped
// ---------------------------------------------------------------------------
export function sandbag(size, rng, noise) {
  const s = new Surface(size);

  // Coarse open weave — a sandbag's weave is visible from metres away, so it is
  // pitched much lower frequency than the tarp.
  const W = weave(size, noise, Math.max(30, size >> 4), 0.45, 0.55);

  // Fill form: the bag bulges where sand has settled, and the fabric is pulled
  // taut over each lump. Large lumpy noise, high amplitude.
  const bulge = newBuf(size);
  fillLow(bulge, size, 4, (u, v) => {
    const [wu, wv] = noise.warp(u, v, 3, 0.28, 2);
    return noise.fbm01(wu, wv, 3, 3, 0.65);
  });
  // Slump wrinkles gather at the ends of the bag where it is tied.
  const wrinkle = newBuf(size);
  fillLow(wrinkle, size, 2, (u, v) => {
    const endPull = clamp01((1 - smoothstep(0.0, 0.28, u)) + (1 - smoothstep(0.0, 0.28, 1 - u)));
    const r = noise.ridgedA(u, v, 21, 5, 4, 0.55);
    return clamp01(r * (0.25 + endPull * 1.3) * 1.2 - 0.12);
  });

  for (let i = 0; i < s.h.length; i++) {
    s.h[i] = 0.42
      + (bulge[i] - 0.5) * 0.40
      + wrinkle[i] * 0.15
      + (W.weave[i] - 0.5) * 0.075
      - W.crossing[i] * 0.045;
  }

  // Colour: undyed hessian / sand-coloured polypropylene. The tops are
  // sun-bleached almost white; the undersides are damp and dark. Individual
  // threads take slightly different tones because the yarn is not uniform.
  const bleach = newBuf(size);
  fill(bleach, size, (u, v, x, y, i) => clamp01(smoothstep(0.15, 0.95, v) * 0.85 + bulge[i] * 0.4));
  const cA = [0, 0, 0];
  for (let i = 0; i < s.r.length; i++) {
    mixRGB(cA, PAL.burlapLo, PAL.burlapHi, bleach[i]);
    // per-thread value: this is the difference between "cloth" and "orange plastic"
    const g = 0.74 + W.weave[i] * 0.38 + W.thread[i] * 0.16;
    s.r[i] = cA[0] * g; s.g[i] = cA[1] * g; s.b[i] = cA[2] * g;
    // Natural fibre is very rough everywhere; fuzz makes the crowns roughest.
    s.ro[i] = clamp(0.88 + (1 - W.weave[i]) * 0.08, 0.70, 0.99);
    s.me[i] = 0;
  }

  // Fibre fuzz: a halo of loose fibres, brighter (they scatter) and maximally
  // rough. Applied only where the weave crowns are, so it follows the structure.
  const fuzzN = newBuf(size);
  fill(fuzzN, size, (u, v) => noise.fbm01(u, v, Math.max(110, size >> 2), 3, 0.62));
  const fuzz = newBuf(size);
  for (let i = 0; i < fuzz.length; i++) fuzz[i] = clamp01(W.weave[i] * (fuzzN[i] * 1.7 - 0.5) * 1.5);
  s.tintMask([0.80, 0.75, 0.62], fuzz, 0.26);
  mask(s.ro, 0.99, fuzz, 0.7);

  // Sand leaking through the weave and dusted over the whole thing.
  const leak = newBuf(size);
  fill(leak, size, (u, v, x, y, i) => clamp01((noise.fbm01(u, v, 8, 4, 0.6) - 0.45) * 2.6) * (0.4 + W.crossing[i]));
  s.tintMask(PAL.sandHi, leak, 0.34);
  mask(s.ro, 0.98, leak, 0.5);

  // Damp underside + mud splash, and grime in every weave interstice.
  const grimeF = grunge(size, noise, 6, 5, 0.14);
  const damp = newBuf(size);
  fill(damp, size, (u, v, x, y, i) => clamp01((1 - smoothstep(0.0, 0.35, v)) * (0.45 + grimeF[i] * 1.2)));
  s.tintMask([0.21, 0.17, 0.12], damp, 0.55);
  mask(s.ro, 0.84, damp, 0.35);

  const crev = crevice(s.h, size, Math.max(3, size / 90), 2.1);
  for (let i = 0; i < crev.length; i++) crev[i] = clamp01(Math.max(crev[i], W.crossing[i] * 0.8) * (0.55 + grimeF[i] * 0.9));
  s.tintMask([0.24, 0.20, 0.15], crev, 0.42);

  // Stitched seam across one end, and the tie-cord.
  const seamY = size * 0.09;
  for (let x = 0; x < size; x += Math.max(2, Math.round(size / 90))) {
    stamp(s.h, size, x, seamY + Math.sin(x * 0.2) * 1.2, Math.max(1.2, size / 300), 0.68, 'max', 1.3);
  }
  const cord = newBuf(size);
  for (let x = 0; x < size; x++) {
    const yy = size * 0.055 + Math.sin(x * 0.05) * size * 0.006;
    stamp(cord, size, x, yy, Math.max(1.5, size / 200), 1, 'max', 1.6);
  }
  for (let i = 0; i < s.h.length; i++) s.h[i] += cord[i] * 0.05;
  s.tintMask([0.36, 0.31, 0.22], cord, 0.7);
  mask(s.ro, 0.92, cord, 0.6);

  s.clampAlbedo(0.045, 0.88);
  return s;
}

// Brick — staggered stretcher bond with genuine mortar recession in the height
// field. The thing that separates brick-as-game-art from brick-as-wallpaper is
// PER-BRICK variation in both albedo AND roughness, plus a handful of bricks
// that are cracked, missing or spalled. Uniform bricks read as a repeating
// pattern instantly; varied ones read as a wall someone built.

import {
  Surface, newBuf, fill, blur, blurred, stains, cracks, drips, grunge, scratches,
  clamp01, clamp, lerp, smoothstep, band, normalise, contrast, levels, mask, maskArr,
  crevice, edgeWear, stamp, PAL, makeRamp, mixRGB, fillLow,
} from './synth.js';

/**
 * The shared bond layout, used both by `brick()` and by `plaster_wall` (which
 * needs the masonry underneath its blistered paint).
 *
 * Returns parallel fields:
 *   h      brick faces high, mortar recessed
 *   id     per-brick random handle in [0,1)
 *   ids2   a second independent per-brick handle
 *   mortar 1 in the joint, 0 on the face
 *   local  [0,1] coordinate across the brick face (for edge rounding)
 *   gone   1 where a brick is missing entirely
 */
export function brickField(size, rng, noise, opts = {}) {
  const { cols = 4, rows = 12, jointU = 0.055, jointV = 0.13, missingChance = 0.018 } = opts;
  const h = newBuf(size), id = newBuf(size), ids2 = newBuf(size);
  const mortar = newBuf(size), local = newBuf(size), gone = newBuf(size);

  // Pre-roll per-brick attributes so they are stable across the whole face.
  const NB = cols * rows * 2;
  const attrA = new Float32Array(NB), attrB = new Float32Array(NB), attrGone = new Float32Array(NB);
  const attrTilt = new Float32Array(NB), attrProud = new Float32Array(NB);
  for (let i = 0; i < NB; i++) {
    attrA[i] = rng();
    attrB[i] = rng();
    attrGone[i] = rng.chance(missingChance) ? 1 : 0;
    attrTilt[i] = rng.gauss(0, 0.5);
    attrProud[i] = rng.gauss(0, 0.35);
  }

  fill(h, size, (u, v, x, y, i) => {
    // Row index and half-brick stagger.
    const fv = v * rows;
    const rowI = Math.floor(fv);
    const lv = fv - rowI;
    const off = (rowI & 1) ? 0.5 : 0;
    const fu = u * cols + off;
    const colI = Math.floor(fu);
    const lu = fu - colI;

    const bi = (((rowI % rows) + rows) % rows) * cols + (((colI % cols) + cols) % cols);
    const bidx = bi % NB;

    // Mortar joints — note the joint is wider in v because bed joints are.
    const inU = band(0, jointU, 1 - jointU, 1, lu);
    const inV = band(0, jointV, 1 - jointV, 1, lv);
    const face = inU * inV;
    mortar[i] = 1 - face;
    id[i] = attrA[bidx];
    ids2[i] = attrB[bidx];
    gone[i] = attrGone[bidx];
    // Distance-to-edge inside the face, for chamfer + edge wear.
    local[i] = Math.min(inU, inV);

    // Height: brick face proud of the joint, each brick slightly tilted and set
    // proud/recessed by a different amount. Mortar itself is not flat — it is
    // troweled, so it gets its own fine noise.
    const tilt = attrTilt[bidx] * 0.012 * ((lu - 0.5) + (lv - 0.5) * 0.6);
    const proud = attrProud[bidx] * 0.02;
    // One shared 3-octave sample feeds the brick face, the troweled joint and
    // the exposed bed behind a missing brick. Three separate full-resolution fBm
    // calls here bought no visible difference and cost 3x.
    const n = noise.fbm01(u, v, 84, 3, 0.55);
    const faceH = 0.72 + proud + tilt + n * 0.045;
    const jointH = 0.40 + n * 0.10;
    let hv = lerp(jointH, faceH, face);
    if (gone[i] > 0.5) hv = lerp(hv, 0.22 + n * 0.16, face);
    return hv;
  });

  return { h, id, ids2, mortar, local, gone };
}

const RUST_BLEED = makeRamp([
  [0.0, PAL.rustDark], [0.45, PAL.rustMid], [0.8, PAL.rustHot], [1.0, PAL.rustPale],
]);

export function brick(size, rng, noise, opts = {}) {
  const s = new Surface(size);
  const f = brickField(size, rng, noise, { cols: 4, rows: 12, missingChance: 0.02 });
  s.h.set(f.h);

  // --- Per-brick colour. Three families of clay (under-fired pale, standard,
  // over-fired dark purple-brown) selected by the brick id, then modulated
  // across the individual face so no two bricks are flat.
  const cA = [0, 0, 0], cB = [0, 0, 0];
  const faceGrain = newBuf(size);
  fill(faceGrain, size, (u, v) => noise.fbm01(u, v, 72, 3, 0.55));
  const faceBlotch = newBuf(size);
  fillLow(faceBlotch, size, 2, (u, v) => {
    const [wu, wv] = noise.warp(u, v, 8, 0.09, 2);
    return noise.fbm01(wu, wv, 14, 4, 0.6);
  });

  for (let i = 0; i < s.r.length; i++) {
    const t = f.id[i], t2 = f.ids2[i];
    // clay family
    let base;
    if (t < 0.22) base = mixRGB(cA, PAL.brickHi, PAL.brickMid, t2);        // pale / under-fired
    else if (t < 0.82) base = mixRGB(cA, PAL.brickMid, PAL.brickLo, t2 * 0.8); // standard
    else base = mixRGB(cA, PAL.brickLo, [0.26, 0.16, 0.16], t2);           // over-fired
    // value + saturation wobble per brick and within the brick
    const vjit = 0.82 + t2 * 0.34;
    const g = 0.86 + faceGrain[i] * 0.28;
    const bl = 0.9 + faceBlotch[i] * 0.2;
    let r = base[0] * vjit * g * bl, gg = base[1] * vjit * g * bl, b = base[2] * vjit * g * bl;
    // mortar: warm grey, quite light, coarse sand grain
    const m = f.mortar[i];
    if (m > 0.001) {
      const mj = 0.78 + faceGrain[i] * 0.4 + faceBlotch[i] * 0.12;
      mixRGB(cB, PAL.mortar, PAL.concreteLo, clamp01(faceBlotch[i] * 1.3 - 0.15));
      r = lerp(r, cB[0] * mj, m);
      gg = lerp(gg, cB[1] * mj, m);
      b = lerp(b, cB[2] * mj, m);
    }
    s.r[i] = r; s.g[i] = gg; s.b[i] = b;
    // Roughness correlates: dark over-fired brick is vitrified and SMOOTHER,
    // pale under-fired brick is porous and rougher. Mortar is roughest.
    let ro = lerp(0.62, 0.90, 1 - t) * (0.94 + faceGrain[i] * 0.14);
    ro = lerp(ro, 0.95, m);
    s.ro[i] = ro;
  }

  // --- Missing bricks: dark recess, exposed rough mortar bed behind.
  const goneSoft = blurred(f.gone, size, Math.max(1, size / 256), 1);
  s.tintMask([0.16, 0.13, 0.11], goneSoft, 0.85);
  mask(s.ro, 0.97, goneSoft, 0.9);

  // --- Cracked bricks: a few faces split. Cracks bias horizontal/vertical
  // because brick fails along its bedding.
  const ck = cracks(size, 7, rng, {
    len: size * 0.22, width: size / 620, amp: 1, wander: 0.34, branch: 0.4, depth: 2,
  });
  // cracks only appear on faces, not floating across joints
  for (let i = 0; i < ck.length; i++) ck[i] *= (1 - f.mortar[i] * 0.7);
  for (let i = 0; i < s.h.length; i++) s.h[i] -= ck[i] * 0.10;
  s.tintMask([0.14, 0.11, 0.09], ck, 0.8);
  mask(s.ro, 0.96, ck, 0.7);

  // --- Spalled brick corners: frost damage takes the arris off. Exposed core is
  // paler and much rougher than the fired skin.
  const spall = stains(size, 14, rng, noise, { rMin: size * 0.006, rMax: size * 0.022, amp: 1 });
  contrast(spall, 2.2, 0.35);
  const arris = newBuf(size);
  for (let i = 0; i < arris.length; i++) arris[i] = spall[i] * (1 - smoothstep(0.0, 0.35, f.local[i]));
  blur(arris, size, Math.max(1, size / 512), 1);
  for (let i = 0; i < s.h.length; i++) s.h[i] -= arris[i] * 0.14;
  s.tintMask([0.60, 0.44, 0.34], arris, 0.75);
  mask(s.ro, 0.97, arris, 0.85);

  // --- Efflorescence: salt bloom leaching out of the joints, strongest low on
  // the wall and directly below bed joints. Pale, chalky, high roughness.
  const salt = newBuf(size);
  fillLow(salt, size, 2, (u, v) => {
    const [wu, wv] = noise.warp(u, v, 6, 0.2, 2);
    const n = noise.fbm01(wu, wv, 9, 4, 0.6);
    // Bloom is worst low on the wall — expressed as a band symmetric about the
    // tile boundary so the wall can repeat vertically without a hard seam.
    const lowBias = 1 - smoothstep(0.03, 0.45, Math.min(v, 1 - v));
    return clamp01((n - 0.52) * 3.4) * (0.35 + lowBias * 0.9);
  });
  // bloom concentrates in and just under the mortar
  const jointBleed = blurred(f.mortar, size, Math.max(2, size / 96), 2);
  for (let i = 0; i < salt.length; i++) salt[i] = clamp01(salt[i] * (0.4 + jointBleed[i] * 1.6));
  s.tintMask(PAL.efflor, salt, 0.62);
  mask(s.ro, 0.97, salt, 0.8);

  // --- Water staining: runs down from every bed joint. Grimy, darker, and
  // slightly smoother where the water has polished the face.
  const rowSources = [];
  for (let r = 0; r < 12; r++) rowSources.push(r / 12 + 0.005);
  const wet = drips(size, 40, rng, noise, {
    len: size * 0.16, width: size / 210, amp: 0.85, sources: rowSources,
  });
  const grime = grunge(size, noise, 5, 5, 0.14);
  for (let i = 0; i < wet.length; i++) wet[i] = clamp01(wet[i] * (0.45 + grime[i] * 1.1));
  s.tintMask([0.19, 0.17, 0.14], wet, 0.5);
  mask(s.ro, 0.60, wet, 0.45);

  // --- Rust bleed: an old wall tie or lintel weeping down two bands.
  const bleed = drips(size, 5, rng, noise, {
    len: size * 0.4, width: size / 150, amp: 1, sources: [0.62, 0.63, 0.88],
  });
  contrast(bleed, 1.5, 0.3);
  s.tintRamp(RUST_BLEED, bleed, 0.55);
  mask(s.ro, 0.88, bleed, 0.5);

  // --- Dirt in the crevices, warm dust on the upward faces of every joint.
  const crev = crevice(s.h, size, Math.max(3, size / 90), 2.0);
  s.tintMask([0.20, 0.18, 0.15], crev, 0.42);
  const dustLedge = newBuf(size);
  // upward-facing ledges = height rising as v increases just above the texel
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const i = y * size + x;
      const up = s.h[((y + 2) % size) * size + x];
      dustLedge[i] = clamp01((up - s.h[i]) * 8);
    }
  }
  blur(dustLedge, size, Math.max(1, size / 300), 1);
  s.tintMask(PAL.dust, dustLedge, 0.30);
  mask(s.ro, 0.96, dustLedge, 0.55);

  s.clampAlbedo(0.045, 0.86);
  return s;
}

// Concrete family + painted plaster.
//
// Hierarchy is everything here. Four scales, deliberately separated:
//   LARGE   pour-batch patchiness, form-work panel seams, tie-holes
//   MEDIUM  spalls, chips, branching cracks, water staining
//   FINE    exposed aggregate, trowel chatter
//   MICRO   cement dust grain, pinholes
// Plus directional history: every stain runs downward, every crevice holds
// dirt, every convex arris is chipped and lighter.

import {
  Surface, newBuf, fill, blur, blurred, stains, cracks, drips, grunge, scratches,
  clamp01, clamp, lerp, smoothstep, band, contrast, levels, mask, maskArr, normalise,
  crevice, edgeWear, stamp, rect, line, PAL, makeRamp, mixRGB, voronoiCells, fillLow,
} from './synth.js';
import { brickField } from './brick.js';

const RUST_BLEED = makeRamp([
  [0.0, PAL.rustDark], [0.4, PAL.rustMid], [0.75, PAL.rustHot], [1.0, [0.62, 0.47, 0.33]],
]);

/**
 * @param variant 'wall' | 'floor' | 'rough'
 *   wall  — vertical cast panel, form-work seams, heavy downward staining
 *   floor — power-floated slab, control joints, tyre/foot polish, no gravity runs
 *   rough — broken/unfinished pour, exposed aggregate, blast damage
 */
export function concrete(size, rng, noise, variant = 'wall') {
  const s = new Surface(size);
  const isFloor = variant === 'floor';
  const isRough = variant === 'rough';

  // ---------------------------------------------------------------- LARGE form
  // Pour-batch patchiness: broad, low-contrast value shifts. Warped so the
  // patches have organic boundaries rather than fbm's soapy blobs.
  const macro = newBuf(size);
  fillLow(macro, size, 4, (u, v) => {
    const [wu, wv] = noise.warp(u, v, 3, 0.18, 2);
    return noise.fbm01(wu, wv, 4, 4, 0.58);
  });

  // ---------------------------------------------------------------- FINE grain
  // Aggregate: rounded stones just under the surface, plus cement grain and
  // pinhole air voids. One worley pass at a high frequency, reused everywhere.
  const aggFreq = Math.max(24, Math.round(size / 8));
  const agg = newBuf(size);      // stone mask
  const aggId = newBuf(size);    // per-stone handle
  const grain = newBuf(size);    // cement micro-grain
  const pin = newBuf(size);      // air voids
  const grainF = Math.max(48, size >> 2);
  {
    const inv = 1 / size;
    for (let y = 0, i = 0; y < size; y++) {
      const v = y * inv;
      for (let x = 0; x < size; x++, i++) {
        const u = x * inv;
        const w = noise.worley(u, v, aggFreq, 1);
        agg[i] = 1 - smoothstep(0.06, 0.46, w.f1);
        aggId[i] = w.id;
        grain[i] = noise.fbm01(u, v, grainF, 2, 0.62);
        // Pinholes — tiny deep voids, the tell-tale of cast concrete. Derived
        // from the second-nearest Worley distance in the SAME pass rather than
        // from another full-resolution fBm: the voids then sit in the gaps
        // between aggregate, which is where they actually form.
        pin[i] = clamp01((w.f2 - w.f1 - 0.30) * 3.4) * clamp01((w.id - 0.55) * 3.2);
      }
    }
  }

  // ---------------------------------------------------------------- height base
  const aggExpose = isRough ? 0.055 : 0.022;
  for (let i = 0; i < s.h.length; i++) {
    s.h[i] = 0.60
      + (macro[i] - 0.5) * (isRough ? 0.16 : 0.09)
      + (agg[i] - 0.35) * aggExpose
      + (grain[i] - 0.5) * 0.020
      - pin[i] * 0.10;
  }

  // ------------------------------------------------------------- form-work / joints
  const seamRowsV = [];
  const seamW = Math.max(1, size / 340);
  if (isFloor) {
    // Saw-cut control joints on a coarse grid, deep and sharp.
    for (const c of [0.5]) {
      rect(s.h, size, -2, c * size - seamW, size + 2, c * size + seamW, 0.30, 1, 'min');
      rect(s.h, size, c * size - seamW, -2, c * size + seamW, size + 2, 0.30, 1, 'min');
    }
  } else {
    // Two horizontal lift lines (where consecutive pours met — slight colour
    // mismatch too) and three vertical form-panel seams with a proud fin of
    // grout that escaped between the boards.
    const hs = [0.33, 0.69];
    const vs = [0.25, 0.55, 0.83];
    for (const c of hs) {
      const yy = c * size;
      seamRowsV.push(c - 0.004);
      rect(s.h, size, -2, yy - seamW * 1.4, size + 2, yy + seamW * 1.4, 0.42, 1.4, 'min');
      // grout fin sitting just below the seam
      rect(s.h, size, -2, yy - seamW * 3.2, size + 2, yy - seamW * 1.2, 0.74, 1.6, 'max');
    }
    for (const c of vs) {
      const xx = c * size;
      rect(s.h, size, xx - seamW, -2, xx + seamW, size + 2, 0.44, 1.2, 'min');
    }
    // Tie-holes: recessed cones on the seam grid, some plugged, some weeping.
    for (const cv of hs) {
      for (const cu of vs) {
        for (const dv of [0, 0.5]) {
          const cx = (cu + (dv ? 0.09 : -0.06)) * size;
          const cy = ((cv + dv * 0.34) % 1) * size;
          const R = size / 62;
          stamp(s.h, size, cx, cy, R, 0.30, 'min', 1.1);
          stamp(s.h, size, cx, cy, R * 0.45, 0.20, 'min', 0.8);
          if (rng.chance(0.55)) stamp(s.h, size, cx, cy, R * 0.7, 0.66, 'max', 1.6); // mortar plug
          if (rng.chance(0.5)) seamRowsV.push(cy / size - 0.01);
        }
      }
    }
  }

  // ---------------------------------------------------------------- MEDIUM damage
  // Branching hairline cracks — never straight. On floors they radiate from the
  // control joints; on walls they run mostly vertically from the lift lines.
  const crackCount = isRough ? 9 : isFloor ? 5 : 6;
  const ck = cracks(size, crackCount, rng, {
    len: size * (isRough ? 0.85 : 0.6), width: size / 700, amp: 1,
    wander: 0.30, branch: 0.45, depth: 3,
    biasAngle: isFloor ? null : Math.PI * 0.5,
  });
  // widen the trunk a touch so it survives mip-mapping
  const ckWide = blurred(ck, size, Math.max(1, size / 512), 1);
  for (let i = 0; i < s.h.length; i++) s.h[i] -= clamp01(ck[i] * 1.15) * 0.12;

  // Spalls: chunks knocked off. Interior is fully exposed aggregate — paler,
  // warmer, dramatically rougher — with a sharp rim.
  const spallN = isRough ? 22 : 9;
  const spall = stains(size, spallN, rng, noise, {
    rMin: size * (isRough ? 0.02 : 0.012), rMax: size * (isRough ? 0.075 : 0.04), amp: 1,
    warpFreq: 20, warpAmt: 0.55,
  });
  contrast(spall, 2.6, 0.42);
  const spallCore = spall.slice();
  levels(spallCore, 0.35, 0.95, 0, 1);
  for (let i = 0; i < s.h.length; i++) {
    s.h[i] -= spallCore[i] * (isRough ? 0.20 : 0.13);
    // exposed aggregate stands out inside the spall
    s.h[i] += spallCore[i] * (agg[i] - 0.4) * 0.09;
  }

  // Chipped arrises: convex highs get knocked back and go pale. Derived from
  // the height field itself so damage always lands on real geometry.
  const wear = edgeWear(s.h, size, Math.max(2, size / 170), 1.5);

  // ---------------------------------------------------------------- ALBEDO
  // Base: cool grey with a warm dust bias that grows with height (dust settles
  // and sun bleaches the upper reaches of a wall).
  const cA = [0, 0, 0];
  for (let i = 0; i < s.r.length; i++) {
    const m = macro[i];
    // 0.35–0.55 grey, per the art direction, biased warm
    mixRGB(cA, PAL.concreteLo, PAL.concreteHi, clamp01(m * 1.15 - 0.06));
    const g = 0.90 + grain[i] * 0.22;
    // aggregate stones are lighter and greyer than the paste around them
    const st = agg[i] * (0.55 + aggId[i] * 0.9);
    const rr = lerp(cA[0], 0.66 + aggId[i] * 0.16, st * 0.30) * g;
    const gg = lerp(cA[1], 0.64 + aggId[i] * 0.16, st * 0.30) * g;
    const bb = lerp(cA[2], 0.62 + aggId[i] * 0.14, st * 0.30) * g;
    // warm dust bias
    const dust = 0.06 + m * 0.10;
    s.r[i] = rr * (1 + dust * 0.30);
    s.g[i] = gg * (1 + dust * 0.10);
    s.b[i] = bb * (1 - dust * 0.22);
    // Roughness from the SAME features: paste rough, stone smoother, macro
    // patches vary the base by ±0.08.
    s.ro[i] = clamp(0.86 - st * 0.16 + (m - 0.5) * 0.16 + (grain[i] - 0.5) * 0.06, 0.62, 0.97);
  }

  // pinholes: dark and rough
  s.tintMask([0.13, 0.12, 0.11], pin, 0.85);
  mask(s.ro, 0.97, pin, 0.7);

  // spall interiors
  s.tintMask([0.60, 0.55, 0.47], spallCore, 0.55);
  mask(s.ro, 0.96, spallCore, 0.8);
  // bright rim of fresh fracture around each spall
  const rim = spall.slice();
  for (let i = 0; i < rim.length; i++) rim[i] = clamp01((spall[i] - spallCore[i]) * 2.2);
  s.tintMask([0.72, 0.68, 0.60], rim, 0.35);

  // cracks: dark, matte, and they collect dirt
  s.tintMask([0.16, 0.15, 0.13], ckWide, 0.72);
  mask(s.ro, 0.96, ckWide, 0.6);

  // chipped arrises: lighter AND rougher — the correlation that sells it
  s.tintMask([0.74, 0.71, 0.64], wear, 0.28);
  mask(s.ro, 0.95, wear, 0.45);

  // ---------------------------------------------------------------- staining
  const grime = grunge(size, noise, 5, 5, 0.16);

  if (!isFloor) {
    // Water runs DOWN from every horizontal feature — lift lines, tie-holes,
    // the top edge. Darker and slightly smoother: water polishes cement paste.
    const src = seamRowsV.length ? seamRowsV : [0.33, 0.69, 0.98];
    const wet = drips(size, 46, rng, noise, {
      len: size * 0.34, width: size / 170, amp: 0.95, sources: src, wobble: 0.75,
    });
    for (let i = 0; i < wet.length; i++) wet[i] = clamp01(wet[i] * (0.4 + grime[i] * 1.2));
    s.tintMask([0.20, 0.19, 0.17], wet, 0.52);
    mask(s.ro, 0.58, wet, 0.42);

    // Rebar rust bleed — two or three weeping tie-holes / a corroded lintel.
    const bleed = drips(size, 6, rng, noise, {
      len: size * 0.42, width: size / 130, amp: 1, sources: src, wobble: 0.5,
    });
    contrast(bleed, 1.6, 0.28);
    s.tintRamp(RUST_BLEED, bleed, 0.62);
    mask(s.ro, 0.86, bleed, 0.5);

    // Splash-back / tide-mark dirt. Anchored to the tile boundary as a soft
    // symmetric band so it survives vertical tiling: a hard `1 - smoothstep(0,
    // 0.16, v)` plinth would put a hard edge exactly on the wrap seam.
    const plinth = newBuf(size);
    fill(plinth, size, (u, v, x, y, i) => {
      const edge = Math.min(v, 1 - v);
      return (1 - smoothstep(0.0, 0.10, edge)) * (0.5 + grime[i] * 0.9);
    });
    s.tintMask([0.22, 0.20, 0.16], plinth, 0.40);
  } else {
    // Floors: traffic polish. A warped, broad path where feet and tyres have
    // burnished the surface — darker, much smoother, no added roughness.
    const path = newBuf(size);
    fillLow(path, size, 3, (u, v) => {
      const [wu, wv] = noise.warp(u, v, 4, 0.3, 2);
      return clamp01((noise.fbm01(wu, wv, 3, 3, 0.6) - 0.42) * 2.6);
    });
    s.tintMask([0.26, 0.25, 0.23], path, 0.34);
    mask(s.ro, 0.42, path, 0.62);
    // Dust and fines accumulate in the low spots and along the joints.
    const crev = crevice(s.h, size, Math.max(4, size / 70), 2.2);
    for (let i = 0; i < crev.length; i++) crev[i] = clamp01(crev[i] * (0.5 + grime[i]));
    s.tintMask(PAL.dust, crev, 0.34);
    mask(s.ro, 0.97, crev, 0.7);
    // Scuff arcs from dragged furniture / boots.
    const scuff = scratches(size, 30, size * 0.14, rng, { width: size / 900, curveAmt: 0.5, amp: 1 });
    s.tintMask([0.36, 0.34, 0.31], scuff, 0.22);
    mask(s.ro, 0.92, scuff, 0.35);
  }

  // Oil / damp patches: darker AND smoother, everywhere.
  const oil = stains(size, isFloor ? 7 : 4, rng, noise, {
    rMin: size * 0.03, rMax: size * 0.13, amp: 1, warpFreq: 12, warpAmt: 0.6,
  });
  for (let i = 0; i < oil.length; i++) oil[i] = clamp01(oil[i] * (0.35 + grime[i] * 1.3));
  s.tintMask([0.15, 0.14, 0.13], oil, isFloor ? 0.5 : 0.3);
  mask(s.ro, 0.34, oil, isFloor ? 0.6 : 0.38);

  // General airborne grime, tied to the crevice field so dirt sits where dirt sits.
  const crev2 = crevice(s.h, size, Math.max(3, size / 110), 1.9);
  for (let i = 0; i < crev2.length; i++) crev2[i] = clamp01(crev2[i] * (0.55 + grime[i] * 0.9));
  s.tintMask([0.21, 0.19, 0.16], crev2, 0.38);
  mask(s.ro, 0.96, crev2, 0.5);

  // Faint sun-bleach gradient on walls — top hotter and less saturated.
  if (!isFloor) {
    // Periodic (triangle) rather than monotonic, for the same tiling reason.
    const bl = newBuf(size);
    fill(bl, size, (u, v, x, y, i) => {
      const tri = 1 - Math.abs(2 * v - 1);
      return smoothstep(0.15, 1.0, tri) * (0.6 + macro[i] * 0.7);
    });
    s.tintMask(PAL.dust, bl, 0.16);
  }

  s.clampAlbedo(0.05, 0.84);
  return s;
}

// ---------------------------------------------------------------------------
// Painted plaster over masonry. Two-layer: the brick substrate is synthesised
// first, then a render/paint coat is laid over it with a spall mask. Where the
// coat has failed you see brick; at the boundary the paint blisters and lifts,
// which needs a rim in the height field or it looks like a decal.
// ---------------------------------------------------------------------------
export function plaster(size, rng, noise) {
  const s = new Surface(size);
  const sub = brickField(size, rng, noise, { cols: 5, rows: 15, missingChance: 0.004 });

  // --- Where has the plaster gone? Big warped patches, biased to the bottom of
  // the wall (rising damp) and to the arrises.
  const lossN = newBuf(size);
  fillLow(lossN, size, 2, (u, v) => {
    const [wu, wv] = noise.warp(u, v, 5, 0.28, 3);
    const n = noise.fbm01(wu, wv, 6, 5, 0.58);
    // Rising damp attacks the render near the tile boundary. Symmetric in v so
    // the band is continuous across the wrap.
    const damp = 1 - smoothstep(0.0, 0.32, Math.min(v, 1 - v));
    return clamp01(n + damp * 0.22 - 0.5);
  });
  const patches = stains(size, 10, rng, noise, {
    rMin: size * 0.025, rMax: size * 0.14, amp: 1, warpFreq: 14, warpAmt: 0.7,
  });
  const loss = newBuf(size);
  for (let i = 0; i < loss.length; i++) loss[i] = clamp01(Math.max(lossN[i] * 2.6, patches[i] * 1.15) - 0.25);
  contrast(loss, 3.0, 0.42);
  // A second, smaller set of shallow "blown" areas where only the top coat went.
  const shallow = stains(size, 16, rng, noise, { rMin: size * 0.01, rMax: size * 0.05, amp: 1 });
  contrast(shallow, 2.4, 0.5);

  // Blister rim: the perimeter of each loss patch, where paint has lifted.
  const lossBlur = blurred(loss, size, Math.max(2, size / 140), 2);
  const rimM = newBuf(size);
  for (let i = 0; i < rimM.length; i++) rimM[i] = clamp01((lossBlur[i] - loss[i]) * 3.2);

  // --- Plaster surface itself: floated, so a fine directional trowel chatter
  // plus a slightly lumpy skim.
  const skim = newBuf(size);
  fill(skim, size, (u, v) => noise.fbmA01(u, v, 22, 35, 4, 0.55));
  const chatter = newBuf(size);
  const chF = Math.max(40, size >> 3);
  fill(chatter, size, (u, v) => noise.fbmA01(u, v, Math.max(1, Math.round(chF * 0.25)), chF * 4, 3, 0.6));

  const plasterH = newBuf(size);
  for (let i = 0; i < plasterH.length; i++) {
    plasterH[i] = 0.80 + (skim[i] - 0.5) * 0.05 + (chatter[i] - 0.5) * 0.018;
  }

  // Composite height: plaster where present, brick where lost, rim proud.
  for (let i = 0; i < s.h.length; i++) {
    const l = clamp01(loss[i]);
    const brickH = sub.h[i] * 0.62 + 0.10;
    s.h[i] = lerp(plasterH[i], brickH, l) - shallow[i] * 0.05 * (1 - l) + rimM[i] * 0.045;
  }

  // --- Colour. Sun-faded painted render: a warm ochre-cream that has bleached
  // unevenly, with a completely different (older, greyer) paint showing in the
  // shallow blown areas. Two-tone paint history is what makes an old wall read.
  const fade = newBuf(size);
  fillLow(fade, size, 4, (u, v) => {
    const [wu, wv] = noise.warp(u, v, 3, 0.22, 2);
    const tri = 1 - Math.abs(2 * v - 1);   // periodic: tiles vertically
    return clamp01(noise.fbm01(wu, wv, 3, 4, 0.6) * 0.7 + smoothstep(0.1, 1.0, tri) * 0.5);
  });
  const cA = [0, 0, 0], cB = [0, 0, 0];
  for (let i = 0; i < s.r.length; i++) {
    // top coat: PAL.plaster -> bleached
    mixRGB(cA, PAL.plaster, [0.86, 0.82, 0.71], fade[i]);
    // undercoat visible in shallow blowouts: older, greyer, cooler
    mixRGB(cB, PAL.plasterFade, PAL.concreteMid, 0.45);
    const g = 0.93 + skim[i] * 0.16;
    let r = lerp(cA[0], cB[0], shallow[i] * 0.85) * g;
    let gg = lerp(cA[1], cB[1], shallow[i] * 0.85) * g;
    let b = lerp(cA[2], cB[2], shallow[i] * 0.85) * g;
    s.r[i] = r; s.g[i] = gg; s.b[i] = b;
    // Painted plaster is smooth-ish; bleached paint is chalkier hence rougher.
    s.ro[i] = clamp(0.55 + fade[i] * 0.22 + (chatter[i] - 0.5) * 0.10 + shallow[i] * 0.16, 0.40, 0.95);
  }

  // --- Brick showing through. Reuse the substrate ids for per-brick variation.
  const cC = [0, 0, 0];
  for (let i = 0; i < s.r.length; i++) {
    const l = clamp01(loss[i]);
    if (l < 0.004) continue;
    const t = sub.id[i], t2 = sub.ids2[i];
    mixRGB(cC, t < 0.3 ? PAL.brickHi : t < 0.85 ? PAL.brickMid : PAL.brickLo,
      PAL.brickLo, t2 * 0.6);
    const m = sub.mortar[i];
    const vj = 0.82 + t2 * 0.3;
    let r = cC[0] * vj, g = cC[1] * vj, b = cC[2] * vj;
    if (m > 0.001) { r = lerp(r, PAL.mortar[0] * 0.8, m); g = lerp(g, PAL.mortar[1] * 0.8, m); b = lerp(b, PAL.mortar[2] * 0.8, m); }
    s.r[i] = lerp(s.r[i], r, l); s.g[i] = lerp(s.g[i], g, l); s.b[i] = lerp(s.b[i], b, l);
    s.ro[i] = lerp(s.ro[i], lerp(0.72, 0.95, m), l);
  }

  // Rim: bright fresh-broken plaster edge, chalky and rough.
  s.tintMask([0.90, 0.87, 0.79], rimM, 0.45);
  mask(s.ro, 0.95, rimM, 0.7);

  // --- Hairline crazing across the whole render, and larger settlement cracks.
  const craze = cracks(size, 12, rng, { len: size * 0.18, width: size / 900, amp: 0.7, wander: 0.5, branch: 0.5, depth: 2 });
  const settle = cracks(size, 3, rng, { len: size * 0.8, width: size / 620, amp: 1, wander: 0.22, branch: 0.35, depth: 3, biasAngle: Math.PI * 0.5 });
  for (let i = 0; i < s.h.length; i++) s.h[i] -= (craze[i] * 0.03 + settle[i] * 0.075) * (1 - loss[i]);
  s.tintMask([0.42, 0.39, 0.34], craze, 0.30);
  s.tintMask([0.24, 0.22, 0.19], settle, 0.6);
  mask(s.ro, 0.95, settle, 0.6);

  // --- Staining: runs down from the top and from every loss patch (the exposed
  // brick sheds dirty water onto the paint below it).
  const grime = grunge(size, noise, 5, 5, 0.15);
  const wet = drips(size, 50, rng, noise, {
    len: size * 0.3, width: size / 180, amp: 0.9, sources: [0.99, 0.72, 0.48, 0.3],
  });
  for (let i = 0; i < wet.length; i++) wet[i] = clamp01(wet[i] * (0.4 + grime[i] * 1.2));
  s.tintMask([0.28, 0.25, 0.20], wet, 0.42);
  mask(s.ro, 0.62, wet, 0.35);

  // Splash plinth + general crevice dirt.
  const plinth = newBuf(size);
  fill(plinth, size, (u, v) => 1 - smoothstep(0.0, 0.085, Math.min(v, 1 - v)));
  for (let i = 0; i < plinth.length; i++) plinth[i] *= 0.5 + grime[i];
  s.tintMask([0.25, 0.22, 0.17], plinth, 0.45);
  const crev = crevice(s.h, size, Math.max(3, size / 100), 1.9);
  for (let i = 0; i < crev.length; i++) crev[i] = clamp01(crev[i] * (0.5 + grime[i]));
  s.tintMask([0.22, 0.20, 0.16], crev, 0.36);
  mask(s.ro, 0.95, crev, 0.5);

  // Bullet pocking — this is a war-torn wall, so a scatter of small impacts
  // baked into the base material, not just decals.
  for (let k = 0, n = 6; k < n; k++) {
    const cx = rng() * size, cy = rng() * size, R = rng.range(size / 200, size / 90);
    stamp(s.h, size, cx, cy, R, 0.34, 'min', 1.2);
    stamp(s.h, size, cx, cy, R * 2.0, 0.86, 'max', 2.4);
  }

  s.clampAlbedo(0.05, 0.88);
  return s;
}

// Remaining surfaces: rubber, alpha-cut foliage, and the emissive hazard panel.

import {
  Surface, newBuf, fill, blur, blurred, stains, cracks, drips, grunge, scratches,
  clamp01, clamp, lerp, smoothstep, band, contrast, levels, mask, normalise,
  crevice, edgeWear, stamp, rect, line, PAL, makeRamp, mixRGB, fillLow,
} from './synth.js';

// ---------------------------------------------------------------------------
// rubber — moulded tread block rubber (tyres, matting, weapon grips, seals)
// ---------------------------------------------------------------------------
export function rubber(size, rng, noise) {
  const s = new Surface(size);

  // Moulded tread: chunky blocks separated by deep sipes, on a diagonal so it
  // never lines up with the UV grid and give away the tiling.
  const blockU = 5, blockV = 7;
  const sipe = newBuf(size), blockId = newBuf(size);
  const SHEAR = 1 / blockU;   // integer v-coefficient after * blockU -> tiles
  fill(sipe, size, (u, v, x, y, i) => {
    // shear the grid
    const su = u + v * SHEAR;
    const fu = su * blockU, fv = v * blockV;
    const iu = Math.floor(fu), iv = Math.floor(fv);
    const cu = fu - iu, cv = fv - iv;
    // stagger alternate rows
    const off = (iv & 1) ? 0.5 : 0;
    const fu2 = su * blockU + off;
    const cu2 = fu2 - Math.floor(fu2);
    blockId[i] = ((Math.floor(fu2) * 73 + iv * 151) % 97) / 97;
    const gu = band(0, 0.09, 0.91, 1, cu2);
    const gv = band(0, 0.11, 0.89, 1, cv);
    return 1 - gu * gv;   // 1 in the groove
  });
  // Rubber bloom: the fine matte surface texture of vulcanised rubber, plus the
  // faint parting flash from the mould.
  const bloom = newBuf(size);
  fill(bloom, size, (u, v) => noise.fbm01(u, v, Math.max(120, size >> 2), 3, 0.58));
  const flash = newBuf(size);
  fill(flash, size, (u, v) => {
    const p = v * 3 + noise.fbm(u, v, 4, 2) * 0.4;
    const fr = p - Math.floor(p);
    return clamp01(1 - Math.abs(fr - 0.5) * 26);
  });

  for (let i = 0; i < s.h.length; i++) {
    s.h[i] = 0.74
      - sipe[i] * 0.34
      + (bloom[i] - 0.5) * 0.014
      + flash[i] * 0.012
      + (blockId[i] - 0.5) * 0.012;   // per-block height jitter from mould wear
  }
  // Cuts and chunking — rubber tears out in chips at the block edges.
  const arris = edgeWear(s.h, size, Math.max(2, size / 200), 2.2);
  const chunk = stains(size, 18, rng, noise, { rMin: size * 0.004, rMax: size * 0.020, amp: 1 });
  contrast(chunk, 2.6, 0.55);
  const chip = newBuf(size);
  for (let i = 0; i < chip.length; i++) chip[i] = clamp01(Math.max(chunk[i] * arris[i] * 2.4, chunk[i] * 0.4));
  for (let i = 0; i < s.h.length; i++) s.h[i] -= chip[i] * 0.10;
  // Cracking from ozone/UV — fine crazing in the groove roots where rubber flexes.
  const craze = cracks(size, 14, rng, { len: size * 0.14, width: size / 900, amp: 1, wander: 0.55, branch: 0.5, depth: 2 });
  for (let i = 0; i < craze.length; i++) craze[i] *= 0.3 + sipe[i] * 1.2;
  for (let i = 0; i < s.h.length; i++) s.h[i] -= craze[i] * 0.03;

  // Colour: rubber is dark but NOT black — a dark neutral grey-brown with a
  // faint sheen on the moulded crowns and a chalky bloom where it has oxidised.
  const ox = newBuf(size);
  fillLow(ox, size, 3, (u, v) => {
    const [wu, wv] = noise.warp(u, v, 5, 0.22, 2);
    return noise.fbm01(wu, wv, 4, 4, 0.6);
  });
  for (let i = 0; i < s.r.length; i++) {
    const k = 0.80 + bloom[i] * 0.28 + (blockId[i] - 0.5) * 0.10;
    const grey = 0.055 + ox[i] * 0.030;
    s.r[i] = grey * k * 1.06;
    s.g[i] = grey * k * 1.0;
    s.b[i] = grey * k * 0.96;
    // Fresh rubber has a soft sheen (0.5); oxidised, chalked rubber is matte.
    s.ro[i] = clamp(0.52 + ox[i] * 0.32 + sipe[i] * 0.10 + (1 - bloom[i]) * 0.08, 0.34, 0.95);
    s.me[i] = 0;
  }
  // Chalked oxidation is lighter AND rougher.
  const chalk = newBuf(size);
  for (let i = 0; i < chalk.length; i++) chalk[i] = clamp01((ox[i] - 0.55) * 2.6);
  s.tintMask([0.20, 0.20, 0.19], chalk, 0.35);
  mask(s.ro, 0.95, chalk, 0.6);
  // Torn faces are lighter and much rougher than the moulded skin.
  s.tintMask([0.14, 0.135, 0.13], chip, 0.55);
  mask(s.ro, 0.94, chip, 0.7);
  // Polished crowns: where it contacts the ground it burnishes glossy.
  const crown = newBuf(size);
  for (let i = 0; i < crown.length; i++) crown[i] = clamp01((1 - sipe[i]) * (arris[i] * 1.5) - 0.05);
  mask(s.ro, 0.26, crown, 0.55);
  s.tintMask([0.075, 0.073, 0.072], crown, 0.3);
  // Dust and grit packed into the sipes.
  const grimeF = grunge(size, noise, 7, 4, 0.12);
  const packed = newBuf(size);
  for (let i = 0; i < packed.length; i++) packed[i] = clamp01(sipe[i] * (0.35 + grimeF[i] * 1.3));
  s.tintMask(PAL.dust, packed, 0.22);
  mask(s.ro, 0.97, packed, 0.5);

  s.clampAlbedo(0.03, 0.66);
  return s;
}

// ---------------------------------------------------------------------------
// foliage — alpha-cut leaf cluster card
// ---------------------------------------------------------------------------
export function foliage(size, rng, noise) {
  const s = new Surface(size);
  const a = s.alpha(0);
  const leafMask = newBuf(size);
  const veinF = newBuf(size);
  const ageF = newBuf(size);      // per-leaf age -> colour
  const normTilt = newBuf(size);  // per-leaf tilt for the normal
  const thinF = newBuf(size);     // 1 at the thin translucent margins

  // Build a cluster of individual leaves. Each leaf is an ellipse with a pointed
  // tip, its own rotation, size, age and a midrib. Drawing them one at a time
  // (rather than thresholding noise) is what gives real silhouettes — and the
  // silhouette is 90% of what sells foliage.
  const nLeaves = 26;
  for (let k = 0; k < nLeaves; k++) {
    // cluster toward the centre-bottom (the card hangs from a branch)
    const cx = (0.5 + rng.gauss(0, 0.20)) * size;
    const cy = (0.5 + rng.gauss(0, 0.22)) * size;
    const L = size * rng.range(0.09, 0.20);
    const Wd = L * rng.range(0.30, 0.52);
    const ang = rng() * 6.283;
    const ca = Math.cos(ang), sa = Math.sin(ang);
    const age = rng();
    const tilt = rng.range(-1, 1);
    const curl = rng.range(-0.5, 0.5);

    const R = L + 2;
    for (let y = Math.floor(cy - R); y <= Math.ceil(cy + R); y++) {
      for (let x = Math.floor(cx - R); x <= Math.ceil(cx + R); x++) {
        const px = x - cx, py = y - cy;
        // rotate into leaf space
        let lx = px * ca + py * sa;      // along the leaf
        let ly = -px * sa + py * ca;     // across
        // curl the leaf so it isn't a flat oval
        ly += curl * (lx / L) * (lx / L) * Wd * 0.8;
        const t = (lx / L) * 0.5 + 0.5;   // 0 base, 1 tip
        if (t < 0 || t > 1) continue;
        // width profile: broad in the middle, pointed at the tip, narrow at base
        const prof = Math.sin(Math.PI * Math.pow(t, 0.75)) * (1 - Math.pow(t, 4) * 0.55);
        const halfW = Wd * prof;
        if (halfW < 0.3) continue;
        const q = Math.abs(ly) / halfW;
        if (q > 1) continue;
        // serrated margin
        const serr = 1 - 0.10 * Math.abs(Math.sin(t * 34));
        if (q > serr) continue;
        const i = (((y % size) + size) % size) * size + (((x % size) + size) % size);
        const cover = 1 - smoothstep(0.86, 1.0, q / serr);
        if (cover <= leafMask[i] * 0.9 && leafMask[i] > 0.5) continue;
        leafMask[i] = Math.max(leafMask[i], cover);
        // midrib + lateral veins
        const rib = 1 - smoothstep(0.0, 0.09, q);
        const lat = clamp01(1 - Math.abs(Math.sin(t * 26 + Math.abs(ly) * 0.35)) * 6) * (1 - q * 0.5);
        veinF[i] = Math.max(veinF[i], rib * 0.9 + lat * 0.5);
        ageF[i] = age;
        normTilt[i] = tilt * (1 - q);
        thinF[i] = Math.max(thinF[i], smoothstep(0.55, 1.0, q));
      }
    }
  }

  // A few twigs so the card is not a floating leaf soup.
  const twig = newBuf(size);
  for (let k = 0; k < 4; k++) {
    let x = rng() * size, y = rng.range(0, size * 0.3), dir = Math.PI * 0.5 + rng.gauss(0, 0.5);
    for (let j = 0; j < 12; j++) {
      const nx = x + Math.cos(dir) * size / 22, ny = y + Math.sin(dir) * size / 22;
      line(twig, size, x, y, nx, ny, Math.max(1, size / 200) * (1 - j / 14), 1, 'max', 1.6);
      x = nx; y = ny; dir += rng.gauss(0, 0.14);
    }
  }

  // Height: each leaf is domed with a proud midrib; twigs are cylinders.
  for (let i = 0; i < s.h.length; i++) {
    s.h[i] = 0.5 + leafMask[i] * 0.06 + veinF[i] * 0.05 + normTilt[i] * 0.05 + twig[i] * 0.10;
  }
  blur(s.h, size, Math.max(1, size / 300), 1);

  // Colour: a dusty Mediterranean/arid green — olive and sage, not lush jungle
  // green. Older leaves go yellow then brown at the margins, and everything is
  // dulled by dust, which is essential for the war-torn desert palette.
  const LEAF = makeRamp([
    [0.0, [0.16, 0.21, 0.10]],
    [0.30, PAL.foliageLo],
    [0.62, [0.33, 0.40, 0.19]],
    [0.85, PAL.foliageHi],
    [1.0, [0.62, 0.58, 0.28]],
  ]);
  const dustN = newBuf(size);
  fill(dustN, size, (u, v) => noise.fbm01(u, v, 9, 4, 0.6));
  const cA = [0, 0, 0];
  for (let i = 0; i < s.r.length; i++) {
    const m = leafMask[i];
    LEAF(cA, clamp01(ageF[i] * 0.85 + (dustN[i] - 0.5) * 0.3));
    let r = cA[0], g = cA[1], b = cA[2];
    // veins are paler and slightly yellower
    r = lerp(r, r * 1.35 + 0.06, veinF[i] * 0.55);
    g = lerp(g, g * 1.30 + 0.06, veinF[i] * 0.55);
    b = lerp(b, b * 1.10, veinF[i] * 0.55);
    // thin margins scatter light: lighter and yellower. This plus the emissive
    // back-scatter below is the cheap stand-in for real subsurface transmission.
    r = lerp(r, 0.52, thinF[i] * 0.35);
    g = lerp(g, 0.54, thinF[i] * 0.35);
    b = lerp(b, 0.22, thinF[i] * 0.35);
    // dust film
    const d = dustN[i] * 0.35;
    r = lerp(r, PAL.dust[0], d * 0.35); g = lerp(g, PAL.dust[1], d * 0.35); b = lerp(b, PAL.dust[2], d * 0.35);
    // twigs
    r = lerp(r, 0.26, twig[i] * 0.9); g = lerp(g, 0.20, twig[i] * 0.9); b = lerp(b, 0.13, twig[i] * 0.9);
    s.r[i] = r; s.g[i] = g; s.b[i] = b;
    // Leaf cuticle is glossy on young leaves, matte and dusty on old ones —
    // driven by the same age field as the colour.
    s.ro[i] = clamp(0.42 + ageF[i] * 0.34 + dustN[i] * 0.20 + thinF[i] * 0.10, 0.28, 0.95);
    s.me[i] = 0;
    a[i] = clamp01(Math.max(m, twig[i]));
  }

  // Back-scatter fake: an emissive map tinted to the leaf colour at very low
  // intensity, strongest at the thin margins. It is not physically correct
  // (it is view- and light-independent) but at the distances foliage is seen it
  // reads as light bleeding through the leaf and stops the cards going black in
  // shadow, which is the actual failure mode.
  const em = s.emissive(0);
  for (let i = 0; i < em.length; i++) {
    em[i] = clamp01((0.28 + thinF[i] * 0.9) * a[i] * 0.55);
  }

  // Crisp the alpha for alphaTest, keeping a 1-texel soft edge.
  for (let i = 0; i < a.length; i++) a[i] = clamp01((a[i] - 0.45) * 6 + 0.5);

  s.clampAlbedo(0.03, 0.80);
  return s;
}

// ---------------------------------------------------------------------------
// emissive_warn — hazard-striped emissive panel
// ---------------------------------------------------------------------------
export function emissiveWarn(size, rng, noise) {
  const s = new Surface(size);

  // 45-degree hazard stripes on a steel panel. The panel is real metal with real
  // wear, and only the yellow paint emits — a fully emissive quad reads as a
  // flat card, but an emissive stripe on a lit metal substrate reads as a sign.
  const stripe = newBuf(size);
  fill(stripe, size, (u, v) => {
    const p = (u + v) * 7;
    const fr = p - Math.floor(p);
    return band(0.02, 0.06, 0.48, 0.52, fr);
  });
  // Substrate: thin sheet steel with a fine hammered texture and rolled edges.
  const sheet = newBuf(size);
  fill(sheet, size, (u, v) => noise.fbm01(u, v, Math.max(90, size >> 3), 3, 0.55));
  const frame = newBuf(size);
  fill(frame, size, (u, v) => {
    const e = Math.min(Math.min(u, 1 - u), Math.min(v, 1 - v));
    return 1 - smoothstep(0.03, 0.06, e);
  });

  for (let i = 0; i < s.h.length; i++) {
    s.h[i] = 0.66 + (sheet[i] - 0.5) * 0.020 + stripe[i] * 0.010 + frame[i] * 0.05;
  }
  // Bolt at each corner.
  for (const [cu, cv] of [[0.06, 0.06], [0.94, 0.06], [0.06, 0.94], [0.94, 0.94]]) {
    stamp(s.h, size, cu * size, cv * size, size / 34, 0.86, 'max', 0.9);
    stamp(s.h, size, cu * size, cv * size, size / 90, 0.70, 'min', 0.8);
  }

  // Paint wear: chips on the arrises and a scatter of impacts, revealing steel.
  const arris = edgeWear(s.h, size, Math.max(2, size / 200), 2.2);
  const chips = stains(size, 22, rng, noise, { rMin: size * 0.004, rMax: size * 0.018, amp: 1 });
  contrast(chips, 2.8, 0.55);
  const scuff = scratches(size, 34, size * 0.15, rng, { width: size / 800, amp: 1, curveAmt: 0.2 });
  const bare = newBuf(size);
  for (let i = 0; i < bare.length; i++) bare[i] = clamp01(Math.max(arris[i] * 1.4, chips[i], scuff[i] * 0.7) - 0.08);
  for (let i = 0; i < s.h.length; i++) s.h[i] -= bare[i] * 0.012;

  const grimeF = grunge(size, noise, 7, 5, 0.13);
  const em = s.emissive(0);
  for (let i = 0; i < s.r.length; i++) {
    const st = stripe[i];
    const g = 0.90 + sheet[i] * 0.20;
    // yellow stripe / near-black stripe
    const yr = PAL.hazardYellow[0], yg = PAL.hazardYellow[1], yb = PAL.hazardYellow[2];
    s.r[i] = lerp(0.055, yr, st) * g;
    s.g[i] = lerp(0.052, yg, st) * g;
    s.b[i] = lerp(0.050, yb, st) * g;
    // painted steel: dielectric, semi-gloss, dirtier where the grime sits
    s.ro[i] = clamp(0.42 + grimeF[i] * 0.24 + (1 - sheet[i]) * 0.08, 0.28, 0.85);
    s.me[i] = 0;
    // Only the yellow emits, and it is dimmed by grime and killed by chips.
    em[i] = clamp01(st * (1 - grimeF[i] * 0.45) * (1 - bare[i]));
  }
  // Exposed steel in the chips: metal, cool, moderately smooth.
  s.tintMask([0.50, 0.51, 0.53], bare, 0.88);
  mask(s.ro, 0.42, bare, 0.8);
  mask(s.me, 1.0, bare, 0.9);
  // Rust creeping from the chips.
  const RUST = makeRamp([[0, PAL.rustDark], [0.5, PAL.rustMid], [1, PAL.rustHot]]);
  const rustHalo = blurred(bare, size, Math.max(2, size / 160), 2);
  const rust = newBuf(size);
  for (let i = 0; i < rust.length; i++) rust[i] = clamp01((rustHalo[i] - bare[i] * 0.5) * 1.8 * (0.3 + grimeF[i] * 1.4) - 0.08);
  s.tintRamp(RUST, rust, 0.7);
  mask(s.ro, 0.92, rust, 0.7);
  mask(s.me, 0.06, rust, 0.7);
  for (let i = 0; i < em.length; i++) em[i] *= 1 - clamp01(rust[i]);

  // Grime running down and settling in the frame rebate.
  const wet = drips(size, 24, rng, noise, { len: size * 0.3, width: size / 220, amp: 0.8, sources: [0.97, 0.5] });
  s.tintMask([0.14, 0.13, 0.10], wet, 0.4);
  mask(s.ro, 0.66, wet, 0.35);
  for (let i = 0; i < em.length; i++) em[i] *= 1 - clamp01(wet[i]) * 0.5;
  const crev = crevice(s.h, size, Math.max(3, size / 110), 2.0);
  s.tintMask([0.10, 0.095, 0.085], crev, 0.5);

  s.clampAlbedo(0.035, 0.86);
  return s;
}

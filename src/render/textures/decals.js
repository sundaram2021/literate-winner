// Decals. Three rules, all of them non-negotiable:
//
//  1. A bullet hole is not a dark disc. It is a DARK CRATER CORE, a BRIGHT SPALL
//     RING of pulverised material thrown outward, and RADIAL CRACKING. Miss any
//     of the three and it reads as a sticker.
//  2. It needs a NORMAL MAP. Without one the hole is lit identically to the wall
//     around it and the eye refuses to accept it as depth. With one it catches
//     the sun on its rim and shades its own interior.
//  3. Alpha reaches exactly 0 at the border of the texture, and the colour is
//     premultiplied, so the quad edge can never show as a faint square.

import {
  Surface, newBuf, fill, blur, blurred, stains, cracks, scratches,
  clamp01, clamp, lerp, smoothstep, contrast, levels, mask, normalise,
  crevice, edgeWear, stamp, line, PAL, makeRamp, mixRGB, fillLow,
} from './synth.js';

/** Radial vignette that guarantees alpha == 0 at the texture border. */
function borderFade(size, inner = 0.36, outer = 0.49) {
  const f = newBuf(size);
  fill(f, size, (u, v) => {
    const d = Math.hypot(u - 0.5, v - 0.5);
    return 1 - smoothstep(inner, outer, d);
  });
  return f;
}

// ---------------------------------------------------------------------------
// decal_bullet_concrete
// ---------------------------------------------------------------------------
export function bulletConcrete(size, rng, noise) {
  const s = new Surface(size);
  const a = s.alpha(0);
  const C = size * 0.5;

  // --- Crater. Irregular, not circular: concrete fails in flakes. Built as a
  // warped radial profile so the rim is scalloped.
  const coreR = size * 0.085;
  const crater = newBuf(size);
  fill(crater, size, (u, v) => {
    const dx = u - 0.5, dy = v - 0.5;
    const d = Math.hypot(dx, dy);
    const th = Math.atan2(dy, dx);
    const wob = 1 + noise.fbm(Math.cos(th) * 0.5 + 0.5, Math.sin(th) * 0.5 + 0.5, 6, 3) * 0.42;
    const R = (coreR / size) * wob;
    return 1 - smoothstep(R * 0.55, R * 1.15, d);
  });

  // --- Spall ring: the pulverised, paler material blown out around the hole.
  // Extends much further than the crater and is patchy, with a fractured lip.
  const spall = newBuf(size);
  fill(spall, size, (u, v) => {
    const dx = u - 0.5, dy = v - 0.5;
    const d = Math.hypot(dx, dy);
    const th = Math.atan2(dy, dx);
    const wob = 1 + noise.fbm(Math.cos(th) * 1.3, Math.sin(th) * 1.3, 5, 3) * 0.55;
    const inner = (coreR / size) * 0.7 * wob;
    const outer = (coreR / size) * 3.4 * wob;
    const ring = smoothstep(inner, inner * 1.6, d) * (1 - smoothstep(outer * 0.55, outer, d));
    const patchy = 0.35 + noise.fbm01(u * 3, v * 3, 14, 4, 0.6) * 1.25;
    return clamp01(ring * patchy);
  });

  // --- Radial cracking. Short branching cracks from the rim, plus a couple of
  // long ones — concrete throws these every time.
  const ck = newBuf(size);
  const nSpokes = 9 + rng.int(0, 6);
  for (let k = 0; k < nSpokes; k++) {
    const th = (k / nSpokes) * 6.283 + rng.gauss(0, 0.3);
    const L = coreR * rng.range(1.6, 5.2);
    let x = C + Math.cos(th) * coreR * 0.7, y = C + Math.sin(th) * coreR * 0.7;
    let dir = th;
    const segs = 8;
    for (let j = 0; j < segs; j++) {
      const nx = x + Math.cos(dir) * L / segs, ny = y + Math.sin(dir) * L / segs;
      line(ck, size, x, y, nx, ny, Math.max(0.7, size / 300) * (1 - j / segs * 0.65), 1 - j / segs * 0.6, 'max', 2.2);
      x = nx; y = ny; dir += rng.gauss(0, 0.22);
      if (j === 3 && rng.chance(0.5)) {
        // branch
        let bx = x, by = y, bd = dir + rng.sign() * 0.8;
        for (let m = 0; m < 4; m++) {
          const mx = bx + Math.cos(bd) * L / segs * 0.7, my = by + Math.sin(bd) * L / segs * 0.7;
          line(ck, size, bx, by, mx, my, Math.max(0.6, size / 420), 0.55, 'max', 2.2);
          bx = mx; by = my; bd += rng.gauss(0, 0.25);
        }
      }
    }
  }

  // --- Debris scatter: tiny chips knocked loose, sitting outside the spall ring.
  const debris = newBuf(size);
  for (let k = 0, n = 40; k < n; k++) {
    const th = rng() * 6.283, rr = coreR * rng.range(1.5, 4.6);
    stamp(debris, size, C + Math.cos(th) * rr, C + Math.sin(th) * rr, rng.range(0.7, size / 170), 1, 'max', 1.6);
  }

  // --- Height: deep crater with a proud fractured lip.
  const grain = newBuf(size);
  fill(grain, size, (u, v) => noise.fbm01(u, v, Math.max(60, size >> 2), 3, 0.6));
  for (let i = 0; i < s.h.length; i++) {
    s.h[i] = 0.62
      - crater[i] * crater[i] * 0.62                  // squared: steep-walled pit
      + spall[i] * 0.10                                // thrown material stands proud
      - ck[i] * 0.16
      + debris[i] * 0.07
      + (grain[i] - 0.5) * 0.035;
  }
  // Deepest point offset slightly — the round arrived at an angle.
  stamp(s.h, size, C + coreR * 0.25, C - coreR * 0.15, coreR * 0.55, 0.02, 'min', 0.7);

  // --- Colour. Dark, dusty core; bright pale pulverised ring; grey cracks.
  const fade = borderFade(size, 0.30, 0.46);
  for (let i = 0; i < s.r.length; i++) {
    // start from a neutral so the decal blends against any concrete tone
    let r = 0.56, g = 0.54, b = 0.50;
    const sp = clamp01(spall[i]);
    // pulverised cement: pale, warm-white, chalky
    r = lerp(r, 0.80, sp * 0.85); g = lerp(g, 0.78, sp * 0.85); b = lerp(b, 0.71, sp * 0.85);
    // crater interior: dark, shadowed, with exposed aggregate glints
    const cr = clamp01(crater[i]);
    r = lerp(r, 0.085 + grain[i] * 0.10, cr); g = lerp(g, 0.080 + grain[i] * 0.10, cr); b = lerp(b, 0.075 + grain[i] * 0.09, cr);
    // cracks
    const c = clamp01(ck[i]);
    r = lerp(r, 0.16, c * 0.8); g = lerp(g, 0.155, c * 0.8); b = lerp(b, 0.145, c * 0.8);
    // debris chips are pale
    r = lerp(r, 0.74, debris[i] * 0.6); g = lerp(g, 0.71, debris[i] * 0.6); b = lerp(b, 0.65, debris[i] * 0.6);
    s.r[i] = r; s.g[i] = g; s.b[i] = b;
    // Roughness: pulverised material is maximally rough, crater interior too.
    s.ro[i] = clamp(0.86 + sp * 0.10 + cr * 0.06 - grain[i] * 0.05, 0.6, 0.99);
    s.me[i] = 0;
    // Alpha: the union of everything, faded to zero at the border.
    a[i] = clamp01(Math.max(cr * 1.2, sp * 0.92, c * 0.95, debris[i] * 0.8)) * fade[i];
  }
  // A faint dust halo so the decal does not end abruptly.
  const halo = newBuf(size);
  fill(halo, size, (u, v, x, y, i) => {
    const d = Math.hypot(u - 0.5, v - 0.5);
    return (1 - smoothstep(0.05, 0.34, d)) * (0.25 + noise.fbm01(u * 4, v * 4, 12, 4, 0.6) * 0.8);
  });
  for (let i = 0; i < a.length; i++) a[i] = clamp01(Math.max(a[i], halo[i] * 0.28 * fade[i]));

  s.clampAlbedo(0.04, 0.90);
  return s;
}

// ---------------------------------------------------------------------------
// decal_bullet_metal
// ---------------------------------------------------------------------------
export function bulletMetal(size, rng, noise) {
  const s = new Surface(size);
  const a = s.alpha(0);
  const C = size * 0.5;
  const coreR = size * 0.062;

  // Metal does not pulverise, it TEARS. The hole is smaller and rounder, ringed
  // by petals of torn, upturned, bright bare metal, and surrounded by a heat
  // discolouration halo.
  const hole = newBuf(size);
  fill(hole, size, (u, v) => {
    const d = Math.hypot(u - 0.5, v - 0.5);
    const th = Math.atan2(v - 0.5, u - 0.5);
    const wob = 1 + Math.sin(th * 5 + 1.3) * 0.10 + noise.fbm(Math.cos(th), Math.sin(th), 6, 2) * 0.18;
    const R = (coreR / size) * wob;
    return 1 - smoothstep(R * 0.7, R * 1.1, d);
  });
  // Petals: radial lobes of lifted metal.
  const petals = newBuf(size);
  const nP = 6 + rng.int(0, 4);
  for (let k = 0; k < nP; k++) {
    const th = (k / nP) * 6.283 + rng.gauss(0, 0.22);
    const L = coreR * rng.range(0.9, 2.1);
    const x0 = C + Math.cos(th) * coreR * 0.8, y0 = C + Math.sin(th) * coreR * 0.8;
    const x1 = C + Math.cos(th) * (coreR * 0.8 + L), y1 = C + Math.sin(th) * (coreR * 0.8 + L);
    line(petals, size, x0, y0, x1, y1, coreR * rng.range(0.35, 0.6), 1, 'max', 1.5);
  }
  blur(petals, size, Math.max(1, size / 220), 1);
  // Radial drag gouges where the jacket smeared across the plate.
  const drag = newBuf(size);
  for (let k = 0, n = 16; k < n; k++) {
    const th = rng() * 6.283;
    const r0 = coreR * 0.9, r1 = coreR * rng.range(1.4, 3.6);
    line(drag, size, C + Math.cos(th) * r0, C + Math.sin(th) * r0,
      C + Math.cos(th) * r1, C + Math.sin(th) * r1, Math.max(0.6, size / 420), 1, 'max', 2.2);
  }
  // Heat halo — thin oxide colours: straw, then plum, then blue-grey.
  const heat = newBuf(size);
  fill(heat, size, (u, v) => {
    const d = Math.hypot(u - 0.5, v - 0.5) / (coreR / size);
    const ring = 1 - smoothstep(1.0, 4.2, d);
    return clamp01(ring * (0.4 + noise.fbm01(u * 5, v * 5, 16, 3, 0.6) * 1.2));
  });
  const HEAT = makeRamp([
    [0.0, [0.30, 0.31, 0.34]],
    [0.35, [0.28, 0.26, 0.34]],   // plum
    [0.62, [0.34, 0.29, 0.18]],   // straw
    [1.0, [0.16, 0.17, 0.22]],    // blue-grey right at the hole
  ]);

  const grain = newBuf(size);
  fill(grain, size, (u, v) => noise.fbm01(u, v, Math.max(80, size >> 2), 3, 0.6));
  for (let i = 0; i < s.h.length; i++) {
    s.h[i] = 0.60 - hole[i] * hole[i] * 0.70 + petals[i] * 0.24 - drag[i] * 0.05 + (grain[i] - 0.5) * 0.02;
  }

  const fade = borderFade(size, 0.24, 0.44);
  for (let i = 0; i < s.r.length; i++) {
    const p = clamp01(petals[i]), ho = clamp01(hole[i]), dr = clamp01(drag[i]);
    // torn metal is bright, smooth and fully metallic
    let r = 0.60, g = 0.61, b = 0.63;
    r = lerp(r, 0.055, ho); g = lerp(g, 0.055, ho); b = lerp(b, 0.058, ho);
    s.r[i] = r; s.g[i] = g; s.b[i] = b;
    s.ro[i] = clamp(lerp(0.30, 0.72, 1 - p) - dr * 0.10 + ho * 0.3, 0.14, 0.92);
    s.me[i] = lerp(0.35, 1.0, Math.max(p, dr));
    a[i] = clamp01(Math.max(ho * 1.2, p * 0.95, dr * 0.85, heat[i] * 0.7)) * fade[i];
  }
  s.tintRamp(HEAT, heat, 0.72);
  mask(s.ro, 0.5, heat, 0.4);
  mask(s.me, 0.85, heat, 0.5);
  // dark soot right at the lip
  const soot = newBuf(size);
  fill(soot, size, (u, v) => {
    const d = Math.hypot(u - 0.5, v - 0.5) / (coreR / size);
    return clamp01((1 - smoothstep(0.9, 2.2, d)) * (0.4 + noise.fbm01(u * 6, v * 6, 18, 3, 0.6)));
  });
  s.tintMask([0.05, 0.048, 0.048], soot, 0.55);
  mask(s.ro, 0.88, soot, 0.5);
  mask(s.me, 0.1, soot, 0.5);

  s.clampAlbedo(0.035, 0.88);
  return s;
}

// ---------------------------------------------------------------------------
// decal_blood
// ---------------------------------------------------------------------------
export function bloodDecal(size, rng, noise) {
  const s = new Surface(size);
  const a = s.alpha(0);

  // A blood splatter is directional: a main impact pool, a fan of elongated
  // cast-off droplets travelling one way, and a fine mist beyond them. Radially
  // symmetric blood looks like a red flower.
  const dir = rng() * 6.283;
  const dx = Math.cos(dir), dy = Math.sin(dir);
  const C = size * 0.5;

  const pool = newBuf(size);
  // main body, irregular
  fill(pool, size, (u, v) => {
    const px = u - 0.5, py = v - 0.5;
    const th = Math.atan2(py, px);
    const d = Math.hypot(px, py);
    const along = (px * dx + py * dy);
    const stretch = 1 + clamp01(along * 3.0) * 0.9;
    const wob = 1 + noise.fbm(Math.cos(th) * 1.1, Math.sin(th) * 1.1, 6, 3) * 0.5;
    const R = 0.135 * wob * stretch;
    return 1 - smoothstep(R * 0.72, R, d);
  });
  // fingers running off the pool edge (surface tension)
  for (let k = 0, n = 14; k < n; k++) {
    const th = dir + rng.gauss(0, 1.1);
    const r0 = size * 0.10;
    const L = size * rng.range(0.03, 0.14);
    let x = C + Math.cos(th) * r0, y = C + Math.sin(th) * r0, d2 = th;
    const segs = 6;
    for (let j = 0; j < segs; j++) {
      const nx = x + Math.cos(d2) * L / segs, ny = y + Math.sin(d2) * L / segs;
      line(pool, size, x, y, nx, ny, Math.max(1, size * 0.012) * (1 - j / segs * 0.7), 1, 'max', 1.3);
      x = nx; y = ny; d2 += rng.gauss(0, 0.18);
    }
  }
  // cast-off droplets, elongated in the direction of travel
  const drops = newBuf(size);
  for (let k = 0, n = 90; k < n; k++) {
    const spread = rng.gauss(0, 0.55);
    const th = dir + spread;
    const rr = size * Math.abs(rng.gauss(0, 0.17)) + size * 0.09;
    const cx = C + Math.cos(th) * rr, cy = C + Math.sin(th) * rr;
    const R = Math.max(0.8, Math.abs(rng.gauss(0, size * 0.011)) + size * 0.0035);
    // teardrop: a disc plus a tail pointing outward
    stamp(drops, size, cx, cy, R, 1, 'max', 1.4);
    const tl = R * rng.range(1.5, 5);
    line(drops, size, cx, cy, cx + Math.cos(th) * tl, cy + Math.sin(th) * tl, R * 0.5, 0.9, 'max', 1.8);
  }
  // fine mist
  const mist = newBuf(size);
  for (let k = 0, n = 260; k < n; k++) {
    const th = dir + rng.gauss(0, 0.75);
    const rr = size * (0.12 + Math.abs(rng.gauss(0, 0.20)));
    stamp(mist, size, C + Math.cos(th) * rr, C + Math.sin(th) * rr, Math.max(0.55, size * 0.0022 + Math.abs(rng.gauss(0, size * 0.0022))), 1, 'max', 1.2);
  }
  // gravity runs off the bottom of the pool
  const runs = newBuf(size);
  for (let k = 0, n = 7; k < n; k++) {
    let x = C + rng.gauss(0, size * 0.07), y = C - size * 0.07;
    const L = size * rng.range(0.05, 0.24);
    const segs = 10;
    for (let j = 0; j < segs; j++) {
      const nx = x + rng.gauss(0, 0.8), ny = y - L / segs;
      line(runs, size, x, y, nx, ny, Math.max(0.9, size * 0.008 * (1 - j / segs * 0.7)), 1 - j / segs * 0.5, 'max', 1.6);
      x = nx; y = ny;
    }
    stamp(runs, size, x, y, size * 0.010, 0.9, 'max', 1.4);   // bead at the end
  }

  const all = newBuf(size);
  for (let i = 0; i < all.length; i++) {
    all[i] = clamp01(Math.max(pool[i], drops[i] * 0.98, runs[i] * 0.95, mist[i] * 0.85));
  }

  // Height: blood has real thickness. The pool is domed, the edge has a meniscus
  // ridge, and drying has left a raised rim — that ridge is what makes it look
  // wet rather than painted.
  const thick = blurred(all, size, Math.max(1, size / 120), 2);
  for (let i = 0; i < s.h.length; i++) {
    s.h[i] = 0.5 + all[i] * 0.05 + thick[i] * 0.03;
  }
  // meniscus: bright ring exactly at the alpha edge
  const edgeR = newBuf(size);
  {
    const ab = blurred(all, size, Math.max(1, size / 200), 1);
    for (let i = 0; i < edgeR.length; i++) edgeR[i] = clamp01((ab[i] - all[i]) * 3.4);
  }
  for (let i = 0; i < s.h.length; i++) s.h[i] += edgeR[i] * 0.035;

  // Colour: fresh blood is dark and desaturated in the thick centre (it absorbs
  // its own light) and brighter red at the thin edges. Drying pushes it brown.
  const dry = newBuf(size);
  fillLow(dry, size, 2, (u, v) => noise.fbm01(u, v, 16, 4, 0.6));
  const fade = borderFade(size, 0.36, 0.49);
  const cA = [0, 0, 0];
  for (let i = 0; i < s.r.length; i++) {
    const t = clamp01(all[i]);
    const thin = 1 - clamp01(thick[i] * 1.6);
    mixRGB(cA, PAL.blood, PAL.bloodFresh, thin * 0.75);
    // Drying darkens and browns; the thick centre self-absorbs and goes nearly
    // black, which is where most of the tonal range in a real pool comes from.
    const d = dry[i] * (1 - clamp01(thick[i]) * 0.6);
    const deep = 1 - clamp01(thick[i] * 1.9) * 0.62;   // thick centre -> dark
    s.r[i] = cA[0] * (1 - d * 0.52) * deep;
    s.g[i] = cA[1] * (1 - d * 0.10) * (1 + d * 0.34) * deep;
    s.b[i] = cA[2] * (1 - d * 0.55) * deep;
    // Wet blood is GLOSSY — the wettest (thickest) part is the smoothest, and
    // the dried mist is matte. Correlated with thickness, which also drives the
    // colour, so they can never disagree.
    s.ro[i] = clamp(0.62 - clamp01(thick[i]) * 0.50 + d * 0.22, 0.08, 0.90);
    s.me[i] = 0;
    a[i] = t * fade[i];
  }
  // brighter meniscus and specular rim
  s.tintMask([0.42, 0.10, 0.09], edgeR, 0.4);
  mask(s.ro, 0.14, edgeR, 0.5);

  s.clampAlbedo(0.03, 0.62);
  return s;
}

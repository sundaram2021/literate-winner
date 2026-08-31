// Weapon surfaces. These are viewed at ~20 cm in ADS, which is the closest the
// player ever gets to any texture in the game, so they get the highest
// resolution and the most feature layers.
//
// The three things that make a firearm read as a manufactured object rather than
// a grey box are: (1) machining marks — regular, directional, at a specific
// pitch; (2) holster/handling wear polished BRIGHT on the high points only, and
// nowhere else; (3) two-tone finish, because guns are assembled from parts made
// by different processes.

import {
  Surface, newBuf, fill, blur, blurred, stains, cracks, drips, grunge, scratches,
  clamp01, clamp, lerp, smoothstep, band, contrast, levels, mask, normalise,
  crevice, edgeWear, stamp, rect, line, PAL, makeRamp, mixRGB, fillLow,
} from './synth.js';

// ---------------------------------------------------------------------------
// gun_metal — phosphate / parkerised steel
// ---------------------------------------------------------------------------
export function gunMetal(size, rng, noise) {
  const s = new Surface(size);

  // --- Phosphate tooth. Parkerising is a crystalline conversion coating: a very
  // fine, uniform, slightly sparkly micro-roughness. Two frequencies: the
  // crystal grain itself and a subtle mottling in how thickly it took.
  const tooth = newBuf(size);
  fill(tooth, size, (u, v) => {
    const a = noise.fbm01(u, v, Math.max(160, size >> 1), 2, 0.5);
    const b = noise.ridged(u, v, Math.max(80, size >> 2), 3, 0.5);
    return clamp01(a * 0.62 + b * 0.45);
  });
  const mottle = newBuf(size);
  fillLow(mottle, size, 3, (u, v) => noise.fbm01(u, v, 10, 4, 0.6));

  // --- Machining marks. A receiver is milled, so the surface carries fine
  // parallel tool paths at a regular pitch, plus concentric chatter where a
  // cutter plunged. Both are directional and REGULAR — that regularity is what
  // says "machine" instead of "erosion".
  const millPitch = Math.max(90, size >> 2);
  const mill = newBuf(size);
  fill(mill, size, (u, v) => {
    const p = v * millPitch + noise.fbm(u * 0.6, v * 0.3, 8, 2) * 1.6;
    const fr = p - Math.floor(p);
    const groove = 1 - Math.abs(fr * 2 - 1);
    // amplitude varies along the cut, and cuts are grouped in bands
    const bandK = smoothstep(0.35, 0.65, noise.fbm01(u * 0.5, v * 0.12, 5, 3, 0.6));
    return groove * (0.35 + bandK * 0.9);
  });
  // Broach / drill chatter around a few "features" (pin holes, takedown holes).
  const holes = [];
  for (let k = 0, n = 5; k < n; k++) holes.push([rng(), rng(), rng.range(0.018, 0.04)]);
  const chatter = newBuf(size);
  for (const [hu, hv, hr] of holes) {
    const cx = hu * size, cy = hv * size, R = hr * size;
    for (let ring = 1; ring <= 7; ring++) {
      const rr = R * (1 + ring * 0.28);
      const segs = Math.max(24, Math.round(rr));
      let px = cx + rr, py = cy;
      for (let t = 1; t <= segs; t++) {
        const th = (t / segs) * 6.283;
        const nx = cx + Math.cos(th) * rr, ny = cy + Math.sin(th) * rr;
        line(chatter, size, px, py, nx, ny, Math.max(0.6, size / 900), 0.55 / ring, 'max', 2);
        px = nx; py = ny;
      }
    }
  }

  // --- Height. Base plate, machining, then hard manufactured features: panel
  // lines, a couple of pin holes, and a serrated grip panel.
  for (let i = 0; i < s.h.length; i++) {
    s.h[i] = 0.70
      + (tooth[i] - 0.5) * 0.014
      + (mottle[i] - 0.5) * 0.010
      - mill[i] * 0.012
      - chatter[i] * 0.008;
  }
  // Panel line / seam between upper and lower receiver.
  const pw = Math.max(1, size / 420);
  rect(s.h, size, -2, size * 0.53 - pw, size + 2, size * 0.53 + pw, 0.34, 1.1, 'min');
  // Pin holes: countersunk, with a chamfer that catches light.
  for (const [hu, hv, hr] of holes) {
    const cx = hu * size, cy = hv * size, R = hr * size;
    stamp(s.h, size, cx, cy, R * 1.25, 0.80, 'max', 1.2);   // raised boss
    stamp(s.h, size, cx, cy, R, 0.32, 'min', 0.8);           // bore
    stamp(s.h, size, cx, cy, R * 0.62, 0.20, 'min', 0.6);
  }
  // Serrated / stippled grip panel occupying one region — a real gun has
  // localised texture zones, not uniform noise everywhere.
  const gripZone = newBuf(size);
  rect(gripZone, size, size * 0.06, size * 0.62, size * 0.44, size * 0.95, 1, Math.max(2, size / 120), 'max');
  const serr = newBuf(size);
  const sp = Math.max(4, Math.round(size / 90));
  for (let y = 0; y < size; y += sp) {
    for (let x = 0; x < size; x += sp) {
      stamp(serr, size, x + ((y / sp) & 1 ? sp * 0.5 : 0), y, sp * 0.42, 1, 'max', 1.1);
    }
  }
  for (let i = 0; i < s.h.length; i++) s.h[i] += gripZone[i] * (serr[i] - 0.35) * 0.055;

  // Roll-marked stamping: a raised trademark block. Reads as a manufactured
  // object instantly, and it gives the polish wear something to bite on.
  const stampMark = newBuf(size);
  {
    let gx = size * 0.56;
    const gy = size * 0.20, gh = size * 0.06;
    for (let k = 0; k < 6; k++) {
      const w = size * rng.range(0.022, 0.042);
      rect(stampMark, size, gx, gy, gx + w, gy + gh, 1, Math.max(1, size / 500), 'max');
      rect(stampMark, size, gx + w * 0.28, gy + gh * 0.34, gx + w * 0.72, gy + gh * 0.66, 0, Math.max(1, size / 700), 'mix');
      gx += w + size * 0.011;
    }
    // serial number: a second, smaller line
    let sx = size * 0.58;
    for (let k = 0; k < 7; k++) {
      const w = size * 0.014;
      rect(stampMark, size, sx, size * 0.30, sx + w, size * 0.33, 1, Math.max(1, size / 700), 'max');
      sx += w + size * 0.006;
    }
  }
  for (let i = 0; i < s.h.length; i++) s.h[i] -= stampMark[i] * 0.022;  // stamped IN

  // --- Colour: parkerised grey-black. Genuinely dark (albedo ~0.05–0.10) but
  // never crushed, and metalness is high with a moderately rough finish.
  for (let i = 0; i < s.r.length; i++) {
    const k = 0.80 + tooth[i] * 0.34 + (mottle[i] - 0.5) * 0.20;
    s.r[i] = PAL.phosphate[0] * k;
    s.g[i] = PAL.phosphate[1] * k;
    s.b[i] = PAL.phosphate[2] * k * 1.03;   // a hair cool
    // Phosphate is matte-ish; the machining grooves are rougher still.
    s.ro[i] = clamp(0.46 + (1 - tooth[i]) * 0.14 + mill[i] * 0.10 + (mottle[i] - 0.5) * 0.08, 0.28, 0.78);
    s.me[i] = 1.0;
  }

  // --- Holster wear. The single most important layer. Phosphate rubs off the
  // HIGH POINTS ONLY, revealing bright bare steel underneath — so it is driven
  // strictly by the convex curvature of the height field, gated by a broad
  // "where does this part get handled" mask. Bright AND smooth, because polished
  // steel is both.
  const handled = newBuf(size);
  fillLow(handled, size, 4, (u, v) => {
    const [wu, wv] = noise.warp(u, v, 4, 0.25, 2);
    return clamp01(noise.fbm01(wu, wv, 3, 4, 0.62) * 1.25 - 0.18);
  });
  const highs = edgeWear(s.h, size, Math.max(2, size / 240), 2.6);
  const polish = newBuf(size);
  for (let i = 0; i < polish.length; i++) {
    polish[i] = clamp01(highs[i] * (0.25 + handled[i] * 1.5) * 1.6 - 0.08);
  }
  contrast(polish, 1.8, 0.35);
  s.tintMask([0.60, 0.61, 0.63], polish, 0.85);
  mask(s.ro, 0.16, polish, 0.80);
  // The transition zone: thinning phosphate goes slightly brown/plum before it
  // gives up entirely. A tiny detail that reads as real at 20 cm.
  const thin = blurred(polish, size, Math.max(2, size / 150), 2);
  const halo = newBuf(size);
  for (let i = 0; i < halo.length; i++) halo[i] = clamp01((thin[i] - polish[i]) * 2.8);
  s.tintMask([0.24, 0.19, 0.18], halo, 0.40);
  mask(s.ro, 0.34, halo, 0.4);

  // --- Handling scratches: fine, mostly along the length of the weapon, with a
  // few deep gouges. Each one exposes bright metal, so bright + smooth again.
  const sc = scratches(size, 104, size * 0.22, rng, {
    angle: 0, spread: 0.55, width: size / 1400, amp: 1, curveAmt: 0.05,
  });
  const gouge = scratches(size, 14, size * 0.3, rng, { width: size / 500, amp: 1, curveAmt: 0.12 });
  for (let i = 0; i < s.h.length; i++) s.h[i] -= (sc[i] * 0.004 + gouge[i] * 0.014);
  s.tintMask([0.58, 0.59, 0.61], sc, 0.5);
  mask(s.ro, 0.22, sc, 0.55);
  s.tintMask([0.66, 0.66, 0.67], gouge, 0.7);
  mask(s.ro, 0.20, gouge, 0.7);

  // --- Carbon fouling: soot builds up around the ejection port and gas system,
  // sooty black, matte, dielectric. Kills metalness where it lies.
  const soot = newBuf(size);
  fillLow(soot, size, 2, (u, v) => {
    const near = 1 - smoothstep(0.0, 0.34, Math.hypot(u - 0.72, v - 0.55));
    const n = noise.fbm01(u * 2, v * 2, 8, 4, 0.6);
    return clamp01(near * (0.35 + n * 1.2) * 1.2 - 0.15);
  });
  s.tintMask([0.045, 0.043, 0.042], soot, 0.75);
  mask(s.ro, 0.90, soot, 0.7);
  mask(s.me, 0.15, soot, 0.65);

  // --- Oil film in the crevices: darker, glossier. Guns are oiled.
  const crev = crevice(s.h, size, Math.max(2, size / 140), 2.2);
  s.tintMask([0.055, 0.055, 0.058], crev, 0.45);
  mask(s.ro, 0.24, crev, 0.55);

  // Dust in the stamped marks so the roll-mark reads.
  s.tintMask([0.30, 0.28, 0.24], stampMark, 0.20);
  mask(s.ro, 0.72, stampMark, 0.35);

  s.clampAlbedo(0.035, 0.80);
  return s;
}

// ---------------------------------------------------------------------------
// gun_polymer — glass-filled nylon furniture
// ---------------------------------------------------------------------------
export function gunPolymer(size, rng, noise) {
  const s = new Surface(size);

  // --- Mould texture. Injection-moulded polymer furniture carries a fine
  // pebble/stipple texture applied to the tool, which is REGULAR in scale but
  // random in placement: worley at a tight frequency is exactly right.
  const pebFreq = Math.max(70, size >> 3);
  const peb = newBuf(size), pebId = newBuf(size);
  {
    const inv = 1 / size;
    for (let y = 0, i = 0; y < size; y++) {
      const v = y * inv;
      for (let x = 0; x < size; x++, i++) {
        const w = noise.worley(x * inv, v, pebFreq, 0.9);
        peb[i] = clamp01(1 - w.f1 / 0.5);
        pebId[i] = w.id;
      }
    }
  }
  const micro = newBuf(size);
  fill(micro, size, (u, v) => noise.fbm01(u, v, Math.max(190, size >> 1), 2, 0.5));

  for (let i = 0; i < s.h.length; i++) {
    s.h[i] = 0.68 + Math.sqrt(peb[i]) * 0.030 * (0.6 + pebId[i] * 0.8) + (micro[i] - 0.5) * 0.006;
  }

  // --- Aggressive checkering on the grip zone, and smooth panels elsewhere.
  const gripZone = newBuf(size);
  rect(gripZone, size, size * 0.10, size * 0.08, size * 0.52, size * 0.62, 1, Math.max(2, size / 90), 'max');
  const check = newBuf(size);
  {
    const pitch = Math.max(5, Math.round(size / 46));
    for (let y = -pitch; y < size + pitch; y += pitch) {
      for (let x = -pitch; x < size + pitch; x += pitch) {
        // diamond pyramids
        stamp(check, size, x, y, pitch * 0.62, 1, 'max', 1.0);
      }
    }
  }
  for (let i = 0; i < s.h.length; i++) s.h[i] += gripZone[i] * (check[i] - 0.4) * 0.055;

  // --- Mould lines: the parting line of the tool leaves a fine raised ridge,
  // and ejector pin marks leave shallow circular witnesses. Nothing says
  // "injection moulded part" faster.
  const mw = Math.max(1, size / 500);
  rect(s.h, size, -2, size * 0.50 - mw, size + 2, size * 0.50 + mw, 0.76, 1.0, 'max');
  rect(s.h, size, size * 0.78 - mw, -2, size * 0.78 + mw, size + 2, 0.75, 1.0, 'max');
  const ejector = newBuf(size);
  for (let k = 0; k < 6; k++) {
    const cx = rng() * size, cy = rng() * size, R = size / 26;
    stamp(s.h, size, cx, cy, R, 0.665, 'mix', 1.0);
    stamp(ejector, size, cx, cy, R, 1, 'max', 1.6);
  }
  // Sink marks: shallow dishing over internal ribs — very subtle, very real.
  const sink = newBuf(size);
  fillLow(sink, size, 2, (u, v) => {
    const p = u * 7 + noise.fbm(u, v, 5, 2) * 0.6;
    const fr = p - Math.floor(p);
    return (1 - Math.abs(fr * 2 - 1)) * smoothstep(0.3, 0.7, noise.fbm01(u * 0.5, v * 0.5, 4, 3, 0.6));
  });
  for (let i = 0; i < s.h.length; i++) s.h[i] -= sink[i] * 0.010;

  // Ventilation slots on the handguard region — real geometry cues in the map.
  for (let k = 0; k < 4; k++) {
    const y0 = size * (0.68 + k * 0.075);
    rect(s.h, size, size * 0.58, y0, size * 0.94, y0 + size * 0.030, 0.20, Math.max(1, size / 300), 'min');
  }

  // --- Colour: matte black glass-filled nylon is never pure black — it is a
  // very dark warm grey with a slight sheen and a faint speckle from the glass
  // fibre. Two-tone: the grip panel is fractionally different (different mould
  // batch), which is the kind of asymmetry that reads as manufactured.
  const batch = newBuf(size);
  fillLow(batch, size, 4, (u, v) => noise.fbm01(u, v, 5, 3, 0.6));
  const fibre = newBuf(size);
  fill(fibre, size, (u, v) => clamp01((noise.fbm01(u, v, Math.max(140, size >> 1), 2, 0.55) - 0.62) * 4));
  for (let i = 0; i < s.r.length; i++) {
    const base = PAL.polymer;
    const k = 0.85 + peb[i] * 0.22 + (batch[i] - 0.5) * 0.14 + gripZone[i] * 0.06;
    s.r[i] = base[0] * k; s.g[i] = base[1] * k; s.b[i] = base[2] * k * 0.98;
    // Polymer is a dielectric with a faint sheen: the pebble crowns are
    // burnished by the tool and are the smoothest part of the surface.
    s.ro[i] = clamp(0.62 - peb[i] * 0.18 + (1 - micro[i]) * 0.08 + (batch[i] - 0.5) * 0.06, 0.30, 0.88);
    s.me[i] = 0.0;
  }
  // Glass fibre glints: tiny lighter, smoother specks.
  s.tintMask([0.40, 0.40, 0.38], fibre, 0.30);
  mask(s.ro, 0.34, fibre, 0.45);

  // --- Handling polish. Polymer does not chip like paint, it BURNISHES: the
  // stipple gets flattened and shiny where hands and slings rub. So the wear
  // layer here lowers height, lowers roughness, and raises value only slightly.
  const handled = newBuf(size);
  fillLow(handled, size, 4, (u, v) => {
    const [wu, wv] = noise.warp(u, v, 4, 0.22, 2);
    return clamp01(noise.fbm01(wu, wv, 3, 4, 0.6) * 1.3 - 0.22);
  });
  const highs = edgeWear(s.h, size, Math.max(2, size / 260), 2.4);
  const burnish = newBuf(size);
  for (let i = 0; i < burnish.length; i++) burnish[i] = clamp01(highs[i] * (0.2 + handled[i] * 1.6) * 1.5 - 0.06);
  for (let i = 0; i < s.h.length; i++) s.h[i] -= burnish[i] * 0.010;
  s.tintMask([0.20, 0.20, 0.19], burnish, 0.42);
  mask(s.ro, 0.24, burnish, 0.72);

  // Scuffs and scrapes: light grey where the polymer has been abraded white.
  const scuff = scratches(size, 70, size * 0.14, rng, { width: size / 1100, amp: 1, curveAmt: 0.2 });
  const deep = scratches(size, 10, size * 0.2, rng, { width: size / 420, amp: 1, curveAmt: 0.1 });
  for (let i = 0; i < s.h.length; i++) s.h[i] -= deep[i] * 0.012;
  s.tintMask([0.36, 0.36, 0.34], scuff, 0.30);
  mask(s.ro, 0.74, scuff, 0.4);
  s.tintMask([0.46, 0.46, 0.43], deep, 0.55);
  mask(s.ro, 0.80, deep, 0.5);

  // Dust and carbon in every valley of the stipple and every checker root.
  const crev = crevice(s.h, size, Math.max(2, size / 130), 2.2);
  s.tintMask([0.14, 0.13, 0.115], crev, 0.35);
  mask(s.ro, 0.88, crev, 0.45);
  const dust = newBuf(size);
  fillLow(dust, size, 2, (u, v) => noise.fbm01(u, v, 7, 4, 0.6));
  for (let i = 0; i < dust.length; i++) dust[i] = clamp01(crev[i] * (0.4 + dust[i] * 1.2));
  s.tintMask(PAL.dust, dust, 0.16);

  // Ejector witness marks stay faintly visible.
  s.tintMask([0.22, 0.22, 0.21], ejector, 0.18);
  mask(s.ro, 0.46, ejector, 0.3);

  s.clampAlbedo(0.03, 0.72);
  return s;
}

// ---------------------------------------------------------------------------
// gun_wood — oiled hardwood furniture with heat discolouration
// ---------------------------------------------------------------------------
export function gunWood(size, rng, noise) {
  const s = new Surface(size);

  // Dense hardwood: tight, wandering grain with visible pores and ray fleck.
  const grain = newBuf(size), pores = newBuf(size), fleck = newBuf(size);
  fill(grain, size, (u, v) => {
    // strong warp along the length so the grain flows like real stock
    const wu = u + noise.fbm(u * 1.6, v * 0.3, 6, 3) * 0.09;
    const fmod = 1 + noise.fbm(wu, v * 0.4, 3, 2) * 0.3;
    const t = wu * 44 * fmod + noise.fbm(wu * 4, v * 1.5, 10, 3) * 0.8;
    const fr = t - Math.floor(t);
    return clamp01(smoothstep(0, 0.26, fr) * (1 - smoothstep(0.70, 1.0, fr)));
  });
  fill(pores, size, (u, v) => clamp01((noise.fbm01(u * 1.0, v * 0.10, Math.max(120, size >> 2), 2, 0.55) - 0.58) * 4));
  fill(fleck, size, (u, v) => clamp01((noise.fbm01(u * 0.2, v * 2.5, Math.max(40, size >> 4), 3, 0.55) - 0.55) * 3));

  for (let i = 0; i < s.h.length; i++) {
    s.h[i] = 0.72 - pores[i] * 0.030 + (grain[i] - 0.5) * 0.008 + (fleck[i]) * 0.004;
  }
  // Checkering panel on the grip — cut, not moulded, so it is sharper and
  // slightly irregular, and the diamond points get worn flat by handling.
  const gripZone = newBuf(size);
  rect(gripZone, size, size * 0.08, size * 0.55, size * 0.46, size * 0.94, 1, Math.max(2, size / 110), 'max');
  const diamonds = newBuf(size);
  {
    const pitch = Math.max(5, Math.round(size / 40));
    for (let y = -pitch; y < size + pitch; y += pitch) {
      for (let x = -pitch; x < size + pitch; x += pitch) {
        const jx = x + rng.gauss(0, pitch * 0.06), jy = y + rng.gauss(0, pitch * 0.06);
        stamp(diamonds, size, jx, jy, pitch * 0.58, 1, 'max', 0.85);
      }
    }
  }
  for (let i = 0; i < s.h.length; i++) s.h[i] += gripZone[i] * (diamonds[i] - 0.42) * 0.075;

  // Dents and dings — wood furniture on a service weapon is beaten up.
  for (let k = 0, n = 9; k < n; k++) {
    const cx = rng() * size, cy = rng() * size, R = rng.range(size / 180, size / 55);
    stamp(s.h, size, cx, cy, R, 0.68, 'mix', 1.1);
    stamp(s.h, size, cx, cy, R * 1.5, 0.735, 'max', 2.2);
  }

  // Colour: oiled walnut — deep, warm, reddish, with the grain reading as
  // alternating value and the pores as dark flecks.
  const RAMP = makeRamp([
    [0.0, [0.11, 0.062, 0.036]],
    [0.28, [0.22, 0.115, 0.062]],
    [0.60, [0.34, 0.185, 0.098]],
    [0.85, [0.45, 0.27, 0.152]],
    [1.0, [0.54, 0.36, 0.22]],
  ]);
  const figure = newBuf(size);
  fillLow(figure, size, 4, (u, v) => noise.fbm01(u, v, 3, 4, 0.62));
  const cA = [0, 0, 0];
  for (let i = 0; i < s.r.length; i++) {
    const t = clamp01(grain[i] * 0.62 + figure[i] * 0.42 - pores[i] * 0.5 + fleck[i] * 0.2);
    RAMP(cA, t);
    s.r[i] = cA[0]; s.g[i] = cA[1]; s.b[i] = cA[2];
    // Oil finish: fairly smooth, but the open pores stay matte, and the grain
    // ridges take the polish. Correlated with the same fields as the colour.
    s.ro[i] = clamp(0.44 + pores[i] * 0.34 - grain[i] * 0.06 + (1 - figure[i]) * 0.08, 0.24, 0.88);
    s.me[i] = 0;
  }

  // Handling polish: the high points of the grip and the whole comb go glossy
  // and slightly darker (oil and skin build-up), which is the opposite of metal.
  const handled = newBuf(size);
  fillLow(handled, size, 4, (u, v) => {
    const [wu, wv] = noise.warp(u, v, 4, 0.24, 2);
    return clamp01(noise.fbm01(wu, wv, 3, 4, 0.6) * 1.3 - 0.2);
  });
  const highs = edgeWear(s.h, size, Math.max(2, size / 240), 2.4);
  const polish = newBuf(size);
  for (let i = 0; i < polish.length; i++) polish[i] = clamp01(highs[i] * (0.2 + handled[i] * 1.6) * 1.5 - 0.06);
  s.tintMask([0.19, 0.105, 0.058], polish, 0.35);
  mask(s.ro, 0.20, polish, 0.78);
  // Worn-through finish on the sharpest edges: bare, pale, dry wood.
  const bare = newBuf(size);
  for (let i = 0; i < bare.length; i++) bare[i] = clamp01(highs[i] * 2.0 - 0.55);
  s.tintMask([0.52, 0.41, 0.28], bare, 0.45);
  mask(s.ro, 0.90, bare, 0.6);

  // --- Heat discolouration. This is the handguard: it sits over the barrel, so
  // one end is scorched. A blue-black-to-amber gradient with soot on top — the
  // detail that separates a handguard from a plank.
  const heat = newBuf(size);
  fillLow(heat, size, 2, (u, v) => {
    const along = 1 - smoothstep(0.05, 0.62, v);
    return clamp01(along * (0.45 + noise.fbm01(u, v, 18, 4, 0.6) * 1.1) * 1.25 - 0.12);
  });
  const HEAT = makeRamp([
    [0.0, [0.30, 0.17, 0.09]],
    [0.35, [0.22, 0.115, 0.055]],
    [0.65, [0.13, 0.075, 0.05]],
    [1.0, [0.055, 0.045, 0.045]],
  ]);
  s.tintRamp(HEAT, heat, 0.80);
  mask(s.ro, 0.86, heat, 0.55);
  // Charring: a scatter of actual scorch spots with raised, cracked crust.
  const char = stains(size, 8, rng, noise, { rMin: size * 0.01, rMax: size * 0.05, amp: 1, warpAmt: 0.8 });
  for (let i = 0; i < char.length; i++) char[i] = clamp01(char[i] * heat[i] * 1.6);
  const charCrack = cracks(size, 8, rng, { len: size * 0.12, width: size / 900, amp: 1, wander: 0.6, branch: 0.6, depth: 2 });
  for (let i = 0; i < s.h.length; i++) s.h[i] -= charCrack[i] * char[i] * 0.02;
  s.tintMask([0.05, 0.045, 0.042], char, 0.7);
  mask(s.ro, 0.95, char, 0.75);

  // Oil in the pores and checker roots; grime everywhere it can hide.
  const crev = crevice(s.h, size, Math.max(2, size / 120), 2.2);
  s.tintMask([0.075, 0.045, 0.028], crev, 0.45);
  mask(s.ro, 0.30, crev, 0.4);
  const dust = newBuf(size);
  fillLow(dust, size, 2, (u, v) => noise.fbm01(u, v, 8, 4, 0.6));
  for (let i = 0; i < dust.length; i++) dust[i] = clamp01(crev[i] * (0.35 + dust[i] * 1.3));
  s.tintMask(PAL.dust, dust, 0.14);

  s.clampAlbedo(0.035, 0.78);
  return s;
}

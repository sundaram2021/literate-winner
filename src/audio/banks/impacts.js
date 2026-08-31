// ---------------------------------------------------------------------------
// src/audio/banks/impacts.js — bullet impacts per surface, ricochets, flybys,
// flesh hits.
//
// A bullet impact is THREE things and the surface decides the ratio:
//
//   A. CONTACT TRANSIENT — the projectile arriving. Short, broadband, and its
//      brightness is the hardness of the material. Concrete is a crack, sand has
//      essentially none.
//   B. MATERIAL RESPONSE — how the object rings. This is the *identity* layer
//      and it is MODAL: a handful of inharmonic resonances, each with its own
//      decay. Metal = long decays + high inharmonic partials. Wood = short
//      decays + a hollow 200-600 Hz cluster. Concrete = almost no ringing.
//      This is why "pitch-shifted noise burst" impacts always sound cheap: real
//      materials have pitch, and it isn't harmonic.
//   C. EJECTA — debris, grit, dust, splinters, glass tinkle, water droplets.
//      Sparse impulse noise spread over 50-400 ms. This layer is what makes an
//      impact feel like it happened to a real object with stuff on it.
//
// The partial ratio sets below are NOT harmonic series. Plates and blocks have
// modes at ratios like 1 : 1.59 : 2.14 : 2.65 (roughly Chladni-plate-ish), and
// using 1:2:3 immediately reads as a synthesiser.
// ---------------------------------------------------------------------------

import {
  SR, makeSeed, mono, white, pink, sparse, biquad, biquadMod, envAD, envFn,
  osc, sweepSine, addInto, scale, drive, compress, fadeOut, dcBlock,
  m1, burst, exciter, modal, resonate, normPeak, tailNoise, whine, comb, finish, copyOf,
} from '../synth.js';

/* ========================================================================== */
/* surface acoustics table                                                    */
/* ========================================================================== */
//
//  transHz / transQ / transDecay / transGain   contact transient (layer A)
//  modeF, modes[[mul, decay, gain]], modeGain  material response (layer B)
//  thudHz / thudDecay / thudGain               the low "mass" of the impact
//  grit{density, hz, len, gain, source}        ejecta (layer C)
//  dust{hz, len, gain}                         slow airborne settle
//  dur                                          buffer length

const SURFACES = {
  // Dry, hard, almost no ring — the ring is replaced by GRIT. Concrete impacts
  // are 80% transient + spall.
  concrete: {
    dur: 0.36, transHz: 2600, transQ: 0.7, transDecay: 0.0023, transGain: 1.0, transType: 'hp',
    modeF: 640, modes: [[1, 0.014, 1], [1.62, 0.009, 0.5], [2.31, 0.006, 0.3]], modeGain: 0.22,
    thudHz: 132, thudDecay: 0.020, thudGain: 0.26,
    grit: { density: 0.030, hz: 3100, len: 0.15, gain: 0.78, q: 1.1 },
    dust: { hz: 5200, len: 0.30, gain: 0.10 },
  },
  brick: {
    dur: 0.36, transHz: 2100, transQ: 0.7, transDecay: 0.0027, transGain: 0.92, transType: 'hp',
    modeF: 430, modes: [[1, 0.020, 1], [1.58, 0.012, 0.55], [2.29, 0.008, 0.32]], modeGain: 0.34,
    thudHz: 118, thudDecay: 0.026, thudGain: 0.30,
    grit: { density: 0.040, hz: 2400, len: 0.19, gain: 0.86, q: 1.0 },
    dust: { hz: 4200, len: 0.34, gain: 0.14 },
  },
  // Soft, crumbly, DUSTY. No crack at all — a punch through into a cavity.
  plaster: {
    dur: 0.40, transHz: 1100, transQ: 0.8, transDecay: 0.0032, transGain: 0.52, transType: 'bp',
    modeF: 290, modes: [[1, 0.028, 1], [1.71, 0.016, 0.4]], modeGain: 0.30,
    thudHz: 96, thudDecay: 0.032, thudGain: 0.32,
    grit: { density: 0.055, hz: 1500, len: 0.16, gain: 0.34, q: 0.8 },
    dust: { hz: 3400, len: 0.40, gain: 0.46 },
  },
  // A resonant PING with a clear pitched partial. Long decays, high inharmonic
  // modes. The single most recognisable impact in the game.
  metal: {
    dur: 0.55, transHz: 3400, transQ: 0.7, transDecay: 0.0011, transGain: 0.86, transType: 'hp',
    modeF: 1450, modes: [[1, 0.20, 1], [1.59, 0.14, 0.62], [2.14, 0.10, 0.44],
      [2.65, 0.075, 0.30], [3.41, 0.05, 0.20], [4.62, 0.035, 0.12]], modeGain: 0.72,
    thudHz: 205, thudDecay: 0.014, thudGain: 0.13,
    grit: { density: 0.006, hz: 6200, len: 0.06, gain: 0.16, q: 1.6 },
    dust: null,
  },
  // Structural steel / grate: brighter, longer, and it RATTLES (comb) because a
  // grate is many loose bars.
  steel: {
    dur: 0.72, transHz: 3800, transQ: 0.7, transDecay: 0.0010, transGain: 0.90, transType: 'hp',
    modeF: 2050, modes: [[1, 0.30, 1], [1.51, 0.21, 0.66], [2.08, 0.15, 0.48],
      [2.77, 0.11, 0.32], [3.62, 0.07, 0.22], [5.13, 0.045, 0.14]], modeGain: 0.70,
    thudHz: 260, thudDecay: 0.011, thudGain: 0.11,
    grit: { density: 0.004, hz: 7200, len: 0.05, gain: 0.14, q: 1.8 },
    dust: null, rattle: { delay: 0.0068, fb: 0.55, mix: 0.35, damp: 5200 },
  },
  // A HOLLOW KNOCK: a tight cluster in the 200-700 Hz range with fast decays,
  // plus splinters.
  wood: {
    dur: 0.34, transHz: 1900, transQ: 0.9, transDecay: 0.0020, transGain: 0.70, transType: 'bp',
    modeF: 245, modes: [[1, 0.055, 1], [1.63, 0.038, 0.70], [2.49, 0.026, 0.46],
      [3.71, 0.017, 0.26], [5.2, 0.010, 0.14]], modeGain: 0.66,
    thudHz: 110, thudDecay: 0.022, thudGain: 0.22,
    grit: { density: 0.018, hz: 2800, len: 0.12, gain: 0.58, q: 1.4 },
    dust: { hz: 4000, len: 0.20, gain: 0.08 },
  },
  // A BRIGHT INHARMONIC CLUSTER plus a long tinkle of falling shards. Glass has
  // many closely-spaced high modes — that density is the whole sound.
  glass: {
    dur: 0.85, transHz: 5200, transQ: 0.7, transDecay: 0.0008, transGain: 0.96, transType: 'hp',
    modeF: 3100, modes: [[1, 0.10, 1], [1.27, 0.085, 0.8], [1.71, 0.07, 0.7],
      [2.19, 0.055, 0.55], [2.61, 0.045, 0.45], [3.14, 0.035, 0.35]], modeGain: 0.62,
    thudHz: 340, thudDecay: 0.008, thudGain: 0.07,
    grit: { density: 0.012, hz: 6800, len: 0.55, gain: 0.30, q: 3.2 },
    dust: null, tinkle: true,
  },
  // A SOFT DULL THUD. Sand absorbs everything: no transient, no ring, just a
  // lowpassed puff and a whisper of grains.
  sand: {
    dur: 0.26, transHz: 620, transQ: 0.6, transDecay: 0.0040, transGain: 0.34, transType: 'lp',
    modeF: 0, modes: [], modeGain: 0,
    thudHz: 88, thudDecay: 0.026, thudGain: 0.62,
    grit: { density: 0.070, hz: 1900, len: 0.11, gain: 0.26, q: 0.7 },
    dust: { hz: 2600, len: 0.22, gain: 0.16 },
  },
  sandbag: {
    dur: 0.30, transHz: 780, transQ: 0.7, transDecay: 0.0038, transGain: 0.40, transType: 'lp',
    modeF: 0, modes: [], modeGain: 0,
    thudHz: 78, thudDecay: 0.034, thudGain: 0.72,
    grit: { density: 0.055, hz: 1500, len: 0.14, gain: 0.30, q: 0.8 },
    dust: { hz: 2200, len: 0.26, gain: 0.20 }, fabric: true,
  },
  dirt: {
    dur: 0.30, transHz: 1000, transQ: 0.7, transDecay: 0.0030, transGain: 0.46, transType: 'lp',
    modeF: 0, modes: [], modeGain: 0,
    thudHz: 100, thudDecay: 0.024, thudGain: 0.60,
    grit: { density: 0.045, hz: 2200, len: 0.13, gain: 0.36, q: 0.9 },
    dust: { hz: 3000, len: 0.24, gain: 0.16 },
  },
  gravel: {
    dur: 0.34, transHz: 2200, transQ: 0.8, transDecay: 0.0018, transGain: 0.62, transType: 'bp',
    modeF: 0, modes: [], modeGain: 0,
    thudHz: 112, thudDecay: 0.017, thudGain: 0.24,
    grit: { density: 0.085, hz: 2900, len: 0.20, gain: 0.68, q: 1.5 },
    dust: { hz: 3800, len: 0.22, gain: 0.10 },
  },
  asphalt: {
    dur: 0.32, transHz: 2000, transQ: 0.7, transDecay: 0.0018, transGain: 0.78, transType: 'hp',
    modeF: 480, modes: [[1, 0.012, 1], [1.6, 0.008, 0.4]], modeGain: 0.18,
    thudHz: 120, thudDecay: 0.022, thudGain: 0.28,
    grit: { density: 0.032, hz: 2600, len: 0.14, gain: 0.72, q: 1.0 },
    dust: { hz: 3600, len: 0.24, gain: 0.10 },
  },
  // Splash: a rising-then-falling noise sweep (the cavity opening and closing)
  // plus pitched bubbles, plus droplets landing.
  water: {
    dur: 0.70, transHz: 1400, transQ: 0.8, transDecay: 0.0060, transGain: 0.55, transType: 'bp',
    modeF: 0, modes: [], modeGain: 0,
    thudHz: 150, thudDecay: 0.020, thudGain: 0.30,
    grit: { density: 0.020, hz: 4200, len: 0.40, gain: 0.30, q: 2.6 },
    dust: null, splash: true,
  },
  // Leafy swish: no transient, dense mid-high rustle, a couple of snapped twigs.
  foliage: {
    dur: 0.42, transHz: 2800, transQ: 1.2, transDecay: 0.0035, transGain: 0.30, transType: 'bp',
    modeF: 0, modes: [], modeGain: 0,
    thudHz: 0, thudDecay: 0, thudGain: 0,
    grit: { density: 0.110, hz: 3600, len: 0.34, gain: 0.62, q: 1.2 },
    dust: { hz: 6000, len: 0.30, gain: 0.14 }, twig: true,
  },
  // Tarp / canvas: a flappy low-mid thump with a bit of a snap as it tensions.
  fabric: {
    dur: 0.34, transHz: 1200, transQ: 0.9, transDecay: 0.0028, transGain: 0.46, transType: 'bp',
    modeF: 165, modes: [[1, 0.030, 1], [2.4, 0.014, 0.3]], modeGain: 0.24,
    thudHz: 92, thudDecay: 0.028, thudGain: 0.52,
    grit: { density: 0.030, hz: 2400, len: 0.16, gain: 0.24, q: 0.9 },
    dust: null, fabric: true,
  },
  // Damped, with a tiny suppressed boing. Rubber eats high frequency instantly.
  rubber: {
    dur: 0.28, transHz: 900, transQ: 0.8, transDecay: 0.0030, transGain: 0.40, transType: 'lp',
    modeF: 178, modes: [[1, 0.038, 1], [2.13, 0.018, 0.35]], modeGain: 0.44,
    thudHz: 84, thudDecay: 0.026, thudGain: 0.58,
    grit: { density: 0.008, hz: 1600, len: 0.08, gain: 0.10, q: 0.9 },
    dust: null,
  },
  // WET DULL SLAP. A lowpassed thump for the mass, a short mid "spritz" for the
  // wetness, and a very low thud for the body behind it. No ring whatsoever.
  flesh: {
    dur: 0.34, transHz: 820, transQ: 0.7, transDecay: 0.0035, transGain: 0.50, transType: 'lp',
    modeF: 0, modes: [], modeGain: 0,
    thudHz: 76, thudDecay: 0.030, thudGain: 0.78,
    grit: { density: 0.030, hz: 2000, len: 0.09, gain: 0.30, q: 1.3 },
    dust: null, wet: true,
  },
};

/** Aliases so any surface string from the level or physics resolves to a sound. */
export const SURFACE_ALIAS = {
  concrete_wall: 'concrete', concrete_floor: 'concrete', concrete_rough: 'concrete',
  plaster_wall: 'plaster', metal_painted: 'metal', metal_rusted: 'metal',
  metal_brushed: 'metal', steel_grate: 'steel', wood_plank: 'wood', wood_crate: 'wood',
  glass_dirty: 'glass', glass_broken: 'glass', sand_ground: 'sand', tarp_fabric: 'fabric',
  gun_metal: 'metal', gun_polymer: 'rubber', gun_wood: 'wood',
  cloth: 'fabric', tarp: 'fabric', canvas: 'fabric', mud: 'dirt', grass: 'foliage',
  leaves: 'foliage', body: 'flesh', head: 'flesh', ground: 'dirt', stone: 'concrete',
  tile: 'concrete', iron: 'metal', aluminium: 'metal', default: 'concrete',
};

export const SURFACE_LIST = Object.keys(SURFACES);

/* ========================================================================== */
/* the impact synthesiser                                                     */
/* ========================================================================== */

function impact(S, r) {
  const sr = SR;
  const out = mono(S.dur, sr);

  /* A. contact transient */
  if (S.transGain > 0) {
    const t = mono(0.03, sr);
    white(t, r, 1);
    biquad(t, S.transType, S.transHz * (1 + r.pm(0.10)), S.transQ, sr, 0, 1);
    envAD(t, 0.00008, S.transDecay, sr);
    drive(t, 1.8, 1);
    addInto(out, t, S.transGain);
  }

  /* B. material modal response */
  if (S.modes.length) {
    const ml = Math.min(S.dur, S.modes[0][1] * 8 + 0.03);
    const m = mono(ml, sr);
    const ex = exciter(ml, r, 0.0007, sr);
    modal(m, ex, S.modeF * (1 + r.pm(0.045)), S.modes, r, sr, 0.018, 1);
    normPeak(m, 1);          // see normPeak(): decouples ring time from level
    if (S.rattle) comb(m, S.rattle.delay * (1 + r.pm(0.15)), S.rattle.fb, S.rattle.mix, sr, S.rattle.damp);
    biquad(m, 'hp', 180, 0.707, sr);
    // a short attack window so the modes do not click on
    envAD(m, 0.00012, S.modes[0][1] * 2.2, sr, 0.55);
    addInto(out, m, S.modeGain);
  }

  /* low "mass" thud */
  if (S.thudGain > 0) {
    const tl = Math.min(S.dur, S.thudDecay * 8 + 0.02);
    const th = mono(tl, sr);
    sweepSine(th, S.thudHz * 2.1 * (1 + r.pm(0.06)), S.thudHz * 0.8, 0.45, 0, sr);
    envAD(th, 0.0007, S.thudDecay, sr, 1.1);
    const tn = mono(tl, sr);
    white(tn, r, 1);
    biquad(tn, 'lp', S.thudHz * 4.5, 0.9, sr, 0, 1);
    envAD(tn, 0.0006, S.thudDecay * 1.2, sr);
    addInto(th, tn, 0.7);
    addInto(out, th, S.thudGain);
  }

  /* C. ejecta / grit */
  if (S.grit) {
    const g = mono(S.grit.len, sr);
    sparse(g, r, S.grit.density, 1);
    biquad(g, 'bp', S.grit.hz * (1 + r.pm(0.12)), S.grit.q, sr, 0, 1);
    // grains arrive over time and thin out; the 0.35 exponent front-loads them
    envFn(g, (t01) => Math.pow(1 - t01, 1.7) * (0.35 + 0.65 * Math.min(1, t01 * 14)));
    addInto(out, g, S.grit.gain * 1.4, Math.round(0.0016 * sr));
  }

  /* airborne dust settling */
  if (S.dust) {
    const d = tailNoise(S.dust.len, r, { lo: S.dust.hz * 0.35, hi: S.dust.hz, decay: S.dust.len * 0.30, curve: 1.2 });
    addInto(out, d, S.dust.gain * 1.8, Math.round(0.004 * sr));
  }

  /* surface specials ----------------------------------------------------- */

  if (S.splash) {
    // cavity opening: bandpass sweeping UP then collapsing DOWN
    const sp = mono(0.30, sr);
    white(sp, r, 1);
    biquadMod(sp, 'bp', (t01) => 500 + 2600 * Math.sin(Math.PI * Math.min(1, t01 * 1.6)), 1.6, sr, 32);
    envAD(sp, 0.004, 0.055, sr);
    addInto(sp, mono(0.30, sr), 0);
    addInto(out, sp, 1.5);
    // bubbles: short downward-chirping sines, the classic water cue
    for (let k = 0; k < 5; k++) {
      const bl = 0.05;
      const b = mono(bl, sr);
      const f = r.range(900, 2600);
      sweepSine(b, f, f * 0.55, 1.0, 0, sr);
      envAD(b, 0.0012, 0.012, sr);
      addInto(out, b, r.range(0.06, 0.16), Math.round(r.range(0.05, 0.34) * sr));
    }
  }

  if (S.tinkle) {
    // falling shards: many tiny high modal hits scattered over the tail
    for (let k = 0; k < 8; k++) {
      const sl = 0.10;
      const s = mono(sl, sr);
      const ex = exciter(sl, r, 0.0003, sr);
      modal(s, ex, r.range(2600, 7200), [[1, 0.035, 1], [1.44, 0.024, 0.5], [2.11, 0.015, 0.3]], r, sr, 0.02, 1);
      envAD(s, 0.00006, 0.020, sr);
      addInto(out, s, r.range(0.05, 0.20), Math.round(r.range(0.06, 0.62) * sr));
    }
  }

  if (S.twig) {
    for (let k = 0; k < 2; k++) {
      addInto(out, burst(0.02, r, { type: 'bp', freq: r.range(1800, 3400), Q: 2.2, attack: 0.00006, decay: 0.0035 }),
        r.range(0.12, 0.3), Math.round(r.range(0.01, 0.16) * sr));
    }
  }

  if (S.fabric) {
    // canvas tensioning: a very short mid snap plus a low flap
    addInto(out, burst(0.05, r, { type: 'bp', freq: 780, Q: 0.9, attack: 0.0009, decay: 0.010, source: 'pink' }),
      0.5, Math.round(0.003 * sr));
  }

  if (S.wet) {
    // the "spritz": a mid burst with a fast lowpass collapse. This is what makes
    // a flesh hit read as wet rather than as a pillow.
    const w = mono(0.10, sr);
    white(w, r, 1);
    biquadMod(w, 'lp', (t01) => 3400 * Math.exp(-t01 * 5.5) + 400, 1.4, sr, 24);
    envAD(w, 0.0006, 0.014, sr);
    addInto(out, w, 0.85);
  }

  compress(out, 0.5, 2.6, 0.0018, 0.09, 1.05, sr);
  biquad(out, 'hp', 42, 0.707, sr);
  return out;
}

/* ========================================================================== */
/* ricochet / flyby / body hits                                               */
/* ========================================================================== */

/** Impact + a departing pitch-swept whine. Reads as "that one went somewhere". */
function ricochet(r, baseSurface) {
  const sr = SR;
  const out = mono(0.75, sr);
  const S = SURFACES[baseSurface];
  const imp = impact(S, r);
  addInto(out, imp, 0.85);
  // the whine: starts high (the round is still close and fast), falls as it
  // recedes, and its band narrows as air absorption eats the harmonics
  const w = whine(0.60, r.range(3200, 4600), r.range(620, 980), r, {
    shape: 1.35, vib: 0.035, h2: 0.20, noise: 0.20, attack: 0.006, decay: 0.16,
  });
  biquadMod(w, 'lp', (t01) => 9000 - 7000 * t01, 0.8, sr, 64);
  addInto(out, w, 0.52, Math.round(0.010 * sr));
  compress(out, 0.5, 2.4, 0.003, 0.10, 1.0, sr);
  return out;
}

/**
 * BULLET FLYBY. A round passing within a metre or two: the doppler shift is
 * real and enormous (a 900 m/s round passing at 2 m sweeps its apparent pitch
 * through a factor of ~3 in about 15 ms), so this is built as a genuine
 * two-sided sweep — up on approach, down on recession, amplitude peaking at
 * closest approach. Faking it with a static noise burst loses the whole cue.
 */
function flyby(r, closeness) {
  const sr = SR;
  const dur = 0.26;
  const out = mono(dur, sr);
  const tc = 0.085;              // time of closest approach
  const fHi = r.range(2100, 3200) * (0.8 + closeness * 0.5);
  const fLo = fHi * r.range(0.28, 0.38);

  // The swept band. Approach is compressed in time (it arrives fast), recession
  // is stretched — that asymmetry IS the doppler signature.
  const n = mono(dur, sr);
  white(n, r, 1);
  biquadMod(n, 'bp', (t01) => {
    const t = t01 * dur;
    if (t < tc) return fLo + (fHi - fLo) * Math.pow(t / tc, 0.55);
    return fHi + (fLo * 0.72 - fHi) * Math.pow((t - tc) / (dur - tc), 0.42);
  }, 2.6 + closeness * 2.0, sr, 16);
  // amplitude: sharp rise into closest approach, slower decay away
  envFn(n, (t01) => {
    const t = t01 * dur;
    return t < tc
      ? Math.pow(t / tc, 2.6)
      : Math.exp(-(t - tc) / (0.030 + 0.030 * (1 - closeness)));
  });
  addInto(out, n, 1.0);

  // a tonal core so it whistles rather than hisses
  const s = mono(dur, sr);
  osc(s, (t01) => {
    const t = t01 * dur;
    return t < tc ? fLo + (fHi - fLo) * Math.pow(t / tc, 0.55)
      : fHi + (fLo * 0.72 - fHi) * Math.pow((t - tc) / (dur - tc), 0.42);
  }, 1, sr, 'sine');
  envFn(s, (t01) => {
    const t = t01 * dur;
    return t < tc ? Math.pow(t / tc, 3.2) : Math.exp(-(t - tc) / 0.022);
  });
  addInto(out, s, 0.30 * closeness);

  biquad(out, 'hp', 320, 0.707, sr);
  return out;
}

/** The supersonic crack of a round breaking past. Sharper and scarier than a whiz. */
function nearCrack(r) {
  const sr = SR;
  const out = mono(0.30, sr);
  // the crack itself: 1.5 ms, very bright
  const c = mono(0.02, sr);
  white(c, r, 1);
  biquad(c, 'hp', 2400 * (1 + r.pm(0.1)), 0.7, sr, 0, 2);
  envAD(c, 0.00008, 0.0016, sr);
  drive(c, 2.6, 1);
  addInto(out, c, 1.0);
  // followed immediately by the receding zip
  addInto(out, flyby(r, 0.85), 0.45, Math.round(0.004 * sr));
  // and a short slap off whatever is nearby
  addInto(out, tailNoise(0.22, r, { lo: 500, hi: 4200, decay: 0.045, curve: 1.5 }), 0.5,
    Math.round(0.008 * sr));
  compress(out, 0.55, 2.2, 0.002, 0.08, 1.0, sr);
  return out;
}

/** Bullet into a body. Wetter and lower than the generic flesh surface hit. */
function bodyHit(r, head) {
  const sr = SR;
  const out = mono(head ? 0.45 : 0.36, sr);
  addInto(out, impact(SURFACES.flesh, r), 1.0);
  if (head) {
    // bone: a short, hard, mid-high crack over the wet slap. Inharmonic and
    // heavily damped — skull is dense and does not ring.
    const b = mono(0.09, sr);
    const ex = exciter(0.09, r, 0.0005, sr);
    modal(b, ex, r.range(760, 980), [[1, 0.020, 1], [1.83, 0.012, 0.5], [2.94, 0.007, 0.28]], r, sr, 0.03, 1);
    addInto(b, burst(0.012, r, { type: 'bp', freq: 2600, Q: 1.4, attack: 0.00006, decay: 0.0022 }), 0.8);
    envAD(b, 0.00008, 0.018, sr);
    addInto(out, b, 0.70);
    // and a low-frequency "thock" that makes it feel final
    const t = mono(0.16, sr);
    sweepSine(t, 210, 62, 0.5, 0.2, sr);
    envAD(t, 0.0008, 0.030, sr);
    addInto(out, t, 0.55);
  }
  compress(out, 0.5, 2.4, 0.002, 0.09, 1.0, sr);
  return out;
}

/* ========================================================================== */
/* build                                                                      */
/* ========================================================================== */

export function build(seed = 0x1D9) {
  const entries = [];

  // 4 variants per surface. Impacts are the second-highest-frequency event class
  // after gunshots (a shotgun blast produces 9 of them in one frame), so the
  // round-robin plus +/-6% detune plus per-variant modal detuning inside the
  // synth means no two spall cracks are the same.
  // Variant count follows how much of the level the player will actually shoot.
  // Walls (concrete / brick / plaster) and cover (metal / sandbag / wood) take
  // thousands of rounds; a rubber tyre takes three.
  const IMPACT_VARIANTS = {
    concrete: 5, brick: 5, metal: 5, plaster: 4, steel: 4, wood: 4, sand: 4,
    sandbag: 4, dirt: 4, asphalt: 4, flesh: 4, glass: 3, gravel: 3,
    water: 3, foliage: 3, fabric: 3, rubber: 3,
  };
  for (const key of SURFACE_LIST) {
    const S = SURFACES[key];
    const v = [];
    for (let i = 0; i < (IMPACT_VARIANTS[key] || 4); i++) {
      const r = makeSeed(seed + i * 733 + key.charCodeAt(0) * 41 + key.length * 13);
      v.push(m1(impact(S, r), 0.56, 0.008));
    }
    entries.push({
      name: 'impact_' + key,
      variants: v,
      bus: 'impacts',
      gain: 1.0,
      priority: 4,
      pitchJitter: 0.06,
      gainJitter: 0.16,
      panning: 'equalpower',
      refDist: 3.5, rolloff: 1.5, maxDist: 90,
      sendScale: 0.85,
      duck: 0,
    });
  }

  /* ---- ricochets --------------------------------------------------------- */
  {
    const v = [];
    const bases = ['concrete', 'metal', 'steel', 'brick'];
    for (let i = 0; i < 4; i++) {
      v.push(m1(ricochet(makeSeed(seed + 3300 + i * 271), bases[i % bases.length]), 0.56, 0.02));
    }
    entries.push({
      name: 'ricochet', variants: v, bus: 'impacts', gain: 0.9, priority: 4,
      pitchJitter: 0.08, gainJitter: 0.18, panning: 'equalpower',
      refDist: 4, rolloff: 1.3, maxDist: 110, sendScale: 1.0, duck: 0,
    });
  }

  /* ---- flybys / near misses --------------------------------------------- */
  {
    // 6 variants: this fires constantly while suppressed and is THE combat
    // readability cue. Identical retriggering here would be fatal.
    const v = [];
    for (let i = 0; i < 6; i++) {
      v.push(m1(flyby(makeSeed(seed + 4400 + i * 199), 0.4 + (i % 3) * 0.3), 0.50, 0.012));
    }
    entries.push({
      name: 'bullet_whiz', variants: v, bus: 'impacts', gain: 1.0, priority: 7,
      pitchJitter: 0.10, gainJitter: 0.16, panning: 'hrtf',
      // Flybys are the one high-rate sound worth HRTF: knowing WHERE the round
      // came from is worth the convolution, and they are short.
      refDist: 2.0, rolloff: 1.8, maxDist: 24, sendScale: 0.25, duck: 0.15,
    });

    const c = [];
    for (let i = 0; i < 4; i++) c.push(m1(nearCrack(makeSeed(seed + 5500 + i * 313)), 0.62, 0.015));
    entries.push({
      name: 'bullet_crack', variants: c, bus: 'impacts', gain: 1.0, priority: 8,
      pitchJitter: 0.07, gainJitter: 0.14, panning: 'hrtf',
      refDist: 2.5, rolloff: 1.6, maxDist: 30, sendScale: 0.5, duck: 0.25,
    });
  }

  /* ---- body hits --------------------------------------------------------- */
  {
    const b = [];
    for (let i = 0; i < 4; i++) b.push(m1(bodyHit(makeSeed(seed + 6600 + i * 149), false), 0.54, 0.008));
    entries.push({
      name: 'flesh_hit', variants: b, bus: 'impacts', gain: 1.0, priority: 6,
      pitchJitter: 0.07, gainJitter: 0.14, panning: 'equalpower',
      refDist: 3, rolloff: 1.4, maxDist: 60, sendScale: 0.5, duck: 0,
    });

    const h = [];
    for (let i = 0; i < 3; i++) h.push(m1(bodyHit(makeSeed(seed + 7700 + i * 173), true), 0.62, 0.012));
    entries.push({
      name: 'headshot', variants: h, bus: 'impacts', gain: 1.0, priority: 8,
      pitchJitter: 0.05, gainJitter: 0.10, panning: 'equalpower',
      refDist: 4, rolloff: 1.2, maxDist: 80, sendScale: 0.7, duck: 0,
    });

    // Helmet: a bright metal ping plus a departing ricochet whine. This has to be
    // unmistakable and slightly comic-book — it is a reward sound.
    const hp = [];
    for (let i = 0; i < 3; i++) {
      const r = makeSeed(seed + 8800 + i * 211);
      const sr = SR;
      const out = mono(0.65, sr);
      const ex = exciter(0.5, r, 0.0005, sr);
      modal(out, ex, r.range(2400, 3100), [
        [1, 0.14, 1], [1.57, 0.10, 0.6], [2.19, 0.07, 0.42], [2.94, 0.05, 0.26], [4.1, 0.03, 0.15],
      ], r, sr, 0.02, 1);
      addInto(out, burst(0.012, r, { type: 'hp', freq: 4200, Q: 0.7, attack: 0.00006, decay: 0.0014 }), 0.9);
      const w = whine(0.45, r.range(3600, 4800), r.range(700, 1100), r,
        { shape: 1.3, vib: 0.04, h2: 0.18, noise: 0.18, attack: 0.005, decay: 0.12 });
      addInto(out, w, 0.40, Math.round(0.012 * sr));
      biquad(out, 'hp', 400, 0.707, sr);
      compress(out, 0.5, 2.2, 0.002, 0.1, 1.0, sr);
      hp.push(m1(out, 0.60, 0.02));
    }
    entries.push({
      name: 'helmet_ping', variants: hp, bus: 'impacts', gain: 1.0, priority: 8,
      pitchJitter: 0.06, gainJitter: 0.10, panning: 'equalpower',
      refDist: 4, rolloff: 1.2, maxDist: 90, sendScale: 0.9, duck: 0,
    });
  }

  return entries;
}

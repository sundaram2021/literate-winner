// ---------------------------------------------------------------------------
// src/audio/banks/foley.js — footsteps, cloth, gear, weapon handling, casings,
// grenade handling, player body sounds (breath / pain / heartbeat).
//
// FOOTSTEPS ARE TWO TRANSIENTS, NOT ONE
// A real step is heel-strike then toe-roll, ~35-60 ms apart, and the second one
// is softer and dirtier. Every game that gets footsteps wrong plays a single
// noise blip. Add to that:
//   * per-surface texture (grit / rattle / splash / rustle),
//   * a low "body mass" thud that scales with how hard you land,
//   * left/right variation baked in as a slight spectral and timing difference,
//   * and gear (the sling, the mag pouches) rattling a few ms after the foot.
// AudioSystem picks the pair offset and side, scales gain and brightness for
// walk/run/crouch, and pans by the `side` field the player's camera rig sends.
//
// WEAPON HANDLING is modal metal + spring + a hand/cloth layer. The single most
// important thing here is that mag_in, bolt_release and slide_release are HARD:
// they are the punctuation of a reload and they should make you feel the weapon
// is a machine with mass. A soft click reads as plastic.
// ---------------------------------------------------------------------------

import {
  SR, makeSeed, mono, white, pink, sparse, biquad, biquadMod, envAD, envFn,
  osc, sweepSine, pulseTrain, addInto, scale, drive, compress, softClip,
  fadeOut, fadeIn, m1, s2, burst, exciter, modal, resonate, tailNoise, comb,
  normPeak, finish, copyOf, TAU,
} from '../synth.js';

/* ========================================================================== */
/* footsteps                                                                  */
/* ========================================================================== */

/**
 *  heelHz/heelQ/heelDecay  the boot heel striking — hardness of the surface
 *  toeDelay/toeGain        the roll-through
 *  scuff{hz,q,len,gain}    sole-on-surface friction
 *  tex{...}                surface texture: grit | rattle | splash | rustle
 *  thudHz/thudGain         body mass transmitted into the floor
 *  ring[[mul,dec,gain]]    modal response (metal grate, hollow wood)
 */
const STEPS = {
  concrete: {
    dur: 0.30, heelHz: 1550, heelQ: 0.9, heelDecay: 0.0026, heelGain: 1.0,
    toeDelay: 0.042, toeGain: 0.42,
    scuff: { hz: 2900, q: 0.8, len: 0.055, gain: 0.34 },
    thudHz: 105, thudGain: 0.42, ringF: 0, ring: [],
    grit: { density: 0.014, hz: 3600, len: 0.07, gain: 0.16, q: 1.2 },
  },
  asphalt: {
    dur: 0.30, heelHz: 1250, heelQ: 0.9, heelDecay: 0.0030, heelGain: 0.88,
    toeDelay: 0.045, toeGain: 0.46,
    scuff: { hz: 2200, q: 0.8, len: 0.065, gain: 0.40 },
    thudHz: 98, thudGain: 0.46, ringF: 0, ring: [],
    grit: { density: 0.024, hz: 2800, len: 0.09, gain: 0.24, q: 1.1 },
  },
  // Dense, spiky, long: gravel is almost entirely texture. The step transient is
  // buried inside the crunch, which is exactly right.
  gravel: {
    dur: 0.34, heelHz: 1900, heelQ: 1.1, heelDecay: 0.0020, heelGain: 0.55,
    toeDelay: 0.050, toeGain: 0.70,
    scuff: { hz: 2600, q: 0.9, len: 0.10, gain: 0.30 },
    thudHz: 100, thudGain: 0.34, ringF: 0, ring: [],
    grit: { density: 0.115, hz: 3000, len: 0.17, gain: 0.90, q: 1.5 },
  },
  // No transient at all. Soft, lowpassed, and the grains whisper.
  sand: {
    dur: 0.28, heelHz: 620, heelQ: 0.7, heelDecay: 0.0050, heelGain: 0.36,
    toeDelay: 0.055, toeGain: 0.60,
    scuff: { hz: 1100, q: 0.6, len: 0.10, gain: 0.50 },
    thudHz: 84, thudGain: 0.38, ringF: 0, ring: [],
    grit: { density: 0.090, hz: 1800, len: 0.13, gain: 0.34, q: 0.7 },
  },
  dirt: {
    dur: 0.28, heelHz: 900, heelQ: 0.8, heelDecay: 0.0038, heelGain: 0.52,
    toeDelay: 0.050, toeGain: 0.52,
    scuff: { hz: 1600, q: 0.7, len: 0.085, gain: 0.42 },
    thudHz: 92, thudGain: 0.44, ringF: 0, ring: [],
    grit: { density: 0.055, hz: 2300, len: 0.11, gain: 0.34, q: 0.9 },
  },
  // A steel grate CLANGS and then RATTLES. The comb after the modal bank is the
  // sound of a dozen loose bars, and it is the giveaway detail.
  metal: {
    dur: 0.48, heelHz: 2600, heelQ: 0.9, heelDecay: 0.0016, heelGain: 0.92,
    toeDelay: 0.040, toeGain: 0.38,
    scuff: { hz: 3800, q: 1.0, len: 0.04, gain: 0.20 },
    thudHz: 150, thudGain: 0.26,
    ringF: 780, ring: [[1, 0.16, 1], [1.62, 0.11, 0.6], [2.31, 0.08, 0.4],
      [3.14, 0.055, 0.26], [4.4, 0.035, 0.15]],
    grit: { density: 0.004, hz: 6000, len: 0.04, gain: 0.08, q: 1.6 },
    rattle: { delay: 0.0072, fb: 0.58, mix: 0.32, damp: 4600 },
  },
  // Hollow: a decked walkway or floorboard. Low modal cluster + a creak.
  wood: {
    dur: 0.36, heelHz: 1400, heelQ: 1.0, heelDecay: 0.0026, heelGain: 0.78,
    toeDelay: 0.046, toeGain: 0.40,
    scuff: { hz: 2400, q: 0.8, len: 0.055, gain: 0.26 },
    thudHz: 110, thudGain: 0.44,
    ringF: 175, ring: [[1, 0.070, 1], [1.68, 0.048, 0.6], [2.54, 0.030, 0.34], [3.9, 0.018, 0.18]],
    grit: { density: 0.012, hz: 2700, len: 0.07, gain: 0.14, q: 1.3 },
    creak: true,
  },
  water: {
    dur: 0.55, heelHz: 1300, heelQ: 0.8, heelDecay: 0.0060, heelGain: 0.50,
    toeDelay: 0.060, toeGain: 0.55,
    scuff: { hz: 1800, q: 0.7, len: 0.09, gain: 0.30 },
    thudHz: 130, thudGain: 0.24, ringF: 0, ring: [],
    grit: { density: 0.016, hz: 4400, len: 0.30, gain: 0.24, q: 2.4 },
    splash: true,
  },
  foliage: {
    dur: 0.40, heelHz: 1500, heelQ: 1.1, heelDecay: 0.0035, heelGain: 0.30,
    toeDelay: 0.060, toeGain: 0.60,
    scuff: { hz: 3400, q: 0.9, len: 0.12, gain: 0.36 },
    thudHz: 86, thudGain: 0.22, ringF: 0, ring: [],
    grit: { density: 0.130, hz: 3800, len: 0.26, gain: 0.66, q: 1.1 },
  },
  sandbag: {
    dur: 0.30, heelHz: 760, heelQ: 0.7, heelDecay: 0.0045, heelGain: 0.38,
    toeDelay: 0.055, toeGain: 0.52,
    scuff: { hz: 1300, q: 0.7, len: 0.09, gain: 0.44 },
    thudHz: 80, thudGain: 0.48, ringF: 0, ring: [],
    grit: { density: 0.060, hz: 1700, len: 0.12, gain: 0.30, q: 0.8 },
  },
  glass: {
    dur: 0.42, heelHz: 3200, heelQ: 1.0, heelDecay: 0.0016, heelGain: 0.70,
    toeDelay: 0.045, toeGain: 0.50,
    scuff: { hz: 5200, q: 1.4, len: 0.07, gain: 0.30 },
    thudHz: 120, thudGain: 0.24, ringF: 0, ring: [],
    grit: { density: 0.050, hz: 6400, len: 0.24, gain: 0.55, q: 3.0 },
  },
  rubber: {
    dur: 0.26, heelHz: 700, heelQ: 0.8, heelDecay: 0.0035, heelGain: 0.44,
    toeDelay: 0.045, toeGain: 0.40,
    scuff: { hz: 1500, q: 0.9, len: 0.075, gain: 0.44 },
    thudHz: 88, thudGain: 0.40, ringF: 160, ring: [[1, 0.030, 1], [2.2, 0.014, 0.3]],
    grit: null,
  },
};

export const STEP_LIST = Object.keys(STEPS);

/** Any surface string -> a footstep group we actually synthesised. */
export const STEP_ALIAS = {
  concrete_wall: 'concrete', concrete_floor: 'concrete', concrete_rough: 'concrete',
  plaster: 'concrete', plaster_wall: 'concrete', brick: 'concrete', stone: 'concrete',
  tile: 'concrete', metal_painted: 'metal', metal_rusted: 'metal', metal_brushed: 'metal',
  steel: 'metal', steel_grate: 'metal', iron: 'metal', wood_plank: 'wood',
  wood_crate: 'wood', glass_dirty: 'glass', glass_broken: 'glass',
  sand_ground: 'sand', mud: 'dirt', grass: 'foliage', leaves: 'foliage',
  tarp_fabric: 'sandbag', fabric: 'sandbag', flesh: 'dirt', default: 'concrete',
};

function footstep(S, r, side, gpool) {
  const sr = SR;
  const out = mono(S.dur, sr);
  // Left and right feet are not the same object: a few percent of spectral and
  // timing offset per side, applied consistently, is enough that a run cycle
  // reads as two boots rather than one sample retriggering.
  const sd = side > 0 ? 1.035 : 0.968;

  /* heel strike */
  {
    const h = mono(0.03, sr);
    white(h, r, 1);
    biquad(h, 'bp', S.heelHz * sd * (1 + r.pm(0.07)), S.heelQ, sr, 0, 1);
    envAD(h, 0.00010, S.heelDecay, sr);
    drive(h, 1.6, 1);
    addInto(out, h, S.heelGain);
  }

  /* toe roll — softer, darker, later */
  {
    const t = mono(0.05, sr);
    white(t, r, 1);
    biquad(t, 'bp', S.heelHz * 0.62 * sd, S.heelQ * 0.8, sr, 0, 1);
    envAD(t, 0.0006, S.heelDecay * 3.2, sr);
    addInto(out, t, S.toeGain, Math.round(S.toeDelay * (1 + r.pm(0.14)) * sr));
  }

  /* sole scuff — the friction between the two transients */
  {
    const c = mono(S.scuff.len, sr);
    pink(c, r, 1);
    biquad(c, 'bp', S.scuff.hz * sd * (1 + r.pm(0.10)), S.scuff.q, sr, 0, 1);
    // slow attack: friction builds as weight transfers
    envFn(c, (t01) => Math.min(1, t01 * 6) * Math.pow(1 - t01, 1.6));
    addInto(out, c, S.scuff.gain * 1.6, Math.round(0.006 * sr));
  }

  /* body mass into the floor */
  if (S.thudGain > 0) {
    const tl = 0.10;
    const th = mono(tl, sr);
    sweepSine(th, S.thudHz * 1.8, S.thudHz * 0.85, 0.5, 0, sr);
    envAD(th, 0.0012, 0.018, sr);
    const tn = mono(tl, sr);
    white(tn, r, 1);
    biquad(tn, 'lp', S.thudHz * 5, 0.9, sr, 0, 1);
    envAD(tn, 0.0010, 0.020, sr);
    addInto(th, tn, 0.6);
    addInto(out, th, S.thudGain);
  }

  /* modal ring (grate, floorboard) */
  if (S.ring && S.ring.length) {
    const rl = Math.min(S.dur, S.ring[0][1] * 8 + 0.03);
    const m = mono(rl, sr);
    const ex = exciter(rl, r, 0.0008, sr);
    modal(m, ex, S.ringF * (1 + r.pm(0.04)), S.ring, r, sr, 0.02, 1);
    normPeak(m, 1);
    if (S.rattle) comb(m, S.rattle.delay * (1 + r.pm(0.2)), S.rattle.fb, S.rattle.mix, sr, S.rattle.damp);
    envAD(m, 0.0003, S.ring[0][1] * 2.4, sr, 0.6);
    biquad(m, 'hp', 160, 0.707, sr);
    addInto(out, m, 0.34);
  }

  /* surface texture */
  if (S.grit) {
    const g = mono(S.grit.len, sr);
    sparse(g, r, S.grit.density, 1);
    biquad(g, 'bp', S.grit.hz * sd * (1 + r.pm(0.12)), S.grit.q, sr, 0, 1);
    envFn(g, (t01) => Math.pow(1 - t01, 1.4) * Math.min(1, t01 * 10));
    addInto(out, g, S.grit.gain * 1.3, Math.round(0.002 * sr));
  }

  if (S.splash) {
    const sp = mono(0.28, sr);
    white(sp, r, 1);
    biquadMod(sp, 'bp', (t01) => 600 + 2200 * Math.sin(Math.PI * Math.min(1, t01 * 2.0)), 1.5, sr, 32);
    envAD(sp, 0.004, 0.045, sr);
    addInto(out, sp, 1.2);
    for (let k = 0; k < 4; k++) {
      const b = mono(0.04, sr);
      const f = r.range(1100, 2800);
      sweepSine(b, f, f * 0.6, 1, 0, sr);
      envAD(b, 0.001, 0.009, sr);
      addInto(out, b, r.range(0.05, 0.13), Math.round(r.range(0.05, 0.28) * sr));
    }
  }

  if (S.creak) {
    // Board flex: a slowly-swept resonant band. Sparse enough that it is a
    // detail you notice rather than a tic.
    const c = mono(0.20, sr);
    white(c, r, 1);
    const f0 = r.range(420, 900);
    biquadMod(c, 'bp', (t01) => f0 * (1 + 0.45 * t01), 7, sr, 48);
    envFn(c, (t01) => Math.min(1, t01 * 4) * Math.pow(1 - t01, 2.0));
    addInto(out, c, 0.22 * (r.chance(0.55) ? 1 : 0.25), Math.round(0.03 * sr));
  }

  /* gear: pouches and sling settling a few ms after the foot lands */
  addInto(out, gpool ? gearFrom(gpool, r) : gearTick(r, 1), 0.16,
    Math.round(r.range(0.012, 0.030) * sr));

  compress(out, 0.5, 2.4, 0.003, 0.09, 1.02, sr);
  biquad(out, 'hp', 55, 0.707, sr);
  return out;
}

/* ========================================================================== */
/* cloth / gear primitives                                                    */
/* ========================================================================== */

/** Soft fabric movement: filtered pink noise with a slow bell envelope. */
function clothSwish(r, len = 0.22, hz = 1900, gain = 1) {
  const sr = SR;
  const b = mono(len, sr);
  pink(b, r, 1);
  biquad(b, 'bp', hz * (1 + r.pm(0.15)), 0.7, sr, 0, 2);
  // A bell (not a percussive decay): cloth has no transient, it accelerates and
  // decelerates. Getting this envelope wrong makes cloth sound like a hi-hat.
  envFn(b, (t01) => Math.sin(Math.PI * Math.pow(t01, 0.75)) * (1 - t01 * 0.3));
  return scale(b, gain);
}

/**
 * A couple of small metal/plastic taps: mag pouches, sling swivel, buckles.
 *
 * BOOT-BUDGET NOTE: footsteps alone would call this ~100 times. Since the layer
 * sits 25 dB down under the step transient, a pool of 8 pre-rendered ticks that
 * the steps draw from is indistinguishable from 100 unique ones and saves ~45 ms
 * of the boot budget. Use gearTick() directly where the rattle is the subject
 * (weapon handling, mantling) and gearFrom(pool) where it is a garnish.
 */
function gearTick(r, gain = 1) {
  const sr = SR;
  const b = mono(0.13, sr);
  const n = r.int(2, 4);
  for (let k = 0; k < n; k++) {
    const t = mono(0.05, sr);
    const ex = exciter(0.05, r, 0.0004, sr);
    modal(t, ex, r.range(1600, 4200), [[1, 0.012, 1], [1.71, 0.007, 0.45], [2.6, 0.004, 0.22]], r, sr, 0.03, 1);
    envAD(t, 0.00008, 0.009, sr);
    addInto(b, t, r.range(0.25, 0.7), Math.round(r.range(0, 0.075) * sr));
  }
  biquad(b, 'hp', 700, 0.707, sr);
  return scale(b, gain);
}

/** Pre-render a pool of gear ticks; see the note on gearTick(). */
function gearPool(seed, n = 8) {
  const pool = [];
  for (let i = 0; i < n; i++) pool.push(gearTick(makeSeed(seed + i * 313), 1));
  return pool;
}
function gearFrom(pool, r) { return pool[(r() * pool.length) | 0]; }

/** Metal-on-metal clack: the punctuation of every weapon action. */
function clack(r, hz, decay = 0.014, bright = 1) {
  const sr = SR;
  const b = mono(decay * 8 + 0.02, sr);
  const ex = exciter(b.length / sr, r, 0.0006, sr);
  modal(b, ex, hz * (1 + r.pm(0.05)), [
    [1, decay, 1], [1.59, decay * 0.66, 0.6], [2.14, decay * 0.48, 0.40],
    [2.94, decay * 0.34, 0.24],
  ], r, sr, 0.02, 1);
  normPeak(b, 1);            // ring time and level are independent — see normPeak()
  // the dry contact click on top — this is where the "hard" comes from
  addInto(b, burst(0.010, r, { type: 'bp', freq: hz * 1.6 * bright, Q: 1.5, attack: 0.00006, decay: 0.0016 }), 0.85);
  biquad(b, 'hp', 380, 0.707, sr);
  envAD(b, 0.00006, decay * 2.6, sr, 0.8);
  return b;
}

/** Spring compressing/extending: a filtered noise rasp with a pitch drift. */
function spring(r, len, f0, f1, gain = 1) {
  const sr = SR;
  const b = mono(len, sr);
  white(b, r, 1);
  biquadMod(b, 'bp', (t01) => f0 + (f1 - f0) * t01, 4.5, sr, 48);
  envFn(b, (t01) => Math.min(1, t01 * 8) * Math.pow(1 - t01, 1.2));
  // a faint ringing coil
  const c = mono(len, sr);
  const ex = exciter(len, r, 0.0008, sr);
  resonate(c, ex, (f0 + f1) * 0.5, len * 0.35, 1, sr);
  envFn(c, (t01) => Math.pow(1 - t01, 2));
  addInto(b, c, 0.22);
  return scale(b, gain * 1.6);
}

/** Sliding metal-on-metal friction: bolt travel, pump forend, slide rack. */
function rasp(r, len, hz, q = 2.2, gain = 1) {
  const sr = SR;
  const b = mono(len, sr);
  white(b, r, 1);
  // Amplitude-modulated noise: real sliding friction is not smooth, it stutters.
  envFn(b, (t01, i) => 0.55 + 0.45 * Math.sin(i * 0.021 + Math.sin(i * 0.0037) * 3));
  biquad(b, 'bp', hz * (1 + r.pm(0.10)), q, sr, 0, 2);
  envFn(b, (t01) => Math.sin(Math.PI * Math.pow(t01, 0.8)));
  return scale(b, gain * 1.5);
}

/* ========================================================================== */
/* voiced body sounds (breath, grunts) — no phonemes, just glottis + tract     */
/* ========================================================================== */

/**
 * Breath: turbulent noise through a wide vocal-tract-ish band, with a slow
 * envelope. Inhale sweeps the band UP (the tract opens); exhale sweeps DOWN.
 * Deliberately unvoiced — a pitched breath sounds like a cartoon.
 */
function breath(r, inhale, len, effort) {
  const sr = SR;
  const b = mono(len, sr);
  pink(b, r, 1);
  const f0 = inhale ? 380 : 620;
  const f1 = inhale ? 900 + effort * 500 : 320;
  biquadMod(b, 'bp', (t01) => f0 + (f1 - f0) * Math.pow(t01, inhale ? 0.7 : 1.3),
    1.1 + effort * 0.8, sr, 48);
  // a second formant so it has throat rather than being a hiss
  const b2 = copyOf(b);
  biquad(b2, 'bp', 1450 + effort * 400, 2.2, sr);
  addInto(b, b2, 0.45);
  envFn(b, (t01) => Math.sin(Math.PI * Math.pow(t01, inhale ? 0.85 : 0.7)));
  if (effort > 0.5) {
    // hard breathing gets a little vocal fry — a low, rough voiced component
    const v = mono(len, sr);
    pulseTrain(v, (t01) => (96 + effort * 26) * (1 - 0.12 * t01), r, sr, 0.09, 0.0016, 1);
    biquad(v, 'bp', 520, 1.4, sr, 0, 2);
    biquad(v, 'lp', 2200, 0.7, sr);
    envFn(v, (t01) => Math.sin(Math.PI * t01) * (effort - 0.5) * 1.6);
    addInto(b, v, 0.5);
  }
  biquad(b, 'hp', 190, 0.707, sr);
  return scale(b, 1.4);
}

/**
 * Pain grunt / death gasp. A short voiced burst: glottal pulse train with a
 * falling pitch contour through two formants, plus breath noise. No attempt at
 * a word — a falling-pitch voiced "huh" is a universal pain signal and is fully
 * synthesisable, whereas fake phonemes always sound like a joke.
 */
function grunt(r, opts = {}) {
  const { len = 0.34, f0 = 118, fall = 0.72, F1 = 620, F2 = 1180, effort = 1, sr = SR } = opts;
  const b = mono(len, sr);
  pulseTrain(b, (t01) => f0 * (1 + 0.10 * Math.min(1, t01 * 8)) * (1 - (1 - fall) * t01),
    r, sr, 0.055, 0.0013, 1);
  // vocal tract: two resonances in parallel (formants are parallel, not serial)
  const t1 = copyOf(b), t2 = copyOf(b);
  biquad(t1, 'bp', F1 * (1 + r.pm(0.08)), 5.5, sr);
  biquad(t2, 'bp', F2 * (1 + r.pm(0.08)), 4.5, sr);
  const out = mono(len, sr);
  addInto(out, t1, 1.0);
  addInto(out, t2, 0.55);
  // aspiration
  const asp = mono(len, sr);
  pink(asp, r, 1);
  biquad(asp, 'bp', 1600, 1.0, sr, 0, 2);
  envFn(asp, (t01) => Math.pow(t01, 0.4) * Math.pow(1 - t01, 1.2));
  addInto(out, asp, 0.30 * effort);
  // attack fast, release with a slight throat close
  envFn(out, (t01) => Math.min(1, t01 * 22) * Math.pow(1 - t01, 1.5));
  biquad(out, 'hp', 150, 0.707, sr);
  biquad(out, 'lp', 4200, 0.707, sr);
  compress(out, 0.35, 3.5, 0.004, 0.08, 1.2, sr);
  return out;
}

/* ========================================================================== */
/* build                                                                      */
/* ========================================================================== */

/**
 * @param seed
 * @param part 'core'  footsteps, weapon handling, casings, cloth — needed the
 *                     instant the player can move or shoot.
 *             'extra' melee, movement one-offs, breath / pain / heartbeat — none
 *                     of which can fire in the first second of a match, so they
 *                     stream in during the boot fade.
 *             'all'   both (default).
 */
export function build(seed = 0xF01, part = 'all') {
  const CORE = part !== 'extra';
  const EXTRA = part !== 'core';
  const entries = [];
  const push = (name, variants, o = {}) => entries.push(Object.assign({
    name, variants, bus: 'foley', gain: 1.0, priority: 3,
    pitchJitter: 0.05, gainJitter: 0.12, panning: 'none',
    refDist: 2.5, rolloff: 1.6, maxDist: 40, sendScale: 0.55, duck: 0,
  }, o));

  // Shared by footsteps and by the landing / slide composites in the EXTRA part,
  // so it lives outside both guards.
  const gpool = gearPool(seed + 99);

  /* ---- footsteps ---------------------------------------------------------- */
  // Footsteps retrigger ~3/second while sprinting and are the sound the player
  // hears most in the entire game, so this is where variant count matters most
  // after gunfire. Variant count then follows how much of the level is actually
  // made of the surface: the player spends the whole match on concrete /
  // asphalt / gravel / sand, so those get 4 per foot (8 buffers); a puddle or a
  // pane of broken glass gets 2 per foot, which is plenty for something you
  // cross twice.
  const STEP_VARIANTS = {
    concrete: 4, asphalt: 4, gravel: 4, sand: 4, dirt: 3, metal: 3, wood: 3,
    sandbag: 2, water: 2, foliage: 2, glass: 2, rubber: 2,
  };
  if (CORE) for (const key of STEP_LIST) {
    const S = STEPS[key];
    const v = [];
    for (let i = 0; i < (STEP_VARIANTS[key] || 3); i++) {
      for (const side of [1, -1]) {
        const r = makeSeed(seed + i * 617 + (side > 0 ? 0 : 311) + key.charCodeAt(0) * 29 + key.length);
        v.push(m1(footstep(S, r, side, gpool), 0.40, 0.008));
      }
    }
    push('footstep_' + key, v, {
      priority: 2, pitchJitter: 0.07, gainJitter: 0.18,
      panning: 'equalpower', refDist: 2, rolloff: 1.9, maxDist: 30, sendScale: 0.6,
    });
  }

  /* ---- cloth / gear ------------------------------------------------------ */
  if (CORE) {
    const v = [];
    for (let i = 0; i < 5; i++) {
      const r = makeSeed(seed + 1200 + i * 173);
      const b = clothSwish(r, r.range(0.16, 0.28), r.range(1500, 2600), 1);
      addInto(b, gearTick(r, 0.4), 0.35, Math.round(r.range(0.02, 0.08) * SR));
      v.push(m1(b, 0.24, 0.02));
    }
    push('cloth', v, { priority: 1, gain: 0.85, pitchJitter: 0.09, gainJitter: 0.24, sendScale: 0.3 });

    const g = [];
    for (let i = 0; i < 4; i++) g.push(m1(gearTick(makeSeed(seed + 1400 + i * 131), 1), 0.26, 0.01));
    push('gear_rattle', g, { priority: 1, gain: 0.8, pitchJitter: 0.10, gainJitter: 0.22, sendScale: 0.35 });
  }

  /* ---- weapon handling --------------------------------------------------- */
  //
  // Each of these is a small scene, not a single click. mag_out is "catch
  // releases -> mag slides -> mag clears the well"; the audible sequence is what
  // makes a reload feel mechanical rather than sample-triggered.
  const HANDLE = {
    // the mag catch button: small, plastic-over-metal, very short
    mag_release: (r) => {
      const b = mono(0.12, SR);
      addInto(b, clack(r, 3600, 0.006, 1.1), 0.75);
      addInto(b, burst(0.008, r, { type: 'bp', freq: 5200, Q: 2.0, attack: 0.00005, decay: 0.0012 }), 0.5);
      return m1(b, 0.34, 0.008);
    },
    // mag leaving the well: friction, then the body clearing, then a hand tap
    mag_out: (r) => {
      const b = mono(0.32, SR);
      addInto(b, rasp(r, 0.085, 1700, 1.8, 0.55), 1.0, Math.round(0.004 * SR));
      addInto(b, clack(r, 1500, 0.010, 0.9), 0.45, Math.round(0.070 * SR));
      addInto(b, clothSwish(r, 0.14, 2100, 0.55), 0.8, Math.round(0.085 * SR));
      addInto(b, gearTick(r, 0.5), 0.5, Math.round(0.13 * SR));
      return m1(b, 0.36, 0.02);
    },
    // fresh mag seating: rasp in, then a HARD clack. This is the money sound of
    // a reload; it must have low-frequency weight, not just a click.
    mag_in: (r) => {
      const b = mono(0.30, SR);
      addInto(b, clothSwish(r, 0.10, 2400, 0.5), 0.7);
      addInto(b, rasp(r, 0.055, 1900, 1.9, 0.5), 0.9, Math.round(0.045 * SR));
      addInto(b, clack(r, 1250, 0.018, 1.0), 1.0, Math.round(0.095 * SR));
      const thud = mono(0.09, SR);
      sweepSine(thud, 190, 78, 0.5, 0.2, SR);
      envAD(thud, 0.0008, 0.018, SR);
      addInto(b, thud, 0.50, Math.round(0.095 * SR));
      addInto(b, gearTick(r, 0.4), 0.35, Math.round(0.13 * SR));
      return m1(b, 0.48, 0.02);
    },
    bolt_pull: (r) => {
      const b = mono(0.26, SR);
      addInto(b, rasp(r, 0.090, 2400, 2.4, 0.65), 1.0);
      addInto(b, spring(r, 0.10, 2600, 1500, 0.45), 0.8, Math.round(0.010 * SR));
      addInto(b, clack(r, 2100, 0.010, 1.0), 0.65, Math.round(0.092 * SR)); // hits the stop
      return m1(b, 0.40, 0.015);
    },
    bolt_release: (r) => {
      const b = mono(0.30, SR);
      addInto(b, spring(r, 0.030, 1400, 2600, 0.5), 0.8);
      addInto(b, rasp(r, 0.028, 2600, 2.0, 0.5), 0.7);
      addInto(b, clack(r, 1050, 0.024, 1.0), 1.0, Math.round(0.030 * SR)); // slams home
      const thud = mono(0.10, SR);
      sweepSine(thud, 220, 70, 0.45, 0.2, SR);
      envAD(thud, 0.0006, 0.020, SR);
      addInto(b, thud, 0.55, Math.round(0.030 * SR));
      addInto(b, clack(r, 3100, 0.006, 1.2), 0.35, Math.round(0.042 * SR)); // secondary rattle
      return m1(b, 0.55, 0.02);
    },
    // .338 bolt action: everything longer, lower and heavier
    bolt_pull_heavy: (r) => {
      const b = mono(0.46, SR);
      addInto(b, clack(r, 1600, 0.012, 0.9), 0.55);                    // handle lifts
      addInto(b, rasp(r, 0.170, 1500, 2.8, 0.7), 1.0, Math.round(0.030 * SR));
      addInto(b, spring(r, 0.16, 1800, 900, 0.5), 0.7, Math.round(0.035 * SR));
      addInto(b, clack(r, 900, 0.020, 0.85), 0.8, Math.round(0.200 * SR)); // rear stop
      // the extracted case tumbling out
      addInto(b, clack(r, 3400, 0.008, 1.3), 0.3, Math.round(0.230 * SR));
      return m1(b, 0.46, 0.03);
    },
    bolt_release_heavy: (r) => {
      const b = mono(0.44, SR);
      addInto(b, rasp(r, 0.130, 1400, 2.6, 0.65), 0.9);
      addInto(b, clack(r, 820, 0.026, 0.85), 1.0, Math.round(0.135 * SR));
      const thud = mono(0.14, SR);
      sweepSine(thud, 195, 58, 0.45, 0.2, SR);
      envAD(thud, 0.0008, 0.028, SR);
      addInto(b, thud, 0.62, Math.round(0.135 * SR));
      addInto(b, clack(r, 1350, 0.014, 0.9), 0.55, Math.round(0.205 * SR)); // handle drops
      return m1(b, 0.58, 0.03);
    },
    // pump shotgun: a long wooden-ish forend travel with a hard lockup
    pump_back: (r) => {
      const b = mono(0.34, SR);
      addInto(b, rasp(r, 0.130, 1300, 1.9, 0.75), 1.0);
      addInto(b, clack(r, 1150, 0.014, 0.85), 0.7, Math.round(0.128 * SR));
      addInto(b, clack(r, 2900, 0.007, 1.2), 0.3, Math.round(0.150 * SR)); // shell lifts
      return m1(b, 0.48, 0.02);
    },
    pump_forward: (r) => {
      const b = mono(0.34, SR);
      addInto(b, rasp(r, 0.100, 1500, 1.9, 0.7), 0.9);
      addInto(b, clack(r, 780, 0.026, 0.9), 1.0, Math.round(0.100 * SR)); // lockup
      const thud = mono(0.12, SR);
      sweepSine(thud, 200, 62, 0.45, 0.2, SR);
      envAD(thud, 0.0007, 0.024, SR);
      addInto(b, thud, 0.60, Math.round(0.100 * SR));
      return m1(b, 0.60, 0.02);
    },
    // a 12 ga hull pushed into the tube: plastic, hollow, with a spring click
    shell_insert: (r) => {
      const b = mono(0.24, SR);
      addInto(b, rasp(r, 0.055, 1100, 1.4, 0.5), 0.8);
      const hull = mono(0.10, SR);
      const ex = exciter(0.10, r, 0.0006, SR);
      modal(hull, ex, r.range(620, 780), [[1, 0.020, 1], [1.9, 0.011, 0.4], [3.1, 0.006, 0.2]], r, SR, 0.03, 1);
      envAD(hull, 0.0002, 0.014, SR);
      addInto(b, hull, 0.8, Math.round(0.050 * SR));
      addInto(b, clack(r, 2800, 0.005, 1.1), 0.45, Math.round(0.068 * SR)); // lifter click
      return m1(b, 0.40, 0.015);
    },
    slide_release: (r) => {
      const b = mono(0.20, SR);
      addInto(b, spring(r, 0.022, 1800, 3200, 0.5), 0.7);
      addInto(b, clack(r, 1500, 0.014, 1.1), 1.0, Math.round(0.020 * SR));
      const thud = mono(0.07, SR);
      sweepSine(thud, 240, 92, 0.45, 0.2, SR);
      envAD(thud, 0.0005, 0.013, SR);
      addInto(b, thud, 0.42, Math.round(0.020 * SR));
      return m1(b, 0.52, 0.012);
    },
    // bringing the weapon up: cloth, then the sling swinging, then a hand settle
    weapon_raise: (r) => {
      const b = mono(0.40, SR);
      addInto(b, clothSwish(r, 0.26, 1800, 0.9), 1.0);
      addInto(b, gearTick(r, 0.8), 0.7, Math.round(0.06 * SR));
      addInto(b, clack(r, 2600, 0.006, 1.0), 0.22, Math.round(0.20 * SR));
      addInto(b, gearTick(r, 0.5), 0.4, Math.round(0.26 * SR));
      return m1(b, 0.30, 0.03);
    },
    weapon_lower: (r) => {
      const b = mono(0.36, SR);
      addInto(b, clothSwish(r, 0.24, 1500, 0.85), 1.0);
      addInto(b, gearTick(r, 0.7), 0.6, Math.round(0.10 * SR));
      return m1(b, 0.26, 0.03);
    },
    // idle fidget / inspect: pure rattle and cloth
    weapon_handle: (r) => {
      const b = mono(0.46, SR);
      addInto(b, gearTick(r, 1.0), 0.9);
      addInto(b, clothSwish(r, 0.22, 2200, 0.6), 0.7, Math.round(0.05 * SR));
      addInto(b, clack(r, r.range(2400, 4000), 0.006, 1.0), 0.35, Math.round(r.range(0.12, 0.3) * SR));
      addInto(b, gearTick(r, 0.6), 0.5, Math.round(0.30 * SR));
      return m1(b, 0.28, 0.03);
    },
    safety_click: (r) => {
      const b = mono(0.10, SR);
      addInto(b, clack(r, 4200, 0.005, 1.2), 0.9);
      return m1(b, 0.30, 0.006);
    },
  };
  const HANDLE_VARIANTS = {
    mag_release: 3, mag_out: 3, mag_in: 3, bolt_pull: 3, bolt_release: 3,
    bolt_pull_heavy: 3, bolt_release_heavy: 3, pump_back: 3, pump_forward: 3,
    shell_insert: 4, slide_release: 3, weapon_raise: 3, weapon_lower: 3,
    weapon_handle: 3, safety_click: 2,
  };
  let hi = 0;
  if (CORE) for (const [name, fn] of Object.entries(HANDLE)) {
    const n = HANDLE_VARIANTS[name] || 3;
    const v = [];
    for (let i = 0; i < n; i++) v.push(fn(makeSeed(seed + 2000 + (hi * 97) + i * 251)));
    hi++;
    push(name, v, {
      priority: 5, gain: 1.0, pitchJitter: 0.04, gainJitter: 0.10,
      panning: 'none', sendScale: 0.45,
    });
  }

  /* ---- shell casings ----------------------------------------------------- */
  // 6 variants because a 1050 rpm SMG throws 17 of these a second and they all
  // bounce two or three times. This is the sound most likely to expose a small
  // variant pool, so it gets the same treatment as the gunshot itself.
  if (CORE) {
    const v = [];
    for (let i = 0; i < 6; i++) {
      const r = makeSeed(seed + 5000 + i * 359);
      const b = mono(0.22, SR);
      // brass on concrete: a bright, very short, distinctly PITCHED tink
      const ex = exciter(0.18, r, 0.00025, SR);
      modal(b, ex, r.range(2900, 4600), [
        [1, 0.055, 1], [1.44, 0.038, 0.62], [2.09, 0.026, 0.42],
        [2.71, 0.018, 0.26], [3.66, 0.011, 0.15],
      ], r, SR, 0.03, 1);
      addInto(b, burst(0.005, r, { type: 'hp', freq: 4600, Q: 0.8, attack: 0.00004, decay: 0.0006 }), 0.55);
      biquad(b, 'hp', 1100, 0.707, SR, 0, 2);
      envAD(b, 0.00005, 0.030, SR, 0.8);
      v.push(m1(b, 0.30, 0.008));
    }
    push('casing_metal', v, {
      // Priority 1: a casing tink is the FIRST thing that should be stolen when
      // the voice cap is hit. Losing one is inaudible; losing a gunshot is not.
      priority: 1, gain: 0.9, pitchJitter: 0.13, gainJitter: 0.30,
      panning: 'equalpower', refDist: 1.6, rolloff: 2.2, maxDist: 22, sendScale: 0.8,
    });

    const s = [];
    for (let i = 0; i < 4; i++) {
      const r = makeSeed(seed + 5600 + i * 197);
      const b = mono(0.18, SR);
      // 12 ga hull: plastic tube + brass head. Dull, low, hollow — nothing like brass.
      const ex = exciter(0.14, r, 0.0006, SR);
      modal(b, ex, r.range(520, 760), [[1, 0.028, 1], [1.87, 0.016, 0.45], [2.94, 0.009, 0.22]], r, SR, 0.04, 1);
      addInto(b, burst(0.010, r, { type: 'bp', freq: 1400, Q: 1.1, attack: 0.00008, decay: 0.0022 }), 0.6);
      biquad(b, 'hp', 260, 0.707, SR);
      envAD(b, 0.00008, 0.020, SR, 0.9);
      s.push(m1(b, 0.28, 0.008));
    }
    push('casing_shell', s, {
      priority: 1, gain: 0.9, pitchJitter: 0.11, gainJitter: 0.28,
      panning: 'equalpower', refDist: 1.6, rolloff: 2.2, maxDist: 20, sendScale: 0.7,
    });
  }

  /* ---- grenade handling -------------------------------------------------- */
  if (CORE) {
    const pin = [];
    for (let i = 0; i < 3; i++) {
      const r = makeSeed(seed + 6000 + i * 233);
      const b = mono(0.30, SR);
      // the ring twisting off the safety lever: a short metallic scrape, a
      // spring release, then the lever pinging away
      addInto(b, rasp(r, 0.055, 3200, 3.0, 0.5), 0.8);
      addInto(b, clack(r, 4400, 0.007, 1.2), 0.7, Math.round(0.050 * SR));
      const ping = mono(0.20, SR);
      const ex = exciter(0.18, r, 0.0003, SR);
      modal(ping, ex, r.range(3400, 4800), [[1, 0.070, 1], [1.51, 0.048, 0.5], [2.3, 0.030, 0.28]], r, SR, 0.03, 1);
      envAD(ping, 0.00006, 0.045, SR, 0.9);
      addInto(b, ping, 0.55, Math.round(0.062 * SR));
      pin.push(m1(b, 0.38, 0.015));
    }
    push('grenade_pin', pin, { priority: 6, pitchJitter: 0.05, gainJitter: 0.10, sendScale: 0.5 });

    const th = [];
    for (let i = 0; i < 3; i++) {
      const r = makeSeed(seed + 6300 + i * 149);
      const b = mono(0.34, SR);
      addInto(b, clothSwish(r, 0.24, 1400, 1.1), 1.0);
      // the arm whip: a swept noise band, fast
      const w = mono(0.14, SR);
      white(w, r, 1);
      biquadMod(w, 'bp', (t01) => 500 + 1500 * Math.sin(Math.PI * t01), 1.6, SR, 32);
      envFn(w, (t01) => Math.sin(Math.PI * Math.pow(t01, 0.7)));
      addInto(b, w, 0.7, Math.round(0.06 * SR));
      addInto(b, gearTick(r, 0.7), 0.6, Math.round(0.10 * SR));
      th.push(m1(b, 0.34, 0.02));
    }
    push('grenade_throw', th, { priority: 5, pitchJitter: 0.06, gainJitter: 0.12, sendScale: 0.4 });

    // Bounce: pitched at runtime by impact energy (Grenade.js sends `volume` and
    // a `surface`). Steel body on hard ground: a heavy, dull, pitched knock.
    const bo = [];
    for (let i = 0; i < 4; i++) {
      const r = makeSeed(seed + 6600 + i * 181);
      const b = mono(0.26, SR);
      const ex = exciter(0.2, r, 0.0007, SR);
      modal(b, ex, r.range(680, 1050), [
        [1, 0.030, 1], [1.63, 0.020, 0.55], [2.41, 0.013, 0.33], [3.5, 0.008, 0.18],
      ], r, SR, 0.03, 1);
      addInto(b, burst(0.008, r, { type: 'bp', freq: 2200, Q: 1.2, attack: 0.00006, decay: 0.0018 }), 0.75);
      const thud = mono(0.09, SR);
      sweepSine(thud, 210, 82, 0.5, 0.2, SR);
      envAD(thud, 0.0005, 0.015, SR);
      addInto(b, thud, 0.45);
      biquad(b, 'hp', 180, 0.707, SR);
      envAD(b, 0.00008, 0.028, SR, 0.85);
      bo.push(m1(b, 0.42, 0.01));
    }
    push('grenade_bounce', bo, {
      priority: 4, pitchJitter: 0.12, gainJitter: 0.20,
      panning: 'equalpower', refDist: 3, rolloff: 1.6, maxDist: 45, sendScale: 0.9,
    });

    // Cook beep: a short two-tone electronic chirp. Deliberately synthetic —
    // it is a UI-grade warning wearing a diegetic costume.
    {
      const r = makeSeed(seed + 6900);
      const b = mono(0.09, SR);
      osc(b, 2400, 1, SR, 'sine');
      osc(b, 3210, 0.35, SR, 'sine');
      envAD(b, 0.0015, 0.016, SR);
      push('grenade_cook', [m1(b, 0.30, 0.006)], {
        priority: 7, gain: 0.7, pitchJitter: 0.01, gainJitter: 0, bus: 'ui', sendScale: 0,
      });
    }
  }

  /* ---- melee ------------------------------------------------------------- */
  if (EXTRA) {
    // Knife through air: a swept noise band with a bell envelope. The sweep is
    // what makes it a swing rather than a hiss.
    const sw = [];
    for (let i = 0; i < 4; i++) {
      const r = makeSeed(seed + 7000 + i * 167);
      const b = mono(0.26, SR);
      pink(b, r, 1);
      biquadMod(b, 'bp', (t01) => 700 + 2600 * Math.sin(Math.PI * Math.min(1, t01 * 1.15)),
        1.5 + r.pm(0.3), SR, 32);
      envFn(b, (t01) => Math.sin(Math.PI * Math.pow(t01, 0.62)) * (1 - 0.2 * t01));
      addInto(b, clothSwish(r, 0.18, 1900, 0.5), 0.6);
      sw.push(m1(b, 0.32, 0.02));
    }
    push('knife_swing', sw, { priority: 5, pitchJitter: 0.08, gainJitter: 0.14, sendScale: 0.35 });
    push('melee_swing', sw.slice(), { priority: 5, pitchJitter: 0.09, gainJitter: 0.16, sendScale: 0.35 });

    // Blade into a hard surface: sparks and a bright scrape
    const kh = [];
    for (let i = 0; i < 3; i++) {
      const r = makeSeed(seed + 7300 + i * 139);
      const b = mono(0.34, SR);
      addInto(b, clack(r, 3400, 0.014, 1.3), 0.8);
      addInto(b, rasp(r, 0.10, 5200, 3.5, 0.5), 0.6, Math.round(0.008 * SR));
      addInto(b, burst(0.05, r, { type: 'hp', freq: 3200, Q: 0.8, attack: 0.0001, decay: 0.008, source: 'sparse', density: 0.03 }), 0.5);
      kh.push(m1(b, 0.42, 0.015));
    }
    push('knife_hit', kh, {
      priority: 6, pitchJitter: 0.07, gainJitter: 0.12,
      panning: 'equalpower', refDist: 3, rolloff: 1.5, maxDist: 40, sendScale: 0.7,
    });

    // Blade into a body: wet, low, and with a horrible little tissue rasp
    const kf = [];
    for (let i = 0; i < 4; i++) {
      const r = makeSeed(seed + 7600 + i * 113);
      const b = mono(0.38, SR);
      const wet = mono(0.14, SR);
      white(wet, r, 1);
      biquadMod(wet, 'lp', (t01) => 2800 * Math.exp(-t01 * 4.5) + 320, 1.3, SR, 24);
      envAD(wet, 0.0008, 0.020, SR);
      addInto(b, wet, 1.0);
      const thud = mono(0.16, SR);
      sweepSine(thud, 175, 62, 0.5, 0.2, SR);
      envAD(thud, 0.0010, 0.032, SR);
      addInto(b, thud, 0.70);
      addInto(b, rasp(r, 0.09, 900, 1.4, 0.35), 0.5, Math.round(0.020 * SR));
      biquad(b, 'lp', 4200, 0.707, SR);
      kf.push(m1(b, 0.46, 0.02));
    }
    push('knife_flesh', kf, {
      priority: 7, pitchJitter: 0.06, gainJitter: 0.12,
      panning: 'equalpower', refDist: 3, rolloff: 1.5, maxDist: 40, sendScale: 0.4,
    });

    // A rifle butt / fist: blunt, heavy, no blade brightness
    const mh = [];
    for (let i = 0; i < 3; i++) {
      const r = makeSeed(seed + 7900 + i * 101);
      const b = mono(0.30, SR);
      const thud = mono(0.16, SR);
      sweepSine(thud, 230, 58, 0.45, 0.25, SR);
      envAD(thud, 0.0008, 0.030, SR);
      addInto(b, thud, 1.0);
      addInto(b, burst(0.04, r, { type: 'bp', freq: 900, Q: 0.9, attack: 0.0004, decay: 0.006 }), 0.6);
      addInto(b, clothSwish(r, 0.12, 1400, 0.4), 0.4);
      mh.push(m1(b, 0.50, 0.015));
    }
    push('melee_hit', mh, {
      priority: 7, pitchJitter: 0.06, gainJitter: 0.12,
      panning: 'equalpower', refDist: 3, rolloff: 1.5, maxDist: 40, sendScale: 0.5,
    });
  }

  /* ---- movement: jump / land / slide / mantle ---------------------------- */
  if (EXTRA) {
    const jp = [];
    for (let i = 0; i < 3; i++) {
      const r = makeSeed(seed + 8000 + i * 89);
      const b = mono(0.32, SR);
      addInto(b, clothSwish(r, 0.20, 2000, 0.8), 1.0);
      addInto(b, gearTick(r, 0.8), 0.7, Math.round(0.03 * SR));
      addInto(b, breath(r, false, 0.22, 0.55), 0.30, Math.round(0.01 * SR));
      jp.push(m1(b, 0.30, 0.02));
    }
    push('jump', jp, { priority: 3, pitchJitter: 0.06, gainJitter: 0.14, sendScale: 0.35 });

    // Landing scales with impact: two distinct cues rather than one gained cue,
    // because a hard landing is a knee bend and a gear crash, not a loud step.
    const soft = [];
    for (let i = 0; i < 3; i++) {
      const r = makeSeed(seed + 8300 + i * 79);
      const b = mono(0.34, SR);
      addInto(b, footstep(STEPS.concrete, r, 1, gpool), 0.85);
      addInto(b, gearTick(r, 0.9), 0.7, Math.round(0.02 * SR));
      addInto(b, clothSwish(r, 0.18, 1600, 0.6), 0.6);
      soft.push(m1(b, 0.42, 0.02));
    }
    push('land_soft', soft, { priority: 4, pitchJitter: 0.06, gainJitter: 0.12, sendScale: 0.5 });

    const hard = [];
    for (let i = 0; i < 3; i++) {
      const r = makeSeed(seed + 8600 + i * 71);
      const b = mono(0.55, SR);
      // both boots at once, plus a real low thump
      addInto(b, footstep(STEPS.concrete, r, 1, gpool), 1.0);
      addInto(b, footstep(STEPS.concrete, r, -1, gpool), 0.75, Math.round(0.012 * SR));
      const thud = mono(0.22, SR);
      sweepSine(thud, 130, 46, 0.45, 0.2, SR);
      envAD(thud, 0.0012, 0.045, SR);
      addInto(b, thud, 0.95);
      addInto(b, gearTick(r, 1.2), 1.0, Math.round(0.025 * SR));
      addInto(b, gearTick(r, 0.7), 0.6, Math.round(0.09 * SR));
      addInto(b, grunt(r, { len: 0.26, f0: 106, fall: 0.7, F1: 560, F2: 1080, effort: 0.8 }), 0.40, Math.round(0.03 * SR));
      hard.push(m1(b, 0.62, 0.03));
    }
    push('land_hard', hard, { priority: 6, pitchJitter: 0.05, gainJitter: 0.10, sendScale: 0.7 });

    const ss = [];
    for (let i = 0; i < 3; i++) {
      const r = makeSeed(seed + 8900 + i * 67);
      const b = mono(0.70, SR);
      // knee-slide: a long, dense scrape that builds then thins
      pink(b, r, 1);
      biquadMod(b, 'bp', (t01) => 2400 - 1400 * t01, 0.9, SR, 64);
      envFn(b, (t01) => Math.min(1, t01 * 12) * Math.pow(1 - t01, 1.3));
      const g = mono(0.55, SR);
      sparse(g, r, 0.05, 1);
      biquad(g, 'bp', 3000, 1.2, SR, 0, 2);
      envFn(g, (t01) => Math.min(1, t01 * 8) * Math.pow(1 - t01, 1.5));
      addInto(b, g, 0.5);
      addInto(b, gearTick(r, 1.0), 0.7);
      ss.push(m1(b, 0.36, 0.04));
    }
    push('slide_start', ss, { priority: 4, pitchJitter: 0.05, gainJitter: 0.10, sendScale: 0.6 });

    const se = [];
    for (let i = 0; i < 2; i++) {
      const r = makeSeed(seed + 9200 + i * 61);
      const b = mono(0.30, SR);
      addInto(b, clothSwish(r, 0.22, 1700, 0.9), 1.0);
      addInto(b, gearTick(r, 0.9), 0.8);
      addInto(b, footstep(STEPS.concrete, r, -1, gpool), 0.45, Math.round(0.08 * SR));
      se.push(m1(b, 0.32, 0.02));
    }
    push('slide_end', se, { priority: 3, pitchJitter: 0.06, gainJitter: 0.12, sendScale: 0.45 });

    const mn = [];
    for (let i = 0; i < 3; i++) {
      const r = makeSeed(seed + 9500 + i * 59);
      const b = mono(0.60, SR);
      // hands slap the ledge, boots scrabble, then the effort grunt
      addInto(b, burst(0.08, r, { type: 'bp', freq: 1100, Q: 0.8, attack: 0.0006, decay: 0.012, source: 'pink' }), 0.8);
      addInto(b, rasp(r, 0.20, 2200, 1.4, 0.55), 0.8, Math.round(0.04 * SR));
      addInto(b, clothSwish(r, 0.30, 1800, 1.0), 0.9, Math.round(0.02 * SR));
      addInto(b, gearTick(r, 1.1), 0.8, Math.round(0.12 * SR));
      addInto(b, grunt(r, { len: 0.34, f0: 112, fall: 0.66, F1: 590, F2: 1130, effort: 1.0 }), 0.55, Math.round(0.05 * SR));
      mn.push(m1(b, 0.44, 0.03));
    }
    push('mantle', mn, { priority: 5, pitchJitter: 0.05, gainJitter: 0.10, sendScale: 0.5 });
  }

  /* ---- player body: breath, pain, heartbeat ------------------------------ */
  if (EXTRA) {
    const bi = [], bo = [], bh = [];
    for (let i = 0; i < 3; i++) {
      bi.push(m1(breath(makeSeed(seed + 10000 + i * 53), true, 0.40, 0.35), 0.30, 0.03));
      bo.push(m1(breath(makeSeed(seed + 10100 + i * 47), false, 0.48, 0.30), 0.28, 0.04));
    }
    // exhausted breathing: 4 variants because this loops continuously while the
    // player sprints, and a repeating breath is uniquely irritating
    for (let i = 0; i < 4; i++) {
      const r = makeSeed(seed + 10200 + i * 43);
      const b = mono(0.62, SR);
      addInto(b, breath(r, true, 0.28, 0.85), 1.0);
      addInto(b, breath(r, false, 0.32, 0.80), 0.9, Math.round(0.29 * SR));
      bh.push(m1(b, 0.34, 0.04));
    }
    push('breath_in', bi, { bus: 'voice', priority: 3, gain: 0.9, pitchJitter: 0.05, gainJitter: 0.12, sendScale: 0.15, duck: 0 });
    push('breath_out', bo, { bus: 'voice', priority: 3, gain: 0.9, pitchJitter: 0.05, gainJitter: 0.12, sendScale: 0.15, duck: 0 });
    push('breath_hard', bh, { bus: 'voice', priority: 2, gain: 0.85, pitchJitter: 0.07, gainJitter: 0.16, sendScale: 0.15, duck: 0 });

    const pg = [];
    for (let i = 0; i < 4; i++) {
      const r = makeSeed(seed + 10400 + i * 41);
      pg.push(m1(grunt(r, {
        len: r.range(0.28, 0.40), f0: r.range(104, 128), fall: r.range(0.62, 0.78),
        F1: r.range(560, 700), F2: r.range(1050, 1300), effort: 1,
      }), 0.44, 0.03));
    }
    push('pain_grunt', pg, { bus: 'voice', priority: 7, gain: 1.0, pitchJitter: 0.06, gainJitter: 0.12, sendScale: 0.2, duck: 0.4 });

    // Heartbeat: a double thump (S1/S2), the second smaller and later. Almost
    // entirely below 90 Hz — you feel it more than hear it.
    const hb = [];
    for (let i = 0; i < 2; i++) {
      const r = makeSeed(seed + 10600 + i * 37);
      const b = mono(0.55, SR);
      const t1 = mono(0.20, SR);
      sweepSine(t1, 62, 34, 0.5, 0, SR);
      envAD(t1, 0.006, 0.040, SR);
      addInto(b, t1, 1.0);
      const t2 = mono(0.18, SR);
      sweepSine(t2, 74, 40, 0.5, 0, SR);
      envAD(t2, 0.005, 0.028, SR);
      addInto(b, t2, 0.55, Math.round(0.155 * SR));
      // a tiny bit of the "valve" click so it is not a pure sub tone
      addInto(b, burst(0.03, r, { type: 'lp', freq: 260, Q: 0.8, attack: 0.001, decay: 0.006 }), 0.22);
      biquad(b, 'lp', 200, 0.707, SR, 0, 2);
      hb.push(m1(b, 0.56, 0.04));
    }
    push('heartbeat', hb, { bus: 'voice', priority: 6, gain: 1.0, pitchJitter: 0.03, gainJitter: 0.06, sendScale: 0, duck: 0 });

    // Player death: a long falling gasp plus the body and gear going down.
    {
      const r = makeSeed(seed + 10800);
      const b = mono(1.40, SR);
      addInto(b, grunt(r, { len: 0.55, f0: 118, fall: 0.42, F1: 620, F2: 1150, effort: 1 }), 1.0);
      addInto(b, breath(r, false, 0.70, 0.9), 0.55, Math.round(0.40 * SR));
      const thud = mono(0.30, SR);
      sweepSine(thud, 120, 42, 0.45, 0.2, SR);
      envAD(thud, 0.002, 0.060, SR);
      addInto(b, thud, 0.75, Math.round(0.30 * SR));
      addInto(b, gearTick(r, 1.3), 0.9, Math.round(0.33 * SR));
      addInto(b, gearTick(r, 0.8), 0.6, Math.round(0.52 * SR));
      push('death_player', [m1(b, 0.62, 0.08)], {
        bus: 'voice', priority: 10, gain: 1.0, pitchJitter: 0, gainJitter: 0, sendScale: 0.3, duck: 0.8,
      });
    }
  }

  return entries;
}

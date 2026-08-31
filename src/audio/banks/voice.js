// ---------------------------------------------------------------------------
// src/audio/banks/voice.js — enemy radio callouts and death vocalisations.
//
// WHY THERE ARE NO WORDS HERE
// Synthesising intelligible speech from scratch, in a boot budget, without
// sample data, is not achievable — and a bad attempt at phonemes is far worse
// than no attempt, because the brain locks onto "that is a robot trying to talk"
// and never lets go. So this bank builds VOCAL-ADJACENT RADIO CHATTER instead:
// the acoustic *signature* of a human shouting into a throat mic, without the
// phonetic content. Paired with the HUD's on-screen callout text, the player
// reads it as speech. This is a very old trick (Another World, Banjo-Kazooie,
// Animal Crossing, and every "radio garble" in every stealth game) and it works.
//
// WHAT MAKES IT READ AS A VOICE
//   1. A GLOTTAL SOURCE, not noise. A jittered pulse train at 95-150 Hz. Noise
//      alone reads as wind; a buzz reads as a throat.
//   2. PARALLEL FORMANTS. Three bandpasses at real vowel formant frequencies,
//      summed (not cascaded — cascading formants is wrong and sounds nasal).
//      Moving F1/F2 between syllables is what makes it sound like different
//      sounds are being made rather than one buzz being gated.
//   3. A PITCH CONTOUR over the whole utterance. Human prosody rises for
//      urgency and falls for resignation. This carries more meaning than the
//      spectrum does — "grenade!" and "man down" differ mostly by contour.
//   4. SYLLABLE RHYTHM. Each tag gets its own rhythm signature (count, lengths,
//      gaps, stress). This is what makes tags distinguishable from each other
//      even before the HUD text appears.
//   5. THE RADIO CHAIN. Band-limit to 380 Hz - 3.1 kHz, a presence bump at
//      1.7 kHz, brutal compression, soft clipping, a carrier hiss floor, and
//      occasional sample dropouts. Squelch click in, squelch burst out.
//
// AI DEATHS are NOT radio: they are unfiltered, close, and per-archetype
// (a heavy has a lower, longer collapse than a marksman).
// ---------------------------------------------------------------------------

import {
  SR, makeSeed, mono, white, pink, sparse, biquad, biquadMod, envAD, envFn,
  osc, sweepSine, pulseTrain, addInto, scale, drive, compress, softClip,
  m1, burst, exciter, modal, tailNoise, finish, copyOf,
} from '../synth.js';

/* ========================================================================== */
/* vowel formant table (Hz) — real measured values for a male speaker          */
/* ========================================================================== */
// [F1, F2, F3, bandwidths...] . Q values are chosen so the bands overlap enough
// to sum smoothly; too high a Q and each formant whistles individually.
const VOWELS = {
  a: [730, 1090, 2440], // "ah"
  e: [530, 1840, 2480], // "eh"
  i: [270, 2290, 3010], // "ee"
  o: [570, 840, 2410],  // "oh"
  u: [300, 870, 2240],  // "oo"
  A: [660, 1720, 2410], // "ae"
};

/* ========================================================================== */
/* one syllable                                                               */
/* ========================================================================== */

/**
 * @param len      seconds
 * @param f0       glottal fundamental at syllable start
 * @param f0end    fundamental at syllable end (intra-syllable glide)
 * @param vowel    key into VOWELS
 * @param stress   0..1 — loudness and how open the vowel gets
 * @param onset    'plosive' | 'fricative' | null — the consonant attack
 */
function syllable(len, f0, f0end, vowel, stress, onset, r) {
  const sr = SR;
  const V = VOWELS[vowel] || VOWELS.a;
  const src = mono(len, sr);

  // glottal source: pulse train with 4-7% period jitter (real vocal folds are
  // not a metronome; without jitter this sounds like a synthesiser drone)
  pulseTrain(src, (t01) => f0 + (f0end - f0) * t01, r, sr, 0.055, 0.0012, 1);

  // parallel formants
  const out = mono(len, sr);
  const gains = [1.0, 0.62, 0.30];
  const qs = [5.5, 6.5, 8.0];
  for (let k = 0; k < 3; k++) {
    const band = copyOf(src);
    // stress opens F1 upward — an emphasised vowel is a more open mouth
    const f = V[k] * (1 + r.pm(0.05)) * (k === 0 ? 1 + stress * 0.18 : 1);
    biquad(band, 'bp', f, qs[k], sr);
    addInto(out, band, gains[k]);
  }

  // consonant onset
  if (onset === 'plosive') {
    // a stop release: a very short broadband burst, then the vowel
    addInto(out, burst(0.02, r, { type: 'hp', freq: 1400, Q: 0.7, attack: 0.0002, decay: 0.0035 }), 0.55);
  } else if (onset === 'fricative') {
    // an /s/ or /f/: 40-70 ms of high noise before the voicing starts
    const fr = mono(Math.min(len, 0.06), sr);
    white(fr, r, 1);
    biquad(fr, 'bp', 4200 * (1 + r.pm(0.15)), 1.2, sr, 0, 2);
    envFn(fr, (t01) => Math.sin(Math.PI * t01));
    addInto(out, fr, 0.42);
  }

  // aspiration through the whole vowel keeps it breathy rather than buzzy
  const asp = mono(len, sr);
  pink(asp, r, 1);
  biquad(asp, 'bp', 1900, 0.9, sr, 0, 2);
  envFn(asp, (t01) => Math.sin(Math.PI * t01) * 0.35);
  addInto(out, asp, 0.22);

  // syllable amplitude: fast onset, sustained middle, quick release. The 0.18
  // exponent on the attack makes it a shout rather than a swell.
  envFn(out, (t01) => {
    const a = Math.min(1, Math.pow(t01 * 9, 0.7));
    const d = Math.min(1, Math.pow((1 - t01) * 7, 0.85));
    return a * d * (0.55 + 0.45 * stress);
  });
  return out;
}

/* ========================================================================== */
/* the radio channel                                                          */
/* ========================================================================== */

/**
 * Band-limit, squash, distort, and add a carrier. Applied to the whole utterance
 * so the compressor pumps across syllables — that pumping IS the radio.
 */
function radioChain(buf, r, opts = {}) {
  const sr = SR;
  const { drive: dr = 2.4, hiss = 0.030, dropout = 0.14, lo = 380, hi = 3100 } = opts;

  // pre-emphasis, then band-limit to a comms channel
  biquad(buf, 'peak', 1700, 1.0, sr, 5.5);
  biquad(buf, 'hp', lo, 0.707, sr, 0, 2);
  biquad(buf, 'lp', hi, 0.707, sr, 0, 2);

  // AGC: radios ride everything to the same level. 8:1 with a fast attack and a
  // slow release makes the quiet syllables as loud as the shouted ones.
  compress(buf, 0.12, 8, 0.0025, 0.20, 3.4, sr);
  drive(buf, dr, 0.85);
  softClip(buf, 0.62);

  // dropouts: brief amplitude collapses. Sparse — one or two per utterance is
  // characterful, more is annoying.
  if (dropout > 0) {
    let i = 0;
    const n = buf.length;
    while (i < n) {
      if (r() < dropout * 0.02) {
        const w = Math.round(r.range(0.008, 0.030) * sr);
        for (let k = 0; k < w && i + k < n; k++) {
          // taper in/out so the dropout is a gate, not a click
          const e = Math.min(1, Math.min(k, w - k) / (0.003 * sr));
          buf[i + k] *= 1 - 0.85 * e;
        }
        i += w + Math.round(0.05 * sr);
      }
      i += 64;
    }
  }

  // carrier hiss, band-limited the same way as the voice so it sits inside it
  const h = mono(buf.length / sr, sr);
  white(h, r, 1);
  biquad(h, 'bp', 2100, 0.5, sr, 0, 2);
  // the hiss is loudest in the gaps (the AGC opens up when no one is talking) —
  // this inverse relationship is a strong "it's a real radio" cue
  addInto(buf, h, hiss * 2.2);

  biquad(buf, 'hp', lo * 0.9, 0.707, sr);
  return buf;
}

/** Squelch open: a tiny click plus a chirp of carrier noise. */
function squelchIn(r) {
  const sr = SR;
  const b = mono(0.07, sr);
  addInto(b, burst(0.006, r, { type: 'hp', freq: 2600, Q: 0.8, attack: 0.00006, decay: 0.0010 }), 0.9);
  const n = mono(0.045, sr);
  white(n, r, 1);
  biquad(n, 'bp', 2400, 0.6, sr, 0, 2);
  envAD(n, 0.0008, 0.010, sr);
  addInto(b, n, 0.55);
  return b;
}

/** Squelch close: the classic burst of noise as the carrier drops. */
function squelchOut(r, beep) {
  const sr = SR;
  const b = mono(0.14, sr);
  const n = mono(0.09, sr);
  white(n, r, 1);
  biquad(n, 'bp', 1900 * (1 + r.pm(0.15)), 0.55, sr, 0, 2);
  envFn(n, (t01) => Math.min(1, t01 * 20) * Math.pow(1 - t01, 1.1));
  addInto(b, n, 0.85);
  addInto(b, burst(0.008, r, { type: 'hp', freq: 3000, Q: 0.9, attack: 0.00008, decay: 0.0014 }), 0.5);
  if (beep) {
    const bp = mono(0.045, sr);
    osc(bp, 1180, 1, sr, 'sine');
    osc(bp, 2360, 0.22, sr, 'sine');
    envAD(bp, 0.002, 0.012, sr);
    addInto(b, bp, 0.35, Math.round(0.02 * sr));
  }
  return b;
}

/* ========================================================================== */
/* per-tag rhythm + prosody signatures                                        */
/* ========================================================================== */
//
// syl:    [lengthSec, gapSec, stress] per syllable
// f0:     base fundamental (Hz) — bigger = more urgent / more shouted
// contour: multiplier applied to f0 across the utterance, 0..1 -> value
// vowels: which vowels, in order (cycled)
// beep:   does the transmission end with a tone
// gain:   authored level (grenade needs to cut through a firefight)

const TAGS = {
  // "Contact! / Tango spotted!" — three syllables, accelerating, RISING. The
  // rise is the entire information content: something just went wrong.
  spotted: {
    syl: [[0.105, 0.045, 0.85], [0.100, 0.035, 0.7], [0.215, 0, 1.0]],
    f0: 132, contour: (t) => 1 + 0.30 * t, vowels: ['o', 'a', 'A'],
    onsets: ['plosive', null, 'plosive'], beep: true, gain: 1.0,
  },
  // "Lost him." — two syllables, slow, FALLING, unstressed. Deflation.
  lost: {
    syl: [[0.150, 0.070, 0.5], [0.230, 0, 0.35]],
    f0: 106, contour: (t) => 1 - 0.24 * t, vowels: ['o', 'u'],
    onsets: [null, null], beep: false, gain: 0.78,
  },
  // "I'm pinned!" — tense, mid, clipped, slightly rising then held.
  pinned: {
    syl: [[0.085, 0.030, 0.7], [0.095, 0.030, 0.85], [0.175, 0, 0.9]],
    f0: 138, contour: (t) => 1 + 0.18 * Math.sin(Math.PI * t), vowels: ['a', 'i', 'e'],
    onsets: ['plosive', 'plosive', null], beep: true, gain: 0.95,
  },
  // "Cover me!" — two short, one long held. A request, so it sustains.
  coverme: {
    syl: [[0.090, 0.030, 0.7], [0.085, 0.035, 0.6], [0.265, 0, 0.95]],
    f0: 128, contour: (t) => 1 + 0.22 * t, vowels: ['u', 'e', 'i'],
    onsets: ['plosive', null, null], beep: true, gain: 0.92,
  },
  // "Go go go!" — two hard sharp shouts, high, loud. Aggression.
  charge: {
    syl: [[0.095, 0.055, 1.0], [0.135, 0, 1.0]],
    f0: 158, contour: (t) => 1 + 0.10 * t, vowels: ['o', 'a'],
    onsets: ['plosive', 'plosive'], beep: false, gain: 1.05,
  },
  // "Where'd he go, check the corner" — four even, low-energy, falling. Bored,
  // methodical. Long gaps: nobody is in a hurry when they cannot see you.
  searching: {
    syl: [[0.115, 0.060, 0.45], [0.105, 0.055, 0.4], [0.110, 0.055, 0.5], [0.185, 0, 0.35]],
    f0: 104, contour: (t) => 1 - 0.16 * t, vowels: ['e', 'a', 'o', 'u'],
    onsets: [null, 'fricative', null, null], beep: true, gain: 0.72,
  },
  movingup: {
    syl: [[0.100, 0.040, 0.65], [0.095, 0.040, 0.6], [0.180, 0, 0.75]],
    f0: 120, contour: (t) => 1 + 0.10 * t, vowels: ['u', 'i', 'a'],
    onsets: ['plosive', null, 'plosive'], beep: true, gain: 0.85,
  },
  // "Suppressing! Keep his head down!" — four, fast, monotone. Procedural.
  suppressing: {
    syl: [[0.085, 0.025, 0.7], [0.080, 0.025, 0.65], [0.085, 0.025, 0.7], [0.150, 0, 0.8]],
    f0: 126, contour: () => 1, vowels: ['u', 'e', 'i', 'a'],
    onsets: ['fricative', 'plosive', null, null], beep: true, gain: 0.88,
  },
  // "Flanking left!" — three, quick, rising. Directional information.
  flanking: {
    syl: [[0.090, 0.030, 0.8], [0.085, 0.030, 0.7], [0.190, 0, 0.95]],
    f0: 140, contour: (t) => 1 + 0.26 * t, vowels: ['a', 'i', 'e'],
    onsets: ['fricative', null, 'plosive'], beep: true, gain: 0.98,
  },
  // "GRENADE!" — two very short, very high, very loud shouts. This has to punch
  // through a firefight and be recognisable in 200 ms, so it is the shortest,
  // highest-pitched and loudest signature in the set, and it has no squelch beep
  // (nobody waits for the radio protocol when a grenade lands).
  grenade: {
    syl: [[0.085, 0.040, 1.0], [0.170, 0, 1.0]],
    f0: 178, contour: (t) => 1 + 0.16 * t, vowels: ['e', 'a'],
    onsets: ['plosive', null], beep: false, gain: 1.15,
  },
  // "Reloading!" — four quick, monotone, slightly falling. Routine.
  reloading: {
    syl: [[0.080, 0.028, 0.6], [0.075, 0.026, 0.7], [0.080, 0.026, 0.55], [0.140, 0, 0.6]],
    f0: 122, contour: (t) => 1 - 0.10 * t, vowels: ['i', 'o', 'a', 'i'],
    onsets: [null, null, 'plosive', null], beep: true, gain: 0.82,
  },
  // "Man down!" — three, LONG, hard falling contour, high stress at the front.
  // The steep fall is what makes it read as bad news.
  mandown: {
    syl: [[0.130, 0.045, 1.0], [0.115, 0.050, 0.8], [0.290, 0, 0.6]],
    f0: 146, contour: (t) => 1 - 0.34 * Math.pow(t, 0.8), vowels: ['a', 'o', 'u'],
    onsets: [null, 'plosive', null], beep: true, gain: 1.0,
  },
};

export const TAG_LIST = Object.keys(TAGS);

function callout(T, r) {
  const sr = SR;
  const total = T.syl.reduce((a, s) => a + s[0] + s[1], 0);
  const sqIn = squelchIn(r);
  const sqOut = squelchOut(r, T.beep);
  const preRoll = 0.055;
  const dur = preRoll + total + 0.20;
  const out = mono(dur, sr);

  // ---- the utterance ----------------------------------------------------
  const speech = mono(total + 0.06, sr);
  let t = 0;
  const f0base = T.f0 * (1 + r.pm(0.075)); // per-variant speaker identity
  for (let i = 0; i < T.syl.length; i++) {
    const [len, gap, stress] = T.syl[i];
    const p0 = t / Math.max(1e-4, total);
    const p1 = (t + len) / Math.max(1e-4, total);
    const f0 = f0base * T.contour(p0);
    // small downward glide inside each syllable (natural declination)
    const f0e = f0base * T.contour(p1) * 0.965;
    const v = T.vowels[i % T.vowels.length];
    const s = syllable(len * (1 + r.pm(0.08)), f0, f0e, v, stress, T.onsets[i] || null, r);
    addInto(speech, s, 1.0, Math.round(t * sr));
    t += len * (1 + r.pm(0.08)) + gap * (1 + r.pm(0.18));
  }
  radioChain(speech, r, { drive: 2.2 + r.pm(0.5), hiss: 0.028, dropout: 0.16 });

  // ---- assemble: squelch, speech, squelch -------------------------------
  addInto(out, sqIn, 0.75);
  addInto(out, speech, 1.0, Math.round(preRoll * sr));
  addInto(out, sqOut, 0.65, Math.round((preRoll + total + 0.015) * sr));

  // A whisper of the room the speaker is standing in, band-limited like the rest
  // of the channel. Without it the voice sounds like it was recorded in a vacuum.
  const amb = tailNoise(0.20, r, { lo: 500, hi: 2600, decay: 0.06, curve: 1.2 });
  addInto(out, amb, 0.05, Math.round(preRoll * sr));

  compress(out, 0.42, 3.0, 0.003, 0.10, 1.05, sr);
  return out;
}

/* ========================================================================== */
/* AI death vocalisations                                                     */
/* ========================================================================== */

/**
 * Per-archetype so the kill feels different depending on what you killed. Not
 * radio-filtered: this is a body two metres from you, not a transmission.
 *   f0     fundamental — heavies are lower
 *   len    total; a heavy takes longer to go down
 *   mass   how much low-frequency body-fall thump
 */
const DEATHS = {
  rifleman: { f0: 122, len: 1.05, mass: 0.75, F1: 640, F2: 1180, gear: 1.0 },
  assaulter: { f0: 136, len: 0.95, mass: 0.68, F1: 690, F2: 1260, gear: 1.1 },
  marksman: { f0: 130, len: 1.00, mass: 0.62, F1: 660, F2: 1220, gear: 0.8 },
  heavy: { f0: 96, len: 1.35, mass: 1.00, F1: 560, F2: 1020, gear: 1.4 },
};

export const DEATH_LIST = Object.keys(DEATHS);

function deathVox(D, r) {
  const sr = SR;
  const out = mono(D.len, sr);

  // The vocalisation: one long syllable with a hard falling contour and a
  // collapsing amplitude. A falling f0 with a breathy tail is the universal
  // "this is the last sound I make" and needs no words.
  const vlen = D.len * 0.48;
  const src = mono(vlen, sr);
  pulseTrain(src, (t01) => D.f0 * (1 + 0.14 * Math.min(1, t01 * 12)) * (1 - 0.42 * Math.pow(t01, 0.75)),
    r, sr, 0.085, 0.0014, 1);
  const v = mono(vlen, sr);
  for (const [f, q, g] of [[D.F1, 5.0, 1.0], [D.F2, 4.2, 0.55], [2420, 6.0, 0.22]]) {
    const band = copyOf(src);
    biquad(band, 'bp', f * (1 + r.pm(0.06)), q, sr);
    addInto(v, band, g);
  }
  // breath collapsing out at the end
  const asp = mono(vlen, sr);
  pink(asp, r, 1);
  biquad(asp, 'bp', 1500, 0.8, sr, 0, 2);
  envFn(asp, (t01) => Math.pow(t01, 1.4) * Math.pow(1 - t01, 0.7));
  addInto(v, asp, 0.55);
  envFn(v, (t01) => Math.min(1, t01 * 16) * Math.pow(1 - t01, 1.15));
  biquad(v, 'hp', 150, 0.707, sr);
  biquad(v, 'lp', 4400, 0.707, sr);
  addInto(out, v, 1.0);

  // the body arriving: gear crash first (loose kit hits before the torso), then
  // the low thump, then a last settle
  const gearAt = D.len * 0.30;
  const g1 = mono(0.20, sr);
  sparse(g1, r, 0.02, 1);
  biquad(g1, 'bp', 2600, 1.3, sr, 0, 2);
  envFn(g1, (t01) => Math.pow(1 - t01, 1.3));
  addInto(out, g1, 0.40 * D.gear, Math.round(gearAt * sr));

  const thud = mono(0.30, sr);
  sweepSine(thud, 118 * (1 + r.pm(0.1)), 40, 0.45, 0.18, sr);
  envAD(thud, 0.0025, 0.055, sr);
  const tn = mono(0.30, sr);
  white(tn, r, 1);
  biquad(tn, 'lp', 420, 0.9, sr, 0, 2);
  envAD(tn, 0.002, 0.045, sr);
  addInto(thud, tn, 0.7);
  addInto(out, thud, 0.85 * D.mass, Math.round((gearAt + 0.055) * sr));

  const g2 = mono(0.22, sr);
  sparse(g2, r, 0.012, 1);
  biquad(g2, 'bp', 1900, 1.1, sr, 0, 2);
  envFn(g2, (t01) => Math.pow(1 - t01, 1.6));
  addInto(out, g2, 0.26 * D.gear, Math.round((gearAt + 0.20) * sr));

  compress(out, 0.45, 2.8, 0.003, 0.12, 1.05, sr);
  biquad(out, 'hp', 60, 0.707, sr);
  return out;
}

/* ========================================================================== */
/* build                                                                      */
/* ========================================================================== */

export function build(seed = 0x901) {
  const entries = [];

  /* ---- radio callouts ---------------------------------------------------- */
  // 3 variants per tag. Each variant shifts the speaker's fundamental by up to
  // +/-7.5% and re-rolls syllable lengths, dropouts and formant detune, so the
  // same squad member never says the same thing the same way twice — and
  // different squad members sound like different people.
  let ti = 0;
  for (const tag of TAG_LIST) {
    const T = TAGS[tag];
    const v = [];
    for (let i = 0; i < 3; i++) {
      const r = makeSeed(seed + ti * 1013 + i * 227);
      v.push(m1(callout(T, r), 0.52 * (T.gain || 1), 0.02));
    }
    ti++;
    entries.push({
      name: 'vo_' + tag,
      variants: v,
      bus: 'voice',
      gain: 1.0,
      // Callouts must never be voice-stolen: they are gameplay information.
      // grenade/mandown outrank everything except the player's own gunfire.
      priority: tag === 'grenade' ? 10 : tag === 'mandown' || tag === 'spotted' ? 9 : 7,
      pitchJitter: 0.035,
      gainJitter: 0.08,
      // HRTF: knowing which direction the shout came from is tactical
      // information, and callouts are rare enough to afford the convolution.
      panning: 'hrtf',
      refDist: 8, rolloff: 0.85, maxDist: 70,
      sendScale: 0.55,
      // A voice ducks the rest of the mix so the player can hear it. This is the
      // one category that gets to push everything else out of the way.
      duckOthers: tag === 'grenade' ? 0.55 : 0.38,
      duck: 0,
      airAbsorb: 0.55,      // radio is already band-limited; don't over-filter
    });
  }

  /* ---- AI deaths --------------------------------------------------------- */
  for (const key of DEATH_LIST) {
    const D = DEATHS[key];
    const v = [];
    for (let i = 0; i < 3; i++) {
      v.push(m1(deathVox(D, makeSeed(seed + 5000 + key.charCodeAt(0) * 71 + i * 191)), 0.54, 0.04));
    }
    entries.push({
      name: 'death_' + key,
      variants: v,
      bus: 'voice',
      gain: 1.0,
      priority: 8,
      pitchJitter: 0.05,
      gainJitter: 0.10,
      panning: 'hrtf',
      refDist: 5, rolloff: 1.1, maxDist: 55,
      sendScale: 0.6,
      duckOthers: 0.20,
      duck: 0,
    });
  }

  /* ---- bare squelch, for the HUD / director to punctuate with ------------ */
  {
    const v = [];
    for (let i = 0; i < 3; i++) {
      const r = makeSeed(seed + 8000 + i * 173);
      const b = mono(0.22, SR);
      addInto(b, squelchIn(r), 0.9);
      addInto(b, squelchOut(r, i !== 1), 0.8, Math.round(0.05 * SR));
      v.push(m1(b, 0.34, 0.01));
    }
    entries.push({
      name: 'radio_squelch', variants: v, bus: 'voice', gain: 0.8, priority: 5,
      pitchJitter: 0.05, gainJitter: 0.12, panning: 'none', sendScale: 0.1, duck: 0,
    });
  }

  return entries;
}

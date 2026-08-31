// ---------------------------------------------------------------------------
// src/audio/banks/weapons.js — gunshots, tails, dry fire.
//
// A GUNSHOT IS FIVE SOUNDS, NOT ONE
//
//   1. TRANSIENT CRACK (~3 ms). A highpassed noise impulse plus a literal
//      one-sample-ish step. This layer carries ALL the perceived power. If you
//      only get one layer right, get this one: the ear judges loudness of
//      impulsive sounds from the first 5 ms, which is why a quiet shot with a
//      good transient reads as more powerful than a loud shot without one.
//   2. BODY / BOOM (30-90 ms). A sine with a fast downward pitch sweep
//      (muzzle-blast expansion actually does drop in frequency as the gas ball
//      grows) plus lowpassed noise. Bigger calibre => starts lower, drops
//      further, decays longer. This is where calibre lives.
//   3. REPORT (25-60 ms). A resonant band 700 Hz-2 kHz. This is the layer that
//      differentiates weapons *as objects* — barrel length and gas system
//      colour this band, and it is what makes an AR sound different from an SMG
//      firing the same-ish energy.
//   4. MECHANICAL (delayed 15-45 ms). Bolt carrier / slide, as short high-Q
//      bandpassed bursts through metal modal resonators. Deliberately delayed:
//      the action cycles AFTER the round leaves. Getting this delay right is a
//      surprisingly large part of "expensive-sounding".
//   5. TAIL. Baked short environmental return. The real room response is added
//      at runtime by the convolution rack; this baked layer covers the
//      near-field slap that convolution predelay would miss, and gives the
//      *_tail cues that WeaponSystem plays non-spatially.
//
// Everything played through playAt() is MONO (a muzzle is a point source, and
// PannerNode downmixes stereo to mono under HRTF anyway). The *_tail cues, which
// WeaponSystem plays through play(), are STEREO and wide.
//
// DISTANT VARIANTS (*_far). Not "the same sound, quieter". Transient gone,
// body lowpassed into a thump, tail multiplied several times over with discrete
// slapbacks. AudioSystem crossfades near->far by distance, and this is the
// single biggest contributor to the battlefield feeling large.
// ---------------------------------------------------------------------------

import {
  SR, makeSeed, mono, white, biquad, biquadMod, envAD, sweepSine,
  addInto, drive, compress,
  m1, s2, burst, exciter, modal, tailNoise, farField, tap, comb, finish, copyOf,
  resampleUp,
} from '../synth.js';

/* ========================================================================== */
/* the parametric gunshot                                                     */
/* ========================================================================== */

/**
 * @param {object} P weapon acoustic parameters (see WEAPON_ACOUSTICS below)
 * @param {function} r seeded rng
 * @returns {Float32Array} mono
 */
function gunshotCore(P, r) {
  const sr = SR;
  const dur = P.dur;
  const out = mono(dur, sr);

  /* ---- 1. transient crack ------------------------------------------------ */
  // Two sub-layers: a very short broadband "snap" and an even shorter top-end
  // "tick" that survives distance filtering and keeps the shot legible in a mix.
  {
    const c = mono(Math.min(dur, 0.020), sr);
    white(c, r, 1);
    biquad(c, 'hp', P.crackHz * (1 + r.pm(0.06)), 0.72, sr, 0, 2);
    // 0.12 ms attack: fast enough to read as instantaneous, slow enough to not
    // be a DC step (which would be a click, not a crack).
    envAD(c, 0.00012, P.crackDecay, sr, 1.0);
    drive(c, 2.2, 1.0);
    addInto(out, c, P.crackGain);

    const tick = mono(0.006, sr);
    white(tick, r, 1);
    biquad(tick, 'hp', 6200, 0.7, sr, 0, 2);
    envAD(tick, 0.00006, 0.0017, sr);
    addInto(out, tick, P.crackGain * 0.85);

    // The gas jet: a 6-10 kHz "spit" lasting a few milliseconds. Short, but it
    // is the difference between a shot that sounds like it happened in the room
    // and one that sounds like it happened through a wall. Measured band
    // analysis of the first pass had essentially zero energy above 5 kHz, which
    // is not physically plausible for a muzzle 40 cm from the player's ear.
    const spit = mono(0.030, sr);
    white(spit, r, 1);
    biquad(spit, 'bp', P.spitHz * (1 + r.pm(0.10)), 0.55, sr, 0, 2);
    envAD(spit, 0.00020, 0.0042, sr, 1.1);
    addInto(out, spit, P.crackGain * 0.75);
  }

  /* ---- 2. body / boom ---------------------------------------------------- */
  {
    const bl = Math.min(dur, P.bodyDecay * 7 + 0.03);
    const b = mono(bl, sr);
    const f0 = P.bodyF0 * (1 + r.pm(0.035));
    const f1 = P.bodyF1 * (1 + r.pm(0.045));
    // Exponential pitch drop. The 0.55 exponent front-loads the sweep so most of
    // the movement happens in the first few ms — that's the "punch". The second
    // partial at 2.02x (deliberately not exactly 2x) gives the body an edge so
    // it does not read as a pure sine "boop".
    sweepSine(b, f0, f1, 0.55, 0.28, sr);
    envAD(b, 0.0006, P.bodyDecay, sr, 1.15);

    // lowpassed noise sharing the body envelope: real muzzle blast is turbulent,
    // a pure tone reads as synthetic immediately
    const bn = mono(bl, sr);
    white(bn, r, 1);
    biquad(bn, 'lp', P.bodyNoiseHz, 0.9, sr, 0, 2);
    biquad(bn, 'hp', 90, 0.707, sr);
    envAD(bn, 0.0004, P.bodyDecay * 1.25, sr, 1.0);
    addInto(b, bn, P.bodyNoise * 0.5);

    drive(b, 1.6, 1.0);
    addInto(out, b, P.bodyGain);
  }

  /* ---- 3. report (the weapon's voice) ----------------------------------- */
  {
    const rl = Math.min(dur, P.reportDecay * 9 + 0.02);
    const rb = mono(rl, sr);
    white(rb, r, 1);
    biquad(rb, 'bp', P.reportHz * (1 + r.pm(0.05)), P.reportQ, sr, 0, 2);
    // a second, higher resonance: barrel + gas block, spaced inharmonically
    const rb2 = copyOf(rb);
    biquad(rb2, 'bp', P.reportHz * 2.37, P.reportQ * 1.3, sr);
    addInto(rb, rb2, 0.5);
    envAD(rb, 0.0003, P.reportDecay, sr, 1.1);
    addInto(out, rb, P.reportGain * 8.5);
  }

  /* ---- 4. mechanical layer (delayed) ------------------------------------ */
  if (P.mechGain > 0) {
    for (let k = 0; k < P.mechCount; k++) {
      const ex = exciter(0.05, r, 0.0008, sr);
      const m = mono(0.05, sr);
      // A steel bolt carrier: inharmonic partials, short decays. 1 / 1.71 / 2.94
      // is a plate-like ratio set, not a harmonic series — steel is not a string.
      modal(m, ex, P.mechHz * (1 + r.pm(0.05)), [
        [1.0, 0.016, 1.0], [1.71, 0.010, 0.55], [2.94, 0.0065, 0.34], [4.13, 0.004, 0.18],
      ], r, sr, 0.02, 1);
      // plus the dry "clack" of metal-on-metal contact
      const cl = burst(0.010, r, { type: 'bp', freq: P.mechHz * 1.5, Q: 1.6, attack: 0.00008, decay: 0.0018 });
      addInto(m, cl, 0.7);
      biquad(m, 'hp', 700, 0.707, sr);
      envAD(m, 0.00008, 0.012, sr);
      const delay = (P.mechDelay + k * P.mechSpacing) * (1 + r.pm(0.10));
      addInto(out, m, P.mechGain * (k === 0 ? 1 : 0.62), Math.round(delay * sr));
    }
  }

  /* ---- 5. baked near-field tail ----------------------------------------- */
  {
    const t = tailNoise(P.tailLen, r, {
      lo: P.tailLo, hi: P.tailHi, decay: P.tailDecay, curve: P.tailCurve ?? 1.4,
      predelay: 0.006,
    });
    if (P.tailSlap) for (const [dt, g] of P.tailSlap) tap(t, dt, g, sr);
    addInto(out, t, P.tailGain * 3.8, Math.round(0.004 * sr));
  }

  /* ---- glue ------------------------------------------------------------- */
  // A touch of compression pulls the tail up under the transient without
  // flattening the transient itself (2 ms attack lets the crack through).
  compress(out, 0.42, 3.0, 0.0022, 0.14, 1.10, sr);
  // Nothing useful below 34 Hz (it only steals limiter headroom), plus a
  // presence lift that gives the shot its "in the room" bite. The boxy-zone
  // scoop that used to live here is baked into the layer gains instead — one
  // fewer full-length filter pass per variant. finish() handles DC + fade.
  biquad(out, 'hp', 34, 0.707, sr);
  biquad(out, 'peak', 3000, 0.8, sr, 2.5);   // presence / "in the room" bite
  biquad(out, 'hs', 6500, 0.7, sr, 2.5);     // air
  return out;
}

/**
 * Distant version of the same weapon. This is deliberately a DIFFERENT sound,
 * not a filtered copy: at 80 m you hear a dull thump, then the reflections, and
 * essentially none of the muzzle crack's high end.
 */
function gunshotFar(P, r, metres) {
  // BUILT AT 12 kHz. After farField() at 60-100 m there is nothing above about
  // 2 kHz left in this sound at all, so synthesising it at a quarter rate and
  // upsampling costs nothing audible and is ~75% cheaper. Distant fire is 40 of
  // the 100-odd seconds of audio in this bank, so this matters.
  const D = 4;
  const sr = SR / D;
  const dur = P.farLen;
  const out = mono(dur, sr);

  // thump: the body layer only, lower and longer
  const b = mono(Math.min(dur, 0.35), sr);
  const f0 = P.bodyF0 * 0.72 * (1 + r.pm(0.05));
  const f1 = P.bodyF1 * 0.80;
  sweepSine(b, f0, f1, 0.5, 0, sr);
  envAD(b, 0.0025, P.bodyDecay * 2.1, sr, 1.0);
  const bn = mono(Math.min(dur, 0.35), sr);
  white(bn, r, 1);
  biquad(bn, 'lp', 900, 0.9, sr, 0, 2);
  envAD(bn, 0.0018, P.bodyDecay * 2.6, sr);
  addInto(b, bn, 0.85);
  addInto(out, b, 1.0);

  // a heavily softened remnant of the crack — a "pap", not a snap
  const c = mono(0.05, sr);
  white(c, r, 1);
  biquad(c, 'bp', 1450 * (1 + r.pm(0.1)), 0.9, sr, 0, 2);
  envAD(c, 0.0012, 0.012, sr);
  addInto(out, c, 0.55);

  // long diffuse return with discrete slapbacks: at distance the reflections ARE
  // the sound. Multiple taps at scattered times read as "across the city".
  const t = tailNoise(dur * 0.92, r, {
    sr, dec: 1, lo: 130, hi: 2100, decay: P.farTailDecay, curve: 1.1, predelay: 0.02,
  });
  tap(t, 0.081 * (1 + r.pm(0.2)), 0.40, sr);
  tap(t, 0.213 * (1 + r.pm(0.2)), 0.24, sr);
  addInto(out, t, 1.5, Math.round(0.012 * sr));

  farField(out, metres, sr);
  compress(out, 0.34, 2.4, 0.006, 0.22, 1.15, sr);
  return resampleUp(out, D, Math.round(dur * SR));
}

/**
 * Suppressed: the can eats the muzzle blast, so the ratio inverts — the
 * mechanical layer becomes the dominant sound, plus a low "pfft" of gas and
 * almost no tail. Never make a suppressed gun a quiet gunshot; make it a
 * mechanical sound with a puff attached.
 */
function gunshotSuppressed(P, r) {
  const sr = SR;
  const dur = 0.30;
  const out = mono(dur, sr);

  // gas puff: bandpassed noise, soft attack, no highs
  const g = mono(0.09, sr);
  white(g, r, 1);
  biquad(g, 'bp', 640 * (1 + r.pm(0.08)), 0.55, sr, 0, 2);
  biquad(g, 'lp', 2400, 0.7, sr);
  envAD(g, 0.0016, 0.020, sr, 1.1);
  addInto(out, g, 0.60);

  // a much-reduced crack: 15% of normal, and rolled off hard
  const c = mono(0.02, sr);
  white(c, r, 1);
  biquad(c, 'hp', 1800, 0.7, sr, 0, 2);
  biquad(c, 'lp', 5200, 0.7, sr);
  envAD(c, 0.00015, 0.0035, sr);
  addInto(out, c, P.crackGain * 0.16);

  // body reduced and darkened
  const b = mono(0.14, sr);
  sweepSine(b, P.bodyF0 * 0.8, P.bodyF1 * 0.9, 0.6, 0, sr);
  envAD(b, 0.0012, P.bodyDecay * 0.9, sr);
  addInto(out, b, P.bodyGain * 0.42);

  // MECHANICAL LAYER, PROMINENT — this is the sound the player hears
  for (let k = 0; k < 2; k++) {
    const ex = exciter(0.06, r, 0.0007, sr);
    const m = mono(0.06, sr);
    modal(m, ex, P.mechHz * 1.06, [
      [1.0, 0.020, 1.0], [1.71, 0.013, 0.60], [2.94, 0.008, 0.38], [5.2, 0.004, 0.20],
    ], r, sr, 0.02, 1);
    const cl = burst(0.012, r, { type: 'bp', freq: P.mechHz * 1.7, Q: 1.5, attack: 0.00006, decay: 0.0022 });
    addInto(m, cl, 0.95);
    biquad(m, 'hp', 800, 0.707, sr);
    envAD(m, 0.00008, 0.016, sr);
    addInto(out, m, 0.95 * (k ? 0.7 : 1), Math.round((P.mechDelay * 0.85 + k * 0.021) * sr));
  }

  // very short tail — a suppressed shot in a tunnel still slaps a little, but
  // the runtime convolver handles that; the baked part is nearly dry
  addInto(out, tailNoise(0.16, r, { lo: 320, hi: 3200, decay: 0.045, curve: 1.6 }), 0.5, Math.round(0.005 * sr));

  compress(out, 0.5, 2.5, 0.003, 0.09, 1.05, sr);
  biquad(out, 'hp', 60, 0.707, sr);
  return out;
}

/**
 * The *_tail cues WeaponSystem plays non-spatially at 0.7 volume, layered under
 * the spatial shot. Stereo, wide, no transient at all — pure environmental
 * return. These sell "the report is bouncing off the whole street".
 */
function reportTail(P, r) {
  // Built at 24 kHz: a room return has no content above ~5 kHz worth paying
  // full rate for, and there are ~17 seconds of these (stereo) in the bank.
  const D = 2;
  const sr = SR / D;
  const len = P.tailCueLen;
  const src = tailNoise(len, r, {
    sr, dec: 2, lo: P.tailLo * 0.8, hi: Math.min(P.tailHi * 0.9, 5200),
    decay: P.tailCueDecay, curve: 1.15, predelay: 0.012,
  });
  // discrete slapbacks: distinct, audible, and at street-scale times
  tap(src, 0.048 * (1 + r.pm(0.25)), 0.40, sr);
  tap(src, 0.113 * (1 + r.pm(0.25)), 0.27, sr);
  tap(src, 0.219 * (1 + r.pm(0.25)), 0.15, sr);
  // a little flutter so it does not read as a plain noise decay
  comb(src, 0.031 * (1 + r.pm(0.2)), 0.42, 0.30, sr, 3200);
  biquad(src, 'peak', 900, 0.8, sr, 2.0);
  const s = s2(resampleUp(src, D, Math.round(len * SR)), r, 0.5, 11);
  finish(s, 0.5, 0.05);
  return s;
}

/* ========================================================================== */
/* per-weapon acoustics                                                       */
/* ========================================================================== */
//
// Weapons are differentiated by acoustic parameters, not by pitch-shifting one
// buffer. Read the table across a row and you can hear the gun.
//
//  crackHz     highpass corner of the transient — "sharpness"
//  bodyF0/F1   pitch-drop start/end of the muzzle blast — "calibre"
//  bodyDecay   how long the thump lasts — "weight"
//  reportHz/Q  the resonant band that is the weapon's identity
//  mechHz      the pitch of the action's metal
//  mechDelay   how long after the shot the action cycles
//  tail*       baked near-field return

const WEAPON_ACOUSTICS = {
  /* KRG-8, 5.56x45 carbine. Sharp, mid-forward, tight body. The reference. */
  krg8: {
    spitHz: 8600, dur: 0.55, crackHz: 3200, crackDecay: 0.0026, crackGain: 1.00,
    bodyF0: 215, bodyF1: 62, bodyDecay: 0.026, bodyGain: 0.68, bodyNoiseHz: 280, bodyNoise: 0.50,
    reportHz: 1620, reportQ: 1.00, reportDecay: 0.030, reportGain: 0.46,
    mechHz: 2600, mechDelay: 0.026, mechSpacing: 0.019, mechCount: 2, mechGain: 0.26,
    tailLen: 0.42, tailLo: 300, tailHi: 4200, tailDecay: 0.135, tailGain: 0.16,
    tailCueLen: 0.85, tailCueDecay: 0.24,
    farLen: 1.5, farTailDecay: 0.34,
  },

  /* VECTOR-9, 9x19 SMG at 1050 rpm. Thin, fast, blowback-dominant. Because the
     rate of fire is brutal, the tail is SHORT and the body is small — otherwise
     ten overlapping copies turn into mud within a second. */
  vector9: {
    spitHz: 9800, dur: 0.42, crackHz: 3900, crackDecay: 0.0019, crackGain: 0.90,
    bodyF0: 178, bodyF1: 80, bodyDecay: 0.017, bodyGain: 0.52, bodyNoiseHz: 340, bodyNoise: 0.45,
    reportHz: 1980, reportQ: 1.25, reportDecay: 0.019, reportGain: 0.30,
    mechHz: 3400, mechDelay: 0.014, mechSpacing: 0.012, mechCount: 2, mechGain: 0.40,
    tailLen: 0.34, tailLo: 430, tailHi: 5400, tailDecay: 0.085, tailGain: 0.13,
    tailCueLen: 0.55, tailCueDecay: 0.15,
    farLen: 1.1, farTailDecay: 0.24,
  },

  /* M-870 BREACHER, 12 gauge. Broadband low-mid WHUMP. Less snap than a rifle,
     far more air moved. Long tail because a shotgun genuinely excites a room. */
  breacher: {
    spitHz: 6400, dur: 0.90, crackHz: 2100, crackDecay: 0.0042, crackGain: 0.80,
    bodyF0: 168, bodyF1: 44, bodyDecay: 0.078, bodyGain: 1.00, bodyNoiseHz: 520, bodyNoise: 0.90,
    reportHz: 720, reportQ: 0.68, reportDecay: 0.062, reportGain: 0.40,
    mechHz: 1900, mechDelay: 0.0, mechSpacing: 0, mechCount: 0, mechGain: 0,
    tailLen: 0.76, tailLo: 160, tailHi: 3400, tailDecay: 0.30, tailGain: 0.26,
    tailCueLen: 1.35, tailCueDecay: 0.46,
    farLen: 1.6, farTailDecay: 0.52,
  },

  /* LRS-7, .338 Lapua. An ENORMOUS crack and a tail that walks off across the
     city. The supersonic whipcrack layer is what makes a sniper rifle terrifying
     rather than just loud. */
  lrs7: {
    spitHz: 7600, dur: 1.25, crackHz: 2600, crackDecay: 0.0060, crackGain: 1.00,
    bodyF0: 248, bodyF1: 38, bodyDecay: 0.085, bodyGain: 0.82, bodyNoiseHz: 420, bodyNoise: 0.62,
    reportHz: 1320, reportQ: 0.78, reportDecay: 0.052, reportGain: 0.56,
    mechHz: 2200, mechDelay: 0.0, mechSpacing: 0, mechCount: 0, mechGain: 0,
    tailLen: 1.10, tailLo: 120, tailHi: 3000, tailDecay: 0.62, tailCurve: 1.05, tailGain: 0.30,
    tailSlap: [[0.071, 0.34], [0.163, 0.24], [0.312, 0.15], [0.508, 0.09]],
    tailCueLen: 2.20, tailCueDecay: 0.78,
    farLen: 1.9, farTailDecay: 0.80,
    whipcrack: true,
  },

  /* SIDEARM-45, .45 ACP. Snappy, small, slide-dominant. Subsonic-ish so the
     crack is less pointed than a rifle's. */
  sidearm45: {
    spitHz: 9200, dur: 0.48, crackHz: 3400, crackDecay: 0.0022, crackGain: 0.86,
    bodyF0: 196, bodyF1: 72, bodyDecay: 0.024, bodyGain: 0.62, bodyNoiseHz: 320, bodyNoise: 0.50,
    reportHz: 1700, reportQ: 1.15, reportDecay: 0.024, reportGain: 0.30,
    mechHz: 3000, mechDelay: 0.029, mechSpacing: 0.022, mechCount: 2, mechGain: 0.34,
    tailLen: 0.40, tailLo: 380, tailHi: 4800, tailDecay: 0.105, tailGain: 0.14,
    tailCueLen: 0.62, tailCueDecay: 0.19,
    farLen: 1.2, farTailDecay: 0.26,
  },

  /* ---- enemy weapons -------------------------------------------------------
     Given their own acoustics rather than reusing the player's: hearing "your"
     rifle fired at you is confusing, and enemy fire needs to sit slightly
     further back in the mix so player fire always wins. */

  ai_rifle: {
    spitHz: 8000, dur: 0.62, crackHz: 2900, crackDecay: 0.0028, crackGain: 0.94,
    bodyF0: 205, bodyF1: 58, bodyDecay: 0.030, bodyGain: 0.72, bodyNoiseHz: 300, bodyNoise: 0.52,
    reportHz: 1480, reportQ: 0.92, reportDecay: 0.034, reportGain: 0.44,
    mechHz: 2400, mechDelay: 0.028, mechSpacing: 0.020, mechCount: 2, mechGain: 0.22,
    tailLen: 0.50, tailLo: 280, tailHi: 3900, tailDecay: 0.16, tailGain: 0.20,
    tailCueLen: 0.9, tailCueDecay: 0.28,
    farLen: 1.6, farTailDecay: 0.38,
  },
  ai_smg: {
    spitHz: 9400, dur: 0.45, crackHz: 3600, crackDecay: 0.0020, crackGain: 0.86,
    bodyF0: 172, bodyF1: 76, bodyDecay: 0.019, bodyGain: 0.54, bodyNoiseHz: 330, bodyNoise: 0.48,
    reportHz: 1820, reportQ: 1.20, reportDecay: 0.021, reportGain: 0.30,
    mechHz: 3200, mechDelay: 0.015, mechSpacing: 0.013, mechCount: 2, mechGain: 0.36,
    tailLen: 0.36, tailLo: 400, tailHi: 5000, tailDecay: 0.095, tailGain: 0.15,
    tailCueLen: 0.58, tailCueDecay: 0.17,
    farLen: 1.1, farTailDecay: 0.26,
  },
  ai_dmr: {
    spitHz: 7400, dur: 1.00, crackHz: 2700, crackDecay: 0.0044, crackGain: 0.98,
    bodyF0: 228, bodyF1: 46, bodyDecay: 0.062, bodyGain: 0.94, bodyNoiseHz: 380, bodyNoise: 0.70,
    reportHz: 1150, reportQ: 0.85, reportDecay: 0.046, reportGain: 0.36,
    mechHz: 2300, mechDelay: 0.035, mechSpacing: 0.026, mechCount: 2, mechGain: 0.24,
    tailLen: 0.95, tailLo: 150, tailHi: 3200, tailDecay: 0.42, tailGain: 0.27,
    tailSlap: [[0.066, 0.30], [0.152, 0.20]],
    tailCueLen: 1.6, tailCueDecay: 0.55,
    farLen: 1.7, farTailDecay: 0.64,
  },
  ai_lmg: {
    spitHz: 7000, dur: 0.75, crackHz: 2500, crackDecay: 0.0034, crackGain: 0.96,
    bodyF0: 232, bodyF1: 50, bodyDecay: 0.042, bodyGain: 0.86, bodyNoiseHz: 340, bodyNoise: 0.62,
    reportHz: 1240, reportQ: 0.86, reportDecay: 0.040, reportGain: 0.48,
    mechHz: 1950, mechDelay: 0.020, mechSpacing: 0.015, mechCount: 3, mechGain: 0.34,
    tailLen: 0.62, tailLo: 220, tailHi: 3600, tailDecay: 0.22, tailGain: 0.24,
    tailCueLen: 1.05, tailCueDecay: 0.34,
    farLen: 1.8, farTailDecay: 0.46,
  },
};

/** The supersonic whipcrack that trails a high-velocity rifle round. */
function addWhipcrack(out, r) {
  const sr = SR;
  const w = mono(0.06, sr);
  white(w, r, 1);
  // a fast downward band sweep 9 kHz -> 1.6 kHz reads as a bullet leaving
  biquadMod(w, 'bp', (t01) => 9000 - 7400 * Math.pow(t01, 0.5), 3.0, sr, 16);
  envAD(w, 0.0002, 0.010, sr);
  addInto(out, w, 2.4, Math.round(0.011 * sr));
  return out;
}

/* ========================================================================== */
/* build                                                                      */
/* ========================================================================== */

export function build(seed = 0xA17) {
  const entries = [];

  // Variant counts are highest where the retrigger rate is highest. The SMG at
  // 1050 rpm fires 17.5 rounds/second; with 6 variants and +/-4% detune the
  // pattern length before an audible repeat is effectively unnoticeable.
  const VARIANTS = {
    krg8: 5, vector9: 6, breacher: 4, lrs7: 4, sidearm45: 5,
    // Enemy fire is usually heard at distance (where the *_far variants take
    // over) and is trimmed 3.5 dB, so it needs fewer near variants than the
    // player's own weapon, which is always 40 cm from the player's ear.
    ai_rifle: 4, ai_smg: 5, ai_dmr: 3, ai_lmg: 4,
  };

  const NAME = {
    krg8: 'krg8_fire', vector9: 'vector9_fire', breacher: 'breacher_fire',
    lrs7: 'lrs7_fire', sidearm45: 'sidearm_fire',
    ai_rifle: 'ai_rifle', ai_smg: 'ai_smg', ai_dmr: 'ai_dmr', ai_lmg: 'ai_lmg',
  };
  const TAIL_NAME = {
    krg8: 'rifle_tail', vector9: 'smg_tail', breacher: 'shotgun_tail',
    lrs7: 'sniper_tail', sidearm45: 'pistol_tail',
  };

  // enemy fire is trimmed ~3.5 dB so the player's own weapon always dominates
  const AI_TRIM = { ai_rifle: 0.68, ai_smg: 0.66, ai_dmr: 0.72, ai_lmg: 0.70 };

  for (const key of Object.keys(WEAPON_ACOUSTICS)) {
    const P = WEAPON_ACOUSTICS[key];
    const n = VARIANTS[key] || 4;
    const isAI = key.startsWith('ai_');
    const trim = isAI ? AI_TRIM[key] : 1;

    /* ---- near ----------------------------------------------------------- */
    const near = [];
    for (let i = 0; i < n; i++) {
      const r = makeSeed(seed + i * 977 + key.charCodeAt(0) * 31 + key.length * 7);
      const b = gunshotCore(P, r);
      if (P.whipcrack) addWhipcrack(b, r);
      near.push(m1(b, 0.86 * trim, 0.012));
    }
    entries.push({
      name: NAME[key],
      variants: near,
      bus: 'weapons',
      gain: 1.0,
      priority: isAI ? 8 : 10,
      pitchJitter: key === 'vector9' || key === 'ai_smg' ? 0.045 : 0.030,
      gainJitter: 0.10,
      panning: 'equalpower',      // fires 17x/s: HRTF convolution is not affordable
      refDist: 6, rolloff: 1.05, maxDist: 400,
      far: NAME[key] + '_far',
      farStart: 26, farFull: 62,  // crossfade window, metres
      sendScale: 1.25,            // gunfire is what excites the room
      duck: 0.55,                 // how hard this ducks ambience (0..1)
    });

    /* ---- far ------------------------------------------------------------ */
    const far = [];
    const fn = Math.max(3, n - 2);
    for (let i = 0; i < fn; i++) {
      const r = makeSeed(seed + 4001 + i * 613 + key.charCodeAt(1) * 17);
      far.push(m1(gunshotFar(P, r, 70 + r.range(-14, 30)), 0.62 * trim, 0.05));
    }
    entries.push({
      name: NAME[key] + '_far',
      variants: far,
      bus: 'weapons',
      gain: 1.0,
      priority: isAI ? 5 : 6,
      pitchJitter: 0.055,
      gainJitter: 0.14,
      panning: 'equalpower',
      refDist: 14, rolloff: 0.72, maxDist: 600,
      sendScale: 1.6,
      airAbsorb: 0.55,            // already baked in; do less at runtime
      duck: 0.30,
    });

    /* ---- suppressed (player weapons only) ------------------------------- */
    if (!isAI && P.mechGain > 0) {
      const sup = [];
      for (let i = 0; i < 4; i++) {
        const r = makeSeed(seed + 9001 + i * 419 + key.length * 53);
        sup.push(m1(gunshotSuppressed(P, r), 0.58, 0.02));
      }
      entries.push({
        name: NAME[key] + '_sup',
        variants: sup,
        bus: 'weapons', gain: 1.0, priority: 9,
        pitchJitter: 0.035, gainJitter: 0.10, panning: 'equalpower',
        refDist: 4, rolloff: 1.35, maxDist: 160,
        sendScale: 0.55, duck: 0.22,
      });
    }

    /* ---- the *_tail cue (player weapons only; stereo, non-spatial) ------ */
    if (TAIL_NAME[key]) {
      const tails = [];
      for (let i = 0; i < 3; i++) {
        tails.push(reportTail(P, makeSeed(seed + 20011 + i * 331 + key.charCodeAt(0))));
      }
      entries.push({
        name: TAIL_NAME[key],
        variants: tails,
        bus: 'weapons',
        gain: 0.62,
        priority: 4,
        pitchJitter: 0.05,
        gainJitter: 0.12,
        panning: 'none',
        // The tail already IS reverb; sending it to the convolver would smear it
        // into soup. Instead its level is scaled by the active reverb preset at
        // play time (see AudioSystem._reverbTailScale).
        sendScale: 0.0,
        reverbScaled: true,
        duck: 0.35,
      });
    }
  }

  /* ---- dry fire ---------------------------------------------------------- */
  // A firing pin dropping on nothing: pure mechanical. Bright, tiny, and it must
  // be instantly distinguishable from a shot or players will not understand why
  // nothing happened.
  {
    const v = [];
    for (let i = 0; i < 4; i++) {
      const r = makeSeed(seed + 555 + i * 97);
      const sr = SR;
      const b = mono(0.14, sr);
      const ex = exciter(0.10, r, 0.0004, sr);
      modal(b, ex, 3100 * (1 + r.pm(0.05)), [
        [1.0, 0.012, 1.0], [1.63, 0.008, 0.5], [2.71, 0.005, 0.3], [4.4, 0.003, 0.15],
      ], r, sr, 0.02, 1);
      addInto(b, burst(0.008, r, { type: 'hp', freq: 2400, Q: 0.7, attack: 0.00005, decay: 0.0012 }), 0.9);
      // spring return, a hair later
      addInto(b, burst(0.02, r, { type: 'bp', freq: 5200, Q: 2.4, attack: 0.0001, decay: 0.004 }),
        0.35, Math.round(0.018 * sr));
      biquad(b, 'hp', 900, 0.707, sr, 0, 2);
      envAD(b, 0.00005, 0.030, sr);
      v.push(m1(b, 0.44, 0.008));
    }
    entries.push({
      name: 'dry_click', variants: v, bus: 'weapons', gain: 0.85, priority: 6,
      pitchJitter: 0.05, gainJitter: 0.08, panning: 'none', sendScale: 0.3, duck: 0,
    });
  }

  return entries;
}

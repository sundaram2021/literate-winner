// ---------------------------------------------------------------------------
// src/audio/banks/ambience.js — the environmental bed, its one-shot population,
// explosions, and the adaptive music layers.
//
// HOW THIS AVOIDS SOUNDING LOOPED
// A single looping ambience buffer is recognisable within about 20 seconds, and
// once you hear the loop you cannot unhear it. Three defences, all used here:
//
//   1. The beds are built from SLOW RANDOM MODULATION, not from periodic LFOs.
//      Wind cutoff, wind level and the low rumble are each driven by an
//      independent smoothed random walk over the whole buffer, so there is no
//      shared period for the ear to latch onto.
//   2. Each bed is CROSSFADE-LOOPED (loopify) at a prime-ish length, and
//      AudioSystem plays two beds at slightly different playbackRates so their
//      combined period is minutes long.
//   3. The distinctive events — a distant burst of gunfire, an artillery rumble,
//      a bird, a sheet of metal creaking, a vehicle — are NOT in the bed. They
//      are one-shots scheduled at random intervals, at random pans and random
//      distances. That randomised sparse layer is what the ear actually uses to
//      judge repetition, and it never repeats.
//
// Beds are synthesised at 12 kHz and upsampled: wind and rumble have nothing
// above 5 kHz, and 3 stereo beds at full rate would be ~120 ms of the budget on
// their own. The one air-hiss layer that does want top end is added at full rate
// afterwards.
//
// EXPLOSIONS live here rather than in weapons.js because they are an
// environmental event: the interesting part is not the charge, it is the 3
// seconds of city afterwards.
// ---------------------------------------------------------------------------

import {
  SR, makeSeed, mono, white, pink, brown, sparse, biquad, biquadMod, envAD,
  envFn, osc, sweepSine, addInto, scale, drive, compress, softClip, fadeIn,
  fadeOut, dcBlock, normalize, toSnd, m1, s2, burst, exciter, modal, resonate,
  tailNoise, farField, tap, comb, allpass, whine, finish, copyOf, loopify,
  resampleUp, panInto, TAU,
} from '../synth.js';

/* ========================================================================== */
/* modulation source                                                          */
/* ========================================================================== */

/**
 * Smoothed random walk in 0..1, evaluated at `n` control points and read back by
 * normalised position. This is the anti-loop engine: no period, no symmetry.
 */
function walk(r, n, smooth = 0.18) {
  const a = new Float32Array(n);
  let v = r();
  for (let i = 0; i < n; i++) {
    v += (r() - 0.5) * smooth;
    if (v < 0) v = -v;
    if (v > 1) v = 2 - v;
    a[i] = v;
  }
  // two smoothing passes so it drifts rather than jitters
  for (let p = 0; p < 2; p++) {
    for (let i = 1; i < n; i++) a[i] = a[i] * 0.35 + a[i - 1] * 0.65;
    for (let i = n - 2; i >= 0; i--) a[i] = a[i] * 0.35 + a[i + 1] * 0.65;
  }
  return a;
}

const readWalk = (a, t01) => {
  const x = t01 * (a.length - 1);
  const i = x | 0;
  const f = x - i;
  const v0 = a[i] || 0;
  const v1 = a[Math.min(a.length - 1, i + 1)] || 0;
  return v0 + (v1 - v0) * f;
};

/* ========================================================================== */
/* beds                                                                       */
/* ========================================================================== */

/**
 * BED PRESETS. Each is a different place, not a filtered version of one place.
 *
 *  wind      {gain, lo, hi, moveLo, moveHi}  filtered noise + a moving cutoff
 *  rumble    {gain, hz}                       distant city / traffic / wind load
 *  hum       {gain, hz}                        electrical or mechanical tone
 *  drip      n drips per bed (tunnel)
 *  creak     n metal groans per bed
 *  air       full-rate hiss level (room air / high wind detail)
 */
const BEDS = {
  // Open street. Wind is the主 character: broad, moving, present. Plus a low
  // city rumble and a faint high air hiss.
  outdoor: {
    len: 9.0,
    wind: { gain: 1.0, lo: 190, hi: 2600, moveLo: 380, moveHi: 1750, q: 0.62 },
    rumble: { gain: 0.42, hz: 58 },
    hum: null, drip: 0, creak: 2, air: 0.16, width: 1.0,
  },
  // Enclosed underpass. NO wind — that is the single most important difference,
  // and it is what makes walking into a tunnel feel like walking indoors. What
  // replaces it: a low pressurised rumble, water dripping, and the reverberant
  // hum of a big concrete tube.
  tunnel: {
    len: 8.0,
    wind: { gain: 0.20, lo: 90, hi: 620, moveLo: 150, moveHi: 400, q: 0.5 },
    rumble: { gain: 0.85, hz: 44 },
    hum: { gain: 0.14, hz: 118 },
    drip: 5, creak: 1, air: 0.04, width: 0.45,
  },
  // Building interior. Mostly silence with a mains hum and the odd structural
  // tick. Quiet ambience is harder than loud ambience: the temptation is to fill
  // it, and filling it destroys the contrast with outside.
  interior: {
    len: 8.0,
    wind: { gain: 0.28, lo: 120, hi: 900, moveLo: 220, moveHi: 620, q: 0.55 },
    rumble: { gain: 0.30, hz: 52 },
    hum: { gain: 0.10, hz: 100 },
    drip: 1, creak: 3, air: 0.07, width: 0.7,
  },
};

export const BED_LIST = Object.keys(BEDS);

function bedChannel(B, r, side, wsr, len) {
  const n = Math.round(len * wsr);
  const out = new Float32Array(n);

  /* ---- wind: noise through a slowly-moving bandpass --------------------- */
  if (B.wind.gain > 0) {
    const w = new Float32Array(n);
    pink(w, r, 1);
    const cut = walk(r, 42, 0.22);
    const lvl = walk(r, 31, 0.26);
    biquadMod(w, 'bp', (t01) => {
      const k = readWalk(cut, t01);
      return B.wind.moveLo + (B.wind.moveHi - B.wind.moveLo) * k;
    }, B.wind.q, wsr, 96);
    biquad(w, 'hp', B.wind.lo, 0.707, wsr);
    biquad(w, 'lp', Math.min(B.wind.hi, wsr * 0.44), 0.707, wsr);
    // gusting: level modulated by its own independent walk, floored so the wind
    // never fully disappears (silence in an ambience bed reads as a bug)
    envFn(w, (t01) => 0.40 + 0.60 * readWalk(lvl, t01));
    addInto(out, w, B.wind.gain * 2.6);
  }

  /* ---- low rumble: brown noise, resonated, very slow level walk --------- */
  if (B.rumble.gain > 0) {
    const rb = new Float32Array(n);
    brown(rb, r, 1);
    biquad(rb, 'lp', B.rumble.hz * 3.2, 0.9, wsr, 0, 2);
    biquad(rb, 'hp', 26, 0.707, wsr);
    const lvl = walk(r, 17, 0.30);
    envFn(rb, (t01) => 0.45 + 0.55 * readWalk(lvl, t01));
    addInto(out, rb, B.rumble.gain * 0.85);
  }

  /* ---- mechanical / mains hum ------------------------------------------- */
  if (B.hum) {
    const h = new Float32Array(n);
    // slight inharmonic partial and a slow beat so it is not a pure test tone
    osc(h, B.hum.hz * (side ? 1.0012 : 1), 1, wsr, 'sine');
    osc(h, B.hum.hz * 2.98, 0.22, wsr, 'sine');
    osc(h, B.hum.hz * 4.93, 0.08, wsr, 'sine');
    const lvl = walk(r, 13, 0.20);
    envFn(h, (t01) => 0.6 + 0.4 * readWalk(lvl, t01));
    addInto(out, h, B.hum.gain);
  }

  /* ---- water drips ------------------------------------------------------ */
  for (let k = 0; k < B.drip; k++) {
    const dl = Math.round(0.30 * wsr);
    const d = new Float32Array(dl);
    // A drip is a short downward pitch sweep — the Helmholtz frequency of the
    // cavity the droplet leaves rises as it closes. Sweeping UP is the classic
    // water-drop cue; sweeping down sounds like a bloop.
    const f = r.range(700, 1900);
    sweepSine(d, f * 0.55, f, 0.6, 0, wsr);
    envAD(d, 0.0012, 0.022, wsr);
    addInto(d, (() => {
      const t = new Float32Array(dl);
      white(t, r, 1);
      biquad(t, 'bp', f * 1.6, 2.0, wsr, 0, 2);
      envAD(t, 0.0006, 0.008, wsr);
      return t;
    })(), 0.35);
    // small local reverb so the drip is clearly inside a hard space
    addInto(d, tailNoise(0.24, r, { sr: wsr, dec: 1, lo: 400, hi: Math.min(3000, wsr * 0.4), decay: 0.055, curve: 1.3 }), 0.25);
    addInto(out, d, r.range(0.18, 0.42), Math.round(r() * (n - dl)));
  }

  /* ---- metal groaning --------------------------------------------------- */
  for (let k = 0; k < B.creak; k++) {
    const cl = Math.round(r.range(0.7, 1.8) * wsr);
    const c = new Float32Array(cl);
    white(c, r, 1);
    const f0 = r.range(170, 460);
    // A slow upward-drifting high-Q band: metal under load, yielding by degrees.
    biquadMod(c, 'bp', (t01) => f0 * (1 + 0.55 * Math.pow(t01, 0.7)), 11, wsr, 96);
    envFn(c, (t01) => Math.min(1, t01 * 5) * Math.pow(1 - t01, 1.4)
      // stick-slip: the groan stutters as the joint slips
      * (0.55 + 0.45 * Math.sin(t01 * 90 + Math.sin(t01 * 23) * 4)));
    addInto(out, c, r.range(0.10, 0.26), Math.round(r() * Math.max(1, n - cl)));
  }

  return out;
}

function bed(name, r) {
  const B = BEDS[name];
  const D = 4;
  const wsr = SR / D;
  // Independent noise per channel: a mono bed duplicated to both ears sounds
  // like a plugin, and it collapses the sense of being inside a space.
  const L = resampleUp(bedChannel(B, r, 0, wsr, B.len), D, Math.round(B.len * SR));
  const R = resampleUp(bedChannel(B, r, 1, wsr, B.len), D, Math.round(B.len * SR));
  // narrow the image for enclosed spaces
  if (B.width < 1) {
    const m = 0.5 * (1 - B.width);
    for (let i = 0; i < L.length; i++) {
      const l = L[i], rr = R[i];
      L[i] = l * (1 - m) + rr * m;
      R[i] = rr * (1 - m) + l * m;
    }
  }
  // full-rate air detail on top: the only part that wants real high frequency
  if (B.air > 0) {
    for (const ch of [L, R]) {
      const a = new Float32Array(ch.length);
      pink(a, r, 1);
      biquad(a, 'hp', 3200, 0.707, SR, 0, 2);
      const lvl = walk(r, 23, 0.24);
      envFn(a, (t01) => 0.4 + 0.6 * readWalk(lvl, t01));
      addInto(ch, a, B.air * 2.0);
    }
  }
  const s = loopify(finish(toSnd([L, R]), 0.34, 0.001), 1.4);
  return s;
}

/* ========================================================================== */
/* explosions                                                                 */
/* ========================================================================== */

/**
 * FOUR LAYERS plus the runtime global effect that AudioSystem applies:
 *   1. A massive low-frequency impulse with a long pitch drop (180 -> 22 Hz).
 *      This is the concussion. It must be mostly BELOW 80 Hz or it reads as a
 *      big gunshot rather than a bomb.
 *   2. A broadband crack + debris/crackle layer: sparse impulses over 600 ms,
 *      the sound of fragments and masonry.
 *   3. A rising smoke/hiss tail: bandpassed noise whose centre climbs while its
 *      level falls. Counter-intuitive but correct — the dust cloud gets brighter
 *      relative to the fading low end.
 *   4. A long reverberant return with discrete slapbacks off the whole street.
 * AudioSystem adds: master lowpass dip + a fading tinnitus sine, when close.
 */
function explosion(r, big) {
  const sr = SR;
  const dur = big ? 3.4 : 2.6;
  const out = mono(dur, sr);

  /* 1. concussion */
  {
    const b = mono(1.10, sr);
    sweepSine(b, (big ? 195 : 165) * (1 + r.pm(0.08)), big ? 21 : 27, 0.42, 0.14, sr);
    envAD(b, 0.0015, big ? 0.16 : 0.115, sr, 1.05);
    // turbulent low noise sharing the envelope — a pure sine is a kick drum
    const bn = mono(1.10, sr);
    brown(bn, r, 1);
    biquad(bn, 'lp', 240, 0.9, sr, 0, 2);
    envAD(bn, 0.0012, big ? 0.20 : 0.14, sr);
    addInto(b, bn, 0.85);
    drive(b, 1.5, 1);
    addInto(out, b, 1.0);
  }

  /* 1b. the initial crack — the detonation front */
  {
    const c = mono(0.06, sr);
    white(c, r, 1);
    biquad(c, 'hp', 1600, 0.7, sr, 0, 2);
    envAD(c, 0.00015, 0.0055, sr);
    drive(c, 2.4, 1);
    addInto(out, c, 0.62);
  }

  /* 2. debris / fragmentation crackle */
  {
    const g = mono(0.85, sr);
    sparse(g, r, 0.055, 1);
    biquad(g, 'bp', 2200, 0.9, sr, 0, 2);
    envFn(g, (t01) => Math.pow(1 - t01, 1.9) * Math.min(1, t01 * 22));
    addInto(out, g, 0.44, Math.round(0.010 * sr));
    // a handful of discrete large pieces landing, out to 1.5 s
    for (let k = 0; k < 7; k++) {
      const p = mono(0.14, sr);
      const ex = exciter(0.14, r, 0.0008, sr);
      modal(p, ex, r.range(240, 1400), [[1, 0.030, 1], [1.62, 0.018, 0.5], [2.4, 0.010, 0.25]], r, sr, 0.04, 1);
      envAD(p, 0.0002, 0.020, sr);
      addInto(out, p, r.range(0.06, 0.20), Math.round(r.range(0.14, 1.45) * sr));
    }
  }

  /* 3. rising smoke / dust hiss */
  {
    const h = mono(dur * 0.62, sr);
    pink(h, r, 1);
    biquadMod(h, 'bp', (t01) => 700 + 2600 * Math.pow(t01, 0.65), 0.75, sr, 64);
    envFn(h, (t01) => Math.min(1, t01 * 6) * Math.pow(1 - t01, 1.7));
    addInto(out, h, 0.34, Math.round(0.020 * sr));
  }

  /* 4. the city answering back */
  {
    const t = tailNoise(dur * 0.9, r, { lo: 110, hi: 3400, decay: big ? 0.70 : 0.52, curve: 1.05, predelay: 0.03 });
    tap(t, 0.058 * (1 + r.pm(0.2)), 0.40, sr);
    tap(t, 0.137 * (1 + r.pm(0.2)), 0.30, sr);
    tap(t, 0.286 * (1 + r.pm(0.2)), 0.20, sr);
    tap(t, 0.521 * (1 + r.pm(0.2)), 0.11, sr);
    addInto(out, t, 0.70, Math.round(0.018 * sr));
  }

  compress(out, 0.40, 3.2, 0.004, 0.28, 1.10, sr);
  biquad(out, 'hp', 24, 0.707, sr);
  return out;
}

/* ========================================================================== */
/* music — a tense adaptive bed, deliberately minimal                          */
/* ========================================================================== */
//
// Three stems, all in D minor-ish, all loopable, crossfaded by combat intensity:
//   mus_drone    always present at low level. A detuned low D with a slow filter
//                breath. Carries dread and nothing else.
//   mus_pulse    a 16th-note filtered pulse at ~92 bpm. Fades in as combat
//                starts. This is the "something is happening" layer.
//   mus_tension  a high, slow, dissonant swell (minor 2nd against the root).
//                Only at peak intensity.
// Rule followed throughout: music must never occupy 200 Hz - 4 kHz with any
// energy, because that is where gunfire and callouts live. Everything here is
// either below 160 Hz or above 4.5 kHz. That is why it can stay audible without
// ever fighting the gunplay.

const ROOT = 73.42; // D2

function musDrone(r) {
  const sr = SR;
  const len = 10.0;
  const D = 4;
  const wsr = SR / D;
  const n = Math.round(len * wsr);
  const chans = [];
  for (let ch = 0; ch < 2; ch++) {
    const b = new Float32Array(n);
    // three detuned saws an octave apart: beating between them gives the drone
    // its slow unsettled movement for free
    const det = ch ? 1.0 : -1.0;
    osc(b, ROOT * (1 + det * 0.0016), 0.5, wsr, 'saw');
    osc(b, ROOT * 0.5 * (1 - det * 0.0021), 0.42, wsr, 'saw');
    osc(b, ROOT * 1.4983 * (1 + det * 0.0031), 0.18, wsr, 'saw'); // a flat fifth-ish
    const cut = walk(r, 19, 0.22);
    biquadMod(b, 'lp', (t01) => 110 + 190 * readWalk(cut, t01), 1.1, wsr, 128);
    biquad(b, 'hp', 34, 0.707, wsr);
    const lvl = walk(r, 11, 0.18);
    envFn(b, (t01) => 0.55 + 0.45 * readWalk(lvl, t01));
    chans.push(resampleUp(b, D, Math.round(len * SR)));
  }
  return loopify(finish(toSnd(chans), 0.42, 0.001), 1.8);
}

function musPulse(r) {
  const sr = SR;
  const bpm = 92;
  const beat = 60 / bpm;
  const len = beat * 8;                 // two bars
  const chans = [];
  for (let ch = 0; ch < 2; ch++) {
    const b = mono(len, sr);
    const step = beat / 4;              // 16ths
    const steps = Math.round(len / step);
    // A sparse, syncopated pattern rather than every 16th: a machine-gun of
    // 16ths reads as a demo, a gappy pattern reads as composed.
    const pat = [1, 0, 0.45, 0, 0.7, 0, 0, 0.5, 1, 0, 0.4, 0.55, 0.7, 0, 0.45, 0,
      1, 0, 0.5, 0, 0.7, 0, 0.4, 0, 1, 0.35, 0, 0.6, 0.75, 0, 0.5, 0.4];
    for (let i = 0; i < steps; i++) {
      const g = pat[i % pat.length];
      if (g <= 0) continue;
      const p = mono(0.16, sr);
      // a plucked, muted low note: fast pitch drop into the root
      sweepSine(p, ROOT * 2 * 1.05, ROOT * 2, 0.5, 0.30, sr);
      envAD(p, 0.0018, 0.030 + 0.02 * g, sr, 1.1);
      // a tiny top-end tick so it has definition on small speakers, placed WAY
      // above the gunfire band
      addInto(p, burst(0.012, r, { type: 'hp', freq: 6800, Q: 0.8, attack: 0.0002, decay: 0.0022 }), 0.16 * g);
      // WRAPPING add, and deliberately NO loopify() afterwards. A rhythmic loop
      // cannot be crossfade-looped: loopify shortens the buffer by the crossfade
      // length, which would turn an exact 8-beat bar into 7.46 beats and put the
      // pulse permanently out of its own meter. Instead the tail of the last
      // note wraps around into the head, so the buffer length stays exactly
      // beat*8 and the loop point is both seamless and in time.
      const off = Math.round((i * step + r.pm(0.004)) * sr);
      const gg = g * (0.85 + (ch ? 0.06 : -0.06));
      for (let k = 0; k < p.length; k++) b[(off + k) % b.length] += p[k] * gg;
    }
    biquad(b, 'notch', 900, 0.6, sr);   // stay out of the weapon band
    chans.push(b);
  }
  return finish(toSnd(chans), 0.40, 0);
}

function musTension(r) {
  const sr = SR;
  const len = 7.0;
  const D = 2;
  const wsr = SR / D;
  const n = Math.round(len * wsr);
  const chans = [];
  for (let ch = 0; ch < 2; ch++) {
    const b = new Float32Array(n);
    // A high cluster: root x16 and a minor 2nd above it. The beating between
    // them is the anxiety. Kept above 4.5 kHz so it never masks a callout.
    const f = ROOT * 16;
    osc(b, f * (1 + (ch ? 0.0009 : -0.0009)), 0.5, wsr, 'sine');
    osc(b, f * 1.0595, 0.34, wsr, 'sine');
    osc(b, f * 1.5, 0.14, wsr, 'sine');
    biquad(b, 'hp', 4200, 0.707, wsr);
    const lvl = walk(r, 9, 0.30);
    envFn(b, (t01) => (0.25 + 0.75 * readWalk(lvl, t01)) * (0.4 + 0.6 * Math.sin(Math.PI * t01) ** 0.5));
    // a slow shimmer
    const sh = new Float32Array(n);
    pink(sh, r, 1);
    biquad(sh, 'bp', 7200, 0.8, wsr, 0, 2);
    const sl = walk(r, 15, 0.28);
    envFn(sh, (t01) => readWalk(sl, t01) * 0.8);
    addInto(b, sh, 0.30);
    chans.push(resampleUp(b, D, Math.round(len * SR)));
  }
  return loopify(finish(toSnd(chans), 0.30, 0.001), 1.2);
}

/* ========================================================================== */
/* build                                                                      */
/* ========================================================================== */

export function build(seed = 0xAB1) {
  const entries = [];
  const push = (name, variants, o = {}) => entries.push(Object.assign({
    name, variants, bus: 'ambience', gain: 1.0, priority: 2,
    pitchJitter: 0, gainJitter: 0, panning: 'none', sendScale: 0, duck: 0,
  }, o));

  /* ---- beds -------------------------------------------------------------- */
  for (const name of BED_LIST) {
    push('bed_' + name, [bed(name, makeSeed(seed + name.charCodeAt(0) * 137))], {
      loop: true, gain: 1.0, priority: 0,
    });
  }

  /* ---- one-shot population ---------------------------------------------- */

  // Distant firefights. Heavily filtered, long-tailed, and each variant is a
  // different BURST SHAPE (a 3-round burst, a long auto rip, two single shots)
  // rather than the same burst re-pitched.
  {
    const shapes = [
      [0, 0.09, 0.18],
      [0, 0.075, 0.15, 0.225, 0.30],
      [0, 0.42],
      [0, 0.06, 0.12, 0.18, 0.24, 0.30, 0.36, 0.42],
      [0, 0.31, 0.55],
      [0, 0.08, 0.155, 0.60, 0.68],
    ];
    const v = [];
    for (let i = 0; i < 6; i++) {
      const r = makeSeed(seed + 2000 + i * 331);
      const D = 4;
      const wsr = SR / D;
      const len = 2.6;
      const n = Math.round(len * wsr);
      const b = new Float32Array(n);
      const dist = r.range(90, 220);
      for (const t of shapes[i]) {
        const sh = new Float32Array(Math.round(0.9 * wsr));
        sweepSine(sh, r.range(150, 210), r.range(40, 60), 0.5, 0, wsr);
        envAD(sh, 0.003, 0.035, wsr);
        const sn = new Float32Array(sh.length);
        white(sn, r, 1);
        biquad(sn, 'lp', 800, 0.9, wsr, 0, 2);
        envAD(sn, 0.002, 0.028, wsr);
        addInto(sh, sn, 0.8);
        addInto(b, sh, r.range(0.7, 1.0), Math.round(t * (1 + r.pm(0.08)) * wsr));
      }
      // the city's answer: a long, dark, multiply-reflected return
      const t = tailNoise(2.2, r, { sr: wsr, dec: 1, lo: 90, hi: 1300, decay: 0.55, curve: 1.0, predelay: 0.05 });
      tap(t, 0.11, 0.35, wsr); tap(t, 0.27, 0.22, wsr); tap(t, 0.63, 0.12, wsr);
      addInto(b, t, 0.9);
      farField(b, dist, wsr);
      v.push(m1(resampleUp(b, D, Math.round(len * SR)), 0.30, 0.08));
    }
    push('amb_gunfire', v, {
      priority: 1, pitchJitter: 0.09, gainJitter: 0.28,
      panning: 'equalpower', refDist: 40, rolloff: 0.35, maxDist: 800, sendScale: 0.7,
    });
  }

  // Artillery: pure sub-bass rumble with a very long, very dark tail. Almost no
  // information above 200 Hz — that is what makes it read as kilometres away.
  {
    const v = [];
    for (let i = 0; i < 4; i++) {
      const r = makeSeed(seed + 2600 + i * 271);
      const D = 4;
      const wsr = SR / D;
      const len = 4.0;
      const n = Math.round(len * wsr);
      const b = new Float32Array(n);
      const hits = i === 0 ? 1 : i === 3 ? 4 : 2;
      for (let k = 0; k < hits; k++) {
        const h = new Float32Array(Math.round(2.2 * wsr));
        sweepSine(h, r.range(78, 105), r.range(19, 26), 0.4, 0, wsr);
        envAD(h, 0.012, 0.34, wsr, 1.0);
        const hn = new Float32Array(h.length);
        brown(hn, r, 1);
        biquad(hn, 'lp', 150, 0.9, wsr, 0, 2);
        envAD(hn, 0.010, 0.42, wsr);
        addInto(h, hn, 1.1);
        addInto(b, h, r.range(0.6, 1.0), Math.round(r.range(0, 1.4) * wsr));
      }
      addInto(b, tailNoise(3.4, r, { sr: wsr, dec: 1, lo: 45, hi: 420, decay: 1.1, curve: 0.95, predelay: 0.09 }), 0.7);
      biquad(b, 'lp', 260, 0.7, wsr, 0, 2);
      v.push(m1(resampleUp(b, D, Math.round(len * SR)), 0.34, 0.15));
    }
    push('amb_artillery', v, {
      priority: 1, pitchJitter: 0.10, gainJitter: 0.25,
      panning: 'equalpower', refDist: 60, rolloff: 0.22, maxDist: 1200, sendScale: 0.45,
    });
  }

  // Metal groaning under thermal load — the loose-sheet-and-scaffold sound that
  // makes an industrial exterior feel abandoned.
  {
    const v = [];
    for (let i = 0; i < 4; i++) {
      const r = makeSeed(seed + 3000 + i * 211);
      const len = r.range(1.1, 2.4);
      const b = mono(len, SR);
      white(b, r, 1);
      const f0 = r.range(150, 520);
      biquadMod(b, 'bp', (t01) => f0 * (1 + 0.7 * Math.pow(t01, 0.65)), 13, SR, 96);
      envFn(b, (t01) => Math.min(1, t01 * 4) * Math.pow(1 - t01, 1.3)
        * (0.5 + 0.5 * Math.sin(t01 * 70 + Math.sin(t01 * 19) * 5)));
      // the sheet finally letting go
      if (r.chance(0.6)) {
        const ex = exciter(0.4, r, 0.0009, SR);
        const p = mono(0.4, SR);
        modal(p, ex, r.range(320, 780), [[1, 0.14, 1], [1.61, 0.09, 0.5], [2.3, 0.06, 0.3]], r, SR, 0.03, 1);
        envAD(p, 0.0004, 0.09, SR);
        addInto(b, p, 0.35, Math.round(len * 0.75 * SR));
      }
      v.push(m1(b, 0.26, 0.06));
    }
    push('amb_creak', v, {
      priority: 1, pitchJitter: 0.12, gainJitter: 0.30,
      panning: 'equalpower', refDist: 8, rolloff: 1.0, maxDist: 90, sendScale: 1.0,
    });
  }

  // Birds. Two or three of these across a match is the difference between "a
  // level" and "a place". Any more and it becomes a nature documentary.
  {
    const v = [];
    for (let i = 0; i < 4; i++) {
      const r = makeSeed(seed + 3400 + i * 179);
      const b = mono(0.85, SR);
      const chirps = r.int(2, 5);
      for (let k = 0; k < chirps; k++) {
        const cl = r.range(0.035, 0.085);
        const c = mono(cl, SR);
        const f = r.range(2600, 4600);
        // birds sweep, and the sweep direction and curvature is the species
        const up = r.chance(0.6);
        sweepSine(c, up ? f * 0.72 : f * 1.25, up ? f * 1.18 : f * 0.78, r.range(0.5, 1.6), 0.22, SR);
        envFn(c, (t01) => Math.sin(Math.PI * Math.pow(t01, 0.65)));
        addInto(b, c, r.range(0.5, 1.0), Math.round(r.range(0, 0.62) * SR));
      }
      biquad(b, 'hp', 1600, 0.707, SR);
      v.push(m1(b, 0.16, 0.03));
    }
    push('amb_bird', v, {
      priority: 1, pitchJitter: 0.10, gainJitter: 0.30,
      panning: 'equalpower', refDist: 12, rolloff: 0.9, maxDist: 120, sendScale: 0.6,
    });
  }

  // A vehicle passing somewhere out of sight: a doppler-shifted engine drone.
  // The pitch drop as it passes is a genuinely large "the world continues past
  // the playable area" cue.
  {
    const v = [];
    for (let i = 0; i < 2; i++) {
      const r = makeSeed(seed + 3800 + i * 157);
      const D = 4;
      const wsr = SR / D;
      const len = 5.0;
      const n = Math.round(len * wsr);
      const b = new Float32Array(n);
      const base = r.range(58, 82);
      // engine: a buzzy low tone with harmonics, doppler-swept through the pass
      const dop = (t01) => 1.14 - 0.28 / (1 + Math.exp(-(t01 - 0.5) * 14));
      for (const [mul, g] of [[1, 1], [2, 0.55], [3, 0.30], [4, 0.16], [6, 0.07]]) {
        osc(b, (t01) => base * mul * dop(t01), g, wsr, 'saw');
      }
      biquad(b, 'lp', 620, 0.8, wsr, 0, 2);
      // tyre roar
      const tr = new Float32Array(n);
      pink(tr, r, 1);
      biquad(tr, 'bp', 420, 0.7, wsr, 0, 2);
      addInto(b, tr, 0.5);
      // level: rises and falls with distance, peaking at the pass
      envFn(b, (t01) => Math.exp(-Math.pow((t01 - 0.5) * 3.4, 2)) * 0.9 + 0.05);
      farField(b, 90, wsr);
      v.push(m1(resampleUp(b, D, Math.round(len * SR)), 0.22, 0.3));
    }
    push('amb_vehicle', v, {
      priority: 1, pitchJitter: 0.08, gainJitter: 0.20,
      panning: 'equalpower', refDist: 50, rolloff: 0.4, maxDist: 400, sendScale: 0.5,
    });
  }

  // Loose debris settling — grit falling off a ledge. Tiny, cheap, and it makes
  // the level feel like it is still deteriorating around you.
  {
    const v = [];
    for (let i = 0; i < 3; i++) {
      const r = makeSeed(seed + 4200 + i * 131);
      const b = mono(0.9, SR);
      sparse(b, r, 0.020, 1);
      biquad(b, 'bp', r.range(2200, 3800), 1.1, SR, 0, 2);
      envFn(b, (t01) => Math.min(1, t01 * 8) * Math.pow(1 - t01, 1.8));
      v.push(m1(b, 0.18, 0.06));
    }
    push('amb_debris', v, {
      priority: 1, pitchJitter: 0.12, gainJitter: 0.30,
      panning: 'equalpower', refDist: 5, rolloff: 1.3, maxDist: 50, sendScale: 0.9,
    });
  }

  /* ---- explosions -------------------------------------------------------- */
  {
    const v = [];
    for (let i = 0; i < 4; i++) v.push(m1(explosion(makeSeed(seed + 5000 + i * 349), i % 2 === 0), 0.90, 0.10));
    push('explosion', v, {
      bus: 'weapons', gain: 1.0, priority: 10,
      pitchJitter: 0.06, gainJitter: 0.10,
      panning: 'equalpower', refDist: 12, rolloff: 0.85, maxDist: 500,
      sendScale: 1.8, duck: 1.0, airAbsorb: 0.7,
      far: 'explosion_far', farStart: 45, farFull: 130,
    });

    const f = [];
    for (let i = 0; i < 3; i++) {
      const r = makeSeed(seed + 5400 + i * 293);
      const D = 4;
      const wsr = SR / D;
      const len = 3.6;
      const n = Math.round(len * wsr);
      const b = new Float32Array(n);
      sweepSine(b, r.range(95, 125), 20, 0.4, 0, wsr);
      envAD(b, 0.010, 0.30, wsr);
      const bn = new Float32Array(n);
      brown(bn, r, 1);
      biquad(bn, 'lp', 190, 0.9, wsr, 0, 2);
      envAD(bn, 0.008, 0.38, wsr);
      addInto(b, bn, 1.0);
      const t = tailNoise(3.2, r, { sr: wsr, dec: 1, lo: 60, hi: 900, decay: 0.95, curve: 0.95, predelay: 0.06 });
      tap(t, 0.14, 0.34, wsr); tap(t, 0.36, 0.22, wsr); tap(t, 0.72, 0.13, wsr);
      addInto(b, t, 0.85);
      farField(b, 130, wsr);
      f.push(m1(resampleUp(b, D, Math.round(len * SR)), 0.52, 0.15));
    }
    push('explosion_far', f, {
      bus: 'weapons', gain: 1.0, priority: 7,
      pitchJitter: 0.08, gainJitter: 0.14,
      panning: 'equalpower', refDist: 60, rolloff: 0.30, maxDist: 900,
      sendScale: 1.2, duck: 0.55, airAbsorb: 0.5,
    });
  }

  /* ---- music ------------------------------------------------------------- */
  push('mus_drone', [musDrone(makeSeed(seed + 7000))], { bus: 'music', loop: true, priority: 0 });
  push('mus_pulse', [musPulse(makeSeed(seed + 7100))], { bus: 'music', loop: true, priority: 0 });
  push('mus_tension', [musTension(makeSeed(seed + 7200))], { bus: 'music', loop: true, priority: 0 });

  return entries;
}

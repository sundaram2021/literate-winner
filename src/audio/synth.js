// ---------------------------------------------------------------------------
// src/audio/synth.js — the DSP toolkit every bank is built from.
//
// DELIBERATE DESIGN CHOICE: all synthesis happens in plain JS on Float32Array,
// not by wiring up OfflineAudioContext node graphs. Reasons:
//
//   1. DETERMINISM. Same seed -> bit-identical buffer on every browser. Node
//      graph rendering differs subtly between engines (filter coefficient
//      rounding, oversampling in WaveShaper), which would make the mix drift.
//   2. MEASURABILITY. This file has zero browser dependencies, so peak / RMS of
//      every single cue can be measured in a headless harness. Gain staging that
//      you can measure is gain staging you can trust; "it sounded fine on my
//      machine" is how synthesised audio ends up clipping the master.
//   3. SPEED. One pass of hand-written biquad over 8k samples beats constructing
//      ~15 AudioNodes, and there are ~330 buffers to render inside 900 ms.
//   4. CONTROL. Per-sample frequency modulation (the doppler flyby whistle, the
//      pitch-drop on an explosion body) is fiddly with automation curves and
//      trivial here.
//
// The *contract* from the brief is honoured exactly: every sound is rendered to
// an AudioBuffer once at boot and played back through pooled BufferSources. No
// synthesis graph is ever built per-shot. AudioSystem wraps these Float32Arrays
// into AudioBuffers (via OfflineAudioContext when AudioBuffer's constructor is
// unavailable) so that no live AudioContext exists before the first gesture.
//
// CONVENTIONS
//   * Sample rate is fixed at 48 kHz (SR). AudioSystem asks the live context for
//     48 kHz too, so nothing is ever resampled.
//   * A "Snd" is `{ sampleRate, channels: [Float32Array, ...] }`.
//   * Everything is linear amplitude, -1..1. dBFS reference is 1.0.
//   * Filters take (buffer, ...) and work IN PLACE unless documented otherwise.
//   * Time arguments are seconds; frequency arguments are Hz.
// ---------------------------------------------------------------------------

export const SR = 48000;
export const TAU = Math.PI * 2;

/* ========================================================================== */
/* random                                                                     */
/* ========================================================================== */

/**
 * mulberry32 — tiny, fast, well-distributed. We want our OWN generator (not
 * ctx.rng) so that audio synthesis cannot perturb the world-generation random
 * stream, and so a bank always sounds the same regardless of boot order.
 */
export function makeSeed(seed) {
  let a = (seed | 0) || 0x9e3779b9;
  const f = () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  f.range = (lo, hi) => lo + f() * (hi - lo);
  f.pm = (m) => (f() * 2 - 1) * m;               // +/- m
  f.int = (lo, hi) => Math.floor(lo + f() * (hi - lo + 1));
  f.chance = (p) => f() < p;
  f.pick = (arr) => arr[Math.floor(f() * arr.length) % arr.length];
  return f;
}

/* ========================================================================== */
/* buffer construction / mixing                                               */
/* ========================================================================== */

export const secToSamp = (s, sr = SR) => Math.max(1, Math.round(s * sr));

export function mono(seconds, sr = SR) {
  return new Float32Array(secToSamp(seconds, sr));
}

/** A Snd with `n` channels of `seconds` length. */
export function snd(seconds, ch = 1, sr = SR) {
  const n = secToSamp(seconds, sr);
  const channels = [];
  for (let i = 0; i < ch; i++) channels.push(new Float32Array(n));
  return { sampleRate: sr, channels };
}

/** Wrap existing Float32Arrays. */
export function toSnd(channels, sr = SR) {
  return { sampleRate: sr, channels: Array.isArray(channels) ? channels : [channels] };
}

/** dst += src * gain, starting at `offset` samples into dst. Clipped to dst. */
export function addInto(dst, src, gain = 1, offset = 0) {
  const o = Math.max(0, Math.round(offset));
  const n = Math.min(src.length, dst.length - o);
  for (let i = 0; i < n; i++) dst[o + i] += src[i] * gain;
  return dst;
}

/** dst = src (copy with gain), used to fan a mono layer out to stereo. */
export function copyInto(dst, src, gain = 1, offset = 0) {
  const o = Math.max(0, Math.round(offset));
  const n = Math.min(src.length, dst.length - o);
  for (let i = 0; i < n; i++) dst[o + i] = src[i] * gain;
  return dst;
}

export function scale(buf, g) {
  for (let i = 0; i < buf.length; i++) buf[i] *= g;
  return buf;
}

export function copyOf(buf) {
  const out = new Float32Array(buf.length);
  out.set(buf);
  return out;
}

/* ========================================================================== */
/* measurement                                                                */
/* ========================================================================== */

export function peak(buf) {
  let p = 0;
  for (let i = 0; i < buf.length; i++) { const a = buf[i] < 0 ? -buf[i] : buf[i]; if (a > p) p = a; }
  return p;
}

export function rms(buf) {
  let s = 0;
  for (let i = 0; i < buf.length; i++) s += buf[i] * buf[i];
  return Math.sqrt(s / Math.max(1, buf.length));
}

export function sndPeak(s) {
  let p = 0;
  for (const c of s.channels) p = Math.max(p, peak(c));
  return p;
}

/** Scale a Snd so its loudest channel peaks at `target`. No-op on silence. */
export function normalize(s, target = 0.6) {
  const p = sndPeak(s);
  if (p < 1e-7) return s;
  const g = target / p;
  for (const c of s.channels) scale(c, g);
  return s;
}

export const dbfs = (lin) => 20 * Math.log10(Math.max(1e-9, lin));
export const dbToLin = (db) => Math.pow(10, db / 20);

/* ========================================================================== */
/* noise sources                                                              */
/* ========================================================================== */

export function white(buf, r, gain = 1) {
  for (let i = 0; i < buf.length; i++) buf[i] += (r() * 2 - 1) * gain;
  return buf;
}

/**
 * Pink noise (Paul Kellet's economy filter). -3 dB/oct. This is the correct
 * source for anything "natural": wind, gunshot tails, debris. White noise sounds
 * thin and hissy and is the #1 give-away of synthesised game audio.
 */
export function pink(buf, r, gain = 1) {
  let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0;
  for (let i = 0; i < buf.length; i++) {
    const w = r() * 2 - 1;
    b0 = 0.99886 * b0 + w * 0.0555179;
    b1 = 0.99332 * b1 + w * 0.0750759;
    b2 = 0.96900 * b2 + w * 0.1538520;
    b3 = 0.86650 * b3 + w * 0.3104856;
    b4 = 0.55000 * b4 + w * 0.5329522;
    b5 = -0.7616 * b5 - w * 0.0168980;
    buf[i] += (b0 + b1 + b2 + b3 + b4 + b5 + b6 + w * 0.5362) * 0.11 * gain;
    b6 = w * 0.115926;
  }
  return buf;
}

/** Brown / red noise (-6 dB/oct). Rumble, artillery, explosion sub-bed. */
export function brown(buf, r, gain = 1) {
  let last = 0;
  for (let i = 0; i < buf.length; i++) {
    const w = r() * 2 - 1;
    last = (last + 0.02 * w) / 1.02;
    buf[i] += last * 3.5 * gain;
  }
  return buf;
}

/**
 * Velvet-ish sparse noise: mostly zeros with occasional +/-1 impulses. Cheap and
 * perfect for grit, debris rattle and reverb early reflections — it stays
 * transient-y instead of turning to hiss.
 */
export function sparse(buf, r, density = 0.02, gain = 1) {
  for (let i = 0; i < buf.length; i++) {
    if (r() < density) buf[i] += (r() < 0.5 ? -gain : gain) * (0.35 + r() * 0.65);
  }
  return buf;
}

/* ========================================================================== */
/* envelopes                                                                  */
/* ========================================================================== */

/**
 * Percussive attack/decay. `curve` > 1 makes the decay more exponential
 * (snappier); 1 is a straight exponential from the tau. Attack is a raised
 * cosine so there is never a DC step (a step = an audible click).
 */
export function envAD(buf, attack, decay, sr = SR, curve = 1.0) {
  const n = buf.length;
  const na = Math.max(1, Math.round(attack * sr));
  const tau = Math.max(1e-5, decay) * sr;
  // exp(-t/tau)^curve == exp(-curve*t/tau), so the whole envelope is one
  // geometric series and needs zero transcendentals in the loop. With ~330
  // buffers to render inside 900 ms that matters a great deal.
  const step = Math.exp(-curve / tau);
  const iA = Math.PI / na;
  let e = 1;
  for (let i = 0; i < n; i++) {
    if (i < na) { buf[i] *= 0.5 - 0.5 * Math.cos(iA * i); continue; }
    buf[i] *= e;
    e *= step;
    // Once the envelope is 100 dB down the rest of the buffer is silence; zero
    // it and stop. Short decays in long buffers (every gunshot layer) get most
    // of their cost back here.
    if (e < 1e-5) { for (let k = i + 1; k < n; k++) buf[k] = 0; break; }
  }
  return buf;
}

/** Arbitrary envelope from a t(0..1)->gain function. */
export function envFn(buf, fn) {
  const n = buf.length;
  for (let i = 0; i < n; i++) buf[i] *= fn(i / n, i);
  return buf;
}

/** Piecewise-linear breakpoint envelope: pts = [[timeSec, gain], ...]. */
export function envPoints(buf, pts, sr = SR) {
  const n = buf.length;
  let seg = 0;
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    while (seg < pts.length - 2 && t > pts[seg + 1][0]) seg++;
    const [t0, g0] = pts[seg];
    const [t1, g1] = pts[Math.min(seg + 1, pts.length - 1)];
    const k = t1 <= t0 ? 1 : Math.min(1, Math.max(0, (t - t0) / (t1 - t0)));
    buf[i] *= g0 + (g1 - g0) * k;
  }
  return buf;
}

/** Raised-cosine fade at the head. Kills the start click on any buffer. */
export function fadeIn(buf, seconds, sr = SR) {
  const n = Math.min(buf.length, Math.max(1, Math.round(seconds * sr)));
  for (let i = 0; i < n; i++) buf[i] *= 0.5 - 0.5 * Math.cos((Math.PI * i) / n);
  return buf;
}

/**
 * Raised-cosine fade at the tail. MANDATORY on every buffer: a tail that is
 * still moving when the buffer ends produces a click on every single playback,
 * and with a 1050 rpm SMG that becomes a buzz.
 */
export function fadeOut(buf, seconds, sr = SR) {
  const n = Math.min(buf.length, Math.max(1, Math.round(seconds * sr)));
  const s = buf.length - n;
  for (let i = 0; i < n; i++) buf[s + i] *= 0.5 + 0.5 * Math.cos((Math.PI * i) / n);
  return buf;
}

export function fadeSnd(s, inSec, outSec) {
  for (const c of s.channels) { if (inSec > 0) fadeIn(c, inSec, s.sampleRate); fadeOut(c, outSec, s.sampleRate); }
  return s;
}

/* ========================================================================== */
/* oscillators                                                                */
/* ========================================================================== */

/**
 * Phase-accumulating oscillator with per-sample frequency AND gain. freq/gain
 * may be numbers or functions of (t01, tSec). This is the workhorse for every
 * pitch-drop and every doppler sweep in the game.
 */
export function osc(buf, freq, gain = 1, sr = SR, shape = 'sine', phase0 = 0) {
  const n = buf.length;
  const ff = typeof freq === 'function' ? freq : () => freq;
  const gf = typeof gain === 'function' ? gain : () => gain;
  let ph = phase0;
  for (let i = 0; i < n; i++) {
    const t01 = i / n, ts = i / sr;
    const f = ff(t01, ts);
    let v;
    if (shape === 'sine') v = Math.sin(ph);
    else if (shape === 'tri') { const p = (ph / TAU) % 1; v = 4 * Math.abs(p - 0.5) - 1; }
    else if (shape === 'saw') { const p = (ph / TAU) % 1; v = p * 2 - 1; }
    else if (shape === 'square') v = Math.sin(ph) >= 0 ? 1 : -1;
    else v = Math.sin(ph);
    buf[i] += v * gf(t01, ts);
    ph += (TAU * f) / sr;
    if (ph > 1e7) ph %= TAU;
  }
  return buf;
}

/**
 * Specialised two-partial pitch-drop sine — the muzzle-blast / explosion body.
 * A dedicated primitive rather than two osc() calls with closures because this
 * is one of the hottest paths at boot: it computes the swept frequency once per
 * sample, drives both partials from it, and replaces Math.pow with an
 * incremental power-of-t approximation.
 *
 *   f(t) = f0 + (f1-f0) * t^expo      (expo < 1 front-loads the drop)
 */
export function sweepSine(buf, f0, f1, expo, h2gain = 0, sr = SR) {
  const n = buf.length;
  const df = f1 - f0;
  const k = TAU / sr;
  let ph = 0, ph2 = 0;
  // t^expo via a cheap incremental: exp(expo * ln t). ln is evaluated on a
  // coarse grid (every 32 samples) and interpolated — the sweep is smooth, so
  // 32-sample resolution is far below audibility.
  const BL = 32;
  let cur = 0, nxt = 0, inv = 1 / BL;
  for (let i = 0; i < n; i++) {
    if ((i & (BL - 1)) === 0) {
      cur = i === 0 ? 0 : nxt;
      const t2 = Math.min(1, (i + BL) / n);
      nxt = Math.pow(t2, expo);
      if (i === 0) cur = 0;
      inv = (nxt - cur) / BL;
    }
    const tp = cur + inv * (i & (BL - 1));
    const f = f0 + df * tp;
    buf[i] += Math.sin(ph) + (h2gain > 0 ? Math.sin(ph2) * h2gain : 0);
    ph += k * f;
    if (h2gain > 0) ph2 += k * f * 2.02;
    if (ph > 1e7) { ph %= TAU; ph2 %= TAU; }
  }
  return buf;
}

/**
 * Band-limited-ish pulse train with jitter. The voiced-glottis source for the
 * radio callout stingers, and the "grit" source for gravel/debris.
 * `duty` controls the impulse width in seconds.
 */
export function pulseTrain(buf, freq, r, sr = SR, jitter = 0.03, duty = 0.0009, gain = 1) {
  const n = buf.length;
  const ff = typeof freq === 'function' ? freq : () => freq;
  let next = 0;
  let i = 0;
  const w = Math.max(1, Math.round(duty * sr));
  while (i < n) {
    if (i >= next) {
      const f = Math.max(20, ff(i / n, i / sr));
      const period = sr / f;
      next = i + period * (1 + r.pm(jitter));
      // one glottal-ish pulse: raised cosine, asymmetric (fast open, slow close)
      for (let k = 0; k < w && i + k < n; k++) {
        const u = k / w;
        buf[i + k] += gain * Math.sin(Math.PI * Math.pow(u, 0.6));
      }
    }
    i++;
  }
  return buf;
}

/* ========================================================================== */
/* filters — RBJ biquads                                                      */
/* ========================================================================== */

/**
 * Standard Audio-EQ-Cookbook coefficients, normalised by a0.
 * type: 'lp' | 'hp' | 'bp' | 'notch' | 'peak' | 'ls' | 'hs'
 */
export function biquadCoef(type, f0, Q, sr = SR, gainDb = 0) {
  const f = Math.min(Math.max(f0, 8), sr * 0.49);
  const w0 = (TAU * f) / sr;
  const cw = Math.cos(w0), sw = Math.sin(w0);
  const q = Math.max(0.05, Q);
  const alpha = sw / (2 * q);
  const A = Math.pow(10, gainDb / 40);
  let b0, b1, b2, a0, a1, a2;
  switch (type) {
    case 'lp':
      b0 = (1 - cw) / 2; b1 = 1 - cw; b2 = (1 - cw) / 2;
      a0 = 1 + alpha; a1 = -2 * cw; a2 = 1 - alpha; break;
    case 'hp':
      b0 = (1 + cw) / 2; b1 = -(1 + cw); b2 = (1 + cw) / 2;
      a0 = 1 + alpha; a1 = -2 * cw; a2 = 1 - alpha; break;
    case 'bp': // constant 0 dB peak gain
      b0 = alpha; b1 = 0; b2 = -alpha;
      a0 = 1 + alpha; a1 = -2 * cw; a2 = 1 - alpha; break;
    case 'notch':
      b0 = 1; b1 = -2 * cw; b2 = 1;
      a0 = 1 + alpha; a1 = -2 * cw; a2 = 1 - alpha; break;
    case 'peak':
      b0 = 1 + alpha * A; b1 = -2 * cw; b2 = 1 - alpha * A;
      a0 = 1 + alpha / A; a1 = -2 * cw; a2 = 1 - alpha / A; break;
    case 'ls': {
      const s = 2 * Math.sqrt(A) * alpha;
      b0 = A * ((A + 1) - (A - 1) * cw + s);
      b1 = 2 * A * ((A - 1) - (A + 1) * cw);
      b2 = A * ((A + 1) - (A - 1) * cw - s);
      a0 = (A + 1) + (A - 1) * cw + s;
      a1 = -2 * ((A - 1) + (A + 1) * cw);
      a2 = (A + 1) + (A - 1) * cw - s; break;
    }
    case 'hs': {
      const s = 2 * Math.sqrt(A) * alpha;
      b0 = A * ((A + 1) + (A - 1) * cw + s);
      b1 = -2 * A * ((A - 1) + (A + 1) * cw);
      b2 = A * ((A + 1) + (A - 1) * cw - s);
      a0 = (A + 1) - (A - 1) * cw + s;
      a1 = 2 * ((A - 1) - (A + 1) * cw);
      a2 = (A + 1) - (A - 1) * cw - s; break;
    }
    default:
      return { b0: 1, b1: 0, b2: 0, a1: 0, a2: 0 };
  }
  return { b0: b0 / a0, b1: b1 / a0, b2: b2 / a0, a1: a1 / a0, a2: a2 / a0 };
}

/** Apply a fixed biquad in place. `passes` cascades it for a steeper slope. */
export function biquad(buf, type, f0, Q = 0.707, sr = SR, gainDb = 0, passes = 1) {
  const c = biquadCoef(type, f0, Q, sr, gainDb);
  for (let p = 0; p < passes; p++) {
    let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
    for (let i = 0; i < buf.length; i++) {
      const x = buf[i];
      const y = c.b0 * x + c.b1 * x1 + c.b2 * x2 - c.a1 * y1 - c.a2 * y2;
      x2 = x1; x1 = x; y2 = y1; y1 = y;
      buf[i] = y;
    }
  }
  return buf;
}

/**
 * Time-varying biquad. `freqFn(t01, tSec)` is evaluated every `block` samples
 * (32 is inaudible and 32x cheaper than per-sample). Used for the ricochet
 * whine, the flyby sweep, and "the reverb closing down" on distant fire.
 */
export function biquadMod(buf, type, freqFn, Q = 0.707, sr = SR, block = 32, gainDb = 0) {
  const n = buf.length;
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  for (let s = 0; s < n; s += block) {
    const qq = typeof Q === 'function' ? Q(s / n, s / sr) : Q;
    const c = biquadCoef(type, freqFn(s / n, s / sr), qq, sr, gainDb);
    const e = Math.min(n, s + block);
    for (let i = s; i < e; i++) {
      const x = buf[i];
      const y = c.b0 * x + c.b1 * x1 + c.b2 * x2 - c.a1 * y1 - c.a2 * y2;
      x2 = x1; x1 = x; y2 = y1; y1 = y;
      buf[i] = y;
    }
  }
  return buf;
}

/** One-pole lowpass. Gentle 6 dB/oct — the right shape for air absorption. */
export function onepoleLP(buf, f, sr = SR) {
  const a = Math.exp((-TAU * Math.min(f, sr * 0.45)) / sr);
  let y = 0;
  for (let i = 0; i < buf.length; i++) { y = buf[i] * (1 - a) + y * a; buf[i] = y; }
  return buf;
}

export function onepoleHP(buf, f, sr = SR) {
  const a = Math.exp((-TAU * Math.min(f, sr * 0.45)) / sr);
  let y = 0;
  for (let i = 0; i < buf.length; i++) { y = buf[i] * (1 - a) + y * a; buf[i] -= y; }
  return buf;
}

/** Remove DC so envelopes do not produce thumps and the limiter has headroom. */
export function dcBlock(buf, sr = SR) {
  const R = 1 - (TAU * 12) / sr;
  let x1 = 0, y1 = 0;
  for (let i = 0; i < buf.length; i++) {
    const x = buf[i];
    const y = x - x1 + R * y1;
    x1 = x; y1 = y;
    buf[i] = y;
  }
  return buf;
}

/* ========================================================================== */
/* modal / resonator synthesis  — the heart of every metal & wood impact       */
/* ========================================================================== */

/**
 * Two-pole resonator: a decaying sinusoid when hit with an impulse, a ringing
 * formant when fed noise. This (not "a pitched sine") is how you get metal to
 * sound like metal: several inharmonic partials, each with its own decay time,
 * excited by the same short noise burst.
 *
 * `out += resonator(exciter)` — additive so you can stack partials.
 */
export function resonate(out, exciter, freq, decaySec, gain = 1, sr = SR) {
  const f = Math.min(Math.max(freq, 20), sr * 0.47);
  const w = (TAU * f) / sr;
  const rr = Math.exp(-1 / Math.max(1e-4, decaySec * sr));
  const a1 = 2 * rr * Math.cos(w);
  const a2 = -rr * rr;
  // normalise so the impulse response peaks near 1 regardless of decay
  const norm = (1 - rr) * Math.max(0.12, Math.sin(w));
  let y1 = 0, y2 = 0;
  const n = Math.min(out.length, exciter.length);
  for (let i = 0; i < n; i++) {
    const y = exciter[i] * norm + a1 * y1 + a2 * y2;
    y2 = y1; y1 = y;
    out[i] += y * gain;
  }
  return out;
}

/**
 * Peak-normalise a buffer in place. Used to make a modal layer's mix gain mean
 * what it says: a 2-pole resonator's output amplitude scales with (1 - r), so a
 * long-decaying partial comes out ~40 dB quieter than a short one for the same
 * nominal gain. Normalising the assembled modal bank before mixing decouples
 * "how long does it ring" from "how loud is it", which is the difference between
 * a metal impact that pings and one that thuds.
 */
export function normPeak(buf, target = 1) {
  const p = peak(buf);
  if (p < 1e-9) return buf;
  return scale(buf, target / p);
}

/**
 * Bank of modal partials. `partials` = [[freqMul, decaySec, gain], ...] against
 * a base frequency. Slightly detunes each partial per-call so no two impacts
 * ring identically — this is what stops 40 concrete hits sounding like one.
 */
export function modal(out, exciter, baseFreq, partials, r, sr = SR, detune = 0.012, gain = 1) {
  for (let i = 0; i < partials.length; i++) {
    const [mul, dec, g] = partials[i];
    resonate(out, exciter, baseFreq * mul * (1 + r.pm(detune)), dec * (1 + r.pm(0.18)), g * gain, sr);
  }
  return out;
}

/* ========================================================================== */
/* delay-based effects                                                        */
/* ========================================================================== */

/**
 * Feedback comb. The tunnel flutter echo, the "slap" of a hard corridor, and the
 * metallic ring of a grate all come from this.
 */
export function comb(buf, delaySec, feedback = 0.5, mix = 0.5, sr = SR, damp = 0) {
  const d = Math.max(1, Math.round(delaySec * sr));
  const line = new Float32Array(d);
  let idx = 0, lp = 0;
  const a = damp > 0 ? Math.exp((-TAU * damp) / sr) : 0;
  for (let i = 0; i < buf.length; i++) {
    let v = line[idx];
    if (damp > 0) { lp = v * (1 - a) + lp * a; v = lp; }
    line[idx] = buf[i] + v * feedback;
    idx = (idx + 1) % d;
    buf[i] += v * mix;
  }
  return buf;
}

/** Single non-feedback tap — discrete early reflection / slapback. */
export function tap(buf, delaySec, gain, sr = SR) {
  const d = Math.round(delaySec * sr);
  if (d <= 0 || d >= buf.length) return buf;
  for (let i = buf.length - 1; i >= d; i--) buf[i] += buf[i - d] * gain;
  return buf;
}

/** Schroeder allpass — diffuses a comb into something that reads as a room. */
export function allpass(buf, delaySec, g = 0.6, sr = SR) {
  const d = Math.max(1, Math.round(delaySec * sr));
  const line = new Float32Array(d);
  let idx = 0;
  for (let i = 0; i < buf.length; i++) {
    const v = line[idx];
    const x = buf[i];
    const y = -g * x + v;
    line[idx] = x + g * y;
    idx = (idx + 1) % d;
    buf[i] = y;
  }
  return buf;
}

/* ========================================================================== */
/* non-linear                                                                 */
/* ========================================================================== */

/** tanh saturation — adds the harmonics that make a transient read as LOUD. */
export function drive(buf, amount = 2, out = 1) {
  const k = Math.max(0.01, amount);
  const norm = 1 / Math.tanh(k);
  for (let i = 0; i < buf.length; i++) buf[i] = Math.tanh(buf[i] * k) * norm * out;
  return buf;
}

/** Asymmetric soft clip — grittier than tanh, used on the radio voice chain. */
export function softClip(buf, thresh = 0.7) {
  const t = thresh;
  for (let i = 0; i < buf.length; i++) {
    const x = buf[i];
    if (x > t) buf[i] = t + (1 - t) * Math.tanh((x - t) / (1 - t));
    else if (x < -t * 0.85) { const tt = t * 0.85; buf[i] = -tt - (1 - tt) * Math.tanh((-x - tt) / (1 - tt)); }
  }
  return buf;
}

/**
 * Simple feed-forward compressor with an envelope follower. Applied offline to
 * the voice stingers (radio comms are heavily compressed — that squashed,
 * always-present level IS the radio sound) and to the weapon bodies.
 */
export function compress(buf, threshold = 0.35, ratio = 4, attack = 0.002, release = 0.08, makeup = 1, sr = SR) {
  const aA = Math.exp(-1 / (attack * sr));
  const aR = Math.exp(-1 / (release * sr));
  let env = 0;
  for (let i = 0; i < buf.length; i++) {
    const a = Math.abs(buf[i]);
    env = a > env ? a + (env - a) * aA : a + (env - a) * aR;
    let g = 1;
    if (env > threshold) g = (threshold + (env - threshold) / ratio) / env;
    buf[i] *= g * makeup;
  }
  return buf;
}

/* ========================================================================== */
/* stereo helpers                                                             */
/* ========================================================================== */

/**
 * Decorrelate a mono source into stereo with a very short Haas delay plus a
 * slightly different filter per side. Cheap, mono-safe, and it makes a tail feel
 * wide instead of a point source glued to the middle of your head.
 */
export function widen(L, R, src, r, sr = SR, delayMs = 7, tilt = 900) {
  copyInto(L, src, 1, 0);
  copyInto(R, src, 1, Math.round((delayMs / 1000) * sr * (1 + r.pm(0.3))));
  // One spectral tilt on the right channel only. Asymmetric HF content is what
  // actually decorrelates the two ears; doing it to both sides costs twice as
  // much for no extra width.
  biquad(R, 'hs', tilt * 3, 0.7, sr, 1.8 + r.pm(1.2));
  return [L, R];
}

/** Constant-power pan of a mono buffer into an existing stereo pair. */
export function panInto(L, R, src, pan = 0, gain = 1, offset = 0) {
  const a = ((pan + 1) * Math.PI) / 4;
  addInto(L, src, Math.cos(a) * gain * Math.SQRT2 * 0.7071, offset);
  addInto(R, src, Math.sin(a) * gain * Math.SQRT2 * 0.7071, offset);
  return [L, R];
}

/**
 * Make a buffer seamlessly loopable by crossfading the last `xf` seconds over
 * the head. Result length shrinks by xf. Essential for the ambience beds and
 * music: a click or level jump at the loop point is instantly recognisable.
 */
export function loopify(s, xf = 1.2) {
  const sr = s.sampleRate;
  const nx = Math.min(Math.floor(s.channels[0].length / 3), Math.round(xf * sr));
  const outLen = s.channels[0].length - nx;
  const channels = s.channels.map((c) => {
    const out = new Float32Array(outLen);
    out.set(c.subarray(0, outLen));
    for (let i = 0; i < nx; i++) {
      const k = 0.5 - 0.5 * Math.cos((Math.PI * i) / nx); // 0..1
      // fade the recycled tail in while the head fades out of the way
      out[i] = out[i] * k + c[outLen + i] * (1 - k);
    }
    return out;
  });
  return { sampleRate: sr, channels };
}

/* ========================================================================== */
/* composite building blocks used by several banks                            */
/* ========================================================================== */

/**
 * A short filtered noise burst. The single most reused primitive in the whole
 * audio system: mechanical clicks, grit, cloth, breath, scuffs.
 * Returns a NEW Float32Array.
 */
export function burst(seconds, r, opts = {}) {
  const {
    type = 'bp', freq = 2000, Q = 1.2, attack = 0.0004, decay = 0.02,
    curve = 1, sr = SR, source = 'white', passes = 1, gain = 1,
  } = opts;
  const b = mono(seconds, sr);
  if (source === 'pink') pink(b, r);
  else if (source === 'brown') brown(b, r);
  else if (source === 'sparse') sparse(b, r, opts.density ?? 0.05);
  else white(b, r);
  if (type !== 'none') biquad(b, type, freq, Q, sr, opts.gainDb || 0, passes);
  envAD(b, attack, decay, sr, curve);
  if (gain !== 1) scale(b, gain);
  return b;
}

/**
 * Impulse-ish exciter for modal synthesis: a couple of samples of energy,
 * slightly smeared so it excites a band rather than everything equally.
 */
export function exciter(seconds, r, smearSec = 0.0012, sr = SR) {
  const b = mono(seconds, sr);
  const n = Math.max(1, Math.round(smearSec * sr));
  for (let i = 0; i < n && i < b.length; i++) b[i] = (r() * 2 - 1) * (1 - i / n);
  return b;
}

/**
 * Pitch-swept whistle. `f0 -> f1` over the buffer with a `shape` exponent, plus
 * a little vibrato and a second harmonic for body. This is the ricochet whine
 * and (with a fast symmetric sweep) the bullet flyby.
 */
export function whine(seconds, f0, f1, r, opts = {}) {
  const { sr = SR, shape = 1.6, vib = 0.02, h2 = 0.25, noise = 0.12, attack = 0.004, decay = 0.25 } = opts;
  const b = mono(seconds, sr);
  const vf = 40 + r.range(-12, 24);
  const freq = (t01) => {
    const k = Math.pow(t01, shape);
    return (f0 + (f1 - f0) * k) * (1 + vib * Math.sin(TAU * vf * t01 * seconds));
  };
  osc(b, freq, 1, sr, 'sine');
  if (h2 > 0) osc(b, (t) => freq(t) * 2.0, h2, sr, 'sine');
  if (noise > 0) {
    const nb = mono(seconds, sr);
    white(nb, r, noise);
    biquadMod(nb, 'bp', freq, 6, sr, 32);
    addInto(b, nb, 3.0);
  }
  envAD(b, attack, decay, sr);
  fadeOut(b, Math.min(0.03, seconds * 0.25), sr);
  return b;
}

/**
 * Exponentially decaying filtered noise — the generic "environmental return".
 * Used for gunshot tails, explosion tails and (with early reflections bolted on)
 * the convolution IRs.
 */
export function tailNoise(seconds, r, opts = {}) {
  const {
    sr = SR, lo = 180, hi = 5200, decay = 0.5, curve = 1.4,
    source = 'pink', predelay = 0.0, gain = 1,
  } = opts;

  // PERFORMANCE / QUALITY TRADE: a reverb tail is band-limited well below 6 kHz,
  // so it is synthesised at sr/4 (12 kHz) and linearly upsampled. Linear
  // interpolation images a little energy above 6 kHz, but on a diffuse noise
  // tail that is indistinguishable — and this is a 4x saving on what is by far
  // the most expensive primitive in the whole boot (there are ~90 seconds of
  // tail across the weapon bank alone). Anything needing real high frequency
  // content is built at full rate elsewhere.
  const D = opts.dec !== undefined ? opts.dec
    : (hi <= 5600 && seconds > 0.12 ? 4 : 1);
  const wsr = sr / D;
  const wn = secToSamp(seconds, wsr);
  const b = new Float32Array(wn);

  if (source === 'brown') brown(b, r); else pink(b, r);
  biquad(b, 'hp', lo, 0.707, wsr, 0, 2);
  biquad(b, 'lp', Math.min(hi, wsr * 0.44), 0.707, wsr, 0, 2);

  const pd = Math.round(predelay * wsr);
  const step = Math.exp(-curve / (Math.max(1e-4, decay) * wsr));
  let k = gain;
  for (let i = 0; i < wn; i++) {
    if (i < pd) { b[i] = 0; continue; }
    b[i] *= k;
    k *= step;
    if (k < 1e-5 * gain) { for (let q = i + 1; q < wn; q++) b[q] = 0; break; }
  }

  if (D === 1) { fadeOut(b, Math.min(0.08, seconds * 0.3), sr); return b; }

  const out = mono(seconds, sr);
  const n = out.length;
  for (let i = 0; i < n; i++) {
    const x = i / D;
    const i0 = x | 0;
    const f = x - i0;
    const a = b[i0] || 0;
    const c = i0 + 1 < wn ? b[i0 + 1] : 0;
    out[i] = a + (c - a) * f;
  }
  fadeOut(out, Math.min(0.08, seconds * 0.3), sr);
  return out;
}

/**
 * Linear upsample by an integer factor. The companion to synthesising a
 * band-limited sound at a reduced rate: the *_far gunshot variants contain
 * nothing above ~2 kHz once farField() has been applied, so building the whole
 * thing at 12 kHz and expanding it here is a 4x saving with no audible cost.
 * (Linear interpolation's HF droop is irrelevant when the content stops two
 * octaves below the working Nyquist.)
 */
export function resampleUp(buf, D, outLen) {
  if (D === 1) return buf;
  const n = outLen || buf.length * D;
  const out = new Float32Array(n);
  const m = buf.length;
  for (let i = 0; i < n; i++) {
    const x = i / D;
    const i0 = x | 0;
    const f = x - i0;
    const a = i0 < m ? buf[i0] : 0;
    const b = i0 + 1 < m ? buf[i0 + 1] : 0;
    out[i] = a + (b - a) * f;
  }
  return out;
}

/**
 * Air-absorption / distance colouring applied at BAKE time for the pre-rendered
 * "distant" variants. (The runtime also has a per-voice lowpass; this bakes the
 * extra dullness plus the loss of transient definition that no filter can fake.)
 */
export function farField(buf, metres, sr = SR) {
  const cut = Math.max(320, 20000 * Math.exp(-metres / 42));
  // A single 12 dB/oct lowpass with a slight resonance dip does the job of the
  // lowpass + absorption notch in one pass. Cascading a second pole here was
  // ~30 ms of the boot budget for a difference no one can hear once the runtime
  // air-absorption filter is also in the chain.
  biquad(buf, 'lp', cut, 0.62, sr, 0, 1);
  biquad(buf, 'hp', 55, 0.707, sr);
  return buf;
}

/* ========================================================================== */
/* mixdown helper                                                             */
/* ========================================================================== */

/**
 * Finish a Snd: DC-block, tail-fade, peak-normalise. Every bank entry should end
 * with this so that gain staging is uniform and no buffer clicks.
 */
export function finish(s, targetPeak = 0.6, tailFade = 0.008, headFade = 0) {
  for (const c of s.channels) {
    dcBlock(c, s.sampleRate);
    if (headFade > 0) fadeIn(c, headFade, s.sampleRate);
    fadeOut(c, Math.min(tailFade, (c.length / s.sampleRate) * 0.4), s.sampleRate);
  }
  if (targetPeak > 0) normalize(s, targetPeak);
  return s;
}

/** Mono Snd from a single Float32Array, finished. */
export function m1(buf, targetPeak = 0.6, tailFade = 0.008) {
  return finish(toSnd([buf]), targetPeak, tailFade);
}

/** Stereo Snd from a mono source, decorrelated, finished. */
export function s2(buf, r, targetPeak = 0.6, delayMs = 7, sr = SR) {
  const L = new Float32Array(buf.length);
  const R = new Float32Array(buf.length);
  widen(L, R, buf, r, sr, delayMs);
  return finish(toSnd([L, R], sr), targetPeak);
}

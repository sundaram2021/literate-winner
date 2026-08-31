// ---------------------------------------------------------------------------
// src/audio/Reverb.js — procedural impulse responses + the runtime convolution
// rack that crossfades between them.
//
// WHY CONVOLUTION AND NOT A FEEDBACK-DELAY NETWORK
// A hand-tuned FDN is cheaper, but a ConvolverNode fed a hand-authored IR lets
// me place *specific* early reflections at *specific* times, and the early
// reflection pattern is the entire reason a tunnel sounds like a tunnel and a
// street sounds like a street. Late-tail density alone does not communicate a
// space; the first 80 ms does.
//
// IR ANATOMY (all four presets share the structure, only the numbers differ):
//
//   [ direct-adjacent gap ]  predelay — how far the walls are
//   [ discrete taps ]        4-12 early reflections, each a filtered impulse
//                            with its own delay / gain / pan. Sparse and audible
//                            for outdoor (slapbacks), dense for small rooms.
//   [ diffuse tail ]         pink noise * exp(-t/tau), band-limited, run through
//                            allpasses so it does not read as "noise fading".
//   [ modal colour ]         a couple of resonances so the room has a pitch.
//
// The two channels are generated from INDEPENDENT noise so the tail is properly
// decorrelated (a mono tail duplicated to both ears sounds like a plugin
// preset, not a room).
//
// RUNTIME: two ConvolverNodes, A and B. Only one is "hot". On a preset change we
// load the new IR into the cold one and crossfade over ~0.9 s. Assigning
// `.buffer` to a convolver that is currently silent is glitch-free; assigning to
// a live one is not, which is why a single-convolver design cannot crossfade.
// ---------------------------------------------------------------------------

import {
  SR, makeSeed, mono, pink, white, biquad, biquadMod, allpass, envFn,
  addInto, scale, fadeIn, fadeOut, dcBlock, normalize, toSnd, resonate, exciter,
  resampleUp,
} from './synth.js';

/**
 * Per-preset acoustics. Numbers chosen from real-world RT60 ranges rather than
 * "what sounds big", because plausible decay-vs-brightness relationships are
 * what stop a reverb sounding like a toy.
 *
 *   rt60      late-tail decay to -60 dB, seconds
 *   predelay  gap before the first reflection, seconds
 *   lo / hi   tail band limits
 *   taps      [timeSec, gain, pan, brightnessHz]
 *   flutter   {delay, fb, mix, damp} feedback comb applied to the tail only
 *   modes     [[freq, decay, gain], ...] room resonances
 *   wet       default send level for the runtime rack
 */
export const PRESETS = {
  // A small concrete room / interior: short, dry, dense, boxy. Slight 180 Hz
  // room mode because small hard rooms always have one.
  small: {
    rt60: 0.52, predelay: 0.0045, lo: 150, hi: 6800, spread: 0.55,
    taps: [
      [0.0052, 0.62, -0.55, 7000], [0.0081, 0.50, 0.48, 6200],
      [0.0119, 0.42, 0.72, 5200], [0.0163, 0.36, -0.34, 4800],
      [0.0224, 0.28, 0.18, 4200], [0.0291, 0.22, -0.66, 3800],
      [0.0372, 0.17, 0.58, 3400], [0.0455, 0.13, -0.12, 3000],
    ],
    flutter: null,
    modes: [[178, 0.14, 0.10], [263, 0.09, 0.06]],
    wet: 0.30, curve: 1.25,
  },

  // A large hall / warehouse interior: long, dark, sparse strong early
  // reflections from distant walls, real low-frequency build-up.
  hall: {
    rt60: 1.75, predelay: 0.019, lo: 90, hi: 4400, spread: 0.85,
    taps: [
      [0.0212, 0.58, -0.72, 5200], [0.0338, 0.50, 0.66, 4600],
      [0.0461, 0.43, 0.24, 4000], [0.0629, 0.37, -0.44, 3600],
      [0.0847, 0.29, 0.81, 3100], [0.1104, 0.23, -0.28, 2700],
      [0.1462, 0.17, 0.42, 2300], [0.1913, 0.12, -0.78, 2000],
    ],
    flutter: null,
    modes: [[62, 0.75, 0.16], [94, 0.52, 0.10], [141, 0.34, 0.07]],
    wet: 0.46, curve: 1.05,
  },

  // Open street / courtyard. NOT a small reverb: a very short diffuse field
  // (there is nothing to diffuse off) plus two DISTINCT slapbacks off the
  // buildings across the road, and a thin spectrum because low frequencies just
  // leave. A long thin crack that decays over ~1.2 s is exactly this preset
  // convolving a gunshot.
  outdoor: {
    rt60: 1.15, predelay: 0.028, lo: 260, hi: 7600, spread: 1.0,
    taps: [
      [0.0561, 0.52, -0.86, 5400],   // facade across the street
      [0.0598, 0.34, 0.92, 5000],
      [0.1320, 0.36, 0.74, 3800],    // the far block
      [0.1401, 0.24, -0.68, 3400],
      [0.2380, 0.15, 0.30, 2600],    // something big and distant
      [0.3910, 0.08, -0.20, 2000],
    ],
    flutter: null,
    modes: [],
    wet: 0.20, curve: 2.4,           // steep curve == thin, fast-collapsing tail
  },

  // Tunnel / underpass. The signature: a long band-limited tail with a strong
  // FLUTTER ECHO from the parallel walls (~27 ms round trip, high feedback) and
  // no high end at all. Gunfire in here should slap and ring.
  tunnel: {
    rt60: 2.10, predelay: 0.0065, lo: 190, hi: 3100, spread: 0.42,
    taps: [
      [0.0071, 0.70, -0.42, 3400], [0.0138, 0.62, 0.40, 3200],
      [0.0209, 0.55, -0.30, 3000], [0.0281, 0.49, 0.28, 2900],
      [0.0356, 0.43, -0.20, 2700], [0.0433, 0.38, 0.18, 2600],
      [0.0554, 0.30, -0.10, 2400], [0.0688, 0.24, 0.10, 2200],
    ],
    flutter: { delay: 0.0272, fb: 0.68, mix: 0.85, damp: 2600 },
    modes: [[118, 1.35, 0.20], [176, 0.95, 0.13], [232, 0.70, 0.09]],
    wet: 0.62, curve: 0.92,
  },
};

export const PRESET_NAMES = ['small', 'hall', 'outdoor', 'tunnel'];

/* ========================================================================== */
/* IR synthesis                                                               */
/* ========================================================================== */

/**
 * Build a stereo impulse response for a preset.
 * Returns a Snd — AudioSystem turns it into an AudioBuffer for the ConvolverNode.
 */
export function makeIR(presetName, sr = SR, seed = 0x51fe) {
  const P = PRESETS[presetName] || PRESETS.small;
  const r = makeSeed(seed ^ (presetName.charCodeAt(0) * 7919));

  // IR length: rt60 plus the last tap, capped at 2.5 s so the tunnel does not
  // cost 3 s of convolution on every send. 2.3 s stereo @48k is ~900 kB.
  const len = Math.min(2.5, P.rt60 * 1.05 + 0.12);
  const chans = [];

  // IRs are synthesised at HALF rate and upsampled. The brightest preset
  // (outdoor) tops out at 7.6 kHz, comfortably inside a 12 kHz Nyquist, and
  // convolving a 2.2 s stereo IR is expensive enough at runtime that building it
  // at full rate as well would put reverb alone at a third of the boot budget.
  const D = 2;
  const wsr = sr / D;
  const outLen = Math.round(len * sr);

  for (let ch = 0; ch < 2; ch++) {
    const b = mono(len, wsr);

    // ---- diffuse late tail -------------------------------------------------
    // Independent noise per channel => properly decorrelated stereo tail.
    pink(b, r, 1);
    biquad(b, 'hp', P.lo, 0.707, wsr, 0, 1);
    // The tail gets darker as it decays: high frequencies are absorbed faster by
    // air and surfaces. Modelling this is the difference between "reverb" and
    // "a room". Sweep the lowpass from hi down to hi*0.35 across the tail.
    biquadMod(b, 'lp', (t01) => Math.min(P.hi, wsr * 0.44) * (1 - 0.65 * Math.pow(t01, 0.7)), 0.707, wsr, 96);

    // rt60 -> exp time constant, folded with the curve exponent so the whole
    // envelope is one geometric series (no transcendentals in the loop).
    const step = Math.exp(-P.curve / ((P.rt60 / 6.9078) * wsr));
    const nb = 0.004 * wsr + 1;
    let e = 1;
    for (let i = 0; i < b.length; i++) {
      // A short build-up (2-8 ms) before the tail peaks: real diffuse fields do
      // not start at maximum, and an instant start makes the IR sound like a
      // gate.
      b[i] *= Math.min(1, i / nb) * e;
      e *= step;
    }

    // ---- flutter echo (tunnel) --------------------------------------------
    if (P.flutter) {
      const f = P.flutter;
      const d = Math.max(1, Math.round(f.delay * (1 + (ch ? 0.031 : -0.028)) * wsr));
      const line = new Float32Array(d);
      const damp = Math.exp((-Math.PI * 2 * Math.min(f.damp, wsr * 0.4)) / wsr);
      let idx = 0, lp = 0;
      for (let i = 0; i < b.length; i++) {
        let v = line[idx];
        lp = v * (1 - damp) + lp * damp;
        v = lp;
        line[idx] = b[i] + v * f.fb;
        idx = (idx + 1) % d;
        b[i] += v * f.mix;
      }
    }

    // ---- diffusion --------------------------------------------------------
    // Two allpasses with mutually prime delays smear the noise into something
    // that reads as a space rather than as a hiss envelope.
    allpass(b, 0.00731 * (ch ? 1.07 : 0.93), 0.62, wsr);
    allpass(b, 0.01117 * (ch ? 0.94 : 1.06), 0.55, wsr);

    scale(b, 0.62 * P.spread);

    // ---- discrete early reflections ---------------------------------------
    // Each tap is its own filtered mini-impulse, panned. Constant-power pan of
    // the tap's own pan value, so taps land at specific places around the head.
    for (const [tSec, g, pan, bright] of P.taps) {
      const tapLen = 0.006;
      const t = mono(tapLen, wsr);
      white(t, r, 1);
      biquad(t, 'lp', Math.min(bright * (1 + r.pm(0.08)), wsr * 0.44), 0.8, wsr, 0, 1);
      biquad(t, 'hp', P.lo * 1.4, 0.707, wsr);
      envFn(t, (t01) => Math.exp(-t01 * 9));
      const a = ((pan + 1) * Math.PI) / 4;
      const cg = ch === 0 ? Math.cos(a) : Math.sin(a);
      addInto(b, t, g * cg * 1.35 * (1 + r.pm(0.1)),
        Math.round((P.predelay + tSec * (1 + r.pm(0.02))) * wsr));
    }

    // ---- room modes -------------------------------------------------------
    // A few long, quiet resonances give the space a pitch. Without them big
    // reverbs sound like white noise; with them they sound like concrete.
    if (P.modes.length) {
      const ex = exciter(0.004, r, 0.0022, wsr);
      const m = mono(len, wsr);
      for (const [f, dec, g] of P.modes) resonate(m, ex, f * (1 + r.pm(0.02)), dec, g, wsr);
      envFn(m, (t01) => Math.pow(1 - t01, 1.5));
      addInto(b, m, 1, Math.round(P.predelay * wsr));
    }

    // ---- pre-delay silence -------------------------------------------------
    // Zero everything before the predelay so the direct sound is unmasked. Do
    // this last so taps/modes placed at predelay survive.
    const pd = Math.round(P.predelay * wsr);
    for (let i = 0; i < pd && i < b.length; i++) b[i] *= i / Math.max(1, pd);

    dcBlock(b, wsr);
    const up = resampleUp(b, D, outLen);
    fadeIn(up, 0.0008, sr);
    fadeOut(up, Math.min(0.10, len * 0.25), sr);
    chans.push(up);
  }

  const s = toSnd(chans, sr);
  // Normalise IRs to a consistent peak. ConvolverNode does its own loose
  // normalisation, which we DISABLE (normalize=false) precisely so that the
  // relative loudness of these four rooms is ours to control: a tunnel must be
  // audibly wetter than a street, and letting the browser equalise them would
  // destroy exactly the difference we are trying to sell.
  normalize(s, 0.44);
  return s;
}

/* ========================================================================== */
/* runtime rack                                                               */
/* ========================================================================== */

/**
 * Two-convolver crossfading reverb bus.
 *
 *   send (input) --> [convA] --> gainA --\
 *                \-> [convB] --> gainB --+--> output (wet only)
 *
 * The send is pre-filtered: a highpass at 130 Hz (sub energy in a reverb tail is
 * mud, and gunshot bodies have a lot of it) and a lowpass at 9 kHz (rooms do not
 * return 15 kHz).
 */
export class ReverbRack {
  constructor(actx, irBuffers, opts = {}) {
    this.actx = actx;
    this.irs = irBuffers || {};
    this.preset = null;
    this.ok = false;
    this.fadeTime = opts.fadeTime ?? 0.9;
    this._hot = 'a';

    try {
      this.input = actx.createGain();
      this.input.gain.value = 1;

      this.hp = actx.createBiquadFilter();
      this.hp.type = 'highpass';
      this.hp.frequency.value = 130;

      this.lp = actx.createBiquadFilter();
      this.lp.type = 'lowpass';
      this.lp.frequency.value = 9000;

      this.output = actx.createGain();
      this.output.gain.value = 1;

      this.convA = actx.createConvolver();
      this.convB = actx.createConvolver();
      this.convA.normalize = false;
      this.convB.normalize = false;

      this.gainA = actx.createGain();
      this.gainB = actx.createGain();
      this.gainA.gain.value = 0;
      this.gainB.gain.value = 0;

      this.input.connect(this.hp);
      this.hp.connect(this.lp);
      this.lp.connect(this.convA);
      this.lp.connect(this.convB);
      this.convA.connect(this.gainA);
      this.convB.connect(this.gainB);
      this.gainA.connect(this.output);
      this.gainB.connect(this.output);

      this.ok = true;
    } catch (e) {
      this.ok = false;
    }
  }

  /** Wet level for the currently hot preset, per PRESETS[..].wet. */
  wetOf(name) {
    const p = PRESETS[name];
    return p ? p.wet : 0.3;
  }

  /**
   * Crossfade to `name`. Idempotent. `immediate` snaps (used once, at boot, so
   * the first frame is not dry).
   */
  set(name, immediate = false) {
    if (!this.ok) return;
    if (!PRESETS[name]) name = 'small';
    if (this.preset === name) return;
    const buf = this.irs[name];
    if (!buf) return;

    const t = this.actx.currentTime;
    const ft = immediate ? 0.02 : this.fadeTime;
    const wet = this.wetOf(name);

    const coldIsA = this._hot !== 'a';
    const cold = coldIsA ? this.convA : this.convB;
    const coldG = coldIsA ? this.gainA : this.gainB;
    const hotG = coldIsA ? this.gainB : this.gainA;

    // Loading a buffer into a convolver whose output gain is 0 is inaudible.
    try { cold.buffer = buf; } catch (e) { return; }

    // equal-gain crossfade; both rooms are diffuse so there is no comb risk
    coldG.gain.cancelScheduledValues(t);
    coldG.gain.setValueAtTime(coldG.gain.value, t);
    coldG.gain.linearRampToValueAtTime(wet, t + ft);

    hotG.gain.cancelScheduledValues(t);
    hotG.gain.setValueAtTime(hotG.gain.value, t);
    hotG.gain.linearRampToValueAtTime(0, t + ft);

    this._hot = coldIsA ? 'a' : 'b';
    this.preset = name;
  }

  /** Global wet trim, e.g. pulled down while the player is deafened. */
  setWetScale(g, ramp = 0.15) {
    if (!this.ok) return;
    const t = this.actx.currentTime;
    this.output.gain.cancelScheduledValues(t);
    this.output.gain.setTargetAtTime(Math.max(0, g), t, Math.max(0.005, ramp / 3));
  }

  dispose() {
    if (!this.ok) return;
    try {
      this.input.disconnect(); this.hp.disconnect(); this.lp.disconnect();
      this.convA.disconnect(); this.convB.disconnect();
      this.gainA.disconnect(); this.gainB.disconnect(); this.output.disconnect();
      this.convA.buffer = null; this.convB.buffer = null;
    } catch (e) { /* teardown is best-effort */ }
    this.ok = false;
  }
}

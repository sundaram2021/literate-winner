// ---------------------------------------------------------------------------
// src/audio/banks/ui.js — hitmarkers, kill confirms, score, objectives, menus.
//
// UI AUDIO IS A DIFFERENT DISCIPLINE FROM THE REST OF THIS PROJECT
// Everything else in the game is trying to sound like a real object in a real
// space. UI sound must NOT: it has to be instantly legible, cut through a
// firefight, and never be mistaken for a world event. So the rules here are
// deliberately inverted:
//
//   * Short. 40-250 ms. A UI sound that outlives its own information is noise.
//   * Non-spatial, dry, no reverb send. It lives in the player's head.
//   * Placed in a spectral gap. Gunfire owns 200 Hz - 4 kHz; hitmarkers live at
//     3-7 kHz where nothing else in the mix is competing, which is why they stay
//     audible during a 1050 rpm burst without needing to be loud.
//   * Pitched intervals carry meaning. A hit is one note; a headshot is the same
//     note plus a fifth above; a kill is a rising two-note figure; a fail is a
//     falling minor interval. That interval grammar is learnable in one match.
//
// The hitmarker is the highest-frequency UI sound in the game and gets 3
// variants plus detune, because hearing the identical tick 40 times a magazine
// is exactly the kind of thing that reads as cheap.
// ---------------------------------------------------------------------------

import {
  SR, makeSeed, mono, white, pink, biquad, envAD, envFn, osc, sweepSine,
  addInto, scale, drive, compress, m1, s2, burst, exciter, modal, resonate,
  tailNoise, finish, toSnd, copyOf,
} from '../synth.js';

/** A short pitched "tick": a resonator hit hard, with a noise transient on top. */
function tick(r, freq, decay, bright = 1, noise = 0.4) {
  const sr = SR;
  const len = decay * 8 + 0.02;
  const b = mono(len, sr);
  const ex = exciter(len, r, 0.00025, sr);
  // Two partials a perfect fifth apart reads as "designed"; inharmonic reads as
  // "an object". UI wants designed.
  resonate(b, ex, freq, decay, 1.0, sr);
  resonate(b, ex, freq * 1.5, decay * 0.55, 0.30, sr);
  resonate(b, ex, freq * 2.0, decay * 0.35, 0.14, sr);
  if (noise > 0) {
    addInto(b, burst(0.006, r, { type: 'hp', freq: 3000 * bright, Q: 0.8, attack: 0.00004, decay: 0.0008 }), noise);
  }
  envAD(b, 0.00005, decay * 2.4, sr, 0.85);
  return b;
}

/** Two- or three-note figure. notes = [[freqMul, timeSec, gain], ...] */
function figure(r, base, notes, decay = 0.05) {
  const sr = SR;
  let end = 0;
  for (const n of notes) end = Math.max(end, n[1] + decay * 8);
  const b = mono(end + 0.05, sr);
  for (const [mul, t, g] of notes) {
    addInto(b, tick(r, base * mul, decay, 1, 0.22), g, Math.round(t * sr));
  }
  return b;
}

export function build(seed = 0x501) {
  const entries = [];
  const push = (name, variants, o = {}) => entries.push(Object.assign({
    name, variants, bus: 'ui', gain: 1.0, priority: 6,
    pitchJitter: 0, gainJitter: 0, panning: 'none', sendScale: 0, duck: 0,
  }, o));

  /* ---- hitmarker --------------------------------------------------------- */
  // 4.7 kHz, 12 ms. Deliberately in the gap above the weapon report and below
  // the air. Three variants + 3% detune so a full magazine of hits never
  // machine-guns the same tick.
  {
    const v = [];
    for (let i = 0; i < 3; i++) {
      const r = makeSeed(seed + i * 97);
      const b = tick(r, 4700 * (1 + (i - 1) * 0.028), 0.012, 1.4, 0.55);
      v.push(m1(b, 0.34, 0.004));
    }
    push('ui_hitmarker', v, { priority: 7, gain: 0.85, pitchJitter: 0.035, gainJitter: 0.10 });

    // Headshot: the hit note plus a fifth and an octave above, 6 ms later. The
    // added interval is the reward, and it is unmistakable at any mix density.
    const h = [];
    for (let i = 0; i < 2; i++) {
      const r = makeSeed(seed + 200 + i * 89);
      const b = mono(0.16, SR);
      addInto(b, tick(r, 4700, 0.012, 1.4, 0.55), 1.0);
      addInto(b, tick(r, 7050, 0.014, 1.5, 0.35), 0.65, Math.round(0.006 * SR));
      addInto(b, tick(r, 9400, 0.010, 1.6, 0.2), 0.35, Math.round(0.012 * SR));
      h.push(m1(b, 0.40, 0.006));
    }
    push('ui_hitmarker_head', h, { priority: 8, gain: 0.9, pitchJitter: 0.02, gainJitter: 0.06 });

    // Armour / no-damage tick: same rhythm, DULL and detuned flat. Reads as
    // "you hit, it did nothing" without needing a word.
    const a = [];
    for (let i = 0; i < 2; i++) {
      const r = makeSeed(seed + 300 + i * 71);
      const b = tick(r, 2300 * (1 + (i - 0.5) * 0.03), 0.016, 0.7, 0.30);
      biquad(b, 'lp', 3200, 0.7, SR, 0, 2);
      a.push(m1(b, 0.26, 0.005));
    }
    push('ui_hit_armour', a, { priority: 6, gain: 0.7, pitchJitter: 0.03, gainJitter: 0.10 });
  }

  /* ---- kill confirm ------------------------------------------------------ */
  // A rising minor third into a fifth: short, cold, no fanfare. A big triumphant
  // sting after every kill gets exhausting inside two minutes.
  {
    const v = [];
    for (let i = 0; i < 2; i++) {
      const r = makeSeed(seed + 400 + i * 61);
      const b = figure(r, 1046, [[1, 0, 1.0], [1.1892, 0.048, 0.85], [1.4983, 0.096, 0.7]], 0.045);
      // a low body so it has weight on headphones
      const low = mono(0.22, SR);
      sweepSine(low, 220, 130, 0.5, 0, SR);
      envAD(low, 0.002, 0.045, SR);
      addInto(b, low, 0.28);
      v.push(m1(b, 0.42, 0.02));
    }
    push('ui_kill', v, { priority: 8, gain: 0.9, pitchJitter: 0.012, gainJitter: 0.05 });

    // Headshot kill: same figure, one extra note, brighter.
    {
      const r = makeSeed(seed + 450);
      const b = figure(r, 1046, [[1, 0, 1.0], [1.1892, 0.042, 0.9], [1.4983, 0.084, 0.8], [2, 0.126, 0.7]], 0.045);
      push('ui_kill_head', [m1(b, 0.46, 0.02)], { priority: 9, gain: 0.95 });
    }
  }

  /* ---- score / xp blip --------------------------------------------------- */
  {
    const v = [];
    for (let i = 0; i < 3; i++) {
      const r = makeSeed(seed + 500 + i * 53);
      v.push(m1(tick(r, 6200 * (1 + (i - 1) * 0.04), 0.008, 1.3, 0.2), 0.20, 0.004));
    }
    push('ui_score', v, { priority: 3, gain: 0.55, pitchJitter: 0.05, gainJitter: 0.14 });
  }

  /* ---- objective / mission cue ------------------------------------------- */
  // Two clean sine notes a fourth apart with a slow attack: the only UI sound in
  // the game allowed to be pretty, because it happens roughly twice a match.
  {
    const r = makeSeed(seed + 600);
    const sr = SR;
    const b = mono(1.30, sr);
    for (const [f, t, g] of [[523.25, 0, 1.0], [698.46, 0.20, 0.9], [1046.5, 0.40, 0.5]]) {
      const n = mono(0.90, sr);
      osc(n, f, 1, sr, 'sine');
      osc(n, f * 2, 0.14, sr, 'sine');
      envFn(n, (t01) => Math.min(1, t01 * 22) * Math.pow(1 - t01, 1.6));
      addInto(b, n, g * 0.55, Math.round(t * sr));
    }
    addInto(b, tailNoise(0.7, r, { lo: 700, hi: 5000, decay: 0.20, curve: 1.2 }), 0.10);
    push('ui_objective', [s2(b, r, 0.34, 9)], { priority: 8, gain: 0.85 });
  }

  /* ---- warnings ---------------------------------------------------------- */
  {
    // Low ammo: a dry double click. Mechanical, not musical — it should feel
    // like the weapon telling you, not the UI.
    const r = makeSeed(seed + 700);
    const b = mono(0.20, SR);
    addInto(b, tick(r, 1900, 0.006, 0.8, 0.6), 1.0);
    addInto(b, tick(r, 1750, 0.006, 0.8, 0.5), 0.75, Math.round(0.070 * SR));
    biquad(b, 'lp', 5200, 0.7, SR);
    push('ui_lowammo', [m1(b, 0.26, 0.006)], { priority: 5, gain: 0.7 });

    // Reload prompt: an urgent falling minor second, the classic "wrong".
    const r2 = makeSeed(seed + 720);
    const b2 = figure(r2, 1480, [[1, 0, 1.0], [0.9439, 0.070, 0.9]], 0.030);
    push('ui_reload', [m1(b2, 0.30, 0.01)], { priority: 6, gain: 0.75 });

    // Damage taken: a short low thud + a dissonant flick. This is the audio half
    // of the damage vignette and it needs to be felt more than heard.
    const dv = [];
    for (let i = 0; i < 3; i++) {
      const r3 = makeSeed(seed + 740 + i * 37);
      const b3 = mono(0.34, SR);
      const low = mono(0.26, SR);
      sweepSine(low, 165, 58, 0.45, 0.2, SR);
      envAD(low, 0.0015, 0.055, SR);
      addInto(b3, low, 1.0);
      const fl = mono(0.10, SR);
      white(fl, r3, 1);
      biquad(fl, 'bp', 2600 * (1 + r3.pm(0.15)), 1.4, SR, 0, 2);
      envAD(fl, 0.0004, 0.012, SR);
      addInto(b3, fl, 0.42);
      dv.push(m1(b3, 0.44, 0.015));
    }
    push('ui_damage', dv, { priority: 8, gain: 0.8, pitchJitter: 0.06, gainJitter: 0.12 });
  }

  /* ---- menu / screens ---------------------------------------------------- */
  {
    const r = makeSeed(seed + 800);
    push('ui_hover', [m1(tick(r, 3400, 0.005, 1.0, 0.25), 0.12, 0.004)], { priority: 2, gain: 0.5 });
    push('ui_click', [m1(tick(makeSeed(seed + 810), 2600, 0.007, 1.1, 0.5), 0.22, 0.004)], { priority: 4, gain: 0.7 });
    push('ui_back', [m1(figure(makeSeed(seed + 820), 1200, [[1, 0, 1.0], [0.7937, 0.055, 0.85]], 0.030), 0.24, 0.01)],
      { priority: 4, gain: 0.7 });
    push('ui_confirm', [m1(figure(makeSeed(seed + 830), 880, [[1, 0, 1.0], [1.4983, 0.060, 0.9]], 0.040), 0.28, 0.012)],
      { priority: 5, gain: 0.75 });

    // Game start: a low swell that resolves into the drone's root. Sets the key
    // for the music bed, so the transition into gameplay feels intentional.
    {
      const rs = makeSeed(seed + 900);
      const sr = SR;
      const b = mono(2.20, sr);
      sweepSine(b, 36, 73.42, 0.7, 0.30, sr);
      envFn(b, (t01) => Math.pow(Math.min(1, t01 * 1.35), 2.0) * Math.pow(1 - Math.max(0, t01 - 0.7) / 0.3, 1.5));
      const hit = mono(0.9, sr);
      sweepSine(hit, 220, 73.42, 0.4, 0.2, sr);
      envAD(hit, 0.001, 0.16, sr);
      addInto(b, hit, 0.7, Math.round(1.28 * sr));
      addInto(b, tailNoise(0.9, rs, { lo: 300, hi: 4200, decay: 0.28, curve: 1.2 }), 0.22, Math.round(1.28 * sr));
      push('ui_start', [s2(b, rs, 0.48, 13)], { priority: 9, gain: 0.9 });
    }

    // Death: a long descending detuned pair plus a filter collapse. Bleak.
    {
      const rd = makeSeed(seed + 920);
      const sr = SR;
      const b = mono(2.60, sr);
      sweepSine(b, 196, 41, 1.15, 0.35, sr);
      const b2 = mono(2.60, sr);
      sweepSine(b2, 196 * 0.944, 39, 1.15, 0.25, sr);
      addInto(b, b2, 0.75);
      envFn(b, (t01) => Math.min(1, t01 * 40) * Math.pow(1 - t01, 1.25));
      biquad(b, 'lp', 900, 0.8, sr, 0, 2);
      addInto(b, tailNoise(2.2, rd, { lo: 90, hi: 1600, decay: 0.7, curve: 1.0 }), 0.28);
      push('ui_death', [s2(b, rd, 0.50, 15)], { priority: 10, gain: 0.95 });
    }

    // Mission over: a resolved minor cadence, quiet and final.
    {
      const rg = makeSeed(seed + 940);
      const sr = SR;
      const b = mono(2.60, sr);
      for (const [f, t, g] of [[146.83, 0, 1.0], [220, 0.30, 0.8], [293.66, 0.60, 0.7], [349.23, 0.90, 0.55]]) {
        const n = mono(1.6, sr);
        osc(n, f, 1, sr, 'sine');
        osc(n, f * 2.005, 0.22, sr, 'sine');
        osc(n, f * 3, 0.08, sr, 'sine');
        envFn(n, (t01) => Math.min(1, t01 * 16) * Math.pow(1 - t01, 1.5));
        addInto(b, n, g * 0.5, Math.round(t * sr));
      }
      push('ui_gameover', [s2(b, rg, 0.42, 17)], { priority: 9, gain: 0.9 });
    }

    push('ui_pause', [m1(figure(makeSeed(seed + 960), 660, [[1, 0, 1.0], [0.6674, 0.075, 0.8]], 0.055), 0.30, 0.015)],
      { priority: 8, gain: 0.8 });
    push('ui_unpause', [m1(figure(makeSeed(seed + 970), 440, [[1, 0, 0.8], [1.4983, 0.070, 1.0]], 0.055), 0.30, 0.015)],
      { priority: 8, gain: 0.8 });

    // Health regenerating to full: a soft rising pair, almost subliminal.
    push('ui_regen', [m1(figure(makeSeed(seed + 980), 780, [[1, 0, 0.7], [1.3348, 0.090, 0.9]], 0.070), 0.18, 0.02)],
      { priority: 3, gain: 0.5 });
  }

  return entries;
}

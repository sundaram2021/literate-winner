// ---------------------------------------------------------------------------
// src/weapons/Recoil.js — authored recoil PATTERNS, not random jitter.
//
// The whole point: a spray must trace a LEARNABLE SHAPE. Random per-shot jitter
// makes a weapon feel like a slot machine; an authored curve makes controlling
// it a skill, and skill expression is the entire reason automatic gunplay is
// fun. Every pattern here follows the shape the genre established: a mostly
// vertical climb for the first ~6 rounds while the shooter is still reacting,
// then a lateral drift with a reversal, then a wandering plateau.
//
// A pattern is a flat array of [pitchDeg, yawDeg] pairs indexed by shot number.
// Past the end of the array the last few entries are cycled with a small
// deterministic wobble, so a 60-round belt does not fall off a cliff.
//
// On top of the pattern sits a SMALL random component (±randomness of the
// authored magnitude). Small on purpose: it hides the fact that the pattern is
// finite without destroying its learnability.
//
// Outputs, per shot:
//   * ctx.player.addRecoil(pitch, yaw)  — the aim kick the player fights
//   * ctx.renderer.shake(...)           — the concussion, via the fire event
//   * a viewmodel kick impulse the Viewmodel layer springs back
//
// The shot index resets after `resetTime` seconds without firing, and decays
// gradually while the trigger is held down but the weapon is recovering, which
// is what makes burst-tapping genuinely more accurate than holding.
// ---------------------------------------------------------------------------

import { clamp, clamp01, DEG } from '../core/mathx.js';

/**
 * Allocation-free 1D value noise.
 *
 * `mathx.noise1` is functionally identical but declares its hash as an arrow
 * function INSIDE the function body, so it allocates a closure on every call.
 * That is invisible almost anywhere — but the viewmodel's idle sway alone calls
 * it eight times a frame, forever, and this module calls it once per shot. At
 * 144 fps that is a steady drip of nursery garbage in the one code path the
 * brief explicitly requires to allocate nothing, so the hash is hoisted to
 * module scope here and both files use this version.
 */
function hash1(n) {
  n = (n << 13) ^ n;
  return 1 - ((n * (n * n * 15731 + 789221) + 1376312589) & 0x7fffffff) / 1073741824;
}
export function noise1a(x) {
  const i = Math.floor(x);
  const f = x - i;
  const u = f * f * (3 - 2 * f);
  return hash1(i) * (1 - u) + hash1(i + 1) * u;
}

/**
 * Authored patterns. Values are DEGREES: pitch is positive = muzzle rises,
 * yaw is positive = muzzle walks right.
 *
 * These are hand-shaped, not generated:
 *   krg8      near-vertical to shot 6, then a hard left drift and a reversal —
 *             the classic "check-mark". Controllable with a steady pull-down.
 *   vector9   fast, tight and twitchy: small per-shot values (it fires at
 *             1050 rpm so the SUM per second is what matters) with an early
 *             lateral wander, so it is a hose at 10 m and useless at 40.
 *   breacher  one huge shove per shell, alternating side slightly.
 *   lrs7      enormous single kick; the pattern never gets past index 1.
 *   sidearm45 moderate, quickly alternating — easy to double-tap accurately.
 */
export const RECOIL_PATTERNS = {
  krg8: [
    [1.05, 0.06], [1.18, -0.10], [1.22, 0.16], [1.26, -0.06], [1.20, 0.22],
    [1.14, -0.30], [1.02, -0.52], [0.94, -0.66], [0.86, -0.74], [0.78, -0.62],
    [0.70, -0.34], [0.64, 0.06], [0.60, 0.44], [0.58, 0.68], [0.56, 0.76],
    [0.54, 0.64], [0.52, 0.34], [0.52, -0.04], [0.50, -0.38], [0.50, -0.58],
    [0.48, -0.60], [0.48, -0.44], [0.46, -0.14], [0.46, 0.20], [0.46, 0.48],
    [0.44, 0.58], [0.44, 0.48], [0.44, 0.20], [0.42, -0.16], [0.42, -0.46],
  ],
  vector9: [
    [0.62, 0.10], [0.68, -0.14], [0.72, 0.20], [0.74, -0.28], [0.72, 0.34],
    [0.68, -0.44], [0.62, 0.50], [0.58, -0.54], [0.54, 0.52], [0.52, -0.44],
    [0.50, 0.30], [0.48, -0.12], [0.46, -0.10], [0.46, 0.32], [0.44, 0.52],
    [0.44, 0.58], [0.42, 0.46], [0.42, 0.18], [0.40, -0.20], [0.40, -0.50],
    [0.40, -0.62], [0.38, -0.52], [0.38, -0.24], [0.38, 0.14], [0.36, 0.46],
    [0.36, 0.62], [0.36, 0.54], [0.34, 0.26], [0.34, -0.14], [0.34, -0.48],
    [0.34, -0.64], [0.32, -0.56],
  ],
  breacher: [
    [3.30, 0.40], [3.15, -0.55], [3.35, 0.62], [3.10, -0.48], [3.28, 0.35], [3.20, -0.62],
  ],
  lrs7: [
    [4.60, 0.55], [4.45, -0.62], [4.55, 0.48], [4.40, -0.50], [4.50, 0.40],
  ],
  sidearm45: [
    [1.55, 0.16], [1.62, -0.24], [1.58, 0.28], [1.52, -0.30], [1.48, 0.26],
    [1.44, -0.22], [1.42, 0.18], [1.40, -0.16], [1.38, 0.14], [1.36, -0.12],
    [1.34, 0.10], [1.32, -0.10],
  ],
  knife: [[0, 0]],
};

/* --------------------------------------------------------------- scratch ---- */
const _out = { pitch: 0, yaw: 0, vmPitch: 0, vmYaw: 0, vmRoll: 0, vmBack: 0, shake: 0 };

export class RecoilController {
  constructor(ctx) {
    this.ctx = ctx;
    this.index = 0;
    this.sinceShot = 1e9;
    this.pattern = RECOIL_PATTERNS.krg8;
    this.def = null;
    this.seed = 0;
    // 0..1 how far into the pattern we are, exposed for HUD / debug overlays
    this.progress = 0;
    this.resetTime = 0.32;
    this.decayRate = 3.4;
    this._frac = 0;
  }

  /** Called on every weapon switch. `def` is a weapon definition. */
  setWeapon(def) {
    this.def = def || null;
    const key = (def && def.recoilPattern) || (def && def.id) || 'krg8';
    this.pattern = RECOIL_PATTERNS[key] || RECOIL_PATTERNS.krg8;
    this.resetTime = (def && def.recoil && def.recoil.resetTime) || 0.32;
    this.decayRate = (def && def.recoil && def.recoil.decayRate) || 3.4;
    this.reset();
  }

  reset() {
    this.index = 0;
    this._frac = 0;
    this.sinceShot = 1e9;
    this.progress = 0;
  }

  /**
   * Advance the recovery. Called every frame (not every fixed step) — recoil
   * recovery is a presentation concern and reads correctly at render rate.
   */
  update(dt) {
    this.sinceShot += dt;
    if (this.sinceShot > this.resetTime) {
      // Fractional decay so a burst-then-pause does not snap the pattern to
      // zero: three quick taps still walk up a little, as they should.
      this._frac -= this.decayRate * dt;
      while (this._frac < 0 && this.index > 0) { this.index--; this._frac += 1; }
      if (this.index === 0 && this._frac < 0) this._frac = 0;
    }
    this.progress = this.pattern.length > 1
      ? clamp01(this.index / (this.pattern.length - 1)) : 0;
  }

  /** Look up the pattern entry for a shot index, cycling the tail past the end. */
  _entry(i) {
    const p = this.pattern;
    const n = p.length;
    if (n === 0) return [0, 0];
    if (i < n) return p[i];
    // Past the authored tail, wander inside the last quarter of the pattern so
    // long sprays stay in the same family of motion instead of repeating.
    const tail = Math.max(1, Math.floor(n * 0.25));
    const k = n - tail + ((i - n) % tail);
    return p[k];
  }

  /**
   * Apply one shot's recoil. Returns a SHARED result object describing the
   * viewmodel kick — the caller must not retain it.
   *
   * @param {object} def       weapon definition
   * @param {number} adsFactor 0..1
   * @param {number} speed01   0..1 player movement
   * @param {boolean} crouched
   */
  fire(def, adsFactor, speed01, crouched) {
    const d = def || this.def || {};
    const rc = d.recoil || {};
    const e = this._entry(this.index);
    const rng = this.ctx && this.ctx.rng ? this.ctx.rng : Math.random;

    // Pattern magnitude scaling. ADS is the big one: a braced weapon kicks the
    // AIM less but the VIEWMODEL more, which is why ADS feels punchier while
    // being more accurate.
    let mul = rc.gain === undefined ? 1 : rc.gain;
    mul *= 1 - (rc.adsReduction === undefined ? 0.28 : rc.adsReduction) * adsFactor;
    mul *= 1 + (rc.moveGain === undefined ? 0.30 : rc.moveGain) * (speed01 || 0);
    if (crouched) mul *= 1 - (rc.crouchReduction === undefined ? 0.18 : rc.crouchReduction);

    const randomness = rc.randomness === undefined ? 0.18 : rc.randomness;
    const jitterP = (rng() * 2 - 1) * randomness;
    const jitterY = (rng() * 2 - 1) * randomness * 1.6;
    // A slow noise term on top of the jitter so consecutive shots are
    // correlated: pure white noise reads as a broken gun.
    this.seed += 1;
    const drift = noise1a(this.seed * 0.37) * randomness * 0.9;

    const pitchDeg = e[0] * mul * (1 + jitterP);
    const yawDeg = (e[1] + drift) * mul * (1 + jitterY * 0.5);

    _out.pitch = pitchDeg * DEG;
    _out.yaw = yawDeg * DEG;

    // ---- feed the player's aim ------------------------------------------
    const player = this.ctx && this.ctx.player;
    if (player && typeof player.addRecoil === 'function') {
      try { player.addRecoil(_out.pitch, _out.yaw); } catch (err) { /* stub */ }
    }

    // ---- viewmodel kick --------------------------------------------------
    // Deliberately much larger than the aim kick and mostly BACKWARD: the gun
    // recoils into the shoulder, and the visible travel is what sells the shot.
    const vmGain = rc.vmGain === undefined ? 1 : rc.vmGain;
    const vmk = vmGain * (1 + 0.24 * adsFactor);
    _out.vmBack = (rc.vmBack === undefined ? 0.0135 : rc.vmBack) * vmk * (0.85 + 0.3 * rng());
    _out.vmPitch = -Math.abs(pitchDeg) * DEG * (rc.vmPitchMul === undefined ? 2.4 : rc.vmPitchMul) * vmGain;
    _out.vmYaw = yawDeg * DEG * (rc.vmYawMul === undefined ? 1.5 : rc.vmYawMul) * vmGain;
    _out.vmRoll = (rng() * 2 - 1) * (rc.vmRoll === undefined ? 0.055 : rc.vmRoll) * vmGain
      + Math.sign(yawDeg || 1) * 0.012 * vmGain;
    _out.shake = clamp((rc.shake === undefined ? 0.30 : rc.shake) * (1 - 0.35 * adsFactor), 0, 3);

    this.index++;
    this._frac = 1;
    this.sinceShot = 0;
    return _out;
  }

  /**
   * The pattern as a screen-space polyline, cumulative, for a training overlay
   * or the debug HUD. Allocates — never call this from the hot path.
   */
  debugPath(count) {
    const n = Math.min(count || this.pattern.length, 120);
    const out = [];
    let p = 0, y = 0;
    for (let i = 0; i < n; i++) {
      const e = this._entry(i);
      p += e[0]; y += e[1];
      out.push([y, p]);
    }
    return out;
  }
}

/**
 * Health state — CoD-style: there is NO health bar in normal play.
 *
 * Three cooperating pieces:
 *   1. a low-health blood vignette overlay that pulses with the heartbeat
 *      (the renderer owns its own damage vignette; this is the HUD layer on top,
 *      screen-blended so it lifts rather than muddies the image)
 *   2. a small numeric + 8-segment readout that only exists while you are hurt
 *      and fades away ~2.5 s after you are topped off again
 *   3. a regen indicator, which is the only thing that tells the player the
 *      four-second no-damage window has elapsed
 *
 * Polled at 8 Hz for text; the overlay opacity is the only per-frame write.
 */

import { el, setText, setFlag, setAlpha, clamp01 } from './util.js';

const SEGS = 8;
const LOW_FRAC = 0.35;

export class HealthState {
  constructor(ctx, root) {
    this.ctx = ctx;

    this.overlay = el('div', 'bo-lowhp', root);

    const n = el('div', 'bo-hp', root);
    this.node = n;
    const top = el('div', 'top', n);
    this.elVal = el('div', 'val n', top);
    this.elCap = el('div', 'cap', top, 'VITALS');
    const segs = el('div', 'segs', n);
    this.segs = [];
    for (let i = 0; i < SEGS; i++) this.segs.push(el('u', null, segs));
    this.armRow = el('div', 'arm', n);
    const arm = this.armRow;
    this.arms = [];
    for (let i = 0; i < SEGS; i++) this.arms.push(el('u', null, arm));
    this.elRegen = el('div', 'regen', n, 'REGENERATING');

    this._t = 0;
    this._hideT = 0;
    this._lastVal = -1;
    this._lastFilled = -1;
    this._lastArm = -1;
    setFlag(this.armRow, 'bo-gone', true);
    this._prevHealth = 100;
    this._regenT = 0;
    this._lowK = 0;
    this._beat = false;
  }

  layout() { /* purely CSS-scaled */ }

  onDamage() {
    this._hideT = 4.5;
  }

  update(dt) {
    const pl = this.ctx.player;
    const hp = pl && pl.hp;
    const max = (pl && pl.maxHealth) || (hp && hp.max) || 100;
    const health = pl && Number.isFinite(pl.health) ? pl.health : max;
    const h01 = clamp01(health / Math.max(1, max));
    const dead = !!(pl && pl.state === 'dead');

    // ---- per-frame: the vignette only -----------------------------------
    const lowK = dead ? 0 : clamp01((LOW_FRAC - h01) / LOW_FRAC);
    this._lowK += (lowK - this._lowK) * Math.min(1, dt * 6);
    setAlpha(this.overlay, this._lowK * 0.92);
    const beat = this._lowK > 0.08;
    if (beat !== this._beat) { this._beat = beat; setFlag(this.overlay, 'beat', beat); }

    // ---- 8 Hz: everything textual ---------------------------------------
    this._t -= dt;
    if (this._hideT > 0) this._hideT -= dt;
    if (this._t > 0) return;
    this._t = 0.125;

    const rising = health > this._prevHealth + 0.01;
    if (health < this._prevHealth - 0.01) this._hideT = 4.5;
    this._prevHealth = health;
    const regen = rising && h01 < 0.999 && !dead;
    this._regenT = regen ? 0.6 : Math.max(0, this._regenT - 0.125);

    const show = !dead && (h01 < 0.999 || this._hideT > 0);
    setFlag(this.node, 'on', show);
    if (!show) return;

    const val = Math.max(0, Math.ceil(health));
    if (val !== this._lastVal) {
      this._lastVal = val;
      setText(this.elVal, String(val));
    }
    setFlag(this.node, 'crit', h01 < LOW_FRAC);

    const filled = Math.ceil(h01 * SEGS);
    if (filled !== this._lastFilled) {
      this._lastFilled = filled;
      for (let i = 0; i < SEGS; i++) setFlag(this.segs[i], 'f', i < filled);
    }
    const armour = (pl && Number.isFinite(pl.armour)) ? pl.armour : 0;
    const aMax = (hp && hp.armourMax) || 100;
    const aFilled = armour > 0 ? Math.ceil(clamp01(armour / aMax) * SEGS) : 0;
    if (aFilled !== this._lastArm) {
      this._lastArm = aFilled;
      // No plate, no row: eight empty ticks would read as "armour broken".
      setFlag(this.armRow, 'bo-gone', aFilled === 0);
      for (let i = 0; i < SEGS; i++) setFlag(this.arms[i], 'f', i < aFilled);
    }
    setFlag(this.elRegen, 'on', this._regenT > 0);
  }

  dispose() {
    if (this.node.parentNode) this.node.parentNode.removeChild(this.node);
    if (this.overlay.parentNode) this.overlay.parentNode.removeChild(this.overlay);
  }
}

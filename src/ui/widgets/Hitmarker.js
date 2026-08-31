/**
 * Hitmarker — a crisp four-tick X, stacked.
 *
 *   body shot   thin white ticks, 0.30 s
 *   headshot    amber, brighter, ~20% larger
 *   kill        heavier and longer ticks, a slower and bigger scale punch
 *
 * A pool of eight marks with a small per-mark rotation jitter, so a burst into
 * one target reads as a cluster of marks rather than one flickering sprite. Each
 * live mark costs one transform + one opacity write per frame; dead marks cost
 * nothing.
 */

import { el, setXform, setAlpha, ipx } from './util.js';

const POOL = 8;
const ANG = [45, 135, 225, 315];

export class Hitmarker {
  constructor(ctx, root) {
    this.ctx = ctx;
    this.node = el('div', 'bo-hm', root);
    this.items = [];
    for (let i = 0; i < POOL; i++) {
      const b = el('b', null, this.node);
      for (let k = 0; k < 4; k++) el('i', null, b);
      this.items.push({ node: b, active: false, t: 0, life: 0.3, kind: 0, rot: 0, big: 1 });
    }
    this._next = 0;
    this.live = 0;
    this._s = 1;
  }

  layout(w, h, s) {
    this._s = s;
    this.node.style.left = ipx(w * 0.5) + 'px';
    this.node.style.top = ipx(h * 0.5) + 'px';
    const gap = Math.max(3, ipx(4 * s));
    for (const it of this.items) {
      const arms = it.node.children;
      for (let k = 0; k < 4; k++) {
        const a = ANG[k] * Math.PI / 180;
        const gx = ipx(-gap * Math.sin(a));
        const gy = ipx(gap * Math.cos(a));
        const arm = arms[k];
        if (arm) arm.style.transform = 'translate3d(' + gx + 'px,' + gy + 'px,0) rotate(' + ANG[k] + 'deg)';
      }
    }
  }

  /** @param {{isHeadshot?:boolean,isKill?:boolean}} p */
  onHit(p) {
    const kill = !!(p && p.isKill);
    const head = !!(p && p.isHeadshot);
    const it = this.items[this._next];
    this._next = (this._next + 1) % POOL;
    it.active = true;
    it.t = kill ? 0.62 : head ? 0.38 : 0.30;
    it.life = it.t;
    it.kind = kill ? 2 : head ? 1 : 0;
    it.rot = (Math.random() * 2 - 1) * 6;
    it.big = kill ? 1.32 : head ? 1.18 : 1;
    it.node.className = kill ? 'k' : head ? 'h' : '';
  }

  update(dt) {
    let live = 0;
    for (const it of this.items) {
      if (!it.active) continue;
      it.t -= dt;
      if (it.t <= 0) {
        it.active = false;
        setAlpha(it.node, 0);
        continue;
      }
      live++;
      const k = 1 - it.t / it.life;            // 0 -> 1 over the life
      // Tight mechanical punch: overshoot in the first 12%, settle, then fade.
      const punch = k < 0.12 ? 0.55 + (k / 0.12) * 0.62 : 1.17 - Math.min(1, (k - 0.12) / 0.18) * 0.17;
      const a = it.t / it.life;
      setXform(it.node, 'rotate(' + it.rot.toFixed(1) + 'deg) scale(' + (punch * it.big).toFixed(3) + ')');
      setAlpha(it.node, Math.min(1, a * 2.2));
    }
    this.live = live;
  }

  dispose() {
    if (this.node.parentNode) this.node.parentNode.removeChild(this.node);
  }
}

/**
 * Score / XP popups — "+100 KILL" rising and fading just off the crosshair.
 *
 * Driven by the `score` event ({ amount, reason }). A pool of six labels, each
 * costing one transform + one opacity per frame while it is alive, positioned
 * with a small deterministic scatter so a double kill does not stack two
 * identical strings on top of each other.
 */

import { el, setXform, setAlpha, setHTML, esc, ipx } from './util.js';

const POOL = 6;
const LABEL = {
  kill: 'KILL', headshot: 'HEADSHOT', melee: 'MELEE', assist: 'ASSIST',
  objective: 'OBJECTIVE', wave: 'WAVE CLEAR', longshot: 'LONGSHOT',
  explosion: 'EXPLOSIVE', bonus: 'BONUS',
};

export class ScorePopup {
  constructor(ctx, root) {
    this.ctx = ctx;
    this.node = el('div', 'bo-xp', root);
    this.items = [];
    for (let i = 0; i < POOL; i++) {
      // wrapper carries the per-frame transform; the label inside is statically
      // centred on it, so the text rises straight up the crosshair axis.
      const b = el('b', null, this.node);
      this.items.push({ node: b, label: el('s', null, b), active: false, t: 0, x: 0, y: 0 });
    }
    this._next = 0;
    this.live = 0;
    this._s = 1;

    this._onScore = (p) => {
      if (!p || !(p.amount > 0)) return;
      this.push(p.amount, p.reason);
    };
    if (ctx.events) ctx.events.on('score', this._onScore);
  }

  layout(w, h, s) {
    this._s = s;
    this.node.style.left = ipx(w * 0.5) + 'px';
    this.node.style.top = ipx(h * 0.5) + 'px';
  }

  push(amount, reason) {
    const it = this.items[this._next];
    this._next = (this._next + 1) % POOL;
    const label = LABEL[reason] || (reason ? String(reason).toUpperCase() : 'SCORE');
    setHTML(it.label, '<em>+' + Math.round(amount) + '</em> ' + esc(label));
    it.active = true;
    it.t = 1.15;
    it.x = ipx((Math.random() * 2 - 1) * 16 * this._s);
    it.y = ipx(-48 * this._s - Math.random() * 34 * this._s);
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
      const k = 1 - it.t / 1.15;                    // 0 -> 1
      const rise = -k * 26 * this._s;
      setXform(it.node, 'translate3d(' + it.x + 'px,' + ipx(it.y + rise) + 'px,0)');
      setAlpha(it.node, k < 0.1 ? k / 0.1 : Math.min(1, (1 - k) / 0.35));
    }
    this.live = live;
  }

  dispose() {
    if (this.ctx.events) this.ctx.events.off('score', this._onScore);
    if (this.node.parentNode) this.node.parentNode.removeChild(this.node);
  }
}

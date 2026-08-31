/**
 * Compass — a thin top-centre bearing strip that scrolls with player yaw.
 *
 * The strip is built once with THREE consecutive 0-360 spans, so scrolling the
 * middle span never runs out of tape and there is no seam to hide: one
 * `transform` write per frame, no DOM churn, no modulo pop.
 *
 * Bearing convention matches the world: -Z is north, so heading = -yaw.
 */

import { el, setXform, ipx } from './util.js';

const LABELS = { 0: 'N', 45: 'NE', 90: 'E', 135: 'SE', 180: 'S', 225: 'SW', 270: 'W', 315: 'NW' };
const RAD2DEG = 180 / Math.PI;

export class Compass {
  constructor(ctx, root) {
    this.ctx = ctx;
    this.node = el('div', 'bo-cmp', root);
    this.strip = el('div', 'strip', this.node);
    this.pip = el('div', 'bo-cmp-pip', root);
    this.ppd = 2.9;
    this.halfW = 129;
    this._built = false;
    this._last = '';
  }

  _build(s) {
    this.strip.innerHTML = '';
    const ppd = this.ppd;
    for (let d = 0; d <= 1080; d += 15) {
      const b = ((d % 360) + 360) % 360;
      const x = ipx(d * ppd);
      const major = b % 45 === 0;
      const tick = el('u', major ? 'maj' : '', this.strip);
      tick.style.left = x + 'px';
      if (major) {
        const lbl = el('s', LABELS[b] ? '' : 'd', this.strip, LABELS[b] || String(b));
        lbl.style.left = x + 'px';
      }
    }
    this.strip.style.width = ipx(1080 * ppd) + 'px';
    void s;
    this._built = true;
  }

  layout(w, h, s) {
    const width = Math.round(258 * s);
    this.halfW = Math.round(width * 0.5);
    this.ppd = width / 92;           // ~92 degrees of tape visible
    this._build(s);
    // The pip lives in the HUD root, not the strip: centre it on the frame.
    if (this.pip) {
      this.pip.style.left = ipx(w * 0.5) + 'px';
      this.pip.style.top = Math.round(34 * s) + 'px';
    }
    this._last = '';
  }

  update() {
    const pl = this.ctx.player;
    if (!pl) return;
    let b = (-(pl.yaw || 0) * RAD2DEG) % 360;
    if (b < 0) b += 360;
    const x = ipx(this.halfW - (360 + b) * this.ppd);
    setXform(this.strip, 'translate3d(' + x + 'px,0,0)');
  }

  dispose() {
    if (this.node.parentNode) this.node.parentNode.removeChild(this.node);
    if (this.pip && this.pip.parentNode) this.pip.parentNode.removeChild(this.pip);
  }
}

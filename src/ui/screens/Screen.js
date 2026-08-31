/**
 * Base for every full-screen menu. Owns nothing but the root element, the
 * scrim and the show/hide plumbing, so the individual screens are pure layout.
 *
 * Screens live in #overlay (which already exists in index.html and, unlike
 * #hud, accepts pointer events) — the HUD root itself stays
 * `pointer-events:none` forever.
 */

import { el } from '../widgets/util.js';

export class Screen {
  /**
   * @param {object} ctx
   * @param {HTMLElement} parent  #overlay
   * @param {string} cls          screen class, e.g. 'bo-start'
   * @param {string} [scrim]      extra scrim class: 'blur' | 'dead' | ''
   */
  constructor(ctx, parent, cls, scrim) {
    this.ctx = ctx;
    this.visible = false;
    this.node = el('div', 'bo-scr ' + cls, parent);
    this.scrim = el('div', 'bo-scrim' + (scrim ? ' ' + scrim : ''), this.node);
    el('div', 'bo-vig', this.node);
  }

  /** Corner brackets — a cheap, restrained frame that reads as instrumentation. */
  _corners(inset) {
    const p = inset || 22;
    const mk = (t, l, b, r) => {
      const u = el('div', 'bo-corner', this.node);
      const st = u.style;
      st.borderTopWidth = t ? '1px' : '0';
      st.borderLeftWidth = l ? '1px' : '0';
      st.borderBottomWidth = b ? '1px' : '0';
      st.borderRightWidth = r ? '1px' : '0';
      if (t) st.top = p + 'px'; else st.bottom = p + 'px';
      if (l) st.left = p + 'px'; else st.right = p + 'px';
      return u;
    };
    mk(1, 1, 0, 0); mk(1, 0, 0, 1); mk(0, 1, 1, 0); mk(0, 0, 1, 1);
  }

  show() {
    if (this.visible) return;
    this.visible = true;
    this.node.classList.add('on');
    if (this.onShow) this.onShow();
  }

  hide() {
    if (!this.visible) return;
    this.visible = false;
    this.node.classList.remove('on');
    if (this.onHide) this.onHide();
  }

  dispose() {
    if (this.node.parentNode) this.node.parentNode.removeChild(this.node);
  }
}

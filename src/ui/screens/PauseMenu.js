/**
 * Pause menu.
 *
 * Shown on the `pause` action or on any loss of pointer lock during play (which
 * is what Escape actually does in a browser — the key never reaches us, the
 * lock just goes away, so the unlock event is the real trigger).
 *
 * Releases the pointer, pauses the engine, blurs the world behind it.
 */

import { Screen } from './Screen.js';
import { el } from '../widgets/util.js';

export class PauseMenu extends Screen {
  /**
   * @param {object} ctx
   * @param {HTMLElement} parent
   * @param {{resume:Function, settings:Function, restart:Function}} actions
   */
  constructor(ctx, parent, actions) {
    super(ctx, parent, 'bo-pause', 'blur');
    this._corners(22);
    el('div', 'bo-stamp', this.node, 'MISSION &#183; <em>SUSPENDED</em>');

    const p = el('div', 'panel', this.node);
    el('div', 'bo-h1', p, 'Operation Blackout');
    const h = el('div', 'bo-h2', p, 'Paused');
    h.style.fontSize = 'calc(42px * var(--s))';
    el('div', 'sub', p, (ctx.level && ctx.level.name) || 'AL-RAQIB CROSSING');
    el('div', 'bo-rule', p);

    const mk = (label, fn, dim) => {
      const b = el('button', 'bo-btn' + (dim ? ' dim' : ''), p, label);
      b.onclick = (e) => { e.stopPropagation(); fn(); };
      return b;
    };
    mk('Resume', () => actions.resume && actions.resume());
    mk('Settings', () => actions.settings && actions.settings());
    mk('Restart mission', () => actions.restart && actions.restart(), true);

    el('div', 'foot', p, 'CLICK ANYWHERE TO RESUME');

    this._click = (e) => {
      if (e && e.target && e.target.closest && e.target.closest('.bo-btn')) return;
      if (actions.resume) actions.resume();
    };
    this.node.addEventListener('mousedown', this._click);
  }

  dispose() {
    this.node.removeEventListener('mousedown', this._click);
    super.dispose();
  }
}

export default PauseMenu;

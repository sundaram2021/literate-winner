/**
 * Objective line, hostiles-remaining counter, and the large transient mission
 * text used for major beats.
 *
 * The GameDirector is the intended driver; it is also allowed to be a stub, so
 * the counter falls back to counting live actors itself at 2 Hz and the
 * objective falls back to the level name.
 *
 * Events consumed (all optional):
 *   objective:set       { text, sub? }
 *   objective:complete  { text? }
 *   mission:text        { title, sub?, hold?, danger? }
 *   wave:start          { index?, count? }
 *   game:start / game:over
 *
 * The in-animation is deliberately mechanical: a 340 ms opacity step on the
 * headline and a 400 ms hairline wipe under it, both on a tight cubic-bezier.
 * No overshoot, no bounce — this is military kit, not a web app.
 */

import { el, setText, setHTML, setFlag } from './util.js';

export class Objective {
  constructor(ctx, root) {
    this.ctx = ctx;

    const n = el('div', 'bo-obj', root);
    this.node = n;
    this.elTask = el('div', 'task', n);
    const sub = el('div', 'sub', n);
    this.elCount = el('span', 'n', sub);
    el('u', null, sub);
    this.elZone = el('span', null, sub);

    const m = el('div', 'bo-mis', root);
    this.mis = m;
    this.misTitle = el('h2', null, m);
    el('div', 'wipe', m);
    this.misSub = el('div', 'sub2', m);

    this._misT = 0;
    this._misOut = false;
    this._t = 0;
    this._count = -1;
    this._objective = '';

    this._h = {
      'objective:set': (p) => this.setObjective(p && p.text, p && p.sub),
      'objective:complete': (p) => this.missionText('OBJECTIVE COMPLETE', (p && p.text) || '', { hold: 2.6 }),
      'mission:text': (p) => this.missionText(p && p.title, p && p.sub, p),
      'wave:start': (p) => {
        const i = (p && p.index) || 0;
        this.missionText(i > 0 ? 'WAVE ' + i + ' INCOMING' : 'HOSTILES INBOUND',
          p && p.count ? p.count + ' CONTACTS' : '', { hold: 2.4, danger: true });
      },
      'game:start': () => this.missionText('OPERATION BLACKOUT', 'AL-RAQIB CROSSING · 04:12 LOCAL', { hold: 2.8 }),
    };
    if (ctx.events) for (const k in this._h) ctx.events.on(k, this._h[k]);
  }

  layout() { /* CSS-scaled */ }

  setObjective(text, sub) {
    if (text) this._objective = String(text).toUpperCase();
    setText(this.elTask, this._objective);
    if (sub) setText(this.elZone, String(sub).toUpperCase());
  }

  /** @param {{hold?:number,danger?:boolean}} [opts] */
  missionText(title, sub, opts) {
    if (!title) return;
    setText(this.misTitle, String(title).toUpperCase());
    setText(this.misSub, sub ? String(sub).toUpperCase() : '');
    setFlag(this.mis, 'danger', !!(opts && opts.danger));
    // Restart the keyframes: drop both classes, force one style resolve, re-add.
    this.mis.classList.remove('on', 'out');
    void this.mis.offsetWidth;
    this.mis.classList.add('on');
    this._misOut = false;
    this._misT = (opts && opts.hold) || 2.4;
  }

  update(dt) {
    if (this._misT > 0) {
      this._misT -= dt;
      if (this._misT <= 0 && !this._misOut) {
        this._misOut = true;
        this.mis.classList.remove('on');
        this.mis.classList.add('out');
      }
    }

    this._t -= dt;
    if (this._t > 0) return;
    this._t = 0.5;

    if (!this._objective) {
      const lvl = this.ctx.level;
      this.setObjective('CLEAR THE CROSSING', (lvl && lvl.name) || '');
    }

    const ai = this.ctx.ai;
    let n = 0;
    if (ai) {
      if (Number.isFinite(ai.aliveCount)) n = ai.aliveCount;
      else if (ai.actors) {
        for (let i = 0; i < ai.actors.length; i++) if (ai.actors[i] && ai.actors[i].alive) n++;
      }
    }
    if (n !== this._count) {
      this._count = n;
      setHTML(this.elCount, 'HOSTILES <b>' + (n < 10 ? '0' + n : n) + '</b>');
    }
  }

  dispose() {
    if (this.ctx.events) for (const k in this._h) this.ctx.events.off(k, this._h[k]);
    if (this.node.parentNode) this.node.parentNode.removeChild(this.node);
    if (this.mis.parentNode) this.mis.parentNode.removeChild(this.mis);
  }
}

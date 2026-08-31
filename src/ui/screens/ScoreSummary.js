/**
 * End-of-round debrief.
 *
 * Fed by the stat block the HUD keeps (see HUD._stats): kills, headshots,
 * accuracy, time, longest shot, best streak. Accuracy is trigger pulls vs
 * connecting shots, which is the number a player recognises — counting shotgun
 * pellets individually would report 11 misses for a hit.
 */

import { Screen } from './Screen.js';
import { el, setText, setHTML, mmss } from '../widgets/util.js';

export class ScoreSummary extends Screen {
  /**
   * @param {object} ctx
   * @param {HTMLElement} parent
   * @param {{again:Function, close:Function}} actions
   */
  constructor(ctx, parent, actions) {
    super(ctx, parent, 'bo-sum', 'blur');
    this._corners(22);
    el('div', 'bo-stamp', this.node, 'AFTER ACTION &#183; <em>REPORT</em>');

    const p = el('div', 'panel', this.node);
    el('div', 'bo-h1', p, 'Mission');
    this.title = el('div', 'bo-h2', p, 'Debrief');
    this.title.style.fontSize = 'calc(40px * var(--s))';
    el('div', 'bo-rule', p).style.margin = 'calc(18px * var(--s)) 0 0';

    const g = el('div', 'grid', p);
    this.cells = {};
    const cell = (key, label, hi) => {
      const d = el('div', hi ? 'hi' : '', g);
      el('dt', null, d, label);
      this.cells[key] = el('dd', 'n', d, '0');
    };
    cell('kills', 'Kills', true);
    cell('headshots', 'Headshots');
    cell('accuracy', 'Accuracy');
    cell('streak', 'Best streak');
    cell('longest', 'Longest shot');
    cell('time', 'Time');

    const foot = el('div', 'foot', p);
    const again = el('button', 'bo-btn', foot, 'Redeploy');
    again.onclick = (e) => { e.stopPropagation(); actions.again && actions.again(); };
    const close = el('button', 'bo-btn dim', foot, 'Close');
    close.onclick = (e) => { e.stopPropagation(); actions.close && actions.close(); };
  }

  /**
   * @param {{kills:number,headshots:number,shots:number,hits:number,
   *          time:number,longest:number,bestStreak:number}} s
   * @param {string} [heading]
   */
  setStats(s, heading) {
    if (heading) setText(this.title, heading);
    setText(this.cells.kills, String(s.kills || 0));
    setText(this.cells.headshots, String(s.headshots || 0));
    const acc = s.shots > 0 ? (s.hits / s.shots) * 100 : 0;
    setHTML(this.cells.accuracy, acc.toFixed(1) + '<em>%</em>');
    setText(this.cells.streak, String(s.bestStreak || 0));
    setHTML(this.cells.longest, (s.longest || 0).toFixed(1) + '<em>M</em>');
    setText(this.cells.time, mmss(s.time || 0));
  }
}

export default ScoreSummary;

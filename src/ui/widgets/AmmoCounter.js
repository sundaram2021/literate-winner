/**
 * Ammo / weapon panel — bottom right.
 *
 *   KRG-8
 *   30 | 210
 *   AUTO   5.56x45   FRAG 3
 *
 * The reload arc is driven by the viewmodel's REAL timeline clock
 * (`viewmodel.actionT / actionLen`), not a fabricated timer, so it lands exactly
 * with the animation and the audio. For the tube-fed shotgun the arc is one
 * shell's cycle and the label counts the shells actually seated
 * (`weapons.shellsLoaded`), which is the only honest way to show an
 * interruptible reload.
 *
 * Text is written only on change: every field is dirty-checked, and the panel
 * is otherwise event-driven off `weapon:ammo` / `weapon:switch`.
 */

import { el, setText, setFlag, clamp01 } from './util.js';

const MODE = {
  auto: 'AUTO', single: 'SEMI', pump: 'PUMP', bolt: 'BOLT', burst: 'BURST', melee: '',
};

export class AmmoCounter {
  constructor(ctx, root) {
    this.ctx = ctx;

    const n = el('div', 'bo-ammo', root);
    this.node = n;
    this.elName = el('div', 'name', n);
    const row = el('div', 'row', n);
    this.elMag = el('div', 'mag n', row);
    el('div', 'sep', row);
    this.elRes = el('div', 'res n', row);
    el('div', 'rule', n);
    const meta = el('div', 'meta', n);
    this.elGren = el('span', 'gren n', meta);
    this.elCal = el('span', 'cal', meta);
    this.elMode = el('span', 'mode', meta);

    // ---- reload arc ------------------------------------------------------
    const rl = el('div', 'bo-rl', root);
    this.rl = rl;
    const NS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('width', '34');
    svg.setAttribute('height', '34');
    svg.setAttribute('viewBox', '0 0 34 34');
    this.svg = svg;
    const mk = (cls) => {
      const c = document.createElementNS(NS, 'circle');
      c.setAttribute('cx', '17'); c.setAttribute('cy', '17'); c.setAttribute('r', '15');
      c.setAttribute('class', cls);
      c.setAttribute('transform', 'rotate(-90 17 17)');
      svg.appendChild(c);
      return c;
    };
    this.arcTrack = mk('trk');
    this.arcFill = mk('arc');
    this.circ = 2 * Math.PI * 15;
    this.arcFill.style.strokeDasharray = this.circ.toFixed(2);
    this.arcFill.style.strokeDashoffset = this.circ.toFixed(2);
    rl.appendChild(svg);
    const txt = el('div', 'txt', rl);
    this.elShells = el('div', 'shells n', txt);
    this.elRlCap = el('div', 'cap', txt, 'RELOADING');

    this._p = -1;
    this._reloading = false;
    this._lastMag = -1;
    this._lastRes = -1;
    this._lastGren = -1;
    this._lastId = '';

    this._onAmmo = () => this.refresh();
    this._onSwitch = () => this.refresh();
    this._onReloadStart = () => { this._reloading = true; setFlag(this.rl, 'on', true); };
    this._onReloadEnd = () => {
      this._reloading = false;
      setFlag(this.rl, 'on', false);
      this.refresh();
    };
    const ev = ctx.events;
    if (ev) {
      ev.on('weapon:ammo', this._onAmmo);
      ev.on('weapon:switch', this._onSwitch);
      ev.on('weapon:reload:start', this._onReloadStart);
      ev.on('weapon:reload:end', this._onReloadEnd);
      ev.on('grenade:cook', this._onAmmo);
      ev.on('grenade:thrown', this._onAmmo);
      ev.on('player:respawn', this._onAmmo);
    }
  }

  layout(w, h, s) {
    const px = Math.round(34 * s);
    this.svg.setAttribute('width', String(px));
    this.svg.setAttribute('height', String(px));
  }

  /** Event-driven full refresh. Cheap, and never called per frame. */
  refresh() {
    const wp = this.ctx.weapons;
    const def = wp && (wp.def || (wp.current && wp.current.def));
    if (!def) return;
    const melee = !!def.melee;
    const mag = melee ? 0 : (wp.ammo || 0);
    const res = melee ? 0 : (wp.reserve || 0);
    const size = def.magSize || 0;
    const gren = wp.grenadeCount || (wp.grenades && wp.grenades.count) || 0;

    if (def.id !== this._lastId) {
      this._lastId = def.id;
      setText(this.elName, def.displayName || def.name || '');
      setText(this.elMode, MODE[def.fireMode] !== undefined ? MODE[def.fireMode] : String(def.fireMode || '').toUpperCase());
      setText(this.elCal, (def.hud && def.hud.ammoType) || '');
    }
    if (mag !== this._lastMag || res !== this._lastRes) {
      this._lastMag = mag; this._lastRes = res;
      setText(this.elMag, melee ? '—' : String(mag));
      setText(this.elRes, melee ? '' : String(res));
      const frac = size > 0 ? mag / size : 1;
      setFlag(this.node, 'dry', !melee && mag <= 0);
      setFlag(this.node, 'low', !melee && mag > 0 && frac <= 0.3);
    }
    if (gren !== this._lastGren) {
      this._lastGren = gren;
      setText(this.elGren, 'FRAG ' + gren);
      setFlag(this.elGren, 'zero', gren <= 0);
    }
  }

  /** Per frame, but only while a reload is actually running. */
  update() {
    if (!this._reloading) return;
    const wp = this.ctx.weapons;
    const vm = wp && wp.viewmodel;
    if (!vm) return;
    let p = 0;
    if (vm.actionLen > 0) p = clamp01((vm.actionT || 0) / vm.actionLen);
    const q = Math.round(p * 48);
    if (q !== this._p) {
      this._p = q;
      this.arcFill.style.strokeDashoffset = (this.circ * (1 - q / 48)).toFixed(2);
    }
    const def = wp.def;
    if (def && def.tubeFed) {
      const n = wp.shellsLoaded || 0;
      setText(this.elShells, '+' + n);
      setText(this.elRlCap, 'LOADING');
    } else {
      setText(this.elShells, '');
      setText(this.elRlCap, wp.reloadKind === 'empty' ? 'RELOAD · EMPTY' : 'RELOADING');
    }
  }

  dispose() {
    const ev = this.ctx.events;
    if (ev) {
      ev.off('weapon:ammo', this._onAmmo);
      ev.off('weapon:switch', this._onSwitch);
      ev.off('weapon:reload:start', this._onReloadStart);
      ev.off('weapon:reload:end', this._onReloadEnd);
      ev.off('grenade:cook', this._onAmmo);
      ev.off('grenade:thrown', this._onAmmo);
      ev.off('player:respawn', this._onAmmo);
    }
    if (this.node.parentNode) this.node.parentNode.removeChild(this.node);
    if (this.rl.parentNode) this.rl.parentNode.removeChild(this.rl);
  }
}

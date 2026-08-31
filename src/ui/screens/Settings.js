/**
 * Settings — sensitivity, FOV, volumes, quality, invert-Y, crosshair, HUD scale.
 *
 * Persisted to localStorage and applied LIVE: every control writes straight
 * through to the owning system on input, so there is no "apply" button and no
 * chance of the menu and the game disagreeing.
 *
 * FOV is applied by writing `TUNING.cam` (CameraRig holds a live reference to
 * that object and re-reads it every frame), which is the only correct hook —
 * writing `camera.fov` directly would be overwritten on the next frame.
 */

import { Screen } from './Screen.js';
import { el, setText, clamp } from '../widgets/util.js';

const KEY = 'blackout.settings.v1';

export const DEFAULTS = {
  sens: 1.0,
  invertY: false,
  fov: 75,
  volMaster: 0.85,
  volWeapons: 1.0,
  volWorld: 0.9,
  volVoice: 1.0,
  quality: null,          // null = whatever the URL / boot chose
  crosshair: true,
  hudScale: 1.0,
};

export function loadSettings() {
  const s = Object.assign({}, DEFAULTS);
  try {
    const raw = localStorage.getItem(KEY);
    if (raw) {
      const j = JSON.parse(raw);
      for (const k in DEFAULTS) if (j[k] !== undefined && j[k] !== null) s[k] = j[k];
    }
  } catch (e) { /* private mode / disabled storage: defaults are fine */ }
  return s;
}

export function saveSettings(s) {
  try { localStorage.setItem(KEY, JSON.stringify(s)); } catch (e) { /* ignore */ }
}

function setBus(ctx, bus, v) {
  const a = ctx.audio;
  if (!a) return;
  try {
    if (typeof a.setVolume === 'function') { a.setVolume(bus, v); return; }
    if (typeof a.setBusVolume === 'function') { a.setBusVolume(bus, v); return; }
    if (typeof a.setMasterVolume === 'function' && bus === 'master') { a.setMasterVolume(v); return; }
    if (a.volumes && typeof a.volumes === 'object') a.volumes[bus] = v;
    else if (bus === 'master' && Number.isFinite(a.volume)) a.volume = v;
  } catch (e) { /* the audio agent's API may differ; never let this throw */ }
}

/** Push every value into the systems that own it. Safe with stub systems. */
export function applySettings(ctx, s, hud) {
  const input = ctx.input;
  if (input) {
    input.sensitivity = 0.0022 * clamp(s.sens, 0.15, 4);
    input.invertY = !!s.invertY;
  }
  const T = ctx.player && ctx.player.TUNING;
  if (T && T.cam) {
    const fov = clamp(s.fov, 65, 110);
    T.cam.FOV = fov;
    T.cam.FOV_ADS = clamp(fov - 20, 40, fov - 4);
  }
  setBus(ctx, 'master', clamp(s.volMaster, 0, 1));
  setBus(ctx, 'weapons', clamp(s.volWeapons, 0, 1));
  setBus(ctx, 'world', clamp(s.volWorld, 0, 1));
  setBus(ctx, 'voice', clamp(s.volVoice, 0, 1));
  if (s.quality && ctx.renderer && typeof ctx.renderer.setQuality === 'function') {
    try { ctx.renderer.setQuality(s.quality); } catch (e) { /* ignore */ }
  }
  if (hud) {
    hud.setCrosshairEnabled(!!s.crosshair);
    hud.setScaleMultiplier(clamp(s.hudScale, 0.75, 1.5));
  }
}

const QUALITIES = ['low', 'medium', 'high', 'ultra'];

export class SettingsScreen extends Screen {
  /**
   * @param {object} ctx
   * @param {HTMLElement} parent
   * @param {object} hud
   * @param {() => void} onBack
   */
  constructor(ctx, parent, hud, onBack) {
    super(ctx, parent, 'bo-set', 'blur');
    this.hud = hud;
    this.onBack = onBack;
    this.s = hud.settings;
    this._corners(22);

    el('div', 'bo-stamp', this.node, 'CONFIG &#183; <em>OPERATOR</em>');
    const p = el('div', 'panel', this.node);
    el('div', 'bo-h1', p, 'System');
    const h = el('div', 'bo-h2', p, 'Settings');
    h.style.fontSize = 'calc(38px * var(--s))';
    el('div', 'bo-rule', p).style.margin = 'calc(18px * var(--s)) 0 calc(2px * var(--s))';

    el('div', 'grp', p, 'Controls');
    this._slider(p, 'Sensitivity', 'sens', 0.15, 3, 0.01, (v) => v.toFixed(2) + '×');
    this._slider(p, 'Field of view', 'fov', 65, 110, 1, (v) => Math.round(v) + '°');
    this._toggle(p, 'Invert look', 'invertY');

    el('div', 'grp', p, 'Audio');
    this._slider(p, 'Master', 'volMaster', 0, 1, 0.01, (v) => Math.round(v * 100) + '%');
    this._slider(p, 'Weapons', 'volWeapons', 0, 1, 0.01, (v) => Math.round(v * 100) + '%');
    this._slider(p, 'World', 'volWorld', 0, 1, 0.01, (v) => Math.round(v * 100) + '%');
    this._slider(p, 'Radio', 'volVoice', 0, 1, 0.01, (v) => Math.round(v * 100) + '%');

    el('div', 'grp', p, 'Video');
    this._segment(p, 'Quality', 'quality', QUALITIES);

    el('div', 'grp', p, 'Interface');
    this._toggle(p, 'Crosshair', 'crosshair');
    this._slider(p, 'HUD scale', 'hudScale', 0.8, 1.4, 0.05, (v) => v.toFixed(2) + '×');

    const foot = el('div', 'foot', p);
    const back = el('button', 'bo-btn', foot, 'Back');
    back.onclick = () => this.onBack && this.onBack();
    const reset = el('button', 'bo-btn dim', foot, 'Restore defaults');
    reset.onclick = () => this.reset();
  }

  _row(parent, label) {
    const r = el('div', 'row', parent);
    el('label', null, r, label);
    return el('div', 'ctl', r);
  }

  _slider(parent, label, key, min, max, step, fmt) {
    const ctl = this._row(parent, label);
    const num = el('div', 'num', ctl);
    const inp = el('input', null, ctl);
    inp.type = 'range';
    inp.min = String(min); inp.max = String(max); inp.step = String(step);
    inp.value = String(this.s[key]);
    setText(num, fmt(Number(this.s[key])));
    const on = () => {
      const v = Number(inp.value);
      this.s[key] = v;
      setText(num, fmt(v));
      this._commit();
    };
    inp.oninput = on;
    ctl.insertBefore(inp, num);
    (this._fields || (this._fields = [])).push(() => {
      inp.value = String(this.s[key]);
      setText(num, fmt(Number(this.s[key])));
    });
  }

  _toggle(parent, label, key) {
    const ctl = this._row(parent, label);
    const b = el('button', 'bo-tgl', ctl);
    const sync = () => b.classList.toggle('on', !!this.s[key]);
    sync();
    b.onclick = () => { this.s[key] = !this.s[key]; sync(); this._commit(); };
    (this._fields || (this._fields = [])).push(sync);
  }

  _segment(parent, label, key, values) {
    const ctl = this._row(parent, label);
    const seg = el('div', 'bo-seg', ctl);
    const btns = [];
    const cur = () => this.s[key] || this.ctx.quality || 'high';
    const sync = () => {
      for (let i = 0; i < btns.length; i++) btns[i].classList.toggle('sel', values[i] === cur());
    };
    for (const v of values) {
      const b = el('button', null, seg, v.toUpperCase());
      b.onclick = () => { this.s[key] = v; sync(); this._commit(); };
      btns.push(b);
    }
    sync();
    (this._fields || (this._fields = [])).push(sync);
  }

  _commit() {
    saveSettings(this.s);
    applySettings(this.ctx, this.s, this.hud);
  }

  reset() {
    Object.assign(this.s, DEFAULTS);
    this.s.quality = this.ctx.quality || 'high';
    if (this._fields) for (const f of this._fields) f();
    this._commit();
  }
}

export default SettingsScreen;

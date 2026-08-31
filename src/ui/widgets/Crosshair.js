/**
 * Dynamic, weapon-aware crosshair.
 *
 * The tick offset is NOT a guess: it is the weapon system's actual current cone
 * half-angle (`Ballistics.spreadFor`, fed the same state object the shots use)
 * projected through the live camera FOV into screen pixels. So the four ticks
 * bound the cone the bullets will really go into — they open when you move,
 * jump, slide or spray, and they close when you crouch or stop.
 *
 *   px = (viewportHeight / 2) * tan(halfAngle) / tan(vFov / 2)
 *
 * Everything animates on `transform`/`opacity` only, on whole pixels, with a
 * 1px border-free stroke, so the strokes stay crisp at any DPI.
 */

import { MASK } from '../../world/Physics.js';
import { el, setFlag, setXform, setAlpha, ipx, clamp, clamp01 } from './util.js';

const DEG2RAD = Math.PI / 180;

export class Crosshair {
  constructor(ctx, root) {
    this.ctx = ctx;
    this.enabled = true;

    this.node = el('div', 'bo-x', root);
    this.tTop = el('i', null, this.node);
    this.tBot = el('i', null, this.node);
    this.tLeft = el('i', null, this.node);
    this.tRight = el('i', null, this.node);
    this.dot = el('u', 'dot', this.node);

    this.s = 1;
    this.len = 6;
    this.thick = 1;
    this.hitT = 0;
    this.foe = false;
    this._foeT = 0;
    this._wantDot = false;
    this._visible = true;
    this._lastGap = -1;

    // scratch — no allocation in update()
    this._eye = { x: 0, y: 0, z: 0 };
    this._fwd = { x: 0, y: 0, z: 0 };
  }

  /** Called by HUD on resize: integer-pixel origin, integer stroke sizes. */
  layout(w, h, s) {
    this.s = s;
    this.node.style.left = ipx(w * 0.5) + 'px';
    this.node.style.top = ipx(h * 0.5) + 'px';
    this.len = Math.max(4, ipx(6 * s));
    this.thick = Math.max(1, ipx(s * 0.8));
    const L = this.len + 'px';
    const T = this.thick + 'px';
    this.tTop.style.width = T; this.tTop.style.height = L;
    this.tBot.style.width = T; this.tBot.style.height = L;
    this.tLeft.style.width = L; this.tLeft.style.height = T;
    this.tRight.style.width = L; this.tRight.style.height = T;
    this.dot.style.width = T; this.dot.style.height = T;
    this._lastGap = -1;
  }

  setEnabled(on) {
    this.enabled = !!on;
  }

  onHit(p) {
    this.hitT = p && p.isKill ? 0.16 : 0.11;
  }

  /** Current cone half-angle in radians, straight from the weapon system. */
  _spread() {
    const wp = this.ctx.weapons;
    const def = wp && (wp.def || (wp.current && wp.current.def));
    if (!def) return 0.02;
    const b = wp.ballistics;
    const st = wp._state;
    if (b && typeof b.spreadFor === 'function' && st) {
      const a = b.spreadFor(def, st);
      if (Number.isFinite(a)) return a;
    }
    // Fallback: the definition's own numbers, so the ticks are still honest if
    // the ballistics module is a stub.
    const s = def.spread || {};
    const ads = clamp01(wp.adsFactor || 0);
    let a = (s.base === undefined ? 0.016 : s.base) * (1 + ((s.ads || 0.16) - 1) * ads);
    a += (s.move || 0.03) * clamp01(this.ctx.player && this.ctx.player.speed01);
    return a;
  }

  /** 10 Hz enemy probe down the aim ray — cheap, and it drives the amber shift. */
  _probeFoe(dt) {
    this._foeT -= dt;
    if (this._foeT > 0) return;
    this._foeT = 0.1;
    const ctx = this.ctx;
    const ph = ctx.physics;
    const pl = ctx.player;
    if (!ph || !pl || !ph.raycast || !pl.getEyePosition) { this.foe = false; return; }
    // Vector3-shaped plain objects are enough for raycast(); it only reads x/y/z.
    const o = this._eye;
    const d = this._fwd;
    const p = pl.position;
    if (!p) { this.foe = false; return; }
    o.x = p.x; o.y = p.y + (pl.eyeHeight || 1.65); o.z = p.z;
    const cp = Math.cos(pl.pitch || 0);
    d.x = -Math.sin(pl.yaw || 0) * cp;
    d.y = Math.sin(pl.pitch || 0);
    d.z = -Math.cos(pl.yaw || 0) * cp;
    let hit = null;
    try {
      hit = ph.raycast(o, d, 120, MASK.ACTOR | MASK.WORLD, pl);
    } catch (e) { hit = null; }
    const a = hit && hit.actor;
    this.foe = !!(a && a !== pl && a.alive !== false);
  }

  update(dt) {
    const ctx = this.ctx;
    const wp = ctx.weapons;
    const def = wp && (wp.def || (wp.current && wp.current.def));
    const hudDef = (def && def.hud) || null;

    // ---- visibility ------------------------------------------------------
    const dead = !!(ctx.player && ctx.player.state === 'dead');
    const noCross = !!(hudDef && hudDef.crosshair === 'none');
    let vis = this.enabled && !dead && !noCross;
    if (vis && this.hitT <= 0 && wp) {
      // The optic's own reticle takes over as the weapon reaches the eye.
      const ads = clamp01(wp.adsFactor || 0);
      if (ads > 0.02) vis = ads < 0.58;
    }
    if (setFlag(this.node, 'bo-gone', !vis)) { /* display toggled */ }
    if (!vis) return;

    if (this.hitT > 0) this.hitT -= dt;
    this._probeFoe(dt);

    // ---- spread -> pixels ------------------------------------------------
    const cam = ctx.camera;
    const fov = (cam && cam.fov ? cam.fov : 75) * DEG2RAD;
    const h = window.innerHeight || 1080;
    const half = this._spread();
    const kPerRad = (h * 0.5) / Math.tan(fov * 0.5);
    let gap = Math.tan(half) * kPerRad;
    gap = clamp(gap, 3 * this.s, h * 0.30);
    if (this.hitT > 0) gap += 3 * this.s * (this.hitT / 0.11);
    const g = ipx(gap);

    if (g !== this._lastGap) {
      this._lastGap = g;
      const L = this.len;
      setXform(this.tTop, 'translate3d(0px,' + (-g - L) + 'px,0)');
      setXform(this.tBot, 'translate3d(0px,' + g + 'px,0)');
      setXform(this.tLeft, 'translate3d(' + (-g - L) + 'px,0px,0)');
      setXform(this.tRight, 'translate3d(' + g + 'px,0px,0)');
    }

    // ---- centre dot, only where it earns its place -----------------------
    const wantDot = !!(hudDef && (hudDef.crosshair === 'dot' || hudDef.crosshair === 'cross_shotgun'));
    if (wantDot !== this._wantDot) {
      this._wantDot = wantDot;
      this.dot.style.display = wantDot ? '' : 'none';
    }

    // ---- colour / brightness ---------------------------------------------
    setFlag(this.node, 'hit', this.hitT > 0);
    setFlag(this.node, 'foe', this.foe && this.hitT <= 0);
    setAlpha(this.node, this.hitT > 0 ? 1 : this.foe ? 0.92 : 0.78);
  }

  dispose() {
    if (this.node && this.node.parentNode) this.node.parentNode.removeChild(this.node);
  }
}

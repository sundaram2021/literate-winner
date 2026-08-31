/**
 * Minimap — top left, rotates with the player.
 *
 * The wall silhouette is rasterised EXACTLY ONCE at boot, from
 * `ctx.level.colliders`, into an offscreen canvas sized to the level's own
 * footprint. After that the canvas is never touched again: the map pans and
 * rotates purely as a CSS transform, so a frame costs two `transform` writes
 * (the rotation layer and the pan) plus a 15 Hz pass over the enemy blips.
 *
 * Layering, outside-in:
 *   .bo-mm      clipped frame
 *     .rot      zero-size element at the frame centre, rotate(yaw)
 *       canvas  translated so the player's world point sits on the rot origin
 *       .np     north pip (rotates with the map, which is the point of it)
 *       .blip   contacts, positioned in unrotated map space
 *     .me       player arrow + view cone, never rotated (always points up)
 *
 * Collider filtering matters: the ground plane and the backdrop shells are
 * colliders too, and drawing them would fill the map with a solid block. Only
 * things that are wall-like (tall enough to block, small enough to be a
 * structure rather than terrain) are drawn.
 */

import { el, setXform, setAlpha, setText, ipx } from './util.js';

const RAD2DEG = 180 / Math.PI;
const BLIPS = 18;
const VIEW_METRES = 40;        // across the whole minimap
const MAX_CANVAS = 1600;

export class Minimap {
  constructor(ctx, root) {
    this.ctx = ctx;
    this.node = el('div', 'bo-mm', root);
    this.rot = el('div', 'rot', this.node);
    this.canvas = null;
    this.np = el('u', 'np', this.rot);
    this.blips = [];
    for (let i = 0; i < BLIPS; i++) this.blips.push({ node: el('div', 'blip', this.rot), on: false });
    this.me = el('div', 'me', this.node);
    el('div', 'cone', this.me);
    el('div', 'arw', this.me);
    this.cap = el('div', 'bo-mm-cap', root);

    // Rasterise at roughly the pixels-per-metre a 4K display asks for, so the
    // silhouette is never upscaled (blurry) — only ever downscaled.
    this.ppm = 5.6;            // canvas pixels per metre
    this.scale = 1;            // display scale applied to the canvas
    this.minX = 0;
    this.minZ = 0;
    this.size = 138;
    this._t = 0;
    this._fire = new Map();    // actor -> seconds of "recently fired" left
    this._built = false;

    this._onAiFire = (p) => {
      if (p && p.actor) this._fire.set(p.actor, 1.4);
    };
    if (ctx.events) ctx.events.on('ai:fire', this._onAiFire);
  }

  /** Rasterise the static wall silhouette. Called once, after the level exists. */
  build() {
    if (this._built) return;
    const level = this.ctx.level;
    const cols = level && level.colliders;
    if (!cols || !cols.length) return;
    this._built = true;

    // ---- footprint: the colliders we will actually draw ------------------
    const keep = [];
    let minX = Infinity, minZ = Infinity, maxX = -Infinity, maxZ = -Infinity;
    for (let i = 0; i < cols.length; i++) {
      const c = this._read(cols[i]);
      if (!c) continue;
      if (c.hy * 2 < 0.65) continue;                        // floors, kerbs, ramps
      const area = c.hx * c.hz * 4;
      if (area > 900) continue;                             // ground / backdrop shells
      if (c.cy - c.hy > 14) continue;                       // roof clutter far overhead
      keep.push(c);
      const ex = Math.abs(c.co) * c.hx + Math.abs(c.si) * c.hz;
      const ez = Math.abs(c.si) * c.hx + Math.abs(c.co) * c.hz;
      if (c.cx - ex < minX) minX = c.cx - ex;
      if (c.cx + ex > maxX) maxX = c.cx + ex;
      if (c.cz - ez < minZ) minZ = c.cz - ez;
      if (c.cz + ez > maxZ) maxZ = c.cz + ez;
    }
    if (!keep.length || !isFinite(minX)) return;

    const pad = 6;
    minX -= pad; minZ -= pad; maxX += pad; maxZ += pad;
    const wm = maxX - minX;
    const hm = maxZ - minZ;
    let ppm = this.ppm;
    const biggest = Math.max(wm, hm) * ppm;
    if (biggest > MAX_CANVAS) ppm *= MAX_CANVAS / biggest;
    this.ppm = ppm;
    this.minX = minX;
    this.minZ = minZ;

    const cv = document.createElement('canvas');
    cv.width = Math.max(2, Math.ceil(wm * ppm));
    cv.height = Math.max(2, Math.ceil(hm * ppm));
    const g = cv.getContext('2d');
    if (!g) return;
    g.clearRect(0, 0, cv.width, cv.height);
    g.lineWidth = 1;
    g.fillStyle = 'rgba(232,228,220,0.13)';
    g.strokeStyle = 'rgba(232,228,220,0.46)';
    for (let i = 0; i < keep.length; i++) {
      const c = keep[i];
      const x = (c.cx - minX) * ppm;
      const y = (c.cz - minZ) * ppm;
      const w = c.hx * 2 * ppm;
      const h = c.hz * 2 * ppm;
      if (c.rot) {
        g.save();
        g.translate(x, y);
        // world yaw about +Y maps to a negative rotation in (x -> canvasX, z -> canvasY)
        g.rotate(-c.yaw);
        g.beginPath();
        g.rect(-w * 0.5, -h * 0.5, w, h);
        g.fill();
        g.stroke();
        g.restore();
      } else {
        g.beginPath();
        g.rect(x - w * 0.5, y - h * 0.5, w, h);
        g.fill();
        g.stroke();
      }
    }
    cv.style.transformOrigin = '0 0';
    this.rot.insertBefore(cv, this.rot.firstChild);
    this.canvas = cv;

    setText(this.cap, (level.name || 'AO') + ' · ' + Math.round(VIEW_METRES) + 'M');
    this.layout(window.innerWidth, window.innerHeight, this._s || 1);
  }

  _read(col) {
    if (!col) return null;
    const min = col.min, max = col.max;
    const half = col.half || col.halfExtents || col.extents;
    let cx, cy, cz, hx, hy, hz;
    if (min && max && typeof min.x === 'number') {
      hx = (max.x - min.x) * 0.5; hy = (max.y - min.y) * 0.5; hz = (max.z - min.z) * 0.5;
      if (col.center && typeof col.center.x === 'number') { cx = col.center.x; cy = col.center.y; cz = col.center.z; }
      else { cx = (min.x + max.x) * 0.5; cy = (min.y + max.y) * 0.5; cz = (min.z + max.z) * 0.5; }
    } else if (col.center && half && typeof half.x === 'number') {
      cx = col.center.x; cy = col.center.y; cz = col.center.z;
      hx = half.x; hy = half.y; hz = half.z;
    } else return null;
    if (!isFinite(cx) || !isFinite(hx)) return null;
    const yaw = (typeof col.yaw === 'number' && isFinite(col.yaw)) ? col.yaw : 0;
    const rot = Math.abs(yaw) > 1e-5;
    return {
      cx, cy, cz, hx: Math.abs(hx), hy: Math.abs(hy), hz: Math.abs(hz),
      yaw, rot, co: rot ? Math.cos(yaw) : 1, si: rot ? Math.sin(yaw) : 0,
    };
  }

  layout(w, h, s) {
    this._s = s;
    this.size = Math.round(138 * s);
    // Display metres-per-pixel is fixed, so the map zoom is identical at 4K.
    const ppmDisp = this.size / VIEW_METRES;
    this.scale = ppmDisp / this.ppm;
    this.ppmDisp = ppmDisp;
    this.npR = Math.round(this.size * 0.40);
    this.np.style.transform = 'translate3d(0px,' + (-this.npR) + 'px,0)';
    this._lastPan = '';
  }

  update(dt) {
    if (!this._built) this.build();
    const pl = this.ctx.player;
    if (!pl || !pl.position) return;
    const yaw = pl.yaw || 0;

    // ---- per frame: two transforms ---------------------------------------
    setXform(this.rot, 'rotate(' + (yaw * RAD2DEG).toFixed(2) + 'deg)');
    if (this.canvas) {
      const px = (pl.position.x - this.minX) * this.ppm;
      const pz = (pl.position.z - this.minZ) * this.ppm;
      setXform(this.canvas,
        'scale(' + this.scale.toFixed(4) + ') translate3d('
        + (-px).toFixed(1) + 'px,' + (-pz).toFixed(1) + 'px,0)');
    }

    // ---- 15 Hz: contacts --------------------------------------------------
    this._t -= dt;
    if (this._t > 0) return;
    this._t = 1 / 15;

    for (const [k, v] of this._fire) {
      const nv = v - 1 / 15;
      if (nv <= 0) this._fire.delete(k); else this._fire.set(k, nv);
    }

    const list = (this.ctx.ai && this.ctx.ai.actors) || null;
    const ppmD = this.ppmDisp || 3.4;
    const range = VIEW_METRES * 0.5 + 4;
    let n = 0;
    if (list) {
      for (let i = 0; i < list.length && n < BLIPS; i++) {
        const a = list[i];
        if (!a || a.alive === false || !a.position) continue;
        const dx = a.position.x - pl.position.x;
        const dz = a.position.z - pl.position.z;
        if (Math.abs(dx) > range || Math.abs(dz) > range) continue;
        const firing = this._fire.has(a);
        const engaged = !!(a.brain && a.brain.band >= 3);
        if (!firing && !engaged) continue;                  // undetected men stay dark
        const b = this.blips[n++];
        setXform(b.node, 'translate3d(' + Math.round(dx * ppmD) + 'px,' + Math.round(dz * ppmD) + 'px,0)');
        setAlpha(b.node, firing ? 1 : 0.5);
        if (b.fire !== firing) { b.fire = firing; b.node.classList.toggle('fire', firing); }
      }
    }
    for (let i = n; i < BLIPS; i++) setAlpha(this.blips[i].node, 0);
  }

  dispose() {
    if (this.ctx.events) this.ctx.events.off('ai:fire', this._onAiFire);
    this._fire.clear();
    if (this.node.parentNode) this.node.parentNode.removeChild(this.node);
    if (this.cap.parentNode) this.cap.parentNode.removeChild(this.cap);
  }
}

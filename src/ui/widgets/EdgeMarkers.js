/**
 * Shared screen-edge chevron pool, used by the directional damage indicator and
 * the grenade indicator.
 *
 * THE MATHS (the bit that is easy to get wrong)
 * ---------------------------------------------
 * A marker stores the WORLD-space horizontal direction from the player toward
 * the source, and is re-projected into camera space every frame — so when you
 * turn toward an incoming shot, the arc slides to centre instead of staying
 * frozen where it was born. Projection is a 2D basis change, not a 3D unproject:
 *
 *   forward f = (-sin(yaw), -cos(yaw))        // Player.getForward, y dropped
 *   right   r = ( cos(yaw), -sin(yaw))        // +X rotated by yaw about Y
 *   ahead   = d . f          right = d . r
 *   theta   = atan2(right, ahead)             // 0 = dead ahead, +pi/2 = to your right
 *
 * The wrapper is a zero-size element at the exact screen centre rotated by
 * theta; the chevron inside is pre-translated out to the edge radius once per
 * resize. So each active marker costs exactly one `transform` and one `opacity`
 * write per frame, and nothing is ever measured or laid out.
 */

import { el, setXform, setAlpha, ipx } from './util.js';

const RAD2DEG = 180 / Math.PI;

export class EdgeMarkers {
  /**
   * @param {HTMLElement} root  HUD root
   * @param {string} cls        wrapper class ('bo-dmg' | 'bo-nade')
   * @param {number} count      pool size
   * @param {number} life       seconds to fade over
   */
  constructor(root, cls, count, life) {
    this.node = el('div', cls, root);
    this.life = life;
    this.items = [];
    for (let i = 0; i < count; i++) {
      const b = el('b', null, this.node);
      el('i', null, b);
      this.items.push({
        node: b, arms: b.children, active: false,
        dx: 0, dz: 0, t: 0, life, weight: 1,
      });
    }
    this.radius = 180;
    this._s = 1;
  }

  layout(w, h, s) {
    this._s = s;
    this.node.style.left = ipx(w * 0.5) + 'px';
    this.node.style.top = ipx(h * 0.5) + 'px';
    // Hug the shorter axis so the ring stays on-screen at 21:9 and at 4:3.
    this.radius = ipx(Math.min(w, h) * 0.42);
    // The marker is a full circle whose top border is coloured and then clipped
    // to a ~40 degree segment at 12 o'clock: a genuine ARC, which is what reads
    // as a direction indicator. Two straight strokes meeting at a point look
    // like a hook once the wrapper rotates 45 degrees.
    const R = this.radius;
    const t = Math.max(2, ipx(2 * s));
    for (const it of this.items) {
      const a = it.arms[0];
      if (!a) continue;
      a.style.width = (R * 2) + 'px';
      a.style.height = (R * 2) + 'px';
      a.style.margin = (-R) + 'px 0 0 ' + (-R) + 'px';
      a.style.borderWidth = t + 'px';
    }
  }

  /**
   * Add / refresh a marker.
   * @param {number} dx world X component of (source - player)
   * @param {number} dz world Z component
   * @param {number} yaw current player yaw, for the merge test
   * @param {number} [life] override lifetime
   * @param {number} [weight] 0..1 intensity
   */
  add(dx, dz, yaw, life, weight) {
    const l = Math.hypot(dx, dz);
    if (!(l > 1e-5)) return;
    dx /= l; dz /= l;
    const lf = life || this.life;
    const w = weight === undefined ? 1 : weight;

    // Merge near-coincident sources — three rounds from one rifle is one arc.
    let slot = null;
    let oldest = null;
    for (const it of this.items) {
      if (it.active && (it.dx * dx + it.dz * dz) > 0.94) { slot = it; break; }
      if (!it.active && !slot) slot = it;
      if (!oldest || it.t < oldest.t) oldest = it;
    }
    if (!slot) slot = oldest;
    const wasActive = slot.active;
    slot.active = true;
    slot.dx = dx; slot.dz = dz;
    slot.t = lf;
    slot.life = lf;
    // A second hit from the same bearing reinforces rather than resets.
    slot.weight = wasActive ? Math.min(1, slot.weight * 0.6 + w) : w;
    void yaw;
  }

  clear() {
    for (const it of this.items) {
      if (!it.active) continue;
      it.active = false;
      it.t = 0;
      setAlpha(it.node, 0);
    }
  }

  /** @returns {number} how many markers are still live */
  update(dt, yaw) {
    let live = 0;
    const fx = -Math.sin(yaw), fz = -Math.cos(yaw);
    const rx = Math.cos(yaw), rz = -Math.sin(yaw);
    for (const it of this.items) {
      if (!it.active) continue;
      it.t -= dt;
      if (it.t <= 0) {
        it.active = false;
        setAlpha(it.node, 0);
        continue;
      }
      live++;
      const ahead = it.dx * fx + it.dz * fz;
      const right = it.dx * rx + it.dz * rz;
      const theta = Math.atan2(right, ahead) * RAD2DEG;
      const k = it.t / it.life;
      // A short outward punch on birth, then a straight fade.
      const punch = k > 0.88 ? 1 + (k - 0.88) * 1.4 : 1;
      setXform(it.node, 'rotate(' + theta.toFixed(1) + 'deg) scale(' + punch.toFixed(3) + ')');
      setAlpha(it.node, Math.min(1, k * 1.5) * (0.5 + 0.5 * it.weight));
    }
    return live;
  }

  dispose() {
    if (this.node.parentNode) this.node.parentNode.removeChild(this.node);
  }
}

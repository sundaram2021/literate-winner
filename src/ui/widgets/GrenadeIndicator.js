/**
 * Grenade indicator — a screen-edge chevron pointing at any live grenade inside
 * the danger radius, pulsing harder the closer it is.
 *
 * Reads the grenade system's live list directly (`ctx.weapons.grenades.live`)
 * rather than tracking `grenade:thrown` events, because a grenade BOUNCES: the
 * throw position is not where it is going to go off, and the whole value of this
 * widget is telling the player where the thing is NOW.
 */

import { EdgeMarkers } from './EdgeMarkers.js';
import { setFlag, clamp01 } from './util.js';

const DANGER = 13;   // metres — a little beyond the 6.2 m blast so you can move

export class GrenadeIndicator {
  constructor(ctx, root) {
    this.ctx = ctx;
    this.markers = new EdgeMarkers(root, 'bo-nade', 3, 0.35);
    this._t = 0;
    this.live = 0;
  }

  layout(w, h, s) { this.markers.layout(w, h, s); }

  update(dt) {
    const ctx = this.ctx;
    const pl = ctx.player;
    const gs = ctx.weapons && ctx.weapons.grenades;
    const list = gs && gs.live;

    // 12 Hz scan; the markers themselves are refreshed with a short life so they
    // vanish the instant the grenade detonates or leaves the danger radius.
    this._t -= dt;
    if (this._t <= 0 && list && list.length && pl && pl.position) {
      this._t = 1 / 12;
      const px = pl.position.x, pz = pl.position.z;
      for (let i = 0; i < list.length; i++) {
        const rec = list[i];
        const b = rec && rec.body;
        const p = b && b.position;
        if (!p || rec.exploded) continue;
        const dx = p.x - px, dz = p.z - pz;
        const d = Math.hypot(dx, dz);
        if (d > DANGER) continue;
        this.markers.add(dx, dz, pl.yaw || 0, 0.35, 0.35 + 0.65 * clamp01(1 - d / DANGER));
      }
    }
    this.live = this.markers.update(dt, (pl && pl.yaw) || 0);
    setFlag(this.markers.node, 'bo-gone', this.live === 0);
  }

  dispose() { this.markers.dispose(); }
}

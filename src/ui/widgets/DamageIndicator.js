/**
 * Directional damage indicator.
 *
 * `player:damaged` carries `fromDir`: a unit vector pointing FROM the player
 * TOWARD the source (see PlayerHealth). That is exactly the world direction the
 * chevron must point at, so it is handed straight to the EdgeMarkers pool, which
 * re-projects it against the live camera yaw every frame — turn toward the
 * shooter and the arc walks to the centre of the screen. Fades over ~1.2 s.
 *
 * Explosions get a slightly longer, heavier marker because the player needs to
 * know which way to run, not just which way to look.
 */

import { EdgeMarkers } from './EdgeMarkers.js';
import { clamp01 } from './util.js';

export class DamageIndicator {
  constructor(ctx, root) {
    this.ctx = ctx;
    this.markers = new EdgeMarkers(root, 'bo-dmg', 5, 1.2);
    this.live = 0;

    this._onDamaged = (p) => {
      if (!p || !p.fromDir) return;
      const w = clamp01((p.damage || 10) / 40);
      this.markers.add(p.fromDir.x, p.fromDir.z, this._yaw(), 1.2, 0.45 + 0.55 * w);
    };
    this._onExplosion = (p) => {
      const pl = ctx.player;
      if (!p || !p.position || !pl || !pl.position) return;
      const dx = p.position.x - pl.position.x;
      const dz = p.position.z - pl.position.z;
      const d = Math.hypot(dx, dz);
      if (d > (p.radius || 6) * 2.2) return;
      this.markers.add(dx, dz, this._yaw(), 1.6, 1);
    };
    this._onRespawn = () => this.markers.clear();

    const ev = ctx.events;
    if (ev) {
      ev.on('player:damaged', this._onDamaged);
      ev.on('explosion', this._onExplosion);
      ev.on('player:respawn', this._onRespawn);
    }
  }

  _yaw() { return (this.ctx.player && this.ctx.player.yaw) || 0; }

  layout(w, h, s) { this.markers.layout(w, h, s); }

  update(dt) {
    this.live = this.markers.update(dt, this._yaw());
  }

  dispose() {
    const ev = this.ctx.events;
    if (ev) {
      ev.off('player:damaged', this._onDamaged);
      ev.off('explosion', this._onExplosion);
      ev.off('player:respawn', this._onRespawn);
    }
    this.markers.dispose();
  }
}

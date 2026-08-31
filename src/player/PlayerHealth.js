/**
 * OPERATION BLACKOUT — player health, armour, regeneration, death.
 *
 * Health is simulated in `fixedUpdate` alongside movement; every presentation
 * hook (vignette, hit flash, desaturation, heartbeat, camera kick) is driven
 * from here and every one of them is guarded — the renderer and the audio
 * system are allowed to be stubs.
 *
 * `fromDir` convention: a unit vector pointing FROM the player TOWARD the
 * source of the damage. The HUD uses it for the directional indicator; the
 * camera kicks the opposite way.
 */

import * as THREE from 'three';
import { TUNING } from './Movement.js';
import { clamp, clamp01, lerp } from '../core/mathx.js';

const H = TUNING.health;

/* ------------------------------------------------------------------ scratch */
const _dir = new THREE.Vector3();

export class PlayerHealth {
  constructor(ctx, player) {
    this.ctx = ctx;
    this.player = player;

    this.max = H.MAX;
    this.health = H.MAX;
    this.armour = 0;
    this.armourMax = H.ARMOUR_MAX;
    this.alive = true;

    this.lastDamageTime = -999; // seconds on the engine clock
    this.lastDamageDir = new THREE.Vector3(0, 0, -1);
    this._noDamage = H.REGEN_DELAY + H.REGEN_RAMP; // start fully "rested"
    this._regenT = 0;
    this._heartbeatT = 0;
    this._time = 0;
    this._vignette = 0;
    this._deathTimer = 0;
  }

  init() {}

  get health01() {
    return clamp01(this.health / this.max);
  }

  get isLowHealth() {
    return this.alive && this.health01 < H.LOW_HEALTH_FRAC;
  }

  /* =================================================================== step */

  fixedUpdate(dt) {
    this._time += dt;

    if (!this.alive) {
      this._deathTimer += dt;
      return;
    }

    this._noDamage += dt;

    // ---- regeneration: hard delay, then a ramp-in so it never snaps ------
    if (this._noDamage >= H.REGEN_DELAY && this.health < this.max) {
      this._regenT += dt;
      const ramp = clamp01(this._regenT / H.REGEN_RAMP);
      this.health = Math.min(this.max, this.health + H.REGEN_RATE * ramp * ramp * dt);
      if (this.health >= this.max) {
        this.health = this.max;
        this.ctx.events?.emit('player:regen:full', { health: this.health });
      }
    } else if (this._noDamage < H.REGEN_DELAY) {
      this._regenT = 0;
    }

    // ---- presentation decay ---------------------------------------------
    const h01 = this.health01;
    const lowK = clamp01((H.LOW_HEALTH_FRAC - h01) / H.LOW_HEALTH_FRAC);
    // The renderer damps its own vignette toward whatever we push, so we push a
    // floor derived from health and let the impulses from applyDamage spike it.
    this._vignette = Math.max(this._vignette * (1 - 4 * dt), lowK * 0.5);
    const r = this.ctx.renderer;
    if (r) {
      r.setDamageVignette?.(this._vignette);
      r.setLowHealth?.(lowK);
    }

    // ---- heartbeat -------------------------------------------------------
    if (lowK > 0.02) {
      this._heartbeatT -= dt;
      if (this._heartbeatT <= 0) {
        this._heartbeatT = lerp(H.HEARTBEAT_MAX, H.HEARTBEAT_MIN, lowK);
        this._sfx('heartbeat', { volume: 0.35 + 0.65 * lowK, rate: 0.95 + 0.15 * lowK });
        this.ctx.events?.emit('player:heartbeat', { health: this.health, intensity: lowK });
      }
    } else {
      this._heartbeatT = 0;
    }
  }

  /* ================================================================ damage */

  /**
   * @param {number} amount raw incoming damage
   * @param {THREE.Vector3} [fromDir] unit vector from the player toward the source
   * @param {string} [cause] 'bullet' | 'explosion' | 'fall' | 'melee' | ...
   */
  applyDamage(amount, fromDir, cause = 'bullet') {
    if (!this.alive || !(amount > 0)) return 0;

    // ---- armour eats a fixed fraction until it is gone -------------------
    let dmg = amount;
    if (this.armour > 0) {
      const absorbed = Math.min(this.armour, dmg * H.ARMOUR_ABSORB);
      this.armour -= absorbed;
      dmg -= absorbed;
    }
    this.health = Math.max(0, this.health - dmg);

    this._noDamage = 0;
    this._regenT = 0;
    this.lastDamageTime = this._time;
    if (fromDir) {
      _dir.set(fromDir.x || 0, fromDir.y || 0, fromDir.z || 0);
      if (_dir.lengthSq() > 1e-8) _dir.normalize();
      else _dir.set(0, 0, -1);
    } else {
      // Unknown source: use the player's own facing so the HUD has something sane.
      const yaw = this.player.yaw;
      _dir.set(-Math.sin(yaw), 0, -Math.cos(yaw));
    }
    this.lastDamageDir.copy(_dir);

    // ---- presentation ----------------------------------------------------
    const sev = clamp01(dmg / 45);
    this._vignette = clamp01(Math.max(this._vignette, H.VIGNETTE_MIN + dmg * H.VIGNETTE_PER_DMG));
    const r = this.ctx.renderer;
    r?.setDamageVignette?.(this._vignette);
    r?.setHitFlash?.(0.1 + 0.14 * sev);
    this.player.rig?.addDamageKick?.(0.35 + 0.65 * sev, _dir);
    this._sfx(cause === 'fall' ? 'player_fall_hurt' : 'player_hurt', { volume: 0.5 + 0.5 * sev });

    this.ctx.events?.emit('player:damaged', {
      damage: dmg,
      raw: amount,
      fromDir: _dir.clone(), // cloned: HUD indicators keep it for ~1 s
      health: this.health,
      armour: this.armour,
      cause,
    });

    if (this.health <= 0) this.kill(cause);
    return dmg;
  }

  /** Fall damage. `speed` is the downward impact speed in m/s. */
  onLandImpact(speed) {
    if (!this.alive) return;
    if (!(speed > H.FALL_DAMAGE_SPEED)) return;
    const dmg = (speed - H.FALL_DAMAGE_SPEED) * H.FALL_DAMAGE_PER_MS;
    _dir.set(0, 1, 0);
    this.applyDamage(dmg, _dir, 'fall');
  }

  heal(amount) {
    if (!this.alive || !(amount > 0)) return;
    this.health = Math.min(this.max, this.health + amount);
  }

  addArmour(amount) {
    this.armour = clamp(this.armour + (amount || 0), 0, this.armourMax);
  }

  kill(cause = 'bullet') {
    if (!this.alive) return;
    this.alive = false;
    this.health = 0;
    this._deathTimer = 0;
    this.player.state = 'dead';

    // A shove so the corpse camera falls with a direction instead of collapsing
    // straight down. Movement damps this out over the tumble.
    const mv = this.player.movement;
    if (mv) {
      mv.velocity.x = mv.velocity.x * 0.4 - this.lastDamageDir.x * 1.6;
      mv.velocity.z = mv.velocity.z * 0.4 - this.lastDamageDir.z * 1.6;
      mv.velocity.y = 1.1;
      mv.sliding = false;
      mv.isMantling = false;
    }
    this.player.rig?.onDeath?.();
    this.ctx.renderer?.setDamageVignette?.(1);
    this._sfx('player_death', { volume: 0.9 });
    this.ctx.events?.emit('player:died', {});
  }

  /** Full reset — used by the director on respawn / restart. */
  reset() {
    this.health = this.max;
    this.armour = 0;
    this.alive = true;
    this._noDamage = H.REGEN_DELAY + H.REGEN_RAMP;
    this._regenT = 0;
    this._vignette = 0;
    this._heartbeatT = 0;
    this._deathTimer = 0;
    this.ctx.renderer?.setDamageVignette?.(0);
    this.ctx.renderer?.setLowHealth?.(0);
  }

  _sfx(name, opts) {
    const a = this.ctx.audio;
    if (!a || typeof a.play !== 'function') return;
    try {
      a.play(name, opts);
    } catch (e) {
      /* audio is allowed to not know this cue yet */
    }
  }
}

/**
 * OPERATION BLACKOUT — Player.
 *
 * Thin facade over three subsystems, each of which owns exactly one concern:
 *
 *   Movement      capsule simulation, state machine, slide + mantle  (fixedUpdate)
 *   CameraRig     layered view composition, ADS, recoil              (update)
 *   PlayerHealth  hp / armour / regen / death                        (fixedUpdate)
 *
 * FRAME MODEL
 *   fixedUpdate(1/120)  -> health, then movement. Movement stores prevPosition /
 *                          prevEyeHeight before integrating.
 *   update(dt, alpha)   -> look is consumed at render rate (zero look latency),
 *                          then the camera is composed from the fixed state
 *                          interpolated by `alpha`. Nothing writes the camera in
 *                          fixedUpdate, so the view never micro-stutters when the
 *                          display rate is not a multiple of 120 Hz.
 *
 * Everything the weapon / HUD / audio systems need is exposed as a plain field
 * or getter: `position`, `velocity`, `yaw`, `pitch`, `health`, `armour`, `state`,
 * `isADS`, `adsFactor`, `speed01`, `viewBobOffset`, `lookDelta`, `isMantling`,
 * `slideFactor`, `eyeHeight`, `addRecoil()`, `applyDamage()`.
 */

import { ACTION } from '../core/Input.js';

import { Movement, TUNING, JUMP_IMPULSE } from './Movement.js';
import { CameraRig } from './CameraRig.js';
import { PlayerHealth } from './PlayerHealth.js';

export { TUNING, JUMP_IMPULSE };

export class Player {
  constructor(ctx) {
    this.ctx = ctx;
    this.order = 10;
    this.TUNING = TUNING; // console-tweakable: __BLACKOUT.player.TUNING

    // look angles are owned here; both the rig and movement read them
    this.yaw = 0;
    this.pitch = 0;

    this.movement = new Movement(ctx, this);
    this.rig = new CameraRig(ctx, this);
    this.hp = new PlayerHealth(ctx, this);

    // live references, never reassigned — other systems may cache them
    this.position = this.movement.position;
    this.velocity = this.movement.velocity;
    this.viewBobOffset = this.rig.viewBobOffset;
    this.lookDelta = this.rig.lookDelta;
    this.moveAxis = { x: 0, y: 0 };

    this.state = 'idle';
    this.isADS = false;
    this.speed01 = 0;
    this.maxHealth = TUNING.health.MAX;

    this._edgeFrame = -1;
    this._prevState = 'idle';
    this._prevSprinting = false;
    this._prevCrouching = false;
  }

  init() {
    this.movement.init();
    this.rig.init();
    this.hp.init();
    // Compose one frame immediately so the very first rendered frame is already
    // at the spawn point rather than at the origin.
    this.rig.update(0, 1);
  }

  /* ================================================================ getters */

  get health() {
    return this.hp.health;
  }
  set health(v) {
    this.hp.health = v;
  }
  get armour() {
    return this.hp.armour;
  }
  set armour(v) {
    this.hp.armour = v;
  }
  get alive() {
    return this.hp.alive;
  }
  get eyeHeight() {
    return this.movement.eyeHeight;
  }
  get adsFactor() {
    return this.rig.adsFactor;
  }
  get isMantling() {
    return this.movement.isMantling;
  }
  get slideFactor() {
    return this.movement.slideFactor;
  }
  get grounded() {
    return this.movement.grounded;
  }
  get stamina() {
    return this.movement.stamina;
  }
  get speed() {
    return this.movement.speed;
  }
  get groundSurface() {
    return this.movement.groundSurface;
  }

  /* ==================================================================== API */

  /** Weapon systems call this every shot. Radians. */
  addRecoil(pitch, yaw) {
    this.rig.addRecoil(pitch, yaw);
  }

  applyDamage(amount, fromDir, cause) {
    return this.hp.applyDamage(amount, fromDir, cause);
  }

  heal(amount) {
    this.hp.heal(amount);
  }

  addArmour(amount) {
    this.hp.addArmour(amount);
  }

  kill(cause) {
    this.hp.kill(cause);
  }

  /** Camera-space forward vector (writes into `out`). */
  getForward(out) {
    const cp = Math.cos(this.pitch);
    out.set(-Math.sin(this.yaw) * cp, Math.sin(this.pitch), -Math.cos(this.yaw) * cp);
    return out;
  }

  /** Eye position, i.e. where bullets and grenades come from (writes into `out`). */
  getEyePosition(out) {
    out.copy(this.movement.position);
    out.y += this.movement.eyeHeight;
    return out;
  }

  respawn(pos, yaw) {
    this.hp.reset();
    this.state = 'idle';
    this.isADS = false;
    const spawn = pos || this.ctx.level?.spawns?.player?.pos;
    if (spawn) {
      const y = spawn.y > 1.2 ? spawn.y - TUNING.move.EYE_STAND : spawn.y;
      this.movement.teleport(spawn.x, y + 0.02, spawn.z);
    }
    if (Number.isFinite(yaw)) this.yaw = yaw;
    this.pitch = 0;
    this.rig.onRespawn();
    this.ctx.events?.emit('player:respawn', { position: this.movement.position });
  }

  /* ================================================================== frame */

  /** Latch edge-triggered input exactly once per rendered frame. */
  _pollEdges() {
    const engine = this.ctx.engine;
    const f = engine?.frame ?? -1;
    if (f === this._edgeFrame) return;
    this._edgeFrame = f;

    const input = this.ctx.input;
    if (!input) return;
    input.moveAxis(this.moveAxis);
    if (engine?.paused || !input.locked || !this.hp.alive) {
      this.moveAxis.x = 0;
      this.moveAxis.y = 0;
      return;
    }
    // Latched rather than polled inside the fixed step, so an input can never be
    // dropped on a frame that happens to run zero (or eight) fixed steps.
    if (input.wasPressed(ACTION.jump)) this.movement.pendingJump = true;
    if (input.wasPressed(ACTION.crouch)) this.movement.pendingCrouch = true;
  }

  fixedUpdate(dt) {
    this._pollEdges();
    this.hp.fixedUpdate(dt);
    this.movement.fixedUpdate(dt);

    // consume the movement's one-shot outputs
    if (this.movement.landImpact > 0) {
      this.rig.onLand(this.movement.landImpact);
      this.movement.landImpact = 0;
    }

    this.state = this.hp.alive ? this.movement.state : 'dead';
    this.speed01 = this.movement.speed01;
    this._emitStateEvents();
  }

  update(dt, alpha) {
    this._pollEdges();
    this._updateADS();
    this.rig.consumeLook(dt);
    this.rig.update(dt, alpha);
  }

  _updateADS() {
    const input = this.ctx.input;
    const mv = this.movement;
    const want =
      !!input?.isDown(ACTION.ads) &&
      this.hp.alive &&
      !mv.isMantling &&
      !mv.sliding &&
      !!input.locked &&
      !this.ctx.engine?.paused;
    if (want === this.isADS) return;
    this.isADS = want;
    // Push as well as expose: the weapon system may be event- or poll-driven.
    try {
      this.ctx.weapons?.setADS?.(want);
    } catch (e) {
      /* weapons may still be a stub */
    }
    this.ctx.events?.emit('player:ads', { ads: want });
  }

  _emitStateEvents() {
    const mv = this.movement;
    if (this.state !== this._prevState) {
      this.ctx.events?.emit('player:state', { from: this._prevState, to: this.state });
      this._prevState = this.state;
    }
    if (mv.sprinting !== this._prevSprinting) {
      this._prevSprinting = mv.sprinting;
      this.ctx.events?.emit('player:sprint', { sprinting: mv.sprinting, tactical: mv.tacSprint });
    }
    if (mv.crouching !== this._prevCrouching) {
      this._prevCrouching = mv.crouching;
      this.ctx.events?.emit('player:crouch', { crouched: mv.crouching });
    }
  }

  dispose() {
    this.ctx.renderer?.setDamageVignette?.(0);
    this.ctx.renderer?.setLowHealth?.(0);
  }
}

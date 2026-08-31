/**
 * OPERATION BLACKOUT — camera rig.
 *
 * The view transform is a stack of INDEPENDENT additive layers. Every layer has
 * its own state, its own tuning, and can be zeroed without touching the others:
 *
 *   0  base        interpolated capsule base + interpolated eye height
 *   1  look        yaw (unclamped) + pitch (clamped +-88 deg)
 *   2  view bob    figure-8 Lissajous, phase-locked to the stride; emits the
 *                  footstep events at the two low points of the cycle
 *   3  sway / lag  critically-damped spring lagging the look input (weight)
 *   4  strafe roll lean into strafes and slides
 *   5  breathing   low-amplitude noise, amplified by stamina loss / low health
 *   6  recoil      fast kick, 70% auto-recentring spring
 *   7  impulses    landing dip, slide dip, damage kick, mantle path, death tumble
 *
 * Composition happens ONLY in `update(dt, alpha)` — never in fixedUpdate — and
 * the capsule state is interpolated between the previous and current fixed steps
 * with `alpha`, which is what keeps the view free of micro-stutter.
 *
 * RenderPipeline applies its own shake on top of whatever we write (it saves and
 * restores the transform around its own offsets), so we never read the camera
 * back — we always author it from scratch.
 */

import * as THREE from 'three';
import { TUNING } from './Movement.js';
import { clamp, clamp01, damp, lerp, smootherstep, noise1, TAU, DEG } from '../core/mathx.js';

const C = TUNING.cam;
const M = TUNING.move;

/* ------------------------------------------------------------------ scratch --
 * Zero allocation per frame: every transient vector lives here, module-scope.
 */
const _eye = new THREE.Vector3();
const _fwd = new THREE.Vector3();
const _right = new THREE.Vector3();
const _offset = new THREE.Vector3();

/** Critically-damped spring, allocation-free (mathx.springDamp returns a tuple). */
const _spring = { vel: 0 };
function spring(cur, vel, target, smoothTime, dt) {
  const omega = 2 / Math.max(1e-4, smoothTime);
  const x = omega * dt;
  const exp = 1 / (1 + x + 0.48 * x * x + 0.235 * x * x * x);
  const change = cur - target;
  const temp = (vel + omega * change) * dt;
  _spring.vel = (vel - omega * temp) * exp;
  return target + (change + temp) * exp;
}

const PITCH_LIMIT = C.PITCH_LIMIT_DEG * DEG;

export class CameraRig {
  constructor(ctx, player) {
    this.ctx = ctx;
    this.player = player;

    // ---- layer 1: look ----
    this.lookDelta = new THREE.Vector2(); // x = yaw delta, y = pitch delta (rad/frame)

    // ---- layer 2: bob ----
    this.bobPhase = 0;
    this.bobAmp = 0; // smoothed 0..1 envelope
    this.viewBobOffset = new THREE.Vector3(); // world-space, exposed for weapons
    this._bobLocalX = 0;
    this._bobLocalY = 0;
    this._bobRoll = 0;
    this._stepSide = 0;

    // ---- layer 3: sway ----
    this.swayYaw = 0;
    this.swayPitch = 0;
    this._swayYawVel = 0;
    this._swayPitchVel = 0;

    // ---- layer 4: roll ----
    this.roll = 0;

    // ---- layer 5: breathing ----
    this._breathT = 0;

    // ---- layer 6: recoil ----
    this.recoilPitch = 0;
    this.recoilYaw = 0;
    this._recoilPitchVel = 0;
    this._recoilYawVel = 0;

    // ---- layer 7: impulses ----
    this.landDip = 0;
    this._landDipVel = 0;
    this.dmgPitch = 0;
    this.dmgYaw = 0;
    this._dmgPitchVel = 0;
    this._dmgYawVel = 0;
    this.deathT = 0;
    this._deathRollSign = 1;

    // ---- ADS ----
    this.adsFactor = 0; // 0..1 eased
    this._adsT = 0; // 0..1 linear ramp (fixed duration => identical every time)

    // reusable footstep payload (emitted several times a second)
    this._stepPayload = { position: new THREE.Vector3(), material: 'concrete', running: false, side: 0 };
  }

  init() {
    // Own the base FOV. RenderPipeline scales it by its own ADS blend; we
    // compensate for that below so the numbers here are the real ones.
    this.ctx.renderer?.setFov?.(C.FOV);
    if (this.ctx.renderer) this.ctx.renderer.viewmodelBaseFov = C.VM_FOV;
  }

  /* =================================================================== input */

  /**
   * Layer 1. Consumed once per frame at render rate so look latency is zero —
   * a mouse movement is on screen in the same frame it arrived.
   */
  consumeLook(dt) {
    const input = this.ctx.input;
    if (!input) return;
    const d = input.consumeLook(this.adsFactor);
    const alive = this.player.state !== 'dead';
    const locked = input.locked && !this.ctx.engine?.paused;
    if (!alive || !locked) {
      // Still consumed (so it cannot pile up) but discarded.
      this.lookDelta.set(0, 0);
      return;
    }
    // During a mantle the player is on rails, but freezing the look entirely
    // reads as a hitch — leave a fraction of authority so it still feels alive.
    const k = this.player.movement.isMantling ? 0.4 : 1;
    this.player.yaw += d.yaw * k; // unclamped, wraps naturally
    this.player.pitch = clamp(this.player.pitch + d.pitch * k, -PITCH_LIMIT, PITCH_LIMIT);
    this.lookDelta.set(d.yaw * k, d.pitch * k);
  }

  /* ==================================================================== API */

  /**
   * Layer 6. `pitch`/`yaw` in radians. 70% of the kick springs back to centre;
   * the remaining 30% is applied to the actual aim, so a recoil pattern is a
   * thing the player learns to fight rather than random screen shake.
   */
  addRecoil(pitchRad, yawRad = 0) {
    if (!Number.isFinite(pitchRad)) return;
    // Defensive clamp: a weapon def that hands us degrees instead of radians
    // must not teleport the player's aim into the sky.
    pitchRad = clamp(pitchRad, -0.35, 0.35);
    yawRad = clamp(Number.isFinite(yawRad) ? yawRad : 0, -0.35, 0.35);
    const stay = 1 - C.RECOIL_RECENTER;
    this.player.pitch = clamp(this.player.pitch + pitchRad * stay, -PITCH_LIMIT, PITCH_LIMIT);
    this.player.yaw += (yawRad || 0) * stay;

    const k = C.RECOIL_RECENTER * C.RECOIL_KICK_VEL;
    this._recoilPitchVel += pitchRad * k;
    this._recoilYawVel += (yawRad || 0) * k;
    // A slice lands instantly so the frame the shot leaves the barrel already moved.
    this.recoilPitch += pitchRad * C.RECOIL_RECENTER * 0.35;
    this.recoilYaw += (yawRad || 0) * C.RECOIL_RECENTER * 0.35;
  }

  /** Layer 7. Directional kick away from the hit. `fromDir` points at the shooter. */
  addDamageKick(amount, fromDir) {
    const a = clamp01(amount) * C.DMG_KICK_DEG * DEG;
    let side = 0;
    let up = 1;
    if (fromDir) {
      const yaw = this.player.yaw;
      _fwd.set(-Math.sin(yaw), 0, -Math.cos(yaw));
      _right.set(Math.cos(yaw), 0, -Math.sin(yaw));
      // Kick AWAY from the incoming direction.
      side = -(fromDir.x * _right.x + fromDir.z * _right.z);
      up = -(fromDir.x * _fwd.x + fromDir.z * _fwd.z) * 0.5 + 0.75;
    }
    this._dmgPitchVel += a * up * 26;
    this._dmgYawVel += a * side * 26;
    this.dmgPitch += a * up * 0.4;
    this.dmgYaw += a * side * 0.4;
  }

  onDeath() {
    this.deathT = 0;
    this._deathRollSign = this.lookDelta.x >= 0 ? 1 : -1;
  }

  onRespawn() {
    this.deathT = 0;
    this.recoilPitch = this.recoilYaw = 0;
    this._recoilPitchVel = this._recoilYawVel = 0;
    this.dmgPitch = this.dmgYaw = 0;
    this._dmgPitchVel = this._dmgYawVel = 0;
    this.landDip = 0;
    this._landDipVel = 0;
    this.swayYaw = this.swayPitch = 0;
    this.roll = 0;
    this.bobAmp = 0;
    this._adsT = 0;
    this.adsFactor = 0;
  }

  /** Called by Movement's landing path (via Player) with a 0..1 impact. */
  onLand(impact01) {
    const i = clamp01(impact01);
    this._landDipVel += (C.LAND_DIP_MAX * i) * 22;
    this.landDip += C.LAND_DIP_MAX * i * 0.35;
  }

  /* ================================================================= update */

  update(dt, alpha) {
    const mv = this.player.movement;
    const dead = this.player.state === 'dead';

    // ---------------------------------------------------------------- ADS (2)
    const wantADS = this.player.isADS ? 1 : 0;
    const step = dt / Math.max(0.01, C.ADS_TIME);
    this._adsT = clamp01(this._adsT + (wantADS ? step : -step));
    this.adsFactor = smootherstep(this._adsT);

    // ------------------------------------------------------- layer 0: base
    // Interpolate the fixed-step capsule state. Without this the view stutters
    // whenever the render rate is not an exact multiple of 120 Hz.
    const a = clamp01(alpha);
    _eye.copy(mv.prevPosition).lerp(mv.position, a);
    const eyeH = lerp(mv.prevEyeHeight, mv.eyeHeight, a);
    _eye.y += eyeH;

    const yaw = this.player.yaw;
    _fwd.set(-Math.sin(yaw), 0, -Math.cos(yaw));
    _right.set(Math.cos(yaw), 0, -Math.sin(yaw));

    // ------------------------------------------------------- layer 2: bob
    this._updateBob(dt, mv);

    // ------------------------------------------------------- layer 3: sway
    // Target is proportional to look *angular velocity* and clamped hard; the
    // spring then lags into it, so a fast flick throws the frame slightly wide
    // and settles. A tiny amount of this reads as weight; a lot reads as drunk.
    const swayMax = C.SWAY_MAX_DEG * DEG;
    const swayScale = C.SWAY_GAIN * 0.01 * (1 - 0.55 * this.adsFactor);
    const invDt = 1 / Math.max(dt, 1e-3);
    const swayTargetY = clamp(-this.lookDelta.x * invDt * swayScale, -swayMax, swayMax);
    const swayTargetP = clamp(-this.lookDelta.y * invDt * swayScale, -swayMax, swayMax);
    this.swayYaw = spring(this.swayYaw, this._swayYawVel, swayTargetY, C.SWAY_SMOOTH, dt);
    this._swayYawVel = _spring.vel;
    this.swayPitch = spring(this.swayPitch, this._swayPitchVel, swayTargetP, C.SWAY_SMOOTH, dt);
    this._swayPitchVel = _spring.vel;

    // ------------------------------------------------------- layer 4: roll
    let rollTarget = 0;
    if (!dead) {
      const strafe = this.player.moveAxis.x;
      rollTarget = -strafe * C.ROLL_STRAFE_DEG * DEG * (1 - 0.5 * this.adsFactor);
      rollTarget += -clamp(this.lookDelta.x / Math.max(dt, 1e-3) * 0.02, -1, 1) * C.ROLL_TURN_DEG * DEG;
      if (mv.slideFactor > 0) {
        rollTarget += mv.slideSide * mv.slideFactor * C.ROLL_SLIDE_DEG * DEG;
      }
    }
    this.roll = damp(this.roll, rollTarget, C.ROLL_RATE, dt);

    // ------------------------------------------------------- layer 5: breath
    this._breathT += dt;
    const stamina01 = 1 - clamp01(mv.stamina);
    const hurt01 = 1 - clamp01(this.player.health / TUNING.health.MAX);
    const breathK = clamp01(Math.max(stamina01, hurt01 * 1.15));
    const breathAmp = lerp(C.BREATH_AMP_DEG, C.BREATH_AMP_MAX_DEG, breathK) * DEG;
    const bf = C.BREATH_FREQ * (1 + 0.8 * breathK);
    const breathPitch = noise1(this._breathT * bf) * breathAmp;
    const breathYaw = noise1(this._breathT * bf * 0.77 + 41.3) * breathAmp * 0.8;
    const breathPos = Math.sin(this._breathT * bf * TAU * 0.5) * C.BREATH_POS * (0.4 + breathK);

    // ------------------------------------------------------- layer 6: recoil
    this.recoilPitch = spring(this.recoilPitch, this._recoilPitchVel, 0, C.RECOIL_SMOOTH, dt);
    this._recoilPitchVel = _spring.vel;
    this.recoilYaw = spring(this.recoilYaw, this._recoilYawVel, 0, C.RECOIL_SMOOTH, dt);
    this._recoilYawVel = _spring.vel;

    // ------------------------------------------------------- layer 7: impulses
    this.landDip = spring(this.landDip, this._landDipVel, 0, C.LAND_SMOOTH, dt);
    this._landDipVel = _spring.vel;
    this.dmgPitch = spring(this.dmgPitch, this._dmgPitchVel, 0, C.DMG_KICK_SMOOTH, dt);
    this._dmgPitchVel = _spring.vel;
    this.dmgYaw = spring(this.dmgYaw, this._dmgYawVel, 0, C.DMG_KICK_SMOOTH, dt);
    this._dmgYawVel = _spring.vel;

    const slideDip = mv.slideFactor * C.SLIDE_DIP;
    const slidePitch = mv.slideFactor * C.SLIDE_PITCH_DEG * DEG;

    let mantleRoll = 0;
    let mantlePitch = 0;
    let mantleDip = 0;
    if (mv.isMantling) {
      const s = Math.sin(mv.mantleT * Math.PI);
      mantleRoll = s * C.MANTLE_ROLL_DEG * DEG * (mv.mantleSide || 1);
      mantlePitch = -s * C.MANTLE_PITCH_DEG * DEG;
      mantleDip = s * 0.06;
    }

    let deathRoll = 0;
    let deathPitch = 0;
    if (dead) {
      this.deathT = Math.min(1, this.deathT + dt / C.DEATH_TIME);
      const e = smootherstep(this.deathT);
      const wobble = (1 - e) * noise1(this.deathT * 9.1) * 0.5;
      deathRoll = (C.DEATH_ROLL_DEG * DEG) * e * this._deathRollSign + wobble;
      deathPitch = (C.DEATH_PITCH_DEG * DEG) * e + wobble * 0.4;
    }

    // ================================================== final composition ==
    const bobScale = this.bobAmp;
    // Landing dip: one scalar drives both the drop and the look-down.
    const landDip01 = this.landDip / C.LAND_DIP_MAX;
    const landPitch = -landDip01 * C.LAND_DIP_PITCH_DEG * DEG;
    const pitch = clamp(
      this.player.pitch +
        this.swayPitch +
        this.recoilPitch +
        this.dmgPitch +
        breathPitch +
        slidePitch +
        mantlePitch +
        deathPitch +
        landPitch,
      -PITCH_LIMIT - 0.35,
      PITCH_LIMIT + 0.35
    );
    const yawFinal =
      this.player.yaw + this.swayYaw + this.recoilYaw + this.dmgYaw + breathYaw;
    const rollFinal =
      this.roll + this._bobRoll * bobScale + mantleRoll + deathRoll;

    // Bob translation is applied in the yaw basis only, so looking up or down
    // never converts a lateral step into a dolly move.
    this.viewBobOffset.set(0, 0, 0);
    this.viewBobOffset.addScaledVector(_right, this._bobLocalX * bobScale);
    this.viewBobOffset.y += this._bobLocalY * bobScale;

    _offset.copy(_eye).add(this.viewBobOffset);
    _offset.y += breathPos - this.landDip - slideDip - mantleDip;

    const cam = this.ctx.camera;
    if (cam) {
      cam.position.copy(_offset);
      cam.rotation.set(pitch, yawFinal, rollFinal); // camera.rotation.order is YXZ
    }

    this._driveViewmodel(rollFinal);
    this._driveFov();
  }

  /* ==================================================================== bob */

  _updateBob(dt, mv) {
    const dead = this.player.state === 'dead';
    const grounded = mv.grounded && !mv.isMantling;
    const speed = mv.speed;

    // Envelope: speed-driven on the ground, decays fast in the air.
    let target = 0;
    if (!dead && grounded && !mv.sliding) {
      target = Math.pow(clamp01(speed / M.SPRINT), C.BOB_SPEED_POW);
      if (mv.crouching) target *= C.BOB_CROUCH_SCALE;
      target *= 1 - (1 - C.BOB_ADS_SCALE) * this.adsFactor;
    }
    this.bobAmp = damp(this.bobAmp, target, grounded ? 9 : C.BOB_AIR_DECAY, dt);

    // Phase advances with DISTANCE, not time — so the cadence is automatically
    // right at every speed and the bob cannot desync from the legs.
    if (grounded && !dead) {
      const prev = this.bobPhase;
      this.bobPhase += (speed * dt / C.BOB_STRIDE) * TAU;
      this._emitFootsteps(prev, this.bobPhase, mv);
      if (this.bobPhase > TAU) this.bobPhase -= TAU;
    }

    const p = this.bobPhase;
    // Figure-8 Lissajous: x = sin(p), y = sin(2p). One full cycle = two steps.
    this._bobLocalX = Math.sin(p) * C.BOB_AMP_X;
    this._bobLocalY = Math.sin(p * 2) * C.BOB_AMP_Y;
    this._bobRoll = Math.sin(p) * C.BOB_ROLL_DEG * DEG;
  }

  /**
   * Footstep events fire at the two minima of the vertical bob (phase 3pi/4 and
   * 7pi/4) — the visual moment the foot is planted. Audio therefore lands
   * exactly on the frame the camera bottoms out.
   */
  _emitFootsteps(prev, cur, mv) {
    if (cur <= prev) return;
    const running = mv.speed > M.WALK * 1.02;
    const A = Math.PI * 0.75;
    const B = Math.PI * 1.75;
    if (prev < A && cur >= A) this._step(mv, running, 1);
    if (prev < B && cur >= B) this._step(mv, running, -1);
  }

  _step(mv, running, side) {
    const p = this._stepPayload;
    p.position.copy(mv.position);
    p.material = mv.groundSurface || 'concrete';
    p.running = running;
    p.side = side;
    this._stepSide = side;
    this.ctx.events?.emit('player:footstep', p);
  }

  /* ============================================================== viewmodel */

  /**
   * The viewmodel scene is authored in view space with its camera at the origin,
   * so the gun inherits the world camera implicitly. We add only the deltas that
   * should make the weapon move RELATIVE to the view: a fraction of the recoil
   * and roll (the gun leads the camera) and the sway lag.
   */
  _driveViewmodel(rollFinal) {
    const vm = this.ctx.renderer?.viewmodelCamera;
    if (!vm) return;
    vm.position.set(0, 0, 0);
    vm.rotation.set(
      this.recoilPitch * C.VM_RECOIL_SCALE + this.swayPitch * C.VM_SWAY_SCALE,
      this.recoilYaw * C.VM_RECOIL_SCALE + this.swayYaw * C.VM_SWAY_SCALE,
      rollFinal * C.VM_ROLL_SCALE
    );
  }

  /**
   * FOV. RenderPipeline owns the final multiply (it scales baseFov by its own
   * damped ADS blend, and drives DoF from the same blend) so rather than fight
   * it we hand it a base that makes its output land exactly on our numbers.
   */
  _driveFov() {
    const r = this.ctx.renderer;
    if (!r) return;
    const b = Number.isFinite(r._adsBlend) ? clamp01(r._adsBlend) : 0;
    const worldTarget = lerp(C.FOV, C.FOV_ADS, this.adsFactor);
    const vmTarget = lerp(C.VM_FOV, C.VM_FOV_ADS, this.adsFactor);
    const compWorld = worldTarget / (1 - 0.2 * b);
    if (typeof r.setFov === 'function') r.setFov(compWorld);
    else r.baseFov = compWorld;
    r.viewmodelBaseFov = vmTarget / (1 - 0.1 * b);
  }
}

/**
 * OPERATION BLACKOUT — player movement simulation.
 *
 * Runs entirely in `fixedUpdate` at 120 Hz. Owns the capsule, the velocity, the
 * state machine, and every scripted movement (slide, mantle). It NEVER touches
 * the camera — CameraRig reads the interpolated state and composes the view.
 *
 * CONVENTION: `position` is the BASE of the capsule (the feet / ground contact
 * point). Eye position is `position.y + eyeHeight`. Every collision query is
 * `moveCapsule(basePos, vel, radius, height, dt)`.
 */

import * as THREE from 'three';
import { ACTION } from '../core/Input.js';
import { clamp, clamp01, damp, lerp, smoothstep, smootherstep } from '../core/mathx.js';

/* ============================================================================
 *                                  TUNING
 * ----------------------------------------------------------------------------
 * The single tuning surface for the whole player package (Player, Movement,
 * CameraRig, PlayerHealth all read from here). Feel is iterative: every magic
 * number in the package lives in this block and nowhere else, so it can be
 * hot-tweaked from the console via `__BLACKOUT.player.TUNING`.
 *
 * Units: metres, seconds, radians (angles authored in DEGREES where the key
 * says `_DEG`, converted at use site).
 * ==========================================================================*/
export const TUNING = {
  move: {
    // ---- top speeds (m/s) ------------------------------------------------
    WALK: 4.2,
    SPRINT: 6.6,
    TAC_SPRINT: 8.0, // tactical sprint burst
    CROUCH: 2.1,
    ADS_WALK: 2.6,
    BACK_SCALE: 0.85, // moving backwards
    STRAFE_SCALE: 0.92, // pure strafe
    TAC_WINDUP: 0.55, // s of held sprint before the burst engages
    TAC_RAMP: 4.5, // e-folds/s the tac cap ramps in over (short windup)

    // ---- acceleration ----------------------------------------------------
    // 55 m/s^2 reaches walk speed in ~76 ms: answered inside a frame, but you
    // can still feel the ramp. Instant velocity feels like a spreadsheet.
    GROUND_ACCEL: 55,
    AIR_ACCEL: 6, // low, but applied along the *wish* axis (Quake-style
    // projection) so air-strafing preserves and redirects
    // speed — this is what makes jumps feel good.
    GROUND_FRICTION: 9,
    STOP_SPEED: 1.15, // friction floor so we actually come to rest
    ADS_ACCEL_SCALE: 0.8, // heavier feet while aiming

    // ---- jump / gravity --------------------------------------------------
    GRAVITY_UP: 22, // game-feel gravity (ARCHITECTURE §3)
    GRAVITY_DOWN: 26.4, // 1.2x on the way down: asymmetric arc, snappier fall
    JUMP_APEX: 0.72, // impulse solved from this: v = sqrt(2*g_up*h)
    COYOTE: 0.09, // grace after leaving ground
    JUMP_BUFFER: 0.11, // grace before touching ground
    JUMP_COOLDOWN: 0.12, // anti machine-gun bunny hop
    TERMINAL: 44,
    AIR_FRICTION: 0.06, // whisper of drag so air control has a limit

    // ---- capsule / crouch ------------------------------------------------
    RADIUS: 0.32,
    HEIGHT_STAND: 1.8,
    HEIGHT_CROUCH: 0.98,
    EYE_STAND: 1.65,
    EYE_CROUCH: 0.95,
    EYE_SLIDE: 0.74,
    EYE_RATE: 14, // e-folds/s of eye-height interpolation
    STAND_CLEARANCE: 0.06, // slack required above the head before standing

    // ---- tactical slide --------------------------------------------------
    SLIDE_MIN_SPEED: 4.6, // must be moving at least this fast to slide
    SLIDE_BOOST: 7.7, // entry speed floor (the "pop")
    SLIDE_MAX_TIME: 0.85, // hard duration cap
    SLIDE_FRICTION_IN: 1.4, // low friction at the start = it carries
    SLIDE_FRICTION_OUT: 8.0, // ramps hard so it never feels like ice
    SLIDE_COOLDOWN: 0.85,
    SLIDE_STEER: 3.2, // m/s^2 of lateral steer authority mid-slide
    SLIDE_EXIT_SPEED: 2.7,
    SLIDE_JUMP_SCALE: 1.04, // slide-cancel jump keeps (and slightly boosts) speed

    // ---- mantle / vault --------------------------------------------------
    MANTLE_MIN_H: 0.6,
    MANTLE_MAX_H: 1.4,
    MANTLE_REACH: 0.55, // beyond the capsule radius
    MANTLE_TIME: 0.45,
    MANTLE_INSET: 0.44, // how far past the lip we end up
    MANTLE_CLEAR: 1.0, // headroom required above the ledge
    MANTLE_EXIT_SPEED: 2.4,

    // ---- landing ---------------------------------------------------------
    LAND_SOFT: 2.6, // below this, no dip and no event weight
    LAND_HARD: 10.5, // impact that maps to a full-strength slam
    STEP_SURFACE_PROBE: 0.35, // s between ground-material probes

    // ---- stamina (feeds breathing + tac sprint) --------------------------
    STAM_DRAIN: 0.115, // /s while sprinting  -> ~8.7 s of sprint
    STAM_REGEN: 0.24, // /s
    STAM_REGEN_DELAY: 0.9,
    STAM_TAC_MIN: 0.12,
    STAM_RECOVER: 0.3, // hysteresis: stamina needed to sprint again once gassed
  },

  cam: {
    // ---- ADS -------------------------------------------------------------
    ADS_TIME: 0.22, // s, fixed-duration ease: identical every single time
    FOV: 75,
    FOV_ADS: 55,
    VM_FOV: 56,
    VM_FOV_ADS: 46,

    // ---- pitch -----------------------------------------------------------
    PITCH_LIMIT_DEG: 88,

    // ---- view bob (figure-8 Lissajous, phase-locked to the stride) -------
    BOB_STRIDE: 2.35, // m of travel per full figure-8 (= 2 footsteps)
    BOB_AMP_X: 0.034, // lateral
    BOB_AMP_Y: 0.026, // vertical
    BOB_ROLL_DEG: 0.55,
    BOB_ADS_SCALE: 0.15, // ADS kills bob to 15%
    BOB_CROUCH_SCALE: 0.55,
    BOB_AIR_DECAY: 7, // e-folds/s the bob fades out while airborne
    BOB_SPEED_POW: 0.85,

    // ---- look lag / sway (critically damped, deliberately subtle) --------
    SWAY_GAIN: 0.16, // fraction of the look delta that lags behind
    SWAY_SMOOTH: 0.085, // spring smooth-time (s)
    SWAY_MAX_DEG: 1.1, // clamp: overdo this and the game feels drunk

    // ---- strafe roll / lean ----------------------------------------------
    ROLL_STRAFE_DEG: 1.6,
    ROLL_SLIDE_DEG: 2.5,
    ROLL_TURN_DEG: 0.7, // extra lean from fast yaw motion
    ROLL_RATE: 9, // e-folds/s

    // ---- breathing -------------------------------------------------------
    BREATH_AMP_DEG: 0.075, // at full health, rested
    BREATH_AMP_MAX_DEG: 0.62, // gassed and/or bleeding
    BREATH_FREQ: 0.85,
    BREATH_POS: 0.006, // m of translational drift

    // ---- recoil ----------------------------------------------------------
    RECOIL_RECENTER: 0.7, // 70% springs back, 30% is permanent aim drift the
    // player must correct. That asymmetry is what
    // makes a recoil pattern learnable.
    RECOIL_SMOOTH: 0.085, // recovery spring smooth-time
    RECOIL_KICK_VEL: 9.0, // impulse -> velocity gain (fast attack)

    // ---- landing dip -----------------------------------------------------
    LAND_DIP_MAX: 0.17, // m
    LAND_DIP_PITCH_DEG: 3.4,
    LAND_SMOOTH: 0.115,
    // ---- slide dip -------------------------------------------------------
    SLIDE_DIP: 0.1,
    SLIDE_PITCH_DEG: 2.2,
    // ---- mantle ----------------------------------------------------------
    MANTLE_ROLL_DEG: 3.2,
    MANTLE_PITCH_DEG: 5.5,
    // ---- damage kick -----------------------------------------------------
    DMG_KICK_DEG: 2.6,
    DMG_KICK_SMOOTH: 0.13,
    // ---- death tumble ----------------------------------------------------
    DEATH_TIME: 1.2,
    DEATH_EYE: 0.26,
    DEATH_ROLL_DEG: 76,
    DEATH_PITCH_DEG: -22,

    // ---- viewmodel coupling ---------------------------------------------
    VM_RECOIL_SCALE: 0.35, // gun leads the camera on recoil
    VM_ROLL_SCALE: 0.6,
    VM_SWAY_SCALE: 0.8,
  },

  health: {
    MAX: 100,
    ARMOUR_MAX: 100,
    ARMOUR_ABSORB: 0.6, // fraction of incoming damage armour eats
    REGEN_DELAY: 4.5,
    REGEN_RAMP: 1.6, // s to reach full regen rate
    REGEN_RATE: 24, // hp/s at full ramp
    LOW_HEALTH_FRAC: 0.35,
    HEARTBEAT_MIN: 0.42, // s between beats at 1 hp
    HEARTBEAT_MAX: 0.95, // s between beats at the low-health threshold
    FALL_DAMAGE_SPEED: 9.0, // m/s impact before it hurts
    FALL_DAMAGE_PER_MS: 8.2, // hp per m/s over the threshold
    VIGNETTE_PER_DMG: 0.016,
    VIGNETTE_MIN: 0.28,
  },
};

const M = TUNING.move;

/** Solved once: impulse that produces exactly JUMP_APEX under GRAVITY_UP. */
export const JUMP_IMPULSE = Math.sqrt(2 * M.GRAVITY_UP * M.JUMP_APEX);

/* ------------------------------------------------------------------ scratch */
const _wish = new THREE.Vector3();
const _fwd = new THREE.Vector3();
const _right = new THREE.Vector3();
const _probeOrigin = new THREE.Vector3();
const _probeDir = new THREE.Vector3();
const _preMove = new THREE.Vector3();
const _tmp = new THREE.Vector3();

export class Movement {
  constructor(ctx, player) {
    this.ctx = ctx;
    this.player = player;

    // --- integrated state ---
    this.position = new THREE.Vector3(0, 0, 0);
    this.prevPosition = new THREE.Vector3(0, 0, 0);
    this.velocity = new THREE.Vector3();
    this.groundNormal = new THREE.Vector3(0, 1, 0);
    this.grounded = true;
    this.hitWall = false;
    this.state = 'idle';
    this.groundSurface = 'concrete';

    this.height = M.HEIGHT_STAND;
    this.eyeHeight = M.EYE_STAND;
    this.prevEyeHeight = M.EYE_STAND;

    this.speed = 0;
    this.speed01 = 0;
    this.stamina = 1;
    this.crouching = false;
    this.sprinting = false;
    this.tacSprint = false;
    this.wantsADS = false;

    // --- timers ---
    this._coyote = 0;
    this._jumpBuffer = 0;
    this._jumpCooldown = 0;
    this._tacHold = 0;
    this._tacCap = M.SPRINT;
    this._staminaIdle = 0;
    this._exhausted = false;
    this._surfaceProbe = 0;
    this._airTime = 0;
    this._peakFallSpeed = 0;

    // --- slide ---
    this.sliding = false;
    this.slideT = 0;
    this.slideFactor = 0; // 1 at entry -> 0 at exit (camera reads this)
    this.slideSide = 0; // -1 / +1 roll direction
    this._slideCooldown = 0;
    this._slideDir = new THREE.Vector3();

    // --- mantle ---
    this.isMantling = false;
    this.mantleT = 0; // 0..1
    this._mantleRetry = 0;
    this._mantleFrom = new THREE.Vector3();
    this._mantleTo = new THREE.Vector3();
    this._mantleDir = new THREE.Vector3();
    this.mantleSide = 0;

    // --- one-shot outputs consumed by CameraRig / PlayerHealth ---
    this.landImpact = 0; // set on the frame we land, cleared by consumer
    this.jumpedThisStep = false;

    // --- edge-latched input (see Player._pollEdges) ---
    this.pendingJump = false;
    this.pendingCrouch = false;

    // --- dev fallback: only used if PhysicsSystem is still a stub ---------
    this._fallback = false;
    this._inertTime = 0;
    this._groundY = 0;
  }

  /* =============================================================== lifecycle */

  init() {
    const spawn = this.ctx.level?.spawns?.player;
    if (spawn?.pos) {
      // Levels author the spawn either at the feet or at eye height depending on
      // the author's mood; normalise to feet.
      const y = spawn.pos.y > 1.2 ? spawn.pos.y - M.EYE_STAND : spawn.pos.y;
      this.position.set(spawn.pos.x, y + 0.02, spawn.pos.z);
      this._groundY = y;
    }
    this.prevPosition.copy(this.position);
    if (Number.isFinite(spawn?.yaw)) this.player.yaw = spawn.yaw;
  }

  teleport(x, y, z) {
    this.position.set(x, y, z);
    this.prevPosition.copy(this.position);
    this.velocity.set(0, 0, 0);
    this.isMantling = false;
    this.sliding = false;
    this.slideFactor = 0;
  }

  /* ============================================================== main step */

  fixedUpdate(dt) {
    this.prevPosition.copy(this.position);
    this.prevEyeHeight = this.eyeHeight;
    this.jumpedThisStep = false;

    const dead = this.player.state === 'dead';

    this._coyote = Math.max(0, this._coyote - dt);
    this._jumpBuffer = Math.max(0, this._jumpBuffer - dt);
    this._jumpCooldown = Math.max(0, this._jumpCooldown - dt);
    this._slideCooldown = Math.max(0, this._slideCooldown - dt);

    if (dead) {
      this._deadStep(dt);
    } else if (this.isMantling) {
      this._mantleStep(dt);
    } else {
      this._liveStep(dt);
    }

    // eye height + capsule height interpolation (always, even dead)
    const targetEye = dead
      ? TUNING.cam.DEATH_EYE
      : this.sliding
        ? M.EYE_SLIDE
        : this.crouching
          ? M.EYE_CROUCH
          : M.EYE_STAND;
    this.eyeHeight = damp(this.eyeHeight, targetEye, M.EYE_RATE, dt);

    this.speed = Math.hypot(this.velocity.x, this.velocity.z);
    this.speed01 = clamp01(this.speed / M.SPRINT);
    this._updateSurfaceProbe(dt);
  }

  _deadStep(dt) {
    // Ragdoll-lite: gravity + friction until the corpse settles.
    this.velocity.y -= M.GRAVITY_DOWN * dt;
    this.velocity.x = damp(this.velocity.x, 0, 6, dt);
    this.velocity.z = damp(this.velocity.z, 0, 6, dt);
    this.crouching = true;
    this.sliding = false;
    this.slideFactor = damp(this.slideFactor, 0, 8, dt);
    this._resolveMove(dt, M.HEIGHT_CROUCH);
  }

  _liveStep(dt) {
    const input = this.ctx.input;
    const move = this.player.moveAxis; // {x,y}, refreshed by Player each frame

    // ------------------------------------------------------------- intents
    const holdSprint = !!input?.isDown(ACTION.sprint);
    const holdCrouch = !!input?.isDown(ACTION.crouch);
    const holdJump = !!input?.isDown(ACTION.jump);
    const forwardish = move.y > 0.4;

    if (this.pendingJump) {
      this._jumpBuffer = M.JUMP_BUFFER;
      this.pendingJump = false;
    }

    // ------------------------------------------------------------- crouch
    if (this.pendingCrouch) {
      this.pendingCrouch = false;
      if (!this.sliding && this._trySlide(move)) {
        // consumed by the slide
      } else {
        this.crouching = true;
      }
    }
    if (!holdCrouch && this.crouching && !this.sliding) {
      if (this._canStand()) this.crouching = false;
    }
    if (holdCrouch && !this.crouching && !this.sliding) this.crouching = true;

    // ------------------------------------------------------------- sprint
    this.wantsADS = this.player.isADS;
    const canSprint =
      holdSprint &&
      forwardish &&
      !this.crouching &&
      !this.wantsADS &&
      !this.sliding &&
      !this._exhausted;
    this.sprinting = canSprint;

    if (canSprint) {
      this._tacHold += dt;
      this.stamina = clamp01(this.stamina - M.STAM_DRAIN * dt);
      if (this.stamina <= 0.0005) this._exhausted = true; // hysteresis: no flicker
      this._staminaIdle = 0;
    } else {
      this._tacHold = 0;
      this._staminaIdle += dt;
      if (this._staminaIdle > M.STAM_REGEN_DELAY) {
        this.stamina = clamp01(this.stamina + M.STAM_REGEN * dt);
        if (this.stamina >= M.STAM_RECOVER) this._exhausted = false;
      }
    }
    this.tacSprint =
      canSprint && this._tacHold >= M.TAC_WINDUP && this.stamina > M.STAM_TAC_MIN;
    this._tacCap = damp(this._tacCap, this.tacSprint ? M.TAC_SPRINT : M.SPRINT, M.TAC_RAMP, dt);

    // ------------------------------------------------------------- jump / mantle
    if (this._jumpBuffer > 0 && this._jumpCooldown <= 0) {
      if (this._tryMantle(move)) return; // mantle takes over the step entirely
      if (this.grounded || this._coyote > 0) {
        this._doJump();
      }
    }

    // Airborne re-probe: holding jump into a ledge vaults it, exactly like
    // jumping at a wall in MW. Cheap because it only runs while airborne,
    // pushing forward, with the jump key held, at 12 Hz.
    if (!this.grounded && !this.isMantling && holdJump && move.y > 0.35) {
      this._mantleRetry -= dt;
      if (this._mantleRetry <= 0) {
        this._mantleRetry = 0.08;
        if (this._tryMantle(move)) return;
      }
    } else {
      this._mantleRetry = 0;
    }

    // ------------------------------------------------------------- slide
    if (this.sliding) this._slideStep(dt, move);

    // ------------------------------------------------------------- horizontal
    this._buildWishDir(move);
    const wishSpeed = this._wishSpeed(move);

    if (this.grounded && !this.sliding) {
      const accel = M.GROUND_ACCEL * (this.wantsADS ? M.ADS_ACCEL_SCALE : 1);
      this._groundMove(dt, wishSpeed, accel);
      this.velocity.y = Math.min(this.velocity.y, 0);
    } else if (!this.sliding) {
      // Air: accelerate along the wish axis only. Speed already carried is
      // preserved, which is exactly what makes air-strafing feel alive.
      this._applyFriction(dt, M.AIR_FRICTION);
      this._accelerate(dt, wishSpeed, M.AIR_ACCEL);
    }

    // ------------------------------------------------------------- gravity
    if (!this.grounded) {
      const g = this.velocity.y > 0 ? M.GRAVITY_UP : M.GRAVITY_DOWN;
      this.velocity.y -= g * dt;
      if (this.velocity.y < -M.TERMINAL) this.velocity.y = -M.TERMINAL;
      this._airTime += dt;
      this._peakFallSpeed = Math.max(this._peakFallSpeed, -this.velocity.y);
    }

    // ------------------------------------------------------------- resolve
    const wasGrounded = this.grounded;
    this._resolveMove(dt, this.sliding || this.crouching ? M.HEIGHT_CROUCH : M.HEIGHT_STAND);

    if (this.grounded && !wasGrounded) this._onLand();
    if (!this.grounded && wasGrounded) {
      this._coyote = M.COYOTE;
      this._airTime = 0;
      this._peakFallSpeed = 0;
    }

    this._updateState();
  }

  /* ================================================================= pieces */

  _buildWishDir(move) {
    const yaw = this.player.yaw;
    const s = Math.sin(yaw);
    const c = Math.cos(yaw);
    _fwd.set(-s, 0, -c);
    _right.set(c, 0, -s);

    const ax = move.x * M.STRAFE_SCALE;
    const ay = move.y * (move.y < 0 ? M.BACK_SCALE : 1);
    _wish.set(0, 0, 0).addScaledVector(_fwd, ay).addScaledVector(_right, ax);
    const l = Math.hypot(_wish.x, _wish.z);
    if (l > 1e-5) {
      _wish.x /= l;
      _wish.z /= l;
    } else {
      _wish.set(0, 0, 0);
    }
    this._wishLen = Math.min(1, Math.hypot(ax, ay));
    return _wish;
  }

  _wishSpeed(move) {
    if (this._wishLen <= 1e-4) return 0;
    let base;
    if (this.crouching) base = M.CROUCH;
    else if (this.wantsADS) base = M.ADS_WALK;
    else if (this.sprinting) base = this._tacCap;
    else base = M.WALK;
    // Directional scaling is folded into the wish vector length above so that
    // e.g. back-left is correctly slower than forward.
    return base * this._wishLen;
  }

  _applyFriction(dt, friction) {
    const vx = this.velocity.x;
    const vz = this.velocity.z;
    const sp = Math.hypot(vx, vz);
    if (sp < 1e-4) {
      this.velocity.x = 0;
      this.velocity.z = 0;
      return;
    }
    const control = Math.max(sp, M.STOP_SPEED);
    const drop = control * friction * dt;
    const ns = Math.max(0, sp - drop) / sp;
    this.velocity.x = vx * ns;
    this.velocity.z = vz * ns;
  }

  /**
   * Grounded horizontal move.
   *
   * Friction is applied to the component of velocity that is NOT along the wish
   * direction, plus any overspeed along it. Applying it to everything (the naive
   * Quake ordering) fights the accelerator and silently caps top speed at
   * accel/friction — the reason "sprint" would top out at 6.11 m/s instead of
   * 6.6. Splitting it means:
   *   - top speed is exactly the tuned number,
   *   - lateral scrub still happens at the full friction rate, so direction
   *     changes are crisp rather than skatey,
   *   - releasing the stick still stops you on the friction curve.
   */
  _groundMove(dt, wishSpeed, accel) {
    if (wishSpeed <= 1e-4) {
      this._applyFriction(dt, M.GROUND_FRICTION);
      return;
    }
    const vx = this.velocity.x;
    const vz = this.velocity.z;
    let along = vx * _wish.x + vz * _wish.z;
    let px = vx - along * _wish.x;
    let pz = vz - along * _wish.z;

    // lateral scrub
    const pl = Math.hypot(px, pz);
    if (pl > 1e-5) {
      const drop = Math.max(pl, M.STOP_SPEED) * M.GROUND_FRICTION * dt;
      const k = Math.max(0, pl - drop) / pl;
      px *= k;
      pz *= k;
    } else {
      px = 0;
      pz = 0;
    }

    // overspeed decay (e.g. after a slide or a strafe-jump) then acceleration
    if (along > wishSpeed) {
      along = Math.max(wishSpeed, along - Math.max(along, M.STOP_SPEED) * M.GROUND_FRICTION * dt);
    } else {
      along = Math.min(wishSpeed, along + accel * dt);
    }

    this.velocity.x = _wish.x * along + px;
    this.velocity.z = _wish.z * along + pz;
  }

  /** Quake-style projected acceleration: the reason air control works. */
  _accelerate(dt, wishSpeed, accel) {
    if (wishSpeed <= 1e-4) return;
    const cur = this.velocity.x * _wish.x + this.velocity.z * _wish.z;
    const add = wishSpeed - cur;
    if (add <= 0) return;
    const step = Math.min(add, accel * dt);
    this.velocity.x += _wish.x * step;
    this.velocity.z += _wish.z * step;
  }

  _doJump() {
    this._jumpBuffer = 0;
    this._coyote = 0;
    this._jumpCooldown = M.JUMP_COOLDOWN;
    this.grounded = false;
    this.jumpedThisStep = true;
    this._peakFallSpeed = 0;

    if (this.sliding) {
      // Slide-cancel: keep (and marginally reward) the momentum.
      this.velocity.x *= M.SLIDE_JUMP_SCALE;
      this.velocity.z *= M.SLIDE_JUMP_SCALE;
      this._endSlide(true);
    } else if (this.crouching && this._canStand()) {
      this.crouching = false;
    }
    this.velocity.y = JUMP_IMPULSE;
    this.ctx.events?.emit('player:jump', { position: this.position, crouched: this.crouching });
  }

  _onLand() {
    const impact = Math.max(this._peakFallSpeed, 0);
    this._peakFallSpeed = 0;
    this._airTime = 0;
    this.velocity.y = 0;
    if (impact > M.LAND_SOFT) {
      this.landImpact = clamp01((impact - M.LAND_SOFT) / (M.LAND_HARD - M.LAND_SOFT));
      this.ctx.events?.emit('player:land', {
        position: this.position,
        impact: this.landImpact,
        speed: impact,
        material: this.groundSurface,
      });
      this.player.hp?.onLandImpact(impact);
      // A hard landing eats horizontal speed — you stumble, you don't skate.
      if (this.landImpact > 0.5) {
        const k = 1 - 0.35 * this.landImpact;
        this.velocity.x *= k;
        this.velocity.z *= k;
      }
    }
  }

  _updateState() {
    if (this.isMantling) this.state = 'mantle';
    else if (this.sliding) this.state = 'slide';
    else if (!this.grounded) this.state = 'air';
    else if (this.crouching) this.state = 'crouch';
    else if (this.speed > (this.state === 'run' ? M.WALK * 0.98 : M.WALK * 1.06)) this.state = 'run';
    else if (this.speed > (this.state === 'idle' ? 0.45 : 0.3)) this.state = 'walk';
    else this.state = 'idle';
  }

  /* ================================================================== slide */

  _trySlide(move) {
    if (!this.grounded || this._slideCooldown > 0) return false;
    const sp = Math.hypot(this.velocity.x, this.velocity.z);
    if (sp < M.SLIDE_MIN_SPEED) return false;

    this.sliding = true;
    this.crouching = true;
    this.slideT = 0;
    this.slideFactor = 1;

    // Entry pop: never slower than the boost floor, direction locked to travel.
    const boost = Math.max(sp, M.SLIDE_BOOST);
    this._slideDir.set(this.velocity.x / sp, 0, this.velocity.z / sp);
    this.velocity.x = this._slideDir.x * boost;
    this.velocity.z = this._slideDir.z * boost;
    this.slideSide = move.x >= 0 ? 1 : -1;
    if (Math.abs(move.x) < 0.2) this.slideSide = 1;

    this.ctx.events?.emit('player:slide:start', {
      position: this.position,
      speed: boost,
      material: this.groundSurface,
    });
    return true;
  }

  _slideStep(dt, move) {
    this.slideT += dt;
    const t01 = clamp01(this.slideT / M.SLIDE_MAX_TIME);
    this.slideFactor = 1 - smoothstep(t01);

    // Friction curve: carries at first, bites hard at the end. Cubic in t so
    // the stop is decisive without being a wall.
    const friction = lerp(M.SLIDE_FRICTION_IN, M.SLIDE_FRICTION_OUT, t01 * t01 * t01);
    this._applyFriction(dt, friction);

    // A little steer authority keeps it from being an on-rails cutscene.
    const yaw = this.player.yaw;
    _right.set(Math.cos(yaw), 0, -Math.sin(yaw));
    const steer = move.x * M.SLIDE_STEER * dt;
    this.velocity.x += _right.x * steer;
    this.velocity.z += _right.z * steer;

    const sp = Math.hypot(this.velocity.x, this.velocity.z);
    if (t01 >= 1 || sp < M.SLIDE_EXIT_SPEED || !this.grounded) this._endSlide(false);
  }

  _endSlide(cancelled) {
    if (!this.sliding) return;
    this.sliding = false;
    this._slideCooldown = M.SLIDE_COOLDOWN;
    this.slideT = 0;
    const holdCrouch = !!this.ctx.input?.isDown(ACTION.crouch);
    if (!holdCrouch && this._canStand()) this.crouching = false;
    this.ctx.events?.emit('player:slide:end', { position: this.position, cancelled: !!cancelled });
  }

  /* ================================================================= mantle */

  /**
   * Ledge probe + parametric vault. Prefers `physics.raycast`; if physics is
   * still a stub it falls back to scanning the level's collider list directly,
   * so the feature is never silently dead.
   */
  _tryMantle(move) {
    if (this.isMantling) return false;
    // Must be pushing toward the ledge.
    if (move.y < 0.35) return false;

    const yaw = this.player.yaw;
    _probeDir.set(-Math.sin(yaw), 0, -Math.cos(yaw));

    const found = this._probeLedge(_probeDir);
    if (!found) return false;

    this.isMantling = true;
    this.mantleT = 0;
    this.state = 'mantle';
    this.sliding = false;
    this.slideFactor = 0;
    this.crouching = false;
    this._jumpBuffer = 0;
    this._jumpCooldown = M.JUMP_COOLDOWN + M.MANTLE_TIME;
    this.velocity.set(0, 0, 0);
    this._mantleFrom.copy(this.position);
    this._mantleDir.copy(_probeDir);
    this.mantleSide = this._mantleFrom.x + this._mantleFrom.z >= 0 ? 1 : -1;

    this.ctx.events?.emit('player:mantle:start', {
      position: this.position,
      height: this._mantleTo.y - this._mantleFrom.y,
    });
    return true;
  }

  /** Writes the landing spot into `_mantleTo`. Returns true if a ledge is valid. */
  _probeLedge(dir) {
    const phys = this.ctx.physics;
    const reach = M.RADIUS + M.MANTLE_REACH;
    const baseY = this.position.y;

    if (!this._fallback && phys?.raycast) {
      // 1) is there a near-vertical wall in front, at chest height?
      _probeOrigin.set(this.position.x, baseY + 0.35, this.position.z);
      const wall = phys.raycast(_probeOrigin, dir, reach, 1);
      if (!wall || !wall.point) return false;
      if (wall.normal && Math.abs(wall.normal.y) > 0.5) return false;

      // 2) find the top of it by casting down just past the lip
      _probeOrigin.set(
        wall.point.x + dir.x * 0.3,
        baseY + M.MANTLE_MAX_H + 0.45,
        wall.point.z + dir.z * 0.3
      );
      _tmp.set(0, -1, 0);
      const top = phys.raycast(_probeOrigin, _tmp, M.MANTLE_MAX_H + 0.5, 1);
      if (!top || !top.point) return false;
      const h = top.point.y - baseY;
      if (h < M.MANTLE_MIN_H || h > M.MANTLE_MAX_H) return false;
      if (top.normal && top.normal.y < 0.6) return false;

      // 3) headroom above the ledge
      _probeOrigin.set(top.point.x, top.point.y + 0.08, top.point.z);
      _tmp.set(0, 1, 0);
      const head = phys.raycast(_probeOrigin, _tmp, M.MANTLE_CLEAR, 1);
      if (head) return false;

      this._mantleTo.set(
        top.point.x + dir.x * M.MANTLE_INSET,
        top.point.y + 0.02,
        top.point.z + dir.z * M.MANTLE_INSET
      );
      return true;
    }

    // ---- collider-list fallback (physics stub / no raycast) --------------
    const colliders = this.ctx.level?.colliders;
    if (!colliders || !colliders.length) return false;
    const px = this.position.x;
    const pz = this.position.z;
    let best = -1;
    let bestDist = Infinity;
    for (let i = 0; i < colliders.length; i++) {
      const c = colliders[i];
      if (!c || !c.min || !c.max) continue;
      const h = c.max.y - baseY;
      if (h < M.MANTLE_MIN_H || h > M.MANTLE_MAX_H) continue;
      // distance from the capsule to the box footprint, along the facing dir
      const cx = clamp(px, c.min.x, c.max.x);
      const cz = clamp(pz, c.min.z, c.max.z);
      const dx = cx - px;
      const dz = cz - pz;
      const d = Math.hypot(dx, dz);
      if (d > reach + 0.25) continue;
      if (d > 1e-4 && (dx * dir.x + dz * dir.z) / d < 0.55) continue; // not in front
      if (d < bestDist) {
        bestDist = d;
        best = i;
      }
    }
    if (best < 0) return false;
    const c = colliders[best];
    this._mantleTo.set(
      clamp(px + dir.x * (bestDist + M.MANTLE_INSET), c.min.x + 0.05, c.max.x - 0.05),
      c.max.y + 0.02,
      clamp(pz + dir.z * (bestDist + M.MANTLE_INSET), c.min.z + 0.05, c.max.z - 0.05)
    );
    return true;
  }

  /**
   * Kinematic vault: the path was validated by the probe and control is locked,
   * so the capsule is driven directly along it (the documented exception to
   * "always go through moveCapsule") and de-penetrated with a zero-velocity
   * settle call on completion.
   */
  _mantleStep(dt) {
    this.mantleT = Math.min(1, this.mantleT + dt / M.MANTLE_TIME);
    const t = this.mantleT;
    // Up first, then over — a straight lerp reads as a magic escalator.
    const upT = smootherstep(Math.min(1, t * 1.45));
    const fwdT = smoothstep(clamp01((t - 0.16) / 0.84));

    this.position.y = lerp(this._mantleFrom.y, this._mantleTo.y, upT);
    this.position.x = lerp(this._mantleFrom.x, this._mantleTo.x, fwdT);
    this.position.z = lerp(this._mantleFrom.z, this._mantleTo.z, fwdT);
    this.velocity.set(0, 0, 0);
    this.grounded = false;
    this.state = 'mantle';

    if (t >= 1) {
      this.isMantling = false;
      this.grounded = true;
      this._coyote = M.COYOTE;
      this._peakFallSpeed = 0;
      this.velocity.set(
        this._mantleDir.x * M.MANTLE_EXIT_SPEED,
        0,
        this._mantleDir.z * M.MANTLE_EXIT_SPEED
      );
      // settle / de-penetrate through physics
      _tmp.set(0, 0, 0);
      const r = this.ctx.physics?.moveCapsule?.(this.position, _tmp, M.RADIUS, M.HEIGHT_STAND, dt);
      if (r?.pos && r.pos !== this.position) this.position.copy(r.pos);
      this.ctx.events?.emit('player:mantle:end', { position: this.position });
      this.ctx.events?.emit('player:land', {
        position: this.position,
        impact: 0.12,
        speed: 2,
        material: this.groundSurface,
      });
      this._updateState();
    }
  }

  /* ============================================================== collision */

  _canStand() {
    if (!this.crouching && !this.sliding) return true;
    const phys = this.ctx.physics;
    const need = M.HEIGHT_STAND - M.HEIGHT_CROUCH + M.STAND_CLEARANCE;
    if (!this._fallback && phys?.raycast) {
      _probeOrigin.set(this.position.x, this.position.y + M.HEIGHT_CROUCH - 0.05, this.position.z);
      _tmp.set(0, 1, 0);
      const hit = phys.raycast(_probeOrigin, _tmp, need, 1);
      if (hit) return false;
      return true;
    }
    // Fallback: AABB overlap test against the stand-height capsule bounds.
    const colliders = this.ctx.level?.colliders;
    if (!colliders) return true;
    const y0 = this.position.y + M.HEIGHT_CROUCH;
    const y1 = this.position.y + M.HEIGHT_STAND + M.STAND_CLEARANCE;
    for (let i = 0; i < colliders.length; i++) {
      const c = colliders[i];
      if (!c || !c.min || !c.max) continue;
      if (c.max.y <= y0 || c.min.y >= y1) continue;
      const r = M.RADIUS;
      if (
        this.position.x > c.min.x - r &&
        this.position.x < c.max.x + r &&
        this.position.z > c.min.z - r &&
        this.position.z < c.max.z + r
      ) {
        return false;
      }
    }
    return true;
  }

  _resolveMove(dt, height) {
    this.height = height;
    const phys = this.ctx.physics;
    _preMove.copy(this.position);

    if (!this._fallback && phys?.moveCapsule) {
      const r = phys.moveCapsule(this.position, this.velocity, M.RADIUS, height, dt);
      if (r) {
        if (r.pos && r.pos !== this.position) this.position.copy(r.pos);
        this.grounded = !!r.grounded;
        this.hitWall = !!r.hitWall;
        if (r.normal) this.groundNormal.set(r.normal.x || 0, r.normal.y ?? 1, r.normal.z || 0);
        // If the solver moved us but did not cancel the velocity into the
        // surface, kill the into-surface component so we do not accumulate.
        if (this.grounded && this.velocity.y < 0) this.velocity.y = 0;
      }
      // --- stub detection ------------------------------------------------
      // A physics system that never moves us while we have horizontal speed and
      // report no wall contact is a stub. Fail over to the internal solver so
      // the game is always playable, and say so once.
      const moved = _preMove.distanceToSquared(this.position);
      const want = (this.velocity.x * this.velocity.x + this.velocity.z * this.velocity.z) * dt * dt;
      if (moved < 1e-10 && want > 1e-8 && !this.hitWall) {
        this._inertTime += dt;
        if (this._inertTime > 0.4) {
          this._fallback = true;
          this.ctx.debug?.log?.('[player] physics.moveCapsule inert — internal solver engaged');
        }
      } else {
        this._inertTime = 0;
      }
      if (!this._fallback) return;
    }

    this._fallbackMove(dt, height);
  }

  /**
   * Minimal internal capsule solver. This is NOT a physics engine and is never
   * used once `PhysicsSystem.moveCapsule` actually moves the capsule — it exists
   * so the player is playable against a stub, per "the game must run regardless".
   */
  _fallbackMove(dt, height) {
    const r = M.RADIUS;
    // Press gently into the floor while grounded: this is how the solver keeps
    // contact on steps and detects the exact frame we walk off a ledge.
    if (this.grounded && this.velocity.y <= 0) this.velocity.y = -0.6;
    this.position.x += this.velocity.x * dt;
    this.position.y += this.velocity.y * dt;
    this.position.z += this.velocity.z * dt;

    let grounded = false;
    this.hitWall = false;
    this.groundNormal.set(0, 1, 0);

    const colliders = this.ctx.level?.colliders;
    if (colliders) {
      for (let i = 0; i < colliders.length; i++) {
        const c = colliders[i];
        if (!c || !c.min || !c.max) continue;
        const minX = c.min.x - r;
        const maxX = c.max.x + r;
        const minZ = c.min.z - r;
        const maxZ = c.max.z + r;
        if (this.position.x <= minX || this.position.x >= maxX) continue;
        if (this.position.z <= minZ || this.position.z >= maxZ) continue;
        if (this.position.y > c.max.y + 1e-3 || this.position.y + height <= c.min.y) continue;

        // penetration depths on each escape axis
        const pxp = maxX - this.position.x;
        const pxn = this.position.x - minX;
        const pzp = maxZ - this.position.z;
        const pzn = this.position.z - minZ;
        const pyUp = c.max.y - this.position.y;
        const pyDn = this.position.y + height - c.min.y;

        // Stepping up onto a low surface always wins — that is what makes
        // stairs and kerbs walkable instead of invisible walls.
        if (pyUp <= 0.45 && this.velocity.y <= 0.01) {
          this.position.y = c.max.y;
          this.velocity.y = 0;
          grounded = true;
          continue;
        }
        const minLat = Math.min(pxp, pxn, pzp, pzn);
        if (pyDn < minLat && this.velocity.y > 0) {
          this.position.y = c.min.y - height;
          this.velocity.y = 0;
          continue;
        }
        this.hitWall = true;
        if (minLat === pxp) {
          this.position.x = maxX;
          if (this.velocity.x < 0) this.velocity.x = 0;
        } else if (minLat === pxn) {
          this.position.x = minX;
          if (this.velocity.x > 0) this.velocity.x = 0;
        } else if (minLat === pzp) {
          this.position.z = maxZ;
          if (this.velocity.z < 0) this.velocity.z = 0;
        } else {
          this.position.z = minZ;
          if (this.velocity.z > 0) this.velocity.z = 0;
        }
      }
    }

    if (this.position.y <= this._groundY) {
      this.position.y = this._groundY;
      if (this.velocity.y < 0) this.velocity.y = 0;
      grounded = true;
    }

    const b = this.ctx.level?.bounds;
    if (b && b.min && b.max) {
      this.position.x = clamp(this.position.x, b.min.x + r, b.max.x - r);
      this.position.z = clamp(this.position.z, b.min.z + r, b.max.z - r);
    }
    this.grounded = grounded;
  }

  _updateSurfaceProbe(dt) {
    this._surfaceProbe -= dt;
    if (this._surfaceProbe > 0 || !this.grounded) return;
    this._surfaceProbe = M.STEP_SURFACE_PROBE;
    const phys = this.ctx.physics;
    if (phys?.raycast) {
      _probeOrigin.set(this.position.x, this.position.y + 0.25, this.position.z);
      _tmp.set(0, -1, 0);
      const hit = phys.raycast(_probeOrigin, _tmp, 0.7, 1);
      if (hit?.surface) {
        this.groundSurface = hit.surface;
        return;
      }
    }
    const colliders = this.ctx.level?.colliders;
    if (colliders) {
      for (let i = 0; i < colliders.length; i++) {
        const c = colliders[i];
        if (!c || !c.min || !c.max || !c.surface) continue;
        if (Math.abs(c.max.y - this.position.y) > 0.2) continue;
        if (
          this.position.x > c.min.x - M.RADIUS &&
          this.position.x < c.max.x + M.RADIUS &&
          this.position.z > c.min.z - M.RADIUS &&
          this.position.z < c.max.z + M.RADIUS
        ) {
          this.groundSurface = c.surface;
          return;
        }
      }
    }
  }
}

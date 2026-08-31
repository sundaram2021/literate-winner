// ---------------------------------------------------------------------------
// src/ai/Brain.js — the soldier's decision layer.
//
// A hierarchical state machine, not a behaviour tree: with ~16 states and one
// agent per brain, an HSM is smaller, allocation-free and — the part that
// actually matters at 3 a.m. — printable. `brain.debugLine()` gives you the
// state, the awareness, the target belief and the current intent on one line.
//
// The brain runs at 10-14 Hz (per archetype), NOT at the simulation rate. It
// never moves anything itself: it writes INTENTS onto `this.intent`, and Actor
// consumes them at the fixed rate. That split is what lets the animation and
// gunnery stay smooth at 120 Hz while thinking costs a tenth of that.
//
// PERCEPTION — the part that decides whether the AI feels fair.
//   * A real 110-degree view cone, plus a wider peripheral band that only picks
//     up MOTION, plus a close-range "awareness bubble".
//   * Line of sight via NavGrid.isVisible from eye to eye. AI never sees walls.
//   * Awareness ACCUMULATES. Detection rate scales with angle off-centre,
//     distance, player speed, crouch, shadow, muzzle flash and being shot at.
//     Nobody snaps from oblivious to laser-accurate: unaware -> suspicious ->
//     searching -> engaged, with hysteresis on the way back down.
//   * Beliefs, not omniscience: a last-known position with a decay, updated by
//     sight AND by sound events, so losing the AI and being hunted both work.
// ---------------------------------------------------------------------------

import * as THREE from 'three';
import { clamp, clamp01, damp, lerp, smoothstep, wrapAngle, TAU } from '../core/mathx.js';

// ── awareness bands ────────────────────────────────────────────────────────
export const AWARE = { UNAWARE: 0, SUSPICIOUS: 1, SEARCHING: 2, ENGAGED: 3 };
const T_SUSPICIOUS = 0.22;
const T_SEARCHING = 0.55;
const T_ENGAGED = 0.90;

// ── states ─────────────────────────────────────────────────────────────────
export const ST = {
  IDLE: 0,
  PATROL: 1,
  ALERT: 2,          // heard something, orienting, weapon up
  INVESTIGATE: 3,    // moving to a sound / last-known position
  SEARCH: 4,         // sweeping plausible hiding places
  TO_COVER: 5,       // moving to a claimed cover point
  IN_COVER: 6,       // tucked, peeking, shooting on a rhythm
  SUPPRESS: 7,       // deliberate area fire, no clean shot needed
  FLANK: 8,          // taking an angle while a squadmate fixes the player
  ENGAGE_OPEN: 9,    // no cover available: shoot and shuffle
  RELOAD: 10,
  GRENADE: 11,
  MELEE: 12,
  SUPPRESSED: 13,    // under fire, ducking, not advancing
  RETREAT: 14,
  HOLD_HIGH: 15,     // marksman on elevation
  DEAD: 16,
};
export const ST_NAME = [
  'idle', 'patrol', 'alert', 'investigate', 'search', 'toCover', 'inCover',
  'suppress', 'flank', 'engageOpen', 'reload', 'grenade', 'melee', 'suppressed',
  'retreat', 'holdHigh', 'dead',
];

const _v = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _v3 = new THREE.Vector3();

export class Brain {
  constructor(actor) {
    this.actor = actor;
    this.ctx = actor.ctx;
    this.def = actor.def;
    this.ai = actor.ai;
    this.rng = actor.rng;

    this.state = ST.IDLE;
    this.prevState = ST.IDLE;
    this.stateTime = 0;
    this.aliveTime = 0;

    // ── perception ─────────────────────────────────────────────────────────
    this.awareness = 0;
    this.band = AWARE.UNAWARE;
    this.canSee = false;
    this.sawEver = false;
    this.timeSeen = 0;          // continuous seconds of current visual contact
    this.timeUnseen = 999;      // seconds since visual contact was lost
    this.dist = 999;
    this.lkp = new THREE.Vector3();       // last known position (belief)
    this.lkpVel = new THREE.Vector3();    // player velocity when last seen
    this.lkpAge = 999;
    this.hasLkp = false;
    this.losCheckDue = true;

    // ── gunnery ────────────────────────────────────────────────────────────
    this.reactTimer = 0;
    this.aimConverge = 0;       // 0..1, drives the error cone
    this.aimPoint = new THREE.Vector3();
    this.aimValid = false;
    this.burstLeft = 0;
    this.burstPause = 0;
    this.shotTimer = 0;
    this.ammo = actor.def.weapon.mag;
    this.firstShotOfEngagement = true;
    this.wantFire = false;
    this.telegraph = 0;         // marksman laser dot timer
    this.laserOn = false;

    // ── cover ──────────────────────────────────────────────────────────────
    this.cover = null;          // claimed cover point object from NavGrid
    this.coverPos = new THREE.Vector3();
    this.peekSide = 1;
    this.peek = 0;              // -1..1 lean
    this.peekTimer = 0;
    this.peeking = false;
    this.coverValid = false;
    this.coverBlacklistUntil = 0;

    // ── pathing ────────────────────────────────────────────────────────────
    this.path = [];             // array of Vector3 (owned; reused in place)
    this.pathLen = 0;
    this.pathIndex = 0;
    this.pathGoal = new THREE.Vector3();
    this.pathPending = false;
    this.pathCooldown = 0;
    this.pathFailures = 0;
    this.stuckTimer = 0;
    this.lastPos = new THREE.Vector3();

    // ── pressure ───────────────────────────────────────────────────────────
    this.suppression = 0;
    this.grenadesLeft = actor.def.grenades;
    this.targetStaticTime = 0;
    this.engageDelay = 0;
    this.role = 0;              // 0 none, 1 suppress, 2 flank, 3 hold
    this.attackSlot = false;
    this.calloutCooldown = 0;

    // ── intents, consumed by Actor at the fixed rate ────────────────────────
    this.intent = {
      moveTo: new THREE.Vector3(),
      hasMove: false,
      moveSpeed: 0,            // 0..1 of run speed
      crouch: false,
      faceDir: new THREE.Vector3(),
      hasFace: false,
      aimAt: new THREE.Vector3(),
      hasAim: false,
      lookAt: new THREE.Vector3(),
      hasLook: false,
      weaponUp: 1,
      fire: false,
      reload: false,
      peek: 0,
      cower: 0,
      melee: false,
    };

    // patrol memory
    this.patrolTarget = new THREE.Vector3();
    this.hasPatrol = false;
    this.searchPoint = new THREE.Vector3();
    this.searchLeg = 0;
  }

  get nav() { return this.ctx.level && this.ctx.level.navMesh; }
  get player() { return this.ctx.player; }

  // ══════════════════════════════════════════════════════════════════════════
  // top-level tick (10-14 Hz)
  // ══════════════════════════════════════════════════════════════════════════
  tick(dt) {
    const a = this.actor;
    if (!a.alive) { this._enter(ST.DEAD); return; }
    this.aliveTime += dt;
    this.stateTime += dt;
    if (this.calloutCooldown > 0) this.calloutCooldown -= dt;
    if (this.pathCooldown > 0) this.pathCooldown -= dt;

    this._perceive(dt);
    this._decay(dt);
    this._reload(dt);
    this._transition(dt);
    this._runState(dt);
    this._stuckCheck(dt);
  }

  // ══════════════════════════════════════════════════════════════════════════
  // PERCEPTION
  // ══════════════════════════════════════════════════════════════════════════
  _perceive(dt) {
    const a = this.actor;
    const p = this.player;
    const def = this.def;
    if (!p || !p.position || p.health <= 0) {
      this.canSee = false;
      this.awareness = damp(this.awareness, 0, 0.5, dt);
      return;
    }

    _v.copy(p.position);
    _v.y += p.eyeHeight !== undefined ? p.eyeHeight * 0.82 : 1.35;
    _v2.copy(a.position);
    _v2.y += def.eyeHeight;
    this.dist = _v2.distanceTo(_v);

    // ── view cone ────────────────────────────────────────────────────────
    const fwdX = -Math.sin(a.yaw), fwdZ = -Math.cos(a.yaw);
    let dx = p.position.x - a.position.x, dz = p.position.z - a.position.z;
    const flat = Math.hypot(dx, dz) || 1e-4;
    dx /= flat; dz /= flat;
    const cosAng = fwdX * dx + fwdZ * dz;
    const halfFov = Math.cos(def.fov * 0.5);
    const halfPeri = Math.cos(def.fovPeripheral * 0.5);
    const inCone = cosAng >= halfFov;
    const inPeri = cosAng >= halfPeri;
    // a soldier notices someone standing next to them regardless of facing
    const inBubble = this.dist < 3.2;

    // ── line of sight, staggered across frames by AISystem ───────────────
    let los = false;
    if ((inCone || inPeri || inBubble) && this.dist <= def.sightRange) {
      if (this.ai && this.ai.requestLOS) los = this.ai.requestLOS(a, _v2, _v);
      else los = true;
    }

    // ── detection rate ───────────────────────────────────────────────────
    let rate = 0;
    if (los) {
      const pSpeed = p.velocity ? Math.hypot(p.velocity.x, p.velocity.z) : 0;
      // 1 at point blank, tapering to ~0.18 at max sight range
      const distF = lerp(1.35, 0.16, smoothstep(this.dist / def.sightRange));
      // dead centre of the cone is much faster than the edge
      const angF = inBubble ? 1.15
        : inCone ? lerp(0.55, 1.0, clamp01((cosAng - halfFov) / (1 - halfFov)))
          : 0.30;                       // peripheral: motion only
      let stealth = 1;
      if (p.state === 'crouch' || p.state === 'slide') stealth *= 0.52;
      if (pSpeed < 0.35) stealth *= 0.60;               // standing still is hiding
      else stealth *= lerp(0.85, 1.55, clamp01(pSpeed / 6));
      if (this.ai && this.ai.playerInShadow) stealth *= 0.62;
      if (p.isADS) stealth *= 1.12;
      // peripheral vision only registers a moving target at all
      if (!inCone && !inBubble && pSpeed < 0.9) stealth *= 0.15;
      // shooting is not stealth
      if (this.ai && this.ai.playerFiringT > 0) stealth *= 2.6;
      rate = def.detectBase * distF * angF * stealth;
      // squad awareness bleeds over: if a mate is engaged, everyone looks harder
      const sq = a.squad;
      if (sq && sq.alerted) rate *= 1.55;
    }

    this.canSee = los;
    if (los) {
      this.timeSeen += dt;
      this.timeUnseen = 0;
      this.awareness = clamp01(this.awareness + rate * dt);
      // If we can SEE them we know where they are — belief-with-error is for
      // relayed and heard contacts, not for eyes. Gating this on the ENGAGED
      // threshold was a real bug: a merely suspicious soldier had no position to
      // orient on, so SEARCH sent it wandering off and it lost the contact it
      // was two tenths of a second from confirming.
      this.lkp.copy(p.position);
      if (p.velocity) this.lkpVel.copy(p.velocity);
      this.lkpAge = 0;
      this.hasLkp = true;
      if (this.awareness >= T_ENGAGED) this.sawEver = true;
    } else {
      this.timeSeen = 0;
      this.timeUnseen += dt;
      // decay is slow while engaged (they know you are there), fast when merely
      // suspicious — that hysteresis is what makes losing them feel earned
      const loseMul = this.band >= AWARE.ENGAGED ? 0.55 : this.band >= AWARE.SEARCHING ? 0.85 : 1.6;
      this.awareness = clamp01(this.awareness - def.loseRate * loseMul * dt);
    }

    // ── band with hysteresis ─────────────────────────────────────────────
    const aw = this.awareness;
    const prevBand = this.band;
    if (aw >= T_ENGAGED) this.band = AWARE.ENGAGED;
    else if (aw >= T_SEARCHING) this.band = this.band === AWARE.ENGAGED ? AWARE.ENGAGED : AWARE.SEARCHING;
    else if (aw >= T_SUSPICIOUS) this.band = aw > T_SEARCHING * 0.92 && prevBand >= AWARE.SEARCHING
      ? AWARE.SEARCHING : AWARE.SUSPICIOUS;
    else this.band = AWARE.UNAWARE;
    // dropping out of ENGAGED needs a real gap, not a flicker
    if (prevBand === AWARE.ENGAGED && this.band !== AWARE.ENGAGED && this.timeUnseen < 2.2) {
      this.band = AWARE.ENGAGED;
    }

    if (prevBand < AWARE.ENGAGED && this.band === AWARE.ENGAGED) {
      this.reactTimer = this.def.reaction * this.rng.range(0.85, 1.25);
      this.firstShotOfEngagement = true;
      this.aimConverge = 0;
      this.callout('spotted', true);
      if (a.squad) a.squad.onContact(a, this.lkp);
    }
    if (prevBand === AWARE.ENGAGED && this.band < AWARE.ENGAGED) this.callout('lost', false);

    // ── target static timer, for grenade decisions ───────────────────────
    if (los && p.velocity && Math.hypot(p.velocity.x, p.velocity.z) < 1.1) {
      this.targetStaticTime += dt;
    } else if (!los) {
      this.targetStaticTime += dt * 0.5;
    } else {
      this.targetStaticTime = 0;
    }

    if (this.reactTimer > 0) this.reactTimer -= dt;
    this.lkpAge += dt;
  }

  /** Sound events arrive here from AISystem. */
  onSound(pos, loudness, tag) {
    const a = this.actor;
    const d = a.position.distanceTo(pos);
    const heard = loudness * this.def.hearing;
    if (d > heard) return false;
    const strength = (1 - d / heard) * (tag === 'gunshot' ? 1.0 : tag === 'explosion' ? 1.0 : 0.55);
    // hearing raises awareness but never past SEARCHING on its own: you have to
    // be SEEN to be engaged, which is why flanking on sound alone works
    const cap = tag === 'gunshot' || tag === 'explosion' ? 0.82 : 0.62;
    if (this.awareness < cap) this.awareness = Math.min(cap, this.awareness + strength * 0.55);
    if (!this.hasLkp || this.lkpAge > 1.5) {
      // believe the SOUND's position, with error proportional to distance —
      // they investigate where the noise was, they do not teleport onto you
      const err = clamp(d * 0.10, 0.4, 3.5);
      this.lkp.set(
        pos.x + this.rng.gauss(0, err),
        pos.y,
        pos.z + this.rng.gauss(0, err),
      );
      this.lkpAge = 0;
      this.hasLkp = true;
    }
    return true;
  }

  /** Near-miss / incoming fire. */
  suppress(amount) {
    this.suppression = clamp01(this.suppression + amount / Math.max(0.2, this.def.suppressResist));
    if (this.awareness < 0.7) this.awareness = Math.min(0.7, this.awareness + amount * 0.35);
  }

  _decay(dt) {
    this.suppression = damp(this.suppression, 0, 0.85, dt);
    if (this.telegraph > 0) this.telegraph -= dt;
  }

  // ══════════════════════════════════════════════════════════════════════════
  // STATE SELECTION
  // ══════════════════════════════════════════════════════════════════════════
  _enter(st) {
    if (st === this.state) return;
    this.prevState = this.state;
    this.state = st;
    this.stateTime = 0;
    // entering a cover state resets the peek rhythm
    if (st === ST.IN_COVER) {
      this.peeking = false;
      this.peekTimer = this.rng.range(this.def.hideTime[0], this.def.hideTime[1]) * 0.5;
      this.peekSide = this.rng.chance(0.5) ? 1 : -1;
    }
    if (st === ST.GRENADE) this.throwT = 0;
    if (st === ST.MELEE) this.meleeT = 0;
  }

  _transition(dt) {
    const a = this.actor;
    const def = this.def;
    const st = this.state;

    // ── hard overrides, highest priority first ────────────────────────────
    if (this.reloadT >= 0) { this._enter(ST.RELOAD); return; }

    if (this.suppression > 0.72 && def.aggression < 0.85 && st !== ST.SUPPRESSED) {
      this._enter(ST.SUPPRESSED);
      this.callout('pinned', false);
      return;
    }
    if (st === ST.SUPPRESSED && this.suppression < 0.34) {
      this._enter(this.coverValid ? ST.IN_COVER : ST.TO_COVER);
      return;
    }
    if (st === ST.SUPPRESSED || st === ST.GRENADE || st === ST.MELEE) return;

    // badly hurt: break contact and find better ground
    if (def.retreatHealth > 0 && a.health < a.maxHealth * def.retreatHealth
        && this.band >= AWARE.SEARCHING && st !== ST.RETREAT
        && this.stateTime > 0.5) {
      this._enter(ST.RETREAT);
      this.callout('coverme', false);
      return;
    }

    // ── engaged ──────────────────────────────────────────────────────────
    if (this.band >= AWARE.ENGAGED) {
      if (this.engageDelay > 0) { this.engageDelay -= dt; }

      // melee rush for the aggressive archetype
      if (def.meleeRange > 0 && this.dist < def.meleeRange * 2.4 && this.canSee) {
        this._enter(ST.MELEE);
        this.callout('charge', false);
        return;
      }
      // grenade: player parked behind something for a while, at a throwable range
      if (this.grenadesLeft > 0 && this.targetStaticTime > 3.2
          && this.dist > 7.5 && this.dist < 30 && this.hasLkp
          && (!a.squad || a.squad.requestGrenade(a))) {
        this._enter(ST.GRENADE);
        return;
      }
      // role assignment from the squad blackboard
      if (this.role === 2 && def.flankWeight > 0.25) { this._enter(ST.FLANK); return; }
      if (def.id === 'marksman' && this.coverValid && this.dist > def.prefRangeMin) {
        this._enter(ST.HOLD_HIGH);
        return;
      }
      if (this.role === 1 && !this.canSee && this.hasLkp) { this._enter(ST.SUPPRESS); return; }

      if (this.coverValid) { this._enter(ST.IN_COVER); return; }
      // No cover claimed yet: go get one — unless we are an aggressive pusher
      // with a clean shot, or a recent search already told us there IS no cover
      // here.
      //
      // That last clause is load-bearing. Without it, a cover-loving archetype
      // standing in open ground oscillates TO_COVER -> (no cover found) ->
      // ENGAGE_OPEN -> TO_COVER every single brain tick, and because the
      // transition runs before the state body, the shooting state never actually
      // executes: the soldier stands in the open, silent, forever. The symptom
      // looks like broken gunnery; the cause is a starved state machine.
      if ((def.coverAffinity > 0.55 || !this.canSee) && this.aliveTime >= this.noCoverUntil) {
        this._enter(ST.TO_COVER);
        return;
      }
      this._enter(ST.ENGAGE_OPEN);
      return;
    }

    // ── searching / suspicious ───────────────────────────────────────────
    if (this.band === AWARE.SEARCHING) {
      if (st !== ST.SEARCH && st !== ST.INVESTIGATE) {
        this._enter(this.hasLkp && this.lkpAge < 8 ? ST.INVESTIGATE : ST.SEARCH);
      }
      return;
    }
    if (this.band === AWARE.SUSPICIOUS) {
      if (st !== ST.ALERT && st !== ST.INVESTIGATE) this._enter(ST.ALERT);
      return;
    }

    // ── calm ─────────────────────────────────────────────────────────────
    if (st !== ST.IDLE && st !== ST.PATROL) {
      this._enter(this.hasPatrol ? ST.PATROL : ST.IDLE);
    }
  }

  // ══════════════════════════════════════════════════════════════════════════
  // STATE BODIES
  // ══════════════════════════════════════════════════════════════════════════
  _runState(dt) {
    const it = this.intent;
    // reset the intent block each tick (fields, never reallocated)
    it.hasMove = false;
    it.moveSpeed = 0;
    it.crouch = false;
    it.hasFace = false;
    it.hasAim = false;
    it.hasLook = false;
    it.weaponUp = this.band >= AWARE.SUSPICIOUS ? 1 : 0.15;
    it.fire = false;
    it.reload = false;
    it.melee = false;
    it.peek = this.peek;
    it.cower = 0;

    switch (this.state) {
      case ST.IDLE: this._stIdle(dt); break;
      case ST.PATROL: this._stPatrol(dt); break;
      case ST.ALERT: this._stAlert(dt); break;
      case ST.INVESTIGATE: this._stInvestigate(dt); break;
      case ST.SEARCH: this._stSearch(dt); break;
      case ST.TO_COVER: this._stToCover(dt); break;
      case ST.IN_COVER: this._stInCover(dt); break;
      case ST.SUPPRESS: this._stSuppress(dt); break;
      case ST.FLANK: this._stFlank(dt); break;
      case ST.ENGAGE_OPEN: this._stEngageOpen(dt); break;
      case ST.RELOAD: this._stReload(dt); break;
      case ST.GRENADE: this._stGrenade(dt); break;
      case ST.MELEE: this._stMelee(dt); break;
      case ST.SUPPRESSED: this._stSuppressed(dt); break;
      case ST.RETREAT: this._stRetreat(dt); break;
      case ST.HOLD_HIGH: this._stHoldHigh(dt); break;
      default: break;
    }
  }

  _stIdle() {
    const it = this.intent;
    it.weaponUp = 0.1;
    // A sentry SWEEPS: the body turns, not just the head. Without this the view
    // cone is nailed to the spawn yaw and a player can stroll past 10 m off the
    // shoulder forever, which reads as blindness rather than as stealth.
    if (this.homeYaw === undefined) this.homeYaw = this.actor.yaw;
    const scan = Math.sin(this.aliveTime * 0.23 + this.actor.id * 1.7) * 0.95
      + Math.sin(this.aliveTime * 0.09 + this.actor.id) * 0.45;
    const yaw = this.homeYaw + scan;
    it.faceDir.set(-Math.sin(yaw), 0, -Math.cos(yaw));
    it.hasFace = true;
    _v.set(
      this.actor.position.x - Math.sin(yaw) * 8,
      this.actor.position.y + 1.5,
      this.actor.position.z - Math.cos(yaw) * 8,
    );
    it.lookAt.copy(_v); it.hasLook = true;
  }

  _stPatrol(dt) {
    const it = this.intent;
    it.weaponUp = 0.2;
    // scan while walking so the cone covers more than the direction of travel
    const scan = Math.sin(this.aliveTime * 0.6 + this.actor.id) * 0.75;
    _v.set(
      this.actor.position.x - Math.sin(this.actor.yaw + scan) * 9,
      this.actor.position.y + 1.5,
      this.actor.position.z - Math.cos(this.actor.yaw + scan) * 9,
    );
    it.lookAt.copy(_v); it.hasLook = true;
    if (!this.hasPatrol || this.actor.position.distanceTo(this.patrolTarget) < 1.2) {
      const nav = this.nav;
      if (nav) {
        const p = nav.randomWalkable(this.rng, this.actor.position, 22);
        if (p) { this.patrolTarget.copy(p); this.hasPatrol = true; this._requestPath(p); }
      }
    }
    this._followPath(it, 0.34);
    void dt;
  }

  _stAlert() {
    const it = this.intent;
    it.weaponUp = 1;
    it.moveSpeed = 0;
    // turn toward the disturbance and look hard
    const tgt = this.hasLkp ? this.lkp : null;
    if (tgt) {
      _v.copy(tgt); _v.y += 1.4;
      it.lookAt.copy(_v); it.hasLook = true;
      _v2.set(tgt.x - this.actor.position.x, 0, tgt.z - this.actor.position.z).normalize();
      it.faceDir.copy(_v2); it.hasFace = true;
    }
    // Do not go wandering while a contact is actively resolving in front of us:
    // hold, keep looking, and let awareness finish climbing.
    if (this.canSee) return;
    if (this.stateTime > 1.6 && this.hasLkp) this._enter(ST.INVESTIGATE);
  }

  _stInvestigate(dt) {
    const it = this.intent;
    it.weaponUp = 1;
    if (!this.hasLkp) { this._enter(ST.SEARCH); return; }
    if (this.stateTime < 0.1 || this.pathLen === 0) this._requestPath(this.lkp);
    this._followPath(it, this.def.aggression > 0.7 ? 0.62 : 0.42);
    _v.copy(this.lkp); _v.y += 1.4;
    it.lookAt.copy(_v); it.hasLook = true;
    it.aimAt.copy(_v); it.hasAim = true;
    // arrived and nothing here: start sweeping
    if (this.actor.position.distanceTo(this.lkp) < 2.4 || this.stateTime > 12) {
      this.callout('searching', false);
      this._enter(ST.SEARCH);
    }
    void dt;
  }

  _stSearch(dt) {
    const it = this.intent;
    it.weaponUp = 1;
    const nav = this.nav;
    // A live contact in view takes priority over sweeping: face it and hold.
    // Sweeping away from someone you can currently see is how an AI "forgets"
    // a target that is standing in front of it.
    if (this.canSee) {
      this.pathLen = 0;
      _v.copy(this.lkp); _v.y += 1.35;
      it.lookAt.copy(_v); it.hasLook = true;
      it.aimAt.copy(_v); it.hasAim = true;
      _v2.set(this.lkp.x - this.actor.position.x, 0, this.lkp.z - this.actor.position.z).normalize();
      it.faceDir.copy(_v2); it.hasFace = true;
      return;
    }
    // sweep outward from the last known position in widening legs, preferring
    // cover-adjacent cells: those are where a player actually hides
    if (this.pathLen === 0 || this.actor.position.distanceTo(this.searchPoint) < 1.6) {
      this.searchLeg++;
      const centre = this.hasLkp ? this.lkp : this.actor.position;
      let found = null;
      if (nav) {
        const r = 4 + this.searchLeg * 2.5;
        for (let tries = 0; tries < 6 && !found; tries++) {
          const p = nav.randomWalkable(this.rng, centre, Math.min(r, 26));
          if (p && p.distanceTo(this.actor.position) > 3) found = p;
        }
      }
      if (found) { this.searchPoint.copy(found); this._requestPath(found); }
      else this.awareness = Math.min(this.awareness, T_SEARCHING - 0.02);
    }
    this._followPath(it, 0.40);
    // look around while moving instead of staring at the path
    const scan = Math.sin(this.stateTime * 1.15 + this.actor.id) * 0.85;
    _v.set(
      this.actor.position.x - Math.sin(this.actor.yaw + scan) * 9,
      this.actor.position.y + 1.5,
      this.actor.position.z - Math.cos(this.actor.yaw + scan) * 9,
    );
    it.lookAt.copy(_v); it.hasLook = true;
    if (this.searchLeg > 7) this.awareness = Math.min(this.awareness, T_SUSPICIOUS * 0.9);
    void dt;
  }

  // ── moving to cover ───────────────────────────────────────────────────
  _stToCover(dt) {
    const it = this.intent;
    it.weaponUp = 1;
    if (!this.coverValid && this.pathCooldown <= 0) this._acquireCover();
    if (this.coverValid) {
      if (this.pathLen === 0 || this.pathGoal.distanceToSquared(this.coverPos) > 1.5) {
        this._requestPath(this.coverPos);
      }
      this._followPath(it, this.def.aggression > 0.7 ? 0.95 : 0.72);
      if (this.actor.position.distanceTo(this.coverPos) < 0.85) {
        this._enter(ST.IN_COVER);
        this.callout('movingup', false);
      }
    } else {
      // nowhere to hide: fight in the open, but keep moving laterally
      this._enter(ST.ENGAGE_OPEN);
    }
    this._aimAtBelief(it);
    void dt;
  }

  // ── the peek-and-shoot rhythm ─────────────────────────────────────────
  _stInCover(dt) {
    const it = this.intent;
    const def = this.def;
    it.weaponUp = 1;
    // hold the cover position
    if (this.actor.position.distanceTo(this.coverPos) > 0.6) {
      it.moveTo.copy(this.coverPos); it.hasMove = true; it.moveSpeed = 0.35;
    }
    // cover destroyed or flanked? re-evaluate
    if (!this._coverStillGood()) {
      this._releaseCover();
      this._enter(ST.TO_COVER);
      return;
    }

    this.peekTimer -= dt;
    const slot = this.attackSlot;
    if (this.peekTimer <= 0) {
      if (this.peeking) {
        this.peeking = false;
        this.peekTimer = this.rng.range(def.hideTime[0], def.hideTime[1]);
        // reposition sometimes, so the player cannot pre-aim one window
        if (this.rng.chance(def.repositionChance)) {
          this._releaseCover();
          this._enter(ST.TO_COVER);
          return;
        }
        this.peekSide = this.rng.chance(0.62) ? this.peekSide : -this.peekSide;
      } else if (slot && this.engageDelay <= 0) {
        this.peeking = true;
        this.peekTimer = this.rng.range(def.peekTime[0], def.peekTime[1]);
        this.aimConverge = 0;      // re-acquire every time they lean out
      } else {
        this.peekTimer = 0.3;      // waiting for a slot in the firing rhythm
      }
    }

    // lean out / tuck in
    const want = this.peeking ? this.peekSide : 0;
    this.peek = damp(this.peek, want, 7, dt);
    it.peek = this.peek;
    it.crouch = !this.peeking && (this.cover ? this.cover.crouch : false);
    if (this.cover && this.cover.crouch && !this.peeking) it.crouch = true;
    this._aimAtBelief(it);
    // only shoot while actually exposed
    if (this.peeking && this.canSee && Math.abs(this.peek) > 0.55) {
      this._gunnery(dt, it, false);
    } else if (this.peeking && !this.canSee && this.hasLkp && def.suppressor) {
      this._gunnery(dt, it, true);
    }
  }

  _stSuppress(dt) {
    const it = this.intent;
    it.weaponUp = 1;
    if (!this._coverStillGood()) { this._releaseCover(); this._enter(ST.TO_COVER); return; }
    if (this.actor.position.distanceTo(this.coverPos) > 0.7) {
      it.moveTo.copy(this.coverPos); it.hasMove = true; it.moveSpeed = 0.4;
    }
    this.peek = damp(this.peek, this.peekSide * 0.75, 6, dt);
    it.peek = this.peek;
    this._aimAtBelief(it);
    this._gunnery(dt, it, true);
    if (this.stateTime > 3.5) this.callout('suppressing', false);
    if (this.canSee && this.awareness >= T_ENGAGED && this.rng.chance(0.4)) this._enter(ST.IN_COVER);
  }

  _stFlank(dt) {
    const it = this.intent;
    it.weaponUp = 1;
    if (this.stateTime < 0.05) this.callout('flanking', true);
    if (!this.coverValid || this.pathLen === 0) {
      if (this.pathCooldown <= 0) this._acquireCover(true);
      if (this.coverValid) this._requestPath(this.coverPos);
    }
    this._followPath(it, 0.9);
    this._aimAtBelief(it);
    // shoot on the move if a clean shot presents itself
    if (this.canSee && this.dist < this.def.prefRangeMax) this._gunnery(dt, it, false);
    if (this.coverValid && this.actor.position.distanceTo(this.coverPos) < 1.0) {
      this._enter(ST.IN_COVER);
      this.role = 0;
    }
    if (this.stateTime > 14) { this.role = 0; this._enter(ST.TO_COVER); }
  }

  _stEngageOpen(dt) {
    const it = this.intent;
    const def = this.def;
    it.weaponUp = 1;
    // strafe: never stand still in the open
    const t = this.aliveTime * 0.8 + this.actor.id;
    const side = Math.sin(t) > 0 ? 1 : -1;
    if (this.hasLkp) {
      _v.set(this.lkp.x - this.actor.position.x, 0, this.lkp.z - this.actor.position.z);
      const d = _v.length() || 1;
      _v.multiplyScalar(1 / d);
      // close to preferred range, sidestep the rest
      const closing = d > def.prefRangeMax ? 1 : d < def.prefRangeMin ? -1 : 0;
      it.moveTo.set(
        this.actor.position.x + _v.x * closing * 4 - _v.z * side * 3,
        this.actor.position.y,
        this.actor.position.z + _v.z * closing * 4 + _v.x * side * 3,
      );
      it.hasMove = true;
      it.moveSpeed = def.aggression > 0.7 ? 0.85 : 0.5;
    }
    this._aimAtBelief(it);
    if (this.canSee) this._gunnery(dt, it, false);
    // keep trying for cover
    if (this.stateTime > 1.6 && this.pathCooldown <= 0) {
      this._acquireCover();
      if (this.coverValid) this._enter(ST.TO_COVER);
    }
  }

  _stReload() {
    const it = this.intent;
    it.weaponUp = 1;
    it.reload = true;
    // reload IN cover: if we are exposed, tuck first
    if (this.coverValid) {
      it.crouch = true;
      this.peek = damp(this.peek, 0, 9, 1 / 30);
      it.peek = this.peek;
      if (this.actor.position.distanceTo(this.coverPos) > 0.7) {
        it.moveTo.copy(this.coverPos); it.hasMove = true; it.moveSpeed = 0.5;
      }
    } else if (this.hasLkp) {
      // no cover: back away while reloading rather than stand and take it
      _v.set(this.actor.position.x - this.lkp.x, 0, this.actor.position.z - this.lkp.z).normalize();
      it.moveTo.set(
        this.actor.position.x + _v.x * 3.5, this.actor.position.y, this.actor.position.z + _v.z * 3.5,
      );
      it.hasMove = true; it.moveSpeed = 0.6;
    }
    this._aimAtBelief(it);
  }

  _stGrenade(dt) {
    const it = this.intent;
    it.weaponUp = 1;
    this.throwT += dt;
    if (this.coverValid && this.actor.position.distanceTo(this.coverPos) > 0.8) {
      it.moveTo.copy(this.coverPos); it.hasMove = true; it.moveSpeed = 0.4;
    }
    this._aimAtBelief(it);
    if (this.stateTime < 0.06) this.callout('grenade', true);
    this.actor.throwProgress = clamp01(this.throwT / 1.05);
    if (this.throwT >= 0.62 && !this._thrown) {
      this._thrown = true;
      this.actor.throwGrenade(this.lkp);
      this.grenadesLeft--;
    }
    if (this.throwT >= 1.05) {
      this._thrown = false;
      this.actor.throwProgress = -1;
      this._enter(this.coverValid ? ST.IN_COVER : ST.TO_COVER);
    }
  }

  _stMelee(dt) {
    const it = this.intent;
    const def = this.def;
    it.weaponUp = 1;
    this.meleeT += dt;
    if (this.hasLkp) {
      it.moveTo.copy(this.lkp); it.hasMove = true; it.moveSpeed = 1;
      _v.copy(this.lkp); _v.y += 1.3;
      it.aimAt.copy(_v); it.hasAim = true;
      it.lookAt.copy(_v); it.hasLook = true;
    }
    if (this.dist <= def.meleeRange) {
      it.melee = true;
    } else if (this.dist < def.meleeRange * 2.6 && this.canSee) {
      this._gunnery(dt, it, false);
    }
    if (this.dist > def.meleeRange * 3.2 || !this.canSee || this.meleeT > 6) {
      this._enter(ST.TO_COVER);
    }
  }

  _stSuppressed(dt) {
    const it = this.intent;
    it.weaponUp = 1;
    it.cower = clamp01(this.suppression * 1.2);
    it.crouch = true;
    this.peek = damp(this.peek, 0, 9, dt);
    it.peek = this.peek;
    if (this.coverValid && this.actor.position.distanceTo(this.coverPos) > 0.6) {
      it.moveTo.copy(this.coverPos); it.hasMove = true; it.moveSpeed = 0.55;
    } else if (!this.coverValid && this.pathCooldown <= 0) {
      this._acquireCover();
      if (this.coverValid) { it.moveTo.copy(this.coverPos); it.hasMove = true; it.moveSpeed = 0.8; }
    }
    this._aimAtBelief(it);
    // blind fire occasionally rather than doing literally nothing
    if (this.suppression < 0.55 && this.hasLkp && this.rng.chance(0.02)) {
      this._gunnery(dt, it, true);
    }
  }

  _stRetreat(dt) {
    const it = this.intent;
    it.weaponUp = 1;
    if (this.pathLen === 0 && this.pathCooldown <= 0) {
      // cover FURTHER from the threat than we are now
      const nav = this.nav;
      if (nav && this.hasLkp) {
        _v.set(this.actor.position.x - this.lkp.x, 0, this.actor.position.z - this.lkp.z).normalize();
        _v2.set(
          this.actor.position.x + _v.x * 10, this.actor.position.y, this.actor.position.z + _v.z * 10,
        );
        const c = this.ai ? this.ai.findCover(this.actor, this.lkp, _v2, 14) : null;
        if (c) { this._claim(c); this._requestPath(this.coverPos); }
        else this._requestPath(_v2);
      }
    }
    this._followPath(it, 1);
    this._aimAtBelief(it);
    if (this.stateTime > 5 || (this.coverValid && this.actor.position.distanceTo(this.coverPos) < 1)) {
      this._enter(ST.IN_COVER);
    }
  }

  _stHoldHigh(dt) {
    const it = this.intent;
    const def = this.def;
    it.weaponUp = 1;
    it.crouch = this.cover ? this.cover.crouch : false;
    if (this.actor.position.distanceTo(this.coverPos) > 0.6) {
      it.moveTo.copy(this.coverPos); it.hasMove = true; it.moveSpeed = 0.35;
    }
    if (!this._coverStillGood()) { this._releaseCover(); this._enter(ST.TO_COVER); return; }
    this.peek = damp(this.peek, this.canSee ? this.peekSide * 0.6 : 0, 4, dt);
    it.peek = this.peek;
    this._aimAtBelief(it);
    // the laser-dot telegraph: dot on, hold, then the shot breaks
    if (this.canSee && this.dist > def.prefRangeMin * 0.6) {
      if (!this.laserOn && this.shotTimer <= 0 && this.reactTimer <= 0) {
        this.laserOn = true;
        this.telegraph = def.laserTelegraph || 0.85;
      }
      if (this.laserOn && this.telegraph <= 0) {
        this._gunnery(dt, it, false);
        if (this.shotTimer > 0) { this.laserOn = false; }
      }
    } else {
      this.laserOn = false;
    }
    this.actor.laserActive = this.laserOn;
  }

  // ══════════════════════════════════════════════════════════════════════════
  // GUNNERY — aim error convergence, burst discipline, first-shot miss
  // ══════════════════════════════════════════════════════════════════════════
  _gunnery(dt, it, blind) {
    const def = this.def;
    const w = def.weapon;
    if (this.ammo <= 0) { this.beginReload(); return; }
    if (this.reactTimer > 0) return;
    if (this.engageDelay > 0) return;
    // THE PACING GATE. Enforced here rather than only at the cover-peek, because
    // otherwise every soldier who happened to be flanking, suppressing or caught
    // in the open ignored the cap and the "max 4 attackers" rule quietly did
    // nothing. Point-blank self-defence is exempt — being ignored by a man two
    // metres away is worse than being shot by him.
    if (!this.attackSlot && this.dist > 4.5 && this.state !== ST.MELEE) return;

    // Converge the aim cone: the longer you stay exposed, the tighter it gets.
    // A target that keeps MOVING actively un-converges it, so strafing is a real
    // defence rather than cosmetic — this is the single knob that decides whether
    // a firefight rewards movement or punishes it arbitrarily.
    const pl = this.player;
    let track = 1;
    if (pl && pl.velocity) {
      const psp = Math.hypot(pl.velocity.x, pl.velocity.z);
      track = 1 - clamp01(psp / 6.5) * 0.85;
      // lateral motion is much harder to track than closing/retreating
      if (psp > 0.5) {
        const fx = (pl.position.x - this.actor.position.x) / Math.max(0.5, this.dist);
        const fz = (pl.position.z - this.actor.position.z) / Math.max(0.5, this.dist);
        const along = Math.abs(pl.velocity.x * fx + pl.velocity.z * fz) / psp;
        track *= lerp(0.55, 1.0, along);      // pure strafe = worst case
      }
    }
    const conv = (blind ? 0.35 : 1) * track;
    this.aimConverge = clamp01(this.aimConverge + (dt / Math.max(0.15, def.aimTime)) * conv
      - (1 - track) * dt * 0.9);

    this.shotTimer -= dt;
    if (this.burstPause > 0) { this.burstPause -= dt; return; }
    if (this.burstLeft <= 0) {
      this.burstLeft = this.rng.int(w.burst[0], w.burst[1]);
    }
    if (this.shotTimer > 0) return;

    // fire
    const rpm = w.rpm * (blind ? 0.85 : 1);
    this.shotTimer = 60 / Math.max(40, rpm);
    this.burstLeft--;
    this.ammo--;
    it.fire = true;
    this.actor.fireShot(this._aimError(blind), blind);
    if (this.burstLeft <= 0) {
      this.burstPause = this.rng.range(w.burstPause[0], w.burstPause[1]);
      // partial reset: they have to re-acquire a little after every burst
      this.aimConverge *= 0.55;
      if (this.ai && this.ai.squadOf) this.ai.releaseAttackSlot(this.actor);
    }
    if (this.ammo <= 0) this.beginReload();
  }

  /**
   * Cone half-angle for this shot, in radians.
   * Converges from aimSpread0 to aimSpread1 over aimTime, penalised by range,
   * suppression and our own movement — and the opening shot of an engagement is
   * deliberately thrown wide so the player gets a warning crack before a hit.
   */
  _aimError(blind) {
    const def = this.def;
    let e = lerp(def.aimSpread0, def.aimSpread1, smoothstep(this.aimConverge));
    e *= def.weapon.spreadMul || 1;
    if (blind) e *= 3.4;
    if (this.firstShotOfEngagement) { e += def.firstShotMiss; this.firstShotOfEngagement = false; }
    e *= lerp(1, 1.5, this.suppression);
    e *= lerp(1, 1.35, clamp01(this.actor.speed / Math.max(0.5, def.speedRun)));
    // long shots are harder for everyone except the marksman
    e *= lerp(1, def.id === 'marksman' ? 1.15 : 1.9, clamp01(this.dist / def.sightRange));
    return e;
  }

  beginReload() {
    if (this.reloadT >= 0) return;
    this.reloadT = 0;
    this.callout('reloading', true);
  }

  _reload(dt) {
    if (this.reloadT < 0) return;
    this.reloadT += dt / Math.max(0.4, this.def.weapon.reload);
    this.actor.reloadProgress = this.reloadT;
    if (this.reloadT >= 1) {
      this.reloadT = -1;
      this.actor.reloadProgress = -1;
      this.ammo = this.def.weapon.mag;
      this.burstLeft = 0;
      this.burstPause = 0.25;
      this.aimConverge *= 0.4;
    }
  }

  /** Aim / look at the belief, not at the truth. */
  _aimAtBelief(it) {
    const p = this.player;
    if (this.canSee && p && p.position) {
      _v.copy(p.position);
      _v.y += (p.eyeHeight !== undefined ? p.eyeHeight : 1.6) * 0.78;
      it.aimAt.copy(_v); it.hasAim = true;
      it.lookAt.copy(_v); it.hasLook = true;
      this.aimPoint.copy(_v);
      this.aimValid = true;
    } else if (this.hasLkp) {
      // lead the last known position by the remembered velocity, decaying
      const lead = clamp(1.4 - this.lkpAge * 0.35, 0, 1.4);
      _v.set(
        this.lkp.x + this.lkpVel.x * lead,
        this.lkp.y + 1.25,
        this.lkp.z + this.lkpVel.z * lead,
      );
      it.aimAt.copy(_v); it.hasAim = true;
      it.lookAt.copy(_v); it.hasLook = true;
      this.aimPoint.copy(_v);
      this.aimValid = true;
    } else {
      this.aimValid = false;
    }
  }

  // ══════════════════════════════════════════════════════════════════════════
  // COVER
  // ══════════════════════════════════════════════════════════════════════════
  _acquireCover(flanking) {
    const threat = this.hasLkp ? this.lkp : null;
    if (!threat || !this.ai) return false;
    this.pathCooldown = 0.45;
    const c = this.ai.findCover(this.actor, threat, null, flanking ? 26 : 15, flanking);
    if (c) { this._claim(c); return true; }
    // remember that this spot has nothing usable, so we stop asking every tick
    this.noCoverUntil = this.aliveTime + 2.5;
    return false;
  }

  _claim(c) {
    this._releaseCover();
    this.cover = c;
    this.coverPos.copy(c.pos);
    this.coverValid = true;
    if (this.ai) this.ai.claimCover(this.actor, c);
  }

  _releaseCover() {
    if (this.cover && this.ai) this.ai.releaseCover(this.actor, this.cover);
    this.cover = null;
    this.coverValid = false;
    this.pathLen = 0;
  }

  /** Is our cover still between us and the threat, and still standing? */
  _coverStillGood() {
    if (!this.coverValid || !this.cover) return false;
    if (!this.hasLkp) return true;
    const nav = this.nav;
    if (!nav) return true;
    // sample only occasionally: this is a LOS query and they are budgeted
    if ((this.actor.id + this.ai.frame) % 6 !== 0) return this._coverGoodCache !== false;
    _v.set(this.coverPos.x, this.coverPos.y + (this.cover.crouch ? 0.95 : 1.55), this.coverPos.z);
    _v2.set(this.lkp.x, this.lkp.y + 1.5, this.lkp.z);
    const exposed = nav.isVisible(_v, _v2);
    // the cover's face must still point roughly at the threat, or we are flanked
    let dx = this.lkp.x - this.coverPos.x, dz = this.lkp.z - this.coverPos.z;
    const l = Math.hypot(dx, dz) || 1;
    const facing = (this.cover.nrm.x * dx + this.cover.nrm.z * dz) / l;
    this._coverGoodCache = !exposed && facing > 0.05;
    return this._coverGoodCache;
  }

  // ══════════════════════════════════════════════════════════════════════════
  // PATHING (requests are queued and time-sliced by AISystem)
  // ══════════════════════════════════════════════════════════════════════════
  _requestPath(goal) {
    if (this.pathPending) return;
    if (this.pathCooldown > 0) return;
    this.pathGoal.copy(goal);
    this.pathPending = true;
    this.pathCooldown = 0.35;
    if (this.ai) this.ai.requestPath(this.actor, goal);
  }

  /** AISystem calls this when a queued query completes. */
  onPath(points) {
    this.pathPending = false;
    this.pathLen = 0;
    this.pathIndex = 0;
    if (!points || points.length === 0) {
      this.pathFailures++;
      return;
    }
    this.pathFailures = 0;
    // copy into the preallocated buffer, growing it once if needed
    for (let i = 0; i < points.length; i++) {
      if (!this.path[i]) this.path[i] = new THREE.Vector3();
      this.path[i].copy(points[i]);
    }
    this.pathLen = points.length;
    // skip the first node if we are already standing on it
    if (this.pathLen > 1 && this.actor.position.distanceTo(this.path[0]) < 0.5) this.pathIndex = 1;
  }

  _followPath(it, speed) {
    if (this.pathLen === 0) {
      if (this.pathPending) return;
      // no path: steer straight at the goal so we never freeze
      if (this.hasLkp && this.state !== ST.IDLE) {
        it.moveTo.copy(this.pathGoal.lengthSq() > 0 ? this.pathGoal : this.lkp);
        it.hasMove = true;
        it.moveSpeed = speed * 0.6;
      }
      return;
    }
    let node = this.path[this.pathIndex];
    const a = this.actor;
    let dx = node.x - a.position.x, dz = node.z - a.position.z;
    let d2 = dx * dx + dz * dz;
    const arrive = 0.55 * 0.55;
    while (d2 < arrive && this.pathIndex < this.pathLen - 1) {
      this.pathIndex++;
      node = this.path[this.pathIndex];
      dx = node.x - a.position.x; dz = node.z - a.position.z;
      d2 = dx * dx + dz * dz;
    }
    it.moveTo.copy(node);
    it.hasMove = true;
    it.moveSpeed = speed;
    // slow down for the last node so they stop cleanly instead of overshooting
    if (this.pathIndex === this.pathLen - 1 && d2 < 2.2) {
      it.moveSpeed = speed * clamp01(Math.sqrt(d2) / 1.5);
      if (d2 < arrive) { this.pathLen = 0; it.hasMove = false; it.moveSpeed = 0; }
    }
  }

  _stuckCheck(dt) {
    const a = this.actor;
    const moved = a.position.distanceTo(this.lastPos);
    this.lastPos.copy(a.position);
    const wants = this.intent.hasMove && this.intent.moveSpeed > 0.15;
    if (wants && moved < 0.02 * dt * 60) this.stuckTimer += dt;
    else this.stuckTimer = Math.max(0, this.stuckTimer - dt * 2);
    if (this.stuckTimer > 1.1) {
      this.stuckTimer = 0;
      this.pathLen = 0;
      this.pathCooldown = 0;
      this._releaseCover();
      // nudge the goal so the next A* takes a different route
      if (this.hasLkp) {
        this.lkp.x += this.rng.range(-2, 2);
        this.lkp.z += this.rng.range(-2, 2);
      }
    }
  }

  // ══════════════════════════════════════════════════════════════════════════
  // callouts
  // ══════════════════════════════════════════════════════════════════════════
  callout(tag, important) {
    if (!important && this.calloutCooldown > 0) return;
    this.calloutCooldown = important ? 0.8 : 2.4;
    const sq = this.actor.squad;
    if (sq && !sq.allowCallout(tag, important)) return;
    this.ctx.events?.emit('ai:callout', {
      actor: this.actor,
      tag,
      archetype: this.def.id,
      position: this.actor.position,
      distance: this.dist,
    });
  }

  /** One-line state dump. `__BLACKOUT.ai.actors[0].brain.debugLine()` */
  debugLine() {
    return `#${this.actor.id} ${this.def.id} ${ST_NAME[this.state]}`
      + ` aw=${this.awareness.toFixed(2)}(${this.band})`
      + ` see=${this.canSee ? 'Y' : 'n'} d=${this.dist.toFixed(1)}`
      + ` lkp=${this.hasLkp ? this.lkpAge.toFixed(1) + 's' : '-'}`
      + ` sup=${this.suppression.toFixed(2)} ammo=${this.ammo}`
      + ` cov=${this.coverValid ? 'Y' : 'n'} role=${this.role}`
      + ` slot=${this.attackSlot ? 'Y' : 'n'} path=${this.pathIndex}/${this.pathLen}`;
  }
}

// fields that must exist before the first tick
Brain.prototype.reloadT = -1;
Brain.prototype.throwT = 0;
Brain.prototype.meleeT = 0;
Brain.prototype._thrown = false;
Brain.prototype._coverGoodCache = true;
Brain.prototype.noCoverUntil = 0;
Brain.prototype.homeYaw = undefined;

export { T_SUSPICIOUS, T_SEARCHING, T_ENGAGED };

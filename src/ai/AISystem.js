// ---------------------------------------------------------------------------
// src/ai/AISystem.js — spawner, squad director and the AI budget manager.
//
// This module exists to do three things the individual brains cannot:
//
// 1. SQUAD COORDINATION. A lightweight blackboard per squad: a shared last-known
//    position, role assignment (1-2 suppress while 1-2 flank), a COVER CLAIM
//    registry so two soldiers never walk to the same sandbag, and — the single
//    most important pacing control in the whole AI — a cap on simultaneous
//    attackers with a staggered queue. A firefight where everyone shoots at once
//    is a wall of damage; a firefight where three shoot and the rest manoeuvre is
//    a designed encounter.
//
// 2. BUDGET. Expensive work is time-sliced with hard per-frame caps:
//      pathfinding   <= 2 A* queries per frame, FIFO request queue
//      line of sight <= 8 segment queries per frame, cached per actor
//      brain ticks   10-14 Hz per actor, phase-offset so they never bunch
//      animation     full rate < 25 m, 30 Hz < 60 m, 6 Hz beyond
//    Nothing here allocates inside a tick.
//
// 3. GLOBAL STIMULI. Sound propagation, player-in-shadow evaluation, grenade
//    detonation, corpse lifetime and dropped-weapon pooling.
// ---------------------------------------------------------------------------

import * as THREE from 'three';
import { clamp01 } from '../core/mathx.js';
import { makeRNG } from '../core/rng.js';
import { Actor } from './Actor.js';
import { AWARE, ST } from './Brain.js';
import { ARCHETYPES, resolveDef, pickArchetype } from './definitions.js';
import { disposeCharacterCaches } from './CharacterModel.js';

const MASK_WORLD = 1;
const MASK_PLAYER = 4;

const _v = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _v3 = new THREE.Vector3();

const CORPSE_LIFETIME = 25;
const CORPSE_SINK = 2.2;

// ══════════════════════════════════════════════════════════════════════════════
// Squad — the blackboard
// ══════════════════════════════════════════════════════════════════════════════
class Squad {
  constructor(ai, id) {
    this.ai = ai;
    this.id = id;
    this.members = [];
    this.lkp = new THREE.Vector3();
    this.hasLkp = false;
    this.lkpTime = -999;
    this.alerted = false;
    this.alertTime = -999;
    this.maxAttackers = 3;
    this.attackers = [];
    this.grenadeCooldown = 6;
    this.calloutTimes = Object.create(null);
    this.roleTimer = 0;
    this.downed = 0;
  }

  add(actor) {
    if (this.members.indexOf(actor) < 0) this.members.push(actor);
    actor.squad = this;
  }

  remove(actor) {
    const i = this.members.indexOf(actor);
    if (i >= 0) this.members.splice(i, 1);
    const j = this.attackers.indexOf(actor);
    if (j >= 0) this.attackers.splice(j, 1);
    if (actor.squad === this) actor.squad = null;
  }

  get aliveCount() {
    let n = 0;
    for (let i = 0; i < this.members.length; i++) if (this.members[i].alive) n++;
    return n;
  }

  /** A member has made visual contact: share the belief with everyone. */
  onContact(actor, pos) {
    const t = this.ai.time;
    this.lkp.copy(pos);
    this.hasLkp = true;
    this.lkpTime = t;
    if (!this.alerted) {
      this.alerted = true;
      this.alertTime = t;
      // STAGGERED ENGAGEMENT: the squad does not open fire as one. Each member
      // gets an increasing delay, so the player hears the contact call, then one
      // rifle, then another — a rhythm instead of a volley.
      let k = 0;
      for (let i = 0; i < this.members.length; i++) {
        const m = this.members[i];
        if (!m.alive || m === actor) continue;
        m.brain.engageDelay = 0.35 + k * this.ai.rng.range(0.35, 0.8);
        k++;
      }
    }
    // Squadmates inherit the belief WITH ERROR rather than a perfect copy: a
    // relayed contact is "he's by the truck", not a GPS fix.
    for (let i = 0; i < this.members.length; i++) {
      const m = this.members[i];
      if (!m.alive || m === actor) continue;
      const b = m.brain;
      if (!b.hasLkp || b.lkpAge > 1.0) {
        b.lkp.set(pos.x + this.ai.rng.gauss(0, 1.6), pos.y, pos.z + this.ai.rng.gauss(0, 1.6));
        b.lkpAge = 0;
        b.hasLkp = true;
        if (b.awareness < 0.7) b.awareness = 0.7;
      }
    }
  }

  onMemberHit(actor, dmg) {
    if (!this.alerted) {
      this.alerted = true;
      this.alertTime = this.ai.time;
    }
    void actor; void dmg;
  }

  onMemberDown(actor) {
    this.downed++;
    const j = this.attackers.indexOf(actor);
    if (j >= 0) this.attackers.splice(j, 1);
    // "man down" is the highest-value callout in the game for perceived
    // intelligence: it tells the player their kill was noticed.
    actor.brain.callout('mandown', true);
    for (let i = 0; i < this.members.length; i++) {
      const m = this.members[i];
      if (!m.alive || m === actor) continue;
      m.brain.suppress(0.3);
      if (!m.brain.hasLkp && actor.brain.hasLkp) {
        m.brain.lkp.copy(actor.brain.lkp);
        m.brain.hasLkp = true;
        m.brain.lkpAge = 0;
        m.brain.awareness = Math.max(m.brain.awareness, 0.62);
      }
    }
  }

  /** One grenade per squad per 12 s: two at once is a coin flip, not a threat. */
  requestGrenade() {
    if (this.grenadeCooldown > 0) return false;
    this.grenadeCooldown = 12;
    return true;
  }

  /** Squad-level dedupe: three men do not shout "reloading" in unison. */
  allowCallout(tag, important) {
    const t = this.ai.time;
    const last = this.calloutTimes[tag];
    const gap = important ? 1.2 : 3.5;
    if (last !== undefined && t - last < gap) return false;
    this.calloutTimes[tag] = t;
    return true;
  }

  /**
   * Role assignment, 2 Hz.
   *
   * Heavies and marksmen fix the player with suppressive fire; the mobile
   * archetypes are pushed out to take an angle. This is what stops four
   * soldiers queueing down the same corridor.
   */
  updateRoles(dt) {
    if (this.grenadeCooldown > 0) this.grenadeCooldown -= dt;
    this.roleTimer -= dt;
    if (this.roleTimer > 0) return;
    this.roleTimer = 0.5;

    if (!this.alerted) {
      for (let i = 0; i < this.members.length; i++) this.members[i].brain.role = 0;
      return;
    }

    let nFlank = 0;
    const live = this.aliveCount;
    const wantFlank = live >= 3 ? 2 : live >= 2 ? 1 : 0;
    for (let i = 0; i < this.members.length; i++) {
      const m = this.members[i];
      if (!m.alive) continue;
      const b = m.brain;
      if (b.band < AWARE.SEARCHING) { b.role = 0; continue; }
      if (m.def.id === 'marksman' || m.def.id === 'heavy') { b.role = 1; continue; }
      if (nFlank < wantFlank && m.def.flankWeight > 0.4 && b.dist > 6) { b.role = 2; nFlank++; }
      else b.role = 1;
    }

    // ── ATTACKER SLOTS ────────────────────────────────────────────────────
    // Cap how many soldiers may be in their shooting window at once. The rest
    // stay tucked and wait, which turns simultaneous fire into a sequence the
    // player can read and answer.
    for (let i = this.attackers.length - 1; i >= 0; i--) {
      const a = this.attackers[i];
      if (!a.alive || a.brain.band < AWARE.ENGAGED) this.attackers.splice(i, 1);
    }
    // The per-squad cap is not enough on its own: three squads of three each
    // honouring their own cap still puts nine rifles on the player at once. The
    // GLOBAL cap is the real pacing control — it is what makes a twenty-enemy
    // encounter feel choreographed instead of like walking into a firing line.
    const globalRoom = this.ai.maxGlobalAttackers - this.ai.countAttackers(this);
    const cap = Math.max(
      this.attackers.length > 0 ? 1 : 0,
      Math.min(this.maxAttackers, Math.max(1, Math.ceil(live * 0.6)), globalRoom),
    );
    for (let i = 0; i < this.members.length; i++) {
      const m = this.members[i];
      if (m.alive) m.brain.attackSlot = this.attackers.indexOf(m) >= 0;
    }
    while (this.attackers.length < cap) {
      let best = null, bestT = -1;
      for (let i = 0; i < this.members.length; i++) {
        const m = this.members[i];
        if (!m.alive || m.brain.attackSlot) continue;
        if (m.brain.band < AWARE.ENGAGED || m.brain.engageDelay > 0) continue;
        const w = m.brain.stateTime + (m.brain.canSee ? 1.5 : 0);
        if (w > bestT) { bestT = w; best = m; }
      }
      if (!best) break;
      this.attackers.push(best);
      best.brain.attackSlot = true;
    }
  }

  releaseAttacker(actor) {
    const j = this.attackers.indexOf(actor);
    if (j >= 0) {
      this.attackers.splice(j, 1);
      actor.brain.attackSlot = false;
    }
  }
}

// ══════════════════════════════════════════════════════════════════════════════
// AISystem
// ══════════════════════════════════════════════════════════════════════════════
export class AISystem {
  constructor(ctx) {
    this.ctx = ctx;
    this.order = 30;
    this.actors = [];
    this.alive = 0;
    this.frame = 0;
    this.time = 0;

    this.root = new THREE.Group();
    this.root.name = 'ai';

    // Derived from ctx.rng once, then independent: the AI stays deterministic for
    // a given seed without its draw order being coupled to however many numbers
    // the VFX system happened to consume this frame.
    const seed = (ctx.rng && ctx.rng.int) ? ctx.rng.int(1, 0x7ffffffe) : 1337;
    this.rng = makeRNG(seed ^ 0xa1a1);
    this._streamSeed = (seed ^ 0x5eed) >>> 0;

    this.squads = [];
    this._squadSeq = 0;

    // cover claims: coverPoint.node -> actor
    this.coverClaims = new Map();
    this._coverScratch = [];

    // path request queue (FIFO, capped per frame)
    this.pathQueue = [];
    this.pathsPerFrame = 2;
    this.pathStats = { requested: 0, served: 0, failed: 0, ms: 0 };
    this._lastPathMs = 0;
    this._pathSkip = 0;

    // LOS budget
    // Global ceiling on how many soldiers may be shooting at the player at the
    // same instant, across ALL squads. Raise it for a harder game; this is the
    // single most effective difficulty knob in the system.
    this.maxGlobalAttackers = 4;

    this.losPerFrame = 8;
    this._losBudget = 8;
    this._losCache = new Map();
    this.losStats = { queries: 0, cached: 0 };

    // global stimuli
    this.playerInShadow = false;
    this._shadowTimer = 0;
    this.playerFiringT = 0;

    this.grenades = [];
    this._pickupPool = [];

    this.stats = {
      actors: 0, alive: 0, brainTicks: 0, animUpdates: 0,
      pathQueries: 0, losQueries: 0, ragdolls: 0, msBrain: 0, msAnim: 0,
    };
    this._msBrainAcc = 0;
    this._msAnimAcc = 0;
    this._perfN = 0;

    this._onWeaponFire = this._onWeaponFire.bind(this);
    this._onExplosion = this._onExplosion.bind(this);
    this._onFootstep = this._onFootstep.bind(this);
    this._onHitSurface = this._onHitSurface.bind(this);
    this._onGrenade = this._onGrenade.bind(this);
  }

  init() {
    this.ctx.scene?.add(this.root);
    const ev = this.ctx.events;
    if (ev) {
      ev.on('weapon:fire', this._onWeaponFire);
      ev.on('explosion', this._onExplosion);
      ev.on('player:footstep', this._onFootstep);
      ev.on('hit:surface', this._onHitSurface);
      ev.on('grenade:thrown', this._onGrenade);
      // GameDirector owns encounter pacing and will normally call spawn() itself.
      // This is a non-conflicting fallback: if the round starts and nobody has
      // spawned anything, populate the level's authored spawn points so the map
      // is never empty. If the director did spawn, actors.length > 0 and we do
      // nothing.
      this._onGameStart = () => {
        if (this.actors.length === 0) this.spawnLevelEnemies();
      };
      ev.on('game:start', this._onGameStart);
    }
  }

  /** A per-actor deterministic sub-stream. */
  makeStream() {
    this._streamSeed = (Math.imul(this._streamSeed, 1664525) + 1013904223) >>> 0;
    return makeRNG(this._streamSeed);
  }

  // ══════════════════════════════════════════════════════════════════════════
  // SPAWNING
  // ══════════════════════════════════════════════════════════════════════════
  /**
   * @param {object|string} def archetype id, archetype object or partial override
   * @param {THREE.Vector3} pos feet position
   * @param {number} yaw
   * @param {object} [opts] { squad }
   */
  spawn(def, pos, yaw, opts) {
    const d = resolveDef(def || pickArchetype(this.rng));
    const actor = new Actor(this.ctx, this, d);
    _v.copy(pos || _v3.set(0, 0, 0));
    const nav = this.ctx.level && this.ctx.level.navMesh;
    if (nav && nav.heightAt) {
      const h = nav.heightAt(_v.x, _v.z, _v.y);
      if (h !== null && Math.abs(h - _v.y) < 1.6) _v.y = h + 0.02;
    }
    actor.spawn(_v, yaw || 0);
    // phase-offset the brain so twenty brains never tick on the same frame
    actor._brainAccum = this.rng() / d.brainHz;
    actor._brainPeriod = 1 / d.brainHz;
    actor._animAccum = 0;
    this.actors.push(actor);

    let squad = opts && opts.squad;
    if (typeof squad === 'number') squad = this.squads[squad];
    if (!squad) squad = this._squadNear(_v);
    squad.add(actor);

    this.alive++;
    this.stats.actors = this.actors.length;
    this.ctx.events?.emit('actor:spawn', { actor, archetype: d.id, position: actor.position });
    return actor;
  }

  /** Spawn everything the level authored. */
  spawnLevelEnemies(limit) {
    const spawns = this.ctx.level?.spawns?.enemies;
    if (!spawns) return 0;
    const n = limit === undefined ? spawns.length : Math.min(limit, spawns.length);
    for (let i = 0; i < n; i++) this.spawn(pickArchetype(this.rng), spawns[i].pos, spawns[i].yaw);
    return n;
  }

  /** Squads are geographic: soldiers within 22 m fight together. */
  _squadNear(pos) {
    for (let i = 0; i < this.squads.length; i++) {
      const sq = this.squads[i];
      if (sq.members.length >= 4) continue;
      for (let k = 0; k < sq.members.length; k++) {
        if (sq.members[k].position.distanceTo(pos) < 22) return sq;
      }
    }
    const sq = new Squad(this, this._squadSeq++);
    this.squads.push(sq);
    return sq;
  }

  squadOf(actor) { return actor.squad; }

  /** Attackers currently holding a firing slot, excluding one squad. */
  countAttackers(exclude) {
    let n = 0;
    for (let i = 0; i < this.squads.length; i++) {
      const sq = this.squads[i];
      if (sq === exclude) continue;
      for (let k = 0; k < sq.attackers.length; k++) if (sq.attackers[k].alive) n++;
    }
    return n;
  }

  // ══════════════════════════════════════════════════════════════════════════
  // FRAME
  // ══════════════════════════════════════════════════════════════════════════
  fixedUpdate(dt) {
    this.time += dt;
    if (this.playerFiringT > 0) this.playerFiringT -= dt;
    const list = this.actors;
    for (let i = 0; i < list.length; i++) {
      const a = list[i];
      if (!a.removed) a.fixedUpdate(dt);
    }
    this._stepGrenades(dt);
  }

  update(dt) {
    this.frame++;
    const t0 = now();

    this._updateLOD();
    this._updateShadow(dt);
    for (let i = 0; i < this.squads.length; i++) this.squads[i].updateRoles(dt);

    // ── brains, phase-offset and rate-limited ──────────────────────────────
    this._losBudget = this.losPerFrame;
    let ticks = 0;
    const list = this.actors;
    for (let i = 0; i < list.length; i++) {
      const a = list[i];
      if (a.removed || !a.alive) continue;
      const period = a._brainPeriod * (a.lodLevel === 0 ? 1 : a.lodLevel === 1 ? 1.8 : 3.5);
      a._brainAccum += dt;
      if (a._brainAccum >= period) {
        const bdt = a._brainAccum;
        a._brainAccum = 0;
        a.brain.tick(bdt);
        ticks++;
      }
    }
    const t1 = now();

    this._servePaths();
    const t2 = now();

    // ── animation ──────────────────────────────────────────────────────────
    let anims = 0;
    for (let i = 0; i < list.length; i++) {
      const a = list[i];
      if (a.removed) continue;
      if (!a.alive || a.lodLevel === 0) { a.animate(dt); anims++; continue; }
      a._animAccum += dt;
      const want = a.lodLevel === 1 ? 1 / 30 : 1 / 6;
      if (a._animAccum >= want) {
        a.animate(a._animAccum);
        a._animAccum = 0;
        anims++;
      }
    }
    const t3 = now();

    this._updateCorpses(dt);
    this._updateLasers();

    this._msBrainAcc += (t2 - t0);
    this._msAnimAcc += (t3 - t2);
    if (++this._perfN >= 30) {
      this.stats.msBrain = this._msBrainAcc / this._perfN;
      this.stats.msAnim = this._msAnimAcc / this._perfN;
      this._msBrainAcc = 0; this._msAnimAcc = 0; this._perfN = 0;
    }
    this.stats.brainTicks = ticks;
    this.stats.animUpdates = anims;
    this.stats.alive = this.alive;
    this.stats.actors = this.actors.length;
    void t1;
  }

  // ── LOD by camera distance ───────────────────────────────────────────────
  _updateLOD() {
    const cam = this.ctx.camera;
    if (!cam) return;
    _v.setFromMatrixPosition(cam.matrixWorld);
    const list = this.actors;
    for (let i = 0; i < list.length; i++) {
      const a = list[i];
      if (a.removed) continue;
      const d = a.position.distanceTo(_v);
      a.distToCamera = d;
      const lvl = d < 25 ? 0 : d < 60 ? 1 : 2;
      if (lvl !== a.lodLevel) {
        a.lodLevel = lvl;
        a.model.setLOD(lvl);
        a._moveStep = lvl === 0 ? 1 / 60 : lvl === 1 ? 1 / 40 : 1 / 24;
      }
    }
  }

  /**
   * Is the player standing in shade? One raycast toward the sun every 0.6 s,
   * shared by every brain, instead of twenty per frame.
   */
  _updateShadow(dt) {
    this._shadowTimer -= dt;
    if (this._shadowTimer > 0) return;
    this._shadowTimer = 0.6;
    const pl = this.ctx.player;
    const lvl = this.ctx.level;
    if (!pl || !pl.position || !lvl || !lvl.sunDir) { this.playerInShadow = false; return; }
    _v.set(pl.position.x, pl.position.y + 1.2, pl.position.z);
    _v2.copy(lvl.sunDir).multiplyScalar(-1).normalize();
    const ph = this.ctx.physics;
    if (ph && ph.raycast) this.playerInShadow = ph.raycast(_v, _v2, 60, MASK_WORLD) !== null;
    else if (lvl.navMesh) {
      _v3.copy(_v).addScaledVector(_v2, 40);
      this.playerInShadow = !lvl.navMesh.isVisible(_v, _v3);
    }
  }

  // ══════════════════════════════════════════════════════════════════════════
  // LOS BUDGET
  // ══════════════════════════════════════════════════════════════════════════
  /**
   * Brains call this instead of hitting NavGrid directly. Results are cached per
   * actor for a short window and the number of fresh segment tests per frame is
   * capped, so twenty soldiers cost eight LOS queries a frame, not twenty.
   */
  requestLOS(actor, from, to) {
    let e = this._losCache.get(actor);
    if (!e) { e = { result: false, time: -99 }; this._losCache.set(actor, e); }
    const maxAge = actor.lodLevel === 0 ? 0.08 : actor.lodLevel === 1 ? 0.18 : 0.34;
    if (this.time - e.time < maxAge || this._losBudget <= 0) {
      this.losStats.cached++;
      return e.result;
    }
    this._losBudget--;
    this.losStats.queries++;
    const nav = this.ctx.level && this.ctx.level.navMesh;
    let r = true;
    if (nav && nav.isVisible) r = nav.isVisible(from, to);
    else if (this.ctx.physics && this.ctx.physics.isVisible) {
      r = this.ctx.physics.isVisible(from, to, MASK_WORLD);
    }
    e.result = r;
    e.time = this.time;
    return r;
  }

  // ══════════════════════════════════════════════════════════════════════════
  // PATHFINDING QUEUE
  // ══════════════════════════════════════════════════════════════════════════
  requestPath(actor, goal) {
    // one outstanding request per actor: replace rather than pile up
    for (let i = 0; i < this.pathQueue.length; i++) {
      if (this.pathQueue[i].actor === actor) { this.pathQueue[i].goal.copy(goal); return; }
    }
    this.pathQueue.push({ actor, goal: goal.clone() });
    this.pathStats.requested++;
  }

  _servePaths() {
    const nav = this.ctx.level && this.ctx.level.navMesh;
    let served = 0;
    const t0 = now();
    // ADAPTIVE THROTTLE. An A* to an unreachable goal falls back to a linear scan
    // over every nav node, which on a big grid is a 20-30 ms frame — a visible
    // hitch. So the budget for this frame is whatever the last serve earned:
    // after an expensive query we drop to one, and if it was really bad we skip a
    // frame entirely. Paths are never urgent enough to be worth a stutter.
    if (this._pathSkip > 0) { this._pathSkip--; return; }
    const budget = this._lastPathMs > 8 ? 1 : this._lastPathMs > 3 ? 1 : this.pathsPerFrame;
    while (this.pathQueue.length && served < budget) {
      const req = this.pathQueue.shift();
      const a = req.actor;
      if (!a || a.removed || !a.alive) continue;
      served++;
      let pts = null;
      if (nav && nav.path) {
        try { pts = nav.path(a.position, req.goal); } catch (err) { pts = null; }
      }
      if (pts && pts.length) this.pathStats.served++; else this.pathStats.failed++;
      a.brain.onPath(pts);
    }
    const ms = now() - t0;
    this.pathStats.ms = ms;
    this._lastPathMs = ms;
    if (ms > 10) this._pathSkip = 3;
    else if (ms > 5) this._pathSkip = 1;
    this.stats.pathQueries = served;
    this.stats.losQueries = this.losPerFrame - this._losBudget;
  }

  // ══════════════════════════════════════════════════════════════════════════
  // COVER: scoring, claiming, flank angles
  // ══════════════════════════════════════════════════════════════════════════
  /**
   * Best UNCLAIMED cover point for `actor` against `threat`.
   *
   * Scored on: does it actually break line of sight (hard requirement), how well
   * its face points at the threat, how close it sits to the archetype's
   * preferred engagement range, walking distance, standing vs crouch-only — and,
   * when `flanking` is set, a strong bonus for an approach ANGLE that differs
   * from whatever the rest of the squad already occupies. That last term is the
   * whole reason a squad spreads out instead of stacking one lane.
   *
   * LOS tests inside the search are hard-capped, because paying for 300 of them
   * in one frame is exactly the spike this system exists to avoid.
   */
  findCover(actor, threat, biasPoint, radius, flanking) {
    const nav = this.ctx.level && this.ctx.level.navMesh;
    if (!nav || !nav.coverPointsNear) return null;
    const list = this._coverScratch;
    list.length = 0;
    nav.coverPointsNear(biasPoint || actor.position, radius || 15, list);
    if (!list.length) return null;

    const def = actor.def;
    const prefMid = (def.prefRangeMin + def.prefRangeMax) * 0.5;

    // mean bearing the squad already occupies, so a flanker can avoid it
    let sqBearing = 0, sqN = 0;
    const squad = actor.squad;
    if (squad) {
      for (let i = 0; i < squad.members.length; i++) {
        const m = squad.members[i];
        if (!m.alive || m === actor) continue;
        sqBearing += Math.atan2(m.position.x - threat.x, m.position.z - threat.z);
        sqN++;
      }
      if (sqN) sqBearing /= sqN;
    }

    // Pass 1 scores everything geometrically and keeps the top candidates;
    // pass 2 pays for LOS on those only.
    const K = 6;
    const bestIdx = this._topIdx || (this._topIdx = new Int32Array(K));
    const bestSc = this._topSc || (this._topSc = new Float32Array(K));
    for (let i = 0; i < K; i++) { bestIdx[i] = -1; bestSc[i] = -1e9; }

    for (let i = 0; i < list.length; i++) {
      const cp = list[i];
      const owner = this.coverClaims.get(cp.node);
      if (owner && owner !== actor && owner.alive) continue;

      const dxT = threat.x - cp.pos.x, dzT = threat.z - cp.pos.z;
      const dT = Math.hypot(dxT, dzT) || 1;
      const facing = (cp.nrm.x * dxT + cp.nrm.z * dzT) / dT;
      if (facing < 0.2) continue;                        // faces the wrong way
      if (dT < def.prefRangeMin * 0.35) continue;        // far too close

      let score = facing * 2.6;
      score -= Math.abs(dT - prefMid) * 0.10;            // range preference
      score -= cp.pos.distanceTo(actor.position) * 0.22; // walking cost
      score += cp.crouch ? 0 : 0.9;                      // standing cover wins
      if (Math.abs(cp.pos.y - actor.position.y) > 2.5) score -= 1.2;
      if (def.id === 'marksman') score += (cp.pos.y - threat.y) * 0.35;
      if (flanking && sqN) {
        const bearing = Math.atan2(cp.pos.x - threat.x, cp.pos.z - threat.z);
        let diff = Math.abs(bearing - sqBearing);
        if (diff > Math.PI) diff = Math.PI * 2 - diff;
        score += Math.min(diff, 1.4) * 3.2;              // reward a new angle
      }
      // insertion sort into the top-K
      for (let k = 0; k < K; k++) {
        if (score > bestSc[k]) {
          for (let j = K - 1; j > k; j--) { bestSc[j] = bestSc[j - 1]; bestIdx[j] = bestIdx[j - 1]; }
          bestSc[k] = score; bestIdx[k] = i;
          break;
        }
      }
    }

    for (let k = 0; k < K; k++) {
      if (bestIdx[k] < 0) continue;
      const cp = list[bestIdx[k]];
      _v.set(cp.pos.x, cp.pos.y + (cp.crouch ? 0.95 : 1.55), cp.pos.z);
      _v2.set(threat.x, threat.y + 1.5, threat.z);
      if (nav.isVisible(_v, _v2)) continue;              // not actually covered
      return cp;
    }
    return null;
  }

  claimCover(actor, cp) {
    if (cp) this.coverClaims.set(cp.node, actor);
  }

  releaseCover(actor, cp) {
    if (cp && this.coverClaims.get(cp.node) === actor) this.coverClaims.delete(cp.node);
  }

  releaseAttackSlot(actor) {
    if (actor.squad) actor.squad.releaseAttacker(actor);
  }

  // ══════════════════════════════════════════════════════════════════════════
  // SOUND PROPAGATION
  // ══════════════════════════════════════════════════════════════════════════
  /**
   * Broadcast a sound. AI investigate the POSITION OF THE NOISE, which is the
   * difference between "they heard a shot over there" and "they magically know
   * where you are".
   */
  emitSound(pos, radius, tag, source) {
    const r2 = radius * radius;
    const list = this.actors;
    for (let i = 0; i < list.length; i++) {
      const a = list[i];
      if (a.removed || !a.alive || a === source) continue;
      const dx = a.position.x - pos.x, dz = a.position.z - pos.z;
      if (dx * dx + dz * dz > r2) continue;
      a.brain.onSound(pos, radius, tag);
    }
  }

  _onWeaponFire(p) {
    this.playerFiringT = 0.5;
    if (!p || !p.origin) return;
    this.emitSound(p.origin, 65, 'gunshot', null);
    if (!p.dir) return;
    // suppression from rounds cracking past: perpendicular distance to the ray
    const list = this.actors;
    for (let i = 0; i < list.length; i++) {
      const a = list[i];
      if (a.removed || !a.alive) continue;
      const px = a.position.x - p.origin.x;
      const py = a.position.y + a.def.eyeHeight * 0.7 - p.origin.y;
      const pz = a.position.z - p.origin.z;
      const t = px * p.dir.x + py * p.dir.y + pz * p.dir.z;
      if (t < 0 || t > 140) continue;
      const cx = px - p.dir.x * t, cy = py - p.dir.y * t, cz = pz - p.dir.z * t;
      const miss = Math.sqrt(cx * cx + cy * cy + cz * cz);
      if (miss < 2.2) a.brain.suppress((1 - miss / 2.2) * 0.55);
    }
  }

  _onExplosion(p) {
    if (!p || !p.position) return;
    const rad = p.radius || 6;
    this.emitSound(p.position, Math.max(45, rad * 9), 'explosion', null);
    const list = this.actors;
    for (let i = 0; i < list.length; i++) {
      const a = list[i];
      if (a.removed || !a.alive) continue;
      const d = a.position.distanceTo(p.position);
      if (d < rad * 3) a.brain.suppress(clamp01(1 - d / (rad * 3)) * 1.4);
    }
  }

  _onFootstep(p) {
    if (p && p.position) this.emitSound(p.position, p.running ? 16 : 7.5, 'footstep', null);
  }

  _onHitSurface(p) {
    if (!p || !p.point) return;
    const list = this.actors;
    for (let i = 0; i < list.length; i++) {
      const a = list[i];
      if (a.removed || !a.alive) continue;
      const d = a.position.distanceTo(p.point);
      if (d < 3.2) a.brain.suppress((1 - d / 3.2) * 0.5);
    }
  }

  _onGrenade(p) {
    if (!p || !p.position || p.byAI) return;
    this.emitSound(p.position, 12, 'grenade', null);
    const list = this.actors;
    for (let i = 0; i < list.length; i++) {
      const a = list[i];
      if (a.removed || !a.alive) continue;
      if (a.position.distanceTo(p.position) < 9) {
        a.brain.callout('grenade', true);
        a.brain._releaseCover();
        a.brain._enter(ST.RETREAT);
      }
    }
  }

  // ══════════════════════════════════════════════════════════════════════════
  // GRENADES
  // ══════════════════════════════════════════════════════════════════════════
  trackGrenade(body, fuse, owner, fallbackTarget) {
    this.grenades.push({
      body, fuse, owner,
      pos: fallbackTarget ? fallbackTarget.clone() : new THREE.Vector3(),
    });
  }

  _stepGrenades(dt) {
    const ph = this.ctx.physics;
    for (let i = this.grenades.length - 1; i >= 0; i--) {
      const g = this.grenades[i];
      g.fuse -= dt;
      if (g.fuse > 0) continue;
      _v.copy(g.body ? g.body.position : g.pos);
      this.grenades.splice(i, 1);
      if (g.body && ph && ph.removeBody) ph.removeBody(g.body);
      this.ctx.events?.emit('explosion', { position: _v.clone(), radius: 5.5, damage: 95 });
      this.ctx.vfx?.explosion?.(_v, 5.5);
      this.ctx.audio?.playAt?.('grenade_explode', _v, {});
      if (ph && ph.applyExplosion) ph.applyExplosion(_v, 5.5, 950, 95, { source: 'ai_grenade' });
    }
  }

  // ══════════════════════════════════════════════════════════════════════════
  // CORPSES
  // ══════════════════════════════════════════════════════════════════════════
  _updateCorpses() {
    let alive = 0;
    for (let i = this.actors.length - 1; i >= 0; i--) {
      const a = this.actors[i];
      if (a.removed) { this.actors.splice(i, 1); continue; }
      if (a.alive) { alive++; continue; }
      if (a.deathTime > CORPSE_LIFETIME) {
        const t = (a.deathTime - CORPSE_LIFETIME) / CORPSE_SINK;
        a.model.sink(t);
        if (t >= 1) {
          if (a.squad) a.squad.remove(a);
          this._losCache.delete(a);
          if (a._laserMesh) { this.root.remove(a._laserMesh); a._laserMesh = null; }
          a.dispose();
          this.actors.splice(i, 1);
        }
      }
    }
    this.alive = alive;
    this.stats.ragdolls = (this.ctx.physics && this.ctx.physics.stats)
      ? (this.ctx.physics.stats.ragdolls || 0) : 0;
  }

  // ══════════════════════════════════════════════════════════════════════════
  // MARKSMAN LASER TELEGRAPH
  // ══════════════════════════════════════════════════════════════════════════
  /**
   * A visible dot on whatever the marksman is about to shoot. This telegraph is
   * what makes a near-one-shot archetype fair: the player gets ~0.85 s of "there
   * is a dot on my chest" before the round arrives.
   */
  _updateLasers() {
    const list = this.actors;
    for (let i = 0; i < list.length; i++) {
      const a = list[i];
      if (a.removed) continue;
      const want = a.alive && a.laserActive;
      if (!want) { if (a._laserMesh) a._laserMesh.visible = false; continue; }
      if (!a._laserMesh) {
        if (!this._laserGeo) this._laserGeo = new THREE.SphereGeometry(0.035, 6, 4);
        if (!this._laserMat) {
          let mat = this.ctx.materials?.clone?.('emissive_warn');
          if (!mat) mat = new THREE.MeshBasicMaterial({ color: 0xff2010 });
          if (mat.isMeshStandardMaterial) {
            mat.emissive = new THREE.Color(0xff2010);
            mat.emissiveIntensity = 6;
            mat.color.setRGB(0.02, 0, 0);
          }
          mat.toneMapped = false;
          this._laserMat = mat;
        }
        a._laserMesh = new THREE.Mesh(this._laserGeo, this._laserMat);
        a._laserMesh.frustumCulled = false;
        this.root.add(a._laserMesh);
      }
      _v.copy(a.model.muzzle);
      if (a.brain.aimValid) _v2.copy(a.brain.aimPoint).sub(_v).normalize();
      else _v2.copy(a.model.muzzleDir);
      const ph = this.ctx.physics;
      let dist = 60;
      if (ph && ph.raycast) {
        const h = ph.raycast(_v, _v2, 120, MASK_WORLD | MASK_PLAYER, a);
        if (h) dist = h.dist;
      }
      a._laserMesh.position.copy(_v).addScaledVector(_v2, dist - 0.02);
      a._laserMesh.visible = true;
    }
  }

  // ══════════════════════════════════════════════════════════════════════════
  // dropped weapon mesh pool
  // ══════════════════════════════════════════════════════════════════════════
  acquirePickupMesh(geo, mat) {
    for (let i = 0; i < this._pickupPool.length; i++) {
      const c = this._pickupPool[i];
      if (!c.visible) {
        c.geometry = geo; c.material = mat; c.visible = true;
        return c;
      }
    }
    if (this._pickupPool.length > 24) return null;
    const m = new THREE.Mesh(geo, mat);
    m.castShadow = true;
    this._pickupPool.push(m);
    this.root.add(m);
    return m;
  }

  // ══════════════════════════════════════════════════════════════════════════
  // debug
  // ══════════════════════════════════════════════════════════════════════════
  /** `__BLACKOUT.ai.debugDump()` — the budget plus one line per soldier. */
  debugDump() {
    const out = [];
    out.push(`AI actors=${this.actors.length} alive=${this.alive} squads=${this.squads.length}`
      + ` brainMs=${this.stats.msBrain.toFixed(2)} animMs=${this.stats.msAnim.toFixed(2)}`
      + ` tris=${this.triangleBudget()}`
      + ` paths(q=${this.pathQueue.length} ok=${this.pathStats.served} fail=${this.pathStats.failed})`
      + ` los(${this.losStats.queries} fresh / ${this.losStats.cached} cached)`
      + ` shadow=${this.playerInShadow}`);
    for (let i = 0; i < this.squads.length; i++) {
      const sq = this.squads[i];
      out.push(`  squad ${sq.id}: n=${sq.members.length} alive=${sq.aliveCount}`
        + ` alerted=${sq.alerted} attackers=${sq.attackers.length}/${sq.maxAttackers}`
        + ` gren=${sq.grenadeCooldown.toFixed(1)}`);
    }
    for (let i = 0; i < this.actors.length; i++) {
      const a = this.actors[i];
      out.push('  ' + (a.alive ? ' ' : '+') + a.brain.debugLine() + ` lod=${a.lodLevel}`);
    }
    const s = out.join('\n');
    if (this.ctx.debug && this.ctx.debug.enabled) console.log(s);
    return s;
  }

  /** Triangles currently spent on soldiers, honouring each one's LOD. */
  triangleBudget() {
    let t = 0;
    for (let i = 0; i < this.actors.length; i++) {
      const a = this.actors[i];
      if (a.removed) continue;
      t += a.lodLevel === 0 ? a.model.triangles : a.model.trianglesLod1;
    }
    return t;
  }

  dispose() {
    const ev = this.ctx.events;
    if (ev) {
      ev.off('weapon:fire', this._onWeaponFire);
      ev.off('explosion', this._onExplosion);
      ev.off('player:footstep', this._onFootstep);
      ev.off('hit:surface', this._onHitSurface);
      ev.off('grenade:thrown', this._onGrenade);
      if (this._onGameStart) ev.off('game:start', this._onGameStart);
    }
    for (let i = 0; i < this.actors.length; i++) this.actors[i].dispose();
    this.actors.length = 0;
    this.squads.length = 0;
    this.coverClaims.clear();
    this._losCache.clear();
    this.pathQueue.length = 0;
    this.grenades.length = 0;
    if (this._laserGeo) { this._laserGeo.dispose(); this._laserGeo = null; }
    if (this._laserMat) { this._laserMat.dispose(); this._laserMat = null; }
    this._pickupPool.length = 0;
    if (this.root.parent) this.root.parent.remove(this.root);
    disposeCharacterCaches();
  }
}

function now() {
  return (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
}

export { Squad, ARCHETYPES };

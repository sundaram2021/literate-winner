// ---------------------------------------------------------------------------
// src/world/GameDirector.js — the encounter designer, at runtime.
//
// This module is what turns a sandbox into a game. It owns:
//
//   1. THE PACING ENGINE. A live `intensity` scalar built from damage taken,
//      damage dealt, how many soldiers are actually engaged and how close they
//      are, the player's health, and time since last contact. Intensity is not
//      merely reported — it GATES reinforcement releases, forces micro-lulls
//      when a wave has been relentless for too long, PRODS the player with a
//      contact from an unexpected lane when the map has gone quiet, and drives
//      the audio system's adaptive music layers. A firefight that never lets up
//      is exhausting and reads as amateur design: the lulls are the design.
//
//   2. THE WAVE MACHINE. briefing -> deploying -> wave_active -> breather ->
//      ... -> victory | defeat, interpreting the data in ./encounters.js.
//
//   3. SPAWN SAFETY. An enemy materialising in front of the player is the single
//      most immersion-breaking thing a director can do, so a spawn point is only
//      used when it is at least ~18 m away AND either outside the camera frustum
//      or genuinely occluded. If nothing qualifies this instant, the spawn
//      WAITS. It never compromises to keep a schedule.
//
//   4. SUPPORT. Five resupply crates with real geometry and emissive markers,
//      proximity pickup, ammo / grenade / trauma restock, restocked at every
//      breather.
//
//   5. SCORING. Kills with headshot / close-range / long-shot / through-cover
//      multipliers, a combo-streak timer, and a full end-of-round stat block.
//
//   6. RESTART. A complete in-place reset of AI, player, weapons, physics
//      debris, VFX, crates and score with no page reload.
//
// EVERY OTHER SYSTEM IS ALLOWED TO BE A STUB. The HUD and audio systems are
// addressed through a name-probing bridge (a list of plausible method names,
// first one that exists wins) AND through the event bus, so the director drives
// whatever those modules actually shipped and degrades to silence if they
// shipped nothing at all.
// ---------------------------------------------------------------------------

import * as THREE from 'three';
import { clamp, clamp01, damp } from '../core/mathx.js';
import { makeRNG } from '../core/rng.js';
import { AWARE } from '../ai/Brain.js';
import {
  WAVES, CRATES, LANE, LANE_HINT, LANE_COMPASS, LANE_ANCHORS, APPROACH,
  SCORING, TUNING, CHATTER, classifySpawns, pickWeighted, waveBudget,
} from './encounters.js';

const MASK_WORLD = 1;

/* ------------------------------------------------------------------ scratch */
const _v2 = new THREE.Vector3();
const _v3 = new THREE.Vector3();
const _eye = new THREE.Vector3();
const _fwd = new THREE.Vector3();

const STATE = {
  BOOT: 'boot',
  BRIEFING: 'briefing',
  DEPLOYING: 'deploying',
  WAVE: 'wave_active',
  BREATHER: 'breather',
  VICTORY: 'victory',
  DEFEAT: 'defeat',
  RESTARTING: 'restarting',
};

export class GameDirector {
  constructor(ctx) {
    this.ctx = ctx;
    this.order = 80;

    // Our own deterministic stream, derived once from ctx.rng, so the round is
    // reproducible for a seed without being coupled to however many numbers the
    // VFX system happened to consume this frame.
    const seed = (ctx.rng && ctx.rng.int) ? ctx.rng.int(1, 0x7ffffffe) : 90210;
    this._seed0 = (seed ^ 0x5f3d) >>> 0;
    this.rng = makeRNG(this._seed0);

    this.state = STATE.BOOT;
    this.stateT = 0;
    this.time = 0;
    this.enabled = true;

    // ── waves ──────────────────────────────────────────────────────────────
    this.waveIndex = -1;
    this.wave = null;
    this.waveT = 0;
    this.queue = [];              // pending individual spawn requests
    this.groupCursor = 0;
    this.trickleLeft = 0;
    this.trickleT = 1e9;
    this.spawnGap = 0;            // stagger between individual spawns
    this.spawnRetryT = 0;
    this.stallT = 0;              // how long the pump has been gated shut
    this.waveAlive = 0;
    this.waveSpawned = 0;
    this.waveBudgetN = 0;
    this.breatherDur = 14;
    this.squadMap = new Map();
    this.beats = [];              // scheduled one-shot beats [tSeconds, fn]
    this._killsAtWaveStart = 0;
    this._infoT = 0;

    // ── intensity ──────────────────────────────────────────────────────────
    this.intensity = 0;
    this.intensitySlow = 0;       // ~2 s trend, used by the watchdogs
    this.intensityTarget = 0;
    this.threat = 0;
    this.engagedCount = 0;
    this.dmgIn = 0;
    this.dmgOut = 0;
    this.lastContactT = -999;
    this.noReliefT = 0;           // s since the player last had breathing room
    this.belowFloorT = 0;
    this.lull = { active: false, t: 0, reason: '' };
    this.peak10 = 0;
    this._musicSent = -1;
    this._musicCue = '';

    // ── score / stats ──────────────────────────────────────────────────────
    this.score = 0;
    this.streak = 0;
    this.streakT = 0;
    this.bestStreak = 0;
    this.stats = this._blankStats();
    this.summary = null;
    this.deaths = 0;              // persists across restarts (difficulty easing)
    this.runs = 0;
    this._runStart = 0;

    // ── adaptive difficulty ────────────────────────────────────────────────
    this.skill = 0;               // -1 struggling .. +1 dominating
    this.lowHealthT = 0;
    this.waveDamage = 0;
    this.waveStartTime = 0;

    // ── spawn bookkeeping ──────────────────────────────────────────────────
    this.spawnPoints = { all: [], byLane: Object.create(null) };
    this.laneCentroid = Object.create(null);
    this._checksThisFrame = 0;
    this._guard = undefined;

    // ── crates ─────────────────────────────────────────────────────────────
    this.crates = [];
    this._crateRoot = null;
    this._owned = { geo: [], mat: [] };

    // ── HUD / audio bridges ────────────────────────────────────────────────
    this._hudFn = new Map();
    this._audFn = new Map();

    // ── kill / hit bookkeeping ─────────────────────────────────────────────
    this._counted = new WeakSet();
    this._lastHit = new WeakMap();
    this._shotT = -999;
    this._shotCredited = true;

    this._handlers = null;
    this._restartArmed = false;
    this._pendingStart = false;
    this.objectiveText = '';
    this.objectiveSub = '';
    this.holdT = 0;
    this._heldAnnounced = false;
    this._hudState = null;
    this._markers = null;
  }

  /* ══════════════════════════════════════════════════════════════════════ */
  /* INIT                                                                    */
  /* ══════════════════════════════════════════════════════════════════════ */

  init() {
    const ctx = this.ctx;

    this.spawnPoints = classifySpawns(ctx.level);
    this._synthesiseSpawnPoints();
    this._computeLaneCentroids();
    this._buildCrates();
    this._bind();

    // AISystem spawns the level's authored enemies on `game:start` if nothing
    // else has, as a deliberate fallback for when no director exists. We DO
    // exist and we own encounter pacing, so retire it — its own comment
    // sanctions exactly this. off() on an unregistered handler is a no-op.
    if (ctx.ai && ctx.ai._onGameStart && ctx.events && ctx.events.off) {
      try { ctx.events.off('game:start', ctx.ai._onGameStart); } catch (e) { /* ignore */ }
    }

    this._enter(STATE.BRIEFING);

    if (ctx.debug && ctx.debug.enabled) {
      const counts = [];
      for (const k in this.spawnPoints.byLane) {
        counts.push(k + '=' + this.spawnPoints.byLane[k].length);
      }
      ctx.debug.log('director ready — spawn lanes: ' + counts.join(' '));
    }
  }

  _blankStats() {
    return {
      kills: 0, headshots: 0, melee: 0, explosive: 0,
      shots: 0, hits: 0, accuracy: 0,
      longestShot: 0, bestStreak: 0, damageTaken: 0, damageDealt: 0,
      wavesCleared: 0, wavesTotal: WAVES.length, waveReached: 0,
      time: 0, score: 0, flawlessWaves: 0, deaths: 0,
      byArchetype: Object.create(null), victory: false,
    };
  }

  _bind() {
    const ev = this.ctx.events;
    if (!ev || typeof ev.on !== 'function') return;
    this._handlers = {
      'weapon:fire': () => this._onFire(),
      'hit:actor': (p) => this._onHitActor(p),
      'actor:death': (p) => this._onActorDeath(p),
      'player:damaged': (p) => this._onPlayerDamaged(p),
      'player:died': () => this._onPlayerDied(),
      'game:start': () => this._onExternalStart(),
      'game:restart': () => this.restart(),
      'director:skip': () => this._forceWaveEnd(),
      'input:locked': () => {
        try { this.ctx.audio && this.ctx.audio.resume && this.ctx.audio.resume(); }
        catch (e) { /* stub */ }
        if (this.state === STATE.BRIEFING && this.stateT > 0.4) this._beginDeploy();
      },
    };
    for (const k in this._handlers) ev.on(k, this._handlers[k]);
  }

  /* ══════════════════════════════════════════════════════════════════════ */
  /* HUD / AUDIO BRIDGES                                                     */
  /* ══════════════════════════════════════════════════════════════════════ */

  /**
   * Resolve the first method that actually EXISTS on a target, then cache the
   * decision. The HUD and audio systems belong to other agents; this is how the
   * director drives what they shipped without guessing a signature and throwing
   * inside a frame.
   */
  _resolve(cache, target, names) {
    const key = names[0];
    if (cache.has(key)) {
      const hit = cache.get(key);
      return (hit && target && typeof target[hit] === 'function') ? hit : null;
    }
    let found = null;
    if (target) {
      for (let i = 0; i < names.length; i++) {
        if (typeof target[names[i]] === 'function') { found = names[i]; break; }
      }
    }
    cache.set(key, found);
    return found;
  }

  _hud(names, a, b, c, d) {
    const hud = this.ctx.hud;
    const fn = this._resolve(this._hudFn, hud, names);
    if (!fn) return false;
    try { hud[fn](a, b, c, d); return true; } catch (e) { return false; }
  }

  _aud(names, a, b) {
    const au = this.ctx.audio;
    const fn = this._resolve(this._audFn, au, names);
    if (!fn) return false;
    try { au[fn](a, b); return true; } catch (e) { return false; }
  }

  _sfx(name, opts) {
    try {
      if (this.ctx.audio && this.ctx.audio.play) this.ctx.audio.play(name, opts || {});
    } catch (e) { /* stub */ }
  }

  _emit(name, payload) {
    try { if (this.ctx.events) this.ctx.events.emit(name, payload); } catch (e) { /* ignore */ }
  }

  /** The persistent "what am I doing" line. */
  _objective(text, sub) {
    this.objectiveText = text;
    this.objectiveSub = sub || '';
    this._hud(['setObjective', 'objective', 'showObjective', 'setObjectiveText'], text, sub);
    this._emit('objective:set', { text, sub });
  }

  /**
   * PULL API for the HUD.
   *
   * Everything above is push — method calls plus events — but a DOM HUD that
   * would rather sample once per frame than subscribe to nine events can just
   * read this. One object, no allocation surprises, safe to call at any time
   * including before the first wave.
   */
  hudState() {
    const st = this._hudState || (this._hudState = {});
    st.state = this.state;
    st.stateTime = this.stateT;
    st.objective = this.objectiveText || '';
    st.objectiveSub = this.objectiveSub || '';
    st.wave = this.waveIndex + 1;
    st.waves = WAVES.length;
    st.waveName = this.wave ? this.wave.name : '';
    st.enemiesAlive = this.waveAlive;
    st.enemiesRemaining = Math.max(0,
      this.waveBudgetN - (this.stats.kills - this._killsAtWaveStart));
    st.score = this.score;
    st.streak = this.streak;
    st.streak01 = Math.max(0, this.streakT / SCORING.streakWindow);
    st.intensity = this.intensity;
    st.breatherRemaining = this.state === STATE.BREATHER
      ? Math.max(0, this.breatherDur - this.stateT) : 0;
    st.summary = this.summary;
    st.markers = this._markerList();
    return st;
  }

  _markerList() {
    const out = this._markers || (this._markers = []);
    out.length = 0;
    for (let i = 0; i < this.crates.length; i++) {
      const c = this.crates[i];
      if (!c.active) continue;
      out.push({ id: c.def.id, kind: c.def.kind, label: c.def.label, position: c.pos });
    }
    return out;
  }

  /**
   * A big centred beat: WAVE N INCOMING / AREA CLEAR / CROSSING HELD.
   *
   * The shipped HUD's signature is `missionText(title, sub, { hold, danger })`,
   * so that is what we call — a probe that finds the right NAME and then hands
   * it the wrong ARGUMENTS is worse than no probe at all. The remaining names
   * and the `mission:text` event are fallbacks for a different HUD.
   */
  _banner(title, sub, kind, duration) {
    const k = kind || 'info';
    const hold = duration || 3.2;
    const danger = k === 'warning' || k === 'death' || k === 'wave';
    const hud = this.ctx.hud;
    let sent = false;
    if (hud && typeof hud.missionText === 'function') {
      try { hud.missionText(title, sub, { hold, danger }); sent = true; } catch (e) { sent = false; }
    }
    if (!sent) {
      sent = this._hud(['showBanner', 'banner', 'showWaveBanner', 'showMissionText', 'bigText'],
        title, sub, k, hold);
    }
    if (!sent) this._emit('mission:text', { title, sub, hold, danger });
    this._emit('hud:banner', { title, sub, kind: k, duration: hold });
  }

  /**
   * One line of friendly radio traffic.
   *
   * `important` lines get the HUD's notify slot (a short mission-text flash);
   * ordinary ambience goes to the event bus only. The distinction matters: the
   * lull chatter fires several times a round, and promoting all of it to big
   * centred text would flatten the hierarchy that makes the real beats land.
   */
  _radio(text, important) {
    if (!text) return;
    if (important) {
      if (!this._hud(['notify', 'showRadio', 'radio', 'showSubtitle', 'subtitle',
        'showMessage', 'message', 'log'], text)) {
        this._emit('mission:text', { title: text, sub: '', hold: 2.0, danger: false });
      }
    }
    this._emit('hud:radio', { text, important: !!important });
    this._sfx('ui_click', { volume: 0.35 });
  }

  _pushWaveInfo() {
    const info = {
      index: this.waveIndex + 1,
      total: WAVES.length,
      name: this.wave ? this.wave.name : '',
      alive: this.waveAlive,
      spawned: this.waveSpawned,
      budget: this.waveBudgetN,
      remaining: Math.max(0, this.waveBudgetN - (this.stats.kills - this._killsAtWaveStart)),
      state: this.state,
      intensity: this.intensity,
    };
    this._hud(['setWave', 'wave', 'setWaveInfo', 'updateWave'], info);
    this._emit('wave:info', info);
  }

  _pushScore(delta, reason, mul) {
    this._hud(['setScore', 'score', 'updateScore'], this.score, delta, reason);
    this._emit('director:score', {
      total: this.score, amount: delta, reason, multiplier: mul || 1, streak: this.streak,
    });
  }

  /* ══════════════════════════════════════════════════════════════════════ */
  /* SPAWN POINT PREPARATION                                                 */
  /* ══════════════════════════════════════════════════════════════════════ */

  /**
   * The level authors 18 spawn points. Across a seven-wave round that is not
   * enough variety — the player starts to learn the doorways. Harvest a handful
   * of extra walkable points per lane off the nav mesh around authored anchors,
   * deterministically, so long waves have somewhere fresh to come from.
   */
  _synthesiseSpawnPoints() {
    const nav = this.ctx.level && this.ctx.level.navMesh;
    if (!nav || !nav.randomWalkable) return;
    for (const lane in LANE_ANCHORS) {
      const anchors = LANE_ANCHORS[lane];
      const bucket = this.spawnPoints.byLane[lane];
      if (!bucket) continue;
      for (let i = 0; i < anchors.length; i++) {
        const a = anchors[i];
        _v3.set(a[0], a[1], a[2]);
        for (let k = 0; k < 2; k++) {
          let p = null;
          try { p = nav.randomWalkable(this.rng, _v3, 7.5); } catch (e) { p = null; }
          if (!p) continue;
          if (this._tooClose(bucket, p, 3.0)) continue;
          const rec = {
            pos: p, yaw: this.rng.range(-Math.PI, Math.PI),
            lane, authored: false, lastUsed: -1e9, uses: 0,
          };
          bucket.push(rec);
          this.spawnPoints.all.push(rec);
        }
      }
    }
  }

  _tooClose(list, p, r) {
    for (let i = 0; i < list.length; i++) if (list[i].pos.distanceTo(p) < r) return true;
    return false;
  }

  _computeLaneCentroids() {
    for (const lane in this.spawnPoints.byLane) {
      const list = this.spawnPoints.byLane[lane];
      if (!list.length) { this.laneCentroid[lane] = null; continue; }
      const c = new THREE.Vector3();
      for (let i = 0; i < list.length; i++) c.add(list[i].pos);
      c.multiplyScalar(1 / list.length);
      this.laneCentroid[lane] = c;
    }
  }

  /* ══════════════════════════════════════════════════════════════════════ */
  /* RESUPPLY CRATES                                                         */
  /* ══════════════════════════════════════════════════════════════════════ */

  /**
   * A crate is a box, a band of emissive trim and a small chevron floating above
   * it. Three geometries and four materials for all five crates, all disposed
   * with the director.
   *
   * The BODY stays planted on the ground — nothing floats, per the art rules.
   * Only the chevron and the trim's emissive intensity animate, which is what
   * makes a crate findable across 60 m of ochre without looking like a
   * videogame powerup.
   */
  _buildCrates() {
    const ctx = this.ctx;
    if (!ctx.scene) return;

    const root = new THREE.Group();
    root.name = 'director_resupply';
    this._crateRoot = root;
    ctx.scene.add(root);

    const bodyGeo = new THREE.BoxGeometry(0.78, 0.46, 0.54);
    const trimGeo = new THREE.BoxGeometry(0.80, 0.055, 0.56);
    const markGeo = new THREE.ConeGeometry(0.11, 0.22, 4);
    this._owned.geo.push(bodyGeo, trimGeo, markGeo);

    const mkBody = (name, hex) => {
      let m = null;
      try { m = ctx.materials && ctx.materials.clone ? ctx.materials.clone(name) : null; }
      catch (e) { m = null; }
      if (!m) m = new THREE.MeshStandardMaterial({ roughness: 0.78, metalness: 0.08 });
      if (m.color) m.color.setHex(hex, THREE.SRGBColorSpace);
      m.vertexColors = false;
      m.needsUpdate = true;
      this._owned.mat.push(m);
      return m;
    };
    const mkGlow = (hex) => {
      let m = null;
      try { m = ctx.materials && ctx.materials.clone ? ctx.materials.clone('emissive_warn') : null; }
      catch (e) { m = null; }
      if (!m) m = new THREE.MeshBasicMaterial({ color: hex });
      if (m.isMeshStandardMaterial) {
        m.color.setRGB(0.02, 0.02, 0.02);
        m.emissive = new THREE.Color(hex);
        m.emissiveIntensity = 3.2;
      } else if (m.color) {
        m.color.setHex(hex, THREE.SRGBColorSpace);
      }
      m.vertexColors = false;
      m.toneMapped = false;
      m.needsUpdate = true;
      this._owned.mat.push(m);
      return m;
    };

    const bodyAmmo = mkBody('wood_crate', 0x6b5636);
    const bodyMed = mkBody('metal_painted', 0x9aa3a0);
    const glowAmmo = mkGlow(0xffa326);
    const glowMed = mkGlow(0x46e6a8);

    const nav = ctx.level && ctx.level.navMesh;
    for (let i = 0; i < CRATES.length; i++) {
      const d = CRATES[i];
      const isMed = d.kind === 'health';
      const g = new THREE.Group();
      g.name = 'crate_' + d.id;

      let y = d.pos[1];
      if (nav && nav.heightAt) {
        try {
          const h = nav.heightAt(d.pos[0], d.pos[2], y);
          if (h !== null && Math.abs(h - y) < 2.0) y = h;
        } catch (e) { /* keep the authored height */ }
      }
      g.position.set(d.pos[0], y + 0.231, d.pos[2]);
      g.rotation.y = d.yaw || 0;

      const body = new THREE.Mesh(bodyGeo, isMed ? bodyMed : bodyAmmo);
      body.castShadow = true;
      body.receiveShadow = true;
      g.add(body);

      const trim = new THREE.Mesh(trimGeo, isMed ? glowMed : glowAmmo);
      trim.position.y = 0.145;
      g.add(trim);

      const mark = new THREE.Mesh(markGeo, isMed ? glowMed : glowAmmo);
      mark.position.y = 0.72;
      mark.rotation.x = Math.PI;
      g.add(mark);

      root.add(g);
      this.crates.push({
        def: d, group: g, body, trim, mark,
        active: true, phase: this.rng() * 6.283, pos: g.position.clone(),
      });
    }
  }

  _regenCrates(announce) {
    for (let i = 0; i < this.crates.length; i++) {
      const c = this.crates[i];
      c.active = true;
      c.group.visible = true;
      c.mark.visible = true;
      this._emit('hud:marker', {
        id: c.def.id, position: c.pos, kind: c.def.kind, label: c.def.label, active: true,
      });
      this._hud(['addWorldMarker', 'addMarker', 'setMarker'],
        c.def.id, c.pos, c.def.kind, c.def.label);
    }
    if (announce) {
      this._radio(this.rng.pick(CHATTER.resupply), true);
      this._sfx('ui_regen', { volume: 0.7 });
    }
  }

  _updateCrates(dt) {
    const pl = this.ctx.player;
    const t = this.time;
    const canPick = this.state === STATE.WAVE || this.state === STATE.BREATHER
      || this.state === STATE.DEPLOYING;

    for (let i = 0; i < this.crates.length; i++) {
      const c = this.crates[i];
      const pulse = 0.55 + 0.45 * Math.sin(t * 2.2 + c.phase);
      const mat = c.trim.material;
      if (mat && mat.isMeshStandardMaterial) {
        mat.emissiveIntensity = c.active ? 2.0 + pulse * 2.4 : 0.10;
      }
      if (!c.active) { c.mark.visible = false; continue; }
      c.mark.visible = true;
      c.mark.position.y = 0.70 + Math.sin(t * 1.9 + c.phase) * 0.06;
      c.mark.rotation.y += dt * 1.1;

      if (!canPick || !pl || !pl.position || pl.alive === false) continue;
      const dx = pl.position.x - c.pos.x;
      const dz = pl.position.z - c.pos.z;
      const dy = pl.position.y - c.pos.y;
      if (dx * dx + dz * dz > 3.4 || dy < -2.4 || dy > 2.4) continue;
      this._consumeCrate(c);
    }
  }

  _consumeCrate(c) {
    const d = c.def;
    const ctx = this.ctx;
    const pl = ctx.player;
    const w = ctx.weapons;

    // Only spend the crate if it can actually give the player something. A
    // crate that vanishes for nothing is worse than no crate at all.
    let useful = false;
    const maxHp = (pl && pl.maxHealth) || 100;
    if (d.health > 0 && pl && Number.isFinite(pl.health) && pl.health < maxHp - 1) useful = true;
    if (!useful && d.ammo > 0) {
      if (!w) useful = true;
      else {
        const def = w.def;
        const cap = def ? (def.maxReserve || (def.reserve || 0) * 2) : 0;
        if (!cap || (w.reserve || 0) < cap) useful = true;
      }
    }
    if (!useful && d.grenades > 0 && (!w || (w.grenadeCount || 0) < 3)) useful = true;
    if (!useful) return;

    if (d.health > 0 && pl && pl.heal) {
      try { pl.heal(d.health); } catch (e) { /* ignore */ }
    }
    if (d.ammo > 0) this._emit('ammo:pickup', { amount: d.ammo });
    if (d.grenades > 0) this._emit('grenade:pickup', { amount: d.grenades });

    c.active = false;
    c.mark.visible = false;
    this._sfx('ui_regen', { volume: 0.85 });
    this._emit('pickup:used', { id: d.id, kind: d.kind, position: c.pos });
    this._emit('hud:marker', { id: d.id, position: c.pos, kind: d.kind, active: false });
    this._hud(['removeWorldMarker', 'removeMarker', 'clearMarker'], d.id);
    this._radio(d.kind === 'health' ? 'TRAUMA KIT APPLIED.'
      : d.kind === 'ammo' ? 'AMMUNITION TOPPED UP.' : 'FULL RESUPPLY — AMMO, FRAGS, MEDICAL.');
  }

  /* ══════════════════════════════════════════════════════════════════════ */
  /* STATE MACHINE                                                           */
  /* ══════════════════════════════════════════════════════════════════════ */

  _enter(state) {
    const prev = this.state;
    this.state = state;
    this.stateT = 0;
    this.beats.length = 0;
    this._emit('director:state', { from: prev, to: state, wave: this.waveIndex + 1 });

    switch (state) {
      case STATE.BRIEFING:
        this._objective('AWAITING DEPLOYMENT', 'AL-RAQIB CROSSING');
        this._banner('OPERATION BLACKOUT', 'HOLD THE CROSSING — ' + WAVES.length + ' WAVES', 'title', 4.2);
        this._radio('COMMAND: you are the only asset at the crossing. Hold it.', true);
        this._music(0, 'ambient');
        break;

      case STATE.DEPLOYING: {
        const w = WAVES[this.waveIndex + 1];
        if (!w) { this._enter(STATE.VICTORY); return; }
        const dir = this._dirText(w);
        this._objective('WAVE ' + (this.waveIndex + 2) + ' INBOUND — ' + w.name,
          'FIRST CONTACT: ' + (LANE_HINT[w.hint] || dir));
        this._banner('WAVE ' + (this.waveIndex + 2) + ' INCOMING', dir, 'warning', 3.4);
        this._radio('OVERWATCH: ' + w.brief);
        this._sfx('ui_objective', { volume: 0.85 });
        this._music(Math.max(this.intensity, 0.18), 'prep');
        break;
      }

      case STATE.WAVE:
        this._startWave();
        break;

      case STATE.BREATHER:
        this._startBreather();
        break;

      case STATE.VICTORY:
        this._onVictory();
        break;

      case STATE.DEFEAT:
        this._onDefeat();
        break;

      default:
        break;
    }
  }

  _dirText(w) {
    const a = LANE_COMPASS[w.hint] || '';
    const b = w.hintB ? (LANE_COMPASS[w.hintB] || '') : '';
    return b ? a + ' + ' + b : a;
  }

  /** Is a HUD screen (start / pause / settings / debrief) covering the game? */
  _menuUp() {
    const hud = this.ctx.hud;
    if (hud && hud.screenName) return true;
    return !!(this.ctx.engine && this.ctx.engine.paused);
  }

  _onExternalStart() {
    // Something else (the HUD's DEPLOY button) fired game:start.
    if (this.state === STATE.BRIEFING) { this._beginDeploy(); return; }
    // It can also arrive mid-restart — HUD.restart() calls director.restart()
    // and then emits game:start. Latch it so we deploy the instant the reset
    // settles instead of sitting on the briefing for six seconds.
    if (this.state === STATE.RESTARTING) this._pendingStart = true;
  }

  /**
   * The HUD's death-screen REDEPLOY button calls this if it exists (otherwise it
   * would just stand the player back up in the middle of a live wave, with the
   * director still sitting in `defeat`). Death ends the round here, so a
   * redeploy request is a full restart.
   */
  requestRespawn() {
    this.restart();
  }

  _beginDeploy() {
    if (this.state !== STATE.BRIEFING) return;
    this.runs++;
    this._pendingStart = false;
    this._runStart = this.time;
    // Order matters: we listen to 'game:start' ourselves (the HUD's DEPLOY button
    // also fires it), and _onExternalStart() re-enters here while the state is
    // still BRIEFING. Leave the state transition after the emit and this recurses
    // until the stack blows. Transition FIRST so the guard above closes the loop.
    this._enter(STATE.DEPLOYING);
    this._emit('game:start', { wave: 1, waves: WAVES.length, run: this.runs });
  }

  /* ------------------------------------------------------------- wave start */

  _startWave() {
    this.waveIndex++;
    const w = WAVES[this.waveIndex];
    if (!w) { this._enter(STATE.VICTORY); return; }

    this.wave = w;
    this.waveT = 0;
    this.waveDamage = 0;
    this.waveStartTime = this.time;
    this.groupCursor = 0;
    this.queue.length = 0;
    this.squadMap.clear();
    this.waveAlive = 0;
    this.waveSpawned = 0;
    this.waveBudgetN = waveBudget(w);
    this._killsAtWaveStart = this.stats.kills;
    this.noReliefT = 0;
    this.belowFloorT = 0;
    this.lull.active = false;
    this.spawnGap = 0;
    this.spawnRetryT = 0;
    this.stallT = 0;
    this.holdT = 0;
    this._heldAnnounced = false;

    const tr = w.trickle;
    this.trickleLeft = tr ? (tr.total || 0) : 0;
    this.trickleT = tr ? this.rng.range(tr.interval[0], tr.interval[1]) * 0.6 : 1e9;

    // The AI's global attacker ceiling is the single most effective difficulty
    // knob in the game: wave-authored, then nudged by the skill estimate.
    const ai = this.ctx.ai;
    if (ai) {
      const a = TUNING.adapt;
      let cap = w.globalAttackers || a.attackerMid;
      if (this.skill > a.flankerAt) cap = Math.min(a.attackerHigh, cap + 1);
      else if (this.skill < a.easeAt) cap = Math.max(a.attackerLow, cap - 1);
      ai.maxGlobalAttackers = cap;
    }

    this._objective(w.objective,
      'WAVE ' + (this.waveIndex + 1) + ' / ' + WAVES.length + ' — ' + w.name);
    this._music(Math.max(0.22, this.intensity), w.music || 'combat_low');
    // No banner call here on purpose: the HUD's objective widget already turns
    // `wave:start` into "WAVE N INCOMING / N CONTACTS", and two mission-text
    // flashes in the same frame means the player only ever reads the second.
    this._emit('wave:start', {
      index: this.waveIndex + 1, name: w.name, budget: this.waveBudgetN,
      count: this.waveBudgetN, objective: w.objective, hint: w.hint,
      music: w.music || 'combat_low',
    });
    this._pushWaveInfo();
  }

  _concurrentCap() {
    const w = this.wave;
    if (!w) return 4;
    let n = w.concurrent || 6;
    const a = TUNING.adapt;
    if (this.skill > a.flankerAt) n += a.concurrentBonus;
    else if (this.skill < a.easeAt) n -= 1;
    return clamp(n, 3, TUNING.maxAlive);
  }

  /* ---------------------------------------------------------- wave complete */

  _waveComplete() {
    const w = this.wave;
    const clearTime = this.time - this.waveStartTime;
    this.stats.wavesCleared++;
    this.stats.waveReached = this.waveIndex + 1;

    let bonus = SCORING.waveClear + SCORING.waveClearPerIndex * this.waveIndex;
    const flawless = this.waveDamage <= 0.5;
    if (flawless) {
      bonus += SCORING.flawlessWave;
      this.stats.flawlessWaves++;
    }
    this._addScore(bonus, flawless ? 'WAVE CLEAR — FLAWLESS' : 'WAVE CLEAR', 1);

    this._updateSkill(clearTime);

    this._emit('wave:complete', {
      index: this.waveIndex + 1, name: w ? w.name : '', time: clearTime,
      flawless, bonus, score: this.score, skill: this.skill,
    });

    if (this.waveIndex >= WAVES.length - 1) { this._enter(STATE.VICTORY); return; }
    this._enter(STATE.BREATHER);
    if (flawless) this._radio(this.rng.pick(CHATTER.flawless));
  }

  /**
   * Adaptive difficulty. Deliberately small steps and hard clamps: if the player
   * can FEEL the rubber band, it has failed. Inputs are how fast the wave fell,
   * how much damage it cost, how long the player spent in the red, and how many
   * times they have died this session.
   */
  _updateSkill(clearTime) {
    const budget = Math.max(1, this.waveBudgetN);
    const expected = 5.0 * budget + 6;
    const timeRatio = clamp(clearTime / expected, 0.2, 2.5);
    const maxHp = (this.ctx.player && this.ctx.player.maxHealth) || 100;
    const dmgFrac = clamp01(this.waveDamage / (maxHp * 1.35));

    let target = 0;
    target += clamp(1 - timeRatio, -1, 1) * 0.45;
    target += (0.42 - dmgFrac) * 1.25;
    target -= clamp01(this.lowHealthT / 45) * 0.5;
    target -= clamp01(this.deaths * 0.4);
    target = clamp(target, -1, 1);

    const step = TUNING.adapt.step;
    this.skill = clamp(this.skill + clamp(target - this.skill, -step, step), -1, 1);
    this.lowHealthT *= 0.4;
  }

  /* --------------------------------------------------------------- breather */

  /**
   * The breather is not dead air — dead air reads as a bug. It is a scripted
   * sequence: area-clear beat, a stat line from Overwatch, a resupply beat with
   * the crates coming back, one line of ambience, and finally a DIRECTIONAL
   * warning for the next wave so the fight ahead is readable rather than an
   * ambush from behind.
   */
  _startBreather() {
    const next = WAVES[this.waveIndex + 1];
    const base = (this.wave && this.wave.breather) || 14;
    const dur = Math.max(TUNING.breatherMin, base)
      + (this.skill < TUNING.adapt.easeAt ? 3 : 0);
    this.breatherDur = dur;

    this._music(0.06, 'lull');
    this._banner('AREA CLEAR', 'WAVE ' + (this.waveIndex + 1) + ' COMPLETE', 'success', 3.0);
    this._sfx('ui_confirm', { volume: 0.85 });
    this._objective('REGROUP — RESUPPLY AND REPOSITION',
      'NEXT CONTACT IN ' + Math.round(dur) + 'S');

    this.beats.push([1.5, () => {
      this._radio('OVERWATCH: lane is clear. ' + this.stats.kills + ' confirmed, '
        + Math.round(this.accuracy() * 100) + '% accuracy.');
    }]);
    this.beats.push([2.8, () => { this._regenCrates(true); }]);
    this.beats.push([Math.max(4.2, dur * 0.5), () => {
      this._radio(this.rng.pick(CHATTER.lull));
    }]);
    if (next) {
      const lead = Math.min(TUNING.incomingLead, dur * 0.42);
      this.beats.push([dur - lead, () => {
        const dir = this._dirText(next);
        this._banner('WAVE ' + (this.waveIndex + 2) + ' INCOMING', dir, 'warning', 3.2);
        this._radio('OVERWATCH: next element inbound — '
          + (LANE_HINT[next.hint] || dir) + '.', true);
        this._sfx('ui_objective', { volume: 0.9 });
        this._objective('WAVE ' + (this.waveIndex + 2) + ' INBOUND — ' + next.name,
          'FIRST CONTACT: ' + (LANE_HINT[next.hint] || dir));
        this._music(0.24, 'prep');
      }]);
    }
    this.beats.push([dur, () => { this._enter(STATE.WAVE); }]);
  }

  /* ---------------------------------------------------------------- endings */

  _onVictory() {
    this._addScore(SCORING.victory, 'CROSSING HELD', 1);
    const s = this._finalise(true);
    this._publishHudStats();
    this._objective('CROSSING HELD', 'ALL WAVES REPELLED');
    this._banner('CROSSING HELD', 'OPERATION BLACKOUT COMPLETE', 'victory', 6.0);
    this._music(0, 'victory');
    this._sfx('ui_gameover', { volume: 0.95 });
    if (!this._hud(['showVictory', 'victoryScreen', 'showWin'], s)) {
      this._hud(['showRoundSummary', 'showSummary', 'showScoreSummary', 'showEndScreen',
        'roundSummary', 'showStats'], s);
    }
    this._emit('game:over', {
      victory: true, heading: 'CROSSING HELD', stats: s, score: this.score,
    });
    this._restartArmed = false;
  }

  _onDefeat() {
    const s = this._finalise(false);
    this._publishHudStats();
    this._objective('KIA', 'THE CROSSING IS LOST');
    this._music(0, 'defeat');
    this._sfx('ui_death', { volume: 0.95 });
    if (!this._hud(['showDeathScreen', 'deathScreen', 'showDeath', 'showGameOver'], s)) {
      this._hud(['showRoundSummary', 'showSummary', 'showScoreSummary', 'showEndScreen',
        'roundSummary', 'showStats'], s);
    }
    this._banner('KILLED IN ACTION',
      'WAVE ' + (this.waveIndex + 1) + ' / ' + WAVES.length + '  —  PRESS FIRE TO REDEPLOY',
      'death', 8.0);
    // `game:over` is deliberately LATE on a death. The HUD puts its death card
    // up 0.9 s after `player:died` (letting the tumble read first) and switches
    // to the debrief on `game:over`; firing it immediately would flash the
    // debrief for a frame and then be replaced by the death card. Order the two
    // beats properly instead: tumble, KIA card, then the numbers.
    this.beats.push([1.7, () => {
      this._emit('game:over', {
        victory: false, heading: 'DEBRIEF', stats: this.summary, score: this.score,
      });
    }]);
    this._restartArmed = false;
  }

  /** Freeze the stat block the HUD's summary screen reads. */
  _finalise(victory) {
    const st = this.stats;
    st.score = this.score;
    st.accuracy = this.accuracy();
    st.bestStreak = this.bestStreak;
    st.time = this.time - this._runStart;
    st.deaths = this.deaths;
    st.wavesTotal = WAVES.length;
    st.waveReached = Math.max(st.waveReached, this.waveIndex + 1);
    st.victory = !!victory;
    this.summary = {
      victory: !!victory,
      score: this.score,
      kills: st.kills,
      headshots: st.headshots,
      headshotPct: st.kills ? Math.round((st.headshots / st.kills) * 100) : 0,
      accuracy: st.accuracy,
      accuracyPct: Math.round(st.accuracy * 100),
      shots: st.shots,
      hits: st.hits,
      longestShot: Math.round(st.longestShot * 10) / 10,
      bestStreak: st.bestStreak,
      time: st.time,
      timeText: fmtTime(st.time),
      damageTaken: Math.round(st.damageTaken),
      damageDealt: Math.round(st.damageDealt),
      wavesCleared: st.wavesCleared,
      wavesTotal: WAVES.length,
      waveReached: st.waveReached,
      flawlessWaves: st.flawlessWaves,
      deaths: this.deaths,
      byArchetype: st.byArchetype,
    };
    this._hud(['setSummary', 'summary'], this.summary);
    this._emit('director:summary', this.summary);
    return this.summary;
  }

  /**
   * Push our numbers into `hud.stats` before the debrief screen reads them.
   *
   * The HUD tallies its own kills from `actor:death`, which both Ballistics AND
   * Actor.die emit for a single kill — so its count runs roughly double. We
   * de-duplicate by actor identity, so ours is the authoritative set. Only
   * fields the HUD already declares are written, and only at game over.
   */
  _publishHudStats() {
    const hs = this.ctx.hud && this.ctx.hud.stats;
    if (!hs || typeof hs !== 'object') return;
    const st = this.stats;
    try {
      if ('kills' in hs) hs.kills = st.kills;
      if ('headshots' in hs) hs.headshots = st.headshots;
      if ('shots' in hs) hs.shots = st.shots;
      if ('hits' in hs) hs.hits = st.hits;
      if ('longest' in hs) hs.longest = st.longestShot;
      if ('bestStreak' in hs) hs.bestStreak = this.bestStreak;
      if ('time' in hs) hs.time = st.time;
    } catch (e) { /* ignore */ }
  }

  accuracy() {
    const st = this.stats;
    if (st.shots <= 0) return 0;
    return clamp01(st.hits / st.shots);
  }

  /* ══════════════════════════════════════════════════════════════════════ */
  /* FRAME                                                                   */
  /* ══════════════════════════════════════════════════════════════════════ */

  update(dt) {
    if (!this.enabled) return;
    if (!(dt > 0)) dt = 0;
    this.time += dt;
    this.stateT += dt;
    this._checksThisFrame = 0;

    this._updateIntensity(dt);
    this._updateStreak(dt);
    this._updateCrates(dt);
    this._runBeats();
    this._updateMusic();

    // low-health accounting for the difficulty model
    const pl = this.ctx.player;
    if (pl && Number.isFinite(pl.health) && pl.alive !== false
      && pl.health < ((pl.maxHealth || 100) * 0.35)) this.lowHealthT += dt;

    switch (this.state) {
      case STATE.BRIEFING:
        // The shipped HUD owns a start screen and fires `game:start` from its
        // DEPLOY button, so normally we wait for that. The timeout exists only
        // so the game is still playable (and screenshot-able by the visual QA
        // harness) with no HUD at all — it must never fire while a menu is up.
        if (this._pendingStart) this._beginDeploy();
        else if (this.stateT > 6.0 && !this._menuUp()) this._beginDeploy();
        break;

      case STATE.DEPLOYING:
        if (this.stateT > 3.2) this._enter(STATE.WAVE);
        break;

      case STATE.WAVE:
        this._updateWave(dt);
        break;

      case STATE.BREATHER:
        break;   // driven entirely by scheduled beats

      case STATE.VICTORY:
      case STATE.DEFEAT:
        this._updateEndScreen();
        break;

      case STATE.RESTARTING:
        if (this.stateT > TUNING.restartFade) {
          this._enter(STATE.BRIEFING);
          this.stateT = 4.4;   // skip most of the briefing dwell on a re-run
        }
        break;

      default:
        break;
    }
  }

  /** Scheduled one-shot beats, measured against stateT. */
  _runBeats() {
    if (!this.beats.length) return;
    for (let i = 0; i < this.beats.length; i++) {
      const b = this.beats[i];
      if (!b || this.stateT < b[0]) continue;
      this.beats[i] = null;
      try { b[1](); } catch (e) { console.error('[director] beat threw', e); }
      if (!this.beats.length) return;   // a beat changed state and cleared us
    }
    let n = 0;
    for (let i = 0; i < this.beats.length; i++) {
      if (this.beats[i]) this.beats[n++] = this.beats[i];
    }
    this.beats.length = n;
  }

  /* ═══════════════════════════════════════════════════ THE INTENSITY MODEL */

  /**
   * The pacing signal.
   *
   *   threat   who is alive, how engaged they are, and how close. A heavy at
   *            12 m is worth far more than a rifleman at 60 m.
   *   dmgIn    recent damage taken, decaying. This is the panic term.
   *   dmgOut   recent damage dealt — the player's own aggression reads as
   *            intensity too; a one-sided massacre is not a lull.
   *   hurt     standing health pressure, squared so the last third bites.
   *   quiet    time since last contact, which DEFLATES the whole thing.
   *
   * The target is chased asymmetrically — fast up, slow down — because that is
   * how adrenaline works. A firefight that just ended still feels loud for a few
   * seconds, and that is exactly the window in which the player wants a breath.
   */
  _updateIntensity(dt) {
    const T = TUNING.intensity;
    const ai = this.ctx.ai;
    const pl = this.ctx.player;

    let threat = 0;
    let engaged = 0;
    if (ai && ai.actors && pl && pl.position) {
      const list = ai.actors;
      for (let i = 0; i < list.length; i++) {
        const a = list[i];
        if (!a || a.removed || !a.alive) continue;
        const base = T.threatBase[a.def ? a.def.id : 'rifleman'] || 0.10;
        const d = a.position.distanceTo(pl.position);
        const prox = clamp(1 - (d - 8) / 45, 0.22, 1.0);
        const band = a.brain ? a.brain.band : AWARE.SEARCHING;
        const eng = band >= AWARE.ENGAGED ? 1.0 : band >= AWARE.SEARCHING ? 0.5 : 0.18;
        if (band >= AWARE.ENGAGED) engaged++;
        threat += base * prox * eng;
      }
    }
    this.threat = clamp01(threat);
    this.engagedCount = engaged;
    if (engaged > 0) this.lastContactT = this.time;

    this.dmgIn = Math.max(0, this.dmgIn - T.dmgInDecay * dt);
    this.dmgOut = Math.max(0, this.dmgOut - T.dmgOutDecay * dt);

    let hurt = 0;
    if (pl && Number.isFinite(pl.health)) {
      const h01 = clamp01(pl.health / ((pl.maxHealth || 100)));
      hurt = (1 - h01) * (1 - h01);
    }

    const q = clamp01((this.time - this.lastContactT) / T.quietWindow);

    let target = T.wThreat * this.threat
      + T.wDamageIn * clamp01(this.dmgIn)
      + T.wDamageOut * clamp01(this.dmgOut)
      + T.wHurt * hurt;
    target = clamp01(target) * (1 - T.quietMul * q);

    // Breathers and menus are AUTHORED silence, not measured silence.
    if (this.state === STATE.BREATHER) target = Math.min(target, 0.10);
    else if (this.state === STATE.BRIEFING || this.state === STATE.VICTORY
      || this.state === STATE.DEFEAT || this.state === STATE.RESTARTING) target = 0;

    this.intensityTarget = target;
    const rate = target > this.intensity ? T.attack : T.release;
    this.intensity = clamp01(damp(this.intensity, target, rate, dt));

    // A SLOW copy, ~2 s time constant. The watchdogs below ask "has this fight
    // been saturated for fifteen seconds", which is a question about the trend.
    // Asking the raw signal instead is a subtle trap: incoming damage makes it
    // flutter several hundredths every burst, so a fight sitting exactly on the
    // ceiling spends half its frames technically below it and the watchdog
    // integrates at a fraction of real time — i.e. never fires.
    this.intensitySlow = clamp01(damp(this.intensitySlow, this.intensity, T.slow, dt));

    // Slowly-bleeding peak, so the debug readout and any HUD that wants a
    // "recent worst" figure sees the spike rather than the instantaneous value.
    this.peak10 = Math.max(this.intensity, this.peak10 - dt * 0.08);
  }

  /**
   * Feed the adaptive music system. Quantised to 20 steps and only sent when it
   * actually moved: a music layer mixer that receives a new value every frame
   * cannot cross-fade anything.
   */
  _updateMusic() {
    const v = Math.round(this.intensity * 20) / 20;
    if (v === this._musicSent) return;
    this._music(v, null);
  }

  /**
   * Hand the pacing signal to the audio system.
   *
   * The synth banks ship three loopable music stems on a `music` bus —
   * `mus_drone` (always there, carries dread), `mus_pulse` (combat is
   * happening) and `mus_tension` (peak) — designed to be crossfaded by combat
   * intensity. This value IS that crossfade parameter: 0 = drone only,
   * ~0.4 = pulse in, ~0.75+ = tension on top.
   *
   * Delivered three ways because AudioSystem is still being written: a method
   * call (several plausible names, first that exists wins), a `music:intensity`
   * event, and a plain `ctx.audioIntensity` field for a poller. Whichever the
   * audio owner picks, they get it.
   */
  _music(intensity01, cue) {
    const v = clamp01(intensity01);
    this._musicSent = Math.round(v * 20) / 20;
    this.ctx.audioIntensity = v;         // plain field, for a poller
    this._aud(['setMusicIntensity', 'setIntensity', 'setCombatIntensity',
      'setMusicLayers', 'setMusicLayer', 'music'], v);
    this._emit('music:intensity', { intensity: v, state: this.state });
    if (cue && cue !== this._musicCue) {
      this._musicCue = cue;
      this._aud(['setMusicState', 'musicState', 'setMusicCue', 'setMusicSection', 'playMusic'],
        cue, v);
      this._emit('music:cue', { cue, intensity: v });
    }
    this._emit('director:intensity', {
      intensity: v, target: this.intensityTarget, state: this.state,
    });
  }

  /* ═════════════════════════════════════════════════════════ WAVE RUNTIME */

  _updateWave(dt) {
    const w = this.wave;
    if (!w) return;
    this.waveT += dt;
    const pacing = w.pacing
      || { ceiling: 0.65, floor: 0.15, prodAfter: 8, relentlessCap: 22, lullTarget: 0.28 };

    // ── offer any group whose clock has come ──────────────────────────────
    while (this.groupCursor < w.groups.length && w.groups[this.groupCursor].at <= this.waveT) {
      this._offerGroup(w.groups[this.groupCursor]);
      this.groupCursor++;
    }

    this.waveAlive = this._countWaveAlive();

    // ── relentlessness watchdog: force the player a breath ────────────────
    //
    // "Relentless" is TIME WITHOUT RELIEF, not time above the spawn ceiling.
    // Measuring it against the ceiling looks equivalent and is not: a fight
    // parked just above the ceiling barely integrates (and one parked just
    // below never does), so the watchdog that is supposed to protect the player
    // silently never fires. Relief is the intensity dropping meaningfully below
    // the wave's ceiling — a gap in the shooting, not the end of the fight.
    const reliefLevel = pacing.ceiling * 0.75;
    if (this.intensitySlow < reliefLevel) this.noReliefT = 0;
    else this.noReliefT += dt;

    if (!this.lull.active && this.noReliefT > pacing.relentlessCap) {
      this.lull.active = true;
      this.lull.t = 0;
      this.lull.reason = 'relentless';
      this.noReliefT = 0;
      this._radio(this.rng.pick(CHATTER.lull));
      this._emit('director:lull', {
        reason: 'relentless', intensity: this.intensity, wave: this.waveIndex + 1,
      });
    }
    if (this.lull.active) {
      this.lull.t += dt;
      // Ends when the fight has genuinely calmed, or after a hard cap: a lull is
      // a held breath, not a stall, and it must never block the round.
      if (this.intensitySlow < pacing.lullTarget || this.lull.t > TUNING.lullMax) {
        this.lull.active = false;
        this.noReliefT = 0;
        this._emit('director:lull:end', { intensity: this.intensity });
      }
    }

    // ── quiet watchdog: prod the player ───────────────────────────────────
    if (this.intensitySlow < pacing.floor) this.belowFloorT += dt;
    else this.belowFloorT = 0;
    if (this.belowFloorT > (pacing.prodAfter || 8)) {
      this.belowFloorT = 0;
      this._prod();
    }

    // ── trickle reinforcements ────────────────────────────────────────────
    const tr = w.trickle;
    if (tr && this.trickleLeft > 0) {
      this.trickleT -= dt;
      if (this.trickleT <= 0) {
        this._releaseTrickle(tr, null);
        let iv = this.rng.range(tr.interval[0], tr.interval[1]);
        const a = TUNING.adapt;
        if (this.skill > a.flankerAt) iv *= 1 - a.reinforceScale;
        else if (this.skill < a.easeAt) iv *= 1 + a.reinforceScale;
        this.trickleT = iv;
      }
    }

    // ── spawn pump ────────────────────────────────────────────────────────
    this.spawnGap -= dt;
    this.spawnRetryT -= dt;
    if (this.queue.length && this.spawnGap <= 0 && this.spawnRetryT <= 0) {
      this._pumpSpawn(pacing);
    }

    // ── win condition ─────────────────────────────────────────────────────
    // Data-driven, from the wave's `win` block:
    //   clear          every body this wave will ever field is down
    //   clear_and_hold as above, then survive `hold` more seconds — the beat of
    //                  silence before the finale resolves, which is what turns
    //                  "the last guy died" into "we held"
    const noMore = this.groupCursor >= w.groups.length
      && this.queue.length === 0 && this.trickleLeft <= 0;
    if (noMore && this.waveAlive === 0 && this.waveSpawned > 0) {
      const win = w.win || { type: 'clear' };
      if (win.type === 'clear_and_hold') {
        if (this.holdT <= 0 && !this._heldAnnounced) {
          this._heldAnnounced = true;
          this._radio('OVERWATCH: no further movement. Hold your position — confirming.');
          this._objective('HOLD POSITION — CONFIRMING CLEAR', w.name);
        }
        this.holdT += dt;
        if (this.holdT >= (win.hold || 6)) { this._waveComplete(); return; }
      } else {
        this._waveComplete();
        return;
      }
    } else {
      this.holdT = 0;
      this._heldAnnounced = false;
    }

    this._infoT -= dt;
    if (this._infoT <= 0) { this._infoT = 0.5; this._pushWaveInfo(); }
  }

  /** Debug hook: `__BLACKOUT.events.emit('director:skip')`. */
  _forceWaveEnd() {
    const ai = this.ctx.ai;
    if (ai && ai.actors) {
      for (let i = 0; i < ai.actors.length; i++) {
        const a = ai.actors[i];
        if (!a || !a.alive || a._dirWave !== this.waveIndex) continue;
        try {
          _v3.set(0, -1, 0);
          a.applyDamage(9999, a.position, _v3, { byPlayer: false });
        } catch (e) {
          try { a.die(); } catch (e2) { /* ignore */ }
        }
      }
    }
    this.queue.length = 0;
    this.trickleLeft = 0;
    this.groupCursor = this.wave ? this.wave.groups.length : 0;
  }

  _countWaveAlive() {
    const ai = this.ctx.ai;
    if (!ai || !ai.actors) return 0;
    let n = 0;
    for (let i = 0; i < ai.actors.length; i++) {
      const a = ai.actors[i];
      if (a && !a.removed && a.alive && a._dirWave === this.waveIndex) n++;
    }
    return n;
  }

  _aliveTotal() {
    const ai = this.ctx.ai;
    if (!ai || !ai.actors) return 0;
    let n = 0;
    for (let i = 0; i < ai.actors.length; i++) {
      const a = ai.actors[i];
      if (a && !a.removed && a.alive) n++;
    }
    return n;
  }

  /** Push a group's bodies onto the spawn queue as individual requests. */
  _offerGroup(g, laneOverride) {
    const n = g.count || 1;
    const lanes = laneOverride || g.lanes || [LANE.MARKET];
    for (let i = 0; i < n; i++) {
      this.queue.push({
        archetype: g.archetype || 'rifleman',
        lanes,
        approach: g.approach || 'hunt',
        squadKey: (g.squad || 'X') + ':' + this.waveIndex,
        def: g.def || null,
        hard: !!g.hard,
      });
    }
    // A dominating player earns one extra flanker per group, entering from the
    // group's LAST lane preference — the least expected one.
    if (this.skill > TUNING.adapt.flankerAt && n >= 2 && g.approach !== 'overwatch') {
      this.queue.push({
        archetype: g.archetype === 'heavy' ? 'assaulter' : (g.archetype || 'rifleman'),
        lanes: lanes.slice().reverse(),
        approach: 'flank',
        squadKey: (g.squad || 'X') + ':' + this.waveIndex,
        def: null, hard: false, bonus: true,
      });
      this.waveBudgetN++;
    }
    this._emit('director:group', {
      archetype: g.archetype, count: n, lanes, approach: g.approach,
    });
  }

  _releaseTrickle(tr, laneOrder) {
    const want = Math.min(this.trickleLeft, this.rng.int(tr.count[0], tr.count[1]));
    if (want <= 0) return;
    const lanes = laneOrder || tr.lanes;
    const key = 'T' + Math.floor(this.waveT / 12) + ':' + this.waveIndex;
    for (let i = 0; i < want; i++) {
      this.queue.push({
        archetype: pickWeighted(tr.archetypes, this.rng),
        lanes,
        approach: tr.approach || 'hunt',
        squadKey: key,
        def: null, hard: false, trickle: true,
      });
    }
    this.trickleLeft -= want;
  }

  /**
   * The prod.
   *
   * The map has been quiet for longer than this wave's floor allows. That is a
   * lull which has outstayed its welcome, and breaking it is the director's job
   * — from a direction the player is NOT currently looking at, with a radio
   * callout so it lands as pressure rather than as a cheap shot.
   */
  _prod() {
    const w = this.wave;
    if (!w) return;

    // Prefer pulling the next scripted group forward: it keeps the wave's
    // authored character intact.
    if (this.groupCursor < w.groups.length) {
      const g = w.groups[this.groupCursor];
      this.groupCursor++;
      const lanes = this._unexpectedFirst(g.lanes || [LANE.MARKET]);
      this._offerGroup(g, lanes);
      this._prodRadio(lanes[0]);
      return;
    }
    const tr = w.trickle;
    if (tr && this.trickleLeft > 0) {
      const lanes = this._unexpectedFirst(tr.lanes);
      this._releaseTrickle(tr, lanes);
      this.trickleT = this.rng.range(tr.interval[0], tr.interval[1]);
      this._prodRadio(lanes[0]);
    }
  }

  _prodRadio(lane) {
    const hint = LANE_HINT[lane] || LANE_COMPASS[lane] || 'UNKNOWN AXIS';
    this._radio(this.rng.pick(CHATTER.prod).replace('{HINT}', hint), true);
    this._sfx('ui_objective', { volume: 0.6 });
    this._emit('director:prod', { lane, hint });
  }

  /**
   * Reorder a lane preference list so the lane the player is LEAST likely to be
   * watching comes first, using the player's actual view direction against each
   * lane's centroid.
   */
  _unexpectedFirst(lanes) {
    const pl = this.ctx.player;
    if (!lanes || lanes.length < 2) return (lanes || []).slice();
    if (!pl || !pl.position || !pl.getForward) return lanes.slice();
    pl.getForward(_fwd);
    _fwd.y = 0;
    if (_fwd.lengthSq() < 1e-6) return lanes.slice();
    _fwd.normalize();
    const scored = [];
    for (let i = 0; i < lanes.length; i++) {
      const lane = lanes[i];
      const c = this.laneCentroid[lane];
      let s = 0;
      if (c) {
        _v2.copy(c).sub(pl.position);
        _v2.y = 0;
        if (_v2.lengthSq() > 1e-6) s = -_fwd.dot(_v2.normalize());  // higher = more behind
      }
      scored.push({ lane, s });
    }
    scored.sort((a, b) => b.s - a.s);
    const out = [];
    for (let i = 0; i < scored.length; i++) out.push(scored[i].lane);
    return out;
  }

  /* ═════════════════════════════════════════════════════════════ SPAWN PUMP */

  /**
   * One body per pump at most, with a stagger between them.
   *
   * Deliberately slow, for two reasons. Building a CharacterModel is the most
   * expensive single allocation in the game and doing four of them in one frame
   * is a visible hitch. More importantly, soldiers arriving one at a time is a
   * rhythm the player can read; eight arriving together is a wall.
   */
  _pumpSpawn(pacing) {
    const req = this.queue[0];
    if (!req) return;

    const ai = this.ctx.ai;
    if (!ai || !ai.spawn) { this.queue.length = 0; return; }

    // An empty map with a full queue is a soft-locked round. If the gates have
    // held everything back for a while and nothing of this wave is still
    // fighting, force one through. Spawn SAFETY is never part of this bypass.
    const forced = req.hard
      || (this.waveAlive === 0 && this.stallT > TUNING.stallRelease);

    // ── population gates: our job, not the AI's ──────────────────────────
    if (!forced) {
      if (this._aliveTotal() >= TUNING.maxAlive
        || (ai.actors ? ai.actors.length : 0) >= TUNING.maxActors) {
        this.spawnRetryT = 0.5;
        this.stallT += 0.5;
        return;
      }
      if (this.waveAlive >= this._concurrentCap()) {
        this.spawnRetryT = 0.4;
        this.stallT += 0.4;
        return;
      }

      // ── pacing gates: this is where the lulls come from ────────────────
      if (this.lull.active) { this.spawnRetryT = 0.6; this.stallT += 0.6; return; }
      if (this.intensity > (pacing.ceiling || 0.65)) {
        this.spawnRetryT = 0.6;
        this.stallT += 0.6;
        return;
      }
    }

    // ── find somewhere it is LEGAL to appear ─────────────────────────────
    const point = this._findSpawnPoint(req.lanes);
    if (!point) {
      this.spawnRetryT = TUNING.spawnRetry;
      this.stallT += TUNING.spawnRetry;
      return;
    }

    const actor = this._spawnOne(req, point);
    if (!actor) { this.spawnRetryT = 0.5; return; }
    this.queue.shift();
    this.stallT = 0;
    this.spawnGap = this.rng.range(0.42, 0.85);
  }

  /**
   * Pick a spawn point. HARD RULES, in order:
   *   1. at least TUNING.minSpawnDist metres from the player
   *   2. outside the camera frustum, OR line of sight genuinely blocked
   *   3. not a point we already used in the last 8 seconds
   *
   * If nothing passes we return null and the caller WAITS. Spawning something in
   * front of the player to keep a schedule is never the right trade.
   */
  _findSpawnPoint(lanes) {
    const list = (lanes && lanes.length) ? lanes : [LANE.MARKET];
    let best = null;
    let bestScore = -1e9;

    for (let li = 0; li < list.length; li++) {
      const bucket = this.spawnPoints.byLane[list[li]];
      if (!bucket || !bucket.length) continue;
      const lanePenalty = li * 6.0;   // strongly prefer the authored lane order

      for (let i = 0; i < bucket.length; i++) {
        const sp = bucket[i];
        if (this.time - sp.lastUsed < 8.0) continue;
        const ok = this._spawnSafety(sp.pos);
        if (ok <= 0) continue;
        let score = ok * 10 - lanePenalty;
        score -= sp.uses * 1.4;          // spread the load across the lane
        score += this.rng() * 2.2;       // break ties, stay varied
        if (score > bestScore) { bestScore = score; best = sp; }
      }
      // Good enough in a preferred lane: stop paying for visibility checks on
      // the fallback lanes.
      if (best && bestScore > 12) break;
      if (this._checksThisFrame >= TUNING.spawnChecksPerFrame) break;
    }
    if (best) {
      best.lastUsed = this.time;
      best.uses++;
    }
    return best;
  }

  /**
   * @returns 0 illegal, 1 legal (in view but occluded), 2 legal (out of view),
   *          3 legal (out of view AND occluded — the ideal).
   */
  _spawnSafety(pos) {
    const pl = this.ctx.player;
    if (!pl || !pl.position) return 3;

    if (pos.distanceTo(pl.position) < TUNING.minSpawnDist) return 0;

    let inView = false;
    if (pl.getForward && pl.getEyePosition) {
      pl.getEyePosition(_eye);
      pl.getForward(_fwd);
      _v3.copy(pos);
      _v3.y += 1.0;                       // aim the test at the torso
      _v3.sub(_eye);
      const len = _v3.length();
      if (len > 1e-4) {
        _v3.multiplyScalar(1 / len);
        inView = _v3.dot(_fwd) > Math.cos(this._viewGuard());
      }
    }

    if (!inView) return this._occluded(pos, pl) ? 3 : 2;
    // Inside the view cone: only legal if the world is genuinely in the way.
    return this._occluded(pos, pl) ? 1 : 0;
  }

  /** Half-angle of the cone we treat as "the player can see this". */
  _viewGuard() {
    if (this._guard !== undefined) return this._guard;
    const cam = this.ctx.camera;
    let half = 50 * Math.PI / 180;
    if (cam && cam.isPerspectiveCamera) {
      const vHalf = (cam.fov * Math.PI / 180) * 0.5;
      const aspect = (cam.aspect && cam.aspect > 0.2) ? cam.aspect : 16 / 9;
      half = Math.atan(Math.tan(vHalf) * aspect);
    }
    this._guard = Math.min(1.5, half + TUNING.viewGuardMargin);
    return this._guard;
  }

  _occluded(pos, pl) {
    if (this._checksThisFrame >= TUNING.spawnChecksPerFrame) return false;
    this._checksThisFrame++;
    const nav = this.ctx.level && this.ctx.level.navMesh;
    if (nav && nav.isVisibleEye) {
      try { return !nav.isVisibleEye(pl.position, pos, pl.eyeHeight || 1.65, 1.45); }
      catch (e) { /* fall through to physics */ }
    }
    const ph = this.ctx.physics;
    if (ph && ph.raycast) {
      _eye.copy(pl.position);
      _eye.y += pl.eyeHeight || 1.65;
      _v2.copy(pos);
      _v2.y += 1.3;
      const dist = _v2.distanceTo(_eye);
      if (dist < 1e-3) return false;
      _v2.sub(_eye).multiplyScalar(1 / dist);
      try { return ph.raycast(_eye, _v2, dist - 0.3, MASK_WORLD) !== null; }
      catch (e) { return false; }
    }
    return false;
  }

  /* ═════════════════════════════════════════════════════════════ SPAWNING */

  _spawnOne(req, point) {
    const ai = this.ctx.ai;
    const ap = APPROACH[req.approach] || APPROACH.hunt;

    // Build the archetype override: the approach profile first, then the group's
    // own overrides on top. ai/definitions.resolveDef() merges this onto the
    // real archetype, so shared data is never mutated.
    let def = req.archetype;
    const over = Object.assign({}, ap.def || null, req.def || null);
    if (Object.keys(over).length > 0) {
      over.archetype = req.archetype;
      def = over;
    }

    // Face roughly toward the player so nobody materialises with his back to the
    // fight, but keep some spread so a group does not arrive in formation.
    let yaw = point.yaw;
    const pl = this.ctx.player;
    if (pl && pl.position) {
      _v2.copy(pl.position).sub(point.pos);
      yaw = Math.atan2(-_v2.x, -_v2.z) + this.rng.range(-0.5, 0.5);
    }

    const squad = this.squadMap.get(req.squadKey) || null;
    let actor = null;
    try {
      actor = ai.spawn(def, point.pos, yaw, squad ? { squad } : undefined);
    } catch (e) {
      console.error('[director] spawn failed', e);
      return null;
    }
    if (!actor) return null;

    if (!squad && actor.squad) this.squadMap.set(req.squadKey, actor.squad);
    actor._dirWave = this.waveIndex;
    actor._dirLane = point.lane;
    actor._dirApproach = req.approach;

    this._applyApproach(actor, ap);

    this.waveSpawned++;
    this.waveAlive++;
    this._emit('director:spawn', {
      archetype: actor.def ? actor.def.id : req.archetype,
      lane: point.lane, approach: req.approach,
      position: actor.position, wave: this.waveIndex + 1,
    });
    return actor;
  }

  /**
   * Seed what the soldier BELIEVES at the moment he appears.
   *
   * This is the whole difference between "an enemy appeared over there" and "an
   * enemy was already moving on you when you found him", and it costs nothing at
   * runtime — a couple of writes to the blackboard the AI already maintains. The
   * position error matters: a relayed contact is "he's by the truck", never a
   * GPS fix, and a squad that walks confidently to the wrong sandbag is far more
   * convincing than one that beelines to the player.
   */
  _applyApproach(actor, ap) {
    const b = actor.brain;
    if (!b) return;
    const pl = this.ctx.player;
    try {
      if (ap.awareness > 0 && pl && pl.position) {
        const err = ap.lkpError || 0;
        b.lkp.set(
          pl.position.x + (err ? this.rng.gauss(0, err * 0.5) : 0),
          pl.position.y,
          pl.position.z + (err ? this.rng.gauss(0, err * 0.5) : 0),
        );
        b.hasLkp = true;
        b.lkpAge = 0;
        b.awareness = Math.max(b.awareness || 0, ap.awareness);
      }
      if (ap.engageDelay) {
        b.engageDelay = Math.max(b.engageDelay || 0,
          this.rng.range(ap.engageDelay[0], ap.engageDelay[1]));
      }
      if (ap.role) b.role = ap.role;
      // A pushing element shares the belief so the squad advances as one unit
      // instead of three men discovering the player independently.
      if (ap.awareness >= 0.7 && actor.squad && actor.squad.onContact && b.hasLkp) {
        actor.squad.onContact(actor, b.lkp);
      }
    } catch (e) { /* AI contract drift must never break a spawn */ }
  }

  /* ══════════════════════════════════════════════════════════════════════ */
  /* SCORING                                                                 */
  /* ══════════════════════════════════════════════════════════════════════ */

  _onFire() {
    this.stats.shots++;
    this._shotT = this.time;
    this._shotCredited = false;
  }

  _onHitActor(p) {
    if (!p || !p.actor) return;
    // TWO systems emit hit:actor for one bullet — Ballistics (which knows the
    // distance and that the player fired it) and Actor.applyDamage (which knows
    // the hitbox region). Merge the richest fields from both, and credit the
    // SHOT only once.
    const isPlayerShot = p.byPlayer === true || Number.isFinite(p.distance);
    let rec = this._lastHit.get(p.actor);
    if (!rec) { rec = { headshot: false, distance: 0, t: -999, pen: false }; }
    if (p.isHeadshot) rec.headshot = true;
    if (Number.isFinite(p.distance) && p.distance > rec.distance) rec.distance = p.distance;
    if (p.penetrated) rec.pen = true;
    rec.t = this.time;
    this._lastHit.set(p.actor, rec);

    if (Number.isFinite(p.damage)) {
      this.stats.damageDealt += p.damage;
      this.dmgOut += p.damage / TUNING.intensity.dmgOutScale;
    }
    if (isPlayerShot && !this._shotCredited && this.time - this._shotT < 0.6) {
      this._shotCredited = true;
      this.stats.hits++;
    }
    this.lastContactT = this.time;
  }

  _onActorDeath(p) {
    if (!p || !p.actor) return;
    const actor = p.actor;
    // actor:death is emitted by BOTH Ballistics and Actor.die for a single kill.
    if (this._counted.has(actor)) return;
    this._counted.add(actor);

    if (p.byPlayer === false) return;

    const rec = this._lastHit.get(actor);
    const fresh = !!(rec && (this.time - rec.t) < 1.2);
    const headshot = !!(p.headshot || p.isHeadshot || (fresh && rec.headshot));
    let dist = fresh && rec.distance > 0 ? rec.distance : 0;
    if (!dist && this.ctx.player && this.ctx.player.position && actor.position) {
      dist = actor.position.distanceTo(this.ctx.player.position);
    }
    const melee = !!p.melee;
    const explosive = !fresh && !melee;  // nothing shot it in 1.2 s -> blast

    // ── multipliers ───────────────────────────────────────────────────────
    let mul = 1;
    const tags = [];
    if (headshot) { mul *= SCORING.headshotMul; tags.push('HEADSHOT'); }
    if (dist > 0 && dist < SCORING.closeRange) { mul *= SCORING.closeMul; tags.push('CLOSE'); }
    else if (dist > SCORING.longRange) { mul *= SCORING.longMul; tags.push('LONG'); }
    if (fresh && rec.pen) { mul *= SCORING.wallbangMul; tags.push('THROUGH COVER'); }
    if (explosive) { mul *= SCORING.grenadeMul; tags.push('EXPLOSIVE'); }
    if (melee) { mul *= SCORING.closeMul; tags.push('MELEE'); }

    // ── streak / combo ────────────────────────────────────────────────────
    this.streak = this.streakT > 0 ? this.streak + 1 : 1;
    this.streakT = SCORING.streakWindow;
    if (this.streak > this.bestStreak) this.bestStreak = this.streak;
    const streakMul = Math.min(SCORING.streakMax, 1 + (this.streak - 1) * SCORING.streakStep);
    mul *= streakMul;
    if (this.streak >= 3) tags.push('x' + this.streak);

    const base = (actor.def && actor.def.score) || p.score || 100;
    const amount = Math.round(base * mul);

    const st = this.stats;
    st.kills++;
    if (headshot) st.headshots++;
    if (explosive) st.explosive++;
    if (melee) st.melee++;
    if (!explosive && !melee && dist > st.longestShot) st.longestShot = dist;
    const arch = (actor.def && actor.def.id) || 'unknown';
    st.byArchetype[arch] = (st.byArchetype[arch] || 0) + 1;
    st.bestStreak = this.bestStreak;

    this._addScore(amount, tags.length ? tags.join(' ') : 'KILL', mul);
    this.lastContactT = this.time;
    this.dmgOut += 0.18;   // a kill is a spike of its own
    if (actor._dirWave === this.waveIndex) this.waveAlive = Math.max(0, this.waveAlive - 1);
    this._emit('director:kill', {
      archetype: arch, headshot, distance: dist, streak: this.streak,
      multiplier: mul, amount, total: this.score, tags,
    });
  }

  _addScore(amount, reason, mul) {
    if (!(amount > 0)) return;
    this.score += amount;
    this.stats.score = this.score;
    this._pushScore(amount, reason, mul);
  }

  _updateStreak(dt) {
    if (this.streakT > 0) {
      this.streakT -= dt;
      if (this.streakT <= 0) {
        if (this.streak > 1) this._emit('director:streak:end', { streak: this.streak });
        this.streak = 0;
      }
    }
    this._hud(['setStreak', 'streak', 'setCombo'],
      this.streak, Math.max(0, this.streakT / SCORING.streakWindow));
  }

  _onPlayerDamaged(p) {
    const d = (p && p.damage) || 0;
    this.stats.damageTaken += d;
    this.waveDamage += d;
    this.dmgIn += d / TUNING.intensity.dmgInScale;
    this.lastContactT = this.time;
  }

  /* ══════════════════════════════════════════════════════════════════════ */
  /* DEATH + RESTART                                                         */
  /* ══════════════════════════════════════════════════════════════════════ */

  _onPlayerDied() {
    if (this.state === STATE.DEFEAT || this.state === STATE.RESTARTING) return;
    this.deaths++;
    this.stats.deaths = this.deaths;
    // Repeated deaths are the clearest possible signal that we are pushing too
    // hard. Back off — quietly.
    this.skill = clamp(this.skill - 0.35, -1, 1);
    this._enter(STATE.DEFEAT);
  }

  /** Death / victory screen: accept a redeploy input after a readable beat. */
  _updateEndScreen() {
    if (this.stateT < TUNING.deathScreenDelay) return;
    if (!this._restartArmed) {
      this._restartArmed = true;
      this._hud(['armRestart', 'showRestartPrompt'], true);
      this._emit('director:restart:armed', {});
    }
    const input = this.ctx.input;
    if (!input || !input.wasPressed) return;
    let go = false;
    try {
      go = input.wasPressed('fire') || input.wasPressed('use')
        || input.wasPressed('jump') || input.wasPressed('reload');
    } catch (e) { go = false; }
    if (go) this.restart();
  }

  /**
   * FULL in-place reset. No page reload.
   *
   * Order matters. The AI goes first because its ragdolls hold physics bodies;
   * then loose physics, then VFX, then the player — Player.respawn() emits
   * `player:respawn`, which is what makes WeaponSystem restock mags, reserves
   * and grenades, so it has to happen after the world is clean.
   */
  restart() {
    const ctx = this.ctx;
    if (this.state === STATE.RESTARTING) return;
    this._emit('director:restart', {});

    // 1. wave machine
    this.beats.length = 0;
    this.queue.length = 0;
    this.squadMap.clear();
    this.wave = null;
    this.waveIndex = -1;
    this.waveT = 0;
    this.waveAlive = 0;
    this.waveSpawned = 0;
    this.waveBudgetN = 0;
    this.groupCursor = 0;
    this.trickleLeft = 0;
    this.trickleT = 1e9;
    this._killsAtWaveStart = 0;
    this.lull.active = false;
    this.noReliefT = 0;
    this.belowFloorT = 0;
    this.spawnGap = 0;
    this.spawnRetryT = 0;
    this.stallT = 0;
    this.holdT = 0;
    this._heldAnnounced = false;

    // 2. AI
    this._clearAI();

    // 3. physics debris + ragdolls
    try { if (ctx.physics && ctx.physics.clearBodies) ctx.physics.clearBodies(); }
    catch (e) { /* ignore */ }
    const rds = ctx.physics && ctx.physics.ragdolls;
    if (rds && ctx.physics.removeRagdoll) {
      for (let i = rds.length - 1; i >= 0; i--) {
        try { ctx.physics.removeRagdoll(rds[i]); } catch (e) { /* ignore */ }
      }
    }

    // 4. VFX + screen effects
    try { if (ctx.vfx && ctx.vfx.clear) ctx.vfx.clear(); } catch (e) { /* ignore */ }
    try { if (ctx.renderer && ctx.renderer.setDamageVignette) ctx.renderer.setDamageVignette(0); }
    catch (e) { /* ignore */ }
    try { if (ctx.renderer && ctx.renderer.setLowHealth) ctx.renderer.setLowHealth(0); }
    catch (e) { /* ignore */ }

    // 5. player + weapons (respawn -> player:respawn -> weapons restock)
    const sp = ctx.level && ctx.level.spawns && ctx.level.spawns.player;
    try {
      if (ctx.player && ctx.player.respawn) {
        ctx.player.respawn(sp ? sp.pos : null, sp ? sp.yaw : undefined);
      } else if (ctx.player && ctx.player.hp && ctx.player.hp.reset) {
        ctx.player.hp.reset();
      }
    } catch (e) { console.error('[director] player respawn failed', e); }
    try { if (ctx.engine && ctx.engine.setPaused) ctx.engine.setPaused(false); }
    catch (e) { /* ignore */ }

    // 6. score, stats, intensity
    this.score = 0;
    this.streak = 0;
    this.streakT = 0;
    this.bestStreak = 0;
    this.stats = this._blankStats();
    this.stats.deaths = this.deaths;
    this.summary = null;
    this.intensity = 0;
    this.intensitySlow = 0;
    this.intensityTarget = 0;
    this.threat = 0;
    this.dmgIn = 0;
    this.dmgOut = 0;
    this.peak10 = 0;
    this.engagedCount = 0;
    this.lastContactT = -999;
    this._musicSent = -1;
    this._musicCue = '';
    this.lowHealthT = 0;
    this.waveDamage = 0;
    this._counted = new WeakSet();
    this._lastHit = new WeakMap();
    this._shotCredited = true;
    this._runStart = this.time;
    this._restartArmed = false;
    // Deterministic re-runs: the same seed produces the same round again.
    try { this.rng.reseed(this._seed0); } catch (e) { /* ignore */ }

    // 7. world support + UI
    for (let i = 0; i < this.spawnPoints.all.length; i++) {
      this.spawnPoints.all[i].lastUsed = -1e9;
      this.spawnPoints.all[i].uses = 0;
    }
    this._regenCrates(false);
    // Clear whatever screen is up. The HUD also hides its death card on
    // `player:respawn` (emitted above), so this is belt and braces for the
    // keyboard redeploy path where the HUD did not initiate the restart.
    const hud = ctx.hud;
    if (hud && typeof hud.showScreen === 'function' && hud.screenName) {
      try { hud.showScreen(null); } catch (e) { /* ignore */ }
    } else {
      this._hud(['hideDeathScreen', 'hideSummary', 'hideOverlays', 'clearOverlays']);
    }
    try { if (ctx.input && ctx.input.requestLock) ctx.input.requestLock(); }
    catch (e) { /* needs a user gesture; the HUD's own button path covers it */ }
    this._pushScore(0, 'RESET', 1);
    this._music(0, 'ambient');

    this._enter(STATE.RESTARTING);
  }

  /**
   * Tear down every actor without disposing the AI system itself. AISystem has
   * no clear() of its own, so we do exactly what its corpse collector does — all
   * at once — and reset the derived bookkeeping it caches per actor.
   */
  _clearAI() {
    const ai = this.ctx.ai;
    if (!ai) return;
    const list = ai.actors;
    if (list) {
      for (let i = list.length - 1; i >= 0; i--) {
        const a = list[i];
        if (!a) continue;
        try {
          if (a.squad && a.squad.remove) a.squad.remove(a);
          if (a._laserMesh) {
            if (a._laserMesh.parent) a._laserMesh.parent.remove(a._laserMesh);
            a._laserMesh = null;
          }
          a.dispose();
        } catch (e) { console.error('[director] actor dispose failed', e); }
      }
      list.length = 0;
    }
    if (ai.squads) ai.squads.length = 0;
    if (ai.coverClaims) ai.coverClaims.clear();
    if (ai._losCache) ai._losCache.clear();
    if (ai.pathQueue) ai.pathQueue.length = 0;
    if (ai.grenades) ai.grenades.length = 0;
    ai.alive = 0;
    if (ai.stats) { ai.stats.actors = 0; ai.stats.alive = 0; }
  }

  /* ══════════════════════════════════════════════════════════════════════ */
  /* DEBUG                                                                   */
  /* ══════════════════════════════════════════════════════════════════════ */

  /** `__BLACKOUT.director.debugDump()` */
  debugDump() {
    const w = this.wave;
    const lines = [];
    lines.push(`director state=${this.state} t=${this.stateT.toFixed(1)}`
      + ` wave=${this.waveIndex + 1}/${WAVES.length}${w ? ' (' + w.name + ')' : ''}`
      + ` skill=${this.skill.toFixed(2)} score=${this.score}`);
    lines.push(`  intensity=${this.intensity.toFixed(2)} -> ${this.intensityTarget.toFixed(2)}`
      + ` slow=${this.intensitySlow.toFixed(2)}`
      + ` peak10=${this.peak10.toFixed(2)} threat=${this.threat.toFixed(2)}`
      + ` dmgIn=${this.dmgIn.toFixed(2)} dmgOut=${this.dmgOut.toFixed(2)}`
      + ` engaged=${this.engagedCount} quiet=${(this.time - this.lastContactT).toFixed(1)}s`
      + ` lull=${this.lull.active ? this.lull.reason : 'no'}`
      + ` noRelief=${this.noReliefT.toFixed(1)} below=${this.belowFloorT.toFixed(1)}`);
    lines.push(`  queue=${this.queue.length} trickleLeft=${this.trickleLeft}`
      + ` waveAlive=${this.waveAlive}/${this._concurrentCap()}`
      + ` spawned=${this.waveSpawned}/${this.waveBudgetN}`
      + ` aliveTotal=${this._aliveTotal()}`
      + ` actors=${(this.ctx.ai && this.ctx.ai.actors) ? this.ctx.ai.actors.length : 0}`);
    lines.push(`  kills=${this.stats.kills} hs=${this.stats.headshots}`
      + ` acc=${(this.accuracy() * 100).toFixed(0)}% (${this.stats.hits}/${this.stats.shots})`
      + ` streak=${this.streak}/${this.bestStreak}`
      + ` longest=${this.stats.longestShot.toFixed(1)}m`
      + ` dmgTaken=${Math.round(this.stats.damageTaken)}`);
    const crates = [];
    for (let i = 0; i < this.crates.length; i++) {
      crates.push(this.crates[i].def.id + (this.crates[i].active ? '+' : '-'));
    }
    lines.push('  crates: ' + crates.join(' '));
    const s = lines.join('\n');
    if (this.ctx.debug && this.ctx.debug.enabled) console.log(s);
    return s;
  }

  /* ══════════════════════════════════════════════════════════════════════ */
  /* DISPOSE                                                                 */
  /* ══════════════════════════════════════════════════════════════════════ */

  dispose() {
    const ev = this.ctx.events;
    if (ev && this._handlers) {
      for (const k in this._handlers) ev.off(k, this._handlers[k]);
    }
    this._handlers = null;
    if (this._crateRoot) {
      if (this._crateRoot.parent) this._crateRoot.parent.remove(this._crateRoot);
      this._crateRoot = null;
    }
    for (const g of this._owned.geo) { try { g.dispose(); } catch (e) { /* ignore */ } }
    for (const m of this._owned.mat) { try { m.dispose(); } catch (e) { /* ignore */ } }
    this._owned.geo.length = 0;
    this._owned.mat.length = 0;
    this.crates.length = 0;
    this.queue.length = 0;
    this.beats.length = 0;
    this.squadMap.clear();
  }
}

function fmtTime(s) {
  const t = Math.max(0, Math.floor(s || 0));
  const m = Math.floor(t / 60);
  return m + ':' + String(t % 60).padStart(2, '0');
}

export { STATE as DIRECTOR_STATE };

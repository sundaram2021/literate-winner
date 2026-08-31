// ---------------------------------------------------------------------------
// src/weapons/WeaponSystem.js — the orchestrator.
//
// Owns: ammunition state, fire timing and fire modes, the ADS/scope state, the
// reload state machine, weapon switching, melee, grenades, shell-casing and
// discarded-magazine physics, and every weapon event in the ARCHITECTURE.md
// table. Delegates geometry and animation to Viewmodel, world contact to
// Ballistics, kick to RecoilController, and thrown explosives to GrenadeSystem.
//
// FRAME MODEL. Everything here happens in `update(dt)` at render rate, one
// order after the player (10 -> 20). Firing at render rate rather than in the
// fixed step is deliberate and correct for an FPS: a shot must leave the barrel
// on the frame the button was pressed, using the aim direction the player can
// actually see. Sub-frame fire timing is preserved by carrying the fire-rate
// remainder, so a 1050 rpm weapon fires 17.5 rounds a second at 60 fps *and* at
// 144 fps rather than being quantised to the frame rate.
//
// Every cross-system call is optional-chained. VFX, audio, AI and the HUD may
// all still be stubs; the game must boot, aim, shoot, reload and kill without
// any of them.
// ---------------------------------------------------------------------------

import * as THREE from 'three';
import { ACTION } from '../core/Input.js';
import { MASK } from '../world/Physics.js';
import { clamp, clamp01, lerp, smootherstep } from '../core/mathx.js';

import { WEAPONS, LOADOUT, MELEE_ID, getWeaponDef } from './definitions.js';
import { Viewmodel } from './Viewmodel.js';
import { Ballistics } from './Ballistics.js';
import { RecoilController } from './Recoil.js';
import { GrenadeSystem } from './Grenade.js';

/* ------------------------------------------------------------------ scratch */
const _eye = new THREE.Vector3();
const _dir = new THREE.Vector3();
const _muzzle = new THREE.Vector3();
const _v = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _m4 = new THREE.Matrix4();
const _firePayload = { weapon: null, origin: _muzzle, dir: _dir, spread: 0, ammo: 0 };
const _ammoPayload = { weapon: null, mag: 0, reserve: 0, grenades: 0, magSize: 0 };

/** Per-weapon runtime state. Pure data; the definition stays immutable. */
function makeSlot(def) {
  return {
    def,
    mag: def.magSize || 0,
    reserve: def.reserve || 0,
    chambered: (def.magSize || 0) > 0,
    bloom: 0,
    everFired: false,
  };
}

export class WeaponSystem {
  constructor(ctx) {
    this.ctx = ctx;
    this.order = 20;

    this.defs = WEAPONS;
    this.slots = [];             // runtime state, indexed like LOADOUT
    this.weapons = [];           // contract: the definitions, in slot order
    this.index = 0;
    this.current = null;         // the active runtime slot
    this.melee = null;           // the knife's runtime slot
    this.meleeActive = false;

    this.viewmodel = new Viewmodel(ctx);
    this.ballistics = new Ballistics(ctx);
    this.recoil = new RecoilController(ctx);
    this.grenades = new GrenadeSystem(ctx);

    // ---- fire timing ----
    this.fireCooldown = 0;
    this.fireRemainder = 0;
    this.triggerHeld = false;
    this.triggerLatch = false;   // blocks repeat fire in the single-shot modes
    this.actionLock = 0;         // seconds until the weapon can fire again

    // ---- reload ----
    this.reloading = false;
    this.reloadKind = 'tactical';
    this.shellsLoaded = 0;
    this.pendingSwitch = -1;

    // ---- ads / scope ----
    this.ads = false;
    this.adsFactor = 0;
    this.scoped = false;
    this.holdingBreath = false;
    this.breath = 1;             // 1 = full lungs, 0 = spent
    this.breathHold01 = 0;

    // ---- casings / dropped mags ----
    this._casePool = [];
    this._caseGeo = null;
    this._caseMat = null;
    this._magDrops = [];
    this._pendingCases = [];
    for (let i = 0; i < 8; i++) this._pendingCases.push({ active: false, t: 0, def: null });
    this._delays = [];
    for (let i = 0; i < 12; i++) this._delays.push({ t: 0, fn: null });

    this._state = {
      adsFactor: 0, speed01: 0, sprinting: false, tacSprint: false,
      crouched: false, sliding: false, airborne: false, mantling: false,
      lookDX: 0, lookDY: 0, bobPhase: undefined, holdBreath01: 0,
      breathFatigue01: 0, breath01: 0.35, firing: false, muzzle: _muzzle,
      bloom: 0, slideFactor: 0,
    };
    this._handlers = null;
    this._disposed = false;
    this.stats = { triangles: 0, drawCalls: 0, perWeapon: {} };

    // Bound once, shared by every spawned body. Creating these per casing would
    // allocate two closures twelve times a second for the whole game.
    this._onBodyImpact = (b, impulse) => {
      if (impulse < (b.impactMin || 0.06)) return;
      try {
        this.ctx.audio?.playAt?.(b.impactTag || 'casing_metal', b.position,
          { volume: clamp(impulse * (b.impactVol || 3), 0.1, 0.8) });
      } catch (e) { /* audio may be a stub */ }
    };
    this._onCaseRemoved = (b) => { if (b.mesh) b.mesh.visible = false; };
    this._onMagRemoved = (b) => {
      for (const d of this._magDrops) if (d.body === b) { d.inUse = false; d.body = null; }
      if (b.mesh) {
        b.mesh.visible = false;
        if (b.mesh.parent) b.mesh.parent.remove(b.mesh);
      }
    };
  }

  /* =================================================================== init */

  init() {
    this.viewmodel.init();
    this.viewmodel.onTimelineEvent = (name, idx) => this._onTimelineEvent(name, idx);
    this.grenades.init(this.viewmodel.mats);

    // Build the loadout in slot order, then pre-build every viewmodel so the
    // first switch to a weapon never costs a geometry hitch mid-firefight.
    for (const id of LOADOUT) {
      const def = getWeaponDef(id);
      if (!def) continue;
      const slot = makeSlot(def);
      this.slots.push(slot);
      this.weapons.push(def);
      try { this.viewmodel.load(def); } catch (e) { console.warn('[weapons] preload', id, e); }
    }
    const knifeDef = getWeaponDef(MELEE_ID);
    if (knifeDef) {
      this.melee = makeSlot(knifeDef);
      try { this.viewmodel.load(knifeDef); } catch (e) { /* the placeholder covers it */ }
    }
    this.stats = this.viewmodel.stats;

    this._buildCasingPool();
    this._bindEvents();

    if (this.slots.length) {
      this.index = 0;
      this.current = this.slots[0];
      this.viewmodel.setWeapon(this.current.def);
      this.recoil.setWeapon(this.current.def);
      this._emitAmmo();
    }
    if (this.ctx.debug && this.ctx.debug.enabled) {
      this.ctx.debug.log('viewmodel budget', JSON.stringify(this.stats.perWeapon));
    }
    return this;
  }

  _bindEvents() {
    const ev = this.ctx.events;
    if (!ev || typeof ev.on !== 'function') return;
    this._handlers = {
      'player:footstep': (p) => this.viewmodel.onFootstep(!!(p && p.running)),
      'player:land': (p) => this.viewmodel.onLand(clamp01((p && p.impact ? p.impact : 0.4) / 10)),
      'player:died': () => this._onDeath(),
      'player:respawn': () => this._onRespawn(),
      'ammo:pickup': (p) => this.addAmmo(p && p.amount, p && p.weapon),
      'grenade:pickup': (p) => this.grenades.addGrenades(p && p.amount),
    };
    for (const k in this._handlers) ev.on(k, this._handlers[k]);
  }

  _buildCasingPool() {
    // One shared 5 mm cylinder, scaled per calibre. Casings are the most
    // numerous physics object in the game, so they get exactly one geometry and
    // one material between all of them.
    this._caseGeo = new THREE.CylinderGeometry(0.0024, 0.0026, 0.020, 7, 1);
    this._caseGeo.rotateX(Math.PI / 2);
    this._caseMat = (this.viewmodel.mats && this.viewmodel.mats.metal)
      || new THREE.MeshStandardMaterial();
    for (let i = 0; i < 24; i++) {
      const m = new THREE.Mesh(this._caseGeo, this._caseMat);
      m.name = 'casing';
      m.visible = false;
      m.castShadow = false;
      this._casePool.push(m);
    }
  }

  /* ================================================================= getters */

  get def() { return this.current ? this.current.def : null; }
  get ammo() { return this.current ? this.current.mag : 0; }
  get reserve() { return this.current ? this.current.reserve : 0; }
  get magSize() { return this.def ? this.def.magSize : 0; }
  get grenadeCount() { return this.grenades.count; }
  get isReloading() { return this.reloading; }
  get isADS() { return this.ads; }

  /* ==================================================================== API */

  /** Contract method: switch to loadout index `i`. */
  switchTo(i) {
    if (!this.slots.length) return false;
    const n = this.slots.length;
    const target = ((i % n) + n) % n;
    if (!this.meleeActive && target === this.index && !this.reloading) return false;
    if (this.viewmodel.action === 'switchOut' || this.viewmodel.action === 'switchIn') return false;
    this._abortReload();
    this.grenades.cancelCook();
    const from = this.def;
    this.pendingSwitch = target;
    const t = (from && from.switchTime && from.switchTime.lower) || 0.24;
    this.viewmodel.startSwitchOut(t);
    this.actionLock = Math.max(this.actionLock, t);
    try {
      this.ctx.audio?.play?.((from && from.audio && from.audio.lower) || 'weapon_lower');
    } catch (e) { /* stub */ }
    return true;
  }

  /** Cycle forward or back (Q / mouse wheel). */
  next(dir) { return this.switchTo(this.index + (dir < 0 ? -1 : 1)); }

  /** Contract method. Player pushes this on its own ADS edge. */
  setADS(on) {
    const want = !!on && !!this.current && !this.viewmodel.isBusy();
    if (want === this.ads) return;
    this.ads = want;
    if (!want) this.holdingBreath = false;
    this.ctx.events?.emit('weapon:ads', { weapon: this.def, ads: this.ads });
  }

  /** Contract method: request a reload. Returns true if one started. */
  reload() {
    const s = this.current;
    if (!s || this.reloading || this.meleeActive) return false;
    if (this.viewmodel.isBusy()) return false;
    const def = s.def;
    if (!def.magSize) return false;
    const cap = def.magSize + (def.chamberExtra && s.chambered ? 1 : 0);
    if (s.mag >= cap) return false;
    if (s.reserve <= 0) return false;

    this.reloading = true;
    this.shellsLoaded = 0;
    if (def.tubeFed) {
      // Tube-fed: one shell at a time, interruptible.
      this.reloadKind = 'shell';
      this.viewmodel.startShellInsert(def.reload.shell, 0);
    } else {
      const empty = s.mag <= 0;
      this.reloadKind = empty ? 'empty' : 'tactical';
      this.viewmodel.startReload(empty ? def.reload.empty : def.reload.tactical);
    }
    this.actionLock = Math.max(this.actionLock, 0.12);
    this.ctx.events?.emit('weapon:reload:start', { weapon: def, kind: this.reloadKind });
    return true;
  }

  /**
   * Contract method: fire once if the weapon is able to. Returns true if a
   * round left the barrel. Safe to call every frame — the rate limiter is here.
   */
  fire() {
    const s = this.current;
    if (!s) return false;
    if (this.actionLock > 0 || this.reloading || this.viewmodel.isBusy()) return false;
    const def = s.def;

    if (def.melee) return this._meleeStrike(def);
    if (s.mag <= 0) { this._dryFire(def); return false; }

    // ---- resolve the shot ------------------------------------------------
    const player = this.ctx.player;
    if (player && player.getEyePosition) player.getEyePosition(_eye);
    else if (this.ctx.camera) _eye.copy(this.ctx.camera.position);
    if (player && player.getForward) player.getForward(_dir);
    else if (this.ctx.camera) this.ctx.camera.getWorldDirection(_dir);
    _dir.normalize();

    // The tracer starts at the real muzzle so it reads as coming out of the gun;
    // the hitscan starts at the eye so it matches the crosshair exactly.
    this.viewmodel.getWorldPoint('muzzle', _muzzle);

    const st = this._state;
    st.muzzle = _muzzle;
    st.bloom = s.bloom;
    const spread = this.ballistics.spreadFor(def, st);

    s.mag--;
    s.everFired = true;
    if (s.mag <= 0) s.chambered = false;

    this.ballistics.fire(def, _eye, _dir, st);

    // ---- recoil ----------------------------------------------------------
    const kick = this.recoil.fire(def, this.adsFactor, st.speed01, st.crouched);
    this.viewmodel.onFire(kick, def);
    try { this.ctx.renderer?.shake?.(kick.shake, 0.13); } catch (e) { /* stub */ }

    // ---- bloom -----------------------------------------------------------
    s.bloom = clamp(s.bloom + (def.bloomPerShot || 0.005), 0,
      (def.spread && def.spread.bloomMax) || 0.05);

    // ---- rate limiting, with sub-frame carry ------------------------------
    const period = 60 / Math.max(30, def.rpm || 600);
    this.fireCooldown = period - this.fireRemainder;
    this.fireRemainder = 0;
    if (def.fireMode !== 'auto') this.triggerLatch = true;

    // ---- mechanical follow-through ---------------------------------------
    if (def.fireMode === 'pump') {
      // The pump cycle is the rate limiter AND the animation: fire, rack, and
      // you cannot fire again until the forend is closed.
      const pt = def.pumpTime || 0.62;
      this.actionLock = pt * 0.86;
      this.viewmodel.startPump(pt);
      this._delay(pt * 0.12, () => {
        try { this.ctx.audio?.play?.(def.audio.pumpBack); } catch (e) { /* stub */ }
      });
      this._delay(pt * 0.55, () => {
        try { this.ctx.audio?.play?.(def.audio.pumpForward); } catch (e) { /* stub */ }
      });
      this._ejectCasing(def, pt * 0.22);
    } else if (def.fireMode === 'bolt') {
      const bt = def.boltTime || 1.05;
      this.actionLock = bt * 0.88;
      this.viewmodel.startBoltCycle(bt);
      this._delay(bt * 0.14, () => {
        try { this.ctx.audio?.play?.(def.audio.boltPull); } catch (e) { /* stub */ }
      });
      this._delay(bt * 0.62, () => {
        try { this.ctx.audio?.play?.(def.audio.boltRelease); } catch (e) { /* stub */ }
      });
      this._ejectCasing(def, bt * 0.34);
    } else {
      this.actionLock = 0;
      this._ejectCasing(def, (def.shell && def.shell.delay) || 0.012);
    }

    // ---- presentation ----------------------------------------------------
    _firePayload.weapon = def;
    _firePayload.origin = _muzzle;
    _firePayload.dir = _dir;
    _firePayload.spread = spread;
    _firePayload.ammo = s.mag;
    this.ctx.events?.emit('weapon:fire', _firePayload);
    try {
      this.viewmodel.getMuzzleMatrix(_m4);
      this.ctx.vfx?.muzzleFlash?.(_m4, def);
    } catch (e) { /* stub */ }
    try {
      this.ctx.audio?.playAt?.(def.audio.fire, _muzzle, {
        pitch: def.audio.firePitch || 1, volume: 1,
      });
      if (def.audio.fireTail) this.ctx.audio?.play?.(def.audio.fireTail, { volume: 0.7 });
    } catch (e) { /* stub */ }

    // The bolt locks back on the last round for the weapons that do that.
    if (s.mag <= 0 && def.fireMode !== 'pump' && def.fireMode !== 'bolt') {
      this.viewmodel.setBoltHeld(true);
    }
    this._emitAmmo();
    return true;
  }

  _dryFire(def) {
    if (this.actionLock > 0) return;
    this.actionLock = 0.22;
    this.ctx.events?.emit('weapon:dryfire', { weapon: def });
    try { this.ctx.audio?.play?.(def.audio.dry || 'dry_click'); } catch (e) { /* stub */ }
    this.viewmodel.triggerT = 0;
    // Auto-reload on an empty trigger pull is what players expect.
    if (this.current && this.current.reserve > 0) this.reload();
  }

  /* ================================================================== melee */

  _meleeStrike(def) {
    this.actionLock = 60 / Math.max(30, def.rpm || 90);
    this.viewmodel.startMelee();
    this.ctx.events?.emit('weapon:melee', { weapon: def });
    try { this.ctx.audio?.play?.(def.audio.fire || 'knife_swing'); } catch (e) { /* stub */ }
    try { this.ctx.renderer?.shake?.(0.18, 0.10); } catch (e) { /* stub */ }
    // Resolve part-way through the swing, not on the input frame — the damage
    // has to land when the blade visibly arrives.
    this._delay(0.16, () => this._resolveMelee(def));
    return true;
  }

  _resolveMelee(def) {
    const physics = this.ctx.physics;
    const player = this.ctx.player;
    if (!physics || !player) return;
    if (player.getEyePosition) player.getEyePosition(_eye);
    else if (this.ctx.camera) _eye.copy(this.ctx.camera.position);
    if (player.getForward) player.getForward(_dir);
    else if (this.ctx.camera) this.ctx.camera.getWorldDirection(_dir);
    const range = def.meleeRange || 2.0;
    const arc = Math.cos(def.meleeArc === undefined ? 0.55 : def.meleeArc);

    // A straight ray first (a lunge should reward aim), then a cone sweep so a
    // near-miss on a moving target still connects.
    let hitActor = null;
    let hitPoint = null;
    let hitNormal = null;
    const h = physics.raycast ? physics.raycast(_eye, _dir, range, MASK.ACTOR | MASK.WORLD, player) : null;
    if (h && h.actor) {
      hitActor = h.actor;
      hitPoint = _v.copy(h.point);
      hitNormal = _v2.copy(h.normal);
    }
    if (!hitActor && physics.sphereOverlap) {
      _v.copy(_eye).addScaledVector(_dir, range * 0.55);
      const list = physics.sphereOverlap(_v, range * 0.72, MASK.ACTOR);
      let best = null;
      let bestD = Infinity;
      for (let i = 0; i < list.length; i++) {
        const a = list[i];
        if (!a || a === player || !a.position) continue;
        _v2.copy(a.position);
        _v2.y += 1.0;
        _v2.sub(_eye);
        const d = _v2.length();
        if (d > range * 1.15) continue;
        _v2.multiplyScalar(1 / Math.max(1e-4, d));
        if (_v2.dot(_dir) < arc) continue;
        if (d < bestD) { bestD = d; best = a; }
      }
      if (best) {
        hitActor = best;
        hitPoint = _v.copy(best.position);
        hitPoint.y += 1.1;
        hitNormal = _v2.copy(_dir).multiplyScalar(-1);
      }
    }

    if (hitActor) {
      const amount = (def.damage && def.damage.max) || 135;
      let isKill = false;
      try {
        if (hitActor.applyDamage) hitActor.applyDamage(amount, hitPoint, _dir);
        else if (Number.isFinite(hitActor.health)) hitActor.health -= amount;
      } catch (e) { /* AI contract drift */ }
      if (Number.isFinite(hitActor.health) && hitActor.health <= 0) isKill = true;
      this.ctx.events?.emit('hit:actor', {
        actor: hitActor, point: hitPoint.clone(), normal: hitNormal.clone(),
        damage: amount, isHeadshot: false, isKill, weapon: def, hitbox: 'torso',
        melee: true, byPlayer: true,
      });
      if (isKill) {
        this.ctx.events?.emit('actor:death', { actor: hitActor, byPlayer: true, melee: true });
        this.ctx.events?.emit('score', { amount: 150, reason: 'melee' });
      } else {
        this.ctx.events?.emit('actor:damaged', { actor: hitActor, damage: amount, fromDir: _dir });
      }
      try { this.ctx.vfx?.blood?.(hitPoint, hitNormal); } catch (e) { /* stub */ }
      try { this.ctx.audio?.playAt?.(def.audio.hitFlesh || 'knife_flesh', hitPoint); } catch (e) { /* stub */ }
    } else if (h) {
      this.ctx.events?.emit('hit:surface', {
        point: h.point.clone(), normal: h.normal.clone(), material: h.surface,
        incoming: _dir.clone(), energy: 20, weapon: def,
      });
      try { this.ctx.vfx?.impact?.(h.point, h.normal, h.surface, 18); } catch (e) { /* stub */ }
      try { this.ctx.audio?.playAt?.(def.audio.hit || 'knife_hit', h.point); } catch (e) { /* stub */ }
    }
  }

  /* ============================================================== reloading */

  _abortReload() {
    if (!this.reloading) return;
    this.reloading = false;
    this.viewmodel.magHidden = false;
    this.viewmodel.cancelAction();
    this.ctx.events?.emit('weapon:reload:end', { weapon: this.def, completed: false });
  }

  /** Timeline callback. See definitions.js for the event vocabulary. */
  _onTimelineEvent(name, loopIndex) {
    const s = this.current;
    if (!s) return;
    const def = s.def;
    const a = def.audio || {};
    switch (name) {
      case 'magRelease':
        try { this.ctx.audio?.play?.(a.magRelease); } catch (e) { /* stub */ }
        break;
      case 'magDrop':
        this._dropMagazine(def);
        try { this.ctx.audio?.play?.(a.magOut); } catch (e) { /* stub */ }
        break;
      case 'magHide':
        this.viewmodel.magHidden = true;
        break;
      case 'magShow':
        this.viewmodel.magHidden = false;
        break;
      case 'magIn':
        try { this.ctx.audio?.play?.(a.magIn); } catch (e) { /* stub */ }
        this.viewmodel.kickZV += 0.22;      // a real jolt as the magazine seats
        this.viewmodel.kickPitchV -= 0.18;
        break;
      case 'boltPull':
        try { this.ctx.audio?.play?.(a.boltPull); } catch (e) { /* stub */ }
        break;
      case 'boltRelease':
        try { this.ctx.audio?.play?.(a.boltRelease); } catch (e) { /* stub */ }
        this.viewmodel.setBoltHeld(false);
        this.viewmodel.kickZV += 0.34;
        this.viewmodel.kickPitchV -= 0.26;
        break;
      case 'slideRelease':
        try { this.ctx.audio?.play?.(a.slideRelease); } catch (e) { /* stub */ }
        this.viewmodel.setBoltHeld(false);
        this.viewmodel.kickZV += 0.30;
        break;
      case 'shellIn':
        try { this.ctx.audio?.play?.(a.shellIn); } catch (e) { /* stub */ }
        break;
      case 'ammoSet':
        if (def.tubeFed) this._loadOneShell();
        else this._completeMagReload();
        break;
      case 'done':
        this._reloadSegmentDone(loopIndex);
        break;
      default:
        break;
    }
  }

  _completeMagReload() {
    const s = this.current;
    if (!s) return;
    const def = s.def;
    const keepChambered = !!(def.chamberExtra && this.reloadKind === 'tactical' && s.chambered);
    const cap = def.magSize + (keepChambered ? 1 : 0);
    const take = Math.min(cap - s.mag, s.reserve);
    s.mag += Math.max(0, take);
    s.reserve -= Math.max(0, take);
    s.chambered = s.mag > 0;
    s.bloom = 0;
    this._emitAmmo();
  }

  _loadOneShell() {
    const s = this.current;
    if (!s) return;
    if (s.mag >= s.def.magSize || s.reserve <= 0) return;
    s.mag++;
    s.reserve--;
    s.chambered = true;
    this.shellsLoaded++;
    this._emitAmmo();
  }

  _reloadSegmentDone(loopIndex) {
    const s = this.current;
    if (!s || !this.reloading) return;
    const def = s.def;
    if (def.tubeFed) {
      // Keep inserting shells while there is room, ammo and no interrupt.
      const room = s.mag < def.magSize;
      if (room && s.reserve > 0 && !this.triggerHeld && this.pendingSwitch < 0) {
        this.viewmodel.startShellInsert(def.reload.shell, (loopIndex || 0) + 1);
        return;
      }
    }
    this.reloading = false;
    this.ctx.events?.emit('weapon:reload:end', { weapon: def, completed: true });
  }

  /* =========================================================== casings/mags */

  /** Queue a casing ejection `delay` seconds from now. */
  _ejectCasing(def, delay) {
    if (!def.shell || !def.shell.eject) return;
    for (const p of this._pendingCases) {
      if (!p.active) { p.active = true; p.t = delay; p.def = def; return; }
    }
    this._spawnCasing(def);   // pool exhausted at an absurd rate: eject now
  }

  _spawnCasing(def) {
    const physics = this.ctx.physics;
    const shell = def.shell;
    if (!physics || !physics.acquireBody || !shell) return;
    this.viewmodel.getWorldPoint('shellEject', _v);
    const marks = this.viewmodel.model && this.viewmodel.model.marks;
    const side = (marks && marks.shellEject && marks.shellEject.x < 0) ? -1 : 1;
    this.viewmodel.getWorldDir(side * (shell.out || 1), shell.up || 0.6, 0.22, _v2);

    const rng = this.ctx.rng || Math.random;
    const sp = (shell.speed || 3) * (0.8 + rng() * 0.4);
    const j = (shell.spreadAngle || 0.3) * 0.5;
    _v2.x += (rng() * 2 - 1) * j;
    _v2.y += (rng() * 2 - 1) * j;
    _v2.z += (rng() * 2 - 1) * j;
    _v2.normalize().multiplyScalar(sp);
    const pv = this.ctx.player && this.ctx.player.velocity;
    if (pv) _v2.addScaledVector(pv, 0.9);

    const body = physics.acquireBody();
    const sz = shell.size || [0.005, 0.005, 0.02];
    body.setBox(sz[0] * 0.5, sz[1] * 0.5, sz[2] * 0.5, shell.mass || 0.01);
    body.position.copy(_v);
    body.velocity.copy(_v2);
    const spin = shell.spin || 24;
    body.angular.set((rng() * 2 - 1) * spin, (rng() * 2 - 1) * spin, (rng() * 2 - 1) * spin);
    body.restitution = 0.42;
    body.friction = 0.42;
    body.rollFriction = 0.10;
    body.angularDamping = 0.10;
    body.surface = shell.surface || 'metal';
    body.kind = 'casing';
    body.mask = MASK.DEBRIS;
    body.persistent = false;
    body.lifetime = 9;
    body.collideBodies = false;   // 24 casings colliding with each other is not worth it

    let mesh = null;
    for (const m of this._casePool) { if (!m.visible) { mesh = m; break; } }
    if (mesh) {
      mesh.visible = true;
      mesh.scale.set(sz[0] / 0.005, sz[1] / 0.005, sz[2] / 0.020);
      mesh.position.copy(_v);
      if (this.ctx.scene) this.ctx.scene.add(mesh);
      body.mesh = mesh;
      body.removeMeshOnDestroy = false;
      body.onRemoved = this._onCaseRemoved;
    }
    // Plain fields rather than a `userData` object literal: this runs twelve
    // times a second and an object per casing is pure garbage.
    body.impactTag = shell.audio || 'casing_metal';
    body.impactMin = 0.06;
    body.impactVol = 3;
    body.onContact = this._onBodyImpact;
    physics.addBody(body);
    try { this.ctx.vfx?.shell?.(body.position, def); } catch (e) { /* stub */ }
  }

  /**
   * Spawn a REAL rigid body for the discarded magazine. The whole point of
   * animating the reload is that the magazine you just dropped is still lying
   * on the floor thirty seconds later.
   */
  _dropMagazine(def) {
    const physics = this.ctx.physics;
    const vm = this.viewmodel;
    if (!physics || !physics.acquireBody || !vm.model) return;
    const magPart = vm.model.parts && vm.model.parts.mag;
    if (!magPart) return;

    vm.getWorldPoint('magWell', _v);
    vm.getWorldDir(0, -1, 0.12, _v2);
    const rng = this.ctx.rng || Math.random;
    _v2.multiplyScalar(1.1 + rng() * 0.5);
    const pv = this.ctx.player && this.ctx.player.velocity;
    if (pv) _v2.addScaledVector(pv, 0.85);

    const body = physics.acquireBody();
    const h = def.cls === 'pistol' ? [0.012, 0.045, 0.015]
      : def.cls === 'sniper' ? [0.014, 0.035, 0.028]
        : [0.013, 0.050, 0.026];
    body.setBox(h[0], h[1], h[2], 0.18);
    body.position.copy(_v);
    body.velocity.copy(_v2);
    body.angular.set((rng() * 2 - 1) * 5, (rng() * 2 - 1) * 5, (rng() * 2 - 1) * 5);
    body.restitution = 0.20;
    body.friction = 0.72;
    body.rollFriction = 0.30;
    body.surface = 'rubber';
    body.kind = 'debris';
    body.mask = MASK.DEBRIS;
    body.persistent = false;
    body.lifetime = 45;

    // Reuse the viewmodel magazine's geometry: an Object3D clone shares the
    // buffers, so a dropped mag is the same object at zero memory cost.
    let mesh = null;
    let rec = null;
    for (const d of this._magDrops) {
      if (!d.inUse && d.forId === def.id) { mesh = d.mesh; rec = d; break; }
    }
    if (!mesh) {
      try {
        mesh = magPart.clone(true);
        mesh.name = 'droppedMag';
        rec = { mesh, forId: def.id, inUse: false, body: null };
        this._magDrops.push(rec);
      } catch (e) { mesh = null; }
    }
    if (mesh && this.ctx.scene) {
      rec.inUse = true;
      rec.body = body;
      mesh.visible = true;
      mesh.position.copy(_v);
      mesh.quaternion.identity();
      this.ctx.scene.add(mesh);
      body.mesh = mesh;
      body.removeMeshOnDestroy = false;
      body.onRemoved = this._onMagRemoved;
    }
    body.impactTag = 'mag_drop';
    body.impactMin = 0.15;
    body.impactVol = 1;
    body.onContact = this._onBodyImpact;
    physics.addBody(body);
  }

  /* ================================================================== input */

  _pollInput() {
    const input = this.ctx.input;
    const player = this.ctx.player;
    const locked = !!(input && input.locked) && !this.ctx.engine?.paused;
    const alive = !player || player.state !== 'dead';
    if (!input || !locked || !alive) {
      this.triggerHeld = false;
      this.triggerLatch = false;
      this.holdingBreath = false;
      return;
    }

    // ---- weapon selection ------------------------------------------------
    if (input.wasPressed(ACTION.slot1)) this.switchTo(0);
    else if (input.wasPressed(ACTION.slot2)) this.switchTo(1);
    else if (input.wasPressed(ACTION.slot3)) this.switchTo(this.slots.length - 1);
    else if (input.wasPressed(ACTION.swap)) this.next(1);
    const wheel = input.consumeWheel ? input.consumeWheel() : 0;
    if (wheel) this.next(wheel);

    // ---- reload ----------------------------------------------------------
    if (input.wasPressed(ACTION.reload)) this.reload();

    // ---- grenade: press to pull the pin and cook, release to throw --------
    if (input.wasPressed(ACTION.grenade)) {
      if (this.grenades.beginCook()) {
        this.viewmodel.startThrow();
        this._abortReload();
      }
    }
    if (this.grenades.cooking && !input.isDown(ACTION.grenade)) this._throwGrenade();

    // ---- hold breath while scoped; otherwise the melee key means melee ----
    const canHold = this.scoped && this.adsFactor > 0.6
      && !!(this.def && this.def.ads && this.def.ads.holdBreath);
    this.holdingBreath = canHold && input.isDown(ACTION.use) && this.breath > 0.02;
    if (input.wasPressed(ACTION.melee)) {
      if (this.def && this.def.melee) this.fire();
      else this._quickMelee();
    }

    // ---- trigger ---------------------------------------------------------
    const down = input.isDown(ACTION.fire);
    if (!down) this.triggerLatch = false;
    this.triggerHeld = down;
  }

  /** A buttstock / knife jab with whatever is in hand — never a weapon switch. */
  _quickMelee() {
    const def = this.def;
    if (!def || this.actionLock > 0 || this.reloading) return;
    const knife = this.melee ? this.melee.def : def;
    this.viewmodel.startMelee();
    this.actionLock = 0.42;
    this.ctx.events?.emit('weapon:melee', { weapon: def });
    try { this.ctx.audio?.play?.('melee_swing'); } catch (e) { /* stub */ }
    this._delay(0.16, () => this._resolveMelee(knife));
  }

  _throwGrenade() {
    const player = this.ctx.player;
    if (player && player.getEyePosition) player.getEyePosition(_eye);
    else if (this.ctx.camera) _eye.copy(this.ctx.camera.position);
    if (player && player.getForward) player.getForward(_dir);
    else if (this.ctx.camera) this.ctx.camera.getWorldDirection(_dir);
    // Throw from slightly forward of the eye and biased upward, so a level
    // throw arcs the way a player expects instead of clipping their own wall.
    _v.copy(_eye).addScaledVector(_dir, 0.35);
    _v2.copy(_dir);
    _v2.y += 0.18;
    _v2.normalize();
    if (this.grenades.release(_v, _v2, this.ads ? 0.72 : 1.0)) {
      this.viewmodel.startThrow();
      this._emitAmmo();
    }
  }

  /* ================================================================= update */

  update(dt) {
    if (this._disposed) return;
    const d = dt > 0 ? Math.min(dt, 0.1) : 0;

    this._pollInput();
    this._runDelays(d);
    this._updateBreath(d);

    // ---- finish a pending weapon switch ----------------------------------
    if (this.pendingSwitch >= 0 && this.viewmodel.action !== 'switchOut') {
      const target = this.pendingSwitch;
      this.pendingSwitch = -1;
      const from = this.def;
      this.index = target;
      this.current = this.slots[target];
      this.meleeActive = false;
      this.viewmodel.setWeapon(this.current.def);
      this.recoil.setWeapon(this.current.def);
      this.viewmodel.setBoltHeld(this.current.mag <= 0 && this.current.everFired);
      const t = (this.current.def.switchTime && this.current.def.switchTime.raise) || 0.34;
      this.viewmodel.startSwitchIn(t);
      this.actionLock = Math.max(this.actionLock, t * 0.72);
      this.ctx.events?.emit('weapon:switch', { from, to: this.current.def });
      try {
        this.ctx.audio?.play?.(this.current.def.audio.raise || 'weapon_raise');
      } catch (e) { /* stub */ }
      this._emitAmmo();
    }

    // ---- timers ----------------------------------------------------------
    if (this.actionLock > 0) this.actionLock = Math.max(0, this.actionLock - d);
    if (this.fireCooldown > 0) {
      this.fireCooldown -= d;
      if (this.fireCooldown < 0) {
        // Carry the overshoot so the next shot is early by exactly as much as
        // this one was late. Without this, rate of fire quantises to the frame.
        this.fireRemainder = Math.min(-this.fireCooldown, 0.05);
        this.fireCooldown = 0;
      }
    }
    this.recoil.update(d);

    // ---- bloom recovery --------------------------------------------------
    const s = this.current;
    if (s) s.bloom = Math.max(0, s.bloom - (s.def.bloomRecover || 0.08) * d);

    // ---- ADS: the player owns the easing curve; we mirror it -------------
    const player = this.ctx.player;
    this.adsFactor = player && Number.isFinite(player.adsFactor)
      ? player.adsFactor
      : (this.ads ? Math.min(1, this.adsFactor + d / 0.22) : Math.max(0, this.adsFactor - d / 0.22));
    if (player && typeof player.isADS === 'boolean') this.ads = player.isADS;
    this.scoped = !!(this.def && this.def.ads && this.def.ads.scope);

    // ---- repeat fire -----------------------------------------------------
    if (this.triggerHeld && this.fireCooldown <= 0 && s) {
      if (s.def.fireMode === 'auto' || !this.triggerLatch) this.fire();
    }

    // ---- viewmodel -------------------------------------------------------
    this._gatherState();
    this.viewmodel.update(d, this._state);

    // ---- scoped magnification -------------------------------------------
    this._applyScopedFov();

    this.grenades.update(d);
  }

  fixedUpdate(dt) {
    if (this._disposed) return;
    this.ballistics.fixedUpdate(dt);
    this.grenades.fixedUpdate(dt);
  }

  /* ------------------------------------------------------------ sub-updates */

  _gatherState() {
    const st = this._state;
    const player = this.ctx.player;
    const mv = player && player.movement;
    st.adsFactor = this.adsFactor;
    st.speed01 = player && Number.isFinite(player.speed01) ? player.speed01 : 0;
    const ps = player ? player.state : 'idle';
    st.sprinting = !!(mv && mv.sprinting) || ps === 'run';
    st.tacSprint = !!(mv && mv.tacSprint);
    st.crouched = ps === 'crouch' || !!(mv && mv.crouching);
    st.sliding = ps === 'slide' || !!(mv && mv.sliding);
    st.airborne = ps === 'air' || (mv ? mv.grounded === false : false);
    st.mantling = !!(player && player.isMantling);
    st.slideFactor = player && Number.isFinite(player.slideFactor) ? player.slideFactor : 0;
    const ld = player && player.lookDelta;
    st.lookDX = ld ? ld.x : 0;
    st.lookDY = ld ? ld.y : 0;
    const rig = player && player.rig;
    st.bobPhase = rig && Number.isFinite(rig.bobPhase) ? rig.bobPhase : undefined;
    st.holdBreath01 = this.breathHold01;
    st.breathFatigue01 = 1 - this.breath;
    // Breathing effort: stamina loss and injury both raise the idle sway.
    const stam = mv && Number.isFinite(mv.stamina) ? clamp01(1 - mv.stamina) : 0;
    const hurt = player && Number.isFinite(player.health)
      ? clamp01(1 - player.health / Math.max(1, player.maxHealth || 100)) : 0;
    st.breath01 = clamp01(Math.max(0.28, Math.max(stam, hurt * 1.1)));
    st.firing = this.triggerHeld;
    st.bloom = this.current ? this.current.bloom : 0;
    st.muzzle = _muzzle;
    return st;
  }

  _updateBreath(dt) {
    const hb = this.def && this.def.ads && this.def.ads.holdBreath;
    if (this.holdingBreath && hb) {
      this.breath = Math.max(0, this.breath - dt / (hb.time || 4));
      this.breathHold01 = Math.min(1, this.breathHold01 + dt / 0.18);
      if (this.breath <= 0) {
        this.holdingBreath = false;
        try {
          this.ctx.audio?.play?.((this.def.audio && this.def.audio.breathOut) || 'breath_out');
        } catch (e) { /* stub */ }
      }
    } else {
      this.breathHold01 = Math.max(0, this.breathHold01 - dt / 0.30);
      this.breath = Math.min(1, this.breath + dt / (hb ? (hb.recover || 6) : 6));
    }
  }

  /**
   * Real scope magnification. CameraRig owns the FOV and rewrites it every
   * frame in its own update (order 10); this runs at order 20, so writing the
   * base FOV here wins for this frame and is refreshed cleanly next frame. The
   * compensation mirrors RenderPipeline's own ADS multiply, so the number that
   * reaches the projection matrix is exactly the authored scoped FOV — which is
   * what makes the overlay's mil-dot subtension honest.
   */
  _applyScopedFov() {
    const r = this.ctx.renderer;
    if (!r) return;
    const ads = this.def && this.def.ads;
    if (!this.scoped || !ads || !ads.scopedFov) return;
    // Only take over once the weapon is genuinely at the eye, and ease in so
    // the zoom does not pop.
    const k = smootherstep(clamp01((this.adsFactor - 0.45) / 0.55));
    if (k <= 0.0005) return;
    const blend = Number.isFinite(r._adsBlend) ? clamp01(r._adsBlend) : 0;
    const HIP_FOV = 75;
    const ADS_FOV = 55;          // CameraRig's own authored endpoints
    const unscoped = lerp(HIP_FOV, ADS_FOV, this.adsFactor);
    const want = lerp(unscoped, ads.scopedFov, k);
    const comp = want / Math.max(0.35, 1 - 0.2 * blend);
    if (typeof r.setFov === 'function') r.setFov(comp);
    else r.baseFov = comp;
    const input = this.ctx.input;
    if (input && Number.isFinite(ads.sensScale)) {
      input.adsSensScale = lerp(0.65, ads.sensScale, k);
    }
  }

  /* ================================================================== misc */

  /** Tiny delayed-callback ring. Twelve slots is more than the game ever needs. */
  _delay(t, fn) {
    for (const d of this._delays) {
      if (!d.fn) { d.t = t; d.fn = fn; return; }
    }
    fn();
  }

  _runDelays(dt) {
    for (const d of this._delays) {
      if (!d.fn) continue;
      d.t -= dt;
      if (d.t <= 0) {
        const fn = d.fn;
        d.fn = null;
        try { fn(); } catch (e) { console.warn('[weapons] delayed callback threw', e); }
      }
    }
    for (const p of this._pendingCases) {
      if (!p.active) continue;
      p.t -= dt;
      if (p.t <= 0) { p.active = false; const def = p.def; p.def = null; this._spawnCasing(def); }
    }
  }

  _emitAmmo() {
    const s = this.current;
    _ammoPayload.weapon = s ? s.def : null;
    _ammoPayload.mag = s ? s.mag : 0;
    _ammoPayload.reserve = s ? s.reserve : 0;
    _ammoPayload.magSize = s ? s.def.magSize : 0;
    _ammoPayload.grenades = this.grenades.count;
    this.ctx.events?.emit('weapon:ammo', _ammoPayload);
  }

  /** Ammo pickup. `weaponId` omitted tops up whatever is in hand. */
  addAmmo(amount, weaponId) {
    const n = amount || 1;
    for (const s of this.slots) {
      if (weaponId ? s.def.id !== weaponId : s !== this.current) continue;
      const cap = s.def.maxReserve || (s.def.reserve * 2);
      s.reserve = Math.min(cap, s.reserve + n);
    }
    this._emitAmmo();
  }

  _onDeath() {
    this.triggerHeld = false;
    this.grenades.cancelCook();
    this._abortReload();
    this.ads = false;
    this.holdingBreath = false;
  }

  _onRespawn() {
    for (const s of this.slots) {
      s.mag = s.def.magSize || 0;
      s.reserve = s.def.reserve || 0;
      s.chambered = true;
      s.bloom = 0;
      s.everFired = false;
    }
    this.grenades.reset();
    this.grenades.count = 3;
    this.recoil.reset();
    this.ballistics.reset();
    this.index = 0;
    this.current = this.slots[0] || null;
    if (this.current) {
      this.viewmodel.setWeapon(this.current.def);
      this.recoil.setWeapon(this.current.def);
    }
    this.breath = 1;
    this.breathHold01 = 0;
    this.pendingSwitch = -1;
    this.actionLock = 0;
    this._emitAmmo();
  }

  dispose() {
    if (this._disposed) return;
    this._disposed = true;
    const ev = this.ctx.events;
    if (ev && this._handlers) for (const k in this._handlers) ev.off(k, this._handlers[k]);
    this._handlers = null;
    for (const m of this._casePool) if (m.parent) m.parent.remove(m);
    this._casePool.length = 0;
    for (const d of this._magDrops) if (d.mesh && d.mesh.parent) d.mesh.parent.remove(d.mesh);
    this._magDrops.length = 0;
    try { this._caseGeo?.dispose?.(); } catch (e) { /* ignore */ }
    this.grenades.dispose();
    this.ballistics.dispose();
    this.viewmodel.dispose();
  }
}

export { WEAPONS };

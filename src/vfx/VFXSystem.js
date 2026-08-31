// src/vfx/VFXSystem.js — the VFX orchestrator.
//
// Owns two GPU particle systems (world + viewmodel), two dynamic light pools,
// the decal batcher, the tracer pool, shell casings, and every effect module.
// It is primarily an EVENT CONSUMER: nothing here needs to know how weapons, AI
// or the director are implemented. The direct API from the architecture contract
// (`impact`, `muzzleFlash`, `tracer`, `explosion`, `blood`, `shell`, `decal`)
// exists and works, but the game can also just emit events and get the full show.
//
// PARTICLE BUDGET (see _worldClasses below)
//   world      19,120 instances across 9 classes
//   viewmodel      800 instances across 2 classes
//   total      ~19,900 particles, 11 draw calls
//
// Every world class is simulated analytically in the vertex shader, so a full
// firefight costs the CPU only the bytes it writes at spawn. The single exception
// is `cpuSpark` (120 instances) which needs real collision to bounce.
//
// DRAW CALL BUDGET
//   11 particle classes + 1 tracer mesh + 1 shockwave mesh
//    + 10 decal buckets + 1 debris-chunk mesh + 1 casing mesh  =  25
//
// ALLOCATION: zero in `update()` and zero in every spawn path. All vectors,
// matrices and colours are module-level scratch; particle spawns write floats
// into preallocated Float32Arrays through ring buffers.

import * as THREE from 'three';
import { ParticleSystem, Emitter } from './ParticleSystem.js';
import { DecalManager } from './DecalManager.js';
import { Tracers, TRACER_FRIENDLY, TRACER_HOSTILE, TRACER_HEAVY } from './Tracers.js';
import { buildVFXAtlas, PUFF, FIRE } from './effects/atlas.js';
import { DepthResolve } from './effects/DepthResolve.js';
import { LightPool } from './effects/LightPool.js';
import { Impacts } from './effects/Impacts.js';
import { MuzzleFlash } from './effects/MuzzleFlash.js';
import { Blood } from './effects/Blood.js';
import { Explosions } from './effects/Explosion.js';
import { Shells } from './effects/Shells.js';
import { Ambient } from './effects/Ambient.js';
import { S } from './effects/common.js';
import { MASK } from '../world/Physics.js';

/* ------------------------------------------------------------------ scratch -- */
const _v = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _head = new THREE.Vector3();
const _sun = new THREE.Vector3(0.4, 0.5, 0.76);
const _sunCol = new THREE.Color(1.0, 0.83, 0.66);
const _amb = new THREE.Color(0.28, 0.31, 0.36);
const _bufSize = new THREE.Vector2();
const _m4 = new THREE.Matrix4();
const _vmMuzzle = new THREE.Matrix4();

/* Effect kinds for duplicate suppression. `impact` and `decal` share an id on
 * purpose: `impact()` already places its own bullet hole, so a follow-up
 * `decal()` call for the same point must be dropped. */
const K_IMPACT = 1;
const K_BLOOD = 2;
const K_EXPLOSION = 3;
const K_TRACER = 4;

/* ------------------------------------------------------------------ quality -- */

const QUALITY = {
  low: { spawn: 0.32, motes: 0.22, depth: 0.5, soft: true, lights: 3, vmLights: 1, atlas: 'low' },
  medium: { spawn: 0.6, motes: 0.5, depth: 0.5, soft: true, lights: 4, vmLights: 2, atlas: 'medium' },
  high: { spawn: 1.0, motes: 1.0, depth: 0.5, soft: true, lights: 5, vmLights: 2, atlas: 'high' },
  ultra: { spawn: 1.3, motes: 1.0, depth: 0.75, soft: true, lights: 5, vmLights: 2, atlas: 'high' },
};

export class VFXSystem {
  constructor(ctx) {
    this.ctx = ctx;
    this.order = 50;
    this.name = 'VFXSystem';

    this.enabled = true;
    this.quality = QUALITY[ctx?.quality] ? ctx.quality : 'high';
    this.preset = QUALITY[this.quality];

    // Constructed lazily in init(): main.js back-fills ctx AFTER construction, so
    // dereferencing ctx.renderer / ctx.materials here would be a contract break.
    this.ps = null;
    this.vmPs = null;
    this.em = new Emitter();
    this.vmEm = new Emitter();
    this.decals = null;
    this.tracers = null;
    this.lights = null;
    this.vmLights = null;
    this.impacts = null;
    this.muzzle = null;
    this.bloodFx = null;
    this.explosions = null;
    this.shells = null;
    this.ambient = null;
    this.depth = null;
    this.atlas = null;
    this._ready = false;
    this._vmFlashThisFrame = false;
    this._slideAcc = 0;

    // Tracer bookkeeping: `weapon:fire` gives origin+dir, `hit:*` gives the end
    // point. Matching the two decouples us from weapon internals entirely.
    this._fire = {
      origin: new THREE.Vector3(),
      dir: new THREE.Vector3(0, 0, -1),
      t: -99,
      fromPlayer: false,
      heavy: false,
      weapon: null,
    };
    this._roundCounter = 0;
    this._time = 0;

    // ---- duplicate suppression -------------------------------------------
    // WeaponSystem/Ballistics quite reasonably does BOTH: emits `hit:surface`
    // (so audio and HUD can react) and calls `ctx.vfx.impact()` directly. We
    // subscribe to the events AND expose the direct API, so without this every
    // impact, blood spray and explosion would be spawned twice — double the
    // particles for identical visuals, and double the cost.
    //
    // A small ring of recent (kind, position, time) stamps rejects a second
    // request for the same effect at the same place inside 50 ms. Two genuinely
    // different rounds landing within 1.5 cm of each other in the same frame are
    // visually indistinguishable anyway, so nothing is lost.
    this._dedupCap = 48;
    this._dedupKind = new Uint8Array(this._dedupCap);
    this._dedupT = new Float32Array(this._dedupCap).fill(-99);
    this._dedupP = new Float32Array(this._dedupCap * 3);
    this._dedupHead = 0;

    // Latches: once the game drives an effect explicitly, stop synthesising it
    // from events. This keeps per-weapon authority (tracer rate, casing timing)
    // where it belongs without either side needing to know about the other.
    this._externalTracers = false;
    this._externalShells = false;

    this.stats = { particles: 0, capacity: 0, decals: 0, ms: 0, drawCalls: 0, deduped: 0 };
    this._handlers = null;
  }

  /* ---------------------------------------------------------------- dedupe -- */

  /** @returns {boolean} true if this effect was already spawned — skip it. */
  _dup(kind, x, y, z) {
    const cap = this._dedupCap;
    const now = this._time;
    const T = this._dedupT;
    const K = this._dedupKind;
    const P = this._dedupP;
    for (let i = 0; i < cap; i++) {
      if (K[i] !== kind || now - T[i] > 0.05) continue;
      const i3 = i * 3;
      const dx = P[i3] - x;
      const dy = P[i3 + 1] - y;
      const dz = P[i3 + 2] - z;
      if (dx * dx + dy * dy + dz * dz < 2.25e-4) {
        this.stats.deduped++;
        return true;
      }
    }
    const h = this._dedupHead;
    this._dedupHead = h + 1 === cap ? 0 : h + 1;
    K[h] = kind;
    T[h] = now;
    P[h * 3] = x;
    P[h * 3 + 1] = y;
    P[h * 3 + 2] = z;
    return false;
  }

  /* ==================================================================== init */

  init() {
    const ctx = this.ctx;
    const rend = ctx?.renderer;
    const scene = ctx?.scene || rend?.scene;
    // No scene at all: stay inert rather than throw. Every public method guards
    // on `_ready`, so a stub pipeline degrades to a no-op instead of a crash.
    if (!scene) return;
    const vmScene = rend?.viewmodelScene || null;

    this.atlas = buildVFXAtlas(0x5eed17 ^ ((ctx?.seed | 0) >>> 0), this.preset.atlas);

    this.ps = new ParticleSystem(scene, { gravity: new THREE.Vector3(0, -22, 0) });
    const wc = this._worldClasses();
    for (let i = 0; i < wc.length; i++) this.ps.add(wc[i]);

    if (vmScene) {
      this.vmPs = new ParticleSystem(vmScene, { gravity: new THREE.Vector3(0, -22, 0) });
      const vc = this._vmClasses();
      for (let i = 0; i < vc.length; i++) this.vmPs.add(vc[i]);
    }

    this.depth = new DepthResolve(this.preset.depth);

    this.lights = new LightPool(scene, this.preset.lights, 'vfx');
    if (vmScene) this.vmLights = new LightPool(vmScene, this.preset.vmLights, 'vfxVM');

    this.decals = new DecalManager(ctx, scene);
    this.decals.init();

    this.tracers = new Tracers(64);
    scene.add(this.tracers.mesh);

    const worldRig = { ps: this.ps, em: this.em, lights: this.lights };
    const vmRig = this.vmPs ? { ps: this.vmPs, em: this.vmEm, lights: this.vmLights } : null;

    this.impacts = new Impacts(ctx, this.ps, this.em, this.decals, this.lights);
    this.impacts.attach();
    this.muzzle = new MuzzleFlash(ctx, worldRig, vmRig);
    this.bloodFx = new Blood(ctx, this.ps, this.em, this.decals);
    this.explosions = new Explosions(ctx, this.ps, this.em, this.decals, this.lights, scene);
    this.explosions.init();
    this.shells = new Shells(ctx, scene, 40);
    this.shells.init();
    this.ambient = new Ambient(ctx, this.ps, this.em);

    this._applyScale();
    this.ambient.seedMotes(ctx?.level?.bounds || null);
    this._readLighting();

    this.stats.capacity = this.ps.capacityCount() + (this.vmPs ? this.vmPs.capacityCount() : 0);
    this.stats.drawCalls =
      this.ps.order.length + (this.vmPs ? this.vmPs.order.length : 0) + 2 + this.decals.buckets.size + 2;

    this._bindEvents();
    this._ready = true;
  }

  /**
   * World particle classes. Caps are fixed at boot (no reallocation ever);
   * `setQuality` scales how many are SPAWNED, not how many can exist.
   */
  _worldClasses() {
    const puff = this.atlas.puff;
    const fire = this.atlas.fire;
    const A = [PUFF.COLS, PUFF.ROWS];
    return [
      // Lingering smoke: lit, soft, flipbook. The most expensive per-pixel class,
      // so it has a modest cap and the largest particles.
      { name: 'smoke', capacity: 2600, texture: puff, atlas: A, blend: 'alpha', lit: true, soft: true, softFade: 0.85, fadeIn: 0.12, fadeOut: 0.35, falloff: 1.5, growCurve: 0.5, renderOrder: 8 },
      // Impact / footstep dust: lit, soft, faster and tighter than smoke.
      { name: 'dust', capacity: 3000, texture: puff, atlas: A, blend: 'alpha', lit: true, soft: true, softFade: 0.55, fadeIn: 0.06, fadeOut: 0.30, falloff: 1.6, growCurve: 0.45, renderOrder: 9 },
      // Chips, splinters, shards, paper: lit, rotating flecks.
      { name: 'debris', capacity: 1800, texture: puff, atlas: A, blend: 'alpha', lit: true, soft: true, softFade: 0.18, fadeIn: 0.03, fadeOut: 0.72, falloff: 1.2, growCurve: 1.0, renderOrder: 7 },
      // Sparks / embers / droplets: additive, velocity-stretched, HDR.
      { name: 'spark', capacity: 3600, texture: puff, atlas: A, blend: 'add', stretch: true, soft: true, softFade: 0.10, nearFade: 0.12, fadeIn: 0.02, fadeOut: 0.45, falloff: 1.8, growCurve: 0.8, renderOrder: 10 },
      // CPU-simulated bouncing sparks — the only class the CPU touches per frame.
      { name: 'cpuSpark', capacity: 120, texture: puff, atlas: A, blend: 'add', stretch: true, cpu: true, fadeIn: 0.03, fadeOut: 0.40, falloff: 1.9, growCurve: 0.8, renderOrder: 10 },
      // Fireball: additive, 16-frame flipbook with the temperature ramp baked in.
      { name: 'fire', capacity: 700, texture: fire, atlas: [FIRE.COLS, FIRE.ROWS], blend: 'add', soft: true, softFade: 1.1, fadeIn: 0.04, fadeOut: 0.45, falloff: 1.5, growCurve: 0.42, renderOrder: 10 },
      // Muzzle / blast flares: additive, no depth fade (they live at their source
      // and a soft fade would eat them against the gun or the ground).
      { name: 'flare', capacity: 400, texture: puff, atlas: A, blend: 'add', fadeIn: 0.10, fadeOut: 0.20, falloff: 1.6, growCurve: 0.35, renderOrder: 13 },
      // Blood mist and droplets: alpha, stretched, unlit (it must read dark).
      { name: 'blood', capacity: 900, texture: puff, atlas: A, blend: 'alpha', stretch: true, soft: true, softFade: 0.2, fadeIn: 0.05, fadeOut: 0.45, falloff: 1.5, growCurve: 0.7, renderOrder: 9 },
      // Ambient dust motes: an infinite wrap-around FIELD that never dies.
      { name: 'motes', capacity: 6000, texture: puff, atlas: A, blend: 'add', field: true, loop: true, soft: true, softFade: 0.35, nearFade: 0.28, fadeIn: 0.18, fadeOut: 0.62, falloff: 1.0, growCurve: 1.0, renderOrder: 6 },
    ];
  }

  /** Viewmodel-scene classes: authored in VIEW space, no depth fade. */
  _vmClasses() {
    const puff = this.atlas.puff;
    const A = [PUFF.COLS, PUFF.ROWS];
    return [
      { name: 'flareVM', capacity: 400, texture: puff, atlas: A, blend: 'add', fadeIn: 0.10, fadeOut: 0.20, falloff: 1.6, growCurve: 0.35, renderOrder: 20 },
      { name: 'smokeVM', capacity: 400, texture: puff, atlas: A, blend: 'alpha', lit: true, fadeIn: 0.08, fadeOut: 0.30, falloff: 1.5, growCurve: 0.5, renderOrder: 19 },
    ];
  }

  /* ================================================================== events */

  _bindEvents() {
    const events = this.ctx?.events;
    if (!events?.on) return;

    this._handlers = {
      /* ---------------------------------------------------- weapon:fire --- */
      'weapon:fire': (p) => {
        if (!this._ready || !p) return;
        const origin = p.origin;
        const dir = p.dir;
        const weapon = p.weapon || null;
        const def = weapon?.def || weapon || null;

        const fromPlayer = this._isPlayerOrigin(origin);
        this._fire.t = this._time;
        this._fire.fromPlayer = fromPlayer;
        this._fire.weapon = weapon;
        this._fire.heavy = !!(def?.heavyTracer || (def?.caliber ?? 1) > 1.4);
        if (origin) this._fire.origin.copy(origin);
        if (dir) this._fire.dir.copy(dir).normalize();

        // Muzzle flash. WeaponSystem is welcome to call muzzleFlash() itself with
        // an exact view-space muzzle matrix; if it does not, we synthesise one.
        if (fromPlayer) {
          if (!this._vmFlashThisFrame) this._playerFlash(def);
        } else if (origin && dir) {
          this._worldFlashFromRay(origin, dir, def);
        }
        this._vmFlashThisFrame = false;

        // Casing. Same latch pattern: if WeaponSystem ejects brass itself (with a
        // real ejection-port transform from the animated model) we never do it,
        // but a weapon def that declares a `shell` and no ejector still gets one.
        if (!this._externalShells && def && def.shell && def.shell.eject !== false) {
          this._autoEject(fromPlayer, origin, dir, def.shell);
        }

        // Near-miss crack for incoming fire.
        if (!fromPlayer && origin && dir) this._nearMiss(origin, dir);
      },

      /* --------------------------------------------------- hit:surface ---- */
      'hit:surface': (p) => {
        if (!this._ready || !p?.point) return;
        this.impact(p.point, p.normal, p.material, p.energy, p.incoming);
        this._maybeTracer(p.point);
      },

      /* ----------------------------------------------------- hit:actor ---- */
      'hit:actor': (p) => {
        if (!this._ready || !p?.point) return;
        const dmg = p.damage ?? 20;
        const k = Math.min(2.2, 0.45 + dmg / 45 + (p.isHeadshot ? 0.7 : 0));
        this.blood(p.point, p.normal, k, this._fireIncoming(p.point));
        this._maybeTracer(p.point);
      },

      /* -------------------------------------------------- actor:death ----- */
      'actor:death': (p) => {
        if (!this._ready) return;
        const pos = p?.actor?.position;
        if (pos) this.bloodFx.pool(pos, 0.42);
      },

      /* ---------------------------------------------------- explosion ----- */
      explosion: (p) => {
        if (!this._ready || !p?.position) return;
        this.explosion(p.position, p.radius ?? 6);
      },

      /* ------------------------------------------------ player:footstep --- */
      'player:footstep': (p) => {
        if (!this._ready || !p?.position) return;
        this.ambient.footstep(p.position, p.material || 'concrete', !!p.running);
      },

      /* ---------------------------------------------------- player:land --- */
      'player:land': (p) => {
        if (!this._ready || !p?.position) return;
        this.ambient.land(p.position, p.impact ?? 4, p.material || 'concrete');
      },

      /* ------------------------------------------------- grenade:thrown --- */
      'grenade:thrown': (p) => {
        if (!this._ready || !p?.position) return;
        // A faint hand-off wisp so the throw has a physical origin on screen.
        this.ambient.nearMiss(p.position, p.velocity || null, 0.25);
      },

      /* ---------------------------------------------------- weapon:eject -- */
      // Not in the canonical table, but harmless to support: WeaponSystem may
      // prefer an event to a direct shell() call.
      'weapon:eject': (p) => {
        if (!this._ready || !p?.matrix) return;
        this.shell(p.matrix, p.def || p.weapon);
      },
    };

    for (const k in this._handlers) events.on(k, this._handlers[k]);
  }

  _unbindEvents() {
    const events = this.ctx?.events;
    if (!events?.off || !this._handlers) return;
    for (const k in this._handlers) events.off(k, this._handlers[k]);
    this._handlers = null;
  }

  /* ============================================================== internals */

  _isPlayerOrigin(origin) {
    if (!origin) return true;
    const cam = this.ctx?.camera;
    const player = this.ctx?.player;
    if (cam?.position && origin.distanceToSquared(cam.position) < 6.25) return true;
    if (player?.position) {
      _v.set(player.position.x, player.position.y + (player.eyeHeight ?? 1.65), player.position.z);
      if (origin.distanceToSquared(_v) < 6.25) return true;
    }
    return false;
  }

  /** Bullet direction for the shot that most likely produced this hit. */
  _fireIncoming(point) {
    if (this._time - this._fire.t > 0.12) return null;
    _v2.copy(point).sub(this._fire.origin);
    if (_v2.lengthSq() < 1e-6) return this._fire.dir;
    return _v2.normalize();
  }

  /** Synthesised first-person muzzle flash when WeaponSystem does not supply one. */
  _playerFlash(def) {
    if (!this.vmPs) return;
    // A CoD-like viewmodel sits lower-right; the muzzle is forward of the camera
    // and slightly right and down in VIEW space. ADS brings it to centre.
    const ads = !!this.ctx?.player?.isADS;
    const x = ads ? 0.0 : 0.16;
    const y = ads ? -0.035 : -0.115;
    const z = ads ? -0.72 : -0.62;
    _vmMuzzle.makeTranslation(x, y, z);
    this.muzzle.fire(_vmMuzzle, def, 'view');
  }

  /**
   * Synthesised ejection port. `_ejectM` is built so its +X axis (which Shells
   * uses as the ejection direction) points to the shooter's right and its -Z
   * points down the barrel — the same convention as a real port transform.
   */
  _autoEject(fromPlayer, origin, dir, shellDef) {
    const cam = this.ctx?.camera;
    if (fromPlayer) {
      if (!cam) return;
      cam.getWorldDirection(_v);
      // right = forward x worldUp, kept horizontal so brass never ejects downward
      S.a.set(_v.z, 0, -_v.x);
      if (S.a.lengthSq() < 1e-6) S.a.set(1, 0, 0);
      S.a.normalize();
      S.b.crossVectors(S.a, _v).normalize();
      _v2.copy(cam.position).addScaledVector(_v, 0.32).addScaledVector(S.a, 0.13).addScaledVector(S.b, -0.11);
    } else {
      if (!origin || !dir) return;
      _v.copy(dir).normalize();
      S.a.set(_v.z, 0, -_v.x);
      if (S.a.lengthSq() < 1e-6) S.a.set(1, 0, 0);
      S.a.normalize();
      S.b.crossVectors(S.a, _v).normalize();
      _v2.copy(origin).addScaledVector(S.a, 0.1);
    }
    const e = _m4.elements;
    e[0] = S.a.x; e[1] = S.a.y; e[2] = S.a.z; e[3] = 0;
    e[4] = S.b.x; e[5] = S.b.y; e[6] = S.b.z; e[7] = 0;
    e[8] = -_v.x; e[9] = -_v.y; e[10] = -_v.z; e[11] = 0;
    e[12] = _v2.x; e[13] = _v2.y; e[14] = _v2.z; e[15] = 1;
    this.shells.eject(_m4, typeof shellDef === 'object' ? shellDef : null);
  }

  _worldFlashFromRay(origin, dir, def) {
    // Build a basis whose -Z is the fire direction.
    _v.copy(dir).normalize();
    _v2.set(0, 1, 0);
    if (Math.abs(_v.dot(_v2)) > 0.98) _v2.set(1, 0, 0);
    S.a.crossVectors(_v2, _v).normalize(); // right
    S.b.crossVectors(_v, S.a).normalize(); // up
    const e = _m4.elements;
    e[0] = S.a.x; e[1] = S.a.y; e[2] = S.a.z; e[3] = 0;
    e[4] = S.b.x; e[5] = S.b.y; e[6] = S.b.z; e[7] = 0;
    e[8] = -_v.x; e[9] = -_v.y; e[10] = -_v.z; e[11] = 0;
    e[12] = origin.x; e[13] = origin.y; e[14] = origin.z; e[15] = 1;
    this.muzzle.fire(_m4, def, 'world');
  }

  /** ~1 in 3 rounds gets a tracer. */
  _maybeTracer(point) {
    if (this._externalTracers) return;
    if (this._time - this._fire.t > 0.12) return;
    this._roundCounter++;
    if (this._roundCounter % 3 !== 0) return;
    const fromPlayer = this._fire.fromPlayer;
    const style = this._fire.heavy ? TRACER_HEAVY : fromPlayer ? TRACER_FRIENDLY : TRACER_HOSTILE;
    // Player tracers start at the visible muzzle, not the camera, or they appear
    // to sprout from the middle of the screen.
    _v.copy(this._fire.origin);
    if (fromPlayer) {
      _v.addScaledVector(this._fire.dir, 0.75);
      const cam = this.ctx?.camera;
      if (cam) {
        // nudge to the lower-right so it leaves the weapon, not the crosshair
        _v2.set(0.14, -0.10, 0).applyQuaternion(cam.quaternion);
        _v.add(_v2);
      }
    }
    const speed = this._fire.heavy ? 900 : fromPlayer ? 820 : 700;
    this.tracers.fire(_v, point, speed, style);
  }

  /** Closest approach of an incoming round to the player's head. */
  _nearMiss(origin, dir) {
    const cam = this.ctx?.camera;
    if (!cam) return;
    _head.copy(cam.position);
    _v2.copy(_head).sub(origin);
    const along = _v2.dot(dir);
    if (along < 0.5) return;
    _v.copy(origin).addScaledVector(dir, along);
    const d = _v.distanceTo(_head);
    if (d > 1.35 || d < 0.10) return;
    const closeness = 1 - d / 1.35;
    this.ambient.nearMiss(_v, dir, closeness);
    // Suppression feedback through the renderer's existing vignette channel.
    this.ctx?.renderer?.setDamageVignette?.(0.10 + closeness * 0.16);
  }

  _readLighting() {
    const rend = this.ctx?.renderer;
    const sky = rend?.sky;
    const lighting = rend?.lighting;
    if (sky?.sunDir) _sun.copy(sky.sunDir).normalize();
    else if (this.ctx?.level?.sunDir) _sun.copy(this.ctx.level.sunDir).multiplyScalar(-1).normalize();
    if (lighting?.sun?.color) {
      // Scale by the sun's intensity so particles sit in the same exposure range
      // as the geometry around them.
      const i = Math.min(2.2, (lighting.sun.intensity ?? 3.35) / 3.35);
      _sunCol.copy(lighting.sun.color).multiplyScalar(0.85 * i);
    }
    if (lighting?.hemi?.color) {
      _amb.copy(lighting.hemi.color).multiplyScalar(0.34);
      if (lighting.fill?.color) {
        _amb.r += lighting.fill.color.r * 0.10;
        _amb.g += lighting.fill.color.g * 0.10;
        _amb.b += lighting.fill.color.b * 0.10;
      }
    }
  }

  _applyScale() {
    const s = this.preset.spawn;
    this.impacts?.setScale(s);
    this.muzzle?.setScale(s);
    this.bloodFx?.setScale(s);
    this.explosions?.setScale(s);
    this.ambient?.setScale(this.preset.motes);
  }

  /* ============================================================ public API  */

  /**
   * Surface-driven bullet impact.
   * @param {THREE.Vector3} point
   * @param {THREE.Vector3} normal
   * @param {string} surface  canonical family, or a material name (resolved)
   * @param {number} energy   "rifle units" (5.56 leaves the muzzle at ~100)
   * @param {THREE.Vector3} [incoming] bullet direction; improves everything
   */
  impact(point, normal, surface, energy = 60, incoming = null) {
    if (!this._ready || !this.enabled) return;
    if (this._dup(K_IMPACT, point.x, point.y, point.z)) return;
    let s = surface;
    if (typeof s !== 'string' || !s) s = 'concrete';
    // Accept a raw material name ('concrete_wall') as well as a family.
    if (this.ctx?.materials?.surfaceOf && s.indexOf('_') >= 0) {
      try {
        s = this.ctx.materials.surfaceOf(s) || s;
      } catch (e) {
        /* keep the raw name; surfaceFX() falls back safely */
      }
    }
    const inc = incoming || this._fireIncoming(point);
    if (s === 'flesh') {
      this.bloodFx.spawn(point, normal, Math.min(2, (energy || 60) / 60), inc);
      return;
    }

    this.impacts.spawn(point, normal, s, energy, inc);
  }

  /**
   * Impact on the EXIT side of a penetrated surface. Slightly weaker, and the
   * normal is flipped so spall leaves the far face.
   */
  exitImpact(point, normal, surface, energy = 40, incoming = null) {
    if (!this._ready || !this.enabled) return;
    if (normal) _v.copy(normal).multiplyScalar(-1);
    else _v.set(0, 1, 0);
    this.impact(point, _v, surface, energy * 0.7, incoming);
  }

  /**
   * Full penetration pass. `hits` is the array PhysicsSystem.penetrate() style
   * output: records with `{ point, normal, surface, energy, exit }`. Weapons can
   * call this instead of doing the entry/exit bookkeeping themselves.
   */
  penetration(hits, energy, incoming) {
    if (!this._ready || !hits) return;
    for (let i = 0; i < hits.length; i++) {
      const h = hits[i];
      if (!h?.point) continue;
      const e = h.energy !== undefined ? h.energy : energy;
      if (h.exit) this.exitImpact(h.point, h.normal, h.surface, e, incoming);
      else this.impact(h.point, h.normal, h.surface, e, incoming);
    }
  }

  /**
   * @param {THREE.Matrix4} matrix  muzzle transform, -Z forward
   * @param {object} weapon
   * @param {'world'|'view'|'auto'} [space='auto']
   */
  muzzleFlash(matrix, weapon, space = 'auto') {
    if (!this._ready || !this.enabled || !matrix) return;
    let sp = space;
    if (sp === 'auto') {
      // View-space matrices are camera-relative, so their translation is small
      // and near the origin. World matrices are almost never within 3 m of the
      // world origin in a real level, and WeaponSystem can always be explicit.
      const e = matrix.elements;
      const len = Math.abs(e[12]) + Math.abs(e[13]) + Math.abs(e[14]);
      sp = weapon?.viewmodel || weapon?.isViewmodel || len < 3 ? 'view' : 'world';
    }
    if (sp === 'view') this._vmFlashThisFrame = true;
    this.muzzle.fire(matrix, weapon, sp === 'view' ? 'view' : 'world');
  }

  /**
   * @param {THREE.Vector3} from
   * @param {THREE.Vector3} to
   * @param {number} [speed=800]
   * @param {object|string} [style]  TRACER_* object, or 'friendly'|'hostile'|'heavy'
   */
  tracer(from, to, speed = 800, style = null) {
    if (!this._ready || !this.enabled || !from || !to) return;
    // The game is driving tracers itself (WeaponSystem owns per-weapon
    // `tracerEvery`), so stop synthesising them from `hit:surface`.
    this._externalTracers = true;
    if (this._dup(K_TRACER, to.x, to.y, to.z)) return;
    this.tracers.fire(from, to, speed, this._style(style, from));
  }

  /**
   * Resolve the 4th `tracer()` argument. It may be a TRACER_* style, a style
   * name, or — as WeaponSystem passes it — a whole weapon definition. Only an
   * object carrying a numeric `hdr` is a real style; anything else is treated as
   * a def and graded from its calibre.
   */
  _style(style, from) {
    if (typeof style === 'string') {
      return style === 'hostile' ? TRACER_HOSTILE : style === 'heavy' ? TRACER_HEAVY : TRACER_FRIENDLY;
    }
    if (style && typeof style.hdr === 'number' && typeof style.width === 'number') return style;
    const def = style && (style.def || style);
    const heavy = !!(
      def &&
      (def.heavyTracer ||
        (def.caliber ?? 0) > 1.4 ||
        (def.ballistics && def.ballistics.energy > 140))
    );
    if (heavy) return TRACER_HEAVY;
    return this._isPlayerOrigin(from) ? TRACER_FRIENDLY : TRACER_HOSTILE;
  }

  explosion(point, radius = 6) {
    if (!this._ready || !this.enabled) return;
    if (this._dup(K_EXPLOSION, point.x, point.y, point.z)) return;
    this.explosions.spawn(point, radius);
  }

  blood(point, normal, intensity = 1, incoming = null) {
    if (!this._ready || !this.enabled) return;
    if (this._dup(K_BLOOD, point.x, point.y, point.z)) return;
    this.bloodFx.spawn(point, normal, intensity, incoming || this._fireIncoming(point));
  }

  shell(matrix, def) {
    if (!this._ready || !this.enabled) return;
    this._externalShells = true;
    this.shells.eject(matrix, def);
  }

  /**
   * @param {THREE.Vector3} point
   * @param {THREE.Vector3} normal
   * @param {string} type  a DecalManager type, or a surface family (mapped to
   *        that surface's bullet hole)
   * @param {number} [scale=1]
   */
  decal(point, normal, type, scale = 1) {
    if (!this._ready || !this.enabled || !this.decals) return -1;
    if (this._dup(K_IMPACT, point.x, point.y, point.z)) return -1;
    let t = type;
    if (!this.decals.buckets.has(t)) {
      // Accept a raw material name ('metal_painted') as well as a family.
      let fam = t;
      if (typeof fam === 'string' && fam.indexOf('_') >= 0 && this.ctx?.materials?.surfaceOf) {
        try {
          fam = this.ctx.materials.surfaceOf(fam) || fam;
        } catch (e) {
          /* fall through to the default hole */
        }
      }
      const mapped = DecalManager.bulletTypeFor(fam);
      if (!mapped) return -1;
      t = mapped;
    }
    return this.decals.place(point, normal, t, scale);
  }

  /** Register a burning wreck / hot surface. Returns a handle (or null). */
  addHeatSource(position, radius = 0.8, strength = 1) {
    if (!this._ready) return null;
    return this.ambient.addHeat(position, radius, strength);
  }

  removeHeatSource(handle) {
    if (!this._ready || !handle) return;
    const i = this.ambient.heat.indexOf(handle);
    if (i >= 0) this.ambient.heat.splice(i, 1);
  }

  /* ================================================================= update */

  update(dt, alpha, realDt) {
    if (!this._ready || !this.enabled) return;
    const t0 = typeof performance !== 'undefined' ? performance.now() : 0;
    const d = Math.min(realDt !== undefined ? realDt : dt || 0.016, 0.1);
    this._time += d;

    const ctx = this.ctx;
    const rend = ctx?.renderer;
    const cam = ctx?.camera || rend?.camera;

    /* ---- soft-particle depth (previous frame's buffer; see DepthResolve) --- */
    if (rend?.renderer && cam) {
      rend.renderer.getDrawingBufferSize(_bufSize);
      const tex = this.depth.resolve(
        rend.renderer,
        rend.depthTexture || null,
        cam,
        _bufSize.x,
        _bufSize.y
      );
      this.ps.setDepth(tex, _bufSize.x, _bufSize.y);
    }

    /* -------------------------------------------------- lighting for smoke -- */
    this._readLighting();
    if (cam) {
      this.ps.setLighting(cam, _sun, _sunCol, _amb);
      if (this.vmPs) {
        // The viewmodel scene is authored in view space, so its "camera" is the
        // identity; the sun direction must already be in view space.
        _m4.copy(cam.matrixWorld).invert();
        _v.copy(_sun).transformDirection(_m4);
        for (let i = 0; i < this.vmPs.order.length; i++) {
          const u = this.vmPs.order[i].uniforms;
          if (u.uSunView) {
            u.uSunView.value.copy(_v);
            u.uSunColor.value.copy(_sunCol);
            u.uAmbient.value.copy(_amb);
          }
        }
      }
      this.ambient.follow(cam.position, _sun);
    }

    /* --------------------------------------------------------- simulation -- */
    this.impacts.update(d);
    this.explosions.update(d, alpha);
    this.shells.update(d);
    this.ambient.update(d);
    this._playerDust(d);

    this.lights.update(d);
    this.vmLights?.update(d);

    this.decals.update(d);
    this.tracers.update(d);
    this.ps.update(d);
    this.vmPs?.update(d);

    this.stats.particles = this.ps.liveCount() + (this.vmPs ? this.vmPs.liveCount() : 0);
    this.stats.decals = this.decals.stats.live;
    if (t0) this.stats.ms = performance.now() - t0;
  }

  /** Continuous dust while the player slides — state-driven, no event needed. */
  _playerDust(dt) {
    const p = this.ctx?.player;
    if (!p) return;
    if (p.state !== 'slide') {
      this._slideAcc = 0;
      return;
    }
    this._slideAcc += dt;
    if (this._slideAcc < 0.045) return;
    this._slideAcc = 0;
    let surface = 'concrete';
    const phys = this.ctx?.physics;
    if (phys?.raycast && p.position) {
      _v.set(p.position.x, p.position.y + 0.4, p.position.z);
      _v2.set(0, -1, 0);
      const hit = phys.raycast(_v, _v2, 1.2, MASK.WORLD);
      if (hit?.surface) surface = hit.surface;
    }
    this.ambient.slide(p.position, p.velocity, surface, dt);
  }

  /* ================================================================ quality */

  setQuality(q) {
    const preset = QUALITY[q];
    if (!preset) return this.quality;
    this.quality = q;
    this.preset = preset;
    this._applyScale();
    if (!this._ready) return this.quality;

    this.depth.scale = preset.depth;
    this.depth.enabled = preset.soft;
    this.decals.setQuality(q);
    this.tracers.setQuality(q);

    // Motes: shrink the live count rather than reallocating. The field fills its
    // buffer contiguously from 0, so truncating `live` simply draws fewer.
    const motes = this.ps.get('motes');
    if (motes) {
      const want = Math.max(120, Math.round(motes.capacity * preset.motes));
      if (want > motes.live) {
        // Need more than were seeded: re-seed from scratch at the new density.
        motes.clear();
        this.ambient._seeded = false;
        this.ambient.setScale(preset.motes);
        this.ambient.seedMotes(this.ctx?.level?.bounds || null);
      } else {
        motes.live = want;
      }
    }

    // Light pools are fixed-size (changing the count recompiles every material in
    // the scene), so quality only enables/disables them.
    this.lights.setEnabled(preset.lights > 0);
    this.vmLights?.setEnabled(preset.vmLights > 0);
    return this.quality;
  }

  /** Drop every live effect — level transitions, respawn, pause-to-menu. */
  clear() {
    if (!this._ready) return;
    this.impacts.clear();
    this.explosions.clear();
    this.shells.clear();
    this.decals.clear();
    this.tracers.clear();
    for (let i = 0; i < this.ps.order.length; i++) {
      const g = this.ps.order[i];
      if (g.field) continue; // never wipe the ambient field
      g.clear();
    }
    this.vmPs?.clear();
    this.lights.setEnabled(false);
    this.lights.setEnabled(true);
  }

  /** Human-readable budget report — used by the debug overlay. */
  report() {
    if (!this._ready) return 'vfx: not initialised';
    // `live` is drawn instances (ring high-water mark), not particles alive:
    // expired instances are clipped in the vertex shader and the whole class is
    // reclaimed to 0 once every one of its particles has expired.
    const lines = [];
    for (let i = 0; i < this.ps.order.length; i++) {
      const g = this.ps.order[i];
      lines.push(g.name + ': ' + g.live + '/' + g.capacity);
    }
    if (this.vmPs) {
      for (let i = 0; i < this.vmPs.order.length; i++) {
        const g = this.vmPs.order[i];
        lines.push(g.name + ': ' + g.live + '/' + g.capacity);
      }
    }
    lines.push('decals: ' + this.stats.decals);
    lines.push('draws: ' + this.stats.drawCalls);
    lines.push('ms: ' + this.stats.ms.toFixed(2));
    return lines.join('\n');
  }

  dispose() {
    this._unbindEvents();
    if (!this._ready) return;
    this.explosions.dispose();
    this.shells.dispose();
    this.decals.dispose();
    if (this.tracers) {
      this.ctx?.scene?.remove(this.tracers.mesh);
      this.tracers.dispose();
    }
    this.lights.dispose();
    this.vmLights?.dispose();
    this.ps.dispose();
    this.vmPs?.dispose();
    this.depth.dispose();
    this.atlas?.puff?.dispose();
    this.atlas?.fire?.dispose();
    this._ready = false;
  }
}

export { TRACER_FRIENDLY, TRACER_HOSTILE, TRACER_HEAVY };

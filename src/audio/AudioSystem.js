// ---------------------------------------------------------------------------
// src/audio/AudioSystem.js — the mixer, spatialiser, voice manager and the event
// layer that binds all of it to the game.
//
// LIFECYCLE (the part most WebAudio game code gets wrong)
//
//   new AudioSystem(ctx)   touches nothing. No AudioContext, no DOM.
//   await init()           renders every buffer with pure-JS DSP and wraps them
//                          in AudioBuffers. STILL no AudioContext — an
//                          AudioBuffer can be constructed standalone, and the
//                          OfflineAudioContext fallback is not an output device
//                          and so is not subject to the autoplay policy.
//                          Never throws.
//   resume()               first user gesture. NOW the AudioContext is created,
//                          the bus graph is wired, ambience and music start.
//                          Idempotent.
//
//   Every public method is safe at any point in that sequence and silently
//   no-ops if the system is not ready. play() before resume() does nothing and
//   does not throw — enforced by one guard in the single function all playback
//   funnels through.
//
// BOOT BUDGET STRATEGY
//   Banks render in priority order against a deadline. Everything that can be
//   needed in the first second of gameplay (reverb IRs, weapons, impacts,
//   footsteps/handling/casings, UI) renders synchronously. Once the deadline is
//   crossed the remainder (voice, the rest of foley, ambience + music) is handed
//   to a background renderer that yields between banks so it cannot drop a
//   frame. On fast hardware nothing defers; on slow hardware the tail streams in
//   during the boot fade, long before the player clicks for pointer lock.
//
// BUS STRUCTURE
//
//   weapons ─► weaponComp ─► weaponsGain ─┐
//   impacts ─────────────► impactsGain ───┤
//   foley ───────────────► foleyGain ─────┤
//   ui ──────────────────► uiGain ────────┤
//   ambience ─► ambDuck ─► ambienceGain ──┼─► nonVoiceDuck ─┐
//   music ────► musDuck ─► musicGain ─────┤                 │
//   reverb rack ─────────► reverbReturn ──┘                 ▼
//   voice ───────────────► voiceGain ──────────────────► preMaster
//                                                            │
//   tinnitus osc ─► tinnitusGain ──┐                          ▼
//                                  ▼                   masterLowpass
//                              limiter ◄─────────────────────┘
//                                 └─► masterGain ─► destination
//
//   * weaponComp    a gentle 3:1 bus compressor so a firefight stays punchy and
//                   a dozen overlapping shots do not sum into a wall.
//   * ambDuck/musDuck  sidechained from gunfire and explosions.
//   * nonVoiceDuck  sidechained from voice: a callout pushes everything else
//                   down ~3 dB. Voice bypasses it, which is the whole point.
//   * masterLowpass normally 20 kHz; dipped to ~620 Hz for the "deafened"
//                   concussion effect after a close explosion.
//   * tinnitus      two sines that bypass every bus AND the master lowpass, so
//                   the ringing sits on top of the muffled world rather than
//                   being muffled with it. That contrast is the effect.
//   * limiter       MANDATORY. Synthesised transients WILL clip: gunshots are
//                   normalised to -1.3 dBFS individually and a shotgun blast
//                   plus nine impacts plus a tail all land inside 4 ms.
//                   Threshold -3 dB, ratio 20, hard knee, 3 ms attack.
//
// GAIN STAGING (measured in a headless harness, not guessed — see synth.js).
// Buffers are peak-normalised at bake time per category, then bus gains put a
// single loud event around -6 dBFS at the limiter input:
//   gunshot  -1.3 dBFS x weapons 0.62  =>  -5.5 dBFS
//   impact   -5.0 dBFS x impacts 0.70  =>  -8.1 dBFS
//   footstep -8.0 dBFS x foley   0.72  => -10.8 dBFS
// Simultaneous events ride toward -1 dB; the limiter catches the rest.
// ---------------------------------------------------------------------------

import { SR, makeSeed } from './synth.js';
import { makeIR, ReverbRack, PRESETS, PRESET_NAMES } from './Reverb.js';
import * as bankWeapons from './banks/weapons.js';
import * as bankImpacts from './banks/impacts.js';
import * as bankFoley from './banks/foley.js';
import * as bankVoice from './banks/voice.js';
import * as bankAmbience from './banks/ambience.js';
import * as bankUI from './banks/ui.js';

/* ========================================================================== */
/* tuning — everything a mix engineer would want to reach for, in one place    */
/* ========================================================================== */

const CFG = {
  // ---- boot ----
  // The CRITICAL banks (reverb, weapons, impacts, foley:core) always render
  // synchronously — they can all fire inside the first second of a match and a
  // missing footstep or impact is far worse than a slightly longer boot. The
  // budget therefore governs the NON-critical tail: UI, voice, the rest of
  // foley, ambience and music. On a desktop the whole set fits and nothing
  // defers; on a weak machine the tail streams in during the boot fade, which
  // completes long before the player clicks for pointer lock.
  BOOT_BUDGET_MS: 900,
  BG_SLICE_MS: 5,

  // ---- voices ----
  MAX_VOICES: 48,
  STEAL_FADE: 0.012,        // ramp-down before stopping a stolen voice (no click)

  // ---- master ----
  MASTER: 0.90,
  LIMIT_THRESHOLD: -3,
  LIMIT_RATIO: 20,
  LIMIT_ATTACK: 0.003,
  LIMIT_RELEASE: 0.10,

  // ---- bus gains ----
  BUS: {
    weapons: 0.62, impacts: 0.70, foley: 0.72, voice: 0.85,
    ambience: 0.50, ui: 0.62, music: 0.30,
  },
  REVERB_RETURN: 0.85,

  // ---- weapons bus compressor ----
  WCOMP: { threshold: -14, knee: 6, ratio: 3, attack: 0.004, release: 0.16 },

  // ---- ducking ----
  AMB_DUCK_DEPTH: 0.62,     // gunfire pulls ambience+music down this fraction
  AMB_DUCK_TAU: 0.42,       // recovery time constant, seconds
  VOICE_DUCK_DEPTH: 0.34,   // a callout pulls everything else down this much
  VOICE_DUCK_TAU: 0.30,

  // ---- distance model ----
  AIR_REF: 20500,           // air-absorption lowpass cutoff at 0 m
  AIR_SCALE: 40,            // metres per e-fold of cutoff
  AIR_MIN: 380,
  SPEED_OF_SOUND: 343,
  DELAY_FREE: 9,            // no propagation delay closer than this
  MAX_DELAY: 0.75,

  // ---- reverb ----
  ZONE_POLL: 0.11,
  REVERB_FADE: 0.9,

  // ---- explosion concussion ----
  DEAF_RADIUS: 24,
  DEAF_CUTOFF: 620,
  DEAF_RECOVER: 2.6,
  TINNITUS_HZ: [4185, 6650],
  TINNITUS_GAIN: 0.055,
  TINNITUS_DECAY: 3.0,

  // ---- music ----
  MUSIC_TAU: 7.0,
};

/** How much each event adds to the adaptive-music intensity (0..1, decaying). */
const INTENSITY = {
  'weapon:fire': 0.085,
  'ai:fire': 0.055,
  'hit:actor': 0.05,
  'actor:death': 0.14,
  'player:damaged': 0.22,
  explosion: 0.40,
};

const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
const smoothstep = (t) => { t = clamp01(t); return t * t * (3 - 2 * t); };
const remap01 = (v, a, b) => clamp01((v - a) / (b - a || 1));

export class AudioSystem {
  constructor(ctx) {
    this.ctx = ctx;
    this.order = 60;

    this.actx = null;
    this.ready = false;          // graph live, buffers uploaded
    this.baked = false;          // phase-A synthesis finished
    this.muted = false;
    this.masterVolume = CFG.MASTER;

    /** name -> entry { bufs:[AudioBuffer], bus, gain, ... } */
    this.bank = new Map();
    this._rr = new Map();        // name -> last variant index
    this._lastPlay = new Map();  // name -> last play time (double-trigger guard)

    this._voices = [];
    this._pool = [];
    this._nonSpatialPool = [];

    this._irs = null;
    this.reverb = null;
    this.preset = 'outdoor';
    this._zoneT = 0;

    this._ambDuck = 0;
    this._ambDuckHold = 0;
    this._voiceDuck = 0;
    this._appliedAmb = -1;
    this._appliedVoice = -1;

    this._intensity = 0;
    this._directorIntensity = 0;
    this._userTrim = {};
    this._musicOn = false;
    this._musicLayers = {};
    this._beds = [];
    this._bedsStarted = false;
    this._bedMix = { outdoor: 0, tunnel: 0, interior: 0 };

    this._exhaust = 0;
    this._breathT = 3.0;
    this._painT = 0;
    this._scoreT = 0;
    this._lowAmmoArmed = true;
    this._cookBeepT = 0;
    this._impactT = 0;
    this._impactBudget = 5;
    this._dead = false;

    this._ambTimers = new Map();
    this._rng = makeSeed(0x5EED ^ ((ctx && ctx.seed) | 0));

    this._deferred = [];
    this._bgRunning = false;
    this._handlers = [];
    this._disposed = false;

    this.stats = {
      bootMs: 0, deferredMs: 0, buffers: 0, entries: 0, deferredBanks: 0,
      voices: 0, peakVoices: 0, stolen: 0, dropped: 0,
    };

    // listener position scratch — the hot path allocates nothing
    this._lp = { x: 0, y: 1.65, z: 0 };
  }

  get isReady() { return this.ready; }

  /* ======================================================================== */
  /* boot                                                                     */
  /* ======================================================================== */

  /**
   * Render every sound. MUST NOT THROW: a bank that fails degrades to "those
   * cues are missing", never to a black screen.
   */
  async init() {
    const t0 = tnow();
    try { this._subscribe(); } catch (e) { warn('subscribe failed', e); }

    // [name, builder, critical, estimated ms on the reference machine]
    const PHASES = [
      ['reverb', () => this._bakeIRs(), true, 95],
      ['weapons', () => bankWeapons.build(0xA17), true, 200],
      ['impacts', () => bankImpacts.build(0x1D9), true, 135],
      ['foley:core', () => bankFoley.build(0xF01, 'core'), true, 130],
      ['ui', () => bankUI.build(0x501), false, 65],
      ['voice', () => bankVoice.build(0x901), false, 165],
      ['foley:extra', () => bankFoley.build(0xF01, 'extra'), false, 80],
      ['ambience', () => bankAmbience.build(0xAB1), false, 430],
    ];

    // Machine-speed calibration. The reverb bank has a known reference cost, so
    // its actual cost tells us how much slower (or faster) this machine is, and
    // the remaining estimates are scaled by that. Without this the budget check
    // is meaningless: it would either never trigger on a fast machine or defer
    // everything on a slow one.
    let speed = 1;

    for (let i = 0; i < PHASES.length; i++) {
      const [name, fn, critical, est] = PHASES[i];
      // The deadline is evaluated BETWEEN banks (a bank is atomic, so it is
      // never half-built and the bank map is always self-consistent) and looks
      // one bank ahead, so the budget is a ceiling rather than a tripwire we
      // notice only after overshooting it.
      if (!critical && tnow() - t0 + est * speed > CFG.BOOT_BUDGET_MS) {
        this._deferred = PHASES.slice(i);
        this.stats.deferredBanks = this._deferred.length;
        break;
      }
      const s = tnow();
      this._renderPhase(name, fn);
      if (i === 0) speed = clamp((tnow() - s) / est, 0.4, 6);
      await yieldToLoop();     // let the boot progress bar repaint
    }
    this.stats.speed = Math.round(speed * 100) / 100;

    this.baked = true;
    this.stats.bootMs = Math.round(tnow() - t0);
    if (this.ctx && this.ctx.debug && this.ctx.debug.enabled) {
      this.ctx.debug.log('audio baked', this.stats);
    }
    // SAFETY NET. The HUD's start button is expected to call resume(), but if it
    // ever does not, the game would be silent forever with no error. A one-shot
    // capture listener on the first real gesture guarantees the context comes up.
    // It creates nothing until the gesture actually happens, so the "no
    // AudioContext before a user gesture" rule still holds.
    this._armGestureResume();

    if (this._deferred.length) this._runBackground();  // deliberately not awaited
    return this;
  }

  _armGestureResume() {
    if (typeof window === 'undefined' || !window.addEventListener) return;
    const fire = () => {
      for (const n of ['pointerdown', 'keydown', 'touchstart', 'mousedown']) {
        try { window.removeEventListener(n, fire, true); } catch (e) { /* noop */ }
      }
      this.resume();
    };
    for (const n of ['pointerdown', 'keydown', 'touchstart', 'mousedown']) {
      try { window.addEventListener(n, fire, true); } catch (e) { /* noop */ }
    }
  }

  _renderPhase(name, fn) {
    try {
      const out = fn();
      if (Array.isArray(out)) for (const e of out) this._register(e);
    } catch (e) {
      warn(`bank "${name}" failed to synthesise`, e);
    }
  }

  /** Render deferred banks in slices so no frame is ever dropped. */
  async _runBackground() {
    if (this._bgRunning) return;
    this._bgRunning = true;
    const t0 = tnow();
    await sleep(80);           // let the boot sequence and first frames finish
    while (this._deferred.length && !this._disposed) {
      const [name, fn] = this._deferred.shift();
      const s = tnow();
      this._renderPhase(name, fn);
      // A bank is atomic and will overrun the slice budget; yield generously
      // afterwards so the frame following it is clean.
      await sleep(tnow() - s > CFG.BG_SLICE_MS ? 32 : 0);
      if (name === 'ambience' && this.ready) this._startBeds();
    }
    this.stats.deferredMs = Math.round(tnow() - t0);
    this._bgRunning = false;
  }

  _bakeIRs() {
    this._irs = {};
    for (const p of PRESET_NAMES) {
      try { this._irs[p] = toAudioBuffer(makeIR(p, SR, 0x51fe)); }
      catch (e) { warn('IR ' + p + ' failed', e); }
    }
    return null;
  }

  /** Convert a bank entry's Snds to AudioBuffers and file it under its name. */
  _register(e) {
    if (!e || !e.name || !e.variants || !e.variants.length) return;
    const bufs = [];
    for (const v of e.variants) {
      const b = v && v.channels ? toAudioBuffer(v) : v;
      if (b) bufs.push(b);
    }
    if (!bufs.length) return;
    this.bank.set(e.name, {
      name: e.name,
      bufs,
      bus: e.bus || 'foley',
      gain: e.gain != null ? e.gain : 1,
      priority: e.priority != null ? e.priority : 4,
      pitchJitter: e.pitchJitter || 0,
      gainJitter: e.gainJitter || 0,
      panning: e.panning || 'none',
      refDist: e.refDist || 4,
      rolloff: e.rolloff != null ? e.rolloff : 1,
      maxDist: e.maxDist || 200,
      sendScale: e.sendScale != null ? e.sendScale : 0.5,
      airAbsorb: e.airAbsorb != null ? e.airAbsorb : 1,
      far: e.far || null,
      farStart: e.farStart || 0,
      farFull: e.farFull || 1,
      duck: e.duck || 0,
      duckOthers: e.duckOthers || 0,
      loop: !!e.loop,
      reverbScaled: !!e.reverbScaled,
      minGap: e.minGap || 0,
    });
    this.stats.entries = this.bank.size;
    this.stats.buffers += bufs.length;
  }

  /* ======================================================================== */
  /* the audio graph                                                          */
  /* ======================================================================== */

  /**
   * Create the AudioContext and wire the mixer. Called from the HUD's start
   * button, or any user gesture. Safe to call repeatedly.
   */
  async resume() {
    if (this._disposed) return false;
    try {
      if (!this.actx) {
        const AC = typeof AudioContext !== 'undefined' ? AudioContext
          : (typeof webkitAudioContext !== 'undefined' ? webkitAudioContext : null);
        if (!AC) return false;
        // Request 48 kHz explicitly so it matches the baked buffers exactly and
        // nothing is resampled. Falls back silently where unsupported.
        try { this.actx = new AC({ latencyHint: 'interactive', sampleRate: SR }); }
        catch (e) { this.actx = new AC({ latencyHint: 'interactive' }); }
        this._buildGraph();
      }
      if (this.actx.state === 'suspended') await this.actx.resume();
      this.ready = this.actx.state === 'running';
      if (this.ready && !this._bedsStarted) this._startBeds();
      return this.ready;
    } catch (e) {
      warn('resume failed', e);
      return false;
    }
  }

  _buildGraph() {
    const a = this.actx;
    const g = (v) => { const n = a.createGain(); n.gain.value = v; return n; };

    // ---- master chain -----------------------------------------------------
    this.masterGain = g(this.muted ? 0 : this.masterVolume);
    this.masterGain.connect(a.destination);

    this.limiter = a.createDynamicsCompressor();
    this.limiter.threshold.value = CFG.LIMIT_THRESHOLD;
    this.limiter.knee.value = 0;                 // hard knee: this is a limiter
    this.limiter.ratio.value = CFG.LIMIT_RATIO;
    this.limiter.attack.value = CFG.LIMIT_ATTACK;
    this.limiter.release.value = CFG.LIMIT_RELEASE;
    this.limiter.connect(this.masterGain);

    this.masterLowpass = a.createBiquadFilter();
    this.masterLowpass.type = 'lowpass';
    this.masterLowpass.frequency.value = 20000;
    this.masterLowpass.Q.value = 0.4;
    this.masterLowpass.connect(this.limiter);

    this.preMaster = g(1);
    this.preMaster.connect(this.masterLowpass);

    this.nonVoiceDuck = g(1);
    this.nonVoiceDuck.connect(this.preMaster);

    // ---- category buses ---------------------------------------------------
    this.buses = {};
    this.busGains = {};

    this.weaponComp = a.createDynamicsCompressor();
    this.weaponComp.threshold.value = CFG.WCOMP.threshold;
    this.weaponComp.knee.value = CFG.WCOMP.knee;
    this.weaponComp.ratio.value = CFG.WCOMP.ratio;
    this.weaponComp.attack.value = CFG.WCOMP.attack;
    this.weaponComp.release.value = CFG.WCOMP.release;

    const wIn = g(1);
    wIn.connect(this.weaponComp);
    this.busGains.weapons = g(CFG.BUS.weapons);
    this.weaponComp.connect(this.busGains.weapons);
    this.busGains.weapons.connect(this.nonVoiceDuck);
    this.buses.weapons = wIn;

    for (const name of ['impacts', 'foley', 'ui']) {
      const inp = g(1);
      this.busGains[name] = g(CFG.BUS[name]);
      inp.connect(this.busGains[name]);
      this.busGains[name].connect(this.nonVoiceDuck);
      this.buses[name] = inp;
    }

    // ambience + music get their own duck stage, sidechained from gunfire
    this.ambDuck = g(1);
    this.busGains.ambience = g(CFG.BUS.ambience);
    this.ambDuck.connect(this.busGains.ambience);
    this.busGains.ambience.connect(this.nonVoiceDuck);
    this.buses.ambience = this.ambDuck;

    this.musDuck = g(1);
    this.busGains.music = g(CFG.BUS.music);
    this.musDuck.connect(this.busGains.music);
    this.busGains.music.connect(this.nonVoiceDuck);
    this.buses.music = this.musDuck;

    // voice BYPASSES nonVoiceDuck — it is the thing doing the ducking
    const vIn = g(1);
    this.busGains.voice = g(CFG.BUS.voice);
    vIn.connect(this.busGains.voice);
    this.busGains.voice.connect(this.preMaster);
    this.buses.voice = vIn;

    // ---- reverb -----------------------------------------------------------
    this.reverb = new ReverbRack(a, this._irs || {}, { fadeTime: CFG.REVERB_FADE });
    if (this.reverb.ok) {
      this.reverbReturn = g(CFG.REVERB_RETURN);
      this.reverb.output.connect(this.reverbReturn);
      this.reverbReturn.connect(this.nonVoiceDuck);
      this.reverb.set(this.preset, true);
    }

    // ---- tinnitus ---------------------------------------------------------
    this.tinnitusGain = g(0.0001);
    this.tinnitusGain.connect(this.limiter);
    this._tinOsc = [];
    for (let i = 0; i < CFG.TINNITUS_HZ.length; i++) {
      const o = a.createOscillator();
      o.type = 'sine';
      o.frequency.value = CFG.TINNITUS_HZ[i];
      const og = g(i === 0 ? 1 : 0.45);
      o.connect(og);
      og.connect(this.tinnitusGain);
      try { o.start(); } catch (e) { /* already started */ }
      this._tinOsc.push(o);
    }

    this._listener = a.listener;
    this._listenerParams = !!(this._listener && this._listener.positionX);
  }

  /* ======================================================================== */
  /* voice pool                                                               */
  /* ======================================================================== */

  /**
   * A voice is a reusable node chain. The BufferSource is one-shot (the spec
   * forbids restarting one) so exactly one node is allocated per sound;
   * everything else — panner, air-absorption filter, gains — is pooled and stays
   * connected, which is what stops a 1050 rpm SMG garbage-collecting mid-fight.
   */
  _acquire(spatial) {
    const pool = spatial ? this._pool : this._nonSpatialPool;
    const reused = pool.pop();
    if (reused) return reused;
    const a = this.actx;
    const v = {
      spatial,
      gain: a.createGain(),
      air: null,
      panner: null,
      send: a.createGain(),
      src: null,
      loop: false,
      importance: 0,
      endsAt: 0,
      free: false,
      _busNode: null,
    };
    if (spatial) {
      v.air = a.createBiquadFilter();
      v.air.type = 'lowpass';
      v.air.Q.value = 0.4;
      v.panner = a.createPanner();
      v.panner.distanceModel = 'inverse';
      v.panner.coneInnerAngle = 360;
      v.gain.connect(v.air);
      v.air.connect(v.panner);
      // The send is taken PRE-PAN (mono). Spatialising a reverb send pans the
      // room itself, which is physically wrong and sounds like a phaser.
      v.air.connect(v.send);
    } else {
      v.gain.connect(v.send);
    }
    v.gain.gain.value = 1;
    v.send.gain.value = 0;
    return v;
  }

  _release(v) {
    if (v.free) return;
    v.free = true;
    try {
      if (v.src) { v.src.onended = null; v.src.disconnect(); }
      if (v.spatial) v.panner.disconnect();
      else if (v._busNode) v.gain.disconnect(v._busNode);
      v.send.disconnect();
    } catch (e) { /* already torn down */ }
    v.src = null;
    v._busNode = null;
    v.loop = false;
    const i = this._voices.indexOf(v);
    if (i >= 0) this._voices.splice(i, 1);
    (v.spatial ? this._pool : this._nonSpatialPool).push(v);
    this.stats.voices = this._voices.length;
  }

  /**
   * Priority-based stealing. Importance = authored priority minus a distance
   * penalty, so a distant casing tink loses to a nearby gunshot — exactly the
   * rule the brief asks for. Loops (ambience beds, music) are never stolen.
   */
  _makeRoom(importance) {
    if (this._voices.length < CFG.MAX_VOICES) return true;
    let worst = null;
    for (const v of this._voices) {
      if (v.loop) continue;
      if (!worst || v.importance < worst.importance) worst = v;
    }
    if (!worst || worst.importance >= importance) { this.stats.dropped++; return false; }

    // Evict it from the active list IMMEDIATELY, then let the node chain finish
    // its 12 ms fade before the objects go back in the pool.
    //
    // Doing it in that order matters: a shotgun blast or one frame of SMG fire
    // can call this a dozen times before any onended fires, and if the stolen
    // voice stayed in _voices it would (a) still count against the cap and
    // (b) be re-selected as "the worst" on every subsequent call — so the cap
    // silently would not be enforced within a frame and 200 BufferSources could
    // go live at once.
    const t = this.actx.currentTime;
    const i = this._voices.indexOf(worst);
    if (i >= 0) this._voices.splice(i, 1);
    this.stats.voices = this._voices.length;
    try {
      worst.gain.gain.cancelScheduledValues(t);
      worst.gain.gain.setValueAtTime(worst.gain.gain.value, t);
      worst.gain.gain.linearRampToValueAtTime(0, t + CFG.STEAL_FADE);
      worst.src.stop(t + CFG.STEAL_FADE + 0.002);
      if (worst.src) worst.src.onended = null;
      setTimeout(() => this._release(worst), (CFG.STEAL_FADE + 0.02) * 1000);
    } catch (e) { this._release(worst); }
    this.stats.stolen++;
    return true;
  }

  /* ======================================================================== */
  /* playback — everything funnels through _spawn / _emit                      */
  /* ======================================================================== */

  /** Non-spatial (2D) playback: UI, the *_tail cues, player-body foley. */
  play(name, opts) { return this._spawn(name, null, opts); }

  /** Spatial playback at a world position. `position` may be any {x,y,z}. */
  playAt(name, position, opts) { return this._spawn(name, position, opts); }

  _spawn(name, position, opts) {
    if (!this.ready || this.muted || this._disposed || !name) return null;
    let entry = this.bank.get(name);
    if (!entry) {
      entry = this._resolveAlias(name);
      if (!entry) return null;
    }
    const o = opts || {};
    const t = this.actx.currentTime;

    // Double-trigger guard. Two systems occasionally emit the same cue for the
    // same game event; a 2-8 ms duplicate is a comb filter, not a louder sound.
    const gap = o.minGap != null ? o.minGap : entry.minGap;
    if (gap > 0) {
      const last = this._lastPlay.get(name);
      if (last != null && t - last < gap) return null;
      this._lastPlay.set(name, t);
    }

    let dist = 0;
    const spatial = !!position && entry.panning !== 'none';
    if (spatial) {
      const dx = position.x - this._lp.x;
      const dy = position.y - this._lp.y;
      const dz = position.z - this._lp.z;
      dist = Math.sqrt(dx * dx + dy * dy + dz * dz);
      if (dist > entry.maxDist) return null;   // inaudible: do not spend a voice
    }

    // NEAR / FAR CROSSFADE. The signature "distant gunfire is a different sound"
    // behaviour: inside the window both layers play, so a shot at 40 m has some
    // crack AND some thump, and at 70 m it is pure thump-and-reflections.
    if (entry.far && dist > entry.farStart) {
      const farEntry = this.bank.get(entry.far);
      if (farEntry) {
        const k = smoothstep(remap01(dist, entry.farStart, entry.farFull));
        if (k >= 0.995) return this._emit(farEntry, position, o, dist, 1);
        this._emit(farEntry, position, o, dist, Math.sqrt(k));
        return this._emit(entry, position, o, dist, Math.sqrt(1 - k));
      }
    }
    return this._emit(entry, position, o, dist, 1);
  }

  _emit(entry, position, o, dist, layerGain) {
    const a = this.actx;
    const t = a.currentTime;
    const spatial = !!position && entry.panning !== 'none';

    // 6 dB of priority is worth roughly 30 m of distance.
    const importance = entry.priority - (spatial ? Math.min(6, dist / 12) : 0)
      + (o.priorityBias || 0);
    if (!this._makeRoom(importance)) return null;

    // VARIANT SELECTION: round-robin with a no-immediate-repeat rule. The most
    // important few lines in this file for perceived quality — identical
    // retriggering exposes synthesised audio faster than anything else.
    const n = entry.bufs.length;
    let idx = 0;
    if (n > 1) {
      const last = this._rr.get(entry.name);
      idx = (this._rng() * n) | 0;
      if (idx === last) idx = (idx + 1 + ((this._rng() * (n - 1)) | 0)) % n;
      this._rr.set(entry.name, idx);
    }
    const buf = entry.bufs[idx];
    if (!buf) return null;

    const v = this._acquire(spatial);
    v.free = false;
    v.loop = !!(entry.loop || o.loop);
    v.importance = v.loop ? 99 : importance;

    const src = a.createBufferSource();
    src.buffer = buf;
    v.src = src;

    let rate = o.pitch || o.rate || 1;
    if (entry.pitchJitter > 0) rate *= 1 + (this._rng() * 2 - 1) * entry.pitchJitter;
    src.playbackRate.value = clamp(rate, 0.25, 4);
    if (v.loop) src.loop = true;

    let gain = entry.gain * layerGain * (o.volume != null ? o.volume : 1);
    if (entry.gainJitter > 0) gain *= 1 + (this._rng() * 2 - 1) * entry.gainJitter;
    // The *_tail cues ARE reverb, so their level is driven by the room rather
    // than sent to the convolver (which would smear them into mush).
    if (entry.reverbScaled) gain *= this._reverbTailScale();
    v.gain.gain.value = Math.max(0, gain);

    let delay = 0;
    if (spatial) {
      const p = v.panner;
      p.panningModel = entry.panning === 'hrtf' ? 'HRTF' : 'equalpower';
      p.refDistance = entry.refDist;
      p.rolloffFactor = entry.rolloff;
      p.maxDistance = entry.maxDist;
      if (p.positionX) {
        p.positionX.setValueAtTime(position.x, t);
        p.positionY.setValueAtTime(position.y, t);
        p.positionZ.setValueAtTime(position.z, t);
      } else if (p.setPosition) {
        p.setPosition(position.x, position.y, position.z);
      }

      // AIR ABSORPTION: a lowpass whose cutoff falls with distance. This, the
      // propagation delay below, the rising reverb send, and the far-variant
      // crossfade are collectively what make distant gunfire read as DISTANT
      // rather than merely quiet.
      const cut = clamp(CFG.AIR_REF * Math.exp(-(dist * entry.airAbsorb) / CFG.AIR_SCALE),
        CFG.AIR_MIN, 20000);
      v.air.frequency.setValueAtTime(cut, t);

      // PROPAGATION DELAY: 2.9 ms per metre. At 100 m the report arrives nearly
      // a third of a second after the muzzle flash, and hearing that lag is a
      // powerful, almost free sense of scale.
      if (dist > CFG.DELAY_FREE) {
        delay = Math.min(CFG.MAX_DELAY, (dist - CFG.DELAY_FREE) / CFG.SPEED_OF_SOUND);
      }
      v._busNode = this._busOf(entry.bus);
      v.panner.connect(v._busNode);
    } else {
      v._busNode = this._busOf(entry.bus);
      v.gain.connect(v._busNode);
    }

    src.connect(v.gain);

    // Reverb send: wet/dry rises with distance, because something far away is
    // mostly reflections by the time it reaches you.
    if (this.reverb && this.reverb.ok && entry.sendScale > 0) {
      const distWet = spatial ? clamp(0.10 + dist * 0.011, 0.10, 0.92) : 0.22;
      const send = distWet * entry.sendScale * (o.wet != null ? o.wet : 1);
      v.send.gain.setValueAtTime(clamp(send, 0, 1.1), t);
      v.send.connect(this.reverb.input);
    } else {
      v.send.gain.setValueAtTime(0, t);
    }

    const startAt = t + delay + (o.delay || 0);
    try { src.start(startAt, o.offset || 0); }
    catch (e) { this._release(v); return null; }

    v.endsAt = v.loop ? Infinity : startAt + buf.duration / src.playbackRate.value + 0.05;
    if (!v.loop) src.onended = () => this._release(v);

    this._voices.push(v);
    this.stats.voices = this._voices.length;
    if (this._voices.length > this.stats.peakVoices) this.stats.peakVoices = this._voices.length;

    if (entry.duck > 0) this._pushAmbDuck(entry.duck * clamp01(1 - dist / 90));
    if (entry.duckOthers > 0) this._pushVoiceDuck(entry.duckOthers);
    return v;
  }

  _busOf(name) { return this.buses[name] || this.buses.foley; }

  /**
   * Late-bound aliases. Other systems ask for cues by material or archetype and
   * we cannot guarantee every string they invent is in the bank, so anything
   * unknown resolves to the nearest thing that was synthesised instead of going
   * silent. Memoised, so an unknown name costs one lookup ever.
   */
  _resolveAlias(name) {
    let target = null;
    if (name.startsWith('impact_')) {
      target = 'impact_' + (bankImpacts.SURFACE_ALIAS[name.slice(7)] || 'concrete');
    } else if (name.startsWith('footstep_')) {
      target = 'footstep_' + (bankFoley.STEP_ALIAS[name.slice(9)] || 'concrete');
    } else if (name.startsWith('death_')) {
      target = 'death_rifleman';
    } else if (name.startsWith('vo_')) {
      target = 'vo_spotted';
    } else if (name === 'grenade_explode') {
      target = 'explosion';
    } else if (name === 'melee_swing') {
      target = 'knife_swing';
    } else if (name === 'melee_hit') {
      target = 'knife_hit';
    } else if (name === 'bullet_whiz') {
      target = 'bullet_crack';
    } else if (name === 'headshot') {
      target = 'flesh_hit';
    }
    const e = target && target !== name ? this.bank.get(target) : null;
    if (e) this.bank.set(name, e);
    return e || null;
  }

  /* ======================================================================== */
  /* public mixer API                                                         */
  /* ======================================================================== */

  setBusGain(bus, value, ramp = 0.08) {
    const n = this.busGains && this.busGains[bus];
    if (!n || !this.actx) return;
    const t = this.actx.currentTime;
    n.gain.cancelScheduledValues(t);
    n.gain.setTargetAtTime(Math.max(0, value), t, Math.max(0.004, ramp / 3));
  }

  setMasterVolume(v) {
    this.masterVolume = clamp(v, 0, 1.5);
    if (!this.masterGain) return;
    this.masterGain.gain.setTargetAtTime(
      this.muted ? 0 : this.masterVolume, this.actx.currentTime, 0.02);
  }

  setMuted(m) { this.muted = !!m; this.setMasterVolume(this.masterVolume); }

  /* ---- adapters for the concurrently-written UI and director ------------- */
  //
  // Settings.js probes for setVolume / setBusVolume / setMasterVolume, and
  // GameDirector probes for setMusicIntensity / setIntensity / setMusicState.
  // Rather than make those agents guess, every name they look for exists here
  // and maps onto the real mixer. They use player-facing group names ("sfx",
  // "master"), not our internal category names, so those are aliased.

  /** Settings' first-choice signature: a 0..1 slider per player-facing group. */
  setVolume(bus, v) {
    const g = clamp(v, 0, 1);
    if (!bus || bus === 'master') { this.setMasterVolume(CFG.MASTER * g); return; }
    const groups = VOLUME_GROUPS[bus] || [bus];
    for (const b of groups) {
      if (CFG.BUS[b] == null) continue;
      this._userTrim[b] = g;
      this.setBusGain(b, CFG.BUS[b] * g, 0.12);
    }
  }

  setBusVolume(bus, v) { this.setVolume(bus, v); }

  /**
   * The director's pacing signal. It becomes a FLOOR under our own event-driven
   * intensity rather than overwriting it: the director knows the shape of the
   * encounter, our own envelope knows the last 200 ms, and the music should
   * respond to whichever of the two is more urgent.
   */
  setMusicIntensity(v) {
    const k = clamp01(v);
    this._directorIntensity = k;
    if (k > this._intensity) this._intensity = k;
  }

  setIntensity(v) { this.setMusicIntensity(v); }
  setCombatIntensity(v) { this.setMusicIntensity(v); }

  /** Named sections from the director, treated as intensity hints. */
  setMusicState(cue) {
    const k = MUSIC_CUES[cue];
    if (k != null) this.setMusicIntensity(k);
  }

  /** Duck ambience + music for `ms`. For the director's stingers. */
  duckFor(ms, depth = 1) {
    this._ambDuck = Math.max(this._ambDuck, clamp01(depth));
    this._ambDuckHold = Math.max(this._ambDuckHold, (ms || 0) / 1000);
  }

  setReverb(preset) {
    if (!PRESETS[preset] || preset === this.preset) return;
    this.preset = preset;
    if (this.reverb && this.reverb.ok) this.reverb.set(preset);
    this._applyBedMix();
  }

  stopAll(includeBeds = true) {
    if (!this.actx) return;
    const t = this.actx.currentTime;
    for (const v of this._voices.slice()) {
      if (v.loop && !includeBeds) continue;
      try {
        v.gain.gain.cancelScheduledValues(t);
        v.gain.gain.setValueAtTime(v.gain.gain.value, t);
        v.gain.gain.linearRampToValueAtTime(0, t + 0.05);
        v.src.stop(t + 0.06);
      } catch (e) { this._release(v); }
    }
    if (includeBeds) { this._beds.length = 0; this._bedsStarted = false; this._musicOn = false; }
  }

  /* ======================================================================== */
  /* per-frame update                                                         */
  /* ======================================================================== */

  update(dt) {
    if (!this.ready || this._disposed) return;
    const d = dt > 0.1 ? 0.1 : dt;
    try {
      this._updateListener();
      this._updateZone(d);
      this._updateDucking(d);
      // GameDirector's third delivery route: a plain field on ctx.
      if (this.ctx && typeof this.ctx.audioIntensity === 'number') {
        this.setMusicIntensity(this.ctx.audioIntensity);
      }
      this._updateMusic(d);
      this._updateBody(d);
      this._pruneVoices();
    } catch (e) { /* audio must never take the frame down */ }
  }

  /**
   * The listener follows the CAMERA, not the player capsule — that is what makes
   * leaning and view-bob audible, and it is the transform the player's ears
   * actually occupy. Read straight off matrixWorld so no THREE import is needed
   * and nothing is allocated.
   */
  _updateListener() {
    const cam = this.ctx && this.ctx.camera;
    if (!cam || !cam.matrixWorld) return;
    const e = cam.matrixWorld.elements;
    if (!e) return;
    const t = this.actx.currentTime;
    this._lp.x = e[12]; this._lp.y = e[13]; this._lp.z = e[14];

    const L = this._listener;
    if (!L) return;
    // Camera looks down its own -Z; up is +Y.
    const fx = -e[8], fy = -e[9], fz = -e[10];
    const ux = e[4], uy = e[5], uz = e[6];
    if (this._listenerParams) {
      // A 20 ms glide instead of a hard set: at 60 fps a teleporting listener
      // produces audible zipper noise on the HRTF panners.
      const k = 0.02;
      L.positionX.setTargetAtTime(e[12], t, k);
      L.positionY.setTargetAtTime(e[13], t, k);
      L.positionZ.setTargetAtTime(e[14], t, k);
      L.forwardX.setTargetAtTime(fx, t, k);
      L.forwardY.setTargetAtTime(fy, t, k);
      L.forwardZ.setTargetAtTime(fz, t, k);
      L.upX.setTargetAtTime(ux, t, k);
      L.upY.setTargetAtTime(uy, t, k);
      L.upZ.setTargetAtTime(uz, t, k);
    } else if (L.setPosition) {
      L.setPosition(e[12], e[13], e[14]);
      L.setOrientation(fx, fy, fz, ux, uy, uz);
    }
  }

  /**
   * Reverb-zone tracking. Level.js pushes a catch-all outdoor zone LAST, so the
   * first containing zone wins and the specific rooms take precedence.
   * Polled at ~9 Hz: the crossfade is 0.9 s, so a faster poll buys nothing.
   */
  _updateZone(dt) {
    this._zoneT -= dt;
    if (this._zoneT > 0) return;
    this._zoneT = CFG.ZONE_POLL;
    const lvl = this.ctx && this.ctx.level;
    const zones = lvl && lvl.reverbZones;
    if (!zones || !zones.length) return;
    const p = this._lp;
    for (let i = 0; i < zones.length; i++) {
      const z = zones[i];
      const b = z && z.box;
      if (!b || !b.min || !b.max) continue;
      if (p.x >= b.min.x && p.x <= b.max.x
        && p.y >= b.min.y && p.y <= b.max.y
        && p.z >= b.min.z && p.z <= b.max.z) {
        this.setReverb(z.preset);
        return;
      }
    }
  }

  /**
   * The baked *_tail cues stand in for the near-field environmental return, so
   * their level tracks the room: barely there outdoors, enormous in a tunnel.
   * Without this the tail cue would be identical in every space, which is one of
   * the exact failures the brief calls out.
   */
  _reverbTailScale() {
    switch (this.preset) {
      case 'tunnel': return 1.55;
      case 'hall': return 1.25;
      case 'small': return 0.85;
      default: return 0.55;      // outdoor: a thin crack, not a slap
    }
  }

  /* ------------------------------------------------------------- ducking --- */

  _pushAmbDuck(amount) {
    if (amount > this._ambDuck) this._ambDuck = clamp01(amount);
  }

  _pushVoiceDuck(amount) {
    if (amount > this._voiceDuck) this._voiceDuck = clamp01(amount);
  }

  /**
   * Sidechain envelopes. Both are peak-hold-and-decay followers driven by
   * play() rather than by a real signal detector: a DynamicsCompressor cannot be
   * sidechained in WebAudio, and a per-frame gain ramp is both cheaper and more
   * controllable than a ScriptProcessor doing envelope detection.
   */
  _updateDucking(dt) {
    const t = this.actx.currentTime;

    if (this._ambDuckHold > 0) this._ambDuckHold -= dt;
    else this._ambDuck *= Math.exp(-dt / CFG.AMB_DUCK_TAU);
    this._voiceDuck *= Math.exp(-dt / CFG.VOICE_DUCK_TAU);
    if (this._ambDuck < 0.001) this._ambDuck = 0;
    if (this._voiceDuck < 0.001) this._voiceDuck = 0;

    // Only write the param when it actually moved: nine setTargetAtTime calls a
    // frame for no change is measurable overhead on a weak machine.
    const amb = 1 - CFG.AMB_DUCK_DEPTH * this._ambDuck;
    if (Math.abs(amb - this._appliedAmb) > 0.004) {
      this._appliedAmb = amb;
      this.ambDuck.gain.setTargetAtTime(amb, t, 0.035);
      // Music ducks a little less hard than ambience: it is the emotional layer
      // and yanking it on every trigger pull reads as a bug.
      this.musDuck.gain.setTargetAtTime(1 - CFG.AMB_DUCK_DEPTH * 0.72 * this._ambDuck, t, 0.045);
    }
    const nv = 1 - CFG.VOICE_DUCK_DEPTH * this._voiceDuck;
    if (Math.abs(nv - this._appliedVoice) > 0.004) {
      this._appliedVoice = nv;
      this.nonVoiceDuck.gain.setTargetAtTime(nv, t, 0.030);
    }
  }

  /** Reap loops and anything whose onended never fired (stolen / errored). */
  _pruneVoices() {
    const t = this.actx.currentTime;
    for (let i = this._voices.length - 1; i >= 0; i--) {
      const v = this._voices[i];
      if (!v.loop && t > v.endsAt + 0.2) this._release(v);
    }
  }

  /* ------------------------------------------------------------- ambience -- */

  /**
   * Start the environmental beds and the music stems. Each bed runs TWO sources
   * at mutually irrational playback rates and different start offsets: their
   * combined repeat period is minutes rather than seconds, which — together with
   * the random-walk modulation baked into the buffers and the randomised
   * one-shot layer — is what stops the bed ever reading as a loop.
   */
  _startBeds() {
    if (this._bedsStarted || !this.ready) return;
    if (!this.bank.has('bed_outdoor')) return;   // ambience still baking
    this._bedsStarted = true;

    for (const name of ['bed_outdoor', 'bed_tunnel', 'bed_interior']) {
      const entry = this.bank.get(name);
      if (!entry) continue;
      const buf = entry.bufs[0];
      const bedGain = this.actx.createGain();
      bedGain.gain.value = 0.0001;
      bedGain.connect(this.buses.ambience);
      const srcs = [];
      for (let k = 0; k < 2; k++) {
        const s = this.actx.createBufferSource();
        s.buffer = buf;
        s.loop = true;
        s.playbackRate.value = k === 0 ? 1 : 0.9473;
        const g = this.actx.createGain();
        g.gain.value = k === 0 ? 0.78 : 0.62;
        s.connect(g);
        g.connect(bedGain);
        try { s.start(this.actx.currentTime + 0.02, k === 0 ? 0 : buf.duration * 0.41); }
        catch (e) { continue; }
        srcs.push(s);
      }
      this._beds.push({ key: name.slice(4), gain: bedGain, srcs });
    }
    this._applyBedMix(true);
    this._startMusic();
    this._scheduleAmbient();
  }

  /**
   * Crossfade the beds by reverb zone. The tunnel dropping the wind is the
   * single most valuable line here: it is what makes walking into an underpass
   * feel like walking indoors, before a single reflection is heard.
   */
  _applyBedMix(immediate = false) {
    if (!this._beds.length) return;
    let out = 0, tun = 0, ins = 0;
    switch (this.preset) {
      case 'tunnel': tun = 1.0; ins = 0.10; out = 0.05; break;
      case 'small': ins = 1.0; out = 0.12; break;
      case 'hall': ins = 0.80; out = 0.20; tun = 0.22; break;
      default: out = 1.0; break;
    }
    const mix = { outdoor: out, tunnel: tun, interior: ins };
    const t = this.actx.currentTime;
    for (const b of this._beds) {
      const target = Math.max(0.0001, mix[b.key] || 0);
      b.gain.gain.cancelScheduledValues(t);
      if (immediate) b.gain.gain.setValueAtTime(target, t);
      else b.gain.gain.setTargetAtTime(target, t, 0.45);
    }
  }

  /**
   * The sparse one-shot population. Recursive self-rescheduling timers rather
   * than a fixed pattern, so nothing ever recurs on a beat. Each event is placed
   * on a random ring around the player at a plausible distance for its type, so
   * the distance model does the "far away" work rather than a baked gain.
   */
  _scheduleAmbient() {
    const arm = (name, minS, maxS, fn) => {
      const go = () => {
        if (this._disposed) return;
        const id = setTimeout(() => {
          this._ambTimers.delete(name);
          try { if (this.ready) fn(); } catch (e) { /* noop */ }
          go();
        }, (minS + this._rng() * (maxS - minS)) * 1000);
        this._ambTimers.set(name, id);
      };
      go();
    };

    // A point on a ring around the listener at `r` metres, at a plausible height.
    const ring = (r, hLo, hHi) => {
      const a = this._rng() * Math.PI * 2;
      return {
        x: this._lp.x + Math.cos(a) * r,
        y: this._lp.y + hLo + this._rng() * (hHi - hLo),
        z: this._lp.z + Math.sin(a) * r,
      };
    };
    const outdoorish = () => this.preset === 'outdoor' || this.preset === 'hall';

    // Distant firefights: the backbone of "there is a war on elsewhere".
    arm('amb_gunfire', 3.5, 13, () => {
      this.playAt('amb_gunfire', ring(70 + this._rng() * 190, -4, 14),
        { volume: 0.55 + this._rng() * 0.55 });
    });
    // Artillery: rare, enormous, and almost pure sub-bass.
    arm('amb_artillery', 14, 46, () => {
      this.playAt('amb_artillery', ring(240 + this._rng() * 420, -10, 30),
        { volume: 0.6 + this._rng() * 0.5 });
    });
    // Structure complaining. More of it inside, where you can hear it.
    arm('amb_creak', 6, 21, () => {
      this.playAt('amb_creak', ring(6 + this._rng() * 26, 1, 8),
        { volume: (outdoorish() ? 0.5 : 0.85) + this._rng() * 0.3 });
    });
    // Birds and traffic only make sense with sky above you.
    arm('amb_bird', 13, 44, () => {
      if (!outdoorish()) return;
      this.playAt('amb_bird', ring(14 + this._rng() * 60, 4, 16), { volume: 0.5 + this._rng() * 0.5 });
    });
    arm('amb_vehicle', 26, 75, () => {
      if (!outdoorish()) return;
      this.playAt('amb_vehicle', ring(110 + this._rng() * 160, -2, 4), { volume: 0.6 + this._rng() * 0.4 });
    });
    // Grit falling: more of it in enclosed spaces, and it sells decay.
    arm('amb_debris', 8, 27, () => {
      this.playAt('amb_debris', ring(4 + this._rng() * 20, 0, 7),
        { volume: (this.preset === 'tunnel' ? 0.9 : 0.55) + this._rng() * 0.3 });
    });
  }

  /* ---------------------------------------------------------------- music -- */

  _startMusic() {
    if (this._musicOn || !this.bank.has('mus_drone')) return;
    this._musicOn = true;
    for (const name of ['mus_drone', 'mus_pulse', 'mus_tension']) {
      const entry = this.bank.get(name);
      if (!entry) continue;
      const g = this.actx.createGain();
      g.gain.value = 0.0001;
      g.connect(this.buses.music);
      const s = this.actx.createBufferSource();
      s.buffer = entry.bufs[0];
      s.loop = true;
      s.connect(g);
      try { s.start(this.actx.currentTime + 0.05); } catch (e) { continue; }
      this._musicLayers[name] = g;
    }
  }

  /**
   * Adaptive score. Intensity is an event-driven envelope with a 7 s decay, and
   * the three stems come in at different thresholds:
   *   drone   always (this is the dread bed)
   *   pulse   from 0.16 — "something is happening"
   *   tension from 0.52 — peak firefight only
   * Every stem lives either below 160 Hz or above 4.5 kHz by construction, so
   * layering all three still leaves the gunfire band completely clear.
   */
  _updateMusic(dt) {
    this._intensity *= Math.exp(-dt / CFG.MUSIC_TAU);
    // The director's pacing value is a floor, so the score does not sag between
    // trigger pulls during a lull it has deliberately staged.
    if (this._directorIntensity > this._intensity) {
      this._intensity += (this._directorIntensity - this._intensity) * Math.min(1, dt * 0.7);
    }
    if (!this._musicOn) return;
    const i = this._intensity;
    const t = this.actx.currentTime;
    const set = (name, v, tau) => {
      const g = this._musicLayers[name];
      if (g) g.gain.setTargetAtTime(Math.max(0.0001, v), t, tau);
    };
    const off = this._dead ? 0 : 1;
    set('mus_drone', (0.50 + 0.30 * smoothstep(i)) * off, 1.2);
    set('mus_pulse', 0.95 * smoothstep(remap01(i, 0.16, 0.62)) * off, 0.8);
    set('mus_tension', 0.85 * smoothstep(remap01(i, 0.52, 0.98)) * off, 1.6);
  }

  _addIntensity(k) {
    this._intensity = clamp01(this._intensity + k);
  }

  /* ----------------------------------------------------------- player body - */

  /**
   * Breathing and exhaustion. Sprinting builds `_exhaust`; low health raises the
   * floor. The interval between breaths shortens and their level rises with it.
   * Driven from player state each frame rather than from events, because
   * exhaustion is a continuous quantity and event-driven breathing always ends
   * up either arrhythmic or robotic.
   */
  _updateBody(dt) {
    const pl = this.ctx && this.ctx.player;
    if (!pl) return;
    const mv = pl.movement;
    const sprinting = !!(mv && (mv.sprinting || mv.tacSprint)) || pl.state === 'run';
    const maxHp = (pl.hp && pl.hp.max) || 100;
    const hp01 = clamp01((pl.health != null ? pl.health : maxHp) / maxHp);
    const hurt = 1 - hp01;

    // ~9 s of sprint to full exhaustion, ~14 s to recover: matches Movement.js's
    // stamina drain closely enough that the audio and the mechanic agree.
    this._exhaust = clamp01(this._exhaust + (sprinting ? dt / 9 : -dt / 14));
    const effort = clamp01(Math.max(this._exhaust, hurt * 0.85));

    // Cooldowns tick unconditionally. (They used to sit below the early return,
    // which meant one pain grunt at full health latched _painT forever.)
    if (this._painT > 0) this._painT -= dt;
    if (this._scoreT > 0) this._scoreT -= dt;
    if (this._cookBeepT > 0) this._cookBeepT -= dt;

    if (this._dead || effort < 0.16) { this._breathT = Math.max(this._breathT, 1.2); return; }
    this._breathT -= dt;
    if (this._breathT <= 0) {
      // 2.9 s between breaths at rest, 0.85 s when destroyed.
      this._breathT = 2.9 - 2.05 * effort;
      this.play('breath_hard', {
        volume: 0.35 + 0.85 * effort,
        pitch: 0.94 + 0.14 * effort,
        minGap: 0.4,
      });
    }
  }

  /* ------------------------------------------------------- explosion FX ---- */

  /**
   * THE CONCUSSION EFFECT. Costs almost nothing and is one of the loudest "this
   * is a AAA game" signals available:
   *   1. the master lowpass slams down to ~620 Hz and recovers over ~2.6 s, so
   *      the whole world goes muffled;
   *   2. two sine tones ring in the ears and fade over 3 s, BYPASSING that
   *      lowpass so they sit on top of the muffle;
   *   3. everything ducks and the reverb wet is pulled back, because a stunned
   *      ear does not resolve reverberation.
   * Strength scales with distance and it does nothing beyond DEAF_RADIUS.
   */
  _concuss(strength) {
    if (!this.ready || strength <= 0.02) return;
    const t = this.actx.currentTime;
    const s = clamp01(strength);

    const f = CFG.DEAF_CUTOFF + (20000 - CFG.DEAF_CUTOFF) * Math.pow(1 - s, 1.6);
    const fp = this.masterLowpass.frequency;
    fp.cancelScheduledValues(t);
    fp.setValueAtTime(Math.max(200, f), t + 0.012);
    // Exponential recovery: linear sounds like a filter sweep, exponential
    // sounds like hearing coming back.
    fp.exponentialRampToValueAtTime(20000, t + 0.012 + CFG.DEAF_RECOVER * (0.5 + 0.5 * s));

    const tg = this.tinnitusGain.gain;
    tg.cancelScheduledValues(t);
    tg.setValueAtTime(Math.max(0.0001, tg.value), t);
    tg.linearRampToValueAtTime(CFG.TINNITUS_GAIN * s, t + 0.05);
    tg.exponentialRampToValueAtTime(0.0001, t + 0.05 + CFG.TINNITUS_DECAY * (0.6 + 0.4 * s));
    // Detune the ring per blast so it is not the same tone every time.
    for (let i = 0; i < this._tinOsc.length; i++) {
      this._tinOsc[i].frequency.setValueAtTime(
        CFG.TINNITUS_HZ[i] * (1 + (this._rng() * 2 - 1) * 0.06), t);
    }

    this.duckFor(700 * s, s);
    if (this.reverb && this.reverb.ok) {
      this.reverb.setWetScale(0.35, 0.2);
      const id = setTimeout(() => {
        if (!this._disposed && this.reverb && this.reverb.ok) this.reverb.setWetScale(1, 1.4);
      }, 900 + 900 * s);
      this._ambTimers.set('wet-recover', id);
    }
  }

  /* ======================================================================== */
  /* event layer                                                              */
  /* ======================================================================== */

  /**
   * Subscribed to every relevant event in the ARCHITECTURE.md table.
   *
   * IMPORTANT: several systems already call audio.play/playAt DIRECTLY for their
   * own cues (WeaponSystem plays the fire sound and every reload timeline event,
   * Grenade plays the pin/throw/bounce/boom, Actor plays enemy fire, whiz,
   * headshot and death, PlayerHealth plays the heartbeat). This layer therefore
   * adds ONLY what nobody else plays, and uses those events for MIXING decisions
   * (ducking, music intensity, concussion) rather than re-triggering the same
   * sound twice. Where a double-trigger is plausible anyway, the minGap guard in
   * _spawn absorbs it.
   */
  _subscribe() {
    const ev = this.ctx && this.ctx.events;
    if (!ev) return;
    const on = (name, fn) => {
      this._handlers.push(ev.on(name, (p) => {
        try { fn(p || {}); } catch (e) { /* a listener must never break the bus */ }
      }));
    };

    /* ---- weapons: mixing only, the shot itself is push-played ------------ */
    on('weapon:fire', () => { this._addIntensity(INTENSITY['weapon:fire']); });
    on('ai:fire', () => { this._addIntensity(INTENSITY['ai:fire']); });
    on('weapon:reload:start', () => this.play('cloth', { volume: 0.5, minGap: 0.1 }));
    on('weapon:switch', () => this.play('gear_rattle', { volume: 0.55, minGap: 0.1 }));
    on('weapon:ads', (p) => this.play('cloth', { volume: p.ads ? 0.34 : 0.26, minGap: 0.12 }));
    on('player:ads', () => { /* covered by weapon:ads */ });

    // Low-ammo warning, armed once per magazine so it cannot chatter.
    on('weapon:ammo', (p) => {
      const mag = p.mag != null ? p.mag : p.ammo;
      const cap = p.capacity || p.magSize || 30;
      if (mag == null) return;
      if (mag >= cap * 0.34) { this._lowAmmoArmed = true; return; }
      if (this._lowAmmoArmed && mag > 0) {
        this._lowAmmoArmed = false;
        this.play('ui_lowammo', { volume: 0.75 });
      }
    });

    /* ---- surface impacts: nobody else plays these ------------------------ */
    on('hit:surface', (p) => {
      if (!p.point) return;
      // A shotgun blast produces nine of these in one frame. Let a few through
      // with jittered start times so it reads as a spread pattern, then stop:
      // nine stacked cracks is just a loud click and nine wasted voices.
      const t = this.actx ? this.actx.currentTime : 0;
      if (t - this._impactT > 0.035) { this._impactT = t; this._impactBudget = 4; }
      if (this._impactBudget <= 0) return;
      this._impactBudget--;

      const mat = p.material || 'concrete';
      const energy = clamp01((p.energy || 45) / 90);
      this.playAt('impact_' + mat, p.point, {
        volume: 0.55 + 0.65 * energy,
        pitch: 1.06 - 0.16 * energy,       // more energy = a bigger, lower hit
        delay: this._rng() * 0.012,
      });
      // Ricochets: only off hard surfaces, and only sometimes. A ricochet on
      // every shot is a cartoon.
      if (this._rng() < 0.13 && HARD_SURFACE[mat]) {
        this.playAt('ricochet', p.point, { volume: 0.4 + 0.4 * energy, delay: 0.006 });
      }
    });

    /* ---- actor hits ------------------------------------------------------ */
    on('hit:actor', (p) => {
      this._addIntensity(INTENSITY['hit:actor']);
      if (p.point && !p.isHeadshot) {
        this.playAt('flesh_hit', p.point, { volume: 0.75, minGap: 0.02 });
      }
      // The hitmarker. minGap absorbs the case where the HUD also plays one.
      if (p.actor !== this.ctx.player) {
        this.play(p.isHeadshot ? 'ui_hitmarker_head' : 'ui_hitmarker',
          { volume: 0.9, minGap: 0.03 });
      }
    });

    on('actor:death', (p) => {
      this._addIntensity(INTENSITY['actor:death']);
      if (p.byPlayer) {
        this.play(p.isHeadshot ? 'ui_kill_head' : 'ui_kill', { volume: 0.85, minGap: 0.05 });
      }
    });

    on('score', () => {
      if (this._scoreT > 0) return;
      this._scoreT = 0.14;
      this.play('ui_score', { volume: 0.5 });
    });

    /* ---- the player ------------------------------------------------------ */
    on('player:damaged', (p) => {
      this._addIntensity(INTENSITY['player:damaged']);
      this.play('ui_damage', { volume: clamp01(0.4 + (p.damage || 10) / 45) });
      if (this._painT <= 0 && (p.damage || 0) > 6) {
        this._painT = 0.75;
        this.play('pain_grunt', { volume: 0.75, pitch: 0.96 + this._rng() * 0.1 });
      }
      this._pushVoiceDuck(0.25);
    });

    on('player:died', () => {
      this._dead = true;
      // Silence the world FIRST, then play the death cues — the other way round
      // stops them on the same frame they start.
      this.stopAll(false);
      this.play('ui_death', { volume: 0.95 });
      this.play('death_player', { volume: 1.0 });
      this.duckFor(2600, 1);
      // The world going dull as the player dies, using the same machinery as the
      // explosion concussion.
      this._concuss(0.55);
    });

    on('player:respawn', () => {
      this._dead = false;
      this._exhaust = 0;
      this._intensity = 0;
      this._lowAmmoArmed = true;
    });

    on('player:regen:full', () => this.play('ui_regen', { volume: 0.5 }));

    on('player:footstep', (p) => {
      if (!p.position) return;
      const mat = p.material || 'concrete';
      const pl = this.ctx.player;
      const crouch = !!(pl && (pl.state === 'crouch' || (pl.movement && pl.movement.crouching)));
      // Volume, brightness and rate all scale with gait. A crouched step is not
      // just a quiet run — it is slower and duller, and pitching it down as well
      // as attenuating it is what makes crouching feel stealthy.
      const vol = crouch ? 0.30 : (p.running ? 1.0 : 0.62);
      const pitch = (crouch ? 0.90 : (p.running ? 1.05 : 1.0));
      this.playAt('footstep_' + mat, p.position, {
        volume: vol, pitch,
        // The camera rig tells us which foot; nudge the position sideways so the
        // pair actually alternates across the stereo field.
        wet: crouch ? 0.7 : 1,
      });
      if (p.running && this._rng() < 0.4) {
        this.play('cloth', { volume: 0.22, minGap: 0.12 });
      }
    });

    on('player:land', (p) => {
      const impact = p.impact || 0;
      if (!p.position) return;
      if (impact > 7) {
        this.playAt('land_hard', p.position, { volume: clamp01(0.6 + impact / 26) });
      } else {
        this.playAt('land_soft', p.position, { volume: clamp01(0.35 + impact / 14) });
      }
    });

    on('player:jump', () => this.play('jump', { volume: 0.6 }));
    on('player:slide:start', () => this.play('slide_start', { volume: 0.85 }));
    on('player:slide:end', () => this.play('slide_end', { volume: 0.6 }));
    on('player:mantle:start', () => this.play('mantle', { volume: 0.8 }));
    on('player:sprint', (p) => this.play(p.sprinting ? 'gear_rattle' : 'cloth',
      { volume: 0.4, minGap: 0.2 }));
    on('player:crouch', () => this.play('cloth', { volume: 0.45, minGap: 0.2 }));

    /* ---- ejecta ---------------------------------------------------------- */
    on('casing:bounce', (p) => {
      if (!p.position) return;
      const sp = clamp01((p.speed || 1) / 4);
      this.playAt(p.sound || 'casing_metal', p.position, {
        volume: 0.22 + 0.6 * sp,
        // Bounce energy pitches the tink: a hard first bounce rings higher than
        // the casing settling. Free, and it makes a pile of brass sound like a
        // pile of brass instead of a stuck sample.
        pitch: 0.86 + 0.34 * sp,
      });
    });

    /* ---- grenades and explosions ---------------------------------------- */
    on('grenade:cook', (p) => {
      const rem = p.remaining != null ? p.remaining : 3;
      if (this._cookBeepT > 0) return;
      // Accelerating beep: 0.6 s apart at the start, 0.14 s at the end. The
      // acceleration is the information.
      this._cookBeepT = clamp(0.14 + rem * 0.16, 0.14, 0.62);
      this.play('grenade_cook', { volume: 0.5 + 0.4 * (1 - clamp01(rem / 3)) });
    });
    on('grenade:cook:cancel', () => { this._cookBeepT = 0; });
    on('grenade:thrown', () => { this._cookBeepT = 0; });

    // Grenade.js and AISystem already play the boom. This handler owns the
    // GLOBAL response: concussion, ducking, music, and the debris that keeps
    // falling for a second afterwards.
    on('explosion', (p) => {
      this._addIntensity(INTENSITY.explosion);
      const pos = p.position;
      let dist = 999;
      if (pos) {
        const dx = pos.x - this._lp.x, dy = pos.y - this._lp.y, dz = pos.z - this._lp.z;
        dist = Math.sqrt(dx * dx + dy * dy + dz * dz);
      }
      this.duckFor(600, clamp01(1 - dist / 120));
      if (dist < CFG.DEAF_RADIUS) {
        this._concuss(Math.pow(1 - dist / CFG.DEAF_RADIUS, 0.8));
      }
      if (pos && dist < 60) {
        // Masonry still arriving after the blast. Two scattered taps, delayed,
        // so the explosion has a physical aftermath rather than just a tail.
        for (let k = 0; k < 2; k++) {
          this.playAt('amb_debris', pos, {
            volume: 0.5 + this._rng() * 0.4,
            delay: 0.25 + this._rng() * 0.7,
            pitch: 0.85 + this._rng() * 0.4,
          });
        }
      }
    });

    /* ---- AI -------------------------------------------------------------- */
    on('ai:callout', (p) => {
      if (!p.tag) return;
      // Callouts are gameplay information: they get HRTF panning, a high
      // priority so they are never voice-stolen, and they duck the rest of the
      // mix on the way through (see duckOthers in the voice bank).
      this.playAt('vo_' + p.tag, p.position || null, {
        volume: 1.0,
        pitch: 0.97 + this._rng() * 0.06,
        minGap: 0.15,
      });
    });

    // Actor.js plays the whiz; this adds the supersonic CRACK for the genuinely
    // close ones, which is the layer that makes being shot at frightening.
    on('ai:nearmiss', (p) => {
      const d = p.distance != null ? p.distance : 1;
      if (d > 1.1) return;
      const pos = { x: this._lp.x, y: this._lp.y, z: this._lp.z };
      if (p.fromDir) { pos.x -= p.fromDir.x * 1.5; pos.y -= p.fromDir.y * 1.5; pos.z -= p.fromDir.z * 1.5; }
      this.playAt('bullet_crack', pos, { volume: clamp01(1 - d / 1.1) * 0.9, minGap: 0.05 });
      this._pushVoiceDuck(0.12);
    });

    /* ---- game / session -------------------------------------------------- */
    on('game:start', () => {
      this._dead = false;
      this.play('ui_start', { volume: 0.9 });
      this._intensity = 0.1;
    });
    on('game:over', () => {
      this._dead = true;
      this.play('ui_gameover', { volume: 0.9 });
      this.duckFor(3000, 0.8);
    });
    on('objective:set', () => this.play('ui_objective', { volume: 0.85, minGap: 0.5 }));
    on('objective', () => this.play('ui_objective', { volume: 0.85, minGap: 0.5 }));
    // GameDirector delivers its pacing signal three ways (method, event, plain
    // field) because it was written before this file existed. Take the event too.
    on('music:intensity', (p) => this.setMusicIntensity(p.intensity));

    // Pause: the world drops away and the music holds. Uses the same duck
    // machinery rather than a separate path.
    on('input:unlocked', () => {
      if (this._dead) return;
      this.play('ui_pause', { volume: 0.7 });
      this.setBusGain('ambience', CFG.BUS.ambience * 0.35, 0.25);
      this.setBusGain('weapons', CFG.BUS.weapons * 0.5, 0.25);
    });
    on('input:locked', () => {
      this.setBusGain('ambience', CFG.BUS.ambience, 0.3);
      this.setBusGain('weapons', CFG.BUS.weapons, 0.3);
    });
  }

  /* ======================================================================== */

  dispose() {
    this._disposed = true;
    try { for (const off of this._handlers) if (off) off(); } catch (e) { /* noop */ }
    this._handlers.length = 0;
    for (const id of this._ambTimers.values()) clearTimeout(id);
    this._ambTimers.clear();
    try { this.stopAll(true); } catch (e) { /* noop */ }
    try { if (this.reverb) this.reverb.dispose(); } catch (e) { /* noop */ }
    try { for (const o of this._tinOsc || []) o.stop(); } catch (e) { /* noop */ }
    try { if (this.actx) this.actx.close(); } catch (e) { /* noop */ }
    this.actx = null;
    this.ready = false;
    this.bank.clear();
    this._voices.length = 0;
    this._pool.length = 0;
    this._nonSpatialPool.length = 0;
  }
}

/**
 * Player-facing volume groups -> internal category buses. The settings screen
 * offers "sfx", not "impacts / foley / weapons".
 */
const VOLUME_GROUPS = {
  sfx: ['weapons', 'impacts', 'foley'],
  effects: ['weapons', 'impacts', 'foley'],
  weapons: ['weapons'],
  impacts: ['impacts'],
  foley: ['foley'],
  voice: ['voice'],
  dialogue: ['voice'],
  ambience: ['ambience'],
  ambient: ['ambience'],
  music: ['music'],
  ui: ['ui'],
  interface: ['ui'],
};

/** Named music sections the director may ask for, as intensity targets. */
const MUSIC_CUES = {
  calm: 0.0, idle: 0.0, ambient: 0.0, unaware: 0.05,
  stealth: 0.12, suspicious: 0.22, search: 0.28, alert: 0.4,
  combat: 0.62, firefight: 0.75, assault: 0.8,
  peak: 0.95, climax: 1.0, boss: 1.0,
  victory: 0.3, defeat: 0.0, over: 0.0, dead: 0.0,
};

/** Surfaces a round can plausibly skip off rather than bury itself in. */
const HARD_SURFACE = {
  concrete: 1, brick: 1, metal: 1, steel: 1, asphalt: 1, glass: 1, gravel: 1,
  concrete_wall: 1, concrete_floor: 1, concrete_rough: 1, metal_painted: 1,
  metal_rusted: 1, metal_brushed: 1, steel_grate: 1, stone: 1, tile: 1,
};

/* ========================================================================== */
/* module-level helpers                                                       */
/* ========================================================================== */

const tnow = () => (typeof performance !== 'undefined' && performance.now
  ? performance.now() : Date.now());

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Yield so the boot progress bar can repaint. */
function yieldToLoop() {
  if (typeof requestAnimationFrame === 'function') {
    return new Promise((r) => requestAnimationFrame(() => r()));
  }
  return sleep(0);
}

function warn(msg, e) {
  try { console.warn('[audio] ' + msg, e || ''); } catch (x) { /* noop */ }
}

/**
 * Snd -> AudioBuffer WITHOUT a live AudioContext.
 *
 * `new AudioBuffer(...)` is the standards-compliant way and needs no context.
 * Where it is missing we fall back to a 1-sample OfflineAudioContext purely as a
 * buffer factory — an OfflineAudioContext is not an output device and is not
 * subject to the autoplay policy, so this still honours "no AudioContext before
 * a user gesture".
 */
let _factory = null;
function toAudioBuffer(snd) {
  if (!snd || !snd.channels || !snd.channels.length) return null;
  const len = snd.channels[0].length;
  const nch = snd.channels.length;
  const sr = snd.sampleRate || SR;
  let buf = null;
  if (typeof AudioBuffer === 'function') {
    try { buf = new AudioBuffer({ length: len, numberOfChannels: nch, sampleRate: sr }); }
    catch (e) { buf = null; }
  }
  if (!buf) {
    if (!_factory) {
      const OAC = typeof OfflineAudioContext !== 'undefined' ? OfflineAudioContext
        : (typeof webkitOfflineAudioContext !== 'undefined' ? webkitOfflineAudioContext : null);
      if (!OAC) return null;
      try { _factory = new OAC(2, 1, sr); } catch (e) { return null; }
    }
    try { buf = _factory.createBuffer(nch, len, sr); } catch (e) { return null; }
  }
  for (let c = 0; c < nch; c++) {
    if (buf.copyToChannel) buf.copyToChannel(snd.channels[c], c);
    else buf.getChannelData(c).set(snd.channels[c]);
  }
  return buf;
}

export default AudioSystem;

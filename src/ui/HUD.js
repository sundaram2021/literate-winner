/**
 * OPERATION BLACKOUT — HUD.
 *
 * DOM overlay (per the module contract) for crisp text, built to game-engine
 * discipline rather than web-app discipline:
 *
 *   - CSS is injected ONCE from hud.css.js. index.html is never touched.
 *   - Every element reference is cached at build time. There is not a single
 *     querySelector, getBoundingClientRect or offset* read in the frame path.
 *   - Only `transform` and `opacity` are written per frame. Layout-triggering
 *     properties (left/top/width/font-size) are written on RESIZE ONLY.
 *   - Text is dirty-checked field by field (see widgets/util.js). A frame in
 *     which nothing changed writes nothing to the DOM.
 *   - Per-frame widgets: crosshair, both edge-indicator pools, minimap pan/
 *     rotate, compass, hitmarkers, score popups, low-health vignette. That is
 *     ~10 transform writes and ~6 opacity writes in a busy frame, all on
 *     composited properties.
 *   - Event-driven widgets: ammo (only ticks per frame during a reload, for the
 *     arc), killfeed, callouts, objective, health readout (8 Hz), minimap blips
 *     (15 Hz), enemy-under-crosshair probe (10 Hz).
 *
 * Every cross-system reference is optional-chained or guarded: the HUD boots and
 * runs correctly with the audio system, the director, the AI and the weapons all
 * still stubs.
 *
 * PUBLIC API (for GameDirector and friends — all also reachable as events):
 *   hud.setObjective(text, sub)
 *   hud.missionText(title, sub, { hold, danger })
 *   hud.showScreen('start'|'pause'|'settings'|'death'|'summary'|null)
 *   hud.setCrosshairEnabled(bool) / hud.setScaleMultiplier(number)
 *   hud.stats  -> { kills, headshots, shots, hits, time, longest, bestStreak }
 */

import { ACTION } from '../core/Input.js';
import { HUD_CSS } from './hud.css.js';

import { Crosshair } from './widgets/Crosshair.js';
import { AmmoCounter } from './widgets/AmmoCounter.js';
import { HealthState } from './widgets/HealthState.js';
import { Hitmarker } from './widgets/Hitmarker.js';
import { Killfeed } from './widgets/Killfeed.js';
import { CalloutFeed } from './widgets/CalloutFeed.js';
import { DamageIndicator } from './widgets/DamageIndicator.js';
import { GrenadeIndicator } from './widgets/GrenadeIndicator.js';
import { Minimap } from './widgets/Minimap.js';
import { Objective } from './widgets/Objective.js';
import { Compass } from './widgets/Compass.js';
import { ScorePopup } from './widgets/ScorePopup.js';

import { StartScreen } from './screens/StartScreen.js';
import { PauseMenu } from './screens/PauseMenu.js';
import { DeathScreen } from './screens/DeathScreen.js';
import { ScoreSummary } from './screens/ScoreSummary.js';
import { SettingsScreen, loadSettings, saveSettings, applySettings } from './screens/Settings.js';

const CSS_ID = 'blackout-hud-css';

export class HUD {
  constructor(ctx) {
    this.ctx = ctx;
    this.order = 70;

    this.root = null;
    this.overlay = null;
    this.widgets = [];
    this.screens = {};
    this.screen = null;
    this.screenName = null;

    this.started = false;
    this.scale = 1;
    this.scaleMul = 1;
    this.settings = loadSettings();

    this.stats = {
      kills: 0, headshots: 0, shots: 0, hits: 0, time: 0,
      longest: 0, bestStreak: 0, streak: 0,
    };

    this._shotOpen = false;      // a trigger pull that has not yet been credited
    this._deathT = -1;
    this._resizePending = false;
    this._disposed = false;
  }

  /* =================================================================== init */

  init() {
    const doc = document;
    if (!doc.getElementById(CSS_ID)) {
      const st = doc.createElement('style');
      st.id = CSS_ID;
      st.textContent = HUD_CSS;
      doc.head.appendChild(st);
    }

    this.root = doc.getElementById('hud');
    this.overlay = doc.getElementById('overlay');
    if (!this.root) return this;

    // ---- widgets ---------------------------------------------------------
    const r = this.root;
    this.minimap = new Minimap(this.ctx, r);
    this.compass = new Compass(this.ctx, r);
    this.objective = new Objective(this.ctx, r);
    this.killfeed = new Killfeed(this.ctx, r);
    this.callouts = new CalloutFeed(this.ctx, r);
    this.health = new HealthState(this.ctx, r);
    this.ammo = new AmmoCounter(this.ctx, r);
    this.damage = new DamageIndicator(this.ctx, r);
    this.nades = new GrenadeIndicator(this.ctx, r);
    this.crosshair = new Crosshair(this.ctx, r);
    this.hitmarker = new Hitmarker(this.ctx, r);
    this.xp = new ScorePopup(this.ctx, r);
    this.widgets = [
      this.minimap, this.compass, this.objective, this.killfeed, this.callouts,
      this.health, this.ammo, this.damage, this.nades, this.crosshair,
      this.hitmarker, this.xp,
    ];

    // ---- screens ---------------------------------------------------------
    if (this.overlay) {
      this.screens.start = new StartScreen(this.ctx, this.overlay, () => this._onDeploy());
      this.screens.pause = new PauseMenu(this.ctx, this.overlay, {
        resume: () => this.resume(),
        settings: () => this.showScreen('settings'),
        restart: () => this.restart(),
      });
      this.screens.settings = new SettingsScreen(this.ctx, this.overlay, this,
        () => this.showScreen(this.started ? 'pause' : 'start'));
      this.screens.death = new DeathScreen(this.ctx, this.overlay, () => this._respawn());
      this.screens.summary = new ScoreSummary(this.ctx, this.overlay, {
        again: () => this.restart(),
        close: () => this.showScreen(null),
      });
    }

    // ---- events ----------------------------------------------------------
    this._h = {
      'hit:actor': (p) => this._onHitActor(p),
      'actor:death': (p) => this._onActorDeath(p),
      'weapon:fire': () => { this.stats.shots++; this._shotOpen = true; },
      'player:damaged': () => this.health.onDamage(),
      'player:died': () => this._onPlayerDied(),
      'player:respawn': () => this._onPlayerRespawn(),
      'input:unlocked': () => this._onUnlocked(),
      'input:locked': () => this._onLocked(),
      'game:over': (p) => this._onGameOver(p),
      'boot:complete': () => { if (!this.started) this.showScreen('start'); },
    };
    const ev = this.ctx.events;
    if (ev) for (const k in this._h) ev.on(k, this._h[k]);

    // ---- layout ----------------------------------------------------------
    this._onResize = () => {
      if (this._resizePending) return;
      this._resizePending = true;
      requestAnimationFrame(() => { this._resizePending = false; this._resize(); });
    };
    window.addEventListener('resize', this._onResize);
    window.addEventListener('orientationchange', this._onResize);
    this._resize();

    // Settings are applied after the widgets exist, since they touch the HUD.
    if (!this.settings.quality) this.settings.quality = this.ctx.quality || 'high';
    applySettings(this.ctx, this.settings, this);
    this.ammo.refresh();
    this.showScreen('start');
    return this;
  }

  /* ================================================================ layout */

  _resize() {
    const w = window.innerWidth || 1920;
    const h = window.innerHeight || 1080;
    // One scale factor for the whole HUD, derived from viewport height so the
    // proportions are identical at 720p, 1080p, 1440p, 4K and 21:9.
    const base = Math.max(0.86, Math.min(1.62, h / 1080));
    const s = base * this.scaleMul;
    this.scale = s;
    if (this.root) this.root.style.setProperty('--s', String(s.toFixed(3)));
    if (this.overlay) this.overlay.style.setProperty('--s', String(s.toFixed(3)));
    for (const wd of this.widgets) if (wd.layout) wd.layout(w, h, s);
  }

  setScaleMultiplier(m) {
    this.scaleMul = m || 1;
    this._resize();
  }

  setCrosshairEnabled(on) {
    if (this.crosshair) this.crosshair.setEnabled(on);
  }

  /* ================================================================ screens */

  /** @param {'start'|'pause'|'settings'|'death'|'summary'|null} name */
  showScreen(name) {
    if (this.screenName === name) return;
    const next = name ? this.screens[name] : null;
    if (name && !next) return;
    if (this.screen) this.screen.hide();
    this.screen = next || null;
    this.screenName = next ? name : null;
    if (this.screen) this.screen.show();
    if (this.overlay) this.overlay.classList.toggle('hidden', !this.screen);
    if (this.root) this.root.classList.toggle('bo-quiet', !!this.screen && name !== 'death');
    document.body.style.cursor = this.screen ? 'default' : 'none';
  }

  /** Pause: release the pointer and stop the simulation. */
  pause() {
    if (!this.started || this.screenName) return;
    if (this.ctx.player && this.ctx.player.state === 'dead') return;
    this.ctx.engine?.setPaused?.(true);
    this.ctx.input?.releaseLock?.();
    this.showScreen('pause');
  }

  resume() {
    if (this.screenName !== 'pause' && this.screenName !== 'settings') return;
    this.showScreen(null);
    this.ctx.engine?.setPaused?.(false);
    try { this.ctx.audio?.resume?.(); } catch (e) { /* stub */ }
    this.ctx.input?.requestLock?.();
  }

  restart() {
    this.showScreen(null);
    this.ctx.engine?.setPaused?.(false);
    this._resetStats();
    this.killfeed.clear();
    this.callouts.clear();
    this.ctx.events?.emit('game:restart', {});
    // Fallback for a stubbed director: at least put the player back on their feet.
    const d = this.ctx.director;
    if (!d || typeof d.restart !== 'function') {
      try { this.ctx.player?.respawn?.(); } catch (e) { /* stub */ }
    } else {
      try { d.restart(); } catch (e) { /* director bug must not kill the HUD */ }
    }
    this.ctx.events?.emit('game:start', {});
    try { this.ctx.audio?.resume?.(); } catch (e) { /* stub */ }
    this.ctx.input?.requestLock?.();
  }

  _onDeploy() {
    this.started = true;
    this.showScreen(null);
    this.ctx.engine?.setPaused?.(false);
    this._resetStats();
    this.ctx.events?.emit('game:start', {});
  }

  _respawn() {
    this.showScreen(null);
    this._deathT = -1;
    this.stats.streak = 0;
    this.ctx.events?.emit('player:respawn:request', {});
    const d = this.ctx.director;
    if (d && typeof d.requestRespawn === 'function') {
      try { d.requestRespawn(); } catch (e) { /* ignore */ }
    } else {
      try { this.ctx.player?.respawn?.(); } catch (e) { /* stub */ }
    }
    this.ctx.input?.requestLock?.();
  }

  /* ================================================================= events */

  _onUnlocked() {
    if (!this.started) return;
    if (this.screenName) return;
    if (this.ctx.player && this.ctx.player.state === 'dead') return;
    this.pause();
  }

  _onLocked() {
    if (this.screenName === 'pause' || this.screenName === 'settings') {
      this.showScreen(null);
      this.ctx.engine?.setPaused?.(false);
    }
  }

  _onHitActor(p) {
    if (p && p.byPlayer === false) return;
    this.hitmarker.onHit(p);
    this.crosshair.onHit(p);
    if (this._shotOpen) { this._shotOpen = false; this.stats.hits++; }
  }

  _onActorDeath(p) {
    if (!p || p.byPlayer === false) return;
    this.stats.kills++;
    this.stats.streak++;
    if (this.stats.streak > this.stats.bestStreak) this.stats.bestStreak = this.stats.streak;
    const pl = this.ctx.player;
    const a = p.actor;
    if (pl && pl.position && a && a.position) {
      const dx = a.position.x - pl.position.x;
      const dy = a.position.y - pl.position.y;
      const dz = a.position.z - pl.position.z;
      const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
      if (d > this.stats.longest) this.stats.longest = d;
    }
    // The killfeed already tracks per-actor headshots; mirror it for the debrief.
    if (this.killfeed._headActor === a && (this.killfeed.t - this.killfeed._headT) < 0.5) {
      this.stats.headshots++;
    }
  }

  _onPlayerDied() {
    this.stats.streak = 0;
    this._deathT = 0.9;                    // let the tumble read before the card
  }

  _onPlayerRespawn() {
    this._deathT = -1;
    if (this.screenName === 'death') this.showScreen(null);
    this.damage.markers.clear();
    this.ammo.refresh();
  }

  _onGameOver(p) {
    const s = this.screens.summary;
    if (!s) return;
    s.setStats(this.stats, (p && p.heading) || (p && p.victory ? 'Mission complete' : 'Debrief'));
    this.ctx.input?.releaseLock?.();
    this.ctx.engine?.setPaused?.(false);
    this.showScreen('summary');
  }

  _resetStats() {
    const s = this.stats;
    s.kills = 0; s.headshots = 0; s.shots = 0; s.hits = 0; s.time = 0;
    s.longest = 0; s.bestStreak = 0; s.streak = 0;
    this._shotOpen = false;
  }

  /* ================================================================== frame */

  /**
   * @param {number} simDt   simulation dt (0 while paused)
   * @param {number} alpha
   * @param {number} realDt  wall-clock dt — the HUD animates on this so menus
   *                         and fades keep running while the game is paused.
   */
  update(simDt, alpha, realDt) {
    if (this._disposed || !this.root) return;
    const dt = Math.min(0.1, realDt !== undefined ? realDt : simDt || 0);

    // ---- pause key -------------------------------------------------------
    const input = this.ctx.input;
    if (input && input.wasPressed && input.wasPressed(ACTION.pause)) {
      if (this.screenName === 'pause' || this.screenName === 'settings') this.resume();
      else if (!this.screenName) this.pause();
    }

    // ---- deferred death card --------------------------------------------
    if (this._deathT >= 0) {
      this._deathT -= dt;
      if (this._deathT <= 0) {
        this._deathT = -1;
        const d = this.screens.death;
        if (d) {
          d.setKiller(this.killfeed.lastAttacker());
          this.ctx.input?.releaseLock?.();
          this.showScreen('death');
        }
      }
    }

    if (this.screen && this.screenName !== 'death') return;   // menu up: HUD is quiet
    if (this.started && !this.ctx.engine?.paused) this.stats.time += dt;

    // ---- per-frame widgets (transform / opacity only) --------------------
    this.crosshair.update(dt);
    this.hitmarker.update(dt);
    this.damage.update(dt);
    this.nades.update(dt);
    this.minimap.update(dt);
    this.compass.update(dt);
    this.xp.update(dt);

    // ---- throttled / event-driven widgets -------------------------------
    this.health.update(dt);
    this.ammo.update(dt);
    this.killfeed.update(dt);
    this.callouts.update(dt);
    this.objective.update(dt);
  }

  /* ============================================================ public API */

  setObjective(text, sub) { this.objective?.setObjective(text, sub); }
  missionText(title, sub, opts) { this.objective?.missionText(title, sub, opts); }
  notify(text) { this.objective?.missionText(text, '', { hold: 1.8 }); }

  /* ================================================================ dispose */

  dispose() {
    if (this._disposed) return;
    this._disposed = true;
    const ev = this.ctx.events;
    if (ev && this._h) for (const k in this._h) ev.off(k, this._h[k]);
    window.removeEventListener('resize', this._onResize);
    window.removeEventListener('orientationchange', this._onResize);
    for (const w of this.widgets) if (w.dispose) w.dispose();
    for (const k in this.screens) if (this.screens[k].dispose) this.screens[k].dispose();
    this.widgets.length = 0;
    this.screens = {};
    saveSettings(this.settings);
    const st = document.getElementById(CSS_ID);
    if (st && st.parentNode) st.parentNode.removeChild(st);
    document.body.style.cursor = 'default';
  }
}

export default HUD;

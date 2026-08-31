// ---------------------------------------------------------------------------
// MaterialLibrary — OPERATION BLACKOUT
//
// Every texture in this game is synthesised in code at boot; there are zero
// binary assets. This class owns that synthesis, builds the THREE materials
// around the results, and hands out cached, shared instances.
//
// Contract (ARCHITECTURE.md):
//   constructor(ctx) / async init() / get(name) / clone(name) /
//   surfaceOf(material) / dispose(), plus `env` and `sky`.
//
// Robustness rules honoured here:
//   * init() is async and NEVER throws. Each surface is individually wrapped, so
//     one bad synthesiser degrades to a tinted plain material instead of black-
//     screening the game.
//   * get(name) NEVER returns undefined. Unknown names warn once and get a
//     sensible fallback.
//   * No DOM access at module scope. Nothing here touches document at all — the
//     synthesis pipeline works on Float32Array and produces DataTextures.
//
// UV CONVENTION (important for whoever builds the level):
//   Tiling materials are pre-configured with `repeat = 1 / tileSize`, where
//   tileSize is the physical size in metres that one texture tile represents.
//   Level geometry should therefore author UVs IN METRES (a 6 m x 3 m wall gets
//   u in [0,6], v in [0,3]). Call `tileSize(name)` if you need the number.
//   Object-mapped materials (weapons, decals, foliage) use repeat = 1.
//
// AO / uv2: aoMap is bound to UV CHANNEL 0 (texture.channel = 0), so level
//   geometry is NOT required to supply a second UV set. A low-strength copy of
//   the occlusion is also folded into the albedo, so surfaces stay grounded even
//   if a mesh somehow ends up without aoMap support at all.
// ---------------------------------------------------------------------------

import * as THREE from 'three';
import { makeRNG } from '../core/rng.js';
import {
  makeTileNoise, bakeSurface, newBuf, fill, blur, normalFromHeight, releaseScratch,
  clamp01, clamp, lerp, smoothstep, PAL,
} from './textures/synth.js';
import { concrete, plaster } from './textures/concrete.js';
import { brick } from './textures/brick.js';
import { metalPainted, metalRusted, metalBrushed, steelGrate } from './textures/metal.js';
import { wood } from './textures/wood.js';
import { glassDirty, glassBroken } from './textures/glass.js';
import { sandGround, gravel, asphalt } from './textures/ground.js';
import { tarpFabric, sandbag } from './textures/fabric.js';
import { gunMetal, gunPolymer, gunWood } from './textures/gun.js';
import { bulletConcrete, bulletMetal, bloodDecal } from './textures/decals.js';
import { rubber, foliage, emissiveWarn } from './textures/misc.js';

/**
 * Resolution plan, per quality level, in TWO PHASES.
 *
 * Synthesis cost is linear in texel count and measures ~1.2 s per megapixel for
 * a surface of this layer density (measured on a 2.9 GHz Xeon vCPU). All 27
 * surfaces at 1024²/512² is therefore ~5 s — double the 2.5 s boot budget.
 * Rather than gut the art to fit, this library streams:
 *
 *   `boot`  every surface is synthesised at a reduced resolution inside init().
 *           All 27 exist, correct and complete, before the level is built.
 *           Sized to ~2.1 megapixels total, i.e. inside budget even on the slow
 *           reference CPU above.
 *   `full`  after boot completes, the hero and mid surfaces are re-synthesised
 *           at target resolution on idle time and the new textures are swapped
 *           into the SAME (shared, cached) material objects.
 *
 * Each surface has its own RNG stream keyed off its NAME, so the upgraded
 * texture has the identical macro composition — same cracks, same stains, same
 * drips, same brick layout — and only the sub-millimetre grain frequency tracks
 * resolution. The swap therefore reads as a mip sharpening rather than as
 * content popping. This is the trade a shipped engine makes with texture
 * streaming, and it keeps the hard boot budget honest instead of hoping the
 * player's CPU is fast.
 *
 * `full: null` means no upgrade pass (low-end machines stay where they are).
 */
const RES = {
  ultra: {
    boot: { hero: 384, mid: 320, bg: 256, decal: 224 },
    full: { hero: 1024, mid: 1024, bg: 512, decal: 256 },
  },
  high: {
    boot: { hero: 352, mid: 288, bg: 240, decal: 192 },
    full: { hero: 1024, mid: 512, bg: 0, decal: 0 },
  },
  medium: {
    boot: { hero: 320, mid: 256, bg: 224, decal: 192 },
    full: { hero: 512, mid: 448, bg: 0, decal: 0 },
  },
  low: {
    boot: { hero: 288, mid: 224, bg: 192, decal: 128 },
    full: null,
  },
};

/**
 * The surface table. This is the single source of truth: name, which resolution
 * bucket it lives in, its physical tile size in metres (null = object-mapped),
 * its impact/footstep surface tag, normalScale, envMapIntensity, and extras.
 *
 * tile === null means the surface is OBJECT-MAPPED (repeat 1): weapons, decals,
 * foliage, and the object-scale props — a glass pane, a tarpaulin, a sandbag, a
 * hazard panel. Those four deliberately carry non-periodic vertical gradients
 * (sun-bleached tops, filthy bottoms, a framed perimeter), which is only correct
 * because they are never tiled. Everything with a tile size is fully periodic in
 * both axes.
 */
const SURFACES = [
  // name                     bucket   tile  surface      nScale  env    extra
  ['concrete_wall', 'hero', 2.4, 'concrete', 1.15, 0.55, { detail: 7 }],
  ['concrete_floor', 'mid', 3.0, 'concrete', 1.00, 0.45, { detail: 8 }],
  ['concrete_rough', 'mid', 2.4, 'concrete', 1.35, 0.50, { detail: 7 }],
  ['plaster_wall', 'hero', 2.6, 'concrete', 1.05, 0.55, { detail: 6 }],
  ['brick', 'hero', 1.8, 'concrete', 1.25, 0.50, { detail: 6 }],
  ['metal_painted', 'mid', 1.6, 'metal', 0.85, 1.15, {}],
  ['metal_rusted', 'mid', 1.6, 'metal', 1.30, 0.80, {}],
  ['metal_brushed', 'bg', 1.0, 'metal', 0.55, 1.60, {}],
  ['steel_grate', 'bg', 0.9, 'metal', 1.00, 1.25, {}],
  ['wood_plank', 'mid', 1.4, 'wood', 1.05, 0.40, { detail: 5 }],
  ['wood_crate', 'bg', 0.8, 'wood', 0.90, 0.40, {}],
  ['glass_dirty', 'bg', null, 'glass', 0.45, 1.50, {}],
  ['glass_broken', 'bg', null, 'glass', 1.10, 1.50, {}],
  ['sand_ground', 'mid', 3.5, 'sand', 1.10, 0.45, { detail: 9 }],
  ['gravel', 'mid', 2.0, 'dirt', 1.50, 0.40, { detail: 7 }],
  ['asphalt', 'mid', 3.5, 'concrete', 1.00, 0.45, { detail: 9 }],
  ['tarp_fabric', 'bg', null, 'dirt', 0.95, 0.35, {}],
  ['sandbag', 'bg', null, 'dirt', 1.20, 0.30, {}],
  ['rubber', 'bg', 0.5, 'dirt', 1.00, 0.50, {}],
  ['gun_metal', 'hero', null, 'metal', 0.90, 1.50, {}],
  ['gun_polymer', 'hero', null, 'metal', 0.80, 0.90, {}],
  ['gun_wood', 'hero', null, 'wood', 0.75, 0.70, {}],
  ['foliage', 'bg', null, 'dirt', 0.80, 0.60, {}],
  ['emissive_warn', 'bg', null, 'metal', 0.90, 0.90, {}],
  ['decal_bullet_concrete', 'decal', null, 'concrete', 1.60, 0.40, {}],
  ['decal_bullet_metal', 'decal', null, 'metal', 1.50, 1.10, {}],
  ['decal_blood', 'decal', null, 'flesh', 1.10, 0.50, {}],
];

/** Fallback tints so a failed synthesiser still lands in the right palette. */
const FALLBACK_TINT = {
  concrete_wall: 0x7a746a, concrete_floor: 0x6e6a62, concrete_rough: 0x6c675e,
  plaster_wall: 0xb6a684, brick: 0x8a4f38, metal_painted: 0x3d5a51,
  metal_rusted: 0x7a4425, metal_brushed: 0x8a8d92, steel_grate: 0x70747a,
  wood_plank: 0x8a6a41, wood_crate: 0x9c7c50, glass_dirty: 0x2a3230,
  glass_broken: 0x333c3a, sand_ground: 0xbfa678, gravel: 0x6a655c,
  asphalt: 0x3a3a3a, tarp_fabric: 0x5b6450, sandbag: 0x9d8c62,
  rubber: 0x1a1a19, gun_metal: 0x3a3b3d, gun_polymer: 0x2e2f2c,
  gun_wood: 0x4a2c18, foliage: 0x4d5c2b, emissive_warn: 0xb59321,
  decal_bullet_concrete: 0x6a655c, decal_bullet_metal: 0x8a8d92,
  decal_blood: 0x4e1211,
};

export class MaterialLibrary {
  constructor(ctx) {
    this.ctx = ctx;
    this.cache = new Map();          // name -> THREE.Material
    this.textures = new Set();       // everything we must dispose
    this.materials = new Set();
    this._surfaceTag = new Map();    // material -> surface tag string
    this._tileSize = new Map();      // name -> metres
    this._warned = new Set();
    this._detailNormal = null;
    this._detailUsers = [];
    this.aniso = 4;
    this.plan = RES.high;
    this.env = null;
    this.sky = null;
    this.skyTexture = null;
    this.ready = false;
    this._upgrading = false;
    this._disposed = false;
    this._rows = new Map();          // name -> surface table row
    this._bootSize = new Map();      // name -> resolution actually synthesised
    this.stats = { totalMs: 0, perSurface: {}, failures: [], upgradedMs: 0, upgraded: [] };

    // Base seed on its own stream so texture content does not shift when
    // gameplay code changes how often it rolls the shared RNG.
    const seed = (ctx && ctx.seed) != null ? ctx.seed : 1337;
    this._seed = (Math.imul(seed, 2654435761) ^ 0x5bf03635) >>> 0;
    for (const row of SURFACES) this._rows.set(row[0], row);
  }

  /**
   * Per-surface RNG + noise, keyed off the surface NAME. Two consequences worth
   * having: (1) editing one synthesiser cannot change the appearance of any
   * other surface, which makes visual iteration sane; (2) re-synthesising a
   * surface at a different resolution reproduces the same image, which is what
   * makes the background upgrade pass a sharpening rather than a content pop.
   */
  _streamFor(name) {
    let h = 0x811c9dc5;
    for (let i = 0; i < name.length; i++) {
      h ^= name.charCodeAt(i);
      h = Math.imul(h, 0x01000193);
    }
    const rng = makeRNG((this._seed ^ (h >>> 0)) >>> 0);
    return { rng, noise: makeTileNoise(rng) };
  }

  // -------------------------------------------------------------------- init
  /** Never throws. Degrades, logs, and always leaves every name resolvable. */
  async init() {
    const t0 = now();
    try {
      const r = this._gl();
      if (r && r.capabilities && r.capabilities.getMaxAnisotropy) {
        this.aniso = Math.max(1, r.capabilities.getMaxAnisotropy());
      }
    } catch (e) { /* headless / no GL — keep the default */ }

    const q = (this.ctx && this.ctx.quality) || 'high';
    this.plan = RES[q] || RES.high;

    // Sky first: it is also the IBL source, and materials want a real envMap.
    try { this._buildSky(); } catch (e) { this._fail('sky', e); }
    try { await this._buildEnv(); } catch (e) { this._fail('env', e); }

    // Shared high-frequency detail normal for large surfaces.
    try { this._buildDetailNormal(); } catch (e) { this._fail('detail_normal', e); }

    // JIT warm-up. The first real surface would otherwise pay for optimising
    // the noise kernel, the blend operators and the stamping primitives — ~300 ms
    // of the boot budget spent on a 1024-wide texture running in the
    // interpreter. Two throwaway 64² surfaces get everything tiered up for ~15 ms.
    try {
      const w = this._streamFor('__warmup__');
      concrete(64, w.rng, w.noise, 'wall');
      gunMetal(64, w.rng, w.noise);
      brick(64, w.rng, w.noise);
    } catch (e) { /* warm-up is pure optimisation; never let it matter */ }

    // ---- Phase 1: every surface, budgeted. Hard ceiling of ~2.1 s; if the CPU
    // turns out to be slower than the plan assumed, the remaining surfaces drop
    // a resolution tier rather than overrunning boot.
    const BUDGET_MS = 2100;
    const boot = this.plan.boot;
    const nLeft = () => SURFACES.length;
    let idx = 0;
    for (const row of SURFACES) {
      const name = row[0];
      let size = boot[row[1]] || 384;
      // Proportional pacing: by surface i we should be i/N of the way through
      // the budget. Overrun by 15% and the rest of the library steps down a
      // tier — a slow CPU gets a slightly softer first minute rather than a
      // five-second black screen.
      const elapsed = now() - t0;
      const expected = BUDGET_MS * (idx / nLeft());
      if (elapsed > Math.max(300, expected * 1.15) && size > 192) {
        const over = elapsed / Math.max(1, expected);
        size = Math.max(192, Math.round(size * (over > 2 ? 0.68 : 0.82)));
      }
      const ts = now();
      try {
        this._build(name, row, size);
      } catch (e) {
        this._fail(name, e);
        try { this._installFallback(name, row); } catch (e2) { /* nothing left to do */ }
      }
      this.stats.perSurface[name] = Math.round(now() - ts);
      idx++;
      // Yield so the loading bar can animate — one macrotask per surface.
      await yieldToLoop();
    }

    // Safety net: guarantee every contracted name resolves, whatever happened.
    for (const row of SURFACES) {
      if (!this.cache.has(row[0])) {
        try { this._installFallback(row[0], row); } catch (e) { /* ignore */ }
      }
    }

    this.stats.totalMs = Math.round(now() - t0);
    this.ready = true;
    releaseScratch();
    if (this.ctx && this.ctx.debug && this.ctx.debug.enabled) {
      this.ctx.debug.log('materials boot', this.stats.totalMs + 'ms', this.stats.perSurface);
    }
    if (this.stats.failures.length) {
      console.warn('[MaterialLibrary] degraded:', this.stats.failures);
    }

    // ---- Phase 2: kick off the resolution upgrade. NOT awaited — init() must
    // return so the level can build and the player can start playing.
    if (this.plan.full) this._scheduleUpgrades();
    return this;
  }

  /**
   * Re-synthesise surfaces at their target resolution on idle time and hot-swap
   * the textures into the already-shared materials. Runs one surface per idle
   * slice with a yield between, so it can never cause a frame hitch large enough
   * to be felt; if the tab is hidden or the machine is busy it simply takes
   * longer. Safe to never complete.
   */
  _scheduleUpgrades() {
    if (this._upgrading || this._disposed) return;
    const full = this.plan.full;
    if (!full) return;
    const queue = [];
    const boot = this.plan.boot;
    for (const row of SURFACES) {
      // Target is the streaming goal for this bucket, but never less than the
      // resolution the boot plan asked for. That matters because the budget
      // guard may have degraded surfaces below plan to protect boot time — this
      // pass repays that debt, so a slow CPU costs the player a soft first few
      // seconds rather than a permanently soft world.
      const target = Math.max(full[row[1]] || 0, boot[row[1]] || 0);
      const have = this._bootSize.get(row[0]) || 0;
      if (target > have) queue.push([row, target]);
    }
    // Heroes first: they are what the player's eye is actually on.
    const order = { hero: 0, mid: 1, bg: 2, decal: 3 };
    queue.sort((a, b2) => (order[a[0][1]] ?? 9) - (order[b2[0][1]] ?? 9));
    if (!queue.length) return;
    this._upgrading = true;
    const t0 = now();
    const step = async () => {
      while (queue.length) {
        if (this._disposed) { this._upgrading = false; return; }
        const [row, target] = queue.shift();
        try {
          this._upgrade(row, target);
          this.stats.upgraded.push(row[0] + '@' + target);
        } catch (e) {
          // An upgrade failure is completely benign: the boot-resolution
          // texture is still bound and still correct.
          this._fail('upgrade ' + row[0], e);
        }
        await idle();
      }
      this.stats.upgradedMs = Math.round(now() - t0);
      this._upgrading = false;
      releaseScratch();
      if (this.ctx && this.ctx.debug && this.ctx.debug.enabled) {
        this.ctx.debug.log('materials upgraded', this.stats.upgradedMs + 'ms', this.stats.upgraded);
      }
      if (this.ctx && this.ctx.events) this.ctx.events.emit('materials:upgraded', { ms: this.stats.upgradedMs });
    };
    // Give the first playable frames a clear run before we start chewing CPU.
    setTimeout(() => { step().catch((e) => { this._upgrading = false; this._fail('upgrade_loop', e); }); }, 900);
  }

  /** Swap higher-resolution textures onto an existing, already-shared material. */
  _upgrade(row, size) {
    const name = row[0];
    const mat = this.cache.get(name);
    if (!mat || !mat.isMaterial || mat.name.endsWith('_fallback')) return;
    const baked = this._bake(name, row, size);
    const slots = [
      ['map', baked.map],
      ['normalMap', baked.normalMap],
      ['roughnessMap', baked.orm],
      ['metalnessMap', baked.orm],
      ['aoMap', baked.orm],
      ['emissiveMap', baked.emissiveMap || null],
    ];
    const retired = [];
    for (const [slot, tex] of slots) {
      if (!(slot in mat)) continue;
      if (slot === 'emissiveMap' && !tex) continue;
      const old = mat[slot];
      if (old && old !== tex && !retired.includes(old)) retired.push(old);
      mat[slot] = tex;
    }
    for (const k in baked) if (baked[k]) this.textures.add(baked[k]);
    // Same texture count and same slot set, so no shader recompile is needed —
    // but flag it anyway; THREE only rebuilds if the program key changed.
    mat.needsUpdate = true;
    for (const t of retired) {
      this.textures.delete(t);
      try { t.dispose(); } catch (e) { /* ignore */ }
    }
    this._bootSize.set(name, size);
  }

  _gl() {
    const r = this.ctx && this.ctx.renderer;
    if (!r) return null;
    // RenderPipeline wraps the WebGLRenderer; accept either shape.
    return r.renderer || (r.capabilities ? r : null);
  }

  _fail(what, e) {
    this.stats.failures.push(what + ': ' + (e && e.message ? e.message : String(e)));
    console.warn('[MaterialLibrary] ' + what + ' failed:', e);
  }

  // ---------------------------------------------------------------- synthesis
  /** Synthesise + bake one surface at `size`. Shared by boot and upgrade. */
  _bake(name, row, size) {
    const tile = row[2];
    const { rng, noise } = this._streamFor(name);
    const surf = this._synth(name, size, rng, noise);
    if (!surf) throw new Error('no synthesiser for "' + name + '"');

    const isDecal = name.startsWith('decal_');
    return bakeSurface(surf, {
      normalStrength: normalStrengthFor(name),
      aoRadius: Math.max(4, size / 42),
      aoStrength: aoStrengthFor(name),
      aniso: this.aniso,
      repeat: tile ? 1 / tile : 1,
      premultiply: isDecal,
      clampWrap: isDecal,
      // Decals sit on top of a surface that already has AO baked in, so folding
      // more darkness into their albedo would double-darken the hit point.
      bakeAOIntoAlbedo: isDecal ? 0 : 0.32,
    });
  }

  _build(name, row, size) {
    const tile = row[2], tag = row[3], normalScale = row[4], envI = row[5], extra = row[6] || {};
    const baked = this._bake(name, row, size);
    for (const k in baked) if (baked[k]) this.textures.add(baked[k]);
    const mat = this._makeMaterial(name, baked, { normalScale, envI, extra });
    if (tile) this._tileSize.set(name, tile);
    this._bootSize.set(name, size);
    this._register(name, mat, tag);
  }

  _synth(name, size, rng, noise) {
    switch (name) {
      case 'concrete_wall': return concrete(size, rng, noise, 'wall');
      case 'concrete_floor': return concrete(size, rng, noise, 'floor');
      case 'concrete_rough': return concrete(size, rng, noise, 'rough');
      case 'plaster_wall': return plaster(size, rng, noise);
      case 'brick': return brick(size, rng, noise);
      case 'metal_painted': return metalPainted(size, rng, noise, PAL.paintTeal);
      case 'metal_rusted': return metalRusted(size, rng, noise);
      case 'metal_brushed': return metalBrushed(size, rng, noise);
      case 'steel_grate': return steelGrate(size, rng, noise);
      case 'wood_plank': return wood(size, rng, noise, 'plank');
      case 'wood_crate': return wood(size, rng, noise, 'crate');
      case 'glass_dirty': return glassDirty(size, rng, noise);
      case 'glass_broken': return glassBroken(size, rng, noise);
      case 'sand_ground': return sandGround(size, rng, noise);
      case 'gravel': return gravel(size, rng, noise);
      case 'asphalt': return asphalt(size, rng, noise);
      case 'tarp_fabric': return tarpFabric(size, rng, noise);
      case 'sandbag': return sandbag(size, rng, noise);
      case 'rubber': return rubber(size, rng, noise);
      case 'gun_metal': return gunMetal(size, rng, noise);
      case 'gun_polymer': return gunPolymer(size, rng, noise);
      case 'gun_wood': return gunWood(size, rng, noise);
      case 'foliage': return foliage(size, rng, noise);
      case 'emissive_warn': return emissiveWarn(size, rng, noise);
      case 'decal_bullet_concrete': return bulletConcrete(size, rng, noise);
      case 'decal_bullet_metal': return bulletMetal(size, rng, noise);
      case 'decal_blood': return bloodDecal(size, rng, noise);
      default: return null;
    }
  }

  // ---------------------------------------------------------------- materials
  _makeMaterial(name, baked, opts) {
    const { normalScale, envI, extra } = opts;
    // roughness/metalness are left at 1.0 so the packed ORM map is the sole
    // authority — a constant multiplier here would flatten the map's range.
    const common = {
      name,
      map: baked.map,
      normalMap: baked.normalMap,
      roughnessMap: baked.orm,
      metalnessMap: baked.orm,
      aoMap: baked.orm,
      normalScale: new THREE.Vector2(normalScale, normalScale),
      roughness: 1.0,
      metalness: 1.0,
      envMapIntensity: envI,
      aoMapIntensity: 1.0,
      dithering: true,
    };

    let mat;

    if (name === 'glass_dirty') {
      // Transmissive float glass. The dirt mask lives in the albedo alpha, so it
      // drives opacity, and the roughness map drives how blurred the
      // transmission looks — filthy glass should not be a clean window.
      mat = new THREE.MeshPhysicalMaterial({
        ...common,
        transparent: true,
        depthWrite: false,
        side: THREE.DoubleSide,
        transmission: 0.88,
        ior: 1.5,
        thickness: 0.014,
        attenuationColor: new THREE.Color(0.78, 0.90, 0.82), // iron-green in the glass
        attenuationDistance: 0.25,
        specularIntensity: 1.0,
        clearcoat: 0.35,
        clearcoatRoughness: 0.10,
      });
    } else if (name === 'glass_broken') {
      mat = new THREE.MeshPhysicalMaterial({
        ...common,
        transparent: true,
        depthWrite: false,
        side: THREE.DoubleSide,
        alphaTest: 0.04,          // the shards that fell out are real holes
        transmission: 0.72,
        ior: 1.5,
        thickness: 0.012,
        attenuationColor: new THREE.Color(0.80, 0.92, 0.84),
        attenuationDistance: 0.30,
        clearcoat: 0.30,
        clearcoatRoughness: 0.15,
      });
    } else if (name === 'steel_grate') {
      mat = new THREE.MeshStandardMaterial({
        ...common,
        alphaTest: 0.5,
        side: THREE.DoubleSide,
        shadowSide: THREE.DoubleSide,
      });
    } else if (name === 'foliage') {
      // Alpha-cut leaf cards. The emissive map is a deliberate, documented fake
      // for back-scatter: leaves lit from behind must not read as black cutouts.
      mat = new THREE.MeshStandardMaterial({
        ...common,
        alphaTest: 0.5,
        side: THREE.DoubleSide,
        shadowSide: THREE.DoubleSide,
        emissiveMap: baked.emissiveMap || null,
        emissive: new THREE.Color(0x54661f),
        emissiveIntensity: 0.16,
      });
    } else if (name === 'emissive_warn') {
      mat = new THREE.MeshStandardMaterial({
        ...common,
        emissiveMap: baked.emissiveMap || null,
        emissive: new THREE.Color(0xffc419),
        emissiveIntensity: 1.35,
      });
    } else if (name.startsWith('decal_')) {
      // Premultiplied-alpha projected decals. depthWrite off so they never fight
      // each other, and polygonOffset so they can never z-fight the host wall.
      mat = new THREE.MeshStandardMaterial({
        ...common,
        transparent: true,
        premultipliedAlpha: true,
        depthWrite: false,
        depthTest: true,
        polygonOffset: true,
        polygonOffsetFactor: -4,
        polygonOffsetUnits: -8,
        side: THREE.FrontSide,
        aoMapIntensity: 0.55,
      });
      if (name === 'decal_blood') mat.envMapIntensity = 0.7; // wet blood needs a hot spec
    } else if (name === 'gun_metal' || name === 'metal_brushed') {
      // A thin clearcoat is the cheapest convincing stand-in for the oiled sheen
      // and quasi-anisotropic response these two need.
      mat = new THREE.MeshPhysicalMaterial({
        ...common,
        clearcoat: name === 'gun_metal' ? 0.28 : 0.16,
        clearcoatRoughness: 0.30,
      });
    } else if (name === 'gun_polymer') {
      mat = new THREE.MeshPhysicalMaterial({ ...common, clearcoat: 0.22, clearcoatRoughness: 0.42 });
    } else if (name === 'gun_wood') {
      mat = new THREE.MeshPhysicalMaterial({ ...common, clearcoat: 0.40, clearcoatRoughness: 0.24 });
    } else if (name === 'tarp_fabric' || name === 'sandbag') {
      mat = new THREE.MeshStandardMaterial({ ...common, side: THREE.DoubleSide, shadowSide: THREE.DoubleSide });
    } else {
      mat = new THREE.MeshStandardMaterial(common);
    }

    const bo = BREAKUP[name];
    if (bo && this._detailNormal) this._applyBreakup(mat, name, bo, extra);
    return mat;
  }

  /**
   * TILING BREAKUP.
   *
   * A perfectly periodic texture on a 40 m wall is the loudest "not AAA" tell
   * there is: the eye locks onto the lattice long before it notices the texel
   * detail. Four cheap techniques stack here, all driven from ONE injected
   * world-position varying, all inside `onBeforeCompile` so no new textures and
   * no extra geometry are needed:
   *
   *  1. WORLD-DRIVEN DOMAIN WARP. The sample coordinate is offset by a very
   *     low-frequency (~7 m) noise vector, amplitude up to ~1 texture tile. The
   *     lattice is destroyed because the phase of the tiling now drifts across
   *     the surface, while the gradient of the warp (~0.1 tile/m against a base
   *     0.4 tile/m) is far too small to read as distortion. Because the warp is
   *     a function of WORLD position, two merged elements that carry identical
   *     UVs — every plank of a plank wall, every precast panel — sample
   *     different regions of the texture. That is the per-instance variation the
   *     level author wanted and could not get through merged geometry.
   *  2. TWO-TAP STOCHASTIC BLEND. A second tap (rotated 90° for isotropic
   *     surfaces, offset by a whole plank width for anisotropic timber so the
   *     board grooves stay aligned) is blended in under a noise mask. The mask
   *     is deliberately allowed to be high frequency (~1.2 m): it is a blend
   *     weight, not a coordinate, so it costs nothing in sharpness and makes
   *     adjacent boards/panels read as different pieces of material.
   *  3. MACRO VARIATION. Albedo is multiplied by a two-octave, tens-of-metres
   *     noise. Broad patches read lighter / darker / dirtier, which is what
   *     shipped games rely on most, and it is nearly free.
   *  4. DETAIL NORMAL at a non-harmonic repeat, so the fine grain never beats in
   *     sync with the albedo tiling.
   *
   * Every patch is guarded on its include token being present; if THREE's chunk
   * names ever move, the material simply renders un-broken-up rather than black.
   */
  _applyBreakup(mat, name, bo, extra) {
    const detail = this._detailNormal;
    const detailRepeat = (extra && extra.detail) || 0;
    const key = 'blackout-bo-' + name;
    mat.onBeforeCompile = (shader) => {
      try {
        const F = shader.fragmentShader;
        if (F.indexOf('void main() {') < 0) return;

        shader.uniforms.uBOWarp = { value: bo.warp };
        shader.uniforms.uBOWarpAxis = { value: new THREE.Vector2(bo.warpAxis ? bo.warpAxis[0] : 1, bo.warpAxis ? bo.warpAxis[1] : 1) };
        shader.uniforms.uBOTap = { value: bo.tap };
        shader.uniforms.uBOTapOff = { value: new THREE.Vector2(bo.tapOff[0], bo.tapOff[1]) };
        shader.uniforms.uBORot = { value: bo.rot ? 1 : 0 };
        shader.uniforms.uBOMacro = { value: bo.macro };
        shader.uniforms.uBOMacroTint = { value: bo.tint === undefined ? 0.35 : bo.tint };
        shader.uniforms.uDetailMap = { value: detail };
        shader.uniforms.uDetailRepeat = { value: detailRepeat };
        shader.uniforms.uDetailStrength = { value: detailRepeat ? 0.55 : 0.0 };

        // ---- vertex: one extra varying with the world position.
        const V = shader.vertexShader;
        const VTOK = '#include <project_vertex>';
        if (V.indexOf(VTOK) >= 0) {
          shader.vertexShader = V
            .replace('void main() {', 'varying vec3 vBOWorld;\nvoid main() {')
            .replace(VTOK, [
              'vec4 boWP4 = vec4( transformed, 1.0 );',
              '#ifdef USE_INSTANCING',
              '  boWP4 = instanceMatrix * boWP4;',
              '#endif',
              'vBOWorld = ( modelMatrix * boWP4 ).xyz;',
              VTOK,
            ].join('\n'));
        } else {
          return; // no safe place to author the varying — leave the material alone
        }

        let f = F.replace('void main() {', [BO_FRAG_PARS, 'void main() {', BO_FRAG_SETUP].join('\n'));

        // ---- albedo: warped two-tap + macro variation.
        const MAPTOK = '#include <map_fragment>';
        if (f.indexOf(MAPTOK) >= 0) {
          f = f.replace(MAPTOK, [
            '#ifdef USE_MAP',
            '  vec4 boA = texture2D( map, vMapUv + boWarp );',
            '  vec4 boB = texture2D( map, boTap( vMapUv ) );',
            '  vec4 sampledDiffuseColor = mix( boA, boB, boMask );',
            '  sampledDiffuseColor.rgb *= boMacroRGB;',
            '  diffuseColor *= sampledDiffuseColor;',
            '#endif',
          ].join('\n'));
        }

        // ---- roughness / metalness: same warp so the wear stays registered
        //      with the albedo it belongs to.
        const ROUGHTOK = '#include <roughnessmap_fragment>';
        if (f.indexOf(ROUGHTOK) >= 0) {
          f = f.replace(ROUGHTOK, [
            'float roughnessFactor = roughness;',
            '#ifdef USE_ROUGHNESSMAP',
            '  vec4 texelRoughness = mix( texture2D( roughnessMap, vRoughnessMapUv + boWarp ),',
            '                             texture2D( roughnessMap, boTap( vRoughnessMapUv ) ), boMask );',
            '  roughnessFactor *= texelRoughness.g;',
            '#endif',
          ].join('\n'));
        }
        const METALTOK = '#include <metalnessmap_fragment>';
        if (f.indexOf(METALTOK) >= 0) {
          f = f.replace(METALTOK, [
            'float metalnessFactor = metalness;',
            '#ifdef USE_METALNESSMAP',
            '  vec4 texelMetalness = texture2D( metalnessMap, vMetalnessMapUv + boWarp );',
            '  metalnessFactor *= texelMetalness.b;',
            '#endif',
          ].join('\n'));
        }

        // ---- normal: warped two-tap, then the non-harmonic detail normal.
        const NTOK = '#include <normal_fragment_maps>';
        if (f.indexOf(NTOK) >= 0) {
          f = f.replace(NTOK, [
            '#if defined( USE_NORMALMAP_TANGENTSPACE )',
            '  vec3 mapN = mix( texture2D( normalMap, vNormalMapUv + boWarp ).xyz,',
            '                   texture2D( normalMap, boTap( vNormalMapUv ) ).xyz, boMask ) * 2.0 - 1.0;',
            '  mapN.xy *= normalScale;',
            '  if ( uDetailStrength > 0.0 ) {',
            '    vec3 bdN = texture2D( uDetailMap, vNormalMapUv * uDetailRepeat ).xyz * 2.0 - 1.0;',
            '    mapN.xy += bdN.xy * uDetailStrength;',
            '  }',
            '  normal = normalize( tbn * mapN );',
            '#else',
            NTOK,
            '#endif',
          ].join('\n'));
        }

        shader.fragmentShader = f;
      } catch (e) {
        console.warn('[MaterialLibrary] breakup patch skipped for ' + name + ':', e && e.message);
      }
    };
    // Distinct program cache key so patched and unpatched variants never share.
    mat.customProgramCacheKey = () => key;
    this._detailUsers.push(mat);
  }

  /** A pure fine-grain normal map, shared by every detail user. */
  _buildDetailNormal() {
    const size = 256;
    const { noise } = this._streamFor('__detail__');
    const h = newBuf(size);
    fill(h, size, (u, v) => {
      const a = noise.fbm01(u, v, 64, 3, 0.55);
      const b = noise.ridged(u, v, 128, 2, 0.5);
      const pit = clamp01((noise.fbm01(u * 1.3, v * 1.3, 96, 2, 0.6) - 0.66) * 5);
      return a * 0.6 + b * 0.4 - pit * 0.5;
    });
    blur(h, size, 1, 1);
    const data = normalFromHeight(h, size, 1.1);
    const tex = new THREE.DataTexture(data, size, size, THREE.RGBAFormat, THREE.UnsignedByteType);
    tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
    tex.generateMipmaps = true;
    tex.minFilter = THREE.LinearMipmapLinearFilter;
    tex.magFilter = THREE.LinearFilter;
    tex.anisotropy = this.aniso;
    tex.colorSpace = THREE.NoColorSpace;
    tex.needsUpdate = true;
    this._detailNormal = tex;
    this.textures.add(tex);
  }

  // --------------------------------------------------------------- sky / IBL
  /**
   * Procedural desert sky as an equirectangular DataTexture: a hot dusty horizon
   * band, a desaturated zenith, a broad sun bloom, and a warm ochre ground
   * bounce below the horizon. This doubles as the IBL source, which is why the
   * scene picks up a coherent warm ambient rather than default Three blue-grey.
   */
  _buildSky() {
    const W = 256, H = 128;
    // eslint-disable-next-line no-unused-vars
    const data = new Uint8Array(W * H * 4);
    const sunAz = 2.35, sunEl = 0.62;   // afternoon, low-ish, off to one side
    const sx = Math.cos(sunEl) * Math.cos(sunAz);
    const sy = Math.sin(sunEl);
    const sz = Math.cos(sunEl) * Math.sin(sunAz);

    const zenith = [0.34, 0.45, 0.62];
    const horizon = [0.76, 0.71, 0.60];
    const haze = [0.86, 0.78, 0.62];
    const ground = [0.42, 0.35, 0.25];

    for (let y = 0; y < H; y++) {
      const theta = (y + 0.5) / H * Math.PI;   // 0 at the top
      const cy = Math.cos(theta);              // +1 up
      const sinT = Math.sin(theta);
      for (let x = 0; x < W; x++) {
        const phi = (x + 0.5) / W * Math.PI * 2;
        const dx = sinT * Math.cos(phi), dz = sinT * Math.sin(phi);
        let r, g, b;
        if (cy >= 0) {
          const t = Math.pow(cy, 0.55);
          r = lerp(horizon[0], zenith[0], t);
          g = lerp(horizon[1], zenith[1], t);
          b = lerp(horizon[2], zenith[2], t);
          const hz = Math.pow(1 - cy, 4.5);    // dust hugging the horizon
          r = lerp(r, haze[0], hz * 0.85);
          g = lerp(g, haze[1], hz * 0.85);
          b = lerp(b, haze[2], hz * 0.85);
        } else {
          const t = Math.pow(-cy, 0.6);
          r = lerp(horizon[0] * 0.85, ground[0], t);
          g = lerp(horizon[1] * 0.85, ground[1], t);
          b = lerp(horizon[2] * 0.85, ground[2], t);
        }
        const d = dx * sx + cy * sy + dz * sz;
        const bloom = Math.pow(clamp01(d), 90) * 4.0 + Math.pow(clamp01(d), 8) * 0.55;
        r = clamp01(r + bloom * 1.00);
        g = clamp01(g + bloom * 0.92);
        b = clamp01(b + bloom * 0.74);
        const i = (y * W + x) * 4;
        data[i] = r * 255; data[i + 1] = g * 255; data[i + 2] = b * 255; data[i + 3] = 255;
      }
    }
    const tex = new THREE.DataTexture(data, W, H, THREE.RGBAFormat, THREE.UnsignedByteType);
    tex.mapping = THREE.EquirectangularReflectionMapping;
    tex.wrapS = THREE.RepeatWrapping;
    tex.wrapT = THREE.ClampToEdgeWrapping;
    tex.minFilter = THREE.LinearFilter;
    tex.magFilter = THREE.LinearFilter;
    tex.generateMipmaps = false;
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.needsUpdate = true;
    this.textures.add(tex);
    this.skyTexture = tex;

    const skyMat = new THREE.MeshBasicMaterial({
      name: 'sky', map: tex, side: THREE.BackSide,
      depthWrite: false, fog: false, toneMapped: true,
    });
    this.materials.add(skyMat);

    // The contract calls this a "material/mesh factory", so expose a callable
    // that returns a ready sky mesh, with .material / .texture / .mesh hung off
    // it — any reasonable call shape on the renderer's side works.
    const makeMesh = (radius = 380) => {
      const geo = new THREE.SphereGeometry(radius, 32, 20);
      const m = new THREE.Mesh(geo, skyMat);
      m.name = 'skybox';
      m.frustumCulled = false;
      m.renderOrder = -1000;
      m.matrixAutoUpdate = false;
      m.updateMatrix();
      return m;
    };
    this.sky = Object.assign(makeMesh, {
      material: skyMat, texture: tex, mesh: makeMesh, equirect: tex,
    });
  }

  /**
   * PMREM environment. Prefers whatever the render pipeline has already
   * published (`ctx.renderer.envMap`) — read lazily here, per the brief — and
   * otherwise prefilters our own procedural sky. Tolerates the total absence of
   * a GL context (headless build check) by leaving `env` null.
   */
  async _buildEnv() {
    const supplied = this.ctx && this.ctx.renderer && this.ctx.renderer.envMap;
    if (supplied && supplied.isTexture) { this.env = supplied; return; }
    const gl = this._gl();
    if (!gl || !this.skyTexture || typeof THREE.PMREMGenerator !== 'function') { this.env = null; return; }
    let pmrem = null;
    try {
      pmrem = new THREE.PMREMGenerator(gl);
      const rt = pmrem.fromEquirectangular(this.skyTexture);
      this.env = rt.texture;
      this._envRT = rt;
    } catch (e) {
      this.env = null;
      this._fail('pmrem', e);
    } finally {
      if (pmrem) { try { pmrem.dispose(); } catch (e) { /* ignore */ } }
    }
    if (this.env) {
      for (const m of this.materials) if ('envMap' in m && !m.envMap) m.envMap = this.env;
    }
  }

  // ---------------------------------------------------------------- fallback
  _installFallback(name, row) {
    const tag = row ? row[3] : 'concrete';
    const tint = FALLBACK_TINT[name] != null ? FALLBACK_TINT[name] : 0x808080;
    const isDecal = name.startsWith('decal_');
    const metallic = name === 'metal_painted' || name === 'metal_rusted'
      || name === 'metal_brushed' || name === 'steel_grate' || name === 'gun_metal';
    const mat = new THREE.MeshStandardMaterial({
      name: name + '_fallback',
      // ColorManagement is on, so an authored sRGB hex must be converted.
      color: new THREE.Color(tint).convertSRGBToLinear(),
      roughness: 0.82,
      metalness: metallic ? 0.85 : 0.0,
      envMapIntensity: 0.6,
      transparent: isDecal,
      opacity: isDecal ? 0.85 : 1,
      depthWrite: !isDecal,
      polygonOffset: isDecal,
      polygonOffsetFactor: isDecal ? -4 : 0,
      polygonOffsetUnits: isDecal ? -8 : 0,
    });
    if (row && row[2]) this._tileSize.set(name, row[2]);
    this._register(name, mat, tag);
  }

  _register(name, mat, tag) {
    if (this.env && 'envMap' in mat && !mat.envMap) mat.envMap = this.env;
    this.cache.set(name, mat);
    this.materials.add(mat);
    this._surfaceTag.set(mat, tag);
    return mat;
  }

  // --------------------------------------------------------------------- API
  /**
   * Cached, shared material. NEVER returns undefined: an unknown name warns once
   * and gets the closest real surface, or a neutral stand-in.
   * Do not mutate a returned material — use clone().
   */
  get(name) {
    const hit = this.cache.get(name);
    if (hit) return hit;
    if (!this._warned.has(name)) {
      this._warned.add(name);
      console.warn('[MaterialLibrary] unknown material "' + name + '" — using fallback. Valid: '
        + SURFACES.map((r) => r[0]).join(', '));
    }
    const alias = this._guessAlias(name);
    if (alias && this.cache.has(alias)) {
      const m = this.cache.get(alias);
      this.cache.set(name, m);
      return m;
    }
    const mat = new THREE.MeshStandardMaterial({
      name: name + '_unknown',
      color: new THREE.Color(0x8a857a).convertSRGBToLinear(),
      roughness: 0.85, metalness: 0.0, envMapIntensity: 0.5,
    });
    return this._register(name, mat, 'concrete');
  }

  _guessAlias(name) {
    const n = String(name || '').toLowerCase();
    const table = [
      ['concrete', 'concrete_wall'], ['plaster', 'plaster_wall'], ['brick', 'brick'],
      ['rust', 'metal_rusted'], ['grate', 'steel_grate'], ['brush', 'metal_brushed'],
      ['metal', 'metal_painted'], ['steel', 'metal_painted'],
      ['crate', 'wood_crate'], ['plank', 'wood_plank'], ['wood', 'wood_plank'],
      ['glass', 'glass_dirty'], ['window', 'glass_dirty'],
      ['sand', 'sand_ground'], ['gravel', 'gravel'], ['dirt', 'gravel'],
      ['asphalt', 'asphalt'], ['road', 'asphalt'], ['tarp', 'tarp_fabric'],
      ['bag', 'sandbag'], ['rubber', 'rubber'], ['tyre', 'rubber'], ['tire', 'rubber'],
      ['leaf', 'foliage'], ['foliage', 'foliage'], ['bush', 'foliage'],
      ['blood', 'decal_blood'], ['warn', 'emissive_warn'], ['hazard', 'emissive_warn'],
      ['emissive', 'emissive_warn'], ['gun', 'gun_metal'],
      ['floor', 'concrete_floor'], ['ground', 'sand_ground'], ['wall', 'concrete_wall'],
    ];
    for (const [k, v] of table) if (n.includes(k)) return v;
    return null;
  }

  /** A private copy, for when a caller genuinely needs per-instance tweaks. */
  clone(name) {
    const src = this.get(name);
    const m = src.clone();
    m.name = src.name + '_clone';
    // clone() intentionally SHARES textures — never duplicate megabytes of
    // pixels — but re-stamp the program cache key so a patched material's clone
    // does not collide with the unpatched variant.
    //
    // THREE's Material.copy() copies a fixed list of fields and `onBeforeCompile`
    // is NOT on it, so a clone silently loses every shader patch while KEEPING
    // the patched program cache key — the level's cloned materials therefore got
    // whichever program happened to be compiled first. Carry the hook across
    // explicitly. Without this line the tiling breakup and the detail normal
    // never reach a single piece of level geometry.
    if (src.customProgramCacheKey) m.customProgramCacheKey = src.customProgramCacheKey;
    if (Object.prototype.hasOwnProperty.call(src, 'onBeforeCompile')) {
      m.onBeforeCompile = src.onBeforeCompile;
    }
    this.materials.add(m);
    this._surfaceTag.set(m, this._surfaceTag.get(src) || 'concrete');
    return m;
  }

  /**
   * Surface tag for a material: 'concrete'|'metal'|'wood'|'glass'|'dirt'|'sand'|
   * 'flesh'|'water'. Drives impact VFX and footstep audio, so it must be right —
   * it is stored at registration from the surface table and clones inherit it.
   * Accepts a Material, a Mesh, a material array, or a material name.
   */
  surfaceOf(material) {
    if (!material) return 'concrete';
    if (typeof material === 'string') {
      const row = SURFACES.find((r) => r[0] === material);
      if (row) return row[3];
      const m = this.cache.get(material);
      if (m) return this._surfaceTag.get(m) || 'concrete';
      const alias = this._guessAlias(material);
      if (alias) {
        const r = SURFACES.find((x) => x[0] === alias);
        if (r) return r[3];
      }
      return 'concrete';
    }
    if (Array.isArray(material)) return this.surfaceOf(material[0]);
    if (material.isMesh && material.material) return this.surfaceOf(material.material);
    const tag = this._surfaceTag.get(material);
    if (tag) return tag;
    // Unregistered material (cloned outside this library): recover from its name,
    // then from its metalness as a last resort.
    if (material.name) {
      const base = String(material.name).replace(/_(clone|fallback|unknown)$/, '');
      const row = SURFACES.find((r) => r[0] === base);
      if (row) return row[3];
      const alias = this._guessAlias(base);
      if (alias) {
        const r = SURFACES.find((x) => x[0] === alias);
        if (r) return r[3];
      }
    }
    if (material.metalness > 0.5) return 'metal';
    return 'concrete';
  }

  /** Physical size in metres that one tile of this material represents. */
  tileSize(name) {
    const v = this._tileSize.get(name);
    return v == null ? 1 : v;
  }

  /** Every material name this library provides. */
  names() { return SURFACES.map((r) => r[0]); }

  dispose() {
    this._disposed = true;
    this._upgrading = false;
    for (const t of this.textures) { try { t.dispose(); } catch (e) { /* ignore */ } }
    for (const m of this.materials) { try { m.dispose(); } catch (e) { /* ignore */ } }
    if (this._envRT) { try { this._envRT.dispose(); } catch (e) { /* ignore */ } }
    this.textures.clear();
    this.materials.clear();
    this.cache.clear();
    this._surfaceTag = new Map();
    this._tileSize.clear();
    this._detailUsers.length = 0;
    this._detailNormal = null;
    this.env = null;
    this.sky = null;
    this.skyTexture = null;
    this.ready = false;
  }
}

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------
function now() {
  return (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
}
function yieldToLoop() {
  return new Promise((r) => setTimeout(r, 0));
}
/**
 * Yield until the browser is idle, so the background upgrade pass never steals
 * time from a frame that is trying to render. Falls back to a short timeout
 * where requestIdleCallback is unavailable (Safari, and Node in the test rig).
 */
function idle() {
  return new Promise((r) => {
    if (typeof requestIdleCallback === 'function') requestIdleCallback(() => r(), { timeout: 250 });
    else setTimeout(r, 16);
  });
}

/**
 * Sobel strength per surface, tuned by eye rather than globally: a 12 mm mortar
 * joint and a 0.2 mm machining groove want wildly different height-to-normal
 * gain, and a single global value guarantees half the library looks wrong.
 */
function normalStrengthFor(name) {
  switch (name) {
    case 'brick': return 5.5;
    case 'plaster_wall': return 3.4;
    case 'concrete_wall': return 2.6;
    case 'concrete_rough': return 3.2;
    case 'concrete_floor': return 2.2;
    case 'gravel': return 6.5;
    case 'sand_ground': return 3.0;
    case 'asphalt': return 2.4;
    case 'steel_grate': return 5.0;
    case 'metal_rusted': return 3.6;
    case 'metal_painted': return 2.6;
    case 'metal_brushed': return 1.6;
    case 'wood_plank': return 3.0;
    case 'wood_crate': return 2.6;
    case 'tarp_fabric': return 3.4;
    case 'sandbag': return 4.2;
    case 'rubber': return 3.6;
    case 'gun_metal': return 2.2;
    case 'gun_polymer': return 2.6;
    case 'gun_wood': return 2.2;
    case 'glass_dirty': return 1.4;
    case 'glass_broken': return 4.0;
    case 'foliage': return 2.2;
    case 'emissive_warn': return 2.6;
    case 'decal_bullet_concrete': return 5.5;
    case 'decal_bullet_metal': return 5.0;
    case 'decal_blood': return 2.6;
    default: return 2.6;
  }
}
function aoStrengthFor(name) {
  switch (name) {
    case 'gravel': return 1.5;
    case 'brick': return 1.3;
    case 'steel_grate': return 1.3;
    case 'sandbag': return 1.25;
    case 'metal_rusted': return 1.15;
    case 'glass_dirty': return 0.9;
    case 'glass_broken': return 0.60;
    case 'gun_metal': case 'gun_polymer': case 'gun_wood': return 0.85;
    default: return 1.0;
  }
}

// src/vfx/DecalManager.js — batched, normal-mapped projected decals.
//
// GOALS
// -----
//  1. ONE DRAW CALL PER DECAL TYPE. 400 decals as 400 meshes is 400 draw calls
//     and a dead frame budget; here every type is a single `InstancedMesh` whose
//     instance matrices are rewritten in place.
//  2. THEY MUST NOT LOOK LIKE STICKERS. Every decal material carries the
//     MaterialLibrary's normal map (or one synthesised here), so a bullet hole
//     catches the low sun on its spall rim and self-shades its crater. That is
//     the entire difference between "bullet hole" and "sprite of a bullet hole".
//  3. NO POP. A capped ring buffer with oldest-first recycling, where the slot
//     about to be reused starts fading out several spawns in advance, so a decal
//     never blinks out of existence in view.
//
// The per-instance fade and tint are injected into `MeshStandardMaterial` via
// `onBeforeCompile`, which keeps full PBR lighting (normal map, roughness map,
// AO, IBL) while adding two instanced attributes. The library's decal materials
// are premultiplied-alpha, so scaling rgb AND a by the same factor is a correct
// fade — no darkening artefact.

import * as THREE from 'three';
import { buildVFXDecalTextures } from './effects/decalTextures.js';

/* ------------------------------------------------------------------ scratch -- */
const _v = new THREE.Vector3();
const _n = new THREE.Vector3();
const _t = new THREE.Vector3();
const _b = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _m = new THREE.Matrix4();
const _scale = new THREE.Vector3(1, 1, 1);
const _zero = new THREE.Vector3(0, 0, 0);
const _up = new THREE.Vector3(0, 1, 0);
const _side = new THREE.Vector3(1, 0, 0);
const _basis = new THREE.Matrix4();

const DEAD = 0;
const FADEIN = 1;
const ALIVE = 2;
const FADEOUT = 3;

/**
 * Type table. `lib` names come from MaterialLibrary (already normal-mapped);
 * `gen` names are synthesised in decalTextures.js.
 *
 * `retire` is the lookahead: how many spawns before a slot is reused it starts
 * fading. Higher = smoother recycling, lower = more decals visible at once.
 */
const TYPES = [
  { name: 'bullet_concrete', lib: 'decal_bullet_concrete', cap: 110, size: [0.085, 0.15], tint: [1.0, 1.0, 1.0], order: 1, retire: 10 },
  { name: 'bullet_plaster', lib: 'decal_bullet_concrete', cap: 46, size: [0.10, 0.19], tint: [1.12, 1.10, 1.04], order: 1, retire: 6 },
  { name: 'bullet_metal', lib: 'decal_bullet_metal', cap: 70, size: [0.055, 0.11], tint: [1.0, 1.0, 1.0], order: 1, retire: 8 },
  { name: 'bullet_wood', lib: 'decal_bullet_concrete', cap: 48, size: [0.075, 0.14], tint: [0.78, 0.60, 0.40], order: 1, retire: 6 },
  { name: 'bullet_sand', lib: 'decal_bullet_concrete', cap: 40, size: [0.13, 0.22], tint: [0.95, 0.82, 0.62], order: 1, retire: 6 },
  { name: 'crack', gen: 'crack', cap: 34, size: [0.22, 0.42], tint: [1.0, 1.0, 1.0], order: 2, retire: 5 },
  { name: 'scorch', gen: 'scorch', cap: 22, size: [1.6, 3.4], tint: [1.0, 1.0, 1.0], order: 3, retire: 4 },
  { name: 'ripple', gen: 'ripple', cap: 24, size: [0.35, 0.9], tint: [1.0, 1.0, 1.0], order: 4, retire: 4, life: 1.6 },
  { name: 'blood_spatter', lib: 'decal_blood', cap: 56, size: [0.35, 0.8], tint: [1.0, 0.95, 0.95], order: 5, retire: 7 },
  { name: 'blood_pool', lib: 'decal_blood', cap: 40, size: [0.10, 0.30], tint: [0.85, 0.78, 0.80], order: 5, retire: 6 },
];

/* --------------------------------------------------------------- one bucket -- */

class DecalBucket {
  constructor(cfg, material, scene) {
    this.cfg = cfg;
    this.cap = cfg.cap;
    this.life = cfg.life ?? Infinity;

    const geo = new THREE.PlaneGeometry(1, 1);
    this.fade = new Float32Array(this.cap);
    this.tint = new Float32Array(this.cap * 3);
    this.aFade = new THREE.InstancedBufferAttribute(this.fade, 1);
    this.aTint = new THREE.InstancedBufferAttribute(this.tint, 3);
    this.aFade.setUsage(THREE.DynamicDrawUsage);
    this.aTint.setUsage(THREE.DynamicDrawUsage);
    geo.setAttribute('aFade', this.aFade);
    geo.setAttribute('aTint', this.aTint);

    this.mesh = new THREE.InstancedMesh(geo, material, this.cap);
    this.mesh.name = 'decals.' + cfg.name;
    this.mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.mesh.frustumCulled = false;
    this.mesh.castShadow = false;
    this.mesh.receiveShadow = false;
    this.mesh.renderOrder = 4 + (cfg.order || 1);
    this.mesh.count = 0;
    // Zero every instance so unused slots are degenerate rather than a unit quad
    // sitting at the world origin.
    for (let i = 0; i < this.cap; i++) {
      _m.identity().scale(_zero);
      this.mesh.setMatrixAt(i, _m);
    }
    this.mesh.instanceMatrix.needsUpdate = true;
    scene.add(this.mesh);

    this.state = new Uint8Array(this.cap);
    this.timer = new Float32Array(this.cap);
    this.age = new Float32Array(this.cap);
    this.head = 0;
    this.used = 0; // high-water mark -> mesh.count
    this._dirtyFade = true;
  }

  /** Claim a slot, retire one further ahead so recycling is never a pop. */
  claim() {
    const i = this.head;
    this.head = this.head + 1 === this.cap ? 0 : this.head + 1;
    if (i + 1 > this.used) {
      this.used = i + 1;
      this.mesh.count = this.used;
    }
    const r = (i + (this.cfg.retire || 6)) % this.cap;
    if (this.state[r] === ALIVE || this.state[r] === FADEIN) {
      this.state[r] = FADEOUT;
      this.timer[r] = 0;
    }
    this.state[i] = FADEIN;
    this.timer[i] = 0;
    this.age[i] = 0;
    this.fade[i] = 0;
    this._dirtyFade = true;
    return i;
  }

  setTint(i, r, g, b) {
    const i3 = i * 3;
    this.tint[i3] = r;
    this.tint[i3 + 1] = g;
    this.tint[i3 + 2] = b;
    this.aTint.needsUpdate = true;
  }

  update(dt) {
    const FI = 12; // fade-in rate (1/s)
    const FO = 2.2; // fade-out rate
    let dirty = false;
    for (let i = 0; i < this.used; i++) {
      const s = this.state[i];
      if (s === DEAD) continue;
      this.age[i] += dt;
      if (s === FADEIN) {
        this.timer[i] += dt * FI;
        if (this.timer[i] >= 1) {
          this.timer[i] = 1;
          this.state[i] = ALIVE;
        }
        this.fade[i] = this.timer[i];
        dirty = true;
      } else if (s === FADEOUT) {
        this.timer[i] += dt * FO;
        const f = 1 - this.timer[i];
        if (f <= 0) {
          this.state[i] = DEAD;
          this.fade[i] = 0;
          _m.identity().scale(_zero);
          this.mesh.setMatrixAt(i, _m);
          this.mesh.instanceMatrix.needsUpdate = true;
        } else {
          this.fade[i] = f * f;
        }
        dirty = true;
      } else if (this.life !== Infinity && this.age[i] > this.life) {
        this.state[i] = FADEOUT;
        this.timer[i] = 0;
        dirty = true;
      }
    }
    if (dirty || this._dirtyFade) {
      this.aFade.needsUpdate = true;
      this._dirtyFade = false;
    }
  }

  clear() {
    for (let i = 0; i < this.cap; i++) {
      this.state[i] = DEAD;
      this.fade[i] = 0;
      _m.identity().scale(_zero);
      this.mesh.setMatrixAt(i, _m);
    }
    this.head = 0;
    this.used = 0;
    this.mesh.count = 0;
    this.mesh.instanceMatrix.needsUpdate = true;
    this.aFade.needsUpdate = true;
  }

  dispose(scene) {
    scene.remove(this.mesh);
    this.mesh.geometry.dispose();
    this.mesh.dispose();
  }
}

/* -------------------------------------------------------------- the manager -- */

export class DecalManager {
  constructor(ctx, scene) {
    this.ctx = ctx;
    this.scene = scene;
    this.buckets = new Map();
    this.enabled = true;
    this._gen = null;
    this._ownedMaterials = [];
    this._ownedTextures = [];
    this.stats = { spawned: 0, live: 0, drawCalls: 0 };
  }

  init() {
    this._gen = buildVFXDecalTextures(0xd3ca1 ^ (this.ctx?.seed | 0), 256);
    for (const key in this._gen) {
      const set = this._gen[key];
      for (const k2 in set) this._ownedTextures.push(set[k2]);
    }

    for (let i = 0; i < TYPES.length; i++) {
      const cfg = TYPES[i];
      const mat = this._material(cfg);
      if (!mat) continue;
      this.buckets.set(cfg.name, new DecalBucket(cfg, mat, this.scene));
    }
    this.stats.drawCalls = this.buckets.size;
  }

  /**
   * Build the material for a type. Library decals are cloned (never mutated —
   * the contract forbids it) and then patched; generated ones are built here
   * with the same premultiplied-alpha / polygonOffset setup.
   */
  _material(cfg) {
    let mat = null;
    if (cfg.lib && this.ctx?.materials?.clone) {
      try {
        mat = this.ctx.materials.clone(cfg.lib);
      } catch (e) {
        mat = null;
      }
    }
    if (!mat && cfg.gen && this._gen && this._gen[cfg.gen]) {
      const set = this._gen[cfg.gen];
      mat = new THREE.MeshStandardMaterial({
        map: set.map,
        normalMap: set.normalMap,
        roughnessMap: set.roughnessMap,
        roughness: 1,
        metalness: cfg.gen === 'ripple' ? 0.05 : 0.0,
        transparent: true,
        premultipliedAlpha: true,
        depthWrite: false,
        depthTest: true,
        polygonOffset: true,
        polygonOffsetFactor: -6,
        polygonOffsetUnits: -12,
        side: THREE.FrontSide,
        normalScale: new THREE.Vector2(cfg.gen === 'ripple' ? 1.6 : 1.0, cfg.gen === 'ripple' ? 1.6 : 1.0),
        envMapIntensity: cfg.gen === 'ripple' ? 1.6 : 0.55,
      });
      this._ownedMaterials.push(mat);
    }
    if (!mat) {
      // Absolute last resort so a stub MaterialLibrary cannot black-screen us.
      mat = new THREE.MeshBasicMaterial({
        color: 0x2b2723,
        transparent: true,
        opacity: 0.75,
        depthWrite: false,
        polygonOffset: true,
        polygonOffsetFactor: -6,
        polygonOffsetUnits: -12,
      });
      this._ownedMaterials.push(mat);
    }
    mat.name = 'decal.' + cfg.name;
    this._patch(mat);
    return mat;
  }

  /** Inject per-instance fade + tint into a stock material's shader. */
  _patch(mat) {
    mat.onBeforeCompile = (shader) => {
      shader.vertexShader = shader.vertexShader
        .replace(
          '#include <common>',
          '#include <common>\nattribute float aFade;\nattribute vec3 aTint;\nvarying float vDecalFade;\nvarying vec3 vDecalTint;'
        )
        .replace(
          '#include <begin_vertex>',
          '#include <begin_vertex>\nvDecalFade = aFade;\nvDecalTint = aTint;'
        );
      shader.fragmentShader = shader.fragmentShader
        .replace(
          '#include <common>',
          '#include <common>\nvarying float vDecalFade;\nvarying vec3 vDecalTint;'
        )
        .replace(
          '#include <map_fragment>',
          '#include <map_fragment>\n' +
            // Premultiplied source: scaling rgb and a by the same factor is the
            // correct fade. Tint only touches rgb.
            'diffuseColor.rgb *= vDecalTint;\ndiffuseColor *= vDecalFade;\nif (diffuseColor.a < 0.002) discard;'
        );
    };
    // Constant key on purpose: every patched decal material injects the SAME
    // shader code, so they should all share one compiled program. A per-type key
    // would compile ten identical programs (the maps differ, the shader does not).
    mat.customProgramCacheKey = () => 'vfxDecalFadeTint';
    mat.needsUpdate = true;
  }

  /**
   * Place a decal.
   * @param {THREE.Vector3} point   surface point
   * @param {THREE.Vector3} normal  surface normal (outward)
   * @param {string} type           key from TYPES
   * @param {number} [scale=1]      multiplier on the type's random size range
   * @param {THREE.Vector3|null} [align] optional world direction the decal's
   *        local +Y should point along (blood runs, directional spatter)
   */
  place(point, normal, type, scale = 1, align = null) {
    if (!this.enabled) return -1;
    const bucket = this.buckets.get(type);
    if (!bucket || !point || !normal) return -1;
    const rng = this.ctx?.rng;
    const i = bucket.claim();

    _n.copy(normal);
    if (_n.lengthSq() < 1e-8) _n.set(0, 1, 0);
    _n.normalize();

    // Orthonormal basis on the surface. Prefer the caller's alignment direction,
    // otherwise a random roll — identical rolls on every hole read as a repeated
    // stamp within about three shots.
    if (align && align.lengthSq() > 1e-8) {
      _b.copy(align).addScaledVector(_n, -align.dot(_n));
      if (_b.lengthSq() < 1e-6) _b.copy(Math.abs(_n.y) > 0.9 ? _side : _up);
      _b.normalize();
      _t.crossVectors(_b, _n).normalize();
    } else {
      _t.copy(Math.abs(_n.y) > 0.9 ? _side : _up).cross(_n);
      if (_t.lengthSq() < 1e-6) _t.set(1, 0, 0);
      _t.normalize();
      _b.crossVectors(_n, _t).normalize();
      const roll = rng ? rng() * Math.PI * 2 : 0;
      const cs = Math.cos(roll);
      const sn = Math.sin(roll);
      _v.copy(_t).multiplyScalar(cs).addScaledVector(_b, sn);
      _b.copy(_t).multiplyScalar(-sn).addScaledVector(_b, cs);
      _t.copy(_v);
    }

    _basis.makeBasis(_t, _b, _n);
    _q.setFromRotationMatrix(_basis);

    const s0 = bucket.cfg.size[0];
    const s1 = bucket.cfg.size[1];
    const sz = (s0 + (rng ? rng() : 0.5) * (s1 - s0)) * scale;
    // Slight non-uniform stretch: real impacts are never circular.
    const ar = 1 + (rng ? (rng() - 0.5) * 0.28 : 0);
    _scale.set(sz * ar, sz / ar, 1);

    // Lift off the surface. polygonOffset handles depth fighting; this handles
    // the geometric case of a decal on a slightly curved or coplanar surface.
    _v.copy(point).addScaledVector(_n, 0.006 + (rng ? rng() * 0.004 : 0.002));

    _m.compose(_v, _q, _scale);
    bucket.mesh.setMatrixAt(i, _m);
    bucket.mesh.instanceMatrix.needsUpdate = true;

    const tn = bucket.cfg.tint;
    // ±8% value jitter per instance so a wall of holes is not a wall of clones.
    const j = rng ? 0.92 + rng() * 0.16 : 1;
    bucket.setTint(i, tn[0] * j, tn[1] * j, tn[2] * j);
    this.stats.spawned++;
    return i;
  }

  /** Tint an already-placed decal (blood darkening as it dries, etc.). */
  tint(type, index, r, g, b) {
    const bucket = this.buckets.get(type);
    if (!bucket || index < 0) return;
    bucket.setTint(index, r, g, b);
  }

  /** Map a canonical surface name to its bullet-hole decal type. */
  static bulletTypeFor(surface) {
    switch (surface) {
      case 'metal':
      case 'steel':
        return 'bullet_metal';
      case 'wood':
        return 'bullet_wood';
      case 'plaster':
        return 'bullet_plaster';
      case 'sand':
      case 'sandbag':
      case 'dirt':
      case 'gravel':
        return 'bullet_sand';
      case 'glass':
        return 'crack';
      case 'flesh':
        return 'blood_pool';
      case 'water':
      case 'foliage':
      case 'fabric':
        return null;
      default:
        return 'bullet_concrete';
    }
  }

  update(dt) {
    let live = 0;
    for (const b of this.buckets.values()) {
      b.update(dt);
      live += b.used;
    }
    this.stats.live = live;
  }

  setQuality(q) {
    // Decals are cheap (one draw call per type) so they survive on low; only the
    // fade lookahead tightens, keeping fewer on screen.
    this.enabled = true;
    const mul = q === 'low' ? 0.45 : q === 'medium' ? 0.7 : 1;
    for (const b of this.buckets.values()) {
      const base = TYPES.find((t) => t.name === b.cfg.name);
      b.cfg.retire = Math.max(2, Math.round((base?.retire || 6) * mul));
    }
  }

  clear() {
    for (const b of this.buckets.values()) b.clear();
  }

  dispose() {
    for (const b of this.buckets.values()) b.dispose(this.scene);
    this.buckets.clear();
    for (const m of this._ownedMaterials) m.dispose();
    for (const t of this._ownedTextures) t.dispose();
    this._ownedMaterials.length = 0;
    this._ownedTextures.length = 0;
  }
}

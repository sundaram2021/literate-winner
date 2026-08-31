import * as THREE from 'three';
import { clamp, lerp } from '../core/mathx.js';

/**
 * World light rig + atmosphere.
 *
 * Design notes that matter for the look:
 *
 * - ONE directional sun, but its shadow frustum is *not* fitted to the whole level.
 *   It is a tight ortho box that follows the view and is snapped to shadow-map texels.
 *   A 55 m box at 2048 gives ~2.7 cm texels; a 250 m box at 2048 gives 12 cm texels
 *   and that is exactly why web shadows look like blocky garbage.
 * - Texel snapping is what stops the shadow edges from crawling while you walk.
 * - HemisphereLight carries the TWO-TONE BOUNCE FILL, and it is not a token light.
 *   Golden-hour shadow is filled from two directions at once: cool light from the
 *   open sky above, warm light bounced off hot sand below. Reproducing that split
 *   is most of what makes shadowed environment art read as expensive, and a
 *   HemisphereLight is the correct primitive for it because its contribution is
 *   still a function of the surface normal — so form survives. A flat
 *   AmbientLight would deliver the same photons and destroy every shading cue,
 *   which is why there deliberately is not one in this rig.
 *   The sky PMREM via `scene.environment` supplies the specular/IBL half of the
 *   indirect budget (see `RenderPipeline.scene.environmentIntensity`); the hemi
 *   supplies the directional diffuse half and covers materials whose
 *   `envMapIntensity` is low.
 * - FogExp2 colour is driven from Sky.horizonColor so distance haze and the sky
 *   agree at the horizon line.
 *
 * Two-cascade was attempted and cut — see `SHADOW_NOTES` below.
 */

// Two stacked DirectionalLights pointing the same way double the diffuse
// contribution in three's forward renderer (each light is evaluated
// independently and multiplied by its own shadow term), so a real second cascade
// needs either a custom shader chunk or intensity 0 on one light — and an
// intensity-0 light contributes no shadow either. Rather than ship a broken
// cascade we ship one tight, view-following, texel-snapped cascade plus a
// shadowless fill for wrap light. Visually this beats a 2-cascade rig with a
// visible seam and double-lit surfaces.
export const SHADOW_NOTES = 'single view-following texel-snapped cascade';

const QUALITY = {
  low: { map: 1024, range: 34, blur: 1 },
  medium: { map: 2048, range: 44, blur: 2 },
  high: { map: 2048, range: 55, blur: 3 },
  ultra: { map: 4096, range: 70, blur: 4 },
};

const _v = new THREE.Vector3();
const _focus = new THREE.Vector3();
const _lightPos = new THREE.Vector3();
const _up = new THREE.Vector3(0, 1, 0);
const _right = new THREE.Vector3();
const _fwd = new THREE.Vector3();
const _box = new THREE.Box3();
const _KEY_WARM = new THREE.Color(1, 0.86, 0.7);

/**
 * Sky-bounce colour for the hemisphere fill: the cool slate-blue of open sky
 * away from the sun wedge. Distinctly cool, but not a cartoon blue — saturating
 * this is how shadows end up looking like they are lit by a swimming pool.
 */
const _HEMI_SKY_COOL = new THREE.Color(0.40, 0.53, 0.76);

/**
 * Ground-bounce colour, sampled from the level's own sand palette: the
 * `sand_ground` surface in MaterialLibrary sits at 0xbfa678, and this is that
 * hue carried down to bounce brightness. Warm, from below, and it is what stops
 * the cool sky fill from turning every shadow blue.
 */
const _HEMI_GROUND_SAND = new THREE.Color().setHex(0xa8874f, THREE.SRGBColorSpace);

export class Lighting {
  constructor(ctx, scene, opts = {}) {
    this.ctx = ctx;
    this.scene = scene;
    this.quality = opts.quality || 'high';

    // direction FROM scene TO sun
    this.sunDir = (opts.sunDir ? opts.sunDir.clone() : new THREE.Vector3(-0.47, 0.13, 0.87)).normalize();

    this.sunTarget = new THREE.Object3D();
    this.sunTarget.name = 'SunTarget';
    scene.add(this.sunTarget);

    this.sun = new THREE.DirectionalLight(0xffd3a1, 3.35);
    this.sun.name = 'Sun';
    this.sun.castShadow = true;
    this.sun.target = this.sunTarget;
    this.sun.shadow.bias = -0.00035;
    this.sun.shadow.normalBias = 0.022;
    this.sun.shadow.radius = 3;
    this.sun.shadow.camera.near = 0.5;
    scene.add(this.sun);

    // Shadowless bounce/wrap from roughly the opposite side. Cool, weak.
    // This is what keeps shadow interiors readable without flattening them.
    // 0.60 -> 0.68: this is the cool half of the split-tone doing its job
    // *physically* rather than as a post tint, so shadowed planes facing away
    // from the sun get a readable blue-grey rather than a warm ambient mud. Only
    // a small nudge — with the cool aerial fog and the hemisphere sky bounce both
    // pulling the same way, 0.74 was one cool term too many.
    this.fill = new THREE.DirectionalLight(0x9fc0e8, 0.68);
    this.fill.name = 'SkyFill';
    this.fill.castShadow = false;
    scene.add(this.fill);

    // Two-tone sky/ground bounce — cool from above, warm sand from below.
    this.hemi = new THREE.HemisphereLight(0x000000, 0x000000, 1.30);
    this.hemi.color.copy(_HEMI_SKY_COOL);
    this.hemi.groundColor.copy(_HEMI_GROUND_SAND);
    this.hemi.name = 'HemiBounce';
    scene.add(this.hemi);

    // Cool dust default; overwritten by applySky() with Sky.aerialColor.
    this.fog = new THREE.FogExp2(0x84909e, 0.0085);
    scene.fog = this.fog;

    this.shadowRange = QUALITY[this.quality].range;
    this.shadowDistance = 120;
    this._levelRadius = 90;
    this._levelCenter = new THREE.Vector3(0, 0, 0);
    this._followView = true;

    this.setQuality(this.quality);
    this._applySunDir();
  }

  /** Adopt the sky's palette so fog, key and fill all agree with the backdrop. */
  applySky(sky) {
    if (!sky) return;
    // FOG TAKES `aerialColor`, NOT `horizonColor`.
    //
    // Fog touches more pixels than any other term in this renderer — at the fitted
    // density it is ~35% of every surface at 40 m and ~75% at 70 m. Feeding it the
    // sky's warm golden horizon made it a hue amplifier: sand albedo, warm key and
    // warm haze all stacked onto the same narrow ochre band, which is why teal
    // doors, the faded-blue truck and the stagnant water never registered as
    // coloured objects. `Sky.aerialColor` is a cool desaturated dust instead, so
    // distance now shifts cooler and lower-chroma the way real atmosphere does —
    // which simultaneously restores the complementary accent AND the
    // foreground / midground / background separation. The sky dome is `fog: false`
    // so the warm backdrop is untouched; only the geometry cools with depth.
    this.fog.color.copy(sky.aerialColor);
    this.sun.color.copy(sky.sunLightColor);

    // Hemisphere sky colour: start from the cool open-sky bounce and pull it only
    // slightly toward the actual horizon haze so it still agrees with the
    // backdrop. The old blend went the other way (horizon -> 35% toward cool),
    // and because this sky's horizon is a warm golden haze the result was a WARM
    // "sky" bounce — which cancelled the ground bounce instead of opposing it and
    // left shadows with no colour separation at all.
    // ...and it must not be pulled toward the warm horizon either, for the same
    // reason. Blending toward the cool aerial dust keeps the sky half of the
    // bounce genuinely cool while still agreeing with the atmosphere.
    this.hemi.color.copy(_HEMI_SKY_COOL).lerp(sky.aerialColor, 0.14);
    this.hemi.groundColor.copy(_HEMI_GROUND_SAND);
    this.setSunDir(_v.copy(sky.sunDir).multiplyScalar(-1));
  }

  /** `dir` points FROM the sun TO the scene, matching LevelData.sunDir. */
  setSunDir(dir) {
    if (!dir) return;
    this.sunDir.copy(dir).multiplyScalar(-1).normalize();
    if (this.sunDir.y < 0.05) {
      this.sunDir.y = 0.05;
      this.sunDir.normalize();
    }
    this._applySunDir();
  }

  _applySunDir() {
    // Fill comes from the anti-sun hemisphere but lifted, so it reads as sky bounce.
    _v.copy(this.sunDir).multiplyScalar(-1);
    _v.y = Math.abs(_v.y) * 0.35 + 0.55;
    _v.normalize();
    this.fill.position.copy(_v).multiplyScalar(60);
    this.fill.target = this.sunTarget;
  }

  setQuality(q) {
    const cfg = QUALITY[q] || QUALITY.high;
    this.quality = q;
    const s = this.sun.shadow;
    if (s.mapSize.x !== cfg.map) {
      s.mapSize.set(cfg.map, cfg.map);
      if (s.map) {
        s.map.dispose();
        s.map = null;
      }
    }
    s.radius = cfg.blur;
    this.shadowRange = Math.min(cfg.range, Math.max(12, this._levelRadius * 1.15));
    this._resizeShadowFrustum();
  }

  _resizeShadowFrustum() {
    const r = this.shadowRange;
    const cam = this.sun.shadow.camera;
    cam.left = -r;
    cam.right = r;
    cam.top = r;
    cam.bottom = -r;
    cam.near = 0.5;
    cam.far = this.shadowDistance * 2 + r * 2;
    cam.updateProjectionMatrix();
  }

  /**
   * Fit to the level. If the play area is small we cover it entirely and stop
   * following the view (stable shadows, zero crawl). If it is large we keep the
   * tight frustum and follow the view instead.
   */
  fitToBounds(bounds) {
    if (!bounds || bounds.isEmpty?.()) return;
    _box.copy(bounds);
    _box.getCenter(this._levelCenter);
    _box.getSize(_v);
    const radius = Math.max(_v.x, _v.z) * 0.5 + 4;
    this._levelRadius = radius;
    const cfg = QUALITY[this.quality] || QUALITY.high;

    if (radius <= cfg.range) {
      this.shadowRange = radius;
      this._followView = false;
    } else {
      this.shadowRange = cfg.range;
      this._followView = true;
    }
    this.shadowDistance = clamp(_v.y * 1.6 + radius * 0.8, 40, 420);
    this._resizeShadowFrustum();
    this.update(this._levelCenter);
  }

  /** Fog density derived from the level's extent so haze always reads. */
  fitFog(bounds, densityScale = 1) {
    if (!bounds || bounds.isEmpty?.()) return;
    _box.copy(bounds);
    _box.getSize(_v);
    const diag = Math.max(30, Math.hypot(_v.x, _v.z));
    // ~92% opacity at the far corner: exp(-(d*diag)^2) ~= 0.08 -> d*diag ~= 1.59
    this.fog.density = clamp((1.59 / diag) * densityScale, 0.0035, 0.045);
  }

  /**
   * Move + snap the shadow frustum. Called once per frame from the pipeline.
   * `viewPos` is the camera position; we bias the focus forward so more of the
   * frustum is spent on what the player can actually see.
   */
  update(viewPos, viewForward) {
    if (this._followView && viewPos) {
      _focus.copy(viewPos);
      if (viewForward) {
        _v.copy(viewForward);
        _v.y = 0;
        if (_v.lengthSq() > 1e-6) {
          _v.normalize().multiplyScalar(this.shadowRange * 0.42);
          _focus.add(_v);
        }
      }
    } else {
      _focus.copy(this._levelCenter);
    }

    // --- texel snapping -----------------------------------------------------
    // Build the light's basis, project the focus into it, quantise to the
    // world-space size of one shadow texel, project back.
    _fwd.copy(this.sunDir).negate().normalize(); // light looks along -sunDir
    if (Math.abs(_fwd.y) > 0.999) _fwd.z += 0.01;
    _fwd.normalize();
    _right.crossVectors(_up, _fwd).normalize();
    const texel = (this.shadowRange * 2) / this.sun.shadow.mapSize.x;
    const lx = _focus.dot(_right);
    const ly = _focus.dot(_up);
    const lz = _focus.dot(_fwd);
    const sx = Math.round(lx / texel) * texel;
    const sy = Math.round(ly / texel) * texel;
    _focus
      .copy(_right)
      .multiplyScalar(sx)
      .addScaledVector(_up, sy)
      .addScaledVector(_fwd, lz);

    this.sunTarget.position.copy(_focus);
    this.sunTarget.updateMatrixWorld();

    _lightPos.copy(_focus).addScaledVector(this.sunDir, this.shadowDistance);
    this.sun.position.copy(_lightPos);
    this.sun.updateMatrixWorld();
    this.sun.shadow.camera.updateMatrixWorld();
  }

  /** Time-of-day-ish knob, mostly used by the director for scripted beats. */
  setExposureTint(warmth) {
    const w = clamp(warmth, 0, 1);
    this.sun.color.setRGB(1.0, lerp(0.95, 0.72, w), lerp(0.9, 0.46, w));
  }

  dispose() {
    if (this.sun.shadow.map) {
      this.sun.shadow.map.dispose();
      this.sun.shadow.map = null;
    }
    this.scene.remove(this.sun, this.fill, this.hemi, this.sunTarget);
    this.sun.dispose?.();
    this.fill.dispose?.();
    this.hemi.dispose?.();
    if (this.scene.fog === this.fog) this.scene.fog = null;
  }
}

/**
 * Compact 3-light rig for the first-person viewmodel scene. The viewmodel scene
 * gets no world lights, so without this the gun is a black cutout.
 *
 * All directions are in VIEW space (the viewmodel camera sits at identity), and
 * the key direction is blended toward the world sun so the weapon feels lit by
 * the same sun as the level.
 */
export class ViewmodelRig {
  constructor(scene, opts = {}) {
    this.scene = scene;

    this.key = new THREE.DirectionalLight(0xffd9ae, 3.1);
    this.key.name = 'VM_Key';
    this.keyBase = new THREE.Vector3(-0.55, 0.72, 0.42).normalize();
    this.key.position.copy(this.keyBase).multiplyScalar(4);
    this.key.castShadow = opts.shadows !== false;
    this.key.shadow.mapSize.set(1024, 1024);
    this.key.shadow.bias = -0.0009;
    this.key.shadow.normalBias = 0.004;
    this.key.shadow.radius = 2;
    const sc = this.key.shadow.camera;
    sc.left = -0.7;
    sc.right = 0.7;
    sc.top = 0.7;
    sc.bottom = -0.7;
    sc.near = 0.01;
    sc.far = 8;
    sc.updateProjectionMatrix();
    scene.add(this.key);

    this.fill = new THREE.DirectionalLight(0x93b7dd, 0.62);
    this.fill.name = 'VM_Fill';
    this.fillBase = new THREE.Vector3(0.82, -0.18, 0.52).normalize();
    this.fill.position.copy(this.fillBase).multiplyScalar(4);
    scene.add(this.fill);

    // Rim from beyond the weapon back toward the camera — separates the
    // silhouette from the world behind it. This single light is most of what
    // makes a viewmodel read as "expensive".
    this.rim = new THREE.DirectionalLight(0xffe8cc, 1.9);
    this.rim.name = 'VM_Rim';
    this.rimBase = new THREE.Vector3(0.22, 0.46, -0.86).normalize();
    this.rim.position.copy(this.rimBase).multiplyScalar(4);
    scene.add(this.rim);

    // Same two-tone bounce as the world rig, so the weapon sits in the same
    // indirect light as the level instead of reading as a separately-lit prop.
    this.ambient = new THREE.HemisphereLight(0x000000, 0x000000, 0.75);
    this.ambient.color.copy(_HEMI_SKY_COOL);
    this.ambient.groundColor.copy(_HEMI_GROUND_SAND);
    this.ambient.name = 'VM_Ambient';
    scene.add(this.ambient);

    this._scratch = new THREE.Vector3();
  }

  setShadows(on) {
    this.key.castShadow = on;
    if (!on && this.key.shadow.map) {
      this.key.shadow.map.dispose();
      this.key.shadow.map = null;
    }
  }

  /**
   * `sunDirView` = world sun direction (scene -> sun) rotated into view space.
   * Blend factor is deliberately partial: full tracking makes the gun go black
   * when you turn away from the sun, which looks broken rather than realistic.
   */
  followWorldSun(sunDirView, sunColor, blend = 0.55) {
    const v = this._scratch;
    v.copy(this.keyBase).lerp(sunDirView, blend);
    if (v.lengthSq() < 1e-6) v.copy(this.keyBase);
    v.normalize();
    // never let the key drop behind the gun entirely
    if (v.z < 0.05) {
      v.z = 0.05;
      v.normalize();
    }
    this.key.position.copy(v).multiplyScalar(4);
    if (sunColor) this.key.color.copy(sunColor).lerp(_KEY_WARM, 0.35);

    // rim opposes the key horizontally
    v.copy(this.rimBase);
    v.x = -Math.sign(this.key.position.x || 1) * Math.abs(this.rimBase.x);
    this.rim.position.copy(v.normalize()).multiplyScalar(4);
  }

  dispose() {
    this.scene.remove(this.key, this.fill, this.rim, this.ambient);
    if (this.key.shadow.map) {
      this.key.shadow.map.dispose();
      this.key.shadow.map = null;
    }
    this.key.dispose?.();
    this.fill.dispose?.();
    this.rim.dispose?.();
    this.ambient.dispose?.();
  }
}

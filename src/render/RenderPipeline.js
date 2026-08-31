import * as THREE from 'three';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { SMAAPass } from 'three/addons/postprocessing/SMAAPass.js';

import { Sky } from './Sky.js';
import { Lighting, ViewmodelRig } from './Lighting.js';
import { WorldPass } from './passes/WorldPass.js';
import { SSAOPass } from './passes/SSAOPass.js';
import { GodRaysPass } from './passes/GodRaysPass.js';
import { DepthOfFieldPass } from './passes/DepthOfFieldPass.js';
import { ViewmodelPass } from './passes/ViewmodelPass.js';
import { FilmPass } from './passes/FilmPass.js';
import { TemporalAAPass } from './passes/TemporalAAPass.js';
import { FinalOutputPass } from './passes/FinalOutputPass.js';

import { clamp, clamp01, damp, noise1 } from '../core/mathx.js';

/* ------------------------------------------------------------------ scratch --
 * Nothing in render() is allowed to allocate. Everything transient lives here.
 */
const _v3a = new THREE.Vector3();
const _v3b = new THREE.Vector3();
const _camFwd = new THREE.Vector3();
const _sunView = new THREE.Vector3();
const _euler = new THREE.Euler();
const _quat = new THREE.Quaternion();
const _quatShake = new THREE.Quaternion();
const _m4 = new THREE.Matrix4();

/** 8-entry Halton(2,3) sequence, centred on 0 — sub-pixel jitter for 'ultra'. */
const JITTER = (() => {
  const halton = (i, b) => {
    let f = 1;
    let r = 0;
    let n = i;
    while (n > 0) {
      f /= b;
      r += f * (n % b);
      n = Math.floor(n / b);
    }
    return r;
  };
  const out = [];
  for (let i = 1; i <= 8; i++) out.push([halton(i, 2) - 0.5, halton(i, 3) - 0.5]);
  return out;
})();

const QUALITY_PRESETS = {
  low: {
    scale: 0.62,
    ao: false,
    aoDownscale: 2,
    aoSamples: 8,
    godrays: false,
    godraySamples: 8,
    godrayDownscale: 4,
    dof: false,
    smaa: true,
    taa: false,
    bloomRes: 0.5,
    vmShadows: false,
    shadowsEnabled: true,
    grain: 0.024,
    sharpen: 0.26,
  },
  medium: {
    scale: 0.85,
    ao: true,
    aoDownscale: 2,
    aoSamples: 8,
    godrays: true,
    godraySamples: 8,
    godrayDownscale: 4,
    dof: false,
    smaa: true,
    taa: false,
    bloomRes: 0.5,
    vmShadows: false,
    shadowsEnabled: true,
    grain: 0.028,
    sharpen: 0.3,
  },
  high: {
    scale: 1.0,
    ao: true,
    aoDownscale: 2,
    aoSamples: 14,
    godrays: true,
    godraySamples: 12,
    godrayDownscale: 4,
    dof: true,
    smaa: true,
    taa: false,
    bloomRes: 0.5,
    vmShadows: true,
    shadowsEnabled: true,
    grain: 0.03,
    sharpen: 0.34,
  },
  ultra: {
    scale: 1.0,
    ao: true,
    aoDownscale: 1,
    aoSamples: 22,
    godrays: true,
    godraySamples: 16,
    godrayDownscale: 2,
    dof: true,
    smaa: true,
    taa: true,
    bloomRes: 0.75,
    vmShadows: true,
    shadowsEnabled: true,
    grain: 0.03,
    sharpen: 0.32,
  },
};

const MAX_SHAKES = 10;

export class RenderPipeline {
  constructor(ctx, canvas) {
    this.ctx = ctx;
    this.canvas = canvas;

    // ----------------------------------------------------------- renderer ---
    this.renderer = new THREE.WebGLRenderer({
      canvas,
      antialias: false, // we do our own AA (SMAA + optional temporal jitter)
      alpha: false,
      stencil: false,
      depth: true,
      powerPreference: 'high-performance',
      preserveDrawingBuffer: false,
      logarithmicDepthBuffer: false,
      failIfMajorPerformanceCaveat: false,
    });
    // Left on deliberately: a silently failed shader compile is a black frame
    // with no explanation, and the cost is one info-log read per program at boot.
    this.renderer.debug.checkShaderErrors = true;
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;

    // EXACTLY ONE TONE MAP IN THE CHAIN, AND FilmPass OWNS IT.
    //
    // `renderer.toneMapping` is applied by the *material* shaders as they write
    // into the HDR scene buffer. Leaving it on ACES while FilmPass also applies
    // an ACES fit tone mapped every surface twice: the image arrived at the grade
    // already range-compressed and desaturated, and the film S-curve then clipped
    // the compressed midtones to black. Only the sky escaped it, because the sky
    // dome material sets `toneMapped: false` — which is exactly why the sky read
    // correctly while every shadowed surface in the game was a silhouette.
    //
    // Grading in display-referred space after a single ACES fit is the original
    // author's design and it is sound, so the renderer stops tone mapping and the
    // scene buffer stays scene-referred linear HDR all the way to FilmPass.
    this.renderer.toneMapping = THREE.NoToneMapping;

    // Exposure is a scene-referred multiplier applied inside FilmPass, immediately
    // before the ACES fit — NOT a second transform. `renderer.toneMappingExposure`
    // is pinned to 1 because with NoToneMapping it feeds nothing; keeping it at 1
    // means any future direct-to-screen path is a plain linear write.
    this.exposure = 1.28;
    this.renderer.toneMappingExposure = 1.0;
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    this.renderer.shadowMap.autoUpdate = true;
    this.renderer.autoClear = true;
    this.renderer.setClearColor(0x000000, 1);

    // ------------------------------------------------------------- scenes ---
    this.scene = new THREE.Scene();
    this.scene.name = 'World';

    // The viewmodel scene is authored in VIEW space: its camera sits at the
    // origin with identity rotation, so weapon transforms are camera-relative
    // and the weapon can never be clipped by world geometry.
    this.viewmodelScene = new THREE.Scene();
    this.viewmodelScene.name = 'Viewmodel';

    this.camera = new THREE.PerspectiveCamera(60, 1, 0.06, 1100);
    this.camera.name = 'ViewCamera';
    this.camera.rotation.order = 'YXZ';
    this.baseFov = 60;

    this.viewmodelCamera = new THREE.PerspectiveCamera(56, 1, 0.002, 6);
    this.viewmodelCamera.name = 'ViewmodelCamera';
    this.viewmodelCamera.rotation.order = 'YXZ';
    this.viewmodelBaseFov = 56;

    // --------------------------------------------------------------- sky ----
    this.sky = new Sky(ctx, { radius: 900, azimuth: 118, elevation: 7.5 });
    this.scene.add(this.sky.mesh);
    this._fitSkyToFar();
    this.envMap = this.sky.buildEnvironment(this.renderer);
    this.scene.environment = this.envMap;
    // Indirect light budget. `MaterialLibrary` authors per-surface
    // `envMapIntensity` in the 0.40-0.60 range for the diffuse architectural
    // surfaces (concrete, plaster, brick, sand, asphalt), and the final IBL
    // contribution is that value multiplied by this one. At 0.85 the effective
    // figure was ~0.34-0.51, which is not enough indirect light to give a
    // shadowed wall any tonal separation at all. 1.45 lands the effective range
    // at ~0.58-0.87 — a real sky-bounce term — without touching the material
    // library, and metals/glass (1.15-1.60) still read as the hottest reflectors.
    this.scene.environmentIntensity = 1.45;
    this.viewmodelScene.environment = this.envMap;
    this.viewmodelScene.environmentIntensity = 1.15;

    // ------------------------------------------------------------ lights ----
    this.lighting = new Lighting(ctx, this.scene, {
      quality: ctx?.quality || 'high',
      sunDir: _v3a.copy(this.sky.sunDir).multiplyScalar(-1),
    });
    this.lighting.applySky(this.sky);
    this.viewmodelRig = new ViewmodelRig(this.viewmodelScene, { shadows: true });
    // Safety net: if anything ever fails to cover a pixel it reads as distance
    // haze, not as a black hole punched through the frame.
    this.renderer.setClearColor(this.lighting.fog.color, 1);

    // ---------------------------------------------------------- targets -----
    this._pixelRatioBase = Math.min(
      typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1,
      2
    );
    this.quality = 'high';
    this.preset = QUALITY_PRESETS.high;
    this._cssW = 1;
    this._cssH = 1;
    this._bufW = 1;
    this._bufH = 1;

    const pr0 = this._measure();
    this.renderer.setPixelRatio(pr0);
    this.renderer.setSize(this._cssW, this._cssH, false);

    this.sceneRT = null;
    this.depthTexture = null;
    this._buildSceneTarget(this._bufW, this._bufH);

    const rt1 = new THREE.WebGLRenderTarget(this._bufW, this._bufH, {
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      type: THREE.HalfFloatType,
      format: THREE.RGBAFormat,
      depthBuffer: true,
      stencilBuffer: false,
    });
    rt1.texture.name = 'Composer.rt1';
    this.composer = new EffectComposer(this.renderer, rt1);
    this.composer.setPixelRatio(1); // we hand the composer raw device pixels
    this.composer.setSize(this._bufW, this._bufH);

    // ------------------------------------------------------------ passes -----
    this.worldPass = new WorldPass(this.scene, this.camera, this.sceneRT);
    // kept under the contract-facing name too
    this.renderPassWorld = this.worldPass;

    this.ssaoPass = new SSAOPass(this.camera, this.depthTexture, this._bufW, this._bufH, {
      downscale: 2,
      samples: 14,
      radius: 0.62,
      intensity: 1.05,
      strength: 0.92,
      power: 1.15,
    });

    this.godRaysPass = new GodRaysPass(this.camera, this.depthTexture, this._bufW, this._bufH, {
      downscale: 4,
      samples: 12,
      // Same linear-HDR unit problem as bloom. The mask only seeds from sky
      // pixels, but at threshold 0.55 that meant essentially the WHOLE sky
      // hemisphere seeded shafts, and the composite added a broad neutral wash
      // over the top of the frame on top of the bloom. 1.35 restricts seeding to
      // the sun's own halo, which is the only place shafts should originate.
      intensity: 0.26,
      threshold: 1.35,
    });
    this.godRaysPass.setSunDir(this.sky.sunDir);
    this.godRaysPass.setTint(this.sky.sunLightColor);

    this.dofPass = new DepthOfFieldPass(this.camera, this.depthTexture, this._bufW, this._bufH, {
      downscale: 2,
      taps: 7,
      focusDistance: 9.5,
      focusRange: 26,
      maxCoc: 5,
    });

    this.viewmodelPass = new ViewmodelPass(this.viewmodelScene, this.viewmodelCamera);

    // ------------------------------------------------------------- bloom -----
    // THE THRESHOLD IS IN SCENE-REFERRED LINEAR HDR, NOT DISPLAY VALUES. This pass
    // sits before FilmPass, so it sees the raw scene buffer, and that is what made
    // the old 0.9 / 0.35 pair catastrophic once the tone-map bug was fixed:
    //
    //   sunlit plaster / sand diffuse radiance  ~0.6 - 1.1 linear
    //   near-sun sky (pre-Sky.js fix)           ~1.4 - 4.3 linear
    //   sun disc                                 21 x sun colour
    //   muzzle flash core                        11 - 20 (MuzzleFlash.js coreHdr)
    //   scripted emissives                       2.0 - 3.2
    //
    // At threshold 0.9 the entire sunlit half of the level and the whole near-sun
    // sky were above the knee. UnrealBloom's 5-level mip chain then smeared that
    // — plus the 21x disc — across a large fraction of the frame at strength 0.35,
    // and THAT was the undifferentiated white mass in the upper third of the
    // market-street shot. It was not the tone curve; it was bloom blooming
    // ordinary sunlit plaster.
    //
    // 1.9 sits above every diffuse surface in the level and below every genuine
    // emitter, so bloom is now confined to the sun disc, muzzle flashes, the
    // scripted lamps and the optic LED. Strength and radius come down as well
    // because the sources that remain are 10-20x the knee, not 1.1x it.
    this.bloomPass = new UnrealBloomPass(
      new THREE.Vector2(
        Math.max(1, Math.floor(this._bufW * 0.5)),
        Math.max(1, Math.floor(this._bufH * 0.5))
      ),
      0.24, // strength
      0.40, // radius
      1.90  // threshold, LINEAR HDR
    );

    this.filmPass = new FilmPass(this._bufW, this._bufH, {
      exposure: this.exposure,
      saturation: 1.0,
      contrast: 1.15,
      chromatic: 0.0006,
      distortion: 0.03,
      vignette: 0.42,
      sharpen: 0.34,
      grain: 0.03,
    });

    this.taaPass = new TemporalAAPass(this._bufW, this._bufH);
    this.taaPass.enabled = false;

    this.smaaPass = new SMAAPass(this._bufW, this._bufH);
    this.outputPass = new FinalOutputPass();

    this.composer.addPass(this.worldPass);
    this.composer.addPass(this.ssaoPass);
    this.composer.addPass(this.godRaysPass);
    this.composer.addPass(this.dofPass);
    this.composer.addPass(this.viewmodelPass);
    this.composer.addPass(this.bloomPass);
    this.composer.addPass(this.filmPass);
    this.composer.addPass(this.taaPass);
    this.composer.addPass(this.smaaPass);
    this.composer.addPass(this.outputPass);

    // ------------------------------------------------------------- motion ----
    this._shakes = [];
    for (let i = 0; i < MAX_SHAKES; i++) {
      this._shakes.push({ active: false, intensity: 0, duration: 1, t: 0 });
    }
    this._shakeAmp = 0;
    this._shakeTime = 0;
    this._breathPhase = 0.7;

    this._radialBlur = 0;
    this._radialDecay = 6;
    this._damageVignette = 0;
    this._damageTarget = 0;
    this._hitFlash = 0;
    this._lowHealth = 0;
    this._adsBlend = 0;

    // Saved camera transform, restored after every frame so shake can never
    // accumulate into, or fight with, the player controller's state.
    this._savedPos = new THREE.Vector3();
    this._savedQuat = new THREE.Quaternion();
    this._savedVmPos = new THREE.Vector3();
    this._savedVmQuat = new THREE.Quaternion();

    this._jitterIndex = 0;
    this._jittered = false;
    this._lastCamPos = new THREE.Vector3(Infinity, Infinity, Infinity);
    this._lastCamQuat = new THREE.Quaternion();

    this._clock = new THREE.Clock();
    this._time = 0;
    this._frame = 0;
    this.level = null;

    // ------------------------------------------------------------ resize -----
    this._onWindowResize = () => this.resize();
    if (typeof window !== 'undefined') window.addEventListener('resize', this._onWindowResize);
    this._resizeObserver = null;
    if (typeof ResizeObserver !== 'undefined') {
      this._resizeObserver = new ResizeObserver(() => this.resize());
      // Observe the element that actually determines the canvas box. A plain
      // window 'resize' listener misses CSS-driven layout changes entirely.
      this._resizeObserver.observe(canvas.parentElement || canvas);
    }

    this.setQuality(ctx?.quality || 'high');
    this._bindEvents();
  }

  /**
   * Keep the dome comfortably inside the far plane. `onLevelReady` pulls the far
   * plane in hard for depth precision, and an unscaled 900 m dome would end up
   * entirely clipped — i.e. no sky at all.
   */
  _fitSkyToFar() {
    const want = this.camera.far * 0.8;
    this.sky.mesh.scale.setScalar(Math.max(0.02, want / this.sky.radius));
  }

  /* ==================================================================== size */

  _measure() {
    const el = this.canvas;
    const fallbackW = typeof window !== 'undefined' ? window.innerWidth : 1280;
    const fallbackH = typeof window !== 'undefined' ? window.innerHeight : 720;
    const w = Math.max(1, Math.floor(el.clientWidth || fallbackW || 1));
    const h = Math.max(1, Math.floor(el.clientHeight || fallbackH || 1));
    this._cssW = w;
    this._cssH = h;
    const pr = this._pixelRatioBase * (this.preset?.scale ?? 1);
    this._bufW = Math.max(1, Math.floor(w * pr));
    this._bufH = Math.max(1, Math.floor(h * pr));
    return pr;
  }

  _buildSceneTarget(w, h) {
    if (this.sceneRT) {
      this.sceneRT.dispose();
      this.sceneRT = null;
    }
    if (this.depthTexture) {
      this.depthTexture.dispose();
      this.depthTexture = null;
    }

    // Depth lives on our OWN target, never on a composer ping-pong buffer.
    // If the depth texture were attached to a buffer the chain later writes to,
    // some pass would end up sampling a texture that is bound as the current
    // framebuffer's depth attachment — a read/write feedback loop, undefined in
    // GL. sceneRT is only ever written by the world RenderPass, so sampling its
    // depth from every downstream pass is provably safe.
    const depth = new THREE.DepthTexture(w, h);
    depth.name = 'World.depth';
    depth.format = THREE.DepthFormat;
    depth.type = THREE.UnsignedIntType;
    depth.minFilter = THREE.NearestFilter;
    depth.magFilter = THREE.NearestFilter;
    depth.generateMipmaps = false;

    const rt = new THREE.WebGLRenderTarget(w, h, {
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      type: THREE.HalfFloatType,
      format: THREE.RGBAFormat,
      depthBuffer: true,
      stencilBuffer: false,
    });
    rt.texture.name = 'World.color';
    rt.depthTexture = depth;

    this.sceneRT = rt;
    this.depthTexture = depth;

    this.worldPass?.setTarget(rt);
    this.ssaoPass?.setDepthTexture(depth);
    this.godRaysPass?.setDepthTexture(depth);
    this.dofPass?.setDepthTexture(depth);
  }

  resize() {
    const pr = this._measure();
    const w = this._cssW;
    const h = this._cssH;
    const bw = this._bufW;
    const bh = this._bufH;

    this.renderer.setPixelRatio(pr);
    this.renderer.setSize(w, h, false);

    const aspect = w / h;
    this.camera.aspect = aspect;
    this.camera.updateProjectionMatrix();
    this.viewmodelCamera.aspect = aspect;
    this.viewmodelCamera.updateProjectionMatrix();

    if (!this.sceneRT || this.sceneRT.width !== bw || this.sceneRT.height !== bh) {
      this._buildSceneTarget(bw, bh);
    }

    if (this.composer) {
      this.composer.setPixelRatio(1);
      this.composer.setSize(bw, bh);
    }

    if (this.bloomPass) {
      const br = this.preset.bloomRes ?? 0.5;
      this.bloomPass.setSize(
        Math.max(1, Math.floor(bw * br)),
        Math.max(1, Math.floor(bh * br))
      );
    }

    this.taaPass?.reportMotion(true);
  }

  /* ================================================================= quality */

  setQuality(q) {
    const preset = QUALITY_PRESETS[q] || QUALITY_PRESETS.high;
    this.quality = QUALITY_PRESETS[q] ? q : 'high';
    this.preset = preset;
    if (this.ctx) this.ctx.quality = this.quality;

    if (this.ssaoPass) {
      this.ssaoPass.enabled = preset.ao;
      this.ssaoPass.setDownscale(preset.aoDownscale);
      this.ssaoPass.setSamples(preset.aoSamples);
    }

    if (this.godRaysPass) {
      this.godRaysPass.enabled = preset.godrays;
      this.godRaysPass.setSamples(preset.godraySamples);
      if (this.godRaysPass.downscale !== preset.godrayDownscale) {
        this.godRaysPass.downscale = preset.godrayDownscale;
        this.godRaysPass.setSize(this._bufW, this._bufH);
      }
    }

    if (this.dofPass) {
      this.dofPass.enabled = preset.dof;
      if (!preset.dof) this.dofPass.setStrength(0);
    }

    if (this.smaaPass) this.smaaPass.enabled = preset.smaa;
    if (this.taaPass) {
      this.taaPass.enabled = preset.taa;
      this.taaPass.reportMotion(true);
    }

    if (this.filmPass) {
      this.filmPass.uniforms.uGrain.value = preset.grain;
      this.filmPass.uniforms.uSharpen.value = preset.sharpen;
    }

    this.renderer.shadowMap.enabled = preset.shadowsEnabled;
    this.lighting.setQuality(this.quality);
    this.viewmodelRig.setShadows(preset.vmShadows);

    this.resize();
    return this.quality;
  }

  setExposure(e) {
    // Feeds FilmPass only. The renderer's own exposure stays at 1 — see the
    // toneMapping note in the constructor.
    this.exposure = clamp(e, 0.15, 4);
    if (this.filmPass) this.filmPass.uniforms.uExposure.value = this.exposure;
    return this.exposure;
  }

  setFov(fov) {
    this.baseFov = clamp(fov, 45, 110);
    return this.baseFov;
  }

  /** Escape hatch for the director / debug UI: tweak any film uniform by name. */
  setGrade(name, value) {
    const u = this.filmPass?.uniforms?.[name];
    if (!u) return false;
    if (u.value && u.value.isVector3 && Array.isArray(value)) u.value.fromArray(value);
    else if (u.value && u.value.set && Array.isArray(value)) u.value.set(...value);
    else u.value = value;
    return true;
  }

  /* ================================================================== level */

  onLevelReady(level) {
    if (!level) return;
    this.level = level;

    if (level.sunDir) {
      this.sky.setSunDirFromLevel(level.sunDir);
      this.lighting.setSunDir(level.sunDir);
      // Rebake the IBL so the environment map matches the level's own sun.
      this.envMap = this.sky.buildEnvironment(this.renderer);
      this.scene.environment = this.envMap;
      this.viewmodelScene.environment = this.envMap;
    }

    this.lighting.applySky(this.sky);
    this.godRaysPass.setSunDir(this.sky.sunDir);
    this.godRaysPass.setTint(this.sky.sunLightColor);

    // The material library is allowed to own `ctx.materials.env`, but if it has
    // not produced one we hand it ours rather than let PBR materials render with
    // no image-based lighting at all.
    if (this.ctx?.materials && !this.ctx.materials.env) {
      this.ctx.materials.env = this.envMap;
    }

    if (level.bounds && !level.bounds.isEmpty?.()) {
      this.lighting.fitToBounds(level.bounds);
      this.lighting.fitFog(level.bounds);

      // Pull the far plane in to just past the level: depth precision spent on
      // empty space is depth precision the AO pass does not get.
      level.bounds.getSize(_v3a);
      const diag = Math.max(60, _v3a.length());
      this.camera.far = clamp(diag * 3.2, 320, 1050);
      this.camera.updateProjectionMatrix();
      this._fitSkyToFar();

      // ADS focus plane: roughly the mid-depth of the play space.
      this.dofPass.setFocus(clamp(diag * 0.16, 6, 22), clamp(diag * 0.5, 18, 90));
    }

    if (level.lights && this.quality === 'low') {
      for (const l of level.lights) {
        if (l && l.isLight && l.castShadow) l.castShadow = false;
      }
    }

    this.taaPass.reportMotion(true);
  }

  /* ================================================================== motion */

  /**
   * Layered-noise shake with a decay envelope. Rotation-dominant on purpose:
   * rotational shake reads as recoil / concussion, translational shake reads as
   * an earthquake. Translation is capped at a few centimetres.
   */
  shake(intensity = 0.5, duration = 0.35) {
    if (!(intensity > 0)) return;
    let slot = null;
    let oldest = null;
    for (const s of this._shakes) {
      if (!s.active) {
        slot = s;
        break;
      }
      if (!oldest || s.t / s.duration > oldest.t / oldest.duration) oldest = s;
    }
    if (!slot) slot = oldest;
    slot.active = true;
    slot.intensity = clamp(intensity, 0, 4);
    slot.duration = Math.max(0.04, duration);
    slot.t = 0;
  }

  /** Screen-space radial blur burst (explosions, concussion). */
  addRadialBlur(amount = 0.6, decay = 6) {
    this._radialBlur = clamp(this._radialBlur + amount, 0, 1.4);
    this._radialDecay = decay;
    return this._radialBlur;
  }

  /** 0..1 persistent red radial vignette (damage / suppression). */
  setDamageVignette(amount) {
    this._damageTarget = clamp01(amount);
  }

  /** One-shot white flash — hitmarker / kill confirm. */
  setHitFlash(amount = 1) {
    this._hitFlash = Math.max(this._hitFlash, clamp01(amount));
  }

  /** 0..1 low-health desaturation + pulse. */
  setLowHealth(amount) {
    this._lowHealth = clamp01(amount);
  }

  _updateShake(dt) {
    let amp = 0;
    for (const s of this._shakes) {
      if (!s.active) continue;
      s.t += dt;
      if (s.t >= s.duration) {
        s.active = false;
        continue;
      }
      const k = 1 - s.t / s.duration;
      amp += s.intensity * k * k; // quadratic-out envelope, sharp attack
    }
    this._shakeAmp = Math.min(amp, 2.4);
  }

  _applyCameraOffsets(dt) {
    const cam = this.camera;
    this._savedPos.copy(cam.position);
    this._savedQuat.copy(cam.quaternion);
    this._savedVmPos.copy(this.viewmodelCamera.position);
    this._savedVmQuat.copy(this.viewmodelCamera.quaternion);

    this._shakeTime += dt;
    const t = this._shakeTime;
    const a = this._shakeAmp;

    // --- breathing: the frame is never dead still ---------------------------
    this._breathPhase += dt * 0.62;
    const bp = this._breathPhase;
    let rx = Math.sin(bp) * 0.00075 + noise1(t * 0.43 + 90) * 0.00055;
    let ry = Math.cos(bp * 0.77) * 0.0009 + noise1(t * 0.37 + 31) * 0.0007;
    let rz = Math.sin(bp * 0.51 + 1.1) * 0.00045;
    let px = 0;
    let py = Math.sin(bp * 1.03) * 0.0016;
    let pz = 0;

    // --- shake -------------------------------------------------------------
    if (a > 0.0001) {
      // Three octaves per axis. The high octave carries most of the energy so
      // the motion snaps rather than wobbles.
      const n = (freq, off) =>
        noise1(t * freq + off) * 0.62 +
        noise1(t * freq * 2.13 + off + 7.3) * 0.27 +
        noise1(t * freq * 4.37 + off + 19.1) * 0.11;

      rx += n(31, 0) * a * 0.013;
      ry += n(27, 11) * a * 0.0118;
      rz += n(19, 37) * a * 0.0225; // roll strongest — this is what reads as recoil
      px += n(23, 53) * a * 0.0075;
      py += n(21, 71) * a * 0.0068;
      pz += n(17, 97) * a * 0.0035;
    }

    // Rotational offset applied in camera-local space, post-controller.
    _euler.set(rx, ry, rz, 'XYZ');
    _quatShake.setFromEuler(_euler);
    cam.quaternion.multiply(_quatShake);

    _v3a.set(px, py, pz).applyQuaternion(cam.quaternion);
    cam.position.add(_v3a);
    cam.updateMatrixWorld(true);

    // The viewmodel gets a fraction of the shake, so the weapon jolts *relative*
    // to the frame instead of being welded to it.
    const vmk = 0.28;
    _euler.set(rx * vmk, ry * vmk, rz * vmk * 0.7, 'XYZ');
    _quat.setFromEuler(_euler);
    this.viewmodelCamera.quaternion.multiply(_quat);
    this.viewmodelCamera.position.add(_v3b.set(px * vmk, py * vmk, pz * vmk));
    this.viewmodelCamera.updateMatrixWorld(true);
  }

  _restoreCameraOffsets() {
    this.camera.position.copy(this._savedPos);
    this.camera.quaternion.copy(this._savedQuat);
    this.camera.updateMatrixWorld(true);
    this.viewmodelCamera.position.copy(this._savedVmPos);
    this.viewmodelCamera.quaternion.copy(this._savedVmQuat);
    this.viewmodelCamera.updateMatrixWorld(true);
  }

  /* ================================================================== events */

  _bindEvents() {
    const events = this.ctx?.events;
    if (!events || typeof events.on !== 'function') return;

    this._handlers = {
      'weapon:fire': (p) => {
        const kick = p?.weapon?.def?.shakeKick ?? p?.weapon?.shakeKick ?? 0.3;
        this.shake(kick, 0.13);
      },
      explosion: (p) => {
        const r = p?.radius ?? 6;
        let dist = 8;
        if (p?.position?.distanceTo) {
          dist = Math.max(1.2, p.position.distanceTo(this.camera.position));
        }
        const falloff = clamp01((r * 2.2) / dist);
        this.shake(0.35 + 2.0 * falloff * falloff, 0.55 + 0.35 * falloff);
        this.addRadialBlur(0.35 * falloff, 5.5);
      },
      'player:land': (p) => {
        const impact = clamp01((p?.impact ?? 0.4) / 12);
        if (impact > 0.02) this.shake(0.12 + impact * 1.1, 0.2 + impact * 0.18);
      },
      'player:damaged': (p) => {
        const dmg = clamp01((p?.damage ?? 10) / 45);
        this.shake(0.25 + dmg * 0.9, 0.26);
        this._damageVignette = Math.min(1, this._damageVignette + 0.45 + dmg * 0.5);
      },
      'player:died': () => {
        this.shake(1.6, 1.1);
        this.addRadialBlur(0.8, 1.4);
        this._damageVignette = 1;
        this.setLowHealth(1);
      },
      'hit:actor': (p) => {
        if (p?.isKill) this.setHitFlash(0.35);
        else if (p?.isHeadshot) this.setHitFlash(0.22);
      },
      'grenade:thrown': () => this.shake(0.1, 0.12),
    };

    for (const k in this._handlers) events.on(k, this._handlers[k]);
  }

  _unbindEvents() {
    const events = this.ctx?.events;
    if (!events || !this._handlers || typeof events.off !== 'function') return;
    for (const k in this._handlers) events.off(k, this._handlers[k]);
    this._handlers = null;
  }

  /* ================================================================== render */

  render(dtIn) {
    const dt =
      Number.isFinite(dtIn) && dtIn > 0
        ? Math.min(dtIn, 0.1)
        : Math.min(this._clock.getDelta(), 0.1);
    this._time += dt;
    this._frame++;

    const player = this.ctx?.player;
    const fu = this.filmPass.uniforms;

    // ------------------------------------------------------- ADS: FOV + bokeh
    const adsTarget = player?.isADS ? 1 : 0;
    this._adsBlend = damp(this._adsBlend, adsTarget, 11, dt);
    if (this._adsBlend < 0.0005) this._adsBlend = 0;

    const wantFov = this.baseFov * (1 - 0.2 * this._adsBlend);
    if (Math.abs(this.camera.fov - wantFov) > 0.01) {
      this.camera.fov = wantFov;
      this.camera.updateProjectionMatrix();
    }
    const wantVmFov = this.viewmodelBaseFov * (1 - 0.1 * this._adsBlend);
    if (Math.abs(this.viewmodelCamera.fov - wantVmFov) > 0.01) {
      this.viewmodelCamera.fov = wantVmFov;
      this.viewmodelCamera.updateProjectionMatrix();
    }
    if (this.dofPass.enabled) this.dofPass.setStrength(this._adsBlend * 0.85);

    // ------------------------------------------------------- health-driven grade
    if (player && Number.isFinite(player.health)) {
      const maxHealth = Number.isFinite(player.maxHealth) ? player.maxHealth : 100;
      const h01 = clamp01(player.health / Math.max(1, maxHealth));
      this._lowHealth = damp(this._lowHealth, clamp01((0.42 - h01) / 0.42), 4, dt);
      this._damageTarget = Math.max(this._damageTarget, clamp01((0.3 - h01) / 0.3) * 0.55);
    }

    // ---------------------------------------------------------------- decays
    this._damageVignette = damp(this._damageVignette, this._damageTarget, 3.2, dt);
    this._damageTarget = damp(this._damageTarget, 0, 1.6, dt);
    this._hitFlash = damp(this._hitFlash, 0, 9, dt);
    if (this._hitFlash < 0.002) this._hitFlash = 0;
    this._radialBlur = damp(this._radialBlur, 0, this._radialDecay, dt);
    if (this._radialBlur < 0.003) this._radialBlur = 0;

    fu.uDamageVignette.value = this._damageVignette;
    fu.uHitFlash.value = this._hitFlash;
    fu.uLowHealth.value = this._lowHealth;
    fu.uRadialBlur.value = this._radialBlur;
    fu.uExposure.value = this.exposure;

    // ---------------------------------------------------------------- motion
    this._updateShake(dt);
    this._applyCameraOffsets(dt);

    // -------------------------------------------------------- sky + lighting
    this.sky.update(dt, this.camera.position);
    this.camera.getWorldDirection(_camFwd);
    this.lighting.update(this.camera.position, _camFwd);

    // The viewmodel key light tracks the world sun, so the gun belongs to the
    // scene instead of looking like a separately-lit sprite.
    _m4.copy(this.camera.matrixWorld).invert();
    _sunView.copy(this.sky.sunDir).transformDirection(_m4);
    this.viewmodelRig.followWorldSun(_sunView, this.lighting.sun.color, 0.55);

    this.godRaysPass.setSunDir(this.sky.sunDir);

    // ------------------------------------------------------- temporal jitter
    if (this.taaPass.enabled) {
      const moved =
        this._lastCamPos.distanceToSquared(this.camera.position) > 1e-9 ||
        Math.abs(this._lastCamQuat.dot(this.camera.quaternion)) < 0.99999995 ||
        this._shakeAmp > 0.0001;
      this._lastCamPos.copy(this.camera.position);
      this._lastCamQuat.copy(this.camera.quaternion);
      this.taaPass.reportMotion(moved);

      if (!moved) {
        this._jitterIndex = (this._jitterIndex + 1) % JITTER.length;
        const j = JITTER[this._jitterIndex];
        // Sub-pixel shear in clip space (elements 8 / 9 of the projection matrix).
        const el = this.camera.projectionMatrix.elements;
        el[8] += (j[0] * 2) / this._bufW;
        el[9] += (j[1] * 2) / this._bufH;
        this.camera.projectionMatrixInverse.copy(this.camera.projectionMatrix).invert();
        this._jittered = true;
      }
    }

    // ----------------------------------------------------------- composition
    // Pin the ping-pong pair every frame. The composer only ever swaps between
    // renderTarget1/2; the depth-carrying world target sits outside the pair
    // (see WorldPass) so no pass can ever sample a depth texture that is bound
    // to the framebuffer it is writing.
    this.composer.readBuffer = this.composer.renderTarget2;
    this.composer.writeBuffer = this.composer.renderTarget1;

    this.composer.render(dt);

    this._restoreCameraOffsets();
    if (this._jittered) {
      this.camera.updateProjectionMatrix();
      this._jittered = false;
    }
  }

  /* ================================================================= dispose */

  dispose() {
    this._unbindEvents();
    if (typeof window !== 'undefined') {
      window.removeEventListener('resize', this._onWindowResize);
    }
    if (this._resizeObserver) {
      this._resizeObserver.disconnect();
      this._resizeObserver = null;
    }

    this.worldPass.dispose();
    this.ssaoPass.dispose();
    this.godRaysPass.dispose();
    this.dofPass.dispose();
    this.bloomPass.dispose();
    this.filmPass.dispose();
    this.taaPass.dispose();
    this.smaaPass.dispose();
    this.outputPass.dispose();
    this.composer.dispose();

    if (this.sceneRT) this.sceneRT.dispose();
    if (this.depthTexture) this.depthTexture.dispose();

    this.viewmodelRig.dispose();
    this.lighting.dispose();
    this.scene.remove(this.sky.mesh);
    this.sky.dispose();

    this.renderer.dispose();
  }
}

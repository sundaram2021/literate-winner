// ---------------------------------------------------------------------------
// src/weapons/Viewmodel.js — the procedural animation stack.
//
// There are no keyframe assets in this project. Every motion below is springs,
// curves and noise, composed as INDEPENDENT ADDITIVE LAYERS on a three-node
// chain. Any layer can be zeroed without touching the others, which is the only
// way a stack this deep stays debuggable.
//
//   vmRoot     rotations and translations pivoted at the EYE
//              -> idle sway, look-lag, walk/run bob, breathing, land dip
//   poseNode   the weapon's pose in view space
//              -> hip / ADS / sprint / slide / crouch / air / mantle / lowered,
//                 plus the reload, melee, inspect and switch offsets
//   kickNode   pivoted at the WEAPON ORIGIN (the web of the firing hand)
//              -> per-shot recoil kick and its spring recovery
//
// WHY THE PIVOTS DIFFER, AND WHY IT MATTERS
//
// Look-lag on vmRoot rotates about the eye. The muzzle is ~0.9 m from the eye
// and the buttstock ~0.2 m, so a 2-degree lag swings the muzzle 31 mm and the
// stock 7 mm: the weapon visibly trails its own muzzle. That is fake rotational
// inertia for free, and it is *the* signature first-person motion.
//
// Recoil on kickNode rotates about the grip. The muzzle rises hard, the stock
// barely moves, exactly as a real weapon does against a shoulder. Putting both
// on the same node makes recoil look like the camera is being shaken instead of
// the gun being fired.
//
// ---------------------------------------------------------------------------
// THE ADS SOLVE — the one piece of real mathematics in here
//
// The requirement is that the sight is EXACTLY on the screen centre and the
// camera looks straight down the sight axis, for any FOV and any aspect ratio.
// Nothing is eyeballed. Given, in weapon local space:
//
//   axis  the sight's optical axis (optic front-to-back, or rear notch through
//         front post for irons), normalised
//   ref   a point ON that axis to place at a chosen eye relief (the optic's
//         glass centre, or the rear sight aperture)
//
// we need a root rotation q and position p such that
//
//   q * axis  = (0, 0, -1)                     [the camera's own view axis]
//   p + q*ref = (0, 0, -eyeRelief)             [ref sits on the view axis]
//
// The first is `Quaternion.setFromUnitVectors(axis, -Z)`, which is the minimal
// rotation and therefore leaves an arbitrary roll. That roll is removed by
// measuring where the weapon's local +Y lands and rotating about Z to put it
// back on screen-up; a rotation about Z cannot disturb (0,0,-1), so the axis
// constraint survives it. The authored cant is then applied the same way.
// The second constraint is then just p = (0,0,-eyeRelief) - q*ref.
//
// The consequence is that the reticle and the front sight both land on the
// exact pixel centre of the screen, and stay there when the FOV changes during
// the ADS transition — which is the thing players notice instantly and cannot
// name.
//
// ---------------------------------------------------------------------------
// THE COLLIMATED RETICLE
//
// A reflex sight's dot is optically at infinity, so its screen position depends
// ONLY on the sight axis direction — never on where the eye is. Parent a dot to
// the housing and it slides across the glass as the weapon sways: the classic
// wrong version, and instantly recognisable.
//
// The correct construction, in the viewmodel scene (which IS view space):
//
//   dotPosition = cameraPosition + sightAxisDirection * dotDistance
//
// The dot's projected position is then a pure function of the axis direction —
// genuinely parallax-free. Move the eye and the dot stays on target; rotate the
// weapon and the dot travels across the glass exactly as much as the axis
// turned. The lens aperture is enforced separately, by fading the dot out as
// the perpendicular distance from the eye to the sight axis exceeds the lens
// radius, which is the real optical window condition.
// ---------------------------------------------------------------------------

import * as THREE from 'three';
import {
  clamp, clamp01, lerp, damp, smootherstep, smoothstep, TAU,
} from '../core/mathx.js';
import { noise1a as noise1 } from './Recoil.js';
import { getModelFactory, makeMatSet } from './models/index.js';

/* ---------------------------------------------------------------- constants */
const FWD = new THREE.Vector3(0, 0, -1);
const UP = new THREE.Vector3(0, 1, 0);

/* ------------------------------------------------------------------ scratch */
const _v = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _v3 = new THREE.Vector3();
const _axis = new THREE.Vector3();
const _ref = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _e = new THREE.Euler(0, 0, 0, 'XYZ');
const _m4 = new THREE.Matrix4();
const _mUp = new THREE.Vector3(0, 1, 0);
const _trackA = { px: 0, py: 0, pz: 0, rx: 0, ry: 0, rz: 0, hide: false, has: false };
const _trackB = { px: 0, py: 0, pz: 0, rx: 0, ry: 0, rz: 0, hide: false, has: false };

/** Allocation-free critically-damped spring (same formulation as CameraRig). */
const _sp = { vel: 0 };
function spring(cur, vel, target, smoothTime, dt) {
  const omega = 2 / Math.max(1e-4, smoothTime);
  const x = omega * dt;
  const exp = 1 / (1 + x + 0.48 * x * x + 0.235 * x * x * x);
  const change = cur - target;
  const temp = (vel + omega * change) * dt;
  _sp.vel = (vel - omega * temp) * exp;
  return target + (change + temp) * exp;
}

/**
 * Sample a keyframe track into `out`. Keys are {t, p:[x,y,z], r:[rx,ry,rz],
 * hide}. Interpolation is smootherstep between neighbours, which is what makes
 * a six-key reload read as animation rather than as linear tweening.
 */
function sampleTrack(track, t, out) {
  out.has = false;
  out.px = 0; out.py = 0; out.pz = 0; out.rx = 0; out.ry = 0; out.rz = 0; out.hide = false;
  if (!track || track.length === 0) return out;
  out.has = true;
  if (t <= track[0].t) {
    const k = track[0];
    if (k.p) { out.px = k.p[0]; out.py = k.p[1]; out.pz = k.p[2]; }
    if (k.r) { out.rx = k.r[0]; out.ry = k.r[1]; out.rz = k.r[2]; }
    out.hide = !!k.hide;
    return out;
  }
  const last = track[track.length - 1];
  if (t >= last.t) {
    if (last.p) { out.px = last.p[0]; out.py = last.p[1]; out.pz = last.p[2]; }
    if (last.r) { out.rx = last.r[0]; out.ry = last.r[1]; out.rz = last.r[2]; }
    out.hide = !!last.hide;
    return out;
  }
  let i = 0;
  while (i < track.length - 1 && track[i + 1].t < t) i++;
  const a = track[i], b = track[i + 1];
  const span = Math.max(1e-6, b.t - a.t);
  const u = smootherstep((t - a.t) / span);
  const ap = a.p, bp = b.p, ar = a.r, br = b.r;
  out.px = lerp(ap ? ap[0] : 0, bp ? bp[0] : 0, u);
  out.py = lerp(ap ? ap[1] : 0, bp ? bp[1] : 0, u);
  out.pz = lerp(ap ? ap[2] : 0, bp ? bp[2] : 0, u);
  out.rx = lerp(ar ? ar[0] : 0, br ? br[0] : 0, u);
  out.ry = lerp(ar ? ar[1] : 0, br ? br[1] : 0, u);
  out.rz = lerp(ar ? ar[2] : 0, br ? br[2] : 0, u);
  out.hide = u < 0.5 ? !!a.hide : !!b.hide;
  return out;
}

/* ========================================================================= */
/* Scope overlay                                                             */
/* ========================================================================= */

/**
 * A screen-locked magnified-scope overlay: a hard-edged circular window with
 * an outer black surround, an eye-alignment scope shadow, a lens vignette, a
 * chromatic edge tint, and a mil-dot reticle whose subtension is derived from
 * the real FOV ratio rather than being a fixed picture.
 *
 * Drawn in the viewmodel scene (which composites after the world with a depth
 * clear), so it reliably covers the frame without needing a separate pass.
 */
function makeScopeOverlay() {
  const geo = new THREE.PlaneGeometry(1, 1);
  const mat = new THREE.ShaderMaterial({
    name: 'scope_overlay',
    transparent: true,
    depthTest: false,
    depthWrite: false,
    side: THREE.DoubleSide,
    fog: false,
    uniforms: {
      uAmount: { value: 0 },
      uAspect: { value: 1.777 },
      uRadius: { value: 0.40 },
      uShadow: { value: 0.0 },
      uShadowDir: { value: new THREE.Vector2(0, 0) },
      uSway: { value: new THREE.Vector2(0, 0) },
      uMil: { value: 0.055 },
      uTint: { value: new THREE.Color(0x0a1014) },
      uReticle: { value: new THREE.Color(0x090b0a) },
      uBreath: { value: 0 },
    },
    vertexShader: /* glsl */`
      varying vec2 vUv;
      void main() {
        vUv = uv;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: /* glsl */`
      precision highp float;
      varying vec2 vUv;
      uniform float uAmount, uAspect, uRadius, uShadow, uMil, uBreath;
      uniform vec2 uShadowDir, uSway;
      uniform vec3 uTint, uReticle;

      void main() {
        if (uAmount <= 0.001) discard;
        // Screen-space coordinates, aspect corrected so the window is round.
        vec2 p = vUv - 0.5;
        p.x *= uAspect;
        float r = length(p);

        // --- the tube: opaque outside the lens, with a 2 px soft edge -------
        float edge = 0.004;
        float inside = 1.0 - smoothstep(uRadius - edge, uRadius + edge, r);

        // --- scope shadow: the crescent you get with an imperfect eye box ---
        float sh = 0.0;
        if (uShadow > 0.0001) {
          float d = dot(normalize(p + 1e-6), normalize(uShadowDir + 1e-6));
          float band = smoothstep(uRadius * (1.0 - uShadow * 0.95), uRadius, r);
          sh = clamp(band * max(0.0, d) * uShadow * 1.6, 0.0, 1.0);
        }

        // --- lens vignette + a faint cool coating tint at the edge ----------
        float vig = smoothstep(uRadius * 0.42, uRadius * 1.02, r);
        vec3 col = uTint;
        float a = (1.0 - inside);
        a = max(a, sh);

        // --- reticle: fine crosshair, mil dots, thicker outer posts ---------
        vec2 q = p - uSway;
        float ret = 0.0;
        float hair = 0.00075;
        // central fine cross, stopping short of the middle for a clean aim dot
        float cross0 = (1.0 - smoothstep(hair, hair * 2.2, abs(q.x))) * step(0.006, abs(q.y));
        float cross1 = (1.0 - smoothstep(hair, hair * 2.2, abs(q.y))) * step(0.006, abs(q.x));
        ret = max(cross0, cross1);
        // heavy outer posts from 55% of the radius to the tube wall
        float postW = 0.0032;
        float postStart = uRadius * 0.55;
        float postV = (1.0 - smoothstep(postW, postW * 1.6, abs(q.x))) * step(postStart, abs(q.y));
        float postH = (1.0 - smoothstep(postW, postW * 1.6, abs(q.y))) * step(postStart, abs(q.x));
        ret = max(ret, max(postV, postH));
        // mil dots along both axes
        for (int i = 1; i <= 5; i++) {
          float d = uMil * float(i);
          float dot0 = 1.0 - smoothstep(0.0016, 0.0026, length(q - vec2(0.0, -d)));
          float dot1 = 1.0 - smoothstep(0.0016, 0.0026, length(q - vec2(0.0, d)));
          float dot2 = 1.0 - smoothstep(0.0016, 0.0026, length(q - vec2(-d, 0.0)));
          float dot3 = 1.0 - smoothstep(0.0016, 0.0026, length(q - vec2(d, 0.0)));
          ret = max(ret, max(max(dot0, dot1), max(dot2, dot3)));
        }
        // centre aim dot
        ret = max(ret, 1.0 - smoothstep(0.0012, 0.0021, length(q)));
        ret *= inside;

        vec3 outCol = mix(col, uReticle, ret);
        // a subtle blue-green coating flare toward the lens edge
        outCol += vec3(0.02, 0.05, 0.06) * vig * inside * 0.6;
        float outA = clamp(max(a, ret * 0.96) + vig * inside * 0.16, 0.0, 1.0);
        outA *= uAmount;
        // A held breath steadies the image AND brightens it very slightly, so
        // the player gets visual feedback that the mechanic engaged.
        outCol *= 1.0 + uBreath * 0.06;
        if (outA < 0.004) discard;
        gl_FragColor = vec4(outCol, outA);
      }
    `,
  });
  const mesh = new THREE.Mesh(geo, mat);
  mesh.name = 'scopeOverlay';
  mesh.frustumCulled = false;
  mesh.renderOrder = 900;
  mesh.visible = false;
  return mesh;
}

/* ========================================================================= */
/* Viewmodel                                                                 */
/* ========================================================================= */

export class Viewmodel {
  constructor(ctx) {
    this.ctx = ctx;
    this.scene = null;
    this.camera = null;

    this.vmRoot = new THREE.Object3D();
    this.vmRoot.name = 'vmRoot';
    this.poseNode = new THREE.Object3D();
    this.poseNode.name = 'vmPose';
    this.kickNode = new THREE.Object3D();
    this.kickNode.name = 'vmKick';
    this.vmRoot.add(this.poseNode);
    this.poseNode.add(this.kickNode);

    this.mats = null;
    this.models = new Map();       // def.id -> built model
    this.model = null;             // current
    this.def = null;

    // ---- optic ----
    this.opticNode = new THREE.Object3D();
    this.opticNode.name = 'reticle';
    this.dotMesh = null;
    this.haloMesh = null;
    this.scopeOverlay = null;

    // ---- layer state ----
    this.time = 0;
    this.idleTime = 0;             // seconds since any player action

    this.lagYaw = 0; this.lagYawV = 0;
    this.lagPitch = 0; this.lagPitchV = 0;
    this.lagX = 0; this.lagXV = 0;
    this.lagY = 0; this.lagYV = 0;

    this.bobPhase = 0;
    this.bobAmp = 0;
    this.stepBounce = 0; this.stepBounceV = 0;
    this.landDip = 0; this.landDipV = 0;

    this.kickZ = 0; this.kickZV = 0;
    this.kickPitch = 0; this.kickPitchV = 0;
    this.kickYaw = 0; this.kickYawV = 0;
    this.kickRoll = 0; this.kickRollV = 0;
    this.kickX = 0; this.kickXV = 0;
    this.kickY = 0; this.kickYV = 0;

    // ---- action states ----
    this.action = 'idle';          // idle|reload|switchOut|switchIn|melee|inspect|pump|bolt|throw
    this.actionT = 0;
    this.actionLen = 0;
    this.timeline = null;
    this._eventCursor = 0;
    this._loopIndex = 0;
    this.onTimelineEvent = null;   // (name) => void, set by WeaponSystem
    this.lowerBlend = 0;
    this.inspectBlend = 0;
    this.meleeT = -1;
    this.throwT = -1;

    // mechanism cycles
    this.cycleT = -1; this.cycleLen = 0.075;
    this.pumpT = -1; this.pumpLen = 0.62;
    this.boltT = -1; this.boltLen = 1.05;
    this.triggerT = -1;
    this.dustOpen = 0;
    this.boltHeld = 0;             // 1 while the bolt is held back (empty mag)
    this.magHidden = false;
    this._pumpAmount = 0;

    // pose smoothing
    this._posePos = new THREE.Vector3();
    this._poseQuat = new THREE.Quaternion();
    this._basePos = new THREE.Vector3();
    this._baseQuat = new THREE.Quaternion();
    this._adsPos = new THREE.Vector3();
    this._adsQuat = new THREE.Quaternion();
    this._targetPos = new THREE.Vector3();
    this._targetQuat = new THREE.Quaternion();
    this._poseInit = false;

    this.stats = { triangles: 0, drawCalls: 0, perWeapon: {} };
    this._disposed = false;
  }

  /* =================================================================== init */

  init() {
    const r = this.ctx.renderer;
    this.scene = (r && r.viewmodelScene) || this.ctx.scene;
    this.camera = (r && r.viewmodelCamera) || this.ctx.camera;
    if (!this.scene) return this;

    this.mats = makeMatSet(this.ctx);
    this.scene.add(this.vmRoot);

    // ---- collimated reticle: ONE additive quad, camera-space positioned -----
    // A hard core plus a soft halo in a single fragment shader rather than two
    // stacked quads: same look, one draw call, and the halo gets a physically
    // sane inverse-square falloff so the bloom pass has something real to grab.
    {
      const g = new THREE.PlaneGeometry(1, 1);
      this._dotMat = new THREE.ShaderMaterial({
        name: 'reticle',
        transparent: true,
        depthTest: false,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
        side: THREE.DoubleSide,
        fog: false,
        uniforms: {
          uColour: { value: new THREE.Color(0xff3418) },
          uOpacity: { value: 0 },
          uCore: { value: 0.055 },
        },
        vertexShader: 'varying vec2 vUv; void main(){ vUv = uv;'
          + ' gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.0); }',
        fragmentShader: [
          'precision highp float;',
          'varying vec2 vUv;',
          'uniform vec3 uColour; uniform float uOpacity, uCore;',
          'void main(){',
          '  float r = length(vUv - 0.5) * 2.0;',
          '  if (r > 1.0 || uOpacity <= 0.002) discard;',
          '  float core = 1.0 - smoothstep(uCore, uCore * 2.6, r);',
          '  float halo = pow(max(0.0, 1.0 - r), 3.0) * 0.20;',
          '  float a = (core + halo) * uOpacity;',
          '  if (a < 0.003) discard;',
          '  gl_FragColor = vec4(uColour * (1.6 + core * 2.4), a);',
          '}',
        ].join('\n'),
      });
      this.dotMesh = new THREE.Mesh(g, this._dotMat);
      this.dotMesh.name = 'reticleDot';
      this.dotMesh.frustumCulled = false;
      this.dotMesh.renderOrder = 950;
      this.opticNode.add(this.dotMesh);
      this.opticNode.visible = false;
      this.scene.add(this.opticNode);
    }

    this.scopeOverlay = makeScopeOverlay();
    this.scene.add(this.scopeOverlay);
    return this;
  }

  /* ================================================================== build */

  /**
   * Build (and cache) the geometry for a weapon definition. Idempotent, so a
   * weapon switch back and forth costs nothing.
   */
  load(def) {
    if (!def) return null;
    const cached = this.models.get(def.id);
    if (cached) return cached;
    let model = null;
    try {
      const factory = getModelFactory(def.model || def.id);
      model = factory(this.mats);
    } catch (e) {
      console.warn('[Viewmodel] model "' + (def.model || def.id) + '" failed:', e);
      // A missing weapon must not be a black screen: ship a placeholder that
      // still has a bore and a sight line so aiming and firing keep working.
      model = this._placeholder();
    }
    model.def = def;
    model.group.visible = false;
    this.kickNode.add(model.group);
    model.adsPose = this._solveADS(model, def);
    this.models.set(def.id, model);
    const s = model.stats || { triangles: 0, drawCalls: 0 };
    this.stats.perWeapon[def.id] = {
      triangles: Math.round(s.triangles), drawCalls: s.drawCalls,
    };
    this.stats.triangles += Math.round(s.triangles);
    this.stats.drawCalls += s.drawCalls;
    return model;
  }

  _placeholder() {
    const group = new THREE.Group();
    const g = new THREE.BoxGeometry(0.04, 0.045, 0.34);
    const m = new THREE.Mesh(g, this.mats.metal);
    m.position.set(0, 0.035, -0.15);
    m.frustumCulled = false;
    group.add(m);
    return {
      group, parts: {}, hands: { left: null, right: null },
      marks: {
        muzzle: new THREE.Vector3(0, 0.035, -0.32),
        sightRear: new THREE.Vector3(0, 0.062, 0.02),
        sightFront: new THREE.Vector3(0, 0.062, -0.30),
        shellEject: new THREE.Vector3(0.02, 0.035, -0.02),
        magWell: new THREE.Vector3(0, -0.02, -0.04),
      },
      stats: { triangles: 12, drawCalls: 1 }, optic: 'irons', reticle: null,
    };
  }

  /**
   * THE ADS SOLVE. See the file header for the derivation. Returns
   * `{ pos, quat, axis, ref, eyeRelief, lensR }`, all in view space except
   * `axis`/`ref` which stay in weapon local space for the reticle maths.
   */
  _solveADS(model, def) {
    const marks = model.marks || {};
    const ads = (def && def.ads) || {};
    const eyeRelief = ads.eyeRelief === undefined ? 0.17 : ads.eyeRelief;
    const cant = ads.cant === undefined ? 0 : ads.cant;

    // --- axis and reference point -----------------------------------------
    let ok = false;
    if ((model.optic === 'reddot' || model.optic === 'scope')
      && marks.opticGlass && marks.opticAxis) {
      _axis.copy(marks.opticAxis).sub(marks.opticGlass);
      _ref.copy(marks.opticGlass);
      ok = _axis.lengthSq() > 1e-9;
    }
    if (!ok && marks.sightRear && marks.sightFront) {
      _axis.copy(marks.sightFront).sub(marks.sightRear);
      _ref.copy(marks.sightRear);
      ok = _axis.lengthSq() > 1e-9;
    }
    if (!ok) {
      // No sight authored — fall back to the bore, which at least points the
      // weapon at the crosshair.
      _axis.copy(FWD);
      _ref.copy(marks.muzzle || _v.set(0, 0, -0.3));
      _ref.z += 0.3;
    }
    _axis.normalize();

    // --- rotation: axis -> -Z, then remove the residual roll --------------
    _q.setFromUnitVectors(_axis, FWD);
    _v.copy(UP).applyQuaternion(_q);
    const roll = Math.atan2(_v.x, _v.y);
    _e.set(0, 0, -roll + cant, 'XYZ');
    _q2.setFromEuler(_e);
    const quat = new THREE.Quaternion().copy(_q2).multiply(_q);

    // --- position: put `ref` exactly at (0, 0, -eyeRelief) ----------------
    _v2.copy(_ref).applyQuaternion(quat);
    const pos = new THREE.Vector3(-_v2.x, -_v2.y, -eyeRelief - _v2.z);

    const lensR = (model.reticle && model.reticle.lensR)
      || (marks.opticLensR ? marks.opticLensR.x : 0.013);

    return {
      pos, quat,
      axis: _axis.clone(),
      ref: _ref.clone(),
      eyeRelief, lensR,
    };
  }

  /* ================================================================= equip */

  /** Show a weapon (already loaded). Resets every transient layer. */
  setWeapon(def) {
    const model = this.load(def);
    if (this.model && this.model !== model) this.model.group.visible = false;
    this.model = model;
    this.def = def;
    if (!model) return;
    model.group.visible = true;

    // reset mechanism state
    this.cycleT = -1; this.pumpT = -1; this.boltT = -1; this.triggerT = -1;
    this.dustOpen = 0; this.boltHeld = 0; this.magHidden = false;
    this.kickZ = this.kickPitch = this.kickYaw = this.kickRoll = 0;
    this.kickX = this.kickY = 0;
    this.kickZV = this.kickPitchV = this.kickYawV = this.kickRollV = 0;
    this.kickXV = this.kickYV = 0;
    this._applyParts(0, 0);
    if (model.parts && model.parts.mag) model.parts.mag.visible = true;
    if (model.parts && model.parts.shell) model.parts.shell.visible = false;

    const hasScope = !!(def && def.ads && def.ads.scope);
    if (this.scopeOverlay) this.scopeOverlay.visible = hasScope;
    this.opticNode.visible = !!(model.reticle && model.reticle.kind === 'dot');
    this._poseInit = false;
  }

  /* ================================================================ actions */

  /** Kick the whole recoil stack. `kick` comes from RecoilController.fire(). */
  onFire(kick, def) {
    const d = def || this.def || {};
    this.idleTime = 0;
    this.kickZV += (kick ? kick.vmBack : 0.012) * 62;
    this.kickPitchV += (kick ? kick.vmPitch : -0.05) * 26;
    this.kickYawV += (kick ? kick.vmYaw : 0) * 22;
    this.kickRollV += (kick ? kick.vmRoll : 0) * 20;
    const rng = this.ctx.rng || Math.random;
    this.kickXV += (rng() * 2 - 1) * 0.10;
    this.kickYV += (rng() * 2 - 1) * 0.06;

    this.triggerT = 0;
    // Semi/auto weapons cycle their bolt visibly on every shot. The pump and
    // bolt guns cycle on their own, slower timelines instead.
    const mode = d.fireMode;
    if (mode !== 'pump' && mode !== 'bolt' && mode !== 'melee') {
      const period = 60 / Math.max(60, d.rpm || 600);
      this.cycleLen = clamp(period * 0.72, 0.036, 0.12);
      this.cycleT = 0;
      this.dustOpen = 1;
    }
    if (mode === 'melee') this.startMelee();
  }

  /** Bolt held open on an empty magazine — visible, and a real ammo cue. */
  setBoltHeld(held) { this.boltHeld = held ? 1 : 0; if (held) this.dustOpen = 1; }

  startTimeline(timeline, loopIndex) {
    this.timeline = timeline || null;
    this.actionT = 0;
    this.actionLen = timeline ? (timeline.time || 1) : 0;
    this._eventCursor = 0;
    this._loopIndex = loopIndex || 0;
    this.idleTime = 0;
  }

  startReload(timeline) {
    this.action = 'reload';
    this.startTimeline(timeline, 0);
  }

  startShellInsert(timeline, index) {
    this.action = 'reload';
    this.startTimeline(timeline, index);
  }

  startSwitchOut(time) {
    this.action = 'switchOut';
    this.actionT = 0;
    this.actionLen = Math.max(0.05, time || 0.24);
    this.timeline = null;
    this.idleTime = 0;
  }

  startSwitchIn(time) {
    this.action = 'switchIn';
    this.actionT = 0;
    this.actionLen = Math.max(0.05, time || 0.34);
    this.timeline = null;
    this.lowerBlend = 1;
    this.idleTime = 0;
  }

  startMelee() {
    this.meleeT = 0;
    this.idleTime = 0;
  }

  startPump(time) {
    this.pumpLen = Math.max(0.15, time || 0.62);
    this.pumpT = 0;
    this.idleTime = 0;
  }

  startBoltCycle(time) {
    this.boltLen = Math.max(0.3, time || 1.05);
    this.boltT = 0;
    this.idleTime = 0;
  }

  startThrow() { this.throwT = 0; this.idleTime = 0; }

  startInspect() { if (this.action === 'idle') { this.action = 'inspect'; this.actionT = 0; this.actionLen = 3.4; } }

  cancelAction() {
    if (this.action === 'reload' || this.action === 'inspect') {
      this.action = 'idle';
      this.timeline = null;
      this.actionT = 0;
    }
  }

  isBusy() {
    return this.action === 'reload' || this.action === 'switchOut' || this.action === 'switchIn';
  }

  /* ================================================================= update */

  /**
   * @param {number} dt
   * @param {object} s state gathered by WeaponSystem:
   *   adsFactor, speed01, moveState, sprinting, tacSprint, crouched, sliding,
   *   airborne, mantling, lookDX, lookDY, bobPhase, holdBreath01, firing,
   *   slideFactor
   */
  update(dt, s) {
    if (!this.scene || !this.model) return;
    const d = dt > 0 ? Math.min(dt, 0.1) : 0;
    this.time += d;
    this.idleTime += d;

    const ads = clamp01(s.adsFactor || 0);
    const st = this.def || {};

    this._advanceAction(d, s);
    this._updatePose(d, s, ads, st);
    this._updateRootLayers(d, s, ads);
    this._updateKick(d, ads);
    this._updateMechanisms(d, s);
    // One graph walk per frame, before the optic reads the sight axis. Every
    // later reader (muzzle flash, tracer origin, casing spawn) reuses it.
    this._syncMatrices();
    this._updateOptic(d, s, ads);
  }

  /* ------------------------------------------------------------ action clock */

  _advanceAction(dt, s) {
    // Fire timeline events as their timestamps are crossed. Cursor-based, so an
    // event can never be missed by a long frame and never fire twice.
    if (this.timeline) {
      this.actionT += dt;
      const evs = this.timeline.events;
      if (evs) {
        // Cursor-based, and events are authored in ascending `t`. A long frame
        // therefore fires every event it stepped over, in order, exactly once —
        // a naive `if (t > prev && t <= now)` test silently drops the ones that
        // fall inside a hitched frame, which is how reloads end up giving you
        // ammo without a magazine ever going in.
        while (this._eventCursor < evs.length && evs[this._eventCursor].t <= this.actionT) {
          const ev = evs[this._eventCursor++];
          if (this.onTimelineEvent) {
            try { this.onTimelineEvent(ev.e, this._loopIndex); } catch (e) { /* consumer bug */ }
          }
        }
      }
      if (this.actionT >= this.actionLen) {
        this.timeline = null;
        this.action = 'idle';
        this.actionT = 0;
      }
    } else if (this.action === 'switchOut' || this.action === 'switchIn' || this.action === 'inspect') {
      this.actionT += dt;
      if (this.actionT >= this.actionLen) {
        if (this.action === 'switchIn') this.lowerBlend = 0;
        this.action = 'idle';
        this.actionT = 0;
      }
    }

    // Lower/raise blend
    if (this.action === 'switchOut') {
      this.lowerBlend = smootherstep(this.actionT / this.actionLen);
    } else if (this.action === 'switchIn') {
      this.lowerBlend = 1 - smootherstep(this.actionT / this.actionLen);
    } else {
      this.lowerBlend = damp(this.lowerBlend, 0, 14, dt);
    }

    // Inspect blend: a slow rise, a hold, a slow fall.
    let insTarget = 0;
    if (this.action === 'inspect') {
      const u = this.actionT / this.actionLen;
      insTarget = u < 0.22 ? smootherstep(u / 0.22)
        : u > 0.76 ? 1 - smootherstep((u - 0.76) / 0.24) : 1;
    }
    this.inspectBlend = damp(this.inspectBlend, insTarget, 8, dt);

    if (this.meleeT >= 0) { this.meleeT += dt; if (this.meleeT > 0.62) this.meleeT = -1; }
    if (this.throwT >= 0) { this.throwT += dt; if (this.throwT > 0.82) this.throwT = -1; }
    if (this.triggerT >= 0) { this.triggerT += dt; if (this.triggerT > 0.10) this.triggerT = -1; }
    if (this.cycleT >= 0) { this.cycleT += dt; if (this.cycleT > this.cycleLen) this.cycleT = -1; }
    if (this.pumpT >= 0) { this.pumpT += dt; if (this.pumpT > this.pumpLen) this.pumpT = -1; }
    if (this.boltT >= 0) { this.boltT += dt; if (this.boltT > this.boltLen) this.boltT = -1; }

    // Idle-out inspect trigger — pure polish, and exactly what a critic notices.
    if (this.action === 'idle' && this.idleTime > 12 && !s.airborne
      && (s.speed01 || 0) < 0.02 && (s.adsFactor || 0) < 0.02) {
      this.startInspect();
      this.idleTime = 0;
    }
    if ((s.speed01 || 0) > 0.05 || (s.adsFactor || 0) > 0.05 || s.firing) {
      this.idleTime = 0;
      if (this.action === 'inspect') { this.action = 'idle'; this.actionT = 0; }
    }
  }

  /* ------------------------------------------------------------------- pose */

  _stateKey(s) {
    if (s.mantling) return 'mantle';
    if (s.sliding) return 'slide';
    if (s.tacSprint) return 'tacSprint';
    if (s.sprinting) return 'sprint';
    if (s.airborne) return 'air';
    if (s.crouched) return 'crouch';
    return 'hip';
  }

  _readPose(poses, key, outP, outQ) {
    const p = (poses && (poses[key] || poses.hip)) || null;
    if (!p) { outP.set(0.16, -0.14, -0.30); outQ.identity(); return; }
    outP.set(p.p[0], p.p[1], p.p[2]);
    _e.set(p.r[0], p.r[1], p.r[2], 'XYZ');
    outQ.setFromEuler(_e);
  }

  _updatePose(dt, s, ads, def) {
    const poses = def.pose;

    // ---- base (hip-family) pose, chosen by movement state -----------------
    this._readPose(poses, this._stateKey(s), this._targetPos, this._targetQuat);

    // ---- lowered (weapon switch) blends over the base ---------------------
    if (this.lowerBlend > 0.001) {
      this._readPose(poses, 'lowered', _v, _q);
      this._targetPos.lerp(_v, this.lowerBlend);
      this._targetQuat.slerp(_q, this.lowerBlend);
    }
    // ---- inspect flourish ------------------------------------------------
    if (this.inspectBlend > 0.001) {
      this._readPose(poses, 'inspect', _v, _q);
      // A slow rotate-and-examine on top of the inspect pose: the weapon turns
      // to show its left side, then its top, over the hold.
      const u = this.action === 'inspect' ? clamp01(this.actionT / this.actionLen) : 0;
      const swing = Math.sin(u * Math.PI * 2) * 0.42;
      const tip = Math.sin(u * Math.PI * 3.1 + 0.7) * 0.18;
      _e.set(tip, swing, swing * 0.35, 'XYZ');
      _q2.setFromEuler(_e);
      _q.multiply(_q2);
      this._targetPos.lerp(_v, this.inspectBlend);
      this._targetQuat.slerp(_q, this.inspectBlend);
    }

    // Spring the base pose so a state change (sprint -> walk) eases rather
    // than snapping. Rate is deliberately high: weapon poses should feel
    // responsive, unlike the sway which should feel heavy.
    if (!this._poseInit) {
      this._basePos.copy(this._targetPos);
      this._baseQuat.copy(this._targetQuat);
      this._poseInit = true;
    } else {
      const rate = s.mantling || s.sliding ? 12 : 9;
      const k = 1 - Math.exp(-rate * dt);
      this._basePos.lerp(this._targetPos, k);
      this._baseQuat.slerp(this._targetQuat, k);
    }

    // ---- ADS blend -------------------------------------------------------
    const adsPose = this.model.adsPose;
    // ADS is not linear in time: ease the SPATIAL blend harder than the
    // player's own adsFactor so the sight snaps to centre near the end of the
    // transition instead of drifting into it.
    const ak = smoothstep(ads) * 0.35 + ads * 0.65;
    if (adsPose && ak > 0.0005) {
      this._posePos.copy(this._basePos).lerp(adsPose.pos, ak);
      this._poseQuat.copy(this._baseQuat).slerp(adsPose.quat, ak);
    } else {
      this._posePos.copy(this._basePos);
      this._poseQuat.copy(this._baseQuat);
    }

    // ---- reload / melee / throw offsets, in the WEAPON's own frame --------
    let ox = 0, oy = 0, oz = 0, rx = 0, ry = 0, rz = 0;
    if (this.timeline && this.timeline.pose) {
      sampleTrack(this.timeline.pose, this.actionT, _trackA);
      // A reload while aiming still has to leave the shoulder, but less far.
      const scale = lerp(1, 0.72, ads);
      ox += _trackA.px * scale; oy += _trackA.py * scale; oz += _trackA.pz * scale;
      rx += _trackA.rx * scale; ry += _trackA.ry * scale; rz += _trackA.rz * scale;
    }
    if (this.meleeT >= 0) {
      // Fast, asymmetric swing: 38% wind-up, 22% strike, 40% recover.
      const u = this.meleeT / 0.62;
      let w;
      if (u < 0.38) w = -smootherstep(u / 0.38) * 0.34;
      else if (u < 0.60) w = lerp(-0.34, 1, smoothstep((u - 0.38) / 0.22));
      else w = (1 - smootherstep((u - 0.60) / 0.40));
      ox += w * -0.075; oy += w * 0.020; oz += w * -0.090;
      rx += w * -0.30; ry += w * 0.95; rz += w * -0.85;
    }
    if (this.throwT >= 0) {
      const u = this.throwT / 0.82;
      const w = u < 0.42 ? smootherstep(u / 0.42) : 1 - smootherstep((u - 0.42) / 0.58);
      oy += w * -0.075; oz += w * 0.055; rx += w * 0.50; ry += w * -0.30;
    }

    if (ox || oy || oz) {
      _v.set(ox, oy, oz).applyQuaternion(this._poseQuat);
      this._posePos.add(_v);
    }
    if (rx || ry || rz) {
      _e.set(rx, ry, rz, 'XYZ');
      _q.setFromEuler(_e);
      this._poseQuat.multiply(_q);
    }

    this.poseNode.position.copy(this._posePos);
    this.poseNode.quaternion.copy(this._poseQuat);
  }

  /* ------------------------------------------------------------ root layers */

  _updateRootLayers(dt, s, ads) {
    const invDt = 1 / Math.max(dt, 1e-3);

    // ---- LAYER: look-lag (the signature FPS motion) -----------------------
    // Target proportional to look ANGULAR VELOCITY, clamped, then chased by a
    // critically-damped spring. Position AND rotation lag together; because the
    // pivot is the eye and the muzzle is far from it, the muzzle trails much
    // further than the stock. No extra nodes required.
    const lagGain = lerp(1.0, 0.22, ads);          // hard damping while aiming
    const maxLag = 0.115 * lagGain;
    const yawRate = clamp((s.lookDX || 0) * invDt, -14, 14);
    const pitchRate = clamp((s.lookDY || 0) * invDt, -14, 14);
    const tYaw = clamp(-yawRate * 0.028 * lagGain, -maxLag, maxLag);
    const tPitch = clamp(-pitchRate * 0.024 * lagGain, -maxLag, maxLag);
    const smooth = lerp(0.145, 0.085, ads);
    this.lagYaw = spring(this.lagYaw, this.lagYawV, tYaw, smooth, dt); this.lagYawV = _sp.vel;
    this.lagPitch = spring(this.lagPitch, this.lagPitchV, tPitch, smooth, dt); this.lagPitchV = _sp.vel;
    // Translational lag, a third of the rotational and on the opposite sign, so
    // the weapon slides in the frame as well as swinging.
    const tX = clamp(yawRate * 0.0055 * lagGain, -0.028, 0.028);
    const tY = clamp(pitchRate * 0.0045 * lagGain, -0.024, 0.024);
    this.lagX = spring(this.lagX, this.lagXV, tX, smooth * 1.25, dt); this.lagXV = _sp.vel;
    this.lagY = spring(this.lagY, this.lagYV, tY, smooth * 1.25, dt); this.lagYV = _sp.vel;

    // ---- LAYER: idle sway (multi-frequency, breathing-driven) --------------
    // Four incommensurate frequencies so it never visibly repeats. Amplitude
    // scales with breathing effort and is crushed to near zero while aiming —
    // sway you cannot control is frustrating, sway you can feel is alive.
    const breath = clamp01(s.breath01 === undefined ? 0.35 : s.breath01);
    const holdB = clamp01(s.holdBreath01 || 0);
    let swayAmp = lerp(0.0085, 0.0165, breath) * lerp(1, 0.16, ads);
    swayAmp *= lerp(1, 0.16, holdB);
    const t = this.time;
    const sx = noise1(t * 0.43) * 0.6 + noise1(t * 1.13 + 7.1) * 0.3 + noise1(t * 2.37 + 19.3) * 0.1;
    const sy = noise1(t * 0.37 + 41.7) * 0.6 + noise1(t * 0.97 + 3.3) * 0.3 + noise1(t * 2.11 + 27.9) * 0.1;
    const sz = noise1(t * 0.29 + 61.1) * 0.7 + noify(t * 0.83 + 13.7) * 0.3;
    const swayRotX = sy * swayAmp * 1.5;
    const swayRotY = sx * swayAmp * 1.9;
    const swayRotZ = sz * swayAmp * 0.9;
    const swayPosX = sx * swayAmp * 0.22;
    const swayPosY = sy * swayAmp * 0.18;
    // A slow breathing rise-and-fall on top, phase-locked to a 0.26 Hz cycle.
    const bp = Math.sin(t * TAU * 0.26);
    const breathe = bp * lerp(0.0016, 0.0042, breath) * lerp(1, 0.20, Math.max(ads * 0.85, holdB));

    // ---- LAYER: walk / run bob (phase-locked to the stride) ----------------
    // Phase comes from the player's own bob phase where available, so the
    // weapon and the camera cannot desync — one cycle is two footfalls.
    const targetAmp = clamp01(s.speed01 || 0) * lerp(1, 0.30, ads)
      * (s.sliding ? 0.2 : 1) * (s.airborne ? 0.15 : 1);
    this.bobAmp = damp(this.bobAmp, targetAmp, s.airborne ? 5 : 8, dt);
    if (s.bobPhase !== undefined && Number.isFinite(s.bobPhase)) this.bobPhase = s.bobPhase;
    else this.bobPhase += dt * (2 + 8 * targetAmp);
    const p = this.bobPhase;
    const sprintK = s.sprinting ? 1.55 : 1.0;
    const bobA = this.bobAmp * sprintK;
    // Figure-8: x on the stride, y at double rate. The weapon's version is
    // larger and lags the camera's, which is what stops it looking welded on.
    const bobX = Math.sin(p) * 0.0128 * bobA;
    const bobY = -Math.abs(Math.sin(p * 2)) * 0.0092 * bobA + 0.0028 * bobA;
    const bobRZ = Math.sin(p) * 0.0165 * bobA;
    const bobRX = Math.sin(p * 2 + 0.5) * 0.0125 * bobA;
    const bobRY = Math.sin(p + 1.1) * 0.0135 * bobA;

    // ---- LAYER: per-step vertical bounce (impulse, springs out) ------------
    this.stepBounce = spring(this.stepBounce, this.stepBounceV, 0, 0.135, dt);
    this.stepBounceV = _sp.vel;
    // ---- LAYER: landing dip ----------------------------------------------
    this.landDip = spring(this.landDip, this.landDipV, 0, 0.20, dt);
    this.landDipV = _sp.vel;

    // ---- compose ---------------------------------------------------------
    this.vmRoot.position.set(
      this.lagX + swayPosX + bobX,
      this.lagY + swayPosY + bobY + breathe + this.stepBounce - this.landDip,
      0
    );
    _e.set(
      this.lagPitch + swayRotX + bobRX - this.landDip * 1.6,
      this.lagYaw + swayRotY + bobRY,
      swayRotZ + bobRZ + this.lagYaw * 0.35,
      'XYZ'
    );
    this.vmRoot.quaternion.setFromEuler(_e);
  }

  /** Called from the `player:footstep` handler — a real impulse per footfall. */
  onFootstep(running) {
    this.stepBounceV -= (running ? 0.052 : 0.028);
  }

  onLand(impact01) {
    const i = clamp01(impact01);
    this.landDipV += i * 0.30;
  }

  /* ------------------------------------------------------------------- kick */

  _updateKick(dt, ads) {
    // Recovery is deliberately fast and slightly under-damped: the overshoot
    // past zero on the way back is what reads as a spring-loaded mechanism.
    const back = lerp(0.052, 0.040, ads);
    const rot = lerp(0.062, 0.050, ads);
    this.kickZ = spring(this.kickZ, this.kickZV, 0, back, dt); this.kickZV = _sp.vel;
    this.kickX = spring(this.kickX, this.kickXV, 0, 0.075, dt); this.kickXV = _sp.vel;
    this.kickY = spring(this.kickY, this.kickYV, 0, 0.075, dt); this.kickYV = _sp.vel;
    this.kickPitch = spring(this.kickPitch, this.kickPitchV, 0, rot, dt); this.kickPitchV = _sp.vel;
    this.kickYaw = spring(this.kickYaw, this.kickYawV, 0, rot * 1.1, dt); this.kickYawV = _sp.vel;
    this.kickRoll = spring(this.kickRoll, this.kickRollV, 0, rot * 1.3, dt); this.kickRollV = _sp.vel;

    this.kickNode.position.set(this.kickX, this.kickY, this.kickZ);
    _e.set(this.kickPitch, this.kickYaw, this.kickRoll, 'XYZ');
    this.kickNode.quaternion.setFromEuler(_e);
  }

  /* -------------------------------------------------------------- mechanisms */

  /**
   * Bolt / slide / pump / trigger / dust cover / magazine.
   * A visible mechanical action per shot is a massive quality tell, and it costs
   * one Object3D transform per part.
   */
  _updateMechanisms(dt, s) {
    const parts = this.model.parts || {};

    // --- reciprocating action ------------------------------------------
    let cycle = 0;
    if (this.cycleT >= 0) {
      const u = this.cycleT / this.cycleLen;
      // 32% travelling back (near-linear, it is violent), 68% returning.
      cycle = u < 0.32 ? smoothstep(u / 0.32) : 1 - smootherstep((u - 0.32) / 0.68);
    }
    if (this.boltHeld > 0) cycle = Math.max(cycle, 1);
    // reload bolt-pull overrides
    let liftAmount = 0;
    if (this.boltT >= 0) {
      // Bolt-action cycle: lift, draw, dwell, push, close.
      const u = this.boltT / this.boltLen;
      if (u < 0.14) { liftAmount = smootherstep(u / 0.14); cycle = 0; }
      else if (u < 0.42) { liftAmount = 1; cycle = smootherstep((u - 0.14) / 0.28); }
      else if (u < 0.58) { liftAmount = 1; cycle = 1; }
      else if (u < 0.86) { liftAmount = 1; cycle = 1 - smootherstep((u - 0.58) / 0.28); }
      else { liftAmount = 1 - smootherstep((u - 0.86) / 0.14); cycle = 0; }
    }
    this._applyParts(cycle, liftAmount);

    // --- pump forend ---------------------------------------------------
    if (parts.pump) {
      let pu = 0;
      if (this.pumpT >= 0) {
        const u = this.pumpT / this.pumpLen;
        // 40% back (fast, the shooter racks it), 60% forward (the spring and the
        // hand together). Asymmetric on purpose: a symmetric pump reads as a
        // slider being dragged rather than as an action being worked.
        pu = u < 0.40 ? smoothstep(u / 0.40) : 1 - smootherstep((u - 0.40) / 0.60);
      }
      const base = parts.pump.userData.basePos
        || (parts.pump.userData.basePos = parts.pump.position.clone());
      const tr = parts.pump.userData.travel;
      parts.pump.position.z = base.z + (tr ? tr.z : 0.078) * pu;
      if (parts.bolt && parts.bolt.userData.travel) {
        // The bolt is driven by the action bars, so it follows the forend
        // exactly — that mechanical linkage is the whole look of a pump gun.
        const bb = parts.bolt.userData.basePos
          || (parts.bolt.userData.basePos = parts.bolt.position.clone());
        parts.bolt.position.z = bb.z + parts.bolt.userData.travel.z * pu;
      }
      this._pumpAmount = pu;
    }

    // --- trigger -------------------------------------------------------
    if (parts.trigger) {
      const ud = parts.trigger.userData;
      let tu = 0;
      if (this.triggerT >= 0) {
        const u = this.triggerT / 0.10;
        tu = u < 0.35 ? u / 0.35 : 1 - (u - 0.35) / 0.65;
      }
      tu = clamp01(tu);
      if (ud.slide) parts.trigger.position.z = (parts.trigger.userData.baseZ !== undefined
        ? parts.trigger.userData.baseZ : (parts.trigger.userData.baseZ = parts.trigger.position.z))
        + ud.slide * tu;
      else parts.trigger.rotation.x = -(ud.pull || 0.30) * tu;
    }

    // --- dust cover ----------------------------------------------------
    if (parts.dust) {
      this.dustOpen = damp(this.dustOpen, this.boltHeld > 0 ? 1 : (this.cycleT >= 0 ? 1 : 0), 6, dt);
      parts.dust.rotation.z = -this.dustOpen * 1.55 * (parts.dust.position.x < 0 ? -1 : 1);
    }

    // --- magazine + loose shell (reload tracks) -------------------------
    if (parts.mag) {
      const base = parts.mag.userData.basePos
        || (parts.mag.userData.basePos = parts.mag.position.clone());
      const baseRot = parts.mag.userData.baseRot
        || (parts.mag.userData.baseRot = parts.mag.rotation.clone());
      if (this.timeline && this.timeline.mag) {
        sampleTrack(this.timeline.mag, this.actionT, _trackB);
        parts.mag.position.set(base.x + _trackB.px, base.y + _trackB.py, base.z + _trackB.pz);
        parts.mag.rotation.set(baseRot.x + _trackB.rx, baseRot.y + _trackB.ry, baseRot.z + _trackB.rz);
        parts.mag.visible = !this.magHidden;
      } else if (parts.mag.position.distanceToSquared(base) > 1e-9) {
        parts.mag.position.copy(base);
        parts.mag.rotation.copy(baseRot);
        parts.mag.visible = !this.magHidden;
      }
    }
    if (parts.shell) {
      if (this.timeline && this.timeline.shell) {
        const base = parts.shell.userData.basePos
          || (parts.shell.userData.basePos = parts.shell.position.clone());
        sampleTrack(this.timeline.shell, this.actionT, _trackB);
        parts.shell.position.set(base.x + _trackB.px, base.y + _trackB.py, base.z + _trackB.pz);
        parts.shell.visible = !_trackB.hide;
      } else if (parts.shell.visible) {
        parts.shell.visible = false;
      }
    }

    // --- support hand: reload track + a sprint tuck --------------------
    const hands = this.model.hands;
    if (hands && hands.left && hands.left.userData.restPos) {
      const rp = hands.left.userData.restPos;
      const rq = hands.left.userData.restQuat;
      if (this.timeline && this.timeline.handL) {
        sampleTrack(this.timeline.handL, this.actionT, _trackB);
        hands.left.position.set(rp.x + _trackB.px, rp.y + _trackB.py, rp.z + _trackB.pz);
        _e.set(_trackB.rx, _trackB.ry, _trackB.rz, 'XYZ');
        _q.setFromEuler(_e);
        hands.left.quaternion.copy(rq).multiply(_q);
      } else if (parts.pump && this.pumpT >= 0) {
        // The support hand rides the forend through the pump cycle — the whole
        // reason the pump animation reads as mechanical rather than as a slider.
        const tr = (parts.pump.userData.travel ? parts.pump.userData.travel.z : 0.078)
          * (this._pumpAmount || 0);
        hands.left.position.set(rp.x, rp.y, rp.z + tr);
        hands.left.quaternion.copy(rq);
      } else {
        hands.left.position.lerp(rp, 1 - Math.exp(-14 * dt));
        hands.left.quaternion.slerp(rq, 1 - Math.exp(-14 * dt));
      }
    }
    void s;
  }

  /** Push the bolt/charging-handle/bolt-lift state onto the parts. */
  _applyParts(cycle01, lift01) {
    const parts = this.model.parts || {};
    const b = parts.bolt;
    if (b && b.userData.travel && !parts.pump) {
      const base = b.userData.basePos || (b.userData.basePos = b.position.clone());
      const tr = b.userData.travel;
      b.position.set(base.x + tr.x * cycle01, base.y + tr.y * cycle01, base.z + tr.z * cycle01);
      if (b.userData.lift) b.rotation.z = -b.userData.lift * lift01;
    }
    const ch = parts.charging;
    if (ch && ch.userData.travel) {
      const base = ch.userData.basePos || (ch.userData.basePos = ch.position.clone());
      const tr = ch.userData.travel;
      ch.position.set(base.x + tr.x * cycle01, base.y + tr.y * cycle01, base.z + tr.z * cycle01);
    }
    const sl = parts.slide;
    if (sl && sl.userData.travel) {
      const base = sl.userData.basePos || (sl.userData.basePos = sl.position.clone());
      const tr = sl.userData.travel;
      sl.position.set(base.x + tr.x * cycle01, base.y + tr.y * cycle01, base.z + tr.z * cycle01);
    }
  }

  /**
   * Refresh the viewmodel chain's world matrices FROM THE ROOT.
   *
   * `kickNode.updateMatrixWorld(true)` refreshes descendants but reuses the
   * PARENT's cached matrixWorld, so calling it alone silently reads whatever
   * vmRoot/poseNode were last frame — and on the very first frame reads
   * identity, which puts the muzzle, the tracer origin and the ejected casing
   * at the camera. Three.js only walks the graph inside `render()`, which runs
   * after this system, so the walk has to happen here.
   */
  _syncMatrices() {
    this.vmRoot.updateMatrixWorld(true);
  }

  /* ------------------------------------------------------------------ optic */

  /**
   * Drive the collimated reticle and the scope overlay. See the file header for
   * why the dot is positioned from the camera rather than parented to the sight.
   */
  _updateOptic(dt, s, ads) {
    const model = this.model;
    const cam = this.camera;
    if (!cam) return;

    // --- red dot ---------------------------------------------------------
    if (this.opticNode.visible && model.adsPose && model.reticle) {
      const pose = model.adsPose;
      // Sight axis and glass centre, taken through the CURRENT weapon
      // transform — so they include every animation layer above.
      this._syncMatrices();
      _v.copy(pose.ref).applyMatrix4(this.kickNode.matrixWorld);         // glass, scene space
      _v2.copy(pose.axis).transformDirection(this.kickNode.matrixWorld); // axis, scene space
      _v2.normalize();

      // dot = eye + axis * distance  ->  screen position depends only on the
      // axis direction, which is exactly what "collimated" means.
      const dist = 0.55;
      _v3.copy(cam.position).addScaledVector(_v2, dist);
      this.dotMesh.position.copy(_v3);
      // Face the camera so the quad is never seen edge-on.
      this.dotMesh.quaternion.copy(cam.quaternion);
      // The quad carries the halo too, so it is sized to the halo and the core
      // is a fraction of it — that keeps the dot's ANGULAR size fixed (2 MOA-ish)
      // independent of `dist`, which is what a collimated reticle does.
      const core = (model.reticle.size || 0.0022) * (dist / 0.14);
      this.dotMesh.scale.setScalar(core * 5.0);
      this._dotMat.uniforms.uCore.value = 0.5 / 5.0;

      // The optical WINDOW: perpendicular distance from the eye to the sight
      // axis line. Beyond the lens radius the dot is simply not visible, which
      // is the real behaviour and makes hip-fire framing read correctly.
      _v.sub(cam.position);                       // eye -> glass
      const along = _v.dot(_v2);
      _v.addScaledVector(_v2, -along);            // reject the axis component
      const perp = _v.length();
      const lensR = pose.lensR || 0.013;
      const window01 = 1 - smoothstep((perp - lensR * 0.55) / Math.max(1e-4, lensR * 0.55));
      // Fade the dot in with ADS as well: an unaimed reflex sight is visible
      // but dim, and a full-brightness dot at the hip looks like a bug.
      const vis = clamp01(window01) * lerp(0.28, 1, ads);
      this._dotMat.uniforms.uOpacity.value = vis;
      this.dotMesh.visible = vis > 0.01;
    }

    // --- scope overlay ---------------------------------------------------
    const ov = this.scopeOverlay;
    if (ov && ov.visible) {
      const u = ov.material.uniforms;
      // Only present in the last third of the ADS transition: a scope that
      // fades in from 0% ADS shows the tube while the weapon is still at the
      // hip, which looks broken.
      const amount = clamp01((ads - 0.62) / 0.38);
      u.uAmount.value = amount;
      if (amount > 0.001) {
        const aspect = cam.aspect || 1.777;
        u.uAspect.value = aspect;
        // Plane sized to exactly fill the frustum at `d`.
        const d = 0.030;
        const h = 2 * d * Math.tan((cam.fov * Math.PI / 180) * 0.5);
        ov.scale.set(h * aspect, h, 1);
        _v.set(0, 0, -d).applyQuaternion(cam.quaternion).add(cam.position);
        ov.position.copy(_v);
        ov.quaternion.copy(cam.quaternion);

        // Scope shadow tracks how far the eye is off the optical axis.
        const pose = model.adsPose;
        if (pose) {
          this._syncMatrices();
          _v.copy(pose.ref).applyMatrix4(this.kickNode.matrixWorld).sub(cam.position);
          _v2.copy(pose.axis).transformDirection(this.kickNode.matrixWorld).normalize();
          const along = _v.dot(_v2);
          _v.addScaledVector(_v2, -along);
          const perp = _v.length();
          const lensR = pose.lensR || 0.019;
          u.uShadow.value = clamp01(perp / Math.max(1e-4, lensR * 1.4)) * 0.9;
          // direction of the shadow in screen space
          _v3.copy(_v).applyQuaternion(_q.copy(cam.quaternion).invert());
          u.uShadowDir.value.set(-_v3.x, -_v3.y);
        }
        // Visible scope sway that grows as the held breath depletes.
        const hb = clamp01(s.holdBreath01 || 0);
        const fatigue = clamp01(s.breathFatigue01 === undefined ? 0 : s.breathFatigue01);
        const swayScale = lerp(0.0075, 0.0016, hb) * (1 + fatigue * 2.2);
        const t = this.time;
        u.uSway.value.set(
          (noise1(t * 0.61) * 0.7 + noise1(t * 1.7 + 5) * 0.3) * swayScale,
          (noise1(t * 0.53 + 33) * 0.7 + noise1(t * 1.4 + 11) * 0.3) * swayScale
        );
        u.uBreath.value = hb;
        // Mil-dot subtension scales with the real magnification, so the
        // reticle stays honest when the scoped FOV is retuned.
        const scopedFov = (this.def && this.def.ads && this.def.ads.scopedFov) || 16;
        u.uMil.value = clamp(0.055 * (16 / Math.max(4, scopedFov)), 0.02, 0.14);
      }
    }
    void dt;
  }

  /* =============================================================== helpers */

  /**
   * World-space position of a named mark (`muzzle`, `shellEject`, `magWell`).
   * The viewmodel scene is authored in VIEW space, so a point in it maps to the
   * world through the WORLD camera's matrix — not the viewmodel camera's.
   */
  getWorldPoint(name, out) {
    const m = this.model && this.model.marks && this.model.marks[name];
    if (!m) { out.set(0, 0, 0); return out; }
    this._syncMatrices();
    out.copy(m).applyMatrix4(this.kickNode.matrixWorld);
    const wc = this.ctx.camera;
    if (wc) { wc.updateMatrixWorld(); out.applyMatrix4(wc.matrixWorld); }
    return out;
  }

  /** World-space direction of a local direction, same space conversion. */
  getWorldDir(x, y, z, out) {
    this._syncMatrices();
    out.set(x, y, z).transformDirection(this.kickNode.matrixWorld);
    const wc = this.ctx.camera;
    if (wc) { wc.updateMatrixWorld(); out.transformDirection(wc.matrixWorld); }
    return out.normalize();
  }

  /**
   * World matrix at the muzzle, oriented down the bore — for the muzzle flash.
   * Allocation-free: `Matrix4.lookAt` wants a target POINT, so the direction is
   * added into a scratch vector rather than `dir.clone().add(pos)`, which would
   * allocate a Vector3 on every single shot.
   */
  getMuzzleMatrix(out) {
    this.getWorldPoint('muzzle', _v);
    this.getWorldDir(0, 0, -1, _v2);
    _v3.copy(_v).add(_v2);            // a point one metre down the bore
    _mUp.set(0, 1, 0);
    _m4.lookAt(_v, _v3, _mUp);
    out.copy(_m4);
    out.setPosition(_v);
    return out;
  }

  dispose() {
    if (this._disposed) return;
    this._disposed = true;
    for (const model of this.models.values()) {
      model.group.traverse((o) => {
        if (o.isMesh && o.geometry) { try { o.geometry.dispose(); } catch (e) { /* ignore */ } }
      });
      if (model.group.parent) model.group.parent.remove(model.group);
    }
    this.models.clear();
    if (this.scopeOverlay) {
      this.scopeOverlay.geometry.dispose();
      this.scopeOverlay.material.dispose();
      if (this.scopeOverlay.parent) this.scopeOverlay.parent.remove(this.scopeOverlay);
    }
    if (this.dotMesh) this.dotMesh.geometry.dispose();
    if (this._dotMat) this._dotMat.dispose();
    if (this.opticNode.parent) this.opticNode.parent.remove(this.opticNode);
    if (this.vmRoot.parent) this.vmRoot.parent.remove(this.vmRoot);
    if (this.mats && this.mats.dispose) this.mats.dispose();
  }
}

/** A second noise phase, so the roll axis of the idle sway never correlates. */
function noify(x) { return noise1(x * 1.37 + 91.3); }

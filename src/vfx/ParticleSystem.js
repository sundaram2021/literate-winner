// src/vfx/ParticleSystem.js — GPU particle engine.
//
// ARCHITECTURE
// ------------
// One draw call per particle *class*. Each class is a single `THREE.Mesh` whose
// geometry is an `InstancedBufferGeometry`: a unit quad plus seven per-instance
// attributes. The CPU writes spawn state ONCE and never touches the particle
// again; the vertex shader evaluates the trajectory analytically from age:
//
//     drag k > 0:  p(t) = p0 + (v0 - a/k)(1 - e^-kt)/k + (a/k)t
//     drag k = 0:  p(t) = p0 + v0 t + ½ a t²
//
// So a 4000-particle spark shower costs 4000 quads of vertex work and ZERO
// per-frame CPU work. The only per-frame CPU cost is uploading whatever range of
// the instance buffers was dirtied by spawns this frame (`addUpdateRange`), which
// for a burst is one contiguous sub-range.
//
// Classes opt in to features via #defines, so there is exactly one shader family
// and no runtime branching on uniforms:
//
//   STRETCH   velocity-stretched billboards (sparks, tracers, droplets)
//   LIT       wrapped-diffuse fake-sphere shading from the scene sun (smoke/dust)
//   SOFT      soft-particle depth fade against the scene depth buffer
//   FIELD     infinite wrap-around field around the camera (ambient dust motes)
//   LOOP      life fraction wraps forever instead of dying (ambient)
//   CPU_MODE  CPU owns position/velocity/age (bouncing sparks, collisions)
//
// Everything is premultiplied-alpha and uses CustomBlending, so "additive" and
// "alpha" are just two destination factors on the same shader.
//
// ALLOCATION: none after construction. `spawn()` writes floats into preallocated
// Float32Arrays through a ring buffer. There is no per-particle object anywhere.

import * as THREE from 'three';

/* -------------------------------------------------------------- attributes -- */
//  iPos   vec3   spawn position (world)                     — CPU_MODE: live position
//  iVel   vec3   spawn velocity (world)                     — CPU_MODE: live velocity
//  iLife  vec4   spawnTime, 1/lifetime, seed, drag          — CPU_MODE: x = age01
//  iSize  vec4   size at birth, size at death, stretch, spin
//  iColA  vec4   birth colour rgb, HDR intensity multiplier
//  iColB  vec4   death colour rgb, alpha multiplier
//  iMisc  vec4   atlas frame0, frameCount, roll, gravityScale

const VERT = /* glsl */ `
precision highp float;

attribute vec3 iPos;
attribute vec3 iVel;
attribute vec4 iLife;
attribute vec4 iSize;
attribute vec4 iColA;
attribute vec4 iColB;
attribute vec4 iMisc;

uniform float uTime;
uniform vec3  uGravity;
uniform vec2  uAtlas;
uniform float uSizeScale;
uniform float uFadeIn;
uniform float uFadeOut;
uniform float uFalloff;
uniform float uGrowCurve;
#ifdef FIELD
uniform vec3 uFieldCenter;
uniform vec3 uFieldSize;
uniform vec3 uSunDirW;
#endif

varying vec2  vUv;
varying vec4  vColor;
#ifdef LIT
varying vec2  vSph;
#endif
#if defined(SOFT)
varying float vViewZ;
#endif

void main() {
  float u;
  float t;
#ifdef CPU_MODE
  u = iLife.x;
  t = 0.0;
#else
  t = uTime - iLife.x;
  #ifdef LOOP
    u = fract(t * iLife.y);
    t = u / max(1e-5, iLife.y);
  #else
    u = t * iLife.y;
  #endif
#endif

  // Dead / unborn instances collapse behind the far plane: clipped before any
  // fragment work happens, which is why an idle 6000-cap class costs nothing.
  if (u < 0.0 || u >= 1.0 || iSize.x + iSize.y <= 0.0) {
    gl_Position = vec4(0.0, 0.0, 2.0, 1.0);
    vUv = vec2(0.0);
    vColor = vec4(0.0);
#ifdef LIT
    vSph = vec2(0.0);
#endif
#if defined(SOFT)
    vViewZ = 1.0;
#endif
    return;
  }

  vec3 p;
  vec3 vel;
#ifdef CPU_MODE
  p = iPos;
  vel = iVel;
#else
  vec3 acc = uGravity * iMisc.w;
  float k = iLife.w;
  if (k > 0.0025) {
    float e = exp(-k * t);
    vec3 term = iVel - acc / k;
    p = iPos + term * ((1.0 - e) / k) + (acc / k) * t;
    vel = term * e + acc / k;
  } else {
    p = iPos + iVel * t + 0.5 * acc * t * t;
    vel = iVel + acc * t;
  }
#endif

#ifdef FIELD
  // Infinite drifting field: wrap into a box that follows the camera, so a fixed
  // 6000-particle budget covers unbounded space. ('half' is a GLSL ES
  // reserved word - hence 'halfBox'.)
  vec3 halfBox = uFieldSize * 0.5;
  p = mod(p - uFieldCenter + halfBox, uFieldSize) - halfBox + uFieldCenter;
#endif

  float gu = pow(u, uGrowCurve);
  float sz = mix(iSize.x, iSize.y, gu) * uSizeScale;

  vec4 mv = modelViewMatrix * vec4(p, 1.0);
  vec2 corner = position.xy;

#ifdef STRETCH
  vec3 vv = (modelViewMatrix * vec4(vel, 0.0)).xyz;
  float lv = length(vv.xy);
  vec2 ax = lv > 1e-4 ? vv.xy / lv : vec2(0.0, 1.0);
  float speed = length(vv);
  float stretch = 1.0 + iSize.z * speed;
  vec2 off = vec2(-ax.y, ax.x) * (corner.x * sz)
           + ax * (corner.y * sz * stretch);
#else
  float roll = iMisc.z + iSize.w * t;
  float cr = cos(roll);
  float sr = sin(roll);
  vec2 off = vec2(corner.x * cr - corner.y * sr, corner.x * sr + corner.y * cr) * sz;
#endif

  mv.xy += off;
  gl_Position = projectionMatrix * mv;
#if defined(SOFT)
  vViewZ = -mv.z;
#endif

  // ---- flipbook UV ----
  float fi = floor(iMisc.x + floor(u * iMisc.y));
  float fx = mod(fi, uAtlas.x);
  float fy = floor(fi / uAtlas.x);
  vUv = (vec2(fx, fy) + uv) / uAtlas;

  // ---- colour + alpha envelope ----
  vec3 c = mix(iColA.rgb, iColB.rgb, u);
  float env = min(1.0, u / uFadeIn) * pow(1.0 - smoothstep(uFadeOut, 1.0, u), uFalloff);
  float alpha = env * iColB.w;

#ifdef FIELD
  // Motes are brightest where they sit inside a shaft: a slow banded noise
  // perpendicular to the sun direction fakes volumetric shafting for free.
  vec3 sp = p * 0.09;
  float band = sin(dot(sp, normalize(cross(uSunDirW, vec3(0.0, 1.0, 0.017)))) * 3.1
             + sin(dot(sp, uSunDirW) * 1.7) * 1.3);
  alpha *= 0.30 + 0.85 * smoothstep(-0.15, 0.95, band);
#endif

  vColor = vec4(c * iColA.w, alpha);
#ifdef LIT
  vSph = uv * 2.0 - 1.0;
#endif
}
`;

const FRAG = /* glsl */ `
precision highp float;

uniform sampler2D uMap;
#ifdef LIT
uniform vec3 uSunView;
uniform vec3 uSunColor;
uniform vec3 uAmbient;
#endif
#if defined(SOFT)
uniform sampler2D uDepth;
uniform vec2  uInvRes;
uniform float uSoftInv;
uniform float uNearFade;
#endif

varying vec2 vUv;
varying vec4 vColor;
#ifdef LIT
varying vec2 vSph;
#endif
#if defined(SOFT)
varying float vViewZ;
#endif

void main() {
  vec4 tex = texture2D(uMap, vUv);
  float a = tex.a * vColor.a;
  if (a < 0.0035) discard;

  vec3 col = tex.rgb * vColor.rgb;

#ifdef LIT
  // Treat the billboard as a sphere and wrap-light it. Smoke and dust are
  // forward-scattering media, so a hard N.L looks wrong — the wrapped term with
  // a squared response gives the bright rim / dark core that reads as volume.
  float r2 = dot(vSph, vSph);
  vec3 n = vec3(vSph, sqrt(max(0.0, 1.0 - min(1.0, r2))));
  float wrap = dot(n, uSunView) * 0.5 + 0.5;
  col *= uAmbient + uSunColor * (wrap * wrap * 1.25);
#endif

#if defined(SOFT)
  // Soft-particle depth fade. A hard intersection line where a puff meets a wall
  // is THE tell of cheap VFX, so every world-space alpha class fades out as it
  // approaches scene depth, and also fades right in front of the near plane so
  // you never eat a full-screen grey wall when a puff passes through your face.
  vec2 suv = gl_FragCoord.xy * uInvRes;
  float sceneZ = texture2D(uDepth, suv).r;
  // DepthResolve never writes 0 (it clamps to the near plane at minimum and the
  // far plane for sky), so 0 unambiguously means "no depth data bound yet" —
  // fail OPEN rather than making every particle invisible.
  if (sceneZ <= 0.0) sceneZ = 1.0e6;
  float f = clamp((sceneZ - vViewZ) * uSoftInv, 0.0, 1.0);
  f *= clamp((vViewZ - uNearFade) * 4.0, 0.0, 1.0);
  a *= f;
  if (a < 0.0035) discard;
#endif

  gl_FragColor = vec4(col * a, a);
}
`;

const FLOATS = { iPos: 3, iVel: 3, iLife: 4, iSize: 4, iColA: 4, iColB: 4, iMisc: 4 };
const _quadPos = new Float32Array([-0.5, -0.5, 0, 0.5, -0.5, 0, 0.5, 0.5, 0, -0.5, 0.5, 0]);
const _quadUv = new Float32Array([0, 0, 1, 0, 1, 1, 0, 1]);
const _quadIdx = new Uint16Array([0, 1, 2, 0, 2, 3]);

/* ------------------------------------------------------------------- group -- */

export class ParticleGroup {
  /**
   * @param {object} cfg
   *   name, capacity, texture, atlas:[cols,rows], blend:'add'|'alpha',
   *   lit, soft, stretch, field, loop, cpu, renderOrder,
   *   fadeIn, fadeOut, falloff, growCurve, softFade, gravity
   */
  constructor(cfg) {
    this.name = cfg.name;
    this.capacity = cfg.capacity | 0;
    this.cpu = !!cfg.cpu;
    this.loop = !!cfg.loop;
    this.field = !!cfg.field;
    this.soft = !!cfg.soft;

    this.head = 0;
    // `live` is the number of INSTANCES DRAWN, not the number alive. The ring
    // buffer fills 0..live-1 and expired instances collapse behind the far plane
    // in the vertex shader, so this is a high-water mark. `deadline` lets it be
    // reclaimed once every particle in the class has certainly expired, which
    // takes an idle class back to a literal zero-instance draw.
    this.live = 0;
    this.deadline = -1;
    this._lo = Infinity;
    this._hi = -Infinity;
    this.spawnedThisFrame = 0;

    const geo = new THREE.InstancedBufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(_quadPos, 3));
    geo.setAttribute('uv', new THREE.BufferAttribute(_quadUv, 2));
    geo.setIndex(new THREE.BufferAttribute(_quadIdx, 1));
    geo.instanceCount = 0;

    this.arrays = {};
    this.attribs = {};
    for (const key in FLOATS) {
      const n = FLOATS[key];
      const arr = new Float32Array(this.capacity * n);
      const at = new THREE.InstancedBufferAttribute(arr, n);
      at.setUsage(THREE.DynamicDrawUsage);
      geo.setAttribute(key, at);
      this.arrays[key] = arr;
      this.attribs[key] = at;
    }

    // Never culled: the bounding volume of an analytically-simulated system is
    // not knowable on the CPU without simulating it, which is the whole point.
    geo.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e6);

    const defines = {};
    if (cfg.stretch) defines.STRETCH = '';
    if (cfg.lit) defines.LIT = '';
    if (cfg.soft) defines.SOFT = '';
    if (cfg.field) defines.FIELD = '';
    if (cfg.loop) defines.LOOP = '';
    if (cfg.cpu) defines.CPU_MODE = '';

    const uniforms = {
      uMap: { value: cfg.texture || null },
      uTime: { value: 0 },
      uGravity: { value: cfg.gravity || new THREE.Vector3(0, -22, 0) },
      uAtlas: { value: new THREE.Vector2(cfg.atlas ? cfg.atlas[0] : 1, cfg.atlas ? cfg.atlas[1] : 1) },
      uSizeScale: { value: 1 },
      uFadeIn: { value: cfg.fadeIn ?? 0.08 },
      uFadeOut: { value: cfg.fadeOut ?? 0.45 },
      uFalloff: { value: cfg.falloff ?? 1.4 },
      uGrowCurve: { value: cfg.growCurve ?? 0.55 },
    };
    if (cfg.lit) {
      uniforms.uSunView = { value: new THREE.Vector3(0, 0, 1) };
      uniforms.uSunColor = { value: new THREE.Color(1, 0.85, 0.7) };
      uniforms.uAmbient = { value: new THREE.Color(0.30, 0.33, 0.38) };
    }
    if (cfg.soft) {
      uniforms.uDepth = { value: null };
      uniforms.uInvRes = { value: new THREE.Vector2(1 / 1280, 1 / 720) };
      uniforms.uSoftInv = { value: 1 / (cfg.softFade ?? 0.55) };
      uniforms.uNearFade = { value: cfg.nearFade ?? 0.35 };
    }
    if (cfg.field) {
      uniforms.uFieldCenter = { value: new THREE.Vector3() };
      uniforms.uFieldSize = { value: new THREE.Vector3(80, 26, 80) };
      uniforms.uSunDirW = { value: new THREE.Vector3(0.4, 0.5, 0.76) };
    }

    const mat = new THREE.ShaderMaterial({
      name: 'vfx.' + cfg.name,
      defines,
      uniforms,
      vertexShader: VERT,
      fragmentShader: FRAG,
      transparent: true,
      depthTest: true,
      depthWrite: false,
      blending: THREE.CustomBlending,
      blendSrc: THREE.OneFactor,
      blendDst: cfg.blend === 'add' ? THREE.OneFactor : THREE.OneMinusSrcAlphaFactor,
      blendEquation: THREE.AddEquation,
      side: THREE.DoubleSide,
      // CRITICAL: three renders a DoubleSide *transparent* material in TWO passes
      // (back faces then front faces). For a particle system that silently
      // doubles every draw call and all of the fill rate. Billboards need no such
      // thing, so force the single pass.
      forceSinglePass: true,
      // World renders into a HalfFloat target, and three applies NoToneMapping
      // whenever the destination is a render target — so these HDR values reach
      // the bloom threshold (0.9) intact and FilmPass does the ACES transform.
      toneMapped: false,
    });

    this.uniforms = uniforms;
    this.material = mat;
    this.mesh = new THREE.Mesh(geo, mat);
    this.mesh.name = 'vfx.' + cfg.name;
    this.mesh.frustumCulled = false;
    this.mesh.matrixAutoUpdate = false;
    this.mesh.renderOrder = cfg.renderOrder ?? 10;
    this.geometry = geo;
  }

  /** Next ring-buffer slot. Oldest particle is silently overwritten. */
  alloc() {
    const i = this.head;
    this.head = this.head + 1 === this.capacity ? 0 : this.head + 1;
    if (this.live < this.capacity) this.live++;
    if (i < this._lo) this._lo = i;
    if (i > this._hi) this._hi = i;
    this.spawnedThisFrame++;
    return i;
  }

  /** Mark a slot dirty without allocating a new one (CPU-simulated classes). */
  touch(i) {
    if (i < this._lo) this._lo = i;
    if (i > this._hi) this._hi = i;
  }

  markAllDirty() {
    this._lo = 0;
    this._hi = this.capacity - 1;
  }

  /** Flush dirty ranges to the GPU. Called once per frame by ParticleSystem. */
  flush() {
    this.spawnedThisFrame = 0;
    this.geometry.instanceCount = this.live;
    if (this._hi < this._lo) return;
    const start = this._lo;
    const count = this._hi - this._lo + 1;
    for (const key in FLOATS) {
      const n = FLOATS[key];
      const at = this.attribs[key];
      at.clearUpdateRanges();
      at.addUpdateRange(start * n, count * n);
      at.needsUpdate = true;
    }
    this._lo = Infinity;
    this._hi = -Infinity;
  }

  clear() {
    for (const key in FLOATS) this.arrays[key].fill(0);
    this.head = 0;
    this.live = 0;
    this.deadline = -1;
    this.markAllDirty();
  }

  dispose() {
    this.geometry.dispose();
    this.material.dispose();
  }
}

/* ------------------------------------------------------------------ system -- */

const _sunView = new THREE.Vector3();
const _m4 = new THREE.Matrix4();

export class ParticleSystem {
  /**
   * @param {THREE.Scene} scene   scene the particle meshes are added to
   * @param {object} opts         { gravity, softDefault }
   */
  constructor(scene, opts = {}) {
    this.scene = scene;
    this.groups = new Map();
    this.order = [];
    this.time = 0;
    this.gravity = opts.gravity || new THREE.Vector3(0, -22, 0);
    this.sizeScale = 1;
    this._depthTexture = null;
    this._invRes = new THREE.Vector2(1 / 1280, 1 / 720);
  }

  add(cfg) {
    const g = new ParticleGroup({ gravity: this.gravity, ...cfg });
    this.groups.set(cfg.name, g);
    this.order.push(g);
    this.scene.add(g.mesh);
    return g;
  }

  get(name) {
    return this.groups.get(name);
  }

  /** Total live particles across every class — reported by VFXSystem.stats(). */
  liveCount() {
    let n = 0;
    for (let i = 0; i < this.order.length; i++) n += this.order[i].live;
    return n;
  }

  capacityCount() {
    let n = 0;
    for (let i = 0; i < this.order.length; i++) n += this.order[i].capacity;
    return n;
  }

  setSizeScale(s) {
    this.sizeScale = s;
    for (let i = 0; i < this.order.length; i++) this.order[i].uniforms.uSizeScale.value = s;
  }

  /** Depth target + resolution for every SOFT class. */
  setDepth(texture, bufW, bufH) {
    this._depthTexture = texture;
    this._invRes.set(1 / Math.max(1, bufW), 1 / Math.max(1, bufH));
    for (let i = 0; i < this.order.length; i++) {
      const g = this.order[i];
      if (!g.soft) continue;
      g.uniforms.uDepth.value = texture;
      g.uniforms.uInvRes.value.copy(this._invRes);
    }
  }

  /** Scene sun in VIEW space + its colour, for the LIT classes. */
  setLighting(camera, sunDirWorld, sunColor, ambient) {
    _m4.copy(camera.matrixWorld).invert();
    _sunView.copy(sunDirWorld).transformDirection(_m4);
    for (let i = 0; i < this.order.length; i++) {
      const u = this.order[i].uniforms;
      if (u.uSunView) {
        u.uSunView.value.copy(_sunView);
        if (sunColor) u.uSunColor.value.copy(sunColor);
        if (ambient) u.uAmbient.value.copy(ambient);
      }
      if (u.uSunDirW) u.uSunDirW.value.copy(sunDirWorld);
    }
  }

  update(dt) {
    this.time += dt;
    for (let i = 0; i < this.order.length; i++) {
      const g = this.order[i];
      g.uniforms.uTime.value = this.time;
      // Reclaim a fully-expired class back to zero drawn instances. Without this
      // a class that ever saturated its ring keeps submitting its full capacity
      // of (instantly-clipped) quads forever.
      if (!g.loop && !g.cpu && g.live > 0 && g.deadline >= 0 && this.time > g.deadline) {
        g.live = 0;
        g.head = 0;
        g.deadline = -1;
      }
      g.flush();
    }
  }

  clear() {
    for (let i = 0; i < this.order.length; i++) this.order[i].clear();
  }

  dispose() {
    for (let i = 0; i < this.order.length; i++) {
      const g = this.order[i];
      this.scene.remove(g.mesh);
      g.dispose();
    }
    this.groups.clear();
    this.order.length = 0;
  }
}

/* ------------------------------------------------------------------ writer -- */
/**
 * Zero-allocation spawn writer. Grab it once, point it at a group, and stamp
 * particles. Every setter returns `this` so a spawn is one expression with no
 * intermediate objects.
 */
export class Emitter {
  constructor() {
    this.g = null;
    this.i = 0;
    this.t = 0;
  }

  begin(group, time) {
    this.g = group;
    this.t = time;
    return this;
  }

  /** Claim a slot and zero the fields a caller might forget to set. */
  next() {
    const g = this.g;
    const i = g.alloc();
    this.i = i;
    const L = g.arrays.iLife;
    const S = g.arrays.iSize;
    const M = g.arrays.iMisc;
    const A = g.arrays.iColA;
    const B = g.arrays.iColB;
    const i4 = i * 4;
    L[i4] = this.t;
    L[i4 + 1] = 1;
    L[i4 + 2] = 0;
    L[i4 + 3] = 0;
    S[i4] = 1;
    S[i4 + 1] = 1;
    S[i4 + 2] = 0;
    S[i4 + 3] = 0;
    M[i4] = 0;
    M[i4 + 1] = 1;
    M[i4 + 2] = 0;
    M[i4 + 3] = 1;
    A[i4] = 1;
    A[i4 + 1] = 1;
    A[i4 + 2] = 1;
    A[i4 + 3] = 1;
    B[i4] = 1;
    B[i4 + 1] = 1;
    B[i4 + 2] = 1;
    B[i4 + 3] = 1;
    return this;
  }

  pos(x, y, z) {
    const a = this.g.arrays.iPos;
    const i3 = this.i * 3;
    a[i3] = x;
    a[i3 + 1] = y;
    a[i3 + 2] = z;
    return this;
  }

  vel(x, y, z) {
    const a = this.g.arrays.iVel;
    const i3 = this.i * 3;
    a[i3] = x;
    a[i3 + 1] = y;
    a[i3 + 2] = z;
    return this;
  }

  life(seconds, drag = 0, seed = 0) {
    const g = this.g;
    const end = this.t + seconds;
    if (end > g.deadline) g.deadline = end;
    const a = g.arrays.iLife;
    const i4 = this.i * 4;
    a[i4] = this.t;
    a[i4 + 1] = 1 / Math.max(1e-4, seconds);
    a[i4 + 2] = seed;
    a[i4 + 3] = drag;
    return this;
  }

  /** CPU_MODE only: normalised age written directly. */
  age01(u) {
    this.g.arrays.iLife[this.i * 4] = u;
    return this;
  }

  size(s0, s1, stretch = 0, spin = 0) {
    const a = this.g.arrays.iSize;
    const i4 = this.i * 4;
    a[i4] = s0;
    a[i4 + 1] = s1;
    a[i4 + 2] = stretch;
    a[i4 + 3] = spin;
    return this;
  }

  colA(r, g, b, hdr = 1) {
    const a = this.g.arrays.iColA;
    const i4 = this.i * 4;
    a[i4] = r;
    a[i4 + 1] = g;
    a[i4 + 2] = b;
    a[i4 + 3] = hdr;
    return this;
  }

  colB(r, g, b, alpha = 1) {
    const a = this.g.arrays.iColB;
    const i4 = this.i * 4;
    a[i4] = r;
    a[i4 + 1] = g;
    a[i4 + 2] = b;
    a[i4 + 3] = alpha;
    return this;
  }

  /** Colour from THREE.Color objects — used where a palette is precomputed. */
  colAC(c, hdr = 1) {
    return this.colA(c.r, c.g, c.b, hdr);
  }

  colBC(c, alpha = 1) {
    return this.colB(c.r, c.g, c.b, alpha);
  }

  misc(frame0, frameCount, roll = 0, gravityScale = 1) {
    const a = this.g.arrays.iMisc;
    const i4 = this.i * 4;
    a[i4] = frame0;
    a[i4 + 1] = frameCount;
    a[i4 + 2] = roll;
    a[i4 + 3] = gravityScale;
    return this;
  }
}

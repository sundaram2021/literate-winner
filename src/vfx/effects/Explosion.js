// src/vfx/effects/Explosion.js
//
// A single expanding orange ball always looks cheap. What makes an explosion feel
// powerful is LAYERING and TIMING — different elements with different lifetimes,
// speeds and colour behaviour, arriving in sequence over about 1.2 seconds:
//
//   t = 0        (1) single-frame white-hot HDR flash + a very bright, very short
//                    point light. This is the concussion. It must be over before
//                    the eye resolves it.
//   0 – 0.35 s   (2) fast-expanding fireball, 16-frame flipbook, colour ramp
//                    white -> yellow -> orange -> deep red -> black smoke, built
//                    from several offset puffs so the silhouette is lumpy
//   0.02 – 0.6 s (3) ground-hugging dust shockwave: a flat ring of puffs given
//                    almost purely horizontal velocity, expanding outward
//   0 – 3 s      (4) radial debris chunks as REAL PHYSICS BODIES that bounce and
//                    come to rest, plus GPU debris flecks for density
//   0.1 – 6 s    (5) smoke column that rises, cools (colour ramp to near-black),
//                    slows and disperses
//                (6) scorch decal, sized to the blast
//                (7) a shockwave shell — an expanding, rim-only additive sphere
//                    that reads as a pressure front — plus renderer shake and
//                    radial blur, since the post chain is not ours to modify
//
// Cost control: the whole sequence is ~110 particles at high quality, three
// lights, up to 8 rigid bodies and one decal. It is a burst, not a sustained load.

import * as THREE from 'three';
import { S, basis, cone } from './common.js';
import { PUFF, FIRE } from './atlas.js';
import { MASK } from '../../world/Physics.js';
import { LIGHT_LINEAR } from './LightPool.js';

const _p = new THREE.Vector3();
const _d = new THREE.Vector3();
const _up = new THREE.Vector3(0, 1, 0);
const _down = new THREE.Vector3(0, -1, 0);

/* ---------------------------------------------------- shockwave shell mesh -- */

const SHOCK_VERT = /* glsl */ `
precision highp float;
attribute vec4 iState;   // spawnTime, invLife, radius, strength
attribute vec3 iCenter;  // blast centre in world space
varying float vRim;
varying float vFade;
uniform float uTime;

void main() {
  float t = uTime - iState.x;
  float u = t * iState.y;
  if (u < 0.0 || u >= 1.0) {
    gl_Position = vec4(0.0, 0.0, 2.0, 1.0);
    vRim = 0.0; vFade = 0.0;
    return;
  }
  // Fast at first, decelerating — a real blast front loses speed to the air.
  float r = iState.z * (1.0 - pow(1.0 - u, 2.2));
  vec3 p = iCenter + normalize(position) * r;
  vec4 mv = modelViewMatrix * vec4(p, 1.0);
  gl_Position = projectionMatrix * mv;

  // Rim term: only the silhouette of the shell is visible, which is what a
  // refractive pressure front actually looks like. normalMatrix (three's
  // inverse-transpose of modelViewMatrix) is used rather than mat3(modelViewMatrix)
  // — matrix-from-matrix constructors are not legal in GLSL ES 1.00.
  vec3 nrm = normalize(normalMatrix * normalize(position));
  vec3 vdir = normalize(-mv.xyz);
  vRim = pow(1.0 - abs(dot(nrm, vdir)), 3.0);
  vFade = iState.w * (1.0 - u) * (1.0 - u) * smoothstep(0.0, 0.12, u);
}
`;

const SHOCK_FRAG = /* glsl */ `
precision highp float;
varying float vRim;
varying float vFade;
void main() {
  float a = vRim * vFade;
  if (a < 0.004) discard;
  // Faint warm-to-cool split across the front so it reads as a distortion band
  // rather than a glowing bubble.
  vec3 col = mix(vec3(0.55, 0.62, 0.78), vec3(1.0, 0.86, 0.62), vRim);
  gl_FragColor = vec4(col * a, a);
}
`;

class ShockwaveField {
  constructor(capacity = 6) {
    this.capacity = capacity;
    this.head = 0;
    this.live = 0;
    this.time = 0;

    const src = new THREE.IcosahedronGeometry(1, 3);
    const geo = new THREE.InstancedBufferGeometry();
    geo.setAttribute('position', src.getAttribute('position'));
    if (src.index) geo.setIndex(src.index);
    geo.instanceCount = 0;
    geo.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e6);

    this.arr = new Float32Array(capacity * 4);
    this.at = new THREE.InstancedBufferAttribute(this.arr, 4);
    this.at.setUsage(THREE.DynamicDrawUsage);
    geo.setAttribute('iState', this.at);

    this.ctr = new Float32Array(capacity * 3);
    this.atC = new THREE.InstancedBufferAttribute(this.ctr, 3);
    this.atC.setUsage(THREE.DynamicDrawUsage);
    geo.setAttribute('iCenter', this.atC);

    this.material = new THREE.ShaderMaterial({
      name: 'vfx.shockwave',
      uniforms: { uTime: { value: 0 } },
      vertexShader: SHOCK_VERT,
      fragmentShader: SHOCK_FRAG,
      transparent: true,
      depthTest: true,
      depthWrite: false,
      blending: THREE.CustomBlending,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.OneFactor,
      side: THREE.DoubleSide,
      forceSinglePass: true,
      toneMapped: false,
    });
    this.mesh = new THREE.Mesh(geo, this.material);
    this.mesh.name = 'vfx.shockwave';
    this.mesh.frustumCulled = false;
    this.mesh.matrixAutoUpdate = false;
    this.mesh.renderOrder = 11;
    this.geometry = geo;
    this._src = src;
  }

  fire(center, radius, strength) {
    const i = this.head;
    this.head = this.head + 1 === this.capacity ? 0 : this.head + 1;
    if (this.live < this.capacity) this.live++;
    const i4 = i * 4;
    this.arr[i4] = this.time;
    this.arr[i4 + 1] = 1 / 0.55;
    this.arr[i4 + 2] = radius;
    this.arr[i4 + 3] = strength;
    const i3 = i * 3;
    this.ctr[i3] = center.x;
    this.ctr[i3 + 1] = center.y;
    this.ctr[i3 + 2] = center.z;
    this.at.needsUpdate = true;
    this.atC.needsUpdate = true;
    return i;
  }

  update(dt) {
    this.time += dt;
    this.material.uniforms.uTime.value = this.time;
    this.geometry.instanceCount = this.live;
  }

  dispose() {
    this._src.dispose();
    this.geometry.dispose();
    this.material.dispose();
  }
}

/* -------------------------------------------------------------- explosions -- */

export class Explosions {
  constructor(ctx, ps, em, decals, lights, scene) {
    this.ctx = ctx;
    this.ps = ps;
    this.em = em;
    this.decals = decals;
    this.lights = lights;
    this.scene = scene;
    this.scale = 1;

    // Debris chunk pool: real rigid bodies with proxy Object3Ds, drawn as ONE
    // InstancedMesh so 40 tumbling chunks cost one draw call.
    this.chunkCap = 40;
    this.chunks = [];
    this._chunkMesh = null;
    this._chunkGeo = null;
    this._chunkMat = null;
    this._m4 = new THREE.Matrix4();

    // Deferred second-stage spawns (smoke column, late debris) so the sequence
    // is genuinely timed rather than all emitted on frame zero.
    this.pending = [];
    for (let i = 0; i < 12; i++) {
      this.pending.push({ active: false, t: 0, at: 0, stage: 0, x: 0, y: 0, z: 0, r: 1 });
    }

    this.shock = new ShockwaveField(6);

    this._onChunkRemoved = (body) => {
      const slot = body?.userData;
      if (!slot || slot.body !== body) return;
      slot.body = null;
      if (!this._chunkMesh) return;
      this._m4.identity().scale(S.a.set(0, 0, 0));
      this._chunkMesh.setMatrixAt(slot.slot, this._m4);
      this._chunkMesh.instanceMatrix.needsUpdate = true;
    };
  }

  init() {
    // Chunk geometry: a slightly irregular box, so chunks are not dice.
    const geo = new THREE.BoxGeometry(1, 1, 1, 1, 1, 1);
    const pos = geo.getAttribute('position');
    const rng = this.ctx?.rng;
    if (rng) {
      for (let i = 0; i < pos.count; i++) {
        pos.setXYZ(
          i,
          pos.getX(i) * (0.72 + rng() * 0.56),
          pos.getY(i) * (0.72 + rng() * 0.56),
          pos.getZ(i) * (0.72 + rng() * 0.56)
        );
      }
      geo.computeVertexNormals();
    }
    this._chunkGeo = geo;

    let mat = null;
    if (this.ctx?.materials?.get) {
      try {
        mat = this.ctx.materials.get('concrete_rough');
      } catch (e) {
        mat = null;
      }
    }
    if (!mat) mat = new THREE.MeshStandardMaterial({ color: 0x554f47, roughness: 0.92, metalness: 0 });
    this._chunkMat = mat;

    const mesh = new THREE.InstancedMesh(geo, mat, this.chunkCap);
    mesh.name = 'vfx.debrisChunks';
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    mesh.frustumCulled = false;
    mesh.castShadow = false;
    mesh.receiveShadow = true;
    mesh.count = this.chunkCap;
    for (let i = 0; i < this.chunkCap; i++) {
      this._m4.identity().scale(S.a.set(0, 0, 0));
      mesh.setMatrixAt(i, this._m4);
      this.chunks.push({ body: null, proxy: new THREE.Object3D(), half: 0.08, slot: i });
      this.chunks[i].proxy.matrixAutoUpdate = false;
    }
    mesh.instanceMatrix.needsUpdate = true;
    this.scene.add(mesh);
    this._chunkMesh = mesh;

    this.scene.add(this.shock.mesh);
  }

  setScale(s) {
    this.scale = s;
  }

  _schedule(stage, delay, x, y, z, r) {
    for (let i = 0; i < this.pending.length; i++) {
      const s = this.pending[i];
      if (s.active) continue;
      s.active = true;
      s.t = 0;
      s.at = delay;
      s.stage = stage;
      s.x = x;
      s.y = y;
      s.z = z;
      s.r = r;
      return;
    }
  }

  /**
   * @param {THREE.Vector3} point
   * @param {number} radius  blast radius in metres (grenade ~6)
   */
  spawn(point, radius = 6) {
    const rng = this.ctx?.rng;
    if (!rng || !point) return;
    const R = Math.max(1, radius);
    const k = R / 6; // 1 = grenade
    const t = this.ps.time;
    const em = this.em;

    // Ground contact: used to sit the dust ring and scorch on the actual floor
    // rather than at the detonation altitude.
    const phys = this.ctx?.physics;
    let groundY = point.y - 0.05;
    let groundN = _up;
    if (phys?.raycast) {
      _p.copy(point);
      const hit = phys.raycast(_p, _down, R * 0.9, MASK.WORLD);
      if (hit) {
        groundY = hit.point.y;
        groundN = hit.normal;
      }
    }

    /* ---------------------------------------- (1) white-hot flash + light --- */
    em.begin(this.ps.get('flare'), t);
    em.next()
      .pos(point.x, point.y, point.z)
      .vel(0, 0, 0)
      .life(0.055, 0)
      .size(R * 0.55, R * 1.15, 0, 0)
      .colA(1.0, 0.97, 0.90, 26.0)
      .colB(1.0, 0.72, 0.32, 1)
      .misc(PUFF.GLOW, 1, rng() * 6.28, 0);
    // A couple of hard spikes on top of the round flash: a detonation is not a
    // sphere, it is a shaped burst that finds the path of least resistance.
    for (let i = 0; i < 3; i++) {
      em.next()
        .pos(point.x, point.y, point.z)
        .vel(0, 0, 0)
        .life(0.07 + rng() * 0.05, 0)
        .size(R * 0.4, R * (1.3 + rng() * 0.9), 0, (rng() - 0.5) * 6)
        .colA(1.0, 0.92, 0.72, 14.0 + rng() * 10)
        .colB(1.0, 0.50, 0.14, 1)
        .misc(PUFF.FLARE, 1, rng() * 6.28, 0);
    }
    if (this.lights) {
      // Two lights: an extremely bright 70 ms concussion flash, and a dimmer,
      // longer, warmer glow that follows it as the fireball burns.
      this.lights.fire(point, 0xfff3d8, 900 * k * k, R * 4.2, 0.075, 9);
      this.lights.fire(point, 0xff8b2e, 170 * k * k, R * 3.0, 0.42, 8, LIGHT_LINEAR);
    }

    /* ---------------------------------------------------- (2) fireball ----- */
    const fireG = this.ps.get('fire');
    em.begin(fireG, t);
    const nFire = Math.max(4, Math.round(11 * this.scale));
    for (let i = 0; i < nFire; i++) {
      // Offset lobes: the silhouette must be lumpy. A single centred flipbook is
      // exactly the "one expanding ball" failure mode.
      cone(rng, _up, 1.55, S.a, 0.45, i === 0);
      const off = R * 0.16 * rng();
      const sp = (2.2 + rng() * 7.0) * k;
      const sz = R * (0.42 + rng() * 0.66);
      const late = i / nFire; // stagger the flipbook start so lobes desync
      em.next()
        .pos(point.x + S.a.x * off, point.y + S.a.y * off * 0.7, point.z + S.a.z * off)
        .vel(S.a.x * sp, S.a.y * sp * 0.8 + 1.4 * k, S.a.z * sp)
        .life(0.30 + rng() * 0.34, 5.5)
        .size(sz * 0.35, sz * 1.9, 0, (rng() - 0.5) * 2.2)
        .colA(1.0, 0.96, 0.88, 5.5 + rng() * 4.0)
        .colB(0.42, 0.16, 0.07, 1)
        .misc(FIRE.FRAME0 + Math.floor(late * 3), FIRE.FRAMES - 3, rng() * 6.28, -0.16);
    }

    /* ------------------------------------- (3) ground dust shockwave ring -- */
    const dustG = this.ps.get('dust');
    em.begin(dustG, t);
    const nRing = Math.max(8, Math.round(20 * this.scale));
    basis(_up);
    for (let i = 0; i < nRing; i++) {
      const a = (i / nRing) * Math.PI * 2 + rng() * 0.32;
      const ca = Math.cos(a);
      const sa = Math.sin(a);
      // Almost purely horizontal: a ground-hugging front, not a puff cloud.
      const sp = (7.5 + rng() * 7.0) * k;
      const sz = R * (0.20 + rng() * 0.22);
      em.next()
        .pos(point.x + ca * R * 0.12, groundY + 0.10 + rng() * 0.2, point.z + sa * R * 0.12)
        .vel(ca * sp, 0.5 + rng() * 1.0, sa * sp)
        .life(0.75 + rng() * 0.75, 2.9)
        .size(sz * 0.35, sz * 3.4, 0, (rng() - 0.5) * 1.4)
        .colA(0.70, 0.66, 0.60, 1.05)
        .colB(0.50, 0.48, 0.46, 0.55)
        .misc(PUFF.DUST0, PUFF.DUST_FRAMES, rng() * 6.28, 0.06);
    }

    /* -------------------------------------------- (4) debris: GPU flecks --- */
    em.begin(this.ps.get('debris'), t);
    const nFleck = Math.max(10, Math.round(34 * this.scale));
    for (let i = 0; i < nFleck; i++) {
      cone(rng, _up, 1.35, S.a, 0.4, i === 0);
      const sp = (6 + rng() * 20) * k;
      const sz = 0.018 + rng() * 0.055;
      em.next()
        .pos(point.x, point.y, point.z)
        .vel(S.a.x * sp, Math.abs(S.a.y) * sp * 0.9 + 3.0, S.a.z * sp)
        .life(1.1 + rng() * 1.5, 0.35)
        .size(sz, sz * 0.9, 0, (rng() - 0.5) * 30)
        .colA(0.40, 0.37, 0.34, 0.9)
        .colB(0.22, 0.20, 0.18, 1)
        .misc(PUFF.FLECK, 1, rng() * 6.28, 1);
    }
    // burning embers arcing away — a few, long-lived, HDR
    em.begin(this.ps.get('spark'), t);
    const nEmber = Math.max(6, Math.round(22 * this.scale));
    for (let i = 0; i < nEmber; i++) {
      cone(rng, _up, 1.25, S.a, 0.45, i === 0);
      const sp = (5 + rng() * 16) * k;
      em.next()
        .pos(point.x, point.y, point.z)
        .vel(S.a.x * sp, Math.abs(S.a.y) * sp + 2.5, S.a.z * sp)
        .life(0.7 + rng() * 1.6, 1.1)
        .size(0.030 + rng() * 0.040, 0.008, 0.007, 0)
        .colA(1.0, 0.62, 0.20, 7.0 + rng() * 6.0)
        .colB(0.85, 0.14, 0.03, 1)
        .misc(PUFF.STREAK, 1, 0, 1.0);
    }

    /* ------------------------------- (4b) debris: real physics chunks ------ */
    this._spawnChunks(point, R, k);

    /* -------------------------------------------- (5) rising smoke column -- */
    this._schedule(1, 0.10, point.x, point.y, point.z, R);
    this._schedule(2, 0.45, point.x, point.y, point.z, R);
    this._schedule(3, 1.05, point.x, point.y, point.z, R);

    /* ------------------------------------------------- (6) scorch decal ---- */
    if (this.decals) {
      _p.set(point.x, groundY, point.z);
      this.decals.place(_p, groundN, 'scorch', 0.55 + k * 0.55);
    }

    /* ------------------------- (7) shockwave + screen-space concussion ----- */
    this.shock.fire(point, R * 1.15, 0.55);
    const rend = this.ctx?.renderer;
    if (rend) {
      let dist = 10;
      if (rend.camera?.position) dist = Math.max(1.2, rend.camera.position.distanceTo(point));
      const fall = Math.min(1, (R * 2.4) / dist);
      rend.shake?.(0.5 + 2.2 * fall * fall, 0.55 + 0.4 * fall);
      rend.addRadialBlur?.(0.45 * fall, 5.0);
    }
  }

  _spawnChunks(point, R, k) {
    const phys = this.ctx?.physics;
    const rng = this.ctx.rng;
    if (!phys?.acquireBody || !phys.addBody) return;
    const n = Math.max(2, Math.round(7 * this.scale));
    for (let c = 0; c < n; c++) {
      const slot = this._freeChunk();
      if (!slot) break;
      const half = (0.045 + rng() * 0.085) * (0.7 + k * 0.5);
      const body = phys.acquireBody();
      body.setBox(half, half * (0.6 + rng() * 0.7), half * (0.7 + rng() * 0.6), 2.5 + rng() * 5);
      body.position.set(point.x, point.y + 0.05, point.z);
      cone(rng, _up, 1.1, S.a, 0.4, true);
      const sp = (5 + rng() * 13) * k;
      body.velocity.set(S.a.x * sp, Math.abs(S.a.y) * sp + 4.5, S.a.z * sp);
      body.angular.set(rng.gauss(0, 16), rng.gauss(0, 16), rng.gauss(0, 16));
      body.restitution = 0.22 + rng() * 0.16;
      body.friction = 0.72;
      body.rollFriction = 0.12;
      body.surface = 'concrete';
      body.kind = 'debris';
      body.persistent = false;
      body.lifetime = 9 + rng() * 5;
      body.collideBodies = false; // chunk-vs-chunk is invisible and not free
      slot.body = body;
      slot.half = half;
      slot.hx = half;
      slot.hy = body.half.y;
      slot.hz = body.half.z;
      // Prebound handler — a fresh closure per chunk would allocate on every
      // grenade, and this is the one place the physics system can recycle a body
      // out from under us (its own oldest-first eviction).
      body.userData = slot;
      body.onRemoved = this._onChunkRemoved;
      body.mesh = slot.proxy;
      phys.addBody(body);
    }
  }

  _freeChunk() {
    for (let i = 0; i < this.chunks.length; i++) if (!this.chunks[i].body) return this.chunks[i];
    // all busy: steal the oldest
    const phys = this.ctx?.physics;
    const victim = this.chunks[0];
    if (victim.body && phys?.removeBody) phys.removeBody(victim.body);
    victim.body = null;
    return victim;
  }

  /** Deferred stages: smoke column that rises, cools and disperses. */
  _runStage(s) {
    const rng = this.ctx.rng;
    const em = this.em;
    const t = this.ps.time;
    const R = s.r;
    const k = R / 6;
    const smokeG = this.ps.get('smoke');
    em.begin(smokeG, t);

    if (s.stage === 1) {
      // Hot, dark, fast-rising core of the column.
      const n = Math.max(4, Math.round(10 * this.scale));
      for (let i = 0; i < n; i++) {
        cone(rng, _up, 0.62, S.a, 0.5, i === 0);
        const sp = (2.6 + rng() * 3.4) * k;
        const sz = R * (0.30 + rng() * 0.40);
        em.next()
          .pos(s.x + (rng() - 0.5) * R * 0.3, s.y + 0.2 + rng() * R * 0.25, s.z + (rng() - 0.5) * R * 0.3)
          .vel(S.a.x * sp * 0.5, Math.abs(S.a.y) * sp + 1.4, S.a.z * sp * 0.5)
          .life(2.4 + rng() * 1.8, 0.85)
          .size(sz * 0.5, sz * 2.6, 0, (rng() - 0.5) * 0.8)
          .colA(0.30, 0.25, 0.22, 1.4)
          .colB(0.16, 0.15, 0.145, 0.62)
          .misc(PUFF.SMOKE0, PUFF.SMOKE_FRAMES, rng() * 6.28, -0.13);
      }
    } else if (s.stage === 2) {
      // Mid column: lighter, slower, wider. Buoyant (negative gravity scale).
      const n = Math.max(4, Math.round(9 * this.scale));
      for (let i = 0; i < n; i++) {
        cone(rng, _up, 0.85, S.a, 0.5, i === 0);
        const sp = (1.3 + rng() * 2.2) * k;
        const sz = R * (0.38 + rng() * 0.5);
        em.next()
          .pos(s.x + (rng() - 0.5) * R * 0.5, s.y + R * 0.25 + rng() * R * 0.4, s.z + (rng() - 0.5) * R * 0.5)
          .vel(S.a.x * sp * 0.6, Math.abs(S.a.y) * sp + 0.9, S.a.z * sp * 0.6)
          .life(3.4 + rng() * 2.4, 0.55)
          .size(sz * 0.6, sz * 2.9, 0, (rng() - 0.5) * 0.55)
          .colA(0.36, 0.34, 0.32, 1.15)
          .colB(0.26, 0.26, 0.27, 0.38)
          .misc(PUFF.SMOKE0, PUFF.SMOKE_FRAMES, rng() * 6.28, -0.09);
      }
    } else {
      // Dispersing cap: big, faint, drifting. Nearly free, and it is what keeps
      // the aftermath on screen for several seconds.
      const n = Math.max(3, Math.round(6 * this.scale));
      for (let i = 0; i < n; i++) {
        cone(rng, _up, 1.15, S.a, 0.5, i === 0);
        const sp = 0.7 + rng() * 1.5;
        const sz = R * (0.55 + rng() * 0.65);
        em.next()
          .pos(s.x + (rng() - 0.5) * R * 0.8, s.y + R * 0.55 + rng() * R * 0.5, s.z + (rng() - 0.5) * R * 0.8)
          .vel(S.a.x * sp, 0.55 + rng() * 0.7, S.a.z * sp)
          .life(4.5 + rng() * 3.0, 0.35)
          .size(sz * 0.8, sz * 3.2, 0, (rng() - 0.5) * 0.35)
          .colA(0.44, 0.43, 0.42, 1.0)
          .colB(0.36, 0.37, 0.39, 0.20)
          .misc(PUFF.SMOKE0, PUFF.SMOKE_FRAMES, rng() * 6.28, -0.05);
      }
    }
  }

  update(dt, alpha) {
    for (let i = 0; i < this.pending.length; i++) {
      const s = this.pending[i];
      if (!s.active) continue;
      s.t += dt;
      if (s.t >= s.at) {
        s.active = false;
        this._runStage(s);
      }
    }
    this.shock.update(dt);

    // Sync physics chunks into the instanced mesh. PhysicsSystem has already
    // written the interpolated transform into each proxy Object3D.
    const mesh = this._chunkMesh;
    if (!mesh) return;
    let dirty = false;
    for (let i = 0; i < this.chunks.length; i++) {
      const c = this.chunks[i];
      if (!c.body) continue;
      const p = c.proxy;
      this._m4.compose(p.position, p.quaternion, S.a.set(c.hx * 2, c.hy * 2, c.hz * 2));
      mesh.setMatrixAt(c.slot, this._m4);
      dirty = true;
    }
    if (dirty) mesh.instanceMatrix.needsUpdate = true;
  }

  clear() {
    const phys = this.ctx?.physics;
    for (let i = 0; i < this.chunks.length; i++) {
      const c = this.chunks[i];
      if (c.body && phys?.removeBody) phys.removeBody(c.body);
      c.body = null;
      this._m4.identity().scale(S.a.set(0, 0, 0));
      this._chunkMesh?.setMatrixAt(c.slot, this._m4);
    }
    if (this._chunkMesh) this._chunkMesh.instanceMatrix.needsUpdate = true;
    for (let i = 0; i < this.pending.length; i++) this.pending[i].active = false;
  }

  dispose() {
    this.clear();
    if (this._chunkMesh) {
      this.scene.remove(this._chunkMesh);
      this._chunkMesh.dispose();
    }
    this._chunkGeo?.dispose();
    this.scene.remove(this.shock.mesh);
    this.shock.dispose();
  }
}

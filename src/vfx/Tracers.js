// src/vfx/Tracers.js — travelling bullet tracers.
//
// A tracer is NOT a line from muzzle to impact. A line drawn instantly is the
// single most common "web FPS" tell: real tracers are a small incandescent slug
// that takes measurable time to cross the room, and you read the direction of
// incoming fire from watching them move.
//
// So: one `InstancedBufferGeometry` of quads, and the vertex shader advances each
// tracer along its path from its own spawn time. The quad is built in view space
// stretched along the projected travel direction, giving a bright leading core
// and a dim exponential streak behind it. A wider, much fainter second lobe in
// the fragment shader stands in for heat shimmer around the slug.
//
// Readability feature, not decoration: friendly/player tracers are hot amber,
// enemy tracers are green-white. You can tell at a glance who is shooting at
// whom, exactly like Call of Duty's colour-coded tracer convention.
//
// Zero allocation: fixed pool, ring buffer, dirty-range uploads.

import * as THREE from 'three';

const VERT = /* glsl */ `
precision highp float;

attribute vec3 iFrom;
attribute vec3 iDir;
attribute vec4 iParam;  // speed, totalDist, spawnTime, trailLen
attribute vec4 iStyle;  // r, g, b, hdr
attribute vec2 iShape;  // width, seed

uniform float uTime;
uniform float uWidthScale;

varying vec2  vUv;
varying vec4  vColor;
varying float vHeadFade;

void main() {
  float t = uTime - iParam.z;
  float travelled = iParam.x * t;
  float total = iParam.y;

  // Alive from launch until the slug reaches the impact point plus the time it
  // takes the trail to be swallowed by it.
  float trail = iParam.w;
  float endT = (total + trail) / max(1.0, iParam.x);
  if (t < 0.0 || t > endT) {
    gl_Position = vec4(0.0, 0.0, 2.0, 1.0);
    vUv = vec2(0.0);
    vColor = vec4(0.0);
    vHeadFade = 0.0;
    return;
  }

  float head = min(travelled, total);
  float tailD = max(0.0, head - trail);
  vec3 pHead = iFrom + iDir * head;
  vec3 pTail = iFrom + iDir * tailD;

  vec4 mvH = modelViewMatrix * vec4(pHead, 1.0);
  vec4 mvT = modelViewMatrix * vec4(pTail, 1.0);

  // Screen-space axis from tail to head. Degenerate when firing straight down
  // the view axis, so fall back to a vertical axis and let it read as a dot.
  vec2 d = mvH.xy - mvT.xy;
  float len = length(d);
  vec2 ax = len > 1e-5 ? d / len : vec2(0.0, 1.0);
  vec2 perp = vec2(-ax.y, ax.x);

  // corner.y in [-0.5, 0.5] selects tail(-) .. head(+)
  float f = position.y + 0.5;
  vec4 mv = mix(mvT, mvH, f);
  // Width tapers toward the tail; scaled with distance so a tracer 60 m away is
  // still a visible streak rather than a sub-pixel flicker.
  float dist = -mv.z;
  float w = iShape.x * uWidthScale * (1.0 + dist * 0.012) * mix(0.35, 1.0, f);
  mv.xy += perp * (position.x * w);

  gl_Position = projectionMatrix * mv;
  vUv = vec2(position.x + 0.5, f);

  // Fade in over the first 1.5 m (it is inside the muzzle flash anyway) and out
  // as the slug is consumed by the impact.
  float born = smoothstep(0.0, 1.5, travelled);
  float die = 1.0 - smoothstep(total, total + trail, travelled);
  vColor = vec4(iStyle.rgb * iStyle.w, born * die);
  vHeadFade = f;
}
`;

const FRAG = /* glsl */ `
precision highp float;
varying vec2  vUv;
varying vec4  vColor;
varying float vHeadFade;

void main() {
  // across-profile: tight core plus a wide faint lobe (the shimmer)
  float x = (vUv.x - 0.5) * 2.0;
  float ax = abs(x);
  float core = pow(max(0.0, 1.0 - ax), 6.0);
  float shimmer = pow(max(0.0, 1.0 - ax), 1.35) * 0.16;

  // along-profile: exponential ramp toward the head, hot cap at the tip
  float along = pow(vHeadFade, 2.6);
  float cap = pow(max(0.0, 1.0 - abs(vHeadFade - 0.97) * 12.0), 2.0);

  float a = (core * along + shimmer * along * 0.8 + cap * 0.9) * vColor.a;
  if (a < 0.004) discard;
  // The hot cap is whiter than the streak — incandescence, not a tinted line.
  vec3 col = mix(vColor.rgb, vColor.rgb * 0.55 + vec3(0.85, 0.82, 0.72) * 1.2, cap);
  gl_FragColor = vec4(col * a, a);
}
`;

const _quadPos = new Float32Array([-0.5, -0.5, 0, 0.5, -0.5, 0, 0.5, 0.5, 0, -0.5, 0.5, 0]);
const _quadUv = new Float32Array([0, 0, 1, 0, 1, 1, 0, 1]);
const _quadIdx = new Uint16Array([0, 1, 2, 0, 2, 3]);

const _dir = new THREE.Vector3();

/** Hot amber — player / friendly fire. */
export const TRACER_FRIENDLY = { r: 1.0, g: 0.62, b: 0.20, hdr: 7.5, width: 0.028, trail: 4.2 };
/** Cool green-white — hostile fire. Instantly separable from your own rounds. */
export const TRACER_HOSTILE = { r: 0.52, g: 1.0, b: 0.66, hdr: 6.0, width: 0.024, trail: 3.4 };
/** Heavy / MG rounds: fatter, longer, hotter. */
export const TRACER_HEAVY = { r: 1.0, g: 0.48, b: 0.14, hdr: 10.0, width: 0.042, trail: 6.5 };

export class Tracers {
  constructor(capacity = 64) {
    this.capacity = capacity;
    this.head = 0;
    this.live = 0;
    this.time = 0;
    this._lo = Infinity;
    this._hi = -Infinity;
    this.enabled = true;

    const geo = new THREE.InstancedBufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(_quadPos, 3));
    geo.setAttribute('uv', new THREE.BufferAttribute(_quadUv, 2));
    geo.setIndex(new THREE.BufferAttribute(_quadIdx, 1));
    geo.instanceCount = 0;
    geo.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e6);

    const mk = (name, n) => {
      const arr = new Float32Array(capacity * n);
      const at = new THREE.InstancedBufferAttribute(arr, n);
      at.setUsage(THREE.DynamicDrawUsage);
      geo.setAttribute(name, at);
      return { arr, at };
    };
    this.aFrom = mk('iFrom', 3);
    this.aDir = mk('iDir', 3);
    this.aParam = mk('iParam', 4);
    this.aStyle = mk('iStyle', 4);
    this.aShape = mk('iShape', 2);

    this.material = new THREE.ShaderMaterial({
      name: 'vfx.tracers',
      uniforms: {
        uTime: { value: 0 },
        uWidthScale: { value: 1 },
      },
      vertexShader: VERT,
      fragmentShader: FRAG,
      transparent: true,
      depthTest: true,
      depthWrite: false,
      blending: THREE.CustomBlending,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.OneFactor, // premultiplied additive
      blendEquation: THREE.AddEquation,
      side: THREE.DoubleSide,
      forceSinglePass: true, // never let three split this into a two-pass draw
      toneMapped: false,
    });

    this.mesh = new THREE.Mesh(geo, this.material);
    this.mesh.name = 'vfx.tracers';
    this.mesh.frustumCulled = false;
    this.mesh.matrixAutoUpdate = false;
    this.mesh.renderOrder = 12;
    this.geometry = geo;
  }

  /**
   * @param {THREE.Vector3} from
   * @param {THREE.Vector3} to
   * @param {number} speed   m/s of the visible slug (600–950 reads well)
   * @param {object} style   TRACER_FRIENDLY / TRACER_HOSTILE / TRACER_HEAVY
   */
  fire(from, to, speed = 780, style = TRACER_FRIENDLY) {
    if (!this.enabled || !from || !to) return;
    _dir.copy(to).sub(from);
    const dist = _dir.length();
    if (dist < 0.35) return;
    _dir.multiplyScalar(1 / dist);

    const i = this.head;
    this.head = this.head + 1 === this.capacity ? 0 : this.head + 1;
    if (this.live < this.capacity) this.live++;
    if (i < this._lo) this._lo = i;
    if (i > this._hi) this._hi = i;

    const i3 = i * 3;
    const i4 = i * 4;
    const i2 = i * 2;
    this.aFrom.arr[i3] = from.x;
    this.aFrom.arr[i3 + 1] = from.y;
    this.aFrom.arr[i3 + 2] = from.z;
    this.aDir.arr[i3] = _dir.x;
    this.aDir.arr[i3 + 1] = _dir.y;
    this.aDir.arr[i3 + 2] = _dir.z;
    this.aParam.arr[i4] = Math.max(60, speed);
    this.aParam.arr[i4 + 1] = dist;
    this.aParam.arr[i4 + 2] = this.time;
    this.aParam.arr[i4 + 3] = Math.min(style.trail, dist * 0.85);
    this.aStyle.arr[i4] = style.r;
    this.aStyle.arr[i4 + 1] = style.g;
    this.aStyle.arr[i4 + 2] = style.b;
    this.aStyle.arr[i4 + 3] = style.hdr;
    this.aShape.arr[i2] = style.width;
    this.aShape.arr[i2 + 1] = i * 0.618;
  }

  update(dt) {
    this.time += dt;
    this.material.uniforms.uTime.value = this.time;
    this.geometry.instanceCount = this.live;
    if (this._hi < this._lo) return;
    const start = this._lo;
    const count = this._hi - this._lo + 1;
    const flush = (o, n) => {
      o.at.clearUpdateRanges();
      o.at.addUpdateRange(start * n, count * n);
      o.at.needsUpdate = true;
    };
    flush(this.aFrom, 3);
    flush(this.aDir, 3);
    flush(this.aParam, 4);
    flush(this.aStyle, 4);
    flush(this.aShape, 2);
    this._lo = Infinity;
    this._hi = -Infinity;
  }

  setQuality(q) {
    this.material.uniforms.uWidthScale.value = q === 'low' ? 0.8 : 1;
  }

  clear() {
    this.aParam.arr.fill(0);
    this.aShape.arr.fill(0);
    this.head = 0;
    this.live = 0;
    this._lo = 0;
    this._hi = this.capacity - 1;
  }

  dispose() {
    this.geometry.dispose();
    this.material.dispose();
  }
}

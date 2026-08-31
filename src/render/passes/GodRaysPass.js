import * as THREE from 'three';
import { Pass, FullScreenQuad } from 'three/addons/postprocessing/Pass.js';

/**
 * Volumetric light shafts by radial occlusion blur.
 *
 *  1. Mask   — quarter-res. Sky pixels (depth == far) keep their colour, everything
 *              else goes black. A radial falloff around the sun's screen position
 *              means only sky *near* the sun seeds the shafts, so a bright sky on
 *              the far side of the frame does not smear.
 *  2. Blur   — two ping-ponged radial passes, each 12 taps stepping toward the sun
 *              with exponential decay. Two passes of 12 gives an effective 144-tap
 *              reach for 24 texture fetches.
 *  3. Comp   — additive, tinted with the sun colour, faded by how far off-screen
 *              the sun is and by a screen-edge term so shafts never hard-clip at
 *              the frame border.
 *
 * Deliberately subtle. Volumetrics that you *notice* are volumetrics that are wrong.
 */

const FS_VERT = /* glsl */ `
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = vec4( position.xy, 0.0, 1.0 );
}
`;

const MASK_FRAG = /* glsl */ `
precision highp float;

uniform sampler2D tDiffuse;
uniform sampler2D tDepth;
uniform vec2  uSunUv;
uniform float uAspect;
uniform float uReach;      // radial extent of the seeding disc, in screen units
uniform float uThreshold;

varying vec2 vUv;

void main() {
  float d = texture2D( tDepth, vUv ).x;
  // only unoccluded (sky) samples emit
  float sky = step( 0.99985, d );

  vec2 q = ( vUv - uSunUv );
  q.x *= uAspect;
  float r = length( q );
  float disc = 1.0 - smoothstep( uReach * 0.25, uReach, r );

  vec3 c = texture2D( tDiffuse, vUv ).rgb;
  float lum = dot( c, vec3( 0.2126, 0.7152, 0.0722 ) );
  // soft knee so only genuinely bright sky seeds shafts
  float w = smoothstep( uThreshold, uThreshold * 3.0 + 0.35, lum );

  gl_FragColor = vec4( c * ( sky * disc * w ), 1.0 );
}
`;

const RADIAL_FRAG = /* glsl */ `
precision highp float;

uniform sampler2D tDiffuse;
uniform vec2  uSunUv;
uniform float uDensity;   // fraction of the sun-ward vector covered by this pass
uniform float uDecay;

varying vec2 vUv;

#ifndef RAY_SAMPLES
#define RAY_SAMPLES 12
#endif

void main() {
  vec2 delta = ( uSunUv - vUv ) * ( uDensity / float( RAY_SAMPLES ) );
  vec2 uv = vUv;
  float w = 1.0;
  float wsum = 0.0;
  vec3 acc = vec3( 0.0 );

  for ( int i = 0; i < RAY_SAMPLES; i ++ ) {
    acc += texture2D( tDiffuse, clamp( uv, vec2( 0.0 ), vec2( 1.0 ) ) ).rgb * w;
    wsum += w;
    uv += delta;
    w *= uDecay;
  }

  gl_FragColor = vec4( acc / max( wsum, 1e-4 ), 1.0 );
}
`;

const COMP_FRAG = /* glsl */ `
precision highp float;

uniform sampler2D tDiffuse;
uniform sampler2D tRays;
uniform vec3  uTint;
uniform float uIntensity;
uniform vec2  uSunUv;
uniform float uAspect;
uniform float uReach;

varying vec2 vUv;

void main() {
  vec4 src = texture2D( tDiffuse, vUv );
  vec3 rays = texture2D( tRays, vUv ).rgb;

  vec2 q = ( vUv - uSunUv );
  q.x *= uAspect;
  float r = length( q );
  float fall = 1.0 - smoothstep( uReach * 0.15, uReach * 1.15, r );

  // keep shafts off the extreme frame border
  vec2 e = min( vUv, 1.0 - vUv );
  float edge = smoothstep( 0.0, 0.06, min( e.x, e.y ) );

  src.rgb += rays * uTint * ( uIntensity * fall * edge );
  gl_FragColor = src;
}
`;

const _sunWorld = new THREE.Vector3();
const _ndc = new THREE.Vector3();
const _camFwd = new THREE.Vector3();

export class GodRaysPass extends Pass {
  constructor(camera, depthTexture, width, height, opts = {}) {
    super();
    this.name = 'GodRays';
    this.camera = camera;
    this.depthTexture = depthTexture;
    this.needsSwap = true;

    this.downscale = opts.downscale ?? 4;
    this.sunDir = new THREE.Vector3(0, 1, 0); // scene -> sun
    this.intensity = opts.intensity ?? 0.42;
    this.reach = opts.reach ?? 0.85;
    this._visibility = 0;

    const mw = Math.max(1, Math.floor(width / this.downscale));
    const mh = Math.max(1, Math.floor(height / this.downscale));
    const rtOpts = {
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      type: THREE.HalfFloatType,
      format: THREE.RGBAFormat,
      depthBuffer: false,
      stencilBuffer: false,
    };
    this.rtA = new THREE.WebGLRenderTarget(mw, mh, rtOpts);
    this.rtA.texture.name = 'GodRays.a';
    this.rtB = new THREE.WebGLRenderTarget(mw, mh, rtOpts);
    this.rtB.texture.name = 'GodRays.b';

    this.maskMaterial = new THREE.ShaderMaterial({
      name: 'GodRays.mask',
      uniforms: {
        tDiffuse: { value: null },
        tDepth: { value: depthTexture },
        uSunUv: { value: new THREE.Vector2(0.5, 0.5) },
        uAspect: { value: 1 },
        uReach: { value: this.reach },
        uThreshold: { value: opts.threshold ?? 0.55 },
      },
      vertexShader: FS_VERT,
      fragmentShader: MASK_FRAG,
      depthTest: false,
      depthWrite: false,
    });

    this.radialMaterial = new THREE.ShaderMaterial({
      name: 'GodRays.radial',
      defines: { RAY_SAMPLES: opts.samples ?? 12 },
      uniforms: {
        tDiffuse: { value: null },
        uSunUv: { value: this.maskMaterial.uniforms.uSunUv.value },
        uDensity: { value: 0.42 },
        uDecay: { value: 0.94 },
      },
      vertexShader: FS_VERT,
      fragmentShader: RADIAL_FRAG,
      depthTest: false,
      depthWrite: false,
    });

    this.compMaterial = new THREE.ShaderMaterial({
      name: 'GodRays.composite',
      uniforms: {
        tDiffuse: { value: null },
        tRays: { value: this.rtB.texture },
        uTint: { value: new THREE.Color(1.0, 0.78, 0.52) },
        uIntensity: { value: this.intensity },
        uSunUv: { value: this.maskMaterial.uniforms.uSunUv.value },
        uAspect: { value: 1 },
        uReach: { value: this.reach },
      },
      vertexShader: FS_VERT,
      fragmentShader: COMP_FRAG,
      depthTest: false,
      depthWrite: false,
    });

    this._quad = new FullScreenQuad(this.maskMaterial);
    this._w = width;
    this._h = height;
    this.setSize(width, height);
  }

  setSunDir(dir) {
    if (dir) this.sunDir.copy(dir).normalize();
  }

  setTint(color) {
    if (color) this.compMaterial.uniforms.uTint.value.copy(color);
  }

  setSamples(n) {
    if (this.radialMaterial.defines.RAY_SAMPLES === n) return;
    this.radialMaterial.defines.RAY_SAMPLES = n;
    this.radialMaterial.needsUpdate = true;
  }

  setDepthTexture(tex) {
    this.depthTexture = tex;
    this.maskMaterial.uniforms.tDepth.value = tex;
  }

  setSize(width, height) {
    this._w = width;
    this._h = height;
    const mw = Math.max(1, Math.floor(width / this.downscale));
    const mh = Math.max(1, Math.floor(height / this.downscale));
    this.rtA.setSize(mw, mh);
    this.rtB.setSize(mw, mh);
    const aspect = width / Math.max(1, height);
    this.maskMaterial.uniforms.uAspect.value = aspect;
    this.compMaterial.uniforms.uAspect.value = aspect;
  }

  /** Project the sun; returns 0..1 visibility (0 = behind camera, skip the pass). */
  _updateSunScreenPos() {
    const cam = this.camera;
    cam.getWorldDirection(_camFwd);
    const facing = _camFwd.dot(this.sunDir);
    if (facing <= 0.02) {
      this._visibility = 0;
      return 0;
    }
    _sunWorld.copy(cam.position).addScaledVector(this.sunDir, Math.min(cam.far * 0.85, 5000));
    _ndc.copy(_sunWorld).project(cam);
    this.maskMaterial.uniforms.uSunUv.value.set(_ndc.x * 0.5 + 0.5, _ndc.y * 0.5 + 0.5);
    // ramp in as the sun comes round in front of us
    this._visibility = Math.min(1, (facing - 0.02) / 0.30);
    return this._visibility;
  }

  render(renderer, writeBuffer, readBuffer) {
    const vis = this._updateSunScreenPos();

    const oldAutoClear = renderer.autoClear;
    renderer.autoClear = false;

    if (vis <= 0.001) {
      // Nothing to add — still have to honour needsSwap, so blit through.
      this.compMaterial.uniforms.tDiffuse.value = readBuffer.texture;
      this.compMaterial.uniforms.uIntensity.value = 0;
      this._quad.material = this.compMaterial;
      renderer.setRenderTarget(this.renderToScreen ? null : writeBuffer);
      this._quad.render(renderer);
      renderer.autoClear = oldAutoClear;
      return;
    }

    // 1. mask
    this.maskMaterial.uniforms.tDiffuse.value = readBuffer.texture;
    this.maskMaterial.uniforms.uReach.value = this.reach;
    this._quad.material = this.maskMaterial;
    renderer.setRenderTarget(this.rtA);
    renderer.clear(true, false, false);
    this._quad.render(renderer);

    // 2. two radial passes, A -> B -> A -> ... ends in rtB
    this._quad.material = this.radialMaterial;
    const ru = this.radialMaterial.uniforms;

    ru.tDiffuse.value = this.rtA.texture;
    ru.uDensity.value = 0.46;
    ru.uDecay.value = 0.955;
    renderer.setRenderTarget(this.rtB);
    renderer.clear(true, false, false);
    this._quad.render(renderer);

    ru.tDiffuse.value = this.rtB.texture;
    ru.uDensity.value = 0.20;
    ru.uDecay.value = 0.93;
    renderer.setRenderTarget(this.rtA);
    renderer.clear(true, false, false);
    this._quad.render(renderer);

    // 3. composite
    const cu = this.compMaterial.uniforms;
    cu.tDiffuse.value = readBuffer.texture;
    cu.tRays.value = this.rtA.texture;
    cu.uIntensity.value = this.intensity * vis;
    cu.uReach.value = this.reach;
    this._quad.material = this.compMaterial;
    renderer.setRenderTarget(this.renderToScreen ? null : writeBuffer);
    if (this.clear && !this.renderToScreen) renderer.clear(true, false, false);
    this._quad.render(renderer);

    renderer.autoClear = oldAutoClear;
  }

  dispose() {
    this.rtA.dispose();
    this.rtB.dispose();
    this.maskMaterial.dispose();
    this.radialMaterial.dispose();
    this.compMaterial.dispose();
    this._quad.dispose();
  }
}

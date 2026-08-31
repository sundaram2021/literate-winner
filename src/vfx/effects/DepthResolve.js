// src/vfx/effects/DepthResolve.js — linear view-depth copy for soft particles.
//
// WHY THIS EXISTS
// ---------------
// Soft particles need to read scene depth, but the world scene renders INTO the
// target that owns the depth texture (`RenderPipeline.sceneRT`). Sampling that
// depth texture from a material inside that same render would be a read/write
// feedback loop on the bound framebuffer — undefined in GL, and in practice a
// black sampler, i.e. every particle fully faded out.
//
// So we keep our own copy. VFXSystem runs at order 50, the render at order 999,
// which means when we resolve, `sceneRT.depthTexture` still holds the PREVIOUS
// frame's depth. That is exactly what we want: it is a texture nobody is writing
// to right now, so it is legal to sample, and a one-frame-stale depth buffer is
// invisible behind a 0.4–0.9 m fade band.
//
// The copy is half resolution and stores LINEAR view-space depth in metres in
// the red channel, so the particle shader can compare directly against `-mv.z`
// with no matrix maths and no non-linear precision cliff.

import * as THREE from 'three';
import { FullScreenQuad } from 'three/addons/postprocessing/Pass.js';

const VERT = /* glsl */ `
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = vec4(position.xy, 0.0, 1.0);
}
`;

const FRAG = /* glsl */ `
precision highp float;
uniform sampler2D tDepth;
uniform vec2  uNearFar;
uniform float uHasDepth;
varying vec2 vUv;

void main() {
  float n = uNearFar.x;
  float f = uNearFar.y;
  // Nothing to sample yet (first frame, or a stub pipeline): report "infinitely
  // far", which makes every particle fully opaque rather than fully invisible.
  if (uHasDepth < 0.5) { gl_FragColor = vec4(f, 0.0, 0.0, 1.0); return; }
  float d = texture2D(tDepth, vUv).x;
  if (d >= 1.0) { gl_FragColor = vec4(f, 0.0, 0.0, 1.0); return; }
  // perspective depth -> linear view z (positive, metres)
  float z = (2.0 * n * f) / (f + n - (d * 2.0 - 1.0) * (f - n));
  gl_FragColor = vec4(z, 0.0, 0.0, 1.0);
}
`;

export class DepthResolve {
  constructor(scale = 0.5) {
    this.scale = scale;
    this.width = 0;
    this.height = 0;
    this.target = null;
    this.enabled = true;

    this.material = new THREE.ShaderMaterial({
      name: 'vfx.depthResolve',
      uniforms: {
        tDepth: { value: null },
        uNearFar: { value: new THREE.Vector2(0.06, 1100) },
        uHasDepth: { value: 0 },
      },
      vertexShader: VERT,
      fragmentShader: FRAG,
      depthTest: false,
      depthWrite: false,
      blending: THREE.NoBlending,
    });
    this._quad = new FullScreenQuad(this.material);
    this._primed = false;
  }

  _ensure(w, h) {
    const tw = Math.max(1, Math.floor(w * this.scale));
    const th = Math.max(1, Math.floor(h * this.scale));
    if (this.target && this.width === tw && this.height === th) return;
    if (this.target) this.target.dispose();
    this.width = tw;
    this.height = th;
    this.target = new THREE.WebGLRenderTarget(tw, th, {
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      format: THREE.RGBAFormat,
      type: THREE.HalfFloatType,
      depthBuffer: false,
      stencilBuffer: false,
      generateMipmaps: false,
    });
    this.target.texture.name = 'vfx.linearDepth';
    this._primed = false;
  }

  /**
   * Resolve last frame's depth. Returns the texture, or null if unavailable.
   * @param {THREE.WebGLRenderer} renderer
   * @param {THREE.Texture|null} depthTexture  sceneRT.depthTexture
   * @param {THREE.Camera} camera
   * @param {number} bufW @param {number} bufH  render buffer size in device px
   */
  resolve(renderer, depthTexture, camera, bufW, bufH) {
    if (!renderer || !this.enabled) return this.target ? this.target.texture : null;
    this._ensure(bufW, bufH);

    const u = this.material.uniforms;
    const has = depthTexture ? 1 : 0;
    // Once primed with a valid far-value clear, skip re-clearing every frame.
    if (!has && this._primed) return this.target.texture;
    u.tDepth.value = depthTexture || null;
    u.uHasDepth.value = has;
    u.uNearFar.value.set(camera?.near ?? 0.06, camera?.far ?? 1100);

    const prevTarget = renderer.getRenderTarget();
    const prevAutoClear = renderer.autoClear;
    renderer.autoClear = false;
    renderer.setRenderTarget(this.target);
    this._quad.render(renderer);
    renderer.setRenderTarget(prevTarget);
    renderer.autoClear = prevAutoClear;
    this._primed = true;
    return this.target.texture;
  }

  dispose() {
    // Deliberately NOT calling `this._quad.dispose()`: FullScreenQuad disposes a
    // module-level geometry shared by every pass in the app (WorldPass included),
    // so disposing ours would free their vertex buffer too.
    this.material.dispose();
    if (this.target) this.target.dispose();
    this.target = null;
    this._quad = null;
  }
}

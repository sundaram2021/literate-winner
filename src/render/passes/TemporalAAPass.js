import * as THREE from 'three';
import { Pass, FullScreenQuad } from 'three/addons/postprocessing/Pass.js';

/**
 * Temporal jitter accumulation ('ultra' only).
 *
 * Honest about what it is: NOT a reprojecting TAA. There are no motion vectors in
 * this renderer, so instead of guessing and smearing, it accumulates only while
 * the view is essentially static and resets the instant the camera moves.
 *
 * Paired with the sub-pixel projection jitter that RenderPipeline applies to the
 * world camera, a still frame converges to ~8x supersampled edges and near-zero
 * shader aliasing on high-frequency roughness/normal detail. The moment you move,
 * the history is dropped and SMAA carries the frame — so there is no ghosting,
 * ever. This is the correct trade for a screenshot-critical, mostly-standing-still
 * shooter, and it degrades to a no-op rather than to mush.
 */

const FS_VERT = /* glsl */ `
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = vec4( position.xy, 0.0, 1.0 );
}
`;

const BLEND_FRAG = /* glsl */ `
precision highp float;
uniform sampler2D tDiffuse;
uniform sampler2D tHistory;
uniform float uFeedback;
varying vec2 vUv;
void main() {
  vec4 cur = texture2D( tDiffuse, vUv );
  vec4 his = texture2D( tHistory, vUv );
  gl_FragColor = mix( cur, his, uFeedback );
}
`;

const COPY_FRAG = /* glsl */ `
precision highp float;
uniform sampler2D tDiffuse;
varying vec2 vUv;
void main() { gl_FragColor = texture2D( tDiffuse, vUv ); }
`;

export class TemporalAAPass extends Pass {
  constructor(width, height) {
    super();
    this.name = 'TemporalAA';
    this.needsSwap = true;

    const rtOpts = {
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      type: THREE.HalfFloatType,
      format: THREE.RGBAFormat,
      depthBuffer: false,
      stencilBuffer: false,
    };
    this.history = new THREE.WebGLRenderTarget(width, height, rtOpts);
    this.history.texture.name = 'TAA.history';

    this.blendMaterial = new THREE.ShaderMaterial({
      name: 'TAA.blend',
      uniforms: {
        tDiffuse: { value: null },
        tHistory: { value: this.history.texture },
        uFeedback: { value: 0 },
      },
      vertexShader: FS_VERT,
      fragmentShader: BLEND_FRAG,
      depthTest: false,
      depthWrite: false,
    });

    this.copyMaterial = new THREE.ShaderMaterial({
      name: 'TAA.copy',
      uniforms: { tDiffuse: { value: null } },
      vertexShader: FS_VERT,
      fragmentShader: COPY_FRAG,
      depthTest: false,
      depthWrite: false,
    });

    this._quad = new FullScreenQuad(this.copyMaterial);
    this._valid = false;
    this._accum = 0;
    this.maxSamples = 8;
  }

  /** Called by the pipeline each frame; any motion invalidates the history. */
  reportMotion(moved) {
    if (moved) {
      this._valid = false;
      this._accum = 0;
    }
  }

  setSize(width, height) {
    this.history.setSize(width, height);
    this._valid = false;
    this._accum = 0;
  }

  render(renderer, writeBuffer, readBuffer) {
    const oldAutoClear = renderer.autoClear;
    renderer.autoClear = false;

    let feedback = 0;
    if (this._valid && this._accum < this.maxSamples) {
      this._accum++;
      // exact running average: f = n/(n+1)
      feedback = this._accum / (this._accum + 1);
    } else if (this._valid) {
      feedback = this.maxSamples / (this.maxSamples + 1);
    } else {
      this._accum = 0;
    }

    // blend current with history -> writeBuffer
    this.blendMaterial.uniforms.tDiffuse.value = readBuffer.texture;
    this.blendMaterial.uniforms.tHistory.value = this.history.texture;
    this.blendMaterial.uniforms.uFeedback.value = feedback;
    this._quad.material = this.blendMaterial;
    renderer.setRenderTarget(this.renderToScreen ? null : writeBuffer);
    this._quad.render(renderer);

    // stash the blended result as the new history
    this.copyMaterial.uniforms.tDiffuse.value = this.renderToScreen
      ? readBuffer.texture
      : writeBuffer.texture;
    this._quad.material = this.copyMaterial;
    renderer.setRenderTarget(this.history);
    this._quad.render(renderer);
    this._valid = true;

    renderer.autoClear = oldAutoClear;
  }

  dispose() {
    this.history.dispose();
    this.blendMaterial.dispose();
    this.copyMaterial.dispose();
    this._quad.dispose();
  }
}

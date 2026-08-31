import * as THREE from 'three';
import { Pass, FullScreenQuad } from 'three/addons/postprocessing/Pass.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';

/**
 * The world render, wrapped so its depth stays reachable and un-clobbered.
 *
 * This is literally the stock `RenderPass` plus one full-screen blit, and the blit
 * is not optional. The target is `HalfFloatType` with a linear (NoColorSpace)
 * texture and `renderer.toneMapping` is `NoToneMapping`, so what lands here is
 * genuine scene-referred linear HDR: no tone map, no encode, values free to exceed
 * 1.0 so bloom and the film grade have real highlight range to work with.
 * Reasoning for the blit:
 *
 *  - Everything depth-driven downstream (SSAO, god rays, ADS bokeh) needs to
 *    sample the world depth buffer, so the world must be rendered into a target
 *    that carries a `DepthTexture`.
 *  - `EffectComposer` ping-pongs between exactly TWO buffers. If the
 *    depth-carrying target is one of those two, then every other swapping pass
 *    writes into it — meaning a pass would be sampling a depth texture that is
 *    currently attached to the bound framebuffer. That read/write feedback is
 *    undefined behaviour in GL and shows up as garbage AO or a black frame,
 *    driver depending.
 *  - So the world target is kept completely outside the ping-pong pair, and this
 *    pass copies its colour into the chain once. One full-screen textured
 *    triangle per frame buys provable correctness on every driver.
 *
 * `needsSwap = true`: the blit lands in `writeBuffer`, the composer swaps, and
 * from then on only `renderTarget1`/`renderTarget2` are ever written.
 */

const COPY_VERT = /* glsl */ `
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = vec4( position.xy, 0.0, 1.0 );
}
`;

const COPY_FRAG = /* glsl */ `
precision highp float;
uniform sampler2D tDiffuse;
varying vec2 vUv;
void main() { gl_FragColor = texture2D( tDiffuse, vUv ); }
`;

export class WorldPass extends Pass {
  constructor(scene, camera, target) {
    super();
    this.name = 'World';
    this.needsSwap = true;

    this.renderPass = new RenderPass(scene, camera);
    this.renderPass.clear = true;
    this.renderPass.clearDepth = false;
    this.renderPass.renderToScreen = false;

    this.target = target;

    this.copyMaterial = new THREE.ShaderMaterial({
      name: 'World.blit',
      uniforms: { tDiffuse: { value: null } },
      vertexShader: COPY_VERT,
      fragmentShader: COPY_FRAG,
      depthTest: false,
      depthWrite: false,
      blending: THREE.NoBlending,
    });
    this._quad = new FullScreenQuad(this.copyMaterial);
  }

  get scene() {
    return this.renderPass.scene;
  }

  get camera() {
    return this.renderPass.camera;
  }

  setTarget(target) {
    this.target = target;
  }

  render(renderer, writeBuffer, readBuffer, deltaTime, maskActive) {
    // Stock RenderPass renders into the buffer it is handed as `readBuffer`;
    // we hand it our depth-carrying target instead.
    this.renderPass.renderToScreen = false;
    this.renderPass.render(renderer, writeBuffer, this.target, deltaTime, maskActive);

    const oldAutoClear = renderer.autoClear;
    renderer.autoClear = false;
    this.copyMaterial.uniforms.tDiffuse.value = this.target.texture;
    renderer.setRenderTarget(this.renderToScreen ? null : writeBuffer);
    this._quad.render(renderer);
    renderer.autoClear = oldAutoClear;
  }

  dispose() {
    this.copyMaterial.dispose();
    this._quad.dispose();
  }
}

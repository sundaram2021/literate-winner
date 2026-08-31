import * as THREE from 'three';
import { Pass, FullScreenQuad } from 'three/addons/postprocessing/Pass.js';

/**
 * Cheap depth-driven bokeh for aim-down-sights.
 *
 * Not a CoC solver. Half-res separable blur with circle-of-confusion weighting:
 *
 *  - CoC is derived from linear view depth against a focus distance/range.
 *  - The blur accumulates with per-tap CoC weights, so sharp foreground pixels do
 *    not bleed onto blurred background (the "foreground leak" that makes naive
 *    depth blur look like a smeared photo).
 *  - Taps are spaced on a hexagonal-ish golden step rather than a straight
 *    gaussian so the out-of-focus highlights get a faint disc shape.
 *
 * This pass runs BEFORE the viewmodel is composited, which is exactly right: the
 * weapon is always sharp and only the world defocuses.
 */

const FS_VERT = /* glsl */ `
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = vec4( position.xy, 0.0, 1.0 );
}
`;

const COC_UTIL = /* glsl */ `
uniform sampler2D tDepth;
uniform vec2  uCamNearFar;
uniform float uFocusDistance;
uniform float uFocusRange;
uniform float uMaxCoc;

float linearDepth( vec2 uv ) {
  float d = texture2D( tDepth, uv ).x;
  float n = uCamNearFar.x;
  float f = uCamNearFar.y;
  // perspective depth -> positive view distance
  float z = ( 2.0 * n * f ) / ( f + n - ( d * 2.0 - 1.0 ) * ( f - n ) );
  return z;
}

float cocAt( vec2 uv ) {
  float z = linearDepth( uv );
  float far = smoothstep( uFocusDistance, uFocusDistance + uFocusRange, z );
  // gentle near-field defocus too, but much weaker — the world just inside the
  // focus plane should not go mushy
  float near = smoothstep( uFocusDistance * 0.55, 0.0, z ) * 0.35;
  return clamp( max( far, near ), 0.0, 1.0 ) * uMaxCoc;
}
`;

const BLUR_FRAG = /* glsl */ `
precision highp float;

uniform sampler2D tDiffuse;
uniform vec2  uDirection;
uniform vec2  uTexel;

varying vec2 vUv;

${COC_UTIL}

#ifndef DOF_TAPS
#define DOF_TAPS 7
#endif

void main() {
  float coc = cocAt( vUv );

  vec3 acc = texture2D( tDiffuse, vUv ).rgb;
  float wsum = 1.0;

  if ( coc > 0.002 ) {
    vec2 stepv = uDirection * uTexel * coc;
    for ( int i = 1; i <= DOF_TAPS; i ++ ) {
      float fi = float( i ) / float( DOF_TAPS );
      // slight taper: disc-ish rather than gaussian
      float w = mix( 1.0, 0.45, fi * fi );
      vec2 off = stepv * float( i );

      vec2 ua = clamp( vUv + off, vec2( 0.0 ), vec2( 1.0 ) );
      float ca = cocAt( ua );
      float wa = w * max( 0.06, min( 1.0, ca / max( coc, 1e-4 ) ) );
      acc += texture2D( tDiffuse, ua ).rgb * wa;
      wsum += wa;

      vec2 ub = clamp( vUv - off, vec2( 0.0 ), vec2( 1.0 ) );
      float cb = cocAt( ub );
      float wb = w * max( 0.06, min( 1.0, cb / max( coc, 1e-4 ) ) );
      acc += texture2D( tDiffuse, ub ).rgb * wb;
      wsum += wb;
    }
  }

  gl_FragColor = vec4( acc / wsum, coc );
}
`;

const COMP_FRAG = /* glsl */ `
precision highp float;

uniform sampler2D tDiffuse;
uniform sampler2D tBlur;
uniform float uStrength;

varying vec2 vUv;

${COC_UTIL}

void main() {
  vec4 src = texture2D( tDiffuse, vUv );
  vec4 blurred = texture2D( tBlur, vUv );
  float coc = clamp( cocAt( vUv ) / max( uMaxCoc, 1e-4 ), 0.0, 1.0 );
  float k = smoothstep( 0.0, 0.85, coc ) * uStrength;
  gl_FragColor = vec4( mix( src.rgb, blurred.rgb, k ), src.a );
}
`;

export class DepthOfFieldPass extends Pass {
  constructor(camera, depthTexture, width, height, opts = {}) {
    super();
    this.name = 'DepthOfField';
    this.camera = camera;
    this.depthTexture = depthTexture;
    this.needsSwap = true;

    this.downscale = opts.downscale ?? 2;
    this.strength = 0;
    this.focusDistance = opts.focusDistance ?? 9.5;
    this.focusRange = opts.focusRange ?? 26.0;
    this.maxCoc = opts.maxCoc ?? 5.0;

    const bw = Math.max(1, Math.floor(width / this.downscale));
    const bh = Math.max(1, Math.floor(height / this.downscale));
    const rtOpts = {
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      type: THREE.HalfFloatType,
      format: THREE.RGBAFormat,
      depthBuffer: false,
      stencilBuffer: false,
    };
    this.rtA = new THREE.WebGLRenderTarget(bw, bh, rtOpts);
    this.rtA.texture.name = 'DOF.a';
    this.rtB = new THREE.WebGLRenderTarget(bw, bh, rtOpts);
    this.rtB.texture.name = 'DOF.b';

    const shared = {
      tDepth: { value: depthTexture },
      uCamNearFar: { value: new THREE.Vector2(camera.near, camera.far) },
      uFocusDistance: { value: this.focusDistance },
      uFocusRange: { value: this.focusRange },
      uMaxCoc: { value: this.maxCoc },
    };
    this._shared = shared;

    this.blurMaterial = new THREE.ShaderMaterial({
      name: 'DOF.blur',
      defines: { DOF_TAPS: opts.taps ?? 7 },
      uniforms: Object.assign(
        {
          tDiffuse: { value: null },
          uDirection: { value: new THREE.Vector2(1, 0) },
          uTexel: { value: new THREE.Vector2(1 / bw, 1 / bh) },
        },
        shared
      ),
      vertexShader: FS_VERT,
      fragmentShader: BLUR_FRAG,
      depthTest: false,
      depthWrite: false,
    });

    this.compMaterial = new THREE.ShaderMaterial({
      name: 'DOF.composite',
      uniforms: Object.assign(
        {
          tDiffuse: { value: null },
          tBlur: { value: this.rtB.texture },
          uStrength: { value: 0 },
        },
        shared
      ),
      vertexShader: FS_VERT,
      fragmentShader: COMP_FRAG,
      depthTest: false,
      depthWrite: false,
    });

    this._quad = new FullScreenQuad(this.blurMaterial);
    this._w = width;
    this._h = height;
  }

  setDepthTexture(tex) {
    this.depthTexture = tex;
    this.blurMaterial.uniforms.tDepth.value = tex;
    this.compMaterial.uniforms.tDepth.value = tex;
  }

  /** 0 = off (pass short-circuits to a blit), 1 = full ADS bokeh. */
  setStrength(s) {
    this.strength = Math.max(0, Math.min(1, s));
  }

  setFocus(distance, range) {
    this.focusDistance = distance;
    if (range !== undefined) this.focusRange = range;
    this.blurMaterial.uniforms.uFocusDistance.value = this.focusDistance;
    this.blurMaterial.uniforms.uFocusRange.value = this.focusRange;
    this.compMaterial.uniforms.uFocusDistance.value = this.focusDistance;
    this.compMaterial.uniforms.uFocusRange.value = this.focusRange;
  }

  setSize(width, height) {
    this._w = width;
    this._h = height;
    const bw = Math.max(1, Math.floor(width / this.downscale));
    const bh = Math.max(1, Math.floor(height / this.downscale));
    this.rtA.setSize(bw, bh);
    this.rtB.setSize(bw, bh);
    this.blurMaterial.uniforms.uTexel.value.set(1 / bw, 1 / bh);
  }

  render(renderer, writeBuffer, readBuffer) {
    const oldAutoClear = renderer.autoClear;
    renderer.autoClear = false;

    this.blurMaterial.uniforms.uCamNearFar.value.set(this.camera.near, this.camera.far);
    this.compMaterial.uniforms.uCamNearFar.value.set(this.camera.near, this.camera.far);

    if (this.strength <= 0.002) {
      this.compMaterial.uniforms.tDiffuse.value = readBuffer.texture;
      this.compMaterial.uniforms.tBlur.value = readBuffer.texture;
      this.compMaterial.uniforms.uStrength.value = 0;
      this._quad.material = this.compMaterial;
      renderer.setRenderTarget(this.renderToScreen ? null : writeBuffer);
      this._quad.render(renderer);
      renderer.autoClear = oldAutoClear;
      return;
    }

    const bu = this.blurMaterial.uniforms;
    this._quad.material = this.blurMaterial;

    bu.tDiffuse.value = readBuffer.texture;
    bu.uDirection.value.set(1, 0);
    renderer.setRenderTarget(this.rtA);
    renderer.clear(true, false, false);
    this._quad.render(renderer);

    bu.tDiffuse.value = this.rtA.texture;
    bu.uDirection.value.set(0, 1);
    renderer.setRenderTarget(this.rtB);
    renderer.clear(true, false, false);
    this._quad.render(renderer);

    const cu = this.compMaterial.uniforms;
    cu.tDiffuse.value = readBuffer.texture;
    cu.tBlur.value = this.rtB.texture;
    cu.uStrength.value = this.strength;
    this._quad.material = this.compMaterial;
    renderer.setRenderTarget(this.renderToScreen ? null : writeBuffer);
    if (this.clear && !this.renderToScreen) renderer.clear(true, false, false);
    this._quad.render(renderer);

    renderer.autoClear = oldAutoClear;
  }

  dispose() {
    this.rtA.dispose();
    this.rtB.dispose();
    this.blurMaterial.dispose();
    this.compMaterial.dispose();
    this._quad.dispose();
  }
}

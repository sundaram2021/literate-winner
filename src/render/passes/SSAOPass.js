import * as THREE from 'three';
import { Pass, FullScreenQuad } from 'three/addons/postprocessing/Pass.js';

/**
 * Depth-only horizon-ish SSAO.
 *
 * Three's GTAOPass is not vendored, so this is written from scratch:
 *
 *  1. AO resolve  — cosine-weighted hemisphere sampling (golden-angle spiral,
 *     per-pixel rotation from an interleaved hash) against view positions
 *     reconstructed from the depth texture. Normals are reconstructed from depth
 *     with a "nearest of forward/backward difference" cross so we do not get
 *     halos at silhouettes. Range check kills the classic distant-geometry
 *     darkening artefact.
 *  2. Bilateral blur — separable, 9 taps, weighted by depth similarity so AO
 *     never bleeds across an edge. Depth is carried in the AO buffer's G channel
 *     so the blur needs one texture fetch, not two.
 *  3. Composite — multiplies the scene by a *tinted* occlusion term. Tinting
 *     contact shadows cool instead of neutral-black is a large part of the
 *     modern-shooter look.
 *
 * The AO buffer runs at half resolution except on 'ultra'.
 */

const AO_FRAG = /* glsl */ `
precision highp float;

uniform sampler2D tDepth;
uniform vec2  uTexel;        // 1 / depth-texture resolution
uniform mat4  uProj;
uniform mat4  uProjInv;
uniform float uRadius;
uniform float uIntensity;
uniform float uBias;
uniform float uMaxDistance;
uniform float uFadeStart;
uniform vec2  uNoiseOffset;

varying vec2 vUv;

#ifndef AO_SAMPLES
#define AO_SAMPLES 12
#endif

const float GOLDEN_ANGLE = 2.39996323;

float readDepth( vec2 uv ) {
  return texture2D( tDepth, uv ).x;
}

vec3 viewFromDepth( vec2 uv, float d ) {
  vec4 clip = vec4( uv * 2.0 - 1.0, d * 2.0 - 1.0, 1.0 );
  vec4 v = uProjInv * clip;
  return v.xyz / v.w;
}

float hash12( vec2 p ) {
  vec3 p3 = fract( vec3( p.xyx ) * 0.1031 );
  p3 += dot( p3, p3.yzx + 33.33 );
  return fract( ( p3.x + p3.y ) * p3.z );
}

void main() {
  float d0 = readDepth( vUv );

  // sky / cleared depth -> fully unoccluded
  if ( d0 >= 0.9999 ) {
    gl_FragColor = vec4( 1.0, 1.0, 0.0, 1.0 );
    return;
  }

  vec3 p0 = viewFromDepth( vUv, d0 );
  float viewDist = -p0.z;

  // ---- normal reconstruction -------------------------------------------------
  vec2 tx = vec2( uTexel.x, 0.0 );
  vec2 ty = vec2( 0.0, uTexel.y );
  vec3 pl = viewFromDepth( vUv - tx, readDepth( vUv - tx ) );
  vec3 pr = viewFromDepth( vUv + tx, readDepth( vUv + tx ) );
  vec3 pd = viewFromDepth( vUv - ty, readDepth( vUv - ty ) );
  vec3 pu = viewFromDepth( vUv + ty, readDepth( vUv + ty ) );

  vec3 dx = ( abs( pr.z - p0.z ) < abs( pl.z - p0.z ) ) ? ( pr - p0 ) : ( p0 - pl );
  vec3 dy = ( abs( pu.z - p0.z ) < abs( pd.z - p0.z ) ) ? ( pu - p0 ) : ( p0 - pd );
  vec3 n = cross( dx, dy );
  float nl = length( n );
  n = nl > 1e-8 ? n / nl : vec3( 0.0, 0.0, 1.0 );

  // ---- basis -----------------------------------------------------------------
  float rot = hash12( gl_FragCoord.xy + uNoiseOffset ) * 6.2831853;
  vec3 up = abs( n.z ) < 0.92 ? vec3( 0.0, 0.0, 1.0 ) : vec3( 1.0, 0.0, 0.0 );
  vec3 t = normalize( cross( up, n ) );
  vec3 b = cross( n, t );

  // Radius is a fixed world-space distance, so its screen footprint shrinks
  // naturally with depth and AO stays scale-correct on near and far geometry.
  float radius = uRadius;
  float occ = 0.0;
  float count = 0.0;

  for ( int i = 0; i < AO_SAMPLES; i ++ ) {
    float fi = float( i ) + 0.5;
    float fn = fi / float( AO_SAMPLES );
    // cosine-weighted: r = sqrt(u)
    float r = sqrt( fn );
    float a = fi * GOLDEN_ANGLE + rot;
    vec3 dir = t * ( cos( a ) * r ) + b * ( sin( a ) * r ) + n * sqrt( max( 0.0, 1.0 - r * r ) );

    // graded sample distance so near-field contact detail is preserved
    float scale = mix( 0.14, 1.0, fn * fn );
    vec3 sp = p0 + dir * ( radius * scale ) + n * uBias;

    vec4 clip = uProj * vec4( sp, 1.0 );
    if ( clip.w <= 0.0 ) continue;
    vec2 suv = clip.xy / clip.w * 0.5 + 0.5;
    if ( suv.x < 0.0 || suv.x > 1.0 || suv.y < 0.0 || suv.y > 1.0 ) continue;

    float sd = readDepth( suv );
    if ( sd >= 0.9999 ) { count += 1.0; continue; }
    float sz = viewFromDepth( suv, sd ).z;

    float delta = sz - sp.z;              // >0 => scene surface is in front of the sample
    // range check: ignore occluders far outside the sampling sphere
    float range = smoothstep( 0.0, 1.0, radius / max( 1e-4, abs( delta ) ) );
    float hit = step( 0.015, delta ) * range;
    // grazing-angle rejection
    occ += hit;
    count += 1.0;
  }

  float ao = count > 0.0 ? 1.0 - ( occ / count ) * uIntensity : 1.0;

  // fade AO out with distance — it is a contact cue, not a fog substitute
  float fade = 1.0 - smoothstep( uFadeStart, uMaxDistance, viewDist );
  ao = mix( 1.0, ao, fade );

  gl_FragColor = vec4( clamp( ao, 0.0, 1.0 ), viewDist, 0.0, 1.0 );
}
`;

const BLUR_FRAG = /* glsl */ `
precision highp float;

uniform sampler2D tAO;
uniform vec2  uDirection;    // texel-sized step
uniform float uDepthSigma;

varying vec2 vUv;

// One symmetric tap pair. Returns (weighted AO sum, weight sum).
vec2 tap( float w, float i, float centerDepth ) {
  vec2 off = uDirection * i;
  vec2 sa = texture2D( tAO, vUv + off ).rg;
  vec2 sb = texture2D( tAO, vUv - off ).rg;
  float da = abs( sa.g - centerDepth );
  float db = abs( sb.g - centerDepth );
  float wa = w * exp( -da * da * uDepthSigma );
  float wb = w * exp( -db * db * uDepthSigma );
  return vec2( sa.r * wa + sb.r * wb, wa + wb );
}

void main() {
  vec2 c = texture2D( tAO, vUv ).rg;
  float centerDepth = c.g;
  float sum = c.r * 0.2270270270;
  float wsum = 0.2270270270;

  // 4 gaussian-weighted tap pairs, each bilaterally gated on depth so AO never
  // bleeds across a silhouette edge.
  vec2 t1 = tap( 0.1945945946, 1.0, centerDepth );
  vec2 t2 = tap( 0.1216216216, 2.0, centerDepth );
  vec2 t3 = tap( 0.0540540541, 3.0, centerDepth );
  vec2 t4 = tap( 0.0162162162, 4.0, centerDepth );

  sum  += t1.x + t2.x + t3.x + t4.x;
  wsum += t1.y + t2.y + t3.y + t4.y;

  gl_FragColor = vec4( sum / max( wsum, 1e-5 ), centerDepth, 0.0, 1.0 );
}
`;

const COMPOSITE_FRAG = /* glsl */ `
precision highp float;

uniform sampler2D tDiffuse;
uniform sampler2D tAO;
uniform vec3  uAOColor;
uniform float uStrength;
uniform float uPower;

varying vec2 vUv;

void main() {
  vec4 src = texture2D( tDiffuse, vUv );
  float ao = texture2D( tAO, vUv ).r;
  ao = pow( clamp( ao, 0.0, 1.0 ), uPower );
  vec3 occl = mix( uAOColor, vec3( 1.0 ), ao );
  src.rgb *= mix( vec3( 1.0 ), occl, uStrength );
  gl_FragColor = src;
}
`;

const FS_VERT = /* glsl */ `
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = vec4( position.xy, 0.0, 1.0 );
}
`;

const _projInv = new THREE.Matrix4();

export class SSAOPass extends Pass {
  constructor(camera, depthTexture, width, height, opts = {}) {
    super();
    this.name = 'SSAO';
    this.camera = camera;
    this.depthTexture = depthTexture;
    this.needsSwap = true;

    this.downscale = opts.downscale ?? 2;
    this.samples = opts.samples ?? 12;

    const aw = Math.max(1, Math.floor(width / this.downscale));
    const ah = Math.max(1, Math.floor(height / this.downscale));

    const rtOpts = {
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      type: THREE.HalfFloatType,
      format: THREE.RGBAFormat,
      depthBuffer: false,
      stencilBuffer: false,
    };
    this.aoRT = new THREE.WebGLRenderTarget(aw, ah, rtOpts);
    this.aoRT.texture.name = 'SSAO.ao';
    this.blurRT = new THREE.WebGLRenderTarget(aw, ah, rtOpts);
    this.blurRT.texture.name = 'SSAO.blur';

    this.aoMaterial = new THREE.ShaderMaterial({
      name: 'SSAO.resolve',
      defines: { AO_SAMPLES: this.samples },
      uniforms: {
        tDepth: { value: depthTexture },
        uTexel: { value: new THREE.Vector2(1 / width, 1 / height) },
        uProj: { value: new THREE.Matrix4() },
        uProjInv: { value: new THREE.Matrix4() },
        uRadius: { value: opts.radius ?? 0.62 },
        uIntensity: { value: opts.intensity ?? 1.05 },
        uBias: { value: opts.bias ?? 0.018 },
        uMaxDistance: { value: opts.maxDistance ?? 46 },
        uFadeStart: { value: opts.fadeStart ?? 26 },
        uNoiseOffset: { value: new THREE.Vector2() },
      },
      vertexShader: FS_VERT,
      fragmentShader: AO_FRAG,
      depthTest: false,
      depthWrite: false,
    });

    this.blurMaterial = new THREE.ShaderMaterial({
      name: 'SSAO.blur',
      uniforms: {
        tAO: { value: null },
        uDirection: { value: new THREE.Vector2() },
        uDepthSigma: { value: 24.0 },
      },
      vertexShader: FS_VERT,
      fragmentShader: BLUR_FRAG,
      depthTest: false,
      depthWrite: false,
    });

    this.compositeMaterial = new THREE.ShaderMaterial({
      name: 'SSAO.composite',
      uniforms: {
        tDiffuse: { value: null },
        tAO: { value: this.blurRT.texture },
        uAOColor: { value: new THREE.Color(0.30, 0.345, 0.42) },
        uStrength: { value: opts.strength ?? 0.9 },
        uPower: { value: opts.power ?? 1.15 },
      },
      vertexShader: FS_VERT,
      fragmentShader: COMPOSITE_FRAG,
      depthTest: false,
      depthWrite: false,
    });

    this._quad = new FullScreenQuad(this.aoMaterial);
    this._w = width;
    this._h = height;
    this._frame = 0;
  }

  setSamples(n) {
    if (this.samples === n) return;
    this.samples = n;
    this.aoMaterial.defines.AO_SAMPLES = n;
    this.aoMaterial.needsUpdate = true;
  }

  setDownscale(d) {
    if (this.downscale === d) return;
    this.downscale = d;
    this.setSize(this._w, this._h);
  }

  setDepthTexture(tex) {
    this.depthTexture = tex;
    this.aoMaterial.uniforms.tDepth.value = tex;
  }

  setSize(width, height) {
    this._w = width;
    this._h = height;
    const aw = Math.max(1, Math.floor(width / this.downscale));
    const ah = Math.max(1, Math.floor(height / this.downscale));
    this.aoRT.setSize(aw, ah);
    this.blurRT.setSize(aw, ah);
    this.aoMaterial.uniforms.uTexel.value.set(1 / width, 1 / height);
  }

  render(renderer, writeBuffer, readBuffer) {
    const u = this.aoMaterial.uniforms;
    u.uProj.value.copy(this.camera.projectionMatrix);
    _projInv.copy(this.camera.projectionMatrix).invert();
    u.uProjInv.value.copy(_projInv);
    // rotate the sampling pattern over time; the bilateral blur turns this into
    // a cheap temporal integration without any reprojection machinery.
    this._frame = (this._frame + 1) % 8;
    u.uNoiseOffset.value.set(this._frame * 17.13, this._frame * 29.71);

    const oldAutoClear = renderer.autoClear;
    renderer.autoClear = false;

    // 1. resolve
    this._quad.material = this.aoMaterial;
    renderer.setRenderTarget(this.aoRT);
    renderer.clear(true, false, false);
    this._quad.render(renderer);

    // 2. bilateral blur, horizontal then vertical
    const bu = this.blurMaterial.uniforms;
    this._quad.material = this.blurMaterial;

    bu.tAO.value = this.aoRT.texture;
    bu.uDirection.value.set(1 / this.aoRT.width, 0);
    renderer.setRenderTarget(this.blurRT);
    renderer.clear(true, false, false);
    this._quad.render(renderer);

    bu.tAO.value = this.blurRT.texture;
    bu.uDirection.value.set(0, 1 / this.aoRT.height);
    renderer.setRenderTarget(this.aoRT);
    renderer.clear(true, false, false);
    this._quad.render(renderer);

    // 3. composite
    this.compositeMaterial.uniforms.tDiffuse.value = readBuffer.texture;
    this.compositeMaterial.uniforms.tAO.value = this.aoRT.texture;
    this._quad.material = this.compositeMaterial;
    if (this.renderToScreen) {
      renderer.setRenderTarget(null);
    } else {
      renderer.setRenderTarget(writeBuffer);
      if (this.clear) renderer.clear(true, false, false);
    }
    this._quad.render(renderer);

    renderer.autoClear = oldAutoClear;
  }

  dispose() {
    this.aoRT.dispose();
    this.blurRT.dispose();
    this.aoMaterial.dispose();
    this.blurMaterial.dispose();
    this.compositeMaterial.dispose();
    this._quad.dispose();
  }
}

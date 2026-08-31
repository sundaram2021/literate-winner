import * as THREE from 'three';
import { clamp01, DEG } from '../core/mathx.js';

/**
 * Procedural late-afternoon "golden hour" sky.
 *
 * - Large inverted sphere, re-centred on the camera every frame, depthWrite off.
 * - Rayleigh-ish vertical gradient + Henyey-Greenstein Mie forward-scatter lobe
 *   around a low sun, so the whole lower half of the sky glows warm.
 * - Sun disc with a soft chromatic-ish glow, deliberately HDR (> 1.0) so it is the
 *   only thing in a clean frame that trips the bloom threshold.
 * - Three analytic-noise cloud layers (high cirrus, mid deck, low scud) that scroll
 *   at different rates and are lit from the sun direction.
 * - Generates its own PMREM environment map at boot so every PBR material gets
 *   image-based lighting from this exact sky.
 */

const SKY_VERT = /* glsl */ `
varying vec3 vDir;
void main() {
  vec4 wp = modelMatrix * vec4( position, 1.0 );
  vDir = wp.xyz - cameraPosition;
  gl_Position = projectionMatrix * viewMatrix * wp;
}
`;

const SKY_FRAG = /* glsl */ `
precision highp float;

uniform vec3  uSunDir;        // normalised, points FROM scene TO sun
uniform vec3  uSunColor;      // linear, HDR
uniform vec3  uZenith;
uniform vec3  uHorizon;
uniform vec3  uHorizonSun;
uniform vec3  uGround;
uniform vec3  uCloudLit;
uniform vec3  uCloudShadow;
uniform float uTime;
uniform float uHaze;
uniform float uCloudCover;
uniform float uCloudScale;
uniform float uSunSize;
uniform float uIntensity;

varying vec3 vDir;

const float PI = 3.14159265359;

float hash21( vec2 p ) {
  p = fract( p * vec2( 123.34, 345.45 ) );
  p += dot( p, p + 34.345 );
  return fract( p.x * p.y );
}

float vnoise( vec2 p ) {
  vec2 i = floor( p );
  vec2 f = p - i;
  f = f * f * ( 3.0 - 2.0 * f );
  float a = hash21( i );
  float b = hash21( i + vec2( 1.0, 0.0 ) );
  float c = hash21( i + vec2( 0.0, 1.0 ) );
  float d = hash21( i + vec2( 1.0, 1.0 ) );
  return mix( mix( a, b, f.x ), mix( c, d, f.x ), f.y );
}

float fbm( vec2 p, int oct ) {
  float s = 0.0;
  float a = 0.5;
  float norm = 0.0;
  mat2 m = mat2( 1.62, 1.18, -1.18, 1.62 );
  for ( int i = 0; i < 6; i ++ ) {
    if ( i >= oct ) break;
    s += a * vnoise( p );
    norm += a;
    p = m * p;
    a *= 0.5;
  }
  return s / max( norm, 1e-4 );
}

// Henyey-Greenstein
float hg( float mu, float g ) {
  float gg = g * g;
  return ( 1.0 - gg ) / ( 4.0 * PI * pow( max( 1.0 + gg - 2.0 * g * mu, 1e-4 ), 1.5 ) );
}

void main() {
  vec3 d = normalize( vDir );
  float mu = dot( d, uSunDir );

  // --- base atmosphere -----------------------------------------------------
  // t: 0 at zenith, 1 at the horizon. Pushed toward the horizon so the haze band
  // is thick and low, which is what sells "late afternoon, dusty".
  float up = max( d.y, 0.0 );
  float t = pow( 1.0 - up, 2.6 );
  vec3 sky = mix( uZenith, uHorizon, t );

  // warm wedge in the sun's azimuth, strongest low down
  float az = pow( clamp( mu * 0.5 + 0.5, 0.0, 1.0 ), 2.6 );
  sky = mix( sky, uHorizonSun, az * ( 0.18 + 0.82 * t ) );

  // Rayleigh phase adds a faint blue lift everywhere
  sky += uZenith * ( 0.055 * ( 0.75 * ( 1.0 + mu * mu ) ) );

  // Mie forward scatter: the glow the low sun smears across the haze.
  //
  // The lobe is deliberately TIGHT (g = 0.82 plus a small wide term) and uHaze is
  // low. The previous g = 0.72 / 0.35-weighted-wide pair at uHaze 2.35 put more
  // than 1.0 linear into the sky out to ~30 degrees off the sun, which after
  // exposure landed the whole upper third of the frame on the flat part of the
  // ACES shoulder — one undifferentiated white mass with no gradient, no cloud
  // structure and no skyline silhouettes. A narrow lobe clips only a tight halo
  // and leaves the rest of the sky on the linear part of the curve, where the
  // vertical gradient and the cloud decks are still readable.
  float mie = hg( mu, 0.82 ) + 0.18 * hg( mu, 0.42 );
  sky += uSunColor * mie * uHaze * ( 0.42 + 0.58 * t );

  // --- clouds --------------------------------------------------------------
  float cloudFade = smoothstep( -0.01, 0.19, d.y );
  if ( cloudFade > 0.001 ) {
    vec2 cuv = d.xz / ( max( d.y, 0.0 ) + 0.115 );
    cuv *= uCloudScale;

    // mid deck — the readable, shaped layer
    vec2 p2 = cuv * 0.62 + vec2( uTime * 0.0042, uTime * 0.0017 );
    float n2 = fbm( p2 + fbm( p2 * 2.1, 3 ) * 0.55, 5 );
    float c2 = smoothstep( uCloudCover, uCloudCover + 0.30, n2 );

    // high cirrus — stretched, fast, thin
    vec2 p1 = cuv * vec2( 0.19, 0.55 ) + vec2( uTime * 0.0105, uTime * 0.0026 );
    float n1 = fbm( p1, 4 );
    float c1 = smoothstep( 0.50, 0.86, n1 ) * 0.55;

    // low scud — small, dark, adds depth against the deck
    vec2 p3 = cuv * 1.85 + vec2( uTime * -0.0075, uTime * 0.0043 );
    float n3 = fbm( p3, 4 );
    float c3 = smoothstep( 0.60, 0.92, n3 ) * 0.42;

    float cover = clamp( c2 + c1 * ( 1.0 - c2 ) + c3 * ( 1.0 - c2 ), 0.0, 1.0 );
    cover *= cloudFade;

    // fake self-shadowing: thicker noise = darker core, and the sun-facing
    // side of every puff picks up the warm rim.
    float thick = clamp( n2 * 1.3 + c3 * 0.4, 0.0, 1.0 );
    float rim = pow( clamp( mu * 0.5 + 0.5, 0.0, 1.0 ), 3.2 );
    vec3 cc = mix( uCloudShadow, uCloudLit, clamp( ( 1.0 - thick ) * 0.75 + rim * 0.85, 0.0, 1.0 ) );
    // silver lining right on the sun
    cc += uSunColor * rim * 0.13 * ( 1.0 - thick );

    sky = mix( sky, cc, cover * 0.94 );
  }

  // --- sun disc + glow -----------------------------------------------------
  // The disc stays well above the bloom threshold (RenderPipeline: 1.9) so it is
  // still the thing that blooms, but the WIDE component of the glow is cut hard.
  // The old pow(mu, 90) * 0.30 * 3.0 term put ~0.9 linear of neutral-ish light
  // across a ~15 degree cap around the sun and, worse, it was added AFTER the
  // cloud mix — so it painted straight over the cloud deck exactly where the
  // reference frames show the most structure.
  float ang = acos( clamp( mu, -1.0, 1.0 ) );
  float disc = smoothstep( uSunSize * 1.9, uSunSize * 0.72, ang );
  float glow = pow( clamp( mu, 0.0, 1.0 ), 1500.0 ) * 2.1
             + pow( clamp( mu, 0.0, 1.0 ), 190.0 ) * 0.22;
  // the disc is dimmed where the cloud deck covers it, but never fully killed
  sky += uSunColor * ( disc * 21.0 + glow * 1.9 );

  // --- below the horizon ---------------------------------------------------
  float below = smoothstep( 0.008, -0.055, d.y );
  vec3 grd = mix( uGround, uGround * 1.45 + uHorizonSun * 0.12, pow( clamp( mu * 0.5 + 0.5, 0.0, 1.0 ), 2.0 ) );
  sky = mix( sky, grd, below * 0.94 );

  gl_FragColor = vec4( max( sky * uIntensity, vec3( 0.0 ) ), 1.0 );
}
`;

/** sRGB-authored hex -> linear-working THREE.Color */
function lin(hex) {
  const c = new THREE.Color();
  c.setHex(hex, THREE.SRGBColorSpace);
  return c;
}

/**
 * AERIAL PERSPECTIVE — the cool complement, and the reason this file exports two
 * different "distance" colours instead of one.
 *
 * `horizonColor` is what the sky actually looks like at the horizon line. Because
 * this is a low-sun sky it is a warm golden haze in the sun's azimuth, and the
 * previous rig fed exactly that colour into `FogExp2`. Every surface in the level
 * was therefore blended, with distance, toward saturated ochre — on top of already
 * warm sand albedo under a warm key. That is the whole "the frame is monochrome"
 * defect: the fog was a hue *amplifier*, and it was applied to more of the frame
 * than any other single term in the renderer.
 *
 * Real aerial perspective does the opposite. Rayleigh scattering in the intervening
 * air is blue no matter what colour the key light is, so distance always shifts
 * COOLER and lower-chroma than the surface it veils — which is why a warm desert
 * frame still reads as having depth: near sand is hot, far sand is a cool dusty
 * grey. `aerialColor` is that: a desaturated blue-grey dust with only a whisper of
 * the sun's warmth mixed back in so it belongs to this sky rather than to a
 * different one, and a luminance (~0.19 linear) chosen to LIFT shadowed distant
 * geometry rather than crush it (REFERENCE.md criterion 14).
 */
const _AERIAL_DUST = lin(0x7d90a8);
const _AERIAL_WARM = lin(0xb9a894);

export class Sky {
  constructor(ctx, opts = {}) {
    this.ctx = ctx;
    this.radius = opts.radius ?? 900;

    // Art direction: low sun, ~7 degrees above the horizon, warm key.
    this.sunDir = new THREE.Vector3();
    this.setSunAngles(opts.azimuth ?? 118, opts.elevation ?? 7.5);

    this.uniforms = {
      uSunDir: { value: this.sunDir },
      uSunColor: { value: lin(0xffb267).multiplyScalar(1.0) },
      uZenith: { value: lin(0x2c4f78).multiplyScalar(0.42) },
      uHorizon: { value: lin(0x8f9aa4).multiplyScalar(0.60) },
      uHorizonSun: { value: lin(0xffb676).multiplyScalar(0.86) },
      uGround: { value: lin(0x4a4038).multiplyScalar(0.20) },
      // Cloud lit/shadow pair carries most of the sky's cool complement: the
      // shadowed side of every puff is a cool slate, the sunlit crown a warm
      // cream. Lit is pulled down from 0.82 because at the old value the deck
      // itself was the second-brightest thing in frame after the sun and blew
      // out alongside it; shadow is pushed up from 0.30 so the cool side is
      // actually visible instead of reading as a hole.
      uCloudLit: { value: lin(0xffd7ac).multiplyScalar(0.60) },
      uCloudShadow: { value: lin(0x64708c).multiplyScalar(0.40) },
      uTime: { value: 0 },
      // See the Mie note in the fragment shader: 2.35 blew the upper third of
      // every sunward frame to flat white.
      uHaze: { value: 1.10 },
      uCloudCover: { value: 0.46 },
      uCloudScale: { value: 1.35 },
      uSunSize: { value: 0.019 },
      uIntensity: { value: 1.0 },
    };

    this.material = new THREE.ShaderMaterial({
      name: 'SkyDome',
      uniforms: this.uniforms,
      vertexShader: SKY_VERT,
      fragmentShader: SKY_FRAG,
      side: THREE.BackSide,
      depthWrite: false,
      depthTest: true,
      fog: false,
      toneMapped: false,
    });

    this.geometry = new THREE.SphereGeometry(this.radius, 40, 26);
    this.mesh = new THREE.Mesh(this.geometry, this.material);
    this.mesh.name = 'SkyDome';
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = -10000;
    this.mesh.matrixAutoUpdate = true;

    this.envMap = null;
    this._pmrem = null;
    this._pmremRT = null;

    // CPU-side approximations of the shader, used for fog + light colours so the
    // horizon never mismatches the fog (the classic "grey curtain" failure).
    this.horizonColor = new THREE.Color();
    // Cool, low-chroma distance haze. This is the colour `Lighting` puts into
    // FogExp2 — see the _AERIAL_DUST note above for why it is NOT horizonColor.
    this.aerialColor = new THREE.Color();
    this.sunLightColor = new THREE.Color();
    this._recomputeDerived();
  }

  setSunAngles(azimuthDeg, elevationDeg) {
    const az = azimuthDeg * DEG;
    const el = elevationDeg * DEG;
    const ce = Math.cos(el);
    this.sunDir.set(Math.cos(az) * ce, Math.sin(el), Math.sin(az) * ce).normalize();
    this.elevation = elevationDeg;
    this.azimuth = azimuthDeg;
    return this.sunDir;
  }

  /** `dir` points FROM the sun TO the scene (LevelData.sunDir convention). */
  setSunDirFromLevel(dir) {
    if (!dir) return;
    this.sunDir.copy(dir).multiplyScalar(-1).normalize();
    if (this.sunDir.y < 0.045) {
      // keep the sun above the horizon or the whole frame goes to mud
      this.sunDir.y = 0.045;
      this.sunDir.normalize();
    }
    this.elevation = Math.asin(this.sunDir.y) / DEG;
    this._recomputeDerived();
  }

  _recomputeDerived() {
    // Blend of horizon haze and the warm sun wedge — what the fog must match.
    const u = this.uniforms;
    const low = clamp01(1.0 - this.sunDir.y * 2.2); // low sun -> more warmth
    this.horizonColor
      .copy(u.uHorizon.value)
      .lerp(u.uHorizonSun.value, 0.34 + 0.30 * low)
      .multiplyScalar(0.92);

    // Aerial-perspective dust: cool, desaturated, mid-value. The lerp toward the
    // warm end is small on purpose — enough that the haze reads as belonging to a
    // golden-hour sky, nowhere near enough to make it a second warm light source.
    //
    // MEASURED CALIBRATION. At lerp 0.15 / scale 0.56 this landed as sRGB
    // (118, 121, 129) at linear luminance 0.19 and it was too much of a good
    // thing: shot 05's midtone mean went from R-B = -6 to R-B = -54, i.e. the fog
    // stopped being a depth cue and became a blue wash over the whole midground,
    // and because it was DARKER than the old warm fog (linear luma 0.19 vs 0.32)
    // it dragged distant geometry down instead of lifting it. Warmed to near-
    // neutral and brightened: the useful signal is the fog being *cooler and
    // lower-chroma than the sand it veils*, which only needs B/R ~1.2, not a
    // blue filter. Lands at sRGB ~(140, 143, 150), linear luma ~0.27 — above the
    // shadow floor, so far surfaces lift the way criterion 14 requires.
    this.aerialColor
      .copy(_AERIAL_DUST)
      .lerp(_AERIAL_WARM, 0.26 + 0.10 * low)
      .multiplyScalar(0.72 + 0.10 * low);

    // Direct sunlight gets warmer and weaker as the sun drops.
    const warm = new THREE.Color(1.0, 0.78, 0.52);
    const neutral = new THREE.Color(1.0, 0.95, 0.88);
    this.sunLightColor.copy(neutral).lerp(warm, 0.55 + 0.35 * low);
  }

  /** Build the PMREM env map from this exact sky. Call once, after the renderer exists. */
  buildEnvironment(renderer) {
    // A throwaway scene with a small copy of the dome — PMREMGenerator.fromScene
    // wants everything inside [near, far].
    const scene = new THREE.Scene();
    const g = new THREE.SphereGeometry(48, 32, 20);
    const m = this.material.clone();
    m.uniforms = this.uniforms; // share, so a sun change can re-bake cheaply
    m.side = THREE.BackSide;
    m.depthWrite = false;
    const dome = new THREE.Mesh(g, m);
    dome.frustumCulled = false;
    scene.add(dome);

    if (!this._pmrem) {
      this._pmrem = new THREE.PMREMGenerator(renderer);
      this._pmrem.compileEquirectangularShader();
    }
    if (this._pmremRT) {
      this._pmremRT.dispose();
      this._pmremRT = null;
    }
    // sigma > 0 gives an extra blur convolution — smooths the cloud noise so
    // rough metals do not sparkle with high-frequency env aliasing.
    this._pmremRT = this._pmrem.fromScene(scene, 0.035, 0.5, 200);
    this.envMap = this._pmremRT.texture;

    g.dispose();
    m.dispose();
    return this.envMap;
  }

  update(dt, cameraPosition) {
    this.uniforms.uTime.value += dt;
    if (cameraPosition) this.mesh.position.copy(cameraPosition);
  }

  dispose() {
    this.geometry.dispose();
    this.material.dispose();
    if (this._pmremRT) this._pmremRT.dispose();
    if (this._pmrem) this._pmrem.dispose();
    this._pmremRT = null;
    this._pmrem = null;
    this.envMap = null;
  }
}

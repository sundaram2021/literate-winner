import * as THREE from 'three';
import { Pass, FullScreenQuad } from 'three/addons/postprocessing/Pass.js';

/**
 * The single combined "film" pass. Everything that a real camera + DI would do,
 * in one fragment shader, one full-screen draw:
 *
 *   sample  -> barrel distortion + chromatic aberration + optional radial blur
 *           -> unsharp-mask sharpen (fights AA/upscale softness)
 *   tone    -> exposure -> ACES filmic RRT/ODT fit  (display-referred from here on)
 *   grade   -> lift / gamma / gain, 3x3 channel mixer, luminance split-tone
 *              (teal shadows, warm highlights), saturation, filmic S-contrast
 *   fx      -> lens vignette, damage vignette, hit flash, low-health desat+pulse
 *   sensor  -> two-octave animated grain, luminance weighted (heavy in shadows,
 *              nearly gone in highlights — the way a real sensor behaves)
 *   encode  -> sRGB OETF, so the SMAA pass downstream gets perceptual data and
 *              its luma edge detection actually works
 *
 * The pass consumes linear HDR and emits final sRGB. `FinalOutputPass` after the
 * AA is therefore a locked pass-through (see that file for why).
 *
 * OWNERSHIP CONTRACT — this pass is the ONLY tone map and the ONLY sRGB encode in
 * the chain, so `RenderPipeline` must keep `renderer.toneMapping =
 * THREE.NoToneMapping`. If the renderer tone maps as well, material shaders ACES
 * the scene on the way into the HDR buffer and this pass ACESes it again; the
 * result is a desaturated, range-compressed image whose midtones sit low enough
 * that the S-contrast below clips them to black.
 *
 * Two numeric details that are easy to get wrong:
 *
 *  - The ACES fit here includes three's `1.0 / 0.6` pre-exposure, so `uExposure`
 *    means exactly what `renderer.toneMappingExposure` means under
 *    `ACESFilmicToneMapping`. Without it the pass is ~1.67x darker than stock
 *    three at the same nominal exposure.
 *  - The S-contrast is a POWER curve about the pivot, not `(c - p) * k + p`. The
 *    affine form subtracts a fixed `p * (k - 1)` from every channel, which is a
 *    hard black clip at that value — at k = 1.10 / p = 0.42 it erased everything
 *    below sRGB ~57, i.e. every shadow in the game. The power form is monotonic
 *    and pins both 0 and the pivot.
 */

const FS_VERT = /* glsl */ `
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = vec4( position.xy, 0.0, 1.0 );
}
`;

const FILM_FRAG = /* glsl */ `
precision highp float;

uniform sampler2D tDiffuse;
uniform vec2  uResolution;
uniform float uTime;

// tone
uniform float uExposure;

// grade
uniform vec3  uLift;
uniform vec3  uGamma;
uniform vec3  uGain;
uniform vec3  uMixR;
uniform vec3  uMixG;
uniform vec3  uMixB;
uniform vec3  uShadowTint;
uniform vec3  uHighlightTint;
uniform float uSplitBalance;
uniform float uSplitStrength;
uniform float uSaturation;      // global trim on top of the shaped curve below
uniform vec3  uSatBands;        // shadow / mid / highlight chroma gain
uniform vec2  uSatBandEdge;     // luminance where shadow ends / highlight begins
uniform vec2  uSatHueGain;      // warm gain, cool gain
uniform float uContrast;
uniform float uPivot;
uniform vec2  uShoulder;        // knee position, compression strength

// lens
uniform float uChromatic;
uniform float uDistortion;
uniform float uVignette;
uniform float uSharpen;
uniform float uRadialBlur;

// gameplay
uniform float uDamageVignette;
uniform float uHitFlash;
uniform float uLowHealth;

// sensor
uniform float uGrain;

varying vec2 vUv;

const vec3 LUMA = vec3( 0.2126, 0.7152, 0.0722 );

// ---------------------------------------------------------------- ACES fit
// Stephen Hill's RRT+ODT approximation. mat3 args are column-major.
const mat3 ACES_IN = mat3(
  0.59719, 0.07600, 0.02840,
  0.35458, 0.90834, 0.13383,
  0.04823, 0.01566, 0.83777
);
const mat3 ACES_OUT = mat3(
   1.60475, -0.10208, -0.00327,
  -0.53108,  1.10813, -0.07276,
  -0.07367, -0.00605,  1.07602
);

vec3 acesFitted( vec3 c ) {
  // three's ACESFilmicToneMapping applies this pre-exposure before the fit.
  // Keeping it means uExposure is interchangeable with toneMappingExposure.
  c *= 1.0 / 0.6;
  c = ACES_IN * c;
  vec3 a = c * ( c + 0.0245786 ) - 0.000090537;
  vec3 b = c * ( 0.983729 * c + 0.4329510 ) + 0.238081;
  c = a / b;
  c = ACES_OUT * c;
  return clamp( c, 0.0, 1.0 );
}

vec3 srgbOETF( vec3 c ) {
  return mix(
    c * 12.92,
    pow( max( c, vec3( 0.0 ) ), vec3( 0.41666 ) ) * 1.055 - 0.055,
    step( vec3( 0.0031308 ), c )
  );
}

float hash13( vec3 p ) {
  p = fract( p * 0.1031 );
  p += dot( p, p.yzx + 33.33 );
  return fract( ( p.x + p.y ) * p.z );
}

vec3 sampleScene( vec2 uv ) {
  return texture2D( tDiffuse, clamp( uv, vec2( 0.0 ), vec2( 1.0 ) ) ).rgb;
}

void main() {
  vec2 texel = 1.0 / uResolution;
  vec2 d = vUv - 0.5;
  float r2 = dot( d, d );
  float r = sqrt( r2 );

  // ---- barrel distortion ---------------------------------------------------
  vec2 uv = 0.5 + d * ( 1.0 + uDistortion * r2 );

  // ---- unsharp mask on the green/base channel path -------------------------
  vec3 base = sampleScene( uv );
  if ( uSharpen > 0.001 ) {
    vec2 o = texel * 1.35;
    vec3 blur = sampleScene( uv + vec2(  o.x,  o.y ) )
              + sampleScene( uv + vec2( -o.x,  o.y ) )
              + sampleScene( uv + vec2(  o.x, -o.y ) )
              + sampleScene( uv + vec2( -o.x, -o.y ) );
    blur *= 0.25;
    base = max( base + ( base - blur ) * uSharpen, vec3( 0.0 ) );
  }

  // ---- chromatic aberration, growing toward the frame edge -----------------
  // Pure r^4 falloff with NO constant term: real lateral CA is zero on the
  // optical axis. The previous 0.22 + r2 * 2.9 kept a fixed base offset over
  // the whole frame, which put visible red/cyan fringes on every high-contrast
  // thin feature (power lines, railings) right through the middle of the image.
  if ( uChromatic > 0.0001 ) {
    vec2 ca = d * uChromatic * ( r2 * r2 * 22.0 );
    base.r = sampleScene( uv + ca ).r;
    base.b = sampleScene( uv - ca ).b;
  }

  // ---- radial blur (explosion / concussion punch) --------------------------
  if ( uRadialBlur > 0.001 ) {
    vec3 acc = base;
    float w = 1.0;
    for ( int i = 1; i <= 6; i ++ ) {
      float t = float( i ) / 6.0;
      float s = 1.0 + t * uRadialBlur * 0.09;
      acc += sampleScene( 0.5 + d * s ) * ( 1.0 - t * 0.55 );
      w += ( 1.0 - t * 0.55 );
    }
    base = mix( base, acc / w, clamp( uRadialBlur, 0.0, 1.0 ) );
  }

  // ---- tone map ------------------------------------------------------------
  // The one and only tone map in the chain. uExposure is a scene-referred
  // multiplier applied to linear HDR immediately before the fit.
  vec3 col = acesFitted( base * uExposure );

  // ---- channel mixer -------------------------------------------------------
  col = vec3(
    dot( col, uMixR ),
    dot( col, uMixG ),
    dot( col, uMixB )
  );
  col = max( col, vec3( 0.0 ) );

  // ---- lift / gamma / gain -------------------------------------------------
  col = col * uGain + uLift * ( 1.0 - col );
  col = pow( max( col, vec3( 1e-5 ) ), 1.0 / max( uGamma, vec3( 1e-3 ) ) );

  // ---- split tone ----------------------------------------------------------
  float lum = dot( col, LUMA );
  // The shadow tint is rolled OFF again below ~code 40, so it peaks in the low
  // mids rather than at absolute black. Two reasons: the cool floor under the
  // blacks is already supplied by uLift and stacking the tint on top of it drove
  // the darkest pixels to a navy that no amount of chroma shaping could rescue;
  // and because the tint is additive, a fixed offset is an ENORMOUS relative
  // shift at the bottom of a display-referred range (+0.013 linear-of-display is
  // ~code 33 in sRGB at black, versus ~code 3 at mid grey).
  float shadowW = ( 1.0 - smoothstep( 0.0, uSplitBalance, lum ) )
                * smoothstep( 0.0, 0.055, lum );
  float highW = smoothstep( uSplitBalance, 1.0, lum );
  col += uShadowTint * ( shadowW * uSplitStrength );
  col += uHighlightTint * ( highW * uSplitStrength );
  col = max( col, vec3( 0.0 ) );

  // ---- saturation: SHAPED, not a flat multiplier ---------------------------
  // A single uSaturation number is the wrong instrument for a desert grade, and
  // at 1.02 it was doing nothing at all while the frame collapsed into one narrow
  // ochre band. Three things have to happen at once, and they pull in opposite
  // directions, so they need separate controls:
  //
  //  1. per LUMINANCE BAND (uSatBands): the highlight shoulder must LOSE chroma,
  //     because ACES already desaturates as it rolls off and any chroma left up
  //     there just reads as a saturated orange smear across the sky. Shadows and
  //     midtones must GAIN chroma, because that is where the cool complement and
  //     every authored accent object actually live.
  //  2. per WARM/COOL AXIS (uSatHueGain): the dominant warm mass must not gain
  //     chroma — it is already the loudest hue in frame and boosting it globally
  //     is precisely how you get the monochrome ochre wall. The cool complement
  //     needs a real boost to survive a warm-dominant exposure at all.
  //  3. HUE MUST BE PRESERVED. This scales the chroma *vector* uniformly, it never
  //     rotates it, so teal doors stay their authored teal and rust stays rust.
  //     Nothing here can manufacture an orange-and-teal duotone out of hues the
  //     level author did not put in the scene.
  lum = dot( col, LUMA );
  float shW = 1.0 - smoothstep( 0.0, uSatBandEdge.x, lum );
  float hiW = smoothstep( uSatBandEdge.y, 1.0, lum );
  float satBand = uSatBands.x * shW
                + uSatBands.z * hiW
                + uSatBands.y * max( 1.0 - shW - hiW, 0.0 );

  vec3 dev = col - vec3( lum );
  // dev.r - dev.b is the warm/cool axis of the chroma vector: positive is
  // orange/amber/red, negative is teal/blue. Smoothstepped through zero so there
  // is no hue boundary artefact on near-neutral pixels.
  float coolness = smoothstep( 0.012, -0.012, dev.r - dev.b );
  float satHue = mix( uSatHueGain.x, uSatHueGain.y, coolness );

  col = vec3( lum ) + dev * ( satBand * satHue * uSaturation );
  col = max( col, vec3( 0.0 ) );

  // ---- filmic S contrast about the pivot -----------------------------------
  // POWER form, not affine: pivot * (c / pivot)^k. Monotonic, pins 0 -> 0 and
  // pivot -> pivot, so raising contrast steepens the curve without ever
  // subtracting a constant off the bottom of the range. The affine form this
  // replaces was clipping every value below pivot * (k - 1) to pure black.
  float pv = max( uPivot, 1e-3 );
  col = pv * pow( max( col, vec3( 0.0 ) ) / pv, vec3( uContrast ) );

  // ---- highlight shoulder --------------------------------------------------
  // f(c) = c / (1 + k * (c - p)) above the knee p. f'(c) = (1 - k*p) / D^2, so the
  // slope just above the knee is (1 - k*p) and the curve is monotonic for k*p < 1.
  //
  // The previous p = 0.92 / k = 0.85 pair gives k*p = 0.78, i.e. a residual slope
  // of 0.22 — the top of the range was almost FLAT, so three stops of sky detail
  // arrived at the display within 4 code values of each other and read as one
  // white mass. Moving the knee down to 0.86 and cutting k to 0.48 gives k*p =
  // 0.41 and a residual slope of 0.59: the roll-off starts earlier (so it is a
  // shoulder, not a cliff) but stays steep enough that the sky gradient, the
  // cloud edges and the skyline silhouettes are all still separable in code
  // values. f(1.0) = 0.937, so nothing but a genuine emitter reaches pure white.
  col = col / ( 1.0 + max( col - uShoulder.x, vec3( 0.0 ) ) * uShoulder.y );

  // ---- low health: desaturate + slow pulse --------------------------------
  if ( uLowHealth > 0.001 ) {
    float pulse = 0.5 + 0.5 * sin( uTime * 4.6 );
    float lh = uLowHealth;
    float g = dot( col, LUMA );
    col = mix( col, vec3( g ), lh * 0.45 );
    col *= 1.0 - lh * 0.10 * pulse;
    col += vec3( 0.10, 0.006, 0.010 ) * lh * smoothstep( 0.45, 0.72, r ) * ( 0.55 + 0.45 * pulse );
  }

  // ---- lens vignette -------------------------------------------------------
  vec2 vq = d;
  vq.x *= uResolution.x / max( uResolution.y, 1.0 );
  float vr = length( vq ) * 1.28;
  float vig = smoothstep( 1.12, 0.20, vr );
  col *= mix( 1.0, vig, uVignette );

  // ---- damage vignette -----------------------------------------------------
  // Strictly a rim effect. r = length(vUv - 0.5): 0 at the crosshair, 0.5 at
  // the edge midpoints, 0.707 in the corners. Starting the ramp at 0.46 leaves
  // the central ~66% of the frame area completely clear, so the crosshair and
  // whatever the player is aiming at are never tinted or obscured — only the
  // outer border reddens, and only the corners approach full strength.
  if ( uDamageVignette > 0.001 ) {
    float dv = uDamageVignette * smoothstep( 0.46, 0.75, r );
    col = mix( col, vec3( 0.42, 0.020, 0.018 ), dv * 0.48 );
    col += vec3( 0.30, 0.010, 0.008 ) * dv * 0.22;
  }

  // ---- hit flash -----------------------------------------------------------
  col += vec3( 0.95, 0.90, 0.82 ) * ( uHitFlash * 0.22 );

  // ---- sensor grain --------------------------------------------------------
  if ( uGrain > 0.0001 ) {
    float t = floor( uTime * 24.0 );          // 24 fps grain, not per-frame hash
    vec2 gp = vUv * uResolution;
    float n1 = hash13( vec3( gp * 0.75, t ) );
    float n2 = hash13( vec3( gp * 2.31 + 41.7, t * 1.37 + 7.0 ) );
    float n = ( n1 - 0.5 ) * 0.72 + ( n2 - 0.5 ) * 0.28;

    float g = dot( col, LUMA );
    // heavy in the low mids, fades in the highlights, fades again in pure black
    float w = mix( 1.0, 0.16, smoothstep( 0.02, 0.62, g ) );
    w *= smoothstep( 0.0, 0.045, g );
    col += n * uGrain * w;
  }

  col = clamp( col, 0.0, 1.0 );
  gl_FragColor = vec4( srgbOETF( col ), 1.0 );
}
`;

export class FilmPass extends Pass {
  constructor(width, height, opts = {}) {
    super();
    this.name = 'Film';
    this.needsSwap = true;

    this.uniforms = {
      tDiffuse: { value: null },
      uResolution: { value: new THREE.Vector2(width, height) },
      uTime: { value: 0 },

      // 1.45 -> 1.28. The exposure fix that preceded this grade was correct in
      // the shadows but landed p50 at code 110-136 in the sunward shots, i.e.
      // *above* its own stated 37-102 target, which parked the whole sunlit
      // midtone on the flat part of the ACES shoulder. Backing off 0.2 stop pulls
      // the sunlit mass back onto the linear part of the curve (where it has
      // tonal separation and holds chroma) and is compensated in the shadows by
      // the raised uGamma / cool uLift below, so p5 stays inside 21-37.
      uExposure: { value: opts.exposure ?? 1.28 },

      // Grade: MW-ish. Slightly lifted cool shadows, gain pulled a touch out of
      // blue so highlights read warm, gamma bent to keep midtones from muddying.
      //
      // uGamma > 1 is the shadow/midtone lift (the shader does pow(c, 1/gamma)),
      // and it is the right tool for opening up shadow detail because it pins
      // both 0 and 1 — unlike uLift, which raises absolute black as well. uLift
      // is therefore kept small and used only to put a faint cool floor under
      // the blacks so nothing in the frame is ever pure 0.
      // The lift is the cool floor under the blacks and it is where the frame's
      // coolest pixel comes from. Blue raised 0.019 -> 0.027 and red trimmed so
      // the very bottom of the range is unambiguously blue-grey, per criterion 15.
      uLift: { value: new THREE.Vector3(0.007, 0.010, 0.017) },
      // Gamma ordering matters: gamma > 1 lifts, so gamma.b > gamma.r means the
      // shadow/midtone LIFT is cooler than it is warm. Previously it was the other
      // way round (1.115 R vs 1.085 B), which quietly warmed every shadow in the
      // game and cancelled the hemisphere's cool sky bounce.
      uGamma: { value: new THREE.Vector3(1.130, 1.135, 1.148) },
      // 1.045/0.945 was a 10% red-over-blue tilt applied to the ENTIRE image, on
      // top of a warm key, warm albedo and (formerly) warm fog. Halved: the frame
      // should be warm because the light and the sand are warm, not because the
      // gain is standing on the blue channel.
      uGain: { value: new THREE.Vector3(1.026, 1.008, 0.974) },

      // Channel mixer: bleed a little green into red and a little red into green
      // to break the plasticky primary separation you get from pure sRGB output.
      // The red row's green bleed is trimmed (0.045 -> 0.034) because green-into-
      // red is a push toward orange, and orange is the hue this grade is trying to
      // stop dominating.
      uMixR: { value: new THREE.Vector3(0.972, 0.034, -0.006) },
      uMixG: { value: new THREE.Vector3(0.030, 0.955, 0.015) },
      uMixB: { value: new THREE.Vector3(-0.010, 0.052, 0.958) },

      // Split-tone is now the *secondary* source of the cool-shadow / warm-
      // highlight separation; the primary source is the two-tone HemisphereLight
      // bounce in Lighting.js, which is physical and keeps form. So the tint
      // amounts here are deliberately smaller than they were.
      // The previous pass halved the shadow blue on the theory that the
      // hemisphere would carry it physically. The hemisphere does carry the part
      // that is a function of surface normal — but the split-tone is what reaches
      // the pixels the hemisphere cannot: fogged distance, ambient-occluded
      // crevices, and anything whose material has a low envMapIntensity. With
      // both at half strength the frame had no cool anywhere. Restored and then
      // some: blue 0.020 -> 0.038, and red pushed negative so shadow is a true
      // blue-cyan rather than a blue-tinted grey.
      // Measured, not guessed. At (-0.017, 0.004, 0.038) the shadow band mean came
      // back as RGB (7, 31, 74) with saturation 0.90 — the negative red had been
      // clamped almost to zero and every shadow in the game was navy. The blue is
      // now a third of that and the red offset is ZERO: subtracting red in the
      // shadows cannot make them cooler in any useful sense, it just clips the
      // channel and turns dark corners magenta under the vignette. The cool
      // direction comes from uSatHueGain (which preserves hue), from the cool
      // aerial fog, and from the hemisphere's sky bounce — all of which keep form.
      uShadowTint: { value: new THREE.Vector3(0.0, 0.003, 0.013) }, // teal
      // Warm, but with the blue SUBTRACTION nearly removed (-0.024 -> -0.007).
      // Draining blue out of the highlights is what turns a bright sky into
      // neutral white paper; REFERENCE.md criterion 13 requires the brightest sky
      // pixels to retain a tint, which means leaving their blue channel alone and
      // controlling the warmth with the red/green lift instead.
      uHighlightTint: { value: new THREE.Vector3(0.032, 0.013, -0.007) }, // warm
      uSplitBalance: { value: 0.44 },
      uSplitStrength: { value: 1.0 },

      // Global trim; the SHAPE now lives in uSatBands / uSatHueGain.
      uSaturation: { value: opts.saturation ?? 1.0 },
      // shadow / mid / highlight chroma gain. Shadow is deliberately NOT above 1:
      // shadow chroma multiplies whatever cool cast the fill and the fog already
      // put there, and at 1.14 x the 1.34 cool gain below (an effective 1.53) the
      // result was a blue cartoon. Highlights lose a fifth of their chroma so the
      // sky rolls off to a tinted cream instead of a saturated orange smear.
      uSatBands: { value: new THREE.Vector3(1.0, 1.05, 0.80) },
      uSatBandEdge: { value: new THREE.Vector2(0.24, 0.60) },
      // warm gain, cool gain — the complementary accent lives here, and this is
      // the one lever that CANNOT shift hue, only chroma, so it is the safe place
      // to ask for a cool complement. 1.15 is enough for teal doors, the
      // faded-blue truck and the canal water to register as coloured objects;
      // 1.34 tipped the whole midground into teal.
      uSatHueGain: { value: new THREE.Vector2(0.97, 1.15) },

      uContrast: { value: opts.contrast ?? 1.15 },
      uPivot: { value: opts.pivot ?? 0.40 },
      uShoulder: { value: new THREE.Vector2(0.86, 0.48) },

      uChromatic: { value: opts.chromatic ?? 0.0006 },
      uDistortion: { value: opts.distortion ?? 0.030 },
      uVignette: { value: opts.vignette ?? 0.42 },
      uSharpen: { value: opts.sharpen ?? 0.34 },
      uRadialBlur: { value: 0 },

      uDamageVignette: { value: 0 },
      uHitFlash: { value: 0 },
      uLowHealth: { value: 0 },

      uGrain: { value: opts.grain ?? 0.030 },
    };

    this.material = new THREE.ShaderMaterial({
      name: 'FilmGrade',
      uniforms: this.uniforms,
      vertexShader: FS_VERT,
      fragmentShader: FILM_FRAG,
      depthTest: false,
      depthWrite: false,
    });

    this._quad = new FullScreenQuad(this.material);
  }

  setSize(width, height) {
    this.uniforms.uResolution.value.set(width, height);
  }

  render(renderer, writeBuffer, readBuffer, deltaTime) {
    this.uniforms.tDiffuse.value = readBuffer.texture;
    this.uniforms.uTime.value += Number.isFinite(deltaTime) ? deltaTime : 0.016;

    if (this.renderToScreen) {
      renderer.setRenderTarget(null);
    } else {
      renderer.setRenderTarget(writeBuffer);
      if (this.clear) renderer.clear();
    }
    this._quad.render(renderer);
  }

  dispose() {
    this.material.dispose();
    this._quad.dispose();
  }
}

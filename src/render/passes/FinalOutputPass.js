import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';

/**
 * OutputPass with its define rebuild locked to pass-through.
 *
 * Stock OutputPass reads `renderer.toneMapping` / `renderer.outputColorSpace` every
 * frame and recompiles itself to apply a tone map + the sRGB OETF. Our FilmPass has
 * *already* done the ACES transform and the sRGB encode — deliberately, so that:
 *
 *   - the colour grade happens in display-referred space, where lift/gamma/gain,
 *     split-toning and an S-curve behave like an actual DI instead of like
 *     arbitrary maths on unbounded scene values, and
 *   - SMAA downstream sees perceptual data, which is the only way its luma edge
 *     detection thresholds mean anything.
 *
 * So this final pass exists to be the mandated last link and to do the screen
 * blit, and nothing else. Letting it tone map again would double-crush the image,
 * and letting it apply the sRGB OETF again would wash the midtones out.
 *
 * `renderer.toneMapping` is `NoToneMapping` (RenderPipeline owns that decision) and
 * `outputColorSpace` is sRGB, so stock OutputPass would still add SRGB_TRANSFER.
 * The empty `defines` plus the cache pre-seed below is what keeps this a genuine
 * pass-through regardless of renderer state. Verified: with the cache pre-seeded
 * every frame the base class's rebuild branch is never taken.
 */
export class FinalOutputPass extends OutputPass {
  constructor() {
    super();
    this.name = 'Output';
    this.material.defines = {};
    this.material.needsUpdate = true;
    this._locked = true;
  }

  render(renderer, writeBuffer, readBuffer, deltaTime, maskActive) {
    // Pre-seed the cache so the base class never rebuilds the defines.
    this._outputColorSpace = renderer.outputColorSpace;
    this._toneMapping = renderer.toneMapping;
    super.render(renderer, writeBuffer, readBuffer, deltaTime, maskActive);
  }
}

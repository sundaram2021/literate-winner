import { Pass } from 'three/addons/postprocessing/Pass.js';

/**
 * Composites the first-person viewmodel scene on top of whatever the composer is
 * currently holding, IN PLACE, with a depth clear in between.
 *
 * Why in place and why here:
 *
 *  - In place (needsSwap = false, target = readBuffer) so we do not burn a
 *    full-screen copy just to draw a gun.
 *  - Here, after AO / god rays / DOF, because those three all read the world
 *    depth buffer. The viewmodel camera uses a 2 mm near plane, so its depth
 *    values land almost at 1.0 and would be read as *sky* by the depth-driven
 *    passes: AO would ignore the weapon and god rays would shine straight
 *    through it. Compositing after them sidesteps the whole problem, and it also
 *    means ADS depth-of-field blurs the world while the weapon stays razor sharp.
 *  - Before bloom / film / AA, so the weapon still receives muzzle-flash bloom,
 *    the colour grade, the grain and the sharpen. A viewmodel that skips the
 *    grade is the single most obvious "pasted-on" tell in a web FPS.
 */
export class ViewmodelPass extends Pass {
  constructor(scene, camera) {
    super();
    this.name = 'Viewmodel';
    this.scene = scene;
    this.camera = camera;
    this.needsSwap = false;
    this.clear = false;
    this.enabled = true;
  }

  render(renderer, writeBuffer, readBuffer) {
    const scene = this.scene;
    if (!scene || scene.children.length === 0) return;

    const oldAutoClear = renderer.autoClear;
    renderer.autoClear = false;

    // Ignore renderToScreen: something (OutputPass) is always after us.
    renderer.setRenderTarget(readBuffer);
    renderer.clearDepth();
    renderer.render(scene, this.camera);

    renderer.autoClear = oldAutoClear;
  }
}

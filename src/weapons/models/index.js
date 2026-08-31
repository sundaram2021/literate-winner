// ---------------------------------------------------------------------------
// src/weapons/models/index.js — model registry and the viewmodel material set.
//
// Weapon definitions name their geometry by string (`model: 'krg8'`) so the data
// layer never imports geometry. `getModelFactory(name)` resolves it here.
// ---------------------------------------------------------------------------

import * as THREE from 'three';
import { buildKRG8 } from './rifle.js';
import { buildVector9 } from './smg.js';
import { buildBreacher } from './shotgun.js';
import { buildLRS7 } from './sniper.js';
import { buildSidearm45, buildKnife, buildGrenade } from './pistol.js';
import { makeDotMaterial, makeOpticGlassMaterial } from './optics.js';

const FACTORIES = {
  krg8: buildKRG8,
  vector9: buildVector9,
  breacher: buildBreacher,
  lrs7: buildLRS7,
  sidearm45: buildSidearm45,
  knife: buildKnife,
};

export function getModelFactory(name) {
  return FACTORIES[name] || FACTORIES.krg8;
}

export { buildGrenade };

/**
 * Build the shared material set for every viewmodel.
 *
 * WHY THE gun_* LIBRARY MATERIALS ARE CLONED AND RETUNED HERE
 *
 * The library synthesises the *maps* beautifully — parkerised tooth, machining
 * marks, holster-wear polish, mould stipple. What it cannot know is that these
 * three surfaces are only ever seen at 20 cm under a dedicated three-point light
 * rig, and the shading constants that suit a prop at 3 m make the hero weapon a
 * featureless dark mass at 20 cm:
 *
 *  - `gun_metal` ships albedo ~0.04 with metalness 1.0. For a METAL the albedo
 *    IS F0, so 0.04 is a black mirror: it reflects 4% of the sky and 4% of the
 *    key light, and everything except the holster-wear polish crushes to black.
 *    Lifting the tint to ~0.18 gives the phosphate a real specular response to
 *    the sky and a legible warm key highlight along its upper edges, while
 *    staying well inside the 0.03-0.9 albedo rule and still reading dark.
 *    Metalness stays HIGH (0.88) on purpose: dropping it toward 0.5 hands the
 *    surface a big diffuse lobe, and the viewmodel rig's fill and hemisphere are
 *    both cool blue, so a diffuse-heavy weapon turns blue against a warm scene.
 *    A tinted conductor picks up the warm key light instead.
 *  - `gun_polymer` at albedo ~0.025 is darker than the steel, so the two-tone
 *    finish inverted and vanished. Lifted to ~0.05 and warmed, with a low
 *    envMapIntensity, it now reads as a matte dielectric next to the steel.
 *  - `steel` is a second clone for the barrel group: brighter, glossier, fully
 *    metallic. Bare/blued steel really is much brighter than phosphate, and the
 *    barrel + bolt carrier + gas block are exactly the parts that are bare, so
 *    this is the third value in the two-tone read rather than a cheat.
 *
 * The library's own materials are never mutated (the contract forbids it) — every
 * tweak lands on a clone that shares the textures, so there is no extra VRAM,
 * only three extra material records.
 *
 * Never throws: a stubbed or failed MaterialLibrary degrades to plausible
 * stand-ins and the game still runs and shoots.
 */

/** Multiply a material's tint in LINEAR space. Maps stay untouched. */
function tint(m, r, g, b) {
  if (!m || !m.color) return m;
  m.color.setRGB(m.color.r * r, m.color.g * g, m.color.b * b);
  return m;
}

export function makeMatSet(ctx) {
  const lib = ctx && ctx.materials;
  const owned = [];

  const grab = (name, fallbackColour, metalness) => {
    try {
      const m = lib && lib.get ? lib.get(name) : null;
      if (m && m.isMaterial) return m;
    } catch (e) { /* fall through */ }
    const f = new THREE.MeshStandardMaterial({
      name: name + '_vm_fallback',
      color: new THREE.Color(fallbackColour).convertSRGBToLinear(),
      roughness: metalness > 0.5 ? 0.38 : 0.62,
      metalness,
      envMapIntensity: metalness > 0.5 ? 1.5 : 0.8,
    });
    owned.push(f);
    return f;
  };

  /** A viewmodel-tuned clone of a library material; falls back to `grab`. */
  const derive = (name, fallbackColour, fallbackMetalness, tune) => {
    let m = null;
    try { m = lib && lib.clone ? lib.clone(name) : null; } catch (e) { m = null; }
    if (!m || !m.isMaterial) {
      m = grab(name, fallbackColour, fallbackMetalness);
      // `grab` may have returned the SHARED library material, which must not be
      // mutated — clone before tuning, and only then.
      try { m = m.clone(); } catch (e) { return m; }
    }
    owned.push(m);
    try { tune(m); } catch (e) { /* a stubbed material lacks some fields */ }
    return m;
  };

  // Parkerised steel — receiver, rail, handguard, furniture hardware.
  const metal = derive('gun_metal', 0x3a3b3d, 0.9, (m) => {
    m.name = 'vm_parkerised';
    // Warm-biased on purpose: the viewmodel rig's fill and hemisphere are both
    // cool blue, so a neutral tint renders the weapon noticeably colder than the
    // scene around it. See the note at the bottom of this file.
    tint(m, 4.35, 4.05, 3.80);          // albedo ~0.04 -> ~0.18, warm neutral
    m.metalness = 0.88;
    m.envMapIntensity = 2.10;
    if (m.normalScale) m.normalScale.set(1.20, 1.20);
    if ('clearcoat' in m) m.clearcoat = 0.20;
  });

  // Bare/blued steel — barrel, muzzle device, gas block, bolt carrier.
  const steel = derive('gun_metal', 0x8a8d92, 0.95, (m) => {
    m.name = 'vm_steel';
    tint(m, 7.80, 7.45, 7.05);          // ~0.31-0.42: dark steel, not chrome
    m.metalness = 1.0;
    m.roughness = 0.72;                 // scales the roughness map: glossier
    m.envMapIntensity = 2.50;
    if (m.normalScale) m.normalScale.set(1.05, 1.05);
    if ('clearcoat' in m) m.clearcoat = 0.10;
  });

  // Glass-filled nylon furniture — grip, stock, magazine.
  const polymer = derive('gun_polymer', 0x2e2f2c, 0.05, (m) => {
    m.name = 'vm_polymer';
    tint(m, 1.85, 1.76, 1.62);          // ~0.025 -> ~0.046, warm
    m.metalness = 0.0;                  // it is a dielectric. Full stop.
    m.envMapIntensity = 0.42;
    if (m.normalScale) m.normalScale.set(1.10, 1.10);
    if ('clearcoat' in m) m.clearcoat = 0.10;
  });

  const wood = grab('gun_wood', 0x4a2c18, 0.03);

  // Glove: the polymer surface, darkened and knocked back. A clone shares the
  // textures (no extra VRAM) but gets its own tint.
  let glove;
  try {
    glove = lib && lib.clone ? lib.clone('gun_polymer') : polymer.clone();
  } catch (e) {
    glove = polymer.clone();
  }
  glove.name = 'glove';
  glove.color = new THREE.Color(0x4a4640).convertSRGBToLinear();
  if ('envMapIntensity' in glove) glove.envMapIntensity = 0.55;
  if ('clearcoat' in glove) glove.clearcoat = 0.08;
  owned.push(glove);

  const glass = makeOpticGlassMaterial(0x24323f);
  if (lib && lib.env && 'envMap' in glass) glass.envMap = lib.env;
  owned.push(glass);

  const glow = makeDotMaterial(0xff3418);
  owned.push(glow);

  // A DEPTH-TESTED emissive for tritium night sights and the grenade's hazard
  // band. The reticle's additive material has depthTest off (it must draw over
  // the housing), which would make a tritium dot on a pistol slide punch
  // through the whole weapon — hence two separate materials.
  const emissive = new THREE.MeshStandardMaterial({
    name: 'gun_emissive',
    color: new THREE.Color(0x0d2a18).convertSRGBToLinear(),
    emissive: new THREE.Color(0x35ff8a).convertSRGBToLinear(),
    emissiveIntensity: 2.6,
    roughness: 0.35,
    metalness: 0.0,
    envMapIntensity: 0.6,
  });
  owned.push(emissive);

  const set = { metal, steel, polymer, wood, glove, glass, glow, emissive };
  set.dispose = () => {
    for (const m of owned) { try { m.dispose(); } catch (e) { /* ignore */ } }
    owned.length = 0;
  };
  return set;
}

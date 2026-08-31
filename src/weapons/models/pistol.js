// ---------------------------------------------------------------------------
// src/weapons/models/pistol.js — "SIDEARM-45" .45 ACP service pistol,
// plus the "BLACKOUT-7" combat knife and the "M67F" frag grenade, all of which
// share the same small-object detail budget and material set.
//
// The pistol's headline mechanical feature is the slide: it reciprocates 44 mm
// on every shot, locks back on the last round, and the exposed barrel hood and
// chamber are modelled so you can see straight into an empty action. The
// external extractor, the hooked serrations at both ends of the slide, the
// beavertail grip safety, the ambidextrous thumb safety and the twenty-odd
// pins and screws are what make a hand-sized object survive a 20 cm close-up.
// ---------------------------------------------------------------------------

import * as THREE from 'three';
import {
  PartBuilder, chamferBox, latheZ, barrelZ, screw, pin, ventHole, ring, mergeAll,
  boxMagazine, triggerBlade, checkerField, picatinnyRail,
} from './parts.js';
import { buildHandRig, gripFromBasis } from './hands.js';

const TAU = Math.PI * 2;
const BORE_Y = 0.0300;
const SIGHT_LINE = 0.0472;
const MUZZLE_Z = -0.1220;

export function buildSidearm45(mats) {
  const matFor = (k) => mats[k] || mats.metal;
  const group = new THREE.Group();
  group.name = 'SIDEARM45';
  const b = new PartBuilder('sidearm45');

  /* ---------------------------------------------------------------- the frame */
  b.add(chamferBox(0.0290, 0.0180, 0.1400, 0.0018), 'metal', { y: 0.0130, z: -0.0420 });
  // dust cover with an accessory rail
  b.add(chamferBox(0.0250, 0.0110, 0.0520, 0.0014), 'metal', { y: 0.0060, z: -0.0860 });
  b.add(picatinnyRail(0.0420, 3, 0.0170), 'metal', { y: 0.0006, z: -0.0900, rx: Math.PI });
  // grip frame, raked back, with checkered panels and a magwell bevel
  b.add(chamferBox(0.0300, 0.0900, 0.0330, 0.0026), 'polymer', { y: -0.0400, z: 0.0180, rx: -0.31 });
  b.add(chamferBox(0.0270, 0.0800, 0.0280, 0.0022), 'polymer', { y: -0.0420, z: 0.0155, rx: -0.31 });
  b.add(checkerField(6, 10, 0.0030, 0.00055), 'polymer', { x: 0.0152, y: -0.0410, z: 0.0200, ry: Math.PI / 2, rx: -0.31 });
  b.add(checkerField(6, 10, 0.0030, 0.00055), 'polymer', { x: -0.0152, y: -0.0410, z: 0.0200, ry: -Math.PI / 2, rx: -0.31 });
  b.add(checkerField(5, 8, 0.0030, 0.0005), 'polymer', { y: -0.0420, z: -0.0010, rx: Math.PI / 2 - 0.31 });
  b.add(chamferBox(0.0330, 0.0080, 0.0400, 0.0026), 'polymer', { y: -0.0840, z: 0.0300, rx: -0.31 });
  // beavertail grip safety + hammer shroud
  b.add(chamferBox(0.0290, 0.0180, 0.0180, 0.0035), 'metal', { y: 0.0020, z: 0.0300, rx: -0.55 });
  b.add(chamferBox(0.0250, 0.0130, 0.0300, 0.0030), 'metal', { y: 0.0130, z: 0.0300, rx: -0.30 });

  // trigger guard: a real loop with an undercut
  b.add(chamferBox(0.0130, 0.0046, 0.0330, 0.0012), 'metal', { y: -0.0120, z: -0.0340 });
  b.add(chamferBox(0.0130, 0.0120, 0.0050, 0.0012), 'metal', { y: -0.0060, z: -0.0490, rx: 0.30 });
  b.add(chamferBox(0.0290, 0.0060, 0.0060, 0.0012), 'metal', { y: -0.0010, z: -0.0180 });

  // controls: slide stop, ambi thumb safety, mag release, takedown pin
  b.add(latheZ([[0, 0], [0.0046, 0], [0.0046, 0.0026], [0, 0.0026]], 12), 'metal',
    { x: 0.0146, y: 0.0170, z: -0.0330, ry: Math.PI / 2 });
  b.add(chamferBox(0.0040, 0.0075, 0.0190, 0.0008), 'metal', { x: 0.0165, y: 0.0170, z: -0.0250 });
  for (const s of [-1, 1]) {
    b.add(chamferBox(0.0044, 0.0070, 0.0170, 0.0008), 'metal', { x: s * 0.0163, y: 0.0125, z: 0.0230, rz: s * 0.10 });
    b.add(latheZ([[0, 0], [0.0040, 0], [0.0040, 0.0022], [0, 0.0022]], 10), 'metal',
      { x: s * 0.0146, y: 0.0125, z: 0.0300, ry: s * Math.PI / 2 });
  }
  b.add(latheZ([[0, 0], [0.0044, 0], [0.0044, 0.0034], [0.0034, 0.0042], [0, 0.0042]], 12), 'metal',
    { x: 0.0148, y: -0.0075, z: -0.0100, ry: Math.PI / 2 });
  b.addMirrored(() => pin(0.0016, 0.0300, 10), 'metal', { y: -0.0060, z: 0.0060, ry: Math.PI / 2 });
  b.addMirrored(() => screw(0.0022, 0.0008, 'hex'), 'metal', { x: 0.0153, y: -0.0620, z: 0.0270, ry: Math.PI / 2 });

  // the hammer, cocked
  b.add(chamferBox(0.0055, 0.0230, 0.0090, 0.0012), 'metal', { y: 0.0230, z: 0.0430, rx: -0.30 });
  b.add(ring(0.0044, 0.0014, 12, 5, TAU, 'x'), 'metal', { y: 0.0340, z: 0.0480 });

  b.mark('muzzle', 0, BORE_Y, MUZZLE_Z);
  b.mark('shellEject', 0.0180, 0.0380, 0.0080);
  b.mark('magWell', 0, -0.0850, 0.0300);
  b.mark('sightRear', 0, SIGHT_LINE, 0.0430);
  b.mark('sightFront', 0, SIGHT_LINE, -0.1080);

  const stats = b.build(group, matFor);
  const marks = b.marks;
  const parts = {};

  /* ------------------------------------------------------------- the slide */
  parts.slide = new THREE.Object3D();
  parts.slide.name = 'slide';
  {
    const sb = new PartBuilder('sidearm45_slide');
    // slide body with a rounded top — a squared slab reads instantly as fake
    sb.add(chamferBox(0.0290, 0.0270, 0.1700, 0.0022), 'metal', { y: 0.0000, z: -0.0350 });
    sb.add(latheZ([[0.0142, 0.0500], [0.0142, -0.1200]], 20), 'metal', { y: 0.0072 });
    sb.add(chamferBox(0.0250, 0.0080, 0.1700, 0.0026), 'metal', { y: 0.0132, z: -0.0350 });
    // front and rear cocking serrations
    for (let i = 0; i < 7; i++) {
      for (const s of [-1, 1]) {
        sb.add(chamferBox(0.0022, 0.0200, 0.0032, 0.0004), 'metal', { x: s * 0.0148, y: -0.0020, z: 0.0330 - i * 0.0062 });
        if (i < 5) sb.add(chamferBox(0.0022, 0.0180, 0.0032, 0.0004), 'metal', { x: s * 0.0148, y: -0.0020, z: -0.0850 - i * 0.0062 });
      }
    }
    // ejection port with real depth, and the external extractor beside it
    sb.add(chamferBox(0.0050, 0.0170, 0.0420, 0.0006), 'metal', { x: 0.0118, y: 0.0060, z: 0.0080 });
    sb.add(chamferBox(0.0016, 0.0170, 0.0420, 0.0004), 'metal', { x: 0.0094, y: 0.0060, z: 0.0080 });
    sb.add(chamferBox(0.0050, 0.0090, 0.0230, 0.0008), 'metal', { x: 0.0136, y: 0.0130, z: 0.0290 });
    sb.add(pin(0.0013, 0.0060, 8), 'metal', { x: 0.0136, y: 0.0130, z: 0.0380, ry: Math.PI / 2 });
    // muzzle end: bushing, recoil-spring plug, chamfered crown
    sb.add(latheZ([
      [0.0142, -0.1180], [0.0142, -0.1240], [0.0126, -0.1260], [0.0072, -0.1260],
    ], 20), 'metal', { y: 0.0072 });
    sb.add(latheZ([
      [0, -0.1180], [0.0072, -0.1180], [0.0072, -0.1250], [0.0058, -0.1262], [0, -0.1262],
    ], 16), 'metal', { y: -0.0090 });
    // rear plate + firing-pin stop
    sb.add(chamferBox(0.0290, 0.0270, 0.0060, 0.0018), 'metal', { y: 0.0000, z: 0.0480 });
    sb.add(chamferBox(0.0120, 0.0140, 0.0026, 0.0006), 'metal', { y: 0.0010, z: 0.0512 });
    // sights: a dovetailed rear notch with two dots, a ramped front post
    sb.add(chamferBox(0.0180, 0.0090, 0.0090, 0.0010), 'metal', { y: 0.0210, z: 0.0430 });
    sb.addMirrored(() => chamferBox(0.0058, 0.0080, 0.0080, 0.0008), 'metal', { x: 0.0060, y: 0.0225, z: 0.0430 });
    sb.addMirrored(() => ventHole(0.0011, 0.0012, 6), 'emissive', { x: 0.0060, y: 0.0225, z: 0.0475 });
    sb.add(chamferBox(0.0100, 0.0100, 0.0080, 0.0010), 'metal', { y: 0.0190, z: -0.1080, rx: -0.18 });
    sb.add(chamferBox(0.0030, 0.0075, 0.0034, 0.0006), 'metal', { y: 0.0240, z: -0.1080 });
    sb.add(ventHole(0.0011, 0.0012, 6), 'emissive', { y: 0.0245, z: -0.1096 });
    // stamped panel
    sb.add(chamferBox(0.0008, 0.0055, 0.0380, 0.0002), 'metal', { x: -0.0148, y: 0.0040, z: -0.0500 });
    const s = sb.build(parts.slide, matFor);
    parts.slide.position.set(0, BORE_Y + 0.0028, -0.0000);
    stats.triangles += s.triangles;
    stats.drawCalls += s.drawCalls;
  }
  parts.slide.userData.travel = new THREE.Vector3(0, 0, 0.0440);

  /* -------------------------------------------------------- barrel (exposed) */
  {
    const g = mergeAll([
      barrelZ(0.0072, 0.0057, 0.0300, -0.1240, 18, 0.0012),
      latheZ([[0.0072, 0.0300], [0.0104, 0.0280], [0.0104, -0.0060], [0.0072, -0.0100]], 18),
    ]);
    const m = new THREE.Mesh(g, matFor('metal'));
    m.frustumCulled = false;
    m.position.set(0, BORE_Y, 0);
    group.add(m);
    stats.triangles += g.attributes.position.count / 3;
    stats.drawCalls++;
  }

  parts.trigger = new THREE.Object3D();
  parts.trigger.name = 'trigger';
  {
    const g = triggerBlade();
    const m = new THREE.Mesh(g, matFor('metal'));
    m.frustumCulled = false;
    parts.trigger.add(m);
    parts.trigger.position.set(0, 0.0030, -0.0340);
    stats.triangles += g.attributes.position.count / 3;
    stats.drawCalls++;
  }
  parts.trigger.userData.pull = 0.0;      // this one slides rather than pivots
  parts.trigger.userData.slide = 0.0055;

  parts.mag = new THREE.Object3D();
  parts.mag.name = 'magazine';
  {
    const mb = new PartBuilder('s45_mag');
    boxMagazine(mb, 'metal', 'metal', { w: 0.0230, d: 0.0290, h: 0.0900, curve: 0.02 });
    const s = mb.build(parts.mag, matFor);
    parts.mag.position.set(0, -0.0080, 0.0170);
    parts.mag.rotation.x = -0.31;
    stats.triangles += s.triangles;
    stats.drawCalls += s.drawCalls;
  }

  group.add(parts.slide, parts.trigger, parts.mag);

  /* --------------------------------------------------------------------- hands */
  const gripRight = gripFromBasis(
    [0.0470, -0.0300, 0.0330],
    [0, -0.9527, 0.3040],
    [0, 0.3040, 0.9527],
    [-1, 0, 0],
    {
      curl: 2.40, thumbCurl: 0.85, thumbOut: 0.20, forearm: 0.195, scale: 0.95,
      elbow: [0.40, -0.50, 0.77],   // see the forearm note in hands.js
    }
  );
  // Support hand cups the firing hand — the two-handed pistol hold. Fingers
  // wrap over the firing hand's knuckles from the left.
  const gripLeft = gripFromBasis(
    [-0.0530, -0.0480, 0.0250],
    [0, -0.9527, 0.3040],
    [0, 0.3040, 0.9527],
    [1, 0, 0],
    {
      curl: 2.05, thumbCurl: 0.90, thumbOut: 0.45, forearm: 0.195, scale: 0.94,
      side: 'L', elbow: [-0.30, -0.58, 0.76],
    }
  );
  const hands = buildHandRig(group, matFor('glove'), gripRight, gripLeft);
  stats.triangles += hands.triangles;
  stats.drawCalls += hands.drawCalls;

  return { group, parts, marks, hands, stats, optic: 'irons', reticle: null };
}

/* ========================================================================== */
/* Knife                                                                       */
/* ========================================================================== */

/**
 * "BLACKOUT-7" combat knife: a clip-point blade with a real bevel grind, a
 * serrated spine section, a blood groove, a guard, and a ribbed polymer handle
 * with a lanyard hole and a glass-breaker pommel.
 */
export function buildKnife(mats) {
  const matFor = (k) => mats[k] || mats.metal;
  const group = new THREE.Group();
  group.name = 'KNIFE';
  const b = new PartBuilder('knife');

  // blade: a wedge whose edge is a genuine thin line, not a flat slab
  const bladeLen = 0.170, bladeW = 0.0300;
  b.add(chamferBox(0.0044, bladeW, bladeLen, 0.0009), 'metal', { y: 0.0000, z: -bladeLen * 0.5 - 0.030 });
  // primary bevel: two thin slabs canted toward the edge
  for (const s of [-1, 1]) {
    b.add(chamferBox(0.0016, 0.0130, bladeLen, 0.0004), 'metal',
      { x: s * 0.0020, y: -0.0105, z: -bladeLen * 0.5 - 0.030, rz: s * 0.42 });
  }
  // clip point
  b.add(chamferBox(0.0040, 0.0170, 0.0400, 0.0008), 'metal', { y: 0.0090, z: -0.1900, rx: 0, rz: 0, sy: 1 });
  b.add(chamferBox(0.0036, 0.0120, 0.0300, 0.0007), 'metal', { y: 0.0135, z: -0.1980, rx: 0.0, rz: 0.0 });
  // blood groove (a fuller): a shallow inset channel each side
  for (const s of [-1, 1]) {
    b.add(chamferBox(0.0012, 0.0055, 0.0900, 0.0003), 'metal', { x: s * 0.0021, y: 0.0035, z: -0.1150 });
  }
  // serrations on the rear third of the spine
  for (let i = 0; i < 8; i++) {
    b.add(chamferBox(0.0046, 0.0044, 0.0044, 0.0008), 'metal', { y: 0.0140, z: -0.0620 - i * 0.0090, rx: 0.78 });
  }
  // guard + a finger choil
  b.add(chamferBox(0.0130, 0.0420, 0.0090, 0.0016), 'metal', { y: -0.0030, z: -0.0270 });
  b.add(chamferBox(0.0110, 0.0110, 0.0060, 0.0014), 'metal', { y: -0.0190, z: -0.0220, rx: 0.4 });
  // handle: five ribbed segments, tapering, with a lanyard tube
  for (let i = 0; i < 5; i++) {
    const z = -0.0180 + i * 0.0210;
    b.add(chamferBox(0.0180 - i * 0.0004, 0.0250 - i * 0.0006, 0.0180, 0.0028), 'polymer', { z });
    b.add(chamferBox(0.0192, 0.0040, 0.0044, 0.0008), 'polymer', { y: -0.0126, z: z - 0.0060 });
    b.add(chamferBox(0.0192, 0.0040, 0.0044, 0.0008), 'polymer', { y: -0.0126, z: z + 0.0060 });
  }
  b.add(chamferBox(0.0175, 0.0210, 0.0130, 0.0030), 'metal', { z: 0.0940 });
  b.add(ventHole(0.0028, 0.0090, 10), 'metal', { z: 0.0980, ry: Math.PI / 2, x: 0.0090 });
  b.add(latheZ([[0, 0], [0.0058, 0.0006], [0.0058, 0.0060], [0, 0.0080]], 12), 'metal', { z: 0.1000 });
  b.addMirrored(() => screw(0.0020, 0.0008), 'metal', { x: 0.0092, y: 0, z: 0.0300, ry: Math.PI / 2 });
  b.addMirrored(() => screw(0.0020, 0.0008), 'metal', { x: 0.0092, y: 0, z: 0.0720, ry: Math.PI / 2 });

  b.mark('tip', 0, 0.0060, -0.2050);
  b.mark('edge', 0, -0.0150, -0.1200);

  const stats = b.build(group, matFor);
  const marks = b.marks;

  const gripRight = gripFromBasis(
    [0.0470, -0.0060, 0.0460],
    [0, -0.9950, 0.0998],
    [0, 0.0998, 0.9950],
    [-1, 0, 0],
    {
      curl: 2.45, thumbCurl: 1.10, thumbOut: 0.20, forearm: 0.195, scale: 0.95,
      elbow: [0.40, -0.50, 0.77],   // see the forearm note in hands.js
    }
  );
  const hands = buildHandRig(group, matFor('glove'), gripRight, null);
  stats.triangles += hands.triangles;
  stats.drawCalls += hands.drawCalls;

  return { group, parts: {}, marks, hands, stats, optic: 'none', reticle: null };
}

/* ========================================================================== */
/* Grenade                                                                     */
/* ========================================================================== */

/**
 * "M67F" fragmentation grenade. Built twice over: once parented to the
 * viewmodel for the throw animation, and once (without the safety pin, and with
 * a lower triangle budget) as the mesh attached to the thrown rigid body.
 *
 * @param {boolean} withPin include the pull ring + safety pin + spoon
 */
export function buildGrenade(mats, withPin) {
  const matFor = (k) => mats[k] || mats.metal;
  const group = new THREE.Group();
  group.name = 'GRENADE';
  const b = new PartBuilder('grenade');
  const R = 0.0320;

  // body: a sphere approximated by a lathe so the seam ring is crisp
  b.add(latheZ([
    [0, R * 0.30], [R * 0.42, R * 0.92], [R * 0.74, R * 0.66], [R * 0.94, R * 0.30],
    [R, 0], [R * 0.94, -R * 0.30], [R * 0.74, -R * 0.66], [R * 0.42, -R * 0.92], [0, -R * 0.98],
  ], 18), 'metal', { rx: -Math.PI / 2 });
  // equatorial seam weld
  b.add(latheZ([[R, -0.0012], [R + 0.0014, -0.0012], [R + 0.0014, 0.0012], [R, 0.0012]], 18), 'metal',
    { rx: -Math.PI / 2 });
  // fuse well and the fuse body
  b.add(latheZ([
    [0, R * 0.90], [0.0100, R * 0.92], [0.0104, R * 0.96], [0.0104, R * 1.10],
    [0.0092, R * 1.14], [0, R * 1.14],
  ], 14), 'metal', { rx: -Math.PI / 2 });
  for (let i = 0; i < 10; i++) {
    const a = (i / 10) * TAU;
    b.add(chamferBox(0.0016, 0.0016, 0.0075, 0.0003), 'metal', {
      x: Math.cos(a) * 0.0104, z: Math.sin(a) * 0.0104, y: R * 1.00,
      q: new THREE.Quaternion().setFromEuler(new THREE.Euler(-Math.PI / 2, 0, a, 'XYZ')),
    });
  }
  // hazard band
  b.add(latheZ([[R + 0.0004, -0.0055], [R + 0.0018, -0.0055], [R + 0.0018, 0.0055], [R + 0.0004, 0.0055]], 18),
    'emissive', { rx: -Math.PI / 2, y: R * 0.40 });

  if (withPin) {
    // safety lever (spoon) down the side
    b.add(chamferBox(0.0090, 0.0034, 0.0420, 0.0008), 'metal', { x: 0.0000, y: R * 0.76, z: 0.0180, rx: 0.55 });
    b.add(chamferBox(0.0090, 0.0130, 0.0040, 0.0008), 'metal', { y: R * 1.06, z: 0.0058, rx: 0.20 });
    // pull ring + pin
    b.add(ring(0.0092, 0.0016, 14, 5, TAU, 'y'), 'metal', { x: 0.0160, y: R * 1.10, z: 0.0000 });
    b.add(pin(0.0013, 0.0180, 8), 'metal', { x: 0.0060, y: R * 1.08, z: 0.0000, ry: Math.PI / 2 });
  }

  b.mark('fuse', 0, R * 1.14, 0);
  const stats = b.build(group, matFor);
  return { group, parts: {}, marks: b.marks, stats };
}

// ---------------------------------------------------------------------------
// src/weapons/models/sniper.js — "LRS-7" .338 bolt-action precision rifle.
//
// The visual language is precision hardware rather than infantry hardware: an
// aluminium chassis with a folding buttstock, an adjustable cheek riser and
// length-of-pull wheel, a heavy fluted barrel with a big self-timing brake, a
// 30 mm telescopic sight in split rings, and a bolt handle that visibly rotates
// up, draws 96 mm rearward and returns on every single shot.
//
// Origin is the web of the firing hand behind the trigger; -Z is the bore.
// ---------------------------------------------------------------------------

import * as THREE from 'three';
import {
  PartBuilder, chamferBox, microBox, latheZ, barrelZ, picatinnyRail, screw, pin,
  ventHole, ring, mergeAll, pistolGrip, boxMagazine, muzzleBrake, triggerBlade,
} from './parts.js';
import { telescopicSight } from './optics.js';
import { buildHandRig, gripFromBasis } from './hands.js';

const TAU = Math.PI * 2;
const BORE_Y = 0.0460;
const RAIL_Y = 0.0700;
const MUZZLE_Z = -0.6700;

export function buildLRS7(mats) {
  const matFor = (k) => mats[k] || mats.metal;
  const group = new THREE.Group();
  group.name = 'LRS7';
  const b = new PartBuilder('lrs7');

  /* ------------------------------------------------------------- action + rail */
  b.add(chamferBox(0.0360, 0.0440, 0.2000, 0.0020), 'metal', { y: 0.0460, z: -0.0300 });
  // the round action body inside the flat-sided chassis cut
  b.add(latheZ([[0.0176, 0.0680], [0.0176, -0.1280], [0.0160, -0.1320]], 20), 'metal', { y: BORE_Y });
  b.add(chamferBox(0.0300, 0.0044, 0.2160, 0.0009), 'metal', { y: RAIL_Y - 0.0004, z: -0.0300 });
  b.add(picatinnyRail(0.2120, 12, 0.0208), 'metal', { y: RAIL_Y + 0.0044, z: -0.0300 });
  // 20 MOA taper shim under the rail, and the four action screws
  b.add(chamferBox(0.0290, 0.0022, 0.2120, 0.0005), 'metal', { y: RAIL_Y - 0.0036, z: -0.0300, rx: -0.004 });
  for (let i = 0; i < 4; i++) {
    b.add(screw(0.0024, 0.0009, 'hex'), 'metal', { y: RAIL_Y + 0.0072, z: 0.0620 - i * 0.0620, rx: -Math.PI / 2 });
  }
  // ejection / loading port on the right of the action
  b.add(chamferBox(0.0050, 0.0230, 0.0740, 0.0006), 'metal', { x: 0.0158, y: 0.0470, z: -0.0180 });
  b.add(chamferBox(0.0016, 0.0230, 0.0740, 0.0004), 'metal', { x: 0.0134, y: 0.0470, z: -0.0180 });
  // bolt raceway slot on the right rear
  b.add(chamferBox(0.0020, 0.0140, 0.1000, 0.0004), 'metal', { x: 0.0180, y: 0.0470, z: 0.0300 });

  /* -------------------------------------------------------------- chassis body */
  for (const s of [-1, 1]) {
    b.add(chamferBox(0.0034, 0.0420, 0.2400, 0.0009), 'polymer', { x: s * 0.0195, y: 0.0330, z: -0.0500 });
    // lightening cuts
    for (let i = 0; i < 4; i++) {
      b.add(microBox(0.0018, 0.0190, 0.0330), 'polymer', { x: s * 0.0208, y: 0.0330, z: -0.1250 + i * 0.0420 });
    }
  }
  b.add(chamferBox(0.0430, 0.0080, 0.2400, 0.0016), 'polymer', { y: 0.0136, z: -0.0500 });
  // forend with a bottom rail for a bipod and two QD sockets
  b.add(chamferBox(0.0420, 0.0320, 0.1900, 0.0028), 'polymer', { y: 0.0330, z: -0.2600 });
  b.add(picatinnyRail(0.0900, 5, 0.0208), 'polymer', { y: 0.0140, z: -0.3000, rx: Math.PI });
  for (const s of [-1, 1]) {
    b.add(latheZ([[0, 0], [0.0056, 0], [0.0056, 0.0040], [0.0038, 0.0048], [0, 0.0048]], 12), 'polymer',
      { x: s * 0.0212, y: 0.0270, z: -0.2100, ry: s * Math.PI / 2 });
    b.add(ventHole(0.0026, 0.0040, 10), 'polymer', { x: s * 0.0252, y: 0.0270, z: -0.2100, ry: s * Math.PI / 2 });
    for (let i = 0; i < 3; i++) {
      b.add(ventHole(0.0032, 0.0036, 9), 'polymer', { x: s * 0.0210, y: 0.0430, z: -0.2900 - i * 0.0300, ry: s * Math.PI / 2 });
    }
  }
  b.add(latheZ([[0.0148, -0.3480], [0.0230, -0.3500], [0.0230, -0.3560], [0.0148, -0.3580]], 18), 'polymer',
    { y: BORE_Y });

  /* ----------------------------------------------------- grip, trigger, magwell */
  pistolGrip(b, 'polymer', { x: 0, y: -0.0050, z: 0.0120, rake: -0.10, len: 0.092 });
  b.add(chamferBox(0.0130, 0.0050, 0.0480, 0.0014), 'metal', { y: -0.0330, z: -0.0080 });
  b.add(chamferBox(0.0130, 0.0180, 0.0052, 0.0014), 'metal', { y: -0.0230, z: -0.0300, rx: 0.16 });
  b.add(chamferBox(0.0300, 0.0200, 0.0640, 0.0016), 'metal', { y: -0.0060, z: -0.0140 });
  // magwell + paddle release
  b.add(chamferBox(0.0330, 0.0250, 0.0060, 0.0012), 'metal', { y: 0.0020, z: -0.0480 });
  b.add(chamferBox(0.0330, 0.0250, 0.0060, 0.0012), 'metal', { y: 0.0020, z: -0.1080 });
  for (const s of [-1, 1]) {
    b.add(chamferBox(0.0044, 0.0250, 0.0600, 0.0012), 'metal', { x: s * 0.0142, y: 0.0020, z: -0.0780 });
  }
  b.add(chamferBox(0.0180, 0.0140, 0.0080, 0.0012), 'metal', { y: -0.0090, z: -0.1120, rx: 0.30 });
  // trigger-adjustment screw and the safety
  b.add(screw(0.0018, 0.0007, 'hex'), 'metal', { y: -0.0060, z: 0.0080, rx: -Math.PI / 2 });
  b.add(chamferBox(0.0050, 0.0075, 0.0220, 0.0008), 'metal', { x: 0.0170, y: 0.0140, z: 0.0300 });

  /* ------------------------------------------------------------------- barrel */
  b.add(barrelZ(0.0146, 0.0043, -0.1300, -0.6180, 18, 0.0018), 'metal', { y: BORE_Y });
  // chamber shank, then a taper, then eight flutes
  b.add(latheZ([
    [0.0186, -0.1300], [0.0186, -0.1900], [0.0168, -0.2000], [0.0150, -0.2400], [0.0146, -0.2600],
  ], 18), 'metal', { y: BORE_Y });
  for (let i = 0; i < 8; i++) {
    const a = (i / 8) * TAU;
    b.add(microBox(0.0044, 0.0022, 0.2600), 'metal', {
      x: Math.cos(a) * 0.0140, y: BORE_Y + Math.sin(a) * 0.0140, z: -0.4200, rz: a - Math.PI / 2,
    });
  }
  // thread protector shoulder + the brake
  b.add(latheZ([[0.0146, -0.6120], [0.0158, -0.6140], [0.0158, -0.6180], [0.0146, -0.6200]], 20), 'metal',
    { y: BORE_Y });
  b.add(muzzleBrake(0.0043, { len: 0.0640, r: 0.0164, ports: 4 }), 'metal', { y: BORE_Y, z: -0.6060 });

  /* ------------------------------------------------------------ folding stock */
  b.add(chamferBox(0.0300, 0.0400, 0.0300, 0.0020), 'metal', { y: 0.0330, z: 0.0850 });
  b.add(pin(0.0056, 0.0320, 14), 'metal', { y: 0.0330, z: 0.0850, ry: 0 });
  b.add(chamferBox(0.0260, 0.0360, 0.1400, 0.0022), 'polymer', { y: 0.0320, z: 0.1700 });
  // skeletonised cuts in the stock spine
  for (let i = 0; i < 3; i++) {
    for (const s of [-1, 1]) {
      b.add(microBox(0.0018, 0.0210, 0.0320), 'polymer', { x: s * 0.0134, y: 0.0320, z: 0.1250 + i * 0.0420 });
    }
  }
  // adjustable cheek riser on twin posts with a lock wheel
  b.add(chamferBox(0.0300, 0.0180, 0.1000, 0.0035), 'polymer', { y: 0.0640, z: 0.1650 });
  for (const dz of [0.1300, 0.2000]) {
    b.add(latheZ([[0, 0], [0.0034, 0], [0.0034, 0.0180], [0, 0.0180]], 10), 'metal', { y: 0.0400, z: dz, rx: -Math.PI / 2 });
  }
  b.add(latheZ([[0, 0], [0.0080, 0], [0.0080, 0.0044], [0.0064, 0.0052], [0, 0.0052]], 14), 'metal',
    { x: -0.0154, y: 0.0560, z: 0.1650, ry: -Math.PI / 2 });
  for (let i = 0; i < 10; i++) {
    const a = (i / 10) * TAU;
    b.add(microBox(0.0040, 0.0016, 0.0016), 'metal', {
      x: -0.0182, y: 0.0560 + Math.cos(a) * 0.0078, z: 0.1650 + Math.sin(a) * 0.0078,
    });
  }
  // butt pad on a length-of-pull ladder, plus a monopod stud
  b.add(chamferBox(0.0300, 0.0700, 0.0140, 0.0035), 'polymer', { y: 0.0300, z: 0.2500 });
  b.add(chamferBox(0.0320, 0.0720, 0.0034, 0.0010), 'polymer', { y: 0.0300, z: 0.2575 });
  for (let i = 0; i < 4; i++) {
    b.add(microBox(0.0290, 0.0034, 0.0034), 'polymer', { y: 0.0060 + i * 0.0160, z: 0.2585 });
  }
  b.add(latheZ([[0, 0], [0.0060, 0], [0.0060, 0.0180], [0, 0.0180]], 12), 'metal', { y: -0.0080, z: 0.2400, rx: Math.PI / 2 });
  b.add(ring(0.0080, 0.0018, 12, 5, TAU, 'x'), 'metal', { x: -0.0148, y: 0.0100, z: 0.2200 });

  /* -------------------------------------------------------------------- optic */
  const axisY = telescopicSight(b, 'metal', 'polymer', 'glass', { y: RAIL_Y + 0.0088, z: -0.0300 });

  b.mark('muzzle', 0, BORE_Y, MUZZLE_Z);
  b.mark('shellEject', 0.0230, 0.0470, -0.0100);
  b.mark('magWell', 0, -0.0140, -0.0780);
  b.mark('sightRear', 0, RAIL_Y + 0.0150, 0.0700);
  b.mark('sightFront', 0, RAIL_Y + 0.0150, -0.3000);

  const stats = b.build(group, matFor);
  const marks = b.marks;
  const parts = {};

  /* ----------------------------------------------------------- bolt + handle */
  parts.bolt = new THREE.Object3D();
  parts.bolt.name = 'bolt';
  {
    const geos = [];
    geos.push(latheZ([
      [0, 0.0900], [0.0148, 0.0900], [0.0148, -0.0700],
      [0.0168, -0.0700], [0.0168, -0.0640], [0.0148, -0.0640],
      [0.0148, -0.0940], [0, -0.0940],
    ], 18));
    // three locking lugs at the bolt face
    for (let i = 0; i < 3; i++) {
      const a = (i / 3) * TAU;
      const lug = chamferBox(0.0075, 0.0040, 0.0130, 0.0006);
      lug.rotateZ(a);
      lug.translate(Math.cos(a) * 0.0165, Math.sin(a) * 0.0165, -0.0870);
      geos.push(lug);
    }
    // shroud + cocking-piece indicator at the rear
    geos.push(latheZ([[0.0148, 0.0900], [0.0172, 0.0880], [0.0172, 0.1080], [0.0150, 0.1100], [0, 0.1100]], 16));
    geos.push(latheZ([[0, 0.1100], [0.0062, 0.1100], [0.0062, 0.1180], [0, 0.1180]], 12));
    // bolt handle: a stalk out to the right with a knurled oversize knob
    const stalk = chamferBox(0.0400, 0.0090, 0.0110, 0.0010);
    stalk.translate(0.0300, 0, 0.0620);
    geos.push(stalk);
    const knob = latheZ([
      [0, 0], [0.0100, 0.0016], [0.0116, 0.0070], [0.0100, 0.0124], [0, 0.0140],
    ], 16);
    knob.rotateY(Math.PI / 2);
    knob.translate(0.0490, 0, 0.0620);
    geos.push(knob);
    for (let i = 0; i < 10; i++) {
      const a = (i / 10) * TAU;
      const k = microBox(0.0110, 0.0016, 0.0016);
      k.translate(0.0555, Math.cos(a) * 0.0106, 0.0620 + Math.sin(a) * 0.0106);
      geos.push(k);
    }
    const g = mergeAll(geos);
    const m = new THREE.Mesh(g, matFor('metal'));
    m.frustumCulled = false;
    m.castShadow = true;
    parts.bolt.add(m);
    parts.bolt.position.set(0, BORE_Y, 0.0000);
    stats.triangles += g.attributes.position.count / 3;
    stats.drawCalls++;
  }
  // The bolt rotates about Z (handle up) then translates rearward.
  parts.bolt.userData.travel = new THREE.Vector3(0, 0, 0.0960);
  parts.bolt.userData.lift = 1.15;   // radians of handle rotation

  parts.trigger = new THREE.Object3D();
  parts.trigger.name = 'trigger';
  {
    const g = triggerBlade();
    const m = new THREE.Mesh(g, matFor('metal'));
    m.frustumCulled = false;
    parts.trigger.add(m);
    parts.trigger.position.set(0, -0.0100, -0.0080);
    stats.triangles += g.attributes.position.count / 3;
    stats.drawCalls++;
  }
  parts.trigger.userData.pull = 0.22;

  parts.mag = new THREE.Object3D();
  parts.mag.name = 'magazine';
  {
    const mb = new PartBuilder('lrs7_mag');
    boxMagazine(mb, 'polymer', 'metal', { w: 0.0270, d: 0.0560, h: 0.0700, curve: 0.02 });
    const s = mb.build(parts.mag, matFor);
    parts.mag.position.set(0, -0.0120, -0.0780);
    stats.triangles += s.triangles;
    stats.drawCalls += s.drawCalls;
  }

  group.add(parts.bolt, parts.trigger, parts.mag);

  /* --------------------------------------------------------------------- hands */
  const gripRight = gripFromBasis(
    [0.0480, -0.0150, 0.0500],
    [0, -0.9950, 0.0998],
    [0, 0.0998, 0.9950],
    [-1, 0, 0],
    {
      curl: 2.28, thumbCurl: 1.00, thumbOut: 0.30, forearm: 0.200, scale: 0.95,
      elbow: [0.42, -0.48, 0.77],   // see the forearm note in hands.js
    }
  );
  // Support hand under the forend in a rested "sandbag" hold — thumb over.
  const gripLeft = gripFromBasis(
    [-0.0640, 0.0400, -0.2750],
    [0, 0.1200, -0.9928],
    [-0.2000, 0.9700, 0.1400],
    [0.9400, 0.3300, 0.0800],
    {
      curl: 1.85, thumbCurl: 0.60, thumbOut: 0.20, forearm: 0.230, forearmR: 0.86,
      scale: 0.94, side: 'L', elbow: [0.14, -0.90, 0.41],
    }
  );
  const hands = buildHandRig(group, matFor('glove'), gripRight, gripLeft);
  stats.triangles += hands.triangles;
  stats.drawCalls += hands.drawCalls;

  return {
    group, parts, marks, hands, stats,
    optic: 'scope',
    opticAxisY: axisY,
    reticle: { kind: 'scope', lensR: 0.0188 },
  };
}

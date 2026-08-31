// ---------------------------------------------------------------------------
// src/weapons/models/shotgun.js — "M-870 BREACHER" 12-gauge pump action.
//
// This is the WOOD weapon: a walnut forend and a walnut buttstock against a
// milled and blued steel receiver, so the arsenal carries a genuine two-tone
// material contrast the other four do not. Everything else about it is also
// deliberately different in silhouette — no pistol grip, no detachable
// magazine, a tube under a bead-sighted barrel, twin action bars, a heat shield
// with real louvres, and a forend that visibly cycles 78 mm on every shot.
//
// Origin is the wrist of the stock (the web of the firing hand), -Z is the bore.
// ---------------------------------------------------------------------------

import * as THREE from 'three';
import {
  PartBuilder, chamferBox, microBox, latheZ, barrelZ, picatinnyRail, screw, pin,
  ventHole, ring, mergeAll, triggerBlade, checkerField,
} from './parts.js';
import { buildHandRig, gripFromBasis } from './hands.js';

const TAU = Math.PI * 2;
const BORE_Y = 0.0520;
const TUBE_Y = 0.0262;
const MUZZLE_Z = -0.5000;
const SIGHT_LINE = 0.0668;

export function buildBreacher(mats) {
  const matFor = (k) => mats[k] || mats.metal;
  const group = new THREE.Group();
  group.name = 'BREACHER';
  const b = new PartBuilder('breacher');

  /* ------------------------------------------------------------------ receiver */
  b.add(chamferBox(0.0380, 0.0470, 0.1340, 0.0022), 'metal', { y: 0.0520, z: -0.0430 });
  // machined side flats + the rollmark panel
  for (const s of [-1, 1]) {
    b.add(chamferBox(0.0014, 0.0230, 0.1180, 0.0005), 'metal', { x: s * 0.0191, y: 0.0540, z: -0.0430 });
    b.add(microBox(0.0009, 0.0016, 0.1300), 'metal', { x: s * 0.0191, y: 0.0300, z: -0.0430 });
    b.add(microBox(0.0008, 0.0055, 0.0300), 'metal', { x: s * 0.0196, y: 0.0620, z: -0.0100 });
  }
  // top of the receiver is a solid rib with a shallow anti-glare groove
  b.add(chamferBox(0.0230, 0.0060, 0.1300, 0.0012), 'metal', { y: 0.0770, z: -0.0430 });
  for (let i = 0; i < 12; i++) {
    b.add(microBox(0.0200, 0.0014, 0.0022), 'metal', { y: 0.0801, z: -0.1030 + i * 0.0105 });
  }
  // a short rail section for a breaching optic, forward of the loading port
  b.add(picatinnyRail(0.0480, 4, 0.0208), 'metal', { y: 0.0844, z: -0.0700 });

  // ejection port on the right and the loading port underneath
  b.add(chamferBox(0.0050, 0.0230, 0.0640, 0.0006), 'metal', { x: 0.0166, y: 0.0530, z: -0.0330 });
  b.add(chamferBox(0.0016, 0.0230, 0.0640, 0.0004), 'metal', { x: 0.0142, y: 0.0530, z: -0.0330 });
  b.add(chamferBox(0.0260, 0.0050, 0.0620, 0.0006), 'metal', { y: 0.0308, z: -0.0400 });

  // trigger-group housing, the guard, the safety cross-bolt and the slide release
  b.add(chamferBox(0.0330, 0.0170, 0.0760, 0.0018), 'metal', { y: 0.0206, z: -0.0130 });
  b.add(chamferBox(0.0130, 0.0048, 0.0400, 0.0014), 'metal', { y: 0.0058, z: -0.0250 });
  b.add(chamferBox(0.0130, 0.0140, 0.0052, 0.0014), 'metal', { y: 0.0142, z: -0.0450, rx: 0.20 });
  b.add(latheZ([[0, -0.0190], [0.0044, -0.0190], [0.0044, 0.0190], [0, 0.0190]], 12), 'metal',
    { y: 0.0290, z: 0.0180, ry: Math.PI / 2 });
  b.add(latheZ([[0, 0], [0.0060, 0], [0.0060, 0.0032], [0, 0.0032]], 12), 'metal',
    { x: -0.0192, y: 0.0290, z: 0.0180, ry: -Math.PI / 2 });
  b.add(chamferBox(0.0058, 0.0090, 0.0180, 0.0010), 'metal', { x: -0.0198, y: 0.0330, z: -0.0640 });
  b.addMirrored(() => pin(0.0020, 0.0400, 10), 'metal', { y: 0.0180, z: -0.0480, ry: Math.PI / 2 });
  b.addMirrored(() => pin(0.0020, 0.0400, 10), 'metal', { y: 0.0180, z: 0.0180, ry: Math.PI / 2 });

  /* --------------------------------------------------------------- wood stock */
  // Straight English stock with a drop at heel, checkered wrist, and a real
  // recoil pad. The wrist is where the origin lives.
  b.add(chamferBox(0.0340, 0.0420, 0.0640, 0.0060), 'wood', { y: 0.0140, z: 0.0490, rx: 0.10 });
  b.add(chamferBox(0.0370, 0.0560, 0.0700, 0.0070), 'wood', { y: 0.0020, z: 0.1130, rx: 0.13 });
  b.add(chamferBox(0.0400, 0.0700, 0.0760, 0.0080), 'wood', { y: -0.0140, z: 0.1830, rx: 0.15 });
  b.add(chamferBox(0.0420, 0.0860, 0.0700, 0.0080), 'wood', { y: -0.0300, z: 0.2470, rx: 0.16 });
  // comb ridge
  b.add(chamferBox(0.0300, 0.0140, 0.1900, 0.0060), 'wood', { y: 0.0330, z: 0.1500, rx: 0.055 });
  // checkering panels on the wrist
  b.add(checkerField(6, 9, 0.0034, 0.0006), 'wood', { x: 0.0176, y: 0.0110, z: 0.0480, ry: Math.PI / 2, rx: 0.10 });
  b.add(checkerField(6, 9, 0.0034, 0.0006), 'wood', { x: -0.0176, y: 0.0110, z: 0.0480, ry: -Math.PI / 2, rx: 0.10 });
  // grip cap + through-bolt plug
  b.add(latheZ([[0, 0], [0.0072, 0], [0.0072, 0.0026], [0, 0.0026]], 14), 'metal',
    { y: -0.0055, z: 0.0800, rx: -1.35 });
  // recoil pad and its two screws
  b.add(chamferBox(0.0440, 0.0900, 0.0150, 0.0060), 'polymer', { y: -0.0340, z: 0.2830, rx: 0.16 });
  b.add(chamferBox(0.0450, 0.0910, 0.0034, 0.0010), 'polymer', { y: -0.0343, z: 0.2905, rx: 0.16 });
  for (const dy of [0.0300, -0.0300]) {
    b.add(screw(0.0026, 0.0009), 'metal', { y: -0.0340 + dy, z: 0.2920, rx: -Math.PI / 2 + 0.16 });
  }
  // sling swivel stud
  b.add(ring(0.0080, 0.0018, 12, 5, TAU, 'x'), 'metal', { y: -0.0640, z: 0.2200 });

  /* ------------------------------------------------------- barrel + mag tube */
  b.add(barrelZ(0.0112, 0.0093, -0.1080, MUZZLE_Z, 18, 0.0016), 'metal', { y: BORE_Y });
  // barrel extension into the receiver + the barrel ring over the mag tube
  b.add(latheZ([[0.0132, -0.1080], [0.0132, -0.1360], [0.0116, -0.1420]], 18), 'metal', { y: BORE_Y });
  b.add(latheZ([[0.0112, -0.4520], [0.0142, -0.4540], [0.0142, -0.4640], [0.0112, -0.4660]], 18), 'metal', { y: BORE_Y });
  b.add(chamferBox(0.0220, 0.0300, 0.0160, 0.0020), 'metal', { y: 0.0390, z: -0.4590 });
  // magazine tube, cap and its knurling
  b.add(latheZ([
    [0, -0.1200], [0.0104, -0.1200], [0.0104, -0.4180], [0.0116, -0.4200],
    [0.0116, -0.4320], [0.0100, -0.4360], [0, -0.4360],
  ], 18), 'metal', { y: TUBE_Y });
  for (let i = 0; i < 12; i++) {
    const a = (i / 12) * TAU;
    b.add(microBox(0.0016, 0.0016, 0.0100), 'metal', {
      x: Math.cos(a) * 0.0117, y: TUBE_Y + Math.sin(a) * 0.0117, z: -0.4260, rz: a - Math.PI / 2,
    });
  }
  // heat shield with real louvres over the barrel
  b.add(latheZ([
    [0.0136, -0.1500], [0.0158, -0.1540], [0.0158, -0.3560], [0.0136, -0.3600],
  ], 18), 'metal', { y: BORE_Y });
  for (let i = 0; i < 7; i++) {
    const z = -0.1720 + i * 0.0285;
    for (const s of [-1, 1]) {
      b.add(microBox(0.0020, 0.0075, 0.0130), 'metal', {
        x: s * 0.0148, y: BORE_Y + 0.0048, z,
      });
      b.add(ventHole(0.0030, 0.0034, 8), 'metal', { x: s * 0.0157, y: BORE_Y + 0.0048, z, ry: s * Math.PI / 2 });
    }
  }
  // brass bead front sight on a ramp
  b.add(chamferBox(0.0100, 0.0060, 0.0180, 0.0012), 'metal', { y: BORE_Y + 0.0126, z: -0.4880 });
  b.add(latheZ([[0, 0], [0.0018, 0.0004], [0.0018, 0.0030], [0, 0.0034]], 10), 'metal',
    { y: BORE_Y + 0.0148, z: -0.4880, rx: -Math.PI / 2 });
  // rear ghost-ring on the receiver rib
  b.add(ring(0.0038, 0.0012, 14, 5, TAU, 'z'), 'metal', { y: SIGHT_LINE + 0.0058, z: 0.0140 });
  b.add(chamferBox(0.0140, 0.0060, 0.0090, 0.0008), 'metal', { y: SIGHT_LINE - 0.0010, z: 0.0140 });

  b.mark('muzzle', 0, BORE_Y, MUZZLE_Z);
  b.mark('shellEject', 0.0230, 0.0530, -0.0330);
  b.mark('magWell', 0, 0.0270, -0.0400);          // shells go in the bottom port
  b.mark('sightRear', 0, SIGHT_LINE, 0.0140);
  b.mark('sightFront', 0, SIGHT_LINE, MUZZLE_Z + 0.0120);

  const stats = b.build(group, matFor);
  const marks = b.marks;
  const parts = {};

  /* ------------------------------------------------------- pump forend (wood) */
  parts.pump = new THREE.Object3D();
  parts.pump.name = 'pump';
  {
    const pb = new PartBuilder('breacher_pump');
    // corncob forend: a ribbed walnut sleeve round the mag tube
    pb.add(latheZ([
      [0.0116, 0.0000], [0.0210, -0.0060], [0.0210, -0.1080], [0.0116, -0.1140],
    ], 18), 'wood', { y: TUBE_Y });
    for (let i = 0; i < 7; i++) {
      const z = -0.0150 - i * 0.0140;
      pb.add(latheZ([[0.0208, z], [0.0232, z - 0.0018], [0.0232, z - 0.0058], [0.0208, z - 0.0076]], 18),
        'wood', { y: TUBE_Y });
    }
    // steel end cap + twin action bars running back into the receiver
    pb.add(latheZ([
      [0.0116, 0.0010], [0.0206, -0.0040], [0.0206, -0.0100], [0.0116, -0.0130],
    ], 18), 'metal', { y: TUBE_Y });
    for (const s of [-1, 1]) {
      pb.add(chamferBox(0.0026, 0.0090, 0.1600, 0.0005), 'metal', { x: s * 0.0132, y: TUBE_Y + 0.0060, z: 0.0700 });
    }
    pb.add(latheZ([[0.0116, -0.1120], [0.0198, -0.1160], [0.0198, -0.1220], [0.0116, -0.1250]], 18),
      'metal', { y: TUBE_Y });
    const s = pb.build(parts.pump, matFor);
    parts.pump.position.set(0, 0, -0.2100);
    stats.triangles += s.triangles;
    stats.drawCalls += s.drawCalls;
  }
  parts.pump.userData.travel = new THREE.Vector3(0, 0, 0.0780);

  /* ---------------------------------------------------------- bolt / elevator */
  parts.bolt = new THREE.Object3D();
  parts.bolt.name = 'bolt';
  {
    const geos = [];
    geos.push(chamferBox(0.0300, 0.0260, 0.0620, 0.0012));
    const face = latheZ([[0, -0.0330], [0.0102, -0.0330], [0.0102, -0.0280], [0, -0.0280]], 14);
    geos.push(face);
    const claw = chamferBox(0.0060, 0.0070, 0.0140, 0.0006);
    claw.translate(0.0130, 0.0040, -0.0270);
    geos.push(claw);
    const g = mergeAll(geos);
    const m = new THREE.Mesh(g, matFor('metal'));
    m.frustumCulled = false;
    m.castShadow = true;
    parts.bolt.add(m);
    parts.bolt.position.set(0, 0.0525, -0.0400);
    stats.triangles += g.attributes.position.count / 3;
    stats.drawCalls++;
  }
  parts.bolt.userData.travel = new THREE.Vector3(0, 0, 0.0780);

  parts.trigger = new THREE.Object3D();
  parts.trigger.name = 'trigger';
  {
    const g = triggerBlade();
    const m = new THREE.Mesh(g, matFor('metal'));
    m.frustumCulled = false;
    parts.trigger.add(m);
    parts.trigger.position.set(0, 0.0180, -0.0250);
    stats.triangles += g.attributes.position.count / 3;
    stats.drawCalls++;
  }
  parts.trigger.userData.pull = 0.30;

  // A loose shell, used by the reload animation as the round being fed.
  parts.shell = new THREE.Object3D();
  parts.shell.name = 'shell';
  {
    const geos = [];
    geos.push(latheZ([[0, 0], [0.0093, 0], [0.0093, 0.0480], [0.0086, 0.0492], [0, 0.0492]], 12));
    // brass head, same bucket — one shell, one draw call
    geos.push(latheZ([[0, 0.0000], [0.0104, 0.0000], [0.0104, 0.0070], [0.0093, 0.0080]], 12));
    const g = mergeAll(geos);
    const m = new THREE.Mesh(g, matFor('polymer'));
    m.frustumCulled = false;
    parts.shell.add(m);
    parts.shell.position.set(0, 0.0270, -0.0400);
    parts.shell.visible = false;
    stats.triangles += g.attributes.position.count / 3;
    stats.drawCalls++;
  }

  group.add(parts.pump, parts.bolt, parts.trigger, parts.shell);

  /* --------------------------------------------------------------------- hands */
  // Firing hand on the stock wrist: the ulnar edge runs down the wrist, the
  // fingers reach forward and left to the trigger.
  const gripRight = gripFromBasis(
    [0.0470, 0.0080, 0.0560],
    [0, -0.9600, -0.2800],
    [0, -0.2800, 0.9600],
    [-1, 0, 0],
    {
      curl: 2.15, thumbCurl: 0.95, thumbOut: 0.25, forearm: 0.200, scale: 0.95,
      elbow: [0.42, -0.48, 0.77],   // see the forearm note in hands.js
    }
  );
  // Support hand wraps the forend from below-left, fingers over the top.
  const gripLeft = gripFromBasis(
    [-0.0620, 0.0180, -0.2450],
    [0, 0.0800, -0.9968],
    [-0.2200, 0.9700, 0.1000],
    [0.9200, 0.3800, 0.0600],
    {
      curl: 2.10, thumbCurl: 0.70, thumbOut: 0.25, forearm: 0.230, forearmR: 0.86,
      scale: 0.94, side: 'L', elbow: [0.14, -0.90, 0.41],
    }
  );
  const hands = buildHandRig(group, matFor('glove'), gripRight, gripLeft);
  stats.triangles += hands.triangles;
  stats.drawCalls += hands.drawCalls;

  return { group, parts, marks, hands, stats, optic: 'irons', reticle: null };
}

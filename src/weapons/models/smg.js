// ---------------------------------------------------------------------------
// src/weapons/models/smg.js — "VECTOR-9" 9 mm submachine gun.
//
// Reads deliberately unlike the rifle: a stamped-steel monolithic upper with a
// slab side profile, a side-folding wire stock, a stubby ribbed handguard with a
// vertical foregrip, a bolt that cycles on the LEFT (so the ejection port and
// deflector are mirrored), and iron sights rather than an optic — which also
// exercises the iron-sight ADS solve (aim axis from the rear notch through the
// front post) instead of the optic path.
// ---------------------------------------------------------------------------

import * as THREE from 'three';
import {
  PartBuilder, chamferBox, microBox, latheZ, barrelZ, picatinnyRail, screw, pin,
  ventHole, ring, mergeAll, boxMagazine, chargingHandle, triggerBlade,
  ironSightsRear, ironSightsFront, ejectionPort, dustCover, checkerField,
} from './parts.js';
import { buildHandRig, gripFromBasis } from './hands.js';

const TAU = Math.PI * 2;
const BORE_Y = 0.038;
const TOP = 0.0575;
const MUZZLE_Z = -0.318;

export function buildVector9(mats) {
  const matFor = (k) => mats[k] || mats.metal;
  const group = new THREE.Group();
  group.name = 'VECTOR9';
  const b = new PartBuilder('vector9');

  /* ------------------------------------------------- stamped monolithic upper */
  b.add(chamferBox(0.0400, 0.0400, 0.2000, 0.0026), 'metal', { y: 0.0380, z: -0.0400 });
  // pressed reinforcement ribs down each flank — the stamped-steel tell
  for (const s of [-1, 1]) {
    b.add(microBox(0.0016, 0.0060, 0.1900), 'metal', { x: s * 0.0202, y: 0.0500, z: -0.0400 });
    b.add(microBox(0.0016, 0.0060, 0.1900), 'metal', { x: s * 0.0202, y: 0.0250, z: -0.0400 });
    b.add(microBox(0.0012, 0.0022, 0.1880), 'metal', { x: s * 0.0206, y: 0.0378, z: -0.0400 });
  }
  b.add(chamferBox(0.0300, 0.0040, 0.1980, 0.0009), 'metal', { y: TOP - 0.0004, z: -0.0400 });
  b.add(picatinnyRail(0.1960, 11, 0.0208), 'metal', { y: TOP + 0.0044, z: -0.0400 });

  // ejection port on the LEFT flank, with a deflector and a hinged cover
  ejectionPort(b, 'metal', { x: -0.0201, y: 0.0390, z: -0.0480, w: 0.0330, h: 0.0180 });
  b.add(chamferBox(0.0080, 0.0140, 0.0140, 0.0020), 'metal', { x: -0.0218, y: 0.0390, z: -0.0110, ry: 0.28 });

  // rear cap with the recoil-spring plug and its retaining pin
  b.add(chamferBox(0.0400, 0.0400, 0.0090, 0.0022), 'metal', { y: 0.0380, z: 0.0605 });
  b.add(latheZ([[0, 0], [0.0072, 0], [0.0072, 0.0048], [0.0058, 0.0056], [0, 0.0056]], 12), 'metal',
    { y: 0.0380, z: 0.0650 });
  b.add(pin(0.0018, 0.0420, 10), 'metal', { y: 0.0180, z: 0.0605, ry: Math.PI / 2 });

  /* ---------------------------------------------------------- lower / magwell */
  b.add(chamferBox(0.0340, 0.0230, 0.0640, 0.0022), 'polymer', { y: 0.0090, z: 0.0080 });
  // the magwell is in the GRIP on this weapon — a genuine layout difference
  b.add(chamferBox(0.0330, 0.0900, 0.0400, 0.0030), 'polymer', { y: -0.0430, z: 0.0150, rx: -0.14 });
  b.add(chamferBox(0.0296, 0.0790, 0.0330, 0.0026), 'polymer', { y: -0.0440, z: 0.0128, rx: -0.14 });
  b.add(checkerField(6, 10, 0.0032, 0.00055), 'polymer', { x: 0.0168, y: -0.0450, z: 0.0180, ry: Math.PI / 2, rx: -0.14 });
  b.add(checkerField(6, 10, 0.0032, 0.00055), 'polymer', { x: -0.0168, y: -0.0450, z: 0.0180, ry: -Math.PI / 2, rx: -0.14 });
  // flared magwell mouth at the heel
  b.add(chamferBox(0.0370, 0.0080, 0.0450, 0.0026), 'polymer', { y: -0.0880, z: 0.0270, rx: -0.14 });

  // trigger guard + trigger + mag release paddle behind the magwell
  b.add(chamferBox(0.0130, 0.0048, 0.0330, 0.0014), 'polymer', { y: -0.0270, z: -0.0060 });
  b.add(chamferBox(0.0130, 0.0130, 0.0050, 0.0014), 'polymer', { y: -0.0195, z: -0.0210, rx: 0.22 });
  b.add(chamferBox(0.0110, 0.0180, 0.0060, 0.0012), 'polymer', { y: -0.0900, z: 0.0060, rx: -0.20 });
  b.add(pin(0.0016, 0.0130, 10), 'metal', { y: -0.0270, z: -0.0210, ry: Math.PI / 2 });

  /* ------------------------------------------------------ handguard + foregrip */
  b.add(chamferBox(0.0360, 0.0330, 0.1020, 0.0028), 'polymer', { y: 0.0360, z: -0.1900 });
  for (let i = 0; i < 7; i++) {
    const z = -0.2340 + i * 0.0150;
    for (const s of [-1, 1]) {
      b.add(microBox(0.0026, 0.0230, 0.0072), 'polymer', { x: s * 0.0186, y: 0.0360, z });
    }
    b.add(ventHole(0.0026, 0.0030, 8), 'polymer', { x: 0, y: 0.0530, z, rx: -Math.PI / 2 });
  }
  // vertical foregrip
  b.add(chamferBox(0.0250, 0.0560, 0.0270, 0.0030), 'polymer', { y: -0.0060, z: -0.2100, rx: 0.10 });
  b.add(chamferBox(0.0270, 0.0060, 0.0290, 0.0022), 'polymer', { y: -0.0350, z: -0.2130 });
  for (let i = 0; i < 4; i++) {
    b.add(microBox(0.0262, 0.0036, 0.0036), 'polymer', { y: -0.0090 - i * 0.0080, z: -0.2245 });
  }
  b.add(checkerField(5, 7, 0.0032, 0.0005), 'polymer', { x: 0.0128, y: -0.0100, z: -0.2100, ry: Math.PI / 2 });
  b.add(checkerField(5, 7, 0.0032, 0.0005), 'polymer', { x: -0.0128, y: -0.0100, z: -0.2100, ry: -Math.PI / 2 });
  b.add(screw(0.0020, 0.0008, 'hex'), 'metal', { y: -0.0362, z: -0.2130, rx: Math.PI / 2 });

  /* -------------------------------------------------------------------- barrel */
  b.add(barrelZ(0.0088, 0.0046, -0.1300, -0.2900, 16, 0.0012), 'metal', { y: BORE_Y });
  b.add(latheZ([[0.0118, -0.1300], [0.0118, -0.1520], [0.0100, -0.1560]], 16), 'metal', { y: BORE_Y });
  // flash can: a short cone with three top ports
  b.add(latheZ([
    [0.0088, -0.2860], [0.0128, -0.2900], [0.0128, -0.3140], [0.0118, MUZZLE_Z],
    [0.0060, MUZZLE_Z], [0.0050, -0.3120], [0.0050, -0.2860],
  ], 18), 'metal', { y: BORE_Y });
  for (let i = 0; i < 3; i++) {
    b.add(ventHole(0.0026, 0.0032, 8), 'metal', { y: BORE_Y + 0.0126, z: -0.2960 - i * 0.0075, rx: -Math.PI / 2 });
  }

  /* -------------------------------------------------------------- folding stock */
  // Side-folding tube frame: two struts, a hinge block, a butt plate.
  b.add(chamferBox(0.0180, 0.0300, 0.0220, 0.0018), 'metal', { x: -0.0140, y: 0.0380, z: 0.0700 });
  b.add(pin(0.0044, 0.0300, 12), 'metal', { x: -0.0140, y: 0.0380, z: 0.0700, ry: 0 });
  for (const dy of [0.0130, -0.0130]) {
    b.add(latheZ([[0, 0], [0.0044, 0], [0.0044, 0.1200], [0, 0.1200]], 12), 'metal',
      { x: -0.0090, y: 0.0380 + dy, z: 0.0790 });
  }
  b.add(chamferBox(0.0420, 0.0500, 0.0120, 0.0026), 'polymer', { x: -0.0090, y: 0.0380, z: 0.1960 });
  for (let i = 0; i < 3; i++) {
    b.add(microBox(0.0400, 0.0034, 0.0034), 'polymer', { x: -0.0090, y: 0.0240 + i * 0.0140, z: 0.2015 });
  }
  b.add(chamferBox(0.0320, 0.0160, 0.0620, 0.0022), 'polymer', { x: -0.0090, y: 0.0570, z: 0.1500 });
  b.add(ring(0.0068, 0.0016, 12, 5, TAU, 'x'), 'metal', { x: 0.0195, y: 0.0180, z: 0.0620 });

  /* -------------------------------------------------------------------- sights */
  ironSightsRear(b, 'metal', { x: 0, y: TOP + 0.0092, z: 0.0420 });
  ironSightsFront(b, 'metal', { x: 0, y: TOP + 0.0092, z: -0.2380 });

  b.mark('muzzle', 0, BORE_Y, MUZZLE_Z);
  b.mark('shellEject', -0.0250, 0.0390, -0.0440);
  b.mark('magWell', 0, -0.0900, 0.0270);
  b.mark('sightRear', 0, TOP + 0.0150, 0.0420);
  b.mark('sightFront', 0, TOP + 0.0150, -0.2380);

  const stats = b.build(group, matFor);
  const marks = b.marks;
  const parts = {};

  /* -------------------------------------------------------------- moving parts */
  parts.bolt = new THREE.Object3D();
  parts.bolt.name = 'bolt';
  {
    const geos = [];
    geos.push(chamferBox(0.0300, 0.0280, 0.0700, 0.0014));
    const face = latheZ([[0, -0.0380], [0.0088, -0.0380], [0.0088, -0.0330], [0.0110, -0.0330], [0.0110, -0.0280], [0, -0.0280]], 14);
    geos.push(face);
    for (let i = 0; i < 3; i++) {
      const r = microBox(0.0306, 0.0022, 0.0022);
      r.translate(0, 0.0040, -0.0100 + i * 0.0110);
      geos.push(r);
    }
    // The side charging handle is part of the bolt on this weapon, so it is
    // merged in: one moving assembly, one draw call.
    const ch = chargingHandle(0.0300);
    ch.rotateZ(Math.PI / 2);
    ch.translate(-0.0230, 0.0110, 0.0000);
    geos.push(ch);
    const g = mergeAll(geos);
    const m = new THREE.Mesh(g, matFor('metal'));
    m.frustumCulled = false;
    m.castShadow = true;
    parts.bolt.add(m);
    parts.bolt.position.set(0, 0.0390, -0.0300);
    stats.triangles += g.attributes.position.count / 3;
    stats.drawCalls++;
  }
  parts.bolt.userData.travel = new THREE.Vector3(0, 0, 0.0640);

  parts.dust = new THREE.Object3D();
  parts.dust.name = 'dustCover';
  {
    const g = dustCover(0.0350, 0.0190);
    g.rotateY(Math.PI);
    const m = new THREE.Mesh(g, matFor('metal'));
    m.frustumCulled = false;
    parts.dust.add(m);
    m.position.set(0, 0.0095, 0);
    parts.dust.position.set(-0.0214, 0.0295, -0.0480);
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
    parts.trigger.position.set(0, -0.0040, -0.0060);
    stats.triangles += g.attributes.position.count / 3;
    stats.drawCalls++;
  }
  parts.trigger.userData.pull = 0.34;

  parts.mag = new THREE.Object3D();
  parts.mag.name = 'magazine';
  {
    const mb = new PartBuilder('v9_mag');
    boxMagazine(mb, 'polymer', 'metal', { w: 0.0245, d: 0.0300, h: 0.1150, curve: 0.05 });
    const s = mb.build(parts.mag, matFor);
    parts.mag.position.set(0, -0.0050, 0.0130);
    parts.mag.rotation.x = -0.14;
    stats.triangles += s.triangles;
    stats.drawCalls += s.drawCalls;
  }

  group.add(parts.bolt, parts.dust, parts.trigger, parts.mag);

  /* --------------------------------------------------------------------- hands */
  // Firing hand grips the magwell-grip; the magazine sits inside it, so the
  // reload pulls the whole grip column open — a genuinely different animation
  // silhouette from the rifle's magwell-forward reload.
  const gripRight = gripFromBasis(
    [0.0470, -0.0330, 0.0620],
    [0, -0.9902, 0.1395],
    [0, 0.1395, 0.9902],
    [-1, 0, 0],
    {
      curl: 2.35, thumbCurl: 1.05, thumbOut: 0.28, forearm: 0.200, scale: 0.95,
      elbow: [0.42, -0.48, 0.77],   // see the forearm note in hands.js
    }
  );
  // Support hand on the vertical foregrip, thumb up its left side.
  const gripLeft = gripFromBasis(
    [-0.0455, -0.0060, -0.2050],
    [0, -0.9950, -0.0998],
    [0, -0.0998, 0.9950],
    [1, 0, 0],
    {
      curl: 2.30, thumbCurl: 0.95, thumbOut: 0.35, forearm: 0.220, forearmR: 0.86,
      scale: 0.94, side: 'L', elbow: [0.10, -0.90, 0.42],
    }
  );
  const hands = buildHandRig(group, matFor('glove'), gripRight, gripLeft);
  stats.triangles += hands.triangles;
  stats.drawCalls += hands.drawCalls;

  return { group, parts, marks, hands, stats, optic: 'irons', reticle: null };
}

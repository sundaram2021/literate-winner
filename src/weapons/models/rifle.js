// ---------------------------------------------------------------------------
// src/weapons/models/rifle.js — "KRG-8" 5.56 assault rifle. The hero weapon.
//
// This is the model the whole project is judged on, because it is on screen for
// most of the game and it is the one wearing the red dot. Detail hierarchy:
//
//   PRIMARY    upper receiver, lower receiver + magwell, free-float handguard,
//              barrel, muzzle brake, pistol grip, collapsible stock, magazine
//   SECONDARY  charging handle, recessed ejection port, hinged dust cover,
//              forward assist, brass deflector, mag release, bolt catch,
//              ambidextrous safety selector, trigger + guard, takedown pins,
//              picatinny rail with individual slots, M-LOK slots, vent holes,
//              gas block + gas tube, flip-up irons, sling loops, castle nut
//   TERTIARY   panel lines along both receiver halves, ~30 screws and pins,
//              checkered grip field, machining rings on the bolt carrier,
//              stamped-marking panels (roughness/emissive variation)
//
// The origin is the web of the firing hand at the rear-bottom of the receiver;
// -Z is the bore. See parts.js for the space convention and why the origin is
// there (it is the recoil pivot).
// ---------------------------------------------------------------------------

import * as THREE from 'three';
import {
  PartBuilder, chamferBox, microBox, latheZ, barrelZ, picatinnyRail, screw, pin,
  ventHole, ring, mergeAll, pistolGrip, carbineStock, boxMagazine, boltCarrier,
  chargingHandle, muzzleBrake, gasBlock, ejectionPort, dustCover, triggerBlade,
  ironSightsRear, ironSightsFront,
} from './parts.js';
import { redDotSight } from './optics.js';
import { buildHandRig, gripFromBasis } from './hands.js';

const TAU = Math.PI * 2;

const BORE_Y = 0.040;
const RECV_TOP = 0.0605;
const MUZZLE_Z = -0.494;

/**
 * Free-float octagonal handguard: eight flat panels around the bore with M-LOK
 * slots at 3/6/9 o'clock, cooling vents on the upper flanks, an anti-rotation
 * barrel nut, and its own continuous top rail so the sight plane is unbroken.
 */
function handguard(b, metal, z0, z1, r) {
  const len = z1 - z0;
  const zc = (z0 + z1) * 0.5;
  const panelW = 2 * r * Math.sin(Math.PI / 8) * 1.12;
  for (let i = 0; i < 8; i++) {
    const a = (i / 8) * TAU + Math.PI / 8;
    if (Math.abs(Math.sin(a) - 1) < 0.34 && Math.cos(a) > -0.4 && Math.cos(a) < 0.4) {
      // top is the rail, skip the panel there
    }
    b.add(chamferBox(panelW, 0.0042, len, 0.0007), metal, {
      x: Math.cos(a) * r, y: BORE_Y + Math.sin(a) * r, z: zc, rz: a - Math.PI / 2,
    });
  }
  // barrel nut / anti-rotation collar at the receiver end
  b.add(latheZ([
    [r * 0.72, z1], [r + 0.0026, z1], [r + 0.0026, z1 - 0.014],
    [r * 0.96, z1 - 0.018], [r * 0.72, z1 - 0.018],
  ], 18), metal, { y: BORE_Y });
  for (let i = 0; i < 6; i++) {
    const a = (i / 6) * TAU;
    b.add(screw(0.0017, 0.0007, 'hex'), metal, {
      x: Math.cos(a) * (r + 0.0002), y: BORE_Y + Math.sin(a) * (r + 0.0002), z: z1 - 0.008,
      q: new THREE.Quaternion().setFromEuler(new THREE.Euler(0, 0, a - Math.PI / 2, 'XYZ'))
        .multiply(new THREE.Quaternion().setFromEuler(new THREE.Euler(-Math.PI / 2, 0, 0, 'XYZ'))),
    });
  }
  // muzzle-end cap ring
  b.add(latheZ([
    [r * 0.80, z0], [r + 0.0018, z0], [r + 0.0018, z0 + 0.008], [r * 0.80, z0 + 0.008],
  ], 18), metal, { y: BORE_Y });

  // M-LOK slot rows on the flanks and underside
  const rows = [
    { a: 0, n: 5 },                  // 3 o'clock
    { a: Math.PI, n: 5 },            // 9 o'clock
    { a: -Math.PI / 2, n: 4 },       // 6 o'clock
  ];
  for (const row of rows) {
    for (let i = 0; i < row.n; i++) {
      const z = z0 + 0.030 + i * ((len - 0.056) / Math.max(1, row.n - 1));
      b.add(microBox(0.0072, 0.0022, 0.030), metal, {
        x: Math.cos(row.a) * (r - 0.0016), y: BORE_Y + Math.sin(row.a) * (r - 0.0016), z,
        rz: row.a - Math.PI / 2,
      });
      // the two locking holes at each end of the M-LOK slot
      for (const dz of [-0.009, 0.009]) {
        b.add(ventHole(0.0022, 0.0026, 7), metal, {
          x: Math.cos(row.a) * (r - 0.0002), y: BORE_Y + Math.sin(row.a) * (r - 0.0002), z: z + dz,
          q: new THREE.Quaternion().setFromEuler(new THREE.Euler(0, 0, row.a, 'XYZ'))
            .multiply(new THREE.Quaternion().setFromEuler(new THREE.Euler(0, Math.PI / 2, 0, 'XYZ'))),
        });
      }
    }
  }
  // cooling vents on the upper flanks
  for (const s of [-1, 1]) {
    const a = s > 0 ? Math.PI / 4 : Math.PI * 0.75;
    for (let i = 0; i < 5; i++) {
      const z = z0 + 0.030 + i * 0.040;
      b.add(ventHole(0.0030, 0.0034, 8), metal, {
        x: Math.cos(a) * (r - 0.0002), y: BORE_Y + Math.sin(a) * (r - 0.0002), z,
        q: new THREE.Quaternion().setFromEuler(new THREE.Euler(0, 0, a, 'XYZ'))
          .multiply(new THREE.Quaternion().setFromEuler(new THREE.Euler(0, Math.PI / 2, 0, 'XYZ'))),
      });
    }
  }
  // QD sling socket on the left flank
  b.add(latheZ([[0, 0], [0.0056, 0], [0.0056, 0.0040], [0.0038, 0.0048], [0, 0.0048]], 12), metal,
    { x: -(r + 0.0022), y: BORE_Y - 0.006, z: z0 + 0.032, ry: -Math.PI / 2 });
  b.add(ventHole(0.0026, 0.0040, 10), metal, { x: -(r + 0.0062), y: BORE_Y - 0.006, z: z0 + 0.032, ry: -Math.PI / 2 });
}

/** Stamped marking panels: slightly proud plates that read as roll-marks. */
function markings(b, metal, list) {
  for (const m of list) {
    b.add(microBox(m.w || 0.0008, m.h || 0.0055, m.d || 0.022), metal, m);
  }
}

export function buildKRG8(mats) {
  const matFor = (k) => mats[k] || mats.metal;
  const group = new THREE.Group();
  group.name = 'KRG8';
  const b = new PartBuilder('krg8');

  /* ---------------------------------------------------------- upper receiver */
  b.add(chamferBox(0.0385, 0.0405, 0.152, 0.0016), 'metal', { y: 0.0402, z: -0.019 });
  // the receiver's upper rail flat + the rail itself
  b.add(chamferBox(0.0300, 0.0040, 0.152, 0.0009), 'metal', { y: RECV_TOP - 0.0004, z: -0.019 });
  b.add(picatinnyRail(0.150, 9, 0.0208), 'metal', { y: RECV_TOP + 0.0044, z: -0.019 });
  // longitudinal panel lines where the two receiver halves meet
  for (const s of [-1, 1]) {
    b.add(microBox(0.0009, 0.0016, 0.150), 'metal', { x: s * 0.0193, y: 0.0202, z: -0.019 });
    b.add(microBox(0.0009, 0.0016, 0.150), 'metal', { x: s * 0.0193, y: 0.0560, z: -0.019 });
  }
  // brass deflector behind the ejection port
  b.add(chamferBox(0.0090, 0.0165, 0.0165, 0.0022), 'metal', { x: 0.0210, y: 0.0400, z: 0.0100, ry: -0.26 });
  // forward assist
  b.add(latheZ([[0, 0], [0.0062, 0], [0.0062, 0.0075], [0.0050, 0.0090], [0, 0.0090]], 12), 'metal',
    { x: 0.0158, y: 0.0512, z: 0.0480, ry: Math.PI / 2 });
  b.add(chamferBox(0.0072, 0.0072, 0.0092, 0.0010), 'metal', { x: 0.0225, y: 0.0512, z: 0.0480 });
  for (let i = 0; i < 6; i++) {
    b.add(microBox(0.0012, 0.0012, 0.0080), 'metal', {
      x: 0.0230, y: 0.0512 + Math.cos((i / 6) * TAU) * 0.0038, z: 0.0480 + Math.sin((i / 6) * TAU) * 0.0038,
    });
  }
  // charging-handle channel roof
  b.add(chamferBox(0.0140, 0.0060, 0.0300, 0.0007), 'metal', { y: 0.0570, z: 0.0640 });

  /* ------------------------------------------------------- ejection port etc */
  ejectionPort(b, 'metal', { x: 0.0193, y: 0.0405, z: -0.0300, w: 0.0400, h: 0.0200 });

  /* ---------------------------------------------------------- lower receiver */
  b.add(chamferBox(0.0330, 0.0345, 0.0780, 0.0020), 'metal', { y: 0.0168, z: 0.0140 });
  // magwell: four walls so it is a real well, plus a flared mouth
  b.add(chamferBox(0.0345, 0.0470, 0.0056, 0.0014), 'metal', { y: 0.0050, z: -0.0100 });
  b.add(chamferBox(0.0345, 0.0470, 0.0056, 0.0014), 'metal', { y: 0.0050, z: -0.0640 });
  for (const s of [-1, 1]) {
    b.add(chamferBox(0.0044, 0.0470, 0.0540, 0.0014), 'metal', { x: s * 0.0150, y: 0.0050, z: -0.0370 });
  }
  // flared magwell lip
  b.add(chamferBox(0.0392, 0.0075, 0.0620, 0.0022), 'metal', { y: -0.0198, z: -0.0370, rx: 0.0 });
  b.add(chamferBox(0.0362, 0.0060, 0.0580, 0.0016), 'metal', { y: -0.0140, z: -0.0370 });
  // the roof between magwell and receiver
  b.add(chamferBox(0.0345, 0.0060, 0.0600, 0.0012), 'metal', { y: 0.0262, z: -0.0370 });

  // trigger guard: a real loop
  b.add(chamferBox(0.0130, 0.0050, 0.0400, 0.0014), 'metal', { y: -0.0296, z: 0.0055 });
  b.add(chamferBox(0.0130, 0.0140, 0.0052, 0.0014), 'metal', { y: -0.0210, z: 0.0245 });
  b.add(chamferBox(0.0130, 0.0150, 0.0052, 0.0014), 'metal', { y: -0.0210, z: -0.0145, rx: -0.22 });
  b.add(pin(0.0016, 0.0130, 10), 'metal', { y: -0.0296, z: -0.0130, ry: Math.PI / 2 });

  // controls
  // mag release (right), bolt catch (left), ambi safety selector
  b.add(latheZ([[0, 0], [0.0062, 0], [0.0062, 0.0038], [0.0048, 0.0048], [0, 0.0048]], 12), 'metal',
    { x: 0.0166, y: 0.0170, z: -0.0130, ry: Math.PI / 2 });
  b.add(chamferBox(0.0044, 0.0088, 0.0088, 0.0010), 'metal', { x: 0.0212, y: 0.0170, z: -0.0130 });
  b.add(chamferBox(0.0046, 0.0230, 0.0060, 0.0010), 'metal', { x: -0.0176, y: 0.0180, z: -0.0080 });
  b.add(chamferBox(0.0058, 0.0090, 0.0130, 0.0012), 'metal', { x: -0.0184, y: 0.0122, z: -0.0100, rz: 0.10 });
  // takedown + pivot pins, both sides
  for (const s of [-1, 1]) {
    b.add(latheZ([[0, 0], [0.0046, 0], [0.0046, 0.0022], [0, 0.0022]], 12), 'metal',
      { x: s * 0.0167, y: 0.0170, z: 0.0455, ry: s * Math.PI / 2 });
    b.add(latheZ([[0, 0], [0.0046, 0], [0.0046, 0.0022], [0, 0.0022]], 12), 'metal',
      { x: s * 0.0167, y: 0.0210, z: -0.0640, ry: s * Math.PI / 2 });
    b.add(screw(0.0018, 0.0007), 'metal', { x: s * 0.0167, y: 0.0025, z: 0.0330, ry: s * Math.PI / 2 });
    b.add(screw(0.0018, 0.0007), 'metal', { x: s * 0.0167, y: 0.0300, z: 0.0330, ry: s * Math.PI / 2 });
  }
  // ambidextrous safety selector, in the FIRE position. It leaves `safe` the
  // instant the weapon is raised, so it is never actually seen rotated — which
  // makes it static geometry and saves a draw call on a moving part nobody
  // would ever look at.
  for (const sgn of [1, -1]) {
    b.add(chamferBox(0.0050, 0.0075, 0.0230, 0.0008), 'metal',
      { x: sgn * 0.0170, y: 0.0002, z: 0.0300, rx: -1.15 });
    b.add(latheZ([[0, 0], [0.0058, 0], [0.0058, 0.0026], [0, 0.0026]], 10), 'metal',
      { x: sgn * 0.0170, y: 0.0055, z: 0.0300, ry: sgn * Math.PI / 2 });
  }

  markings(b, 'metal', [
    { x: 0.0198, y: 0.0230, z: 0.0300, w: 0.0008, h: 0.0050, d: 0.0280 },
    { x: -0.0198, y: 0.0230, z: 0.0300, w: 0.0008, h: 0.0050, d: 0.0280 },
    { x: -0.0198, y: 0.0480, z: -0.0700, w: 0.0008, h: 0.0060, d: 0.0180 },
  ]);

  /* --------------------------------------------------------------- grip/stock */
  pistolGrip(b, 'polymer', { x: 0, y: -0.0040, z: 0.0110, rake: -0.26, len: 0.086 });
  carbineStock(b, 'metal', 'polymer', { y: BORE_Y, z: 0.0540, len: 0.150 });
  // rear receiver sling loop
  b.add(ring(0.0068, 0.0016, 12, 5, TAU, 'x'), 'metal', { x: -0.0180, y: 0.0060, z: 0.0500 });

  /* ------------------------------------------------------------------- barrel */
  // The barrel group is BARE steel, not phosphate: brighter, glossier, fully
  // metallic. That is the third value in the two-tone read, and it is the part of
  // the weapon nearest the centre of the frame, so it is where the finish has to
  // be legible. See `makeMatSet` in models/index.js.
  b.add(barrelZ(0.0102, 0.0031, -0.0880, -0.4420, 18, 0.0014), 'steel', { y: BORE_Y });
  // barrel extension + a fluted section
  b.add(latheZ([
    [0.0128, -0.0880], [0.0128, -0.1180], [0.0110, -0.1240], [0.0110, -0.1300],
  ], 18), 'steel', { y: BORE_Y });
  for (let i = 0; i < 6; i++) {
    const a = (i / 6) * TAU;
    b.add(microBox(0.0030, 0.0014, 0.0700), 'steel', {
      x: Math.cos(a) * 0.0098, y: BORE_Y + Math.sin(a) * 0.0098, z: -0.3900, rz: a - Math.PI / 2,
    });
  }
  b.add(gasBlock(0.0102), 'steel', { y: BORE_Y, z: -0.3560 });
  b.add(muzzleBrake(0.0031, { len: 0.0520, r: 0.0106, ports: 3 }), 'steel', { y: BORE_Y, z: -0.4420 });

  /* ---------------------------------------------------------------- handguard */
  handguard(b, 'metal', -0.3400, -0.0940, 0.0238);
  // handguard top rail, continuing the receiver's sight plane
  b.add(chamferBox(0.0300, 0.0044, 0.2360, 0.0009), 'metal', { y: RECV_TOP - 0.0004, z: -0.2170 });
  b.add(picatinnyRail(0.2320, 13, 0.0208), 'metal', { y: RECV_TOP + 0.0044, z: -0.2170 });

  /* ------------------------------------------------------------------- sights */
  ironSightsRear(b, 'metal', { x: 0, y: RECV_TOP + 0.0092, z: 0.0430 });
  ironSightsFront(b, 'metal', { x: 0, y: RECV_TOP + 0.0092, z: -0.3120 });
  const axisY = redDotSight(b, 'metal', 'polymer', 'glass', { y: RECV_TOP + 0.0088, z: -0.0140, lensR: 0.0132 });

  /* ----------------------------------------------------------- static marks */
  b.mark('muzzle', 0, BORE_Y, MUZZLE_Z);
  b.mark('shellEject', 0.0240, 0.0405, -0.0260);
  b.mark('magWell', 0, -0.0250, -0.0370);
  b.mark('boreOrigin', 0, BORE_Y, -0.0880);
  b.mark('sightRear', 0, RECV_TOP + 0.0150, 0.0430);
  b.mark('sightFront', 0, RECV_TOP + 0.0150, -0.3120);

  const stats = b.build(group, matFor);
  const marks = b.marks;

  /* ------------------------------------------------------------ moving parts */
  const parts = {};

  // bolt carrier group — reciprocates inside the receiver on every shot
  parts.bolt = new THREE.Object3D();
  parts.bolt.name = 'bolt';
  {
    // The charging handle reciprocates WITH the carrier on this weapon, so it
    // is merged into the same mesh: one moving part, one draw call.
    const ch = chargingHandle(0.0520);
    ch.translate(0, 0.0163, 0.0880);
    const g = mergeAll([boltCarrier(0.0250, 0.0230, 0.0760), ch]);
    // A bolt carrier is bare, chrome-lined, oiled steel — never phosphate.
    const m = new THREE.Mesh(g, matFor('steel'));
    m.frustumCulled = false;
    m.castShadow = true;
    parts.bolt.add(m);
    parts.bolt.position.set(0, 0.0405, -0.0180);
    stats.triangles += g.attributes.position.count / 3;
    stats.drawCalls++;
  }
  parts.bolt.userData.travel = new THREE.Vector3(0, 0, 0.0560);


  // hinged dust cover
  parts.dust = new THREE.Object3D();
  parts.dust.name = 'dustCover';
  {
    const g = dustCover(0.0420, 0.0210);
    const m = new THREE.Mesh(g, matFor('metal'));
    m.frustumCulled = false;
    parts.dust.add(m);
    m.position.set(0, 0.0105, 0);
    parts.dust.position.set(0.0206, 0.0300, -0.0300);
    stats.triangles += g.attributes.position.count / 3;
    stats.drawCalls++;
  }

  // trigger
  parts.trigger = new THREE.Object3D();
  parts.trigger.name = 'trigger';
  {
    const g = triggerBlade();
    const m = new THREE.Mesh(g, matFor('metal'));
    m.frustumCulled = false;
    parts.trigger.add(m);
    parts.trigger.position.set(0, -0.0060, 0.0060);
    stats.triangles += g.attributes.position.count / 3;
    stats.drawCalls++;
  }
  parts.trigger.userData.pull = 0.30;   // radians about X

  // magazine — a real detachable object; the reload drops a physics copy of it
  parts.mag = new THREE.Object3D();
  parts.mag.name = 'magazine';
  {
    const mb = new PartBuilder('krg8_mag');
    boxMagazine(mb, 'polymer', 'metal', { w: 0.0262, d: 0.0520, h: 0.0980, curve: 0.16 });
    const s = mb.build(parts.mag, matFor);
    parts.mag.position.set(0, -0.0080, -0.0370);
    stats.triangles += s.triangles;
    stats.drawCalls += s.drawCalls;
  }

  group.add(parts.bolt, parts.dust, parts.trigger, parts.mag);

  /* -------------------------------------------------------------------- hands */
  // Firing hand: the ulnar edge runs DOWN the raked grip, the fingers point
  // across it to the left, and the back of the hand faces up and rearward. That
  // basis puts the wrist ~48 mm to the right of the bore, which is exactly why
  // a real viewmodel's right forearm enters from the lower-right corner.
  // The `elbow` vectors are the wrist->elbow directions in weapon space. Both
  // arms leave the wrist ~65 degrees off the finger axis, because that is what a
  // closed hand on a grip actually does — see the note at the top of hands.js.
  // Aimed so the firing forearm exits the bottom-right corner and the support
  // forearm drops out of the bottom of the frame, instead of either of them
  // presenting broadside across the middle of the composition.
  const gripRight = gripFromBasis(
    [0.0480, -0.0130, 0.0520],
    [0, -0.9660, 0.2570],
    [0, 0.2570, 0.9666],
    [-1, 0, 0],
    {
      curl: 2.30, thumbCurl: 1.05, thumbOut: 0.30, forearm: 0.200, scale: 0.95,
      elbow: [0.42, -0.48, 0.77],
    }
  );
  // Support hand: modern C-clamp on the handguard — thumb forward along the top
  // left, fingers over the top wrapping down the right side.
  const gripLeft = gripFromBasis(
    [-0.0520, 0.0440, -0.2320],
    [0, 0.1000, -0.9950],
    [-0.2360, 0.9516, 0.1942],
    [0.9000, 0.4200, 0.0500],
    {
      curl: 1.95, thumbCurl: 0.55, thumbOut: 0.15, forearm: 0.240, forearmR: 0.84,
      scale: 0.94, side: 'L', elbow: [0.16, -0.90, 0.40],
    }
  );
  const hands = buildHandRig(group, matFor('glove'), gripRight, gripLeft);
  stats.triangles += hands.triangles;
  stats.drawCalls += hands.drawCalls;

  return {
    group, parts, marks, hands, stats,
    optic: 'reddot',
    opticAxisY: axisY,
    reticle: { kind: 'dot', size: 0.0022, colour: 0xff2010, lensR: 0.0132 },
  };
}

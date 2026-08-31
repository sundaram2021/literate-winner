// ---------------------------------------------------------------------------
// src/weapons/models/optics.js — red-dot sight and telescopic sight bodies.
//
// The optic is where a viewmodel is won or lost, because it is the thing the
// player's eye is literally aimed at. Both units here are built as real
// mechanical objects: a housing with a machined recess, a canted glass element,
// a rubber eyecup, elevation and windage turrets with their caps and click
// detents, a battery compartment, and the rail clamp with its cross-bolt.
//
// The RETICLE ITSELF IS NOT MODELLED HERE. A collimated reticle is optically at
// infinity, which means its screen position depends only on the sight's forward
// AXIS, never on where the eye is. Parenting a dot to the housing would make it
// slide across the glass as the weapon moves — the classic wrong version.
// Viewmodel.js owns the dot as a camera-space object and drives it from the
// sight axis, so it is genuinely parallax-free. See `Viewmodel._updateOptic`.
// ---------------------------------------------------------------------------

import * as THREE from 'three';
import { chamferBox, microBox, latheZ, screw, pin, ventHole, ring } from './parts.js';

const TAU = Math.PI * 2;

/**
 * Compact tubeless red-dot: a shrouded housing, a single canted lens, a hood.
 * Sits on a rail at `o.y` above the bore, centred at `o.z`.
 *
 * Records marks:
 *   opticGlass   centre of the front lens face (the aim reference)
 *   opticRear    centre of the rear window (eye side)
 *   opticAxisZ   a point one metre down the sight axis, so the axis is derivable
 *
 * @returns {number} the height of the optical axis above the mount base
 */
export function redDotSight(b, metal, polymer, glassBucket, o) {
  const y = o.y || 0;
  const z = o.z || 0;
  const lensR = o.lensR === undefined ? 0.0132 : o.lensR;
  const axisY = y + 0.0212;          // optical centreline above the mount base
  const bodyL = 0.058;

  // ---- rail clamp: base, recoil lug, cross-bolt, thumb nut
  b.add(chamferBox(0.0268, 0.0072, 0.052, 0.0009), metal, { y: y + 0.0036, z });
  b.add(chamferBox(0.0232, 0.0042, 0.0050, 0.0006), metal, { y: y + 0.0004, z: z - 0.010 });
  b.add(chamferBox(0.0232, 0.0042, 0.0050, 0.0006), metal, { y: y + 0.0004, z: z + 0.010 });
  b.add(latheZ([[0, -0.0175], [0.0034, -0.0175], [0.0034, 0.0175], [0, 0.0175]], 12), metal,
    { y: y + 0.0040, z: z + 0.016, ry: Math.PI / 2 });
  b.add(latheZ([[0, 0], [0.0072, 0], [0.0072, 0.0042], [0.0058, 0.0050], [0, 0.0050]], 12), metal,
    { x: -0.0186, y: y + 0.0040, z: z + 0.016, ry: -Math.PI / 2 });
  b.addMirrored(() => screw(0.0018, 0.0007, 'hex'), metal, { x: 0.0090, y: y + 0.0076, z: z - 0.019, rx: -Math.PI / 2 });

  // ---- housing: a shrouded U with a machined side recess on each flank
  const wall = 0.0034;
  const hOut = 0.0430;
  // left and right walls
  for (const s of [-1, 1]) {
    b.add(chamferBox(wall, hOut, bodyL, 0.0008), metal, { x: s * (lensR + wall * 0.5), y: axisY - 0.0028, z });
    // lightening recess milled into the flank
    b.add(chamferBox(0.0016, 0.017, 0.030, 0.0006), metal, { x: s * (lensR + wall - 0.0006), y: axisY - 0.001, z: z - 0.002 });
    b.add(chamferBox(0.0016, 0.0055, 0.0180, 0.0004), metal, { x: s * (lensR + wall - 0.0006), y: axisY - 0.014, z: z + 0.004 });
  }
  // top bridge with a protective hood extending forward
  b.add(chamferBox(lensR * 2 + wall * 2, 0.0052, bodyL, 0.0010), metal, { y: axisY + 0.0172, z });
  b.add(chamferBox(lensR * 2 + wall * 2, 0.0048, 0.014, 0.0010), metal, { y: axisY + 0.0166, z: z - bodyL * 0.5 - 0.006, rx: 0.10 });
  // floor
  b.add(chamferBox(lensR * 2 + wall * 2, 0.0044, bodyL * 0.86, 0.0009), metal, { y: axisY - 0.0212, z });

  // ---- lens bezels, front and rear
  const frontZ = z - bodyL * 0.5 + 0.004;
  const rearZ = z + bodyL * 0.5 - 0.004;
  b.add(latheZ([
    [lensR, frontZ], [lensR + 0.0026, frontZ], [lensR + 0.0026, frontZ + 0.0055], [lensR, frontZ + 0.0055],
  ], 18), metal, { y: axisY });
  b.add(latheZ([
    [lensR * 0.94, rearZ - 0.0055], [lensR * 0.94 + 0.0026, rearZ - 0.0055],
    [lensR * 0.94 + 0.0026, rearZ], [lensR * 0.94, rearZ],
  ], 18), metal, { y: axisY });

  // ---- glass. Canted 6 degrees, which is what real reflex sights do so the
  // LED does not throw a ghost straight back at the shooter's eye.
  b.add(latheZ([[0, 0], [lensR - 0.0004, 0], [lensR - 0.0004, 0.0006], [0, 0.0006]], 18), glassBucket,
    { y: axisY, z: frontZ + 0.0026, rx: 0.105 });
  b.add(latheZ([[0, 0], [lensR * 0.92, 0], [lensR * 0.92, 0.0005], [0, 0.0005]], 20), glassBucket,
    { y: axisY, z: rearZ - 0.0028, rx: -0.05 });

  // ---- rubber eyecup on the rear bezel
  b.add(latheZ([
    [lensR * 0.96, rearZ], [lensR * 1.10, rearZ + 0.0018],
    [lensR * 1.12, rearZ + 0.0075], [lensR * 1.02, rearZ + 0.0092],
    [lensR * 0.94, rearZ + 0.0092],
  ], 18), polymer, { y: axisY });

  // ---- turrets: elevation on top, windage on the right, both capped
  const turret = (rx, ry, rz, tz, ty, tx) => {
    b.add(latheZ([
      [0, 0], [0.0082, 0], [0.0086, 0.0030], [0.0086, 0.0128],
      [0.0072, 0.0142], [0, 0.0142],
    ], 14), metal, { x: tx, y: ty, z: tz, rx, ry, rz });
    // click detent knurling
    for (let i = 0; i < 10; i++) {
      const a = (i / 10) * TAU;
      b.add(microBox(0.0016, 0.0016, 0.0060), metal, {
        x: tx + (rx ? Math.cos(a) * 0.0084 : 0) + (ry ? 0 : 0),
        y: ty + (rx ? 0.0060 : Math.cos(a) * 0.0084),
        z: tz + (rx ? Math.sin(a) * 0.0084 * 0 : Math.sin(a) * 0.0084),
        rx, ry, rz,
      });
    }
    b.add(screw(0.0022, 0.0009), metal, { x: tx, y: ty + (rx ? 0 : 0.0150), z: tz + (rx ? 0.0150 : 0), rx, ry, rz });
  };
  turret(-Math.PI / 2, 0, 0, z + 0.004, axisY + 0.0198, 0);
  b.add(latheZ([
    [0, 0], [0.0080, 0], [0.0084, 0.0030], [0.0084, 0.0120], [0.0070, 0.0134], [0, 0.0134],
  ], 14), metal, { x: lensR + wall + 0.0004, y: axisY - 0.002, z: z + 0.004, ry: Math.PI / 2 });
  for (let i = 0; i < 10; i++) {
    const a = (i / 10) * TAU;
    b.add(microBox(0.0060, 0.0016, 0.0016), metal, {
      x: lensR + wall + 0.0064,
      y: axisY - 0.002 + Math.cos(a) * 0.0082,
      z: z + 0.004 + Math.sin(a) * 0.0082,
    });
  }

  // ---- battery compartment on the left flank
  b.add(latheZ([
    [0, 0], [0.0098, 0], [0.0102, 0.0026], [0.0102, 0.0056], [0.0088, 0.0068], [0, 0.0068],
  ], 14), metal, { x: -(lensR + wall) - 0.0004, y: axisY - 0.004, z: z - 0.010, ry: -Math.PI / 2 });
  b.add(chamferBox(0.0026, 0.0032, 0.0130, 0.0004), metal, { x: -(lensR + wall) - 0.0060, y: axisY - 0.004, z: z - 0.010 });

  // ---- brightness rocker
  b.addMirrored(() => chamferBox(0.0030, 0.0060, 0.0075, 0.0008), metal, { x: lensR + wall + 0.0012, y: axisY - 0.0148, z: z - 0.012 });
  b.add(ventHole(0.0011, 0.0014, 6), metal, { x: lensR + wall + 0.0026, y: axisY - 0.0148, z: z - 0.0138, ry: Math.PI / 2 });

  b.mark('opticGlass', 0, axisY, frontZ + 0.0026);
  b.mark('opticRear', 0, axisY, rearZ - 0.0028);
  b.mark('opticAxis', 0, axisY, frontZ - 1.0);
  b.mark('opticLensR', lensR, 0, 0);
  return axisY;
}

/**
 * Telescopic sight: a 30 mm main tube with an objective bell, an ocular bell
 * with a dioptre ring, capped turrets, a magnification ring with a throw lever,
 * and two split rings clamped to the rail. This is the LRS-7's optic.
 */
export function telescopicSight(b, metal, polymer, glassBucket, o) {
  const y = o.y || 0;
  const z = o.z || 0;
  const axisY = y + 0.0345;
  const rTube = 0.0152;
  const rObj = 0.0246;
  const rOcu = 0.0208;
  const front = z - 0.132;
  const rear = z + 0.104;

  // main tube with an integral saddle
  b.add(latheZ([
    [0, front + 0.052], [rTube, front + 0.050], [rTube, rear - 0.048], [0, rear - 0.046],
  ], 18), metal, { y: axisY });
  b.add(chamferBox(0.0290, 0.0250, 0.052, 0.0016), metal, { y: axisY - 0.0025, z: z + 0.002 });

  // objective bell + sunshade + lens
  b.add(latheZ([
    [rTube, front + 0.056], [rObj - 0.0018, front + 0.030], [rObj, front + 0.022],
    [rObj, front + 0.006], [rObj + 0.0016, front + 0.004], [rObj + 0.0016, front],
    [rObj - 0.0010, front - 0.0006], [rTube * 0.62, front - 0.0006],
  ], 18), metal, { y: axisY });
  b.add(latheZ([[0, 0], [rObj - 0.0024, 0], [rObj - 0.0024, 0.0008], [0, 0.0008]], 20), glassBucket,
    { y: axisY, z: front + 0.0026 });
  // knurled objective focus ring
  for (let i = 0; i < 12; i++) {
    const a = (i / 12) * TAU;
    b.add(microBox(0.0018, 0.0018, 0.0110), metal, {
      x: Math.cos(a) * (rObj + 0.0006), y: axisY + Math.sin(a) * (rObj + 0.0006), z: front + 0.014, rz: a,
    });
  }

  // ocular bell + dioptre + rubber eyeguard + lens
  b.add(latheZ([
    [rTube, rear - 0.052], [rOcu - 0.0016, rear - 0.030], [rOcu, rear - 0.024],
    [rOcu, rear - 0.004], [rOcu + 0.0014, rear - 0.002], [rOcu + 0.0014, rear],
    [rOcu - 0.0012, rear + 0.0006], [rTube * 0.58, rear + 0.0006],
  ], 18), metal, { y: axisY });
  b.add(latheZ([[0, 0], [rOcu - 0.0020, 0], [rOcu - 0.0020, 0.0008], [0, 0.0008]], 18), glassBucket,
    { y: axisY, z: rear - 0.0034 });
  b.add(latheZ([
    [rOcu * 0.96, rear + 0.0004], [rOcu * 1.14, rear + 0.0026],
    [rOcu * 1.16, rear + 0.0128], [rOcu * 1.02, rear + 0.0150], [rOcu * 0.90, rear + 0.0150],
  ], 20), polymer, { y: axisY });
  // magnification ring with a throw lever
  b.add(latheZ([[rTube, rear - 0.058], [rTube + 0.0032, rear - 0.058], [rTube + 0.0032, rear - 0.040], [rTube, rear - 0.040]], 20),
    metal, { y: axisY });
  b.add(chamferBox(0.0060, 0.0230, 0.0090, 0.0012), polymer, { x: 0.0068, y: axisY + 0.0250, z: rear - 0.049, rz: -0.38 });
  for (let i = 0; i < 10; i++) {
    const a = (i / 10) * TAU;
    b.add(microBox(0.0016, 0.0016, 0.0150), metal, {
      x: Math.cos(a) * (rTube + 0.0034), y: axisY + Math.sin(a) * (rTube + 0.0034), z: rear - 0.049, rz: a,
    });
  }

  // capped turrets
  const cap = (rx, ry, ox, oy, oz) => {
    b.add(latheZ([
      [0, 0], [0.0104, 0], [0.0108, 0.0032], [0.0108, 0.0160], [0.0094, 0.0176], [0, 0.0176],
    ], 16), metal, { x: ox, y: oy, z: oz, rx, ry });
    for (let i = 0; i < 12; i++) {
      const a = (i / 12) * TAU;
      const dx = rx ? Math.cos(a) * 0.0106 : 0;
      const dy = rx ? 0.0100 : Math.cos(a) * 0.0106;
      const dz = rx ? Math.sin(a) * 0 : Math.sin(a) * 0.0106;
      b.add(microBox(rx ? 0.0018 : 0.0090, rx ? 0.0090 : 0.0018, 0.0018), metal,
        { x: ox + dx, y: oy + dy, z: oz + dz, rx, ry });
    }
    b.add(latheZ([[0, 0.0178], [0.0086, 0.0178], [0.0082, 0.0198], [0, 0.0198]], 14), metal, { x: ox, y: oy, z: oz, rx, ry });
    b.add(screw(0.0020, 0.0008), metal, { x: ox + (rx ? 0 : 0.0206), y: oy + (rx ? 0.0206 : 0), z: oz, rx, ry });
  };
  cap(-Math.PI / 2, 0, 0, axisY + rTube - 0.0004, z + 0.002);
  cap(0, Math.PI / 2, rTube - 0.0004, axisY, z + 0.002);
  // parallax / side-focus knob on the left
  b.add(latheZ([
    [0, 0], [0.0112, 0], [0.0116, 0.0030], [0.0116, 0.0092], [0.0100, 0.0106], [0, 0.0106],
  ], 16), metal, { x: -(rTube - 0.0004), y: axisY, z: z + 0.002, ry: -Math.PI / 2 });

  // two split scope rings clamped to the rail
  for (const rz of [-0.062, 0.052]) {
    b.add(ring(rTube + 0.0044, 0.0048, 14, 5, TAU, 'z'), metal, { y: axisY, z: z + rz });
    b.add(chamferBox(0.0290, 0.0140, 0.0180, 0.0012), metal, { y: axisY - rTube - 0.0110, z: z + rz });
    b.add(chamferBox(0.0250, 0.0064, 0.0170, 0.0009), metal, { y: y + 0.0034, z: z + rz });
    b.addMirrored(() => screw(0.0021, 0.0009, 'hex'), metal, { x: 0.0104, y: axisY + 0.0030, z: z + rz, ry: Math.PI / 2 });
    b.addMirrored(() => screw(0.0021, 0.0009, 'hex'), metal, { x: 0.0104, y: axisY - 0.0030, z: z + rz, ry: Math.PI / 2 });
    b.add(latheZ([[0, -0.0136], [0.0036, -0.0136], [0.0036, 0.0136], [0, 0.0136]], 12), metal,
      { y: y + 0.0036, z: z + rz, ry: Math.PI / 2 });
    b.add(pin(0.0060, 0.0044, 12), metal, { x: -0.0148, y: y + 0.0036, z: z + rz, ry: Math.PI / 2 });
  }
  // bubble level on the rear ring
  b.add(latheZ([[0, 0], [0.0030, 0], [0.0030, 0.0090], [0, 0.0090]], 10), glassBucket,
    { y: axisY + rTube + 0.0102, z: z + 0.052, rx: -Math.PI / 2, ry: Math.PI / 2 });

  b.mark('opticGlass', 0, axisY, rear - 0.0034);
  b.mark('opticRear', 0, axisY, rear + 0.0150);
  b.mark('opticAxis', 0, axisY, front - 1.0);
  b.mark('opticLensR', rOcu - 0.0020, 0, 0);
  return axisY;
}

/** Reticle material for the collimated red dot. Additive, so bloom picks it up. */
export function makeDotMaterial(colour = 0xff2a18) {
  const m = new THREE.MeshBasicMaterial({
    color: new THREE.Color(colour),
    transparent: true,
    opacity: 1,
    blending: THREE.AdditiveBlending,
    depthTest: false,
    depthWrite: false,
    toneMapped: true,
    side: THREE.DoubleSide,
    fog: false,
  });
  m.name = 'reticle_dot';
  return m;
}

/**
 * Optic glass. A real anti-reflective coating leaves a faint cool tint and a
 * strong grazing-angle sheen; that is what `iridescence` plus a low-roughness
 * clearcoat buys us here. Non-transmissive on purpose — full transmission on a
 * viewmodel element that sits in its own scene renders as a black disc, because
 * there is nothing behind it in that scene to refract.
 */
export function makeOpticGlassMaterial(tint = 0x2a3c4a) {
  const m = new THREE.MeshPhysicalMaterial({
    name: 'optic_glass',
    color: new THREE.Color(tint).convertSRGBToLinear(),
    metalness: 0.0,
    roughness: 0.055,
    transparent: true,
    opacity: 0.30,
    depthWrite: false,
    side: THREE.DoubleSide,
    envMapIntensity: 2.4,
    clearcoat: 1.0,
    clearcoatRoughness: 0.03,
    iridescence: 0.85,
    iridescenceIOR: 1.42,
    iridescenceThicknessRange: [180, 520],
    specularIntensity: 1.0,
  });
  return m;
}

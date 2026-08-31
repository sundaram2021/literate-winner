// ---------------------------------------------------------------------------
// src/weapons/models/hands.js — procedural gloved hands and forearms.
//
// A floating gun is the single loudest "web demo" tell in first-person. Even
// crude hands anchor the weapon to a body; good ones sell the whole frame. So
// these are properly articulated at build time: a tapered forearm, a glove cuff
// with a strap and buckle, a palm block, four fingers of three phalanges each
// with knuckle balls and dorsal armour pads, and a two-phalanx thumb.
//
// CANONICAL HAND SPACE (right hand; the left is mirrored across X)
//     origin = wrist joint
//     +Z     = toward the fingertips
//     +Y     = back of the hand (dorsal)
//     +X     = thumb side (radial)
//     forearm runs back along -Z
//
// Fingers curl by rotating about local X toward -Y (the palm). The `curl`
// parameter is the total wrap in radians distributed across the three joints
// with a 0.45/0.33/0.22 weighting, which is roughly how a real hand closes.
//
// THE FOREARM IS NOT COLLINEAR WITH THE FINGERS.
//
// The original version ran the forearm straight back along -Z, i.e. exactly
// opposite the fingertips. That is only true with a neutral wrist and an open
// hand. Close the hand round a pistol grip or a handguard and the forearm leaves
// the wrist 60-80 degrees off the finger axis — the fingers point ACROSS the
// grip while the forearm points BACK at the elbow. Assuming collinearity is what
// put a 91 mm-diameter, 225 mm-long tube broadside across the middle of the
// frame (the "drainpipe"), because the support hand's fingers point to the
// shooter's right, so the forearm was thrown to the shooter's left.
//
// `forearmDir` (hand space) or `elbow` (weapon space, resolved by
// `gripFromBasis`) therefore aims the forearm independently of the grip. It is
// the direction from the WRIST TOWARD THE ELBOW.
//
// The geometry is BAKED in its posed state — there is no skinning here, and
// there does not need to be: a first-person hand never changes grip mid-shot.
// The reload animation moves the whole hand as a rigid body, which is exactly
// what a real reload looks like at 60 fps anyway.
// ---------------------------------------------------------------------------

import * as THREE from 'three';
import { chamferBox, microBox, latheZ, mergeAll, screw } from './parts.js';

const _m = new THREE.Matrix4();
const _qq = new THREE.Quaternion();
const _ee = new THREE.Euler();
const _vv = new THREE.Vector3();
const _one = new THREE.Vector3(1, 1, 1);
const _ZBACK = new THREE.Vector3(0, 0, -1);

function xform(geo, m) { geo.applyMatrix4(m); return geo; }

function compose(x, y, z, rx, ry, rz) {
  _vv.set(x, y, z);
  _ee.set(rx || 0, ry || 0, rz || 0, 'XYZ');
  _qq.setFromEuler(_ee);
  return _m.compose(_vv, _qq, _one).clone();
}

/** Low-poly knuckle ball. 6x4 segments is 36 triangles and plenty at 20 cm. */
function ball(r, seg = 6, rings = 4) {
  return new THREE.SphereGeometry(r, seg, rings).toNonIndexed();
}

/** A tapering finger bone along +Z with rounded ends. */
function phalanx(len, r0, r1, seg = 7) {
  return latheZ([
    [0, 0],
    [r0 * 0.78, 0],
    [r0, len * 0.16],
    [r1, len * 0.86],
    [r1 * 0.74, len],
    [0, len],
  ], seg);
}

/**
 * One finger: three phalanges chained with progressive curl, knuckle balls at
 * every joint, and a dorsal armour pad over the proximal joint.
 *
 * @param {number[]} lens  three phalanx lengths
 * @param {number} r       proximal radius
 * @param {number} curl    total wrap in radians
 * @param {number} splay   sideways fan (rotation about Y)
 */
function finger(lens, r, curl, splay) {
  const geos = [];
  // Curl is distributed across the joints roughly the way a real hand closes:
  // the proximal joint does most of the work. The weights are normalised to the
  // number of bones supplied, so a two-bone thumb closes by the same total
  // angle as a three-bone finger — passing a two-element `lens` to a hardcoded
  // three-iteration loop is exactly the bug that produced NaN geometry here.
  const n = lens.length;
  const raw = [0.45, 0.33, 0.22];
  let sum = 0;
  for (let i = 0; i < n; i++) sum += raw[i] || 0.2;
  let m = compose(0, 0, 0, 0, splay, 0);
  let rr = r;
  for (let i = 0; i < n; i++) {
    const w = (raw[i] || 0.2) / sum;
    // The joint rotation happens BEFORE the bone, so the bone swings about it.
    m = m.clone().multiply(compose(0, 0, 0, -curl * w, 0, 0));
    geos.push(xform(ball(rr * 1.06), m.clone()));
    const r1 = rr * (i === n - 1 ? 0.80 : 0.90);
    geos.push(xform(phalanx(lens[i], rr, r1, 7), m.clone()));
    if (i === 0) {
      // knuckle armour pad, angled to the bone
      const pad = microBox(rr * 1.9, rr * 0.5, lens[i] * 0.62);
      geos.push(xform(pad, m.clone().multiply(compose(0, rr * 0.95, lens[i] * 0.42, 0, 0, 0))));
    } else if (i === 1) {
      const pad = microBox(rr * 1.6, rr * 0.34, lens[i] * 0.5);
      geos.push(xform(pad, m.clone().multiply(compose(0, rr * 0.86, lens[i] * 0.45, 0, 0, 0))));
    }
    // advance to the next joint
    m = m.clone().multiply(compose(0, 0, lens[i], 0, 0, 0));
    rr = r1;
  }
  // fingertip cap
  geos.push(xform(ball(rr * 0.86, 5, 3), m.clone()));
  return mergeAll(geos);
}

/**
 * Build one gloved hand + forearm as a single merged geometry.
 *
 * @param {object} o
 *   side        'R' | 'L'
 *   curl        finger wrap, radians (2.0 = closed fist round a grip)
 *   thumbCurl   thumb wrap
 *   thumbOut    thumb abduction (0 = alongside the fingers, 0.9 = wrapped low)
 *   forearm     forearm length in metres (0 to omit)
 *   forearmDir  [x,y,z] wrist->elbow direction in HAND space. Default [0,0,-1]
 *               (collinear with the arm, i.e. the old behaviour).
 *   forearmR    radial scale on the forearm/cuff profile (default 1)
 *   scale       overall scale (0.94 reads better in first person than 1.0)
 *   splayGain   how much the fingers fan
 */
export function buildHand(o) {
  const opt = o || {};
  // The canonical hand is a RIGHT hand: thumb on -X, fingers +Z, palm -Y.
  // Verified by inspection: palm down, fingers pointing away, and the thumb
  // falls on the anatomical left — which is what a real right hand does. The
  // left hand is the same geometry mirrored across X at the end.
  const isLeft = opt.side === 'L';
  const side = -1;
  const curl = opt.curl === undefined ? 1.95 : opt.curl;
  const thumbCurl = opt.thumbCurl === undefined ? 1.1 : opt.thumbCurl;
  const thumbOut = opt.thumbOut === undefined ? 0.85 : opt.thumbOut;
  const forearm = opt.forearm === undefined ? 0.20 : opt.forearm;
  const splayGain = opt.splayGain === undefined ? 1 : opt.splayGain;

  const geos = [];

  // ---------------------------------------------------------------- forearm
  if (forearm > 0.01) {
    // Built along -Z first, then swung onto `forearmDir` about the wrist. The
    // cuff swings with it: a glove gauntlet is part of the sleeve, not part of
    // the hand.
    const fa = [];
    const fr = opt.forearmR === undefined ? 1 : opt.forearmR;
    // Tapered, and squashed in X afterwards so the cross-section is elliptical
    // like a real forearm rather than a broom handle.
    const arm = latheZ([
      [0, -forearm],
      [0.0425 * fr, -forearm],
      [0.0418 * fr, -forearm * 0.62],
      [0.0362 * fr, -forearm * 0.30],
      [0.0318 * fr, -0.030],
      [0.0300 * fr, -0.012],
      [0, -0.012],
    ], 16);
    arm.scale(0.86, 1.0, 1.0);
    fa.push(arm);
    // sleeve seam + elbow-side hem
    const hem = latheZ([[0.0300 * fr, -forearm - 0.001], [0.0438 * fr, -forearm - 0.001],
      [0.0438 * fr, -forearm + 0.010], [0.0300 * fr, -forearm + 0.010]], 16);
    hem.scale(0.86, 1.0, 1.0);
    fa.push(hem);

    // glove cuff — a raised gauntlet with a hook-and-loop strap and buckle
    const cuff = latheZ([
      [0.0300 * fr, -0.058], [0.0356 * fr, -0.056], [0.0372 * fr, -0.040],
      [0.0360 * fr, -0.020], [0.0338 * fr, -0.010], [0.0300 * fr, -0.008],
    ], 16);
    cuff.scale(0.88, 1.0, 1.0);
    fa.push(cuff);
    const strap = chamferBox(0.070 * fr, 0.012, 0.014, 0.0016);
    strap.translate(0, 0.0, -0.036);
    fa.push(strap);
    const buckle = chamferBox(0.016, 0.0075, 0.020, 0.0012);
    buckle.translate(side * 0.030 * fr, 0.0055, -0.036);
    fa.push(buckle);
    const st = screw(0.0018, 0.0006);
    st.rotateX(-Math.PI / 2);
    st.translate(side * 0.030 * fr, 0.0122, -0.036);
    fa.push(st);

    // Swing the whole sleeve onto the requested elbow direction. `mirrorX` runs
    // at the end of this function and negates every x, so a left hand has to be
    // aimed at the pre-mirror direction for the FINAL direction to come out
    // right — otherwise the left forearm mirrors into the frame instead of out
    // of it.
    const dir = opt.forearmDir;
    if (dir) {
      _vv.set(isLeft ? -dir[0] : dir[0], dir[1], dir[2]);
      if (_vv.lengthSq() > 1e-9) {
        _vv.normalize();
        _qq.setFromUnitVectors(_ZBACK, _vv);
        _m.makeRotationFromQuaternion(_qq);
        for (const g of fa) g.applyMatrix4(_m);
      }
    }
    for (const g of fa) geos.push(g);
  }

  // ------------------------------------------------------------------- wrist
  const wrist = latheZ([
    [0, -0.014], [0.0292, -0.014], [0.0300, 0.004], [0.0288, 0.014], [0, 0.014],
  ], 14);
  wrist.scale(0.92, 1.0, 1.0);
  geos.push(wrist);

  // -------------------------------------------------------------------- palm
  // Two blocks: the metacarpal mass and the thenar (thumb) pad, plus a padded
  // palm patch on the gripping face.
  const palmW = 0.076, palmT = 0.0318, palmL = 0.072;
  const palm = chamferBox(palmW, palmT, palmL, 0.0068);
  palm.translate(0, 0, 0.014 + palmL * 0.5);
  geos.push(palm);
  const thenar = chamferBox(0.030, 0.030, 0.044, 0.0068);
  thenar.translate(side * 0.026, -0.0035, 0.026);
  geos.push(thenar);
  const heel = chamferBox(0.066, 0.026, 0.022, 0.0058);
  heel.translate(0, -0.0016, 0.020);
  geos.push(heel);
  // palm-side grip pad (a real reinforced patch on any tactical glove)
  const pad = chamferBox(0.062, 0.0035, 0.050, 0.0012);
  pad.translate(0, -palmT * 0.5 - 0.0008, 0.026 + palmL * 0.20);
  geos.push(pad);
  // dorsal panel with two stitch seams
  const dorsal = chamferBox(0.060, 0.0032, 0.056, 0.0010);
  dorsal.translate(0, palmT * 0.5 + 0.0006, 0.020 + palmL * 0.28);
  geos.push(dorsal);
  for (let i = 0; i < 2; i++) {
    const seam = microBox(0.0010, 0.0016, 0.052);
    seam.translate(side * (-0.014 + i * 0.028), palmT * 0.5 + 0.0018, 0.022 + palmL * 0.28);
    geos.push(seam);
  }
  // knuckle bridge armour
  const bridge = chamferBox(0.058, 0.0075, 0.016, 0.0022);
  bridge.translate(0, palmT * 0.42, 0.014 + palmL * 0.92);
  geos.push(bridge);

  // ----------------------------------------------------------------- fingers
  // Index → little, each shorter and thinner, fanned and progressively curled
  // (the little finger closes hardest on a grip).
  const knuckleZ = 0.014 + palmL;
  const fingerSpec = [
    { x: 0.0255, r: 0.0092, lens: [0.0400, 0.0250, 0.0190], curlK: 0.96, splay: -0.05 },
    { x: 0.0085, r: 0.0094, lens: [0.0430, 0.0272, 0.0195], curlK: 1.00, splay: -0.01 },
    { x: -0.0085, r: 0.0088, lens: [0.0400, 0.0258, 0.0186], curlK: 1.04, splay: 0.04 },
    { x: -0.0245, r: 0.0078, lens: [0.0330, 0.0206, 0.0166], curlK: 1.10, splay: 0.10 },
  ];
  for (let i = 0; i < 4; i++) {
    const f = fingerSpec[i];
    const g = finger(f.lens, f.r, curl * f.curlK, f.splay * splayGain);
    // a touch of downward droop at the metacarpal so the row is not a straight line
    xform(g, compose(side * f.x, -0.0025 - i * 0.0012, knuckleZ - i * 0.0022, -0.06, 0, 0));
    geos.push(g);
  }

  // ------------------------------------------------------------------- thumb
  {
    const g = finger([0.0330, 0.0250], 0.0104, thumbCurl, 0);
    // The thumb is planted on the thenar eminence, rotated out and forward.
    xform(g, compose(side * 0.0298, -0.0075, 0.0295,
      -0.30, side * (0.55 + thumbOut * 0.55), side * -0.55));
    geos.push(g);
    const web = chamferBox(0.018, 0.020, 0.024, 0.0055);
    web.applyMatrix4(compose(side * 0.0292, -0.0035, 0.0355, 0, 0, side * -0.35));
    geos.push(web);
  }

  const merged = mergeAll(geos);
  const s = opt.scale === undefined ? 0.95 : opt.scale;
  if (s !== 1) merged.scale(s, s, s);
  // Mirror for the left hand. A plain scale(-1,1,1) inverts winding, so the
  // triangles are re-wound and the normals flipped rather than shipping a hand
  // that renders inside-out.
  if (isLeft) mirrorX(merged);
  return merged;
}

/**
 * Build a grip descriptor from an explicit orthonormal basis in WEAPON LOCAL
 * SPACE. Far more reliable than guessing Euler triples: you state where the
 * fingers point, where the back of the hand faces, and where the ulnar edge
 * runs, and the rotation falls out.
 *
 * @param {number[]} pos   wrist position in weapon space
 * @param {number[]} xAxis hand +X — the ulnar (little-finger) edge
 * @param {number[]} yAxis hand +Y — the dorsal (back-of-hand) normal
 * @param {number[]} zAxis hand +Z — the direction the fingers point
 * @param {object} extra   { curl, thumbCurl, thumbOut, forearm, forearmR, scale,
 *                           splayGain, elbow:[x,y,z] }
 *
 * `elbow` is the wrist->elbow direction in WEAPON space — which is how you
 * actually art-direct a viewmodel ("the support elbow drops out of the bottom of
 * the frame"). It is rotated into hand space here, because the hand geometry is
 * built in hand space and knows nothing about the weapon.
 */
export function gripFromBasis(pos, xAxis, yAxis, zAxis, extra) {
  const X = new THREE.Vector3().fromArray(xAxis).normalize();
  const Z = new THREE.Vector3().fromArray(zAxis);
  // Gram-Schmidt: X is authoritative, Z is projected off it, Y is the cross.
  Z.addScaledVector(X, -X.dot(Z)).normalize();
  const Y = new THREE.Vector3().crossVectors(Z, X).normalize();
  void yAxis; // supplied for readability at the call site; recomputed for rigour
  const m = new THREE.Matrix4().makeBasis(X, Y, Z);
  const q = new THREE.Quaternion().setFromRotationMatrix(m);
  const g = Object.assign({}, extra || {});
  g.x = pos[0]; g.y = pos[1]; g.z = pos[2];
  g.q = q;
  if (g.elbow) {
    // hand-space dir = basis^T * weapon-space dir  (the basis is orthonormal, so
    // the transpose is the inverse and no matrix invert is needed)
    const e = new THREE.Vector3().fromArray(g.elbow);
    if (e.lengthSq() > 1e-9) {
      e.normalize();
      g.forearmDir = [X.dot(e), Y.dot(e), Z.dot(e)];
    }
  }
  return g;
}

/** In-place mirror across X with correct winding and normals. */
function mirrorX(geo) {
  const p = geo.attributes.position.array;
  const n = geo.attributes.normal.array;
  for (let i = 0; i < p.length; i += 3) { p[i] = -p[i]; n[i] = -n[i]; }
  // swap vertices 1 and 2 of every triangle to restore CCW winding
  const uv = geo.attributes.uv ? geo.attributes.uv.array : null;
  for (let t = 0; t < p.length; t += 9) {
    for (let k = 0; k < 3; k++) {
      let tmp = p[t + 3 + k]; p[t + 3 + k] = p[t + 6 + k]; p[t + 6 + k] = tmp;
      tmp = n[t + 3 + k]; n[t + 3 + k] = n[t + 6 + k]; n[t + 6 + k] = tmp;
    }
    if (uv) {
      const u = (t / 9) * 6;
      for (let k = 0; k < 2; k++) {
        const tmp = uv[u + 2 + k]; uv[u + 2 + k] = uv[u + 4 + k]; uv[u + 4 + k] = tmp;
      }
    }
  }
  geo.attributes.position.needsUpdate = true;
  geo.attributes.normal.needsUpdate = true;
  if (geo.attributes.uv) geo.attributes.uv.needsUpdate = true;
  return geo;
}

/**
 * Build both hands for a weapon and parent them under `root`.
 *
 * A "grip" descriptor says where the wrist sits and how the hand is oriented in
 * WEAPON LOCAL SPACE, plus the finger wrap. That keeps the hand posing next to
 * the weapon that defines it, and lets the animation layer move the returned
 * Object3Ds freely (the reload swings the left hand right off the screen).
 *
 * @returns {{ left:THREE.Object3D, right:THREE.Object3D, triangles:number, drawCalls:number }}
 */
export function buildHandRig(root, material, gripRight, gripLeft) {
  let tris = 0, calls = 0;
  const make = (grip, side) => {
    const node = new THREE.Object3D();
    node.name = 'hand_' + side;
    if (!grip) { node.visible = false; return node; }
    const geo = buildHand({
      side,
      curl: grip.curl,
      thumbCurl: grip.thumbCurl,
      thumbOut: grip.thumbOut,
      forearm: grip.forearm,
      forearmDir: grip.forearmDir,
      forearmR: grip.forearmR,
      scale: grip.scale,
      splayGain: grip.splayGain,
    });
    const mesh = new THREE.Mesh(geo, material);
    mesh.name = 'handMesh_' + side;
    mesh.frustumCulled = false;
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    node.add(mesh);
    node.position.set(grip.x || 0, grip.y || 0, grip.z || 0);
    if (grip.q) node.quaternion.copy(grip.q);
    else node.rotation.set(grip.rx || 0, grip.ry || 0, grip.rz || 0);
    node.userData.restPos = node.position.clone();
    node.userData.restQuat = node.quaternion.clone();
    tris += geo.attributes.position.count / 3;
    calls++;
    root.add(node);
    return node;
  };
  const right = make(gripRight, 'R');
  const left = make(gripLeft, 'L');
  return { left, right, triangles: tris, drawCalls: calls };
}

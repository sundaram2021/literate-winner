// ---------------------------------------------------------------------------
// src/ai/Skeleton.js — the soldier bone rig.
//
// A real THREE.Bone hierarchy (20 bones) driven by a per-bone Euler accumulator.
// The rig is bound to a SkinnedMesh, so a whole soldier — body, kit, helmet and
// weapon — is ONE draw call per material group regardless of how many rigid
// chunks it is modelled from.
//
// CONVENTIONS (get these wrong and every layer downstream fights you)
//   * Model space: +X = the soldier's LEFT is -X / RIGHT is +X, +Y = up,
//     and the soldier FACES -Z. That matches Player's yaw convention
//     (forward = (-sin yaw, 0, -cos yaw)), so `group.rotation.y = actor.yaw`
//     points the model where the actor is looking with no fudge factor.
//   * Every bone's REST rotation is identity. A bone's local axes are therefore
//     always the model axes, which makes the animation layers readable:
//       rx > 0  swings a limb FORWARD  (foot travels toward -Z)
//       ry > 0  yaws LEFT
//       rz > 0  rolls / abducts toward -X
//   * Limbs hang straight DOWN in the bind pose (an A-pose, not a T-pose):
//     bone origin sits at the proximal joint and the geometry extends along -Y.
//     Straight-down arms make the shoulder skin weights behave when the aim
//     layer raises them.
//   * The pose is accumulated into flat Float32Arrays and composed once. Nothing
//     in this file allocates after construction.
// ---------------------------------------------------------------------------

import * as THREE from 'three';

// name, parentIndex, offsetX, offsetY, offsetZ  (offset is local to the parent)
export const BONE_DEFS = [
  /*  0 */ ['root', -1, 0, 0, 0],
  /*  1 */ ['pelvis', 0, 0, 0.980, 0],
  /*  2 */ ['spine1', 1, 0, 0.130, -0.005],
  /*  3 */ ['spine2', 2, 0, 0.160, 0.005],
  /*  4 */ ['neck', 3, 0, 0.190, -0.012],
  /*  5 */ ['head', 4, 0, 0.085, 0.004],
  /*  6 */ ['clavL', 3, -0.056, 0.146, 0],
  /*  7 */ ['upperArmL', 6, -0.146, -0.014, 0],
  /*  8 */ ['lowerArmL', 7, 0, -0.290, 0],
  /*  9 */ ['handL', 8, 0, -0.264, 0],
  /* 10 */ ['clavR', 3, 0.056, 0.146, 0],
  /* 11 */ ['upperArmR', 10, 0.146, -0.014, 0],
  /* 12 */ ['lowerArmR', 11, 0, -0.290, 0],
  /* 13 */ ['handR', 12, 0, -0.264, 0],
  /* 14 */ ['thighL', 1, -0.096, -0.055, 0],
  /* 15 */ ['shinL', 14, 0, -0.440, 0],
  /* 16 */ ['footL', 15, 0, -0.440, 0],
  /* 17 */ ['thighR', 1, 0.096, -0.055, 0],
  /* 18 */ ['shinR', 17, 0, -0.440, 0],
  /* 19 */ ['footR', 18, 0, -0.440, 0],
  // The weapon rides its own bone hanging off the upper spine rather than off a
  // hand. That inverts the usual dependency in exactly the way an FPS wants it:
  // the AIM LAYER points the weapon, and both hands are IK'd onto its grips, so
  // the hold can never drift and a reload / throw is just an IK target move.
  /* 20 */ ['weapon', 3, 0.045, -0.035, -0.305],
];

export const B = {
  root: 0, pelvis: 1, spine1: 2, spine2: 3, neck: 4, head: 5,
  clavL: 6, upperArmL: 7, lowerArmL: 8, handL: 9,
  clavR: 10, upperArmR: 11, lowerArmR: 12, handR: 13,
  thighL: 14, shinL: 15, footL: 16,
  thighR: 17, shinR: 18, footR: 19,
  weapon: 20,
};

/** Weapon-local attachment points (metres). The weapon is authored along -Z. */
export const GRIP_R = [0.0, -0.012, 0.055];     // pistol grip / firing hand
export const GRIP_L = [-0.005, -0.030, -0.145]; // handguard / support hand
export const MUZZLE = [0.0, 0.012, -0.520];
export const MAGWELL = [0.0, -0.135, -0.030];
export const EJECT = [0.055, 0.020, -0.050];

export const BONE_COUNT = BONE_DEFS.length;

/** Rest-pose world-space Y of a bone, for a rig of `scale` 1 with `bulk` 1. */
export const REST_WORLD = (() => {
  const out = new Float32Array(BONE_COUNT * 3);
  for (let i = 0; i < BONE_COUNT; i++) {
    const d = BONE_DEFS[i];
    const p = d[1];
    const bx = p < 0 ? 0 : out[p * 3];
    const by = p < 0 ? 0 : out[p * 3 + 1];
    const bz = p < 0 ? 0 : out[p * 3 + 2];
    out[i * 3] = bx + d[2];
    out[i * 3 + 1] = by + d[3];
    out[i * 3 + 2] = bz + d[4];
  }
  return out;
})();

/** Convenience: world rest position of a named bone into `out`. */
export function restWorld(name, out) {
  const i = B[name];
  return out.set(REST_WORLD[i * 3], REST_WORLD[i * 3 + 1], REST_WORLD[i * 3 + 2]);
}

// module scratch — never allocated per frame
const _q = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _e = new THREE.Euler(0, 0, 0, 'YXZ');
const _v = new THREE.Vector3();
const _m = new THREE.Matrix4();

/**
 * One soldier's rig. Owns the bones, the pose accumulators and the THREE.Skeleton.
 *
 * Usage per frame:
 *   rig.clearPose();
 *   ...layers write rig.rx/ry/rz/  and rig.rootOffset...
 *   rig.compose();
 */
export class Rig {
  constructor(scale = 1) {
    this.scale = scale;
    this.bones = new Array(BONE_COUNT);
    this.byName = Object.create(null);

    // rest local offsets, scaled — kept so the pose can add translation on top
    this.restX = new Float32Array(BONE_COUNT);
    this.restY = new Float32Array(BONE_COUNT);
    this.restZ = new Float32Array(BONE_COUNT);

    // Euler accumulators (radians), YXZ
    this.rx = new Float32Array(BONE_COUNT);
    this.ry = new Float32Array(BONE_COUNT);
    this.rz = new Float32Array(BONE_COUNT);
    // per-bone local translation offsets (used for pelvis bob and a small
    // amount of shoulder shrug; everything else stays rotation-only)
    this.tx = new Float32Array(BONE_COUNT);
    this.ty = new Float32Array(BONE_COUNT);
    this.tz = new Float32Array(BONE_COUNT);

    // when true, `compose` writes an absolute world quaternion for that bone
    // instead of the Euler accumulator (used by the ragdoll pose driver)
    this.absMask = new Uint8Array(BONE_COUNT);
    this.absQ = new Float32Array(BONE_COUNT * 4);

    for (let i = 0; i < BONE_COUNT; i++) {
      const d = BONE_DEFS[i];
      const bone = new THREE.Bone();
      bone.name = d[0];
      bone.rotation.order = 'YXZ';
      this.restX[i] = d[2] * scale;
      this.restY[i] = d[3] * scale;
      this.restZ[i] = d[4] * scale;
      bone.position.set(this.restX[i], this.restY[i], this.restZ[i]);
      this.bones[i] = bone;
      this.byName[d[0]] = bone;
      const p = d[1];
      if (p >= 0) this.bones[p].add(bone);
    }
    this.root = this.bones[0];
    this.skeleton = null;    // built by CharacterModel once the mesh exists
  }

  /** Zero every accumulator. Called at the top of each animation frame. */
  clearPose() {
    this.rx.fill(0); this.ry.fill(0); this.rz.fill(0);
    this.tx.fill(0); this.ty.fill(0); this.tz.fill(0);
    if (this._anyAbs) { this.absMask.fill(0); this._anyAbs = false; }
  }

  /** Additive rotation on a bone index. */
  add(i, x, y, z) {
    this.rx[i] += x; this.ry[i] += y; this.rz[i] += z;
  }

  /**
   * Clamp a bone's accumulated rotation into joint limits. Called after the
   * layers have all had their say, so nobody snaps a spine 180 degrees.
   */
  limit(i, xMin, xMax, yMin, yMax, zMin, zMax) {
    const x = this.rx[i], y = this.ry[i], z = this.rz[i];
    this.rx[i] = x < xMin ? xMin : x > xMax ? xMax : x;
    this.ry[i] = y < yMin ? yMin : y > yMax ? yMax : y;
    this.rz[i] = z < zMin ? zMin : z > zMax ? zMax : z;
  }

  /** Write an absolute WORLD quaternion for a bone (ragdoll driver). */
  setWorldQuat(i, qx, qy, qz, qw) {
    this.absMask[i] = 1;
    this._anyAbs = true;
    const o = i * 4;
    this.absQ[o] = qx; this.absQ[o + 1] = qy; this.absQ[o + 2] = qz; this.absQ[o + 3] = qw;
  }

  /** Push one bone's accumulator onto the bone. */
  applyBone(i) {
    const b = this.bones[i];
    b.position.set(this.restX[i] + this.tx[i], this.restY[i] + this.ty[i], this.restZ[i] + this.tz[i]);
    _e.set(this.rx[i], this.ry[i], this.rz[i], 'YXZ');
    b.quaternion.setFromEuler(_e);
  }

  /** Re-apply a subtree (bone + descendants) and refresh its world matrices. */
  applySubtree(i) {
    for (let k = i; k < BONE_COUNT; k++) {
      if (k === i || this._isDescendant(k, i)) this.applyBone(k);
    }
    this.bones[i].updateMatrixWorld(true);
  }

  _isDescendant(k, root) {
    let p = BONE_DEFS[k][1];
    while (p >= 0) { if (p === root) return true; p = BONE_DEFS[p][1]; }
    return false;
  }

  /** Push the accumulators onto the bones. One pass, no allocation. */
  compose() {
    const bones = this.bones;
    for (let i = 0; i < BONE_COUNT; i++) {
      const b = bones[i];
      b.position.set(this.restX[i] + this.tx[i], this.restY[i] + this.ty[i], this.restZ[i] + this.tz[i]);
      if (this.absMask[i]) {
        // convert the requested world quaternion into parent-local space
        const o = i * 4;
        _q.set(this.absQ[o], this.absQ[o + 1], this.absQ[o + 2], this.absQ[o + 3]);
        const parent = b.parent;
        if (parent && parent.isObject3D) {
          parent.updateWorldMatrix(true, false);
          parent.getWorldQuaternion(_q2);
          _q2.invert();
          b.quaternion.copy(_q2).multiply(_q);
        } else {
          b.quaternion.copy(_q);
        }
      } else {
        _e.set(this.rx[i], this.ry[i], this.rz[i], 'YXZ');
        b.quaternion.setFromEuler(_e);
      }
    }
    this.root.updateMatrixWorld(true);
  }

  /** World position of a bone into `out` (requires compose + matrix update). */
  worldOf(i, out) {
    const e = this.bones[i].matrixWorld.elements;
    return out.set(e[12], e[13], e[14]);
  }

  /** Build the THREE.Skeleton. Bones must be in the rest pose and world-updated. */
  buildSkeleton() {
    if (this.skeleton) return this.skeleton;
    this.root.updateMatrixWorld(true);
    this.skeleton = new THREE.Skeleton(this.bones);
    return this.skeleton;
  }

  dispose() {
    if (this.skeleton) { this.skeleton.dispose?.(); this.skeleton = null; }
    if (this.root.parent) this.root.parent.remove(this.root);
  }
}

/**
 * Analytic two-bone IK, solved in the root bone's PARENT space.
 *
 * `rootI/midI/endI` are a straight chain that rests along -Y (both arms and
 * both legs do). `bend` selects which way the middle joint bulges inside the
 * swing plane: +1 leads, -1 trails.
 *
 * Derivation. Euler order YXZ composes as Ry·Rx·Rz, so with rz = 0 the local
 * -Y axis maps to
 *   ( -sin rx · sin ry ,  -cos rx ,  -sin rx · cos ry )
 * giving  rx = acos(-ly)  and  ry = atan2(-lx, -lz)  exactly.
 *
 * Putting the azimuth in ry (the OUTERMOST rotation) rather than rz matters:
 * the middle bone then bends about an axis that is already rotated into the
 * same swing plane, so the chain stays planar and the end bone lands on the
 * target. Doing it with rz tilts the child's bend axis and the end lands
 * centimetres off — which is exactly the kind of error that makes procedural
 * hands float next to a weapon instead of gripping it.
 *
 * Two acos, one atan2, no iteration. Returns true if the target was in reach.
 */
export function solveTwoBone(rig, rootI, midI, endI, targetWorld, bend, sagittal) {
  const rootBone = rig.bones[rootI];
  const parent = rootBone.parent;

  const l1 = Math.abs(rig.restY[midI]) || 0.29;
  const l2 = Math.abs(rig.restY[endI]) || 0.26;

  // Solve entirely in the root bone's PARENT-LOCAL space. Doing the distance
  // maths in world space instead would compare world lengths against unscaled
  // bone lengths, so every archetype with scale != 1 would miss its target —
  // and the mismatch grows with the scale, which is a nasty silent bug.
  if (parent && parent.isObject3D) {
    parent.updateWorldMatrix(true, false);
    _m.copy(parent.matrixWorld).invert();
    _v.copy(targetWorld).applyMatrix4(_m);
  } else {
    _v.copy(targetWorld);
  }
  const ox = rig.restX[rootI] + rig.tx[rootI];
  const oy = rig.restY[rootI] + rig.ty[rootI];
  const oz = rig.restZ[rootI] + rig.tz[rootI];
  let dx = _v.x - ox, dy = _v.y - oy, dz = _v.z - oz;
  let d = Math.sqrt(dx * dx + dy * dy + dz * dz);
  const dmax = (l1 + l2) * 0.995, dmin = Math.abs(l1 - l2) + 0.03;
  let reachable = true;
  if (d < 1e-5) { dx = 0; dy = -1; dz = 0; d = 1; reachable = false; }
  if (d > dmax) { const k = dmax / d; dx *= k; dy *= k; dz *= k; d = dmax; reachable = false; }
  else if (d < dmin) { const k = dmin / d; dx *= k; dy *= k; dz *= k; d = dmin; reachable = false; }

  _v.set(dx, dy, dz);
  const inv = 1 / d;
  let ly = _v.y * inv;
  if (ly > 1) ly = 1; else if (ly < -1) ly = -1;
  let rx, ry, rz = 0;
  if (sagittal) {
    // Legs. The swing is (almost) planar in X, so keep ry at zero and let rx go
    // signed: rx then stays CONTINUOUS through the vertical, which is what lets
    // the ankle simply cancel rx[thigh] + rx[shin] to keep the sole level. The
    // small lateral component goes on rz; at a 5 cm stance offset that tilts the
    // bend plane by 3 degrees, i.e. ~1 mm of end-effector error.
    let sx = _v.x * inv;
    if (sx > 0.4) sx = 0.4; else if (sx < -0.4) sx = -0.4;
    rz = Math.asin(sx);
    rx = Math.atan2(-_v.z, -_v.y);
    ry = 0;
  } else {
    rx = Math.acos(-ly);
    ry = Math.atan2(-_v.x, -_v.z);
  }

  let cosMid = (l1 * l1 + l2 * l2 - d * d) / (2 * l1 * l2);
  cosMid = cosMid < -1 ? -1 : cosMid > 1 ? 1 : cosMid;
  const mid = Math.PI - Math.acos(cosMid);
  let cosRoot = (l1 * l1 + d * d - l2 * l2) / (2 * l1 * d);
  cosRoot = cosRoot < -1 ? -1 : cosRoot > 1 ? 1 : cosRoot;
  const rootAdd = Math.acos(cosRoot);

  const sgn = bend >= 0 ? 1 : -1;
  rig.rx[rootI] = rx + rootAdd * sgn;
  rig.ry[rootI] = ry;
  rig.rz[rootI] = rz;
  rig.rx[midI] = -mid * sgn;
  rig.ry[midI] = 0;
  rig.rz[midI] = 0;
  return reachable;
}

/**
 * Build a quaternion that rotates the model-space -Y axis onto `dir`, written
 * into `outQuat`. Used by the ragdoll pose driver (segments are +Y along the
 * bone, limbs hang -Y, hence the flip).
 */
export function quatFromDown(dir, outQuat) {
  _v.copy(dir);
  const l = _v.length();
  if (l < 1e-6) { outQuat.identity(); return outQuat; }
  _v.multiplyScalar(1 / l);
  // shortest-arc quaternion taking (0,-1,0) to _v
  const dot = -_v.y;
  if (dot > 0.999999) { outQuat.set(0, 0, 0, 1); return outQuat; }
  if (dot < -0.999999) { outQuat.set(0, 0, 1, 0); return outQuat; }
  // cross((0,-1,0), _v) = (-z, 0, x)
  const x = -_v.z;
  const y = 0;
  const z = _v.x;
  const s = Math.sqrt((1 + dot) * 2);
  outQuat.set(x / s, y / s, z / s, s * 0.5);
  return outQuat.normalize();
}

export { _m as _skeletonScratchMatrix };

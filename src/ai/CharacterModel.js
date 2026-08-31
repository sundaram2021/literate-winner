// ---------------------------------------------------------------------------
// src/ai/CharacterModel.js — procedurally modelled, procedurally animated soldier.
//
// PART 1: THE MODEL
//   No glTF, no imported clips. Each archetype's body is assembled from ~55 rigid
//   primitives (boxes, cylinders, spheres) authored directly in model space, then
//   MERGED into a single BufferGeometry with skinIndex/skinWeight attributes and
//   three material groups. The result is one SkinnedMesh — so a soldier costs
//   3 draw calls, not 55 — and the geometry is CACHED PER VARIANT, so twenty
//   riflemen share one buffer.
//
//   Seams are hidden the cheap, reliable way: a sphere straddling every joint,
//   plus smooth two-bone weight blends across the waist, chest, shoulders and hips.
//
//   Silhouette is the brief. Every archetype gets a distinct read at 40 m:
//     rifleman  — MICH helmet + NVG stub, chest rig, shemagh, radio whip antenna
//     assaulter — boonie hat, narrow light plate, balaclava, small assault pack
//     marksman  — soft cap, shoulder scrim, long DMR with scope and bipod
//     heavy     — ballistic helmet with visor, shoulder pads, box mag LMG, ammo can
//
// PART 2: THE ANIMATION
//   Layered, all additive into the Rig's Euler accumulators:
//     0  locomotion   gait solver, phase driven by DISTANCE TRAVELLED
//     1  crouch       hip/knee flexion + spine pitch, blended by crouch01
//     2  additive     breathing, recoil, directional flinch, turn shuffle, lean
//     3  aim          spine1/spine2/clavicle chain aims the weapon bone, limited
//     4  head         faster, tighter look-at on top of the aim layer
//     5  action       reload / throw / vault / peek / cower pose overrides
//     6  arms         two-bone IK puts both hands on the weapon's grips
//   Death hands the pose over to Ragdoll: `driveFromRagdoll` reads the ragdoll's
//   segments and writes absolute world quaternions onto the same bones, so the
//   corpse is the same SkinnedMesh — no mesh swap, no popping.
// ---------------------------------------------------------------------------

import * as THREE from 'three';
import {
  clamp, clamp01, damp, lerp, smoothstep, smootherstep, wrapAngle, noise1, TAU,
} from '../core/mathx.js';
import {
  Rig, B, BONE_COUNT, GRIP_R, GRIP_L, MUZZLE, MAGWELL, EJECT, solveTwoBone,
} from './Skeleton.js';

// ══════════════════════════════════════════════════════════════════════════════
// module scratch — nothing below allocates per frame
// ══════════════════════════════════════════════════════════════════════════════
const _v = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _v3 = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _qFlip = new THREE.Quaternion(1, 0, 0, 0);   // rotX(pi): +Y -> -Y
const _col = new THREE.Color();

const GEO_CACHE = new Map();      // 'variant|lod' -> BufferGeometry
const GUN_CACHE = new Map();      // 'gun|lod'     -> BufferGeometry (pickup)
let MATS = null;                  // shared [cloth, gear, hard]

const SLOT_CLOTH = 0, SLOT_GEAR = 1, SLOT_HARD = 2;
const SLOT_COUNT = 3;

// ══════════════════════════════════════════════════════════════════════════════
// geometry helpers
// ══════════════════════════════════════════════════════════════════════════════

/** scale -> rotate(Z,X,Y) -> translate, in place. */
function xf(g, x, y, z, rx, ry, rz) {
  if (rz) g.rotateZ(rz);
  if (rx) g.rotateX(rx);
  if (ry) g.rotateY(ry);
  g.translate(x || 0, y || 0, z || 0);
  return g;
}

function boxG(w, h, d) { return new THREE.BoxGeometry(w, h, d, 1, 1, 1); }
function cylG(r0, r1, h, seg) { return new THREE.CylinderGeometry(r0, r1, h, seg, 1, false); }
function sphG(r, wseg, hseg, phiLen) {
  return new THREE.SphereGeometry(r, wseg, hseg, 0, TAU, 0, phiLen === undefined ? Math.PI : phiLen);
}

/** sRGB hex -> linear rgb triplet written into a Float32Array at `o`. */
function linearise(hex, out, o) {
  _col.setHex(hex, THREE.SRGBColorSpace);
  _col.convertSRGBToLinear();
  out[o] = _col.r; out[o + 1] = _col.g; out[o + 2] = _col.b;
}

/**
 * Accumulates parts and merges them into one skinned BufferGeometry.
 *
 * `bind` is either a bone index (rigid) or [boneA, boneB, y0, y1] for a smooth
 * blend along model Y — that is what stops the waist and shoulders creasing.
 */
class SkinBuilder {
  constructor() {
    this.parts = [];
    this.tris = 0;
    this._c = new Float32Array(3);
  }

  add(geo, slot, colorHex, bind, uvScale) {
    const g = geo.index ? geo.toNonIndexed() : geo;
    if (geo.index) geo.dispose();
    const n = g.attributes.position.count;
    linearise(colorHex, this._c, 0);
    this.parts.push({
      geo: g, slot, bind,
      r: this._c[0], g: this._c[1], b: this._c[2],
      uvScale: uvScale === undefined ? 1 : uvScale,
      n,
    });
    this.tris += n / 3;
    return this;
  }

  build() {
    const parts = this.parts;
    parts.sort((a, b) => a.slot - b.slot);
    let total = 0;
    for (let i = 0; i < parts.length; i++) total += parts[i].n;

    const pos = new Float32Array(total * 3);
    const nrm = new Float32Array(total * 3);
    const uv = new Float32Array(total * 2);
    const col = new Float32Array(total * 3);
    const si = new Uint16Array(total * 4);
    const sw = new Float32Array(total * 4);

    const groupStart = new Int32Array(SLOT_COUNT).fill(-1);
    const groupCount = new Int32Array(SLOT_COUNT);

    let v = 0;
    for (let p = 0; p < parts.length; p++) {
      const part = parts[p];
      const g = part.geo;
      const gp = g.attributes.position.array;
      const gn = g.attributes.normal ? g.attributes.normal.array : null;
      const gu = g.attributes.uv ? g.attributes.uv.array : null;
      const n = part.n;
      if (groupStart[part.slot] < 0) groupStart[part.slot] = v;
      groupCount[part.slot] += n;

      const rigid = typeof part.bind === 'number';
      const ba = rigid ? part.bind : part.bind[0];
      const bb = rigid ? part.bind : part.bind[1];
      const y0 = rigid ? 0 : part.bind[2];
      const y1 = rigid ? 1 : part.bind[3];
      const invSpan = y1 === y0 ? 0 : 1 / (y1 - y0);

      for (let i = 0; i < n; i++) {
        const o3 = (v + i) * 3, o2 = (v + i) * 2, o4 = (v + i) * 4;
        const px = gp[i * 3], py = gp[i * 3 + 1], pz = gp[i * 3 + 2];
        pos[o3] = px; pos[o3 + 1] = py; pos[o3 + 2] = pz;
        if (gn) { nrm[o3] = gn[i * 3]; nrm[o3 + 1] = gn[i * 3 + 1]; nrm[o3 + 2] = gn[i * 3 + 2]; }
        else { nrm[o3 + 1] = 1; }
        if (gu) { uv[o2] = gu[i * 2] * part.uvScale; uv[o2 + 1] = gu[i * 2 + 1] * part.uvScale; }
        col[o3] = part.r; col[o3 + 1] = part.g; col[o3 + 2] = part.b;
        let wB = rigid ? 0 : smoothstep((py - y0) * invSpan);
        si[o4] = ba; si[o4 + 1] = bb;
        sw[o4] = 1 - wB; sw[o4 + 1] = wB;
      }
      v += n;
      g.dispose();
    }

    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geo.setAttribute('normal', new THREE.BufferAttribute(nrm, 3));
    geo.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
    geo.setAttribute('color', new THREE.BufferAttribute(col, 3));
    geo.setAttribute('skinIndex', new THREE.BufferAttribute(si, 4));
    geo.setAttribute('skinWeight', new THREE.BufferAttribute(sw, 4));
    for (let s = 0; s < SLOT_COUNT; s++) {
      if (groupCount[s] > 0) geo.addGroup(groupStart[s], groupCount[s], s);
    }
    geo.computeBoundingSphere();
    // animated limbs reach outside the bind pose; inflate so nothing pops out
    if (geo.boundingSphere) geo.boundingSphere.radius *= 1.45;
    geo.computeBoundingBox();
    geo.userData.triangles = Math.round(this.tris);
    this.parts.length = 0;
    return geo;
  }
}

// ══════════════════════════════════════════════════════════════════════════════
// the soldier
// ══════════════════════════════════════════════════════════════════════════════

/**
 * @param {object} m   def.model
 * @param {number} lod 0 = full, 1 = distant
 */
function buildSoldierGeometry(m, lod) {
  const bk = m.bulk === undefined ? 1 : m.bulk;
  const detail = lod === 0;
  const CS = detail ? 8 : 5;                 // cylinder radial segments
  const SW = detail ? 7 : 5, SH = detail ? 5 : 3;  // sphere segments
  const bld = new SkinBuilder();
  const U = m.uniform, UD = m.uniformDark, GR = m.gear, GA = m.gearAccent;
  const SK = m.skin, CL = m.cloth, G0 = m.gun0, G1 = m.gun1;

  // ── torso ─────────────────────────────────────────────────────────────────
  // abdomen blends pelvis->spine1, chest blends spine1->spine2: no waist crease
  bld.add(xf(boxG(0.295 * bk, 0.175, 0.205 * bk), 0, 1.045, 0), SLOT_CLOTH, UD,
    [B.pelvis, B.spine1, 0.99, 1.14], 1.2);
  bld.add(xf(boxG(0.325 * bk, 0.185, 0.215 * bk), 0, 1.195, 0), SLOT_CLOTH, U,
    [B.spine1, B.spine2, 1.14, 1.30], 1.2);
  bld.add(xf(boxG(0.355 * bk, 0.215, 0.225 * bk), 0, 1.345, 0), SLOT_CLOTH, U, B.spine2, 1.3);
  // trapezius wedge so the neck does not grow out of a flat slab
  bld.add(xf(boxG(0.30 * bk, 0.075, 0.185 * bk), 0, 1.440, 0.005), SLOT_CLOTH, U, B.spine2, 1.1);

  // plate carrier — the single biggest silhouette read
  const plateW = m.plate === 'heavy' ? 0.40 * bk : m.plate === 'light' ? 0.315 * bk : 0.355 * bk;
  const plateH = m.plate === 'heavy' ? 0.365 : m.plate === 'light' ? 0.275 : 0.325;
  const plateT = m.plate === 'heavy' ? 0.075 : 0.052;
  bld.add(xf(boxG(plateW, plateH, plateT), 0, 1.315, -0.118 * bk - plateT * 0.5), SLOT_GEAR, GR, B.spine2, 1.6);
  bld.add(xf(boxG(plateW, plateH + 0.02, plateT * 0.85), 0, 1.310, 0.115 * bk + plateT * 0.42), SLOT_GEAR, GR, B.spine2, 1.6);
  // cummerbund wraps the waist and ties the two plates together
  bld.add(xf(boxG(plateW * 0.94, 0.105, 0.245 * bk), 0, 1.135, 0), SLOT_GEAR, GR,
    [B.spine1, B.spine2, 1.12, 1.22], 1.5);
  // shoulder yokes
  for (let s = -1; s <= 1; s += 2) {
    bld.add(xf(boxG(0.082 * bk, 0.055, 0.235 * bk), s * (plateW * 0.34), 1.443, 0, 0, 0, s * 0.12),
      SLOT_GEAR, GR, B.spine2, 1.3);
  }
  // belt
  bld.add(xf(boxG(0.305 * bk, 0.058, 0.225 * bk), 0, 1.010, 0), SLOT_GEAR, GR, B.pelvis, 1.4);

  if (detail) {
    // chest-rig pouches: staggered, uneven, never a neat row
    const np = m.pouches | 0;
    for (let i = 0; i < np; i++) {
      const row = i < 3 ? 0 : 1;
      const col = i % 3;
      const px = (col - 1) * 0.098 * bk + (row ? 0.045 : 0);
      const py = 1.268 - row * 0.108;
      const w = 0.086 + (i % 2) * 0.012;
      bld.add(xf(boxG(w, 0.096, 0.058), px, py, -0.118 * bk - plateT - 0.026),
        SLOT_GEAR, i % 2 ? GA : GR, B.spine2, 1.9);
      // flap
      bld.add(xf(boxG(w + 0.008, 0.026, 0.062), px, py + 0.055, -0.118 * bk - plateT - 0.028),
        SLOT_GEAR, GR, B.spine2, 2.2);
    }
    // admin pouch + radio pouch on the left of the chest
    bld.add(xf(boxG(0.072, 0.11, 0.05), -0.14 * bk, 1.385, -0.108 * bk - plateT - 0.022),
      SLOT_GEAR, GA, B.spine2, 2.0);
    // sling running across the chest — reads as a soldier even in pure shadow
    bld.add(xf(boxG(0.032, 0.44, 0.026), -0.02, 1.30, -0.132 * bk - plateT, 0.06, 0, 0.62),
      SLOT_GEAR, GA, B.spine2, 2.4);
    // grenades
    if (m.pouches >= 4) {
      for (let i = 0; i < 2; i++) {
        bld.add(xf(cylG(0.026, 0.026, 0.072, 6), 0.115 * bk + i * 0.055, 1.245, -0.128 * bk - plateT),
          SLOT_HARD, 0x3d4a35, B.spine2, 2.4);
      }
    }
  }

  // backpack / radio
  if (m.backpack === 'radio') {
    bld.add(xf(boxG(0.145, 0.185, 0.085), 0.06, 1.335, 0.175 * bk), SLOT_GEAR, GR, B.spine2, 1.8);
    if (detail) {
      bld.add(xf(cylG(0.007, 0.004, 0.46, 4), 0.115, 1.62, 0.185 * bk, -0.14, 0, 0.05),
        SLOT_HARD, 0x1a1a1a, B.spine2, 3.0);
    }
  } else if (m.backpack === 'assault') {
    bld.add(xf(boxG(0.265, 0.30, 0.135), 0, 1.29, 0.185 * bk), SLOT_GEAR, GR, B.spine2, 1.4);
    if (detail) bld.add(xf(boxG(0.185, 0.075, 0.145), 0, 1.16, 0.19 * bk), SLOT_GEAR, GA, B.spine1, 1.8);
  } else if (m.backpack === 'ammo') {
    // an ammo can slung on the back: unmistakable heavy-gunner read
    bld.add(xf(boxG(0.30, 0.245, 0.165), 0, 1.30, 0.20 * bk), SLOT_GEAR, GR, B.spine2, 1.4);
    bld.add(xf(boxG(0.315, 0.032, 0.175), 0, 1.435, 0.20 * bk), SLOT_HARD, m.gearAccent, B.spine2, 1.8);
    if (detail) {
      bld.add(xf(cylG(0.014, 0.014, 0.22, 6), 0.10, 1.19, 0.135 * bk, 1.15, 0, 0),
        SLOT_HARD, 0x4a4438, B.spine2, 2.0);
    }
  }

  if (m.shoulderPads) {
    for (let s = -1; s <= 1; s += 2) {
      const g = sphG(0.105 * bk, SW, SH);
      g.scale(1.0, 0.78, 1.15);
      bld.add(xf(g, s * 0.205 * bk, 1.415, 0), SLOT_GEAR, GR, s < 0 ? B.clavL : B.clavR, 1.5);
    }
  }
  if (m.scrim && detail) {
    // ghillie scrim tabs — broken outline for the marksman
    for (let i = 0; i < 7; i++) {
      const a = (i / 7) * TAU;
      bld.add(xf(boxG(0.075, 0.028, 0.115), Math.sin(a) * 0.16 * bk, 1.44 - (i % 3) * 0.03,
        Math.cos(a) * 0.13 * bk, 0.25, a, 0.2), SLOT_CLOTH, i % 2 ? CL : UD, B.spine2, 2.5);
    }
  }

  // ── pelvis / hips ─────────────────────────────────────────────────────────
  bld.add(xf(boxG(0.275 * bk, 0.145, 0.20 * bk), 0, 0.955, 0), SLOT_CLOTH, UD, B.pelvis, 1.3);
  for (let s = -1; s <= 1; s += 2) {
    const hip = sphG(0.098 * bk, SW, SH);
    hip.scale(1, 0.95, 1);
    bld.add(xf(hip, s * 0.096, 0.925, 0), SLOT_CLOTH, UD, s < 0 ? B.thighL : B.thighR, 1.6);
    if (detail) {
      // drop pouch / dump pouch on the thigh
      bld.add(xf(boxG(0.085, 0.135, 0.062), s * 0.152 * bk, 0.735, -0.02, 0, 0, s * -0.08),
        SLOT_GEAR, s < 0 ? GA : GR, s < 0 ? B.thighL : B.thighR, 1.9);
    }
  }

  // ── legs ──────────────────────────────────────────────────────────────────
  for (let s = -1; s <= 1; s += 2) {
    const L = s < 0;
    const thigh = L ? B.thighL : B.thighR;
    const shin = L ? B.shinL : B.shinR;
    const foot = L ? B.footL : B.footR;
    const x = s * 0.096;
    bld.add(xf(cylG(0.092 * bk, 0.074 * bk, 0.455, CS), x, 0.700, 0.004), SLOT_CLOTH, U, thigh, 1.5);
    bld.add(xf(cylG(0.074 * bk, 0.060 * bk, 0.46, CS), x, 0.262, 0.006), SLOT_CLOTH, U, shin, 1.5);
    // knee straddles the joint and is bound to the shin: covers the seam through
    // the whole flexion range
    const knee = sphG(0.076 * bk, SW, SH);
    knee.scale(1, 0.92, 1.12);
    bld.add(xf(knee, x, 0.485, -0.012), m.kneePads ? SLOT_GEAR : SLOT_CLOTH,
      m.kneePads ? GR : U, shin, 1.7);
    // boot: sole + upper + toe cap, all bound to the ankle
    bld.add(xf(boxG(0.105 * bk, 0.075, 0.155), x, 0.055, -0.022), SLOT_GEAR, GR, foot, 1.9);
    bld.add(xf(boxG(0.112 * bk, 0.030, 0.205), x, 0.016, -0.035), SLOT_GEAR, 0x141414, foot, 2.2);
    if (detail) {
      bld.add(xf(boxG(0.098 * bk, 0.052, 0.055), x, 0.048, -0.115), SLOT_GEAR, GR, foot, 2.4);
      // trouser blousing over the boot
      bld.add(xf(cylG(0.082 * bk, 0.072 * bk, 0.075, CS), x, 0.112, 0), SLOT_CLOTH, UD, foot, 2.0);
    }
  }

  // ── arms ──────────────────────────────────────────────────────────────────
  for (let s = -1; s <= 1; s += 2) {
    const L = s < 0;
    const clav = L ? B.clavL : B.clavR;
    const ua = L ? B.upperArmL : B.upperArmR;
    const la = L ? B.lowerArmL : B.lowerArmR;
    const hd = L ? B.handL : B.handR;
    const x = s * 0.202;
    // deltoid sphere bound to the upper arm, overlapping the torso: this is the
    // one joint a segmented rig always gives away, so it gets the most overlap
    const del = sphG(0.082 * bk, SW, SH);
    del.scale(1.05, 1.15, 1.0);
    bld.add(xf(del, x, 1.395, 0), SLOT_CLOTH, U, ua, 1.7);
    bld.add(xf(cylG(0.058 * bk, 0.049 * bk, 0.30, CS), x, 1.255, 0), SLOT_CLOTH, U, ua, 1.7);
    const elb = sphG(0.052 * bk, SW - 1, SH - 1);
    bld.add(xf(elb, x, 1.112, 0), SLOT_CLOTH, U, la, 2.0);
    bld.add(xf(cylG(0.050 * bk, 0.041 * bk, 0.275, CS), x, 0.978, 0), SLOT_CLOTH, U, la, 1.8);
    if (detail) {
      // rolled sleeve cuff + elbow pad
      bld.add(xf(cylG(0.054 * bk, 0.054 * bk, 0.045, CS), x, 0.862, 0), SLOT_CLOTH, UD, la, 2.4);
      bld.add(xf(boxG(0.062, 0.075, 0.055), x, 1.098, -0.036), SLOT_GEAR, GR, la, 2.4);
    }
    // glove
    bld.add(xf(boxG(0.070 * bk, 0.095, 0.052), x, 0.800, -0.006), SLOT_GEAR, 0x1e1e1c, hd, 2.4);
    if (detail) bld.add(xf(boxG(0.052, 0.045, 0.048), x, 0.742, -0.018), SLOT_GEAR, 0x1e1e1c, hd, 2.6);
    void clav;
  }

  // ── head ──────────────────────────────────────────────────────────────────
  // neck
  bld.add(xf(cylG(0.062, 0.068, 0.09, CS), 0, 1.492, 0), SLOT_CLOTH,
    m.facewear === 'none' ? SK : CL, B.neck, 2.2);
  const skull = sphG(0.098, SW + 1, SH + 1);
  skull.scale(1.0, 1.12, 1.06);
  bld.add(xf(skull, 0, 1.632, 0.004), SLOT_CLOTH,
    m.facewear === 'balaclava' ? m.cloth : m.facewear === 'shemagh' ? m.cloth : SK, B.head, 1.9);
  // face plane — a strip of skin so the head is not one flat colour
  if (m.facewear === 'balaclava') {
    bld.add(xf(boxG(0.082, 0.038, 0.028), 0, 1.648, -0.092), SLOT_CLOTH, 0x121212, B.head, 3.0);
  } else {
    bld.add(xf(boxG(0.098, 0.062, 0.028), 0, 1.632, -0.090), SLOT_CLOTH, SK, B.head, 3.0);
  }
  if (m.facewear === 'shemagh') {
    // wrapped scarf over the jaw and down the neck: strong, recognisable shape
    const wrap = sphG(0.104, SW, SH);
    wrap.scale(1.06, 0.62, 1.06);
    bld.add(xf(wrap, 0, 1.578, 0.002), SLOT_CLOTH, CL, B.head, 2.0);
    if (detail) {
      bld.add(xf(boxG(0.135, 0.115, 0.035), 0, 1.505, 0.075, -0.22, 0, 0.05), SLOT_CLOTH, CL, B.neck, 2.4);
    }
  }

  // headgear
  if (m.helmet === 'mich' || m.helmet === 'ballistic') {
    const big = m.helmet === 'ballistic';
    const hr = big ? 0.132 : 0.120;
    const shell = sphG(hr, detail ? 10 : 6, detail ? 6 : 4, 1.95);
    shell.scale(1.02, big ? 1.02 : 0.94, 1.06);
    bld.add(xf(shell, 0, 1.648, 0.004), SLOT_GEAR, GR, B.head, 1.6);
    // nape protector — the back-of-helmet notch that makes the profile readable
    bld.add(xf(boxG(0.185, 0.062, 0.055), 0, 1.605, 0.088), SLOT_GEAR, GR, B.head, 2.2);
    if (detail) {
      // NVG mount
      bld.add(xf(boxG(0.052, 0.038, 0.042), 0, 1.688, -0.108), SLOT_HARD, G0, B.head, 2.8);
      bld.add(xf(boxG(0.026, 0.055, 0.026), 0, 1.722, -0.118, -0.2, 0, 0), SLOT_HARD, G0, B.head, 3.0);
      // side rails
      for (let s = -1; s <= 1; s += 2) {
        bld.add(xf(boxG(0.016, 0.026, 0.125), s * (hr + 0.008), 1.638, 0.006), SLOT_HARD, G0, B.head, 3.0);
      }
      // chin strap
      bld.add(xf(boxG(0.024, 0.085, 0.02), -0.088, 1.578, -0.03, 0, 0, -0.22), SLOT_GEAR, GA, B.head, 3.0);
      bld.add(xf(boxG(0.024, 0.085, 0.02), 0.088, 1.578, -0.03, 0, 0, 0.22), SLOT_GEAR, GA, B.head, 3.0);
    }
    if (big) {
      // ballistic visor: dark, glossy, unmistakable
      bld.add(xf(boxG(0.205, 0.078, 0.022), 0, 1.638, -0.115, 0.06, 0, 0), SLOT_HARD, 0x14161a, B.head, 2.6);
      bld.add(xf(boxG(0.215, 0.022, 0.03), 0, 1.686, -0.108), SLOT_HARD, G0, B.head, 2.8);
      if (detail) {
        bld.add(xf(boxG(0.062, 0.05, 0.042), 0.088, 1.60, -0.09, 0, -0.3, 0), SLOT_HARD, G1, B.head, 3.0);
      }
    }
  } else if (m.helmet === 'boonie') {
    bld.add(xf(cylG(0.112, 0.118, 0.10, detail ? 9 : 6), 0, 1.662, 0.004), SLOT_CLOTH, UD, B.head, 2.0);
    const brim = cylG(0.205, 0.205, 0.014, detail ? 10 : 6);
    brim.scale(1, 1, 1.05);
    bld.add(xf(brim, 0, 1.612, -0.008, -0.09, 0, 0), SLOT_CLOTH, UD, B.head, 1.6);
    if (detail) {
      bld.add(xf(boxG(0.235, 0.02, 0.02), 0, 1.618, 0.06, 0.1, 0, 0), SLOT_CLOTH, CL, B.head, 3.0);
    }
  } else if (m.helmet === 'sniper') {
    bld.add(xf(cylG(0.104, 0.108, 0.075, detail ? 9 : 6), 0, 1.668, 0.004), SLOT_CLOTH, UD, B.head, 2.2);
    bld.add(xf(boxG(0.185, 0.014, 0.115), 0, 1.635, -0.092, -0.12, 0, 0), SLOT_CLOTH, UD, B.head, 2.0);
    if (detail) {
      // scrim over the cap breaks the skull outline
      for (let i = 0; i < 5; i++) {
        bld.add(xf(boxG(0.07, 0.02, 0.09), (i - 2) * 0.045, 1.702 - (i % 2) * 0.014,
          0.02 + (i % 3) * 0.02, 0.3, i * 0.7, 0.1), SLOT_CLOTH, i % 2 ? CL : UD, B.head, 3.0);
      }
    }
  }
  if (detail && m.helmet !== 'ballistic') {
    // goggles pushed up onto the headgear — a tiny detail that reads as "kitted"
    bld.add(xf(boxG(0.185, 0.042, 0.028), 0, 1.700, -0.082, 0.28, 0, 0), SLOT_HARD, 0x1b1c1e, B.head, 2.8);
  }

  // ── weapon, bound to the weapon bone ─────────────────────────────────────
  addWeaponParts(bld, m, lod, B.weapon, 0, 0, 0);

  return bld.build();
}

/**
 * The held weapon. Authored in WEAPON-BONE-LOCAL space: origin at the pistol
 * grip, muzzle down -Z. Four distinct profiles so the archetype is legible from
 * the silhouette alone.
 */
function addWeaponParts(bld, m, lod, bone, ox, oy, oz) {
  const detail = lod === 0;
  const G0 = m.gun0, G1 = m.gun1;
  const T = (g, x, y, z, rx, ry, rz) => xf(g, x + ox, y + oy, z + oz, rx, ry, rz);
  const gun = m.gun;
  const CS = detail ? 6 : 4;

  // receiver — every profile has one
  const recLen = gun === 'dmr' ? 0.40 : gun === 'lmg' ? 0.38 : gun === 'smg' ? 0.24 : 0.32;
  bld.add(T(boxG(0.052, 0.078, recLen), 0, 0.055, -0.055 - recLen * 0.5 + 0.14), SLOT_HARD, G0, bone, 2.0);
  // pistol grip
  bld.add(T(boxG(0.038, 0.105, 0.05), 0, -0.02, 0.045, 0.32, 0, 0), SLOT_HARD, G1, bone, 2.6);
  // trigger guard
  if (detail) bld.add(T(boxG(0.026, 0.014, 0.055), 0, 0.012, 0.012), SLOT_HARD, G0, bone, 3.0);

  // stock
  if (gun === 'smg') {
    bld.add(T(boxG(0.03, 0.05, 0.155), 0, 0.055, 0.185), SLOT_HARD, G1, bone, 2.6);
  } else if (gun === 'dmr') {
    bld.add(T(boxG(0.042, 0.085, 0.235), 0, 0.045, 0.225, -0.04, 0, 0), SLOT_HARD, G1, bone, 2.2);
    bld.add(T(boxG(0.046, 0.048, 0.055), 0, 0.098, 0.135), SLOT_HARD, G1, bone, 2.8);
  } else {
    bld.add(T(boxG(0.036, 0.062, 0.20), 0, 0.052, 0.205), SLOT_HARD, G1, bone, 2.4);
    if (detail) bld.add(T(boxG(0.044, 0.075, 0.038), 0, 0.05, 0.29), SLOT_HARD, G0, bone, 3.0);
  }

  // handguard + barrel
  const bLen = gun === 'dmr' ? 0.30 : gun === 'lmg' ? 0.26 : gun === 'smg' ? 0.10 : 0.20;
  bld.add(T(boxG(0.046, 0.052, 0.20), 0, 0.048, -0.20), SLOT_HARD, G0, bone, 2.4);
  bld.add(T(cylG(gun === 'lmg' ? 0.017 : 0.013, gun === 'lmg' ? 0.016 : 0.012, bLen, CS),
    0, 0.052, -0.30 - bLen * 0.5, Math.PI * 0.5, 0, 0), SLOT_HARD, G0, bone, 2.6);
  if (gun === 'lmg') {
    // barrel shroud with vents + bipod: the widest weapon silhouette
    bld.add(T(boxG(0.048, 0.052, 0.20), 0, 0.052, -0.36), SLOT_HARD, G0, bone, 2.4);
    if (detail) {
      for (let i = 0; i < 4; i++) {
        bld.add(T(boxG(0.054, 0.012, 0.022), 0, 0.052, -0.30 - i * 0.045), SLOT_HARD, G1, bone, 3.0);
      }
      bld.add(T(boxG(0.012, 0.16, 0.012), -0.03, -0.03, -0.40, 0.1, 0, -0.28), SLOT_HARD, G0, bone, 3.0);
      bld.add(T(boxG(0.012, 0.16, 0.012), 0.03, -0.03, -0.40, 0.1, 0, 0.28), SLOT_HARD, G0, bone, 3.0);
    }
    // box / drum magazine
    bld.add(T(boxG(0.085, 0.115, 0.135), 0, -0.075, -0.03), SLOT_HARD, G0, bone, 2.0);
  } else if (gun === 'dmr') {
    if (detail) {
      bld.add(T(boxG(0.05, 0.018, 0.09), 0, 0.024, -0.30), SLOT_HARD, G0, bone, 2.8);
      // bipod stub
      bld.add(T(boxG(0.011, 0.11, 0.011), -0.026, -0.015, -0.34, 0, 0, -0.3), SLOT_HARD, G0, bone, 3.0);
      bld.add(T(boxG(0.011, 0.11, 0.011), 0.026, -0.015, -0.34, 0, 0, 0.3), SLOT_HARD, G0, bone, 3.0);
    }
    bld.add(T(boxG(0.03, 0.10, 0.055), 0, -0.055, -0.03, -0.06, 0, 0), SLOT_HARD, G0, bone, 2.6);
  } else {
    // curved box mag (two segments fake the curve)
    bld.add(T(boxG(0.034, 0.10, 0.062), 0, -0.055, -0.035, -0.14, 0, 0), SLOT_HARD, G0, bone, 2.6);
    if (detail) bld.add(T(boxG(0.032, 0.075, 0.058), 0, -0.128, -0.058, -0.34, 0, 0), SLOT_HARD, G0, bone, 2.8);
  }

  // optics — the top-line profile
  if (gun === 'dmr') {
    bld.add(T(cylG(0.026, 0.026, 0.245, CS), 0, 0.128, -0.09, Math.PI * 0.5, 0, 0), SLOT_HARD, 0x1a1b1d, bone, 2.4);
    if (detail) {
      bld.add(T(cylG(0.034, 0.034, 0.05, CS), 0, 0.128, -0.20, Math.PI * 0.5, 0, 0), SLOT_HARD, 0x1a1b1d, bone, 2.8);
      bld.add(T(boxG(0.03, 0.05, 0.03), 0, 0.108, -0.015), SLOT_HARD, G0, bone, 3.0);
      bld.add(T(boxG(0.03, 0.05, 0.03), 0, 0.108, -0.165), SLOT_HARD, G0, bone, 3.0);
    }
  } else if (gun === 'lmg') {
    bld.add(T(boxG(0.042, 0.055, 0.085), 0, 0.122, -0.06), SLOT_HARD, 0x1c1d20, bone, 2.6);
    if (detail) bld.add(T(boxG(0.03, 0.02, 0.10), 0, 0.098, -0.06), SLOT_HARD, G0, bone, 3.0);
  } else {
    bld.add(T(boxG(0.038, 0.05, 0.072), 0, 0.108, -0.055), SLOT_HARD, 0x1c1d20, bone, 2.8);
    if (detail) {
      bld.add(T(boxG(0.028, 0.014, 0.03), 0, 0.086, -0.13), SLOT_HARD, G0, bone, 3.0);
      bld.add(T(boxG(0.022, 0.035, 0.016), 0, 0.10, 0.115), SLOT_HARD, G0, bone, 3.0);
    }
  }
  if (detail && gun !== 'lmg') {
    // vertical foregrip / handstop where the support hand goes
    bld.add(T(boxG(0.026, 0.072, 0.03), 0, 0.005, -0.155, 0.18, 0, 0), SLOT_HARD, G1, bone, 3.0);
  }
}

/** Standalone geometry for the weapon a corpse drops. Cached per gun type. */
function buildPickupGeometry(m) {
  const key = m.gun + '|' + m.gun0.toString(16);
  let g = GUN_CACHE.get(key);
  if (g) return g;
  const bld = new SkinBuilder();
  addWeaponParts(bld, m, 0, 0, 0, 0, 0);
  g = bld.build();
  // strip the skin attributes: the pickup is a plain Mesh
  g.deleteAttribute('skinIndex');
  g.deleteAttribute('skinWeight');
  GUN_CACHE.set(key, g);
  return g;
}

// ══════════════════════════════════════════════════════════════════════════════
// materials — three, shared by every soldier in the game. The palette lives in
// the vertex colours, so archetypes cost nothing extra.
// ══════════════════════════════════════════════════════════════════════════════
function getMaterials(ctx) {
  if (MATS) return MATS;
  const lib = ctx && ctx.materials;
  const mk = (name, fallbackColor, rough, metal) => {
    let mat = null;
    if (lib && lib.clone) {
      try { mat = lib.clone(name); } catch (e) { mat = null; }
    }
    if (!mat) {
      mat = new THREE.MeshStandardMaterial({ color: new THREE.Color(fallbackColor) });
    }
    mat.vertexColors = true;
    mat.color.setRGB(1, 1, 1);         // palette comes from vertex colour
    if (rough !== undefined) mat.roughness = rough;
    if (metal !== undefined) mat.metalness = metal;
    mat.envMapIntensity = 0.55;
    mat.name = 'soldier_' + name;
    mat.needsUpdate = true;
    return mat;
  };
  MATS = [
    mk('tarp_fabric', 0x4a4d38, 0.92, 0.0),
    mk('rubber', 0x22231f, 0.78, 0.04),
    mk('gun_metal', 0x2a2b2d, 0.44, 0.72),
  ];
  return MATS;
}

// ══════════════════════════════════════════════════════════════════════════════
// gait solver constants
// ══════════════════════════════════════════════════════════════════════════════
//
// THE ANTI-SKATE CONTRACT
//
// The gait is defined by where the FEET are, not by limb angles, and the foot
// targets are parameterised by the distance the body has travelled. Concretely:
//
//   phase   advances by  moved / (2 * stepLength)      <- distance, never time
//   contact length CL = the ground distance one foot stays planted for
//   duty    = CL / (2 * stepLength)                    <- fraction of the cycle
//
// During contact the target moves BACKWARD in body space at exactly
// CL / (duty * cycleDistance) = 1 metre per metre travelled, so its WORLD
// position is stationary. The foot is planted by construction; there is no
// correction pass and nothing to drift. Legs are then solved with two-bone IK
// onto those targets, which also gives correct knee flexion for free, adapts to
// crouch (the pelvis drops, the knees fold) and adapts to sloped ground (the
// target Y comes from the nav height under each foot).
//
// CL is capped by what the leg can actually reach, so at a run the duty cycle
// falls below 0.5 and a real flight phase appears — which is what running is.
const LEG_LEN = 0.88;          // thigh + shin
const HIP_Y = 0.925;           // rest hip height
const ANKLE_Y = 0.045;         // rest ankle height above the sole
const CL_MAX = 0.80;           // max ground contact length, metres

/**
 * Heel-to-toe ankle rise through the contact phase (u = 0..1). Flat for the
 * first half, then the heel comes up for toe-off — which is also what buys the
 * leg the reach it needs at full extension without the hip having to drop 25 cm.
 */
function ankleRise(u) {
  return 0.012 + 0.150 * smoothstep((u - 0.55) / 0.45);
}

/** Sole pitch through the cycle: toe-up at heel strike, toe-down at toe-off. */
function solePitch(u, inContact) {
  if (inContact) return lerp(-0.14, 0.44, smoothstep(u * 1.2));
  // swing: from toe-off pointed, through neutral, to toe-up ready to strike
  return u < 0.45 ? lerp(0.44, -0.06, smoothstep(u / 0.45))
    : lerp(-0.06, -0.14, smoothstep((u - 0.45) / 0.55));
}

// ══════════════════════════════════════════════════════════════════════════════
// CharacterModel
// ══════════════════════════════════════════════════════════════════════════════

export class CharacterModel {
  constructor(ctx, def) {
    this.ctx = ctx;
    this.def = def;
    const m = def.model;
    this.m = m;
    this.scale = def.scale || 1;

    this.group = new THREE.Group();
    this.group.name = 'soldier_' + def.id;
    this.group.scale.setScalar(this.scale);

    this.rig = new Rig(1);

    const mats = getMaterials(ctx);
    const key0 = m.variant + '|0', key1 = m.variant + '|1';
    let g0 = GEO_CACHE.get(key0);
    if (!g0) { g0 = buildSoldierGeometry(m, 0); GEO_CACHE.set(key0, g0); }
    let g1 = GEO_CACHE.get(key1);
    if (!g1) { g1 = buildSoldierGeometry(m, 1); GEO_CACHE.set(key1, g1); }
    this.triangles = g0.userData.triangles;
    this.trianglesLod1 = g1.userData.triangles;

    this.mesh0 = new THREE.SkinnedMesh(g0, mats);
    this.mesh1 = new THREE.SkinnedMesh(g1, mats);
    this.mesh0.name = 'soldier_lod0';
    this.mesh1.name = 'soldier_lod1';
    this.mesh0.castShadow = true;
    this.mesh0.receiveShadow = true;
    this.mesh1.castShadow = false;
    this.mesh1.receiveShadow = false;
    this.mesh1.visible = false;

    this.group.add(this.mesh0);
    this.group.add(this.mesh1);
    this.mesh0.add(this.rig.root);

    // bind with the group at identity so bindMatrix is identity; three's
    // AttachedBindMode then cancels the group transform every frame for us
    this.group.position.set(0, 0, 0);
    this.group.rotation.set(0, 0, 0);
    this.group.updateMatrixWorld(true);
    const skel = this.rig.buildSkeleton();
    this.mesh0.bind(skel, this.mesh0.matrixWorld);
    this.mesh1.bind(skel, this.mesh1.matrixWorld);

    // ── animation state ────────────────────────────────────────────────────
    this.stride = 0;          // 0..1 gait phase, advanced by DISTANCE
    this.runBlend = 0;
    this.crouch = 0;
    this.breath = ctx && ctx.rng ? ctx.rng() * 10 : Math.random() * 10;
    this.idleT = 0;
    this.glanceT = 4 + (ctx && ctx.rng ? ctx.rng() * 6 : 3);
    this.glanceYaw = 0;
    this.weightShift = 0;
    this.lean = 0;
    this.leanV = 0;
    this.turnShuffle = 0;
    this.recoil = 0;
    this.recoilV = 0;
    this.recoilYaw = 0;
    this.flinch = 0;
    this.flinchDirX = 0;
    this.flinchDirY = 0;
    this.flinchLimb = 0;      // 0 torso, 1 armL, 2 armR, 3 legL, 4 legR, 5 head
    this.aimYaw = 0;
    this.aimPitch = 0;
    this.headYaw = 0;
    this.headPitch = 0;
    this.bobY = 0;
    this.strideLen = 0.74;
    this.contactLen = 0.74;
    this.duty = 0.55;
    this.gaitDrop = 0.062;
    this.bobAmp = 0.03;
    // foot IK targets, body-local (metres, unscaled model space)
    this.footTX = new Float32Array(2);
    this.footTY = new Float32Array(2);
    this.footTZ = new Float32Array(2);
    this.footPitch = new Float32Array(2);
    this.footPlanted = new Uint8Array(2);

    // input block written by Actor each frame (never reallocated)
    this.in = {
      speed: 0,
      moved: 0,
      fwd: 0,
      side: 0,
      crouch: 0,
      weaponUp: 1,
      aim: new THREE.Vector3(),
      hasAim: false,
      look: new THREE.Vector3(),
      hasLook: false,
      yawRate: 0,
      reloadT: -1,
      reloadDur: 2.5,
      throwT: -1,
      vaultT: -1,
      peek: 0,
      cower: 0,
      firing: 0,
      groundL: 0,      // ground height under the left foot, relative to actor feet Y
      groundR: 0,
      lod: 0,
      dead: false,
    };

    // world-space attachment points, refreshed after every pose
    this.muzzle = new THREE.Vector3();
    this.muzzleDir = new THREE.Vector3(0, 0, -1);
    this.eject = new THREE.Vector3();
    this.gripL = new THREE.Vector3();
    this.gripR = new THREE.Vector3();

    this._ragSeg = null;
    this._dead = false;
    this._lodLevel = 0;
    this._accum = 0;
    this._lastPoseT = 0;
  }

  /** Add the soldier to the scene. */
  attach(parent) { parent.add(this.group); return this; }

  setTransform(pos, yaw) {
    this.group.position.copy(pos);
    this.group.rotation.y = yaw;
  }

  /**
   * LOD.  0: full rate, full mesh.  1: half rate, reduced mesh.  2: silhouette
   * only — pose refreshed at ~6 Hz with the aim layer disabled.
   */
  setLOD(level) {
    if (level === this._lodLevel) return;
    this._lodLevel = level;
    const far = level >= 1;
    this.mesh0.visible = !far;
    this.mesh1.visible = far;
    this.mesh0.castShadow = level === 0;
    this.mesh1.castShadow = false;
  }

  // ────────────────────────────────────────────────────────────────────────
  // main animation entry
  // ────────────────────────────────────────────────────────────────────────

  /**
   * @param {number} dt seconds since the last call for THIS model
   */
  update(dt) {
    const s = this.in;
    if (s.dead) return;      // driveFromRagdoll owns the pose now
    if (dt <= 0) dt = 1e-4;
    if (dt > 0.25) dt = 0.25;

    const rig = this.rig;
    rig.clearPose();

    this._advanceGait(dt, s);
    this._layerLocomotion(s);
    this._layerCrouch(dt, s);
    this._layerAdditive(dt, s);
    if (this._lodLevel < 2) {
      this._layerAim(dt, s);
      this._layerHead(dt, s);
    }
    this._layerActions(dt, s);
    this._applyLimits();

    // The upper body is now final, so the hips have a world transform and the
    // leg / arm IK can run against it.
    rig.compose();
    this._layerLegs(s);
    if (this._lodLevel < 2) this._layerArms(s);
    this._refreshAttachments();
  }

  // ── gait phase, driven by distance travelled ────────────────────────────
  _advanceGait(dt, s) {
    const def = this.def;
    const spd = s.speed;
    const runT = clamp01((spd - def.speedWalk * 0.72) / Math.max(0.4, def.speedRun - def.speedWalk * 0.72));
    this.runBlend = damp(this.runBlend, runT, 8, dt);
    this.crouch = damp(this.crouch, clamp01(s.crouch), 9, dt);

    // Stride length is chosen so cadence stays in a human band across the whole
    // speed range; the phase then advances by DISTANCE / (2 * stride). This is
    // the whole trick: feet cannot skate because the swing is parameterised by
    // ground travelled, not by the clock.
    let stride = lerp(def.stepLenWalk, def.stepLenRun, this.runBlend);
    stride = lerp(stride, def.stepLenCrouch, this.crouch);
    this.strideLen = stride;
    // Contact length is capped by what the leg can ACTUALLY reach at its lowest
    // hip height, computed from the rig's own geometry. If we let CL exceed the
    // reach the IK clamps at full extension and the shortfall reappears as skate,
    // so instead the stride shortens and the cadence rises — which is what a
    // human does when they cannot lengthen their step.
    this.gaitDrop = lerp(0.062, 0.100, this.runBlend) * (1 - this.crouch * 0.5);
    this.bobAmp = lerp(0.030, 0.062, this.runBlend) * (1 - this.crouch * 0.45);
    const hipLow = HIP_Y - this.gaitDrop - this.bobAmp - 0.34 * this.crouch;
    const vert = Math.max(0.05, hipLow - (ANKLE_Y + 0.012));
    const reach = LEG_LEN * 0.975;
    const maxHoriz = Math.sqrt(Math.max(0.0025, reach * reach - vert * vert));
    this.contactLen = Math.min(stride * 1.05, 2 * maxHoriz, CL_MAX);
    this.duty = clamp(this.contactLen / (2 * stride), 0.3, 0.68);
    const moved = s.moved > 0 ? s.moved : Math.abs(spd) * dt;
    if (spd > 0.06) {
      this.stride += moved / (2 * stride);
      if (this.stride >= 1) this.stride -= Math.floor(this.stride);
      this.idleT = 0;
    } else {
      // walk the phase to the nearest neutral (feet together) and stop there,
      // so an AI that halts does not freeze mid-stride
      const target = this.stride < 0.25 ? 0 : this.stride < 0.75 ? 0.5 : 1;
      const k = Math.min(1, dt * 6);
      this.stride += (target - this.stride) * k;
      if (this.stride >= 1) this.stride -= 1;
      this.idleT += dt;
    }
  }

  // ── layer 0: locomotion — pelvis/torso drive + FOOT TARGETS ────────────
  _layerLocomotion(s) {
    const rig = this.rig;
    const spd = s.speed;
    const moving = clamp01(spd / Math.max(0.35, this.def.speedWalk * 0.55));
    const stanceX = 0.096 + 0.034 * this.crouch + 0.014 * this.runBlend;
    const gnd = [s.groundL, s.groundR];

    if (moving <= 0.001) {
      this._layerIdle(s, stanceX, gnd);
      return;
    }

    const p = this.stride;
    const CL = this.contactLen;
    const duty = this.duty;
    const liftAmp = lerp(0.095, 0.235, this.runBlend) * (1 - this.crouch * 0.30);

    for (let i = 0; i < 2; i++) {
      let ph = i === 0 ? p : p + 0.5;
      ph -= Math.floor(ph);
      const sgn = i === 0 ? -1 : 1;
      let z, y, pitch, planted;
      if (ph < duty) {
        // ── CONTACT: linear sweep from -CL/2 (ahead of the hips; the model
        // faces -Z) to +CL/2 (behind). The body advances CL over exactly this
        // interval, so the target's WORLD position is stationary. That identity
        // is the anti-skate guarantee — no correction pass, nothing to drift.
        const u = ph / duty;
        z = (u - 0.5) * CL;
        y = ANKLE_Y + ankleRise(u);
        pitch = solePitch(u, true);
        planted = 1;
      } else {
        // ── SWING: fast smooth return from behind to ahead, foot lifted clear.
        const u = (ph - duty) / (1 - duty);
        z = lerp(CL * 0.5, -CL * 0.5, smootherstep(u));
        y = ANKLE_Y + liftAmp * Math.pow(Math.sin(u * Math.PI), 0.8);
        pitch = solePitch(u, false);
        planted = 0;
      }
      // interpolate stance x, plus a touch of cross-over at speed
      this.footTX[i] = sgn * stanceX - sgn * this.runBlend * 0.022;
      this.footTY[i] = gnd[i] + y * (1 - moving * 0) ;
      this.footTZ[i] = z * moving;
      this.footPitch[i] = pitch * moving;
      this.footPlanted[i] = planted;
    }

    // ── pelvis: lowest at double support, highest at mid-stance (getting this
    // phase backwards is what makes procedural walks look like a hydraulic press)
    const bobAmp = this.bobAmp;
    // A standing bind pose has an almost locked knee, so the hip must come DOWN
    // for the leg to reach a 40 cm forward stride at ankle height. Real gait does
    // exactly this; without it the IK clamps at full extension and the residual
    // shortfall shows up as skate.
    this.bobY = -this.gaitDrop - bobAmp * (0.5 + 0.5 * Math.cos(p * TAU * 2)) * moving;
    rig.ty[B.pelvis] += this.bobY * moving;
    const sway = Math.sin(p * TAU) * lerp(0.020, 0.034, this.runBlend) * moving;
    rig.tx[B.pelvis] += sway;
    rig.rz[B.pelvis] += -sway * 1.5;
    const counter = lerp(0.09, 0.22, this.runBlend) * moving;
    rig.ry[B.pelvis] += -Math.sin(p * TAU) * counter;
    rig.rx[B.pelvis] += lerp(0.02, 0.13, this.runBlend) * moving;
    // torso counter-rotates against the pelvis
    rig.ry[B.spine1] += Math.sin(p * TAU) * counter * 0.75;
    rig.ry[B.spine2] += Math.sin(p * TAU) * counter * 0.35;
    rig.rx[B.spine1] += lerp(0.01, 0.09, this.runBlend) * moving;
    rig.rz[B.spine2] += Math.sin(p * TAU * 2) * 0.016 * moving;

    // contralateral arm swing, suppressed while the weapon is shouldered
    const armFree = clamp01(1 - s.weaponUp);
    if (armFree > 0.01) {
      const armAmp = lerp(0.30, 0.68, this.runBlend) * moving * armFree;
      rig.rx[B.clavL] += -Math.sin(p * TAU) * armAmp * 0.18;
      rig.rx[B.clavR] += Math.sin(p * TAU) * armAmp * 0.18;
    }
  }

  // ── idle: weight shifts, occasional glances, feet planted ───────────────
  _layerIdle(s, stanceX, gnd) {
    const rig = this.rig;
    const t = this.idleT;
    // slow weight transfer from one leg to the other every few seconds
    const w = 0.6 * Math.sin(t * 0.42) + 0.4 * Math.sin(t * 0.17 + 1.3);
    this.weightShift = w;
    rig.tx[B.pelvis] += w * 0.020;
    rig.ty[B.pelvis] += -0.014 - Math.abs(w) * 0.010;
    rig.rz[B.pelvis] += -w * 0.055;
    rig.ry[B.spine1] += w * 0.030;
    rig.rz[B.spine1] += w * 0.030;
    // one foot slightly forward and turned out: a relaxed stance, not a mannequin
    for (let i = 0; i < 2; i++) {
      const sgn = i === 0 ? -1 : 1;
      const fwd = (i === 0 ? 1 : -1) * (0.055 + w * 0.030);
      this.footTX[i] = sgn * (stanceX + 0.016);
      this.footTY[i] = gnd[i] + ANKLE_Y;
      this.footTZ[i] = fwd;
      this.footPitch[i] = 0.02;
      this.footPlanted[i] = 1;
    }
    void s;
  }

  // ── legs: two-bone IK onto the gait's foot targets ──────────────────────
  _layerLegs(s) {
    const rig = this.rig;
    const M = this.group.matrixWorld;
    for (let i = 0; i < 2; i++) {
      const thigh = i === 0 ? B.thighL : B.thighR;
      const shin = i === 0 ? B.shinL : B.shinR;
      const foot = i === 0 ? B.footL : B.footR;
      _v.set(this.footTX[i], this.footTY[i], this.footTZ[i]).applyMatrix4(M);
      solveTwoBone(rig, thigh, shin, foot, _v, 1, true);
      // ankle: cancel the accumulated sagittal pitch so the sole tracks the
      // ground, then add the heel-to-toe roll
      rig.rx[foot] = this.footPitch[i] - rig.rx[thigh] - rig.rx[shin];
      rig.ry[foot] = (i === 0 ? -1 : 1) * 0.06;
      rig.rz[foot] = -rig.rz[thigh];
      rig.limit(thigh, -1.4, 2.1, -0.7, 0.7, -0.55, 0.55);
      rig.limit(shin, -2.45, 0.02, -0.2, 0.2, -0.2, 0.2);
      rig.limit(foot, -0.95, 0.95, -0.35, 0.35, -0.45, 0.45);
      rig.applyBone(thigh); rig.applyBone(shin); rig.applyBone(foot);
    }
    rig.bones[B.thighL].updateMatrixWorld(true);
    rig.bones[B.thighR].updateMatrixWorld(true);
    void s;
  }

  // ── layer 1: crouch ────────────────────────────────────────────────────
  _layerCrouch(dt, s) {
    const c = this.crouch;
    if (c < 0.002) return;
    const rig = this.rig;
    // Only the pelvis and spine are posed. The knees fold on their own, because
    // the feet are IK targets and the hips just moved 34 cm closer to them.
    rig.ty[B.pelvis] += -0.34 * c;
    rig.rx[B.pelvis] += 0.30 * c;
    rig.rx[B.spine1] += -0.10 * c;
    rig.rx[B.spine2] += -0.08 * c;
    rig.tz[B.pelvis] += 0.045 * c;
    void dt; void s;
  }

  // ── layer 2: additive (breath, recoil, flinch, turn, lean) ─────────────
  _layerAdditive(dt, s) {
    const rig = this.rig;

    // breathing — amplitude rises when standing still, falls when sprinting
    this.breath += dt * lerp(0.95, 2.4, clamp01(s.speed / this.def.speedRun));
    const br = Math.sin(this.breath * TAU * 0.28);
    const brAmp = lerp(0.030, 0.012, clamp01(s.speed / this.def.speedRun));
    rig.rx[B.spine2] += br * brAmp;
    rig.rx[B.spine1] += br * brAmp * 0.4;
    rig.tz[B.spine2] += br * 0.004;
    rig.rx[B.clavL] += br * 0.026;
    rig.rx[B.clavR] += br * 0.026;

    // recoil: a critically-damped spring kicked once per shot
    if (this.recoil !== 0 || this.recoilV !== 0) {
      const k = 210, c = 22;
      this.recoilV += (-k * this.recoil - c * this.recoilV) * dt;
      this.recoil += this.recoilV * dt;
      if (Math.abs(this.recoil) < 1e-4 && Math.abs(this.recoilV) < 1e-3) { this.recoil = 0; this.recoilV = 0; }
      const r = this.recoil;
      rig.rx[B.weapon] += -r * 0.55;
      rig.ry[B.weapon] += this.recoilYaw * r * 0.5;
      rig.rx[B.spine2] += -r * 0.28;
      rig.rx[B.spine1] += -r * 0.14;
      rig.rx[B.clavR] += -r * 0.30;
      rig.rx[B.clavL] += -r * 0.16;
      rig.rx[B.neck] += r * 0.16;
    }

    // flinch: directional, biased onto the limb that was hit, decaying fast
    if (this.flinch > 0.001) {
      this.flinch = damp(this.flinch, 0, 5.5, dt);
      const f = this.flinch;
      const fx = this.flinchDirX, fy = this.flinchDirY;
      rig.rx[B.spine1] += fy * f * 0.45;
      rig.rz[B.spine1] += -fx * f * 0.40;
      rig.rx[B.spine2] += fy * f * 0.32;
      rig.rz[B.spine2] += -fx * f * 0.30;
      rig.rx[B.neck] += fy * f * 0.35;
      rig.rz[B.neck] += -fx * f * 0.28;
      switch (this.flinchLimb) {
        case 1: rig.rz[B.clavL] += f * 0.5; rig.rx[B.clavL] += -f * 0.35; break;
        case 2: rig.rz[B.clavR] += -f * 0.5; rig.rx[B.clavR] += -f * 0.35; break;
        // a hit leg buckles: drop that hip and let the IK fold the knee
        case 3: rig.rz[B.pelvis] += -f * 0.16; rig.ty[B.pelvis] += -f * 0.055; break;
        case 4: rig.rz[B.pelvis] += f * 0.16; rig.ty[B.pelvis] += -f * 0.055; break;
        case 5: rig.rx[B.neck] += fy * f * 0.9; rig.rz[B.neck] += -fx * f * 0.8; break;
        default: rig.rx[B.pelvis] += fy * f * 0.16; break;
      }
    }

    // turn-in-place shuffle: when the body yaws faster than it walks, plant one
    // foot and pivot on it rather than sliding both
    const yr = s.yawRate;
    this.turnShuffle = damp(this.turnShuffle, clamp(yr * 0.16, -1, 1), 7, dt);
    const ts = this.turnShuffle;
    if (Math.abs(ts) > 0.01 && s.speed < this.def.speedWalk * 0.5) {
      rig.ry[B.pelvis] += -ts * 0.18;
      rig.ry[B.spine1] += ts * 0.08;
      rig.rz[B.spine2] += ts * 0.05;
      rig.ty[B.pelvis] += -Math.abs(ts) * 0.020;
      // pivot foot stays put, the other one steps around: the outside foot slides
      // forward-and-out in body space, which is exactly a turn-in-place shuffle
      const lead = ts > 0 ? 0 : 1;
      this.footTZ[lead] -= Math.abs(ts) * 0.16;
      this.footTX[lead] += ts * 0.075;
      this.footTY[lead] += Math.abs(ts) * 0.030;
      this.footPitch[lead] += Math.abs(ts) * 0.18;
      this.footPlanted[lead] = 0;
    }

    // lean into direction changes (banked, spring-smoothed)
    const wantLean = clamp(-s.side * 0.16 + yr * 0.09, -0.3, 0.3);
    this.leanV += (wantLean - this.lean) * 60 * dt - this.leanV * 9 * dt;
    this.lean += this.leanV * dt;
    rig.rz[B.spine1] += this.lean * 0.55;
    rig.rz[B.pelvis] += this.lean * 0.3;
    rig.rz[B.spine2] += this.lean * 0.35;

    // forward lean proportional to speed — soldiers do not run upright
    const fl = clamp01(s.speed / this.def.speedRun);
    rig.rx[B.spine1] += fl * 0.16;
    rig.rx[B.spine2] += fl * 0.10;

    // peek / lean-out from cover
    if (Math.abs(s.peek) > 0.001) {
      const pk = s.peek;
      rig.rz[B.pelvis] += pk * 0.10;
      rig.rz[B.spine1] += pk * 0.24;
      rig.rz[B.spine2] += pk * 0.20;
      rig.ry[B.spine1] += pk * 0.14;
      rig.tx[B.pelvis] += pk * 0.055;
    }

    // suppressed cower: tuck down, hunch, hug the weapon in
    if (s.cower > 0.001) {
      const cw = s.cower;
      rig.ty[B.pelvis] += -0.14 * cw;
      rig.rx[B.pelvis] += 0.18 * cw;
      rig.rx[B.spine1] += 0.38 * cw;
      rig.rx[B.spine2] += 0.30 * cw;
      rig.rx[B.neck] += 0.34 * cw;
      rig.rz[B.clavL] += 0.34 * cw;
      rig.rz[B.clavR] += -0.34 * cw;
      rig.rx[B.weapon] += 0.30 * cw;
      // feet tuck in under the body; knees fold via IK
      this.footTZ[0] += 0.05 * cw; this.footTZ[1] += 0.05 * cw;
      this.footTX[0] -= 0.02 * cw; this.footTX[1] += 0.02 * cw;
    }
  }

  // ── layer 3: aim ───────────────────────────────────────────────────────
  _layerAim(dt, s) {
    const rig = this.rig;
    if (!s.hasAim) {
      // low ready: weapon dropped and canted, arms still on it
      this.aimYaw = damp(this.aimYaw, 0, 6, dt);
      this.aimPitch = damp(this.aimPitch, 0.34, 6, dt);
      rig.rx[B.weapon] += this.aimPitch;
      rig.rx[B.clavR] += 0.1;
      rig.rx[B.spine2] += 0.06;
      return;
    }
    // desired direction from the weapon bone toward the aim point, expressed
    // relative to the body's facing
    const g = this.group;
    _v.copy(s.aim).sub(g.position);
    const bodyYaw = g.rotation.y;
    // rotate into body space (inverse yaw)
    const cy = Math.cos(-bodyYaw), sy = Math.sin(-bodyYaw);
    const lx = _v.x * cy + _v.z * sy;
    const lz = -_v.x * sy + _v.z * cy;
    const ly = _v.y - 1.28 * this.scale;
    const horiz = Math.sqrt(lx * lx + lz * lz) || 1e-4;
    // model faces -Z, so a target dead ahead has lz < 0 and yaw 0
    const wantYaw = Math.atan2(-lx, -lz);
    const wantPitch = -Math.atan2(ly, horiz);

    const rate = lerp(9, 16, s.firing);
    this.aimYaw = this.aimYaw + wrapAngle(wantYaw - this.aimYaw) * Math.min(1, dt * rate);
    this.aimPitch = damp(this.aimPitch, wantPitch, rate, dt);

    const ay = clamp(this.aimYaw, -1.15, 1.15);
    const ap = clamp(this.aimPitch, -0.95, 0.95);
    const up = clamp01(s.weaponUp);

    // distribute the yaw down the spine, then let the shoulders finish it.
    // Hard per-joint limits are what stop the "possessed spine" look.
    rig.ry[B.pelvis] += clamp(ay * 0.16, -0.22, 0.22) * up;
    rig.ry[B.spine1] += clamp(ay * 0.30, -0.42, 0.42) * up;
    rig.ry[B.spine2] += clamp(ay * 0.34, -0.46, 0.46) * up;
    rig.ry[B.weapon] += clamp(ay * 0.24, -0.40, 0.40) * up;
    // pitch: mostly weapon + upper spine, a touch of clavicle
    rig.rx[B.spine1] += clamp(-ap * 0.16, -0.24, 0.24) * up;
    rig.rx[B.spine2] += clamp(-ap * 0.22, -0.30, 0.30) * up;
    rig.rx[B.weapon] += clamp(ap * 0.92, -0.95, 0.95) * up;
    rig.rz[B.spine2] += clamp(ay * 0.10, -0.14, 0.14) * up;
    // shoulder the weapon: clavicles come up and forward
    rig.rx[B.clavR] += 0.16 * up;
    rig.rx[B.clavL] += 0.10 * up;
    rig.rz[B.clavR] += -0.06 * up;
    rig.rz[B.clavL] += 0.06 * up;
    // weapon cant — nobody holds a rifle perfectly level
    rig.rz[B.weapon] += 0.06 * up;

    // aim micro-sway so a holding soldier is never statue-still
    const n = noise1(this.breath * 1.7);
    const n2 = noise1(this.breath * 1.31 + 17.3);
    rig.ry[B.weapon] += n * 0.014 * up;
    rig.rx[B.weapon] += n2 * 0.011 * up;
  }

  // ── layer 4: head look-at (faster, tighter) ────────────────────────────
  _layerHead(dt, s) {
    const rig = this.rig;
    let wantYaw = 0, wantPitch = 0;
    if (s.hasLook) {
      const g = this.group;
      _v.copy(s.look).sub(g.position);
      const bodyYaw = g.rotation.y;
      const cy = Math.cos(-bodyYaw), sy = Math.sin(-bodyYaw);
      const lx = _v.x * cy + _v.z * sy;
      const lz = -_v.x * sy + _v.z * cy;
      const ly = _v.y - 1.60 * this.scale;
      const horiz = Math.sqrt(lx * lx + lz * lz) || 1e-4;
      wantYaw = Math.atan2(-lx, -lz);
      wantPitch = -Math.atan2(ly, horiz);
      // the spine already delivered part of the yaw; the head only makes up the rest
      wantYaw -= this.aimYaw * 0.62;
    } else if (this.idleT > 0.4) {
      // idle glances: look somewhere else every few seconds
      this.glanceT -= dt;
      if (this.glanceT <= 0) {
        this.glanceT = 2.6 + noise1(this.idleT * 3.1) * 3.4 + 2;
        this.glanceYaw = noise1(this.idleT * 7.7) * 0.85;
      }
      wantYaw = this.glanceYaw;
      wantPitch = noise1(this.idleT * 0.6) * 0.09;
    }
    wantYaw = clamp(wantYaw, -1.0, 1.0);
    wantPitch = clamp(wantPitch, -0.62, 0.55);
    this.headYaw = this.headYaw + wrapAngle(wantYaw - this.headYaw) * Math.min(1, dt * 13);
    this.headPitch = damp(this.headPitch, wantPitch, 13, dt);
    // split across neck and head so the neck does not hinge like a door
    rig.ry[B.neck] += this.headYaw * 0.42;
    rig.rx[B.neck] += this.headPitch * 0.42;
    rig.ry[B.head] += this.headYaw * 0.58;
    rig.rx[B.head] += this.headPitch * 0.58;
    rig.rz[B.head] += -this.headYaw * 0.10;
  }

  // ── layer 5: scripted actions ──────────────────────────────────────────
  _layerActions(dt, s) {
    const rig = this.rig;

    // RELOAD — support hand leaves the handguard, strips the mag, returns.
    // `reloadT` is 0..1 through the reload; the IK target is moved in _layerArms.
    if (s.reloadT >= 0) {
      const t = clamp01(s.reloadT);
      // weapon canted in toward the body, muzzle up slightly
      const w = Math.sin(Math.min(1, t * 1.35) * Math.PI);
      rig.rz[B.weapon] += w * 0.34;
      rig.rx[B.weapon] += w * -0.22;
      rig.ry[B.weapon] += w * 0.20;
      rig.rx[B.spine2] += w * 0.10;
      rig.ry[B.spine1] += w * 0.10;
      rig.rx[B.neck] += w * 0.22;      // glances down at the magwell
      // bolt-slap snap at the end
      if (t > 0.86) {
        const k = (t - 0.86) / 0.14;
        rig.rx[B.spine2] += Math.sin(k * Math.PI) * -0.06;
      }
    }

    // GRENADE THROW — 0..1: wind up over the shoulder, snap forward.
    if (s.throwT >= 0) {
      const t = clamp01(s.throwT);
      const wind = smoothstep(clamp01(t / 0.55));
      const rel = smoothstep(clamp01((t - 0.55) / 0.25));
      const follow = smoothstep(clamp01((t - 0.8) / 0.2));
      // torso coils then uncoils
      rig.ry[B.spine1] += (wind * 0.34 - rel * 0.42) * (1 - follow * 0.4);
      rig.ry[B.spine2] += (wind * 0.26 - rel * 0.34) * (1 - follow * 0.4);
      rig.rx[B.spine1] += -wind * 0.20 + rel * 0.26;
      rig.rz[B.spine1] += wind * 0.10 - rel * 0.12;
      // right arm cocks back past the ear then whips over
      rig.rx[B.clavR] += -wind * 0.30 + rel * 0.20;
      rig.rz[B.clavR] += -wind * 0.34;
      // the weapon drops to the support hand only
      rig.rx[B.weapon] += wind * 0.5;
      rig.rz[B.weapon] += -wind * 0.3;
      rig.rx[B.neck] += -wind * 0.14;
    }

    // VAULT — 0..1: crouch, plant, tuck, extend.
    if (s.vaultT >= 0) {
      const t = clamp01(s.vaultT);
      const rise = Math.sin(Math.min(1, t * 1.1) * Math.PI);
      rig.rx[B.spine1] += rise * 0.55;
      rig.rx[B.spine2] += rise * 0.28;
      rig.rx[B.weapon] += rise * 0.6;
      rig.rz[B.weapon] += rise * 0.4;
      rig.ty[B.pelvis] += -rise * 0.06;
      // lead leg tucks high and forward, trail leg trails: reads as a vault
      this.footTZ[0] -= rise * 0.34; this.footTY[0] += rise * 0.52;
      this.footTZ[1] += rise * 0.22; this.footTY[1] += rise * 0.16;
      this.footPitch[0] += rise * 0.4; this.footPitch[1] += rise * 0.5;
      this.footPlanted[0] = 0; this.footPlanted[1] = 0;
    }
    void dt;
  }

  /** Joint limits, applied once after every layer has contributed. */
  _applyLimits() {
    const rig = this.rig;
    const P = Math.PI;
    rig.limit(B.pelvis, -0.5, 0.6, -0.6, 0.6, -0.4, 0.4);
    rig.limit(B.spine1, -0.75, 0.9, -0.7, 0.7, -0.45, 0.45);
    rig.limit(B.spine2, -0.65, 0.8, -0.7, 0.7, -0.45, 0.45);
    rig.limit(B.neck, -0.7, 0.7, -0.8, 0.8, -0.5, 0.5);
    rig.limit(B.head, -0.6, 0.6, -0.85, 0.85, -0.4, 0.4);
    rig.limit(B.clavL, -0.6, 0.6, -0.4, 0.4, -0.6, 0.7);
    rig.limit(B.clavR, -0.6, 0.6, -0.4, 0.4, -0.7, 0.6);
    rig.limit(B.thighL, -1.3, 2.0, -0.6, 0.6, -0.7, 0.5);
    rig.limit(B.thighR, -1.3, 2.0, -0.6, 0.6, -0.5, 0.7);
    rig.limit(B.shinL, -2.5, 0.05, -0.2, 0.2, -0.2, 0.2);
    rig.limit(B.shinR, -2.5, 0.05, -0.2, 0.2, -0.2, 0.2);
    rig.limit(B.footL, -0.9, 0.9, -0.3, 0.3, -0.3, 0.3);
    rig.limit(B.footR, -0.9, 0.9, -0.3, 0.3, -0.3, 0.3);
    rig.limit(B.weapon, -1.35, 1.35, -0.9, 0.9, -0.9, 0.9);
    void P;
  }

  // ── layer 6: arm IK onto the weapon grips ──────────────────────────────
  _layerArms(s) {
    const rig = this.rig;
    const wb = rig.bones[B.weapon];
    wb.updateWorldMatrix(true, false);
    const M = wb.matrixWorld;

    // right hand -> pistol grip (or cocked back during a throw)
    _v.set(GRIP_R[0], GRIP_R[1], GRIP_R[2]).applyMatrix4(M);
    if (s.throwT >= 0) {
      const t = clamp01(s.throwT);
      const wind = smoothstep(clamp01(t / 0.55));
      const rel = smoothstep(clamp01((t - 0.55) / 0.3));
      // behind the ear, then out in front, in world space via the body frame
      const g = this.group;
      const yaw = g.rotation.y;
      const fx = -Math.sin(yaw), fz = -Math.cos(yaw);
      const rx = Math.cos(yaw), rz = -Math.sin(yaw);
      const back = lerp(0, -0.30, wind) + lerp(0, 0.75, rel);
      const up = lerp(0, 0.36, wind) - lerp(0, 0.18, rel);
      _v.copy(g.position);
      _v.x += rx * 0.20 * this.scale + fx * back;
      _v.y += (1.44 + up) * this.scale;
      _v.z += rz * 0.20 * this.scale + fz * back;
      this.throwHand = true;
    } else {
      this.throwHand = false;
    }
    this.gripR.copy(_v);
    solveTwoBone(rig, B.upperArmR, B.lowerArmR, B.handR, _v, -1);
    rig.applyBone(B.upperArmR); rig.applyBone(B.lowerArmR);

    // left hand -> handguard, or the magwell mid-reload
    _v2.set(GRIP_L[0], GRIP_L[1], GRIP_L[2]);
    if (s.reloadT >= 0) {
      const t = clamp01(s.reloadT);
      // 0-0.30 reach to magwell, 0.30-0.50 pull out & down, 0.50-0.80 new mag in,
      // 0.80-1.0 back to the handguard
      let mx, my, mz;
      if (t < 0.30) {
        const k = smoothstep(t / 0.30);
        mx = lerp(GRIP_L[0], MAGWELL[0], k);
        my = lerp(GRIP_L[1], MAGWELL[1], k);
        mz = lerp(GRIP_L[2], MAGWELL[2], k);
      } else if (t < 0.52) {
        const k = smoothstep((t - 0.30) / 0.22);
        mx = MAGWELL[0] - k * 0.10;
        my = MAGWELL[1] - k * 0.28;
        mz = MAGWELL[2] + k * 0.06;
      } else if (t < 0.80) {
        const k = smoothstep((t - 0.52) / 0.28);
        mx = lerp(MAGWELL[0] - 0.10, MAGWELL[0], k);
        my = lerp(MAGWELL[1] - 0.28, MAGWELL[1] - 0.02, k);
        mz = lerp(MAGWELL[2] + 0.06, MAGWELL[2], k);
      } else {
        const k = smoothstep((t - 0.80) / 0.20);
        mx = lerp(MAGWELL[0], GRIP_L[0], k);
        my = lerp(MAGWELL[1] - 0.02, GRIP_L[1], k);
        mz = lerp(MAGWELL[2], GRIP_L[2], k);
      }
      _v2.set(mx, my, mz);
    }
    _v2.applyMatrix4(M);
    this.gripL.copy(_v2);
    solveTwoBone(rig, B.upperArmL, B.lowerArmL, B.handL, _v2, -1);
    rig.applyBone(B.upperArmL); rig.applyBone(B.lowerArmL);

    // hands: roll to wrap the grips (cheap fixed offsets, read fine)
    rig.rx[B.handR] = -0.55; rig.ry[B.handR] = -0.25; rig.rz[B.handR] = 0.12;
    rig.rx[B.handL] = -0.75; rig.ry[B.handL] = 0.30; rig.rz[B.handL] = -0.18;
    rig.applyBone(B.handR); rig.applyBone(B.handL);
    rig.bones[B.clavL].updateMatrixWorld(true);
    rig.bones[B.clavR].updateMatrixWorld(true);
  }

  /** Refresh world-space muzzle / eject / grip points after the pose is final. */
  _refreshAttachments() {
    const wb = this.rig.bones[B.weapon];
    const M = wb.matrixWorld;
    this.muzzle.set(MUZZLE[0], MUZZLE[1], MUZZLE[2]).applyMatrix4(M);
    this.eject.set(EJECT[0], EJECT[1], EJECT[2]).applyMatrix4(M);
    _v3.set(MUZZLE[0], MUZZLE[1], MUZZLE[2] - 1).applyMatrix4(M);
    this.muzzleDir.copy(_v3).sub(this.muzzle).normalize();
  }

  // ────────────────────────────────────────────────────────────────────────
  // one-shot animation triggers
  // ────────────────────────────────────────────────────────────────────────

  /** Kick the recoil spring. `power` ~ 0.05 (SMG) .. 0.30 (DMR). */
  kickRecoil(power, yawSign) {
    this.recoilV -= power * 26;
    this.recoilYaw = yawSign || (this.recoilYaw >= 0 ? -1 : 1);
  }

  /**
   * Directional flinch.
   * @param {THREE.Vector3} dirWorld travel direction of the incoming round
   * @param {string} region hitbox name
   * @param {number} power 0..1
   */
  kickFlinch(dirWorld, region, power) {
    const yaw = this.group.rotation.y;
    const cy = Math.cos(-yaw), sy = Math.sin(-yaw);
    const lx = dirWorld.x * cy + dirWorld.z * sy;
    const lz = -dirWorld.x * sy + dirWorld.z * cy;
    // the body is pushed the way the bullet travels; -Z is its own forward
    this.flinchDirX = clamp(lx, -1, 1);
    this.flinchDirY = clamp(-lz, -1, 1) * 0.8 + clamp(dirWorld.y, -1, 1) * 0.2;
    this.flinch = Math.min(1, this.flinch + clamp01(power));
    this.flinchLimb =
      region === 'armL' ? 1 : region === 'armR' ? 2 :
      region === 'legL' ? 3 : region === 'legR' ? 4 :
      (region === 'head' || region === 'neck') ? 5 : 0;
  }

  // ────────────────────────────────────────────────────────────────────────
  // death / ragdoll hand-off
  // ────────────────────────────────────────────────────────────────────────

  /**
   * Drive the SAME SkinnedMesh from a Ragdoll. No mesh swap, no pop: the
   * ragdoll's segment orientations are written onto the bones as absolute world
   * quaternions and the rig converts them into parent-local space.
   */
  driveFromRagdoll(ragdoll) {
    if (!ragdoll || !ragdoll.segments) return;
    if (!this._ragSeg) {
      this._ragSeg = Object.create(null);
      for (let i = 0; i < ragdoll.segments.length; i++) {
        this._ragSeg[ragdoll.segments[i].name] = ragdoll.segments[i];
      }
    }
    const S = this._ragSeg;
    const rig = this.rig;
    const g = this.group;

    // the corpse group must be axis-aligned so the world quaternions land
    // straight onto the bones
    g.rotation.set(0, 0, 0);
    const torso = S.torso;
    if (torso) {
      // pelvis particle = torso segment start
      g.position.set(torso.a.x, torso.a.y - 0.98 * this.scale, torso.a.z);
    }
    g.updateMatrixWorld(true);

    rig.clearPose();
    const setSeg = (boneI, seg, flip) => {
      if (!seg) return;
      _q.copy(seg.quaternion);
      if (flip) _q.multiply(_qFlip);
      rig.setWorldQuat(boneI, _q.x, _q.y, _q.z, _q.w);
    };
    setSeg(B.pelvis, S.torso, false);
    setSeg(B.neck, S.head, false);
    setSeg(B.upperArmL, S.upperArmL, true);
    setSeg(B.lowerArmL, S.lowerArmL, true);
    setSeg(B.upperArmR, S.upperArmR, true);
    setSeg(B.lowerArmR, S.lowerArmR, true);
    setSeg(B.thighL, S.upperLegL, true);
    setSeg(B.shinL, S.lowerLegL, true);
    setSeg(B.thighR, S.upperLegR, true);
    setSeg(B.shinR, S.lowerLegR, true);
    // the weapon bone keeps the last live pose but drops out of the hands
    rig.rx[B.weapon] = 0.5;
    rig.compose();
    void _q2;
  }

  /**
   * Scripted collapse, for when the physics ragdoll pool is full.
   *
   * The pool is finite by design (ragdolls are the expensive part of dying), so
   * some soldiers get none — and a soldier with no ragdoll and no fallback stays
   * frozen upright in its last live pose, which is the ugliest artefact this
   * system can produce. This folds them into a heap over ~0.9 s: knees buckle,
   * torso pitches, arms go slack, and the body drops and rolls onto its side.
   *
   * @param {number} t     seconds since death
   * @param {number} dirX  lateral component of the killing shot, -1..1
   * @param {number} groundY world Y of the ground under the body
   */
  collapse(t, dirX, groundY) {
    const rig = this.rig;
    const k = clamp01(t / 0.9);
    const e = smootherstep(k);
    const settle = smoothstep(clamp01((t - 0.55) / 0.9));
    const sx = dirX === undefined ? 0.4 : (dirX >= 0 ? Math.max(0.25, dirX) : Math.min(-0.25, dirX));
    rig.clearPose();
    // hips drop to the floor; the whole body rolls onto its side
    rig.ty[B.pelvis] = -0.80 * e;
    rig.rx[B.pelvis] = 0.55 * e + 0.25 * settle;
    rig.rz[B.pelvis] = sx * 1.15 * e;
    rig.ry[B.pelvis] = sx * 0.35 * e;
    rig.rx[B.spine1] = 0.42 * e - 0.20 * settle;
    rig.rz[B.spine1] = sx * 0.30 * e;
    rig.rx[B.spine2] = 0.30 * e;
    rig.rx[B.neck] = 0.55 * e;
    rig.rz[B.neck] = sx * 0.42 * e;
    rig.rx[B.head] = 0.30 * e;
    // arms go completely slack, flung outward
    rig.rx[B.clavL] = -0.25 * e; rig.rz[B.clavL] = 0.45 * e;
    rig.rx[B.clavR] = -0.25 * e; rig.rz[B.clavR] = -0.45 * e;
    rig.rx[B.upperArmL] = 0.35 * e; rig.rz[B.upperArmL] = -0.55 * e;
    rig.rx[B.upperArmR] = 0.35 * e; rig.rz[B.upperArmR] = 0.55 * e;
    rig.rx[B.lowerArmL] = -0.65 * e; rig.rx[B.lowerArmR] = -0.55 * e;
    // legs buckle and splay
    rig.rx[B.thighL] = 1.05 * e; rig.rz[B.thighL] = -0.30 * e;
    rig.rx[B.thighR] = 0.80 * e; rig.rz[B.thighR] = 0.38 * e;
    rig.rx[B.shinL] = -1.55 * e;
    rig.rx[B.shinR] = -1.10 * e;
    rig.rx[B.footL] = 0.45 * e; rig.rx[B.footR] = 0.35 * e;
    // the weapon drops out of the hands
    rig.rx[B.weapon] = 0.9 * e; rig.rz[B.weapon] = -0.7 * e;
    rig.compose();
    if (groundY !== undefined) this.group.position.y = groundY;
    this._refreshAttachments();
    return k >= 1;
  }

  /** Sink + shrink a settled corpse. `t` is 0..1 through the removal. */
  sink(t) {
    const k = clamp01(t);
    this.group.position.y -= k * k * 0.008;
    const sc = this.scale * (1 - k * 0.12);
    this.group.scale.setScalar(sc);
    if (k >= 1) this.group.visible = false;
  }

  /** Pickup geometry for the weapon this soldier drops. */
  pickupGeometry() { return buildPickupGeometry(this.m); }
  pickupMaterial() { return getMaterials(this.ctx)[SLOT_HARD]; }

  dispose() {
    if (this.group.parent) this.group.parent.remove(this.group);
    this.rig.dispose();
    // geometry and materials are shared and cached: never disposed per instance
    this.mesh0 = null;
    this.mesh1 = null;
    this._ragSeg = null;
  }
}

/** Release the shared caches (level teardown only). */
export function disposeCharacterCaches() {
  for (const g of GEO_CACHE.values()) g.dispose();
  GEO_CACHE.clear();
  for (const g of GUN_CACHE.values()) g.dispose();
  GUN_CACHE.clear();
  if (MATS) { for (const m of MATS) m.dispose(); MATS = null; }
}

export { GEO_CACHE as _characterGeometryCache };

// src/vfx/effects/Shells.js — ejected brass.
//
// Casings are pooled rigid bodies, not particles: they must BOUNCE, spin, and
// come to rest on the floor where the player can see them accumulate. A casing
// that fades out mid-air is a tell.
//
// One `InstancedMesh` of a brass cylinder holds all of them (one draw call for
// 40 casings). Each pool slot owns a proxy `Object3D` that PhysicsSystem writes
// the interpolated transform into; we read it back into the instance matrix.
//
// A `casing:bounce` event is emitted on each significant impact so AudioSystem
// can play the tink without VFX knowing anything about audio.

import * as THREE from 'three';
import { MASK } from '../../world/Physics.js';

const _m4 = new THREE.Matrix4();
const _scl = new THREE.Vector3(1, 1, 1);
const _zero = new THREE.Vector3(0, 0, 0);
const _fwd = new THREE.Vector3();
const _right = new THREE.Vector3();
const _up = new THREE.Vector3();
const _pos = new THREE.Vector3();
const _vel = new THREE.Vector3();

export class Shells {
  constructor(ctx, scene, cap = 40) {
    this.ctx = ctx;
    this.scene = scene;
    this.cap = cap;
    this.slots = [];
    this.mesh = null;
    this._geo = null;
    this._mat = null;
    this._bounceEvent = {
      position: new THREE.Vector3(),
      speed: 0,
      surface: 'concrete',
      sound: 'casing_metal',
    };
    // Deferred ejections (casing `delay`). Preallocated: nothing here allocates.
    this.queue = [];
    for (let i = 0; i < 8; i++) {
      this.queue.push({ active: false, t: 0, at: 0, m: new THREE.Matrix4(), def: null });
    }
    this._onRemoved = (body) => {
      const slot = body?.userData;
      if (!slot || slot.body !== body) return;
      slot.body = null;
      if (!this.mesh) return;
      _m4.identity().scale(_zero);
      this.mesh.setMatrixAt(slot.slot, _m4);
      this.mesh.instanceMatrix.needsUpdate = true;
    };
  }

  init() {
    // A 9 mm-ish case: 8.5 mm across, 19 mm long, tapered, with a rim. Cheap
    // geometry (8 radial segments) because it is 2 cm long on screen.
    const geo = new THREE.CylinderGeometry(0.0042, 0.0047, 0.019, 8, 1, false);
    // lie it along +Z so the body's quaternion tumbles it naturally
    geo.rotateX(Math.PI * 0.5);
    this._geo = geo;

    let mat = null;
    if (this.ctx?.materials?.get) {
      try {
        mat = this.ctx.materials.get('metal_brushed');
      } catch (e) {
        mat = null;
      }
    }
    if (!mat) {
      mat = new THREE.MeshStandardMaterial({ color: 0xb08a3c, roughness: 0.34, metalness: 0.95 });
      this._mat = mat;
    }

    const mesh = new THREE.InstancedMesh(geo, mat, this.cap);
    mesh.name = 'vfx.shells';
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    mesh.frustumCulled = false;
    mesh.castShadow = false;
    mesh.receiveShadow = true;
    mesh.count = this.cap;
    for (let i = 0; i < this.cap; i++) {
      _m4.identity().scale(_zero);
      mesh.setMatrixAt(i, _m4);
      this.slots.push({
        slot: i,
        body: null,
        proxy: new THREE.Object3D(),
        prevSpeed: 0,
        lastTink: 0,
        sx: 1,
        sy: 1,
        sz: 1,
        audio: 'casing_metal',
      });
      this.slots[i].proxy.matrixAutoUpdate = false;
    }
    mesh.instanceMatrix.needsUpdate = true;
    this.scene.add(mesh);
    this.mesh = mesh;
    this._t = 0;
  }

  _free() {
    for (let i = 0; i < this.slots.length; i++) if (!this.slots[i].body) return this.slots[i];
    const phys = this.ctx?.physics;
    // Oldest-first: slot 0 is not necessarily oldest, so pick by body age.
    let best = null;
    let bestAge = -1;
    for (let i = 0; i < this.slots.length; i++) {
      const s = this.slots[i];
      if (s.body && s.body.age > bestAge) {
        bestAge = s.body.age;
        best = s;
      }
    }
    if (best?.body && phys?.removeBody) phys.removeBody(best.body);
    if (best) best.body = null;
    return best || this.slots[0];
  }

  /**
   * Queue an ejection.
   *
   * @param {THREE.Matrix4} matrix  ejection-port transform in WORLD space.
   *        +X is the ejection direction (to the shooter's right), -Z forward.
   * @param {object} [def]  the weapon's casing definition. Both the schema used
   *        by `src/weapons/definitions.js`
   *        (`{ eject, size:[rx,ry,len], mass, surface, speed, spreadAngle, spin,
   *            delay, up, out, audio }`)
   *        and the simpler `{ ejectSpeed, ejectUp, scale }` form are accepted.
   */
  eject(matrix, def) {
    if (!matrix || !this.mesh) return;
    if (def && def.eject === false) return;
    // `delay` exists because brass leaves the port a few milliseconds after the
    // shot, not on the same frame as the muzzle flash. It is a small detail that
    // is very visible when you watch the ejection port in ADS.
    const delay = def?.delay ?? 0;
    if (delay > 0.0005) {
      const q = this._queueSlot();
      if (!q) return;
      q.active = true;
      q.t = 0;
      q.at = delay;
      q.m.copy(matrix);
      q.def = def || null;
      return;
    }
    this._spawn(matrix, def);
  }

  _queueSlot() {
    for (let i = 0; i < this.queue.length; i++) if (!this.queue[i].active) return this.queue[i];
    return null;
  }

  _spawn(matrix, def) {
    const rng = this.ctx?.rng;
    const phys = this.ctx?.physics;
    if (!rng || !phys?.acquireBody) return;

    const e = matrix.elements;
    _right.set(e[0], e[1], e[2]).normalize();
    _up.set(e[4], e[5], e[6]).normalize();
    _fwd.set(-e[8], -e[9], -e[10]).normalize();
    _pos.set(e[12], e[13], e[14]);

    const slot = this._free();
    if (!slot) return;

    // `speed` is the ejection speed; `out` and `up` are fractions of it, which is
    // how the weapon definitions express the port geometry.
    const base = (def?.speed ?? def?.ejectSpeed ?? 2.9) * (0.8 + rng() * 0.42);
    const out = def?.out ?? 1.0;
    const upF = def?.up !== undefined ? def.up : (def?.ejectUp ?? 1.9) / Math.max(0.1, base);
    const spread = def?.spreadAngle ?? 0.30;

    _vel
      .copy(_right).multiplyScalar(base * out)
      .addScaledVector(_up, base * upF)
      .addScaledVector(_fwd, rng.gauss(0, 0.5));
    // Cone jitter so a burst does not eject five casings along one line.
    _vel.x += rng.gauss(0, spread) * base * 0.5;
    _vel.y += rng.gauss(0, spread) * base * 0.3;
    _vel.z += rng.gauss(0, spread) * base * 0.5;

    const size = def?.size;
    const len = size ? size[2] : 0.019;
    const rad = size ? Math.max(size[0], size[1]) : 0.0045;
    const mass = def?.mass ?? 0.011;
    const spin = def?.spin ?? 28;

    const body = phys.acquireBody();
    // Modelled as a small sphere: a cylinder contact model for a 2 cm object is
    // wasted solver time, and the visual mesh tumbles regardless. The radius is
    // the case's bounding radius so it rests at a plausible height.
    body.setSphere(Math.max(0.004, len * 0.4), mass);
    body.position.copy(_pos).addScaledVector(_right, 0.02);
    body.velocity.copy(_vel);
    // Casings tumble hard as they leave — very visible in ADS.
    body.angular.set(rng.gauss(0, spin), rng.gauss(0, spin), rng.gauss(0, spin));
    body.restitution = 0.46;
    body.friction = 0.38;
    body.rollFriction = 0.16;
    body.linearDamping = 0.03;
    body.angularDamping = 0.10;
    body.surface = def?.surface || 'metal';
    body.kind = 'casing';
    body.persistent = false;
    body.collideBodies = false;
    body.lifetime = 26;
    body.mask = MASK.DEBRIS;
    body.userData = slot;
    body.onRemoved = this._onRemoved;
    body.mesh = slot.proxy;

    slot.body = body;
    slot.prevSpeed = _vel.length();
    slot.lastTink = 0;
    // Non-uniform: the base mesh is a 4.5 mm x 19 mm case, so a 12 gauge hull or a
    // .338 case reads at the right size instead of every weapon dropping 9 mm.
    slot.sx = rad / 0.0045;
    slot.sy = rad / 0.0045;
    slot.sz = len / 0.019;
    slot.audio = def?.audio || 'casing_metal';
    phys.addBody(body);
  }

  update(dt) {
    if (!this.mesh) return;
    this._t += dt;
    const events = this.ctx?.events;

    for (let i = 0; i < this.queue.length; i++) {
      const q = this.queue[i];
      if (!q.active) continue;
      q.t += dt;
      if (q.t < q.at) continue;
      q.active = false;
      this._spawn(q.m, q.def);
      q.def = null;
    }

    let dirty = false;
    for (let i = 0; i < this.slots.length; i++) {
      const s = this.slots[i];
      const b = s.body;
      if (!b) continue;

      const p = s.proxy;
      _scl.set(s.sx, s.sy, s.sz);
      _m4.compose(p.position, p.quaternion, _scl);
      this.mesh.setMatrixAt(s.slot, _m4);
      dirty = true;

      // PhysicsSystem does not expose contact callbacks, so detect a bounce from
      // the velocity discontinuity. Rate-limited per casing so a casing rolling
      // on concrete does not machine-gun the audio system.
      const sp = b.velocity.length();
      const drop = s.prevSpeed - sp;
      s.prevSpeed = sp;
      if (drop > 0.75 && this._t - s.lastTink > 0.06 && !b.sleeping) {
        s.lastTink = this._t;
        if (events?.emit) {
          this._bounceEvent.position.copy(b.position);
          this._bounceEvent.speed = drop;
          this._bounceEvent.surface = b.surface || 'concrete';
          this._bounceEvent.sound = s.audio;
          events.emit('casing:bounce', this._bounceEvent);
        }
      }
    }
    if (dirty) this.mesh.instanceMatrix.needsUpdate = true;
  }

  clear() {
    const phys = this.ctx?.physics;
    for (let i = 0; i < this.queue.length; i++) {
      this.queue[i].active = false;
      this.queue[i].def = null;
    }
    for (let i = 0; i < this.slots.length; i++) {
      const s = this.slots[i];
      if (s.body && phys?.removeBody) phys.removeBody(s.body);
      s.body = null;
      _m4.identity().scale(_zero);
      this.mesh?.setMatrixAt(s.slot, _m4);
    }
    if (this.mesh) this.mesh.instanceMatrix.needsUpdate = true;
  }

  dispose() {
    this.clear();
    if (this.mesh) {
      this.scene.remove(this.mesh);
      this.mesh.dispose();
    }
    this._geo?.dispose();
    this._mat?.dispose();
  }
}

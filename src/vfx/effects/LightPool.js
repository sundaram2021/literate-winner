// src/vfx/effects/LightPool.js — pooled dynamic point lights for muzzle flashes,
// explosions and impact sparks.
//
// This is the single highest-value item in the whole VFX budget. A muzzle flash
// that does not light the wall beside you reads as a decal glued to the screen;
// the same flash with a 40 ms point light reads as a detonation happening in the
// room. Same for explosions.
//
// IMPORTANT IMPLEMENTATION DETAIL: the lights are added to the scene ONCE at
// construction and never removed, and they are never toggled with `.visible`.
// Three.js rebuilds every material's shader program when the light *count*
// changes, and `visible = false` removes a light from the count. Toggling that
// per shot would recompile the world's entire material set several times a
// second. So idle lights sit in the scene with `intensity = 0` — one fixed
// program permutation, paid once at boot.

import * as THREE from 'three';

const CURVE_LINEAR = 0;
const CURVE_SPIKE = 1;

class Slot {
  constructor(light) {
    this.light = light;
    this.active = false;
    this.t = 0;
    this.duration = 1;
    this.peak = 0;
    this.priority = 0;
    this.curve = CURVE_SPIKE;
    this.decayHold = 0;
  }
}

export class LightPool {
  /**
   * @param {THREE.Scene} scene
   * @param {number} count   fixed number of lights (drives one shader permutation)
   * @param {string} tag
   */
  constructor(scene, count, tag = 'vfx') {
    this.scene = scene;
    this.slots = [];
    for (let i = 0; i < count; i++) {
      const l = new THREE.PointLight(0xffffff, 0, 10, 2);
      l.name = tag + '.dynLight' + i;
      l.castShadow = false;
      l.intensity = 0;
      scene.add(l);
      this.slots.push(new Slot(l));
    }
    this._enabled = true;
  }

  setEnabled(on) {
    this._enabled = on;
    if (!on) {
      for (let i = 0; i < this.slots.length; i++) {
        this.slots[i].active = false;
        this.slots[i].light.intensity = 0;
      }
    }
  }

  /**
   * Fire a light. Falls back to stealing the slot with the lowest remaining
   * contribution, so an explosion always outranks a stale muzzle flash.
   *
   * @param {THREE.Vector3|null} pos  world (or view, for the viewmodel scene) position
   * @param {THREE.Color|number} color
   * @param {number} intensity  peak intensity (candela-ish; these are HDR)
   * @param {number} distance   falloff radius in metres
   * @param {number} duration   seconds
   * @param {number} priority   higher wins when stealing
   * @param {number} curve      0 = linear-out, 1 = instant attack + fast decay
   */
  fire(pos, color, intensity, distance, duration, priority = 0, curve = CURVE_SPIKE) {
    if (!this._enabled) return null;
    let slot = null;
    let worst = Infinity;
    for (let i = 0; i < this.slots.length; i++) {
      const s = this.slots[i];
      if (!s.active) {
        slot = s;
        break;
      }
      // remaining energy, weighted by priority
      const remain = s.peak * (1 - s.t / s.duration) * (1 + s.priority);
      if (remain < worst) {
        worst = remain;
        slot = s;
      }
    }
    if (!slot) return null;
    if (slot.active && slot.priority > priority && worst > intensity * (1 + priority)) return null;

    slot.active = true;
    slot.t = 0;
    slot.duration = Math.max(0.016, duration);
    slot.peak = intensity;
    slot.priority = priority;
    slot.curve = curve;
    const l = slot.light;
    if (pos) l.position.copy(pos);
    if (typeof color === 'number') l.color.setHex(color);
    else if (color) l.color.copy(color);
    l.distance = distance;
    l.decay = 2;
    l.intensity = intensity;
    return slot;
  }

  update(dt) {
    for (let i = 0; i < this.slots.length; i++) {
      const s = this.slots[i];
      if (!s.active) continue;
      s.t += dt;
      if (s.t >= s.duration) {
        s.active = false;
        s.light.intensity = 0;
        continue;
      }
      const k = 1 - s.t / s.duration;
      if (s.curve === CURVE_SPIKE) {
        // Instant attack, cubic decay. Reads as a flash, not a fade-up lamp.
        s.light.intensity = s.peak * k * k * k;
      } else {
        s.light.intensity = s.peak * k;
      }
    }
  }

  dispose() {
    for (let i = 0; i < this.slots.length; i++) {
      this.scene.remove(this.slots[i].light);
      this.slots[i].light.dispose?.();
    }
    this.slots.length = 0;
  }
}

export const LIGHT_LINEAR = CURVE_LINEAR;
export const LIGHT_SPIKE = CURVE_SPIKE;

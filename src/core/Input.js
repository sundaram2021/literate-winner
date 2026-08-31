export const ACTION = {
  forward: 'forward', back: 'back', left: 'left', right: 'right',
  jump: 'jump', crouch: 'crouch', sprint: 'sprint', reload: 'reload',
  fire: 'fire', ads: 'ads', melee: 'melee', grenade: 'grenade',
  use: 'use', slot1: 'slot1', slot2: 'slot2', slot3: 'slot3', swap: 'swap',
  flashlight: 'flashlight', pause: 'pause',
};

const DEFAULT_BINDS = {
  KeyW: ACTION.forward, KeyS: ACTION.back, KeyA: ACTION.left, KeyD: ACTION.right,
  ArrowUp: ACTION.forward, ArrowDown: ACTION.back, ArrowLeft: ACTION.left, ArrowRight: ACTION.right,
  Space: ACTION.jump, ControlLeft: ACTION.crouch, KeyC: ACTION.crouch,
  ShiftLeft: ACTION.sprint, KeyR: ACTION.reload, KeyF: ACTION.melee,
  KeyG: ACTION.grenade, KeyE: ACTION.use, KeyQ: ACTION.swap,
  Digit1: ACTION.slot1, Digit2: ACTION.slot2, Digit3: ACTION.slot3,
  KeyL: ACTION.flashlight, Escape: ACTION.pause, KeyP: ACTION.pause,
};

export class Input {
  constructor(ctx, target) {
    this.ctx = ctx;
    this.order = 0;
    this.target = target || document.body;
    this.binds = { ...DEFAULT_BINDS };
    this.down = new Set();
    this.pressed = new Set();   // this frame only
    this.released = new Set();
    this.mouseDX = 0;
    this.mouseDY = 0;
    this.wheel = 0;
    this.locked = false;
    this.sensitivity = 0.0022;
    this.adsSensScale = 0.65;
    this.invertY = false;
    this.enabled = true;
    this._smoothQ = [];

    this._onKeyDown = (e) => {
      if (e.repeat) return;
      const a = this.binds[e.code];
      if (!a) return;
      if (e.code === 'Space' || e.code.startsWith('Arrow')) e.preventDefault();
      if (!this.down.has(a)) this.pressed.add(a);
      this.down.add(a);
    };
    this._onKeyUp = (e) => {
      const a = this.binds[e.code];
      if (!a) return;
      this.down.delete(a);
      this.released.add(a);
    };
    this._onMouseDown = (e) => {
      if (!this.locked) return;
      const a = e.button === 0 ? ACTION.fire : e.button === 2 ? ACTION.ads : e.button === 1 ? ACTION.melee : null;
      if (!a) return;
      e.preventDefault();
      if (!this.down.has(a)) this.pressed.add(a);
      this.down.add(a);
    };
    this._onMouseUp = (e) => {
      const a = e.button === 0 ? ACTION.fire : e.button === 2 ? ACTION.ads : e.button === 1 ? ACTION.melee : null;
      if (!a) return;
      this.down.delete(a);
      this.released.add(a);
    };
    this._onMouseMove = (e) => {
      if (!this.locked || !this.enabled) return;
      // Chrome can deliver a single enormous delta on lock acquisition — clamp it.
      const dx = Math.max(-200, Math.min(200, e.movementX || 0));
      const dy = Math.max(-200, Math.min(200, e.movementY || 0));
      this.mouseDX += dx;
      this.mouseDY += dy;
    };
    this._onWheel = (e) => { if (this.locked) { this.wheel += Math.sign(e.deltaY); e.preventDefault(); } };
    this._onCtx = (e) => e.preventDefault();
    this._onLockChange = () => {
      this.locked = document.pointerLockElement === this.target;
      this.ctx.events.emit(this.locked ? 'input:locked' : 'input:unlocked', {});
      if (!this.locked) { this.down.clear(); this.mouseDX = 0; this.mouseDY = 0; }
    };
    this._onBlur = () => { this.down.clear(); };

    window.addEventListener('keydown', this._onKeyDown);
    window.addEventListener('keyup', this._onKeyUp);
    window.addEventListener('mousedown', this._onMouseDown);
    window.addEventListener('mouseup', this._onMouseUp);
    window.addEventListener('mousemove', this._onMouseMove);
    window.addEventListener('wheel', this._onWheel, { passive: false });
    window.addEventListener('blur', this._onBlur);
    this.target.addEventListener('contextmenu', this._onCtx);
    document.addEventListener('pointerlockchange', this._onLockChange);
  }

  requestLock() {
    if (this.locked) return;
    const p = this.target.requestPointerLock?.({ unadjustedMovement: true });
    if (p && p.catch) p.catch(() => this.target.requestPointerLock());
  }

  releaseLock() { document.exitPointerLock?.(); }

  isDown(a) { return this.enabled && this.down.has(a); }
  wasPressed(a) { return this.enabled && this.pressed.has(a); }
  wasReleased(a) { return this.enabled && this.released.has(a); }

  /** Normalised move intent in local space. x = strafe, y = forward. */
  moveAxis(out) {
    let x = 0, y = 0;
    if (this.isDown(ACTION.forward)) y += 1;
    if (this.isDown(ACTION.back)) y -= 1;
    if (this.isDown(ACTION.right)) x += 1;
    if (this.isDown(ACTION.left)) x -= 1;
    const l = Math.hypot(x, y);
    if (l > 1) { x /= l; y /= l; }
    if (out) { out.x = x; out.y = y; return out; }
    return { x, y };
  }

  /** Consume accumulated look delta in radians. Called once per frame by the player. */
  consumeLook(adsFactor = 0) {
    const s = this.sensitivity * (1 - (1 - this.adsSensScale) * adsFactor);
    const yaw = -this.mouseDX * s;
    const pitch = (this.invertY ? 1 : -1) * this.mouseDY * s;
    this.mouseDX = 0;
    this.mouseDY = 0;
    return { yaw, pitch };
  }

  consumeWheel() { const w = this.wheel; this.wheel = 0; return w; }

  // Runs last in the frame so wasPressed() is valid for every system.
  lateUpdate() { this.pressed.clear(); this.released.clear(); }

  dispose() {
    window.removeEventListener('keydown', this._onKeyDown);
    window.removeEventListener('keyup', this._onKeyUp);
    window.removeEventListener('mousedown', this._onMouseDown);
    window.removeEventListener('mouseup', this._onMouseUp);
    window.removeEventListener('mousemove', this._onMouseMove);
    window.removeEventListener('wheel', this._onWheel);
    window.removeEventListener('blur', this._onBlur);
    this.target.removeEventListener('contextmenu', this._onCtx);
    document.removeEventListener('pointerlockchange', this._onLockChange);
  }
}

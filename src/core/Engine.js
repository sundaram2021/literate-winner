export const FIXED_DT = 1 / 120;
const MAX_FRAME = 0.1;

export class Engine {
  constructor() {
    this.systems = [];
    this.running = false;
    this.paused = false;
    this.accumulator = 0;
    this.time = 0;
    this.frame = 0;
    this.alpha = 0;
    this._last = 0;
    this._raf = 0;
    this._loop = this._loop.bind(this);
    this.stats = { fps: 60, ms: 16, drawCalls: 0, tris: 0, _acc: 0, _n: 0 };
  }

  addSystem(system) {
    if (!system) return system;
    system.order = system.order ?? 100;
    this.systems.push(system);
    this.systems.sort((a, b) => a.order - b.order);
    return system;
  }

  removeSystem(system) {
    const i = this.systems.indexOf(system);
    if (i >= 0) this.systems.splice(i, 1);
  }

  start() {
    if (this.running) return;
    this.running = true;
    this._last = performance.now();
    this._raf = requestAnimationFrame(this._loop);
  }

  stop() {
    this.running = false;
    cancelAnimationFrame(this._raf);
  }

  setPaused(p) {
    this.paused = p;
    if (!p) this._last = performance.now();
  }

  _loop(now) {
    if (!this.running) return;
    this._raf = requestAnimationFrame(this._loop);

    let dt = (now - this._last) / 1000;
    this._last = now;
    if (dt > MAX_FRAME) dt = MAX_FRAME;
    if (dt <= 0) dt = 1 / 240;

    // fps smoothing
    this.stats._acc += dt;
    this.stats._n++;
    if (this.stats._acc >= 0.35) {
      this.stats.fps = this.stats._n / this.stats._acc;
      this.stats.ms = (this.stats._acc / this.stats._n) * 1000;
      this.stats._acc = 0;
      this.stats._n = 0;
    }

    const simDt = this.paused ? 0 : dt;
    this.time += simDt;
    this.frame++;

    this.accumulator += simDt;
    let steps = 0;
    while (this.accumulator >= FIXED_DT && steps < 8) {
      for (const s of this.systems) if (s.fixedUpdate) s.fixedUpdate(FIXED_DT);
      this.accumulator -= FIXED_DT;
      steps++;
    }
    if (steps === 8) this.accumulator = 0; // bail out of a death spiral
    this.alpha = this.accumulator / FIXED_DT;

    for (const s of this.systems) if (s.update) s.update(simDt, this.alpha, dt);
    for (const s of this.systems) if (s.lateUpdate) s.lateUpdate(simDt, this.alpha, dt);
  }

  dispose() {
    this.stop();
    for (const s of this.systems) if (s.dispose) s.dispose();
    this.systems.length = 0;
  }
}

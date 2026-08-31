export const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
export const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
export const lerp = (a, b, t) => a + (b - a) * t;
export const invLerp = (a, b, v) => (b === a ? 0 : (v - a) / (b - a));
export const remap = (v, a, b, c, d) => lerp(c, d, clamp01(invLerp(a, b, v)));
export const smoothstep = (t) => { t = clamp01(t); return t * t * (3 - 2 * t); };
export const smootherstep = (t) => { t = clamp01(t); return t * t * t * (t * (t * 6 - 15) + 10); };
export const TAU = Math.PI * 2;
export const DEG = Math.PI / 180;

/** Framerate-independent exponential smoothing. `rate` ~ how many e-folds per second. */
export const damp = (current, target, rate, dt) => target + (current - target) * Math.exp(-rate * dt);

/** Critically damped spring — the workhorse for weapon sway and camera follow. */
export function springDamp(cur, vel, target, smoothTime, dt, maxSpeed = Infinity) {
  const omega = 2 / Math.max(1e-4, smoothTime);
  const x = omega * dt;
  const exp = 1 / (1 + x + 0.48 * x * x + 0.235 * x * x * x);
  let change = cur - target;
  const maxChange = maxSpeed * smoothTime;
  change = clamp(change, -maxChange, maxChange);
  const temp = (vel + omega * change) * dt;
  const newVel = (vel - omega * temp) * exp;
  let out = target + (change + temp) * exp;
  // prevent overshoot past the target
  if (target - cur > 0 === out > target) { out = target; return [out, (out - target) / dt]; }
  return [out, newVel];
}

export const wrapAngle = (a) => {
  a = (a + Math.PI) % TAU;
  if (a < 0) a += TAU;
  return a - Math.PI;
};

export const lerpAngle = (a, b, t) => a + wrapAngle(b - a) * t;

/** Perlin-ish 1D noise for recoil patterns and idle sway — cheap and deterministic. */
export function noise1(x) {
  const i = Math.floor(x), f = x - i;
  const h = (n) => { n = (n << 13) ^ n; return 1 - ((n * (n * n * 15731 + 789221) + 1376312589) & 0x7fffffff) / 1073741824; };
  const u = f * f * (3 - 2 * f);
  return h(i) * (1 - u) + h(i + 1) * u;
}

/** Random point in a unit disc with uniform area distribution. */
export function discPoint(rng, out) {
  const r = Math.sqrt(rng());
  const a = rng() * TAU;
  out.x = Math.cos(a) * r;
  out.y = Math.sin(a) * r;
  return out;
}

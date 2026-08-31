// Deterministic, fast PRNG (mulberry32). Seeded so procedural content is reproducible —
// essential for the visual regression loop.
export function makeRNG(seed = 0x9e3779b9) {
  let s = seed >>> 0;
  const rng = () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  rng.range = (a, b) => a + rng() * (b - a);
  rng.int = (a, b) => Math.floor(a + rng() * (b - a + 1));
  rng.pick = (arr) => arr[Math.floor(rng() * arr.length)];
  rng.sign = () => (rng() < 0.5 ? -1 : 1);
  rng.chance = (p) => rng() < p;
  // Gaussian via Box-Muller, cached
  let spare = null;
  rng.gauss = (mean = 0, sd = 1) => {
    if (spare !== null) { const v = spare; spare = null; return mean + sd * v; }
    let u, v, s2;
    do { u = rng() * 2 - 1; v = rng() * 2 - 1; s2 = u * u + v * v; } while (s2 >= 1 || s2 === 0);
    const m = Math.sqrt((-2 * Math.log(s2)) / s2);
    spare = v * m;
    return mean + sd * u * m;
  };
  rng.reseed = (n) => { s = n >>> 0; spare = null; };
  return rng;
}

// Value noise / fBm on the CPU — used by the procedural texture synthesiser.
export function makeNoise2D(rng) {
  const P = new Uint8Array(512);
  const perm = new Uint8Array(256);
  for (let i = 0; i < 256; i++) perm[i] = i;
  for (let i = 255; i > 0; i--) { const j = rng.int(0, i); const t = perm[i]; perm[i] = perm[j]; perm[j] = t; }
  for (let i = 0; i < 512; i++) P[i] = perm[i & 255];
  const grad = (h, x, y) => {
    switch (h & 7) {
      case 0: return x + y; case 1: return x - y; case 2: return -x + y; case 3: return -x - y;
      case 4: return x; case 5: return -x; case 6: return y; default: return -y;
    }
  };
  const fade = (t) => t * t * t * (t * (t * 6 - 15) + 10);
  const noise = (x, y) => {
    const X = Math.floor(x) & 255, Y = Math.floor(y) & 255;
    x -= Math.floor(x); y -= Math.floor(y);
    const u = fade(x), v = fade(y);
    const a = P[X] + Y, b = P[X + 1] + Y;
    const l = (t, p, q) => p + t * (q - p);
    return l(v, l(u, grad(P[a], x, y), grad(P[b], x - 1, y)),
                l(u, grad(P[a + 1], x, y - 1), grad(P[b + 1], x - 1, y - 1)));
  };
  noise.fbm = (x, y, oct = 5, lac = 2.03, gain = 0.5) => {
    let s = 0, a = 0.5, f = 1, norm = 0;
    for (let i = 0; i < oct; i++) { s += a * noise(x * f, y * f); norm += a; a *= gain; f *= lac; }
    return s / norm;
  };
  // Ridged multifractal — great for rock, rust and cracked concrete
  noise.ridged = (x, y, oct = 5, lac = 2.1, gain = 0.5) => {
    let s = 0, a = 0.5, f = 1, norm = 0;
    for (let i = 0; i < oct; i++) {
      const n = 1 - Math.abs(noise(x * f, y * f));
      s += a * n * n; norm += a; a *= gain; f *= lac;
    }
    return s / norm;
  };
  // Worley / cellular — tiles, gravel, shattered glass
  noise.worley = (x, y, freq = 1) => {
    const px = x * freq, py = y * freq;
    const cx = Math.floor(px), cy = Math.floor(py);
    let d1 = 1e9, d2 = 1e9;
    for (let j = -1; j <= 1; j++) for (let i = -1; i <= 1; i++) {
      const gx = cx + i, gy = cy + j;
      const h = P[(P[gx & 255] + (gy & 255)) & 255];
      const fx = gx + (h & 15) / 15, fy = gy + ((h >> 4) & 15) / 15;
      const d = (fx - px) * (fx - px) + (fy - py) * (fy - py);
      if (d < d1) { d2 = d1; d1 = d; } else if (d < d2) d2 = d;
    }
    return { f1: Math.sqrt(d1), f2: Math.sqrt(d2) };
  };
  return noise;
}

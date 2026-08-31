// ---------------------------------------------------------------------------
// src/ai/definitions.js — enemy archetypes as PURE DATA.
//
// Four mechanically and visually distinct soldiers. Nothing here allocates at
// runtime; AISystem reads these once per spawn and copies scalars onto the actor.
//
// Tuning philosophy (this is the difference between "dangerous" and "cheap"):
//   * reaction   — dead time between "I can see you" and "I may shoot". No AI is
//                  allowed to fire on the frame it acquires you.
//   * aimTime    — seconds for the aim error cone to converge from `aimSpread0`
//                  to `aimSpread1`. A brief exposure is survivable; standing in
//                  the open for three seconds is not.
//   * firstShotMiss — deliberate miss offset on the opening shot of an
//                  engagement, so the player gets a readable "you are being shot
//                  at" beat before taking damage.
//   * burst      — nobody holds the trigger. Bursts, then a pause, then often a
//                  reposition.
// ---------------------------------------------------------------------------

export const DEG = Math.PI / 180;

/** Shared defaults; every archetype is a shallow override of this. */
const BASE = {
  id: 'rifleman',
  name: 'Rifleman',

  // ── survivability ────────────────────────────────────────────────────────
  health: 100,
  armour: 0,            // flat fraction of incoming body damage absorbed (0..0.9)
  armourHead: 0,        // helmets absorb some head damage but never all of it
  massScale: 1,

  // ── body ─────────────────────────────────────────────────────────────────
  height: 1.82,         // capsule height, metres
  radius: 0.33,
  eyeHeight: 1.62,
  scale: 1.0,           // model scale multiplier
  bulk: 1.0,            // limb/torso thickness multiplier

  // ── locomotion (m/s) ─────────────────────────────────────────────────────
  speedWalk: 1.65,
  speedRun: 4.4,
  speedCrouch: 1.05,
  accel: 11,
  turnRate: 5.2,        // rad/s body yaw
  stepLenWalk: 0.74,
  stepLenRun: 1.16,
  stepLenCrouch: 0.52,

  // ── perception ───────────────────────────────────────────────────────────
  sightRange: 72,
  fov: 110 * DEG,
  fovPeripheral: 160 * DEG,   // motion-only detection band
  hearing: 1.0,               // multiplier on incoming sound radius
  detectBase: 0.55,           // awareness units per second at ideal conditions
  loseRate: 0.28,             // awareness decay per second with no stimulus
  reaction: 0.42,             // s

  // ── gunnery ──────────────────────────────────────────────────────────────
  aimSpread0: 11.0 * DEG,      // cone half-angle at acquisition
  aimSpread1: 3.40 * DEG,     // accuracy ceiling (never 0 — no laser beams)
  aimTime: 1.5,               // s to converge
  aimTrack: 7.0,              // rad/s the aim point can chase a moving target
  firstShotMiss: 2.6 * DEG,
  suppressResist: 1.0,
  grenades: 1,
  meleeRange: 0,              // 0 = never melees
  meleeDamage: 34,

  // ── behaviour weights ────────────────────────────────────────────────────
  aggression: 0.5,            // 0 = turtles in cover, 1 = pushes hard
  coverAffinity: 0.9,         // how strongly it wants to be behind something
  prefRangeMin: 8,
  prefRangeMax: 26,
  peekTime: [0.9, 1.9],       // s exposed while shooting from cover
  hideTime: [0.8, 1.7],       // s tucked back in
  repositionChance: 0.35,     // chance to move cover after a burst
  flankWeight: 0.5,
  retreatHealth: 0.3,         // fraction of max HP that triggers repositioning
  brainHz: 12,

  // ── weapon profile ───────────────────────────────────────────────────────
  weapon: {
    name: 'ak_rifle',
    damage: 13,
    rpm: 560,
    burst: [3, 5],
    burstPause: [0.55, 1.25],
    mag: 30,
    reload: 2.5,
    muzzleVel: 720,
    tracerChance: 0.35,
    falloffStart: 30,
    falloffEnd: 85,
    falloffMul: 0.45,
    spreadMul: 1.0,
    sound: 'ai_rifle',
  },

  // ── look ─────────────────────────────────────────────────────────────────
  model: {
    variant: 'rifleman',
    helmet: 'mich',           // 'mich' | 'boonie' | 'ballistic' | 'sniper'
    facewear: 'shemagh',      // 'shemagh' | 'balaclava' | 'none'
    plate: 'carrier',         // 'carrier' | 'light' | 'heavy'
    pouches: 4,
    kneePads: true,
    backpack: 'radio',        // 'radio' | 'none' | 'assault' | 'ammo'
    gun: 'rifle',             // 'rifle' | 'smg' | 'dmr' | 'lmg'
    // sRGB authoring colours
    uniform: 0x4a4d38,
    uniformDark: 0x35382a,
    gear: 0x22231f,
    gearAccent: 0x6b5f3f,
    skin: 0x8b6a4e,
    cloth: 0x7a6a4a,
    gun0: 0x2a2b2d,
    gun1: 0x4a3b28,
  },

  score: 100,
};

function make(over) {
  const d = Object.assign({}, BASE, over);
  d.weapon = Object.assign({}, BASE.weapon, over.weapon || {});
  d.model = Object.assign({}, BASE.model, over.model || {});
  d.peekTime = over.peekTime || BASE.peekTime.slice();
  d.hideTime = over.hideTime || BASE.hideTime.slice();
  return d;
}

// ═══════════════════════════════════════════════════════════════════════════
// RIFLEMAN — the baseline. Disciplined, cover-focused, medium range.
// ═══════════════════════════════════════════════════════════════════════════
export const RIFLEMAN = make({
  id: 'rifleman',
  name: 'Rifleman',
  health: 100,
  armour: 0.1,
  armourHead: 0.08,
  score: 100,
});

// ═══════════════════════════════════════════════════════════════════════════
// ASSAULTER — SMG, fast, flanks hard, closes to knife range, low HP.
// Visually: no helmet (boonie/cap), light plate, balaclava, knee pads, minimal
// kit so the silhouette reads narrow and quick.
// ═══════════════════════════════════════════════════════════════════════════
export const ASSAULTER = make({
  id: 'assaulter',
  name: 'Assaulter',
  health: 62,
  armour: 0.0,
  armourHead: 0,
  height: 1.78,
  radius: 0.31,
  eyeHeight: 1.58,
  scale: 0.975,
  bulk: 0.9,
  speedWalk: 2.05,
  speedRun: 5.6,
  speedCrouch: 1.3,
  accel: 15,
  turnRate: 7.0,
  stepLenWalk: 0.78,
  stepLenRun: 1.28,
  sightRange: 58,
  detectBase: 0.72,
  reaction: 0.3,
  aimSpread0: 14.0 * DEG,
  aimSpread1: 4.60 * DEG,
  aimTime: 1.0,
  aimTrack: 9.5,
  firstShotMiss: 3.4 * DEG,
  suppressResist: 1.25,
  grenades: 1,
  meleeRange: 2.3,
  meleeDamage: 29,
  aggression: 0.95,
  coverAffinity: 0.45,
  prefRangeMin: 2,
  prefRangeMax: 14,
  peekTime: [1.3, 2.4],
  hideTime: [0.35, 0.8],
  repositionChance: 0.7,
  flankWeight: 1.0,
  retreatHealth: 0.0,
  brainHz: 14,
  weapon: {
    name: 'smg',
    damage: 9,
    rpm: 820,
    burst: [4, 8],
    burstPause: [0.32, 0.7],
    mag: 32,
    reload: 2.1,
    muzzleVel: 400,
    tracerChance: 0.22,
    falloffStart: 14,
    falloffEnd: 40,
    falloffMul: 0.3,
    sound: 'ai_smg',
  },
  model: {
    variant: 'assaulter',
    helmet: 'boonie',
    facewear: 'balaclava',
    plate: 'light',
    pouches: 3,
    kneePads: true,
    backpack: 'assault',
    gun: 'smg',
    uniform: 0x3a3d33,
    uniformDark: 0x2a2c25,
    gear: 0x1b1c1a,
    gearAccent: 0x5a2f28,
    skin: 0x7d5f45,
    cloth: 0x24252a,
    gun0: 0x24252a,
    gun1: 0x1e1f22,
  },
  score: 125,
});

// ═══════════════════════════════════════════════════════════════════════════
// MARKSMAN — long range, holds elevation, slow to move, laser-dot telegraph.
// Visually: no helmet (shemagh + cap), long DMR, ghillie scrim on the shoulders,
// tall thin silhouette.
// ═══════════════════════════════════════════════════════════════════════════
export const MARKSMAN = make({
  id: 'marksman',
  name: 'Marksman',
  health: 82,
  armour: 0.05,
  armourHead: 0,
  height: 1.84,
  radius: 0.32,
  eyeHeight: 1.64,
  scale: 1.01,
  bulk: 0.94,
  speedWalk: 1.35,
  speedRun: 3.5,
  speedCrouch: 0.85,
  accel: 8,
  turnRate: 3.4,
  stepLenWalk: 0.7,
  stepLenRun: 1.05,
  sightRange: 130,
  fov: 100 * DEG,
  detectBase: 0.62,
  loseRate: 0.16,
  reaction: 0.78,
  aimSpread0: 6.0 * DEG,
  aimSpread1: 0.70 * DEG,
  aimTime: 2.3,
  aimTrack: 3.2,
  firstShotMiss: 1.9 * DEG,
  suppressResist: 0.7,
  grenades: 0,
  aggression: 0.18,
  coverAffinity: 1.0,
  prefRangeMin: 24,
  prefRangeMax: 95,
  peekTime: [1.6, 2.8],
  hideTime: [1.4, 2.6],
  repositionChance: 0.18,
  flankWeight: 0.1,
  retreatHealth: 0.45,
  brainHz: 10,
  laserTelegraph: 0.85,     // s of visible dot before the shot breaks
  weapon: {
    name: 'dmr',
    damage: 52,
    rpm: 68,
    burst: [1, 2],
    burstPause: [1.5, 2.9],
    mag: 10,
    reload: 3.1,
    muzzleVel: 840,
    tracerChance: 0.9,
    falloffStart: 90,
    falloffEnd: 160,
    falloffMul: 0.75,
    sound: 'ai_dmr',
  },
  model: {
    variant: 'marksman',
    helmet: 'sniper',
    facewear: 'shemagh',
    plate: 'light',
    pouches: 2,
    kneePads: false,
    backpack: 'none',
    gun: 'dmr',
    scrim: true,
    uniform: 0x585438,
    uniformDark: 0x403d2a,
    gear: 0x2d2a20,
    gearAccent: 0x77704c,
    skin: 0x8f6f52,
    cloth: 0x8a7c55,
    gun0: 0x2b2a26,
    gun1: 0x54432c,
  },
  score: 160,
});

// ═══════════════════════════════════════════════════════════════════════════
// HEAVY — armoured LMG gunner. Suppresses relentlessly, barely flinches, has to
// be headshot or flanked. Visually: the widest silhouette in the game — full
// ballistic helmet with visor, heavy plate with shoulder pads, drum mag, slow
// heavy gait with a wider stance.
// ═══════════════════════════════════════════════════════════════════════════
export const HEAVY = make({
  id: 'heavy',
  name: 'Heavy Gunner',
  health: 190,
  armour: 0.55,
  armourHead: 0.22,
  height: 1.92,
  radius: 0.4,
  eyeHeight: 1.7,
  scale: 1.06,
  bulk: 1.28,
  massScale: 1.45,
  speedWalk: 1.15,
  speedRun: 2.9,
  speedCrouch: 0.72,
  accel: 6.5,
  turnRate: 2.6,
  stepLenWalk: 0.66,
  stepLenRun: 0.98,
  stepLenCrouch: 0.46,
  sightRange: 64,
  fov: 100 * DEG,
  detectBase: 0.48,
  reaction: 0.62,
  aimSpread0: 13.0 * DEG,
  aimSpread1: 4.20 * DEG,
  aimTime: 2.6,
  aimTrack: 3.0,
  firstShotMiss: 3.0 * DEG,
  suppressResist: 2.6,
  grenades: 0,
  aggression: 0.35,
  coverAffinity: 0.6,
  prefRangeMin: 10,
  prefRangeMax: 42,
  peekTime: [2.4, 4.2],
  hideTime: [1.1, 2.0],
  repositionChance: 0.12,
  flankWeight: 0.05,
  retreatHealth: 0.0,
  brainHz: 10,
  suppressor: true,          // prefers suppressive fire over precision
  weapon: {
    name: 'lmg',
    damage: 15,
    rpm: 680,
    burst: [7, 14],
    burstPause: [0.7, 1.4],
    mag: 100,
    reload: 5.4,
    muzzleVel: 800,
    tracerChance: 0.5,
    falloffStart: 40,
    falloffEnd: 110,
    falloffMul: 0.55,
    spreadMul: 1.25,
    sound: 'ai_lmg',
  },
  model: {
    variant: 'heavy',
    helmet: 'ballistic',
    facewear: 'balaclava',
    plate: 'heavy',
    pouches: 6,
    kneePads: true,
    backpack: 'ammo',
    gun: 'lmg',
    shoulderPads: true,
    uniform: 0x33352c,
    uniformDark: 0x24261f,
    gear: 0x18191a,
    gearAccent: 0x4a4b46,
    skin: 0x7a5c42,
    cloth: 0x1c1d1e,
    gun0: 0x212226,
    gun1: 0x2c2d30,
  },
  score: 220,
});

export const ARCHETYPES = {
  rifleman: RIFLEMAN,
  assaulter: ASSAULTER,
  marksman: MARKSMAN,
  heavy: HEAVY,
};

export const ARCHETYPE_LIST = [RIFLEMAN, ASSAULTER, MARKSMAN, HEAVY];

/** Default squad composition weights used by AISystem when the caller does not pick. */
export const SPAWN_WEIGHTS = [
  ['rifleman', 0.48],
  ['assaulter', 0.24],
  ['marksman', 0.14],
  ['heavy', 0.14],
];

export function pickArchetype(rng) {
  let r = (rng ? rng() : Math.random());
  for (let i = 0; i < SPAWN_WEIGHTS.length; i++) {
    r -= SPAWN_WEIGHTS[i][1];
    if (r <= 0) return ARCHETYPES[SPAWN_WEIGHTS[i][0]];
  }
  return RIFLEMAN;
}

export function resolveDef(def) {
  if (!def) return RIFLEMAN;
  if (typeof def === 'string') return ARCHETYPES[def] || RIFLEMAN;
  if (def.id && ARCHETYPES[def.id] && def === ARCHETYPES[def.id]) return def;
  // caller passed a partial override object
  const base = ARCHETYPES[def.archetype || def.id] || RIFLEMAN;
  const out = Object.assign({}, base, def);
  out.weapon = Object.assign({}, base.weapon, def.weapon || {});
  out.model = Object.assign({}, base.model, def.model || {});
  return out;
}

// ── hitbox regions ─────────────────────────────────────────────────────────
// damageMul is applied BEFORE armour; head shots additionally bypass most of the
// body armour fraction (see Actor.applyDamage).
export const HITBOX_MUL = {
  head: 4.0,
  neck: 2.4,
  chest: 1.0,
  stomach: 1.05,
  pelvis: 0.85,
  armL: 0.72,
  armR: 0.72,
  legL: 0.74,
  legR: 0.74,
};

export const CALLOUTS = [
  'spotted', 'contact', 'lost', 'searching', 'reloading', 'flanking',
  'suppressing', 'grenade', 'mandown', 'movingup', 'coverme', 'pinned', 'charge',
];

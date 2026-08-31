// ---------------------------------------------------------------------------
// src/world/encounters.js — THE SCRIPT.
//
// Everything in this file is DATA. GameDirector is the interpreter; if you want
// to change how OPERATION BLACKOUT plays, you change numbers here and never
// touch the machine.
//
// ── The shape of a round ───────────────────────────────────────────────────
// Seven waves, each with a distinct CHARACTER. The escalation is not "more
// riflemen": every wave asks a different question of the player and the answer
// to the previous one is never enough.
//
//   1 PROBE       teaches the market lane. Small, slow, survivable.
//   2 UNDERTOW    pushes the fight into the canal — the low, blind, risky lane.
//   3 OVERWATCH   marksmen on elevation. Standing still is now lethal.
//   4 PINCER      two lanes at once, deliberately alternating, so the player
//                 cannot hold one angle.
//   5 IRONCLAD    armour. Body shots stop working; headshots and angles do.
//   6 JACKALS     a fast, close, chaotic assaulter swarm — the adrenaline wave.
//   7 BLACKOUT    combined arms, three lanes, three phases, a real finale.
//
// ── Why the lulls matter ───────────────────────────────────────────────────
// Waves carry a `pacing` block, not just a spawn list. The director measures
// live intensity and uses these numbers to hold reinforcements back when the
// player is already saturated, and to PROD when the map has gone quiet for too
// long. A wave that dumps its whole budget the instant it can is a wall of
// noise; a wave that breathes reads as choreography. `relentlessCap` is the
// most important number here: the maximum number of seconds a wave is allowed
// to keep the player under continuous pressure — with no dip below 75% of the
// ceiling — before the director forces a micro-lull, whatever the budget says.
//
// ── Lanes ──────────────────────────────────────────────────────────────────
// The level authors 18 spawn points; we classify them into seven tactical
// lanes by position so a wave can say "come from the canal floor" without
// hard-coding coordinates. Lane geometry comes from props/layout.js, which is
// the map's single source of truth, so this file cannot drift out of agreement
// with the level.
// ---------------------------------------------------------------------------

import * as THREE from 'three';
import { L } from './props/layout.js';

/* ══════════════════════════════════════════════════════════════════════════
   LANES
   ══════════════════════════════════════════════════════════════════════════ */

export const LANE = {
  MARKET: 'market',                 // Lane A, street level
  MARKET_HIGH: 'market_high',       // Lane A, first floors + rooftops
  CANAL: 'canal',                   // Lane B, apron / kerb
  CANAL_DEEP: 'canal_deep',         // Lane B, channel floor + drainage tunnels
  BRIDGE: 'bridge',                 // Lane B, the collapsed deck overhead
  COMPOUND: 'compound',             // Lane C, gravel yard
  COMPOUND_HIGH: 'compound_high',   // Lane C, containers / tower / customs roof
};

/** Radio-readable direction hints. The player must know where to look. */
export const LANE_HINT = {
  market: 'WEST — MARKET STREET',
  market_high: 'WEST — MARKET ROOFTOPS',
  canal: 'CENTRE — CANAL APRON',
  canal_deep: 'CENTRE — CANAL FLOOR',
  bridge: 'NORTH — BRIDGE DECK',
  compound: 'EAST — CUSTOMS YARD',
  compound_high: 'EAST — CONTAINERS, HIGH',
};

/** Short compass word, for the "WAVE N INCOMING" beat. */
export const LANE_COMPASS = {
  market: 'WEST', market_high: 'WEST HIGH', canal: 'CENTRE',
  canal_deep: 'CENTRE LOW', bridge: 'NORTH', compound: 'EAST',
  compound_high: 'EAST HIGH',
};

/**
 * Anchor points used to synthesise EXTRA spawn candidates off the nav mesh, so
 * a long wave never has to reuse the same six doorways. Derived from layout, so
 * they follow the map.
 */
export const LANE_ANCHORS = {
  market: [
    [(L.street.x0 + L.street.x1) * 0.5, 0, 30],
    [(L.street.x0 + L.street.x1) * 0.5, 0, -38],
    [L.eastRow.x0 + 4, 0, -20],
  ],
  market_high: [
    [L.eastRow.x0 + 5, L.upperY, -34],
    [L.eastRow.x0 + 5, L.upperY, -18],
  ],
  canal: [
    [L.canal.apronX0 + 3, -1.6, 36],
    [L.canal.apronX0 + 3, -1.6, -40],
  ],
  canal_deep: [
    [(L.canal.floorX0 + L.canal.floorX1) * 0.5, L.canal.floorY, 40],
    [(L.canal.floorX0 + L.canal.floorX1) * 0.5, L.canal.floorY, -42],
    [(L.canal.floorX0 + L.canal.floorX1) * 0.5, L.canal.floorY, L.culvert.z],
  ],
  bridge: [
    [(L.bridge.x0 + L.bridge.x1) * 0.5, L.bridge.deckY, L.bridge.z1 - 1.5],
  ],
  compound: [
    [L.yard.x0 + 12, L.yardY, 34],
    [L.yard.x0 + 26, L.yardY, -36],
    [L.yard.x0 + 30, L.yardY, 6],
  ],
  compound_high: [
    [L.stack.x0 + 5, L.yardY + 5.28, L.stack.z0 + 1.2],
  ],
};

/**
 * Classify the level's authored spawn points into lanes.
 *
 * Pure function of LevelData so the director has no geometry knowledge of its
 * own, and so a different level with a different spawn list still works.
 */
export function classifySpawns(level) {
  const out = { all: [], byLane: Object.create(null) };
  for (const k in LANE) out.byLane[LANE[k]] = [];
  const src = (level && level.spawns && level.spawns.enemies) || [];

  for (let i = 0; i < src.length; i++) {
    const s = src[i];
    if (!s || !s.pos) continue;
    const p = s.pos;
    const lane = laneOf(p.x, p.y);
    const rec = {
      pos: p.clone ? p.clone() : new THREE.Vector3(p.x, p.y, p.z),
      yaw: s.yaw || 0,
      lane,
      authored: true,
      lastUsed: -1e9,
      uses: 0,
    };
    out.all.push(rec);
    out.byLane[lane].push(rec);
  }
  return out;
}

/** Lane for an arbitrary world point. Thresholds all come from layout.L. */
export function laneOf(x, y) {
  if (x < L.canal.kerbX1) return y > 2.5 ? LANE.MARKET_HIGH : LANE.MARKET;
  if (x < L.canal.copeX1) {
    if (y < -1.0) return LANE.CANAL_DEEP;
    if (y > 0.9) return LANE.BRIDGE;
    return LANE.CANAL;
  }
  return y > L.yardY + 3.0 ? LANE.COMPOUND_HIGH : LANE.COMPOUND;
}

/* ══════════════════════════════════════════════════════════════════════════
   RESUPPLY
   ══════════════════════════════════════════════════════════════════════════
   Five crates, one per meaningful piece of ground. Two of them are deliberately
   inconvenient: the canal-floor crate makes the player commit to the low lane,
   and the bridge crate is fully exposed. Free health should always cost
   something. All of them regenerate at every breather.
*/
export const CRATES = [
  {
    id: 'crate_walkway', kind: 'ammo', lane: LANE.MARKET,
    pos: [L.walkway.x0 + 1.1, 0, -30.5], yaw: 0.3,
    label: 'AMMO', ammo: 90, grenades: 1, health: 0,
  },
  {
    id: 'crate_street', kind: 'health', lane: LANE.MARKET,
    pos: [(L.street.x0 + L.street.x1) * 0.5 + 1.5, 0, -6.0], yaw: -0.5,
    label: 'MEDICAL', ammo: 0, grenades: 0, health: 55,
  },
  {
    id: 'crate_canal', kind: 'mixed', lane: LANE.CANAL_DEEP,
    pos: [(L.canal.floorX0 + L.canal.floorX1) * 0.5 - 0.4, L.canal.floorY, -15.0], yaw: 1.2,
    label: 'RESUPPLY', ammo: 120, grenades: 2, health: 40,
  },
  {
    id: 'crate_yard', kind: 'ammo', lane: LANE.COMPOUND,
    pos: [L.culvert.stairX1 + 1.2, L.yardY, L.culvert.z + 2.4], yaw: -1.1,
    label: 'AMMO', ammo: 110, grenades: 1, health: 0,
  },
  {
    id: 'crate_bridge', kind: 'health', lane: LANE.BRIDGE,
    pos: [-2.0, L.bridge.deckY, L.bridge.z1 - 2.5], yaw: 0.0,
    label: 'MEDICAL', ammo: 45, grenades: 1, health: 70,
  },
];

/* ══════════════════════════════════════════════════════════════════════════
   SCORING
   ══════════════════════════════════════════════════════════════════════════ */
export const SCORING = {
  headshotMul: 1.75,
  closeRange: 6.0, closeMul: 1.40,     // knife-fight distance
  longRange: 45.0, longMul: 1.30,      // earned marksmanship
  wallbangMul: 1.25,                   // shot through cover
  streakWindow: 4.0,                   // s to keep a chain alive
  streakStep: 0.25, streakMax: 3.0,    // multiplier growth per chained kill
  waveClear: 400,                      // + 150 per wave index
  waveClearPerIndex: 150,
  flawlessWave: 750,                   // cleared a wave without taking damage
  victory: 5000,
  grenadeMul: 1.15,
};

/* ══════════════════════════════════════════════════════════════════════════
   PACING / DIFFICULTY GLOBALS
   ══════════════════════════════════════════════════════════════════════════ */
export const TUNING = {
  // ── hard limits. The AI system caps simultaneous ATTACKERS; total population
  // and therefore frame cost is ours.
  maxAlive: 12,
  // Corpses linger ~27 s in AISystem before they sink and are collected, so a
  // fast player can easily be standing over a dozen bodies. Counting those
  // against the LIVING budget would throttle a wave to a crawl (and, worse,
  // could stall it), so the corpse-inclusive cap is separate and generous — it
  // exists only to protect the frame budget.
  maxActors: 22,

  // ── spawn safety. Non-negotiable.
  minSpawnDist: 18.0,
  viewGuardMargin: 10 * Math.PI / 180,   // added to the real camera half-FOV
  spawnChecksPerFrame: 6,      // visibility raycasts we are willing to pay for
  spawnRetry: 0.35,            // s between attempts when nowhere is safe yet
  // Anti-stall. If the population/pacing gates have blocked the pump for this
  // long AND nothing of this wave is left alive, we let one through regardless.
  // Spawn SAFETY is never bypassed — only the pacing budget is, because an empty
  // map with a full queue is a soft-locked round, which is far worse than a
  // slightly early reinforcement.
  stallRelease: 5.0,

  // ── intensity model
  intensity: {
    attack: 3.2,               // rise rate (per second, exponential approach)
    release: 0.5,              // fall rate — adrenaline drains slowly
    slow: 0.55,                // the trend copy the lull/prod watchdogs read
    wThreat: 0.55,
    wDamageIn: 0.30,
    wDamageOut: 0.14,
    wHurt: 0.22,
    dmgInDecay: 0.60,
    dmgOutDecay: 0.75,
    // HP of recent damage that equals "1.0 of panic". With the decay above,
    // ~20 hp/s of sustained incoming fire pins this term near 1 — and 20 hp/s
    // against a 100 hp player IS panic.
    dmgInScale: 34,
    dmgOutScale: 240,
    quietWindow: 8.0,          // s of no contact to fully deflate
    quietMul: 0.55,
    threatBase: { rifleman: 0.10, assaulter: 0.13, marksman: 0.12, heavy: 0.18 },
  },

  // ── breather
  lullMax: 9.0,                // hard ceiling on a forced micro-lull, seconds
  breatherMin: 9.0,
  incomingLead: 4.5,           // s of warning before the next wave deploys

  // ── death / restart
  deathScreenDelay: 2.2,       // s before a restart input is accepted
  restartFade: 0.9,

  // ── adaptive difficulty. Small steps, hard clamps: the player must never be
  // able to feel the rubber band.
  adapt: {
    step: 0.22,                // max change to the -1..1 skill estimate per wave
    reinforceScale: 0.28,      // +/- fraction applied to trickle interval
    concurrentBonus: 1,        // extra alive slot when dominating
    attackerHigh: 5, attackerLow: 3, attackerMid: 4,
    flankerAt: 0.45,           // skill above which a bonus flanker joins waves
    easeAt: -0.35,             // skill below which we back off
  },
};

/* ══════════════════════════════════════════════════════════════════════════
   RADIO CHATTER
   ══════════════════════════════════════════════════════════════════════════
   Lulls are not silence — silence reads as a bug. Overwatch fills them.
*/
export const CHATTER = {
  lull: [
    'OVERWATCH: movement has stalled. Reposition while you can.',
    'OVERWATCH: thermals are cold. They are regrouping, not leaving.',
    'OVERWATCH: use the quiet. Reload, top up, pick a new angle.',
    'OVERWATCH: dust settling over the canal. Stay off the skyline.',
  ],
  prod: [
    'OVERWATCH: new movement — {HINT}.',
    'OVERWATCH: contact developing {HINT}.',
    'OVERWATCH: they found a way around. {HINT}.',
  ],
  resupply: [
    'LOGISTICS: caches are hot again. Grab what you need.',
    'LOGISTICS: resupply pushed to all three lanes.',
    'LOGISTICS: crates restocked — ammo, frags, trauma kits.',
  ],
  lowAmmo: ['OVERWATCH: you are running dry. Find a crate.'],
  flawless: ['OVERWATCH: clean sheet that wave. Outstanding.'],
};

/* ══════════════════════════════════════════════════════════════════════════
   WAVES
   ══════════════════════════════════════════════════════════════════════════

   GROUP
     at         seconds into the wave the group is *offered* (gated by pacing)
     archetype  'rifleman' | 'assaulter' | 'marksman' | 'heavy'
     count      how many
     lanes      preference order; the director walks the list looking for a
                spawn point that is far enough away AND out of sight
     approach   'patrol' | 'hunt' | 'push' | 'flank' | 'overwatch' | 'charge'
     squad      grouping key — same key = one blackboard = coordinated flankers
     def        optional archetype override (pure data, merged by AI resolveDef)
     hard       true = ignore the intensity ceiling (finale beats only)

   TRICKLE
     the slow bleed of reinforcements once the opening groups are out. Gated by
     intensity, so it fills lulls rather than piling onto a peak.

   WIN
     type       'clear' | 'clear_and_hold' (+ hold seconds)

   PACING
     ceiling       above this measured intensity, hold reinforcements
     floor         below this for `prodAfter` seconds, force a contact
     prodAfter     s
     relentlessCap s WITHOUT RELIEF (intensity below 75% of the ceiling) before
                   the director forces a micro-lull, whatever the budget says
     lullTarget    intensity we want the micro-lull to reach before resuming
*/

export const WAVES = [
  // ═══════════════════════════════════════════════════════════════ 1. PROBE
  {
    id: 'probe',
    name: 'PROBE',
    objective: 'Hold the crossing. Recon element probing the market street.',
    brief: 'Small element, west lane. Learn the ground before it gets busy.',
    hint: LANE.MARKET,
    concurrent: 5,
    globalAttackers: 3,
    music: 'combat_low',
    groups: [
      { at: 0.0, archetype: 'rifleman', count: 2, lanes: [LANE.MARKET], approach: 'patrol', squad: 'A' },
      { at: 7.0, archetype: 'rifleman', count: 2, lanes: [LANE.MARKET, LANE.MARKET_HIGH], approach: 'hunt', squad: 'A' },
      { at: 18.0, archetype: 'assaulter', count: 1, lanes: [LANE.MARKET], approach: 'hunt', squad: 'B' },
    ],
    trickle: null,
    pacing: { ceiling: 0.42, floor: 0.09, prodAfter: 9, relentlessCap: 22, lullTarget: 0.18 },
    win: { type: 'clear' },
    breather: 15,
  },

  // ════════════════════════════════════════════════════════════ 2. UNDERTOW
  {
    id: 'undertow',
    name: 'UNDERTOW',
    objective: 'Deny the drainage tunnels. They are moving through the canal.',
    brief: 'They are using the channel for cover from the sun and from you. '
      + 'You will have to go down there.',
    hint: LANE.CANAL_DEEP,
    concurrent: 6,
    globalAttackers: 4,
    music: 'combat_low',
    // Assaulters own the channel floor: fast, close, and they arrive already
    // knowing roughly where the player stood, which forces the player to
    // contest the low lane instead of camping the kerb.
    groups: [
      { at: 0.0, archetype: 'assaulter', count: 2, lanes: [LANE.CANAL_DEEP], approach: 'push', squad: 'A' },
      { at: 5.0, archetype: 'rifleman', count: 2, lanes: [LANE.CANAL_DEEP, LANE.CANAL], approach: 'hunt', squad: 'A' },
      { at: 14.0, archetype: 'rifleman', count: 2, lanes: [LANE.BRIDGE], approach: 'overwatch', squad: 'B',
        def: { coverAffinity: 1.0, aggression: 0.25 } },
    ],
    trickle: {
      interval: [11, 16], count: [1, 1], total: 3, maxAlive: 6,
      lanes: [LANE.CANAL_DEEP, LANE.CANAL], archetypes: [['assaulter', 0.6], ['rifleman', 0.4]],
      approach: 'push',
    },
    pacing: { ceiling: 0.46, floor: 0.12, prodAfter: 8, relentlessCap: 20, lullTarget: 0.20 },
    win: { type: 'clear' },
    breather: 15,
  },

  // ═══════════════════════════════════════════════════════════ 3. OVERWATCH
  {
    id: 'overwatch',
    name: 'OVERWATCH',
    objective: 'Marksmen on elevation. Do not hold still.',
    brief: 'Two shooters on the high ground with glass. If you can see a red '
      + 'dot on you, you have already waited too long.',
    hint: LANE.COMPOUND_HIGH,
    concurrent: 6,
    globalAttackers: 4,
    music: 'combat_mid',
    // Marksmen first and alone for three seconds: the player gets one clean
    // beat to notice the laser telegraph before the suppressors arrive.
    groups: [
      { at: 0.0, archetype: 'marksman', count: 1, lanes: [LANE.COMPOUND_HIGH, LANE.MARKET_HIGH], approach: 'overwatch', squad: 'S' },
      { at: 3.5, archetype: 'marksman', count: 1, lanes: [LANE.MARKET_HIGH, LANE.COMPOUND_HIGH], approach: 'overwatch', squad: 'S' },
      { at: 9.0, archetype: 'rifleman', count: 2, lanes: [LANE.COMPOUND, LANE.MARKET], approach: 'hunt', squad: 'A',
        def: { aggression: 0.7, repositionChance: 0.6 } },
      { at: 20.0, archetype: 'assaulter', count: 2, lanes: [LANE.MARKET, LANE.CANAL_DEEP], approach: 'flank', squad: 'B' },
    ],
    trickle: {
      interval: [13, 18], count: [1, 1], total: 3, maxAlive: 6,
      lanes: [LANE.MARKET, LANE.COMPOUND], archetypes: [['rifleman', 0.7], ['marksman', 0.3]],
      approach: 'hunt',
    },
    pacing: { ceiling: 0.50, floor: 0.14, prodAfter: 8, relentlessCap: 19, lullTarget: 0.22 },
    win: { type: 'clear' },
    breather: 16,
  },

  // ══════════════════════════════════════════════════════════════ 4. PINCER
  {
    id: 'pincer',
    name: 'PINCER',
    objective: 'Two axes of advance. You cannot hold one angle.',
    brief: 'They have split. West through the market, east across the yard, '
      + 'and they are timing it so you always have your back to one of them.',
    hint: LANE.MARKET_HIGH,
    hintB: LANE.COMPOUND,
    concurrent: 8,
    globalAttackers: 4,
    music: 'combat_mid',
    // Deliberately ALTERNATING: west, east, west, east. Two separate squad keys
    // means two blackboards, so the AI's own flanking logic runs twice from two
    // different bearings instead of nine men queueing down one lane.
    groups: [
      { at: 0.0, archetype: 'rifleman', count: 2, lanes: [LANE.MARKET_HIGH, LANE.MARKET], approach: 'push', squad: 'W' },
      { at: 4.0, archetype: 'rifleman', count: 2, lanes: [LANE.COMPOUND, LANE.COMPOUND_HIGH], approach: 'push', squad: 'E' },
      { at: 12.0, archetype: 'assaulter', count: 2, lanes: [LANE.MARKET, LANE.MARKET_HIGH], approach: 'flank', squad: 'W' },
      { at: 17.0, archetype: 'assaulter', count: 2, lanes: [LANE.COMPOUND, LANE.CANAL_DEEP], approach: 'flank', squad: 'E' },
      { at: 26.0, archetype: 'marksman', count: 1, lanes: [LANE.BRIDGE, LANE.COMPOUND_HIGH], approach: 'overwatch', squad: 'S' },
    ],
    trickle: {
      interval: [10, 14], count: [1, 2], total: 4, maxAlive: 8,
      lanes: [LANE.MARKET, LANE.COMPOUND, LANE.MARKET_HIGH],
      archetypes: [['rifleman', 0.5], ['assaulter', 0.5]], approach: 'flank',
    },
    pacing: { ceiling: 0.55, floor: 0.16, prodAfter: 7, relentlessCap: 18, lullTarget: 0.24 },
    win: { type: 'clear' },
    breather: 17,
  },

  // ════════════════════════════════════════════════════════════ 5. IRONCLAD
  {
    id: 'ironclad',
    name: 'IRONCLAD',
    objective: 'Armoured gunners. Body shots will not do it.',
    brief: 'Two heavy gunners with plate and drum mags. Their armour eats '
      + 'centre-mass fire — take the head, or take the angle.',
    hint: LANE.COMPOUND,
    concurrent: 7,
    globalAttackers: 4,
    music: 'combat_high',
    // The heavies are the anchor and they never flank; the riflemen exist to
    // punish the player for standing still long enough to line up a helmet.
    groups: [
      { at: 0.0, archetype: 'heavy', count: 1, lanes: [LANE.COMPOUND, LANE.CANAL], approach: 'push', squad: 'H' },
      { at: 6.0, archetype: 'rifleman', count: 2, lanes: [LANE.COMPOUND, LANE.COMPOUND_HIGH], approach: 'hunt', squad: 'H' },
      { at: 15.0, archetype: 'heavy', count: 1, lanes: [LANE.MARKET, LANE.CANAL_DEEP], approach: 'push', squad: 'G' },
      { at: 21.0, archetype: 'assaulter', count: 2, lanes: [LANE.MARKET, LANE.MARKET_HIGH], approach: 'flank', squad: 'G' },
      { at: 30.0, archetype: 'marksman', count: 1, lanes: [LANE.MARKET_HIGH], approach: 'overwatch', squad: 'S' },
    ],
    trickle: {
      interval: [12, 17], count: [1, 1], total: 3, maxAlive: 7,
      lanes: [LANE.COMPOUND, LANE.CANAL_DEEP], archetypes: [['rifleman', 0.65], ['assaulter', 0.35]],
      approach: 'hunt',
    },
    pacing: { ceiling: 0.58, floor: 0.16, prodAfter: 8, relentlessCap: 18, lullTarget: 0.25 },
    win: { type: 'clear' },
    breather: 18,
  },

  // ═════════════════════════════════════════════════════════════ 6. JACKALS
  {
    id: 'jackals',
    name: 'JACKALS',
    objective: 'Fast movers, close range, no discipline. Keep moving.',
    brief: 'A whole element of light infantry sprinting the lanes. They will '
      + 'be inside your minimum range in seconds. Backpedal and reload early.',
    hint: LANE.CANAL_DEEP,
    hintB: LANE.MARKET,
    concurrent: 9,
    globalAttackers: 5,
    music: 'combat_high',
    // The one wave that is allowed to be chaotic. Short trickle interval, high
    // concurrency, low individual threat — the intensity comes from tempo.
    groups: [
      { at: 0.0, archetype: 'assaulter', count: 3, lanes: [LANE.CANAL_DEEP, LANE.CANAL], approach: 'charge', squad: 'J' },
      { at: 6.0, archetype: 'assaulter', count: 3, lanes: [LANE.MARKET, LANE.MARKET_HIGH], approach: 'charge', squad: 'K' },
      { at: 15.0, archetype: 'rifleman', count: 2, lanes: [LANE.COMPOUND], approach: 'push', squad: 'L',
        def: { aggression: 0.85, coverAffinity: 0.5, speedRun: 4.9 } },
    ],
    trickle: {
      interval: [7, 10], count: [1, 2], total: 6, maxAlive: 9,
      lanes: [LANE.CANAL_DEEP, LANE.MARKET, LANE.COMPOUND],
      archetypes: [['assaulter', 0.75], ['rifleman', 0.25]], approach: 'charge',
    },
    pacing: { ceiling: 0.62, floor: 0.18, prodAfter: 6, relentlessCap: 16, lullTarget: 0.26 },
    win: { type: 'clear' },
    breather: 20,
  },

  // ════════════════════════════════════════════════════════════ 7. BLACKOUT
  {
    id: 'blackout',
    name: 'BLACKOUT',
    objective: 'Combined assault on all three lanes. Hold until it stops.',
    brief: 'Everything they have left, at once, from everywhere. Use the '
      + 'crates, use the elevation, and do not get pinned in the channel.',
    hint: LANE.COMPOUND,
    hintB: LANE.MARKET_HIGH,
    concurrent: 10,
    globalAttackers: 5,
    music: 'combat_final',
    final: true,
    // Three explicit phases. The `hard` beats bypass the intensity ceiling —
    // this is the one place in the round where the director is allowed to
    // overwhelm on purpose, because the wave has a defined end.
    groups: [
      // phase 1 — the fix
      { at: 0.0, archetype: 'heavy', count: 1, lanes: [LANE.COMPOUND, LANE.CANAL], approach: 'push', squad: 'H', hard: true },
      { at: 2.0, archetype: 'rifleman', count: 2, lanes: [LANE.COMPOUND, LANE.COMPOUND_HIGH], approach: 'push', squad: 'H' },
      { at: 6.0, archetype: 'marksman', count: 1, lanes: [LANE.MARKET_HIGH], approach: 'overwatch', squad: 'S' },
      // phase 2 — the flanks
      { at: 16.0, archetype: 'assaulter', count: 3, lanes: [LANE.MARKET, LANE.MARKET_HIGH], approach: 'flank', squad: 'W' },
      { at: 22.0, archetype: 'rifleman', count: 2, lanes: [LANE.CANAL_DEEP, LANE.BRIDGE], approach: 'push', squad: 'C' },
      { at: 28.0, archetype: 'marksman', count: 1, lanes: [LANE.COMPOUND_HIGH, LANE.BRIDGE], approach: 'overwatch', squad: 'S' },
      // phase 3 — the last stand
      { at: 40.0, archetype: 'heavy', count: 1, lanes: [LANE.MARKET, LANE.COMPOUND], approach: 'push', squad: 'G', hard: true },
      { at: 44.0, archetype: 'assaulter', count: 3, lanes: [LANE.CANAL_DEEP, LANE.COMPOUND], approach: 'charge', squad: 'G', hard: true },
      { at: 52.0, archetype: 'rifleman', count: 2, lanes: [LANE.MARKET_HIGH, LANE.COMPOUND_HIGH], approach: 'overwatch', squad: 'Z' },
    ],
    trickle: {
      interval: [9, 13], count: [1, 2], total: 5, maxAlive: 10,
      lanes: [LANE.MARKET, LANE.COMPOUND, LANE.CANAL_DEEP, LANE.MARKET_HIGH],
      archetypes: [['rifleman', 0.4], ['assaulter', 0.4], ['marksman', 0.1], ['heavy', 0.1]],
      approach: 'push',
    },
    pacing: { ceiling: 0.74, floor: 0.20, prodAfter: 6, relentlessCap: 22, lullTarget: 0.30 },
    // The round does not end on the last body hitting the gravel — it ends six
    // seconds later, after the dust and the silence have registered.
    win: { type: 'clear_and_hold', hold: 6 },
    breather: 0,
  },
];

/* ══════════════════════════════════════════════════════════════════════════
   APPROACH PROFILES
   ══════════════════════════════════════════════════════════════════════════
   How a freshly spawned soldier believes the world to be. This is the whole
   difference between "an enemy appeared" and "an enemy was already moving on
   you when you found him".

     awareness  seeded awareness 0..1 (0.90+ = ENGAGED band on the first tick)
     lkpError   metres of gaussian error on the player's last known position;
                a relayed contact is "he's by the truck", never a GPS fix
     engageDelay extra seconds before this man is allowed a firing slot, so a
                group never opens up as one volley
     role       AI squad role hint: 1 suppress, 2 flank
     def        archetype overrides folded in on top of the group's own
*/
export const APPROACH = {
  patrol: { awareness: 0.0, lkpError: 0, engageDelay: [0.0, 0.4], role: 0 },
  hunt: { awareness: 0.52, lkpError: 9.0, engageDelay: [0.3, 1.1], role: 1 },
  push: { awareness: 0.72, lkpError: 5.5, engageDelay: [0.4, 1.4], role: 1,
    def: { aggression: 0.75, coverAffinity: 0.72 } },
  flank: { awareness: 0.62, lkpError: 7.0, engageDelay: [0.8, 2.2], role: 2,
    def: { flankWeight: 1.0, repositionChance: 0.7 } },
  charge: { awareness: 0.88, lkpError: 3.0, engageDelay: [0.2, 0.9], role: 1,
    def: { aggression: 0.98, coverAffinity: 0.34 } },
  overwatch: { awareness: 0.34, lkpError: 14.0, engageDelay: [1.2, 2.6], role: 1,
    def: { coverAffinity: 1.0, repositionChance: 0.12 } },
};

/** Weighted pick from a [[id, weight], ...] table. */
export function pickWeighted(table, rng) {
  let total = 0;
  for (let i = 0; i < table.length; i++) total += table[i][1];
  let r = (rng ? rng() : Math.random()) * total;
  for (let i = 0; i < table.length; i++) {
    r -= table[i][1];
    if (r <= 0) return table[i][0];
  }
  return table[table.length - 1][0];
}

/** Total bodies a wave can field, for the HUD's "N remaining" readout. */
export function waveBudget(wave) {
  let n = 0;
  for (let i = 0; i < wave.groups.length; i++) n += wave.groups[i].count;
  if (wave.trickle) n += wave.trickle.total || 0;
  return n;
}

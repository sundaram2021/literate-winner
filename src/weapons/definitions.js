// ---------------------------------------------------------------------------
// src/weapons/definitions.js — PURE DATA. No imports, no logic, no THREE.
//
// Every number a weapon "is" lives here: fire mode, rate, capacity, damage and
// its range curve, spread contributions, which recoil pattern it uses, ADS
// timing and eye relief, the reload TIMELINES, pose offsets for each movement
// state, audio tags, and shell-ejection physics.
//
// UNITS: metres, seconds, radians. Angles in the pose blocks are radians.
//
// ---------------------------------------------------------------------------
// RELOAD TIMELINES
//
// A reload is a set of parallel keyframe tracks, sampled and smootherstep-
// interpolated by Viewmodel.js:
//
//   pose[]   {t, p:[x,y,z], r:[rx,ry,rz]}   offset applied to the weapon root
//   handL[]  {t, p:[x,y,z], r:[rx,ry,rz]}   offset applied to the support hand
//   mag[]    {t, p:[x,y,z], r:[rx,ry,rz], hide}  the magazine part
//   shell[]  {t, p:[x,y,z], hide}           the loose shell (shotgun only)
//   events[] {t, e:'name'}                  fired once when t is crossed
//
// Event names the animation layer understands:
//   magRelease   the mag catch is pressed (audio + the button visibly pushes in)
//   magDrop      spawn a REAL physics body for the discarded magazine
//   magHide      hide the viewmodel magazine (it has left the weapon)
//   magShow      show it again (the fresh one is now in the hand)
//   magIn        the fresh magazine seats (audio + a small weapon jolt)
//   boltPull     the charging handle / bolt is drawn back
//   boltRelease  the bolt slams forward, chambering (audio + jolt)
//   pumpBack / pumpForward   the shotgun's forend cycle
//   shellIn      one shell is pushed into the tube
//   slideRelease the pistol's slide drops
//   ammoSet      ammo counters update, so the HUD number changes mid-animation
//   done         the animation is over even though the timeline still has tail
//
// TACTICAL vs EMPTY reloads have different timelines on purpose: the empty one
// is longer because it must also cycle the action, and it is the one where the
// weapon leaves the shoulder entirely.
// ---------------------------------------------------------------------------

/* ------------------------------------------------------- shell-casing physics */
const CASE_556 = {
  eject: true, size: [0.0048, 0.0048, 0.0230], mass: 0.012, surface: 'metal',
  speed: 3.1, spreadAngle: 0.30, spin: 26, delay: 0.012, up: 0.62, out: 1.0,
  audio: 'casing_metal',
};
const CASE_9MM = {
  eject: true, size: [0.0047, 0.0047, 0.0190], mass: 0.008, surface: 'metal',
  speed: 2.7, spreadAngle: 0.36, spin: 30, delay: 0.010, up: 0.70, out: 1.0,
  audio: 'casing_metal',
};
const CASE_12G = {
  eject: true, size: [0.0093, 0.0093, 0.0700], mass: 0.022, surface: 'rubber',
  speed: 2.2, spreadAngle: 0.22, spin: 14, delay: 0.030, up: 0.40, out: 1.0,
  audio: 'casing_shell',
};
const CASE_338 = {
  eject: true, size: [0.0060, 0.0060, 0.0700], mass: 0.021, surface: 'metal',
  speed: 1.7, spreadAngle: 0.18, spin: 10, delay: 0.0, up: 0.35, out: 1.0,
  audio: 'casing_metal',
};
const CASE_45 = {
  eject: true, size: [0.0060, 0.0060, 0.0225], mass: 0.011, surface: 'metal',
  speed: 2.5, spreadAngle: 0.34, spin: 24, delay: 0.010, up: 0.72, out: 1.0,
  audio: 'casing_metal',
};

/* --------------------------------------------------------------- pose blocks */
// Hip framing follows the CoD convention deliberately: lower-right, ~30-35% of
// frame width, a few degrees of cant, muzzle a few degrees left of centre. The
// p/r values are the weapon root in VIEW SPACE — the viewmodel camera sits at
// the origin looking down -Z — so these are literal camera-relative metres.
// HIP FRAMING, MEASURED NOT GUESSED. `qa/vmshot.cjs` rasterises the viewmodel's
// triangles through the viewmodel camera and reports the silhouette's true screen
// coverage, so these numbers are tuned against a real measurement:
//   pitch +0.115 rad (6.6 deg muzzle-up, the CoD convention) lifts the barrel
//   ABOVE the support wrist so it is not swallowed by the forearm, and makes it
//   recede toward the upper-centre-left; yaw 0.110 rad keeps the muzzle just
//   right of frame centre with the receiver at ~72% horizontal; roll -0.087 rad
//   is the canonical 5 deg cant.
const POSE_RIFLE = {
  hip: { p: [0.1660, -0.1580, -0.3400], r: [0.1150, 0.1100, -0.0870] },
  sprint: { p: [0.1044, -0.1720, -0.2950], r: [-0.2600, 0.5100, -0.4400] },
  tacSprint: { p: [0.0936, -0.2050, -0.2650], r: [-0.4400, 0.7100, -0.6600] },
  slide: { p: [0.0756, -0.1750, -0.2450], r: [0.1800, 0.3900, -0.5200] },
  crouch: { p: [0.1640, -0.1490, -0.3450], r: [0.1100, 0.1060, -0.0820] },
  air: { p: [0.1690, -0.1740, -0.3350], r: [0.1600, 0.1150, -0.1180] },
  mantle: { p: [0.1476, -0.2200, -0.2550], r: [-0.5000, 0.7900, -0.9000] },
  lowered: { p: [0.1224, -0.4200, -0.3150], r: [-0.9000, 0.2900, -0.2000] },
  inspect: { p: [0.0648, -0.1500, -0.3950], r: [0.1200, -0.8100, 0.3500] },
};
const POSE_SMG = {
  hip: { p: [0.1166, -0.1320, -0.3050], r: [0.0350, 0.1520, -0.0800] },
  sprint: { p: [0.1008, -0.1650, -0.2750], r: [-0.2800, 0.5300, -0.4600] },
  tacSprint: { p: [0.0900, -0.1980, -0.2500], r: [-0.4600, 0.7300, -0.6800] },
  slide: { p: [0.0720, -0.1700, -0.2300], r: [0.1900, 0.4100, -0.5400] },
  crouch: { p: [0.1152, -0.1230, -0.3100], r: [0.0300, 0.1470, -0.0750] },
  air: { p: [0.1195, -0.1480, -0.3000], r: [0.0850, 0.1580, -0.1150] },
  mantle: { p: [0.1426, -0.2100, -0.2400], r: [-0.5200, 0.8100, -0.9200] },
  lowered: { p: [0.1181, -0.4100, -0.2950], r: [-0.9200, 0.3100, -0.2200] },
  inspect: { p: [0.0612, -0.1420, -0.3650], r: [0.1400, -0.8600, 0.3800] },
};
const POSE_SHOTGUN = {
  hip: { p: [0.1253, -0.1560, -0.3400], r: [0.0260, 0.1400, -0.0680] },
  sprint: { p: [0.1080, -0.1880, -0.3050], r: [-0.2400, 0.4900, -0.4200] },
  tacSprint: { p: [0.0972, -0.2200, -0.2800], r: [-0.4200, 0.6900, -0.6400] },
  slide: { p: [0.0792, -0.1900, -0.2550], r: [0.1700, 0.3800, -0.5000] },
  crouch: { p: [0.1238, -0.1460, -0.3450], r: [0.0220, 0.1370, -0.0640] },
  air: { p: [0.1282, -0.1720, -0.3350], r: [0.0760, 0.1460, -0.1050] },
  mantle: { p: [0.1512, -0.2350, -0.2650], r: [-0.4800, 0.7700, -0.8800] },
  lowered: { p: [0.1267, -0.4400, -0.3250], r: [-0.8800, 0.2800, -0.1900] },
  inspect: { p: [0.0684, -0.1650, -0.4150], r: [0.1000, -0.7600, 0.3200] },
};
const POSE_SNIPER = {
  hip: { p: [0.1282, -0.1620, -0.3450], r: [0.0240, 0.1380, -0.0640] },
  sprint: { p: [0.1094, -0.1950, -0.3100], r: [-0.2300, 0.4800, -0.4100] },
  tacSprint: { p: [0.0994, -0.2280, -0.2850], r: [-0.4100, 0.6800, -0.6300] },
  slide: { p: [0.0806, -0.1960, -0.2600], r: [0.1650, 0.3750, -0.4900] },
  crouch: { p: [0.1267, -0.1520, -0.3500], r: [0.0200, 0.1350, -0.0600] },
  air: { p: [0.1310, -0.1780, -0.3400], r: [0.0740, 0.1440, -0.1020] },
  mantle: { p: [0.1541, -0.2420, -0.2700], r: [-0.4700, 0.7600, -0.8700] },
  lowered: { p: [0.1296, -0.4500, -0.3300], r: [-0.8700, 0.2700, -0.1800] },
  inspect: { p: [0.0720, -0.1700, -0.4350], r: [0.0900, -0.7300, 0.3000] },
};
const POSE_PISTOL = {
  hip: { p: [0.0850, -0.1180, -0.3350], r: [0.0400, 0.1200, -0.0500] },
  sprint: { p: [0.0756, -0.1520, -0.3000], r: [-0.3200, 0.3900, -0.3200] },
  tacSprint: { p: [0.0684, -0.1820, -0.2750], r: [-0.5200, 0.5300, -0.5000] },
  slide: { p: [0.0540, -0.1600, -0.2550], r: [0.2000, 0.3300, -0.4200] },
  crouch: { p: [0.0835, -0.1100, -0.3400], r: [0.0360, 0.1180, -0.0460] },
  air: { p: [0.0878, -0.1330, -0.3300], r: [0.0900, 0.1260, -0.0800] },
  mantle: { p: [0.1044, -0.2000, -0.2550], r: [-0.5600, 0.6100, -0.7000] },
  lowered: { p: [0.0864, -0.3800, -0.3250], r: [-0.9600, 0.2300, -0.1400] },
  inspect: { p: [0.0446, -0.1200, -0.3550], r: [0.1600, -0.9600, 0.4200] },
};
const POSE_KNIFE = {
  hip: { p: [0.1116, -0.1500, -0.2950], r: [0.1000, 0.3400, -0.3000] },
  sprint: { p: [0.1008, -0.1800, -0.2750], r: [-0.2000, 0.5900, -0.5000] },
  tacSprint: { p: [0.0936, -0.2000, -0.2550], r: [-0.3600, 0.7500, -0.7000] },
  slide: { p: [0.0720, -0.1800, -0.2350], r: [0.2000, 0.4300, -0.5600] },
  crouch: { p: [0.1102, -0.1420, -0.3000], r: [0.0960, 0.3300, -0.2900] },
  air: { p: [0.1145, -0.1660, -0.2900], r: [0.1500, 0.3500, -0.3400] },
  mantle: { p: [0.1368, -0.2200, -0.2350], r: [-0.4000, 0.8300, -0.9400] },
  lowered: { p: [0.1123, -0.4200, -0.2850], r: [-0.9000, 0.3900, -0.3000] },
  inspect: { p: [0.0648, -0.1300, -0.3150], r: [0.2000, -0.9100, 0.6000] },
};

/* --------------------------------------------------------- reload timelines */

/**
 * AR-pattern tactical reload (a round is still chambered). The weapon cants
 * inboard and drops slightly, the support hand strips the magazine free and
 * goes off the bottom of the frame for a fresh one, seats it with a real jolt,
 * and the weapon returns. 2.05 s — about right for a trained shooter.
 */
const RELOAD_RIFLE_TAC = {
  time: 2.05,
  pose: [
    { t: 0.00, p: [0, 0, 0], r: [0, 0, 0] },
    { t: 0.16, p: [0.010, -0.030, 0.014], r: [0.10, -0.30, 0.34] },
    { t: 0.55, p: [0.014, -0.042, 0.020], r: [0.14, -0.36, 0.44] },
    { t: 1.15, p: [0.008, -0.026, 0.010], r: [0.08, -0.24, 0.30] },
    { t: 1.32, p: [0.004, -0.006, -0.004], r: [-0.05, -0.10, 0.14] },
    { t: 1.72, p: [0.002, -0.010, 0.004], r: [0.03, -0.06, 0.06] },
    { t: 2.05, p: [0, 0, 0], r: [0, 0, 0] },
  ],
  handL: [
    { t: 0.00, p: [0, 0, 0], r: [0, 0, 0] },
    { t: 0.22, p: [0.030, -0.070, 0.170], r: [0.30, 0.20, -0.35] },
    { t: 0.42, p: [0.020, -0.230, 0.180], r: [0.55, 0.30, -0.50] },
    { t: 0.72, p: [0.030, -0.330, 0.150], r: [0.70, 0.30, -0.55] },
    { t: 1.02, p: [0.020, -0.190, 0.170], r: [0.50, 0.25, -0.45] },
    { t: 1.24, p: [0.010, -0.050, 0.100], r: [0.20, 0.12, -0.22] },
    { t: 1.55, p: [0, 0, 0], r: [0, 0, 0] },
  ],
  mag: [
    { t: 0.00, p: [0, 0, 0], r: [0, 0, 0] },
    { t: 0.30, p: [0, -0.012, 0], r: [0.02, 0, 0] },
    { t: 0.36, p: [0, -0.110, 0.010], r: [0.20, 0.04, 0.02], hide: true },
    { t: 1.00, p: [0, -0.150, 0.020], r: [0.30, 0, 0], hide: true },
    { t: 1.06, p: [0, -0.058, 0.004], r: [0.10, 0, 0] },
    { t: 1.22, p: [0, 0, 0], r: [0, 0, 0] },
    { t: 2.05, p: [0, 0, 0], r: [0, 0, 0] },
  ],
  events: [
    { t: 0.24, e: 'magRelease' },
    { t: 0.34, e: 'magDrop' },
    { t: 0.36, e: 'magHide' },
    { t: 1.02, e: 'magShow' },
    { t: 1.22, e: 'magIn' },
    { t: 1.30, e: 'ammoSet' },
    { t: 1.90, e: 'done' },
  ],
};

/** Empty reload: same strip-and-seat, then the charging handle is cycled. */
const RELOAD_RIFLE_EMPTY = {
  time: 2.72,
  pose: [
    { t: 0.00, p: [0, 0, 0], r: [0, 0, 0] },
    { t: 0.16, p: [0.012, -0.034, 0.016], r: [0.11, -0.32, 0.36] },
    { t: 0.55, p: [0.016, -0.048, 0.022], r: [0.15, -0.38, 0.46] },
    { t: 1.15, p: [0.010, -0.030, 0.012], r: [0.09, -0.26, 0.32] },
    { t: 1.34, p: [0.004, -0.008, -0.004], r: [-0.05, -0.12, 0.16] },
    { t: 1.70, p: [0.020, -0.020, 0.010], r: [0.06, -0.50, 0.20] },
    { t: 2.05, p: [0.024, -0.024, 0.014], r: [0.08, -0.58, 0.24] },
    { t: 2.30, p: [0.010, -0.010, 0.004], r: [0.02, -0.24, 0.10] },
    { t: 2.72, p: [0, 0, 0], r: [0, 0, 0] },
  ],
  handL: [
    { t: 0.00, p: [0, 0, 0], r: [0, 0, 0] },
    { t: 0.22, p: [0.030, -0.070, 0.170], r: [0.30, 0.20, -0.35] },
    { t: 0.42, p: [0.020, -0.235, 0.180], r: [0.56, 0.30, -0.50] },
    { t: 0.72, p: [0.030, -0.335, 0.150], r: [0.72, 0.30, -0.55] },
    { t: 1.02, p: [0.020, -0.195, 0.170], r: [0.52, 0.25, -0.45] },
    { t: 1.26, p: [0.010, -0.050, 0.100], r: [0.20, 0.12, -0.22] },
    { t: 1.52, p: [0.030, 0.040, 0.240], r: [-0.30, 0.30, -0.30] },
    { t: 1.86, p: [0.020, 0.070, 0.310], r: [-0.45, 0.35, -0.34] },
    { t: 2.10, p: [0.030, 0.040, 0.230], r: [-0.28, 0.28, -0.28] },
    { t: 2.42, p: [0, 0, 0], r: [0, 0, 0] },
  ],
  mag: RELOAD_RIFLE_TAC.mag,
  events: [
    { t: 0.24, e: 'magRelease' },
    { t: 0.34, e: 'magDrop' },
    { t: 0.36, e: 'magHide' },
    { t: 1.02, e: 'magShow' },
    { t: 1.24, e: 'magIn' },
    { t: 1.78, e: 'boltPull' },
    { t: 2.02, e: 'boltRelease' },
    { t: 2.08, e: 'ammoSet' },
    { t: 2.56, e: 'done' },
  ],
};

const RELOAD_SMG_TAC = {
  time: 1.68,
  pose: [
    { t: 0.00, p: [0, 0, 0], r: [0, 0, 0] },
    { t: 0.14, p: [0.008, -0.026, 0.012], r: [0.10, -0.28, 0.32] },
    { t: 0.48, p: [0.012, -0.038, 0.018], r: [0.14, -0.34, 0.42] },
    { t: 0.98, p: [0.006, -0.020, 0.008], r: [0.06, -0.20, 0.26] },
    { t: 1.10, p: [0.002, -0.004, -0.004], r: [-0.06, -0.08, 0.12] },
    { t: 1.68, p: [0, 0, 0], r: [0, 0, 0] },
  ],
  handL: [
    { t: 0.00, p: [0, 0, 0], r: [0, 0, 0] },
    { t: 0.18, p: [0.040, -0.090, 0.170], r: [0.34, 0.24, -0.38] },
    { t: 0.38, p: [0.030, -0.250, 0.190], r: [0.60, 0.32, -0.52] },
    { t: 0.62, p: [0.040, -0.340, 0.160], r: [0.74, 0.32, -0.56] },
    { t: 0.88, p: [0.030, -0.180, 0.170], r: [0.48, 0.24, -0.44] },
    { t: 1.06, p: [0.014, -0.040, 0.090], r: [0.18, 0.10, -0.20] },
    { t: 1.32, p: [0, 0, 0], r: [0, 0, 0] },
  ],
  mag: [
    { t: 0.00, p: [0, 0, 0], r: [0, 0, 0] },
    { t: 0.24, p: [0, -0.014, 0], r: [0.02, 0, 0] },
    { t: 0.30, p: [0, -0.130, 0.012], r: [0.24, 0.05, 0.02], hide: true },
    { t: 0.86, p: [0, -0.170, 0.024], r: [0.34, 0, 0], hide: true },
    { t: 0.92, p: [0, -0.062, 0.006], r: [0.12, 0, 0] },
    { t: 1.06, p: [0, 0, 0], r: [0, 0, 0] },
    { t: 1.68, p: [0, 0, 0], r: [0, 0, 0] },
  ],
  events: [
    { t: 0.20, e: 'magRelease' },
    { t: 0.28, e: 'magDrop' },
    { t: 0.30, e: 'magHide' },
    { t: 0.88, e: 'magShow' },
    { t: 1.06, e: 'magIn' },
    { t: 1.12, e: 'ammoSet' },
    { t: 1.54, e: 'done' },
  ],
};

const RELOAD_SMG_EMPTY = {
  time: 2.20,
  pose: [
    { t: 0.00, p: [0, 0, 0], r: [0, 0, 0] },
    { t: 0.14, p: [0.008, -0.026, 0.012], r: [0.10, -0.28, 0.32] },
    { t: 0.48, p: [0.012, -0.038, 0.018], r: [0.14, -0.34, 0.42] },
    { t: 0.98, p: [0.006, -0.020, 0.008], r: [0.06, -0.20, 0.26] },
    { t: 1.10, p: [0.002, -0.004, -0.004], r: [-0.06, -0.08, 0.12] },
    { t: 1.42, p: [0.018, -0.018, 0.010], r: [0.06, -0.46, 0.20] },
    { t: 1.66, p: [0.020, -0.020, 0.012], r: [0.07, -0.52, 0.22] },
    { t: 1.86, p: [0.008, -0.008, 0.004], r: [0.02, -0.20, 0.08] },
    { t: 2.20, p: [0, 0, 0], r: [0, 0, 0] },
  ],
  handL: RELOAD_SMG_TAC.handL,
  mag: RELOAD_SMG_TAC.mag,
  events: [
    { t: 0.20, e: 'magRelease' },
    { t: 0.28, e: 'magDrop' },
    { t: 0.30, e: 'magHide' },
    { t: 0.88, e: 'magShow' },
    { t: 1.06, e: 'magIn' },
    { t: 1.40, e: 'boltPull' },
    { t: 1.62, e: 'boltRelease' },
    { t: 1.68, e: 'ammoSet' },
    { t: 2.04, e: 'done' },
  ],
};

/**
 * Shotgun: shells go in ONE AT A TIME, so this timeline is a single-shell cycle
 * the weapon system repeats until the tube is full or the player interrupts.
 * That is how every real pump reload works, and it means the player can break
 * off after two shells and fight — a tactical choice the other four do not
 * offer, and the reason `loop: true` exists.
 */
const RELOAD_SHOTGUN_SHELL = {
  time: 0.62,
  loop: true,
  pose: [
    { t: 0.00, p: [0, 0, 0], r: [0, 0, 0] },
    { t: 0.14, p: [0.014, -0.036, 0.016], r: [0.22, -0.34, 0.50] },
    { t: 0.34, p: [0.016, -0.040, 0.018], r: [0.24, -0.36, 0.54] },
    { t: 0.50, p: [0.008, -0.020, 0.008], r: [0.12, -0.18, 0.28] },
    { t: 0.62, p: [0, 0, 0], r: [0, 0, 0] },
  ],
  handL: [
    { t: 0.00, p: [0, 0, 0], r: [0, 0, 0] },
    { t: 0.16, p: [0.020, -0.220, 0.130], r: [0.50, 0.20, -0.40] },
    { t: 0.30, p: [0.040, -0.070, 0.060], r: [0.28, 0.10, -0.22] },
    { t: 0.40, p: [0.046, -0.046, 0.030], r: [0.20, 0.06, -0.14] },
    { t: 0.62, p: [0, 0, 0], r: [0, 0, 0] },
  ],
  shell: [
    { t: 0.00, p: [0, -0.30, 0.10], hide: true },
    { t: 0.18, p: [0.020, -0.130, 0.070], hide: false },
    { t: 0.36, p: [0.004, -0.014, 0.006], hide: false },
    { t: 0.44, p: [0, 0, -0.010], hide: true },
    { t: 0.62, p: [0, -0.30, 0.10], hide: true },
  ],
  events: [
    { t: 0.36, e: 'shellIn' },
    { t: 0.42, e: 'ammoSet' },
    { t: 0.56, e: 'done' },
  ],
};

const RELOAD_SNIPER_TAC = {
  time: 2.55,
  pose: [
    { t: 0.00, p: [0, 0, 0], r: [0, 0, 0] },
    { t: 0.20, p: [0.014, -0.046, 0.020], r: [0.12, -0.34, 0.40] },
    { t: 0.70, p: [0.018, -0.056, 0.026], r: [0.16, -0.40, 0.50] },
    { t: 1.45, p: [0.010, -0.032, 0.014], r: [0.08, -0.26, 0.32] },
    { t: 1.66, p: [0.004, -0.008, -0.004], r: [-0.05, -0.12, 0.16] },
    { t: 2.10, p: [0.002, -0.012, 0.006], r: [0.03, -0.07, 0.07] },
    { t: 2.55, p: [0, 0, 0], r: [0, 0, 0] },
  ],
  handL: [
    { t: 0.00, p: [0, 0, 0], r: [0, 0, 0] },
    { t: 0.26, p: [0.030, -0.090, 0.220], r: [0.32, 0.22, -0.36] },
    { t: 0.52, p: [0.020, -0.270, 0.230], r: [0.58, 0.32, -0.52] },
    { t: 0.90, p: [0.030, -0.360, 0.200], r: [0.72, 0.32, -0.56] },
    { t: 1.26, p: [0.020, -0.210, 0.220], r: [0.52, 0.26, -0.46] },
    { t: 1.54, p: [0.010, -0.060, 0.130], r: [0.20, 0.12, -0.22] },
    { t: 1.94, p: [0, 0, 0], r: [0, 0, 0] },
  ],
  mag: [
    { t: 0.00, p: [0, 0, 0], r: [0, 0, 0] },
    { t: 0.36, p: [0, -0.012, 0], r: [0.02, 0, 0] },
    { t: 0.44, p: [0, -0.120, 0.010], r: [0.22, 0.04, 0.02], hide: true },
    { t: 1.24, p: [0, -0.160, 0.020], r: [0.32, 0, 0], hide: true },
    { t: 1.32, p: [0, -0.060, 0.004], r: [0.10, 0, 0] },
    { t: 1.52, p: [0, 0, 0], r: [0, 0, 0] },
    { t: 2.55, p: [0, 0, 0], r: [0, 0, 0] },
  ],
  events: [
    { t: 0.30, e: 'magRelease' },
    { t: 0.42, e: 'magDrop' },
    { t: 0.44, e: 'magHide' },
    { t: 1.26, e: 'magShow' },
    { t: 1.52, e: 'magIn' },
    { t: 1.60, e: 'ammoSet' },
    { t: 2.36, e: 'done' },
  ],
};

const RELOAD_SNIPER_EMPTY = {
  time: 3.05,
  pose: RELOAD_SNIPER_TAC.pose,
  handL: RELOAD_SNIPER_TAC.handL,
  mag: RELOAD_SNIPER_TAC.mag,
  events: [
    { t: 0.30, e: 'magRelease' },
    { t: 0.42, e: 'magDrop' },
    { t: 0.44, e: 'magHide' },
    { t: 1.26, e: 'magShow' },
    { t: 1.52, e: 'magIn' },
    { t: 2.00, e: 'boltPull' },
    { t: 2.42, e: 'boltRelease' },
    { t: 2.50, e: 'ammoSet' },
    { t: 2.88, e: 'done' },
  ],
};

const RELOAD_PISTOL_TAC = {
  time: 1.52,
  pose: [
    { t: 0.00, p: [0, 0, 0], r: [0, 0, 0] },
    { t: 0.12, p: [0.010, -0.024, 0.014], r: [0.16, -0.24, 0.44] },
    { t: 0.42, p: [0.014, -0.032, 0.018], r: [0.20, -0.28, 0.54] },
    { t: 0.86, p: [0.008, -0.018, 0.008], r: [0.10, -0.16, 0.30] },
    { t: 0.98, p: [0.002, -0.004, -0.004], r: [-0.06, -0.06, 0.10] },
    { t: 1.52, p: [0, 0, 0], r: [0, 0, 0] },
  ],
  handL: [
    { t: 0.00, p: [0, 0, 0], r: [0, 0, 0] },
    { t: 0.16, p: [0.010, -0.180, 0.090], r: [0.40, 0.16, -0.30] },
    { t: 0.36, p: [0.020, -0.320, 0.110], r: [0.66, 0.24, -0.44] },
    { t: 0.64, p: [0.014, -0.170, 0.090], r: [0.42, 0.18, -0.32] },
    { t: 0.88, p: [0.006, -0.040, 0.040], r: [0.14, 0.08, -0.14] },
    { t: 1.18, p: [0, 0, 0], r: [0, 0, 0] },
  ],
  mag: [
    { t: 0.00, p: [0, 0, 0], r: [0, 0, 0] },
    { t: 0.18, p: [0, -0.010, 0], r: [0, 0, 0] },
    { t: 0.24, p: [0, -0.110, 0.008], r: [0.16, 0.03, 0.02], hide: true },
    { t: 0.72, p: [0, -0.150, 0.016], r: [0.24, 0, 0], hide: true },
    { t: 0.78, p: [0, -0.055, 0.004], r: [0.08, 0, 0] },
    { t: 0.92, p: [0, 0, 0], r: [0, 0, 0] },
    { t: 1.52, p: [0, 0, 0], r: [0, 0, 0] },
  ],
  events: [
    { t: 0.14, e: 'magRelease' },
    { t: 0.22, e: 'magDrop' },
    { t: 0.24, e: 'magHide' },
    { t: 0.74, e: 'magShow' },
    { t: 0.92, e: 'magIn' },
    { t: 0.98, e: 'ammoSet' },
    { t: 1.38, e: 'done' },
  ],
};

const RELOAD_PISTOL_EMPTY = {
  time: 1.94,
  pose: RELOAD_PISTOL_TAC.pose,
  handL: RELOAD_PISTOL_TAC.handL,
  mag: RELOAD_PISTOL_TAC.mag,
  events: [
    { t: 0.14, e: 'magRelease' },
    { t: 0.22, e: 'magDrop' },
    { t: 0.24, e: 'magHide' },
    { t: 0.74, e: 'magShow' },
    { t: 0.92, e: 'magIn' },
    { t: 1.34, e: 'slideRelease' },
    { t: 1.40, e: 'ammoSet' },
    { t: 1.80, e: 'done' },
  ],
};

/* ============================================================== the arsenal */

export const WEAPONS = [
  /* ------------------------------------------------------------------ KRG-8 */
  {
    id: 'krg8',
    name: 'KRG-8',
    displayName: 'KRG-8',
    longName: 'KRG-8 Assault Rifle',
    cls: 'rifle',
    slot: 0,
    model: 'krg8',
    optic: 'reddot',

    fireMode: 'auto',
    rpm: 750,
    magSize: 30,
    reserve: 210,
    maxReserve: 300,
    chamberExtra: true,          // a tactical reload keeps the chambered round

    damage: {
      max: 33, min: 21, rangeNear: 28, rangeFar: 62,
      penFloor: 0.45, armourPierce: 0.40, armourScale: 0.55,
    },
    ballistics: { energy: 100, maxDist: 260, impulse: 3.4 },
    pellets: 1,
    spread: {
      base: 0.0165, ads: 0.115, move: 0.030, air: 0.028, crouch: 0.78,
      slide: 1.9, bloomMax: 0.048, max: 0.20,
    },
    bloomPerShot: 0.0058,
    bloomRecover: 0.075,

    recoilPattern: 'krg8',
    recoil: {
      gain: 1.0, adsReduction: 0.28, moveGain: 0.30, crouchReduction: 0.18,
      randomness: 0.17, vmGain: 1.0, vmBack: 0.0135, vmPitchMul: 2.4,
      vmYawMul: 1.5, vmRoll: 0.055, shake: 0.30, resetTime: 0.30, decayRate: 3.6,
    },
    shakeKick: 0.30,

    ads: { time: 0.235, eyeRelief: 0.1680, cant: 0.0, sensScale: 0.72 },
    reload: { tactical: RELOAD_RIFLE_TAC, empty: RELOAD_RIFLE_EMPTY },
    switchTime: { lower: 0.24, raise: 0.34 },

    tracerEvery: 3,
    tracerSpeed: 400,
    shell: CASE_556,
    pose: POSE_RIFLE,

    audio: {
      fire: 'krg8_fire', fireTail: 'rifle_tail', dry: 'dry_click',
      magRelease: 'mag_release', magOut: 'mag_out', magIn: 'mag_in',
      boltPull: 'bolt_pull', boltRelease: 'bolt_release',
      raise: 'weapon_raise', lower: 'weapon_lower', inspect: 'weapon_handle',
      firePitch: 1.0,
    },
    hud: { crosshair: 'cross', ammoType: '5.56x45' },
  },

  /* --------------------------------------------------------------- VECTOR-9 */
  {
    id: 'vector9',
    name: 'VECTOR-9',
    displayName: 'VECTOR-9',
    longName: 'VECTOR-9 Submachine Gun',
    cls: 'smg',
    slot: 1,
    model: 'vector9',
    optic: 'irons',

    fireMode: 'auto',
    rpm: 1050,
    magSize: 32,
    reserve: 256,
    maxReserve: 320,
    chamberExtra: true,

    damage: {
      max: 22, min: 12, rangeNear: 14, rangeFar: 34,
      penFloor: 0.35, armourPierce: 0.22, armourScale: 0.62,
    },
    ballistics: { energy: 62, maxDist: 180, impulse: 2.4 },
    pellets: 1,
    // Hip-fire viable by design: a small base cone but a big bloom, so the
    // first six rounds from the hip land and the next twenty do not.
    spread: {
      base: 0.0210, ads: 0.190, move: 0.020, air: 0.030, crouch: 0.82,
      slide: 1.7, bloomMax: 0.080, max: 0.24,
    },
    bloomPerShot: 0.0072,
    bloomRecover: 0.090,

    recoilPattern: 'vector9',
    recoil: {
      gain: 1.0, adsReduction: 0.24, moveGain: 0.22, crouchReduction: 0.15,
      randomness: 0.26, vmGain: 0.82, vmBack: 0.0100, vmPitchMul: 2.2,
      vmYawMul: 1.7, vmRoll: 0.062, shake: 0.21, resetTime: 0.26, decayRate: 4.4,
    },
    shakeKick: 0.21,

    ads: { time: 0.165, eyeRelief: 0.1480, cant: 0.0, sensScale: 0.80 },
    reload: { tactical: RELOAD_SMG_TAC, empty: RELOAD_SMG_EMPTY },
    switchTime: { lower: 0.19, raise: 0.27 },

    tracerEvery: 4,
    tracerSpeed: 330,
    shell: CASE_9MM,
    pose: POSE_SMG,

    audio: {
      fire: 'vector9_fire', fireTail: 'smg_tail', dry: 'dry_click',
      magRelease: 'mag_release', magOut: 'mag_out', magIn: 'mag_in',
      boltPull: 'bolt_pull', boltRelease: 'bolt_release',
      raise: 'weapon_raise', lower: 'weapon_lower', inspect: 'weapon_handle',
      firePitch: 1.22,
    },
    hud: { crosshair: 'cross_wide', ammoType: '9x19' },
  },

  /* -------------------------------------------------------- M-870 BREACHER */
  {
    id: 'breacher',
    name: 'M-870 BREACHER',
    displayName: 'M-870',
    longName: 'M-870 Breacher',
    cls: 'shotgun',
    slot: 2,
    model: 'breacher',
    optic: 'irons',

    fireMode: 'pump',
    rpm: 78,                     // limited by the pump cycle, not the trigger
    pumpTime: 0.62,
    magSize: 6,
    reserve: 30,
    maxReserve: 48,
    chamberExtra: false,
    tubeFed: true,               // shells load one at a time; reload is loopable

    // Per pellet. Eleven pellets of 13.5 is 148 at contact and ~33 at 19 m —
    // the classic devastating-then-useless shotgun curve.
    damage: {
      max: 13.5, min: 3.0, rangeNear: 7.0, rangeFar: 19.0,
      penFloor: 0.30, armourPierce: 0.18, armourScale: 0.70,
    },
    ballistics: { energy: 44, maxDist: 60, impulse: 2.0 },
    pellets: 11,
    spread: {
      base: 0.055, ads: 0.66, move: 0.020, air: 0.020, crouch: 0.90,
      slide: 1.3, bloomMax: 0.010, max: 0.13,
    },
    bloomPerShot: 0.004,
    bloomRecover: 0.10,

    recoilPattern: 'breacher',
    recoil: {
      gain: 1.0, adsReduction: 0.20, moveGain: 0.18, crouchReduction: 0.20,
      randomness: 0.14, vmGain: 1.9, vmBack: 0.0300, vmPitchMul: 1.5,
      vmYawMul: 0.9, vmRoll: 0.085, shake: 0.85, resetTime: 0.70, decayRate: 2.0,
    },
    shakeKick: 0.85,

    ads: { time: 0.245, eyeRelief: 0.1900, cant: 0.0, sensScale: 0.78 },
    reload: { shell: RELOAD_SHOTGUN_SHELL, tactical: RELOAD_SHOTGUN_SHELL, empty: RELOAD_SHOTGUN_SHELL },
    switchTime: { lower: 0.26, raise: 0.38 },

    tracerEvery: 6,
    tracerSpeed: 260,
    shell: CASE_12G,
    pose: POSE_SHOTGUN,

    audio: {
      fire: 'breacher_fire', fireTail: 'shotgun_tail', dry: 'dry_click',
      pumpBack: 'pump_back', pumpForward: 'pump_forward', shellIn: 'shell_insert',
      raise: 'weapon_raise', lower: 'weapon_lower', inspect: 'weapon_handle',
      firePitch: 0.86,
    },
    hud: { crosshair: 'cross_shotgun', ammoType: '12 GA' },
  },

  /* ------------------------------------------------------------------ LRS-7 */
  {
    id: 'lrs7',
    name: 'LRS-7',
    displayName: 'LRS-7',
    longName: 'LRS-7 Precision Rifle',
    cls: 'sniper',
    slot: 3,
    model: 'lrs7',
    optic: 'scope',

    fireMode: 'bolt',
    rpm: 42,
    boltTime: 1.05,
    magSize: 5,
    reserve: 30,
    maxReserve: 45,
    chamberExtra: true,

    // One-shot-kill to the chest: 118 beats a 100 hp target out past 100 m,
    // and the 3.2x head multiplier makes it academic.
    damage: {
      max: 118, min: 92, rangeNear: 110, rangeFar: 220,
      penFloor: 0.70, armourPierce: 0.72, armourScale: 0.40,
    },
    ballistics: { energy: 240, maxDist: 400, impulse: 9.0 },
    pellets: 1,
    spread: {
      base: 0.028, ads: 0.0025, move: 0.045, air: 0.055, crouch: 0.70,
      slide: 2.2, bloomMax: 0.030, max: 0.22,
    },
    bloomPerShot: 0.010,
    bloomRecover: 0.05,

    recoilPattern: 'lrs7',
    recoil: {
      gain: 1.0, adsReduction: 0.30, moveGain: 0.20, crouchReduction: 0.24,
      randomness: 0.12, vmGain: 2.3, vmBack: 0.0360, vmPitchMul: 1.4,
      vmYawMul: 0.8, vmRoll: 0.070, shake: 1.05, resetTime: 1.20, decayRate: 1.4,
    },
    shakeKick: 1.05,

    ads: {
      time: 0.400, eyeRelief: 0.0900, cant: 0.0, sensScale: 0.34,
      // Real magnification: the 55 deg ADS FOV narrowed to 16 deg is 3.55x, and
      // the overlay's reticle subtension is derived from exactly this number.
      scopedFov: 16.0,
      scope: true,
      holdBreath: { time: 4.2, recover: 6.0, swayScale: 0.18 },
    },
    reload: { tactical: RELOAD_SNIPER_TAC, empty: RELOAD_SNIPER_EMPTY },
    switchTime: { lower: 0.30, raise: 0.44 },

    tracerEvery: 1,
    tracerSpeed: 780,
    shell: CASE_338,
    pose: POSE_SNIPER,

    audio: {
      fire: 'lrs7_fire', fireTail: 'sniper_tail', dry: 'dry_click',
      boltPull: 'bolt_pull_heavy', boltRelease: 'bolt_release_heavy',
      magRelease: 'mag_release', magOut: 'mag_out', magIn: 'mag_in',
      raise: 'weapon_raise', lower: 'weapon_lower', inspect: 'weapon_handle',
      breathIn: 'breath_in', breathOut: 'breath_out',
      firePitch: 0.78,
    },
    hud: { crosshair: 'dot', ammoType: '.338 LM' },
  },

  /* ------------------------------------------------------------- SIDEARM-45 */
  {
    id: 'sidearm45',
    name: 'SIDEARM-45',
    displayName: 'SIDEARM-45',
    longName: 'Sidearm-45',
    cls: 'pistol',
    slot: 4,
    model: 'sidearm45',
    optic: 'irons',
    sidearm: true,

    fireMode: 'single',
    rpm: 400,
    magSize: 12,
    reserve: 60,
    maxReserve: 96,
    chamberExtra: true,

    damage: {
      max: 38, min: 20, rangeNear: 16, rangeFar: 38,
      penFloor: 0.32, armourPierce: 0.30, armourScale: 0.60,
    },
    ballistics: { energy: 58, maxDist: 140, impulse: 3.0 },
    pellets: 1,
    spread: {
      base: 0.0190, ads: 0.130, move: 0.028, air: 0.030, crouch: 0.80,
      slide: 1.6, bloomMax: 0.055, max: 0.20,
    },
    bloomPerShot: 0.0095,
    bloomRecover: 0.13,

    recoilPattern: 'sidearm45',
    recoil: {
      gain: 1.0, adsReduction: 0.22, moveGain: 0.26, crouchReduction: 0.16,
      randomness: 0.22, vmGain: 1.15, vmBack: 0.0150, vmPitchMul: 2.8,
      vmYawMul: 1.6, vmRoll: 0.070, shake: 0.34, resetTime: 0.34, decayRate: 4.0,
    },
    shakeKick: 0.34,

    ads: { time: 0.150, eyeRelief: 0.1900, cant: 0.0, sensScale: 0.80 },
    reload: { tactical: RELOAD_PISTOL_TAC, empty: RELOAD_PISTOL_EMPTY },
    // The fastest switch in the arsenal — that IS the sidearm's whole job.
    switchTime: { lower: 0.13, raise: 0.19 },

    tracerEvery: 4,
    tracerSpeed: 300,
    shell: CASE_45,
    pose: POSE_PISTOL,

    audio: {
      fire: 'sidearm_fire', fireTail: 'pistol_tail', dry: 'dry_click',
      magRelease: 'mag_release', magOut: 'mag_out', magIn: 'mag_in',
      slideRelease: 'slide_release',
      raise: 'weapon_raise', lower: 'weapon_lower', inspect: 'weapon_handle',
      firePitch: 1.05,
    },
    hud: { crosshair: 'cross', ammoType: '.45 ACP' },
  },

  /* ------------------------------------------------------------------- KNIFE */
  {
    id: 'knife',
    name: 'BLACKOUT-7',
    displayName: 'KNIFE',
    longName: 'Blackout-7 Combat Knife',
    cls: 'melee',
    slot: 5,
    model: 'knife',
    optic: 'none',
    melee: true,
    selectable: false,           // reached with the melee key, not a slot key

    fireMode: 'melee',
    rpm: 92,
    magSize: 0,
    reserve: 0,
    damage: { max: 135, min: 135, rangeNear: 2, rangeFar: 2.2 },
    ballistics: { energy: 60, maxDist: 2.2, impulse: 6 },
    meleeRange: 2.05,
    meleeArc: 0.55,              // radians of half-angle the swing sweeps
    spread: { base: 0, ads: 1, move: 0, air: 0, crouch: 1, bloomMax: 0, max: 0 },
    recoilPattern: 'knife',
    recoil: { gain: 0, vmGain: 0, shake: 0.22 },
    shakeKick: 0.22,
    ads: { time: 0.18, eyeRelief: 0.30, cant: 0, sensScale: 1 },
    reload: {},
    switchTime: { lower: 0.16, raise: 0.22 },
    shell: { eject: false },
    pose: POSE_KNIFE,
    audio: {
      fire: 'knife_swing', hit: 'knife_hit', hitFlesh: 'knife_flesh',
      raise: 'weapon_raise', lower: 'weapon_lower', inspect: 'weapon_handle',
    },
    hud: { crosshair: 'none', ammoType: '' },
  },
];

/** Slot order for the number keys and the swap key. */
export const LOADOUT = ['krg8', 'vector9', 'breacher', 'lrs7', 'sidearm45'];

/** The knife is always carried alongside the loadout, reached with melee. */
export const MELEE_ID = 'knife';

export const GRENADE = {
  id: 'frag',
  name: 'M67F',
  displayName: 'FRAG',
  count: 3,
  maxCount: 4,
  fuse: 3.0,
  blastRadius: 6.2,
  blastDamage: 135,
  blastForce: 1500,
  throwSpeed: 17.0,
  lobSpeed: 7.0,
  cookable: true,
  pullTime: 0.34,
  throwTime: 0.48,
  audio: { pin: 'grenade_pin', throw: 'grenade_throw', bounce: 'grenade_bounce', boom: 'explosion' },
};

/** Look a definition up by id. Returns undefined for an unknown id. */
export function getWeaponDef(id) {
  for (let i = 0; i < WEAPONS.length; i++) if (WEAPONS[i].id === id) return WEAPONS[i];
  return undefined;
}

export default WEAPONS;

# OPERATION BLACKOUT — Engine Architecture & Module Contracts

**Every subagent MUST code against these contracts exactly.** Do not edit files you do not own.
Do not edit `src/core/*`, `src/main.js`, `index.html`, or `tools/*` unless you are the core owner.

## Ground rules

1. **ES modules only.** `import * as THREE from 'three';` — the build aliases it to the vendored
   copy. Addons: `import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';`
2. **No new npm dependencies.** No network at runtime. **No binary assets.** Every texture, mesh
   and sound is generated procedurally in code. This is a hard constraint.
3. **Units are metres, seconds, radians.** Player eye height 1.65 m. Gravity 22 m/s² (game-feel
   gravity, not 9.81 — matches CoD's snappier arc).
4. **Colour management.** `THREE.ColorManagement.enabled = true`. Author all albedo colours in
   sRGB and set `texture.colorSpace = THREE.SRGBColorSpace` for colour maps ONLY. Normal /
   roughness / metalness / AO maps stay `NoColorSpace` (linear). Getting this wrong is the single
   most common reason web renders look "cheap" — washed-out or oversaturated.
5. **Physically plausible values.** Real-world albedo stays in 0.03–0.9 range. Nothing is pure
   black or pure white. Roughness is never a flat constant across a surface — always textured.
6. **Budgets.** Target 60 fps at 1080p on integrated GPU. ≤ 400 draw calls, ≤ 1.2 M triangles,
   ≤ 5 shadow-casting lights, texture atlas pages ≤ 1024². Use `InstancedMesh` for anything
   repeated more than 8 times. Merge static geometry per-material with `BufferGeometryUtils`.
7. **Dispose discipline.** Anything created in `build()` is registered for disposal.

## Frame model

`src/core/Engine.js` owns the loop. Fixed-timestep simulation, decoupled render:

```
accumulator += min(realDt, 0.1)
while (accumulator >= FIXED_DT)  -> system.fixedUpdate(FIXED_DT)   // FIXED_DT = 1/120
system.update(realDt, alpha)                                        // once per frame
renderer.render()
```

Systems register with `engine.addSystem(system)`. A system is any object with optional
`fixedUpdate(dt)`, `update(dt, alpha)`, `dispose()`. Lower `order` runs first.
Standard orders: input 0, player 10, weapons 20, ai 30, physics 40, vfx 50, audio 60, ui 70.

## Shared context object

Every system receives the same `ctx` at construction. It is the ONLY way modules talk:

```js
ctx = {
  engine,                  // Engine
  scene,                   // THREE.Scene
  camera,                  // THREE.PerspectiveCamera (the view camera)
  renderer,                // RenderPipeline (see below)
  materials,               // MaterialLibrary
  level,                   // LevelData (see below) — null until level built
  input,                   // Input
  events,                  // EventBus
  audio,                   // AudioSystem
  vfx,                     // VFXSystem
  hud,                     // HUD
  player,                  // Player
  weapons,                 // WeaponSystem
  ai,                      // AISystem
  physics,                 // PhysicsSystem
  rng,                     // seeded PRNG: rng() -> [0,1), rng.range(a,b), rng.int(a,b), rng.pick(arr)
  quality,                 // 'low' | 'medium' | 'high' | 'ultra'
  debug,                   // { enabled, log(...) }
}
```

Modules are constructed in dependency order by `src/main.js` and back-filled onto `ctx`, so
**never dereference another system in your constructor** — do it in `init()` or on first update.

## EventBus

`ctx.events.on(name, fn)` / `.off(name, fn)` / `.emit(name, payload)`. Canonical events:

| Event | Payload |
|---|---|
| `weapon:fire` | `{ weapon, origin:Vector3, dir:Vector3, spread:number }` |
| `weapon:reload:start` / `weapon:reload:end` | `{ weapon }` |
| `weapon:switch` | `{ from, to }` |
| `weapon:dryfire` | `{ weapon }` |
| `hit:surface` | `{ point:Vector3, normal:Vector3, material:string, incoming:Vector3, energy:number }` |
| `hit:actor` | `{ actor, point, normal, damage, isHeadshot:boolean, isKill:boolean }` |
| `actor:death` | `{ actor, byPlayer:boolean }` |
| `actor:damaged` | `{ actor, damage, fromDir:Vector3 }` |
| `player:damaged` | `{ damage, fromDir:Vector3, health }` |
| `player:died` | `{}` |
| `player:footstep` | `{ position:Vector3, material:string, running:boolean }` |
| `player:land` | `{ position, impact:number }` |
| `explosion` | `{ position:Vector3, radius:number, damage:number }` |
| `grenade:thrown` | `{ position, velocity }` |
| `score` | `{ amount, reason }` |
| `game:start` / `game:over` | `{ ... }` |

Emit generously; the VFX / audio / HUD subagents subscribe to these and must not be
tightly coupled to weapon internals.

## MaterialLibrary — `src/render/MaterialLibrary.js`

```js
class MaterialLibrary {
  constructor(ctx)
  async init()                       // synthesise all texture atlases
  get(name) -> THREE.Material        // cached, shared. Never mutate a returned material.
  clone(name) -> THREE.Material      // when you need per-instance tweaks
  surfaceOf(material) -> string      // 'concrete'|'metal'|'wood'|'glass'|'dirt'|'sand'|'flesh'|'water'
  dispose()
}
```

Required material names (level art + weapons depend on these existing):
`concrete_wall`, `concrete_floor`, `concrete_rough`, `plaster_wall`, `brick`, `metal_painted`,
`metal_rusted`, `metal_brushed`, `steel_grate`, `wood_plank`, `wood_crate`, `glass_dirty`,
`glass_broken`, `sand_ground`, `gravel`, `asphalt`, `tarp_fabric`, `sandbag`, `rubber`,
`gun_metal`, `gun_polymer`, `gun_wood`, `decal_bullet_concrete`, `decal_bullet_metal`,
`decal_blood`, `foliage`, `emissive_warn`.

Also required: `ctx.materials.env` — a PMREM environment texture, and
`ctx.materials.sky` — the skybox material/mesh factory.

## LevelData — `src/world/Level.js`

```js
class Level {
  constructor(ctx)
  async build() -> LevelData
  dispose()
}

LevelData = {
  root: THREE.Group,             // added to scene by main
  colliders: Collider[],         // static world collision
  spawns: { player: {pos:Vector3, yaw:number}, enemies: Array<{pos, yaw}> },
  navMesh: NavGrid,              // see PhysicsSystem/AI contract
  lights: THREE.Light[],
  reverbZones: Array<{ box:Box3, preset:'small'|'hall'|'outdoor'|'tunnel' }>,
  bounds: THREE.Box3,
  sunDir: THREE.Vector3,         // normalised, points FROM sun TO scene
}

// Collider: axis-aligned or oriented box. Oriented boxes use a yaw-only rotation.
Collider = { min:Vector3, max:Vector3, yaw?:number, center?:Vector3, surface:string, climbable?:boolean }
```

Level geometry must be **merged per material** into as few meshes as possible, and repeated
props must be `InstancedMesh`. Colliders are authored alongside geometry, never derived at
runtime from triangle soup.

## PhysicsSystem — `src/world/Physics.js`

```class PhysicsSystem { constructor(ctx); order = 40;
  // Swept capsule vs world. Returns corrected position + ground info.
  moveCapsule(pos:Vector3, vel:Vector3, radius, height, dt) -> { pos, grounded:boolean, normal:Vector3, hitWall:boolean }
  raycast(origin:Vector3, dir:Vector3, maxDist, mask) -> Hit|null   // Hit = {point,normal,dist,surface,actor?}
  sphereOverlap(center, radius, mask) -> Array<actor>
  addBody(body) / removeBody(body)   // dynamic rigid bodies (debris, ragdoll segments, grenades)
  fixedUpdate(dt)
}
NavGrid = { sample(pos)->cellIndex, path(from:Vector3,to:Vector3)->Vector3[]|null, isVisible(a,b)->boolean, coverNear(pos, threatPos, radius)->Vector3|null }
```

Masks: `MASK.WORLD=1`, `MASK.ACTOR=2`, `MASK.PLAYER=4`, `MASK.DEBRIS=8`, `MASK.ALL=0xffff`.

## Player — `src/player/Player.js`

Owns the camera. Exposes:
`position`, `velocity`, `yaw`, `pitch`, `health`, `armour`, `state`
(`'idle'|'walk'|'run'|'crouch'|'slide'|'air'|'mantle'|'dead'`), `isADS`, `speed01`,
`addRecoil(pitch, yaw)`, `applyDamage(amount, fromDir)`, `viewBobOffset`, `eyeHeight`.
Camera transform is written in `update()` AFTER `fixedUpdate` so it interpolates smoothly.

## WeaponSystem — `src/weapons/WeaponSystem.js`

Owns the first-person view model (a separate `THREE.Scene` + camera layer rendered on top with
its own near/far so it never clips into world geometry — see RenderPipeline `viewmodelScene`).
Exposes `current`, `weapons[]`, `fire()`, `reload()`, `switchTo(i)`, `setADS(bool)`.
Weapon definitions live in `src/weapons/definitions.js` as pure data.

## AISystem — `src/ai/AISystem.js`

`spawn(def, pos, yaw)`, `actors[]`, `alive`. Each actor exposes `{ position, health, hitboxes:[], applyDamage(dmg, point, dir) }`.

## VFXSystem — `src/vfx/VFXSystem.js`

`impact(point, normal, surface, energy)`, `muzzleFlash(matrix, weapon)`, `tracer(from, to, speed)`,
`explosion(point, radius)`, `blood(point, normal)`, `shell(matrix, def)`, `decal(point, normal, type)`.
Pooled. No allocation in the hot path.

## AudioSystem — `src/audio/AudioSystem.js`

All sounds synthesised with WebAudio (`OfflineAudioContext` render-to-buffer at boot, then
pooled `BufferSource` playback). `play(name, opts)`, `playAt(name, position, opts)`,
`setReverb(preset)`, `resume()`. Must not create an AudioContext before the first user gesture.

## HUD — `src/ui/HUD.js`

DOM overlay (not canvas sprites) for crispness. `#hud` root already exists in `index.html`.
Owns crosshair, health, ammo, hitmarkers, killfeed, damage direction, objective, minimap, and
the pause / death / start screens.

## RenderPipeline — `src/render/RenderPipeline.js`

```js
class RenderPipeline {
  constructor(ctx, canvas)
  scene, viewmodelScene, camera, viewmodelCamera
  render(dt)             // composites world + viewmodel + post
  resize()
  setQuality(q)
  shake(intensity, duration)   // camera shake is applied here, post-player
  addRadialBlur / setDamageVignette(amount) / setHitFlash()
}
```

## Definition of "AAA" for the critic loop

A screenshot passes only if ALL hold:
- **Value range**: no crushed blacks, no blown highlights outside intentional bloom sources.
  Histogram occupies the full range with most mass in midtones.
- **Material variety**: at least 5 visually distinct surface types in frame, each with
  visible normal-map detail and non-uniform roughness breakup at 1 m viewing distance.
- **Grounded lighting**: contact shadows / AO where geometry meets geometry. Nothing floats.
- **Composition**: readable silhouettes, foreground / midground / background separation,
  a clear focal path. No "grey box in an empty void".
- **Colour grade**: a deliberate palette with a dominant hue and a complementary accent.
  Not the default Three.js blue-grey.
- **Detail density**: props, decals, wear, edge damage, cables, debris. Corners are never
  bare 90° intersections of two flat planes.
- **Atmosphere**: depth cueing via fog/haze, light shafts or airborne particulate.
- **Viewmodel**: weapon reads as a manufactured object — panel lines, screws, two-tone
  finish, subtle specular anisotropy, and it occupies a CoD-like screen footprint
  (lower-right, ~30% of frame width, canted ~5°).

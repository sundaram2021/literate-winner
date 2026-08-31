import * as THREE from 'three';
import { Engine } from './core/Engine.js';
import { EventBus } from './core/EventBus.js';
import { Input } from './core/Input.js';
import { makeRNG } from './core/rng.js';
import { RenderPipeline } from './render/RenderPipeline.js';
import { MaterialLibrary } from './render/MaterialLibrary.js';
import { Level } from './world/Level.js';
import { PhysicsSystem } from './world/Physics.js';
import { Player } from './player/Player.js';
import { WeaponSystem } from './weapons/WeaponSystem.js';
import { AISystem } from './ai/AISystem.js';
import { VFXSystem } from './vfx/VFXSystem.js';
import { AudioSystem } from './audio/AudioSystem.js';
import { HUD } from './ui/HUD.js';
import { GameDirector } from './world/GameDirector.js';

THREE.ColorManagement.enabled = true;

const boot = document.getElementById('boot');
const bar = document.querySelector('#bar i');
const bootTask = document.getElementById('boot-task');
const errEl = document.getElementById('err');

function progress(pct, label) {
  if (bar) bar.style.width = pct + '%';
  if (bootTask && label) bootTask.textContent = label;
  return new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
}

function fatal(e) {
  console.error(e);
  if (!errEl) return;
  errEl.style.display = 'block';
  errEl.textContent = 'FATAL\n\n' + (e && e.stack ? e.stack : String(e));
  if (boot) boot.classList.add('done');
}

async function main() {
  const canvas = document.getElementById('view');
  const seed = Number(new URLSearchParams(location.search).get('seed') ?? 1337);
  const quality = new URLSearchParams(location.search).get('q') || 'high';

  const ctx = {
    engine: new Engine(),
    events: new EventBus(),
    rng: makeRNG(seed),
    quality,
    seed,
    debug: { enabled: location.search.includes('debug'), log: (...a) => console.log('[dbg]', ...a) },
    // filled in below
    scene: null, camera: null, renderer: null, materials: null, level: null,
    input: null, audio: null, vfx: null, hud: null, player: null,
    weapons: null, ai: null, physics: null, director: null,
  };
  window.__BLACKOUT = ctx; // for the automated visual-QA harness

  await progress(6, 'renderer');
  ctx.renderer = new RenderPipeline(ctx, canvas);
  ctx.scene = ctx.renderer.scene;
  ctx.camera = ctx.renderer.camera;

  await progress(16, 'synthesising materials');
  ctx.materials = new MaterialLibrary(ctx);
  await ctx.materials.init();

  await progress(40, 'building level');
  const level = new Level(ctx);
  ctx.level = await level.build();
  ctx.scene.add(ctx.level.root);
  ctx.renderer.onLevelReady(ctx.level);

  await progress(58, 'physics');
  ctx.physics = ctx.engine.addSystem(new PhysicsSystem(ctx));

  await progress(64, 'audio');
  ctx.audio = ctx.engine.addSystem(new AudioSystem(ctx));

  await progress(70, 'effects');
  ctx.vfx = ctx.engine.addSystem(new VFXSystem(ctx));

  await progress(78, 'input');
  ctx.input = ctx.engine.addSystem(new Input(ctx, canvas));

  await progress(82, 'player');
  ctx.player = ctx.engine.addSystem(new Player(ctx));

  await progress(88, 'armoury');
  ctx.weapons = ctx.engine.addSystem(new WeaponSystem(ctx));

  await progress(93, 'hostiles');
  ctx.ai = ctx.engine.addSystem(new AISystem(ctx));

  await progress(97, 'hud');
  ctx.hud = ctx.engine.addSystem(new HUD(ctx));
  ctx.director = ctx.engine.addSystem(new GameDirector(ctx));

  // one-time init pass now that every system exists on ctx
  for (const s of ctx.engine.systems) if (s.init) await s.init();

  await progress(100, 'ready');

  ctx.engine.addSystem({ order: 999, update: () => ctx.renderer.render() });
  ctx.engine.start();

  // Render a couple of frames before revealing so we never flash an empty canvas.
  await new Promise((r) => setTimeout(r, 220));
  boot.classList.add('done');
  setTimeout(() => boot.remove(), 800);

  ctx.events.emit('boot:complete', {});
}

window.addEventListener('error', (e) => fatal(e.error || e.message));
window.addEventListener('unhandledrejection', (e) => fatal(e.reason));
main().catch(fatal);

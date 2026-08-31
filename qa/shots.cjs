#!/usr/bin/env node
/**
 * Visual QA harness.
 *   node qa/shots.cjs [--out qa/shots] [--width 1920] [--height 1080] [--wait 90]
 *
 * Boots the real game in headless Chrome (software WebGL), waits for `boot:complete`,
 * then captures a fixed set of camera vantage points so screenshots are comparable
 * between iterations. Also reports console errors, WebGL/shader errors and perf.
 */
const path = require('path');
const fs = require('fs');
const http = require('http');
const puppeteer = require('puppeteer');

const ROOT = path.join(__dirname, '..');
const arg = (n, d) => { const i = process.argv.indexOf('--' + n); return i > 0 ? process.argv[i + 1] : d; };
const OUT = path.join(ROOT, arg('out', 'qa/shots'));
const W = +arg('width', 1920), H = +arg('height', 1080);
const BOOT_WAIT = +arg('wait', 120) * 1000;
const ONLY = arg('only', null);

// Vantage points chosen to exercise the map's hero sightlines and every material family.
// [name, position, lookAt, {ads, fov}]
const SHOTS = [
  // Chosen from the real layout so no camera sits inside geometry and every
  // material family + both sun-facing and sun-behind cases are covered.
  ['01_canal_axis_sunward',  [-4.0, -3.2, -24.0], [-3.0, -2.2, 18.0]],
  ['02_bridge_shadowbars',   [-4.5, -3.4, -12.0], [-1.0, -2.6, 12.0]],
  ['03_market_street',       [-32.0, 1.75, -16.0], [-31.0, 1.55, 14.0]],
  ['04_market_interior',     [-27.0, 1.75, 1.0],  [-16.0, 1.35, 3.0]],
  ['05_compound_checkpoint', [18.0, 1.15, -12.0], [34.0, 1.6, 4.0]],
  ['06_tunnel_mouth',        [-3.0, -3.6, 20.0],  [-3.0, -3.5, -6.0]],
  ['07_rooftop_overlook',    [-26.0, 6.2, -4.0],  [6.0, -1.5, 10.0]],
  ['08_market_facade_shade', [-20.0, 1.75, -8.0], [-38.0, 3.5, -6.0]],
  ['09_ads_through_optic',   [-32.0, 1.75, -16.0], [-31.0, 1.6, 14.0], { ads: true }],
  ['10_canal_wall_detail',   [-6.0, -3.4, 2.0],   [2.0, -2.4, 4.0]],
  ['11_container_stack',     [30.0, 1.2, 14.0],   [40.0, 3.5, 0.0]],
  ['12_sun_behind_camera',   [-3.0, 1.9, -20.0],  [-3.0, 1.4, 22.0]],
];

function serve() {
  const MT = { '.html': 'text/html', '.js': 'text/javascript', '.json': 'application/json', '.css': 'text/css' };
  const srv = http.createServer((q, s) => {
    let f = decodeURIComponent(q.url.split('?')[0]);
    if (f === '/') f = '/index.html';
    const fp = path.join(ROOT, f);
    if (!fp.startsWith(ROOT) || !fs.existsSync(fp) || fs.statSync(fp).isDirectory()) { s.writeHead(404); return s.end('404'); }
    s.writeHead(200, { 'Content-Type': MT[path.extname(fp)] || 'application/octet-stream' });
    fs.createReadStream(fp).pipe(s);
  });
  return new Promise((r) => srv.listen(0, () => r(srv)));
}

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const srv = await serve();
  const port = srv.address().port;
  const browser = await puppeteer.launch({
    headless: true,
    args: [
      '--no-sandbox', '--disable-setuid-sandbox',
      '--use-gl=angle', '--use-angle=swiftshader',
      '--enable-unsafe-swiftshader',
      '--disable-dev-shm-usage',
      '--js-flags=--max-old-space-size=4096',
      `--window-size=${W},${H}`,
    ],
  });
  const page = await browser.newPage();
  await page.setViewport({ width: W, height: H, deviceScaleFactor: 1 });

  const errors = [], warnings = [], logs = [];
  page.on('console', (m) => {
    const t = m.type(), x = m.text();
    if (t === 'error') errors.push(x);
    else if (t === 'warning') warnings.push(x);
    else logs.push(x);
  });
  page.on('pageerror', (e) => errors.push('PAGEERROR: ' + e.message));
  page.on('requestfailed', (r) => errors.push('REQFAIL: ' + r.url()));

  const url = `http://127.0.0.1:${port}/index.html?q=${arg('q', 'high')}&seed=1337`;
  console.log('loading', url);
  const t0 = Date.now();
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });

  // Wait for the game to actually finish booting.
  let booted = false;
  try {
    await page.waitForFunction(
      () => !!(window.__BLACKOUT && window.__BLACKOUT.engine && window.__BLACKOUT.engine.frame > 8) ||
            !!(window.__BLACKOUT_BOOTERR),
      { timeout: BOOT_WAIT, polling: 500 }
    );
    booted = true;
  } catch (e) { /* fall through and report */ }

  const state = await page.evaluate(() => {
    const b = window.__BLACKOUT;
    const el = document.getElementById('err');
    return {
      bootErr: window.__BLACKOUT_BOOTERR || null,
      errPanel: el && el.style.display !== 'none' ? String(el.textContent).slice(0, 4000) : null,
      bootTask: (document.getElementById('boot-task') || {}).textContent || null,
      hasCtx: !!b,
      frame: b && b.engine ? b.engine.frame : null,
      fps: b && b.engine ? b.engine.stats.fps : null,
      quality: b ? b.quality : null,
      colliders: b && b.level ? b.level.colliders.length : null,
      calls: b && b.renderer && b.renderer.renderer ? b.renderer.renderer.info.render.calls : null,
      tris: b && b.renderer && b.renderer.renderer ? b.renderer.renderer.info.render.triangles : null,
      programs: b && b.renderer && b.renderer.renderer ? b.renderer.renderer.info.programs.length : null,
      aiActors: b && b.ai ? b.ai.actors.length : null,
      weapon: b && b.weapons && b.weapons.current ? (b.weapons.current.def || {}).name || null : null,
      hudScreen: b && b.hud ? b.hud.screenName : null,
      systems: b && b.engine ? b.engine.systems.length : null,
    };
  });
  console.log('boot', booted ? 'OK' : 'TIMEOUT', 'in', ((Date.now() - t0) / 1000).toFixed(1) + 's');
  console.log(JSON.stringify(state, null, 1));

  if (state.bootErr || !state.hasCtx) {
    fs.writeFileSync(path.join(OUT, 'REPORT.json'), JSON.stringify({ state, errors, warnings }, null, 1));
    await page.screenshot({ path: path.join(OUT, '00_boot_failure.png') });
    console.error('\nBOOT FAILED — see qa/shots/REPORT.json');
    console.error(errors.slice(0, 25).join('\n'));
    await browser.close(); srv.close(); process.exit(2);
  }

  // Install the QA camera driver inside the page.
  await page.evaluate(() => {
    const b = window.__BLACKOUT;

    // three resets renderer.info every render() call, and with a post chain the LAST
    // render is a fullscreen quad -> calls=1. Disable autoReset and clear it ourselves
    // once per frame so the numbers reflect the whole frame, not the final blit.
    const R = b.renderer.renderer;
    R.info.autoReset = false;
    b.engine.addSystem({ order: -1, update: () => R.info.reset() });

    // The harness teleports the camera, which the player controller reads as an
    // enormous fall -> fall damage -> full-screen red vignette in every shot.
    // The real health object is `player.hp` (a PlayerHealth); stubbing only
    // `player.applyDamage` leaves the fall-damage path inside it live.
    window.__QA_pinHealth = () => {
      const p = b.player; if (!p) return;
      const hp = p.hp;
      if (hp) {
        hp.applyDamage = () => {};
        hp.applyFallDamage = () => {};
        hp.kill = () => {};
        hp.health = hp.max !== undefined ? hp.max : 100;
        if (hp.armour !== undefined) hp.armour = 0;
        if (hp._lastDamageT !== undefined) hp._lastDamageT = -1e9;
      }
      p.applyDamage = () => {};
      if (p.health !== undefined) p.health = 100;
      if (b.renderer.setDamageVignette) b.renderer.setDamageVignette(0);
      if (b.renderer.setHitFlash) { try { b.renderer.setHitFlash(0); } catch (e) {} }
    };
    window.__QA_pinHealth();
    // Re-pin every frame: fall damage can re-fire on any teleport.
    b.engine.addSystem({ order: 998, update: () => window.__QA_pinHealth() });

    window.__QA = {
      pose(pos, look, opts) {
        opts = opts || {};
        const THREE_V = b.camera.position.constructor;
        // Freeze gameplay systems that would fight us for the camera.
        if (!window.__QA._frozen) {
          window.__QA._frozen = true;
          for (const s of b.engine.systems) {
            if (s === b.renderer) continue;
            if (s.constructor && /Player|CameraRig/.test(s.constructor.name)) { s.__qaOff = true; }
          }
          // Neutralise the player's camera authorship without removing it from the loop.
          if (b.player) { b.player.update = () => {}; b.player.lateUpdate = () => {}; }
          const hud = document.getElementById('hud');
          if (hud) hud.style.display = 'none';
          if (b.hud && b.hud.showScreen) { try { b.hud.showScreen(null); } catch (e) {} }
          const ov = document.getElementById('overlay'); if (ov) ov.classList.add('hidden');
        }
        b.camera.position.set(pos[0], pos[1], pos[2]);
        b.camera.up.set(0, 1, 0);
        b.camera.lookAt(new THREE_V(look[0], look[1], look[2]));
        if (b.player) {
          b.player.position.set(pos[0], pos[1] - (b.player.eyeHeight || 1.65), pos[2]);
          const dx = look[0] - pos[0], dz = look[2] - pos[2];
          b.player.yaw = Math.atan2(-dx, -dz);
          if (b.player.isADS !== undefined) b.player.isADS = !!opts.ads;
          if (b.player.adsFactor !== undefined) b.player.adsFactor = opts.ads ? 1 : 0;
        }
        if (b.renderer.viewmodelCamera) {
          b.renderer.viewmodelCamera.position.set(0, 0, 0);
          b.renderer.viewmodelCamera.quaternion.identity();
        }
        b.camera.updateMatrixWorld(true);
        return { pos: b.camera.position.toArray(), fov: b.camera.fov };
      },
      stats() {
        const i = b.renderer.renderer.info;
        return { calls: i.render.calls, tris: i.render.triangles, fps: b.engine.stats.fps, programs: i.programs.length, textures: i.memory.textures, geometries: i.memory.geometries };
      },
    };
  });

  // Deploy so the director spawns hostiles; otherwise every shot is an empty map.
  await page.evaluate(() => {
    const b = window.__BLACKOUT;
    try { b.events.emit('game:start', {}); } catch (e) {}
    try { if (b.director && b.director._beginDeploy) b.director._beginDeploy(); } catch (e) {}
  });
  await new Promise((r) => setTimeout(r, 6000));
  const afterStart = await page.evaluate(() => {
    const b = window.__BLACKOUT;
    return { ai: b.ai ? b.ai.actors.length : null, state: b.director ? b.director.state : null,
             wave: b.director ? b.director.waveIndex : null, health: b.player ? b.player.health : null };
  });
  console.log('post-deploy:', JSON.stringify(afterStart));

  const shots = [];
  for (const [name, pos, look, opts] of SHOTS) {
    if (ONLY && !name.includes(ONLY)) continue;
    await page.evaluate((p, l, o) => window.__QA.pose(p, l, o), pos, look, opts || {});
    // let temporal passes (TAA/SSAO rotation) and particles settle
    await new Promise((r) => setTimeout(r, 1400));
    const st = await page.evaluate(() => window.__QA.stats());
    const file = path.join(OUT, name + '.png');
    await page.screenshot({ path: file });
    const kb = (fs.statSync(file).size / 1024).toFixed(0);
    console.log(`  ${name}  ${kb}kb  calls=${st.calls} tris=${st.tris} fps=${st.fps.toFixed(1)}`);
    shots.push({ name, file: path.relative(ROOT, file), pos, look, opts: opts || null, ...st });
  }

  // Also grab the HUD-on gameplay frame and the start screen for UI review.
  await page.evaluate(() => { const h = document.getElementById('hud'); if (h) h.style.display = ''; const b=window.__BLACKOUT; if (b.renderer.setDamageVignette) b.renderer.setDamageVignette(0); });
  await page.evaluate(() => window.__QA.pose([-14.0, 1.75, -28.0], [-2.0, 0.4, 6.0], {}));
  await new Promise((r) => setTimeout(r, 1200));
  await page.screenshot({ path: path.join(OUT, '13_hud_gameplay.png') });
  console.log('  13_hud_gameplay');

  const report = { generated: new Date().toISOString(), viewport: [W, H], state, shots, errors, warnings: warnings.slice(0, 60) };
  fs.writeFileSync(path.join(OUT, 'REPORT.json'), JSON.stringify(report, null, 1));
  console.log(`\n${shots.length + 1} shots -> ${path.relative(ROOT, OUT)}`);
  console.log(`console errors: ${errors.length}, warnings: ${warnings.length}`);
  if (errors.length) console.log(errors.slice(0, 20).join('\n'));

  await browser.close();
  srv.close();
})().catch((e) => { console.error('HARNESS FAIL', e); process.exit(1); });

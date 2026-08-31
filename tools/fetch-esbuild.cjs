#!/usr/bin/env node
/**
 * The build bundles with esbuild-wasm so it needs no native binaries and no
 * registry install. The 11MB `.wasm` is the only artefact not committed, so
 * fetch it once here.
 *
 * This script is deliberately forgiving. `dist/bundle.js` IS committed, so a
 * host that cannot reach the CDN can still serve the game. In that case we warn,
 * drop a `dist/.skip-build` marker and exit 0 rather than failing the deploy —
 * build.cjs sees the marker and passes the committed bundle through untouched.
 */
const fs = require('fs');
const path = require('path');
const https = require('https');

const ROOT = path.join(__dirname, '..');
const DEST = path.join(__dirname, 'esbuild-pkg', 'esbuild.wasm');
const SOURCES = [
  'https://cdn.jsdelivr.net/npm/esbuild-wasm@0.24.2/esbuild.wasm',
  'https://unpkg.com/esbuild-wasm@0.24.2/esbuild.wasm',
];
const MIN_BYTES = 8 * 1024 * 1024;
const MARKER = path.join(ROOT, 'dist', '.skip-build');

const haveBundle = () => {
  try { return fs.statSync(path.join(ROOT, 'dist', 'bundle.js')).size > 1000; }
  catch (e) { return false; }
};

// A stale marker from a previous offline build must not disable a working build.
try { fs.unlinkSync(MARKER); } catch (e) { /* not there */ }

if (fs.existsSync(DEST) && fs.statSync(DEST).size > MIN_BYTES) {
  console.log('esbuild.wasm already present — nothing to fetch');
  process.exit(0);
}

function download(url, redirects = 0) {
  return new Promise((resolve, reject) => {
    if (redirects > 5) return reject(new Error('too many redirects'));
    const req = https.get(url, { timeout: 60000 }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        return download(res.headers.location, redirects + 1).then(resolve, reject);
      }
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error('HTTP ' + res.statusCode));
      }
      fs.mkdirSync(path.dirname(DEST), { recursive: true });
      const tmp = DEST + '.part';
      const out = fs.createWriteStream(tmp);
      res.pipe(out);
      out.on('error', reject);
      out.on('finish', () => {
        const size = fs.statSync(tmp).size;
        if (size < MIN_BYTES) {
          try { fs.unlinkSync(tmp); } catch (e) {}
          return reject(new Error('short download: ' + size + ' bytes'));
        }
        fs.renameSync(tmp, DEST);
        resolve(size);
      });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
  });
}

(async () => {
  for (const url of SOURCES) {
    try {
      console.log('fetching', url);
      const size = await download(url);
      console.log('wrote', path.relative(ROOT, DEST), (size / 1048576).toFixed(1) + 'MB');
      process.exit(0);
    } catch (e) {
      console.warn('  failed:', e.message);
    }
  }

  if (haveBundle()) {
    console.warn('\nCould not fetch esbuild.wasm, but dist/bundle.js is committed.');
    console.warn('Skipping the bundle step and shipping the prebuilt output.');
    fs.mkdirSync(path.join(ROOT, 'dist'), { recursive: true });
    fs.writeFileSync(MARKER, 'no bundler available at build time\n');
    process.exit(0);
  }

  console.error('\nCould not fetch esbuild.wasm and there is no prebuilt dist/bundle.js.');
  console.error('Download it manually to tools/esbuild-pkg/esbuild.wasm from:');
  console.error('  ' + SOURCES[0]);
  process.exit(1);
})();

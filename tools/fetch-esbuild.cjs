#!/usr/bin/env node
// The build uses esbuild-wasm so the project needs no native binaries and no
// registry install to bundle. The 11MB .wasm is not committed; fetch it once.
const fs = require('fs'), path = require('path'), https = require('https');
const DEST = path.join(__dirname, 'esbuild-pkg', 'esbuild.wasm');
const URL = 'https://cdn.jsdelivr.net/npm/esbuild-wasm@0.24.2/esbuild.wasm';
if (fs.existsSync(DEST) && fs.statSync(DEST).size > 1e7) {
  console.log('esbuild.wasm already present'); process.exit(0);
}
console.log('fetching', URL);
const get = (url, cb) => https.get(url, (r) => {
  if (r.statusCode >= 300 && r.statusCode < 400 && r.headers.location) { r.resume(); return get(r.headers.location, cb); }
  if (r.statusCode !== 200) { console.error('HTTP ' + r.statusCode); process.exit(1); }
  cb(r);
});
get(URL, (res) => {
  fs.mkdirSync(path.dirname(DEST), { recursive: true });
  const out = fs.createWriteStream(DEST);
  res.pipe(out);
  out.on('finish', () => console.log('wrote', DEST, (fs.statSync(DEST).size / 1048576).toFixed(1) + 'MB'));
});

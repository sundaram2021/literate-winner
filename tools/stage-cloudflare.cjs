#!/usr/bin/env node
// Stage only browser-facing files for an assets-only Cloudflare Worker.
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const out = path.join(root, 'cloudflare-dist');
const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
const bundle = path.join(root, 'dist', 'bundle.js');
const stat = fs.statSync(bundle);
const limit = 25 * 1024 * 1024;

if (!html.includes('<script type="module" src="./dist/bundle.js"></script>')) {
  throw new Error('index.html no longer points to dist/bundle.js');
}
if (!stat.isFile() || stat.size === 0 || stat.size > limit ||
    Buffer.byteLength(html) > limit) {
  throw new Error('Invalid game assets or Cloudflare 25 MiB file limit exceeded');
}

fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(path.join(out, 'dist'), { recursive: true });
fs.writeFileSync(path.join(out, 'index.html'), html);
fs.copyFileSync(bundle, path.join(out, 'dist', 'bundle.js'));
fs.writeFileSync(path.join(out, '_headers'), [
  '/*',
  '  X-Content-Type-Options: nosniff',
  '  Referrer-Policy: strict-origin-when-cross-origin',
  '/dist/bundle.js',
  '  Cache-Control: public, max-age=3600, must-revalidate',
  '',
].join('\n'));

console.log('Cloudflare assets staged: index.html, dist/bundle.js, _headers');
console.log(`Bundle: ${(stat.size / 1024 / 1024).toFixed(2)} MiB`);

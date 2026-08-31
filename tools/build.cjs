#!/usr/bin/env node
// Zero-install bundler: esbuild-wasm. Emits dist/bundle.js and dist/index.html
const fs = require('fs'), p = require('path');
const ROOT = p.join(__dirname, '..');

// fetch-esbuild.cjs drops this marker when it could not obtain the wasm bundler
// but a committed dist/bundle.js exists (e.g. a CI host with no egress). Pass the
// prebuilt output through instead of failing the deploy.
if (fs.existsSync(p.join(ROOT, 'dist', '.skip-build')) &&
    fs.existsSync(p.join(ROOT, 'dist', 'bundle.js'))) {
  const kb = (fs.statSync(p.join(ROOT, 'dist', 'bundle.js')).size / 1024).toFixed(0);
  console.log('no bundler available - using committed dist/bundle.js (' + kb + 'kb)');
  process.exit(0);
}

// Requiring esbuild-pkg reads esbuild.wasm eagerly, so check for it first and
// give an actionable message rather than a raw ENOENT stack out of node:fs.
const WASM = p.join(__dirname, 'esbuild-pkg', 'esbuild.wasm');
if (!fs.existsSync(WASM)) {
  console.error('tools/esbuild-pkg/esbuild.wasm is missing.');
  console.error('Run `npm run setup` (or `node tools/fetch-esbuild.cjs`) first.');
  process.exit(1);
}

const esbuild = require(p.join(__dirname, 'esbuild-pkg', 'lib', 'main.js'));
const THREE = p.join(ROOT, 'vendor', 'three', 'three.module.js');
const JSM = p.join(ROOT, 'vendor', 'three', 'jsm');

const single = process.argv.includes('--single');
const dev = process.argv.includes('--dev');
const check = process.argv.includes('--check');

(async () => {
  const res = await esbuild.build({
    entryPoints: [p.join(ROOT, 'src', 'main.js')],
    bundle: true, write: false, format: 'esm', target: 'es2022',
    minify: !dev, sourcemap: false, legalComments: 'none',
    logLevel: 'warning',
    alias: { three: THREE },
    plugins: [{
      name: 'three-addons',
      setup(b) {
        b.onResolve({ filter: /^three\/addons\// }, a => ({
          path: p.join(JSM, a.path.replace('three/addons/', ''))
        }));
        b.onResolve({ filter: /^three\/examples\/jsm\// }, a => ({
          path: p.join(JSM, a.path.replace('three/examples/jsm/', ''))
        }));
      }
    }]
  });
  const js = res.outputFiles[0].text;
  if (check) { console.log('CHECK OK — bundle ' + (js.length/1024).toFixed(0) + 'kb, no errors'); process.exit(0); }
  const shell = fs.readFileSync(p.join(ROOT, 'index.html'), 'utf8');
  fs.mkdirSync(p.join(ROOT, 'dist'), { recursive: true });
  if (single) {
    // NOTE: the replacement MUST go through a function. Minified three.js contains
    // `$&&` (a variable literally named `$`), and in a string replacement `$&` expands to
    // the matched text -- which splices the <script> tag into the middle of the bundle and
    // silently truncates the inlined module. This cost a full debug round; do not simplify.
    const needle = '<script type="module" src="./dist/bundle.js"></script>';
    if (!shell.includes(needle)) throw new Error('index.html: bundle script tag not found');
    const inlined = '<script type="module">\n' + js + '\n</script>';
    const html = shell.replace(needle, () => inlined);
    const before = shell.split('</script').length, after = html.split('</script').length;
    if (after !== before) throw new Error('inlining changed </script> boundary count: ' + before + ' -> ' + after);
    fs.writeFileSync(p.join(ROOT, 'dist', 'blackout.html'), html);
    console.log('dist/blackout.html', (html.length / 1024).toFixed(0) + 'kb');
  }
  fs.writeFileSync(p.join(ROOT, 'dist', 'bundle.js'), js);
  console.log('dist/bundle.js', (js.length / 1024).toFixed(0) + 'kb');
  process.exit(0);
})().catch(e => { console.error('BUILD FAIL:', e.message); if(e.errors) console.error(JSON.stringify(e.errors,null,1)); process.exit(1); });

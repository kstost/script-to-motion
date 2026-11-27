#!/usr/bin/env node
/**
 * install.mjs — install (or update) the host server OUTSIDE every shared folder. Run it on the host, yourself:
 *
 *   cd <skill>/scripts/host && node install.mjs            [--dir <folder>]
 *   node "<installed folder>/host-server.mjs"               start it from there
 *
 * Why: a container can write the folders it shares with the host. If the host server's code or its config.json lived
 * there, the container could change them, and the next start would run that on the host with your rights — past every
 * check and sandbox. So the server runs only from a copy outside the shared folders (it refuses to start inside one),
 * and that copy changes only when you run this. Each run lists what it copies, with sha256, and what changed since the
 * installed copy — read it before you start the new version.
 *
 * Where: macOS ~/Library/Application Support/script-to-motion/host, elsewhere ~/.local/share/script-to-motion/host.
 * config.json stays there (the first install takes a config.json next to this file, if there is one, and shows it —
 * check it — or the example, to fill in).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const die = (m) => { console.error('✖ ' + m); process.exit(1); };
const arg = (k) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : undefined; };
const dest = path.resolve(arg('--dir') || (process.platform === 'darwin'
  ? path.join(os.homedir(), 'Library', 'Application Support', 'script-to-motion', 'host')
  : path.join(os.homedir(), '.local', 'share', 'script-to-motion', 'host')));
const FILES = [
  ['host-server.mjs', 'host-server.mjs'], ['video.mjs', 'video.mjs'], ['media.mjs', 'media.mjs'], ['blender.mjs', 'blender.mjs'],
  ['blender-measure.mjs', 'blender-measure.mjs'], ['browser-sandbox.mjs', 'browser-sandbox.mjs'], ['render-job.mjs', 'render-job.mjs'],
  // render.py, which /render runs here for a container (render-job.mjs) — the server's own copy, outside the shared folders
  [path.join('..', '..', 'assets', 'template', 'render.py'), 'render.py'],
  ['package.json', 'package.json'], ['package-lock.json', 'package-lock.json'], ['config.example.json', 'config.example.json'],
  [path.join('..', 'blender', 'prelude.py'), path.join('blender', 'prelude.py')],
];
const sha = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');

// the config: the installed one, or (first install) the one next to this file — shown, to be checked — or the example
fs.mkdirSync(path.join(dest, 'blender'), { recursive: true });
const cfgFile = path.join(dest, 'config.json');
if (!fs.existsSync(cfgFile)) {
  const src = fs.existsSync(path.join(here, 'config.json')) ? path.join(here, 'config.json') : path.join(here, 'config.example.json');
  fs.copyFileSync(src, cfgFile);
  console.log(`config.json → ${cfgFile} (from ${path.basename(src)}) — CHECK IT before starting:`);
  console.log(fs.readFileSync(cfgFile, 'utf8').split('\n').map((l) => '    ' + l).join('\n'));
}
let cfg;
try { cfg = JSON.parse(fs.readFileSync(cfgFile, 'utf8')); } catch (e) { die(`${cfgFile}: ${e.message}`); }
const shared = (cfg.shared || []).filter((d) => fs.existsSync(d)).map((d) => fs.realpathSync(d));
const destReal = fs.realpathSync(dest);
if (shared.some((d) => destReal === d || destReal.startsWith(d + path.sep))) die(`${dest} is inside a shared folder — choose another --dir`);

// the files, each written to a temporary name and renamed; what changed is said
const changed = [];
for (const [from, to] of FILES) {
  const a = path.join(here, from), b = path.join(dest, to);
  if (!fs.existsSync(a)) die(`missing in the skill: ${a}`);
  const before = fs.existsSync(b) ? sha(b) : null, after = sha(a);
  if (before !== after) {
    const tmp = `${b}.${process.pid}.tmp`;
    fs.copyFileSync(a, tmp);
    fs.renameSync(tmp, b);
    changed.push(to);
  }
  console.log(`  ${before === after ? '=' : before ? '~' : '+'} ${to}  ${after.slice(0, 16)}`);
}
console.log(changed.length ? `updated: ${changed.join(', ')}` : 'nothing changed');

// its own playwright-core (the version package-lock.json pins)
if (changed.some((f) => f.startsWith('package')) || !fs.existsSync(path.join(dest, 'node_modules', 'playwright-core'))) {
  const r = spawnSync('npm', ['ci', '--omit=dev', '--no-audit', '--no-fund'], { cwd: dest, stdio: 'inherit' });
  if (r.status !== 0) die('npm ci failed');
}
console.log(`\ninstalled in ${dest}\nstart it:  node "${path.join(dest, 'host-server.mjs')}"   (stop the old one first)`);

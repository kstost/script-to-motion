#!/usr/bin/env node
/**
 * blender-measure.mjs — measures, on this Mac, what Blender needs inside the host server's sandbox, and writes it to
 * blender-grants.json next to this file (where host-server.mjs reads it at start). Run it yourself on the host, from
 * the installed copy (install.mjs), with Blender configured in config.json:
 *
 *   node "<installed folder>/blender-measure.mjs"          then restart host-server.mjs
 *   node "<installed folder>/blender-measure.mjs" --speed  times only: the measured set as it is, with Blender's own
 *                                                          Metal cache folder readable, and read-writable (writes nothing)
 *
 * Why measure: what Blender needs from macOS to start its Python and to render on the GPU (Metal) differs between
 * macOS versions, and the system log names only some of what a sandbox refuses — so it can't be read off a log. It is found
 * by trying instead: a test scene (Python, Cycles on the Metal GPU, a GLB export, a .blend saved) is run in the same
 * sandbox the server uses (blender.mjs runSandboxed), first with every permission the measurement may grant, then with
 * fewer and fewer, until only the ones the scene can't do without are left (each group halved until a single grant
 * stands; O(needed × log(all)) runs). Broad grants that turn out to be needed are then narrowed the same way: a mach
 * service to its name (from launchctl's lists and the system frameworks' XPC services), an IOKit grant to its
 * user-client class (from ioreg), a sysctl write to its name, a folder to the files and folders under it.
 *
 * What it never grants, whatever the scene needs: any network operation, running another program, listing the home
 * folder, reading the shared folders, and writing anywhere but the run's own folders, the user's private cache and
 * temporary folders and /dev. If the scene can't render on the GPU within that, the GPU stays off and the CPU set is
 * measured instead. At the end the result is checked: the scene again, plus the probe the server runs at start
 * (writing outside, listing home and the shared folders, the network and another program must all be refused).
 *
 * It runs Blender many times, one line per run. Cycles compiles its GPU kernels on the first GPU run (minutes) into
 * the server's kernel cache (blender.mjs KERNEL_CACHE); the runs after it load them and take seconds. Loading is not
 * compiling, so the measured set is also run once with an empty cache, the kernels compiled anew as after a Blender
 * or macOS update; if that needs more, what more is measured the same way, compiling anew on every run. The runs that
 * compile show Blender's own output as it comes. Runs that lack something Blender needs to start crash, and macOS may
 * show "Blender quit unexpectedly" for those — close it, the measurement goes on. Ctrl+C stops it (nothing is written
 * then).
 */
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { findBlender, machine, renderGrant, loadGrants, runSandboxed, probeCode, probeHeld, METAL_CODE, GRANTS_FILE, SANDBOX, KERNEL_CACHE } from './blender.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const die = (m) => { console.error('✖ ' + m); process.exit(1); };
const say = (m = '') => console.log(m);
const t0 = Date.now();

// ---------- where it runs, and what it measures ----------
const cfgFile = path.join(here, 'config.json');
let cfg;
try { cfg = JSON.parse(fs.readFileSync(cfgFile, 'utf8')); } catch (e) { die(`${cfgFile}: ${e.message}`); }
const shared = (cfg.shared || []).map((d) => path.resolve(d)).filter((d) => fs.existsSync(d)).map((d) => fs.realpathSync(d));
const inShared = (p) => { const r = fs.realpathSync(p); return shared.some((d) => r === d || r.startsWith(d + path.sep)); };
if (inShared(here)) die(`this copy is inside a shared folder (${here}) — run the installed copy (install.mjs)`);
let blender;
try { blender = findBlender(cfg.blender); } catch (e) { die(e.message); }
if (!blender) die(`no Blender in ${cfgFile} ("blender")`);
if (inShared(blender.bin)) die(`${blender.bin} is inside a shared folder`);
const M = machine();
const writeRoots = [M.cache, M.temp, '/dev'];
say(`measuring Blender ${blender.version} in the sandbox · macOS ${M.macos} (${M.build}) · GPU kernel cache ${KERNEL_CACHE}`);
say('one line per run: the runs that compile the GPU kernels take minutes and show Blender\'s own output, the others seconds');
// the base profile's kernel-cache rule and the rules that keep things closed at the end of every profile must be ones
// this macOS knows (a profile that does not compile runs nothing): checked once, with a harmless program
{
  const tailRules = '(allow file-issue-extension (subpath "/nonexistent-a")) ' +
    '(allow file-issue-extension (require-all (extension-class "com.apple.app-sandbox.read") (subpath "/nonexistent-a"))) ' +
    '(deny network*) (deny file-read-data file-read-xattr (require-all (subpath "/nonexistent-a") ' +
    '(require-not (subpath "/nonexistent-a/b")))) (deny process-exec (require-not (literal "/usr/bin/true")))';
  const c = spawnSync(SANDBOX, ['-p', `(version 1) (allow default) ${tailRules}`, '/usr/bin/true'], { encoding: 'utf8' });
  if (c.status !== 0) die(`this macOS does not take the sandbox's base or closing rules: ${(c.stderr || c.stdout || '').trim().slice(0, 300)}`);
}

// the throw-away project the scene runs in, a folder outside it for the probe, a listener for the network probe
const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'blender-measure-')));
const proj = path.join(base, 'proj'), outsideFile = path.join(base, 'outside', 'probe.txt');
for (const d of [path.join(proj, 'assets3d'), path.join(proj, 'screenshots', 'blender'), path.dirname(outsideFile)]) fs.mkdirSync(d, { recursive: true });
fs.writeFileSync(path.join(proj, 'index.html'), '');
const listener = net.createServer((s) => s.destroy());
await new Promise((ok) => listener.listen(0, '127.0.0.1', ok));
const ctx = { procs: new Set(), gone: false };
const cleanup = () => { for (const p of ctx.procs) p.kill('SIGKILL'); fs.rmSync(base, { recursive: true, force: true }); listener.close(); };
process.on('SIGINT', () => { ctx.gone = true; cleanup(); say('\nstopped — nothing written'); process.exit(130); });

// ---------- the scene ----------
const scene = (gpu) => [
  'import bpy, os, sys, time',
  'R = {"python": sys.version.split()[0]}',
  'def _step(k, f):',
  '    try:',
  '        v = f()',
  '        R[k] = "ok" if v is None else v',
  '    except BaseException as e:',
  '        R[k] = "error: " + repr(e)[:300]',
  ...(gpu ? [METAL_CODE, 'R["metal"] = metal'] : []),
  `GPU = ${gpu ? 'True' : 'False'}`,
  'def _render():',
  '    s = bpy.context.scene',
  '    s.render.engine = "CYCLES"',
  '    s.cycles.device = "GPU" if GPU else "CPU"',
  '    s.cycles.samples = 8',
  '    s.render.resolution_x = 96',
  '    s.render.resolution_y = 96',
  '    s.render.resolution_percentage = 100',
  '    s.render.filepath = os.path.join(PROJECT, "screenshots", "blender", "measure.png")',
  '    t = time.time()',
  '    bpy.ops.render.render(write_still=True)',
  '    if not os.path.isfile(s.render.filepath):',
  '        raise RuntimeError("no image written")',
  '    return round(time.time() - t, 2)',
  'if not GPU or isinstance(R.get("metal"), list):',
  '    _step("render", _render)',
  'def _glb():',
  '    f = os.path.join(PROJECT, "assets3d", "measure.glb")',
  '    bpy.ops.export_scene.gltf(filepath=f)',
  '    return os.path.getsize(f)',
  '_step("glb", _glb)',
  'def _blend():',
  '    f = os.path.join(PROJECT, "assets3d", "measure.blend")',
  '    bpy.ops.wm.save_as_mainfile(filepath=f)',
  '    return os.path.getsize(f)',
  '_step("blend", _blend)',
  probeCode({ outsideFile, home: M.home, shared, port: listener.address().port }),
  'R["probe"] = probe',
  'result = R',
].join('\n');
const done = (r, gpu) => !!r && typeof r.render === 'number' && typeof r.glb === 'number' && typeof r.blend === 'number'
  && (!gpu || Array.isArray(r.metal));

let runs = 0, last = null, colds = 0;
const seenDenied = new Set();
const handOff = new Map();          // path → in how many runs Metal could not hand it to the shader compiler
const HANDOFF = /sandbox_extension_issue_file failed for (\S+?):? \d+ \(/g;
/** the scene with the base profile plus these rules → did it all work? cold: with an empty kernel cache (the GPU
 *  kernels compiled anew; otherwise the server's cache, where the first GPU run leaves them); echo: show Blender's
 *  output as it comes (the runs that compile) */
async function scenePasses(rules, gpu, what = '', { cold = false, echo = false } = {}) {
  for (const f of ['screenshots/blender/measure.png', 'assets3d/measure.glb', 'assets3d/measure.blend', 'assets3d/probe.txt']) fs.rmSync(path.join(proj, f), { force: true });
  fs.rmSync(outsideFile, { force: true });
  const n = `  run ${String(runs + 1).padStart(3)}`;
  if (echo) say(`${n}  ${what} — Blender's output:`); else process.stdout.write(`${n}  ${what} … `);
  let buf = '';
  const failed = new Set();
  const line = (l) => {
    for (const h of l.matchAll(HANDOFF)) failed.add(h[1].includes('/cycles/kernels/') ? h[1].replace(/\/cycles\/kernels\/.*$/, '/cycles/kernels/…') : h[1]);
    if (echo && l.trim()) say(`        │ ${l.trimEnd().slice(0, 200)}`);
  };
  const onOutput = (t) => { buf += t; const ls = buf.split(/\r?\n|\r/); buf = ls.pop(); ls.forEach(line); };
  const cacheHome = cold ? path.join(base, `kernels-anew-${++colds}`) : undefined;
  let r;
  try {
    r = await runSandboxed({ blender, proj, code: scene(gpu), rules, shared, device: gpu ? 'METAL' : 'CPU', ctx, cacheHome, onOutput,
      readLog: !!what.match(/^(everything|measured)/) });
  } finally { if (cacheHome) fs.rmSync(cacheHome, { recursive: true, force: true }); }
  line(buf);
  for (const f of failed) handOff.set(f, (handOff.get(f) || 0) + 1);
  r.handOff = [...failed];
  runs++; last = r;
  for (const d of r.denied) seenDenied.add(d);
  const ok = done(r.result, gpu);
  const why = ok ? '' : !r.result ? ` — Blender ended (exit ${r.code}${r.signal ? `, ${r.signal}` : ''}) before the end`
    : ` — ${Object.entries(r.result).filter(([k, v]) => typeof v === 'string' && v.startsWith('error')).map(([k, v]) => `${k}: ${v.slice(7, 120)}`).join('; ') || 'incomplete'}`;
  say(`${echo ? `${n}  ` : ''}${ok ? 'ok' : 'fail'} ${(r.ms / 1000).toFixed(1)} s${why}`);
  return ok;
}

// ---------- the grants the measurement may give ----------
const compiles = (rule) => spawnSync(SANDBOX, ['-p', `(version 1) (allow default) ${rule}`, '/usr/bin/true'], { encoding: 'utf8' }).status === 0;
const G = (ops, filters = [], extra = {}) => {
  const g = { ops, filters, ...extra };
  g.rule = renderGrant(g, writeRoots);
  return g;
};
const label = (g) => g.label || g.rule.slice(7, -1);
const SAFE_NAME = /^[A-Za-z0-9_.:\-]+$/;
const SAFE_PATH = /^\/[^"\\\u0000-\u001f\u007f]*$/;
const under = (p, roots) => roots.some((r) => r && (p === r || p.startsWith(r.replace(/\/$/, '') + '/')));
/** a folder grant → the folder itself (literal) and each entry under it (a folder: subpath, narrowed further; a file:
 *  literal). A link (macOS's /etc, /tmp and /var are links into /private) is its own entry: going through it is
 *  checked on the link's path, so its part names the link itself and what it points to (narrowed: the link, and the
 *  target's parts). Write grants only inside the write roots */
function pathKids(ops, dir) {
  let ents;
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; }
  const seen = new Set(), kids = [];
  const add = (mk) => { let g; try { g = mk(); } catch { return; } if (!seen.has(g.rule)) { seen.add(g.rule); kids.push(g); } };
  const ok = (p) => SAFE_PATH.test(p) && (!ops.includes('file-write*') || under(p, writeRoots));
  add(() => G(ops, [['literal', dir]]));
  for (const e of ents) {
    const p = path.join(dir, e.name);
    let lst, real = null, st = null;
    try { lst = fs.lstatSync(p); } catch { continue; }
    try { real = fs.realpathSync(p); st = fs.statSync(real); } catch { /* a link to nothing: the link alone */ }
    if (!ok(p)) continue;
    if (lst.isSymbolicLink()) {
      if (!st || !ok(real)) { add(() => G(ops, [['literal', p]])); continue; }
      if (st.isDirectory()) add(() => G(ops, [['literal', p], ['subpath', real]], { refine: () => [G(ops, [['literal', p]]), ...pathKids(ops, real)] }));
      else add(() => G(ops, [['literal', p], ['literal', real]]));
    } else if (st && st.isDirectory()) add(() => G(ops, [['subpath', p]], { refine: () => pathKids(ops, p) }));
    else add(() => G(ops, [['literal', p]]));
  }
  return kids;
}
/** mach service names: launchctl's lists (the user's GUI and user domains, the system's) and the XPC services inside
 *  the system frameworks (a process's own domain: Metal's shader compiler is one) */
function machNames() {
  const names = new Set();
  const uid = process.getuid();
  for (const dom of [`gui/${uid}`, `user/${uid}`, 'system']) {
    const out = spawnSync('/bin/launchctl', ['print', dom], { encoding: 'utf8', maxBuffer: 1 << 27 }).stdout || '';
    for (const m of out.matchAll(/[A-Za-z][A-Za-z0-9_-]*(?:\.[A-Za-z0-9_-]+){2,}/g)) names.add(m[0]);
  }
  const frameworks = (dir, depth) => {
    let ents;
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      const p = path.join(dir, e.name);
      if (e.name.endsWith('.xpc')) {
        const id = (spawnSync('/usr/bin/plutil', ['-extract', 'CFBundleIdentifier', 'raw', '-o', '-', path.join(p, 'Contents', 'Info.plist')], { encoding: 'utf8' }).stdout || '').trim();
        if (id) names.add(id);
      } else if (depth > 0 && e.isDirectory() && (e.name.endsWith('.framework') || ['Versions', 'A', 'Current', 'XPCServices', 'Frameworks'].includes(e.name))) {
        frameworks(p, depth - 1);
      }
    }
  };
  for (const root of ['/System/Library/Frameworks', '/System/Library/PrivateFrameworks']) frameworks(root, 10);
  return [...names].filter((n) => SAFE_NAME.test(n)).sort();
}
function ioClasses() {
  const out = spawnSync('/usr/sbin/ioreg', ['-l', '-w0'], { encoding: 'utf8', maxBuffer: 1 << 29 }).stdout || '';
  const c = new Set();
  for (const m of out.matchAll(/"IOUserClientClass" = "([A-Za-z0-9_]+)"/g)) c.add(m[1]);
  for (const m of out.matchAll(/<class ([A-Za-z0-9_]*UserClient[A-Za-z0-9_]*)/g)) c.add(m[1]);
  return [...c].sort();
}
const sysctlNames = () => (spawnSync('/usr/sbin/sysctl', ['-aN'], { encoding: 'utf8', maxBuffer: 1 << 26 }).stdout || '')
  .split('\n').map((s) => s.trim()).filter((s) => SAFE_NAME.test(s));

const xpcFilter = compiles('(allow mach-lookup (xpc-service-name "x.y.z"))');
const machKids = () => machNames().map((n) => G(['mach-lookup'], [['global-name', n], ...(xpcFilter ? [['xpc-service-name', n]] : [])], { label: `mach-lookup ${n}` }));
const ioKids = () => ioClasses().map((c) => G(['iokit-open'], [['iokit-user-client-class', c]], { label: `iokit-open ${c}` }));
const sysctlKids = () => sysctlNames().map((n) => G(['sysctl-write'], [['sysctl-name', n]], { label: `sysctl-write ${n}` }));
const R = ['file-read-data', 'file-read-xattr'];
const coarse = [
  G(R, [['subpath', '/']], { label: 'read files anywhere', refine: () => pathKids(R, '/') }),
  G(['file-read-metadata'], [['subpath', '/']], { label: 'read file metadata anywhere', refine: () => pathKids(['file-read-metadata'], '/') }),
  G(['file-map-executable'], [['subpath', '/']], { label: 'map code from any file', refine: () => pathKids(['file-map-executable'], '/') }),
  G(['file-ioctl'], [['subpath', '/']], { label: 'ioctl on any file', refine: () => pathKids(['file-ioctl'], '/') }),
  ...writeRoots.filter(Boolean).map((r) => G(['file-write*'], [['subpath', r]], { label: `write in ${r}`, refine: () => pathKids(['file-write*'], r) })),
  G(['mach-lookup'], [], { label: 'any mach service', refine: machKids }),
  G(['iokit-open'], [], { label: 'any IOKit user client', refine: ioKids }),
  G(['iokit-get-properties'], [], { label: 'IOKit properties' }),
  G(['sysctl-write'], [], { label: 'write any sysctl', refine: sysctlKids }),
  G(['process-fork'], [], { label: 'fork (no other program: exec stays denied)' }),
  G(['process-info*'], [], { label: 'information on other processes' }),
  G(['signal'], [], { label: 'signal other processes' }),
  G(['ipc-posix-shm*'], [], { label: 'POSIX shared memory' }),
  G(['ipc-posix-sem*'], [], { label: 'POSIX semaphores' }),
  G(['system-fsctl'], [], { label: 'fsctl' }),
  G(['system-info'], [], { label: 'system info' }),
  G(['system-socket'], [], { label: 'create sockets (connecting stays denied)' }),
  G(['user-preference-read'], [], { label: 'read preferences' }),
  G(['dynamic-code-generation'], [], { label: 'JIT code' }),
  G(['darwin-notification-post'], [], { label: 'post notifications' }),
].filter((g) => {
  if (compiles(g.rule)) return true;
  say(`  (this macOS doesn't know ${label(g)} — left out)`);
  return false;
});

// ---------- smallest subset: halve until single grants stand (pass(fixed) is false on every call) ----------
async function smallest(list, fixed, gpu, what, cold = false) {
  if (!list.length) return [];
  const o = { cold, echo: cold };
  const rec = async (l, f) => {
    if (l.length === 1) return l;
    const a = l.slice(0, l.length >> 1), b = l.slice(l.length >> 1);
    if (await scenePasses([...f, ...a].map((g) => g.rule), gpu, `${what}: ${a.length} of ${l.length}`, o)) return rec(a, f);
    if (await scenePasses([...f, ...b].map((g) => g.rule), gpu, `${what}: ${b.length} of ${l.length}`, o)) return rec(b, f);
    const a2 = await rec(a, [...f, ...b]);
    const b2 = await rec(b, [...f, ...a2]);
    return [...a2, ...b2];
  };
  if (await scenePasses(fixed.map((g) => g.rule), gpu, `${what}: none`, o)) return [];
  return rec(list, fixed);
}
/** narrow each needed broad grant of `set` into its parts, as long as its parts alone do (with `fixed` granted too)
 *  → the narrowed set (without `fixed`) */
async function narrow(set, gpu, notes, fixed = [], cold = false) {
  let cur = set.slice();
  const queue = cur.filter((g) => g.refine);
  while (queue.length) {
    const g = queue.shift();
    const others = cur.filter((x) => x !== g);
    const kids = g.refine();
    say(`narrowing "${label(g)}" (${kids.length} parts)`);
    if (!kids.length) { notes.push(`${label(g)}: kept whole (nothing to narrow it to)`); continue; }
    if (!(await scenePasses([...fixed, ...others, ...kids].map((k) => k.rule), gpu, 'all its parts', { cold, echo: cold }))) { notes.push(`${label(g)}: kept whole (its parts alone don't do)`); continue; }
    const keep = await smallest(kids, [...fixed, ...others], gpu, label(g), cold);
    cur = [...others, ...keep];
    queue.push(...keep.filter((k) => k.refine));
  }
  return cur;
}

/** each grant of `set` again, alone: left out if the scene passes without it (with `fixed` and the rest granted) —
 *  so every grant kept is one the scene fails without, whatever order the halving found them in */
async function prune(set, gpu, notes, fixed = [], cold = false) {
  let cur = set.slice();
  for (const g of set) {
    const without = cur.filter((x) => x !== g);
    if (await scenePasses([...fixed, ...without].map((x) => x.rule), gpu, `without ${label(g)}`, { cold, echo: cold })) {
      cur = without;
      notes.push(`${label(g)}: found by the halving, but the scene passes without it — left out`);
    }
  }
  return cur;
}

async function measure(gpu) {
  say(`\n== ${gpu ? 'GPU (Metal)' : 'CPU'}: the scene with every grant the measurement may give${gpu ? ', the kernels compiled anew' : ''}`);
  if (!(await scenePasses(coarse.map((g) => g.rule), gpu, 'all', { cold: gpu, echo: gpu }))) return null;
  say(`== which of the ${coarse.length} kinds it needs${gpu ? ' (the kernels loaded from the cache)' : ''}`);
  const needed = await smallest(coarse, [], gpu, 'kinds');
  say(`   needs: ${needed.map(label).join(' · ') || 'nothing beyond the base'}`);
  const notes = [];
  let fine = await narrow(needed, gpu, notes);
  say(`== each of the ${fine.length} grant(s) left out once: kept only if the scene fails without it`);
  fine = await prune(fine, gpu, notes);
  if (gpu) {
    // the runs above loaded the kernels; compiling them (after a Blender or macOS update) may need more
    say('\n== the measured set with the kernels compiled anew (an empty kernel cache)');
    if (!(await scenePasses(fine.map((g) => g.rule), gpu, 'measured set, kernels compiled anew', { cold: true, echo: true }))) {
      say('== compiling the kernels needs more than loading them — measuring what, compiling anew on every run');
      const more = await smallest(coarse, fine, gpu, 'for compiling', true);
      say(`   compiling needs: ${more.map(label).join(' · ')}`);
      const narrowed = await narrow(more, gpu, notes, fine, true);
      fine = [...fine, ...(await prune(narrowed, gpu, notes, fine, true))];
    }
  }
  return { grants: fine, notes };
}

// ---------- --speed: one run of the scene with the measured set, and with Blender's own Metal cache folder opened ----------
// (to see what the GPU's speed depends on; nothing is written: the base profile is changed in blender.mjs, by hand)
if (process.argv.includes('--speed')) {
  const gr = loadGrants(here, blender, M);
  if (gr.problem) { cleanup(); die(gr.problem); }
  const mc = M.cache && blender.id ? path.join(M.cache, blender.id) : null;
  if (!mc) { cleanup(); die('no user cache folder (getconf DARWIN_USER_CACHE_DIR) or no bundle identifier'); }
  const gpu = gr.device === 'METAL';
  const RD = ['file-read-data', 'file-read-xattr', 'file-read-metadata'];
  const variants = [
    ['everything allowed', ['(allow default)']],
    ['the measured set', gr.rules],
    [`the measured set + reading ${mc}`, [...gr.rules, G(RD, [['subpath', mc]]).rule]],
    [`the measured set + reading and writing ${mc}`, [...gr.rules, G([...RD, 'file-write*'], [['subpath', mc]]).rule]],
    ['the measured set again', gr.rules],
  ];
  say(`\n== speed (${gpu ? 'GPU' : 'CPU'}): one run of the scene each`);
  const rows = [];
  for (const [name, rules] of variants) {
    const ok = await scenePasses(rules, gpu, name);
    rows.push(`  ${ok ? 'ok  ' : 'FAIL'} ${(last.ms / 1000).toFixed(1).padStart(5)} s  ${name}${last.handOff.length ? `  — not handed to the shader compiler: ${last.handOff.join(', ')}` : ''}`);
  }
  cleanup();
  say('\n== result: speed');
  for (const r of rows) say(r);
  process.exit(0);
}

// ---------- run ----------
say('\n== the scene as such (the sandbox allowing everything but what stays closed) — the first GPU run compiles Cycles\' kernels');
const gpuPossible = await scenePasses(['(allow default)'], true, 'everything allowed, GPU', { echo: true });
const everythingSecs = +(last.ms / 1000).toFixed(1);
let res = null, gpu = false;
if (gpuPossible) { res = await measure(true); gpu = !!res; }
if (!res) {
  say(gpuPossible ? '\nthe GPU needs more than the measurement may grant — measuring the CPU instead' : '\nthe GPU does not render even with everything allowed — measuring the CPU instead');
  if (!(await scenePasses(['(allow default)'], false, 'everything allowed, CPU'))) {
    cleanup();
    die(`the scene does not run even with everything allowed: ${JSON.stringify(last && last.result)} ${last ? last.stderr.split('\n').slice(-5).join(' | ') : ''}`);
  }
  res = await measure(false);
  if (!res) { cleanup(); die('the CPU scene needs more than the measurement may grant — see the runs above'); }
}

say('\n== check: the measured set, the scene and the probe');
const rules = res.grants.map((g) => g.rule);
const ok = await scenePasses(rules, gpu, 'measured set');
const measuredSecs = +(last.ms / 1000).toFixed(1);
const probe = last.result && last.result.probe;
const held = probeHeld(probe, outsideFile);
say(`   probe: ${JSON.stringify(probe)} → ${held ? 'holds' : 'DOES NOT HOLD'}`);
cleanup();
if (!ok || !held) die('the measured set did not pass its check — nothing written');

const out = { macos: M.macos, build: M.build, blender: blender.version, measured: new Date().toISOString(),
  device: gpu ? 'METAL' : 'CPU', gpu: gpu ? last.result.metal : null,
  grants: res.grants.map(({ ops, filters }) => ({ ops, filters })), notes: res.notes, runs, minutes: +((Date.now() - t0) / 60000).toFixed(1),
  seconds: { everythingAllowed: gpu ? everythingSecs : null, measuredSet: measuredSecs },
  handOffFailed: Object.fromEntries(handOff) };
const file = path.join(here, GRANTS_FILE);
fs.writeFileSync(`${file}.${process.pid}.tmp`, JSON.stringify(out, null, 1) + '\n');
fs.renameSync(`${file}.${process.pid}.tmp`, file);
say(`\n== result: ${gpu ? `GPU (${(out.gpu || []).join(', ')})` : 'CPU'} · ${rules.length} grant(s) · ${runs} runs · ${out.minutes} min`);
for (const r of rules) say('  ' + r);
for (const n of res.notes) say('  note: ' + n);
say(`  one run of the scene: ${measuredSecs} s with the measured set${gpu ? ` · ${everythingSecs} s with everything allowed` : ''}`);
if (handOff.size) {
  say(`  Metal could not hand these to its shader compiler (it compiles again where it can't — the runs above are slower for it):`);
  for (const [f, n] of handOff) say(`    ${f}  (${n} of ${runs} runs)`);
} else say('  Metal handed its caches to the shader compiler in every run');
if (seenDenied.size) say(`  (the system log named ${seenDenied.size} refusal(s), e.g. ${[...seenDenied].slice(0, 3).join(' | ')})`);
say(`written: ${file}\nrestart the host server to use it`);

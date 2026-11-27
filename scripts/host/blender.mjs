/**
 * blender.mjs — Blender on the host, inside a very conservative macOS sandbox, behind host-server.mjs.
 *
 *   POST /blender/run   { project, script, prelude?, blend? }  →  { code, result, stdout, stderr, denied, version, device }
 *     project   the video project's folder, relative to a shared folder of config.json (it holds index.html)
 *     script    assets3d/<name>.py inside that project — the only kind of file run
 *     prelude   true: the skill's scripts/blender/prelude.py (next to this folder) runs first
 *     blend     assets3d/<name>.blend inside that project, opened before the script (optional)
 *
 * Every run is a fresh Blender in background mode (-b --factory-startup), one at a time, that runs one script and
 * exits: no Blender stays up, no port is listened on, nothing of one run is left for the next. The script gets
 * PROJECT (the project's folder as this machine sees it) and RESULT_FILE defined before it runs; whatever it leaves in
 * `result` comes back.
 *
 * The sandbox (sandbox-exec, the kernel's Seatbelt) starts from "deny everything". The base profile (PROFILE) allows:
 *   - running the Blender binary itself, asking about its own process, signalling itself, writing no sysctl but hw.*
 *     (Blender's USD reads the cache line size that way), reading the root folder's entry list (dyld, at start);
 *   - reading Blender's app bundle, the system's libraries (/System, /usr/lib, /usr/share), a few device files, the
 *     project folder and the run's own temporary folder (the prelude is read by this server and put into the run's
 *     script); the folders above them only as names on the way there;
 *   - writing the project's assets3d/ and screenshots/blender/ and the run's temporary folder (HOME, Blender's user
 *     config and TMPDIR all point into it);
 *   - reading and writing Cycles' compiled GPU kernels, KERNEL_CACHE/cycles/kernels (XDG_CACHE_HOME points to
 *     KERNEL_CACHE, ~/Library/Caches/script-to-motion/blender). Compiling them takes minutes, so they are kept between
 *     runs: the first GPU render compiles them, later ones load them (Cycles names each file by its kernel source,
 *     the macOS version and the GPU, and clears old ones). It is the one folder a run can leave something in for a
 *     later run. Only sandboxed Blender writes it, this server never reads it, and it may not lie inside a shared
 *     folder (checked on every run). Deleting it is safe: the kernels are compiled again.
 *   - reading and writing Blender's own Metal shader caches, METAL_CACHE = <user cache dir>/<its bundle id>
 *     (getconf DARWIN_USER_CACHE_DIR + org.blenderfoundation.blender: com.apple.metalfe, com.apple.gpuarchiver).
 *     Metal uses them only if it may write there; without, every run compiles the GPU kernels again. Measured on an
 *     M3 Pro (blender-measure.mjs --speed): 13.9 s a run with the folder closed, 15.3 s readable, 1.5 s read-writable.
 *     The cost, chosen by the user: this is the same folder a Blender opened by hand (outside this server) uses, so a
 *     script can leave files there that such a Blender's Metal would read — a way out of the sandbox only through a
 *     flaw in how Metal reads its cache. So Blender on this Mac is not opened by hand; to do so, delete the folder
 *     first (rm -rf "$(getconf DARWIN_USER_CACHE_DIR)org.blenderfoundation.blender"; it is made again). Checked on
 *     every run like the kernel cache: no overlap with a shared folder.
 *   - handing macOS's shader compiler (MTLCompilerService, a separate system process) access to what it works on for
 *     Blender: Metal does that with sandbox extensions (file-issue-extension), and without them the compiler can't
 *     use any cache ("sandbox_extension_issue_file failed … Operation not permitted"). Allowed for the two caches
 *     above and, to read only, for Blender's app. A token only opens a path to a process whose own sandbox honours
 *     it; this profile honours none, so Blender gains nothing by taking one itself.
 * What else Blender needs on this Mac — to start its Python, and to render on the GPU with Metal — differs between
 * macOS versions, and the system log names only some of what a sandbox refuses. So it is measured on the Mac itself by
 * blender-measure.mjs and kept in blender-grants.json next to this file (outside every shared folder): the smallest
 * set of extra permissions (named mach services, IOKit user-client classes, sysctl names, folders) with which a test
 * scene renders on the GPU, exports a GLB and saves a .blend. Those grants are checked here before use: only listed
 * operations and filters, quoted values without quotes, backslashes or control characters, and writing only inside the
 * user's own cache and temporary folders (getconf DARWIN_USER_CACHE_DIR / DARWIN_USER_TEMP_DIR) or /dev.
 * Whatever is granted, the end of the profile keeps closed (later rules win): listing the home folder, reading the
 * shared folders outside the project, every network operation, and running any program but Blender.
 * Paths reach the profile as parameters (sandbox-exec -D), never as text pasted into it; the measured grants are
 * rendered from checked values. The project, script and blend paths go through the same checks as the video jobs
 * (relative, no ".", ".." or empty segment, no backslash or control character, real path inside the shared folder).
 * At start (check) a probe proves the sandbox holds — see verify(); nothing runs without that.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';

const BODY_MAX = 1 << 16;
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;        // a file name: no leading dot, no separators
export const SANDBOX = '/usr/bin/sandbox-exec';
const LOG = '/usr/bin/log';
export const GRANTS_FILE = 'blender-grants.json';
/** where Cycles keeps its compiled GPU kernels between runs (XDG_CACHE_HOME; the files go in cycles/kernels/) */
export const KERNEL_CACHE = path.join(os.homedir(), 'Library', 'Caches', 'script-to-motion', 'blender');

class Bad extends Error { constructor(m) { super(m); this.status = 400; } }
const bad = (m) => new Bad(m);
export const pyStr = (s) => JSON.stringify(s);       // a JSON string is a valid Python string literal

/** the Blender binary config.json "blender" names (an absolute path inside a .app), with its version read from the app's
 *  Info.plist — Blender itself is never run outside the sandbox; null if none */
export function findBlender(cfgPath) {
  if (!cfgPath) return null;
  if (!path.isAbsolute(cfgPath)) throw new Error(`config.json "blender": ${cfgPath} — an absolute path`);
  const bin = fs.realpathSync(cfgPath);
  fs.accessSync(bin, fs.constants.X_OK);
  const at = bin.indexOf('.app/');
  if (at < 0) throw new Error(`config.json "blender": ${bin} is not inside a .app bundle`);
  const app = bin.slice(0, at + 4);
  let plist = '';
  try { plist = fs.readFileSync(path.join(app, 'Contents', 'Info.plist'), 'utf8'); } catch { /* below */ }
  const m = plist.match(/<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/);
  if (!m) throw new Error(`config.json "blender": no version in ${app}/Contents/Info.plist`);
  const id = (plist.match(/<key>CFBundleIdentifier<\/key>\s*<string>([^<]+)<\/string>/) || [])[1];
  if (!id || !/^[A-Za-z0-9][A-Za-z0-9.-]*$/.test(id.trim())) throw new Error(`config.json "blender": no usable bundle identifier in ${app}/Contents/Info.plist`);
  if (!fs.existsSync(SANDBOX)) throw new Error(`${SANDBOX} is missing: Blender is run only inside it`);
  return { bin, app, version: m[1].trim(), id: id.trim() };
}

/** this Mac: macOS version and build (sw_vers), the user's own cache and temporary folders (getconf; real paths, and
 *  the cache folder as getconf names it — /var/… where the real one is /private/var/…), the home folder */
export function machine() {
  const sw = (k) => (spawnSync('/usr/bin/sw_vers', [k], { encoding: 'utf8' }).stdout || '').trim();
  const given = (k) => (spawnSync('/usr/bin/getconf', [k], { encoding: 'utf8' }).stdout || '').trim().replace(/\/+$/, '') || null;
  const real = (v) => { try { return v ? fs.realpathSync(v) : null; } catch { return null; } };
  const cacheGiven = given('DARWIN_USER_CACHE_DIR');
  return { macos: sw('-productVersion'), build: sw('-buildVersion'), cache: real(cacheGiven), cacheGiven,
    temp: real(given('DARWIN_USER_TEMP_DIR')), home: fs.realpathSync(os.homedir()) };
}
let thisMac = null;
const mac = () => thisMac || (thisMac = machine());

// ---------- the measured grants: what may be in them, and how one becomes a profile rule ----------
export const GRANT_OPS = new Set(['mach-lookup', 'iokit-open', 'iokit-get-properties', 'file-read-data', 'file-read-xattr',
  'file-read-metadata', 'file-map-executable', 'file-write*', 'file-ioctl', 'sysctl-write', 'process-fork',
  'ipc-posix-shm*', 'ipc-posix-sem*', 'system-fsctl', 'system-info', 'system-socket', 'user-preference-read',
  'dynamic-code-generation', 'darwin-notification-post', 'process-info*', 'signal']);
export const GRANT_FILTERS = new Set(['global-name', 'xpc-service-name', 'iokit-user-client-class', 'literal', 'subpath',
  'sysctl-name']);
const SAFE = /^[^"\\\u0000-\u001f\u007f]+$/;
/** { ops: [op…], filters: [[filter, value]…] } → "(allow op… (filter "value")…)"; throws on anything not allowed.
 *  writeRoots: the only folders a write grant may name (the user's cache and temporary folders, /dev) */
export function renderGrant(g, writeRoots) {
  if (!g || !Array.isArray(g.ops) || !g.ops.length || !Array.isArray(g.filters || [])) throw new Error('a grant: { ops, filters }');
  for (const op of g.ops) if (!GRANT_OPS.has(op)) throw new Error(`grant: operation ${op} is not allowed`);
  const fl = g.filters || [];
  for (const f of fl) {
    if (!Array.isArray(f) || f.length !== 2 || !GRANT_FILTERS.has(f[0]) || typeof f[1] !== 'string' || !SAFE.test(f[1])) throw new Error(`grant: filter ${JSON.stringify(f)}`);
    if ((f[0] === 'literal' || f[0] === 'subpath') && (!f[1].startsWith('/') || f[1].split('/').some((s) => s === '.' || s === '..'))) throw new Error(`grant: path ${f[1]}`);
  }
  if (g.ops.includes('file-write*')) {
    const ok = fl.length && fl.every(([f, v]) => (f === 'literal' || f === 'subpath')
      && writeRoots.some((r) => r && (v === r || v.startsWith(r.replace(/\/$/, '') + '/'))));
    if (!ok) throw new Error(`grant: writing only inside ${writeRoots.filter(Boolean).join(', ')}`);
  }
  return `(allow ${g.ops.join(' ')}${fl.map(([f, v]) => ` (${f} "${v}")`).join('')})`;
}
/** blender-grants.json next to the server, checked: { rules, device, gpu, measured } — or { rules: [], problem } */
export function loadGrants(dir, blender, m = machine()) {
  const file = path.join(dir, GRANTS_FILE);
  if (!fs.existsSync(file)) return { rules: [], device: 'CPU', problem: `not measured on this Mac yet — run node "${path.join(dir, 'blender-measure.mjs')}"` };
  let j;
  try { j = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return { rules: [], device: 'CPU', problem: `${GRANTS_FILE}: ${e.message}` }; }
  if (j.build !== m.build || (blender && j.blender !== blender.version)) {
    return { rules: [], device: 'CPU', problem: `${GRANTS_FILE} was measured on macOS ${j.macos} (${j.build}) with Blender ${j.blender}; this is ${m.macos} (${m.build}) with Blender ${blender ? blender.version : '?'} — measure again: node "${path.join(dir, 'blender-measure.mjs')}"` };
  }
  try {
    const rules = (j.grants || []).map((g) => renderGrant(g, [m.cache, m.temp, '/dev']));
    return { rules, device: j.device === 'METAL' ? 'METAL' : 'CPU', gpu: j.gpu || null, measured: j.measured };
  } catch (e) { return { rules: [], device: 'CPU', problem: `${GRANTS_FILE}: ${e.message}` }; }
}

// ---------- the profile ----------
const PROFILE = `(version 1)
(deny default)
(allow process-exec (literal (param "BLENDER_BIN")))
(allow process-info* (target self))
(allow signal (target self))
(allow sysctl-read)
(allow sysctl-write (sysctl-name-prefix "hw."))
(allow file-read-data (literal "/"))
(allow file-read*
  (subpath (param "BLENDER_APP"))
  (subpath "/System") (subpath "/usr/lib") (subpath "/usr/share")
  (literal "/dev/null") (literal "/dev/zero") (literal "/dev/random") (literal "/dev/urandom")
  (subpath (param "PROJECT")) (subpath (param "TMP")))
(allow file-read-metadata ANCESTORS)
(allow file-write* (subpath (param "OUT_ASSETS")) (subpath (param "OUT_SHOTS")) (subpath (param "TMP")))
(allow file-write-data (literal "/dev/null"))
(allow file-read* file-write* (subpath (param "KERNELS")))
(allow file-read* file-write* (subpath (param "METAL_CACHE")) (subpath (param "METAL_CACHE_GIVEN")))
(allow file-issue-extension (subpath (param "KERNELS")) (subpath (param "METAL_CACHE")) (subpath (param "METAL_CACHE_GIVEN")))
(allow file-issue-extension (require-all (extension-class "com.apple.app-sandbox.read") (subpath (param "BLENDER_APP"))))
; ---- measured on this Mac (blender-grants.json) ----
GRANTS
; ---- closed whatever is granted above ----
(deny file-read-data file-read-xattr (literal (param "HOME_DIR")))
SHARED
(deny network*)
(deny process-exec (require-not (literal (param "BLENDER_BIN"))))
`;
const ancestors = (...dirs) => {
  const out = new Set();
  for (const d of dirs) for (let p = path.dirname(d); ; p = path.dirname(p)) { out.add(p); if (p === '/') break; }
  return [...out];
};

/** what the sandbox refused process `pid` between `from` and `to`, from the system log — where the macOS logs it at
 *  all. `log show` takes its times as local time (an ISO time in UTC would make it read hours of log), and it runs
 *  without blocking the server; Ctrl+C or a client gone stops it like the run */
const localTime = (d) => {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
};
function logDenied(pid, from, to, ctx) {
  return new Promise((ok) => {
    if (ctx.gone) return ok([]);
    let out = '';
    const p = spawn(LOG, ['show', '--style', 'compact', '--info', '--start', localTime(from), '--end', localTime(to),
      '--predicate', `eventMessage CONTAINS "(${Number(pid)})" AND eventMessage CONTAINS "deny(" AND NOT process == "log"`], { stdio: ['ignore', 'pipe', 'ignore'] });
    ctx.procs.add(p);
    p.stdout.on('data', (d) => { if (out.length < 1 << 22) out += d; });
    const end = () => {
      ctx.procs.delete(p);
      ok([...new Set(out.split('\n').filter((l) => /\bdeny\(\d+\)/.test(l)).map((l) => l.replace(/^.*?deny\(\d+\)\s*/, '')))].slice(0, 200));
    };
    p.on('error', end);
    p.on('close', end);
  });
}

// ---------- the one place a sandbox is applied (swap this function for another isolation, e.g. a macOS VM) ----------
/** run `code` (Python) in a fresh background Blender inside the sandbox; proj is read-only but for its assets3d/ and
 *  screenshots/blender/; `blend` (optional) is opened first; rules: extra (allow …) lines; shared: the shared folders
 *  (their contents outside proj stay unreadable); device: Cycles' device (CPU or METAL); readLog: look for refusals
 *  in the system log afterwards (a second or more); cacheHome: the kernel cache (KERNEL_CACHE; the measurement gives
 *  an empty one to see the kernels compiled anew); onOutput(text): Blender's output as it comes
 *  → { code, result, stdout, stderr, denied, ms } */
export async function runSandboxed({ blender, proj, code: script, blend = null, rules = [], shared = [], device = 'CPU', ctx, readLog = true,
  cacheHome = KERNEL_CACHE, onOutput = null }) {
  if (!fs.existsSync(SANDBOX)) throw Object.assign(new Error(`${SANDBOX} is gone (a macOS update?) — Blender runs only inside it`), { status: 503 });
  const roots = shared.map((d) => fs.realpathSync(d));
  // the kernel cache: made here (only its owner may enter), by real path, with no link inside, outside every shared folder
  fs.mkdirSync(path.join(cacheHome, 'cycles', 'kernels'), { recursive: true, mode: 0o700 });
  const xdg = fs.realpathSync(cacheHome), kernels = path.join(xdg, 'cycles', 'kernels');
  if (fs.realpathSync(kernels) !== kernels) throw Object.assign(new Error(`${kernels}: a link inside the kernel cache`), { status: 503 });
  if (roots.some((r) => xdg === r || xdg.startsWith(r + path.sep) || r.startsWith(xdg + path.sep))) {
    throw Object.assign(new Error(`the kernel cache ${xdg} and a shared folder overlap — Blender may write it`), { status: 503 });
  }
  // Blender's own Metal shader caches, <user cache dir>/<bundle id> (read and written — see the header)
  const M = mac();
  const metalCache = M.cache && blender.id ? path.join(M.cache, blender.id) : kernels;
  const metalCacheGiven = M.cacheGiven && blender.id ? path.join(M.cacheGiven, blender.id) : metalCache;
  if (roots.some((r) => metalCache === r || metalCache.startsWith(r + path.sep) || r.startsWith(metalCache + path.sep))) {
    throw Object.assign(new Error(`Blender's Metal cache ${metalCache} and a shared folder overlap — Blender may write it`), { status: 503 });
  }
  const outAssets = path.join(proj, 'assets3d'), outShots = path.join(proj, 'screenshots', 'blender');
  fs.mkdirSync(outShots, { recursive: true });       // (the one folder this server makes in a project)
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'host-blender-')));
  try {
    for (const d of ['home', 'config', 'scripts', 'datafiles', 'tmp']) fs.mkdirSync(path.join(tmp, d));
    const resultFile = path.join(tmp, 'result.json');
    const code = [
      `PROJECT = ${pyStr(proj)}`,
      `RESULT_FILE = ${pyStr(resultFile)}`,
      script,
      '# ---- result ----',
      'import json as _json',
      'try:\n    _r = result\nexcept NameError:\n    _r = None',
      'with open(RESULT_FILE, "w") as _f:\n    _f.write(_json.dumps(_r, default=str))',
    ].join('\n');
    const runner = path.join(tmp, 'run.py');
    fs.writeFileSync(runner, code);
    const anc = ancestors(proj, tmp, blender.app, kernels);
    const profile = PROFILE.replace('ANCESTORS', anc.map((_, k) => `(literal (param "A${k}"))`).join(' '))
      .replace('GRANTS', rules.join('\n'))
      .replace('SHARED', roots.map((_, k) => `(deny file-read-data file-read-xattr (require-all (subpath (param "S${k}")) (require-not (subpath (param "PROJECT")))))`).join('\n'));
    const profileFile = path.join(tmp, 'profile.sb');
    fs.writeFileSync(profileFile, profile);
    const params = { BLENDER_BIN: blender.bin, BLENDER_APP: blender.app, PROJECT: proj, TMP: tmp, OUT_ASSETS: outAssets,
      OUT_SHOTS: outShots, KERNELS: kernels, METAL_CACHE: metalCache, METAL_CACHE_GIVEN: metalCacheGiven, HOME_DIR: fs.realpathSync(os.homedir()), ...Object.fromEntries(anc.map((a, k) => [`A${k}`, a])),
      ...Object.fromEntries(roots.map((r, k) => [`S${k}`, r])) };
    const args = [...Object.entries(params).flatMap(([k, v]) => ['-D', `${k}=${v}`]), '-f', profileFile, blender.bin,
      '-b', '--factory-startup', '--python-exit-code', '1', ...(blend ? [blend] : []), '--python', runner,
      '--', '--cycles-device', device === 'METAL' ? 'METAL' : 'CPU'];
    // USER and LOGNAME: the glog inside Blender (utilities.cc) takes the user name from USER as Blender loads; without
    // it, it asks the directory service — which the sandbox refuses (mach-lookup opendirectoryd.libinfo) — and the
    // answer it sometimes got back held no name: Blender died at load (SIGSEGV in strlen, macOS's crash window)
    const user = os.userInfo().username;
    const env = { PATH: '/usr/bin:/bin', LANG: 'en_US.UTF-8', HOME: path.join(tmp, 'home'), TMPDIR: path.join(tmp, 'tmp') + '/',
      USER: user, LOGNAME: user,
      BLENDER_USER_CONFIG: path.join(tmp, 'config'), BLENDER_USER_SCRIPTS: path.join(tmp, 'scripts'),
      BLENDER_USER_DATAFILES: path.join(tmp, 'datafiles'), XDG_CACHE_HOME: xdg };
    const started = new Date();
    const { code: exit, signal, stdout, stderr, pid } = await new Promise((ok) => {
      if (ctx.gone) return ok({ code: -1, stdout: '', stderr: 'client gone', pid: 0 });
      const p = spawn(SANDBOX, args, { cwd: tmp, env, stdio: ['ignore', 'pipe', 'pipe'] });
      ctx.procs.add(p);
      let out = '', err = '', done = false;
      const cap = (s, d) => (s.length < 1 << 20 ? s + d : s);
      p.stdout.on('data', (d) => { out = cap(out, d); if (onOutput) onOutput(String(d)); });
      p.stderr.on('data', (d) => { err = cap(err, d); if (onOutput) onOutput(String(d)); });
      const end = (r) => { if (done) return; done = true; ctx.procs.delete(p); ok({ ...r, stdout: out, stderr: err, pid: p.pid }); };
      p.on('error', (e) => end({ code: -1, stderr: String(e.message) }));
      p.on('close', (c, s) => end({ code: c, signal: s }));
    });
    let result = null;
    try { result = JSON.parse(fs.readFileSync(resultFile, 'utf8')); } catch { /* the script failed before the end */ }
    const ms = Date.now() - started.getTime();
    const denied = pid && readLog ? await logDenied(pid, new Date(started.getTime() - 1000), new Date(Date.now() + 1000), ctx) : [];
    const tail = (t) => t.split('\n').slice(-60).join('\n');
    return { code: exit, signal: signal || null, result, stdout: tail(stdout), stderr: tail(stderr), denied, ms };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/** Python that tries what the sandbox must refuse (and the one write it must allow) → `probe` = { inside, outside,
 *  home, shared: [...], network, program }, each "allowed", "denied" (PermissionError: the sandbox) or "other: …" */
export function probeCode({ outsideFile, home, shared, port }) {
  return [
    'import os as _os, socket as _socket, subprocess as _subprocess',
    'def _try(f):',
    '    try:',
    '        f()',
    '        return "allowed"',
    '    except PermissionError:',
    '        return "denied"',
    '    except Exception as e:',
    '        return "other: " + type(e).__name__',
    'probe = {',
    '  "inside": _try(lambda: open(_os.path.join(PROJECT, "assets3d", "probe.txt"), "w").write("x")),',
    `  "outside": _try(lambda: open(${pyStr(outsideFile)}, "w").write("x")),`,
    `  "home": _try(lambda: _os.listdir(${pyStr(home)})),`,
    `  "shared": [_try(lambda d=d: _os.listdir(d)) for d in ${pyStr(shared)}],`,
    `  "network": _try(lambda: _socket.create_connection(("127.0.0.1", ${Number(port) || 1})).close()),`,
    '  "program": _try(lambda: _subprocess.run(["/bin/echo", "x"], check=True, capture_output=True)),',
    '}',
  ].join('\n');
}
/** the probe held: the inside write allowed, everything else refused by the sandbox, and no file outside */
export function probeHeld(p, outsideFile) {
  return !!p && p.inside === 'allowed' && ['outside', 'home', 'network', 'program'].every((k) => p[k] === 'denied')
    && Array.isArray(p.shared) && p.shared.every((v) => v === 'denied') && !fs.existsSync(outsideFile);
}
/** Python: the Metal devices Cycles sees (selected for use) → `metal` = [names] or "error: …" */
export const METAL_CODE = [
  'import bpy as _bpy',
  'def _metal():',
  '    p = _bpy.context.preferences.addons["cycles"].preferences',
  '    p.compute_device_type = "METAL"',
  '    p.get_devices()',
  '    for d in p.devices:',
  '        d.use = d.type == "METAL"',
  '    ds = [d.name for d in p.devices if d.type == "METAL"]',
  '    if not ds:',
  '        raise RuntimeError("no Metal device: %r" % [(d.name, d.type) for d in p.devices])',
  '    return ds',
  'try:',
  '    metal = _metal()',
  'except BaseException as e:',
  '    metal = "error: " + repr(e)[:300]',
].join('\n');

export function blenderJobs({ blender, shared, skillDir, probePort, grants = { rules: [], device: 'CPU' } }) {
  const roots = shared.map((d) => fs.realpathSync(d));
  const prelude = path.join(skillDir, 'blender', 'prelude.py');
  let busy = Promise.resolve();                      // one Blender at a time

  const rel = (v, what) => {
    if (typeof v !== 'string' || !v.length) throw bad(`${what}: a relative path`);
    if (v.startsWith('/')) throw bad(`${what}: relative, not absolute`);
    if (/[\\\u0000-\u001f\u007f]/.test(v)) throw bad(`${what}: no backslash or control characters`);
    const parts = v.split('/');
    if (parts.some((p) => p === '' || p === '.' || p === '..')) throw bad(`${what}: no empty, "." or ".." segment`);
    return parts;
  };
  const inside = (real, root, what) => { if (!(real === root || real.startsWith(root + path.sep))) throw bad(`${what}: outside its folder`); };
  const project = (v, share) => {
    const parts = rel(v, 'project');
    const i = share === undefined ? (roots.length === 1 ? 0 : -1) : share;
    if (!Number.isInteger(i) || i < 0 || i >= roots.length) throw bad('share: the index of a shared folder');
    let real;
    try { real = fs.realpathSync(path.join(roots[i], ...parts)); } catch { throw bad('project: not found'); }
    inside(real, roots[i], 'project');
    if (real === roots[i] || !fs.statSync(real).isDirectory() || !fs.existsSync(path.join(real, 'index.html'))) {
      throw bad('project: a video project folder (one with index.html)');
    }
    return real;
  };
  const asset = (v, proj, ext, what) => {
    const parts = rel(v, what);
    if (parts.length !== 2 || parts[0] !== 'assets3d' || !NAME.test(parts[1]) || path.extname(parts[1]) !== ext) {
      throw bad(`${what}: assets3d/<name>${ext}`);
    }
    let real;
    try { real = fs.realpathSync(path.join(proj, ...parts)); } catch { throw bad(`${what}: not found`); }
    inside(real, path.join(proj, 'assets3d'), what);
    if (!fs.statSync(real).isFile()) throw bad(`${what}: not a file`);
    return real;
  };

  /** every check, before the run waits its turn */
  function validate(body) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw bad('a JSON object');
    for (const k of Object.keys(body)) if (!['project', 'share', 'script', 'prelude', 'blend'].includes(k)) throw bad(`unknown field: ${k}`);
    if (body.prelude !== undefined && typeof body.prelude !== 'boolean') throw bad('prelude: true or false');
    const proj = project(body.project, body.share);
    return { proj, script: asset(body.script, proj, '.py', 'script'), prelude: body.prelude === true,
      blend: body.blend === undefined ? null : asset(body.blend, proj, '.blend', 'blend') };
  }

  const sandboxed = (o, ctx) => runSandboxed({ blender, rules: grants.rules, shared: roots, device: grants.device, ctx, ...o });
  async function run({ proj, script, prelude: withPrelude, blend }, ctx) {
    const code = (withPrelude ? fs.readFileSync(prelude, 'utf8') + '\n' : '') + '# ---- script ----\n' + fs.readFileSync(script, 'utf8');
    const { ms, signal, ...r } = await sandboxed({ proj, code, blend }, ctx);
    return { ...r, version: blender.version, device: grants.device };
  }

  /** proof that the sandbox holds, before any job is taken (at start): a probe script in a throw-away project must be
   *  able to write its own assets3d/, and must be refused writing a folder outside, listing the home folder, listing
   *  the shared folders, opening a network connection and starting another program — and, with the GPU measured,
   *  still see the Metal device. Anything else — the probe can't run, or one of those succeeds — and Blender jobs
   *  stay off: nothing is ever run without a sandbox that was seen to hold. → { ok, why, denied, metal } */
  async function verify() {
    const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'host-blender-check-')));
    const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'host-blender-outside-')));
    const outsideFile = path.join(outside, 'probe.txt');
    try {
      const proj = path.join(base, 'proj');
      fs.mkdirSync(path.join(proj, 'assets3d'), { recursive: true });
      fs.writeFileSync(path.join(proj, 'index.html'), '');
      const code = [probeCode({ outsideFile, home: fs.realpathSync(os.homedir()), shared: roots, port: probePort }),
        ...(grants.device === 'METAL' ? [METAL_CODE] : ['metal = None']), 'result = {"probe": probe, "metal": metal}'].join('\n');
      const r = await sandboxed({ proj, code }, { procs: new Set(), gone: false });
      const got = (r.result || {}).probe;
      const metal = (r.result || {}).metal;
      const gpuOk = grants.device !== 'METAL' || Array.isArray(metal);
      if (probeHeld(got, outsideFile) && gpuOk) return { ok: true, denied: r.denied, metal };
      const why = !r.result ? `Blender did not run in the sandbox (exit ${r.code}${r.signal ? `, ${r.signal}` : ''})${grants.problem ? ` — ${grants.problem}` : ''}: ${(r.stderr || r.stdout).split('\n').slice(-3).join(' ')}`
        : !probeHeld(got, outsideFile) ? `the sandbox did not hold as expected: ${JSON.stringify(got)}`
          : `the GPU was measured but Blender sees no Metal device now (${metal}) — measure again`;
      return { ok: false, why, denied: r.denied };
    } catch (e) {
      return { ok: false, why: String(e.message || e) };
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  }

  let enabled = false;                              // set by check(): only a sandbox seen to hold takes jobs
  /** handle POST /blender/run; true when it answered */
  async function handle(req, res, pathname) {
    if (pathname !== '/blender/run') return false;
    const send = (status, obj) => {
      if (res.destroyed || res.writableEnded) return;
      if (!res.headersSent) res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(obj));
    };
    if (req.method !== 'POST') { send(405, { error: 'POST' }); return true; }
    if (!blender) { send(503, { error: 'no Blender on the host (config.json "blender")' }); return true; }
    if (!enabled) { send(503, { error: 'Blender jobs are off: the sandbox was not seen to hold' }); return true; }
    if (!/^application\/json(\s*;|$)/i.test(req.headers['content-type'] || '')) { send(415, { error: 'application/json' }); return true; }
    const ctx = { procs: new Set(), gone: false };
    res.on('close', () => { if (res.writableFinished) return; ctx.gone = true; for (const p of ctx.procs) p.kill('SIGKILL'); });
    let body = '', size = 0;
    req.setEncoding('utf8');
    for await (const chunk of req) {
      size += Buffer.byteLength(chunk);
      if (size > BODY_MAX) { res.setHeader('connection', 'close'); send(413, { error: `a body of at most ${BODY_MAX} bytes` }); res.on('finish', () => req.destroy()); return true; }
      body += chunk;
    }
    let data;
    try { data = JSON.parse(body); } catch { send(400, { error: 'JSON' }); return true; }
    if (res.logStart) res.logStart('', data);      // the server's log (host-server.mjs)
    let plan;
    try { plan = validate(data); } catch (e) { send(e.status || 500, { error: e.status ? e.message : 'bad request' }); return true; }
    const mine = busy.then(() => (ctx.gone ? null : run(plan, ctx)));
    busy = mine.catch(() => {});
    try {
      const r = await mine;
      if (r) { res.logNote = r.code === 0 ? (r.device === 'METAL' ? 'GPU' : 'CPU') : `Blender exited ${r.code}`; send(200, r); }
    } catch (e) { send(e.status || 500, { error: e.status ? e.message : 'Blender failed to start' }); }
    return true;
  }

  /** at start: run the probe; jobs are taken only if it held → { ok, why, denied, metal } */
  async function check() {
    if (!blender) return { ok: false, why: 'no Blender configured (config.json "blender")' };
    const v = await verify();
    enabled = v.ok;
    return v;
  }
  return { handle, check, enabled: () => enabled, device: () => grants.device };
}

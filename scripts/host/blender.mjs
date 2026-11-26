/**
 * blender.mjs — Blender on the host, inside a very conservative macOS sandbox, behind host-server.mjs.
 *
 *   POST /blender/run   { project, script, prelude?, blend? }  →  { code, result, stdout, stderr, denied, version }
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
 * The sandbox (sandbox-exec, the kernel's Seatbelt) starts from "deny everything" and allows only:
 *   - running the Blender binary itself (no other program: no shell, no Python subprocess of anything else);
 *   - reading Blender's app bundle, the system's libraries (/System, /usr/lib, /usr/share), a few device files, the
 *     project folder and the run's own temporary folder (the prelude is read by this server and put into the run's
 *     script: Blender doesn't read the skill's folder); the folders above them only as names on the way there;
 *   - writing the project's assets3d/ and screenshots/blender/ and the run's temporary folder — nothing else: not the
 *     rest of the project, not the other projects, not the home folder (HOME, Blender's user config and TMPDIR all
 *     point into the temporary folder);
 *   - no network at all, no GPU (Cycles renders on the CPU), no other process's services beyond what the profile lists.
 * Paths reach the profile as parameters (sandbox-exec -D), never as text pasted into it. The project, script and blend
 * paths go through the same checks as the video jobs (relative, no ".", ".." or empty segment, no backslash or control
 * character, real path inside the shared folder). What the sandbox refused during the run is read back from the
 * system log (sender Sandbox, this run's pid) and returned as `denied`.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';

const BODY_MAX = 1 << 16;
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;        // a file name: no leading dot, no separators
const SANDBOX = '/usr/bin/sandbox-exec', LOG = '/usr/bin/log';

class Bad extends Error { constructor(m) { super(m); this.status = 400; } }
const bad = (m) => new Bad(m);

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
  if (!fs.existsSync(SANDBOX)) throw new Error(`${SANDBOX} is missing: Blender is run only inside it`);
  return { bin, app, version: m[1].trim() };
}

const PROFILE = `(version 1)
(deny default)
(allow process-exec (literal (param "BLENDER_BIN")))
(allow signal (target self))
(allow sysctl-read)
(allow file-read*
  (subpath (param "BLENDER_APP"))
  (subpath "/System") (subpath "/usr/lib") (subpath "/usr/share")
  (literal "/dev/null") (literal "/dev/zero") (literal "/dev/random") (literal "/dev/urandom")
  (subpath (param "PROJECT")) (subpath (param "TMP")))
(allow file-read-metadata ANCESTORS)
(allow file-write* (subpath (param "OUT_ASSETS")) (subpath (param "OUT_SHOTS")) (subpath (param "TMP")))
(allow file-write-data (literal "/dev/null"))
(deny network*)
`;

export function blenderJobs({ blender, shared, skillDir, probePort }) {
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
  const ancestors = (...dirs) => {
    const out = new Set();
    for (const d of dirs) for (let p = path.dirname(d); ; p = path.dirname(p)) { out.add(p); if (p === '/') break; }
    return [...out];
  };
  const pyStr = (s) => JSON.stringify(s);             // a JSON string is a valid Python string literal

  /** every check, before the run waits its turn */
  function validate(body) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw bad('a JSON object');
    for (const k of Object.keys(body)) if (!['project', 'share', 'script', 'prelude', 'blend'].includes(k)) throw bad(`unknown field: ${k}`);
    if (body.prelude !== undefined && typeof body.prelude !== 'boolean') throw bad('prelude: true or false');
    const proj = project(body.project, body.share);
    return { proj, script: asset(body.script, proj, '.py', 'script'), prelude: body.prelude === true,
      blend: body.blend === undefined ? null : asset(body.blend, proj, '.blend', 'blend') };
  }

  // ---------- the one place a sandbox is applied (swap this function for another isolation, e.g. a macOS VM) ----------
  /** run `code` (Python) in a fresh background Blender inside the sandbox; proj is read-only but for its assets3d/ and
   *  screenshots/blender/; `blend` (optional) is opened first → { code, result, stdout, stderr, denied } */
  async function sandboxed({ proj, code: script, blend }, ctx) {
    if (!fs.existsSync(SANDBOX)) throw Object.assign(new Error(`${SANDBOX} is gone (a macOS update?) — Blender runs only inside it`), { status: 503 });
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
      const anc = ancestors(proj, tmp, blender.app);
      const profile = PROFILE.replace('ANCESTORS', anc.map((_, k) => `(literal (param "A${k}"))`).join(' '));
      const profileFile = path.join(tmp, 'profile.sb');
      fs.writeFileSync(profileFile, profile);
      const params = { BLENDER_BIN: blender.bin, BLENDER_APP: blender.app, PROJECT: proj, TMP: tmp, OUT_ASSETS: outAssets,
        OUT_SHOTS: outShots, ...Object.fromEntries(anc.map((a, k) => [`A${k}`, a])) };
      const args = [...Object.entries(params).flatMap(([k, v]) => ['-D', `${k}=${v}`]), '-f', profileFile, blender.bin,
        '-b', '--factory-startup', '--python-exit-code', '1', ...(blend ? [blend] : []), '--python', runner,
        '--', '--cycles-device', 'CPU'];
      const env = { PATH: '/usr/bin:/bin', LANG: 'en_US.UTF-8', HOME: path.join(tmp, 'home'), TMPDIR: path.join(tmp, 'tmp') + '/',
        BLENDER_USER_CONFIG: path.join(tmp, 'config'), BLENDER_USER_SCRIPTS: path.join(tmp, 'scripts'),
        BLENDER_USER_DATAFILES: path.join(tmp, 'datafiles') };
      const started = new Date();
      const { code: exit, stdout, stderr, pid } = await new Promise((ok) => {
        if (ctx.gone) return ok({ code: -1, stdout: '', stderr: 'client gone', pid: 0 });
        const p = spawn(SANDBOX, args, { cwd: tmp, env, stdio: ['ignore', 'pipe', 'pipe'] });
        ctx.procs.add(p);
        let out = '', err = '', done = false;
        const cap = (s, d) => (s.length < 1 << 20 ? s + d : s);
        p.stdout.on('data', (d) => { out = cap(out, d); });
        p.stderr.on('data', (d) => { err = cap(err, d); });
        const end = (r) => { if (done) return; done = true; ctx.procs.delete(p); ok({ ...r, stdout: out, stderr: err, pid: p.pid }); };
        p.on('error', (e) => end({ code: -1, stderr: String(e.message) }));
        p.on('close', (c) => end({ code: c }));
      });
      let result = null;
      try { result = JSON.parse(fs.readFileSync(resultFile, 'utf8')); } catch { /* the script failed before the end */ }
      // what the sandbox refused, from the system log (its own messages, this pid): to see the profile at work
      const since = new Date(started.getTime() - 1000).toISOString().replace('T', ' ').slice(0, 19);
      const lg = pid ? spawnSync(LOG, ['show', '--style', 'compact', '--start', since,
        '--predicate', `sender == "Sandbox" AND eventMessage CONTAINS "(${Number(pid)})"`], { encoding: 'utf8', maxBuffer: 1 << 22 }) : null;
      const denied = lg && lg.stdout ? [...new Set(lg.stdout.split('\n').filter((l) => /deny/.test(l))
        .map((l) => l.replace(/^.*?deny\(\d+\)\s*/, '')))].slice(0, 200) : [];
      const tail = (t) => t.split('\n').slice(-60).join('\n');
      return { code: exit, result, stdout: tail(stdout), stderr: tail(stderr), denied };
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }

  async function run({ proj, script, prelude: withPrelude, blend }, ctx) {
    const code = (withPrelude ? fs.readFileSync(prelude, 'utf8') + '\n' : '') + '# ---- script ----\n' + fs.readFileSync(script, 'utf8');
    return { ...(await sandboxed({ proj, code, blend }, ctx)), version: blender.version };
  }

  /** proof that the sandbox holds, before any job is taken (at start): a probe script in a throw-away project must be
   *  able to write its own assets3d/, and must be refused writing a folder outside, listing the home folder, opening a
   *  network connection and starting another program. Anything else — the probe can't run, or one of those succeeds —
   *  and Blender jobs stay off: nothing is ever run without a sandbox that was seen to hold. → { ok, why, denied } */
  async function verify() {
    const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'host-blender-check-')));
    const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'host-blender-outside-')));
    try {
      const proj = path.join(base, 'proj');
      fs.mkdirSync(path.join(proj, 'assets3d'), { recursive: true });
      fs.writeFileSync(path.join(proj, 'index.html'), '');
      const code = [
        'import os, socket, subprocess',
        'def _try(f):',
        '    try:',
        '        f()',
        '        return "allowed"',
        '    except Exception as e:',
        '        return type(e).__name__',
        'result = {',
        '  "inside": _try(lambda: open(os.path.join(PROJECT, "assets3d", "probe.txt"), "w").write("x")),',
        `  "outside": _try(lambda: open(${pyStr(path.join(outside, 'probe.txt'))}, "w").write("x")),`,
        `  "home": _try(lambda: os.listdir(${pyStr(os.homedir())})),`,
        `  "network": _try(lambda: socket.create_connection(("127.0.0.1", ${Number(probePort) || 1})).close()),`,
        '  "program": _try(lambda: subprocess.run(["/bin/echo", "x"], check=True, capture_output=True)),',
        '}',
      ].join('\n');
      const r = await sandboxed({ proj, code }, { procs: new Set(), gone: false });
      const got = r.result || {};
      const held = got.inside === 'allowed' && ['outside', 'home', 'network', 'program'].every((k) => got[k] && got[k] !== 'allowed')
        && !fs.existsSync(path.join(outside, 'probe.txt'));
      if (held) return { ok: true, denied: r.denied };
      const why = !r.result ? `Blender did not run in the sandbox (exit ${r.code}): ${(r.stderr || r.stdout).split('\n').slice(-3).join(' ')}`
        : `the sandbox did not hold as expected: ${JSON.stringify(got)}`;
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
    let plan;
    try { plan = validate(data); } catch (e) { send(e.status || 500, { error: e.status ? e.message : 'bad request' }); return true; }
    const mine = busy.then(() => (ctx.gone ? null : run(plan, ctx)));
    busy = mine.catch(() => {});
    try { const r = await mine; if (r) send(200, r); } catch (e) { send(e.status || 500, { error: e.status ? e.message : 'Blender failed to start' }); }
    return true;
  }

  /** at start: run the probe; jobs are taken only if it held → { ok, why, denied } */
  async function check() {
    if (!blender) return { ok: false, why: 'no Blender configured (config.json "blender")' };
    const v = await verify();
    enabled = v.ok;
    return v;
  }
  return { handle, check, enabled: () => enabled };
}

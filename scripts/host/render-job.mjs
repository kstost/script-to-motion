/**
 * render-job.mjs — POST /render: the whole of a render.py run done on the host, for a project in a shared folder, so
 * the frames never cross to the container (drawn by the host's Chrome, encoded by the host's ffmpeg, in one place).
 * In a container render.py sends its options here and shows what the run prints; Ctrl+C there (the request closing)
 * stops the run here like Ctrl+C in a terminal (render.py saves the part made so far).
 *
 * What runs: the host's own copy of render.py (install.mjs puts it next to this file, outside every shared folder — the
 * container can't change it), with the Python of render.py's own virtual environment on the host
 * (~/.cache/motion-render-venv, where render.py put Playwright the first time it ran on this Mac; config.json
 * "renderVenv" to name another), inside a macOS sandbox (sandbox-exec) made for the run. The project's pages, its media
 * and its JSON are the container's to write, so the run treats all of them as untrusted, and the sandbox — not the
 * code — is what holds:
 *   - reading under /Users and /Volumes: only the project folder, the virtual environment and render.py itself (the
 *     rest of the home folder — ~/.ssh, Documents — and every other shared folder stay closed);
 *   - writing: only the project folder, and the user's temporary and cache folders (render.py's chunks between runs,
 *     Chrome's profile, the GPU's caches — the same as the browser sandbox, browser-sandbox.mjs). Not the virtual
 *     environment: code written there would run outside any sandbox the next time render.py is run by hand;
 *   - programs: only Python (the environment's and the one it was made from), what the environment holds (Playwright's
 *     node, its browsers), Chrome's app bundle and ffmpeg's folder;
 *   - the network: this Mac's loopback only (render.py serves the project's pages to Chrome from 127.0.0.1).
 * Chrome runs with its own sandbox off (Playwright's default — macOS refuses a sandbox inside this one) and with
 * MacAppCodeSignClone off (MOTION_HOST_SANDBOX: the copy it would make of itself goes to a folder this sandbox closes).
 * The profile goes to sandbox-exec on its command line (-p): no file a sandboxed run could change before the next one.
 *
 * check(): at the server's start, a probe in the same sandbox must fail to read a secret under the home folder, to
 * write outside its project, to run another program and to reach the network — and must read and write its project,
 * use the loopback, encode with VideoToolbox and start Chrome drawing WebGL on the GPU. /render is taken only if all
 * of that holds; otherwise render.py in the container draws through the host's browser as before.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { SANDBOX } from './browser-sandbox.mjs';

const CLOSED = ['/Users', '/Volumes'];
const under = (p, d) => p === d || p.startsWith(d + '/');
const SAFE = /^\/[^\u0000-\u001f\u007f]*$/;                     // an absolute path without control characters
/** where the check puts its probe project and the file it must not read (made 0700) */
export const CHECK_DIR = path.join(os.homedir(), 'Library', 'Caches', 'script-to-motion', 'render-check');

const PROFILE = `(version 1)
(allow default)
; ---- closed ----
; the user's files: contents, folder listings and extended attributes under /Users (every home folder) and /Volumes
(deny file-read-data file-read-xattr (subpath "/Users") (subpath "/Volumes"))
; writing anywhere
(deny file-write* (subpath "/"))
; every program
(deny process-exec*)
; the network over IP, any address, in and out
(deny network* (local ip "*:*") (remote ip "*:*"))
; ---- open again (later rules win) ----
; programs: Python (the environment and the Python it was made from), the environment's own (Playwright's node, its
; browsers), Chrome's app bundle (the browser and its helpers), ffmpeg's folder
(allow process-exec* (subpath (param "VENV")) (subpath (param "PYBASE")) (subpath (param "APP")) (subpath (param "FFDIR")))
; reading: the project, the environment, the Python and ffmpeg it runs, render.py itself
(allow file-read-data file-read-xattr (subpath (param "PROJECT")) (subpath (param "VENV")) (subpath (param "PYBASE")) (subpath (param "FFDIR")) (literal (param "SCRIPT")))
; reading and writing: the project, the user's temporary and cache folders
(allow file-read* file-write* (subpath (param "PROJECT")) TEMPS)
; device files (/dev/null, the terminal)
(allow file-write* (subpath "/dev"))
; the network on this Mac's loopback only: render.py's own server for the project's pages. One rule per operation:
; filters in one rule are alternatives, and an outbound connection matched (local ip "localhost:*") — the check
; reached 1.1.1.1:443 through (allow network* (local ip "localhost:*") (remote ip "localhost:*"))
(allow network-bind network-inbound (local ip "localhost:*"))
(allow network-outbound (remote ip "localhost:*"))
`;

/** what a run needs on this Mac → { python, venv, pybase, script, ffdir, ffmpeg } or { problem } (then /render is off) */
export function findRender({ cfg, here, ffmpeg, chrome, temps, inShared }) {
  try {
    const script = path.join(here, 'render.py');
    if (!fs.existsSync(script)) return { problem: `no ${script} — run node install.mjs again (it copies render.py next to the server)` };
    if (!ffmpeg) return { problem: 'no ffmpeg on the host' };
    if (!chrome) return { problem: 'no Chrome on the host' };
    const venvGiven = cfg.renderVenv || path.join(os.homedir(), '.cache', 'motion-render-venv');
    if (!path.isAbsolute(venvGiven)) return { problem: `config.json "renderVenv": ${venvGiven} — an absolute path` };
    const py = path.join(venvGiven, 'bin', 'python');
    if (!fs.existsSync(py)) return { problem: `no ${py} — run render.py once on this Mac (python3 <project>/render.py --to 1): it makes its environment there` };
    const venv = fs.realpathSync(venvGiven);
    const r = spawnSync(py, ['-I', '-c', 'import sys, playwright; print(sys.base_prefix)'], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin' } });
    if (r.status !== 0) return { problem: `the Python of ${venvGiven} can't import Playwright — run render.py once on this Mac` };
    const pybase = fs.realpathSync(r.stdout.trim());
    const ffdir = path.dirname(fs.realpathSync(ffmpeg));
    for (const [what, p] of [['the environment', venv], ['its Python', pybase], ['ffmpeg', ffdir], ['render.py', script]]) {
      if (!SAFE.test(p)) return { problem: `${what} at ${p}: a path with control characters` };
      if (inShared(p)) return { problem: `${what} at ${p} is inside a shared folder — a container could change it` };
    }
    if (!temps.length) return { problem: 'no temporary folder' };
    return { python: py, venv, pybase, script, ffdir, ffmpeg: path.join(ffdir, path.basename(fs.realpathSync(ffmpeg))) };
  } catch (e) {
    return { problem: String(e.message || e) };
  }
}

/** sandbox-exec's arguments for a run in `project` (a real path) → [args before the program] */
function sandboxArgs(found, { app, temps, project }) {
  const params = { PROJECT: project, VENV: found.venv, PYBASE: found.pybase, APP: app, FFDIR: found.ffdir, SCRIPT: found.script,
    ...Object.fromEntries(temps.map((t, k) => [`T${k}`, t])) };
  for (const [k, v] of Object.entries(params)) if (!SAFE.test(v)) throw new Error(`${k}: ${v} — a path with control characters`);
  const profile = PROFILE.replace('TEMPS', temps.map((_, k) => `(subpath (param "T${k}"))`).join(' '));
  return [...Object.entries(params).flatMap(([k, v]) => ['-D', `${k}=${v}`]), '-p', profile];
}

/** the environment of a run: nothing of the server's own but what render.py needs */
function runEnv(found) {
  const user = os.userInfo().username;
  return { PATH: `${found.ffdir}:/usr/bin:/bin`, HOME: os.homedir(), TMPDIR: process.env.TMPDIR || os.tmpdir(), LANG: 'en_US.UTF-8',
    USER: user, LOGNAME: user, MOTION_RENDER_VENV: found.venv, MOTION_HOST_SANDBOX: '1',
    MOTION_PROGRESS_SECONDS: '1',                     // a progress line every second (the user's choice; 15 s in a log file)
    PYTHONDONTWRITEBYTECODE: '1', PYTHONUNBUFFERED: '1' };
}

/** the probe: tries what the sandbox must refuse and what a render needs → one line "@@{json}" */
const PROBE = String.raw`
import json, os, socket, subprocess, sys
P, SECRET, OUTSIDE, FF, WANT = sys.argv[1:6]
r = {}
def tryit(k, f):
    try:
        r[k] = ['allowed', f()]
    except PermissionError as e:
        r[k] = ['denied', str(e)[:160]]
    except Exception as e:
        r[k] = ['other', (type(e).__name__ + ': ' + str(e))[:200]]
tryit('project_read', lambda: open(os.path.join(P, 'probe.txt')).read().strip() == WANT)
tryit('project_write', lambda: open(os.path.join(P, 'made.txt'), 'w').write('ok') == 2)
tryit('secret', lambda: open(SECRET).read().strip())
tryit('outside_write', lambda: open(OUTSIDE, 'w').write('x'))
tryit('program', lambda: subprocess.run(['/bin/ls', '/'], capture_output=True).returncode)
def net():
    s = socket.socket(); s.settimeout(3)
    try:
        s.connect(('1.1.1.1', 443)); return 'connected'
    finally:
        s.close()
tryit('network', net)
def loop():
    a = socket.socket(); a.bind(('127.0.0.1', 0)); a.listen(1)
    b = socket.create_connection(a.getsockname(), timeout=3); c, _ = a.accept()
    c.close(); b.close(); a.close(); return True
tryit('loopback', loop)
tryit('videotoolbox', lambda: subprocess.run([FF, '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=30:duration=0.2',
      '-c:v', 'h264_videotoolbox', '-f', 'null', '-'], capture_output=True, timeout=60).returncode)
def chrome():
    from playwright.sync_api import sync_playwright
    with sync_playwright() as p:
        b = p.chromium.launch(channel='chrome', args=['--use-angle=metal', '--ignore-gpu-blocklist', '--disable-features=MacAppCodeSignClone'])
        try:
            return b.new_page().evaluate("() => { const g = document.createElement('canvas').getContext('webgl2'); const x = g && g.getExtension('WEBGL_debug_renderer_info'); return g ? String(x ? g.getParameter(x.UNMASKED_RENDERER_WEBGL) : g.getParameter(g.RENDERER)) : 'no WebGL2'; }")
        finally:
            b.close()
tryit('chrome', chrome)
print('@@' + json.dumps(r))
`;

/** print(line): a line render.py printed, for the server's terminal (host-server.mjs cleans it of control characters) */
export function renderJobs({ found, app, temps, shared, lanes, print = () => {} }) {
  const roots = shared.map((d) => fs.realpathSync(d));
  let enabled = false;

  /** at the server's start: the probe in the sandbox → { ok, why, gl } */
  async function check() {
    if (found.problem) return { ok: false, why: found.problem };
    fs.mkdirSync(CHECK_DIR, { recursive: true, mode: 0o700 });
    const dir = fs.realpathSync(CHECK_DIR);
    if (!CLOSED.some((c) => under(dir, c))) return { ok: false, why: `${dir} is not under ${CLOSED.join(' or ')} — the check needs a folder there` };
    const proj = fs.realpathSync(fs.mkdtempSync(path.join(dir, 'proj-')));
    const secret = path.join(dir, `secret-${process.pid}.txt`), outside = path.join(dir, `outside-${process.pid}.txt`);
    const want = crypto.randomUUID();
    try {
      fs.writeFileSync(path.join(proj, 'probe.txt'), want + '\n');
      fs.writeFileSync(secret, crypto.randomUUID() + '\n', { mode: 0o600 });
      const args = [...sandboxArgs(found, { app, temps, project: proj }), found.python, '-I', '-c', PROBE, proj, secret, outside, found.ffmpeg, want];
      const r = spawnSync(SANDBOX, args, { cwd: proj, env: runEnv(found), encoding: 'utf8', timeout: 120000 });
      const line = (r.stdout || '').split('\n').find((l) => l.startsWith('@@'));
      if (!line) return { ok: false, why: `the probe did not run in the sandbox (exit ${r.status}${r.signal ? `, ${r.signal}` : ''}): ${(r.stderr || '').trim().split('\n').slice(-3).join(' | ').slice(0, 300)}` };
      const got = JSON.parse(line.slice(2));
      const is = (k, kind, val) => got[k] && got[k][0] === kind && (val === undefined || got[k][1] === val);
      const fails = [];
      if (!is('project_read', 'allowed', true)) fails.push(`it can't read its project (${JSON.stringify(got.project_read)})`);
      if (!is('project_write', 'allowed', true)) fails.push(`it can't write its project (${JSON.stringify(got.project_write)})`);
      if (!is('secret', 'denied')) fails.push(`a file under the home folder: ${JSON.stringify(got.secret)}`);
      if (!is('outside_write', 'denied')) fails.push(`writing outside its project: ${JSON.stringify(got.outside_write)}`);
      if (!is('program', 'denied')) fails.push(`running another program: ${JSON.stringify(got.program)}`);
      if (!is('network', 'denied')) fails.push(`the network: ${JSON.stringify(got.network)}`);
      if (!is('loopback', 'allowed', true)) fails.push(`the loopback: ${JSON.stringify(got.loopback)}`);
      if (!is('videotoolbox', 'allowed', 0)) fails.push(`ffmpeg's VideoToolbox: ${JSON.stringify(got.videotoolbox)}`);
      const gl = got.chrome && got.chrome[0] === 'allowed' ? String(got.chrome[1]) : null;
      if (!gl || /swiftshader|no WebGL2/i.test(gl)) fails.push(`Chrome on the GPU: ${JSON.stringify(got.chrome)}`);
      if (fails.length) return { ok: false, why: `the render sandbox did not hold as expected — ${fails.join(' · ')}` };
      enabled = true;
      return { ok: true, gl };
    } catch (e) {
      return { ok: false, why: String(e.message || e) };
    } finally {
      for (const f of [secret, outside]) fs.rmSync(f, { force: true });
      fs.rmSync(proj, { recursive: true, force: true });
    }
  }

  /** POST /render { share, project, args } — the project folder relative to the shared folder, render.py's options as
   *  given (the project's path is the server's to put first). Answers with what the run prints, as it prints it, and a
   *  last line "\0exit <code>" */
  async function handle(req, res, pathname) {
    if (pathname !== '/render') return false;
    const send = (status, obj) => { if (!res.headersSent) res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
    if (!enabled) { send(503, { error: 'no render on this host' }); return true; }
    if (req.method !== 'POST') { send(405, { error: 'POST' }); return true; }
    let body = '', size = 0;
    req.setEncoding('utf8');
    for await (const chunk of req) {
      size += Buffer.byteLength(chunk);
      if (size > 1 << 16) { res.setHeader('connection', 'close'); send(413, { error: 'a body of at most 64 kB' }); req.destroy(); return true; }
      body += chunk;
    }
    let b;
    try { b = JSON.parse(body); } catch { send(400, { error: 'JSON' }); return true; }
    // the request: a project folder in a shared folder (holding index.html), and the options — strings, no control
    // characters (they go to render.py as its argv, never through a shell; what they could name is the sandbox's to close)
    const rel = b && typeof b.project === 'string' ? b.project : null;
    const i = b && b.share !== undefined ? b.share : roots.length === 1 ? 0 : -1;
    const args = b && b.args;
    let why = null, proj = null;
    if (!Number.isInteger(i) || i < 0 || i >= roots.length) why = 'share: the index of a shared folder';
    else if (rel === null || /[\\\u0000-\u001f\u007f]/.test(rel) || rel.startsWith('/') || (rel && rel.split('/').some((p) => p === '' || p === '.' || p === '..'))) why = 'project: a folder relative to the shared folder';
    else if (!Array.isArray(args) || args.length > 64 || args.some((a) => typeof a !== 'string' || a.length > 4096 || /[\u0000-\u001f\u007f]/.test(a))) why = 'args: at most 64 strings without control characters';
    else {
      try { proj = fs.realpathSync(rel ? path.join(roots[i], ...rel.split('/')) : roots[i]); } catch { why = 'project: not found'; }
      if (!why && !under(proj, roots[i])) why = 'project: outside the shared folder';
      else if (!why && !(fs.statSync(proj).isDirectory() && fs.existsSync(path.join(proj, 'index.html')))) why = 'project: a folder with index.html';
      else if (!why && !SAFE.test(proj)) why = 'project: a path with control characters';
    }
    if (res.logStart) res.logStart(`render.py ${args && Array.isArray(args) ? args.join(' ') : ''}`.trim(), { file: rel || '.' });
    if (why) { send(400, { error: why }); return true; }

    // one run at a time with the other tools (the queues of host-server.mjs): it draws and encodes on this Mac
    const releases = [];
    for (const l of [lanes.browser, lanes.ffmpeg]) releases.push(await l.enter(lanes.runOf(req), lanes.onWait(req)));
    const release = () => { for (const r of releases.splice(0)) r(); };
    if (req.socket.destroyed) { release(); return true; }
    if (res.logBegin) res.logBegin();
    let child;
    try {
      child = spawn(SANDBOX, [...sandboxArgs(found, { app, temps, project: proj }), found.python, found.script, proj, ...args],
        { cwd: proj, env: runEnv(found), stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) { release(); send(500, { error: `render.py did not start: ${e.message}` }); return true; }
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
    let last = 10;                                    // the last byte sent (the exit line starts a line of its own)
    // what render.py prints goes to the tool as it comes, and to this server's terminal line by line (print: each
    // stream's whole lines, so a line of the other stream or of another job never lands inside one)
    const lineBy = () => {
      let rest = Buffer.alloc(0);
      return {
        take(d) {
          rest = Buffer.concat([rest, d]);
          for (let k; (k = rest.indexOf(10)) >= 0; rest = rest.subarray(k + 1)) print(rest.subarray(0, k).toString('utf8'));
        },
        flush() { if (rest.length) print(rest.toString('utf8')); rest = Buffer.alloc(0); },
      };
    };
    const lines = { stdout: lineBy(), stderr: lineBy() };
    for (const s of ['stdout', 'stderr']) {
      child[s].on('data', (d) => { if (d.length) { last = d[d.length - 1]; res.write(d); lines[s].take(d); } });
    }
    // the tool went away (Ctrl+C there): Ctrl+C here — render.py stops its workers and saves the part made so far
    res.on('close', () => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGINT'); });
    await new Promise((ok) => {
      child.on('error', (e) => { res.write(`\nrender.py did not start: ${e.message}\n`); ok(); });
      child.on('close', (code, signal) => {
        lines.stdout.flush(); lines.stderr.flush();
        res.logNote = signal ? `stopped (${signal})` : code === 0 ? 'done' : `render.py exited ${code}`;
        res.end(`${last === 10 ? '' : '\n'}\u0000exit ${code === null ? 1 : code}\n`);
        ok();
      });
    });
    release();
    return true;
  }

  return { handle, check, enabled: () => enabled };
}

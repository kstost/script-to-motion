#!/usr/bin/env node
/**
 * host-server.mjs — the host server: it runs on the machine around a container (Docker on a Mac) and does the skill's
 * browser and ffmpeg work for the tools in the container (in a container they never run their own): the GPU draws
 * (the host's Google Chrome with Metal), the host's ffmpeg decodes, encodes and mixes (VideoToolbox).
 *
 *   (on the host, in the skill's scripts/host)  node install.mjs       copies it OUTSIDE every shared folder (and npm ci)
 *   (on the host)                               node "<installed folder>/host-server.mjs"   [--show]
 *   (in the container, once)                    node <skill>/scripts/setup_browser.mjs --remote ws://host.docker.internal:47801/pw
 *   It refuses to start from inside a shared folder, and refuses an ffmpeg, ffprobe or blender binary inside one: the
 *   container can write those folders, so code or binaries there could be changed to run anything on the host.
 *
 * config.json, next to the installed copy (this machine's, not in the repo — config.example.json shows the form):
 *   { "shared": ["/Users/me/shared"], "port": 47801, "ffmpeg": "/opt/homebrew/bin/ffmpeg" (optional),
 *     "blender": "/Applications/Blender.app/Contents/MacOS/Blender" (optional),
 *     "chrome": "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" (optional; this is the default) }
 *   shared: the host folders the container mounts (Docker's file sharing). The container's tools open the video's
 *   page from the host's copy of the files, so they must know where a container folder lives here.
 *
 * One port, seven things on it:
 *   GET /config     { playwright, ws, auth, shared: [{ host, tokenHash }], ffmpeg, media, ffprobe, encoders, blender, … }
 *                   — at start a token file (.host-server-token, a random id) is written into each shared folder; the
 *                   container finds which of its own folders holds a file with the same SHA-256, so the pairing is read
 *                   off the files themselves, wherever the container mounts them. The token files are removed when the
 *                   server stops (only if they still hold its own token).
 *   WebSocket /pw   passed through to the Playwright server inside (on a free loopback port). Every connection gets its
 *                   own browser contexts in the one Chrome: tools running at the same time don't share pages, and one
 *                   tool closing doesn't close the browser. Chrome runs inside a sandbox that closes the home folder
 *                   (but the shared folders), writing (but its temporary folders), other programs and the network —
 *                   browser-sandbox.mjs; checked at every start.
 *   POST /video/…   the host's ffmpeg for a video file's frames (render.py <file> --screenshot): two fixed jobs, every
 *                   value checked, frames streamed back — video.mjs.
 *   POST /ffmpeg/<job>  the host's ffmpeg for everything else the tools do with sound and video (decode, loudness,
 *                   mastering, MP3, probe, footage stills, playback copies, render.py's chunk encoding and joining):
 *                   a fixed set of jobs, every value checked, the result streamed back — media.mjs.
 *   POST /result    a tool's report of the files it made, logged with their full path here (nothing else is done)
 *   POST /render    a whole render.py run on the host for a project in a shared folder (the host's own copy of render.py,
 *                   inside a sandbox: render-job.mjs) — the frames never cross to the container; its output streams back
 *   POST /blender/run  an asset script (assets3d/<name>.py of a project) in a fresh background Blender inside a very
 *                   conservative sandbox: no network, no program but Blender, writes only the project's assets3d/ and
 *                   screenshots/blender/; the GPU (Metal) when blender-measure.mjs measured what it needs on this Mac
 *                   (blender-grants.json) — blender.mjs. config.json "blender" names the binary.
 * Who may ask: a request whose Host names a loopback address (localhost / 127.0.0.1 / [::1] — Playwright's own rule
 * against DNS rebinding: a web page can't make a browser send such a Host for another site, a tool can), with no
 * Origin header (browsers add one; the tools don't), and — for everything but /config — this start's token in
 * X-Host-Token (the token file's content: only what can read a shared folder has it). A web page open on this Mac
 * can neither read the token nor send that header.
 * Start-up order, so that a second copy started by mistake changes nothing: the port is taken first (if it is in use,
 * the server stops before touching anything), then the token files are written (each to a temporary name, then
 * renamed: a reader sees the old file or the new one, never half of one), then Chrome starts inside its sandbox and is
 * checked, then Blender's sandbox is checked. Until all that is done every request gets 503.
 *
 * The terminal it runs in logs each job (▶ when its request is read, … at every percent of a chunk's encoding, then ✓ /
 * ✖ with the reason / ■ when the tool went away, and the time), each browser connection (opened, closed) and each refused request — with the tool that asked
 * (its X-Motion-Tool header: render.py, snapshot.mjs … and the folder it works on). Files show as paths relative to
 * the shared folder; no file's or script's content is logged; values a tool sent are cleaned of control characters.
 *
 * --show opens a visible window, to watch what the tools do (the page keeps drawing when the window is covered).
 * It listens on the host's loopback only; Docker Desktop's host.docker.internal reaches it, other machines don't.
 */
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { findFfmpeg, videoJobs } from './video.mjs';
import { findBlender, blenderJobs, loadGrants, KERNEL_CACHE } from './blender.mjs';
import { mediaJobs } from './media.mjs';
import { findChrome, tempFolders, chromeLauncher, probeFile, checkBrowser, browserDenials } from './browser-sandbox.mjs';
import { findRender, renderJobs } from './render-job.mjs';
import { spawnSync } from 'node:child_process';

const here = path.dirname(fileURLToPath(import.meta.url));
const die = (m) => { console.error('✖ ' + m); process.exit(1); };
const show = process.argv.includes('--show');
export const TOKEN_FILE = '.host-server-token';

// ---------- config.json ----------
const cfgFile = path.join(here, 'config.json');
if (!fs.existsSync(cfgFile)) die(`no ${cfgFile} — copy config.example.json to config.json and list the folders the container mounts`);
let cfg;
try { cfg = JSON.parse(fs.readFileSync(cfgFile, 'utf8')); } catch (e) { die(`${cfgFile}: ${e.message}`); }
const shared = (cfg.shared || []).map((d) => path.resolve(d));
if (!shared.length) die(`${cfgFile}: "shared" lists no folder`);
for (const d of shared) if (!fs.existsSync(d) || !fs.statSync(d).isDirectory()) die(`${cfgFile}: ${d} is not a folder`);
// the server and its config live outside every shared folder (install.mjs puts them there): a container can write a
// shared folder, so code or a config it could change would run here with this user's rights at the next start
const realShared = shared.map((d) => fs.realpathSync(d));
const inShared = (p) => { const r = fs.realpathSync(p); return realShared.some((d) => r === d || r.startsWith(d + path.sep)); };
if (inShared(here)) die(`this copy is inside a shared folder (${here}) — a container could change it. Install the host server outside: node install.mjs (in the skill's scripts/host), then start the installed copy`);
for (const k of ['ffmpeg', 'blender']) if (cfg[k] && fs.existsSync(cfg[k]) && inShared(cfg[k])) die(`config.json "${k}": ${cfg[k]} is inside a shared folder — a container could replace it`);
// Chrome, and the folders its sandbox lets it write (browser-sandbox.mjs)
let chrome, temps;
try { chrome = findChrome(cfg.chrome, inShared); temps = tempFolders(realShared); } catch (e) { die(e.message); }
const port = Number(cfg.port || 47801);
if (!Number.isInteger(port) || port < 1 || port > 65535) die(`${cfgFile}: "port" must be an integer 1–65535`);
const version = createRequire(import.meta.url)('playwright-core/package.json').version;
let ffmpeg;
try { ffmpeg = findFfmpeg(cfg.ffmpeg); } catch (e) { die(e.message); }
const video = videoJobs({ ffmpeg, shared });
const ffprobe = ffmpeg && fs.existsSync(path.join(path.dirname(ffmpeg), 'ffprobe')) ? fs.realpathSync(path.join(path.dirname(ffmpeg), 'ffprobe')) : null;
if (ffprobe && inShared(ffprobe)) die(`${ffprobe} is inside a shared folder`);
const media = mediaJobs({ ffmpeg, ffprobe, shared });
// the encoders the tools may ask for (render.py picks VideoToolbox when the host has it)
const ENCODERS = ['h264_videotoolbox', 'hevc_videotoolbox', 'libx264', 'libx265', 'libmp3lame', 'aac'];
const encoders = ffmpeg ? ENCODERS.filter((e) => new RegExp(`^\\s*V?A?[.A-Z]{5,6}\\s+${e}\\b`, 'm').test(
  spawnSync(ffmpeg, ['-hide_banner', '-encoders'], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin' } }).stdout || '')) : [];
let blender = null, blenderProblem = null;   // a Blender that can't be used turns Blender jobs off — the server still starts
try { blender = findBlender(cfg.blender); } catch (e) { blenderProblem = e.message; }
// what Blender needs on this Mac beyond the base sandbox, measured here by blender-measure.mjs (blender-grants.json)
const grants = blender ? loadGrants(here, blender) : { rules: [], device: 'CPU' };
const blend = blenderJobs({ blender, shared, skillDir: here, probePort: port, grants });
let blenderCheck = { ok: false, why: 'not checked yet' };
// render.py run here, in a sandbox of its own (render-job.mjs): what it needs on this Mac, found now; checked at start
const renderFound = findRender({ cfg, here, ffmpeg, chrome, temps, inShared });
let renderCheck = { ok: false, why: 'not checked yet' };

// ---------- the front: /config, /video/… and the WebSocket, on one port ----------
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);
const hostName = (h) => {
  if (!h) return '';
  h = h.toLowerCase();
  if (h.startsWith('[')) return h.slice(0, h.indexOf(']') + 1);
  return h.split(':')[0];
};
const allowed = (req) => LOOPBACK.has(hostName(req.headers.host));
// ---------- the log: a line as a job starts and as it ends, a browser connecting and going (this terminal) ----------
// Values a tool sent are shown cleaned of control characters (nothing a terminal would act on) and cut short.
let seq = 0;
const clock = () => new Date().toTimeString().slice(0, 8);
const clean = (s, n) => String(s).replace(/[\u0000-\u001f\u007f-\u009f]/g, '?').slice(0, n);
const say = (kind, msg) => console.log(`${clock()}  ${kind.padEnd(7)} ${msg}`);
const mb = (n) => (n < 1e6 ? `${(n / 1e3).toFixed(0)} kB` : `${(n / 1e6).toFixed(1)} MB`);
const took = (ms) => (ms < 60000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.floor(ms / 60000)}:${String(Math.floor(ms / 1000) % 60).padStart(2, '0')}`);
/** the tool that asked, as it describes itself in its X-Motion-Tool header: its name, the project's folder and its
 *  options (render.py, snapshot.mjs, … — scripts/lib/browser.mjs TOOL_HEADER, render.py _describe_run) */
const toolOf = (req) => {
  let t = req.headers['x-motion-tool'];
  if (!t) return '';
  try { t = decodeURIComponent(t); } catch { /* as sent */ }
  return `  [${clean(t, 160)}]`;
};
/** the files a job names: every "file" in its request, wherever it sits */
const filesOf = (o, out = []) => {
  if (o && typeof o === 'object') for (const [k, v] of Object.entries(o)) {
    if (k === 'file' && typeof v === 'string') out.push(v);
    else if (v && typeof v === 'object') filesOf(v, out);
  }
  return out;
};
/** a job's two lines: ▶ when its request has been read (res.logStart, called by video/media/blender.mjs), then ✓ or ✖
 *  with the result and the time when the answer has gone (or ■ when the tool went away first) */
function logJob(req, res, kind, pathname) {
  const id = ++seq, tool = toolOf(req);
  let t0 = Date.now(), what = pathname, why = null;
  res.logBegin = () => { t0 = Date.now(); };          // its turn came (the queues): the time counts from here
  res.logStart = (name, head) => {
    const fl = filesOf(head);
    const proj = head && typeof head.project === 'string' ? `${head.project}/${head.script}` : '';
    what = clean([name, proj, ...fl.slice(0, 3), fl.length > 3 ? `+${fl.length - 3} more` : ''].filter(Boolean).join(' '), 200);
    say(kind, `▶ #${id} ${what}${tool}`);
  };
  // a long job that reports its progress (media.mjs encode-video: ffmpeg's frame count against the chunk's frames):
  // a line at every percent of the way (the user's choice), with the frames a second since its first report and the
  // time left at that pace
  let pct = 0, first = null;
  res.logProgress = (n, total) => {
    const now = Date.now();
    if (!first) first = { n, t: now };
    const k = Math.min(99, Math.floor((100 * n) / total));
    if (k <= pct) return;
    pct = k;
    const fps = now > first.t ? ((n - first.n) * 1000) / (now - first.t) : 0;
    const pace = fps > 0 ? ` · ${fps.toFixed(1)} fps · about ${took(((total - n) / fps) * 1000)} left` : '';
    say(kind, `… #${id} ${what} — ${k}% (${n}/${total} frames) · ${took(now - t0)}${pace}${tool}`);
  };
  const end0 = res.end;
  res.end = function (chunk, ...rest) {              // a refusal's own message, for the log
    if (res.statusCode >= 400 && chunk && chunk.length < 4096) { try { why = JSON.parse(String(chunk)).error; } catch { /* not JSON */ } }
    return end0.call(this, chunk, ...rest);
  };
  res.on('close', () => {
    const ms = took(Date.now() - t0);
    if (!res.writableFinished) say(kind, `■ #${id} ${what} — stopped: the tool went away · ${ms}${tool}`);
    else if (res.statusCode < 400) say(kind, `✓ #${id} ${what} — ok${res.logNote ? ` · ${clean(res.logNote, 80)}` : ''} · ${ms}${tool}`);
    else say(kind, `✖ #${id} ${what} — ${res.statusCode}${why ? ` ${clean(why, 200)}` : ''} · ${ms}${tool}`);
  });
  return id;
}

// ---------- the queues: one run at a time in each, in arrival order ----------
// (the user's choice: the requests of different tool runs that arrive together wait their turn, first come first served,
// instead of running side by side.) A run is one command of a tool. render.py names its run in every request, from all
// its worker processes (X-Motion-Run, a random id), with how many of its chunks it draws at once (X-Motion-Jobs: its
// worker count): the requests of the run going now go together, up to that many — also the user's choice, so that a
// movie made from a container takes about the time it takes on the Mac (`--jobs 5` used to draw its chunks one after
// another here). A request that names no run (the other tools) is a run of its own, alone.
// Two queues, not one: an MP4 chunk streams its frames from its browser session into its encode job as they are
// drawn, so the two must run together — in one queue the encode would wait for its own browser and neither would end.
// Nothing in a tool holds a browser while it waits for a second one of its own beyond its count (render.py's main
// process opens none while its workers draw). Blender runs one at a time in blender.mjs.
function lane() {
  let cur = null;                         // the run going now: { run, max, n } — n: its requests going
  const waiting = [];                     // [{ run, max, go }], in arrival order
  const joins = (w) => cur && cur.run !== null && w.run === cur.run && cur.n < cur.max;
  const go = (w) => { cur.n++; w.go(cur); };
  // after a request ends: when its run has none left going, the first waiting request's run goes next; then every
  // waiting request of the run going now goes, up to its count
  const next = () => {
    if (cur && cur.n === 0) cur = null;
    if (!cur && waiting.length) { cur = { run: waiting[0].run, max: waiting[0].max, n: 0 }; go(waiting.shift()); }
    for (let i = 0; i < waiting.length;) {
      if (joins(waiting[i])) go(waiting.splice(i, 1)[0]);
      else i++;
    }
  };
  return {
    /** wait for this request's turn — { run, max } from runOf(req); onWait(ahead) first, when it has to wait → release() */
    enter({ run, max }, onWait) {
      return new Promise((resolve) => {
        let done = false;
        const w = { run, max, go: (g) => resolve(() => { if (done) return; done = true; g.n--; next(); }) };
        if (!cur) { cur = { run, max, n: 0 }; go(w); return; }
        if (joins(w)) { go(w); return; }
        if (onWait) onWait(cur.n + waiting.length);
        waiting.push(w);
      });
    },
  };
}
const lanes = { browser: lane(), ffmpeg: lane() };
/** the run a request belongs to and how many of its requests may go at once (see the queues above). No run, or one not
 *  written as render.py writes it (16–64 hex digits): a run of its own. The count is a whole number from 1 to 32 — a
 *  bound on a header's value, not a measure of this Mac */
const runOf = (req) => {
  const run = req.headers['x-motion-run'], n = Number(req.headers['x-motion-jobs']);
  if (typeof run !== 'string' || !/^[0-9a-f]{16,64}$/.test(run)) return { run: null, max: 1 };
  return { run, max: Number.isInteger(n) && n >= 1 && n <= 32 ? n : 1 };
};
// POST /render takes both queues (it draws and encodes here): the queues, runOf, and a line for a run that waits
// What render.py prints shows here as it prints it, line by line (the user's choice), cleaned of control characters
// like every value from the container's side: its text can carry the project's names and its pages' messages
const rend = renderJobs({ found: renderFound, app: chrome.app, temps, shared,
  lanes: { ...lanes, runOf, onWait: (req) => (ahead) => say('render', `⋯ waiting its turn (${ahead} ahead)${toolOf(req)}`) },
  print: (line) => console.log(clean(line.replace(/\r$/, ''), 4000)) });

/** POST /result { files: [{ share, file }] } — a tool's report of the files it made (render.py's sheets and movie, …),
 *  logged with their full path here. It only logs: nothing is read but each file's status. Each path is checked like a
 *  job's: relative to a shared folder (no leading /, backslash, control character, empty, "." or ".." segment), its real
 *  path inside that folder, a regular file — or a folder (stills.mjs: one per clip), logged with how many files it holds */
async function results(req, res) {
  const answer = (status, obj) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
  if (req.method !== 'POST') return answer(405, { error: 'POST' });
  if (!/^application\/json(\s*;|$)/i.test(req.headers['content-type'] || '')) return answer(415, { error: 'application/json' });
  let body = '', size = 0;
  req.setEncoding('utf8');
  for await (const chunk of req) {
    size += Buffer.byteLength(chunk);
    if (size > 1 << 16) { res.setHeader('connection', 'close'); answer(413, { error: 'a body of at most 64 kB' }); req.destroy(); return; }
    body += chunk;
  }
  let files;
  try { files = JSON.parse(body).files; } catch { return answer(400, { error: 'JSON' }); }
  if (!Array.isArray(files) || files.length > 1000) return answer(400, { error: 'files: a list of at most 1000' });
  const tool = toolOf(req);
  let n = 0;
  for (const f of files) {
    const rel = f && typeof f.file === 'string' ? f.file : '';
    const i = f && f.share !== undefined ? f.share : realShared.length === 1 ? 0 : -1;
    const parts = rel.split('/');
    let why = null, real = null, st = null;
    if (!Number.isInteger(i) || i < 0 || i >= realShared.length) why = 'share: the index of a shared folder';
    else if (!rel || rel.startsWith('/') || /[\\\u0000-\u001f\u007f]/.test(rel) || parts.some((q) => q === '' || q === '.' || q === '..')) why = 'not a plain path relative to the shared folder';
    else {
      try { real = fs.realpathSync(path.join(realShared[i], ...parts)); st = fs.statSync(real); } catch { why = 'not found'; }
      if (!why && !(real.startsWith(realShared[i] + path.sep))) why = 'outside the shared folder';
      else if (!why && !st.isFile() && !st.isDirectory()) why = 'not a file or a folder';
    }
    if (why) say('result', `✖ ${clean(rel, 200)} — ${why}${tool}`);
    else if (st.isDirectory()) {
      let k = 0;
      try { k = fs.readdirSync(real, { withFileTypes: true }).filter((e) => e.isFile()).length; } catch { /* unreadable: 0 */ }
      say('result', `✓ ${clean(real, 400)}/ (${k} files)${tool}`); n++;
    } else { say('result', `✓ ${clean(real, 400)} (${mb(st.size)})${tool}`); n++; }
  }
  answer(200, { logged: n });
}

let innerPort = null;          // the Playwright server inside, once Chrome is up and its sandbox checked
let ready = false;             // everything checked: requests are taken
let tokens = [];               // [{ host, token, hash }], once written
// ---------- who may ask: this machine's own name, no web page, and this start's token ----------
// The token is the content of the token file this start wrote into each shared folder (a random id): only what can
// read a shared folder can send it — the container's tools. /config gives its SHA-256 only, for the pairing. Every
// other request (the browser, the jobs, the results) carries it in X-Host-Token. A web page open on this Mac can
// neither read it nor send such a header (a browser's WebSocket can't, and a fetch with it needs a CORS approval this
// server never gives); a request with an Origin header — what browsers add — is refused outright.
const sha = (s) => crypto.createHash('sha256').update(String(s)).digest();
const authorized = (req) => {
  const t = req.headers['x-host-token'];
  if (typeof t !== 'string' || !t) return false;
  const h = sha(t);
  return tokens.some((k) => crypto.timingSafeEqual(h, k.hash));
};
const fromPage = (req) => req.headers.origin !== undefined;
const NO_TOKEN = 'no valid X-Host-Token — the tools send the content of the .host-server-token file this start wrote into the shared folder (update the skill in the container, then node <skill>/scripts/setup_browser.mjs --remote …)';
const front = http.createServer(async (req, res) => {
  if (!allowed(req)) { say('refused', `✖ ${clean(req.method, 10)} ${clean(req.url, 120)} — Host "${clean(req.headers.host || '', 80)}" is not this machine's own name`); res.writeHead(403).end(); return; }
  if (fromPage(req)) { say('refused', `✖ ${clean(req.method, 10)} ${clean(req.url, 120)} — from a web page (Origin ${clean(req.headers.origin, 80)})`); res.writeHead(403).end(); return; }
  const { pathname } = new URL(req.url, 'http://localhost');
  if (!(req.method === 'GET' && pathname === '/config')) {
    if (!ready) { res.writeHead(503).end(); return; }
    if (!authorized(req)) {
      say('refused', `✖ ${clean(req.method, 10)} ${clean(pathname, 120)} — no valid token${toolOf(req)}`);
      res.writeHead(401, { 'content-type': 'application/json' }).end(JSON.stringify({ error: NO_TOKEN }));
      return;
    }
  }
  const kind = pathname.startsWith('/ffmpeg/') ? 'ffmpeg' : pathname.startsWith('/video/') ? 'video' : pathname.startsWith('/blender/') ? 'blender'
    : pathname === '/render' ? 'render' : null;
  if (kind) {
    const id = logJob(req, res, kind, pathname);
    if (kind !== 'blender' && kind !== 'render') {   // the host's ffmpeg: one run at a time, in arrival order (the queues)
      // (render-job.mjs takes the browser's queue and ffmpeg's itself, once its request has been checked)
      const release = await lanes.ffmpeg.enter(runOf(req), (ahead) => say(kind, `⋯ #${id} ${pathname} — waiting its turn (${ahead} ahead)${toolOf(req)}`));
      if (req.socket.destroyed) { release(); return; }   // gone while it waited
      res.on('close', release);
      res.logBegin();
    }
  }
  if (pathname === '/result') { try { await results(req, res); } catch { if (!res.headersSent) res.writeHead(500); res.end(); } return; }
  if (req.method === 'GET' && pathname === '/config') {
    if (!ready) { res.writeHead(503).end(); return; }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ playwright: version, ws: '/pw', auth: 'x-host-token',
      shared: tokens.map(({ host, hash }) => ({ host, tokenHash: hash.toString('hex') })), ffmpeg: !!ffmpeg,
      browserSandbox: { checked: true, chromeOwn: ownSandbox },
      blender: blend.enabled() ? blender.version : null, blenderWhy: blend.enabled() ? null : blenderCheck.why,
      blenderDevice: blend.enabled() ? blend.device() : null,
      render: rend.enabled(), renderWhy: rend.enabled() ? null : renderCheck.why,
      media: !!ffmpeg, ffprobe: !!ffprobe, encoders }));
    return;
  }
  try { if (await video(req, res, pathname) || await media(req, res, pathname) || await blend.handle(req, res, pathname) || await rend.handle(req, res, pathname)) return; } catch { if (!res.headersSent) res.writeHead(500); res.end(); return; }
  res.writeHead(404).end();
});
// no time limit on a request: an encode streams its frames up for as long as the chunk takes to draw, and a job runs as
// long as its work does (Node's default would cut a request after 5 minutes). A client that goes away stops its job.
front.requestTimeout = 0;
front.on('upgrade', async (req, socket, head) => {
  const refuse = (status, why) => { if (why) say('refused', `✖ browser connection — ${why}${toolOf(req)}`); socket.end(`HTTP/1.1 ${status}\r\nconnection: close\r\n\r\n`); };
  if (!allowed(req)) return refuse('403 Forbidden', `Host "${clean(req.headers.host || '', 80)}" is not this machine's own name`);
  if (fromPage(req)) return refuse('403 Forbidden', `from a web page (Origin ${clean(req.headers.origin, 80)})`);
  if (new URL(req.url, 'http://localhost').pathname !== '/pw') return refuse('404 Not Found');
  if (!ready || innerPort === null) return refuse('503 Service Unavailable');
  if (!authorized(req)) return refuse('401 Unauthorized', 'no valid token');
  const id = ++seq, tool = toolOf(req);
  // one run at a time, in arrival order — a run's own sessions together, up to its count (the queues above); the tool's
  // connect waits until then
  const release = await lanes.browser.enter(runOf(req), (ahead) => say('browser', `⋯ #${id} waiting its turn (${ahead} ahead)${tool}`));
  if (socket.destroyed) { release(); say('browser', `■ #${id} gone before its turn${tool}`); return; }
  socket.once('close', release);
  const t0 = Date.now();
  // sent: the tool's commands to the browser · received: what the browser sent back (mostly the pictures it drew). (The
  // words stay clear of the browser's own name: a line naming it before a tool's options reads to the look guard as
  // a screenshot command when it is handled in a shell.)
  let sent = 0, got = 0;
  say('browser', `▶ #${id} connected${tool}`);
  socket.once('close', () => say('browser', `■ #${id} closed · ${took(Date.now() - t0)} · sent ${mb(sent)}, received ${mb(got)}${tool}`));
  const up = net.connect(innerPort, '127.0.0.1', () => {
    const lines = [`${req.method} ${req.url} HTTP/${req.httpVersion}`];
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      const k = req.rawHeaders[i];
      if (k.toLowerCase() === 'x-host-token') continue;           // the secret stays here
      lines.push(`${k}: ${k.toLowerCase() === 'host' ? 'localhost:' + innerPort : req.rawHeaders[i + 1]}`);
    }
    up.write(lines.join('\r\n') + '\r\n\r\n');
    if (head && head.length) up.write(head);
    socket.on('data', (d) => { sent += d.length; });
    up.on('data', (d) => { got += d.length; });
    socket.pipe(up).pipe(socket);
  });
  up.on('error', (e) => { say('browser', `✖ #${id} the browser inside did not take the connection (${clean(e.code || e.message, 60)})${tool}`); socket.destroy(); });
  socket.on('error', () => up.destroy());
});

// 1. the port first: a second copy stops here, before Chrome or any file is touched
await new Promise((ok) => {
  front.once('error', (e) => die(e.code === 'EADDRINUSE' ? `port ${port} is in use — is the host server already running?` : `port ${port}: ${e.message}`));
  front.listen(port, '127.0.0.1', ok);
});

// 2. the token files (atomic: a temporary name, then rename), and everything undone when the server stops — the token
//    files (only if they still hold this start's token), the browser, its launcher folder, the check's secret
const writeAtomic = (file, text) => {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text, { mode: 0o644 });
  fs.renameSync(tmp, file);
};
let inner = null, launcher = null, ownSandbox = null, browserGl = '';
const servers = new Set();            // every Chrome started (the check may start two)
const cleanups = new Set();
let closing = false;
const stop = async (code = 0) => {
  if (closing) return;
  closing = true;
  for (const { host, token } of tokens) {
    const f = path.join(host, TOKEN_FILE);
    try { if (fs.readFileSync(f, 'utf8').trim() === token) fs.unlinkSync(f); } catch { /* already gone or another's */ }
  }
  front.close();
  for (const s of servers) await s.close().catch(() => {});
  for (const c of cleanups) { try { c(); } catch { /* gone */ } }
  process.exit(code);
};
process.on('SIGINT', () => stop(0));
process.on('SIGTERM', () => stop(0));
try {
  tokens = shared.map((dir) => {
    const token = crypto.randomUUID();
    writeAtomic(path.join(dir, TOKEN_FILE), token + '\n');
    return { host: dir, token, hash: sha(token) };
  });
} catch (e) {
  console.error(`✖ could not write the token file: ${e.message}`);
  await stop(1);
}

// 3. Chrome inside its sandbox (browser-sandbox.mjs), behind the Playwright server inside — and the proof that the
//    sandbox holds, before any tool can connect. Chrome's own sandbox (against a broken page) is asked for first:
//    Playwright turns it off unless told. If Chrome can't run it inside this sandbox on this Mac (macOS may refuse a
//    sandbox inside a sandbox), or draws only in software with it, Chrome runs with it off — as it did before this
//    sandbox existed — and the line below says so. A file under the home folder read through the browser stops the
//    server in either case.
try {
  launcher = chromeLauncher({ chrome, realShared, temps });
  cleanups.add(launcher.cleanup);
} catch (e) { console.error(`✖ ${e.message}`); await stop(1); }
const ARGS = [
  '--use-angle=metal', '--enable-gpu-rasterization', '--ignore-gpu-blocklist', '--enable-zero-copy',
  // drawing never slows down: not when the window is covered, minimised or in the background
  '--disable-gpu-vsync', '--disable-background-timer-throttling', '--disable-renderer-backgrounding',
  '--disable-backgrounding-occluded-windows', '--autoplay-policy=no-user-gesture-required',
  // newer Chrome copies its own app into the user's code-sign folder (…/X/com.google.Chrome.code_sign_clone) at launch;
  // the sandbox keeps that folder closed, so the copy is turned off instead of opening the folder
  '--disable-features=MacAppCodeSignClone',
];
const soft = (gl) => /swiftshader/i.test(gl || '');
const firstLines = (e) => String(e.message || e).split('\n').map((l) => l.trim()).filter((l) => l && !/^=+$/.test(l)).slice(0, 6).join(' | ');
// two files read first and only reported (when the check fails they say whether the browser reads files at all inside
// the sandbox): a system file outside the home folder, and a file of known text in the launcher's temporary folder
const controlFile = path.join(launcher.dir, 'control.txt'), controlText = crypto.randomUUID();
fs.writeFileSync(controlFile, `${controlText}\n`, { mode: 0o600 });
const controls = [{ label: 'a system file outside the home folder', file: '/etc/hosts' },
  { label: 'a file in the temporary folder', file: controlFile, expect: controlText }];
console.log('checking the browser\'s sandbox …');
const tried = [];
let spare = null;
const started = new Date();
for (const own of [true, false]) {
  const mode = `Chrome's own sandbox ${own ? 'on' : 'off'}`;
  let server;
  try {
    server = await chromium.launchServer({ executablePath: launcher.executablePath, chromiumSandbox: own, headless: !show,
      host: '127.0.0.1', port: 0, wsPath: '/pw', args: ARGS });   // port 0: a free port; only the front talks to it
    servers.add(server);
  } catch (e) { tried.push(`${mode}: Chrome did not start (${firstLines(e)})`); continue; }
  let r;
  const probe = probeFile(launcher.dir);
  cleanups.add(probe.cleanup);
  try { r = await checkBrowser({ chromium, wsEndpoint: server.wsEndpoint(), probe, tokens, controls }); } finally { probe.cleanup(); cleanups.delete(probe.cleanup); }
  if (r.leak) { console.error(`✖ ${r.why} (${mode}) — the browser stays off, and so does this server\n${(r.trace || []).map((t) => `      ${t}`).join('\n')}`); await stop(1); }
  if (r.ok && !soft(r.gl)) { inner = server; ownSandbox = own; browserGl = r.gl; break; }
  if (r.ok && !spare) { spare = { server, own, gl: r.gl }; tried.push(`${mode}: draws in software only (${r.gl})`); continue; }
  tried.push(`${mode}: ${r.ok ? `draws in software only (${r.gl})` : r.why}${r.ok ? '' : (r.trace || []).map((t) => `\n      ${t}`).join('')}`);
  servers.delete(server);
  await server.close().catch(() => {});
}
if (!inner && spare) { inner = spare.server; ownSandbox = spare.own; browserGl = spare.gl; }
for (const s of [...servers]) if (s !== inner) { servers.delete(s); await s.close().catch(() => {}); }
if (!inner) {
  console.error(`✖ the browser did not pass its sandbox check:\n${tried.map((t) => `    ${t}`).join('\n')}`);
  console.error(`  the sandbox opened: reading ${realShared.join(', ')} · writing ${temps.join(', ')} · programs in ${chrome.app}`);
  const denied = await browserDenials(chrome.name, new Date(started.getTime() - 1000), new Date(Date.now() + 1000));
  console.error(denied.length ? `  the sandbox refused (system log):\n${denied.slice(0, 20).map((d) => `    ${d}`).join('\n')}` : '  the system log shows no refusal by the sandbox');
  await stop(1);
}
// Chrome going away (it crashed, or something ended it) closes the Playwright server inside with it, and the front
// would go on taking browser connections and dropping each at once (the tool sees "socket hang up"). So the server
// says when and how Chrome ended, with what the sandbox refused the browser just before, and stops: start it again.
const chosenAt = Date.now();
inner.on('close', async (code, signal) => {
  if (closing) return;
  ready = false;
  say('browser', `✖ Chrome stopped (${signal ? `signal ${signal}` : `exit code ${code}`}) ${took(Date.now() - chosenAt)} after its check — this server stops too; start it again`);
  const denied = await browserDenials(chrome.name, new Date(Math.max(chosenAt, Date.now() - 60000)), new Date(Date.now() + 1000));
  console.error(denied.length ? `  the sandbox refused (system log, up to a minute before):\n${denied.slice(0, 20).map((d) => `    ${d}`).join('\n')}` : '  the system log shows no refusal by the sandbox in that time');
  await stop(1);
});

// 4. Blender: only if a probe run shows the sandbox holding (sandbox-exec is deprecated by Apple — if it is gone or no
//    longer holds, Blender jobs stay off and blender_mcp.mjs in the container stops with the reason; nothing ever runs
//    unsandboxed, and the container never runs Blender itself)
if (blender) {
  console.log('checking the Blender sandbox …');
  blenderCheck = await blend.check();
} else blenderCheck = { ok: false, why: blenderProblem || 'no Blender configured (config.json "blender")' };

// 5. render.py here: only if a probe in its sandbox shows the sandbox holding and the GPU drawing (render-job.mjs);
//    otherwise render.py in a container draws through the browser above, frame by frame
if (!renderFound.problem) console.log('checking the render sandbox …');
renderCheck = await rend.check();

innerPort = Number(new URL(inner.wsEndpoint()).port);
ready = true;

console.log(`host server: ws://127.0.0.1:${port}/pw · playwright-core ${version}${show ? ' · window shown' : ''} · every request needs this start's token`);
for (const d of shared) console.log(`  shared: ${d}`);
console.log(`  browser: ${chrome.app} · sandbox checked and holding (closed: the home folder and other disks but the shared folders, writing but the temporary folders, other programs, the network) · Chrome's own sandbox ${ownSandbox ? 'on' : 'off'} · WebGL ${browserGl}`);
for (const t of tried) console.log(`  browser: ${t}`);
console.log(`  ffmpeg: ${ffmpeg ? `${ffmpeg} · encoders: ${encoders.join(', ') || 'none of the ones the tools use'}${ffprobe ? '' : ' · no ffprobe'}` : 'none — install it: brew install ffmpeg (the tools in a container need it)'}`);
console.log(`  blender: ${blenderCheck.ok ? `${blender.version} · sandbox checked and holding · ${blend.device() === 'METAL' ? `GPU (Metal: ${(blenderCheck.metal || []).join(', ')})` : 'CPU'} · ${grants.rules.length} measured grant(s) (no network, no other program, writes only assets3d/, screenshots/blender/ and the GPU caches: ${KERNEL_CACHE}, Blender's Metal cache — don't open Blender by hand, BLENDER.md)` : `off — ${blenderCheck.why}`}`);
if (!blenderCheck.ok && grants.problem) console.log(`  blender: ${grants.problem}`);
console.log(`  render: ${renderCheck.ok ? `render.py runs here for a container (POST /render) · sandbox checked and holding (reads only the project and render.py's environment ${renderFound.venv}, writes only the project and the temporary folders, no other program, loopback only) · WebGL ${renderCheck.gl}` : `off — ${renderCheck.why}`}`);
if (blenderCheck.denied && blenderCheck.denied.length) console.log(`  the sandbox refused during the check: ${blenderCheck.denied.slice(0, 12).join(' | ')}`);
console.log(`in the container, once: node <skill>/scripts/setup_browser.mjs --remote ws://host.docker.internal:${port}/pw`);

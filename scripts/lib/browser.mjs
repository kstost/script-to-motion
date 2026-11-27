// Headless Chromium for the project tools that need the page (stills, wave, dub, preview_art): the host's GPU browser
// when the remote setup names one (Docker on a Mac), else the same browser
// and libraries setup_browser.mjs recorded for snapshot.mjs, and the page opened in review mode (?stills: footage as
// pre-extracted frames, no wall-clock playback).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));

// A picture of the video is taken by render.py only (`python3 <dir>/render.py <dir> --screenshot …`). This library is for
// the skill's own tools in scripts/; a script of anyone else's that loads it (a probe written into a scratch folder,
// `node -e`) gets a browser that measures but cannot take a picture: screenshot / pdf / screencast refuse with the
// command to use instead.
const real = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
const OWN_TOOL = !!process.argv[1] && real(process.argv[1]).startsWith(real(path.join(here, '..')) + path.sep);
export const NO_PICTURE = 'script-to-motion: a picture of the video is taken only by render.py — python3 <dir>/render.py <dir> ' +
  '--screenshot (--at T,… exact moments, or --from A --to B --gapframe N a stretch — --res 1080p|4k, --crop X,Y,W,H, --via SEC, --art NAME --viewbox …; a clip or an MP4: ' +
  'render.py <video file> --screenshot with --at/--res/--crop), then open the ' +
  'sheet paths it prints. Measure with snapshot.mjs; never take or open a picture any other way (SKILL.md).';
function refusePictures(page) {
  const refuse = () => { throw new Error(NO_PICTURE); };
  for (const proto of [Object.getPrototypeOf(page), Object.getPrototypeOf(page.locator('html'))]) {
    if (proto && !proto.__noPicture) { proto.screenshot = refuse; proto.pdf = refuse; proto.__noPicture = true; }
  }
  page.$('html').then((h) => { const p = h && Object.getPrototypeOf(h); if (p && !p.__noPicture) { p.screenshot = refuse; p.__noPicture = true; } }).catch(() => {});
  const ctx = page.context();
  if (!ctx.__noPicture) {
    const cdp = ctx.newCDPSession.bind(ctx);
    ctx.newCDPSession = async (...a) => {
      const s = await cdp(...a), send = s.send.bind(s);
      s.send = (m, p) => (/^Page\.(captureScreenshot|startScreencast|captureSnapshot|printToPDF)$/.test(m) ? Promise.reject(new Error(NO_PICTURE)) : send(m, p));
      return s;
    };
    ctx.__noPicture = true;
  }
  return page;
}
function guard(browser) {
  if (OWN_TOOL) return browser;
  const np = browser.newPage.bind(browser);
  browser.newPage = async (...a) => refusePictures(await np(...a));
  const nc = browser.newContext.bind(browser);
  browser.newContext = async (...a) => {
    const c = await nc(...a), cnp = c.newPage.bind(c);
    c.newPage = async (...b) => refusePictures(await cnp(...b));
    return c;
  };
  return browser;
}

// ---------- the host's browser (a container: scripts/host/host-server.mjs) ----------
// In a container the browser (and ffmpeg) run on the host, never here: the host server there draws on its GPU, and
// setup_browser.mjs --remote records it in remote-browser.json ({ ws, paths: [[here, there], …] }). Outside a container
// the browser here draws.
export const REMOTE_CONFIG = path.join(os.homedir(), '.cache', 'motion-video-deps', 'remote-browser.json');
/** running inside a container: Docker's /.dockerenv or Podman's /run/.containerenv (their documented markers) */
export function inContainer() {
  return fs.existsSync('/.dockerenv') || fs.existsSync('/run/.containerenv');
}
export const HOST_START = 'start it on the host: node install.mjs in the skill\'s scripts/host (installs or updates it outside the shared ' +
  'folders), then node "<the installed folder>/host-server.mjs"; then here: node <skill>/scripts/setup_browser.mjs --remote ' +
  'ws://host.docker.internal:47801/pw';
/** the remote setup — in a container only (null outside one, or when it is not set up) */
export function remoteConfig() {
  if (!inContainer()) return null;
  try {
    const c = JSON.parse(fs.readFileSync(REMOTE_CONFIG, 'utf8'));
    return c && c.ws ? c : null;
  } catch { return null; }
}
/** the host's path of a file here (paths: [[here, there]]), or null when no mapped folder holds it */
export function hostPath(file, cfg) {
  for (const [a, b] of (cfg && cfg.paths) || []) {
    if (file === a || file.startsWith(a.replace(/\/$/, '') + '/')) return b.replace(/\/$/, '') + file.slice(a.replace(/\/$/, '').length);
  }
  return null;
}
/** the path here of a file the host's browser named (the other way round); a path no mapped folder holds stays as it is */
export function localPath(file, cfg) {
  for (const [a, b] of (cfg && cfg.paths) || []) {
    const t = b.replace(/\/$/, '');
    if (file === t || file.startsWith(t + '/')) return a.replace(/\/$/, '') + file.slice(t.length);
  }
  return file;
}
/** in a container, the host's GPU browser for a page file here: { browser, url, cfg }. Never the browser here: when the
 *  host can't draw it (not set up, the file in no folder the host shares, the server not answering) this stops and
 *  says what to do. null outside a container (the browser here draws) */
export async function hostBrowser(file, chromium) {
  if (!inContainer()) return null;
  const stop = (m) => { console.error(`✖ ${m} — in a container the browser runs only on the host. ${HOST_START}`); process.exit(5); };
  const cfg = remoteConfig();
  if (!cfg) stop(`no host server is set up (${REMOTE_CONFIG})`);
  const there = file ? hostPath(file, cfg) : null;
  if (!there) stop(`${file || 'the page'} is in no folder the host shares — the host's browser can't open it`);
  try {
    return { browser: await connectHost(cfg, chromium), url: pathToFileURL(there).href, cfg };
  } catch (err) {
    stop(`the host's browser (${cfg.ws}) did not answer (${String(err.message || err).split('\n')[0].slice(0, 160)})`);
  }
}
/** the file the host server writes into each shared folder at every start: a random id, its token for that start */
export const HOST_TOKEN_FILE = '.host-server-token';
/** the host server's token for this start, read from the token file in a shared folder here (the remote setup's
 *  [here, there] pairs) — or null when none of them holds one (the server is not running, or this machine mounts
 *  none of its folders). Read anew for every request: a restarted server has a new one */
export function hostToken(cfg) {
  for (const [here] of (cfg && cfg.paths) || []) {
    try {
      const t = fs.readFileSync(path.join(here, HOST_TOKEN_FILE), 'utf8').trim();
      if (/^[0-9a-f-]{36}$/i.test(t)) return t;
    } catch { /* not this folder */ }
  }
  return null;
}
/** this run, for the host server's queues (host-server.mjs): a random id for this process, carried by every request
 *  of the tool, and how many of its requests it makes at once — the host lets one run's requests go together, up to
 *  that many, while other runs wait their turn. 1 unless the tool says more: pool() says its size */
const RUN_ID = crypto.randomBytes(12).toString('hex');
let RUN_JOBS = 1;
export function runJobs(n) { if (Number.isInteger(n) && n > RUN_JOBS) RUN_JOBS = n; }
/** the headers of every request to the host server: its Host check takes only a loopback name (`localhost` always
 *  passes, whatever address this machine reaches the host by), the tool's name for its log, this run, and the token */
export function hostHeaders(cfg) {
  const t = hostToken(cfg);
  return { host: 'localhost', ...TOOL_HEADER, 'x-motion-run': RUN_ID, 'x-motion-jobs': String(RUN_JOBS), ...(t ? { 'x-host-token': t } : {}) };
}
/** connect to the host's browser server (host-server.mjs /pw) */
export async function connectHost(cfg, chromium) {
  if (!hostToken(cfg)) throw new Error(`no ${HOST_TOKEN_FILE} in ${((cfg && cfg.paths) || []).map((p) => p[0]).join(', ') || 'any shared folder'} — the host server is not running (or this machine mounts none of its folders)`);
  return chromium.connect(cfg.ws, { headers: hostHeaders(cfg) });
}
/** the header the host server's log names a run by: the tool and its arguments as given — a path cut to its last part
 *  (the project's folder name), a long value shortened — percent-encoded, as a header carries ASCII only */
export const TOOL_HEADER = (() => {
  const words = [path.basename(process.argv[1] || 'node')];
  for (let a of process.argv.slice(2)) {
    if ((a.includes(path.sep) || a === '.' || a === '..') && fs.existsSync(a)) a = path.basename(path.resolve(a));
    words.push(a.length <= 40 ? a : a.slice(0, 39) + '…');
  }
  return { 'x-motion-tool': encodeURIComponent(words.join(' ')) };
})();
/** a Mac's GPU drawing (Metal) and drawing that never slows down — the flags of the host server's browser and render.py */
const GPU_MAC = ['--use-angle=metal', '--enable-gpu-rasterization', '--ignore-gpu-blocklist', '--enable-zero-copy'];
const COMMON_ARGS = ['--disable-gpu-vsync', '--disable-background-timer-throttling', '--disable-renderer-backgrounding',
  '--disable-backgrounding-occluded-windows', '--autoplay-policy=no-user-gesture-required', '--allow-file-access-from-files'];
export const GL_PROBE = () => {
  const g = document.createElement('canvas').getContext('webgl2');
  if (!g) return 'no WebGL2';
  const x = g.getExtension('WEBGL_debug_renderer_info');
  return String(x ? g.getParameter(x.UNMASKED_RENDERER_WEBGL) : g.getParameter(g.RENDERER));
};

/** on a Mac: Google Chrome drawing on the GPU (Metal), with the flags the host server's browser and render.py use — or
 *  null (not a Mac, no Google Chrome, or it draws WebGL on the CPU), and the tool takes the browser setup_browser.mjs
 *  saved, launched without them: that one draws WebGL on the CPU (snapshot.mjs took 35 s at 431% CPU for ten moments
 *  of a 3D-heavy video run on the Mac, 2.8 s from a container through the host server's GPU Chrome) */
export async function macGpuBrowser(chromium) {
  if (process.platform !== 'darwin') return null;
  let b = null;
  try {
    b = await chromium.launch({ channel: 'chrome', args: [...GPU_MAC, ...COMMON_ARGS] });
    const p = await b.newPage();
    const gl = await p.evaluate(GL_PROBE).catch(() => '');
    await p.close();
    if (gl && !/swiftshader|no WebGL2/i.test(gl)) return b;
  } catch { /* no Google Chrome here */ }
  if (b) await b.close().catch(() => {});
  return null;
}

/** a browser for the page `file` (a project's index.html, or any page in a shared folder): in a container the host's
 *  GPU browser (browser.__host = { url, cfg }; it stops when the host can't), outside one the browser here */
export async function launch(file = null) {
  let chromium;
  try {
    ({ chromium } = await import('playwright-core'));
  } catch {
    console.error(`playwright-core is not installed. Run once:\n  node ${path.join(here, '..', 'setup_browser.mjs')}`);
    process.exit(3);
  }
  if (inContainer()) {
    const h = await hostBrowser(file && path.resolve(file), chromium);
    h.browser.__host = { url: h.url, cfg: h.cfg };
    return guard(h.browser);
  }
  const gpu = await macGpuBrowser(chromium);
  if (gpu) return guard(gpu);
  let cfg = null;
  try {
    const c = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.cache', 'motion-video-deps', 'browser.json'), 'utf8'));
    if (c.executablePath && fs.existsSync(c.executablePath)) cfg = c;
  } catch { /* none yet */ }
  const env = { ...process.env };
  const libs = cfg ? cfg.libDirs || [] : [];
  if (libs.length) env.LD_LIBRARY_PATH = [...libs, env.LD_LIBRARY_PATH].filter(Boolean).join(':');
  try {
    return guard(await chromium.launch({ env, ...(cfg ? { executablePath: cfg.executablePath } : {}),
      args: ['--allow-file-access-from-files', '--autoplay-policy=no-user-gesture-required'] }));
  } catch (err) {
    console.error('✖ no working browser yet. Run once (it diagnoses and fixes the environment):\n  node ' + path.join(here, '..', 'setup_browser.mjs'));
    console.error('  ' + String(err.message || err).split('\n')[0]);
    process.exit(4);
  }
}

/** the project's index.html in review mode; resolves when the player is ready (or throws its error) */
export async function openPage(browser, dir, { query = 'stills', errors = null } = {}) {
  const html = fs.readFileSync(path.join(dir, 'index.html'), 'utf8');
  const W = Number((html.match(/data-width="(\d+)"/) || [])[1] || 1920);
  const H = Number((html.match(/data-height="(\d+)"/) || [])[1] || 1080);
  const page = await browser.newPage({ viewport: { width: W, height: H } });
  page.on('pageerror', (e) => { if (errors) errors.push('pageerror: ' + e.message); });
  page.on('console', (m) => {
    if (!['error', 'warning'].includes(m.type())) return;
    const t = m.text();
    if (/^Failed to load resource: net::/.test(t)) return;   // reported with its file by 'requestfailed' below
    if (errors) errors.push(`${m.type()}: ${t}`);
  });
  // files the page asked for and didn't get (a missing js/art/*.js, an <img>, a stylesheet). Not counted: a download the
  // page stopped itself (ERR_ABORTED — the narration), and the footage playback copies (js/media-src.js clips' `file`),
  // which js/media.js deliberately leaves unloaded in review mode. Missing footage stills mean stills.mjs hasn't cut them.
  const playback = new Set();
  try {
    const box = { window: {} };
    vm.runInNewContext(fs.readFileSync(path.join(dir, 'js', 'media-src.js'), 'utf8'), box);
    for (const c of Object.values(((box.window.MEDIA_SRC || {}).clips) || {})) if (c && c.file) playback.add(path.resolve(dir, c.file));
  } catch { /* no footage */ }
  const stillsTold = new Set();
  // the video plays offline from its own files: every request the page really sends to the network (a CDN script, a
  // hosted font's CSS, a remote image or model — however its address was built) is reported. What counts is what the
  // browser asked for, not what the code looks like.
  const remote = new Set();
  page.on('request', (r) => {
    const u = r.url();
    if (!errors || /^(file|data|blob|about):/i.test(u)) return;
    remote.add(u);
    errors.push(`network request: ${u.slice(0, 160)} — the video plays offline from file:// and shows only what is in the project: install fonts with add_font.mjs, draw visuals in code, put user-provided files in assets/user/`);
  });
  page.on('requestfailed', (r) => {
    const why = (r.failure() || {}).errorText || '';
    if (!errors || /ERR_ABORTED/.test(why) || remote.has(r.url())) return;
    let file = null;
    try { file = r.url().startsWith('file:') ? fileURLToPath(r.url().split(/[?#]/)[0]) : null; } catch { /* not a file */ }
    if (file && browser.__host) file = localPath(file, browser.__host.cfg);   // the host's browser names its own paths
    if (file && playback.has(file)) return;
    const rel = file ? path.relative(dir, file).split(path.sep).join('/') : r.url().slice(0, 160);
    const still = rel.match(/^(media\/[^/]+)\/([^/]+)\/\d{5}\.jpg$/);
    if (still) {   // one line per placement, not one per frame
      if (!stillsTold.has(still[2])) { stillsTold.add(still[2]); errors.push(`missing footage stills ${still[1]}/${still[2]}/ — run stills.mjs ${dir} (review tools show the clip empty until then)`); }
      return;
    }
    errors.push(file ? `missing file: ${rel} (${why})` : `failed to load ${rel} (${why}) — the video must play offline from its own files`);
  });
  const url = browser.__host ? pathToFileURL(hostPath(path.join(path.resolve(dir), 'index.html'), browser.__host.cfg)).href
    : pathToFileURL(path.join(dir, 'index.html')).href;
  await page.goto(url + (query ? '?' + query : ''));
  await page.waitForFunction(() => document.body.classList.contains('vp-ready') || document.querySelector('.vp-error'), null, { timeout: 120000 });
  const err = await page.evaluate(() => (document.querySelector('.vp-error') || {}).textContent || '');
  if (err) throw new Error('page error: ' + err);
  return page;
}

/** run a command; rejects with the tail of stderr */
export function run(cmd, args) {
  return new Promise((ok, bad) => {
    const p = spawn(cmd, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    p.stderr.on('data', (d) => { err += d; });
    p.on('close', (c) => (c ? bad(new Error(`${cmd} exited ${c}: ${err.slice(-500)}`)) : ok()));
  });
}

export async function pool(items, n, fn) {
  runJobs(Math.min(n, items.length));                // (the host server lets this many of this run's requests go at once)
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => { while (next < items.length) await fn(items[next++]); }));
}

/** --key value / --flag arguments; positional ones in _ */
export function parseArgs(argv = process.argv.slice(2)) {
  const o = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith('--')) o[argv[i].slice(2)] = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true;
    else o._.push(argv[i]);
  }
  return o;
}

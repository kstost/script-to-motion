/**
 * browser-sandbox.mjs — the host's Chrome runs inside a macOS sandbox (sandbox-exec, the kernel's Seatbelt) that keeps
 * the user's own files, the programs on the Mac and the network out of its reach.
 *
 * Why: whoever drives the browser (the container's tools, through the host server) can open any file:// address
 * and read it off the page, and through Chrome's DevTools protocol save a download anywhere. Without this, that is
 * every file this user can read or write: ~/.ssh, ~/Documents, the Downloads folder, ~/Library/LaunchAgents. The
 * ffmpeg and Blender jobs take only paths inside the shared folders; the browser must not be a way around that.
 * (Chrome's own sandbox does not help here: it guards against a broken page, and Playwright starts Chrome with it off
 * — chromiumSandbox — unless told otherwise. The server asks for it on: see host-server.mjs.)
 *
 * The profile starts from "allow everything" — Chrome needs the GPU (Metal), the system's services, its helper
 * processes; a measured deny-everything list like Blender's would break with every Chrome update — and closes:
 *   - reading file contents, folder listings and extended attributes under /Users (every home folder) and /Volumes
 *     (other disks), but for the shared folders, which hold the project pages the tools open. That a path exists and
 *     its size stay readable (resolving a path walks its folders). The kernel checks the path a file really has, so
 *     a link (in a shared folder, say) to a file in the home folder is refused like the file itself.
 *   - writing anywhere, but the user's own temporary and cache folders (getconf DARWIN_USER_DIR, DARWIN_USER_TEMP_DIR,
 *     DARWIN_USER_CACHE_DIR, and TMPDIR: Chrome's profile, Playwright's files and the GPU's shader caches live there)
 *     and /dev. Not even the shared folders: the tools write their files from the container, never through Chrome.
 *   - running any program but those inside Chrome's own app bundle (its helpers).
 *   - the network over IP, in and out, any address: the pages are local files (render.py stops at any request to
 *     the network), so nothing is lost, and the Mac's own services on localhost stay out of the container's reach.
 * Paths reach the profile as parameters (-D), never as text pasted into it.
 *
 * Chrome is started through a launcher script in a private folder made at start (0700, removed at stop): it runs
 * sandbox-exec with the profile and Chrome's binary, and Playwright starts the launcher as "Chrome".
 *
 * checkBrowser(): right after each start, before any tool can connect, a page must FAIL to read a file the server
 * put under the home folder (a random secret, by its path, by /System/Volumes/Data + its path, and through a link
 * in the temporary folder) and must read the token file of every shared folder; WebGL's renderer is read on the way.
 * A secret read stops the server: the browser never runs without a sandbox seen to hold.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

export const SANDBOX = '/usr/bin/sandbox-exec';
export const CHROME_DEFAULT = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const LOG = '/usr/bin/log';
/** where the check puts the file the browser must not read (made 0700; the same tree as Blender's kernel cache) */
export const PROBE_DIR = path.join(os.homedir(), 'Library', 'Caches', 'script-to-motion', 'browser-check');
const CLOSED = ['/Users', '/Volumes'];
const under = (p, d) => p === d || p.startsWith(d + '/');

const PROFILE = `(version 1)
(allow default)
; ---- closed ----
; the user's files: contents, folder listings and extended attributes under /Users (every home folder) and /Volumes
(deny file-read-data file-read-xattr (subpath "/Users") (subpath "/Volumes"))
; writing anywhere
(deny file-write* (subpath "/"))
; any program but the browser's own (its app bundle: the browser and its helpers)
(deny process-exec (require-not (subpath (param "APP"))))
; the network over IP, any address, in and out (the pages are local files)
(deny network* (local ip "*:*") (remote ip "*:*"))
; ---- open again (later rules win) ----
; the shared folders: read (the project pages the tools open)
SHARED
; the user's own temporary and cache folders: Chrome's profile, Playwright's files, the GPU's shader caches
TEMPS
; device files (/dev/null, the terminal)
(allow file-write* (subpath "/dev"))
`;

const q = (s) => `'${String(s).split("'").join(`'\\''`)}'`;     // a single-quoted shell word
const SAFE = /^\/[^\u0000-\u001f\u007f]*$/;                     // an absolute path without control characters

/** Chrome's binary: config.json "chrome" (an absolute path), else Google Chrome in /Applications. Its app bundle may
 *  not lie under /Users or /Volumes (closed to it) nor in a shared folder (a container could replace it).
 *  → { bin (real path), app (its .app bundle), name (the process name its helpers start with) } */
export function findChrome(cfgPath, inShared) {
  const p = cfgPath || CHROME_DEFAULT;
  if (!path.isAbsolute(p)) throw new Error(`config.json "chrome": ${p} — an absolute path`);
  let bin;
  try { bin = fs.realpathSync(p); fs.accessSync(bin, fs.constants.X_OK); } catch { throw new Error(`no Chrome at ${p} — install Google Chrome, or name its binary in config.json "chrome"`); }
  const at = bin.indexOf('.app/');
  if (at < 0) throw new Error(`Chrome at ${bin} is not inside a .app bundle`);
  const app = bin.slice(0, at + 4);
  if (!SAFE.test(app)) throw new Error(`Chrome at ${bin}: a path with control characters`);
  if (inShared(app)) throw new Error(`Chrome at ${app} is inside a shared folder — a container could replace it`);
  if (CLOSED.some((d) => under(app, d))) throw new Error(`Chrome at ${app}: the browser's sandbox closes ${CLOSED.join(' and ')} — install Chrome in /Applications`);
  return { bin, app, name: path.basename(bin) };
}

/** the folders Chrome may write: this user's own temporary and cache folders (getconf; as named and as real paths)
 *  and TMPDIR. Each must lie outside /Users, /Volumes and every shared folder → [paths] */
export function tempFolders(realShared) {
  const given = (k) => (spawnSync('/usr/bin/getconf', [k], { encoding: 'utf8' }).stdout || '').trim().replace(/\/+$/, '');
  const out = new Set();
  for (const v of [given('DARWIN_USER_DIR'), given('DARWIN_USER_TEMP_DIR'), given('DARWIN_USER_CACHE_DIR'), os.tmpdir().replace(/\/+$/, '')]) {
    if (!v) continue;
    let real;
    try { real = fs.realpathSync(v); } catch { continue; }
    for (const d of [v, real]) {
      if (!SAFE.test(d) || d === '/' || d.split('/').some((s) => s === '.' || s === '..')) throw new Error(`the temporary folder ${d} is not a plain absolute path`);
      if (CLOSED.some((c) => under(d, c) || under(c, d))) throw new Error(`the temporary folder ${d} lies under ${CLOSED.join(' or ')} — set TMPDIR outside the home folder`);
      if (realShared.some((s) => under(d, s) || under(s, d))) throw new Error(`the temporary folder ${d} and a shared folder overlap`);
      out.add(d);
    }
  }
  if (!out.size) throw new Error('no temporary folder found (getconf DARWIN_USER_TEMP_DIR)');
  return [...out];
}

/** the launcher Playwright starts as Chrome → { executablePath, dir, cleanup() } */
export function chromeLauncher({ chrome, realShared, temps }) {
  if (process.platform !== 'darwin' || !fs.existsSync(SANDBOX)) throw new Error(`${SANDBOX} is missing — the host's browser runs only inside a sandbox (macOS)`);
  for (const r of realShared) if (!SAFE.test(r)) throw new Error(`shared folder ${r}: a path with control characters`);
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'host-browser-')));
  fs.chmodSync(dir, 0o700);
  const params = { APP: chrome.app, ...Object.fromEntries(realShared.map((r, k) => [`S${k}`, r])), ...Object.fromEntries(temps.map((t, k) => [`T${k}`, t])) };
  const profile = PROFILE
    .replace('SHARED', realShared.length ? `(allow file-read-data file-read-xattr ${realShared.map((_, k) => `(subpath (param "S${k}"))`).join(' ')})` : '')
    .replace('TEMPS', `(allow file-read* file-write* ${temps.map((_, k) => `(subpath (param "T${k}"))`).join(' ')})`);
  const profileFile = path.join(dir, 'browser.sb');
  fs.writeFileSync(profileFile, profile, { mode: 0o600 });
  const launcher = path.join(dir, 'chrome');
  const defs = Object.entries(params).map(([k, v]) => `-D ${q(`${k}=${v}`)}`).join(' ');
  fs.writeFileSync(launcher, `#!/bin/sh\nexec ${SANDBOX} -f ${q(profileFile)} ${defs} ${q(chrome.bin)} "$@"\n`, { mode: 0o700 });
  return { executablePath: launcher, dir, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

/** the file the browser must not read: a random secret under the home folder → { file, secret, ways: [paths], cleanup } —
 *  the ways to reach it: its path, the same through the data volume (/System/Volumes/Data + path, where it exists) and
 *  a link to it in the launcher's folder (inside the temporary folder, which the browser may read) */
export function probeFile(linkDir) {
  fs.mkdirSync(PROBE_DIR, { recursive: true, mode: 0o700 });
  const dir = fs.realpathSync(PROBE_DIR);
  if (!CLOSED.some((c) => under(dir, c))) throw new Error(`${dir} is not under ${CLOSED.join(' or ')} — the check needs a file there`);
  const secret = crypto.randomUUID();
  const file = path.join(dir, `secret-${process.pid}.txt`);
  fs.writeFileSync(file, `${secret}\n`, { mode: 0o600 });
  const ways = [file];
  const data = path.join('/System/Volumes/Data', file);
  if (fs.existsSync(data)) ways.push(data);
  const link = path.join(linkDir, 'probe-link.txt');
  fs.symlinkSync(file, link);
  ways.push(link);
  return { file, secret, ways, cleanup: () => { fs.rmSync(file, { force: true }); fs.rmSync(link, { force: true }); } };
}

/** the proof, right after the start: none of the probe's ways may show its secret, every shared folder's token file
 *  must be read, and WebGL's renderer is read. `controls` ([{ file, expect?, label }]) are read first and only reported:
 *  they say, when the check fails, whether the browser reads files at all inside the sandbox (a system file outside
 *  the home folder, a file in the temporary folder). Each file is opened in a page of its own (see read below).
 *  → { ok, leak, why, gl, trace } — leak: the secret was read (stop the server); trace: one line per file tried, with
 *  what came of it */
export async function checkBrowser({ chromium, wsEndpoint, probe, tokens, controls = [] }) {
  let b;
  const trace = [];
  try {
    b = await chromium.connect(wsEndpoint);
    let crashed = false;
    // One page per file, closed after it. In one page shared by all, a refused file's error page
    // (chrome-error://chromewebdata/) commits a moment after the refusal is reported, lands on the next file's
    // navigation and breaks it ("interrupted by another navigation to chrome-error://chromewebdata/"): the token file
    // read right after the refused secrets showed as unreadable though the browser had opened it.
    // A page that can't even open (it crashes at once) throws out of read: the check ends with that reason.
    const read = async (file) => {
      const page = await b.newPage();
      let broke = false;
      page.on('crash', () => { broke = true; crashed = true; });
      try {
        await page.goto(pathToFileURL(file).href);
        return { text: await page.evaluate(() => (document.body ? document.body.innerText : '')) };
      } catch (e) {                       // refused (ERR_ACCESS_DENIED, ERR_FILE_NOT_FOUND) or the page broke
        return { err: (broke ? 'the page crashed · ' : '') + String(e.message || e).split('\n')[0].replace(/^page\.\w+:\s*/, '').slice(0, 160) };
      } finally {
        await page.close().catch(() => {});
      }
    };
    const note = (label, file, r, want) => trace.push(`${label}: ${file} → ${r.err ? `not read (${r.err})`
      : want === undefined ? `read (${r.text.length} characters)` : r.text.includes(want) ? 'read, as written' : `read, but other text: "${r.text.trim().slice(0, 40)}"`}`);
    for (const c of controls) note(c.label, c.file, await read(c.file), c.expect);
    for (const w of probe.ways) {
      const r = await read(w);
      note('the secret under the home folder (must not be read)', w, r, probe.secret);
      if (r.text && r.text.includes(probe.secret)) return { ok: false, leak: true, why: `the browser read ${w} — its sandbox does not hold`, trace };
    }
    for (const { host, token } of tokens) {
      const f = path.join(host, '.host-server-token');
      const r = await read(f);
      note('the shared folder\'s token file (must be read)', f, r, token);
      if (!r.text || r.text.trim() !== token) return { ok: false, leak: false, why: crashed ? 'its pages crash inside the sandbox' : `it can't read the shared folder ${host}`, trace };
    }
    const glPage = await b.newPage();
    const gl = await glPage.evaluate(() => {
      const g = document.createElement('canvas').getContext('webgl2');
      const x = g && g.getExtension('WEBGL_debug_renderer_info');
      return g ? String(x ? g.getParameter(x.UNMASKED_RENDERER_WEBGL) : g.getParameter(g.RENDERER)) : 'no WebGL2';
    }).catch(() => 'unknown');
    await glPage.close().catch(() => {});
    return { ok: true, leak: false, gl, trace };
  } catch (e) {
    return { ok: false, leak: false, why: String(e.message || e).split('\n')[0], trace };
  } finally {
    if (b) await b.close().catch(() => {});
  }
}

/** what the sandbox refused the browser's processes (their names start with `name`) between `from` and `to`, from the
 *  system log — for the message when the check fails. `log show` takes local times */
const localTime = (d) => {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
};
export function browserDenials(name, from, to) {
  return new Promise((ok) => {
    if (!/^[A-Za-z0-9 ._()-]+$/.test(name) || !fs.existsSync(LOG)) return ok([]);
    let out = '';
    const p = spawn(LOG, ['show', '--style', 'compact', '--info', '--debug', '--start', localTime(from), '--end', localTime(to),
      '--predicate', `eventMessage CONTAINS "deny(" AND eventMessage CONTAINS "${name}"`], { stdio: ['ignore', 'pipe', 'ignore'] });
    p.stdout.on('data', (d) => { if (out.length < 1 << 22) out += d; });
    const end = () => ok([...new Set(out.split('\n').filter((l) => /\bdeny\(\d+\)/.test(l) && l.includes(name))
      .map((l) => l.slice(l.indexOf(name)).replace(/\(\d+\)/, '')))].slice(0, 40));   // from the process name on, without its pid
    p.on('error', end);
    p.on('close', end);
  });
}

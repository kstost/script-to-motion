// The host server, as the skill's Node tools use it for ffmpeg (Docker on a Mac). In a container, browser and ffmpeg
// work runs on the host — never here: a tool that needs ffmpeg and finds no host server stops and says how to start one.
// Outside a container (the tools run on the machine itself) ffmpeg runs here, as it always did.
import path from 'node:path';
import http from 'node:http';
import { remoteConfig, hostPath, REMOTE_CONFIG, inContainer, HOST_START as START, TOOL_HEADER } from './browser.mjs';

export { inContainer };

function call(u, pathname, { json, upload, method, type = 'application/x-host-job' } = {}) {
  return new Promise((ok, bad) => {
    const job = json !== undefined;
    const r = http.request({ host: u.hostname, port: u.port || 80, path: pathname, method: method || (job ? 'POST' : 'GET'),
      headers: { host: 'localhost', ...TOOL_HEADER, ...(job ? { 'content-type': type } : {}) } }, (res) => {
      const chunks = [];
      res.on('data', (d) => chunks.push(d));
      res.on('error', bad);
      res.on('aborted', () => bad(new Error('the host server cut the answer short')));
      res.on('end', () => {
        const body = Buffer.concat(chunks);
        if (res.statusCode !== 200) {
          let m = `HTTP ${res.statusCode}`;
          try { m = JSON.parse(body.toString('utf8')).error || m; } catch { /* not JSON */ }
          return bad(new Error(m));
        }
        ok({ body, headers: res.headers });
      });
    });
    r.on('error', bad);
    if (job) r.write(JSON.stringify(json) + '\n');
    if (upload && typeof upload.pipe === 'function') upload.pipe(r);
    else r.end(upload || undefined);
  });
}

let cached;
/** the host server: { u, conf, cfg } — null outside a container (ffmpeg runs here). In a container without a usable
 *  host server: stop with what to do — or, with optional, say so and return false (the caller skips that step) */
export async function hostFfmpeg(tool, { optional = false } = {}) {
  if (!inContainer()) return null;
  if (cached) return cached;
  const fail = (m) => {
    if (optional) { console.error(`⚠ ${tool}: ${m} — skipped (in a container ffmpeg runs only on the host)`); return false; }
    console.error(`✖ ${tool}: ${m} — in a container ffmpeg runs only on the host. ${START}`);
    process.exit(5);
  };
  const cfg = remoteConfig();
  if (!cfg) return fail(`no host server is set up (${REMOTE_CONFIG})`);
  const u = new URL(cfg.ws);
  let conf;
  try { conf = JSON.parse((await call(u, '/config')).body.toString('utf8')); } catch (e) { return fail(`the host server (${u.host}) did not answer (${e.message})`); }
  if (!conf.media) return fail(`the host server has no ffmpeg (${conf.media === undefined ? 'an older version: update it with install.mjs' : 'brew install ffmpeg on the host'})`);
  cached = { u, conf, cfg };
  return cached;
}

/** a file here → { share, file } as the host server takes it (relative to its shared folder); stops if it is in none */
/** { share, file } of a file here as the host server takes it — or null when it is in no folder the host shares */
function relOrNull(host, file) {
  const abs = path.resolve(file);
  const there = hostPath(abs, host.cfg);
  const i = there ? (host.conf.shared || []).findIndex((s) => there === s.host || there.startsWith(String(s.host).replace(/\/$/, '') + '/')) : -1;
  return i < 0 ? null : { share: i, file: there.slice(String(host.conf.shared[i].host).replace(/\/$/, '').length + 1) };
}
export function sharedRel(host, file, tool) {
  const r = relOrNull(host, file);
  if (!r) { console.error(`✖ ${tool}: ${path.resolve(file)} is in no folder the host shares — the host's ffmpeg can't read it`); process.exit(5); }
  return r;
}
/** tell the host server which files this tool made (an MP3, a mastered mix, stills, a playback copy), so its log names
 *  each by its full path on the host. A report for the log only: it never fails the tool (an older server, a file in
 *  no shared folder — nothing is said) */
export async function reportResults(host, files) {
  if (!host || !files || !files.length) return;
  try {
    const list = files.map((f) => relOrNull(host, f)).filter(Boolean);
    if (list.length) await call(host.u, '/result', { json: { files: list }, type: 'application/json' });
  } catch { /* the log just doesn't name them */ }
}

/** POST /ffmpeg/<job> → { body: Buffer, headers } (throws with the server's message) */
export async function hostJob(host, job, params, upload) {
  return call(host.u, `/ffmpeg/${job}`, { json: params, upload });
}

/** split a stream of frames, each led by a 4-byte big-endian length → [Buffer] (checks the count the server said) */
export function frames({ body, headers }) {
  const out = [];
  let i = 0;
  while (i + 4 <= body.length) { const n = body.readUInt32BE(i); if (i + 4 + n > body.length) break; out.push(body.subarray(i + 4, i + 4 + n)); i += 4 + n; }
  if (i !== body.length || String(out.length) !== String(headers['x-frames'])) throw new Error(`the host server's frames came short (${out.length}/${headers['x-frames']})`);
  return out;
}

/**
 * video.mjs — the host's ffmpeg for a video file's frames (render.py <file> --screenshot), behind host-server.mjs.
 *
 * Two fixed jobs, nothing else: no command is ever taken from a request.
 *   POST /video/report   { file, share?, showinfo? }      → { report }   ffmpeg's own report on the file (its stderr):
 *                        `ffmpeg -i FILE`, or with showinfo "S:S" the first frame of that stream through showinfo
 *   POST /video/frames   { file, share?, sid, format, size: [w, h], crop?: [x, y, w, h], fps?, and either
 *                          at: [s, …]                      one accurate seek per time, one frame each
 *                        or start, gap, count, hw?          one pass from `start`, every gap-th frame, `count` frames }
 *                        → application/octet-stream: per frame a 4-byte big-endian length, then its bytes (length 0:
 *                          no frame there); the count in the x-frames header
 *
 * How it stays safe
 *   - ffmpeg runs with execFile and an argument array (no shell): a value can't become a command.
 *   - Nothing a request sends goes into an argument as text. Numbers must be JSON numbers, finite and in range, and are
 *     written back by this code (toFixed / integers); a choice (format) is looked up in a table; the stream id must be
 *     digits:digits; the file is resolved here (below). Values that go into a filter (-vf, a small language of its own
 *     that could otherwise open other files) are only those numbers.
 *   - file: a path relative to a shared folder of config.json — not empty; no leading "/", no backslash, no control
 *     character; no empty, "." or ".." segment; a video extension. Joined to the shared folder, its real path (links
 *     resolved) must still be inside that folder, be a regular file and have a video extension.
 *   - ffmpeg reads local files only (-protocol_whitelist file) through video demuxers only (-format_whitelist: no HLS or
 *     concat playlist that would open the files it lists), never stdin (-nostdin), and writes only into a private
 *     temporary folder made here for the request (removed after); the frames go back in the response. Nothing is
 *     written anywhere a request names.
 *   - Bounds come from the file itself (its duration and frame count, read here) and the machine (as many ffmpeg runs
 *     at once as it has cores); a request body is JSON, at most 1 MiB. A client that goes away stops its ffmpeg.
 *   - host-server.mjs answers only a loopback Host header (DNS rebinding), and only application/json is read.
 *   - Requests at the same time don't meet: each has its own temporary folder and its own children; a client that goes
 *     away stops its request (nothing more starts, what runs is killed). The frames are streamed back one at a time at
 *     the pace the client reads them — one frame in memory, however many were asked for.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

export const VIDEO_EXT = new Set(['.mp4', '.mov', '.m4v', '.mkv', '.webm', '.avi']);
const BODY_MAX = 1 << 20;
const FORMATS = { jpg: { ext: 'jpg', q: ['-q:v', '2'] }, png: { ext: 'png', q: [] } };
const DEMUXERS = 'mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,avi';

class Bad extends Error { constructor(m) { super(m); this.status = 400; } }
class Gone extends Error {}            // the client went away: stop, answer nobody
const bad = (m) => new Bad(m);

/** the ffmpeg this server runs: config.json "ffmpeg" (an absolute path), else the first ffmpeg on its PATH; null if none */
export function findFfmpeg(cfgPath) {
  const exe = (p) => { try { return fs.statSync(p).isFile() && (fs.accessSync(p, fs.constants.X_OK), true); } catch { return false; } };
  if (cfgPath) {
    if (!path.isAbsolute(cfgPath) || !exe(cfgPath)) throw new Error(`config.json "ffmpeg": ${cfgPath} is not an executable file (an absolute path)`);
    return fs.realpathSync(cfgPath);
  }
  for (const d of (process.env.PATH || '').split(path.delimiter)) {
    if (d && path.isAbsolute(d) && exe(path.join(d, 'ffmpeg'))) return fs.realpathSync(path.join(d, 'ffmpeg'));
  }
  return null;
}

export function videoJobs({ ffmpeg, shared }) {
  const roots = shared.map((d) => fs.realpathSync(d));
  const slots = { free: Math.max(1, os.availableParallelism ? os.availableParallelism() : os.cpus().length), wait: [] };
  const take = () => new Promise((ok) => { if (slots.free > 0) { slots.free--; ok(); } else slots.wait.push(ok); });
  const give = () => { const next = slots.wait.shift(); if (next) next(); else slots.free++; };

  // ---------- validation ----------
  const resolveFile = (rel, share) => {
    if (typeof rel !== 'string' || !rel.length) throw bad('file: a path relative to the shared folder');
    if (rel.startsWith('/')) throw bad('file: relative to the shared folder, not absolute');
    if (/[\\\u0000-\u001f\u007f]/.test(rel)) throw bad('file: no backslash or control characters');
    const parts = rel.split('/');
    if (parts.some((p) => p === '' || p === '.' || p === '..')) throw bad('file: no empty, "." or ".." segment');
    if (!VIDEO_EXT.has(path.extname(rel).toLowerCase())) throw bad(`file: a video file (${[...VIDEO_EXT].join(' ')})`);
    const i = share === undefined ? (roots.length === 1 ? 0 : -1) : share;
    if (!Number.isInteger(i) || i < 0 || i >= roots.length) throw bad('share: the index of a shared folder (needed when there are several)');
    const root = roots[i];
    let real;
    try { real = fs.realpathSync(path.join(root, ...parts)); } catch { throw bad('file: not found'); }
    if (!real.startsWith(root + path.sep)) throw bad('file: outside the shared folder');
    if (!fs.statSync(real).isFile()) throw bad('file: not a regular file');
    if (!VIDEO_EXT.has(path.extname(real).toLowerCase())) throw bad('file: a video file');
    return real;
  };
  const num = (v, what, { min = 0, max = Infinity, int = false, gt = false } = {}) => {
    if (typeof v !== 'number' || !Number.isFinite(v) || (gt ? v <= min : v < min) || v > max || (int && !Number.isInteger(v))) {
      throw bad(`${what}: ${int ? 'an integer' : 'a number'} ${gt ? '>' : '≥'} ${min}${max < Infinity ? ` and ≤ ${max}` : ''}`);
    }
    return v;
  };
  const sidOf = (v) => {
    if (typeof v !== 'string' || !/^\d{1,4}:\d{1,4}$/.test(v)) throw bad('sid: a stream id like "0:0"');
    return v;
  };
  const only = (body, keys) => {
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw bad('a JSON object');
    for (const k of Object.keys(body)) if (!keys.includes(k)) throw bad(`unknown field: ${k}`);
  };

  // ---------- running ffmpeg ----------
  // local files only, and only real video containers: a file with a video extension that is really a playlist (HLS,
  // concat) would make ffmpeg open the files it lists — those demuxers are not allowed
  const BASE = ['-nostdin', '-hide_banner', '-protocol_whitelist', 'file', '-format_whitelist', DEMUXERS];
  // ctx: the request's { procs: running children, gone: the client went away } — once gone, nothing more starts and
  // what runs is killed (handle below)
  const run = async (args, ctx, cwd) => {   // → { code, err }
    if (ctx.gone) throw new Gone();
    await take();
    try {
      if (ctx.gone) throw new Gone();
      return await new Promise((ok) => {
        const p = spawn(ffmpeg, args, { cwd: cwd || os.tmpdir(), stdio: ['ignore', 'ignore', 'pipe'], env: { PATH: '/usr/bin:/bin', LANG: 'C' } });
        ctx.procs.add(p);
        let err = '', done = false;
        const end = (r) => { if (done) return; done = true; ctx.procs.delete(p); ok(r); };
        p.stderr.on('data', (d) => { if (err.length < 1 << 20) err += d; });
        p.on('error', (e) => end({ code: -1, err: String(e.message) }));
        p.on('close', (code) => end({ code, err }));
      });
    } finally { give(); }
  };
  // the file's duration and frame rate from ffmpeg's own report (the bounds for times and counts)
  const facts = new Map();
  const factsOf = async (real, ctx) => {
    const st = fs.statSync(real), key = `${real}|${st.size}|${st.mtimeMs}`;
    if (facts.has(key)) return facts.get(key);
    const { err } = await run([...BASE, '-i', real], ctx);
    const d = err.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
    if (!d) throw bad('file: ffmpeg reads no duration in it');
    const dur = +d[1] * 3600 + +d[2] * 60 + +d[3];
    const fr = err.match(/Stream #\d+:\d+.*Video:.*?(\d+(?:\.\d+)?)\s*fps/) || err.match(/Stream #\d+:\d+.*Video:.*?(\d+(?:\.\d+)?)\s*tbr/);
    const fps = fr ? +fr[1] : 0;
    if (!(fps > 0)) throw bad('file: ffmpeg reads no frame rate in it');
    const f = { dur, fps, report: err };
    facts.set(key, f);
    return f;
  };

  async function report(body, ctx) {
    only(body, ['file', 'share', 'showinfo']);
    const real = resolveFile(body.file, body.share);
    const f = await factsOf(real, ctx);
    if (body.showinfo === undefined) return { report: f.report };
    const sid = sidOf(body.showinfo);
    const { err } = await run([...BASE, '-i', real, '-map', sid, '-vf', 'showinfo', '-frames:v', '1', '-f', 'null', '-'], ctx);
    return { report: err };
  }

  /** cut the frames into a private temporary folder: { tmp, files } — files[k] the k-th frame's file name, or null
   *  where the file has none. The caller streams them and removes tmp (it owns it from here) */
  async function frames(body, ctx) {
    only(body, ['file', 'share', 'sid', 'format', 'size', 'crop', 'fps', 'at', 'start', 'gap', 'count', 'hw']);
    const real = resolveFile(body.file, body.share);
    const sid = sidOf(body.sid);
    const fmt = Object.prototype.hasOwnProperty.call(FORMATS, body.format) ? FORMATS[body.format] : null;
    if (!fmt) throw bad('format: "jpg" or "png"');
    const f = await factsOf(real, ctx);
    const total = Math.ceil(f.dur * f.fps) + 1;    // frames the file can hold (an upper bound, from the file itself)
    if (!Array.isArray(body.size) || body.size.length !== 2) throw bad('size: [width, height]');
    const [tw, th] = body.size.map((v, k) => num(v, `size[${k}]`, { min: 2, max: 65536, int: true }));
    let crop = '';
    if (body.crop !== undefined && body.crop !== null) {
      if (!Array.isArray(body.crop) || body.crop.length !== 4) throw bad('crop: [x, y, width, height]');
      const [x, y, w, h] = body.crop.map((v, k) => num(v, `crop[${k}]`, { min: 0, max: 65536, int: true }));
      if (w < 2 || h < 2) throw bad('crop: width and height ≥ 2');
      crop = `crop=${w}:${h}:${x}:${y},`;
    }
    const pre = body.fps === undefined || body.fps === null ? '' : `fps=${num(body.fps, 'fps', { min: 0, gt: true, max: 1000 }).toFixed(6)},`;
    const scale = `scale=${tw}:${th}:flags=lanczos`;
    // every check passed before anything is made
    let plan;
    if (body.at !== undefined) {
      if (['start', 'gap', 'count', 'hw'].some((k) => body[k] !== undefined)) throw bad('at, or start + gap + count — not both');
      if (!Array.isArray(body.at) || !body.at.length || body.at.length > total) throw bad(`at: 1 to ${total} times`);
      plan = { at: body.at.map((v, k) => num(v, `at[${k}]`, { min: 0, max: f.dur })) };
    } else {
      plan = {
        start: num(body.start, 'start', { min: 0, max: f.dur }),
        gap: num(body.gap, 'gap', { min: 1, max: total, int: true }),
        count: num(body.count, 'count', { min: 1, max: total, int: true }),
      };
      if (body.hw !== undefined && typeof body.hw !== 'boolean') throw bad('hw: true or false');
      plan.hw = body.hw === true;
    }
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'host-video-'));
    try {
      const name = (k) => `f${String(k + 1).padStart(6, '0')}.${fmt.ext}`;
      if (plan.at) {
        const files = await Promise.all(plan.at.map(async (t, k) => {
          const { code } = await run([...BASE, '-loglevel', 'error', '-ss', t.toFixed(6), '-i', real, '-map', sid,
            '-vf', pre + crop + scale, '-frames:v', '1', ...fmt.q, path.join(tmp, name(k))], ctx, tmp);
          return code === 0 && fs.existsSync(path.join(tmp, name(k))) ? name(k) : null;
        }));
        return { tmp, files };
      }
      const tail = ['-map', sid, '-vf', pre + `select='not(mod(n\\,${plan.gap}))',` + crop + scale, '-frames:v', String(plan.count)];
      const made = () => fs.readdirSync(tmp).filter((n) => /^f\d{6}\./.test(n) && n.endsWith('.' + fmt.ext)).sort();
      // hardware decoding (VideoToolbox) first when asked, then software — the same frames either way (as render.py)
      for (const dec of plan.hw ? [['-hwaccel', 'videotoolbox'], []] : [[]]) {
        for (const vs of [['-fps_mode', 'vfr'], ['-vsync', 'vfr']]) {   // an older ffmpeg: -vsync instead of -fps_mode
          const { code } = await run([...BASE, '-loglevel', 'error', ...dec, '-ss', plan.start.toFixed(6), '-i', real, ...tail, ...vs,
            ...fmt.q, path.join(tmp, `f%06d.${fmt.ext}`)], ctx, tmp);
          if (code === 0 && made().length) return { tmp, files: made() };
          for (const n of made()) fs.unlinkSync(path.join(tmp, n));
          if (code === 0) break;                  // ended well with no frame: not a matter of the option set
        }
      }
      return { tmp, files: [] };
    } catch (e) {
      fs.rmSync(tmp, { recursive: true, force: true });
      throw e;
    }
  }

  /** the frames, streamed: per frame a 4-byte big-endian length and its bytes, read one at a time and written as fast as
   *  the client takes them (one frame in memory, whatever the count) */
  async function stream(res, ctx, { tmp, files }) {
    try {
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'x-frames': String(files.length) });
      for (const n of files) {
        if (ctx.gone) return;
        const b = n ? await fs.promises.readFile(path.join(tmp, n)) : Buffer.alloc(0);
        const len = Buffer.alloc(4);
        len.writeUInt32BE(b.length);
        const wroteLen = res.write(len), wroteFrame = res.write(b);
        if (!wroteLen || !wroteFrame) await new Promise((ok) => { res.once('drain', ok); res.once('close', ok); });
      }
      res.end();
    } catch {
      res.destroy();                              // cut short: the client sees fewer bytes than the frames it was told
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }

  /** handle POST /video/report and /video/frames; true when it answered */
  return async function handle(req, res, pathname) {
    if (pathname !== '/video/report' && pathname !== '/video/frames') return false;
    const send = (status, obj) => {
      if (res.destroyed || res.writableEnded) return;
      if (!res.headersSent) res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(obj));
    };
    if (req.method !== 'POST') { send(405, { error: 'POST' }); return true; }
    if (!ffmpeg) { send(503, { error: 'no ffmpeg on the host (brew install ffmpeg, or config.json "ffmpeg")' }); return true; }
    if (!/^application\/json(\s*;|$)/i.test(req.headers['content-type'] || '')) { send(415, { error: 'application/json' }); return true; }
    const ctx = { procs: new Set(), gone: false };
    res.on('close', () => {
      if (res.writableFinished) return;
      ctx.gone = true;                            // the client went away: nothing more starts, what runs stops
      for (const p of ctx.procs) p.kill('SIGKILL');
    });
    let body = '', size = 0, over = false;
    req.setEncoding('utf8');
    for await (const chunk of req) {
      size += Buffer.byteLength(chunk);
      if (size > BODY_MAX) { over = true; break; }
      body += chunk;
    }
    if (over) {                                   // answered and closed: the rest of the body is not read
      res.setHeader('connection', 'close');
      send(413, { error: `a body of at most ${BODY_MAX} bytes` });
      res.on('finish', () => req.destroy());
      return true;
    }
    let data;
    try { data = JSON.parse(body); } catch { send(400, { error: 'JSON' }); return true; }
    if (res.logStart) res.logStart(pathname.split('/').pop(), data);   // the server's log (host-server.mjs)
    try {
      if (pathname === '/video/report') { send(200, await report(data, ctx)); return true; }
      const made = await frames(data, ctx);
      if (ctx.gone) { fs.rmSync(made.tmp, { recursive: true, force: true }); return true; }
      await stream(res, ctx, made);
    } catch (e) {
      if (!(e instanceof Gone)) send(e.status || 500, { error: e.status ? e.message : 'ffmpeg failed' });
    }
    return true;
  };
}

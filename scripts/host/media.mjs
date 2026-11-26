/**
 * media.mjs — the host's ffmpeg for everything the skill's tools do with sound and video files (Docker on a Mac):
 * a fixed set of jobs behind host-server.mjs, nothing else. No command is taken from a request.
 *
 *   POST /ffmpeg/<job>   body: one line of JSON (the job's values, at most 1 MiB), then — for the jobs that take one —
 *                        the uploaded stream (raw 32-bit float PCM, or the frames of a movie as JPEG/PNG one after another)
 *   →                    the job's output: a file's bytes (application/octet-stream), PCM, JPEG frames each led by a
 *                        4-byte big-endian length (x-frames: how many), or JSON (a measurement)
 *
 *   decode-audio   { file, ss?, t?, rate, channels, layout? }        → raw f32le PCM          (wave, render, dub)
 *   loudness       { file? | raw: { rate, channels } (upload), pre }  → { lufs }               (dub, media_info)
 *   audio-out      { file? | raw (upload), filters, t?, format, rate? } → .mp3 / .wav bytes    (tts, dub)
 *   report         { file }                                         → { report }: ffmpeg -i  (render: mono or stereo)
 *   probe          { file }                                         → ffprobe's JSON         (media_info; dub: a take's length)
 *   stills         { file, in, crop, width, rate, fps, count }      → JPEG frames            (stills)
 *   playback-copy  { file, audio }                                   → .mp4 bytes             (media_info --copy)
 *   encode-video   { encoder, codec, quality, fps, pixels, size?, png, frames? } + frames (upload) → .mp4 bytes  (render;
 *                  frames: how many the chunk has — the server's log then shows how far ffmpeg is, from its -progress)
 *   assemble       { pieces, narration?, clips, hevc }               → .mp4 bytes             (render: join + sound)
 *
 * How it stays safe (as video.mjs): ffmpeg/ffprobe run with an argument array, no shell; every value is a JSON number in
 * range, a boolean, or a choice looked up in a table — the arguments are written by this code, and only numbers go
 * into a filter; a file is a path relative to a shared folder (no leading "/", backslash, control character, empty,
 * "." or ".." segment; an extension of the job's kind; its real path still inside the folder); ffmpeg reads local
 * files and the request's own stream only (-protocol_whitelist file,pipe) through the demuxers the job needs
 * (-format_whitelist), never stdin otherwise, and writes only into a private temporary folder made for the request —
 * the host never writes into a shared folder: outputs go back in the response. A client that goes away stops its job.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { PassThrough } from 'node:stream';

const JSON_MAX = 1 << 20;
const EXT = {
  video: ['.mp4', '.mov', '.m4v', '.mkv', '.webm', '.avi'],
  audio: ['.wav', '.mp3', '.m4a', '.aac', '.flac', '.ogg', '.mp4', '.mov', '.m4v', '.mkv', '.webm', '.avi'],
  raw: ['.f32'],
  chunk: ['.mp4'],
};
const DEMUX = {
  file: 'mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,avi,wav,mp3,aac,flac,ogg',
  raw: 'f32le',
  frames: 'image2pipe,mjpeg,png_pipe,jpeg_pipe',
};
const LAYOUT = { 'mono-both': 'pan=stereo|c0=c0|c1=c0', stereo: 'aformat=channel_layouts=stereo' };
const PRE = { none: '', 'dub-compressor': 'acompressor=threshold=0.1:ratio=3:attack=5:release=150:knee=4,' };
const OUT_AUDIO = { 'mp3-192': { ext: 'mp3', a: ['-codec:a', 'libmp3lame', '-b:a', '192k'] }, 'wav-s16': { ext: 'wav', a: ['-c:a', 'pcm_s16le'] } };
const ENC = { 'videotoolbox|h264': 'h264_videotoolbox', 'videotoolbox|hevc': 'hevc_videotoolbox', 'software|h264': 'libx264',
  'software|hevc': 'libx265', 'lossless|h264': 'libx264' };
const VT_MBPS = { h264: [30, 60], hevc: [20, 40] };

class Bad extends Error { constructor(m) { super(m); this.status = 400; } }
class Gone extends Error {}
const bad = (m) => new Bad(m);
const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

export function mediaJobs({ ffmpeg, ffprobe, shared }) {
  const roots = shared.map((d) => fs.realpathSync(d));
  const slots = { free: Math.max(1, os.availableParallelism ? os.availableParallelism() : os.cpus().length), wait: [] };
  const take = () => new Promise((ok) => { if (slots.free > 0) { slots.free--; ok(); } else slots.wait.push(ok); });
  const give = () => { const n = slots.wait.shift(); if (n) n(); else slots.free++; };

  // ---------- checks ----------
  const only = (b, keys) => {
    if (!b || typeof b !== 'object' || Array.isArray(b)) throw bad('a JSON object');
    for (const k of Object.keys(b)) if (!keys.includes(k)) throw bad(`unknown field: ${k}`);
  };
  const num = (v, what, { min = 0, max = Infinity, int = false, gt = false } = {}) => {
    if (typeof v !== 'number' || !Number.isFinite(v) || (gt ? v <= min : v < min) || v > max || (int && !Number.isInteger(v))) {
      throw bad(`${what}: ${int ? 'an integer' : 'a number'} ${gt ? '>' : '≥'} ${min}${max < Infinity ? ` and ≤ ${max}` : ''}`);
    }
    return v;
  };
  const pick = (v, table, what) => { if (typeof v !== 'string' || !has(table, v)) throw bad(`${what}: one of ${Object.keys(table).join(', ')}`); return table[v]; };
  const bool = (v, what) => { if (typeof v !== 'boolean') throw bad(`${what}: true or false`); return v; };
  const file = (rel, share, kind, what = 'file') => {
    if (typeof rel !== 'string' || !rel.length) throw bad(`${what}: a path relative to the shared folder`);
    if (rel.startsWith('/')) throw bad(`${what}: relative to the shared folder, not absolute`);
    if (/[\\\u0000-\u001f\u007f]/.test(rel)) throw bad(`${what}: no backslash or control characters`);
    const parts = rel.split('/');
    if (parts.some((p) => p === '' || p === '.' || p === '..')) throw bad(`${what}: no empty, "." or ".." segment`);
    if (!EXT[kind].includes(path.extname(rel).toLowerCase())) throw bad(`${what}: ${EXT[kind].join(' ')}`);
    const i = share === undefined ? (roots.length === 1 ? 0 : -1) : share;
    if (!Number.isInteger(i) || i < 0 || i >= roots.length) throw bad('share: the index of a shared folder');
    let real;
    try { real = fs.realpathSync(path.join(roots[i], ...parts)); } catch { throw bad(`${what}: not found`); }
    if (!real.startsWith(roots[i] + path.sep)) throw bad(`${what}: outside the shared folder`);
    if (!fs.statSync(real).isFile()) throw bad(`${what}: not a regular file`);
    if (!EXT[kind].includes(path.extname(real).toLowerCase())) throw bad(`${what}: ${EXT[kind].join(' ')}`);
    return real;
  };
  const input = (b, kind = 'audio') => {        // a file, or the uploaded raw PCM
    if (b.file !== undefined && b.raw !== undefined) throw bad('file or raw, not both');
    if (b.file !== undefined) return { args: ['-format_whitelist', DEMUX.file, '-i', file(b.file, b.share, kind)], upload: false };
    if (b.raw === undefined) throw bad('file or raw');
    only(b.raw, ['rate', 'channels']);
    const rate = num(b.raw.rate, 'raw.rate', { min: 8000, max: 192000, int: true }), ch = num(b.raw.channels, 'raw.channels', { min: 1, max: 2, int: true });
    return { args: ['-format_whitelist', DEMUX.raw, '-f', 'f32le', '-ar', String(rate), '-ac', String(ch), '-i', 'pipe:0'], upload: true };
  };
  const BASE = ['-nostdin', '-hide_banner', '-loglevel', 'error', '-protocol_whitelist', 'file,pipe'];

  // ---------- the jobs: each checks its values and writes its own arguments ----------
  // → { bin, args, upload, out: 'stdout' | { ext } | { frames } , parse? }
  const JOBS = {
    'decode-audio'(b) {
      only(b, ['file', 'share', 'ss', 't', 'rate', 'channels', 'layout']);
      const src = file(b.file, b.share, 'audio');
      const rate = num(b.rate, 'rate', { min: 8000, max: 192000, int: true }), ch = num(b.channels, 'channels', { min: 1, max: 2, int: true });
      const af = b.layout === undefined ? [] : ['-af', `aresample=${rate},${pick(b.layout, LAYOUT, 'layout')}`];
      return { bin: ffmpeg, upload: false, out: 'stdout', args: [...BASE,
        ...(b.ss !== undefined ? ['-ss', num(b.ss, 'ss').toFixed(6)] : []), '-format_whitelist', DEMUX.file, '-i', src,
        ...(b.t !== undefined ? ['-t', num(b.t, 't', { gt: true }).toFixed(6)] : []), ...af,
        '-f', 'f32le', '-ac', String(ch), '-ar', String(rate), 'pipe:1'] };
    },
    loudness(b) {
      only(b, ['file', 'share', 'raw', 'pre']);
      const inp = input(b);
      return { bin: ffmpeg, upload: inp.upload, out: 'stderr', parse: 'lufs',
        args: ['-nostdin', '-hide_banner', '-nostats', '-protocol_whitelist', 'file,pipe', ...inp.args,
          '-af', `${pick(b.pre ?? 'none', PRE, 'pre')}ebur128`, '-f', 'null', '-'] };
    },
    'audio-out'(b) {
      only(b, ['file', 'share', 'raw', 'filters', 't', 'format', 'rate']);
      const inp = input(b);
      const fmt = pick(b.format, OUT_AUDIO, 'format');
      if (!Array.isArray(b.filters)) throw bad('filters: a list');
      const fl = b.filters.map((f, k) => {
        if (f === 'dub-compressor') return PRE['dub-compressor'].slice(0, -1);
        if (f && typeof f === 'object' && Object.keys(f).length === 1 && has(f, 'volumeDb')) return `volume=${num(f.volumeDb, `filters[${k}].volumeDb`, { min: -60, max: 60 }).toFixed(2)}dB`;
        if (f && typeof f === 'object' && Object.keys(f).length === 1 && has(f, 'limit')) return `alimiter=limit=${num(f.limit, `filters[${k}].limit`, { min: 0.0625, max: 1 }).toFixed(4)}:attack=5:release=80:level=false`;
        throw bad(`filters[${k}]: "dub-compressor", { volumeDb }, or { limit }`);
      });
      return { bin: ffmpeg, upload: inp.upload, out: { ext: fmt.ext }, args: [...BASE, ...inp.args,
        ...(fl.length ? ['-af', fl.join(',')] : []), ...(b.t !== undefined ? ['-t', num(b.t, 't', { gt: true }).toFixed(3)] : []),
        ...fmt.a, ...(b.rate !== undefined ? ['-ar', String(num(b.rate, 'rate', { min: 8000, max: 192000, int: true }))] : [])] };
    },
    report(b) {                              // ffmpeg's own report on a sound or video file (its channels, streams…)
      only(b, ['file', 'share']);
      return { bin: ffmpeg, upload: false, out: 'stderr', parse: 'text', args: ['-nostdin', '-hide_banner', '-protocol_whitelist', 'file',
        '-format_whitelist', DEMUX.file, '-i', file(b.file, b.share, 'audio')] };
    },
    probe(b) {
      only(b, ['file', 'share']);
      if (!ffprobe) throw Object.assign(new Error('no ffprobe next to the host\'s ffmpeg'), { status: 503 });
      return { bin: ffprobe, upload: false, out: 'stdout', parse: 'json', args: ['-v', 'error', '-protocol_whitelist', 'file',
        '-format_whitelist', DEMUX.file, '-show_entries',
        'stream=codec_type,width,height:stream_tags=rotate:stream_side_data=rotation:format=duration', '-of', 'json', file(b.file, b.share, 'audio')] };
    },
    stills(b) {
      only(b, ['file', 'share', 'in', 'crop', 'width', 'rate', 'fps', 'count']);
      const src = file(b.file, b.share, 'video');
      if (!Array.isArray(b.crop) || b.crop.length !== 4) throw bad('crop: [x, y, width, height]');
      const [x, y, w, h] = b.crop.map((v, k) => num(v, `crop[${k}]`, { min: 0, max: 65536, int: true }));
      if (w < 2 || h < 2) throw bad('crop: width and height ≥ 2');
      const W = num(b.width, 'width', { min: 2, max: 65536, int: true }), n = num(b.count, 'count', { min: 1, max: 10_000_000, int: true });
      const vf = `crop=${w}:${h}:${x}:${y},scale=${W}:-2:flags=lanczos,setpts=(PTS-STARTPTS)/${num(b.rate, 'rate', { min: 0, gt: true, max: 1000 }).toFixed(6)},` +
        `fps=${num(b.fps, 'fps', { min: 0, gt: true, max: 1000 }).toFixed(6)},tpad=stop_mode=clone:stop=${n}`;
      return { bin: ffmpeg, upload: false, out: { frames: 'jpg', pattern: '%05d.jpg' }, args: [...BASE, '-ss', num(b.in, 'in').toFixed(6),
        '-format_whitelist', DEMUX.file, '-i', src, '-vf', vf, '-frames:v', String(n), '-q:v', '3'] };
    },
    'playback-copy'(b) {
      only(b, ['file', 'share', 'audio']);
      const src = file(b.file, b.share, 'video');
      return { bin: ffmpeg, upload: false, out: { ext: 'mp4' }, args: [...BASE, '-format_whitelist', DEMUX.file, '-i', src,
        '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2', '-c:v', 'libx264', '-crf', '20', '-preset', 'medium', '-pix_fmt', 'yuv420p',
        ...(bool(b.audio, 'audio') ? ['-c:a', 'aac', '-b:a', '160k'] : ['-an']), '-movflags', '+faststart', '-f', 'mp4'] };
    },
    'encode-video'(b) {
      only(b, ['encoder', 'codec', 'quality', 'fps', 'pixels', 'size', 'png', 'frames']);
      const enc = pick(b.encoder, { videotoolbox: 1, software: 1, lossless: 1 }, 'encoder') && b.encoder;
      const codec = pick(b.codec, { h264: 1, hevc: 1 }, 'codec') && b.codec;
      const quality = pick(b.quality, { high: 1, max: 1 }, 'quality') && b.quality;
      const fps = num(b.fps, 'fps', { min: 1, max: 240, int: true }), pixels = num(b.pixels, 'pixels', { min: 4, max: 1 << 28, int: true });
      const png = bool(b.png, 'png');
      // frames (optional): how many the chunk has, for the log's progress — ffmpeg reports what it has encoded on fd 3
      const total = b.frames === undefined || b.frames === null ? null : num(b.frames, 'frames', { min: 1, max: 1e8, int: true });
      if (!has(ENC, `${enc}|${codec}`)) throw bad('encoder/codec: lossless is H.264 only');
      const head = [...BASE, ...(total ? ['-progress', 'pipe:3'] : []), '-format_whitelist', DEMUX.frames, '-f', 'image2pipe', '-framerate', String(fps), '-c:v', png ? 'png' : 'mjpeg', '-i', 'pipe:0'];
      const tail = ['-r', String(fps), '-g', String(fps * 2), '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-color_range', 'tv',
        '-bsf:v', `${codec}_metadata=colour_primaries=1:transfer_characteristics=1:matrix_coefficients=1:video_full_range_flag=0`];
      if (enc === 'lossless') {               // as render.py: RGB first, then BT.709 YUV 4:4:4, qp 0
        return { bin: ffmpeg, upload: true, out: { ext: 'mp4' }, progress: total, args: [...head,
          '-vf', 'format=rgb24,scale=out_color_matrix=bt709:out_range=tv:flags=accurate_rnd+full_chroma_int,format=yuv444p',
          '-c:v', 'libx264', '-qp', '0', '-preset', 'medium', ...tail] };
      }
      let size = 'scale=trunc(iw/2)*2:trunc(ih/2)*2:';
      if (b.size !== undefined && b.size !== null) {
        if (!Array.isArray(b.size) || b.size.length !== 2) throw bad('size: [width, height]');
        const [w, h] = b.size.map((v, k) => num(v, `size[${k}]`, { min: 2, max: 65536, int: true }));
        size = `scale=${w}:${h}:flags=lanczos:`;
      }
      const a = [...head, '-vf', size + 'out_color_matrix=bt709:out_range=tv,format=yuv420p', '-c:v', ENC[`${enc}|${codec}`]];
      if (enc === 'videotoolbox') {
        const mbps = VT_MBPS[codec][quality === 'max' ? 1 : 0] * (pixels / (1920 * 1080)) ** 0.75 * (fps > 40 ? 1 : 0.6);
        a.push('-profile:v', codec === 'h264' ? 'high' : 'main', '-b:v', `${mbps.toFixed(0)}M`, '-maxrate', `${(mbps * 1.5).toFixed(0)}M`, '-bufsize', `${(mbps * 2).toFixed(0)}M`);
      } else if (codec === 'h264') {
        a.push('-profile:v', 'high', ...(quality === 'max' ? ['-preset', 'slow', '-crf', '12'] : ['-preset', 'medium', '-crf', '16']));
      } else {
        a.push('-profile:v', 'main', '-x265-params', 'log-level=error', ...(quality === 'max' ? ['-preset', 'slow', '-crf', '14'] : ['-preset', 'medium', '-crf', '18']));
      }
      if (codec === 'hevc') a.push('-tag:v', 'hvc1');
      return { bin: ffmpeg, upload: true, out: { ext: 'mp4' }, progress: total, args: [...a, ...tail] };
    },
    assemble(b) {
      only(b, ['share', 'pieces', 'narration', 'clips', 'hevc']);
      if (!Array.isArray(b.pieces) || !b.pieces.length) throw bad('pieces: the chunk files, in order');
      const pieces = b.pieces.map((p, k) => file(p, b.share, 'chunk', `pieces[${k}]`));
      const hevc = bool(b.hevc, 'hevc');
      let narr = null;
      if (b.narration !== undefined && b.narration !== null) {
        only(b.narration, ['file', 'ss', 't', 'layout']);
        narr = { src: file(b.narration.file, b.share, 'audio', 'narration.file'), ss: num(b.narration.ss, 'narration.ss'),
          t: num(b.narration.t, 'narration.t', { gt: true }), layout: pick(b.narration.layout, LAYOUT, 'narration.layout') };
      }
      if (!Array.isArray(b.clips)) throw bad('clips: a list (may be empty)');
      const clips = b.clips.map((c, k) => { only(c, ['file', 'at']); return { src: file(c.file, b.share, 'raw', `clips[${k}].file`), at: num(c.at, `clips[${k}].at`) }; });
      return { bin: ffmpeg, upload: false, out: { ext: 'mp4' }, assemble: { pieces, narr, clips, hevc } };
    },
  };

  // ---------- running ----------
  /** onProgress(n): a job run with -progress pipe:3 — ffmpeg's frame count as it goes (fd 3, key=value lines) */
  const spawnJob = async (bin, args, ctx, { stdin = null, stdoutTo = null, cwd, onProgress = null } = {}) => {
    if (ctx.gone) throw new Gone();
    await take();
    try {
      if (ctx.gone) throw new Gone();
      return await new Promise((ok) => {
        const p = spawn(bin, args, { cwd: cwd || os.tmpdir(), stdio: [stdin ? 'pipe' : 'ignore', stdoutTo ? 'pipe' : 'ignore', 'pipe', ...(onProgress ? ['pipe'] : [])], env: { PATH: '/usr/bin:/bin', LANG: 'C' } });
        ctx.procs.add(p);
        if (onProgress) {
          let buf = '';
          p.stdio[3].setEncoding('utf8');
          p.stdio[3].on('data', (d) => {
            buf += d;
            const ls = buf.split('\n'); buf = ls.pop();
            for (const l of ls) { const m = /^frame=(\d+)/.exec(l); if (m) onProgress(Number(m[1])); }
          });
          p.stdio[3].on('error', () => {});
        }
        let err = '', done = false;
        const end = (r) => { if (done) return; done = true; ctx.procs.delete(p); ok(r); };
        p.stderr.on('data', (d) => { if (err.length < 1 << 22) err += d; });
        if (stdoutTo) p.stdout.pipe(stdoutTo, { end: false });
        if (stdin) { stdin.pipe(p.stdin); p.stdin.on('error', () => {}); }
        p.on('error', (e) => end({ code: -1, err: String(e.message) }));
        p.on('close', (code) => end({ code, err }));
      });
    } finally { give(); }
  };
  const quoteConcat = (p) => `'${p.split("'").join("'\\''")}'`;   // the concat list's own quoting, of a checked real path

  async function runAssemble(a, tmp, ctx) {
    const list = path.join(tmp, 'list.txt');
    fs.writeFileSync(list, a.pieces.map((p) => `file ${quoteConcat(p)}\n`).join(''));
    const joined = path.join(tmp, 'joined.mp4');
    const j = await spawnJob(ffmpeg, [...BASE, '-format_whitelist', 'concat,' + DEMUX.file, '-f', 'concat', '-safe', '0', '-i', list,
      '-c', 'copy', joined], ctx, { cwd: tmp });
    if (j.code !== 0) throw Object.assign(new Error('joining the chunks failed'), { status: 500 });
    const out = path.join(tmp, 'out.mp4'), tag = a.hevc ? ['-tag:v', 'hvc1'] : [];
    if (!a.narr && !a.clips.length) {
      const r = await spawnJob(ffmpeg, [...BASE, '-format_whitelist', DEMUX.file, '-i', joined, '-c', 'copy', ...tag, '-movflags', '+faststart', out], ctx, { cwd: tmp });
      if (r.code !== 0) throw Object.assign(new Error('writing the movie failed'), { status: 500 });
      return out;
    }
    const ins = ['-format_whitelist', DEMUX.file, '-i', joined], pre = [], mix = [];
    let k = 0;
    if (a.narr) {
      ins.push('-ss', a.narr.ss.toFixed(6), '-t', a.narr.t.toFixed(6), '-format_whitelist', DEMUX.file, '-i', a.narr.src); k++;
      pre.push(`[${k}:a]aresample=48000,${a.narr.layout}[n]`); mix.push('[n]');
    }
    for (const c of a.clips) {
      ins.push('-format_whitelist', DEMUX.raw, '-f', 'f32le', '-ar', '48000', '-ac', '2', '-i', c.src); k++;
      const ms = Math.round(c.at * 1000);
      pre.push(`[${k}:a]adelay=${ms}|${ms}[c${k}]`); mix.push(`[c${k}]`);
    }
    const graph = [...pre, mix.join('') + (mix.length > 1 ? `amix=inputs=${mix.length}:normalize=0:dropout_transition=0,` : '') + 'apad[a]'].join(';');
    const r = await spawnJob(ffmpeg, [...BASE, ...ins, '-filter_complex', graph, '-map', '0:v', '-map', '[a]', '-shortest',
      '-c:v', 'copy', ...tag, '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', out], ctx, { cwd: tmp });
    if (r.code !== 0) throw Object.assign(new Error('mixing the sound failed'), { status: 500 });
    return out;
  }

  const writeAll = async (res, buf) => { if (!res.write(buf)) await new Promise((ok) => { res.once('drain', ok); res.once('close', ok); }); };
  async function streamFile(res, f) {
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'x-bytes': String(fs.statSync(f).size) });
    await new Promise((ok, no) => { const s = fs.createReadStream(f); s.on('error', no); s.on('end', ok); s.pipe(res, { end: false }); });
    res.end();
  }
  async function streamFrames(res, ctx, dir, ext) {
    const files = fs.readdirSync(dir).filter((n) => /^\d{5}\./.test(n) && n.endsWith('.' + ext)).sort();
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'x-frames': String(files.length) });
    for (const n of files) {
      if (ctx.gone) return;
      const b = await fs.promises.readFile(path.join(dir, n)), len = Buffer.alloc(4);
      len.writeUInt32BE(b.length);
      await writeAll(res, len); await writeAll(res, b);
    }
    res.end();
  }

  /** read the JSON line, leaving the rest of the request (the upload) unread → { json, rest: stream } */
  function readHead(req) {
    return new Promise((ok, no) => {
      let buf = Buffer.alloc(0);
      const onData = (d) => {
        buf = Buffer.concat([buf, d]);
        const nl = buf.indexOf(10);
        if (nl < 0) { if (buf.length > JSON_MAX) { cleanup(); no(Object.assign(new Error(`a JSON line of at most ${JSON_MAX} bytes`), { status: 413 })); } return; }
        cleanup();
        req.pause();
        const rest = buf.subarray(nl + 1);
        if (rest.length) req.unshift(rest);
        try { ok(JSON.parse(buf.subarray(0, nl).toString('utf8'))); } catch { no(bad('the first line: JSON')); }
      };
      const onEnd = () => { cleanup(); try { ok(JSON.parse(buf.toString('utf8'))); } catch { no(bad('the first line: JSON')); } };
      const cleanup = () => { req.off('data', onData); req.off('end', onEnd); };
      req.on('data', onData); req.on('end', onEnd);
    });
  }

  /** handle POST /ffmpeg/<job>; true when it answered */
  return async function handle(req, res, pathname) {
    const m = pathname.match(/^\/ffmpeg\/([a-z-]+)$/);
    if (!m) return false;
    const send = (status, obj) => {
      if (res.destroyed || res.writableEnded) return;
      if (!res.headersSent) res.writeHead(status, { 'content-type': 'application/json', ...(status === 413 ? { connection: 'close' } : {}) });
      res.end(JSON.stringify(obj));
    };
    if (req.method !== 'POST') { send(405, { error: 'POST' }); return true; }
    if (!has(JOBS, m[1])) { send(404, { error: `no job ${m[1]} (${Object.keys(JOBS).join(', ')})` }); return true; }
    if (!ffmpeg) { send(503, { error: 'no ffmpeg on the host (brew install ffmpeg, or config.json "ffmpeg")' }); return true; }
    if (!/^application\/x-host-job(\s*;|$)/i.test(req.headers['content-type'] || '')) { send(415, { error: 'application/x-host-job' }); return true; }
    const ctx = { procs: new Set(), gone: false };
    res.on('close', () => { if (res.writableFinished) return; ctx.gone = true; for (const p of ctx.procs) p.kill('SIGKILL'); });
    let job;
    try {
      const head = await readHead(req);
      if (res.logStart) res.logStart(m[1], head);  // the server's log (host-server.mjs)
      job = JOBS[m[1]](head);                    // every check, before anything runs
    } catch (e) {
      send(e.status || 400, { error: e.status ? e.message : 'bad request' });
      if (e.status === 413) req.destroy();
      return true;
    }
    if (!job.upload) req.resume();                 // a job without an upload reads nothing more of the request
    const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'host-media-')));
    try {
      if (job.assemble) { const f = await runAssemble(job.assemble, tmp, ctx); await streamFile(res, f); return true; }
      if (job.out === 'stdout') {
        if (job.parse === 'json') {
          const chunks = [];
          const sink = new PassThrough();
          sink.on('data', (d) => chunks.push(d));
          const r = await spawnJob(job.bin, job.args, ctx, { stdoutTo: sink, stdin: job.upload ? req : null, cwd: tmp });
          if (r.code !== 0) throw Object.assign(new Error('ffprobe could not read the file'), { status: 400 });
          send(200, JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
          return true;
        }
        res.writeHead(200, { 'content-type': 'application/octet-stream' });
        const r = await spawnJob(job.bin, job.args, ctx, { stdoutTo: res, stdin: job.upload ? req : null, cwd: tmp });
        if (r.code !== 0) res.destroy(); else res.end();   // cut short: the client sees a broken stream, not a short one
        return true;
      }
      if (job.out === 'stderr' && job.parse === 'text') {
        const r = await spawnJob(job.bin, job.args, ctx, { cwd: tmp });
        send(200, { report: r.err });
        return true;
      }
      if (job.out === 'stderr') {
        const r = await spawnJob(job.bin, job.args, ctx, { stdin: job.upload ? req : null, cwd: tmp });
        const mm = /I:\s+(-?[\d.]+) LUFS/.exec(r.err.slice(r.err.lastIndexOf('Summary')));
        if (r.code !== 0 || !mm) throw Object.assign(new Error('no loudness measured'), { status: 400 });
        send(200, { lufs: Number(mm[1]) });
        return true;
      }
      if (job.out.frames) {
        const r = await spawnJob(job.bin, [...job.args, path.join(tmp, job.out.pattern)], ctx, { cwd: tmp });
        if (r.code !== 0) throw Object.assign(new Error('ffmpeg could not cut the frames'), { status: 400 });
        await streamFrames(res, ctx, tmp, job.out.frames);
        return true;
      }
      const out = path.join(tmp, `out.${job.out.ext}`);
      const onProgress = job.progress ? (n) => { if (res.logProgress) res.logProgress(n, job.progress); } : null;
      const r = await spawnJob(job.bin, [...job.args, out], ctx, { stdin: job.upload ? req : null, cwd: tmp, onProgress });
      if (r.code !== 0 || !fs.existsSync(out)) throw Object.assign(new Error(`ffmpeg failed: ${r.err.trim().split('\n').pop() || r.code}`.slice(0, 300)), { status: 400 });
      await streamFile(res, out);
      return true;
    } catch (e) {
      if (!(e instanceof Gone)) send(e.status || 500, { error: e.status ? e.message : 'the job failed' });
      return true;
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  };
}

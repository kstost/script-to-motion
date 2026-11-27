#!/usr/bin/env node
/**
 * blender_mcp.mjs — drive Blender through the official Blender Lab MCP server.
 *
 *   node blender_mcp.mjs start [--port 9876] [--blend file.blend]   launch background Blender + official add-on
 *   node blender_mcp.mjs status                                      is it up? Blender version, open file, objects
 *   node blender_mcp.mjs tools                                       list the MCP tools the server exposes
 *   node blender_mcp.mjs run script.py [--prelude] [--log f.jsonl]   execute_blender_code with a file
 *   node blender_mcp.mjs call <tool> ['{"arg": …}']                  any other tool
 *   node blender_mcp.mjs stop                                        stop the Blender started here
 *   node blender_mcp.mjs mcp-json                                    .mcp.json-style entry to use the tools natively in an MCP-capable agent
 *   node blender_mcp.mjs selftest                                    start (if needed) → tools → run → GLB → stop
 *
 * Calls go through the real MCP stack (stdio → blender-mcp → TCP 127.0.0.1:port → add-on in Blender),
 * exactly as a native MCP client would. Needs setup_blender.mjs first.
 * --prelude prepends scripts/blender/prelude.py (reset_scene, mat, smooth, export_glb, stats, …).
 * `run` with a script inside a video project records in its generated.json every file in <project>/assets3d/ that the
 * run created or changed (the .glb, .blend, baked textures), and the Cycles preview stills it wrote into
 * <project>/screenshots/blender/: that is how check.mjs and embed_glb.mjs know Blender made them here. Plain-text files
 * (the asset scripts, the --log call log) and .blend1 backups are never recorded: scripts are the agent's own code and
 * stay editable, and another agent editing its script while this run is going must not be taken for this run's output.
 * Write a script's outputs into assets3d/; files Blender writes through `call` are not recorded.
 * Every script gets PROJECT (the project's folder as the machine running Blender sees it) defined before it runs.
 *
 * In a container (Docker, Podman) Blender runs only on the host, never here: `run` goes to the host server (Docker on a
 * Mac: setup_browser.mjs --remote, its config.json "blender") — a fresh background Blender per script inside a very
 * conservative sandbox, checked when the server starts (scripts/host/blender.mjs, blender-mcp.md §10b); start/stop/call
 * don't apply there. When the host can't run it (no host server set up, the server not answering, its Blender off —
 * none configured, or its sandbox not seen to hold) every command stops and says what to do on the host.
 */
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import http from 'node:http';
import { projectOf, recordGenerated, forgetGenerated, sha256File, filesUnder } from './lib/generated.mjs';
import { remoteConfig, hostHeaders, inContainer, REMOTE_CONFIG, HOST_START } from './lib/browser.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const BASE = path.join(os.homedir(), '.cache', 'motion-video-deps', 'blender');
const CONFIG = path.join(BASE, 'blender.json');
const die = (m, code = 1) => { console.error('✖ ' + m); process.exit(code); };

// ---------- Blender on the host (Docker on a Mac): the host server runs each script in a fresh, sandboxed Blender ----
// When the host server (setup_browser.mjs --remote) says it has Blender, `run` goes there: POST /blender/run with the
// project and the script as paths relative to the shared folder — the server checks them and runs only
// <project>/assets3d/<name>.py, in background mode, with no network, writing only assets3d/ and screenshots/blender/,
// on the Mac's GPU (Metal) when the host measured what that needs (scripts/host/blender.mjs, blender-measure.mjs). There is no Blender session there: start/stop/call don't apply.
const hostCall = (u, pathname, body) => new Promise((ok, bad) => {
  const data = body === undefined ? null : JSON.stringify(body);
  const r = http.request({ host: u.hostname, port: u.port || 80, path: pathname, method: data ? 'POST' : 'GET',
    headers: { ...hostHeaders(remoteConfig()), ...(data ? { 'content-type': 'application/json' } : {}) } }, (res) => {
    let t = ''; res.setEncoding('utf8'); res.on('data', (d) => { t += d; });
    res.on('end', () => { let j = null; try { j = JSON.parse(t); } catch { /* below */ } (res.statusCode === 200 && j ? ok(j) : bad(new Error((j && j.error) || `HTTP ${res.statusCode}`))); });
  });
  r.on('error', bad);
  r.end(data || undefined);
});
/** in a container, the host server's Blender: { rc, u, conf }. Never a Blender here: when the host can't run it (no host
 *  server set up, the server not answering, its Blender off) this stops and says what to do on the host */
async function hostBlender() {
  const stop = (m, todo = HOST_START) => die(`${m} — in a container Blender runs only on the host. ${todo}`, 5);
  const rc = remoteConfig();
  if (!rc) stop(`no host server is set up (${REMOTE_CONFIG})`);
  const u = new URL(rc.ws);
  let conf;
  try { conf = await hostCall(u, '/config'); } catch (e) { stop(`the host server (${u.host}) did not answer (${e.message})`); }
  const pinned = (fs.readFileSync(path.join(here, 'setup_blender.mjs'), 'utf8').match(/: '(\d+\.\d+)\.\d+';/) || [])[1];
  if (!conf.blender) {
    stop(`Blender on the host is off (${conf.blenderWhy || 'an older host server: update it with node install.mjs in the skill\'s scripts/host'})`,
      `On the host: scripts/host/BLENDER.md — Blender ${pinned ? pinned + '.x ' : ''}in /Applications, "blender" in the installed ` +
      'config.json, its sandbox measured (blender-measure.mjs) — then start the host server again');
  }
  if (pinned && !String(conf.blender).startsWith(pinned + '.')) {
    console.error(`⚠ the host's Blender is ${conf.blender}, the skill's ${pinned}.x — results can differ: install Blender ${pinned} on the host`);
  }
  return { rc, u, conf };
}

/** run an asset script on the host: <project>/assets3d/<name>.py, paths relative to the shared folder → ok */
async function hostRun(file) {
  const root = projectOf(file);
  if (!root) die('the host runs only a video project\'s assets3d/<name>.py');
  const scriptRel = path.relative(root, path.resolve(file)).split(path.sep).join('/');
  if (!/^assets3d\/[A-Za-z0-9][A-Za-z0-9._-]*\.py$/.test(scriptRel)) die(`the host runs only assets3d/<name>.py of a project (this is ${scriptRel})`);
  const pair = (HOST.rc.paths || []).find(([a]) => root === a.replace(/\/$/, '') || root.startsWith(a.replace(/\/$/, '') + '/'));
  if (!pair) die(`${root} is in no folder the host shares`);
  const there = pair[1].replace(/\/$/, '');
  const share = (HOST.conf.shared || []).findIndex((x) => String(x.host).replace(/\/$/, '') === there);
  if (share < 0) die(`the host server shares no ${there}`);
  const body = { project: path.relative(pair[0], root).split(path.sep).join('/'), share, script: scriptRel, prelude: !!opt.prelude };
  if (typeof opt.blend === 'string') body.blend = path.relative(root, path.resolve(opt.blend)).split(path.sep).join('/');
  console.log(`Blender ${HOST.conf.blender} on the host, in its sandbox (${HOST.conf.blenderDevice === 'METAL' ? "Cycles on the GPU (Metal) — the first GPU render after an install or update compiles the kernels, minutes" : 'Cycles on the CPU'}; no network; writes only assets3d/, screenshots/blender/ and its GPU caches on the host) …`);
  let r;
  try { r = await hostCall(HOST.u, '/blender/run', body); } catch (e) { die(`the host server: ${e.message}`); }
  if (r.stdout && r.stdout.trim()) console.log('stdout:\n' + r.stdout.trim().split('\n').slice(-15).map((l) => '  ' + l).join('\n'));
  if (r.code !== 0) console.log(`✖ Blender exited ${r.code}:\n` + (r.stderr || '').trim().split('\n').slice(-12).join('\n'));
  console.log('result: ' + JSON.stringify(r.result, null, 2));
  // Blender itself is refused a few lookups on every run and goes on (a time zone file, a disk-space query…): listed
  // only when the run failed, where one of them may be the cause
  if (r.denied && r.denied.length) {
    if (r.code === 0) console.log(`(the sandbox refused ${r.denied.length} lookup(s) on the way and the run went on — listed only when a run fails)`);
    else {
      console.log(`the sandbox refused ${r.denied.length} thing(s) — an asset script may touch only its project (writing assets3d/ and screenshots/blender/):`);
      for (const d of r.denied.slice(0, 12)) console.log('  ' + d);
    }
  }
  return r.code === 0;
}
const argv0 = process.argv[2];
// in a container every command goes to the host's Blender (hostBlender stops when the host can't run it) — only the
// usage text is said without it; outside a container the Blender setup_blender.mjs set up here
const BOX = inContainer();
const HOST = BOX && ['run', 'start', 'stop', 'status', 'tools', 'call', 'selftest', 'mcp-json'].includes(argv0) ? await hostBlender() : null;
if (!BOX && !fs.existsSync(CONFIG)) die(`Blender MCP is not set up. Run:\n  node ${path.join(here, 'setup_blender.mjs')}`, 3);
const cfg = BOX ? {} : JSON.parse(fs.readFileSync(CONFIG, 'utf8'));

const argv = process.argv.slice(2);
const cmd = argv[0];
const pos = [];
const opt = {};
for (let i = 1; i < argv.length; i++) {
  if (argv[i].startsWith('--')) opt[argv[i].slice(2)] = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true;
  else pos.push(argv[i]);
}
const PORT = Number(opt.port || process.env.BLENDER_MCP_PORT || cfg.port || 9876);
const runDir = path.join(BASE, 'run');
const logDir = path.join(BASE, 'logs');
fs.mkdirSync(runDir, { recursive: true });
fs.mkdirSync(logDir, { recursive: true });
const pidFile = path.join(runDir, `blender-${PORT}.pid`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function portOpen(port) {
  return new Promise((res) => {
    const s = net.connect({ host: '127.0.0.1', port }, () => { s.destroy(); res(true); });
    s.on('error', () => res(false));
    s.setTimeout(1000, () => { s.destroy(); res(false); });
  });
}
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const readPid = () => (fs.existsSync(pidFile) ? Number(fs.readFileSync(pidFile, 'utf8')) : null);

function client(args) {
  const r = spawnSync(cfg.python, [path.join(here, 'blender', 'mcp_client.py'), '--server', cfg.server, ...args], {
    encoding: 'utf8', maxBuffer: 256 * 1024 * 1024,
    env: { ...process.env, BLENDER_MCP_HOST: '127.0.0.1', BLENDER_MCP_PORT: String(PORT), BLENDER_PATH: cfg.launcher },
  });
  let data = null;
  try { data = JSON.parse(r.stdout); } catch { /* not JSON */ }
  return { ok: r.status === 0, data, stdout: r.stdout, stderr: r.stderr };
}
/** unwrap execute_blender_code's text payload → {status, result, stdout, stderr} */
function payload(data) {
  const text = data && data.content && data.content.find((c) => c.type === 'text');
  if (!text) return null;
  try { return JSON.parse(text.text); } catch { return { raw: text.text }; }
}

async function start() {
  if (await portOpen(PORT)) {
    const pid = readPid();
    console.log(`✓ already serving on 127.0.0.1:${PORT}${pid && alive(pid) ? ` (pid ${pid})` : ' (started elsewhere)'}`);
    return false;
  }
  const blend = typeof opt.blend === 'string' ? [path.resolve(opt.blend)] : [];
  const log = path.join(logDir, `blender-${PORT}.log`);
  const fd = fs.openSync(log, 'a');
  const child = spawn(cfg.launcher, ['--background', ...blend, '--factory-startup', '--python', path.join(here, 'blender', 'bridge.py'), '--', '--port', String(PORT)], {
    detached: true, stdio: ['ignore', fd, fd], env: { ...process.env, BLENDER_MCP_REPO: cfg.repo },
  });
  child.unref();
  fs.writeFileSync(pidFile, String(child.pid));
  const t0 = Date.now();
  while (Date.now() - t0 < 180000) {
    if (await portOpen(PORT)) {
      console.log(`✓ Blender ${cfg.version} serving the official MCP add-on on 127.0.0.1:${PORT} (pid ${child.pid}, ${((Date.now() - t0) / 1000).toFixed(1)} s)\n  log: ${log}`);
      return true;
    }
    if (!alive(child.pid)) break;
    await sleep(300);
  }
  die(`Blender did not start serving — last log lines:\n${fs.readFileSync(log, 'utf8').split('\n').slice(-20).join('\n')}`);
}

async function stop() {
  const pid = readPid();
  if (!pid || !alive(pid)) {
    if (fs.existsSync(pidFile)) fs.unlinkSync(pidFile);
    console.log(await portOpen(PORT) ? `⚠ port ${PORT} is served by a Blender not started here — leaving it alone` : '✓ not running');
    return;
  }
  process.kill(pid, 'SIGTERM');
  for (let i = 0; i < 40 && alive(pid); i++) await sleep(250);
  if (alive(pid)) process.kill(pid, 'SIGKILL');
  fs.unlinkSync(pidFile);
  console.log(`✓ stopped Blender (pid ${pid})`);
}

function runScript(file, { prelude = false, log } = {}) {
  let code = fs.readFileSync(file, 'utf8');
  if (prelude) code = fs.readFileSync(path.join(here, 'blender', 'prelude.py'), 'utf8') + '\n\n# ---- script ----\n' + code;
  // PROJECT: the project's folder as the machine that runs Blender sees it (here: this path; on the host: its own)
  const root = projectOf(file);
  code = `PROJECT = ${root ? JSON.stringify(root) : 'None'}\n` + code;
  const tmp = path.join(runDir, `run-${process.pid}.py`);
  fs.writeFileSync(tmp, code);
  const r = client(['--tool', 'execute_blender_code', '--code-file', tmp, '--log', log || path.join(logDir, 'mcp-calls.jsonl')]);
  fs.unlinkSync(tmp);
  return { ...r, body: payload(r.data) };
}
function report(body, r) {
  if (!body) { console.log(r.stdout || r.stderr); return; }
  if (body.status === 'error') {
    console.log('✖ Blender raised an error:\n' + (body.message || '').split('\n').slice(-12).join('\n'));
    return;
  }
  if (body.stdout && body.stdout.trim()) console.log('stdout:\n' + body.stdout.trim().split('\n').slice(-15).map((l) => '  ' + l).join('\n'));
  console.log('result: ' + JSON.stringify(body.result, null, 2));
}

if (HOST && cmd !== 'run') {
  const note = 'Blender runs on the host: each `run` is a fresh, sandboxed Blender that runs one script and exits';
  if (cmd === 'start' || cmd === 'stop') { console.log(`${note} — nothing to ${cmd}.`); process.exit(0); }
  if (cmd === 'status') { console.log(`${note} · Blender ${HOST.conf.blender} on the host`); process.exit(0); }
  die(`${note} — \`${cmd}\` needs a Blender session, which the host doesn't keep: put what you need into the script's \`result\``);
}

switch (cmd) {
  case 'start': await start(); break;
  case 'stop': await stop(); break;
  case 'status': {
    if (!(await portOpen(PORT))) { console.log(`✗ nothing listening on 127.0.0.1:${PORT} — node blender_mcp.mjs start`); process.exit(1); }
    const tmp = path.join(runDir, 'status.py');
    fs.writeFileSync(tmp, 'import bpy\nresult = {"blender": bpy.app.version_string, "file": bpy.data.filepath or "(unsaved)", "objects": [o.name for o in bpy.data.objects][:30]}\n');
    const r = runScript(tmp);
    report(r.body, r);
    process.exit(r.ok ? 0 : 1);
  }
  case 'tools': {
    const r = client(['--list']);
    if (!r.ok || !r.data) die(r.stderr || 'list_tools failed');
    for (const t of r.data.tools || []) console.log(`- ${t.name}: ${(t.description || '').trim().split('\n')[0]}`);
    break;
  }
  case 'run': {
    if (!pos[0]) die('usage: blender_mcp.mjs run script.py [--prelude] [--log file.jsonl]');
    // what assets3d/ (and the preview folder screenshots/blender/) hold before the run: afterwards every file that is
    // new or different was written by this run — except plain text (the agent's scripts, the call log: check.mjs
    // accepts them unrecorded, and a record would turn the next edit of a script into an error) and .blend1 backups
    const root = projectOf(pos[0]);
    const a3d = root && path.join(root, 'assets3d');
    const shots = root && path.join(root, 'screenshots', 'blender');
    const OWN_TEXT = /\.(py|jsonl|json|txt|md|log)$|\.blend\d+$/i;
    const watched = () => [a3d, shots].flatMap((d) => (d && fs.existsSync(d) ? filesUnder(d) : [])).filter((f) => !OWN_TEXT.test(f));
    const before = new Map(a3d ? watched().map((f) => [f, sha256File(f)]) : []);
    let ok;
    if (HOST) ok = await hostRun(pos[0]);
    else {
      const r = runScript(pos[0], { prelude: !!opt.prelude, log: typeof opt.log === 'string' ? opt.log : undefined });
      report(r.body, r);
      ok = r.ok && (!r.body || r.body.status !== 'error');
    }
    if (a3d) {
      const made = watched().filter((f) => before.get(f) !== sha256File(f));
      const n = recordGenerated(made, 'blender_mcp.mjs run');
      if (n) console.log(`recorded in generated.json: ${made.map((f) => path.relative(root, f)).join(', ')}`);
      // records an older version of this tool wrote for scripts, call logs and .blend1 backups: drop them (plain text
      // needs no record, and a stale one makes check.mjs call the next edit of a script a changed generated file)
      const old = forgetGenerated(root, (r, e) => e.by === 'blender_mcp.mjs run' && OWN_TEXT.test(r));
      if (old) console.log(`dropped ${old} outdated record(s) of scripts/logs/backups from generated.json`);
    }
    process.exit(ok ? 0 : 1);
  }
  case 'call': {
    if (!pos[0]) die("usage: blender_mcp.mjs call <tool> '{\"arg\": …}'");
    const r = client(['--tool', pos[0], '--args', pos[1] || '{}', '--log', path.join(logDir, 'mcp-calls.jsonl')]);
    const body = payload(r.data);
    console.log(JSON.stringify(body || r.data, null, 2));
    process.exit(r.ok ? 0 : 1);
  }
  case 'mcp-json': {
    console.log(JSON.stringify({ mcpServers: { blender: { command: cfg.server, args: [], env: { BLENDER_MCP_HOST: '127.0.0.1', BLENDER_MCP_PORT: String(PORT), BLENDER_PATH: cfg.launcher } } } }, null, 2));
    break;
  }
  case 'selftest': {
    const started = await start();
    const tools = client(['--list']);
    const n = (tools.data && tools.data.tools || []).length;
    console.log(`✓ MCP tools listed: ${n}`);
    const tmp = path.join(runDir, 'selftest.py');
    const glb = path.join(runDir, 'selftest.glb');
    fs.writeFileSync(tmp, `reset_scene()\nbpy.ops.mesh.primitive_uv_sphere_add(radius=0.5, location=(0, 0, 0.5))\nob = bpy.context.object\nob.name = "Ball"\nassign(ob, mat("Coral", "#F2604C", roughness=0.4))\nsmooth(ob)\nresult = {"stats": stats(), "glb": export_glb(${JSON.stringify(glb)})}\n`);
    const r = runScript(tmp, { prelude: true });
    report(r.body, r);
    if (started) await stop();
    const ok = n > 0 && r.body && r.body.status === 'ok' && fs.existsSync(glb);
    console.log(ok ? `✓ self-test passed (GLB ${fs.statSync(glb).size} bytes)` : '✖ self-test failed');
    process.exit(ok ? 0 : 1);
  }
  default:
    console.log(fs.readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').slice(1, 18).join('\n'));
    process.exit(cmd ? 2 : 0);
}

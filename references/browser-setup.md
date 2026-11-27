# Browser setup — getting a headless Chromium on any machine

`snapshot.mjs` needs a Chromium it can drive. `setup_browser.mjs` finds or builds one and records it
in `~/.cache/motion-video-deps/browser.json`, which `snapshot.mjs` reads.

## Contents
1. Quick path
2. What setup_browser.mjs does
3. By platform
4. Container specifics
5. Troubleshooting
6. Asking the user

---

## 1. Quick path

```bash
node <skill>/scripts/setup_browser.mjs --check   # diagnose only: OS, container, sudo, browsers, missing
                                                 # libraries, GPU, /dev/shm, fonts, network + recommendation
node <skill>/scripts/setup_browser.mjs           # make it work (user space only)
```

Before the first real run, tell the user in one line what it will download (Chromium ~115 MB into the
Playwright cache, and on slim Linux possibly a few library packages into ~/.cache — no sudo).

## 2. What setup_browser.mjs does

1. installs this folder's npm deps (`playwright-core` pinned to the browser build, `jsdom`)
2. downloads Playwright's **chromium-headless-shell**; if the download is impossible, uses an installed
   Chrome/Chromium/Edge
3. on Linux, runs `ldd` on the browser; every missing library is mapped to its distro package (a built-in
   table of Chromium's usual deps, handling Ubuntu 24.04+/Debian 13 `t64` names; else the distro's
   **Contents index**, the official file→package map), downloaded from the official archive, **SHA256-checked**
   against the archive's Packages index (fetched over HTTP; its GPG-signed Release file is not verified, so this
   catches corrupt downloads, not a tampered mirror), unpacked with `dpkg-deb -x` into `~/.cache/motion-video-deps/root`, and
   re-checked — including the new libraries' own dependencies — for up to 5 rounds
4. launches the browser, renders a test page, saves `browser.json`

Other flags:
- `--system` — install the missing packages system-wide instead (runs `sudo apt-get install …` when sudo
  needs no password; otherwise prints the exact `sudo …` command for the user to run themselves)
- `--resolve libfoo.so.1,…` — just show which packages provide these libraries

Nothing is written outside the user's cache unless `--system` is used.

## 3. By platform

| platform | what happens |
|---|---|
| macOS (Intel/Apple silicon) | the download just works; installed Chrome is the fallback |
| Windows | same; run with `node` from PowerShell |
| Ubuntu / Debian / WSL | download + user-space library fetch as needed |
| other glibc Linux (Fedora, Arch, openSUSE) | download works; missing libraries must come from the system package manager — the script lists them. Admin alternative: `sudo npx playwright install-deps chromium` (Debian/Ubuntu only) or the distro equivalents (`dnf install nss atk cups-libs libxkbcommon …`, `pacman -S nss …`) |
| Alpine / musl | Playwright's builds don't run on musl: install `chromium` with `apk` (needs root) — setup then finds it as a system browser |
| no network | point `PLAYWRIGHT_BROWSERS_PATH` at a copied browser folder, or use an installed browser; otherwise ask the user for screenshots |

## 4. Container specifics

- **In a container: the host's browser and ffmpeg, never the container's.** In a container (Docker's `/.dockerenv`,
  Podman's `/run/.containerenv`) the skill runs no browser and no ffmpeg of its own: the host server on the machine
  around it does that work, on that machine's GPU (Chrome with Metal on a Mac) and with its ffmpeg (VideoToolbox).
  A container has no GPU — its browser would draw WebGL on the CPU, several times slower (a 30-minute 3D video: ~4 s
  per seek there, 0.03–0.2 s on an M3 Pro) — and its ffmpeg has no hardware encoder. Node-only work stays in the
  container. Outside a container everything runs on the machine itself and the remote setup is ignored.
  The user's guide, in Korean, step by step (install, start, update, troubleshooting): `scripts/host/INSTALL.md`; what to
  keep in mind day to day: `scripts/host/REMEMBER.md`.
  1. **Install it on the host, outside every shared folder** (the user, on the host):
     ```bash
     cd <skill>/scripts/host && node install.mjs        # → ~/Library/Application Support/script-to-motion/host (--dir to choose)
     ```
     Why outside: the container can write every folder it shares with the host. Code or a config.json there could be
     changed from the container, and the next start would run that on the host with the user's rights. So the server
     refuses to start from inside a shared folder and refuses an `ffmpeg`, `ffprobe` or `blender` binary inside one.
     `install.mjs` copies the server files, lists each with its sha256 and whether it changed (read it before starting
     a new version), runs `npm ci` for its own `playwright-core`, and on the first install puts a `config.json` there
     (the one next to install.mjs, or `config.example.json`), shown so you can check it:
     `{ "shared": [the host folders the container mounts], "port": 47801, "ffmpeg": "…" (optional), "blender": "…" (optional) }`.
     Run it again after the skill's `scripts/host` changes; the installed copy changes only then.
  2. **Start it** and keep it running (a terminal, or a login item): `node "<installed folder>/host-server.mjs"`
     (`--show`: a visible window, to watch it work). Its terminal logs every job (start, result, time; an MP4 chunk's
     encoding at every percent with its frames a second and the time left), every browser connection, every refused
     request and every file a tool made (`POST /result`: render.py's sheets and movie, tts.mjs's MP3, dub.mjs's mix,
     media_info.mjs's playback copy, stills.mjs's folders — by full path on the host), with the tool that asked
     (render.py and the others send their name, project and options in an `X-Motion-Tool` header). Started twice, the second copy stops before touching anything.
  3. **In the container, once:**
     ```bash
     node <skill>/scripts/setup_browser.mjs --remote ws://host.docker.internal:47801/pw
     ```
     At every start the server writes a token file (`.host-server-token`, a random id) into each shared folder, and
     `/config` names each folder with that token's SHA-256 only; the folder here that holds a token file with the same
     hash is the same folder, so the pairing (`/shared` here = `/Users/…` on the Mac) is read off the files, wherever
     the container mounts them (`--map HERE=THERE` sets it by hand). The host's browser then reads the token file
     through the host path, the WebGL renderer is checked (`ANGLE Metal Renderer: …`), and it all goes into
     `~/.cache/motion-video-deps/remote-browser.json` (`--remote off` removes it). In a container, `setup_browser.mjs`
     without `--remote` installs only the npm packages and points here: no browser is set up.

  What runs there:
  - **Pages**: `snapshot.mjs`, `render.py` (sheets, `--art`, MP4 frames), `wave.mjs`, `stills.mjs`, `dub.mjs`,
    `preview_art.mjs` open the video's page in the host's Chrome from the host's copy of the files and say which
    browser drew. render.py's sheet page and its fonts come from this machine's server, relayed through the connection;
    `--art`'s page and preview_art's page are written into the project for the run (a hidden file, removed at the end).
  - **ffmpeg, as fixed jobs**: `POST /video/report` and `/video/frames` (`scripts/host/video.mjs`: a video file's sheets,
    VideoToolbox first) and `POST /ffmpeg/<job>` (`scripts/host/media.mjs`): `decode-audio` (wave.mjs, render.py's clip
    sound, dub.mjs), `loudness` and `audio-out` (dub.mjs's measuring and mastering, tts.mjs's MP3), `report` and
    `probe` (render.py, media_info.mjs, dub.mjs), `stills` (stills.mjs), `playback-copy` (media_info.mjs --copy),
    `encode-video` and `assemble` (render.py's MP4). An MP4 render streams each chunk's frames up to the host's ffmpeg
    as they are drawn (VideoToolbox when the host has it; `/config` lists its encoders); the chunks are written into
    the project's `.render-work/<key>/` (a shared folder, so the host's ffmpeg can join them with the narration and the
    clips' sound) and removed when the movie is made. check.mjs passes over that folder.
  - **How it stays safe**: these are the only commands the server runs, and nothing in a request becomes command text.
    A file is a path relative to a shared folder (no leading `/`, no backslash or control character, no empty, `.` or
    `..` segment, an extension of the job's kind, its real path still inside the folder); everything else is a JSON
    number in range, a boolean, or a choice looked up in a table. ffmpeg runs without a shell, reads local files and
    the request's own upload only (`-protocol_whitelist file,pipe`), through the demuxers the job needs
    (`-format_whitelist`: no playlist or concat list that opens other files), writes only into a private temporary
    folder made for the request, and the result goes back in the response: the host writes nothing into a shared
    folder but its token files. A job runs as long as its work takes (no time limit); a client that goes away stops it.
  - **No fallback**: a tool that needs the browser, ffmpeg or Blender and finds no host server, an older one (no ffmpeg
    jobs), another Playwright version, or a host whose Blender is off stops and says how to start or update it (Node
    tools exit with 5). Nothing then runs on the container's CPU instead. tts.mjs asks for the host before any take is
    recorded, so it stops before credits are spent.
  - **One run at a time, first come first served; a run's own chunks together** (the user's choice): browser sessions
    queue in arrival order, and so do ffmpeg jobs — two queues, because an MP4 chunk streams its frames from its browser
    session into its encode job as they are drawn, so those two run together (one queue would leave the encode waiting
    for its own browser). A run is one command of a tool: render.py sends a random id for the run from all its worker
    processes (`X-Motion-Run`) and its worker count (`X-Motion-Jobs`), and the requests of the run going now go together,
    up to that count — an MP4 with `--jobs 5` draws its chunks side by side, as on the Mac. Other runs, and the tools
    that name no run (one request each), wait until the run ahead of them has nothing left going. A waiting request is
    logged (`⋯ #id waiting its turn (N ahead)`) and its tool simply waits (its connect or its request stays open; no time
    limit). Blender runs one at a time (blender.mjs).
  - **render.py on the host** (`POST /render`, render-job.mjs): render.py in a container hands the whole run to the
    host — the host server's own copy of render.py (install.mjs copies it next to the server; never the project's
    copy), with render.py's virtual environment on the host (`~/.cache/motion-render-venv`, config.json
    `"renderVenv"`), inside a sandbox made for the run: reads under /Users and /Volumes only the project and that
    environment, writes only the project and the user's temporary and cache folders (not the environment), runs only
    Python, the environment's own programs, Chrome and ffmpeg, and reaches only the loopback. Checked at every start by
    a probe in the same sandbox (refusals, plus VideoToolbox and Chrome drawing WebGL on the GPU); `/config` says
    `render` (and `renderWhy` when off). The output streams back with the host's paths written as the container's, the
    frames never cross, and Ctrl+C in the container stops the host's run like Ctrl+C there. Off, or with
    `--no-host-render`: frame by frame through the host's browser as below.
  - **Blender**: with `"blender"` in config.json the host server also runs asset scripts in a fresh Blender, always
    inside a very conservative sandbox (blender-mcp.md §10b); the sandbox is checked at the server's start and Blender
    jobs stay off unless it holds — then `blender_mcp.mjs` in the container stops with the reason, and no Blender is
    set up or run in the container. Installing Blender on the Mac for it (no MCP add-on there) and measuring what its sandbox needs for the GPU
    (`blender-measure.mjs`): `scripts/host/BLENDER.md`.
  - **The browser in a sandbox**: the host's Chrome runs inside a macOS sandbox (`scripts/host/browser-sandbox.mjs`)
    that closes reading the home folder and other disks (but the shared folders), writing anywhere (but its own
    temporary and cache folders), running other programs and the network over IP. Without it, whoever drives the
    browser could read any of the user's files off a `file://` page or save a download anywhere through DevTools.
    At every start, before any tool can connect, a page must fail to read a secret the server put under the home folder
    (by its path, through `/System/Volumes/Data`, through a link) and must read every shared folder's token file; a
    secret read stops the server. Chrome's own sandbox is asked for too (Playwright turns it off unless told); where
    macOS refuses it inside the outer one, Chrome runs with it off, and the start line says which.
  - **Who may ask**: it listens on the host's loopback only (`host.docker.internal` reaches it) and, like Playwright's
    own server, answers only a loopback `Host` header; a request with an `Origin` header (what browsers add) is refused;
    and every request but `/config` carries this start's token in `X-Host-Token` — the token file's content, read by the
    tools from the shared folder anew for every request (`lib/browser.mjs` `hostHeaders`, render.py `_host_headers`), so
    only what can read a shared folder can use the server, and a web page open on the Mac can't. A tool that finds no
    token file stops and says the server is not running. Its `playwright-core` must share the minor version of
    `scripts/package.json` and of render.py's Python Playwright.
- **No fonts / no CJK fonts**: pages must carry their own fonts (new_project.mjs installs the SIL OFL 1.1 core fonts into `fonts/`). If a page relies on
  system fonts, text renders as boxes — install fonts in user space: copy `.ttf/.otf` into `~/.local/share/fonts`
  and run `fc-cache -f`. `snapshot.mjs` embeds Pretendard for its own labels.
- **Shared home**: other sessions may share `~/.cache/ms-playwright`; don't delete it without asking.

## 5. Troubleshooting

| symptom | cause | fix |
|---|---|---|
| `error while loading shared libraries: libX.so` | missing system library | `setup_browser.mjs` (or `--system`) |
| `Executable doesn't exist at …` | browser not downloaded / version mismatch | `setup_browser.mjs`; keep `playwright-core` pinned to the downloaded build |
| `Target page, context or browser has been closed` right at launch | the binary died on startup — usually libraries | `setup_browser.mjs --check`, then fix what it lists |
| screenshots show □ boxes | page uses fonts the machine lacks | bundle the font in the project (or install fonts, §4) |
| blank or half-drawn frames | player not ready, a page error, fonts still loading | read the console section of the report; snapshot waits for `vp-ready` and `document.fonts.ready` |
| `SHA256 mismatch` | corrupted download or index | delete `~/.cache/motion-video-deps/idx` and rerun |
| `HTTP 404` for a `.deb` | the cached package index is older than the archive (it is fetched again once by itself) | delete `~/.cache/motion-video-deps/idx` and rerun |
| launch works in one shell but not another | `LD_LIBRARY_PATH` not applied | launch through snapshot.mjs (it applies `browser.json`) |

## 6. Asking the user

If no browser can be made to run (no network, exotic OS, no permission), don't guess: say so, hand off
with the manual layout checks you did, and ask the user to open `index.html`, press D (debug bar) and send
screenshots of the moments that matter — images put in the working folder can be opened and looked at.

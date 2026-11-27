# Blender MCP — preparing and using Blender for 3D assets

Blender makes the 3D assets (models, materials, keyframed animation); the video still plays in the
browser, where three.js renders the exported glTF on the player's clock (threejs-3d.md). Blender is
driven through the **official Blender Lab MCP server** (https://www.blender.org/lab/mcp-server/) —
the same tools a native MCP client gets, wrapped in scripts so they work in any session.

## Contents
1. When to use Blender (and when not)
2. How the pieces connect
3. Preparation — setup_blender.mjs
4. Platforms
5. Using it — the CLI wrapper
6. Using it — as native MCP tools in your agent
7. The tools, and what works headless
8. Writing asset scripts (web-ready rules)
8b. Kits, sets and markers (lessons from a 12-tower city and an interior)
9. The asset workflow inside a video project
10. Troubleshooting
11. Safety

---

## 1. When to use Blender (and when not)

Use Blender when a beat needs a **real 3D object** the viewer should see turn, open, assemble or fly
through: a product, a prop, a stylised character bust, an architectural space, a logo extrusion with
bevels. Keep 2D (DOM/SVG/Canvas) for typography, diagrams, UI and comic-style scenes — they are sharper,
lighter and faster to iterate. For simple 3D shapes (a cube, a sphere, floating cards) three.js
primitives in scenes.js are enough; Blender earns its place when modelling, modifiers (bevel, solidify,
array, boolean), or keyframed parts matter.

## 2. How the pieces connect

```
you (the agent) ──▶ blender_mcp.mjs ──▶ mcp_client.py ──stdio──▶ blender-mcp (official server, venv)
                                                              │ TCP 127.0.0.1:9876
                                                              ▼
                     background Blender ◀── bridge.py loads the official add-on (unmodified, pinned)
                              │ export_glb()
                              ▼
              <project>/assets3d/<name>.glb ──embed_glb.mjs──▶ models/<name>.glb.js ──▶ three.js layer
```

- The add-on runs inside a **background** Blender (no window); it is imported from the pinned repository,
  not installed into Blender's preferences.
- Calls go through the real MCP protocol, so behaviour matches a native MCP client exactly.
- Environment variables understood by the server: `BLENDER_MCP_HOST`, `BLENDER_MCP_PORT` (default 9876),
  `BLENDER_PATH` (used by the `*_for_cli` tools). The wrapper sets them, and `mcp_client.py` passes them on to the
  server it starts (the MCP SDK starts a server with a minimal environment; before this was fixed every call went
  to 9876 whatever `--port` said).
- **In a container (Docker, Podman) none of this runs there**: Blender runs only on the host, through the host server
  (§10b). `setup_blender.mjs` installs nothing in a container, and `blender_mcp.mjs` sends each `run` to the host —
  when the host can't take it, every command stops with the reason. Sections 3, 4, 6 and 7 describe Blender on the
  machine itself, outside a container; in one only `run` and `status` of §5 apply (`call`, `tools`, `start`, `stop`
  don't — §10b).

## 3. Preparation — setup_blender.mjs

```bash
node <skill>/scripts/setup_blender.mjs --check    # diagnose: platform, x86_64 capability, Blender, venv, git, xz
node <skill>/scripts/setup_blender.mjs            # set up everything, then self-test
```

Tell the user in one line before the first real run: it downloads Blender (~400 MB) and, on ARM Linux,
a few MB of x86_64 runtime libraries, all into `~/.cache/motion-video-deps/blender/` — no sudo.

What it does (idempotent; each step is skipped when already done):

1. **Blender** — downloads the official `blender-<version>-linux-x64.tar.xz` (default **5.1.2**, the
   version this pipeline was proven with; `--version 5.2.2` for another), checks it against the official
   `.sha256` file, extracts it. `--blender /path/to/blender` uses an installed Blender instead.
2. **x86_64 runtime (ARM Linux only)** — Blender publishes Linux builds for x86_64 only. On an ARM machine
   that can run x86_64 programs (Rosetta for Linux in a VM on Apple silicon, or QEMU binfmt), the script
   - verifies emulation by running a tiny x86_64 busybox,
   - fetches the x86_64 glibc + the libraries Blender links (X11, xkbcommon, GL dispatch stubs…) from the
     distro's **amd64** archive, SHA256-checked against its Packages index (fetched over HTTP, Release signature
     not verified — catches corrupt downloads), into `x64root/` (lib/debs.mjs; missing ones are resolved
     through the Contents index),
   - copies the x86_64 loader **into the Blender folder** and writes `bin/blender`, which runs
     `ld-linux-x86-64.so.2 --library-path … --argv0 blender blender "$@"`. The loader must sit next to
     the binary because Blender locates its bundled Python and scripts relative to `/proc/self/exe`.
3. **MCP server** — clones `https://projects.blender.org/lab/blender_mcp.git` at a pinned revision
   (default `ff54e4d`, known good; `--mcp-ref` to change), creates `venv/` with the system `python3` (≥3.10 — the
   mcp SDK needs it; checked before anything is downloaded, `--python python3.12` picks another) and installs the
   server (`venv/bin/blender-mcp`).
4. Writes `blender.json` (paths, version, port) and runs `blender_mcp.mjs selftest`: start Blender,
   list the tools, build a sphere with a material, export a GLB, stop.

Layout under `~/.cache/motion-video-deps/blender/`: `blender-5.1.2-linux-x64/`, `x64root/`, `bin/blender`,
`blender_mcp/`, `venv/`, `blender.json`, `logs/` (Blender log, `mcp-calls.jsonl`), `run/` (pid files).

## 4. Platforms

| platform | what happens |
|---|---|
| a container (Docker, Podman) | nothing is installed: Blender runs only on the host through the host server (§10b); without it every `blender_mcp.mjs` command stops and says what to do on the host |
| x86_64 Linux | the official build runs natively; any missing X11/GL libraries are fetched the same way (or `sudo apt-get install libx11-6 libxi6 libxkbcommon0 libsm6 libgl1 …` with admin rights) |
| ARM Linux | needs x86_64 emulation: Rosetta for Linux (a VM on Apple silicon) or QEMU binfmt (`qemu-user-static`, admin) — it runs the x86_64 build through the user-space runtime above; otherwise run Blender elsewhere |
| macOS | install Blender 5.1+ (`/Applications/Blender.app`, or `brew install --cask blender`); the script finds it and sets up the MCP venv |
| Windows | install Blender 5.1+; pass `--blender "C:\\…\\blender.exe"`; the wrapper's process management is untested there |

## 5. Using it — the CLI wrapper (works in any session)

```bash
S=<skill>/scripts
node $S/blender_mcp.mjs start [--blend file.blend] [--port 9876]   # ~1–2 s; log in logs/blender-<port>.log
node $S/blender_mcp.mjs status                                       # version, open file, objects
node $S/blender_mcp.mjs tools                                        # the 26 tools
node $S/blender_mcp.mjs run assets3d/mug.py --prelude --log <project>/assets3d/mcp-calls-mug.jsonl
node $S/blender_mcp.mjs call get_objects_summary
node $S/blender_mcp.mjs call get_object_detail_summary '{"name": "Cup"}'
node $S/blender_mcp.mjs call search_api_docs '{"query": "gltf export"}'
node $S/blender_mcp.mjs stop
```

- `run` sends the file through `execute_blender_code`. With `--prelude` it prepends
  `scripts/blender/prelude.py` (helpers below). The script's `result` dict comes back as JSON; Blender's
  stdout is shown; a Python exception inside Blender is reported with its traceback and exit code 1.
- The Blender session **persists between calls** (state stays until `stop`), so you can build in steps and
  inspect in between. Start with `--blend` to continue work on a saved file.
- Always `stop` when done — it's a background process.
- **Several agents at once: one Blender each, on its own port.** Give every command the same `--port` (`start`, `run`,
  `call`, `status`, `stop` — 9876, 9877, …), its own call log (`--log assets3d/mcp-calls-<asset>.jsonl`) and its own
  asset names. Before the first `run`, `status --port N` must show your file and objects (or an empty scene): a
  script starts with `reset_scene()`, so a call that reaches someone else's Blender wipes their work. That happened
  once: misrouted calls reset another agent's room scene and `save_as`'d it under the wrong name, and its exported
  GLB had to be checked for the other asset's nodes and materials before it could be used.
- `--prelude` re-defines the helpers on every `run`; the Blender session itself keeps everything else. A script can
  leave a function behind for later calls, e.g. `bpy.app.driver_namespace["kit_preview"] = render_preview`, then
  re-render one preview through a short `run` without rebuilding the asset.

## 6. Using it — as native MCP tools in your agent

```bash
node $S/blender_mcp.mjs mcp-json    # prints {"mcpServers": {"blender": {"command": …/venv/bin/blender-mcp, "env": {…}}}}
```

That is the standard MCP server entry (command + env). Add it to the MCP configuration of the agent you use —
for example a project `.mcp.json` in Claude Code — and ask the user first: it changes their agent's setup. In a new
session the agent offers the server's tools (`execute_blender_code`, `get_objects_summary`, … — some agents prefix
them, e.g. `mcp__blender__…`). Without MCP support, the CLI wrapper above does the same job. Blender itself must already be
running: `node $S/blender_mcp.mjs start` before using the tools, `stop` afterwards. The CLI wrapper and the
native tools talk to the same Blender, so they can be mixed.

## 7. The tools, and what works headless

| group | tools | headless (background Blender, no GPU) |
|---|---|---|
| run code | `execute_blender_code`, `execute_blender_code_for_cli` | ✓ — the workhorse; assign a dict to `result` |
| scene | `get_objects_summary`, `get_object_detail_summary` | ✓ |
| file | `get_blendfile_summary_datablocks / _missing_files / _of_linked_libraries / _path_info / _usage_guess` (+ `_for_cli` variants that open a given .blend) | ✓ |
| docs | `search_api_docs`, `search_manual_docs`, `get_python_api_docs` | ✓ — use them instead of guessing operator arguments |
| UI | `get_screenshot_of_window_as_image/_json`, `get_screenshot_of_area_as_image`, `jump_to_*` | ✗ "not available in background mode" |
| render | `render_thumbnail_to_path`, `render_viewport_to_path` | needs a scene camera; EEVEE/Workbench need a GPU — without one they fail. Render with **Cycles (CPU)** via `execute_blender_code` if you need a Blender-side picture |

To *see* an asset, the best check is the real target: embed it and shoot the video with `render.py --screenshot --at …`
(threejs-3d.md). A Cycles still is useful only to judge the model before export:

```python
scene = bpy.context.scene
scene.render.engine = "CYCLES"; scene.cycles.device = "CPU"; scene.cycles.samples = 24
scene.render.resolution_x, scene.render.resolution_y = 960, 540
prev = bpy.data.collections.new("_Preview"); scene.collection.children.link(prev)   # rig: never exported, never saved
cam = bpy.data.objects.new("PrevCam", bpy.data.cameras.new("PrevCam")); prev.objects.link(cam)
cam.location, cam.rotation_euler = (2.5, -2.5, 2), (1.1, 0, 0.78); scene.camera = cam
sun = bpy.data.objects.new("PrevSun", bpy.data.lights.new("PrevSun", "SUN")); prev.objects.link(sun)
scene.render.filepath = "/abs/project/screenshots/blender/cup_front.png"; bpy.ops.render.render(write_still=True)
for o in list(prev.objects): bpy.data.objects.remove(o, do_unlink=True)   # (removing only the collection leaves them)
bpy.data.collections.remove(prev)
result = {"preview": scene.render.filepath}
```
(tested: Blender 5.1.2, Cycles CPU; the `run` recorded the still, the `.glb` and the `.blend`, and no `.blend1`)

- **Write previews to `<project>/screenshots/blender/<asset>_<view>.png`.** A preview your own `run` wrote there is
  the one image besides render.py sheets you may open (SKILL.md → Looking at the picture); the look guard allows
  images only in a `screenshots/` folder, and `run` records the stills it wrote there in `generated.json`, so
  `check.mjs` accounts for them. A preview written anywhere else can't be opened, and one written by `call` is not
  recorded. It judges the model before export; how it looks in the video is judged on render.py sheets.
- **Cost:** x86_64 Blender under emulation (Rosetta) renders a 960×540 Cycles CPU still at 24–32 samples in about
  25 s; the Mac host's GPU (§10b) a 960×540 still at 128 samples in 3–5 s. Put the views in a list at the top of the script (`PREVIEWS = ["desk", "wide"]`) and set it to `[]`
  when you only re-export.
- **The rig stays out of the asset:** cameras, lights, a backdrop or a stand-in city go into the `_Preview`
  collection. Export the asset's own objects (`export_glb(path, objects=[…])`) and remove the rig — its objects, then
  the collection — before `save_blend`; the script recreates it.

## 8. Writing asset scripts (web-ready rules)

Every model, material and texture is built by your own script from geometry, modifiers and procedural nodes —
never imported from an asset library (Sketchfab, Poly Haven, TurboSquid …), an HDRI download or a generative
3D service, unless the user provided that file (SKILL.md → Originality).

One script per asset in `<project>/assets3d/<name>.py`, idempotent (starts with `reset_scene()`), parameters
and output paths at the top, ends with `result = {...}`. **Paths start from `PROJECT`** — the project's folder as the
machine that runs Blender sees it, set by `blender_mcp.mjs` before the script (here, or on the host, where the
container's `/shared/…` doesn't exist): `OUT_GLB = PROJECT + "/assets3d/<name>.glb"`, never a written-out path.
**Write only into `assets3d/` and `screenshots/blender/`** of the project — on the host that is all the sandbox lets
it write. Prelude helpers:

| helper | does |
|---|---|
| `reset_scene(fps=30)` | empty scene, purge orphans, metric units |
| `mat(name, "#hex", roughness, metallic, emission=None)` | Principled BSDF material (sRGB hex → linear) — reused by name |
| `assign(obj, material)` · `smooth(obj, angle_deg=35)` | material; smooth shading keeping sharp edges |
| `apply_transforms(objects=None)` | apply rotation/scale |
| `stats()` | objects, triangles, bounds, materials — put it in `result` and check it |
| `export_glb(path, objects=None, animations=True)` | GLB, Y-up, modifiers applied, **no Draco** (three.js needs no decoder), no cameras/lights |
| `save_blend(path)` | keep the editable source next to the GLB |

Rules that make assets behave in three.js:
- **Scale & orientation**: 1 unit = 1 m; model around the origin, resting on Z=0 (glTF Y-up after export);
  front faces −Y in Blender.
- **Materials**: Principled BSDF only (base colour, roughness, metallic, emission, alpha). Procedural
  textures, node tricks and Blender-only shaders don't survive glTF — bake them or simplify.
- **Modifiers** (bevel, solidify, array, mirror, subdivision) are applied at export (`export_apply=True`).
- **Budget**: ≲100k triangles for everything on screen at once; bevel segments 2–3; subdivision level ≤2.
- **Names** become node names: name every object (`Cup`, `Handle`) so scenes.js can find them
  (`Stage3D.byName(gltf, 'Handle')`). Parent parts to a root object you animate.
- **Animation**: keyframed object transforms, armatures and shape keys export as clips; set
  `scene.frame_start/end` and fps to match the timing you want. In the video the clip is *sampled* at the
  playhead (`mixer.setTime(t)`), so it is seekable. Prefer animating in three.js from the timeline when the
  motion must hit narration cues; use Blender animation for mechanical/looping motion.
- **Stylised look**: flat colours + low roughness read well; a comic look comes from three.js
  `OutlineEffect` (threejs-3d.md), not from Blender Freestyle.
- Put `stats()` and the export result in `result`, and read them: unexpected bounds or triangle counts are
  the quickest sign something went wrong.
- **Axes, exactly**: a Blender point (x, y, z) is (x, z, −y) in three.js. Blender −Y (the front) is three.js +Z;
  Blender +Y (e.g. a window wall at y = 2.0) is three.js z = −2.0. Write the three.js coordinates of everything the
  scene code needs (corners, markers, cameras) into the script's `result` or the hand-off, so nobody converts by hand.
- **Emission** survives as `KHR_materials_emissive_strength` (a lamp bulb at 9–12, LED strips 5–6, a screen at 1).
  Bloom in the video decides how much reads as glow: tune these against its threshold, and name emissive materials
  by role (`EmitWindow`, `EmitLamp`, `EmitRed`) so the scene code can find and dim them.
- **Also survive export**: a coat layer (as `KHR_materials_clearcoat`, e.g. lacquered wood), glass as
  `alphaMode` BLEND with a low alpha (~0.07), double-sided materials.
- **Textures are painted by the script**, not downloaded: fill a `bpy.data.images` image from numpy (wood grain,
  floor boards, a rug), pack it (`img.pack()`), and it travels inside the GLB as an image. Keep them small (three JPEGs of 512–1024 px,
  about 230 KB together).
- **Backups**: `save_blend()` saves without a `.blend1` backup (a backup in `assets3d/` would be recorded as a
  generated file and leave a stale record when deleted).

## 8b. Kits, sets and markers (lessons from a 12-tower city and an interior)

**A kit: many parts in one GLB.** When the scene code places, repeats and scales parts (a crown per tower, facade
modules, drones, street props), build them all in one script and one GLB (`city_kit.glb`, 94k triangles):
- **One root per part** (`Crown_rs`, `Fins_A`, `Drone`, `StreetLamp` …), resting on the ground plane at the origin,
  facing the front (three.js +Z). Each root is one mesh with several materials; the parts the code moves are named
  children with their own pivot.
- **Model at a unit the code can scale**: e.g. every crown for a roof 1 wide, every facade module as a 1 × 1 face
  with the wall plane at its pivot. The scene code then scales by the real width.
- **Put pivots where things attach or turn**: a sign band's pivot at the centre of its front face, a rotor's at the
  motor top (spin about local Y), a lamp head's at the lens. Name the attach points (`SignBand_<k>`, `LampHead`,
  `LampBulb`) so lights and DOM labels can be fixed to them.
- **Stretchable vs tiled**: a part that is a pure extrusion (vertical fins) can be stretched to any height
  (`scale.y`) without distortion; a part with floor detail (a frame with spandrels) is instanced unstretched every
  unit so its lines stay on the texture's floor lines.
- **Keep identity details** that the story uses (a gem-red crown for Ruby, a cyan ring for the #1 tower) as their own
  materials, so the code can tint or pulse them per tower.
- Report each part's footprint, height, triangles and attach points in the hand-off (a table), so the integrator
  fits them without guessing.

**A set: an interior the camera enters.** For a room the camera flies into (`studio_room.glb`, 21k triangles):
- Real metres at scale 1; the origin at the centre of the floor; the opening the camera passes (a window pane) has
  no bars across it.
- **A screen that will show DOM content**: a quad of exact size (0.80 × 0.45 for 16:9), UV (0,0) bottom-left to
  (1,1) top-right, 1–2 mm in front of the bezel, and four empties at its corners (`ScreenCorner_TL/TR/BR/BL`) whose
  world positions the code reads every frame. Its material is the same dark colour the DOM desktop uses, so the
  hand-over between 3D and DOM is invisible.
- Dress it as a lived-in place (desk objects, plant, shelf, cable), with no logos or key legends.

**Markers instead of lights and cameras.** `export_glb` drops lights and cameras. Put empties where they belong
(`Markers/LampLight`, `LampLightTarget`, `ScreenLight`, `StripLight`, `Cam_Desk`, `Cam_DeskTarget` …): they export as
nodes, and the scene code builds the three.js lights and camera shots at them (threejs-3d.md §5b). List each light's
suggested type, colour, size and a starting intensity in the hand-off.

Example (tested):

```python
import math, bmesh
OUT = "/abs/project/assets3d/cup.glb"
reset_scene()
coral = mat("CupCoral", "#F2604C", roughness=0.35)
bpy.ops.mesh.primitive_cylinder_add(vertices=64, radius=0.42, depth=0.9, location=(0, 0, 0.45))
cup = bpy.context.object; cup.name = "Cup"
bm = bmesh.new(); bm.from_mesh(cup.data)
bmesh.ops.delete(bm, geom=[f for f in bm.faces if f.normal.z > 0.9], context="FACES")  # open top
bm.to_mesh(cup.data); bm.free()
cup.modifiers.new("thick", "SOLIDIFY").thickness = 0.05
assign(cup, coral); smooth(cup)
bpy.ops.mesh.primitive_torus_add(major_radius=0.2, minor_radius=0.055, location=(0.47, 0, 0.48), rotation=(math.radians(90), 0, 0))
handle = bpy.context.object; handle.name = "Handle"; assign(handle, coral); smooth(handle)
handle.parent = cup; handle.matrix_parent_inverse = cup.matrix_world.inverted()
scene = bpy.context.scene; scene.frame_start, scene.frame_end = 1, 121          # 4 s at 30 fps
cup.rotation_euler = (0, 0, 0); cup.keyframe_insert("rotation_euler", index=2, frame=1)
cup.rotation_euler = (0, 0, math.tau); cup.keyframe_insert("rotation_euler", index=2, frame=121)
result = {"stats": stats(), "glb": export_glb(OUT), "blend": save_blend(OUT.replace(".glb", ".blend"))}
```

## 9. The asset workflow inside a video project

1. Storyboard marks the beats that need a 3D asset and what the camera does there.
2. `node $S/blender_mcp.mjs start`.
3. Write `assets3d/<name>.py`; `run … --prelude --log assets3d/mcp-calls-<name>.jsonl`; read `result`
   (`stats`, bounds); inspect with `get_objects_summary`; fix and re-run until right. Judge the model on Cycles
   previews in `screenshots/blender/` (§7) before export.
   The run records in the project's `generated.json` every binary file Blender created or changed in `assets3d/`
   (`.glb`, `.blend`, baked textures) and the previews in `screenshots/blender/` — write the script's outputs there
   (`call` records nothing). Scripts and call logs are plain text and stay unrecorded, so editing a script is fine.
4. `node $S/embed_glb.mjs assets3d/<name>.glb <project>` → `models/<name>.glb.js` (+ script tag). It takes only a
   `.glb` recorded from a Blender run (unchanged since) or declared as the user's in `provenance.json`.
5. Build the 3D layer in scenes.js (threejs-3d.md), verify on render.py sheets — `--screenshot --at …`, three to
   five moments across each 3D move (start, middle, landing, just after).
6. `stop` Blender. Keep `assets3d/*.py`, `*.blend`, `*.glb` and the call log in the project — the asset
   can be regenerated or edited later.

## 10. Troubleshooting

| symptom | cause / fix |
|---|---|
| `--check`: x86_64 NOT available | ARM Linux without x86_64 emulation: QEMU binfmt (`qemu-user-static`, admin), or Rosetta for Linux in the VM |
| `… — in a container Blender runs only on the host` | the host server is not set up, not answering, or its Blender is off — the message says which and what to do; tell the user in one line (scripts/host/INSTALL.md, BLENDER.md). Never set up Blender in the container instead |
| `needs Python 3.10 or newer` | the system `python3` is older (e.g. macOS's 3.9): install a newer one, rerun with `--python python3.12` |
| `Blender does not start` + `Unable to find the Python binary` / `encodings` | Blender can't see its bundled Python — run it through `bin/blender` (loader inside the Blender folder), not the loader from x64root |
| `error while loading shared libraries: libX.so` | rerun setup (it resolves missing libs); `--check` shows the state |
| `Cannot connect to Blender at …:9876` | not started, or another port: `blender_mcp.mjs status/start` |
| `start` says already serving but nothing responds | a stale Blender holds the port: `stop` (only stops what it started), or use `--port 9877` |
| calls with `--port N` change another Blender (someone else's scene reset, its file renamed) | an older `mcp_client.py` did not pass `BLENDER_MCP_PORT` to the server — update the skill; check `status --port N` before the first `run` |
| check.mjs: `assets3d/<x>.py … changed since the skill's tool wrote it` | an older `run` recorded scripts and call logs (and, with two agents running at once, the other one's script). The next `run` drops those records |
| check.mjs: `screenshots/blender/ … not accounted for` | previews written by an older `run` or by `call`: render them again through `run`, or move them out of the project |
| check.mjs: a `models/<x>.glb.js` "holds font data" | an older check.mjs took bytes of the GLB's index buffer for a TrueType signature — update the skill |
| `Empty response from Blender` | Blender crashed during the call (e.g. an EEVEE render without GPU) — check `logs/blender-<port>.log`, `start` again |
| a script silently did nothing | wrong mode/selection — see the server's instructions: set mode, active object and selection explicitly; use `search_api_docs` |
| exported model is huge / invisible | check `stats()` bounds (units), apply scale, triangle count; Z-up vs Y-up handled by export |

## 10b. Blender on the host (Docker on a Mac)

In a container Blender runs only on the Mac host — Apple-silicon native, never in the container — through the host
server (browser-setup.md §4). Add `"blender": "/Applications/Blender.app/Contents/MacOS/Blender"` to the installed
host server's `config.json` (outside the shared folders, where `install.mjs` put it — never a Blender inside a shared
folder: the server refuses it; Blender 5.1, the skill's version) and restart it. The user's step-by-step (in Korean):
`scripts/host/BLENDER.md` — download, first launch, config, what the start line says. No MCP add-on goes on the Mac. `blender_mcp.mjs run` then sends the
script there: `POST /blender/run` with the project and `assets3d/<name>.py` as paths relative to the shared folder.
- Each run is a fresh Blender in background mode (`-b --factory-startup`) that runs the one script and exits, one at a
  time. There is no session: `start`, `stop`, `call`, `tools` don't apply; put what you need into `result`.
- It runs inside a very conservative macOS sandbox (`sandbox-exec`, scripts/host/blender.mjs): deny by default; it
  may run only the Blender binary; read only Blender's app, the system libraries, the project, its own temporary
  folder and the root folder's entry list (dyld needs it at start); ask about its own process only; write no sysctl
  but hw.* (USD's cache-line query) — write only the project's `assets3d/` and `screenshots/blender/`, that temporary
  folder and Cycles' GPU kernel cache (`~/Library/Caches/script-to-motion/blender`, XDG_CACHE_HOME: compiling the
  kernels takes minutes, so only the first GPU render after an install or update compiles them, later ones load them;
  it may not overlap a shared folder, the server never reads it, deleting it is safe; Metal saves a kernel by handing
  macOS's shader compiler access to the file — file-issue-extension, allowed for that cache, for Blender's own Metal
  caches and, read-only, for Blender's app) — and Blender's own Metal shader cache, <user cache dir>/<bundle id>, read
  and written (Metal caches only where it may write: 13.9 s a run closed, 1.5 s open on an M3 Pro). That folder is the
  one a Blender opened by hand uses too, so on that Mac Blender is not opened by hand, or the folder is deleted first
  (scripts/host/BLENDER.md); no network. What else Blender needs on that Mac to start Python and render on the GPU is measured there by
  `scripts/host/blender-measure.mjs` (the system log names only some of what a sandbox refuses, so it is found by trying: the
  smallest set of named mach services, IOKit classes, sysctls and folders with which a test scene renders on Metal,
  exports a GLB and saves a .blend) and kept in `blender-grants.json` next to the installed server; never network,
  another program, the home folder's list, the shared folders or writes outside the user's own cache/temp folders.
  With it, Cycles renders on the Mac's GPU (`--cycles-device METAL`; `/config` `blenderDevice`), else on the CPU (still
  native, without Rosetta). What the sandbox refused comes back as `denied` where the macOS logs it.
- At start the server runs a probe in the sandbox and takes Blender jobs only if it holds: the probe must be able to
  write its own `assets3d/` and be refused writing elsewhere, listing the home folder, connecting to the network and
  starting another program. `sandbox-exec` is deprecated by Apple (still working, widely used, undocumented rules): if
  it is ever gone, refuses to start or stops holding, Blender jobs stay off, `/config` says why, and `blender_mcp.mjs`
  in the container stops with that reason — Blender never runs in the container. Nothing is ever run without a
  sandbox seen to hold.
- After a macOS update, restart the server: the probe runs again.

## 11. Safety

`execute_blender_code` runs arbitrary Python inside Blender with full file-system access (the official
docs warn about this). Outside a container the wrapper binds the add-on to `127.0.0.1` only; in a container
each script runs in the host's sandboxed Blender (§10b); the scripts come from the project. Don't open untrusted `.blend` files (they can carry
scripts), and don't expose the port. The call log (`--log`) keeps a record of every script that ran.

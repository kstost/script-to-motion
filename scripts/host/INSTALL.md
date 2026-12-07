# 호스트 서버 설치와 구동 (Mac + Docker 컨테이너)

이 스킬을 Docker 컨테이너 안에서 쓸 때, 브라우저(영상 화면 그리기), ffmpeg(소리와 영상 처리), Blender(3D 에셋)는 컨테이너가
아니라 바깥의 Mac에서 돕니다. 그 일을 맡는 프로그램이 **호스트 서버**입니다. 컨테이너에는 GPU가 없어서 직접 하면 몇 배
느리고, Mac에서는 GPU(Metal)와 하드웨어 인코더(VideoToolbox)를 씁니다.

- 평소에 지켜야 할 것만 짧게: `REMEMBER.md`
- Blender 설치와 측정 자세히: `BLENDER.md`
- 기술 설명(영문): 스킬의 `references/browser-setup.md` §4, `references/blender-mcp.md` §10b

## 1. 무엇이 어디서 도는지

| 어디 | 무엇 |
|---|---|
| Mac | 호스트 서버(`host-server.mjs`). Google Chrome, ffmpeg, Blender를 대신 실행합니다 |
| 컨테이너 | 스킬의 도구들(`snapshot.mjs`, `render.py`, `tts.mjs`, `blender_mcp.mjs` 등). 브라우저, ffmpeg, Blender가 필요하면 호스트 서버에 요청합니다 |
| 공유 폴더 | Docker가 컨테이너에 연결해 둔 Mac 폴더입니다(이 문서에서는 `<Mac 공유 폴더>`, 컨테이너 쪽은 예를 들어 `/shared`). 영상 프로젝트와 스킬이 여기 있습니다 |

- `<Mac 공유 폴더>`는 사람마다 다릅니다. Docker Desktop의 Settings → Resources → File sharing, 또는 컨테이너를 만든 명령의
  `-v <Mac 폴더>:<컨테이너 폴더>`에서 확인하고, 이 문서의 명령과 설정에 그 경로를 넣습니다.
- 컨테이너는 `host.docker.internal:47801`로 호스트 서버에 접속합니다.
- 호스트 서버는 Mac 자신(loopback)에서만 접속을 받습니다. 다른 컴퓨터에서는 접속할 수 없습니다.
- 호스트 서버가 꺼져 있으면 컨테이너의 도구들은 컨테이너에서 대신 실행하지 않습니다. 멈추고 켜는 방법을 알려 줍니다.

## 2. 준비물 (Mac)

| 준비물 | 설치 | 비고 |
|---|---|---|
| Node.js | nodejs.org 또는 `brew install node` | 호스트 서버와 설치 스크립트를 실행합니다 |
| Google Chrome | google.com/chrome | 서버가 이 Chrome으로 영상 화면을 그립니다(Metal GPU) |
| ffmpeg | `brew install ffmpeg` | 소리·영상 처리. VideoToolbox 인코더가 함께 들어 있습니다 |
| Docker Desktop | docker.com | 공유 폴더를 컨테이너에 연결해 둡니다(File sharing) |
| Blender 5.1.2 (선택) | `BLENDER.md` | 컨테이너에서 3D 에셋을 만들 때 필요합니다. 없으면 컨테이너의 Blender 작업은 멈춥니다. Apple 실리콘 Mac만 됩니다 |

## 3. 설치 (처음 한 번)

### 3-1. Mac: 호스트 서버 설치

```bash
cd "<Mac 공유 폴더>/script-to-motion/scripts/host"
node install.mjs
```

- 서버 파일을 공유 폴더 **밖**인 `~/Library/Application Support/script-to-motion/host`에 복사합니다.
  - 이유: 컨테이너는 공유 폴더에 쓸 수 있습니다. 서버 코드가 공유 폴더에 있으면 컨테이너가 바꿔 놓은 코드를 Mac이 사용자
    권한으로 실행하게 됩니다. 그래서 서버는 공유 폴더 안의 사본으로는 켜지지 않습니다.
- 복사한 파일마다 sha256과 바뀐 여부를 보여 줍니다(`+` 새 파일, `~` 바뀜, `=` 그대로).
- 서버가 쓰는 `playwright-core`를 그 폴더에 설치합니다(`npm ci`).
- 처음 설치할 때는 `config.json`을 만들고 내용을 보여 줍니다. 다음 단계에서 확인합니다.
- 다른 위치에 설치하려면 `--dir <폴더>`를 붙입니다. 이 폴더도 공유 폴더 밖이어야 합니다.

### 3-2. Mac: config.json 확인

위치: `~/Library/Application Support/script-to-motion/host/config.json`. 스킬 폴더 안의 `scripts/host/config.json`이 아니라
설치된 쪽 파일입니다.

```json
{
  "shared": ["<Mac 공유 폴더>"],
  "port": 47801,
  "ffmpeg": "/opt/homebrew/bin/ffmpeg",
  "blender": "/Applications/Blender.app/Contents/MacOS/Blender"
}
```

| 항목 | 뜻 |
|---|---|
| `shared` | Docker가 컨테이너에 연결한 Mac 폴더들(`<Mac 공유 폴더>`를 실제 경로로 바꿔 적습니다) |
| `port` | 서버 포트. 컨테이너 쪽 명령의 포트와 같아야 합니다 |
| `ffmpeg` | (선택) ffmpeg 경로. 없으면 PATH에서 찾습니다. 로그인 항목 등 PATH가 다른 방식으로 켤 때는 적어 두는 게 안전합니다 |
| `blender` | (선택) Blender 실행 파일 경로. 없으면 Blender 작업은 꺼집니다 |

ffmpeg와 Blender는 공유 폴더 밖에 있어야 합니다. 공유 폴더 안이면 서버가 켜지지 않습니다.

### 3-3. Mac: render.py 가상환경 (처음 한 번)

```bash
python3 "<Mac 공유 폴더>/<아무 영상 프로젝트>/render.py" --to 1
```

- render.py가 처음 실행될 때 `~/.cache/motion-render-venv`에 가상환경을 만들고 Playwright와 Chromium을 그 안에 받습니다.
  호스트 서버는 컨테이너가 맡긴 렌더(`POST /render`, 아래 「렌더 샌드박스」)를 이 가상환경의 Python으로 돌립니다.
- 이걸 하지 않으면 서버 시작 화면에 `render: off — no …/motion-render-venv/bin/python`이 나옵니다. 브라우저와 ffmpeg는
  그대로 되고, 컨테이너의 render.py는 프레임마다 Mac의 브라우저를 불러 그립니다(느림).
- 프로젝트 폴더에 1초짜리 `movie_…mp4`가 하나 생깁니다. 지워도 됩니다.
- 영상 프로젝트가 아직 없으면 스킬의 `assets/template`을 써도 됩니다: `python3 "<Mac 공유 폴더>/script-to-motion/assets/template/render.py" --to 1`.

### 3-4. Mac: (선택) Blender

컨테이너에서 3D 에셋을 만들려면 `BLENDER.md`의 1~7단계를 따릅니다. 설치, 한 번 직접 열기, 샌드박스 측정(약 26분)을 합니다.
컨테이너는 Blender를 호스트에서만 실행합니다. 호스트에 Blender가 없으면 컨테이너의 Blender 작업(`blender_mcp.mjs`,
`setup_blender.mjs`)은 이유를 말하고 멈춥니다. 브라우저와 ffmpeg 작업은 Blender가 없어도 모두 동작합니다.

### 3-5. Mac: 서버 켜기

```bash
node "$HOME/Library/Application Support/script-to-motion/host/host-server.mjs"
```

정상이면 이렇게 나옵니다.

```
host server: ws://127.0.0.1:47801/pw · playwright-core 1.64.1 · every request needs this start's token
  shared: <Mac 공유 폴더>
  browser: /Applications/Google Chrome.app · sandbox checked and holding (closed: …) · Chrome's own sandbox on · WebGL ANGLE (Apple, ANGLE Metal Renderer: Apple M3 Pro, …)
  ffmpeg: /opt/homebrew/Cellar/ffmpeg/9.0.2/bin/ffmpeg · encoders: h264_videotoolbox, hevc_videotoolbox, …
  blender: 5.1.2 · sandbox checked and holding · GPU (Metal: Apple M3 Pro …) · 6 measured grant(s) …
in the container, once: node <skill>/scripts/setup_browser.mjs --remote ws://host.docker.internal:47801/pw
```

- `checking the browser's sandbox …`, `checking the Blender sandbox …`가 먼저 나오고 몇 초 걸립니다. Chrome과 Blender가
  샌드박스 안에서 제대로 막히는지 시험합니다(아래 「Chrome 샌드박스」).
- `browser:` 줄의 `WebGL`에 `Metal`이 보이면 Chrome이 GPU로 그립니다. `Chrome's own sandbox`는 Chrome 자신의
  샌드박스입니다. `off`이면 그 아래 `browser:` 줄에 이유가 나옵니다(macOS가 샌드박스 안의 샌드박스를 거부한 경우 등).
  이때도 바깥 샌드박스는 그대로 막고 있습니다.
- 서버를 켜면 공유 폴더마다 `.host-server-token` 파일을 씁니다. 켤 때마다 새로 만드는 무작위 값입니다. 두 가지에 씁니다.
  - 컨테이너가 이 파일로 같은 폴더를 찾습니다.
  - 컨테이너 도구는 요청마다 이 파일의 내용을 함께 보냅니다. 서버는 이 값이 없는 요청을 거부합니다(`/config` 조회만
    예외). 공유 폴더를 읽을 수 있는 쪽, 곧 컨테이너만 서버를 쓸 수 있습니다.
- 서버를 끄면 토큰 파일을 지웁니다.

### Chrome 샌드박스

Chrome은 macOS 샌드박스 안에서 돕니다. 컨테이너가 Chrome을 움직여 Mac의 파일을 읽거나 쓰지 못하게 하려는 것입니다.
이것이 없으면 `file://` 주소로 홈 폴더의 아무 파일이나 열어 읽을 수 있습니다.

| 막는 것 | 예외 |
|---|---|
| `/Users`(모든 홈 폴더)와 `/Volumes`(다른 디스크)의 파일 내용, 폴더 목록 읽기 | 공유 폴더 |
| 파일 쓰기 | 사용자 임시 폴더와 캐시 폴더(Chrome 프로필, GPU 셰이더 캐시), `/dev` |
| 다른 프로그램 실행 | Chrome 앱 안의 프로그램(Chrome의 도우미 프로세스) |
| 네트워크(IP, 들어오고 나가는 것 모두) | 없음. 영상 페이지는 로컬 파일만 씁니다 |

- 막지 않는 것: 파일이 있는지와 크기(경로를 따라가려면 필요합니다), 홈 폴더 밖의 시스템 파일과 임시 폴더 읽기.
- 서버는 켤 때마다 시험합니다. `~/Library/Caches/script-to-motion/browser-check`에 무작위 값을 적은 파일을 만들고,
  Chrome이 그 파일을 세 가지 길(그 경로, `/System/Volumes/Data`를 거친 경로, 임시 폴더의 링크)로 읽지 못하는지, 공유
  폴더의 토큰 파일은 읽는지 봅니다. 시험 파일은 바로 지웁니다. 홈 폴더의 파일을 읽으면 서버가 켜지지 않습니다.
- Chrome 자신의 샌드박스(웹 페이지가 깨졌을 때를 막는 것)도 켜려고 먼저 시도합니다. Playwright는 따로 말하지 않으면 이것을
  끕니다. macOS가 바깥 샌드박스 안에서 이것을 허락하지 않거나, 이것을 켜면 GPU로 그리지 못하면 끄고 켭니다. 이 샌드박스가
  생기기 전에도 꺼져 있었습니다.
- Chrome은 `/Applications`에 설치되어 있어야 합니다(홈 폴더 안의 Chrome은 샌드박스가 막습니다). 다른 위치는 `config.json`에
  `"chrome": "<Chrome 실행 파일 경로>"`.

### 렌더 샌드박스 (render.py를 Mac에서 통째로)

컨테이너에서 `render.py`를 실행하면, 호스트 서버가 받는 한 렌더 전체를 Mac에서 돌립니다(`POST /render`,
`render-job.mjs`). 찍은 그림이 컨테이너를 오가지 않아서 Mac에서 직접 실행한 것과 거의 같은 시간에 끝납니다. 진행 출력은
컨테이너 화면에 그대로 나오고(Mac 경로는 컨테이너 경로로 바꿔 보여 줌), 컨테이너에서 Ctrl+C를 누르면 Mac의 실행도 Ctrl+C처럼
멈춥니다(만든 데까지 저장).

- 실행하는 것은 프로젝트의 render.py가 아니라 `install.mjs`가 호스트 서버 옆에 복사해 둔 render.py입니다. 컨테이너가 고칠 수
  있는 코드는 Mac에서 실행하지 않습니다. render.py를 고친 뒤에는 `node install.mjs`로 갱신합니다.
- Python은 render.py가 Mac에서 처음 실행될 때 만든 가상환경(`~/.cache/motion-render-venv`, Playwright가 들어 있음)의 것을
  씁니다. 없으면 Mac에서 아무 프로젝트로 `python3 render.py --to 1`을 한 번 실행해 만들어 둡니다. 다른 위치는 `config.json`에
  `"renderVenv": "<가상환경 폴더>"`.
- 프로젝트의 페이지, 미디어, JSON은 컨테이너가 쓸 수 있는 것이라, 렌더 전체를 macOS 샌드박스 안에서 돌립니다.

| 막는 것 | 예외 |
|---|---|
| `/Users`와 `/Volumes`의 파일 내용, 폴더 목록 읽기 | 그 프로젝트 폴더, 가상환경, 설치된 render.py |
| 파일 쓰기 | 그 프로젝트 폴더, 사용자 임시 폴더와 캐시 폴더(조각 작업 폴더, Chrome 프로필, GPU 캐시), `/dev`. 가상환경은 쓰지 못합니다(여기에 쓴 코드는 나중에 render.py를 손으로 돌릴 때 샌드박스 밖에서 실행되므로) |
| 다른 프로그램 실행 | 가상환경의 Python과 그 원본 Python, 가상환경 안의 것(Playwright의 node), Chrome 앱, ffmpeg 폴더 |
| 네트워크(IP) | Mac 자신(loopback)만. render.py가 프로젝트 페이지를 `127.0.0.1`에서 Chrome에 보여 줍니다 |

- 서버는 켤 때마다 같은 샌드박스에서 시험합니다. `~/Library/Caches/script-to-motion/render-check`에 시험 프로젝트를 만들고,
  홈 폴더의 파일 읽기, 프로젝트 밖 쓰기, 다른 프로그램 실행, 외부 네트워크가 막히는지, 프로젝트 읽고 쓰기, loopback,
  VideoToolbox 인코딩, Chrome의 GPU(WebGL) 그리기는 되는지 봅니다. 하나라도 어긋나면 `/render`는 꺼지고(`render: off — 이유`),
  컨테이너의 render.py는 예전처럼 프레임마다 호스트 브라우저를 불러 그립니다.
- 컨테이너에서 일부러 예전 방식으로 돌리려면 `render.py --no-host-render`.

### 3-6. 컨테이너: 연결 (한 번)

컨테이너 안에서:

```bash
node <스킬>/scripts/setup_browser.mjs                                           # 필요한 npm 패키지 설치
node <스킬>/scripts/setup_browser.mjs --remote ws://host.docker.internal:47801/pw   # 호스트 서버 연결
```

- `<스킬>`: 컨테이너 안의 스킬 폴더(`/shared/script-to-motion`, 또는 설치된 `~/.claude/skills/script-to-motion`).
- 서버가 알려 준 공유 폴더와 컨테이너 폴더를 토큰 파일로 짝지어 기록합니다(예: 컨테이너의 `/shared` = Mac의
  `<Mac 공유 폴더>`).
- Mac의 Chrome이 GPU로 그리는지(`ANGLE Metal Renderer`)도 확인합니다.
- 기록 위치: `~/.cache/motion-video-deps/remote-browser.json`. 지우려면 `--remote off`.
- `render.py`는 처음 실행할 때 자기 Python 환경을 스스로 만듭니다. 따로 설치할 것은 없습니다.

### 3-7. 확인

컨테이너에서:

```bash
curl -s -H 'Host: localhost' http://host.docker.internal:47801/config
```

`"playwright": "1.64.1"`, `"ffmpeg": true`, `"blender": "5.1.2"`, `"blenderDevice": "METAL"`가 보이면 모두 켜진 것입니다.
`shared`에는 공유 폴더마다 토큰 자체가 아니라 그 해시(`tokenHash`)만 나옵니다.
`Host: localhost`를 빼면 서버가 답하지 않습니다(웹 페이지가 서버를 부르지 못하게 하는 장치입니다). `/config` 말고 다른
요청은 토큰도 있어야 합니다. 컨테이너 도구들은 알아서 보냅니다.

## 4. 구동 (평소)

- **켜기**: Mac 터미널에서 3-5의 명령을 실행하고 그 창을 열어 둡니다. 컨테이너에서 영상 작업을 하는 동안 켜져 있어야 합니다.
- **끄기**: 그 터미널에서 Ctrl+C. 토큰 파일을 지우고 Chrome을 닫습니다.
- **창 보기**: `--show`를 붙이면 Chrome 창이 보입니다. 도구가 하는 일을 눈으로 볼 때만 씁니다.
  ```bash
  node "$HOME/Library/Application Support/script-to-motion/host/host-server.mjs" --show
  ```
- **로그**: 요청이 올 때마다 서버 터미널에 줄이 찍힙니다. 작업이 시작할 때 `▶`, 끝날 때 `✓`(성공), `✖`(거부·실패와
  이유), `■`(도구가 먼저 끊음)이고, 끝 줄에는 걸린 시간이 붙습니다. MP4를 만들 때는 조각(`encode-video`)마다 1%씩
  진행이 `…` 줄로 찍힙니다(인코딩한 프레임 수 / 그 조각의 프레임 수, 초당 처리 프레임, 그 속도로 남은 시간). 도구가 결과
  파일을 다 만들면 `result` 줄에 그 파일의 Mac 전체 경로와 크기가 찍힙니다(render.py의 시트와 MP4, tts.mjs의 MP3,
  dub.mjs의 믹스, media_info.mjs의 재생용 사본, stills.mjs는 클립마다 폴더와 파일 수). 같은 `#번호`가 한 작업의 시작과 끝입니다. 맨 뒤
  `[…]`는 요청한 도구가 스스로 밝힌 내용입니다: 도구 이름, 프로젝트 폴더 이름, 실행할 때 준 옵션(경로는 마지막 이름만, 긴 값은
  줄여서). 브라우저 연결이 닫힐 때는 도구가 브라우저에 보낸 양(sent)과 브라우저가 돌려준 양(received, 대부분 찍은 그림)이
  함께 나옵니다.
  ```
  17:42:05  browser ▶ #3 connected  [render.py ai-lang-rank --screenshot --at 98.1,101.5,166.7 --out after-fix]
  17:42:12  browser ■ #3 closed · 7.6 s · sent 310 kB, received 24.5 MB  [render.py ai-lang-rank --screenshot --at 98.1,101.5,166.7 --out after-fix]
  17:43:10  ffmpeg  … #6 encode-video — 41% (492/1200 frames) · 0:32 · 15.8 fps · about 0:45 left  [render.py ai-lang-rank --fast --jobs 5]
  17:44:01  result  ✓ <Mac 공유 폴더>/langkind/ai-lang-rank/movie_20261126-174936_1080p.mp4 (31.2 MB)  [render.py ai-lang-rank --fast --jobs 5]
  17:44:07  ffmpeg  ▶ #4 decode-audio langkind/ai-lang-rank/audio/narration.wav  [render.py ai-lang-rank --fast --jobs 5]
  17:44:08  ffmpeg  ✓ #4 decode-audio langkind/ai-lang-rank/audio/narration.wav — ok · 1.2 s  [render.py ai-lang-rank --fast --jobs 5]
  17:45:02  blender ✓ #5 langkind/ai-lang-rank/assets3d/lamp.py — ok · GPU · 5.2 s  [blender_mcp.mjs run lamp.py]
  ```
  - 찍히는 것: 시각, 종류(browser, ffmpeg, video, blender), 작업 이름, 공유 폴더 기준 파일 경로, 결과, 시간. 스크립트나
    파일 내용은 찍지 않습니다. 도구가 보낸 값에 든 제어 문자는 `?`로 바꿔 찍습니다.
  - `refused`: 서버가 거부한 요청입니다. 평소에는 나오지 않습니다. 뒤에 이유가 붙습니다.
    - `is not this machine's own name`: 이 Mac 자신이 아닌 주소로 온 요청
    - `from a web page`: 웹 페이지가 보낸 요청(`Origin` 헤더가 있음)
    - `no valid token`: 토큰이 없거나 틀린 요청. 서버를 다시 켜기 전의 토큰을 보냈거나, 컨테이너의 스킬이 예전 버전입니다
  - `/config` 조회는 찍지 않습니다.
- **두 번 켜면**: 두 번째는 `port 47801 is in use — is the host server already running?`을 내고 아무것도 건드리지 않고
  끝납니다.
- **동시에 여러 요청이 오면**: 명령 한 번(실행 하나)씩, 들어온 순서대로 처리합니다. render.py는 요청마다 이번 실행의
  번호(`X-Motion-Run`)와 동시에 그리는 조각 수(`X-Motion-Jobs`)를 보냅니다. 지금 차례인 실행의 요청은 그 수만큼 함께
  돌아서, `--jobs 5`로 MP4를 만들면 Mac에서 직접 돌릴 때처럼 조각들이 동시에 그려집니다. 다른 실행과, 실행 번호를 보내지
  않는 다른 도구(요청 하나가 실행 하나)는 앞 실행의 요청이 모두 끝날 때까지 기다립니다(로그에 `⋯ #번호 waiting its turn
  (N ahead)`). 브라우저와 ffmpeg는 따로 줄을 섭니다. MP4를 만들 때는 브라우저가 그린 프레임이 바로 인코딩으로 들어가서,
  한 조각의 브라우저와 인코딩이 함께 돌아야 하기 때문입니다. Blender는 한 번에 하나씩 돕니다.
- **꺼져 있을 때 컨테이너 도구**: 멈추고 `start it on the host: node install.mjs …`처럼 켜는 방법을 알려 줍니다(Node 도구는
  종료 코드 5).

## 5. 업데이트

| 언제 | 할 일 |
|---|---|
| 스킬의 `scripts/host` 파일이 바뀌었을 때 | `cd <스킬>/scripts/host && node install.mjs` → 출력에서 바뀐 파일(`~`, `+`) 확인 → 서버를 Ctrl+C로 끄고 다시 켜기 |
| 컨테이너 도구가 서버를 갱신하라고 할 때(`이전 버전의 서버입니다`, `update the server`) | 위와 같음 |
| Playwright 버전이 다르다고 할 때(`호스트 서버의 Playwright는 …, 여기(가상환경)는 …`) | 메시지 끝에 할 일이 나옵니다. 컨테이너 쪽이 다르면 컨테이너에서 render.py를 가상환경 밖의 `python3`로 다시 실행하면 render.py가 스킬이 맞춰 둔 버전으로 바꿉니다. 서버 쪽이 다르면 위처럼 `install.mjs` → 서버 다시 켜기 |
| macOS를 업데이트했을 때 | Blender 측정(`BLENDER.md` 「측정」) → 서버 다시 켜기 |
| Blender를 새로 설치하거나 버전을 바꿨을 때 | `BLENDER.md` 「업데이트할 때」 → 측정 → 서버 다시 켜기 |
| ffmpeg를 업그레이드했을 때 | 서버 다시 켜기 |
| 컨테이너를 새로 만들었을 때 | 3-6을 다시 |

설치본은 `install.mjs`를 실행할 때만 바뀝니다. 스킬을 고쳐도 `install.mjs`를 돌리기 전에는 서버가 예전 코드로 돕니다.

## 6. 문제가 생기면

| 증상 | 원인과 할 일 |
|---|---|
| 컨테이너 도구가 `start it on the host …`라며 멈춤 | 서버가 꺼져 있습니다. 3-5로 켜기. 켜져 있다면 3-6 연결을 다시 |
| `this copy is inside a shared folder` | 공유 폴더 안의 사본으로 켰습니다. 설치본(3-5의 경로)으로 켜기 |
| `no …/config.json` | 설치를 안 했습니다. 3-1 |
| `"shared" lists no folder` / `… is not a folder` | `config.json`의 `shared` 경로 확인 |
| `port 47801 is in use` | 이미 켜져 있습니다. 다시 켜려면 켜져 있는 쪽을 Ctrl+C로 먼저 끄기 |
| `the browser did not pass its sandbox check` | 그 아래 시도한 방법과 이유, 샌드박스가 거부한 것(시스템 로그)이 나옵니다. 그 내용을 알려 주세요 |
| `the browser read … — its sandbox does not hold` | 샌드박스가 홈 폴더를 막지 못했습니다. 서버가 켜지지 않습니다. 그 줄을 알려 주세요 |
| `Chrome did not start` / `no Chrome at …` | Google Chrome이 `/Applications`에 있는지 확인. 다른 위치면 `config.json`에 `"chrome"` |
| `Chrome at …: the browser's sandbox closes /Users and /Volumes` | Chrome을 `/Applications`에 설치 |
| `the temporary folder … lies under /Users` | `TMPDIR`을 홈 폴더 밖으로(기본값이면 나오지 않습니다) |
| 컨테이너 도구가 `no valid X-Host-Token` / `.host-server-token 이 없습니다`라며 멈춤 | 서버가 꺼져 있거나, 컨테이너의 스킬이 예전 버전입니다. 서버를 켜고, 컨테이너에서 3-6을 다시 |
| `ffmpeg: none — install it` | `brew install ffmpeg`, 또는 `config.json`에 `"ffmpeg"` 경로 |
| `config.json "ffmpeg"/"blender": … is inside a shared folder` | 그 프로그램을 공유 폴더 밖으로 옮기기 |
| `blender: off — …` | 뒤에 나오는 이유를 보고 `BLENDER.md` 「켜졌는지 확인」의 표 |
| 컨테이너의 `blender_mcp.mjs`가 `in a container Blender runs only on the host`라며 멈춤 | 서버가 꺼져 있거나 호스트의 Blender가 꺼져 있습니다. 메시지 앞부분에 어느 쪽인지 나옵니다. 서버는 3-5, Blender는 `BLENDER.md` |
| 컨테이너의 `tts.mjs`가 `the host's ffmpeg could not make narration.mp3`라며 멈춤 | 서버 터미널에 나온 이유를 확인하고 tts.mjs를 다시 실행합니다. 녹음한 음성은 저장되어 있어 다시 요금이 들지 않습니다 |
| `render: off — no …/motion-render-venv/bin/python` | Mac에 render.py 가상환경이 없습니다. 3-3 → 서버 다시 켜기 |
| 서버 시작 화면의 `shared:`가 비었거나 컨테이너 연결(3-6)이 공유 폴더를 찾지 못함 | `config.json`의 `shared`가 Docker가 실제로 연결한 Mac 폴더인지 확인(1장의 `<Mac 공유 폴더>` 확인 방법) |
| `blender: … measure again` | macOS나 Blender가 바뀌었습니다. Blender 측정 → 서버 다시 켜기 |

## 7. 파일 위치

| 무엇 | 위치 (Mac) |
|---|---|
| 스킬 원본의 서버 코드 | `<Mac 공유 폴더>/script-to-motion/scripts/host` |
| 설치본(실제로 켜는 것) | `~/Library/Application Support/script-to-motion/host` |
| 설정 | 설치본의 `config.json` |
| Blender 측정 결과 | 설치본의 `blender-grants.json` |
| Cycles 커널 캐시 (지워도 됨) | `~/Library/Caches/script-to-motion/blender` |
| Blender 셰이더 캐시 (지워도 됨) | `$(getconf DARWIN_USER_CACHE_DIR)org.blenderfoundation.blender` |
| Chrome 샌드박스 시험 파일 (켤 때 잠깐 생기고 지워짐) | `~/Library/Caches/script-to-motion/browser-check` |
| Chrome 샌드박스 프로필과 실행기 (켜져 있는 동안만) | 임시 폴더의 `host-browser-…` |
| 컨테이너의 연결 기록 | 컨테이너의 `~/.cache/motion-video-deps/remote-browser.json` |

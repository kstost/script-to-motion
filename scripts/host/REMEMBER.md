# 호스트 서버: 기억해 둘 것 (Mac)

설치와 구동 방법 전체는 `INSTALL.md`, Blender는 `BLENDER.md`에 있습니다. 이 문서는 평소에 지켜야 할 것만 모았습니다.

## 절대 하지 말 것

- **Mac에서 Blender를 직접 열지 않습니다.** 앱 더블클릭, Finder에서 `.blend` 더블클릭, 터미널에서 실행하는 것 모두
  해당합니다.
  - 이유: 샌드박스 안의 Blender와 직접 연 Blender가 같은 셰이더 캐시 폴더를 씁니다. 샌드박스 안의 스크립트가 거기 남긴
    파일을 직접 연 Blender가 읽게 됩니다.
  - 꼭 열어야 하면 먼저 그 폴더를 지웁니다(Blender가 다시 만듭니다):
    ```bash
    rm -rf "$(getconf DARWIN_USER_CACHE_DIR)org.blenderfoundation.blender"
    ```
- **호스트 서버를 공유 폴더 안의 사본으로 켜지 않습니다.** 항상 설치본(`~/Library/Application Support/script-to-motion/host`)
  으로 켭니다. 공유 폴더 안에서 켜면 서버가 거부합니다.
- **Blender, ffmpeg, Chrome을 공유 폴더 안에 두지 않습니다.** 컨테이너가 바꿔치기할 수 있어서 서버가 거부합니다.
- **공유 폴더의 `.host-server-token` 파일을 다른 곳에 옮기거나 알려 주지 않습니다.** 이 값이 있으면 서버를 쓸 수 있습니다.
  서버를 다시 켜면 새 값으로 바뀝니다.

## 서버 켜기

```bash
node "$HOME/Library/Application Support/script-to-motion/host/host-server.mjs"
```

- 컨테이너에서 브라우저, ffmpeg, Blender를 쓰려면 이 서버가 켜져 있어야 합니다. 꺼져 있으면 도구들이 멈추고 켜는 방법을
  알려 줍니다.
- 켤 때 나오는 `browser:` 줄이 `sandbox checked and holding`이고 `WebGL`에 `Metal`이 보이면 정상입니다. Chrome이
  샌드박스 안에서 홈 폴더를 읽지 못하는지 켤 때마다 시험합니다. 막지 못하면 서버가 켜지지 않습니다.
- 켤 때 나오는 `blender:` 줄이 `GPU (Metal: …) · 6 measured grant(s)`면 정상입니다. `off`면 그 뒤에 이유가 나옵니다.
- 서버를 다시 켜면 토큰이 바뀝니다. 컨테이너 도구들은 공유 폴더의 토큰 파일을 요청마다 새로 읽으므로 따로 할 일은
  없습니다.

## 이럴 때 할 일

| 언제 | 할 일 |
|---|---|
| 스킬의 `scripts/host` 파일이 바뀌었을 때 | `cd <스킬>/scripts/host && node install.mjs` → 서버를 Ctrl+C로 끄고 다시 켜기 |
| macOS를 업데이트했을 때 | Blender 측정(아래) → 서버 다시 켜기 |
| Blender를 새로 설치했거나 버전을 바꿨을 때 | 스킬이 맞춰 둔 버전(지금 5.1.2)인지 확인 → 직접 한 번 열어야 하면 먼저 캐시 폴더 지우기 → 측정 → 서버 다시 켜기 |
| ffmpeg를 업그레이드했을 때(brew) | 서버 다시 켜기 |
| 컨테이너를 새로 만들었을 때 | 컨테이너에서 한 번: `node <스킬>/scripts/setup_browser.mjs --remote ws://host.docker.internal:47801/pw` |
| 서버 시작 줄에 `blender: off — … measure again`이 나올 때 | Blender 측정 → 서버 다시 켜기 |

`<스킬>`은 컨테이너 안의 스킬 폴더입니다(예: `/shared/script-to-motion` 또는 `~/.claude/skills/script-to-motion`). Mac에서는
`<Mac 공유 폴더>/script-to-motion`이며, `<Mac 공유 폴더>`는 Docker가 컨테이너에 연결해 둔 Mac 폴더로 사람마다 다릅니다.

## Blender 측정

```bash
node "$HOME/Library/Application Support/script-to-motion/host/blender-measure.mjs"
```

- Blender가 샌드박스 안에서 GPU로 렌더하는 데 꼭 필요한 권한을 찾아 `blender-grants.json`에 저장합니다.
- M3 Pro에서 약 26분 걸렸습니다(실행 135번). 실행하다 죽는 시험이 있어서 "quit unexpectedly" 창이 뜰 수 있는데, 닫으면
  됩니다. Ctrl+C로 멈추면 아무것도 저장하지 않습니다.
- 끝나면 서버를 다시 켭니다.
- 결과가 느린지 보려면 `--speed`를 붙여 실행합니다(1분 이내, 아무것도 바꾸지 않음).

## 지워도 되는 폴더

지우면 처음 GPU 렌더가 한 번 느려지는 것 말고는 문제없습니다.

- Cycles 커널 캐시: `~/Library/Caches/script-to-motion/blender`
- Blender 셰이더 캐시: `$(getconf DARWIN_USER_CACHE_DIR)org.blenderfoundation.blender`

## 지금 이 Mac의 상태 (2026-11-26)

- M3 Pro, macOS 27.0.1, Blender 5.1.2(`/Applications`), ffmpeg 9.0.2(VideoToolbox).
- 측정된 권한 6개: `MTLCompilerService`, `opendirectoryd.membership`, `AGXDeviceUserClient`, `IOSurfaceRootUserClient`,
  `/var`와 사용자 캐시 폴더의 메타데이터.
- 시험 에셋(960×540, 128샘플): GPU 렌더 3.4~5.0초, 컨테이너에서 요청하고 결과를 받기까지 5.2~7.9초.

# 호스트 서버에서 Blender 쓰기 (Mac)

컨테이너 안의 `blender_mcp.mjs run`은 호스트에 Blender가 켜져 있으면 에셋 스크립트(`assets3d/<이름>.py`)를 호스트로
보냅니다. 호스트 서버가 Mac의 Blender를 샌드박스 안에서 실행합니다. 이 문서는 Mac에 Blender를 설치하고 호스트 서버가
쓰게 하는 방법입니다.

## 필요한 것

- **Blender 5.1.2**: 스킬이 맞춰 둔 버전입니다(`scripts/setup_blender.mjs`). 다른 버전이면 `blender_mcp.mjs`가 버전이
  다르다고 경고합니다.
- **Apple 실리콘 Mac**: Blender 5.1의 Mac용 파일은 Apple 실리콘(arm64)용뿐입니다. Intel Mac에서는 호스트 Blender를 쓸 수
  없고, Blender는 컨테이너에서 돕니다.
- **Blender MCP는 필요 없습니다.** 호스트 서버는 Blender를 명령줄로 실행합니다(아래 「호스트 서버가 Blender를 실행하는
  방식」). MCP 애드온은 켜 둔 Blender가 소켓으로 들어오는 Python 코드를 그대로 실행하는 통로라서, Mac에 설치하면
  샌드박스 밖에서 코드를 받는 길이 하나 생깁니다. 설치하지 마세요.

## 설치

1. **내려받기**: <https://download.blender.org/release/Blender5.1/> 에서 `blender-5.1.2-macos-arm64.dmg`를 받습니다.
2. **(선택) 파일 확인**: 같은 폴더의 `blender-5.1.2.sha256`에 적힌 값과 비교합니다.
   ```bash
   curl -s https://download.blender.org/release/Blender5.1/blender-5.1.2.sha256 | grep macos-arm64
   shasum -a 256 ~/Downloads/blender-5.1.2-macos-arm64.dmg
   ```
   두 줄의 64자리 값이 같아야 합니다.
3. **설치**: dmg를 열고 `Blender.app`을 **Applications** 폴더로 끌어다 놓습니다.
   - 공유 폴더(컨테이너와 함께 쓰는 폴더) 안에는 두지 마세요. 컨테이너가 그 안의 파일을 바꿀 수 있어서, 호스트 서버는 공유
     폴더 안의 Blender를 거부하고 켜지지 않습니다.
4. **한 번 직접 열기**: Applications에서 Blender를 더블클릭하고, "인터넷에서 받은 앱" 확인 창이 뜨면 **열기**를 누릅니다.
   열리면 바로 닫아도 됩니다.
   - 인터넷에서 받은 앱은 처음 실행할 때 macOS가 확인 창을 띄울 수 있습니다. 호스트 서버는 Blender를 창 없이 실행하므로,
     그때 확인 창이 뜨면 거기서 멈출 수 있습니다. 미리 한 번 열어 두면 이 확인이 끝나 있습니다.
5. **config.json 확인**: 설치된 호스트 서버의 `config.json`에 Blender 경로가 있어야 합니다.
   - 위치: `~/Library/Application Support/script-to-motion/host/config.json` (`install.mjs`가 만든 것. 스킬 폴더의
     `scripts/host/config.json`이 아닙니다)
   - 내용: `"blender": "/Applications/Blender.app/Contents/MacOS/Blender"`
6. **호스트 서버 다시 켜기**: 켜져 있는 서버를 Ctrl+C로 끄고 다시 켭니다.
   ```bash
   node "$HOME/Library/Application Support/script-to-motion/host/host-server.mjs"
   ```

## 켜졌는지 확인

서버는 시작할 때 Blender로 시험 스크립트를 한 번 샌드박스 안에서 돌립니다. 시험 스크립트가 다음 다섯 가지를 해 보고, 결과가
모두 기대대로일 때만 Blender 작업을 받습니다.

| 시험 | 기대하는 결과 |
|---|---|
| 프로젝트의 `assets3d/`에 쓰기 | 된다 |
| 그 밖의 폴더에 쓰기 | 막힌다 |
| 홈 폴더 목록 보기 | 막힌다 |
| 네트워크 연결 | 막힌다 |
| 다른 프로그램 실행 | 막힌다 |

시작 화면의 `blender:` 줄에서 결과를 봅니다.

- 성공: `blender: 5.1.2 · sandbox checked and holding (no network, no GPU, no other program, writes only assets3d/ and screenshots/blender/)`
- 꺼짐: `blender: off — <이유>`. 자주 나오는 이유:

  | 이유 | 할 일 |
  |---|---|
  | `ENOENT: no such file or directory, lstat '/Applications/Blender.app'` | Blender가 그 경로에 없습니다. 설치 3단계, 또는 config.json의 경로를 확인하세요 |
  | `no Blender configured (config.json "blender")` | config.json에 `"blender"`가 없습니다(설치 5단계) |
  | `Blender did not run in the sandbox …` | 4단계(한 번 직접 열기)를 했는지 확인하고 서버를 다시 켜세요 |
  | `/usr/bin/sandbox-exec is missing` / `the sandbox did not hold as expected` | 이 macOS에서는 샌드박스를 믿을 수 없습니다. Blender는 컨테이너에서 돕니다(아래) |

  Blender가 공유 폴더 안에 있으면 `off`로 나오지 않고 서버 자체가 켜지지 않습니다(`config.json "blender": … is inside a
  shared folder`). Applications로 옮기세요.

  꺼져 있어도 다른 기능(브라우저, ffmpeg)은 그대로 됩니다. 컨테이너에서는 `blender_mcp.mjs`가 Blender를 컨테이너 안에서
  돌립니다.

컨테이너에서도 확인할 수 있습니다: 호스트 서버의 `/config`에서 `blender`가 버전으로 나오면 켜진 것이고, `null`이면
`blenderWhy`에 이유가 나옵니다.

## 호스트 서버가 Blender를 실행하는 방식

셸을 거치지 않고, 스크립트마다 아래 명령을 인자 목록으로 넘겨 새 Blender를 하나 띄웁니다(`blender.mjs`). Blender는
한 번에 하나씩만 실행합니다.

```
/usr/bin/sandbox-exec -D PROJECT=… -D TMP=… (허용할 경로들) -f profile.sb \
  /Applications/Blender.app/Contents/MacOS/Blender \
    -b --factory-startup --python-exit-code 1 [모델.blend] --python run.py -- --cycles-device CPU
```

- **`sandbox-exec … -f profile.sb`**: 기본은 모두 막고 필요한 것만 엽니다.
  - 실행: Blender 실행 파일만
  - 읽기: Blender 앱, 시스템 라이브러리, 프로젝트, 이번 실행용 임시 폴더
  - 쓰기: 프로젝트의 `assets3d/`와 `screenshots/blender/`, 임시 폴더
  - 네트워크와 GPU: 막힘
- **`-b`**: 창 없이 실행합니다.
- **`--factory-startup`**: 사용자 설정과 애드온을 불러오지 않습니다.
- **`--python run.py`**: 서버가 임시 폴더에 만든 파일을 실행합니다. 이 파일은 `PROJECT` 경로, 에셋 스크립트 본문, 그리고
  스크립트의 `result`를 결과 파일에 JSON으로 쓰는 몇 줄로 되어 있습니다.
- **`--python-exit-code 1`**: 스크립트에서 오류가 나면 실패 코드로 끝납니다.
- **`--cycles-device CPU`**: GPU가 막혀 있으므로 Cycles를 CPU로 렌더합니다. Rosetta 없이 Apple 실리콘에서 바로 돕니다.
- **환경 변수**: `HOME`과 Blender 설정 폴더가 모두 임시 폴더를 가리킵니다. Mac에 있는 실제 Blender 설정은 건드리지 않습니다.

컨테이너는 결과로 종료 코드, `result`, Blender의 출력(stdout, stderr), 샌드박스가 막은 동작 목록(`denied`)을 받습니다.
MCP 세션이 없으므로 `blender_mcp.mjs`의 `start`, `stop`, `call`, `tools`는 호스트에서는 쓰지 않습니다.
자세한 내용: 스킬의 `references/blender-mcp.md` §10b.

## 업데이트할 때

- **macOS를 업데이트한 뒤**: 호스트 서버를 다시 켜세요. 시작할 때 샌드박스 시험이 다시 돕니다.
- **Blender 버전을 바꿀 때**: 스킬이 맞춰 둔 버전(`scripts/setup_blender.mjs`)과 같은 버전을 설치하고 서버를 다시 켜세요.
- **Homebrew(`brew install --cask blender`)**: 최신 버전이 설치되어 스킬이 맞춰 둔 버전과 다를 수 있습니다. 위의 공식 파일을
  권합니다.
- `sandbox-exec`는 Apple이 사용을 권하지 않는(deprecated) 도구입니다. 지금은 동작하지만 나중에 없어지거나 제대로 막지 못하게
  되면, 시작 시험에서 걸려 Blender 작업이 꺼집니다. 샌드박스 없이 Blender를 실행하는 일은 없습니다.

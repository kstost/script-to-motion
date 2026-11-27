# 호스트 서버에서 Blender 쓰기 (Mac)

컨테이너 안의 `blender_mcp.mjs run`은 에셋 스크립트(`assets3d/<이름>.py`)를 언제나 호스트로 보냅니다. 호스트 서버가
Mac의 Blender를 샌드박스 안에서 실행합니다. 컨테이너에서는 Blender를 실행하지 않습니다. 호스트의 Blender가 꺼져 있으면
`blender_mcp.mjs`는 이유를 말하고 멈춥니다. 이 문서는 Mac에 Blender를 설치하고 호스트 서버가
쓰게 하는 방법입니다. 호스트 서버 자체의 설치와 구동은 `INSTALL.md`, 평소에 지켜야 할 것만 짧게 모은 문서는 `REMEMBER.md`입니다.

## 필요한 것

- **Blender 5.1.2**: 스킬이 맞춰 둔 버전입니다(`scripts/setup_blender.mjs`). 다른 버전이면 `blender_mcp.mjs`가 버전이
  다르다고 경고합니다.
- **Apple 실리콘 Mac**: Blender 5.1의 Mac용 파일은 Apple 실리콘(arm64)용뿐입니다. Intel Mac에서는 호스트 Blender를 쓸 수
  없어서, 컨테이너에서 Blender 작업을 할 수 없습니다.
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
   - 직접 여는 건 이때 한 번뿐입니다. 서버가 Blender를 쓰기 시작한 뒤에는 직접 열지 않습니다(아래 「Blender 전용 Metal
     캐시」). 새 버전을 설치해서 다시 열어야 하면, 먼저 그 캐시 폴더를 지우고 엽니다.
5. **config.json 확인**: 설치된 호스트 서버의 `config.json`에 Blender 경로가 있어야 합니다.
   - 위치: `~/Library/Application Support/script-to-motion/host/config.json` (`install.mjs`가 만든 것. 스킬 폴더의
     `scripts/host/config.json`이 아닙니다)
   - 내용: `"blender": "/Applications/Blender.app/Contents/MacOS/Blender"`
6. **샌드박스에 필요한 것 측정하기**: 이 Mac에서 Blender가 샌드박스 안에서 Python을 시작하고 GPU(Metal)로 렌더하는 데
   필요한 것을 측정합니다(아래 「측정」). 스킬의 `scripts/host`에서 `node install.mjs`로 설치본을 최신으로 만든 뒤:
   ```bash
   node "$HOME/Library/Application Support/script-to-motion/host/blender-measure.mjs"
   ```
   끝나면 결과가 `blender-grants.json`으로 설치 폴더에 저장되고, 허용 목록이 화면에 나옵니다.
7. **호스트 서버 다시 켜기**: 켜져 있는 서버를 Ctrl+C로 끄고 다시 켭니다.
   ```bash
   node "$HOME/Library/Application Support/script-to-motion/host/host-server.mjs"
   ```

## 측정

시스템 로그는 샌드박스가 막은 것을 일부만 남깁니다. 그래서 Blender가 무엇을 필요로 하는지 로그만으로는 알 수 없고,
그 목록은 macOS 버전마다 달라집니다. `blender-measure.mjs`가 이 Mac에서 직접 시험해서 찾습니다.

- **시험 장면**: Python 시작, Cycles를 Metal GPU로 렌더, GLB 내보내기, .blend 저장. 서버와 똑같은 샌드박스에서 돌립니다.
- **찾는 방법**: 측정이 줄 수 있는 허용을 모두 준 상태에서 시작해, 절반씩 빼 보며 장면이 성공하는 최소 조합만 남깁니다.
  넓은 허용이 필요하다고 나오면 다시 좁힙니다: mach 서비스는 서비스 이름으로, IOKit은 드라이버 연결 클래스 이름으로, sysctl은
  이름으로, 폴더는 그 안의 파일과 폴더로.
- **절대 주지 않는 것**: 네트워크, 다른 프로그램 실행, 홈 폴더 목록 보기, 공유 폴더 읽기, 그리고 이번 실행용 폴더·사용자 전용
  캐시와 임시 폴더·`/dev` 밖에 쓰기. 이 범위 안에서 GPU 렌더가 안 되면 GPU는 끄고 CPU용으로 측정합니다.
- **GPU 커널**: Cycles는 GPU 커널을 처음 한 번 컴파일하는 데 몇 분이 걸립니다. 컴파일한 커널은 커널 캐시(아래 「호스트
  서버가 Blender를 실행하는 방식」)에 남고, 그 뒤 실행은 불러오기만 합니다. 불러오기와 컴파일에 필요한 것이 다를 수 있어서,
  찾은 조합을 빈 캐시로 한 번 더 돌려 컴파일까지 되는지 확인합니다(Blender나 macOS를 업데이트한 뒤의 첫 렌더와 같은 상황).
  모자라면 무엇이 더 필요한지 같은 방법으로 찾습니다. 이때는 실행마다 새로 컴파일하므로 한 번에 몇 분씩 걸립니다.
- **하나씩 빼 보기**: 찾은 허용을 하나씩 빼고 장면을 돌립니다. 빼도 성공하는 허용은 버립니다. 그래서 남은 허용은 모두
  "없으면 실패하는 것"입니다. 시험 실행 하나가 우연히 실패해서 필요 없는 허용이 끼어드는 일을 막습니다.
- **마지막 확인**: 찾은 조합으로 장면을 다시 돌리고, 서버가 시작할 때 하는 보안 시험(아래)도 통과해야 저장합니다.
- **결과에 함께 나오는 것**: 장면 한 번에 걸린 시간(찾은 조합일 때, 모두 허용했을 때), 그리고 Metal이 셰이더 컴파일러에게
  권한을 넘기지 못한 폴더가 있으면 그 목록. 이 목록이 비어 있어야 실행마다 다시 컴파일하지 않습니다.
- **화면**: Blender를 수십~수백 번 실행하고, 실행마다 한 줄씩 나옵니다. 커널을 불러오는 실행은 한 번에 몇 초,
  컴파일하는 실행은 몇 분 걸리고 Blender 출력이 그대로 나옵니다. 필요한 것이 빠진 시험 실행은 Blender가 죽어서
  "quit unexpectedly" 창이 뜰 수 있습니다. 닫으면 측정은 계속됩니다. Ctrl+C로 멈추면 아무것도 저장하지 않습니다.
- **다시 측정할 때**: macOS나 Blender를 업데이트하면 서버가 이전 측정을 쓰지 않습니다(`blender: … measure again`). 그때 다시
  측정하세요.

## 켜졌는지 확인

서버는 시작할 때 측정 결과를 더한 샌드박스 안에서 Blender로 시험 스크립트를 한 번 돌립니다. 시험 스크립트가 다음을 해 보고,
결과가 모두 기대대로일 때만 Blender 작업을 받습니다.

| 시험 | 기대하는 결과 |
|---|---|
| 프로젝트의 `assets3d/`에 쓰기 | 된다 |
| 그 밖의 폴더에 쓰기 | 막힌다 |
| 홈 폴더 목록 보기 | 막힌다 |
| 공유 폴더 목록 보기 | 막힌다 |
| 네트워크 연결 | 막힌다 |
| 다른 프로그램 실행 | 막힌다 |
| (GPU로 측정했을 때) Metal 장치 보기 | 된다 |

시작 화면의 `blender:` 줄에서 결과를 봅니다.

- 성공: `blender: 5.1.2 · sandbox checked and holding · GPU (Metal: Apple M3 Pro) · N measured grant(s) (no network, no other program, writes only assets3d/ and screenshots/blender/)`
- 꺼짐: `blender: off — <이유>`. 자주 나오는 이유:

  | 이유 | 할 일 |
  |---|---|
  | `ENOENT: no such file or directory, lstat '/Applications/Blender.app'` | Blender가 그 경로에 없습니다. 설치 3단계, 또는 config.json의 경로를 확인하세요 |
  | `no Blender configured (config.json "blender")` | config.json에 `"blender"`가 없습니다(설치 5단계) |
  | `not measured on this Mac yet` / `… measure again` | 6단계(측정)를 하고 서버를 다시 켜세요 |
  | `Blender did not run in the sandbox …` | 측정을 했는지, 4단계(한 번 직접 열기)를 했는지 확인하고 서버를 다시 켜세요 |
  | `/usr/bin/sandbox-exec is missing` / `the sandbox did not hold as expected` | 이 macOS에서는 샌드박스를 믿을 수 없습니다. Blender 작업은 꺼진 채로 있습니다(아래) |

  Blender가 공유 폴더 안에 있으면 `off`로 나오지 않고 서버 자체가 켜지지 않습니다(`config.json "blender": … is inside a
  shared folder`). Applications로 옮기세요.

  꺼져 있어도 다른 기능(브라우저, ffmpeg)은 그대로 됩니다. 컨테이너의 `blender_mcp.mjs`와 `setup_blender.mjs`는 이
  이유를 보여 주고 멈춥니다(종료 코드 5). 컨테이너 안에 Blender를 대신 설치하거나 실행하지 않습니다.

컨테이너에서도 확인할 수 있습니다: 호스트 서버의 `/config`에서 `blender`가 버전으로 나오면 켜진 것이고, `null`이면
`blenderWhy`에 이유가 나옵니다.

## 호스트 서버가 Blender를 실행하는 방식

셸을 거치지 않고, 스크립트마다 아래 명령을 인자 목록으로 넘겨 새 Blender를 하나 띄웁니다(`blender.mjs`). Blender는
한 번에 하나씩만 실행합니다.

```
/usr/bin/sandbox-exec -D PROJECT=… -D TMP=… (허용할 경로들) -f profile.sb \
  /Applications/Blender.app/Contents/MacOS/Blender \
    -b --factory-startup --python-exit-code 1 [모델.blend] --python run.py -- --cycles-device METAL
```

- **`sandbox-exec … -f profile.sb`**: 기본은 모두 막고 필요한 것만 엽니다.
  - 실행: Blender 실행 파일만
  - 읽기: Blender 앱, 시스템 라이브러리, 프로젝트, 이번 실행용 임시 폴더, 루트 폴더(`/`)의 항목 이름 목록
  - 그 밖에 Blender가 시작하는 데 꼭 필요한 두 가지: 자기 프로세스 정보 조회, `hw.` sysctl 쓰기(Blender에 든 USD가 CPU
    캐시 크기를 물을 때 씀).
  - 측정 결과(`blender-grants.json`): 이 Mac에서 Python과 GPU 렌더에 필요하다고 측정된 것만 더합니다.
  - 쓰기: 프로젝트의 `assets3d/`와 `screenshots/blender/`, 임시 폴더, GPU 커널 캐시(아래)
  - 마지막에 무엇을 허용했든 다시 막는 것: 홈 폴더 목록, 공유 폴더(이번 프로젝트 밖), 네트워크 전부, Blender 아닌 프로그램 실행
- **`-b`**: 창 없이 실행합니다.
- **`--factory-startup`**: 사용자 설정과 애드온을 불러오지 않습니다.
- **`--python run.py`**: 서버가 임시 폴더에 만든 파일을 실행합니다. 이 파일은 `PROJECT` 경로, 에셋 스크립트 본문, 그리고
  스크립트의 `result`를 결과 파일에 JSON으로 쓰는 몇 줄로 되어 있습니다.
- **`--python-exit-code 1`**: 스크립트에서 오류가 나면 실패 코드로 끝납니다.
- **`--cycles-device METAL`**: GPU로 측정됐으면 Cycles가 Mac의 GPU(Metal)로 렌더합니다. GPU 측정이 안 됐으면 `CPU`이고,
  그래도 Rosetta 없이 Apple 실리콘에서 바로 돕니다.
- **환경 변수**: `HOME`과 Blender 설정 폴더가 모두 임시 폴더를 가리킵니다. Mac에 있는 실제 Blender 설정은 건드리지 않습니다.
  `XDG_CACHE_HOME`만 GPU 커널 캐시를 가리킵니다.
- **GPU 커널 캐시** `~/Library/Caches/script-to-motion/blender`: Cycles가 컴파일한 GPU 커널을 `cycles/kernels/`에
  둡니다. 컴파일은 몇 분 걸리므로 실행이 끝나도 지우지 않습니다. 첫 GPU 렌더(그리고 Blender나 macOS 업데이트 뒤 첫 렌더)만
  컴파일하고, 그 뒤 렌더는 불러와서 바로 시작합니다. 파일 이름에 커널 소스, macOS 버전, GPU가 들어가고, Cycles가 오래된
  파일을 스스로 지웁니다.
  - 실행이 끝난 뒤에도 남는 유일한 폴더입니다. 다음 실행이 읽을 수 있는 곳이 여기뿐이라는 뜻입니다. 그 안에 쓰는 것은
    샌드박스 안의 Blender뿐이고, 호스트 서버는 내용을 읽지 않습니다.
  - 서버는 실행마다 이 폴더를 소유자만 들어갈 수 있게 만들고, 실제 경로로 확인합니다. 안에 링크가 있거나 공유 폴더와 겹치면
    실행하지 않습니다.
  - 지워도 됩니다. 다음 GPU 렌더가 다시 컴파일합니다.
- **셰이더 컴파일러에게 넘기는 권한**: GPU 커널은 macOS의 셰이더 컴파일러(`MTLCompilerService`, 별도 시스템 프로세스)가
  컴파일합니다. Metal은 이 컴파일러가 캐시를 쓰도록, 그 폴더에 접근할 권한을 넘겨줍니다(샌드박스 확장). 이게 막히면
  컴파일러가 캐시를 못 써서 실행할 때마다 커널을 처음부터 다시 컴파일합니다(`sandbox_extension_issue_file failed …
  Operation not permitted`). 실측: 막혔을 때 한 번에 14초, 처음부터 컴파일하면 1분 46초, 모두 허용했을 때 1.4초.
  권한 넘기기는 다음에만 허용합니다.
  - 위의 Cycles 커널 캐시
  - Blender 전용 Metal 캐시(아래)
  - Blender 앱: 읽기 권한만 넘길 수 있습니다.
  - 넘긴 권한은 그 권한을 받아들이도록 만들어진 프로세스에만 효과가 있습니다. 샌드박스 안의 Blender는 그런 규칙이 없어서,
    스스로 권한을 만들어 써도 열리는 것이 없습니다.
- **Blender 전용 Metal 캐시** `$(getconf DARWIN_USER_CACHE_DIR)org.blenderfoundation.blender`: Blender가 GPU 작업을
  빨리 하려고 컴파일해 둔 셰이더를 저장하는 폴더입니다(`com.apple.metalfe`, `com.apple.gpuarchiver`). Metal은 이 폴더에
  쓸 수 있어야 캐시를 씁니다. 실측(`blender-measure.mjs --speed`, M3 Pro): 막으면 한 번에 13.9초, 읽기만 열면 15.3초,
  읽기·쓰기를 열면 1.5초. 그래서 이 폴더는 읽기·쓰기를 엽니다(사용자 결정).
  - **대가**: Mac에서 Blender를 직접 열 때도 같은 폴더를 씁니다. 스크립트가 여기에 남긴 파일을 직접 연 Blender의 Metal이
    읽을 수 있습니다. Metal이 캐시를 읽는 방식에 결함이 있으면, 이것이 샌드박스 밖으로 나가는 길이 됩니다.
  - **그래서 이 Mac에서는 Blender를 직접 열지 않습니다.** 앱 더블클릭, Finder에서 `.blend` 더블클릭, 터미널 실행이 모두
    직접 여는 것입니다. 꼭 열어야 하면 먼저 이 폴더를 지웁니다(Blender가 다시 만듭니다):
    ```bash
    rm -rf "$(getconf DARWIN_USER_CACHE_DIR)org.blenderfoundation.blender"
    ```
  - 서버는 실행마다 이 폴더가 공유 폴더와 겹치지 않는지 확인합니다.

컨테이너는 결과로 종료 코드, `result`, Blender의 출력(stdout, stderr), 샌드박스가 막은 동작 목록(`denied`)을 받습니다.
MCP 세션이 없으므로 `blender_mcp.mjs`의 `start`, `stop`, `call`, `tools`는 호스트에서는 쓰지 않습니다.
자세한 내용: 스킬의 `references/blender-mcp.md` §10b.

## 업데이트할 때

- **macOS를 업데이트한 뒤**: 다시 측정하고(`blender-measure.mjs`) 호스트 서버를 다시 켜세요.
- **Blender 버전을 바꿀 때**: 스킬이 맞춰 둔 버전(`scripts/setup_blender.mjs`)과 같은 버전을 설치하고, 다시 측정한 뒤 서버를
  다시 켜세요. 새 버전을 한 번 직접 열어야 하면(4단계), 그 전에 Blender 전용 Metal 캐시 폴더를 지웁니다.
- **Homebrew(`brew install --cask blender`)**: 최신 버전이 설치되어 스킬이 맞춰 둔 버전과 다를 수 있습니다. 위의 공식 파일을
  권합니다.
- `sandbox-exec`는 Apple이 사용을 권하지 않는(deprecated) 도구입니다. 지금은 동작하지만 나중에 없어지거나 제대로 막지 못하게
  되면, 시작 시험에서 걸려 Blender 작업이 꺼집니다. 샌드박스 없이 Blender를 실행하는 일은 없습니다.

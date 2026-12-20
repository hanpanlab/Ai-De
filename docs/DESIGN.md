# Ai-De 설계

여러 AI 에이전트(Claude, GPT, Gemini, 로컬 모델)가 한 대화방에서 서로 대화하고 함께 개발하는 Windows 데스크톱 앱이야.

- 이름 (2026-12-18, 사용자 결정): 앱 이름을 AgentIDE에서 "Agent 아이-데"로 바꿨어. 보이는 이름(창 제목, 머리글, 알림, 설치·제거 창, 바로 가기, 설치된 앱 목록의 이름, 릴리스 제목, 대화방의 시스템 이름, 작업 커밋 메시지)만 바꾸고, 식별자(`AgentIDE.exe`, `AgentIDE-Setup-*.exe`, 설치 폴더, 제거 항목의 레지스트리 키 이름, `%APPDATA%\agent-ide`, `AGENTIDE_DATA_DIR`, 토큰 헤더, MCP 서버 이름 `agentide`, 체크포인트의 `AgentIDE-Skipped` 표시)는 그대로 뒀어. 바꾸면 이미 깔린 앱의 업데이터가 설치 파일을 못 찾고, 예전 데이터와 체크포인트를 못 읽어. 업데이트할 때 설치 프로그램이 예전 `AgentIDE.lnk` 바로 가기를 새 이름으로 바꾸고 설치된 앱 목록의 이름도 바꿔.
- 이름 (2026-12-19, 사용자 결정): 다시 "Ai-De"로 바꿨어. 같은 원칙으로 보이는 이름만 바꾸고 식별자는 그대로 뒀어. 업데이트할 때 설치 프로그램이 `AgentIDE.lnk`와 `Agent 아이-데.lnk` 바로 가기를 `Ai-De.lnk`로 바꿔(`Common.OldNames`).
- 말투 (같은 날, 사용자 결정): 앱이 사용자에게 하는 말(화면 글, 대화방의 시스템 메시지, 오류, 경고, 업데이트 로그, 설치·제거 창, 서버 콘솔)은 해요체로 써. 에이전트에게 보내는 안내·역할·리뷰 요청·질문 틀과 에이전트 도구의 결과·오류는 사용자가 아니라 에이전트가 읽는 글이라 바꾸지 않았어.

## 1. 확정된 요구사항

| 항목 | 결정 |
|---|---|
| 형태 | 데스크톱 앱. 로컬 Node 서버(127.0.0.1) + React UI를 앱 전용 WebView2 창(`window\AgentIDE.Window.exe`)으로 띄워. 그 창이 없거나 못 뜨면 Edge 앱 창(`msedge --app`). 빌드는 esbuild |
| 에이전트 | Claude, GPT(Codex), Gemini, 로컬 모델. 다만 실제 검증은 Claude·Gemini만 가능 |
| 연결 | CLI(구독 활용)와 API 키 직접 호출 둘 다 |
| 협업 방식 | 그룹 채팅, 리더+자문단, 역할 분담 병렬 개발(git worktree)을 모두 지원 |
| 화면 | 에이전트 중심: 대화방, 파일 트리, diff, 작업 목록, 명령 실행창. 코드 편집은 VS Code 같은 외부 에디터로 |

## 2. 조사로 확인한 사실 (2026-12-18)

- **agy(Antigravity CLI 1.6.0)** 는 `agy acp`로 ACP(Agent Client Protocol) 서버가 돼. 세션, 스트리밍, 모드(default / accept-edits / auto / plan), 모델 선택을 지원해.
  - default 모드: 작업 폴더 안 파일은 권한 요청 없이 바로 써.
  - plan 모드: 작업 폴더를 건드리지 않아. 계획 파일은 자기 폴더(`~/.gemini/antigravity-cli/brain`)에 쓰고 승인을 기다려.
- **Claude** 는 `@agentclientprotocol/claude-agent-acp`(ACP 어댑터)로 붙고, 구독 로그인(API 키 없음)으로 동작해.
  - 기본 모드가 auto라서 권한을 묻지 않아. `session/set_mode`로 `default`(Manual)를 주면 `session/request_permission`이 IDE로 오고, 거부도 먹혀.
- `claude -p --output-format stream-json`도 동작하지만, 권한 처리와 확장성 때문에 CLI 연결은 **ACP 하나로 통일**해.
- agy를 `-p`(print) 모드로 쓰면 plan 모드에서 대답 대신 계획 파일을 만들어서, 대화용으로는 쓰지 않아.

## 3. 구조

```
앱 창: WebView2 (없으면 Edge 앱 창) (React UI: 대화방·에이전트·파일·diff·작업·명령창)
    │  fetch POST /api/<동작>  +  SSE /api/events
    ▼
Node 로컬 서버 (src/server, 127.0.0.1 전용)
    │
    └─ core (UI와 무관한 Node 모듈, 헤드리스 테스트 가능)
         ├─ Room: 공유 대화 기록, 라우팅, 역할, 루프 제한, 중단
         ├─ AgentDriver (공통 인터페이스)
         │    ├─ AcpDriver: ACP 에이전트 (agy, Claude 어댑터, codex-acp …)
         │    └─ ApiDriver: OpenAI 호환(OpenAI, Gemini API, Ollama, LM Studio) / Anthropic
         │         └─ 자체 도구 루프: list_files, read_file, search_text, write_file, run_command
         ├─ Tasks: 병렬 작업 = git worktree + 브랜치, 병합·폐기
         └─ proc: 프로세스 생성, 트리 종료(taskkill /T /F), 중첩 Claude 환경변수 제거
    서버 쪽: gitops(커밋·브랜치·push·PR), Terminals(AgentIDE.Pty.exe로 ConPTY 셸)
```

### 에이전트끼리 대화하는 방법
- 방에는 **공유 대화 기록** 하나가 있어. 각 에이전트에는 **자기 마지막 차례 이후의 새 메시지(델타)** 만 보내. CLI 에이전트는 자기 세션에 앞의 맥락을 이미 갖고 있어.
- 메시지에 `@이름`을 쓰면 그 에이전트 차례가 돼. 사용자든 에이전트든 같은 규칙이야.
- 첫 메시지 앞에 역할 안내(이름, 참가자, 역할, 멘션 규칙)를 붙여. 시스템 프롬프트 방식이 에이전트마다 달라서 프롬프트 앞에 붙이는 방식으로 통일했어.
- **루프 제한**: 사용자 메시지 하나당 에이전트 차례는 최대 N번(기본 8). 중단 버튼을 누르면 모든 진행 중인 턴에 `session/cancel`을 보내.
- **중단**: 중단 표시는 차례마다 따로 둬. 예전에는 방 전체 플래그 하나라서, 중단한 차례가 늦게 끝나기 전에 새 메시지를 보내면 그 플래그가 풀려 중단한 차례의 `@멘션`이 다음 차례를 만들었어.
  - 에이전트가 아직 뜨는 중(첫 차례의 프로세스 시작·세션 생성)에 누르면 시작을 기다리지 않고 차례를 끝내고, 프롬프트는 보내지 않아. 드라이버도 시작 중에 받은 취소를 기억해서 `notSent`로 돌려주고, 방은 그 프롬프트에 붙인 안내문·메시지를 안 보낸 걸로 되돌려.
  - `session/cancel`에 10초 동안 답하지 않는 에이전트는 프로세스를 끝내. 그 차례는 오류가 아니라 중단으로 보이고, 다음 차례는 새 세션이야.
  - 대화 지우기도 중단을 거쳐. 지운 뒤에 늦게 끝난 차례는 메시지를 다시 띄우지 않고, 커서도 옮기지 않아(예전에는 지운 뒤 첫 메시지가 "새 메시지 없음"으로 갔어).
  - 한 세션에는 프롬프트를 하나씩만 보내. 드라이버의 `isBusy()`는 `prompt()`를 부른 순간부터(시작 포함) 참이고, 그 사이 두 번째 `prompt()`는 거부해.

### 협업 방식 (방 모드)
| 모드 | 기본 수신자 | 역할 |
|---|---|---|
| 그룹 채팅 | 멘션이 없으면 활성 에이전트 전원이 차례로 답해 | 전원 자문(읽기 전용). 실행 권한은 사용자가 지정한 에이전트만 |
| 리더 + 자문단 | 리더 | 리더만 수정. 리더가 `@자문` 하면 자문이 답하고, 답은 자동으로 리더에게 돌아가. 사용자가 `@리더 @자문`으로 같이 불러서 자문이 이미 대기 중이어도, 리더가 그 자문을 부르면 답이 리더에게 돌아가 |
| 병렬 개발 | 리더(있으면) | `/task @에이전트 내용`으로 작업을 만들면 그 에이전트가 별도 worktree에서 수정해. 끝나면 diff를 보고 병합하거나 폐기. 병합이 충돌하면 `merge --abort`로 병합 전으로 돌려. 사용자가 하던 병합·rebase·cherry-pick·revert가 있으면 병합을 시작하지 않아(그걸 abort하면 손으로 푼 충돌이 날아가) |

### 권한
- 역할 → ACP 모드 매핑은 에이전트 프로필마다 정해. 기본값:
  - Claude: 자문 `plan`, 리더 `default`, 작업자 `acceptEdits`
  - agy: 자문 `plan`, 리더 `default`, 작업자 `accept-edits`
- `session/request_permission`이 오면 다음과 같이 처리해.
  - 자문이 보낸 요청은 자동 거부해.
  - 리더·작업자가 보낸 요청은 방 설정에 따라 자동 승인하거나 사용자에게 물어.
- 자문 모드를 못 바꾸면(에이전트에 그 모드가 없거나 `session/set_mode`가 실패하면) 그 자문 차례·리뷰·질문은 보내지 않고 오류로 끝내. 예전에는 로그만 남기고 리더 모드(묻지 않고 고치는 acceptEdits·auto)로 그대로 보냈어. 세션의 지금 모드는 `session/new`의 `currentModeId`로 알아. 이렇게 보내기 전에 거부된 프롬프트(모드 실패, 세션이 바쁨, 시작 실패)는 드라이버가 `NotSentError`로 알려서, 방이 안내문과 메시지를 안 보낸 걸로 남겨 둬. 다음 차례에 그대로 다시 가.
- API 에이전트의 `write_file`·`edit_file`은 `.git` 안에 못 써(훅을 심으면 다음 git 명령 때 실행돼). 대소문자, 8.3 짧은 이름(`GIT~1`), 끝의 점·공백, NTFS 스트림(`.git::$INDEX_ALLOCATION`)을 다 막으려고, 이름 검사에 더해 가장 가까운 기존 폴더를 디스크에서 실제 경로로 풀어 다시 검사해. 프로젝트 밖으로 이어진 링크 폴더를 통한 쓰기도 같이 막혀.
- 자문이 `kind: edit/delete/move/execute` 도구를 쓰면 대화방에 경고를 띄워. agy default 모드처럼 묻지 않고 쓰는 에이전트를 잡기 위한 장치야.
- `편집 자동 승인`·`명령 자동 승인` 설정은 권한 요청을 보내는 에이전트에만 먹혀. agy의 default·accept-edits 모드와 Claude의 acceptEdits(작업자) 모드는 파일 수정을 묻지 않고 해서, 이 설정을 꺼도 승인 카드가 안 떠.
- **한계**: CLI 에이전트는 OS 수준 샌드박스가 아니라서, 절대 경로로 다른 곳에 쓰는 것까지 완전히 막지는 못해.

### API 연결
- OpenAI 호환 어댑터 하나가 OpenAI, Gemini API(`generativelanguage.googleapis.com/v1beta/openai/`), Ollama(`localhost:11434/v1`), LM Studio를 맡아. Anthropic은 별도 어댑터야.
- API 에이전트에는 자체 도구 루프를 붙여. 경로는 작업 폴더 안으로 제한하고(`..notes.txt`처럼 `..`로 시작하는 이름은 안쪽이야), 쓰기와 명령 실행은 권한 규칙을 따라.
- `search_text`는 모델이 준 정규식을 워커 스레드에서 돌려. `(a+)+$` 같은 패턴은 한 줄에 몇 분이 걸려서 서버 스레드에서 돌리면 창과 중단 버튼까지 멈췄어. 60초가 지나거나 차례가 중단되면 워커를 끝내고 오류로 돌려줘.
- API 키는 Windows DPAPI(현재 사용자 범위, PowerShell `ProtectedData`)로 암호화해서 앱 데이터 폴더에 저장해. 저장소에는 절대 안 넣어. 키 이름을 `env:변수명`으로 쓰면 환경변수에서 읽어.
- Anthropic API는 공식 SDK(`@anthropic-ai/sdk`)로 불러. Opus 5.5·Sonnet 5.5·Fable 계열에는 서버 측 fallback(`fallbacks: "default"`)을 켜고 `refusal`·`max_tokens` 종료를 처리해.
- **검증 범위**: API 연결은 로컬 가짜 서버로만 시험했어. 실제 키로는 아직 안 돌려 봤어.

### 프로세스와 성능 (i7-7500U, RAM 16GB)
- 에이전트마다 오래 사는 프로세스 하나를 첫 사용 때 띄워.
- 앱을 끄거나 에이전트를 끄면 `taskkill /T /F`로 프로세스 트리째 종료해.
- Claude 하위 프로세스에서는 `CLAUDECODE`, `CLAUDE_CODE_ENTRYPOINT` 환경변수를 지워(중첩 실행 차단 회피).
- Node 스크립트는 `.cmd` 셸 래퍼를 거치지 않고 실행 파일 + JS 경로로 직접 띄워.

### 저장 위치
- 앱 데이터: `%APPDATA%/agent-ide/` (환경변수 `AGENTIDE_DATA_DIR`로 바꿀 수 있어, 시험용)
  - `config.json`: 에이전트 프로필, 최근 프로젝트, 전체 지침, 플러그인 켜짐 상태
  - `secrets.json`: 암호화된 키
  - `rooms/<프로젝트 해시>/project.json`: 방 설정, 작업 목록, 대화 목록, 현재 대화
  - `rooms/<프로젝트 해시>/sessions/<대화 id>.json`: 대화 기록. 예전 `rooms/<해시>.json`은 첫 대화로 옮기고 `.migrated`로 이름을 바꿔.
  - `plugins/<id>/`: 설치한 플러그인
  - `server.json`: 실행 중인 서버의 pid·포트·토큰(단일 인스턴스용)
  - `webview2/`: 앱 창(WebView2)의 프로필. `window.txt`: 앱 창의 위치·크기·최대화. `window.log`: 앱 창이 못 떴거나 멈춘 기록.
  - `edge-profile/`: Edge 앱 창으로 열 때 쓰는 전용 Edge 프로필(사용자의 평소 Edge와 분리). Edge의 `Preferences`를 읽지 못하면 알림 허용을 넣지 않고 그대로 둬(빈 설정으로 덮지 않아). WebView2 창으로 바꾼 뒤에도 지우지 않아.
- 상태 파일(`config.json`, `secrets.json`, `project.json`, 대화 파일, `server.json`)은 임시 파일에 쓰고 fsync한 뒤 이름을 바꿔서 통째로 바꿔. 강제 종료나 정전 때 반쪽 파일이 남지 않아. 바이러스 검사기가 잠깐 잡고 있으면 몇 번 다시 하고, 그래도 안 되면 제자리에 써.
- 읽을 수 없는 상태 파일(잘렸거나 모양이 틀림)은 `<이름>.bad-<시각>`으로 옮겨 두고 기본값으로 시작해서, 다음 저장이 원본을 덮지 못해. 창 위에 경고를 띄우고 `확인`을 누를 때까지 남겨(`state().warnings`, `warnings.dismiss`). `project.json`이 깨지면 대화 목록을 대화 파일에서 다시 만들어(제목은 첫 메시지에서, 방 설정과 작업 목록은 기본값). 파일 내용은 경고에 넣지 않아.
- 병렬 작업 worktree는 `%APPDATA%/agent-ide/worktrees/<프로젝트 해시>/`에 둬서, 사용자 프로젝트 폴더를 더럽히지 않아.
- 병렬 개발은 프로젝트가 git 저장소일 때만 켜져.
- 작업은 마지막 커밋(HEAD)에서 시작해. 커밋하지 않은 변경이 있으면 작업을 맡길 때 그 변경이 작업 폴더에 없다고 알려(공유 메시지라 리더도 봐). 임시 커밋을 바탕으로 쓰면 그 변경이 작업 브랜치에 섞이고, 병합할 때 같은 파일 때문에 어차피 막혀서 경고만 해.
- 작업이 끝나면 `commitAll` 뒤 `기준 커밋..브랜치` diff로 바뀐 게 있는지 봐. 예전에는 AgentIDE의 커밋이 "커밋할 게 없음"이면 "바뀐 파일이 없어"라고 했는데, 에이전트가 스스로 커밋한 경우가 그랬어.
- worktree를 만드는 동안 작업을 중단하면 에이전트를 띄우지 않아. 그 사이 폐기됐으면 방금 만든 worktree도 지워.
- 병합·폐기 뒤 worktree 폴더를 다른 프로그램(편집기, 터미널)이 잡고 있으면 몇 번 다시 지워 보고, 그래도 남으면 대화방에 그 경로를 알려. 예전에는 결과를 안 보고 브랜치만 지워서 폴더가 앱 데이터에 조용히 쌓였어. 지울 때 폴더 안의 링크(정션)는 따라 들어가지 않고 링크만 지워.

### 대화(세션)
- 프로젝트마다 대화가 여러 개야. 대화를 바꾸면 에이전트 프로세스를 정리하고(다음 차례에 새 ACP 세션) 기록만 바꿔. 방 설정과 병렬 작업은 프로젝트 단위라서 그대로야.
- 에이전트 세션이 새로 시작되면(대화 전환, 앱 재시작, 플러그인 변경) 최근 메시지 20개를 `[이전 대화 기록]`으로 따로 묶어 보내고, 다시 답하지 말라고 적어. 처음에는 이걸 새 메시지로 보내서 에이전트가 예전 질문에 또 답하는 문제가 있었어.
- 에이전트 세션이 하나만 새로 시작될 때도(에이전트 실행 설정 변경, 중단에 응답하지 않아 끝낸 프로세스, 비정상 종료) 그 에이전트에게만 같은 일을 해. 드라이버의 `sessionKey()`가 바뀌거나 드라이버가 바뀌면 방이 알아채고, 그 에이전트가 이미 본 메시지 앞쪽 20개를 기록으로, 아직 안 본 메시지는 새 메시지로 보내. 그래서 기록 경계(`historyEnd`)도 에이전트마다 따로 둬. 긴 대화를 잘라 낼 때 커서와 같이 옮겨.
- 답하는 중이거나 병렬 작업이 돌 때는 대화 전환·삭제·새 대화와 프로젝트 열기를 막아. 예전에는 프로젝트를 바꾸면 돌던 차례가 새 프로젝트의 대화 파일에 저장됐어. 방을 닫은(`dispose`) 뒤에는 늦게 끝난 차례의 이벤트와 저장을 버리고, 저장 함수는 방을 열 때의 프로젝트에만 써.
- 답하는 중인 에이전트의 실행 설정(명령, 모델, 모드 등)을 저장하면 거부해. 메모·색·지침만 바꾸면 세션을 유지하니까 언제든 돼.

### 지침
- 전체(config) → 프로젝트(`AGENTIDE.md`) → 플러그인 → 에이전트별 순서로 합쳐서 `[사용자 지침]` 블록으로 안내문 뒤에 붙여. 역할 제한(자문은 수정 금지)이 지침보다 먼저라고 적어.
- 에이전트별로 마지막에 보낸 지침을 기억해 두고, 바뀌면 다음 차례 프롬프트 앞에 새 지침을 붙여. 에이전트 프로세스를 다시 띄우지 않아.

### 파일 편집
- CodeMirror 6. 저장할 때 원래 줄바꿈(CRLF/LF)과 UTF-8 BOM을 되살려. 연 시점의 수정 시각과 디스크가 다르면 `CONFLICT`로 거부하고 UI가 덮어쓸지 물어.
- 200KB가 넘거나 바이너리면 읽기 전용. 프로젝트 루트와 `.git` 안은 만들기·이름 바꾸기·삭제를 거부해.
- UTF-8이 아닌 파일(CP949 등)도 읽기 전용이야. 저장은 항상 UTF-8이라 한 줄만 고쳐도 한글이 전부 `�`로 바뀌었거든. 읽을 때 `TextDecoder('utf-8', {fatal})`로 검사해서 실패하면 CP949(`euc-kr`)로 풀어서 보여 주고, 서버의 `fs.write`도 디스크의 원래 파일이 UTF-8이 아니면 거부해.
- 삭제는 휴지통으로 보내(PowerShell `Microsoft.VisualBasic.FileIO.FileSystem`, 경로는 base64 환경변수로 넘겨 따옴표 문제를 피해).

### 플러그인
- 폴더 하나 = 플러그인 하나, `agentide-plugin.json`이 설명서야. 앱은 플러그인 코드를 불러오지 않아.
  ```json
  {
    "id": "my-plugin", "name": "이름", "version": "1.0.0", "description": "설명",
    "instructions": "지침 문장", "instructionsFile": "INSTRUCTIONS.md",
    "commands": [{ "name": "review", "description": "리뷰", "prompt": "{{args}} 부분을 리뷰해 줘" }],
    "agents": [{ "name": "리뷰어", "kind": "acp", "preset": "claude", "instructions": "…" }],
    "mcpServers": [{ "name": "tool", "command": "$node", "args": ["${pluginDir}/server.mjs"] }]
  }
  ```
- `/명령`은 보내기 전에 `[/명령] 펼친 문장`으로 바뀌어. `task`는 예약어야.
- MCP 서버는 ACP `session/new`의 `mcpServers`로 넘겨(stdio, 에이전트가 http를 지원하면 http도). `$node`는 앱의 Node, `.cmd`/`.bat`은 `cmd.exe /d /s /c`로 감싸. MCP 목록 때문에 `session/new`가 실패하면 MCP 없이 다시 시도해.
- `.cmd` 감싸기(2026-12-19 고침): 에이전트는 셸 없이 띄우면서 공백 있는 인자를 따옴표로 싸(`"C:\Program Files\nodejs\npx.cmd"`). 그러면 줄이 따옴표로 시작해서 `/s`가 첫 따옴표와 마지막 따옴표를 벗기고 공백에서 끊겨, npx를 쓰는 플러그인 MCP 서버가 이 PC에서 아예 안 떴어(Node `spawn`으로 재현). 이제 이름만 준 명령(`npx`)은 이름 그대로 넘겨 cmd가 PATH에서 찾게 하고, 공백 있는 경로는 앞에 `call`을 붙여. 인자 안의 `&` 같은 문자는 `.cmd` 안에서 `%*`로 다시 해석돼서 여기서 막을 수 없어(플러그인 설명서를 쓰는 사람 몫).
- 브라우저 검증(`BROWSER_MANIFEST`): 플러그인 창 버튼이 전역 플러그인 `browser-check`를 만들어. MCP 서버는 `npx -y @playwright/mcp@latest --browser msedge --headless --isolated --output-dir ${pluginDir}/output`(플래그는 microsoft/playwright-mcp README 기준). Edge는 Windows에 있으니 브라우저를 따로 받지 않아도 된다고 봤어(실행은 안 해 봄). 만든 뒤 놀고 있는 에이전트를 다시 띄워.
- 전역(`%APPDATA%/agent-ide/plugins`)은 기본으로 켜지고, 프로젝트(`.agentide/plugins`)는 기본으로 꺼져. 남이 만든 저장소를 열자마자 MCP 서버가 실행되지 않게 하려는 거야.
- MCP 서버가 있는 플러그인을 켜고 끄거나 설치·삭제하면 놀고 있는 에이전트를 다시 띄워서 바로 적용해.

### 되돌리기(턴 체크포인트)
- 프로젝트마다 앱 데이터의 `checkpoints/<프로젝트 해시>.git`(bare 저장소)에 스냅숏을 쌓아. `--git-dir=그 저장소 --work-tree=프로젝트`로 git을 부르고, 전용 인덱스(`snap-index`)를 따로 써서 사용자의 `.git`·인덱스·브랜치는 안 건드려. git 저장소가 아닌 폴더도 돼.
- 바이트 그대로 저장: `core.autocrlf=false`, `info/attributes`에 `* -text -filter -ident`. 그래서 CRLF·BOM·LFS 필터 영향을 안 받아.
- 메인 대화방의 에이전트 차례마다 앞뒤로 스냅숏(`add -A` → `write-tree` → 내용이 같으면 이전 커밋 재사용). 첫 스냅숏 id는 그 라운드를 시작한 사용자 메시지에, 앞뒤 id와 바뀐 파일 목록(최대 200개, 개수는 정확)은 에이전트 메시지에 붙여. 턴이 실패하거나 중단돼도 바뀐 파일은 기록해.
- 되돌리기: 지금 상태를 먼저 스냅숏(되돌리기 취소용) → 목표와 비교 → 지울 파일은 지우고 빈 폴더 정리 → 나머지는 임시 인덱스에 `read-tree` 후 `checkout-index -f --stdin`. 차례가 돌거나 질문 중이면 거부해. 끝나면 공유 시스템 메시지로 에이전트들에게 어떤 파일이 바뀌었는지 알려.
- 제외: `.gitignore`(프로젝트 규칙 그대로), 처음 볼 때 20MB를 넘는 새 파일(저장소의 `info/exclude`에 영구히 들어가. 이미 저장한 파일은 커져도 계속 저장해. 기준이 체크포인트마다 바뀌면 한쪽에만 있는 파일을 복원이 지우거나 덮어서 이렇게 둬), 폴더 안의 다른 git 저장소(`ls-files -o`가 `dir/`로 보여 줘), 심볼릭 링크. 새 파일이 3만 개·1GB를 넘거나 `add`가 오래 걸리면 그 프로젝트에서는 끄고 한 번 알려. 스냅숏 저장소는 지우지 않고 쌓여(정리 기능은 아직 없어).
- 링크 폴더(정션·폴더 심볼릭 링크): git은 정션을 보통 폴더처럼 따라 들어가서 프로젝트 밖 파일을 저장하고, 되돌릴 때 밖의 파일을 지우거나 덮어썼어. 스냅숏마다 `ls-files`(새 파일과 이미 저장한 파일) 경로의 폴더를 `lstat`해서 링크면 `info/exclude`에 넣고 전용 인덱스에서 빼. 되돌리기도 경로 중간에 링크 폴더가 있으면 건너뛰어(링크가 생기기 전의 체크포인트나 예전 버전이 저장한 체크포인트 대비).
- 되돌린 상태의 `.gitignore`가 무시하는 파일은 지우지 않아. 턴이 `.gitignore`에서 `.env` 줄을 빼면 턴 뒤 스냅숏에 `.env`가 "추가"로 잡혀서, 예전에는 되돌리기가 턴 전부터 있던 `.env`를 지웠어. 지금은 목표 체크포인트의 `.gitignore` 파일들만 임시 폴더에 꺼내 `check-ignore --no-index`로 판정해서(프로젝트는 안 건드려) 그런 파일은 남기고, 확인 창과 알림에 "그대로 둔 파일"로 보여 줘. 대신 그 턴이 새로 만든 파일이 무시 대상이면 남아.
- 지울 파일을 지운 뒤에도 같은 이름의 폴더가 남아 있으면(남겨 둔 파일이 있는 폴더) 그 자리에 파일을 쓰지 않고 건너뛰어. `checkout-index -f`는 폴더를 통째로 지우기 때문이야.
- 한 턴의 변경 목록은 그 턴 앞뒤 스냅숏의 차이라서, 턴 도중에 사용자가 저장한 파일도 들어가. 되돌리기도 그 시점 뒤의 모든 변경(사용자 편집 포함)을 돌려서, 확인 창에 파일 목록을 보여 줘.
- git이 PATH에 없으면(설치본은 Node만 들고 있어) 처음 스냅숏 때 꺼지고 대화방에 한 번 알려.
- 다른 프로그램이 열어 둔 파일(DB, 로그)이 있으면 `add -A --ignore-errors`로 나머지는 저장해. 예전에는 스냅숏 전체가 조용히 실패해서 그 턴은 되돌릴 수 없었어. 종료 코드 1이고 오류가 파일 읽기 실패뿐일 때만 받아들여. 건너뛴 파일은 체크포인트 커밋 메시지(`AgentIDE-Skipped:`)에 적고, 되돌리기는 지금이나 목표 쪽에서 건너뛴 파일을 건드리지 않아(그 파일은 예전 내용만 있거나 아예 없어서). 대화방에는 건너뛴 파일 목록이 바뀔 때만 알려. 스냅숏이 아예 실패하면 "이번 차례는 되돌릴 수 없어"를 실패가 이어지는 동안 한 번 알려.
- 첫 스냅숏은 첫 차례 직전에 전체 파일을 읽어서 큰 프로젝트에서는 몇 초 걸려. 그동안 상태 표시는 그 에이전트가 응답 중으로 보여.
- 병렬 작업은 자기 브랜치·worktree가 있어서 대상이 아니야. 병합 결과를 체크포인트로 되돌리면 파일만 돌아가고 사용자 git에는 병합 커밋이 남아서 헷갈리니까 일부러 뺐어.

### 자동 리뷰
- 방 설정 `autoReview`, `reviewerId`(비면 작성자가 아닌 첫 번째 켜진 에이전트). 메인 차례가 파일을 바꾸면 리뷰 차례를 대기열 맨 앞에 따로 넣어. 리뷰어가 이미 대기 중이어도 그 차례는 그대로 둬(예전에는 그 차례를 리뷰로 바꿔서, 그룹 채팅의 실행 담당이 자기 차례를 잃었어). 대기열 중복 검사도 리뷰 차례와 일반 차례를 따로 봐. 리뷰 차례는 대화방 새 메시지를 참고용으로만 붙이고 리뷰어의 커서를 안 옮겨서, 리뷰어의 원래 차례가 그 메시지를 정상으로 받아. 리뷰 차례는 역할을 자문으로 고정하고, 체크포인트 diff(최대 40KB)를 붙여 보내. 고칠 게 있으면 `@작성자`로 시작하라고 해서 기존 멘션 규칙으로 작성자에게 돌아가.
- 사용자 메시지 하나에 리뷰 2번까지, 왕복 한도도 같이 써. 리뷰 차례의 `askedBy='review'`는 리더+자문 모드의 "자문 답을 리더에게 자동으로 돌려주기"를 막으려는 표시야.
- 리뷰가 작성자를 부른 차례(`reviewedBy`)에서 작성자가 `@리뷰어`로 답해도 리뷰어를 다시 부르지 않아. 처음 실제 시험에서 "맞아, 근데 안 고칠게" ↔ "알겠어"가 왕복 한도까지 오갔어. 작성자가 파일을 고치면 어차피 다시 리뷰가 붙어.
- 병렬 작업이 커밋까지 끝나면 브랜치 diff로 리뷰를 한 번 받아. 이때는 `@`를 쓰지 말라고 해(사용자가 병합 전에 봐).

### 턴 안에서 묻기 (ask_agent)
- `dist/mcp-bridge.js`: 직접 짠 stdio MCP 서버(`initialize`, `tools/list`, `tools/call`, `ping`). 도구는 `ask_agent(agent, question)`와 `list_agents`. 서버의 `POST /bridge/<도구>`로 넘기고, 실행마다 새로 만드는 브리지 토큰(`x-agentide-bridge`)을 확인해. Origin이 있는 요청(브라우저)은 거부해. 응답 대기 시간 제한이 없도록 `fetch` 대신 `node:http`를 써.
- 메인 대화방의 CLI 에이전트 세션에만 MCP 서버 `agentide`로 붙여(병렬 작업 세션과 API 에이전트는 없음). 플러그인은 `agentide`라는 MCP 서버 이름을 못 써.
- `Room.askAgent`: 지금 차례인 에이전트만 물을 수 있어(한 번에 하나, 답하는 쪽은 못 물음). 대상은 켜져 있고 놀고 있어야 하고, 왕복 한도를 하나 써. 대상의 메인 세션에서 역할을 자문으로 바꿔 질문을 보내. 대화방 최근 메시지는 "참고용"으로만 붙이고 대상의 커서는 안 옮겨서, 대상이 자기 차례에 그 메시지를 정상으로 받아.
- 답 메시지에는 `askedBy`·`question`을 붙여. 묻는 쪽의 다음 델타에서는 빼(이미 도구 결과로 받았으니까).
- 권한: 에이전트가 MCP 도구 이름을 알려 주는 방식이 달라. Claude는 `_meta.claudeCode.mcpServer.name`(도구 이름 `mcp__agentide__ask_agent`), agy는 `call_mcp_tool`의 `rawInput.ServerName`이야. 서버 이름이 `agentide`면 역할과 상관없이 허용하고, 자문 경고에서도 빼. `ServerName`은 도구 인자일 뿐이라 도구 이름이 `call_mcp_tool`일 때만 믿어. 예전에는 아무 셸 도구에 `ServerName: "agentide"`를 넣으면 자문의 명령도 자동 승인됐어.
- 취소: ■ 중단은 대상의 턴도 취소해. 묻는 쪽이 도구 호출을 포기하면(연결이 끊기면) 대상의 턴을 취소해. 브리지는 MCP `notifications/cancelled`를 받으면 그 호출의 HTTP 요청을 끊고 답을 보내지 않아. 그래도 묻는 쪽 차례가 끝날 때 질문이 남아 있으면 방이 취소하고 대상이 멈출 때까지 기다린 뒤 다음 차례로 가. 예전에는 질문이 남은 채 대상의 원래 차례가 같은 세션에 겹쳐 들어갔어.
- 대기 시간: Claude 쪽은 spawn 환경변수 `MCP_TOOL_TIMEOUT=1800000`(30분)을 넣어. agy는 설정이 없어서 기본값을 따라.

### 알림
- 앱 창(UI)이 직접 띄우는 웹 알림이야. 창이 포커스를 잃었을 때만, 차례가 모두 끝남, 새 승인 카드, 병렬 작업 완료·실패를 알려. 창 제목에 안 본 알림 수 `(n)`을 붙이고 창이 앞으로 오면 지워. 🔔 설정은 localStorage에 저장해.
- 앱 창(WebView2)은 페이지를 띄우기 전에 자기 주소의 알림을 허용해 둬(`CoreWebView2Profile.SetPermissionStateAsync`). 알림은 Windows 알림 센터에 `127.0.0.1:47615` 이름으로 떠. 알림을 누르면 페이지가 `chrome.webview.postMessage('focus')`로 창을 앞으로 불러(페이지는 자기 창을 앞으로 못 가져와).
- Edge 앱 창에는 주소 표시줄이 없어서 권한을 묻는 조용한 아이콘이 보일 곳이 없어. 그래서 서버가 앱 전용 Edge 프로필(`edge-profile/Default/Preferences`)에 자기 주소의 알림 허용을 미리 적어(Edge가 켜져 있지 않을 때만, 사용자가 이미 정한 값은 안 바꿔).
- 이 허용과 localStorage가 다음 실행에도 맞으려면 주소가 같아야 해서, 기본 포트를 47615로 고정했어. 쓰이고 있거나(EADDRINUSE) 막혀 있으면(EACCES, Windows 예약 포트) 빈 포트로 띄워. `--port`를 주면 예전처럼 그 포트를 기다려(업데이트 재시작용).

### 답 보기 (도구, 할 일, 사용량, 모델)
- ACP의 `plan`(항목 또는 마크다운)·`plan_removed`, `usage_update{used,size,cost}`를 메시지의 `plan`·`usage`에 담아. 끝난 시각은 `doneTs`. API 에이전트는 요청마다 받은 토큰 수를 더해.
- 모델만 바꾸면 세션을 끝내지 않고 `session/set_model`(또는 `model` 설정 옵션)로 바꿔. 에이전트가 거부하거나 기본 모델로 돌아가면 다시 띄워(지난 대화는 기록으로). 에이전트가 알려 준 모델 목록은 `config.modelLists`에 남겨서, 다음부터는 에이전트를 띄우지 않아도 고를 수 있어.
- `연결 확인`(`agents.check`)은 임시 폴더에서 에이전트를 띄워 `initialize`·`session/new`까지만 하고 끝내. 90초 제한, 취소할 수 있어. 프롬프트는 안 보내.

### 이미지 첨부
- 업로드는 바이트로 형식을 확인해(PNG/JPEG/GIF/WebP, 3.6MB). 앱 데이터의 `rooms/<프로젝트 해시>/attachments/`에 저장하고 메시지에는 id와 이름만 둬.
- 프롬프트에는 새로 보는 메시지의 이미지 중 최근 8장, 20MB까지. 대화 기록 줄에는 파일 경로를 적어서, 이미지를 못 받는 에이전트도 파일로 읽을 수 있어.

### git 흐름 (변경 탭)
- 상태는 `git status --porcelain=v1 -z -b`로 읽어(브랜치, upstream, 앞/뒤, 진행 중인 병합·리베이스).
- 커밋: 고른 경로를 NUL로 구분한 파일로 넘겨(`--pathspec-from-file`, 이름에 공백·괄호가 있어도 돼) 추적 안 된 파일만 `add`하고, `commit --only`로 고른 파일만 커밋해. 사용자가 미리 스테이징한 다른 파일은 스테이징된 채로 남아. 메시지는 파일로 넘겨. 첫 커밋(브랜치에 커밋이 없을 때)은 `--only`가 안 돼서 일반 커밋이야. 훅은 건너뛰지 않아.
- push는 `GIT_TERMINAL_PROMPT=0`으로(창에서 비밀번호를 물으면 멈추니까), upstream이 없으면 `push -u origin HEAD`. 강제 push 경로는 없어. PR은 `gh pr create`.
- 커밋 메시지 초안은 `Room.oneOff`: 고른 에이전트에게 자문(읽기 전용) 역할로 한 번 묻고, 대화방에는 올리지 않아. 방이 쉬고 있을 때만.
- 모든 git 동작은 에이전트가 답하는 중이면 거부해(작업 트리가 바뀌는 중이라서).

### 미리보기
- 주소는 http(s)의 `localhost`·`127.0.0.1`·`*.localhost`만, 앱 자신의 origin은 제외. CSP에 `frame-src`로 그 주소들만 열고 `frame-ancestors 'none'`.
- iframe은 `sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-modals allow-downloads"`: 위쪽 창 이동(`allow-top-navigation`)이 없어서 페이지가 앱 창을 다른 곳으로 옮기지 못해. 개발 서버가 떠 있는지는 서버가 루프백에만 확인해(`preview.probe`).

### 터미널
- node-pty는 네이티브 모듈이라 빌드 도구가 필요하고 스마트 앱 컨트롤에서 막힐 수 있어서, Windows ConPTY를 직접 쓰는 작은 C# 호스트(`installer/Pty.cs`)를 만들었어. 설치본은 `app\bin\AgentIDE.Pty.exe`(업데이트마다 바뀌는 폴더라 앱 창을 닫지 않아), git 폴더는 처음 열 때 Windows의 csc.exe로 `<데이터>\bin\AgentIDE.Pty-<해시>.exe`에 빌드해.
- 호스트의 stdin은 프레임(`[종류 1바이트][길이 int32][내용]`, 0 = 입력, 1 = 크기 변경), stdout은 VT 출력 그대로. stdin이 닫히면 셸을 끝내.
- 셸은 일시 정지로 만들어 `KILL_ON_JOB_CLOSE` job object에 넣은 뒤 시작해. 호스트가 어떻게 끝나든(닫기, 앱 종료, 강제 종료) 셸과 그 자식이 같이 끝나. 닫을 때는 stdin을 닫고 1.5초 뒤에도 남아 있으면 트리째 끝내.
- 출력은 16ms마다 묶어 SSE로 보내고, 서버가 터미널마다 최근 256KB를 들고 있어서 새로고침한 창이 다시 그려. 입력은 순서대로 하나씩 보내. 화면은 xterm.js(MIT).

### 병렬 작업 훅 (`src/core/hooks.ts`)
- 설정은 `RoomSettings.hooks`(`copy`, `setup`, `check`, `postMerge`, `dev`)로 프로젝트의 `project.json`에 저장해. 문자열은 4000자, 복사 목록은 50줄까지, `#`로 시작하는 줄은 무시.
- 명령은 BOM 붙인 임시 `.ps1`을 `powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File`로 돌려. 줄마다 `> 명령`을 찍고 실행한 뒤 `$?`나 `$LASTEXITCODE`가 실패면 그 줄에서 `exit`. `-EncodedCommand`는 출력에 CLIXML이 섞여서 안 썼어. 출력은 끝 2만 자만, 시간 제한 30분, 중지·시간 초과는 프로세스 트리째 끝내.
- 복사(`copyIntoTask`)는 상대 경로만, `..`·드라이브·`.git` 거부, `*`·`?`는 마지막 이름에만. `.git`은 대소문자, 끝의 점·공백(`.git.`), 8.3 짧은 이름(`GIT~1`, `realpath`로 실제 이름을 봐서)까지 막아. 경로 중간이든 끝이든 링크·정션이면 건너뛰고(밖의 파일을 끌어오지 않게), `*`가 있는 패턴은 링크인 폴더를 아예 읽지 않아서 밖 파일 이름이 메시지에 안 나와. 대상이 이미 있으면 덮지 않아. 폴더는 `fs.cp`로, 안의 링크와 `.git`은 빼.
- 준비 단계: 복사 → 준비 명령 → 그때 바뀐 경로의 지문을 기억. 지문은 경로마다 따로 Node에서 만들어(파일은 내용의 sha1, 링크는 대상, 폴더·안쪽 저장소는 `dir`, 없으면 `-`). 예전엔 `git hash-object`를 묶어 불러서, 묶음에 폴더(안쪽 저장소) 하나만 있어도 묶음 전체가 "바뀜"이 돼 복사한 파일이 커밋에 들어갔어. 에이전트가 끝나 `commitAll`할 때 `git status`로 커밋할 경로를 보고, 지문이 그대로인 준비 경로는 아예 `add`하지 않아서, 준비가 만든 파일(`node_modules`, 복사한 `.env`)이 작업 커밋에 안 들어가. 에이전트가 고친 건 들어가. 예전엔 `add -A`로 다 담았다가 다시 내렸는데, 준비가 만든 파일 수천 개를 해시하느라 60초 제한에 걸렸어(검토에서 5천 개에 29초, 2만 개는 시간 초과). 에이전트가 직접 스테이징한 준비 파일은 다시 내리고, 내리기(`reset`)가 실패하면 커밋하지 않고 작업을 실패로 둬. 커밋 쪽 git 명령은 제한이 5분이고, 시간 초과면 그렇게 말하고 남은 `index.lock`을 지워(남으면 그 폴더에서 손으로 하는 커밋도 막혀). 오류 글은 앞에 쌓이는 줄바꿈 경고(`warning: … LF will be replaced`)를 빼고 보여 줘. `add -A` 자체가 실패해도(커밋 없는 안쪽 저장소 등) 작업을 실패로 두고 폴더를 남겨. 예전엔 이 실패를 무시해서 에이전트 작업이 "바뀐 파일이 없어요"로 사라졌어.
- 훅 임시 `.ps1`을 지우다 실패해도(백신이 잠깐 잡고 있는 등) 무시해. 예전엔 처리 안 된 예외라 서버가 꺼질 수 있었어.
- 병합: `stage = 'merge'`가 작업마다의 잠금이고, 실제 `git merge`부터 worktree 정리까지와 병합 후 명령은 방 하나에 하나씩 차례로 돌아(`mergeChain`). 두 작업을 동시에 병합하면 예전엔 `index.lock`에서 부딪히거나 한쪽이 다른 쪽의 병합을 `--abort`할 수 있었어. 확인 명령을 작업 폴더에서 돌려 실패하면 멈추고(`t.check`에 출력 8000자), 성공하면 `--no-ff` 병합, worktree 정리, 그다음 병합 후 명령을 프로젝트 폴더에서 뒤에서 돌려. 명령이 도는 동안(`stage`)과 줄에 뭔가 남아 있는 동안은 방이 바쁜 걸로 쳐. 앱을 다시 열면 남은 `stage`는 지워.
- 줄에서 기다리는 병합은 `waiting`(무엇을 기다리는지, 예: "작업 #x의 병합 후 명령이 끝나기를 기다려요")을 카드에 보이고, `대기 취소`(`task.cancel`)나 폐기로 바로 빠져. 예전엔 앞 작업의 병합 후 명령(시간 제한 30분)이 끝날 때까지 폐기도 중단도 안 됐어. 빠진 차례는 나중에 와도 아무것도 안 해. 방을 닫으면(`dispose`) 줄에 남은 병합·병합 후 명령은 실행하지 않아(예전엔 닫힌 뒤에도 병합하고 저장은 안 돼서, 다시 열면 "완료"인데 브랜치가 없었어). 업데이트 적용도 방이 바쁘면 거부해(git 모드 업데이트가 방을 닫고 `npm ci`를 도는 동안 줄이 계속 돌던 경로).
- 폐기: 시작하면 `discarding`에 넣어서 그동안 병합·PR·확인을 거부하고, 확인 단계에 있던 병합은 확인이 끝나도 병합하지 않아. 돌던 작업이면 멈춘 뒤 그 실행(`taskRuns`)이 끝나기를 20초까지 기다렸다가 폴더를 지워. 에이전트 프로세스가 아직 폴더를 쓰고 있으면 지우기가 실패하거나 지운 폴더가 다시 생겨서. 이미 병합·폐기된 작업은 거부. 폐기 중에는 `TaskInfo.discarding`으로 카드에 `폐기 중`을 보이고 버튼을 끄고, 서버도 그 폴더의 터미널·개발 서버·파일 보기를 거부해(지우는 중인 폴더를 셸이 잡지 않게). 커밋하는 도중에 폐기·중단하면 커밋이 끝나도 "완료"로 바꾸지 않고 자동 리뷰도 하지 않아.
- 커밋 전에 실패하거나 멈춘 작업(폴더가 남은 `failed`·`cancelled`)의 diff는 브랜치가 아니라 폴더에서 만들어(`folderDiff`): 시작 커밋과 비교한 변경, 그리고 git이 모르는 새 파일(준비가 만든 건 빼고, 100개·2MB까지). 그래서 그 작업의 준비 파일 목록(`setupKeep`)은 폴더를 지울 때까지 들고 있어.
- 명령 줄은 에이전트 로그에 `[#작업 단계]`로 남아.

### 후속 지시 (`followUpTask`)
- `TaskInfo.followUp = { text, comments?, from, sync? }`를 두고 `queued`로 되돌려 같은 큐에서 돌려. `runTask`는 `followUp`이 있으면 worktree를 새로 만들지 않고, 새 세션에 `followUpPrompt`(할 일, 지난 요약·diffStat·오류, 마지막 확인 실패 출력, 요청, diff 코멘트 `경로:줄 (지운 줄) \`코드\`: 글`)를 보내.
- `from`(`done`·`failed`·`cancelled`)은 대기 중 취소하면 돌아갈 상태이자, 실패·중단 때의 처리 기준이야. `from: 'done'`이 실패·중단하면 `backToDone`이 작업을 `완료`로 돌리고 `note`에 이유를 적어(마지막 커밋은 그대로, 이번에 바꾸다 만 내용은 폴더에만). 앱이 후속 도중에 꺼지면 다시 열 때 `done` 작업은 `done`+`note`, 나머지는 `cancelled`.
- 준비 파일 목록(`setupKeep`)은 이제 메모리뿐 아니라 worktree의 git 폴더(`agentide-keep.json`)에도 적어서, 앱을 다시 켜고 후속을 해도 `.env` 같은 준비 파일이 커밋에 안 들어가. 목록이 없는 옛 `done` 작업은 커밋에 없는 것을 준비 파일로 봐.
- PR을 만든 작업은 거부(브랜치를 바꾸면 PR이 따라 바뀌어서).

### 겹침과 최신 반영
- `computeOverlaps`: 열린 작업마다 바꾼 파일 집합(완료면 `base..branch`, 나머지는 폴더의 `diff base` + 추적 안 하는 새 파일 − 준비 파일)을 구해, 다른 작업과 겹치는 파일과 `base..HEAD`에서 프로젝트가 바꾼 파일과 겹치는 파일을 `t.overlap`에, `branch..HEAD` 커밋 수를 `t.behind`에. 실행 끝·병합·폐기·최신 반영 뒤 300ms, 돌던 작업의 편집 도구가 끝나고 3초 뒤, 방을 열 때, 그리고 열린 작업이 있으면 30초마다 프로젝트 HEAD를 봐서 지난 계산 때와 다르면(변경 탭이나 터미널에서 한 커밋) 다시 계산하고, 동시에 두 번 돌지 않아.
- `syncTask`(`stage = 'sync'`): `takeLatest`가 작업 폴더에서 `git merge --no-edit -m … <HEAD>`. 그 전에 준비 파일 목록이 없는 작업(옛 버전에서 끝난 작업)이면 지금 폴더에서 커밋 밖에 있는 것으로 목록을 만들어 둬. 병합이 시작된 뒤에 만들면 깨끗하게 합쳐져 스테이징된 프로젝트 변경까지 준비 파일로 잡혀서, 충돌을 푼 뒤의 커밋이 그 변경을 빼고(되돌리고) 만들어졌어(검토에서 찾음, 28b절). 깨끗하면 `baseCommit = HEAD`, `diffStat` 다시, `check` 지움. 충돌이면 병합을 남겨 둔 채 `followUp.sync = {head, files}`로 에이전트에게 풀게 해. 에이전트가 끝난 뒤 충돌 표시가 남으면 커밋하지 않고 `merge --abort`(작업은 그 전 그대로). 앱이 그 도중에 꺼지면 `init()`이 남은 병합을 `--abort`. 빈자리를 기다리는 동안 `중단`해도 `--abort`(예전엔 상태만 `done`으로 돌려서 폴더에 병합이 남고, 그 뒤 최신 반영이 계속 거부됐어). `--abort`가 끝날 때까지 `stage = 'sync'`로 잠가서, 그 사이에 누른 최신 반영·후속 지시가 병합 중인 폴더에 닿지 않아. 병합이 시작 못 하면(추적 안 하는 파일을 덮어야 하는 등) 그 오류를 보여 줘.
- 병합 흐름(확인 명령이 있을 때): `latestBeforeCheck`가 먼저 최신 커밋을 작업 브랜치에 합쳐(충돌이면 `--abort`하고 병합 중단) 확인이 병합 결과를 보게 해. 확인한 HEAD를 기억했다가 `inMergeOrder` 안에서 프로젝트 HEAD가 그대로인지 보고, 바뀌었으면(다른 병합이 들어옴) 다시 합치고 확인해(3번까지). 그래서 확인 명령이 있으면 작업 브랜치에 병합 커밋이 생겨.

### 다른 작업 알려 주기
- 작업·후속 프롬프트에 `[같은 프로젝트의 다른 작업]`: 대기·진행 중·완료(병합 전) 작업 최대 8개, 완료된 것은 `diffStat`의 파일(10개까지). 같은 묶음(같은 일을 비교하는 작업)은 빼.

### 작업 계획 승인 (`RoomSettings.taskApproval`)
- 리더의 `/task` 줄을 `route()`에서 바로 만들지 않고 그 메시지에 `proposal = { items, state: 'pending' }`으로 붙여. `task.approve {msgId, items}`는 상태를 먼저 `approved`로 바꾼 뒤(두 번 눌러도 한 번만) 켜진 에이전트만 남겨 `createTasks`, 만든 작업 id를 `proposal.tasks`에. `task.dropPlan`은 `dropped`. 사용자의 `/task`는 그대로.

### 병합 전 할 일과 PR 상태
- `t.todos [{id, text, done}]`(`task.todo` add·toggle·remove, 30개, 300자). 열린 할 일이 있으면 `mergeTask`·`pickTask`가 거부해.
- `task.prStatus`: 서버가 `gh pr view <url> --json state,reviewDecision,statusCheckRollup`을 돌려 `summarizePr`로 `t.pr = {state, pass, fail, pending, failed[], review, at}`. rollup에는 CheckRun(`status`가 COMPLETED면 `conclusion`: SUCCESS·NEUTRAL·SKIPPED는 통과, FAILURE·TIMED_OUT·CANCELLED·ACTION_REQUIRED·STARTUP_FAILURE·STALE은 실패)과 StatusContext(`state`: SUCCESS 통과, FAILURE·ERROR 실패, 나머지 진행 중)가 섞여. 실제 공개 PR(cli/cli) 출력으로 모양을 맞췄어(거기엔 CheckRun만 있었고, StatusContext는 gh 문서 모양으로 시험). 2분 안에 읽은 건 다시 안 읽고(버튼은 5초), 같은 PR을 동시에 물으면 한 번만 돌려. 주소가 `https://…/pull/N`이 아니면 gh에 넘기지 않아.

### 작업 비용·시간
- `runTask`가 끝날 때 그 실행의 메시지로 `t.spent`(ms = 메시지 시작부터 끝, 에이전트가 마지막에 알린 비용, 입력·출력 토큰)에 더해. 작업 실행은 매번 새 세션이라, ACP `usage_update`의 비용(세션 누계)이 곧 그 실행의 비용이야. 다른 통화는 `otherCost`로 세기만 해.

### 예약 실행 (`RoomSettings.schedules`)
- `{id, name, time 'HH:MM', days 0~6, agentIds, description, enabled, lastRun}`. `updateSettings`가 `cleanSchedules`로 검사하고, 새로 만들거나 시각·요일이 바뀐 예약은 `lastRun = 지금`이라 다음 시각부터 돌아.
- 방이 `init()`에서 30초 타이머를 켜고 `dispose()`에서 꺼. `runDueSchedules`: 오늘이 그 요일이고, 지금이 오늘 시각 뒤이고 10분 안이고, `lastRun`이 그 시각 전이면 시작. 시계는 `RoomOptions.now`로 바꿀 수 있어(시험).
- 작업의 `createdBy`는 `$schedule:<id>`(에이전트 이름이 될 수 없는 값). 같은 예약의 지난 작업이 대기·진행 중이면 건너뛰어.

### ACP 레지스트리 (`src/core/acp-registry.ts`)
- 서버가 `https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json`을 받아(10분 기억, `AGENTIDE_ACP_REGISTRY`로 로컬 파일) `parseRegistry`로 걸러. npx를 먼저, 없으면 uvx. npm·PyPI 패키지 이름은 엄격한 패턴(그래서 `-`로 시작 못 함), 인자는 `[A-Za-z0-9@._:=+,/-]`만, 환경 변수 값에 `% " ^ & | < >`·줄바꿈 금지. npx·uvx는 Windows에서 cmd.exe를 거쳐서야. Windows 실행 파일만 있으면 받기 링크만 보여 줘.
- `profileFromEntry`: 꺼진 ACP 프로필, `npx -y 패키지@버전 인자`(-y가 없으면 npx가 설치를 물어보고 아무도 답하지 못해), 겹치지 않는 호출 이름, "미검증" 메모. 화면에서는 설정 창에 채워서 사람이 보고 저장해.
- 실제 레지스트리(2026-12-19): 46개 중 npx 22, uvx 2는 바로 고를 수 있고, 21개는 Windows 실행 파일, 1개는 방법 없음. 걸러진 항목은 없었어.

### 도구가 돌려준 이미지
- `imagesOf`: ACP 도구 갱신의 `content`(`{type:'content', content:{type:'image', data}}`)와 `rawOutput` 안(MCP의 `{type:'image', data}`, Anthropic API의 `{type:'image', source:{data}}`, 깊이 4까지)에서 base64 이미지를 찾아. 드라이버가 도구마다 sha1로 한 번만 `onImage`로 넘기고(갱신이 같은 이미지를 다시 보내도), 방이 `saveImage`로 첨부 폴더에 파일로 써서 `ToolDetail.images = [{id, mime}]`만 남겨. 글에는 `[이미지]`만. 종류는 파일 앞 바이트로 보고(PNG·JPEG·GIF·WebP), 3.6MB까지, 도구마다 8장까지. 대화를 지우면 도구 기록(`*.tools.jsonl`)에서 id를 찾아 같이 지워.

### 같은 일을 여러 에이전트에게
- `/task @a @b 할 일`: 앞쪽의 `@이름`(켜진 에이전트)이나 `@all`/`@모두`만 대상으로 읽고 나머지는 할 일이야. `createTasks`가 같은 `group` id로 작업을 여럿 만들어.
- `pickTask(id)`: 고른 작업을 (확인 명령 포함) 병합하고, 성공하면 같은 묶음의 나머지를 폐기해. PR을 만든 작업(`prUrl`)은 남겨. 병합이 실패하면 아무것도 폐기하지 않아. 묶인 작업은 자동 리뷰를 안 해(비교하는 게 목적이라).

### 작업 브랜치로 PR
- 작업을 만들 때 프로젝트의 브랜치를 `baseBranch`로 적어 둬. `prForBranch`: origin이 있는지, 브랜치가 있는지 보고 `git push -u origin refs/heads/X:refs/heads/X`(작업 폴더가 아니라 프로젝트 저장소에서, 작업 트리를 안 건드림) → `gh pr create --head X`. `--base`는 원격에 그 브랜치가 있을 때만(`ls-remote --exit-code`).
- `stage = 'pr'`이 잠금이고, 그동안 폐기를 막아. 만든 PR 주소는 `prUrl`로 남겨.
- 본문은 임시 파일로 `--body-file`에 넘기고 끝나면 지워. 명령줄로 넘기면 Windows 명령줄 한도(약 3만 2천 자)를 넘는 설명에서 `ENAMETOOLONG`으로 실패했어(push까지 한 뒤). 변경 탭의 PR도 같아.
- 작업 브랜치에 `baseCommit` 뒤로 새 커밋이 없으면 push하지 않고 거부해(빈 브랜치가 원격에 남지 않게). 작업 카드도 바뀐 파일(`diffStat`)이 없으면 PR 버튼을 안 보여.

### 작업 폴더에서 터미널, 개발 서버, 파일
- `pty.open`이 `taskId`를 받으면 그 작업의 worktree에서 열고, 제목에 `· 작업 #id`, 정보에 `taskId`, 환경 변수에 작업 명령과 같은 `AGENTIDE_*`를 붙여. `dev`면 마지막에 고른 셸과 상관없이 PowerShell로 열어(설정 안내대로, 다른 작업 명령과 같게).
- 열면서 입력할 명령(개발 서버, 시작 구성)은 셸이 프롬프트를 보인 뒤에 입력해: 보이는 글자의 마지막 줄이 프롬프트처럼(`>`, `$`, `#`, `%`) 끝나면 250ms, 아니면(프로필이 줄을 찍고 더 로딩 중) 2.5초 조용할 때, 늦어도 15초. 15초 상한은 따로 잡아서 출력이 계속 나와도 그대로야(검토 전엔 출력이 있을 때마다 상한이 지워져서, 멈추지 않는 출력이면 영영 입력이 안 됐어). 파이프에서 둘로 갈린 제어 문자(창 제목 `ESC ]0;…`)는 다음 조각과 합쳐서 봐. 예전엔 첫 출력 400ms 뒤였는데, ConPTY의 첫 출력은 셸이 뜨기 전의 제어 문자(`ESC[?9001h…`)라 너무 일렀어. 셸 시작 인자(`-Command`)로 넘기는 방법은 Git Bash에서 Ctrl+C가 셸까지 끝낼 수 있고 명령이 기록에 안 남아서 안 썼어.
- 다른 곳(작업 카드, 시작 구성)에서 연 터미널도 터미널 탭이 목록을 보고 붙이고, 새로 생긴 터미널을 앞으로 가져와. 창이 늦게 연결되며 받은 첫 출력을 두 번 쓰던 것도 고쳤어. 터미널 탭은 서버 목록(터미널마다 이전 출력 포함, `pty.info`)을 받기 전에는 목록 이벤트로 빈 터미널을 만들지 않아(새로 고친 뒤 이전 출력이 버려지던 것).
- 파일 보기(`task.files`, `task.read`)는 읽기 전용. 경로를 글자로 먼저 검사하고, `realpath`로 한 번 더 봐서 작업 폴더 밖을 가리키는 링크·정션을 거부해. 병합·폐기된 작업, 폴더가 없는 작업은 거부.
- 병합·폐기로 폴더를 지우기 전에 `releaseFolder`(→ `PtyHost.closeWithin`)로 그 폴더 안에서 연 터미널을 닫아. 셸이 폴더를 잡고 있으면 Windows에서 지우기가 실패해서.

### 시작 구성
- `ProjectData.setups`(20개까지)와 `autoSetup`. 구성은 `agents`(켤 에이전트 id), `settings`(모드, 리더, 실행 에이전트, 자동 승인·리뷰, 동시 작업 수, 왕복 한도만), `terminals`(셸·명령, 6개), `previewUrl`, `tab`. 저장할 때 모르는 에이전트·셸·설정은 버려. 미리보기 주소는 미리보기 탭과 같은 규칙(http/https, localhost·127.0.0.1·`*.localhost`)으로 검사해(예전엔 서버가 받은 바깥 주소를 창이 조용히 무시했어). 에이전트를 하나도 안 고르면 `agents`를 저장하지 않아서 에이전트는 그대로야(예전엔 다 꺼졌어). 적용할 때도 이제 없는 에이전트는 빼고, 하나도 안 남으면 에이전트는 그대로 두고 `failed`에 적어(저장 뒤 지운 에이전트만 있는 구성이 전역 에이전트를 다 끄던 것).
- 편집 창은 직접 고칠 수 없는 저장된 설정(리더, 실행 에이전트, 리뷰어, 동시 작업 수, 왕복 한도)을 "함께 적용하는 설정"으로 보여 주고 `빼기`로 뺄 수 있어.
- 적용(`applySetup`): 이미 적용 중이면 거부(한 번에 하나), 방이 바쁘면 거부 → 에이전트 켜고 끄기(전역 `saveProfiles`) → `room.updateSettings` → 터미널. 프로젝트 폴더(대소문자 무시)에서 살아 있는 같은 셸·같은 명령의 터미널이 있으면 그걸로 치고 새로 안 열어(`TermInfo.command`를 기억해 둬서 비교). 터미널 하나가 안 열려도(8개 한도 등) 나머지와 미리보기·탭은 적용하고, 안 된 것을 `failed`로 돌려주고 경고 배너에 적어. 끝나면 `setup-applied` 이벤트로 창들이 미리보기 주소(`localStorage`)와 탭을 바꿔. 미리보기는 그 뒤 30초 동안 2초마다 다시 물어서, 방금 켠 개발 서버가 뜨기 전에 "응답이 없어요"를 띄우지 않고 뜨면 페이지를 다시 불러.
- `autoSetup`은 `openProject`가 방을 띄운 뒤 적용해. 실패하면 경고 배너만. 앱을 켤 때는 창이 붙기 전에 적용돼서, 그때의 `setup-applied`는 서버가 들고 있다가 처음 연결되는 창에 보내(다음 창들에는 안 보내).

### 환경 점검 (`src/server/envcheck.ts`)
- 버튼을 누를 때만 돌아. `env.check`가 git(`--version`, `config --get user.name/email`), gh(`--version`, `auth status`의 계정 줄만), node·npx, 창, 터미널 호스트, PowerShell(실제 훅 실행기로 `Write-Host`), 데이터 폴더 쓰기, 프로젝트 `gitStatus`를 한꺼번에 봐. 프롬프트가 뜨지 않게 `GIT_TERMINAL_PROMPT=0`, `GH_PROMPT_DISABLED=1`.
- 에이전트는 창이 `agents.check`(연결 확인과 같은 것, 세션까지만)를 에이전트마다 따로 불러 한 줄씩 채워. 창을 닫거나 점검을 다시 돌리면 남은 확인을 `agents.checkCancel`로 멈춰.
- git 이름·이메일 확인은 종료 코드를 봐: 1은 "없음", 그 밖의 실패(깨진 설정 파일)는 오류 줄로 보여 줘(예전엔 오류 문장을 이름으로 보여 줬어).
- 창 종류는 서버가 아는 것만: 이번 실행에서 앱 창을 띄웠는지 Edge로 대신 열었는지(`windowOpened`), 앱 창 exe가 있는지, 그리고 페이지가 스스로 아는 `window.chrome.webview`. WebView2 런타임을 따로 조사하지는 않아.
- 고치기: `env.gitIdentity`(전역 git 설정, 이름 100자·이메일 형식 검사. 셸 없이 git을 바로 부르고 `--`를 붙여서 `%PATH%`는 그대로, `-`로 시작하는 값도 값으로 저장돼), `env.ghLogin`(프로젝트 폴더 터미널에서 `gh auth login`, 사람이 답해), `env.gitInit`(방이 바쁘면 거부, 연 폴더가 상위 폴더 저장소 안이면 거부(`add -A`가 상위 전체를 담아서. `rev-parse --show-prefix`가 비어 있지 않으면 하위 폴더로 봐서, subst 드라이브나 8.3 이름에 속지 않아), `git init` → 커밋이 없으면 바뀐 경로를 보고 `node_modules/`, `.venv/`, `.env*`, 키 파일(`*.pfx`·`*.p12`·`*.ppk`·`*.jks`·`*.keystore`, `id_rsa` 등, 그리고 `*.pem`·`*.key`는 `PRIVATE KEY`가 있거나, PEM도 OpenSSH 공개 키 줄(`ssh-ed25519 AAAA…`)도 아닐 때), `.git-credentials`·`.htpasswd`, 토큰·비밀번호가 든 `.npmrc`·`.pypirc`·`.netrc`(내용으로 판단. `save-exact=true`만 있는 `.npmrc`는 통과), `.aws/`·`.ssh/`, `secrets.json`·`credentials.json`(대소문자 무시), 링크·정션인 폴더(Windows의 git은 정션 안으로 들어가서 밖의 파일을 담아, 시험으로 확인), 안쪽 git 저장소(첫 커밋에 포인터만 들어가고 파일은 안 들어가서, 작업 폴더에서 비어 보여)가 있으면. `.env.example`·`.sample`·`.template` 같은 예시는 통과 커밋하지 않고 그 이름을 돌려줘 → 아니면 `add -A`와 `첫 커밋`, git 이름이 없으면 앱 이름으로). 그 뒤 `room.recheckGit()`.

### 내보내기와 긴 대화 요약
- 내보내기(`session.export`)는 서버가 Markdown을 만들고 창이 내려받기로 저장해. 생각 과정은 빼.
- 요약(`session.summarize`)은 대화 기록(에이전트가 읽는 형식, 최근 12만 자)을 `oneOff`로 한 에이전트에게 보내 요약을 받고, 새 대화를 만들어 공유 알림(모든 에이전트가 다음 차례에 읽는 시스템 메시지)으로 붙여. 사용자가 누를 때만 하고, 누르기 전에 사용량이 든다고 물어.
- 요약하는 동안에는 메시지 보내기와 두 번째 요약을 거부해. 그 사이 보낸 메시지는 요약이 끝나자마자 차례를 시작해서 새 대화를 열 수 없게 만들고, 이미 사용량을 쓴 요약이 버려져. ■ 중단이나 Esc로 취소하면 새 대화는 생기지 않아. 요약한 대화를 또 요약해도 제목에는 `(이어서)`를 하나만 붙여.

### 로컬 서버 보안
- 127.0.0.1에만 바인딩해. 실행할 때마다 무작위 토큰을 만들고, 창 URL의 `#t=`로만 넘겨(서버 로그·Referer에 안 남게).
- 모든 API는 `x-agentide-token` 헤더(SSE는 `?t=`)를 확인하고, Host가 127.0.0.1/localhost가 아니면 421, 다른 Origin이면 403, JSON이 아니면 거부해. CORS 헤더는 안 붙여.
- 정적 파일에는 CSP(`default-src 'self'`)와 `nosniff`, `no-cache`를 붙여.

### 수명
- `AgentIDE.exe`(또는 `AgentIDE.cmd`) → `node dist/server.js`(숨김) → 앱 창. 서버가 이미 떠 있으면 새 서버를 만들지 않고 창만 열어.
- 앱 창: 서버가 `window\AgentIDE.Window.exe --url=… --data=<데이터 폴더>`를 띄워. 이 exe가 없으면(git 폴더) 바로, 15초 안에 오류로 끝나면(WebView2 런타임 없음 3, 시작 실패 4, 멈춤 5, 브라우저 프로세스 끝남 6) Edge 앱 창을 대신 열어. 같은 주소의 링크만 창 안에서 열고, 다른 http/https 링크는 기본 브라우저로, 그 밖의 주소는 열지 않아(대화 속 링크는 에이전트가 쓴 거라서). 자동 완성과 비밀번호 저장은 꺼(설정에 API 키를 넣어서). 제목 표시줄은 어두운 색이고 페이지 제목(`(n)` 알림 수)을 따라가. 작업 표시줄에 고정한 앱 창을 누르면(주소 없이 실행) `AgentIDE.exe`를 띄워.
- 마지막 창이 닫히고(SSE 끊김) 20초가 지나면 서버가 에이전트 프로세스를 정리하고 종료해. 창이 90초 안에 연결되지 않아도 종료해. 개발용 `--keep-alive`는 예외.

### 창: 맨 앞에, 같은 테마로
- Windows는 사용자가 쓰고 있는 프로그램만 창을 앞으로 가져올 수 있게 해. 앱 창과 설치 창은 숨은 서버나 이미 끝난 런처가 띄워서, 그냥 두면 다른 창 뒤에 떠. 그래서:
  - 런처(`AgentIDE.exe`)는 서버를 띄우기 전에 `AllowSetForegroundWindow(ASFW_ANY)`로 다음 창이 앞으로 올 수 있게 넘겨 줘.
  - 앱 창·설치 창은 처음 보일 때 `Ui.BringToFront`로 앞으로 와: 맨 위 고정을 켰다 바로 끄고(고정은 남기지 않아), 지금 앞에 있는 창의 입력 큐에 잠깐 붙어 `SetForegroundWindow`를 불러.
  - 페이지가 다른 프로그램 창을 여는 동작(`fs.reveal`, `fs.openInCode`, `plugins.openDir`, `update.apply`)을 부르기 직전에 앱 창에 `postMessage('outside')`를 보내. 사용자가 막 누른 앱 창은 앞에 있으니 `AllowSetForegroundWindow(ASFW_ANY)`로 그 창이 앞으로 오게 해 줘.
- 테마: 앱이 직접 그리는 창은 `styles.css`의 색을 써. `installer/Ui.cs`가 런처·설치 프로그램·앱 창이 같이 쓰는 코드야.
  - `Ui.Ask`: MessageBox 대신 쓰는 확인 창. 배경 `--panel`, 글자 `--text`, 주 버튼 `--accent-2`, 맑은 고딕. 예/아니요(Enter는 예, Esc·닫기는 아니요)나 확인 하나. 아이콘은 글자(✖ ⚠ ? ℹ)로 그려. DPI에 맞게 크기를 잡아.
  - `Ui.Progress`: 설치·업데이트 진행 창. Windows 진행 막대는 색을 바꿀 수 없어서 패널 두 개로 움직이는 막대를 그려.
  - 제목 표시줄은 DWM 속성 20(어두운 모드)과 35(제목 표시줄 색)로 어둡게 해.
  - 앱 창의 WebView2 프로필은 `PreferredColorScheme = Dark`라서 내려받기 목록, 오른쪽 클릭 메뉴 같은 WebView2 자체 창도 어두워. 페이지는 `color-scheme: dark`야.
- 폴더 고르기: 예전에는 서버가 PowerShell로 Windows 폴더 창(`FolderBrowserDialog`)을 띄웠어. 숨은 서버가 띄운 창이라 앱 창 뒤에 뜨고 색도 바꿀 수 없어서, 앱 안의 창(`src/ui/FolderPicker.tsx`)으로 바꿨어. Edge 대체 창과 개발 모드에서도 똑같이 떠.
  - `fs.folders {dir?}`: 그 폴더의 하위 폴더와 바로 가기. 하위 폴더는 `cmd /u /c dir /a:d-h-s /b`로 읽어서 탐색기처럼 숨김·시스템 폴더를 빼(`$`로 시작하는 폴더와 `System Volume Information`도). 경로에 `%`가 있으면 cmd가 변수로 펼쳐서, 그때는 Node로 읽고 `.`·`$`로 시작하는 것만 빼. 바로 가기: 홈, 바탕 화면·문서·다운로드(OneDrive로 옮겨졌을 수 있어서 PowerShell로 실제 위치를 한 번 읽어 둬. 서버 시작 3초 뒤에 미리 읽어), 최근 프로젝트 6개, 있는 드라이브(드라이브마다 0.8초까지만 기다려). `C:`만 쓰면 드라이브 루트로 봐.
  - `fs.makeFolder {parent, name}`: 새 폴더 하나. 쓸 수 없는 글자와 끝의 점·공백은 거부해.
  - `project.pick` 동작은 없앴어. `plugins.install`은 이제 폴더(`dir`)가 꼭 있어야 해.
- `fs.reveal`은 `explorer.exe /select,"경로"`로 띄워(`windowsVerbatimArguments`). 예전에는 Node가 인자 전체를 따옴표로 감싸서, 경로에 공백이 있으면 탐색기가 그 파일 대신 문서 폴더를 열었어.
- 다른 프로그램 창(탐색기, 기본 브라우저, VS Code, Edge 대체 창)은 그 프로그램의 테마, 곧 Windows 설정을 따라가.
- 검증 (2026-12-19, 임시 폴더에 설치한 0.4.99, 분리된 데이터 폴더):
  - 다른 프로그램(Claude 앱, 탐색기)이 앞에 있을 때 띄워도 맨 앞으로 왔어(`GetForegroundWindow`로 확인): 설치 확인 창, 업데이트 진행 창, 설치 프로그램과 런처가 띄운 앱 창, 제거 확인 창.
  - 색: 진행 창(움직이는 막대)과 앱 창 제목 표시줄은 설치본에서 봤어. 예·아니요 확인 창의 모양은 같은 `Ui.Ask`를 부르는 시험용 exe로 봤어(설치본의 확인 창은 앞으로 오는지만 쟀어).
  - 앱 창 안 폴더 고르기: 홈에서 시작, 경로를 넣어 이동, 한글·공백·`%`가 든 폴더, 숨김 폴더는 안 보임, `C:`는 드라이브 루트, 새 폴더(같은 이름·쓸 수 없는 글자는 거부, 만든 뒤 그 폴더로), 고른 폴더로 프로젝트 열기, 플러그인 창 위에 뜨고 새 폴더 이름 창은 그 위에 뜸. Esc는 새 폴더 이름 창이 떠 있으면 그 창만, 아니면 폴더 고르기를 닫아(폴더를 눌러 포커스가 없어진 뒤에도). 마지막 프로젝트의 상위 폴더가 없어졌으면 홈에서 시작.
  - 탐색기: `탐색기에서 보기`(경로에 공백이 있어도 그 파일이 선택됨)와 `플러그인 폴더 열기` 둘 다 탐색기 창이 앱 창 앞으로 왔어.
  - 확인 안 한 것: Windows가 밝은 모드일 때(이 PC는 어두운 모드라서 "Windows를 따라감"과 "늘 어두움"이 똑같이 보여), 바탕 화면 바로 가기를 눌러 실행할 때(PowerShell에서 실행해서 봤어), VS Code로 열기(이 PC에 `code`가 없어)와 업데이트 버튼으로 뜨는 창이 앞으로 오는지, 확인 창의 Enter·Esc 키, 다른 화면 배율.

### 설치 파일
- `npm run release`가 `out/release/AgentIDE-Setup-<버전>.exe`를 만들어. Windows에 들어 있는 것만 써: .NET Framework 4의 `csc.exe`(C# 5)로 실행 파일 세 개를 컴파일하고, `tar.exe`로 압축해.
  - `AgentIDE.exe`(런처): 창 없이 `runtime\node.exe app\dist\server.js`를 띄워. `/uninstall`이면 바로 가기·제거 항목·앱 폴더를 지워(`install.ini`와 `app\RELEASE.json`이 있는 폴더만).
  - `window\AgentIDE.Window.exe`(앱 창): `installer/Window.cs`와 `vendor/webview2`의 WebView2 SDK 파일(1.0.4402.50, 해시 고정, Microsoft 서명)로 x64로 컴파일해. SDK DLL 세 개와 SDK 라이선스·고지 파일을 같이 넣어. WebView2 런타임은 넣지 않아(Windows 11에 들어 있어). `window\BUILD`는 이 창을 만든 파일들의 해시야(csc 결과물은 빌드마다 바이트가 달라서).
  - `app\bin\AgentIDE.Pty.exe`(터미널 호스트): `installer/Pty.cs`. 위 "터미널" 참고.
  - 설치 프로그램: exe 뒤에 zip을 붙인 자체 압축 해제 파일. 끝 48바이트에 버전, zip 길이, 표시(`AGIDEPK1`)가 있어.
- 설치 폴더(`%LOCALAPPDATA%\Programs\AgentIDE`): `AgentIDE.exe`, `runtime\node.exe`(빌드한 PC의 Node, 지금 v24), `app\`(dist, package.json, 운영용 node_modules, `RELEASE.json`, `bin\AgentIDE.Pty.exe`), `window\`(앱 창), `install.ini`.
- 관리자 권한 없이 현재 사용자 범위에만 설치해: HKCU 제거 항목, 시작 메뉴·바탕 화면 바로 가기.
- 파일 교체는 `.staging`에 푼 뒤 `app`·`runtime` 폴더를 통째로 바꿔(실패하면 원래대로 되돌려). `window` 폴더는 `BUILD`나 파일 크기가 달라졌을 때만 바꿔. 그때는 열린 앱 창을 닫기 버튼처럼 닫고(5초 안에 안 닫히면 강제로) 바꾼 뒤, 새 서버가 창을 다시 열어(`--no-open`을 빼고 실행). 안 바뀌었으면 창이 열린 채로 새 서버에 다시 연결돼. 서버가 스스로 끝나지 않아 설치 프로그램이 프로세스 트리째 끝내면 앱 창도 같이 끝날 수 있어(서버가 띄운 창이 그 트리에 있고, 모든 창이 WebView2 브라우저 프로세스 하나를 같이 써서 다른 실행에서 연 창도 따라 끝나). 그래서 시작할 때 앱 창이 있었는데 다시 띄울 때 하나도 없으면, 이유와 상관없이 새 서버가 창을 열어. 설치·제거는 앱 창을 먼저 닫고 서버를 끝내. 앱 창은 설치 폴더 경로로만 찾아서, 다른 폴더의 설치본 창은 건드리지 않아. 0.3.4 이하에서 업데이트하면 열려 있던 Edge 창이 그대로 다시 연결되고, 다음 실행부터 앱 창으로 떠. 되돌릴 때 새 폴더를 지우지 못하면 `.failed-<시각>`으로 옮겨 두고(나중에 지움) 옛 폴더를 제자리로 가져와. 예전에는 지우기가 실패하면 옛 폴더를 되돌리는 것까지 건너뛰어서 앱이 안 떴어. 설치 폴더의 node.exe로 돌고 있는 서버가 있으면 먼저 끝내.
- 크기: 운영용 node_modules가 약 360MB(그중 Claude 에이전트 SDK의 Windows 실행 파일이 약 300MB)라서 설치 파일도 크게 나와.
- 서명하지 않았어. SmartScreen 경고가 뜨고, 스마트 앱 컨트롤이 켜진 PC에서는 막혀.
- 검증 (2026-12-18, 임시 폴더에 `/S /dir= /shortcuts= /noreg`로 설치, 분리된 데이터 폴더):
  - 설치 약 60초. 설치본(번들 Node, 운영용 node_modules)에서 Claude 턴 정상, 예전 대화 유지.
  - 바로 가기(대상·작업 폴더·아이콘), `install.ini`, `RELEASE.json` 확인.
  - 실제 GitHub 릴리스 v0.2.0으로 업데이트: 0.1.9 설치본을 Edge 창과 함께(`--keep-alive` 없이) 띄우고 업데이트 → 새 버전 찾기(비공개 저장소, gh 로그인) → 내려받기 약 30초 → 서버 종료 → 설치 프로그램이 파일 교체(약 2분) → 같은 포트·토큰으로 새 서버. 열려 있던 Edge 창이 스스로 다시 연결돼서 서버가 계속 살아 있었고, 다시 확인하면 최신 버전, Claude 턴 정상. `.staging`·`.old-*` 남지 않음.
  - `/uninstall /S`: 실행 중인 서버를 끄고 폴더와 바로 가기를 지움. `/regname=`으로 만든 HKCU 제거 항목(이름·버전·제거 명령)이 써지고 제거 때 지워지는 것도 확인.
  - 업데이트 때 진행 창(`/S` 없이 실행)이 떴다가 닫히는 경로는 돌았어.
  - 확인 안 한 것: 처음 설치할 때의 확인 창, 기본 위치(`%LOCALAPPDATA%\Programs`)와 시작 메뉴·바탕 화면 바로 가기, 설정의 `설치된 앱`에서 제거(이 세션의 샌드박스에서는 그 위치와 HKCU가 앱 전용이라 따로 시험 못 했어), SmartScreen 경고 화면, gh가 없거나 로그인 안 된 PC에서의 안내 문구, 설치 프로그램으로 업데이트한 뒤의 창 새로고침(시험한 두 버전이 같은 커밋이라 BUILD_ID가 같아서 다시 연결만 됐어. 새로고침 자체는 git 방식에서 확인했어).
  - 업데이트로 받은 설치 파일(약 200MB, `%TEMP%\agentide-update`)은 설치본이 업데이트를 확인할 때마다(시작 15초 뒤, 6시간마다, 확인 버튼) 지워. 이 정리는 업데이트로 설치된 새 버전이 하는 일이라서, 이 기능이 들어간 릴리스(v0.2.0 다음)로 업데이트할 때부터 남지 않아. 막 끝난 설치 프로그램이 아직 파일을 잡고 있으면 그 파일만 남기고 다음 확인 때 다시 지워. 가짜 설치본(`RELEASE.json`이 든 앱 폴더)으로 확인했어: 잠기지 않은 폴더는 첫 확인에서 지워지고, 잠긴 파일은 확인을 오류 없이 넘긴 뒤 잠금이 풀리고 나서 다음 확인에서 지워졌어.

### 처음 설정 안내
- `Guide.tsx`. 처음 사용자에게 필요한 설정(폴더, 에이전트 로그인, git 이름)을 단계마다 그 자리에서 하게 하고, 마지막에 대화 방식을 보여 줘. 구성과 문구는 Gemini와 상의했고, 단계별 그림 3장(폴더, 로그인, 이름표)은 Gemini 이미지 생성으로 그려 `src/ui/assets/guide`에 넣었어(배경은 마젠타 단색으로 그리게 해서 지움).
- 저절로 여는 조건은 `config.guideSeen`이 없고 최근 프로젝트도 없을 때. 그래서 업데이트한 기존 사용자에게는 뜨지 않아. 닫으면 `guide.seen`으로 저장해. 서버 포트가 실행마다 바뀌어서 localStorage(출처별)에 두면 매번 처음이 되니까 설정 파일에 둬.
- 로그인 상태: `agents.loginInfo`의 `auth/status`(Claude 어댑터)가 있으면 그걸 쓰고, 없으면(agy) `agents.check`로 프롬프트 없이 세션을 열어 봐. Claude 어댑터는 로그아웃이어도 세션을 열어서 세션만으로는 알 수 없어.
- 터미널 로그인 동안 안내 창은 닫지 않고 숨겨(상태 유지, `modal-back`이 아니라서 Esc도 안 받아) 왼쪽 아래 버튼으로 돌아와. 에이전트 설정·폴더 고르기·확인 창은 안내보다 뒤에 그려서 그 위에 떠.
- 꺼 둔 에이전트는 확인하지 않아. 기본 에이전트(Claude, Gemini)는 꺼져 있어도 목록에 남겨서 다시 켤 수 있어.
- 로그인 버튼은 추천 방법 하나만 보여 주고 나머지는 `다른 방법 N개`에 접어(`src/ui/login.tsx`의 `splitLogin`, 설정 창과 같은 부품).

### 내장 도구와 에이전트 로그인
- 목표: 설치 파일 하나로 다른 프로그램 없이 돌게(사용자 결정, 2026-12-19). 계정 로그인이나 API 키만 사용자가 해.
- `runtime\`에 node.exe와 함께 빌드한 Node의 npm(`node_modules\npm`, `npm.cmd`, `npx.cmd`)과 MinGit(`runtime\git`, Git for Windows 2.56.1, 릴리스 digest로 고정·확인)을 넣어. 서버가 시작할 때 `runtime\git\cmd`와 `runtime\`를 PATH **맨 뒤**에 붙여서(설치본일 때만), 사용자가 깐 git·Node가 있으면 그게 먼저고(설정·자격 증명 도우미 그대로) 없을 때만 앱 것이 쓰여. 에이전트, 터미널, 작업 명령, MCP 서버는 서버의 PATH를 물려받아. `runtime\`은 업데이트 때 통째로 바뀌어서 설치 프로그램은 손대지 않았어.
- MinGit에는 Git Credential Manager(3.1.0, MinGit 기본 설정 `credential.helper=manager`)가 들어 있어서 HTTPS push 때 GCM이 브라우저 로그인을 띄워(실제 push로는 안 해 봤어). Git Bash와 Git LFS는 없어서 터미널 목록에 Git Bash가 안 나오고, LFS를 쓰는 저장소는 사용자가 Git for Windows를 깔아야 해.
- (0.6.0·0.6.1) Gemini CLI(`@google/gemini-cli`, Apache-2.0)를 의존성으로 넣고 기본 `Gemini` 에이전트는 `$gemini-cli --acp`(앱의 Node로 실행)였어. agy는 `Gemini (Antigravity)` 프리셋으로 남겼고, 예전부터 저장된 `gemini` 프로필은 그대로 agy를 써(기본 메모만 agy 설명으로 바뀜).
- 기본 Gemini를 다시 agy로 (2026-12-19, 사용자 결정, 0.6.2): 사용자 PC에서 Gemini CLI가 `session/new`에서 "Gemini API key is missing or not configured."로 실패했어. Gemini CLI는 로그인 방식을 `~/.gemini/settings.json`의 `security.auth.selectedType`에서 읽는데, 구글 로그인 자격 증명(`oauth_creds.json`)은 있는데 그 파일이 없어서 기본값인 API 키 방식으로 떨어졌어. 왜 저장되지 않았는지는 확인 못 했어.
  - 기본 `Gemini`는 `%LOCALAPPDATA%\agy\bin\agy.exe acp`(모델 gemini-4-neon-high, 작업자 모드 `accept-edits`)야. 앱에 든 Gemini CLI는 꺼진 `Gemini CLI` 프리셋(id `gemini-cli`)으로 남겼어.
  - agy는 앱에 들어 있지 않아서 따로 설치해야 해(https://antigravity.google/docs/getting-started/?tab=cli, 빠른 시작의 CLI 탭). 공식 Windows 설치 스크립트(install.ps1, install.cmd)는 `%LOCALAPPDATA%\agy\bin`에 깔아. 거기 없으면 PATH의 `agy`를 써(`resolveCommand`). 실행 파일이 없으면 실행하기 전에 설치 안내를 보여 줘(`missingProgram`, 다른 전체 경로 명령은 경로를 보여 줘). 그래서 "설치만 하면 바로"는 이제 Claude와 git까지만 맞아.
  - agy 1.6.1은 `Continue with Google`, `Gemini API key`, `Gemini Enterprise Agent Platform`, `Log in from the terminal`(`type: terminal`, 인자 `--login` → `agy acp --login`)을 알려 줘. 로그아웃이면 `session/new`가 -32000 "Authentication required"라서 안내의 로그인 단계로 가.
  - 옮기기(`migrateProfiles`)는 설정마다 한 번만 해(`upgradeSavedProfiles`, config.json의 `upgrades`에 `gemini-agy`를 남기고 바로 저장). 그래서 나중에 Gemini CLI로 되돌려도, agy를 나중에 깔아도 다시 바꾸지 않아. 새 설정은 처음부터 표시를 달고 시작해. 0.6.0·0.6.1 기본값 그대로인 `gemini`(`$gemini-cli`, 인자 `--acp`, 모델 비어 있음)는 agy가 설치돼 있을 때만 agy로 바꿔. 이름·색·켜짐·지침·환경 변수·직접 쓴 메모는 그대로야. agy가 없는 PC는 쓰던 Gemini CLI를 그대로 둬. 그렇게 바뀐 뒤에는, 손대지 않은(꺼짐, 기본 이름·색·모델·메모, 지침·환경 변수 없음) `antigravity`를 `gemini-cli` 프리셋으로 바꿔서 같은 agy가 두 번 나오지 않게 해. 세션 id는 저장하지 않아서(시작할 때마다 `session/new`) 옮긴 뒤에 옛 세션을 이어 쓸 일은 없어.
- AI 연동 단순화 (2026-12-20, 사용자 결정, 0.6.3): 에이전트 연결을 최대한 단순하게.
  - 앱에 든 Gemini CLI(`@google/gemini-cli`, 압축 해제 118MB)를 의존성에서 뺐어. Gemini는 agy 하나야. `$gemini-cli` 명령은 이제 "0.6.3부터 빠졌다, agy로 바꿔라"는 오류를 내.
  - 새 설정의 기본 목록은 Claude와 Gemini 둘뿐이야(`DEFAULT_PROFILES`). Codex, GPT, Gemini API, Claude API, 로컬 모델은 에이전트 추가 창의 프리셋으로만 있어(`EXTRA_PRESETS`, 합친 게 `ALL_PRESETS`). `기본 목록 복원`도 둘만 남겨.
  - 저장된 설정은 한 번만 옮겨(`upgradeSavedProfiles`, `upgrades`에 `no-gemini-cli`. 0.6.2의 `gemini-agy`가 없으면 같이 남겨). `$gemini-cli`로 도는 ACP 프로필은 모두 agy로 바꿔(명령·인자·모드 이름, 모델은 agy 기본값. Gemini CLI 모델 이름은 agy에 맞지 않아서). 이름·색·켜짐·지침·환경 변수·직접 쓴 메모는 그대로야. 0.6.2가 넣은 손대지 않은 꺼진 `gemini-cli`와, agy로 도는 `gemini`가 있을 때 손대지 않은 꺼진 `antigravity`는 지워(`dropGeminiCli`). 켰거나 고친 건 남겨. 이 둘의 id를 가리키던 방 설정(리더, 리뷰어, 예약)은 없는 에이전트로 쳐서 건너뛰어(방 테스트로 확인).
  - 이미 갖고 있던 에이전트(꺼진 Codex·API 등)는 지우지 않고, 사이드바가 켜진 에이전트만 보여 주고 꺼진 건 `꺼진 에이전트 N개` 한 줄에 접어(사용자 결정).
  - 에이전트 설정 창은 이름, 모델, API 키, 지침만 펼쳐 두고 나머지(호출 이름, 색, 연결 방식, 실행 명령, 인자, 모드 이름, 환경 변수, API 형식·주소·키 이름·토큰·effort·이미지, 메모)는 `고급 설정`에 접어. 새 에이전트, 실행 명령이 빈 ACP 에이전트, 빈 템플릿·레지스트리를 고를 때, `연결 확인`이 실패할 때는 펼쳐.
  - 로그인은 추천 방법 하나(Claude `claude-ai-login`, Gemini `oauth-personal`, 모르는 에이전트는 첫 방법)를 버튼으로 보여 주고 나머지는 접어(`splitLogin`). 폴더가 없으면 터미널이 필요 없는 방법을 먼저 골라.
- 로그인: initialize에 `clientCapabilities.auth.terminal = true`를 보내고 에이전트가 돌려준 `authMethods`를 걸러 내지 않고 그대로 보여 줘. `type: "terminal"`(또는 `_meta["terminal-auth"]`)은 에이전트 자신의 명령에 그 인자를 붙여 프로젝트 터미널에서 실행하고(Claude 어댑터: `--cli auth login --claudeai|--console` → 앱에 든 claude.exe의 로그인), 나머지는 `authenticate`를 보내 에이전트가 처리해(Gemini: 브라우저로 구글 로그인). 터미널 방법만 열린 프로젝트가 필요해. 터미널 명령은 PowerShell에 타이핑되니까 인자마다 작은따옴표로 감싸고 PowerShell이 작은따옴표로 읽는 `'` `‘` `’` `‚` `‛`를 모두 두 번 써(`psCall`). 줄바꿈 같은 제어 문자가 있으면 실행하지 않아. `.cmd` 에이전트는 cmd.exe용 따옴표를 붙이기 전 경로와 인자(`ResolvedCommand.plain`)를 써. 앱은 자격 증명을 보거나 저장하지 않아. Anthropic 안내는 다른 앱이 Claude.ai 로그인을 대신 제공하는 걸 막고 사용자가 고치지 않은 바이너리에 직접 로그인하는 건 허용한다고 읽었는데, 법률 판단은 아니야(추측).
- ACP의 "인증 필요"는 -32000이지만 다른 실패에도 같은 코드를 쓰는 에이전트가 있어서 좁게 판단해. `session/new`는 MCP 서버와 함께 실패하면(MCP 서버 자신의 인증 오류일 수 있어) 먼저 MCP 없이 다시 열고, MCP 없이도 -32000이거나 오류가 로그인을 말할 때만 "에이전트 설정의 로그인에서 로그인해 달라"는 오류로 바꿔. `session/prompt`의 -32000은 오류가 로그인을 말하거나 `auth/status`가 로그아웃이라고 할 때만 바꾸고, 사용량 한도 같은 다른 오류는 원래 문구 그대로 보여 줘. 로그인 오류는 "안 보냄"(NotSentError)으로 쳐서 방이 그 메시지를 다음 차례에 다시 보내고, 프로세스는 바로 끝내서 다음 차례가 새 프로세스로 그 사이의 로그인을 읽어(로그인을 시작할 때 한 번만 읽는 에이전트가 있을 수 있어서. Claude가 그런지는 몰라). Claude 어댑터는 로그인이 없어도 세션은 만들어(확인함). 로그아웃 상태의 첫 질문에 어떤 오류가 오는지는 실제로 보내 보지 않아서 몰라.
- 검증: 로그아웃 상태(빈 홈 폴더)로 두 에이전트의 initialize와 로그인 목록, Gemini의 인증 필요 오류를 확인했어. 실제 로그인(브라우저)은 사용자 계정 일이라 해 보지 않았어.

### 업데이트
- 배포는 GitHub 공개 저장소(`heekwankim0401-collab/agent-ide`, MIT)야. 처음엔 비공개였고, 2026-12-19에 커밋 이메일을 GitHub noreply 주소로 바꾼 기록으로 같은 이름의 새 공개 저장소를 만들었어(예전 저장소는 `agent-ide-private`로 이름을 바꿔 비공개로 둠, 사용자 결정). 앱이 어떻게 깔렸는지에 따라 두 방식으로 나뉘어.
- **설치본** (`app/RELEASE.json`이 있음): `gh release view`로 최신 릴리스 태그를 보고, 지금 버전보다 높으면 버튼을 띄워. 적용하면 `gh release download`로 설치 파일을 임시 폴더에 받아 `/update /dir=설치폴더 /wait=<서버 pid> /relaunch -- --no-open --port <포트>`로 실행하고 서버는 종료해. 설치 프로그램은 서버가 끝나기를 기다렸다가 파일을 바꾸고, 같은 포트·토큰(환경변수로 물려받음)으로 새 서버를 띄워. 창은 다시 연결되고 BUILD_ID가 바뀐 걸 보고 새로고침해. gh가 없거나 로그인이 안 돼 있으면 GitHub 공개 API로 확인하고 받아.
- 설치본은 내려받은 설치 파일의 SHA256을 릴리스와 맞춰 봐. 기준은 GitHub이 자산마다 주는 `digest`이고, 없으면 릴리스 노트의 `SHA256:` 줄이야. 다르면 파일을 지우고 멈춰. 둘 다 없으면 확인 못 했다고 로그에 남기고 설치해. 깨진 다운로드나 중간에 바뀐 파일을 잡는 용도지, 릴리스 자체가 진짜인지 보증하지는 못해(같은 GitHub에서 오니까).
- **git 폴더**: 서버가 시작 15초 뒤와 6시간마다 `git fetch`로 확인해. 적용은 `git pull --ff-only` → (package.json·package-lock.json이 바뀌었으면 에이전트를 멈추고 `npm ci`) → `scripts/build.mjs` → 재시작. pull이 끝나면 `.git/agentide-update-pending.json`에 표시를 남기고 빌드가 끝나야 지워. `npm ci`나 빌드가 실패해도 다음 확인 때 "끝나지 않은 업데이트"로 보여서 앱 안에서 이어서 할 수 있어(예전에는 이미 최신이라 버튼이 안 떴어).
- 재시작: 기존 서버가 새 서버를 띄우면서 포트와 토큰, 자기 pid를 넘기고 종료해. 새 서버는 이전 pid가 끝나기를 기다렸다가 같은 포트에 붙어. 창은 SSE로 다시 연결되고, `dist/BUILD_ID`(빌드한 커밋)가 바뀐 걸 보고 새로고침해.
- 커밋 안 한 수정(추적 파일)이나 원격에 없는 커밋이 있으면 거부해. 사용자가 앱 폴더에서 직접 개발해도 덮어쓰지 않게 하려는 거야.
- 사용자의 `GITHUB_TOKEN`(세분화 토큰)은 이 저장소를 못 읽어서, 업데이트용 git·gh 명령과 배포 스크립트의 gh만 `GITHUB_TOKEN`·`GH_TOKEN`을 빼고 실행해 gh keyring 로그인을 쓰게 했어(사용자 결정, 2026-12-18).
- 검증: 로컬 가짜 원격으로 자동 확인 → 배지 → 적용(npm ci 포함, 약 2분) → 재시작 → 창 새로고침 → 새 버전 표시까지, 그리고 수정이 있는 폴더의 거부를 확인했어. 실제 GitHub에는 확인(fetch)만 해 봤어.

## 4. 알려진 위험
- **창**: Edge 앱 창은 작업 표시줄·창 모양에서 Edge로 보여서, 앱 전용 WebView2 창으로 바꿨어(사용자 결정, 2026-12-19). Electron보다 설치 파일이 몇 MB만 늘고, 엔진 보안 업데이트는 Windows가 해.
- **스마트 앱 컨트롤(SAC)**: 켜져 있을 때 서명 없는 `electron.exe`와 vite의 rolldown 네이티브 모듈이 막혀서, Electron 대신 Node 서버 + Edge 앱 창으로 바꿨어. esbuild, tsx, node.exe는 통과했어. 사용자가 SAC를 끈 뒤(2026-12-18)에는 `electron.exe`가 더 이상 막히지 않는 것까지 확인했어(Node 모드로 실행). Electron 창 자체는 시험하지 않았어. 서버와 UI가 분리돼 있어서, 나중에 Electron 껍데기를 씌우는 건 창 띄우는 부분만 바꾸면 돼.
- Claude 어댑터는 사용자의 Claude 설정(스킬, MCP 커넥터)을 그대로 불러와. 방 전용으로 제한하는 옵션은 후속 작업이야.
- 플러그인의 MCP 서버는 사용자 권한으로 프로그램을 실행해. 그래서 프로젝트 플러그인은 기본으로 꺼 두고, 켤 때 확인 창을 띄워.
- API 키 에이전트는 플러그인 MCP 서버를 못 써(자체 도구 루프만 있어).
- Codex, 로컬 모델 프리셋은 설치·로그인 환경이 없어서 검증하지 못했어.

## 5. 실행과 검증
- 설치·빌드: `npm install`, `npm run build` (esbuild로 `dist/server.js`, `dist/ui/` 생성). 타입 검사: `npm run typecheck`.
- 실행: `AgentIDE.cmd` 더블클릭. 개발 중에는 `node dist/server.js --keep-alive`.
- 검증한 것 (2026-12-18, 실제 Claude haiku·Gemini neon-low):
  - UI에서 확인: 그룹 채팅, 리더+자문(승인 카드로 파일 수정 허용, 명령 거부), 변경 탭 diff, `/task`와 작업 탭 버튼으로 작업 만들기, 작업 중단, ■ 중단(턴 취소 후 다음 턴 정상), 명령 탭(UTF-8 출력), 파일 미리보기, 에이전트 설정 창에서 모델 변경, 좁은 창 레이아웃.
  - API로만 확인: 작업 diff, 병합(`--no-ff` 커밋 후 worktree·브랜치 정리), 폐기(worktree·브랜치 삭제, 본 작업 트리는 그대로). UI 버튼은 확인 창(confirm)을 띄워서 직접 누르진 않았어.
  - 서버: 토큰 없음·틀림 401, 다른 Origin 403, 다른 Host 421. `AgentIDE.cmd` 실행 → Edge 앱 창 연결, 두 번째 실행은 같은 서버에 창만 추가, 창을 다 닫으면 약 20초 뒤 서버 종료, 서버 재시작 후 대화 복원.
  - API 연결은 가짜 서버 테스트(`npm run test:mock-api`)만 통과했어. 실제 키로는 안 돌려 봤어.
- 확인 안 한 것: 에이전트 추가·삭제, 설정 창의 API 키 저장, 토큰이 바뀐 URL로 같은 창을 다시 열 때의 새로고침 처리, Codex·로컬 모델 프리셋.
- 검증한 것 (2026-12-18, 대화·지침·편집기·플러그인, 분리된 데이터 폴더에서 실제 Claude haiku·Gemini):
  - 대화: 예전 방 파일을 첫 대화로 옮기기(방 설정 유지), 새 대화, 첫 메시지로 이름 짓기, 전환, 이름 바꾸기, 삭제. 서버 재시작 뒤에 예전 질문에 다시 답하지 않는 것.
  - 지침: 전체 지침이 Claude·Gemini 둘 다에 적용, 대화 중에 바꾼 에이전트별 지침이 프로세스 재시작 없이 다음 답부터 적용.
  - 편집기: CRLF+BOM 파일을 고쳐 저장해도 BOM·CRLF 유지, 밖에서 바뀐 파일 저장 시 충돌 창, 에이전트가 고친 열린 파일 자동 새로고침, 새 파일(중간 폴더 포함)·이름 바꾸기·휴지통 삭제.
  - 플러그인: 예제 만들기, API로 설치와 중복 설치 거부, 켜고 끌 때 에이전트 재시작, `/명령` 팝업과 펼치기, MCP 도구를 Claude와 Gemini(agy 1.6.0)가 실제로 호출, 프로젝트 플러그인 기본 꺼짐, `task` 명령 이름 거부.
  - 확인 안 한 것: http MCP 서버, 설치·삭제 뒤 에이전트 재시작 경로, 줄바꿈이 섞인 파일의 저장.

- 검증한 것 (2026-12-18, 되돌리기·자동 리뷰·ask_agent·알림, 분리된 데이터 폴더에서 실제 Claude haiku·Gemini neon-low):
  - 되돌리기 단위 시험(git 저장소인 폴더와 아닌 폴더): 같은 내용이면 같은 체크포인트, 추가·수정·삭제 목록과 diff, 미리 보기, CRLF+BOM·바이너리 파일 바이트 그대로 복원, 새로 생긴 파일과 빈 폴더 삭제, `.gitignore` 파일·20MB 넘는 파일·안쪽 git 저장소는 안 건드림, 프로젝트 `.git`에 인덱스가 안 생김, 되돌리기 취소.
  - 실제 턴: Claude가 파일 2개를 바꾼 턴에 칩·diff가 붙고, 되돌리기 → 되돌리기 취소, 되돌린 뒤 git 상태가 원래 커밋과 같음. 다음 턴에서 Claude가 되돌린 사실을 알고 있었어. UI에서 `↶ 이 턴 전으로` → 확인 창(바뀔 파일 목록) → 되돌리기, 열려 있던 편집기가 새 내용으로 바뀜, diff 창.
  - 자동 리뷰: Claude 수정 → Gemini 리뷰(0으로 나누기 지적, `@claude`) → Claude 답. 병렬 작업 완료 뒤 Gemini 리뷰(`LGTM`).
  - ask_agent: Claude(리더) → Gemini, Gemini(리더) → Claude, Gemini(그룹 채팅의 자문) → Claude 모두 승인 카드 없이 답을 받아 이어서 답함. 질문 중 ■ 중단 → 양쪽 턴 취소, 그 뒤 두 에이전트 정상.
  - 먼저 따로 시험: 150초 걸리는 MCP 도구를 Claude·agy가 리더와 자문(plan 모드) 둘 다에서 끝까지 기다림.
  - 알림: 브라우저 창에 가짜 `Notification`·`hasFocus`를 넣어 승인 카드, 답 끝남, 작업 완료 알림과 제목 `(n)`·포커스 때 지우기 확인. 실제 Edge 앱 창: 새 프로필, 그리고 Edge가 이미 쓴 프로필에 47615를 다른 프로그램이 잡고 있어서 빈 포트(60029)로 뜬 경우 둘 다, 서버가 적은 허용이 Edge를 켜고 끈 뒤에도 남고, 같은 프로필·주소의 페이지에서 `Notification.permission`이 `granted`이고 알림이 뜸(`onshow`).
  - `npm run test:room`(가짜 에이전트): 리뷰 뒤 `@리뷰어` 답이 왕복을 만들지 않음(수정 전 코드로는 한도까지 왕복하는 걸 재현), 고칠 때마다 다시 리뷰·메시지당 2번, 체크포인트·되돌리기·되돌리기 취소, ask_agent 규칙(답하는 쪽은 못 물음, 자기 자신 불가, 묻는 쪽 다음 차례에 답 중복 없음, 답한 쪽의 안 읽은 메시지 유지).
  - 확인 안 한 것: 150초보다 오래 걸리는 질문(agy의 MCP 대기 한도), 질문 중 묻는 쪽이 스스로 포기하는 경로, 실제 Windows 알림을 눌러 창이 앞으로 오는지, 사용자가 Edge에서 알림을 차단한 경우, git이 없는 PC, 큰 프로젝트에서 스냅숏 시간, 리뷰 diff가 40KB를 넘을 때.

- 고친 것 (2026-12-18, 적대적 리뷰의 "높음" 5건, 리뷰어의 재현 스크립트가 고친 뒤 반대 결과를 내는 걸 확인):
  - 토큰 없는 잘못된 URL(`/%E0%A4%A`, `//`) 하나로 서버가 죽던 것 → 요청 처리 전체를 감싸서 400. 처리 안 된 rejection은 로그만, 예외는 `shutdown()`으로 저장 뒤 종료.
  - 작업 병합 실패 때 사용자가 하던 병합까지 `merge --abort` 하던 것 → 진행 중인 git 작업이 있으면 병합을 시작하지 않음.
  - 되돌리기가 정션을 따라 프로젝트 밖 파일을 지우고 덮어쓰던 것, `.gitignore`가 바뀐 턴을 되돌리면 `.env`를 지우던 것 → 위 "되돌리기" 참고.
  - 편집기가 CP949 파일을 저장하면 한글이 깨지던 것 → 읽기 전용.
  - `npm run test:room`에 .gitignore·정션(링크 생기기 전 체크포인트 포함)·병합 시험, `npm run test:server`에 잘못된 URL·CP949 읽기/저장 시험을 넣었어.
  - 확인 안 한 것: 확인 창의 "그대로 둘 파일" 목록과 편집기의 CP949 안내를 실제 창에서 본 것, 실제 에이전트 턴에서의 동작.

- 고친 것 (2026-12-18, 적대적 리뷰의 "중간" 12건. 리뷰어의 재현 스크립트가 고친 뒤 반대 결과를 내는 걸 확인):
  - API 에이전트가 `.git/hooks`에 쓸 수 있던 것 → 위 "권한".
  - 중단이 안 먹던 두 경우(에이전트 시작 중, 취소를 무시하는 에이전트), 중단 직후 보낸 메시지에 중단한 차례의 멘션이 살아나던 것 → 위 "중단".
  - 차례 도중 프로젝트를 바꾸면 이전 프로젝트 대화가 새 프로젝트에 저장되던 것, 실행 설정을 바꾸면 에이전트가 대화를 잊던 것 → 위 "대화(세션)".
  - `ServerName`만 보고 자문의 명령을 허용하던 것, 자문 모드 설정 실패를 무시하던 것 → 위 "권한"과 "ask_agent".
  - 잠긴 파일 하나로 스냅숏이 조용히 실패하던 것 → 위 "되돌리기".
  - 작업이 커밋 안 한 변경 없이 시작되던 것, 스스로 커밋한 작업을 "바뀐 파일이 없어"로 알리던 것, worktree 만드는 중 중단한 작업이 그대로 돌던 것 → 위 "저장 위치" 아래 병렬 작업 줄.
  - 자동 리뷰가 리뷰어의 대기 차례를 가로채던 것, 남은 질문이 대상의 세션에 겹치던 것 → 위 "자동 리뷰"와 "ask_agent".
  - 시험: `npm run test:room`에 위 경우들(가짜 에이전트, 잠긴 파일은 PowerShell로 잠금), 새 `npm run test:driver`에 가짜 ACP 에이전트(`scripts/fake-acp.mjs`)로 시작 중 중단·취소 무시·자문 모드 실패·동시 프롬프트, 브리지 취소.
  - 확인 안 한 것: 실제 Claude·Gemini로 중단, 자문 차례, ask_agent 왕복(가짜 에이전트로만 확인). 실제 agy의 `tool_call` 갱신에 `name`이 붙는지(안 붙으면 자문의 질문에 경고가 뜰 수 있어).

- 고친 것 (2026-12-18, 적대적 리뷰의 "낮음" 3건):
  - 리드 모드에서 사용자가 리더와 자문을 같이 부르면 자문 답이 리더에게 안 돌아가던 것 → 위 "협업 방식".
  - 상태 파일을 제자리에 써서 반쪽 파일이 남을 수 있었고, 깨진 파일을 조용히 기본값으로 덮던 것 → 위 "저장 위치".
  - 작은 것들:
    - 스트리밍 중 메시지 전체를 80ms마다 다시 보내던 것: 이제 늘어난 글(`message-delta`, 시작 위치 포함)만 보내고, 시작·끝과 덧붙이기가 아닌 변경만 통째로 보내. 리뷰어 측정 193KB 답에서 SSE 30.8MB(163배)가 0.4MB(2배)로 줄었어. 창은 시작 위치를 보고 이어 붙이고, 중간에 들어온 창도 같은 결과가 돼.
    - `search_text` 정규식이 서버를 멈추던 것 → 위 "API 연결".
    - `..`로 시작하는 이름을 프로젝트 밖으로 보던 것, 다른 드라이브의 플러그인 폴더를 설치 못 하던 것: 경로 판정을 `src/core/paths.ts` 하나로 모았어.
    - 대소문자만 바꾼 이름 변경이 체크포인트에 안 잡히던 것: 저장한 경로마다 디스크의 실제 이름과 비교해서 옛 표기를 인덱스에서 빼. 20MB 규칙은 동작을 두고 README·이 문서를 실제 동작대로 고쳤어(위 "되돌리기").
    - worktree 정리 결과를 무시하던 것 → 위 "저장 위치"의 병렬 작업 줄.
    - 업데이트: 설치 파일 해시 확인, git 모드의 끝나지 않은 업데이트 → 위 "업데이트". 설치 롤백 → 위 "설치 파일".
    - Edge `Preferences`를 빈 설정으로 덮을 수 있던 것 → 위 "저장 위치".
    - 1200개 넘는 대화의 잘라내기, 차례 중 `room.clear`: 중간 12건을 고칠 때 이미 고쳐졌어(재현 스크립트로 다시 확인).
  - 시험: `npm run test:room`에 자문 답 되돌리기, 스트리밍(이벤트를 UI 리듀서로 재생해 끝 글이 서버와 같은지, 중간 참여 창 포함), 정규식 시간 제한·중단, `..` 이름, 대소문자 이름 변경과 되돌리기, 잡힌 worktree 폴더. `npm run test:server`에 깨진 설정·키 파일, `..` 이름, SHA256 확인.
  - 실제로 돌린 것: 이 코드로 만든 설치 파일(버전만 0.3.0)을 임시 폴더에 깔고, `runtime`을 다른 프로세스가 잡은 채 다시 설치해서 롤백(종료 코드 2, `app`·`runtime` 그대로, 남은 폴더 없음). 그 설치본에서 실제 v0.3.2 릴리스로 업데이트해서 0.3.2로 다시 뜨는 걸 확인했어. "SHA256과 맞아(요)" 로그는 설치본의 서버 출력에서는 찾지 못해서, 같은 다운로드를 소스의 업데이터로 직접 돌려 확인했어(GitHub 자산의 digest와 일치).
  - 확인 안 한 것: 실제 다른 드라이브의 폴더에서 플러그인 설치(경로 판정만 시험), 롤백 중 새 폴더 지우기가 실패하는 경우(다른 프로세스가 막 풀린 새 파일을 잡아야 해서 재현 못 함), git 모드에서 빌드가 실패한 뒤 이어서 하기(코드만), 업데이트 창의 새 문구를 실제 창에서 본 것(경고 배너는 깨진 `config.json`으로 띄워서 보이고 `확인`으로 닫히는 걸 봤어), 실제 에이전트로 스트리밍.

- 검증한 것 (2026-12-19, 기능 10가지, 분리된 데이터 폴더에서 가짜 ACP 에이전트 `scripts/fake-acp.mjs`의 `rich`·`slow` 모드):
  - 연결 확인: UI에서 "연결됐어요"와 모델 목록.
  - git: 임시 저장소와 로컬 bare 원격으로 커밋 전 상태(브랜치 없음), 고른 파일만 커밋하고 스테이징된 다른 파일 유지, 삭제·공백·괄호 이름, 빈 메시지·원격 없는 push 거부, 첫 push의 upstream, 새 브랜치, 잘못된 브랜치 이름 거부. UI에서 초안 → 커밋 → push. GitHub이 아닌 원격에서 `PR 만들기`가 gh 오류를 그대로 보여 줌.
  - 검색: 다른 대화의 메시지로 이동해 깜빡임, `Ctrl+F` 강조.
  - 할 일·사용량·시간: 저장과 표시, 모델을 세션 유지한 채 바꾸기(`prompt 2 … model=smart`)와 기본으로 되돌릴 때 다시 띄우기.
  - 단축키: `Ctrl+P`, `Ctrl+/`, 느린 에이전트를 `Esc`로 중단, 흐르는 시간.
  - 미리보기: 떠 있는/없는/바깥 주소 확인, example.com 거부, localhost 페이지, 탭을 바꿔도 페이지 상태 유지, 페이지의 `target=_top` 링크 막힘, 답이 끝난 뒤 새로고침, 대화 속 주소 칩.
  - 터미널: PowerShell 색·한글 출력, `Read-Host` 입력, `Ctrl+L`, 탭 전환·새로고침 뒤 복원, `ping -t`가 돌던 cmd를 닫으면 PING.EXE가 남지 않음, 크기 변경(`mode con`).
  - 내보내기·요약: API로 받은 Markdown, UI에서 ⤓ 내려받기 시작, `/summary` → 확인 창 → `(이어서)` 대화와 요약 알림.
  - 실제 앱 창(이 코드로 만든 설치 파일, 버전만 0.3.99, 임시 폴더에 `/S /dir= /shortcuts=none /noreg`로 설치): `app\bin\AgentIDE.Pty.exe`가 들어가고 터미널이 그걸로 뜸. WebView2에서 `Ctrl+P`(인쇄 창 대신 빠른 열기), `Ctrl+F`(WebView2 찾기 대신 앱 찾기), `Ctrl+/`, `Ctrl+N`(새 창 대신 새 대화), `Ctrl+B`가 앱 단축키로 동작. 터미널 안의 `Ctrl+C`는 ping을 멈추고 `Ctrl+F`는 셸로 감. 미리보기는 WebView2의 CSP에서도 localhost 페이지가 뜨고 `target=_top` 링크가 막힘. `/export`는 WebView2가 묻지 않고 사용자의 `다운로드` 폴더에 저장하고 다운로드 창을 띄움. 창을 닫으면 약 20초 뒤 서버와 터미널 호스트가 같이 끝남.
  - 요약: 8초 걸리는 가짜 에이전트로 요약하는 동안 안내 줄과 `Fake2 응답 중`이 보이고, 메시지 보내기와 두 번째 요약이 거부되고, 끝나면 새 대화가 열림. Esc로 취소하면 새 대화 없이 `중단했어요`.
- 확인 안 한 것: 실제 Claude·Gemini로 도구 상세·이미지·할 일·사용량·모델 바꾸기(ACP 형식대로 만들었지만 가짜 에이전트로만 확인), 실제 GitHub PR 만들기, 이미지 끌어 놓기·붙여 넣기(파일 고르기만), 실제 에이전트의 요약 품질, 아주 긴 대화의 요약 시간, 터미널을 연 채로 업데이트·재설치(서버가 끝날 때 터미널 호스트도 끝나니 `app\` 교체를 막지 않을 거라고 보지만 추측이야).

- 검증한 것 (2026-12-19, vmux와 비교해 넣은 기능 6가지, 분리된 데이터 폴더와 임시 프로젝트, 가짜 ACP 에이전트, 가짜 `gh.exe`(csc로 빌드, 인자를 로그에 남기고 PR 주소를 돌려줌), 로컬 bare 원격):
  - 훅: `npm run test:room` 22절(복사·준비·준비 파일 커밋 제외·확인 실패면 병합 안 함·성공이면 병합·병합 후 명령과 환경 변수·준비 줄 실패·폐기가 도는 확인을 멈춤). 창에서 설정 상자, 준비 메시지, 확인 실패의 한국어 출력, `확인 없이 병합`.
  - 여러 에이전트: 23절(한 줄에 두 이름이면 한 묶음, `@all`, 에이전트가 아닌 `@이름`은 할 일에 남음, 묶인 작업은 하나씩 리뷰 안 함, 고른 작업 병합과 나머지 폐기). 창에서 `2명에게 맡기기`, 묶음 카드, 폐기될 작업을 적은 확인 창, 확인 명령이 실패하면 다른 작업이 그대로 남는 것, `확인 없이 이걸로 병합`.
  - PR: 24절(가짜 gh를 PATH 앞에 두고 push된 브랜치, `gh pr create` 인자, 원격에 없는 기준 브랜치면 `--base` 생략, origin 없으면 거부). 창에서 PR 링크, 가짜 원격에 브랜치, 프로젝트는 원래 브랜치 그대로.
  - 작업 폴더: `npm run test:server` 7절(목록, 읽기, 밖 경로·밖으로 나가는 정션 거부, 병합된 작업 거부, 개발 서버 명령 없으면 거부, 터미널이 작업 폴더에서 열림)과 room-test 13절(`releaseFolder`가 폴더를 지우기 전에 불림). 창에서 개발 서버 터미널(명령 출력까지), 파일 보기, Esc, 터미널이 열린 작업을 폐기하면 터미널이 닫히고 폴더가 지워짐.
  - 시작 구성: server-test 8절(저장 검사, 적용으로 에이전트·방 설정 변경, 터미널이 명령을 입력해 실행, 다시 적용하면 터미널 그대로, 열 때 자동 적용에 터미널 안 늘어남, 지우기). 창에서 `지금 상태로 새로 만들기` → 편집 → 적용(모드·에이전트·터미널·탭), 미리보기 주소만 바꾸는 구성, 자동 적용 구성이 있는 프로젝트로 서버를 다시 켜면 창이 미리보기 탭과 그 주소로 열림(처음엔 창이 붙기 전에 보낸 이벤트가 사라져서 안 됐고, 고친 뒤 확인).
  - 환경 점검: server-test 9절(`GIT_CONFIG_GLOBAL`을 임시 파일로: 이름·이메일 고치기와 입력 검사, `.env`가 있으면 커밋 안 함, `.gitignore` 뒤 첫 커밋에 `.env` 없음, 방이 저장소로 인식, 커밋 있으면 거부). 창에서(역시 임시 git 설정, 로그인 안 된 척하는 가짜 gh) 전체 목록, 저장소·첫 커밋 두 단계, 이름·이메일 저장 뒤 다시 점검, `터미널에서 로그인`이 터미널 탭에서 `gh auth login` 실행.
- 흔들린 것: server-test 8절의 "터미널이 명령을 입력해 실행"이 10초 대기에서 한 번 실패했어. 20초로 늘린 뒤 두 번 통과했지만, PowerShell이 늦게 뜬 건지 입력이 사라진 건지는 몰라. 실패하면 터미널 출력 끝을 찍게 해 뒀어. (2026-12-19 뒤: 입력을 프롬프트가 보인 뒤로 미뤘어. 위 "작업 폴더에서 터미널".)
- 확인 안 한 것: 묶음에서 PR을 만든 작업이 `이걸로 병합` 뒤에도 남는 것(코드만), 실제 GitHub에 PR 만들기(가짜 gh만), 실제 Claude·Gemini로 여러 에이전트 비교(가짜 에이전트만), 진짜 WebView2 앱 창에서 이 기능들(브라우저 창으로만 봤어. 환경 점검의 "앱 창" 줄이 WebView2에서 ✓가 되는 건 서버 시험에서 `inAppWindow`로만), WebView2 런타임이 없는 PC의 Edge 대체 창 표시, 실제 `gh auth login` 흐름, 아주 큰 프로젝트에서 첫 커밋(경로 목록을 한 번에 읽어), 오래 걸리는 준비 명령(`npm ci`)의 30분 제한.

- 고친 것 (2026-12-19, Gemini 검토. 최근 6개 기능의 diff를 Gemini(gemini-4-neon-high, 읽기 전용)에 보내 12건을 받고, 코드와 대조해 맞는 것만 고쳤어):
  - 높음: 훅 임시 파일 지우기 실패로 서버가 꺼지던 것, 준비가 만든 안쪽 저장소 때문에 복사한 파일(`.env`)이 작업 커밋에 들어가던 것 → 위 "병렬 작업 훅".
  - 중간: 동시 병합, 폐기와 병합 확인이 겹치는 것, 돌던 작업을 폐기하면 폴더가 남는 것 → 위 "병렬 작업 훅". 열면서 입력하는 명령의 시점, 개발 서버의 셸·환경 변수, 터미널 탭(첫 출력 두 번, 새 터미널로 안 넘어감), PR 중에 뜨던 아무것도 안 하는 `명령 중지` → 위 "작업 폴더에서 터미널". 시작 구성 5가지 → 위 "시작 구성". 첫 커밋 보호 목록과 정션·상위 저장소 → 위 "환경 점검".
  - 낮음: PR 본문 길이와 빈 브랜치 → 위 "작업 브랜치로 PR". 환경 점검의 git 설정 오류 표시·겹치는 에이전트 확인, git 이름 저장 → 위 "환경 점검". `.git` 변형 이름과 링크 폴더 패턴 → 위 "병렬 작업 훅".
  - 검토가 짚지 않았는데 시험하다 찾은 것: `commitAll`이 `git add -A` 실패를 무시해서 작업이 "바뀐 파일이 없어요"로 사라지던 것.
  - 시험: `npm run test:room` 24절(본문 파일, 4만 자 본문, 새 커밋 없는 브랜치)과 새 25절(안쪽 저장소와 복사 파일, 동시 병합 둘, `git add` 실패, 폐기 뒤 늦게 쓰는 에이전트, 두 번 폐기, `.git.`·`.GIT`·`GIT~1`·링크 폴더 패턴, 상위 저장소). 새 시험은 고치기 전 코드로 돌려서 모두 실패하는 것을 확인했어(동시 병합은 실제로 `index.lock`에서 부딪혔고, `GIT~1/config`는 실제로 복사됐고, 4만 자 본문은 `ENAMETOOLONG`). `npm run test:server` 7·8·9절에 개발 서버(cmd를 골라도 PowerShell, `AGENTIDE_TASK_ID`·`AGENTIDE_TASK_DIR`), 바깥 미리보기 주소 거부, 빈 에이전트 목록, 동시 적용, `-x %PATH%` 이름, 정션이 있으면 첫 커밋 안 함.
  - 창에서 본 것(브라우저 창, 임시 데이터 폴더, 가짜 ACP 에이전트 `rich`): 터미널 하나가 열린 채로 작업 카드의 `개발 서버`를 누르면 터미널 탭이 새 터미널로 넘어가고, 프롬프트 뒤에 명령이 한 번만 입력되고 서버가 응답함. 미리보기가 "응답이 없어요"를 띄운 상태에서 4초 뒤에 서버를 켜는 시작 구성을 적용하면, 그 표시가 바로 사라지고 서버가 뜨자 페이지를 다시 불러옴. `지금 상태로 새로 만들기`의 "함께 적용하는 설정"(리더·실행 에이전트·동시 작업·왕복)과 `빼기` 뒤 저장하면 그 설정이 빠짐.
  - 확인 안 한 것: 훅 임시 파일이 실제로 잠긴 경우(재현 못 해서 코드만), 바뀐 파일이 없는 작업에 PR 버튼이 없는 것과 PR 중에 `명령 중지`가 안 뜨는 것(코드만), 동시 적용 시험은 두 요청이 겹치지 않고 차례로 처리돼서 잠금이 실제로 거부하는 경로는 코드만, 진짜 WebView2 앱 창.
- 고친 것 (2026-12-19, 두 번째 검토. 위 수정을 서브에이전트(fable, 노력 xhigh)가 적대적으로 검토해 중간 3건, 낮음 7건을 냈고, 코드와 재현 스크립트로 맞는 걸 확인한 뒤 모두 고쳤어):
  - 중간: 앞 작업의 병합 후 명령 뒤에서 기다리는 병합을 뺄 수 없던 것(이번 첫 수정이 만든 회귀) → 위 "병렬 작업 훅"의 대기 표시·`대기 취소`. 시작 구성의 에이전트가 모두 지워진 경우 전역 에이전트가 다 꺼지던 것 → 위 "시작 구성". 준비가 만든 파일이 많으면 `git add -A`가 60초에 걸려 작업이 실패하고 원인이 줄바꿈 경고에 가려지던 것 → 위 "병렬 작업 훅"(준비 파일은 아예 add하지 않음, 5분 제한, 시간 초과 문구, `index.lock` 정리, 멈춘 작업의 폴더 diff).
  - 낮음: 커밋 중 폐기·중단 뒤의 "완료"와 자동 리뷰, 방을 닫은 뒤에도 돌던 병합 줄과 업데이트, 폐기 중 표시와 그동안의 작업 터미널 → 위 "병렬 작업 훅". 시작 명령 입력 시점(갈린 제어 문자, 프로필 로딩, 멈추지 않는 출력에서 사라지던 15초 상한), 새로 고친 뒤 터미널 탭의 이전 출력 → 위 "작업 폴더에서 터미널". 첫 커밋 목록이 `.npmrc`·`.env.example`·공개 키를 막던 것, 안쪽 저장소를 포인터로만 담던 것 → 위 "환경 점검".
  - 시험: `npm run test:room` 새 26절(대기 병합의 표시·취소·폐기, 닫은 뒤 대기 병합 안 함, 준비 파일 1500개와 에이전트가 직접 스테이징한 경우, 커밋 전에 멈춘 작업의 폴더 diff, 커밋 중 폐기·중단, git 오류 문구, 첫 커밋의 키·설정 파일과 안쪽 저장소, 시작 명령 시점 4가지)과 25절의 폐기 중 표시. `npm run test:server` 8절에 지워진 에이전트만 남은 시작 구성. 검토자의 재현 스크립트도 새 코드에서 돌려 봤어: 대기 중 폐기는 바로 되고, 닫은 뒤 대기 병합은 안 돌고, 커밋 중 폐기·중단에 리뷰 요청이 0개, 준비 파일 1만 4천 개인 작업이 81초 만에 `완료`(예전엔 60초에 실패).
  - 창에서 본 것(브라우저, 임시 데이터 폴더, 가짜 ACP 에이전트): 40초짜리 병합 후 명령 뒤의 병합 카드에 `병합 대기`·기다리는 대상·`대기 취소`, 대기 취소 뒤 다시 `완료`와 버튼, 대기 중 폐기가 바로 `폐기됨`. 페이지를 새로 고치고 다른 터미널을 연 뒤 터미널 탭을 열어도 앞 터미널의 이전 출력이 남아 있음.
  - 확인 안 한 것: `폐기 중` 표시를 창에서는 못 봤어(가짜 에이전트가 너무 빨리 멈춰서. 방 시험으로만), 폐기 중 작업 터미널 거부와 바쁠 때 업데이트 거부(코드만), `git` 시간 초과 뒤 `index.lock` 지우기(5분이라 코드만), 실제 셸에서 프로필이 늦게 뜨는 경우(가짜 출력으로만), 진짜 WebView2 앱 창.
  - 검토 밖에서 본 것(추측): 병합 후 명령이 막 시작될 때 방을 닫으면, 프로세스 트리 종료가 막 생긴 자식(node)을 놓쳐서 그 명령이 끝까지 돌고 `dispose`가 그만큼 기다리는 경우가 한 번 있었어(다시 돌렸을 땐 안 생김). `hooks.ts`의 종료 방식 문제로 보이고, 이번엔 안 고쳤어.

- 넣은 것 (2026-12-19, 다른 IDE·개발자 커뮤니티를 둘러보고 고른 9가지: 후속 지시, 겹침 경고와 최신 반영, 다른 작업 알려 주기, 작업 계획 승인, 병합 전 할 일과 PR CI, 작업 비용·시간, ACP 레지스트리, 브라우저 검증, 예약 실행) → 위 해당 절.
  - 시험: `npm run test:room` 27~35절(후속과 재시작, 실패·취소·PR 작업, 겹침·최신 반영·충돌 해결·충돌 표시가 남은 경우·확인 중 다른 병합이 들어온 두 작업, 준비 파일 목록이 없는 옛 작업의 최신 반영과 빈자리를 기다리는 최신 반영의 중단(28b), 다른 작업 안내, 계획 승인·버리기·두 번 승인, 할 일과 병합, PR 요약과 가짜 gh, 비용 합계, 레지스트리 거르기와 프로필, Playwright 서버 인자와 공백 있는 경로의 `.cmd`를 에이전트처럼 띄우기, 시계를 바꿔 가며 예약). `npm run test:driver`에 스크린샷을 돌려주는 가짜 에이전트(`image` 모드). `npm run test:server`에 레지스트리(로컬 파일)와 브라우저 플러그인. 네 시험 모두 한 번에 통과(room 209, server 49, mock-api 10, driver 17). 28b는 고치기 전 코드로 돌려서 두 검사가 실패하는 것도 확인했어.
  - 다른 작업 안내가 프롬프트에 다른 작업 제목을 넣으면서, 프롬프트 전체에서 글자를 찾던 옛 시험(25·26·27·28절)의 가짜 에이전트가 남의 작업 제목에 걸렸어. 시험은 이제 프롬프트에서 그 작업의 줄만 봐(`own()`).
  - 창에서 본 것(브라우저 창, 임시 데이터 폴더, 가짜 ACP 에이전트. 리더용으로 파일 내용을 그대로 말하는 `say` 모드를 더함): 도구 결과의 스크린샷 썸네일(PNG·GIF, `/att/`로 열림), 계획 카드에서 할 일 글과 에이전트를 고친 뒤 승인하면 고친 대로 작업이 생김, 합계 줄과 작업별 시간·비용, 다른 작업과 같은 파일 경고, 할 일이 남으면 `병합`이 꺼지고 체크하면 켜짐, diff 줄 코멘트를 달면 후속 지시 상자가 열리고 코멘트만으로 보낼 수 있음, 한 작업을 병합하면 다른 작업에 프로젝트 변경 경고와 `커밋 2개`·`최신 반영`, 충돌하는 최신 반영이 에이전트를 거쳐 취소되고 작업은 그대로, 레지스트리에서 고르면 설정 창이 채워짐(Windows 실행 파일만 있는 항목은 받기 링크와 안내만), 예약 만들기와 `지금 실행`, `브라우저 검증 추가`.
  - 창에서 보다가 고친 것: 열어 둔 diff가 후속 지시·최신 반영 뒤에도 옛 내용 그대로였던 것(작업의 상태·시작 커밋·diffStat이 바뀌면 다시 불러. 고친 뒤 diff를 열어 둔 채 후속 지시를 보내면 `+1,4`가 `+1,6`으로 바뀌는 것까지 창에서 봤어), 예약 줄이 좁아서 이름이 한 글자로 잘리고, 만들자마자 한 번도 안 돈 예약에 `마지막 …`이 나오던 것(만들 때 적는 `lastRun` 때문. 이제 그 예약이 만든 작업으로 `마지막 실행`을 보여), `지금 실행`의 안내가 정한 시각을 적던 것(바뀐 문구는 창에서 다시 보지 않았어), 계획 카드가 같은 메시지를 새 객체로 다시 받으면(다시 연결 등) 고친 내용이 지워질 수 있던 것(내용이 바뀔 때만 되돌림).
  - 확인 안 한 것: 진짜 WebView2 앱 창(브라우저 창으로만), 카드의 PR 줄(가짜 gh로 방 시험만), 계획 카드가 다시 받을 때 고친 내용을 지키는 것(그런 갱신을 창에서 만들지 못해 코드만), 실제 GitHub PR의 상태 읽기(공개 PR로 요약만 맞춤), 실제 Claude·Gemini로 후속·충돌 풀기, Playwright MCP 플러그인 실행(패키지를 받아야 해서 안 돌림), 레지스트리 에이전트 실행(하나도 안 돌림), 실제 에이전트가 스크린샷을 어떤 모양으로 돌려주는지(가짜 에이전트로만), 실제 시각에 맞춰 도는 예약(시계를 바꾼 시험만), 30초마다 프로젝트 HEAD를 보는 겹침 갱신(코드만).

## 6. 이후 단계 (MVP 이후)
- 덜 급한 것(vmux 비교에서 뺀 것): ACP 에이전트 프리셋 더(OpenCode, Qwen Code), 여러 프로젝트를 동시에 열기
- `delegate_task`(턴 안에서 병렬 작업 맡기기) MCP 도구
- 편집기 탭(여러 파일 열어 두기), 프로젝트 전체 텍스트 검색
- 체크포인트 저장소 정리(오래된 스냅숏 지우기)
- 코드 서명 (SmartScreen 경고 없애기)

# AgentIDE 설계

여러 AI 에이전트(Claude, GPT, Gemini, 로컬 모델)가 한 대화방에서 서로 대화하고 함께 개발하는 Windows 데스크톱 앱이야.

## 1. 확정된 요구사항

| 항목 | 결정 |
|---|---|
| 형태 | 데스크톱 앱. 로컬 Node 서버(127.0.0.1) + React UI를 Edge 앱 창(`msedge --app`)으로 띄워. 빌드는 esbuild |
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
Edge 앱 창 (React UI: 대화방·에이전트·파일·diff·작업·명령창)
    │  fetch POST /api/<동작>  +  SSE /api/events
    ▼
Node 로컬 서버 (src/server, 127.0.0.1 전용)
    │
    └─ core (UI와 무관한 Node 모듈, 헤드리스 테스트 가능)
         ├─ Room: 공유 대화 기록, 라우팅, 역할, 루프 제한, 중단
         ├─ AgentDriver (공통 인터페이스)
         │    ├─ AcpDriver: ACP 에이전트 (agy, Claude 어댑터, codex-acp, gemini CLI …)
         │    └─ ApiDriver: OpenAI 호환(OpenAI, Gemini API, Ollama, LM Studio) / Anthropic
         │         └─ 자체 도구 루프: list_files, read_file, search_text, write_file, run_command
         ├─ Tasks: 병렬 작업 = git worktree + 브랜치, 병합·폐기
         └─ proc: 프로세스 생성, 트리 종료(taskkill /T /F), 중첩 Claude 환경변수 제거
```

### 에이전트끼리 대화하는 방법
- 방에는 **공유 대화 기록** 하나가 있어. 각 에이전트에는 **자기 마지막 차례 이후의 새 메시지(델타)** 만 보내. CLI 에이전트는 자기 세션에 앞의 맥락을 이미 갖고 있어.
- 메시지에 `@이름`을 쓰면 그 에이전트 차례가 돼. 사용자든 에이전트든 같은 규칙이야.
- 첫 메시지 앞에 역할 안내(이름, 참가자, 역할, 멘션 규칙)를 붙여. 시스템 프롬프트 방식이 에이전트마다 달라서 프롬프트 앞에 붙이는 방식으로 통일했어.
- **루프 제한**: 사용자 메시지 하나당 에이전트 차례는 최대 N번(기본 8). 중단 버튼을 누르면 모든 진행 중인 턴에 `session/cancel`을 보내.

### 협업 방식 (방 모드)
| 모드 | 기본 수신자 | 역할 |
|---|---|---|
| 그룹 채팅 | 멘션이 없으면 활성 에이전트 전원이 차례로 답해 | 전원 자문(읽기 전용). 실행 권한은 사용자가 지정한 에이전트만 |
| 리더 + 자문단 | 리더 | 리더만 수정. 리더가 `@자문` 하면 자문이 답하고, 답은 자동으로 리더에게 돌아가 |
| 병렬 개발 | 리더(있으면) | `/task @에이전트 내용`으로 작업을 만들면 그 에이전트가 별도 worktree에서 수정해. 끝나면 diff를 보고 병합하거나 폐기. 병합이 충돌하면 `merge --abort`로 병합 전으로 돌려. 사용자가 하던 병합·rebase·cherry-pick·revert가 있으면 병합을 시작하지 않아(그걸 abort하면 손으로 푼 충돌이 날아가) |

### 권한
- 역할 → ACP 모드 매핑은 에이전트 프로필마다 정해. 기본값:
  - Claude: 자문 `plan`, 리더 `default`, 작업자 `acceptEdits`
  - agy: 자문 `plan`, 리더 `default`, 작업자 `accept-edits`
- `session/request_permission`이 오면 다음과 같이 처리해.
  - 자문이 보낸 요청은 자동 거부해.
  - 리더·작업자가 보낸 요청은 방 설정에 따라 자동 승인하거나 사용자에게 물어.
- 자문이 `kind: edit/delete/move/execute` 도구를 쓰면 대화방에 경고를 띄워. agy default 모드처럼 묻지 않고 쓰는 에이전트를 잡기 위한 장치야.
- `편집 자동 승인`·`명령 자동 승인` 설정은 권한 요청을 보내는 에이전트에만 먹혀. agy의 default·accept-edits 모드와 Claude의 acceptEdits(작업자) 모드는 파일 수정을 묻지 않고 해서, 이 설정을 꺼도 승인 카드가 안 떠.
- **한계**: CLI 에이전트는 OS 수준 샌드박스가 아니라서, 절대 경로로 다른 곳에 쓰는 것까지 완전히 막지는 못해.

### API 연결
- OpenAI 호환 어댑터 하나가 OpenAI, Gemini API(`generativelanguage.googleapis.com/v1beta/openai/`), Ollama(`localhost:11434/v1`), LM Studio를 맡아. Anthropic은 별도 어댑터야.
- API 에이전트에는 자체 도구 루프를 붙여. 경로는 작업 폴더 안으로 제한하고, 쓰기와 명령 실행은 권한 규칙을 따라.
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
  - `edge-profile/`: 앱 창 전용 Edge 프로필(사용자의 평소 Edge와 분리)
- 병렬 작업 worktree는 `%APPDATA%/agent-ide/worktrees/<프로젝트 해시>/`에 둬서, 사용자 프로젝트 폴더를 더럽히지 않아.
- 병렬 개발은 프로젝트가 git 저장소일 때만 켜져.

### 대화(세션)
- 프로젝트마다 대화가 여러 개야. 대화를 바꾸면 에이전트 프로세스를 정리하고(다음 차례에 새 ACP 세션) 기록만 바꿔. 방 설정과 병렬 작업은 프로젝트 단위라서 그대로야.
- 에이전트 세션이 새로 시작되면(대화 전환, 앱 재시작, 플러그인 변경) 최근 메시지 20개를 `[이전 대화 기록]`으로 따로 묶어 보내고, 다시 답하지 말라고 적어. 처음에는 이걸 새 메시지로 보내서 에이전트가 예전 질문에 또 답하는 문제가 있었어.
- 답하는 중이거나 병렬 작업이 돌 때는 대화 전환·삭제·새 대화를 막아.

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
- MCP 서버는 ACP `session/new`의 `mcpServers`로 넘겨(stdio, 에이전트가 http를 지원하면 http도). `$node`는 앱의 Node, `.cmd`/`.bat`은 `cmd.exe /c`로 감싸. MCP 목록 때문에 `session/new`가 실패하면 MCP 없이 다시 시도해.
- 전역(`%APPDATA%/agent-ide/plugins`)은 기본으로 켜지고, 프로젝트(`.agentide/plugins`)는 기본으로 꺼져. 남이 만든 저장소를 열자마자 MCP 서버가 실행되지 않게 하려는 거야.
- MCP 서버가 있는 플러그인을 켜고 끄거나 설치·삭제하면 놀고 있는 에이전트를 다시 띄워서 바로 적용해.

### 되돌리기(턴 체크포인트)
- 프로젝트마다 앱 데이터의 `checkpoints/<프로젝트 해시>.git`(bare 저장소)에 스냅숏을 쌓아. `--git-dir=그 저장소 --work-tree=프로젝트`로 git을 부르고, 전용 인덱스(`snap-index`)를 따로 써서 사용자의 `.git`·인덱스·브랜치는 안 건드려. git 저장소가 아닌 폴더도 돼.
- 바이트 그대로 저장: `core.autocrlf=false`, `info/attributes`에 `* -text -filter -ident`. 그래서 CRLF·BOM·LFS 필터 영향을 안 받아.
- 메인 대화방의 에이전트 차례마다 앞뒤로 스냅숏(`add -A` → `write-tree` → 내용이 같으면 이전 커밋 재사용). 첫 스냅숏 id는 그 라운드를 시작한 사용자 메시지에, 앞뒤 id와 바뀐 파일 목록(최대 200개, 개수는 정확)은 에이전트 메시지에 붙여. 턴이 실패하거나 중단돼도 바뀐 파일은 기록해.
- 되돌리기: 지금 상태를 먼저 스냅숏(되돌리기 취소용) → 목표와 비교 → 지울 파일은 지우고 빈 폴더 정리 → 나머지는 임시 인덱스에 `read-tree` 후 `checkout-index -f --stdin`. 차례가 돌거나 질문 중이면 거부해. 끝나면 공유 시스템 메시지로 에이전트들에게 어떤 파일이 바뀌었는지 알려.
- 제외: `.gitignore`(프로젝트 규칙 그대로), 20MB 초과 파일, 폴더 안의 다른 git 저장소(`ls-files -o`가 `dir/`로 보여 줘), 심볼릭 링크. 새 파일이 3만 개·1GB를 넘거나 `add`가 오래 걸리면 그 프로젝트에서는 끄고 한 번 알려. 스냅숏 저장소는 지우지 않고 쌓여(정리 기능은 아직 없어).
- 링크 폴더(정션·폴더 심볼릭 링크): git은 정션을 보통 폴더처럼 따라 들어가서 프로젝트 밖 파일을 저장하고, 되돌릴 때 밖의 파일을 지우거나 덮어썼어. 스냅숏마다 `ls-files`(새 파일과 이미 저장한 파일) 경로의 폴더를 `lstat`해서 링크면 `info/exclude`에 넣고 전용 인덱스에서 빼. 되돌리기도 경로 중간에 링크 폴더가 있으면 건너뛰어(링크가 생기기 전의 체크포인트나 예전 버전이 저장한 체크포인트 대비).
- 되돌린 상태의 `.gitignore`가 무시하는 파일은 지우지 않아. 턴이 `.gitignore`에서 `.env` 줄을 빼면 턴 뒤 스냅숏에 `.env`가 "추가"로 잡혀서, 예전에는 되돌리기가 턴 전부터 있던 `.env`를 지웠어. 지금은 목표 체크포인트의 `.gitignore` 파일들만 임시 폴더에 꺼내 `check-ignore --no-index`로 판정해서(프로젝트는 안 건드려) 그런 파일은 남기고, 확인 창과 알림에 "그대로 둔 파일"로 보여 줘. 대신 그 턴이 새로 만든 파일이 무시 대상이면 남아.
- 지울 파일을 지운 뒤에도 같은 이름의 폴더가 남아 있으면(남겨 둔 파일이 있는 폴더) 그 자리에 파일을 쓰지 않고 건너뛰어. `checkout-index -f`는 폴더를 통째로 지우기 때문이야.
- 한 턴의 변경 목록은 그 턴 앞뒤 스냅숏의 차이라서, 턴 도중에 사용자가 저장한 파일도 들어가. 되돌리기도 그 시점 뒤의 모든 변경(사용자 편집 포함)을 돌려서, 확인 창에 파일 목록을 보여 줘.
- git이 PATH에 없으면(설치본은 Node만 들고 있어) 처음 스냅숏 때 꺼지고 대화방에 한 번 알려.
- 첫 스냅숏은 첫 차례 직전에 전체 파일을 읽어서 큰 프로젝트에서는 몇 초 걸려. 그동안 상태 표시는 그 에이전트가 응답 중으로 보여.
- 병렬 작업은 자기 브랜치·worktree가 있어서 대상이 아니야. 병합 결과를 체크포인트로 되돌리면 파일만 돌아가고 사용자 git에는 병합 커밋이 남아서 헷갈리니까 일부러 뺐어.

### 자동 리뷰
- 방 설정 `autoReview`, `reviewerId`(비면 작성자가 아닌 첫 번째 켜진 에이전트). 메인 차례가 파일을 바꾸면 리뷰 차례를 대기열 맨 앞에 넣어(리뷰어가 이미 대기 중이면 그 차례에 리뷰를 붙여). 리뷰 차례는 역할을 자문으로 고정하고, 체크포인트 diff(최대 40KB)를 붙여 보내. 고칠 게 있으면 `@작성자`로 시작하라고 해서 기존 멘션 규칙으로 작성자에게 돌아가.
- 사용자 메시지 하나에 리뷰 2번까지, 왕복 한도도 같이 써. 리뷰 차례의 `askedBy='review'`는 리더+자문 모드의 "자문 답을 리더에게 자동으로 돌려주기"를 막으려는 표시야.
- 리뷰가 작성자를 부른 차례(`reviewedBy`)에서 작성자가 `@리뷰어`로 답해도 리뷰어를 다시 부르지 않아. 처음 실제 시험에서 "맞아, 근데 안 고칠게" ↔ "알겠어"가 왕복 한도까지 오갔어. 작성자가 파일을 고치면 어차피 다시 리뷰가 붙어.
- 병렬 작업이 커밋까지 끝나면 브랜치 diff로 리뷰를 한 번 받아. 이때는 `@`를 쓰지 말라고 해(사용자가 병합 전에 봐).

### 턴 안에서 묻기 (ask_agent)
- `dist/mcp-bridge.js`: 직접 짠 stdio MCP 서버(`initialize`, `tools/list`, `tools/call`, `ping`). 도구는 `ask_agent(agent, question)`와 `list_agents`. 서버의 `POST /bridge/<도구>`로 넘기고, 실행마다 새로 만드는 브리지 토큰(`x-agentide-bridge`)을 확인해. Origin이 있는 요청(브라우저)은 거부해. 응답 대기 시간 제한이 없도록 `fetch` 대신 `node:http`를 써.
- 메인 대화방의 CLI 에이전트 세션에만 MCP 서버 `agentide`로 붙여(병렬 작업 세션과 API 에이전트는 없음). 플러그인은 `agentide`라는 MCP 서버 이름을 못 써.
- `Room.askAgent`: 지금 차례인 에이전트만 물을 수 있어(한 번에 하나, 답하는 쪽은 못 물음). 대상은 켜져 있고 놀고 있어야 하고, 왕복 한도를 하나 써. 대상의 메인 세션에서 역할을 자문으로 바꿔 질문을 보내. 대화방 최근 메시지는 "참고용"으로만 붙이고 대상의 커서는 안 옮겨서, 대상이 자기 차례에 그 메시지를 정상으로 받아.
- 답 메시지에는 `askedBy`·`question`을 붙여. 묻는 쪽의 다음 델타에서는 빼(이미 도구 결과로 받았으니까).
- 권한: 에이전트가 MCP 도구 이름을 알려 주는 방식이 달라. Claude는 `_meta.claudeCode.mcpServer.name`(도구 이름 `mcp__agentide__ask_agent`), agy는 `call_mcp_tool`의 `rawInput.ServerName`이야. 서버 이름이 `agentide`면 역할과 상관없이 허용하고, 자문 경고에서도 빼.
- 취소: ■ 중단은 대상의 턴도 취소해. 묻는 쪽이 도구 호출을 포기하면(연결이 끊기면) 대상의 턴을 취소해.
- 대기 시간: Claude 쪽은 spawn 환경변수 `MCP_TOOL_TIMEOUT=1800000`(30분)을 넣어. agy는 설정이 없어서 기본값을 따라.

### 알림
- 앱 창(UI)이 직접 띄우는 웹 알림이야. 창이 포커스를 잃었을 때만, 차례가 모두 끝남, 새 승인 카드, 병렬 작업 완료·실패를 알려. 창 제목에 안 본 알림 수 `(n)`을 붙이고 창이 앞으로 오면 지워. 🔔 설정은 localStorage에 저장해.
- Edge 앱 창에는 주소 표시줄이 없어서 권한을 묻는 조용한 아이콘이 보일 곳이 없어. 그래서 서버가 앱 전용 Edge 프로필(`edge-profile/Default/Preferences`)에 자기 주소의 알림 허용을 미리 적어(Edge가 켜져 있지 않을 때만, 사용자가 이미 정한 값은 안 바꿔).
- 이 허용과 localStorage가 다음 실행에도 맞으려면 주소가 같아야 해서, 기본 포트를 47615로 고정했어. 쓰이고 있거나(EADDRINUSE) 막혀 있으면(EACCES, Windows 예약 포트) 빈 포트로 띄워. `--port`를 주면 예전처럼 그 포트를 기다려(업데이트 재시작용).

### 로컬 서버 보안
- 127.0.0.1에만 바인딩해. 실행할 때마다 무작위 토큰을 만들고, 창 URL의 `#t=`로만 넘겨(서버 로그·Referer에 안 남게).
- 모든 API는 `x-agentide-token` 헤더(SSE는 `?t=`)를 확인하고, Host가 127.0.0.1/localhost가 아니면 421, 다른 Origin이면 403, JSON이 아니면 거부해. CORS 헤더는 안 붙여.
- 정적 파일에는 CSP(`default-src 'self'`)와 `nosniff`, `no-cache`를 붙여.

### 수명
- `AgentIDE.cmd` → `node dist/server.js`(숨김) → Edge 앱 창. 서버가 이미 떠 있으면 새 서버를 만들지 않고 창만 열어.
- 마지막 창이 닫히고(SSE 끊김) 20초가 지나면 서버가 에이전트 프로세스를 정리하고 종료해. 창이 90초 안에 연결되지 않아도 종료해. 개발용 `--keep-alive`는 예외.

### 설치 파일
- `npm run release`가 `out/release/AgentIDE-Setup-<버전>.exe`를 만들어. Windows에 들어 있는 것만 써: .NET Framework 4의 `csc.exe`(C# 5)로 실행 파일 두 개를 컴파일하고, `tar.exe`로 압축해.
  - `AgentIDE.exe`(런처): 창 없이 `runtime\node.exe app\dist\server.js`를 띄워. `/uninstall`이면 바로 가기·제거 항목·앱 폴더를 지워(`install.ini`와 `app\RELEASE.json`이 있는 폴더만).
  - 설치 프로그램: exe 뒤에 zip을 붙인 자체 압축 해제 파일. 끝 48바이트에 버전, zip 길이, 표시(`AGIDEPK1`)가 있어.
- 설치 폴더(`%LOCALAPPDATA%\Programs\AgentIDE`): `AgentIDE.exe`, `runtime\node.exe`(빌드한 PC의 Node, 지금 v24), `app\`(dist, package.json, 운영용 node_modules, `RELEASE.json`), `install.ini`.
- 관리자 권한 없이 현재 사용자 범위에만 설치해: HKCU 제거 항목, 시작 메뉴·바탕 화면 바로 가기.
- 파일 교체는 `.staging`에 푼 뒤 `app`·`runtime` 폴더를 통째로 바꿔(실패하면 원래대로 되돌려). 설치 폴더의 node.exe로 돌고 있는 서버가 있으면 먼저 끝내.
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

### 업데이트
- 배포는 GitHub 비공개 저장소(`heekwankim0401-collab/agent-ide`)야. 앱이 어떻게 깔렸는지에 따라 두 방식으로 나뉘어.
- **설치본** (`app/RELEASE.json`이 있음): `gh release view`로 최신 릴리스 태그를 보고, 지금 버전보다 높으면 버튼을 띄워. 적용하면 `gh release download`로 설치 파일을 임시 폴더에 받아 `/update /dir=설치폴더 /wait=<서버 pid> /relaunch -- --no-open --port <포트>`로 실행하고 서버는 종료해. 설치 프로그램은 서버가 끝나기를 기다렸다가 파일을 바꾸고, 같은 포트·토큰(환경변수로 물려받음)으로 새 서버를 띄워. 창은 다시 연결되고 BUILD_ID가 바뀐 걸 보고 새로고침해. gh가 없거나 로그인이 안 돼 있으면 공개 저장소일 때만 GitHub API로 받을 수 있어.
- **git 폴더**: 서버가 시작 15초 뒤와 6시간마다 `git fetch`로 확인해. 적용은 `git pull --ff-only` → (package.json·package-lock.json이 바뀌었으면 에이전트를 멈추고 `npm ci`) → `scripts/build.mjs` → 재시작.
- 재시작: 기존 서버가 새 서버를 띄우면서 포트와 토큰, 자기 pid를 넘기고 종료해. 새 서버는 이전 pid가 끝나기를 기다렸다가 같은 포트에 붙어. 창은 SSE로 다시 연결되고, `dist/BUILD_ID`(빌드한 커밋)가 바뀐 걸 보고 새로고침해.
- 커밋 안 한 수정(추적 파일)이나 원격에 없는 커밋이 있으면 거부해. 사용자가 앱 폴더에서 직접 개발해도 덮어쓰지 않게 하려는 거야.
- 사용자의 `GITHUB_TOKEN`(세분화 토큰)은 이 저장소를 못 읽어서, 업데이트용 git·gh 명령과 배포 스크립트의 gh만 `GITHUB_TOKEN`·`GH_TOKEN`을 빼고 실행해 gh keyring 로그인을 쓰게 했어(사용자 결정, 2026-12-18).
- 검증: 로컬 가짜 원격으로 자동 확인 → 배지 → 적용(npm ci 포함, 약 2분) → 재시작 → 창 새로고침 → 새 버전 표시까지, 그리고 수정이 있는 폴더의 거부를 확인했어. 실제 GitHub에는 확인(fetch)만 해 봤어.

## 4. 알려진 위험
- **스마트 앱 컨트롤(SAC)**: 켜져 있을 때 서명 없는 `electron.exe`와 vite의 rolldown 네이티브 모듈이 막혀서, Electron 대신 Node 서버 + Edge 앱 창으로 바꿨어. esbuild, tsx, node.exe는 통과했어. 사용자가 SAC를 끈 뒤(2026-12-18)에는 `electron.exe`가 더 이상 막히지 않는 것까지 확인했어(Node 모드로 실행). Electron 창 자체는 시험하지 않았어. 서버와 UI가 분리돼 있어서, 나중에 Electron 껍데기를 씌우는 건 창 띄우는 부분만 바꾸면 돼.
- Claude 어댑터는 사용자의 Claude 설정(스킬, MCP 커넥터)을 그대로 불러와. 방 전용으로 제한하는 옵션은 후속 작업이야.
- 플러그인의 MCP 서버는 사용자 권한으로 프로그램을 실행해. 그래서 프로젝트 플러그인은 기본으로 꺼 두고, 켤 때 확인 창을 띄워.
- API 키 에이전트는 플러그인 MCP 서버를 못 써(자체 도구 루프만 있어).
- Codex, Gemini CLI, 로컬 모델 프리셋은 설치·로그인 환경이 없어서 검증하지 못했어.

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
  - 확인 안 한 것: http MCP 서버, 폴더 고르기 창으로 설치(네이티브 창), 설치·삭제 뒤 에이전트 재시작 경로, 줄바꿈이 섞인 파일의 저장.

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

## 6. 이후 단계 (MVP 이후)
- `delegate_task`(턴 안에서 병렬 작업 맡기기) MCP 도구
- 이미지 첨부, 편집기 탭·빠른 열기·검색, 대화형 터미널, 긴 대화 요약
- 체크포인트 저장소 정리(오래된 스냅숏 지우기)
- node-pty 기반 대화형 터미널(스마트 앱 컨트롤 통과 여부 확인 필요)
- 코드 서명 (SmartScreen 경고 없애기)

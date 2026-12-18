# AgentIDE 설계

여러 AI 에이전트(Claude, GPT, Gemini, 로컬 모델)가 한 대화방에서 서로 대화하고 함께 개발하는 Windows 데스크톱 앱이야.

## 1. 확정된 요구사항

| 항목 | 결정 |
|---|---|
| 형태 | 데스크톱 앱 (Electron + React + TypeScript, electron-vite) |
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
Electron main ──IPC── React renderer (대화방·에이전트·파일·diff·작업·명령창)
    │
    └─ core (Electron 없이도 도는 Node 모듈, 헤드리스 테스트 가능)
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
| 병렬 개발 | 리더(있으면) | `/task @에이전트 내용`으로 작업을 만들면 그 에이전트가 별도 worktree에서 수정해. 끝나면 diff를 보고 병합하거나 폐기 |

### 권한
- 역할 → ACP 모드 매핑은 에이전트 프로필마다 정해. 기본값:
  - Claude: 자문 `plan`, 리더 `default`, 작업자 `acceptEdits`
  - agy: 자문 `plan`, 리더 `default`, 작업자 `accept-edits`
- `session/request_permission`이 오면 다음과 같이 처리해.
  - 자문이 보낸 요청은 자동 거부해.
  - 리더·작업자가 보낸 요청은 방 설정에 따라 자동 승인하거나 사용자에게 물어.
- 자문이 `kind: edit/delete/move/execute` 도구를 쓰면 대화방에 경고를 띄워. agy default 모드처럼 묻지 않고 쓰는 에이전트를 잡기 위한 장치야.
- **한계**: CLI 에이전트는 OS 수준 샌드박스가 아니라서, 절대 경로로 다른 곳에 쓰는 것까지 완전히 막지는 못해.

### API 연결
- OpenAI 호환 어댑터 하나가 OpenAI, Gemini API(`generativelanguage.googleapis.com/v1beta/openai/`), Ollama(`localhost:11434/v1`), LM Studio를 맡아. Anthropic은 별도 어댑터야.
- API 에이전트에는 자체 도구 루프를 붙여. 경로는 작업 폴더 안으로 제한하고, 쓰기와 명령 실행은 권한 규칙을 따라.
- API 키는 Electron `safeStorage`(Windows DPAPI)로 암호화해서 앱 데이터 폴더에 저장해. 저장소에는 절대 안 넣어.
- **검증 범위**: API 연결은 로컬 가짜 서버로만 시험했어. 실제 키로는 아직 안 돌려 봤어.

### 프로세스와 성능 (i7-7500U, RAM 16GB)
- 에이전트마다 오래 사는 프로세스 하나를 첫 사용 때 띄워.
- 앱을 끄거나 에이전트를 끄면 `taskkill /T /F`로 프로세스 트리째 종료해.
- Claude 하위 프로세스에서는 `CLAUDECODE`, `CLAUDE_CODE_ENTRYPOINT` 환경변수를 지워(중첩 실행 차단 회피).
- Node 스크립트는 `.cmd` 셸 래퍼를 거치지 않고 실행 파일 + JS 경로로 직접 띄워.

### 저장 위치
- 앱 데이터: `%APPDATA%/agent-ide/`
  - `config.json`: 에이전트 프로필
  - `secrets.json`: 암호화된 키
  - `rooms/<프로젝트 해시>.json`: 대화 기록
- 병렬 작업 worktree는 `%APPDATA%/agent-ide/worktrees/<프로젝트 해시>/`에 둬서, 사용자 프로젝트 폴더를 더럽히지 않아.
- 병렬 개발은 프로젝트가 git 저장소일 때만 켜져.

## 4. 알려진 위험
- **스마트 앱 컨트롤**: 개발 중에는 npm의 `electron.exe`를 그대로 실행하니까 통과할 가능성이 높아(추측). 하지만 직접 패키징한 서명 없는 exe는 막힐 수 있어. 배포용 패키징은 나중 일이야.
- Claude 어댑터는 사용자의 Claude 설정(스킬, MCP 커넥터)을 그대로 불러와. 방 전용으로 제한하는 옵션은 후속 작업이야.
- Codex, Gemini CLI, 로컬 모델 프리셋은 설치·로그인 환경이 없어서 검증하지 못했어.

## 5. 이후 단계 (MVP 이후)
- 에이전트끼리 같은 턴 안에서 묻고 답하는 MCP 브리지(`ask_agent`, `delegate_task` 도구)
- node-pty 기반 대화형 터미널(스마트 앱 컨트롤 통과 여부 확인 필요)
- 패키징과 코드 서명

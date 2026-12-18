# AgentIDE

여러 AI 에이전트(Claude, Gemini, GPT, 로컬 모델)가 한 대화방에서 서로 의견을 나누고 코드를 고치는 Windows 데스크톱 IDE야.

## 설치 (설치 파일)

GitHub 릴리스에 `AgentIDE-Setup-<버전>.exe`가 올라가 있어. 저장소가 비공개라서 로그인한 상태로 받아야 해.

```
gh release download --repo heekwankim0401-collab/agent-ide --pattern "AgentIDE-Setup-*.exe"
```

받은 exe를 실행하면 `%LOCALAPPDATA%\Programs\AgentIDE`에 설치하고 시작 메뉴와 바탕 화면에 바로 가기를 만들어. 관리자 권한은 필요 없어. Node.js, git, npm이 없어도 돼(Node 런타임이 들어 있어).

- 서명하지 않은 exe라서 SmartScreen이 "Windows의 PC 보호" 창을 띄울 수 있어. `추가 정보` → `실행`을 눌러. 스마트 앱 컨트롤이 켜진 PC에서는 실행이 막혀.
- 제거: 설정 → 앱 → 설치된 앱 → AgentIDE → 제거. 설정과 대화 기록(`%APPDATA%\agent-ide`)은 남겨 둬.
- 설치 옵션: `/S`(묻지 않음), `/dir=경로`, `/shortcuts=none`.

## 설치 (git 폴더, 개발용)

```
gh repo clone heekwankim0401-collab/agent-ide
```

`AgentIDE.cmd`를 더블클릭해. 처음이면 의존성을 설치하고 빌드한 뒤 앱 창을 띄워. Node.js 22 이상과 git이 필요해.

## 실행

앱 창은 Edge 앱 모드로 떠. 창을 닫으면 20초 뒤에 백그라운드 서버도 꺼져.

- Claude: `claude` CLI에 구독 로그인이 돼 있어야 해 (어댑터는 앱에 들어 있어)
- Gemini: Antigravity CLI(`agy`)에 구글 로그인이 돼 있어야 해
- API 에이전트(GPT, Gemini API, Claude API, Ollama): 에이전트 설정 창에서 켜고 키를 넣어 (Windows DPAPI로 암호화해 저장)

## 업데이트

앱이 켜질 때와 6시간마다 새 버전이 있는지 확인해. 있으면 위쪽에 `⬆ 업데이트` 버튼이 떠. 왼쪽 위 `AgentIDE` 글자를 누르면 언제든 확인할 수 있어.

- **설치본**: 새 GitHub 릴리스의 설치 파일을 받아 실행하고, 설치 프로그램이 파일을 바꾼 뒤 앱을 다시 띄워. 창은 저절로 다시 연결돼. 비공개 저장소라서 GitHub CLI(`gh`)가 설치돼 있고 로그인돼 있어야 해.
- **git 폴더**: `git pull --ff-only` → (의존성이 바뀌었으면 `npm ci`) → 빌드 → 다시 시작. 커밋하지 않은 수정이나 GitHub에 없는 커밋이 있으면 멈춰.
- 업데이트용 git·gh 명령만 환경변수 `GITHUB_TOKEN`을 빼고 실행해서, gh에 저장된 로그인으로 비공개 저장소를 읽어.

## 쓰는 법

- **그룹 채팅**: 멘션이 없으면 켜진 에이전트 전원이 차례로 답해. 파일 수정·명령 실행은 `실행`에 체크한 에이전트만.
- **리더 + 자문**: 리더만 파일을 고쳐. 리더가 `@gemini`처럼 부르면 자문이 의견을 내고 답이 리더에게 돌아가.
- **병렬 개발**: `/task @이름 할 일`로 작업을 맡기면 각자 별도 git worktree·브랜치에서 작업하고 자동 커밋해. 작업 탭에서 diff를 보고 병합하거나 폐기해.
- 리더·작업자의 파일 수정이나 명령 실행은 설정에 따라 자동 승인하거나 대화창에 승인 카드를 띄워.

### 대화(세션)

프로젝트마다 대화를 여러 개 둘 수 있어. 왼쪽 `대화` 목록에서 고르고, `＋ 새 대화`로 새로 시작해. 이름은 첫 메시지로 정해지고 ✎로 바꿀 수 있어. 병렬 작업 목록과 모드 설정은 프로젝트에 하나라서 대화를 바꿔도 남아. 에이전트가 답하는 중이거나 병렬 작업이 돌 때는 대화를 바꿀 수 없어.

### 지침

위쪽 `지침` 버튼. 에이전트에게 처음 말을 걸 때 안내문에 붙여 보내고, 고치면 진행 중인 에이전트에게도 다음 차례에 다시 보내.

- 전체 지침: 모든 프로젝트 (앱 설정에 저장)
- 프로젝트 지침: 프로젝트 폴더의 `AGENTIDE.md` (git으로 팀과 같이 쓸 수 있어)
- 에이전트별 지침: 에이전트 설정 창의 `지침`
- 켜진 플러그인의 지침

### 파일 편집

왼쪽 파일 트리에서 파일을 누르면 오른쪽 `파일` 탭의 편집기(CodeMirror)로 열려. `Ctrl+S` 저장, `Ctrl+F` 찾기. 줄바꿈(CRLF/LF)과 BOM은 원래대로 지켜. 연 뒤에 에이전트가 같은 파일을 고쳤으면 저장할 때 덮어쓸지 물어. 트리 위의 ＋/⊞로 파일·폴더를 만들고, 줄에 마우스를 올리면 이름 바꾸기와 삭제(휴지통으로)가 나와. 200KB가 넘는 파일과 바이너리 파일은 읽기만 돼.

### 플러그인

위쪽 `플러그인` 버튼. 플러그인은 `agentide-plugin.json`이 든 폴더야. 앱이 플러그인 코드를 실행하지는 않고, 다음을 더해:

- `/명령`: 채팅에서 `/review 로그인 부분`처럼 쓰면 정해 둔 문장으로 바뀌어 보내져
- 지침
- 에이전트 프리셋 (에이전트 추가 화면)
- MCP 서버: CLI(ACP) 에이전트에게 도구로 줘. API 키 에이전트는 MCP를 못 써.

설치한 플러그인은 `%APPDATA%\agent-ide\plugins`에 있고 바로 켜져. 프로젝트 폴더의 `.agentide\plugins`에 든 플러그인은 처음엔 꺼져 있어(MCP 서버는 프로그램을 실행하니까). 형식은 플러그인 창의 `플러그인 형식`이나 `예제 만들기`로 볼 수 있어.

## 개발

```
npm install
npm run build        # dist/server.js, dist/ui/
npm run typecheck
npm run dev          # 창이 닫혀도 서버 유지 (--keep-alive)
npm run test:mock-api
npm run test:headless   # 실제 Claude·Gemini로 리더+자문 왕복 (구독 사용량 소모)
npm run release      # out/release/AgentIDE-Setup-<버전>.exe 만들기 (--publish: GitHub 릴리스로 올리기)
```

설계와 검증 범위는 [docs/DESIGN.md](docs/DESIGN.md)에 있어.

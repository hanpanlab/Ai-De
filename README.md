# AgentIDE

여러 AI 에이전트(Claude, Gemini, GPT, 로컬 모델)가 한 대화방에서 서로 의견을 나누고 코드를 고치는 Windows 데스크톱 IDE야.

## 설치

비공개 저장소라서 GitHub 로그인이 된 상태로 받아야 해.

```
gh repo clone heekwankim0401-collab/agent-ide
```

## 실행

`AgentIDE.cmd`를 더블클릭해. 처음이면 의존성을 설치하고 빌드한 뒤 앱 창(Edge 앱 모드)을 띄워. 창을 닫으면 20초 뒤에 백그라운드 서버도 꺼져.

필요한 것:
- Node.js 22 이상, git, Microsoft Edge
- Claude: `claude` CLI에 구독 로그인이 돼 있어야 해 (어댑터는 앱에 들어 있어)
- Gemini: Antigravity CLI(`agy`)에 구글 로그인이 돼 있어야 해
- API 에이전트(GPT, Gemini API, Claude API, Ollama): 에이전트 설정 창에서 켜고 키를 넣어 (Windows DPAPI로 암호화해 저장)

## 업데이트

앱이 켜질 때와 6시간마다 GitHub에 새 커밋이 있는지 확인해. 있으면 위쪽에 `⬆ 업데이트` 버튼이 떠. 누르고 `업데이트하고 다시 시작`을 누르면 새 버전을 받아(`git pull --ff-only`) 빌드한 뒤 앱이 다시 시작되고 창이 저절로 새로고침돼. 의존성이 바뀌었으면 `npm ci`도 해서 1~2분 걸려. 왼쪽 위 `AgentIDE` 글자를 누르면 언제든 확인할 수 있어.

- 앱 폴더에 커밋하지 않은 수정이나 GitHub에 없는 커밋이 있으면 자동 업데이트를 멈춰. 그때는 직접 정리하고 `git pull` 해 줘.
- 업데이트용 git 명령만 환경변수 `GITHUB_TOKEN`을 빼고 실행해서, gh에 저장된 로그인으로 비공개 저장소를 읽어.
- 직접 `git pull` 한 뒤 `AgentIDE.cmd`를 실행해도 빌드가 오래됐으면 다시 빌드해.

## 쓰는 법

- **그룹 채팅**: 멘션이 없으면 켜진 에이전트 전원이 차례로 답해. 파일 수정·명령 실행은 `실행`에 체크한 에이전트만.
- **리더 + 자문**: 리더만 파일을 고쳐. 리더가 `@gemini`처럼 부르면 자문이 의견을 내고 답이 리더에게 돌아가.
- **병렬 개발**: `/task @이름 할 일`로 작업을 맡기면 각자 별도 git worktree·브랜치에서 작업하고 자동 커밋해. 작업 탭에서 diff를 보고 병합하거나 폐기해.
- 리더·작업자의 파일 수정이나 명령 실행은 설정에 따라 자동 승인하거나 대화창에 승인 카드를 띄워.

## 개발

```
npm install
npm run build        # dist/server.js, dist/ui/
npm run typecheck
npm run dev          # 창이 닫혀도 서버 유지 (--keep-alive)
npm run test:mock-api
npm run test:headless   # 실제 Claude·Gemini로 리더+자문 왕복 (구독 사용량 소모)
```

설계와 검증 범위는 [docs/DESIGN.md](docs/DESIGN.md)에 있어.

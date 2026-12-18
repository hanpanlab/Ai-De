# AgentIDE

여러 AI 에이전트(Claude, Gemini, GPT, 로컬 모델)가 한 대화방에서 서로 의견을 나누고 코드를 고치는 Windows 데스크톱 IDE야.

## 실행

`AgentIDE.cmd`를 더블클릭해. 처음이면 의존성을 설치하고 빌드한 뒤 앱 창(Edge 앱 모드)을 띄워. 창을 닫으면 20초 뒤에 백그라운드 서버도 꺼져.

필요한 것:
- Node.js 22 이상, git, Microsoft Edge
- Claude: `claude` CLI에 구독 로그인이 돼 있어야 해 (어댑터는 앱에 들어 있어)
- Gemini: Antigravity CLI(`agy`)에 구글 로그인이 돼 있어야 해
- API 에이전트(GPT, Gemini API, Claude API, Ollama): 에이전트 설정 창에서 켜고 키를 넣어 (Windows DPAPI로 암호화해 저장)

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

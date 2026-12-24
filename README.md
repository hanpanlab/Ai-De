<p align="center">
  <img src="docs/images/banner.jpg" alt="캐릭터 모아와 로봇 친구들이 함께 코드를 보는 그림" width="100%">
</p>

<h1 align="center">Ai-De</h1>

<p align="center">
  <b>여러 AI가 한 대화방에서 함께 코드를 보고 고치는 Windows 앱</b>
</p>

<p align="center">
  <a href="https://github.com/hanpanlab/Ai-De/releases/latest"><img alt="최신 릴리스" src="https://img.shields.io/github/v/release/hanpanlab/Ai-De?label=release&color=4285f4"></a>
  <img alt="Windows 데스크톱 앱" src="https://img.shields.io/badge/platform-Windows-0078d4">
  <a href="LICENSE"><img alt="MIT 라이선스" src="https://img.shields.io/badge/license-MIT-2ea44f"></a>
</p>

<p align="center">
  <a href="https://github.com/hanpanlab/Ai-De/releases/latest"><b>⬇ 내려받기</b></a>
  &nbsp;·&nbsp; <a href="docs/GUIDE.md"><b>자세한 설명서</b></a>
  &nbsp;·&nbsp; <a href="https://github.com/hanpanlab/Ai-De/issues">문의와 제안</a>
</p>

<p align="center">
  <img src="docs/images/screen-map.jpg" alt="세션 지도: 폴더 셋이 색이 다른 바닥으로 나뉘어 있고, 육각형 방마다 로봇들이 책상에서 일해요. 왼쪽에는 나를 기다리는 일 2개, 아래에는 새 세션 입력창이 있어요." width="900"><br>
  <sub>육각형 하나가 세션 하나, 로봇은 참가하는 AI예요. 누가 일하고 무엇이 나를 기다리는지 한눈에 보여요. (예시 화면)</sub>
</p>

<p align="center">
  <img src="docs/images/screen-main.png" alt="대화 화면: 왼쪽에 작은 지도와 기다리는 일, 가운데에 파일을 지워도 되는지 묻는 승인 카드가 뜬 대화, 오른쪽에 바뀐 코드가 보여요." width="900"><br>
  <sub>세션을 누르면 대화가 열려요. (예시 화면)</sub>
</p>

## 핵심 기능

<table>
  <tr>
    <td align="center" valign="top" width="50%">
      <img src="docs/images/feature-chat.png" height="130" alt=""><br>
      <b>함께 이야기해요</b><br><br>
      여러 AI가 한 대화방에서 서로의 답을 읽고 의견을 보태요. <code>@이름</code>으로 한 명만 부를 수도 있어요.
    </td>
    <td align="center" valign="top" width="50%">
      <img src="docs/images/feature-parallel.png" height="130" alt=""><br>
      <b>나눠서 동시에 일해요</b><br><br>
      여러 세션과 폴더에서 한꺼번에 일해요. 같은 일을 여럿에게 맡긴 뒤 결과를 비교해서 하나를 고를 수도 있어요.
    </td>
  </tr>
  <tr>
    <td align="center" valign="top" width="50%">
      <img src="docs/images/feature-approve.png" height="130" alt=""><br>
      <b>먼저 묻고, 되돌릴 수 있어요</b><br><br>
      AI가 허락을 구하면 무엇을 하려는지 알려 주고 물어요. AI가 바꾼 파일은 답하기 전으로 되돌릴 수 있어요.
    </td>
    <td align="center" valign="top" width="50%">
      <img src="docs/images/feature-tools.png" height="130" alt=""><br>
      <b>한 창에서 끝내요</b><br><br>
      파일 편집, 커밋과 PR, 터미널, 웹 미리보기가 다 있어요. 창을 닫아도 작업 표시줄에 남아 일을 계속하고, 끝나면 알려 줘요.
    </td>
  </tr>
</table>

## 목표만 적고 리더에게 맡기기

<p align="center">
  <img src="docs/images/screen-job-card.png" width="720" alt="마감일, 검색, 다크 모드를 세 AI가 나눠서 끝낸 카드. 작업마다 리뷰 통과라고 적혀 있고, 아래에 테스트 12개 통과와 프로젝트에 합치기 버튼이 있어요.">
</p>

1. **계획**: 리더 AI가 일을 나눠서 보여 줘요. 확인하고, 필요하면 고친 뒤 시작해요.
2. **작업**: 여러 AI가 각자 다른 작업 폴더에서 동시에 일하고, 테스트와 다른 AI의 리뷰를 거쳐요.
3. **합치기**: 합친 결과를 보고 `프로젝트에 합치기`를 눌러야 내 파일이 바뀌어요.

여러 AI가 함께 일해서 혼자 시킬 때보다 사용량이 더 들어요. [더 자세히](docs/GUIDE.md#리더에게-맡기기)

## 시작하기

64비트 Windows 10이나 11이 필요해요. 앱은 무료고, AI 사용료는 각 회사의 요금제를 따라요.

1. [최신 릴리스](https://github.com/hanpanlab/Ai-De/releases/latest)에서 `Ai-De-Setup-<버전>.exe`를 받아 실행하세요.
2. 처음 뜨는 안내를 따라 폴더를 열고 AI를 하나 이상 연결하세요. git, GitHub CLI, Node.js는 앱에 들어 있어요.
3. 아래 입력창에 하고 싶은 일을 적으세요. 새 세션이 열려요.

> [!NOTE]
> 서명하지 않은 설치 파일이라 "Windows의 PC 보호" 창이 뜰 수 있어요. `추가 정보` → `실행`을 누르세요.

## 연결할 수 있는 AI

**Claude · GPT · Gemini · Grok · DeepSeek · Kimi · Qwen · Mistral · OpenRouter · 내 컴퓨터의 AI**(Ollama, LM Studio)

하나만 연결해도 돼요. [같은 AI를 한 명 더](docs/GUIDE.md#같은-ai-하나-더) 넣어서 리뷰를 맡길 수 있어요. 쓰던 계정으로 로그인하거나 API 키를 넣어요. AI마다 되는 방법은 [설명서의 표](docs/GUIDE.md#추가할-수-있는-ai)에 있어요.

## 더 알아보기

- [자세한 설명서](docs/GUIDE.md): 모든 기능과 설정
- [보안과 개인정보](docs/GUIDE.md#보안과-개인정보): 대화는 내 PC에 저장되고, 외부 AI에게 보낸 내용은 그 회사로 가요
- [문제가 생기면](docs/GUIDE.md#문제가-생기면): 자주 막히는 곳
- [소스로 실행하고 개발하기](docs/GUIDE.md#소스로-실행하고-개발하기)

## 라이선스

[MIT](LICENSE). 설치 파일에 같이 들어가는 프로그램은 [각자의 라이선스](docs/GUIDE.md#라이선스)를 따라요.

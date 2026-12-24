// Stands in for src/ui/api.ts: a server that runs in the page, with made-up sessions whose AIs work at the same time.
import type { ModelEntry } from '../../src/core/effort';
import { nowOf } from '../../src/core/now';
import { DEFAULT_PROFILES, EXTRA_PRESETS } from '../../src/core/presets';
import { connectedProfile, PROVIDERS } from '../../src/core/providers';
import { directives, withAsk } from '../../src/core/reactions';
import { agentBy, twinId, withoutTwins } from '../../src/core/twins';
import { castOf, DEFAULT_SETTINGS, type AgentProfile, type ChatMessage, type Job, type JobPart, type PermissionRequestInfo, type RoomSettings, type RoomSnapshot, type TaskInfo, type ToolEvent } from '../../src/core/types';
import type { InstallInfo, ToolState } from '../../src/server/tools';
import type { SessionMeta } from '../../src/ui/store';

// Who has looked at an earlier example has its sessions' places stored: this one starts from its own.
const EXAMPLE = '2';
if (localStorage.getItem('ui-demo') !== EXAMPLE) {
  for (const k of Object.keys(localStorage)) if (/^ai-de\.(map:|sectors$)/.test(k)) localStorage.removeItem(k);
  localStorage.setItem('ui-demo', EXAMPLE);
}

export const token = '';
export const page: { project?: string } = {};
export const windowId = 'demo';

const DIR = 'C:\\Projects\\todo-app';
const BLOG = 'C:\\Projects\\my-blog';
const SHOP = 'C:\\Projects\\shop-api';
const DIRS = [DIR, BLOG, SHOP];
page.project = DIR;
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const T0 = Date.now();

const gpt: AgentProfile = { ...EXTRA_PRESETS.find((p) => p.id === 'codex')!, id: 'gpt', name: 'GPT', enabled: true };
const grok: AgentProfile = { ...connectedProfile([], PROVIDERS.find((v) => v.id === 'grok')!, PROVIDERS.find((v) => v.id === 'grok')!.ways[0]), enabled: true };
const profiles: AgentProfile[] = [...DEFAULT_PROFILES.map((p) => ({ ...p, enabled: true })), gpt, grok];
/** The programs on this made-up PC: Claude Code and Codex. */
const tools = Object.fromEntries((['claude', 'codex', 'agy', 'grok', 'kimi', 'qwen'] as const).map((id) => [id, { cli: id !== 'kimi' && id !== 'qwen' }])) as ToolState;
const nameOf = (id: string) => agentBy(profiles, id)?.name ?? id;
/** As each agent lists them: GPT and Gemini with how hard they think in the name, Claude without. */
const steps = (id: string, name: string, open: string, close: string, levels: string[]) => levels.map((x) => ({ id: `${id}${open}${x}${close}`, name: `${name} (${x})` }));
const modelLists: Record<string, ModelEntry[]> = {
  claude: [['default', 'Default (recommended)'], ['opus', 'Opus 5.5'], ['sonnet', 'Sonnet 5.5'], ['haiku', 'Haiku 5.5'], ['claude-haiku-4-5', 'Haiku 4.5']].map(([id, name]) => ({ id, name })),
  gpt: ['6.3 Astra', '6.2 Astra', '6.2 Sol', '6 Luna'].flatMap((x) => steps(`gpt-${x.toLowerCase().replace(' ', '-')}`, x, '[', ']', ['low', 'medium', 'high', 'xhigh', 'max'])),
  gemini: ['Neon', 'Carbon'].flatMap((x) => steps(`gemini-4-${x.toLowerCase()}`, `Gemini ${x}`, '-', '', ['high', 'medium', 'low'])),
};

interface Session {
  meta: SessionMeta;
  room: RoomSnapshot;
  /** Goes up when the user stops it: what was under way sees that and ends. */
  run: number;
  answers: Map<string, (optionId: string | null) => void>;
}

let onEvent: (ev: any) => void = () => undefined;
const sessions: Session[] = [];
let active: Session;
let ids = 0;
const id = (p = 'x') => `${p}${++ids}`;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- telling the window

const metaOf = (s: Session): SessionMeta => ({ ...s.meta, count: s.room.messages.filter((m) => !m.side).length, cast: castOf(s.room.settings), now: nowOf(s.room) });
const listOf = (dir: string) => sessions.filter((s) => s.room.projectDir === dir).map(metaOf).sort((a, b) => b.updatedAt - a.updatedAt);
const sessionsState = () => {
  const dir = active.room.projectDir;
  return { activeId: active.meta.id, list: listOf(dir), others: DIRS.filter((d) => d !== dir).map((d) => ({ dir: d, list: listOf(d) })) };
};
let told: ReturnType<typeof setTimeout> | undefined;
const tellSessions = () => {
  told ??= setTimeout(() => {
    told = undefined;
    onEvent({ type: 'sessions', sessions: sessionsState() });
  }, 60);
};
const tell = (s: Session, ev: any) => {
  if (s === active) onEvent({ type: 'room', ev });
  tellSessions();
};
const fullState = () => ({
  config: { profiles: [...profiles], modelLists, recentProjects: DIRS, guideSeen: true, keepRunning: true, lastProject: DIR },
  secretNames: [],
  room: { ...active.room, messages: [...active.room.messages] },
  sessions: sessionsState(),
  plugins: [],
  warnings: [],
  tools,
  installs: [],
  buildId: 'demo',
});
const tellAll = () => onEvent({ type: 'state', state: fullState() });

const status = (s: Session) => tell(s, { type: 'status', activeAgentId: s.room.activeAgentId, step: s.room.step, queue: s.room.queue, asking: s.room.asking });
const touch = (s: Session) => (s.meta.updatedAt = Date.now());
function put(s: Session, m: ChatMessage): ChatMessage {
  const i = s.room.messages.findIndex((x) => x.id === m.id);
  // A new object each time: the window redraws a message only when it is another one.
  const next = { ...m };
  if (i < 0) s.room.messages = [...s.room.messages, next];
  else s.room.messages = s.room.messages.with(i, next);
  tell(s, { type: 'message', message: next });
  return m;
}
let count = 0;
const say = (author: string, text: string, more: Partial<ChatMessage> = {}): ChatMessage => ({ id: id('m'), n: ++count, ts: Date.now(), author, kind: 'text', text, ...more });

// ---------------------------------------------------------------- agents that only pretend

const tool = (kind: string, title: string, brief: string, more: Partial<ToolEvent> = {}): ToolEvent => ({ id: id('t'), title, kind, brief, status: 'completed', ...more });
const read = (f: string) => tool('read', '파일 읽기', f);
const edit = (f: string, added: number, removed = 0) => tool('edit', '파일 수정', f, { edits: [{ path: f, added, removed }] });
const run = (c: string) => tool('execute', '명령 실행', c);

/** One answer: its steps one by one, then the text as it is written. False when the user stopped it. */
async function answer(s: Session, agentId: string, steps: ToolEvent[], text: string, o: { pace?: number; more?: Partial<ChatMessage> } = {}): Promise<boolean> {
  const mine = s.run;
  const on = () => mine === s.run && sessions.includes(s);
  s.room.activeAgentId = agentId;
  status(s);
  await sleep(900);
  if (!on()) return false;
  const m = say(agentId, '', { streaming: true, tools: [], ...o.more });
  put(s, m);
  for (const t of steps) {
    m.tools = [...m.tools!, { ...t, status: 'in_progress' }];
    put(s, m);
    await sleep(o.pace ?? 1800);
    if (!on()) break;
    m.tools = m.tools.map((x) => (x.id === t.id ? { ...x, status: 'completed' } : x));
    put(s, m);
  }
  for (let i = 0; on() && i < text.length; ) {
    i = Math.min(text.length, i + 5);
    m.text = text.slice(0, i);
    put(s, m);
    await sleep(70);
  }
  m.streaming = false;
  const { next, ...d } = directives(m.text);
  m.text = next?.ask ? withAsk(d.text, next.ask) : d.text;
  if (on()) m.next = next;
  s.meta.answered = m.doneTs = Date.now();
  if (!on()) m.text ||= '(중단했어요)';
  touch(s);
  put(s, m);
  if (!on()) return false;
  s.room.activeAgentId = undefined;
  status(s);
  return true;
}

function permission(s: Session, p: Omit<PermissionRequestInfo, 'id' | 'options'>): Promise<string | null> {
  const ask: PermissionRequestInfo = {
    ...p,
    id: id('p'),
    options: [
      { optionId: 'yes', name: '허용', kind: 'allow_once' },
      { optionId: 'no', name: '거절', kind: 'reject_once' },
    ],
  };
  s.room.permissions = [...s.room.permissions, ask];
  touch(s);
  tell(s, { type: 'permissions', permissions: s.room.permissions });
  return new Promise((done) =>
    s.answers.set(ask.id, (a) => {
      s.answers.delete(ask.id);
      s.room.permissions = s.room.permissions.filter((x) => x.id !== ask.id);
      tell(s, { type: 'permissions', permissions: s.room.permissions });
      done(a);
    }),
  );
}

// ---------------------------------------------------------------- a goal split among agents

const taskOf = (j: Job, p: JobPart, more: Partial<TaskInfo> = {}): TaskInfo => ({
  id: p.taskId!,
  agentId: p.agentId,
  title: p.title,
  status: 'running',
  branch: `ai-de/${p.taskId}`,
  worktree: `C:\\Projects\\.tasks\\${p.taskId}`,
  baseCommit: 'a1b2c3d',
  createdAt: Date.now(),
  createdBy: j.leaderId,
  description: p.work,
  runs: 1,
  job: { id: j.id, title: j.title },
  ...more,
});

/** Runs a job from where it is to the user's last decision. Its parts go at the same time, each at its own pace. */
async function work(s: Session, m: ChatMessage, pace = 1): Promise<void> {
  const j = m.job!;
  const mine = s.run;
  const on = () => mine === s.run && j.state === 'work' && sessions.includes(s);
  const show = () => {
    m.job = { ...j, parts: j.parts.map((p) => ({ ...p })), whole: j.whole && { ...j.whole } };
    put(s, m);
    tell(s, { type: 'tasks', tasks: (s.room.tasks = s.room.tasks.map((t) => ({ ...t }))) });
  };
  const task = (p: JobPart) => s.room.tasks.find((t) => t.id === p.taskId);
  const step = async (p: JobPart, list: ToolEvent[], each: number) => {
    const side = say(p.agentId, '', { side: true, streaming: true, taskId: p.taskId, tools: [] });
    for (const t of list) {
      if (!on()) break;
      side.tools = [...side.tools!, { ...t, status: 'in_progress' }];
      put(s, side);
      await sleep(each * pace);
      side.tools = side.tools.map((x) => ({ ...x, status: 'completed' }));
    }
    side.streaming = false;
    put(s, side);
  };
  j.state = 'work';
  j.since = Date.now();
  for (const p of j.parts) {
    if (p.state !== 'todo') continue;
    p.state = 'work';
    p.taskId ??= id('job');
    s.room.tasks = [...s.room.tasks, taskOf(j, p)];
  }
  show();
  const others = (a: string) => s.room.settings.memberIds.find((x) => x !== a);
  await Promise.all(
    j.parts.map(async (p, i) => {
      if (p.state === 'passed') return;
      const f = p.files;
      if (p.state === 'work') {
        await step(p, [read(f[0]), ...f.map((x) => edit(x, 30 + x.length)), run('npm test'), ...f.map((x) => edit(x, 6, 3))], 4200 + i * 1700);
        if (!on()) return;
        p.state = 'review';
        p.reviewer = others(p.agentId);
        task(p)!.status = 'done';
        show();
      }
      await sleep((9000 + i * 2500) * pace);
      if (!on()) return;
      p.state = 'passed';
      p.result ??= '끝났어요';
      j.tokens = (j.tokens ?? 0) + 21_000 + i * 4000;
      show();
    }),
  );
  if (!on()) return;
  j.whole = { title: '하나로 합치기', agentId: j.leaderId, work: j.finish, done: '', files: [], state: 'work', tries: 0, taskId: id('job') };
  s.room.tasks = [...s.room.tasks, taskOf(j, j.whole, { job: { id: j.id, title: j.title, whole: true } })];
  show();
  await step(j.whole, [read('src/App.tsx'), edit('src/App.tsx', 14, 5), run('npm test')], 4000);
  if (!on()) return;
  j.whole.state = 'passed';
  j.whole.reviewer = others(j.leaderId);
  Object.assign(task(j.whole)!, { status: 'done', diffStat: '7 files changed', check: { ok: true, at: Date.now(), command: 'npm test', output: '24 passed' } });
  j.state = 'ready';
  j.ms += Date.now() - j.since!;
  j.since = undefined;
  j.size = { files: 7, added: 268, removed: 31 };
  touch(s);
  show();
}

const partOf = (agentId: string, title: string, work: string, done: string, files: string[], result: string, more: Partial<JobPart> = {}): JobPart => ({ agentId, title, work, done, files, result, state: 'todo', tries: 0, ...more });

function plan(s: Session, goal: string): Job {
  const m = s.room.settings.memberIds.filter((x) => !s.room.settings.listenerIds?.includes(x));
  const who = (i: number) => m[i % m.length];
  return {
    id: id('j'),
    title: goal.length > 24 ? goal.slice(0, 24) + '…' : goal,
    goal,
    leaderId: s.room.settings.leaderId ?? m[0],
    state: 'plan',
    ms: 0,
    finish: '세 가지를 화면에 이어 붙여요',
    parts: [
      partOf(who(0), '화면 만들기', '보이는 부분을 만들어요', '화면에서 눌러 볼 수 있어요', ['src/ui/Panel.tsx', 'src/ui/panel.css'], '화면을 만들었어요'),
      partOf(who(1), '저장하기', '껐다 켜도 남게 저장해요', '새로고침해도 그대로예요', ['src/store.ts'], '저장과 불러오기를 넣었어요'),
      partOf(who(2), '테스트 붙이기', '바뀐 부분을 확인하는 테스트를 써요', '테스트가 모두 통과해요', ['test/panel.test.ts'], '테스트 9개를 썼어요'),
    ],
  };
}

// ---------------------------------------------------------------- the made-up sessions

function add(title: string, age: number, settings: Partial<RoomSettings>, messages: ChatMessage[] = [], more: Partial<SessionMeta> = {}, dir = active?.room.projectDir ?? DIR): Session {
  const at = T0 - age;
  const s: Session = {
    meta: { id: id('s'), title, createdAt: at - HOUR * (12 - sessions.length), updatedAt: at, count: 0, ...more },
    room: { projectDir: dir, settings: { ...DEFAULT_SETTINGS, memberIds: ['claude'], executorIds: ['claude'], leaderId: 'claude', ...settings }, messages, tasks: [], permissions: [], queue: [], isGitRepo: true, context: {} },
    run: 0,
    answers: new Map(),
  };
  sessions.push(s);
  return s;
}
const old = (age: number) => ({ ts: T0 - age, doneTs: T0 - age + 48_000 });

const done = add('완료 표시와 삭제', 3 * HOUR, { memberIds: ['claude', 'gemini'], executorIds: ['claude'] }, [
  say('user', '할 일을 누르면 완료 표시가 되고, 옆에 지우는 버튼도 있으면 좋겠어.', old(3 * HOUR + 4 * MIN)),
  say('claude', '넣었어요. 할 일을 누르면 줄이 그어지고, 마우스를 올리면 오른쪽에 지우기 버튼이 보여요. 지운 뒤 5초 동안은 되돌릴 수 있어요.', { ...old(3 * HOUR + 2 * MIN), tools: [read('src/TodoItem.tsx'), edit('src/TodoItem.tsx', 38, 6), edit('src/store.ts', 21, 2), run('npm test')] }),
  say('gemini', '되돌리기까지 확인했어요. 여러 개를 빠르게 지워도 순서가 그대로예요. LGTM', { ...old(3 * HOUR), next: { say: ['이제 마감일이 가까운 순서로 정렬해 줘'] } }),
]);

done.room.context = { claude: { used: 84_000, size: 200_000, cost: { amount: 0.42, currency: 'USD' }, can: true }, gemini: { used: 180_000, size: 1_000_000 } };

const job = add('마감일, 검색, 다크 모드', MIN, { mode: 'parallel', memberIds: ['claude', 'gemini', 'gpt'], maxConcurrentTasks: 3 }, [say('user', '할 일 앱에 마감일, 검색, 다크 모드를 넣어 줘.', { ts: T0 - 9 * MIN })]);
{
  const j: Job = {
    id: id('j'),
    title: '마감일, 검색, 다크 모드',
    goal: '할 일 앱에 마감일, 검색, 다크 모드를 넣어 줘.',
    leaderId: 'claude',
    state: 'work',
    ms: 6 * MIN,
    since: T0,
    tokens: 84_000,
    finish: '세 가지를 화면 위쪽 줄에 이어 붙여요',
    parts: [
      partOf('claude', '마감일', '할 일마다 날짜를 고르게 하고, 지난 것은 빨갛게 보여 줘요', '날짜를 고르고 지울 수 있어요', ['src/DueDate.tsx', 'src/store.ts', 'src/TodoItem.tsx'], '날짜를 고르면 지난 할 일이 빨갛게 보여요'),
      partOf('gemini', '검색', '제목으로 찾는 칸을 넣어요', '두 글자만 쳐도 찾아요', ['src/Search.tsx'], '제목과 메모에서 함께 찾아요', { state: 'review', reviewer: 'claude', taskId: 'job-search' }),
      partOf('gpt', '다크 모드', 'Windows 설정을 따라가고, 버튼으로 바꾸게 해요', '새로고침해도 고른 색이 남아요', ['src/theme.ts', 'src/theme.css', 'src/App.tsx'], '밝은 색과 어두운 색을 버튼으로 바꿔요'),
    ],
  };
  job.room.tasks = [taskOf(j, j.parts[1], { status: 'done', createdAt: T0 - 6 * MIN, diffStat: '2 files changed' })];
  const m = say('claude', '셋으로 나눠서 같이 할게요.', { ts: T0 - 8 * MIN, doneTs: T0 - 8 * MIN + 30_000, job: j });
  job.room.messages.push(m);
  void sleep(300).then(() => work(job, m, 1.35));
}

const login = add('로그인 화면', 4 * MIN, { memberIds: ['gpt'], executorIds: ['gpt'], leaderId: 'gpt' }, [
  say('user', '로그인 화면을 만들어 줘.', { ts: T0 - 7 * MIN }),
  say('gpt', '화면 틀은 만들었어요. 이어서 하기 전에 하나만 정해 주세요.\n\n- **이메일과 비밀번호**: 익숙하지만, 비밀번호 찾기도 만들어야 해요\n- **메일로 받은 링크**: 비밀번호가 없어서 간단해요\n\n어느 쪽으로 할까요?', { ts: T0 - 5 * MIN, doneTs: T0 - 4 * MIN, tools: [read('src/App.tsx'), edit('src/Login.tsx', 64)], next: { ask: '어느 쪽으로 할까요?', say: ['이메일과 비밀번호로 해 줘', '메일 링크로 해 줘'] } }),
]);

const pay = add('결제 오류 고치기', 2 * MIN, { memberIds: ['claude', 'gpt'], executorIds: ['claude'] }, [say('user', '결제가 두 번 되는 오류가 있어. 고쳐 줘.', { ts: T0 - 6 * MIN })]);
void (async () => {
  const m = say('claude', '버튼을 빠르게 두 번 누르면 요청이 두 번 나가고 있었어요. 요청마다 번호를 붙여서 막았어요.\n\n시험하면서 만든 결제 기록을 지우고 다시 확인해 볼게요.', { ts: T0 - 4 * MIN, streaming: true, tools: [read('src/pay.ts'), edit('src/pay.ts', 22, 9), tool('execute', '명령 실행', 'rm data/payments-test.json', { status: 'in_progress' })] });
  pay.room.messages.push(m);
  pay.room.activeAgentId = 'claude';
  const yes = await permission(pay, {
    agentId: 'claude',
    title: 'rm data/payments-test.json',
    kind: 'execute',
    wants: '파일을 지우려고 해요',
    about: '시험하면서 만든 결제 기록을 지워요',
    said: true,
    command: 'rm data/payments-test.json && npm test -- pay',
    careful: true,
    facts: [
      { level: 'careful', text: '파일을 지워요' },
      { level: 'note', text: 'git에 없는 파일이라 되돌릴 수 없어요' },
    ],
  });
  m.tools = m.tools!.map((t) => ({ ...t, status: t.status === 'in_progress' && yes !== 'yes' ? 'failed' : 'completed' }));
  m.streaming = false;
  m.doneTs = Date.now();
  put(pay, m);
  pay.room.activeAgentId = undefined;
  if (yes === 'yes') await answer(pay, 'claude', [run('npm test -- pay')], '다시 확인했어요. 버튼을 연달아 눌러도 결제는 한 번만 돼요. 테스트 6개가 모두 통과했어요.\n\n/next 지금 커밋할까요? | 커밋해 줘 | 바뀐 곳부터 볼래', { pace: 5000 });
  else await answer(pay, 'claude', [], '지우지 않고 그대로 뒀어요. 기록이 남아 있어도 고친 내용은 그대로예요.');
})();

const readme = add('README 다듬기', 1000, { memberIds: ['claude', 'gemini'], executorIds: ['claude'], listenerIds: ['gemini'] }, [say('user', '처음 온 사람이 읽기 쉽게 README를 다듬어 줘. Gemini는 듣고 있다가 부르면 답해 줘.', { ts: T0 - MIN })]);
void answer(readme, 'claude', [read('README.md'), read('package.json'), edit('README.md', 18, 30), edit('README.md', 12, 4), edit('docs/guide.md', 40), read('README.md')], '다듬었어요. 맨 위에 무엇을 하는 앱인지 한 줄로 적고, 설치 방법을 세 단계로 줄였어요. 긴 설명은 `docs/guide.md`로 옮겼어요.', { pace: 9000 });

add('프로젝트 구조 살펴보기', 4 * DAY, { memberIds: ['gemini', 'gpt'], executorIds: [] }, [
  say('user', '이 프로젝트가 어떻게 짜여 있는지 설명해 줘.', old(4 * DAY + 3 * MIN)),
  say('gemini', '`src/store.ts`가 할 일을 저장하고, 화면은 `src/App.tsx`에서 시작해요. 할 일 하나는 `TodoItem`이 그려요.', old(4 * DAY + 2 * MIN)),
  say('gpt', '덧붙이면 테스트는 `test/`에 있고 `npm test`로 돌려요.', old(4 * DAY)),
]);

// ---------------------------------------------------------------- two more folders

const TALK = (who: string, what: string, age: number) => [say('user', what, old(age + 3 * MIN)), say(who, '다 했어요. 확인해 주세요.', old(age))];
const theme = add('새 테마 입히기', 1000, { memberIds: ['gemini', 'gpt'], executorIds: ['gemini'], leaderId: 'gemini' }, [say('user', '블로그에 새 테마를 입혀 줘.', { ts: T0 - 5 * MIN })], {}, BLOG);
void answer(theme, 'gemini', [read('theme.css'), edit('theme.css', 64, 40), read('post.html'), edit('post.html', 22, 18), edit('index.html', 12, 9), run('npm run build')], `새 테마를 입혔어요. 글씨가 커지고 여백이 넓어졌어요.`, { pace: 26_000 });
add('글 목록 정리', 40 * MIN, { memberIds: ['claude', 'gemini', 'gpt'], executorIds: ['claude'] }, TALK('claude', '글 목록을 날짜순으로 정리해 줘.', 40 * MIN), {}, BLOG);
add('사진 줄이기', 5 * DAY, { memberIds: ['claude', 'gpt'], executorIds: ['claude'] }, TALK('gpt', '사진 용량을 줄여 줘.', 5 * DAY), {}, BLOG);

const papers = add('상품 문서 쓰기', 25 * MIN, { memberIds: ['claude', 'gemini', 'gpt', 'grok'], executorIds: ['claude'] }, TALK('gemini', '상품 API 문서를 써 줘.', 25 * MIN), { answered: Date.now() - 25 * MIN }, SHOP);
papers.room.context = { claude: { used: 164_000, size: 200_000, can: true }, gemini: { used: 210_000, size: 1_000_000 }, gpt: { used: 61_000, size: 258_000, can: true } };
const order = add('주문 조회 빠르게', 1000, { memberIds: ['claude', 'grok', 'gemini'], executorIds: ['claude'] }, [say('user', '주문 조회가 느려. 빠르게 해 줘.', { ts: T0 - 4 * MIN })], {}, SHOP);
void answer(order, 'claude', [read('orders.sql'), run('npm run bench'), edit('orders.sql', 9, 4), edit('src/orders.ts', 31, 22), run('npm run bench')], '조회가 1.8초에서 0.2초로 줄었어요.', { pace: 30_000 });
void (async () => {
  // Every now and then Claude asks Grok something: it goes over to its desk.
  for (;;) {
    await sleep(6000);
    if (order.room.activeAgentId !== 'claude') return;
    order.room.asking = { from: 'claude', to: 'grok' };
    status(order);
    await sleep(17_000);
    order.room.asking = undefined;
    status(order);
    await sleep(9000);
  }
})();
add('배송비 계산', 2 * HOUR, { memberIds: ['gemini', 'gpt'], executorIds: ['gpt'] }, TALK('gpt', '지역마다 다른 배송비를 계산해 줘.', 2 * HOUR), {}, SHOP);
active = done;

// ---------------------------------------------------------------- what the window asks for

const HONEST = '예시 화면이라 진짜 AI가 답하지는 않아요. 실제 앱에서는 여기에 AI의 답이 와요.';

async function post(s: Session, text: string, replyTo?: string): Promise<void> {
  const r = replyTo ? s.room.messages.find((m) => m.id === replyTo) : undefined;
  if (!s.meta.count && s.meta.title === '새 세션') s.meta.title = text.replace(/@\S+\s*/g, '').slice(0, 28) || '새 세션';
  put(s, say('user', text, r && { reply: { id: r.id, n: r.n, author: r.author, text: r.text.slice(0, 200) } }));
  touch(s);
  const st = s.room.settings;
  const named = st.memberIds.filter((x) => new RegExp(`@(${x}|all)(?![\\w-])`).test(text));
  const uncalled = st.mode === 'chat' ? st.memberIds.filter((x) => !st.listenerIds?.includes(x)) : [st.leaderId ?? st.memberIds[0]];
  const who = (named.length ? named : uncalled).filter(Boolean);
  // One after the other in a conversation, however many conversations go on at once.
  s.room.queue = [...s.room.queue, ...who];
  status(s);
  if (s.room.activeAgentId) return;
  while (s.room.queue.length) {
    const [a, ...rest] = s.room.queue;
    s.room.queue = rest;
    let ok: boolean;
    if (st.mode === 'parallel' && !named.length) {
      ok = await answer(s, a, [read('src/App.tsx')], '이렇게 나눠서 하려고 해요. 괜찮으면 시작을 눌러 주세요.');
      const m = s.room.messages.at(-1)!;
      if (ok) put(s, { ...m, job: plan(s, text) });
    } else if (s === login && s.room.messages.filter((m) => m.author === 'user').length === 2)
      ok = await answer(s, a, [edit('src/Login.tsx', 41, 8), edit('src/auth.ts', 57), run('npm test')], `알겠어요, 말한 대로 만들었어요. 잘못 적으면 어디가 틀렸는지 바로 알려 줘요.\n\n(${HONEST})`, { pace: 4500 });
    else ok = await answer(s, a, [read('src/App.tsx'), edit('src/App.tsx', 12, 4)], `「${text.replace(/\s+/g, ' ').slice(0, 40)}」, 잘 받았어요.\n\n${HONEST}`, { pace: 3500 });
    if (!ok) return;
  }
}

const found = (sid: unknown): Session => {
  const s = sessions.find((x) => x.meta.id === sid);
  if (!s) throw new Error('없는 세션이에요');
  return s;
};
const jobOf = (jid: unknown): { m: ChatMessage; j: Job } => {
  const m = active.room.messages.find((x) => x.job?.id === jid);
  if (!m) throw new Error('없는 작업이에요');
  // The window has the object it was given: changes go into a new one.
  const mine = { ...m, job: structuredClone(m.job!) };
  active.room.messages = active.room.messages.map((x) => (x === m ? mine : x));
  return { m: mine, j: mine.job };
};
const settle = (m: ChatMessage) => (touch(active), put(active, m), null);

const FILES: Record<string, string> = {
  'README.md': '# 할 일 앱\n\n할 일을 적고, 끝내면 지우는 작은 앱이에요.\n',
  'package.json': '{\n  "name": "todo-app",\n  "scripts": { "test": "vitest run" }\n}\n',
  'src/App.tsx': "import { TodoItem } from './TodoItem';\nimport { useTodos } from './store';\n\nexport function App() {\n  const { list, toggle, remove } = useTodos();\n  return (\n    <main>\n      {list.map((t) => (\n        <TodoItem key={t.id} todo={t} onToggle={toggle} onRemove={remove} />\n      ))}\n    </main>\n  );\n}\n",
  'src/Login.tsx': "export function Login() {\n  return <form className=\"login\">…</form>;\n}\n",
  'src/pay.ts': "export async function pay(order: Order, key = order.id) {\n  if (sent.has(key)) return sent.get(key);\n  const done = request('/pay', { order, key });\n  sent.set(key, done);\n  return done;\n}\n",
  'src/store.ts': "export interface Todo {\n  id: string;\n  title: string;\n  done: boolean;\n}\n",
};
const DIFF = "diff --git a/README.md b/README.md\n--- a/README.md\n+++ b/README.md\n@@ -1,3 +1,3 @@\n # 할 일 앱\n \n-할 일 관리 프로그램\n+할 일을 적고, 끝내면 지우는 작은 앱이에요.\ndiff --git a/src/pay.ts b/src/pay.ts\n--- a/src/pay.ts\n+++ b/src/pay.ts\n@@ -1,4 +1,6 @@\n-export async function pay(order: Order) {\n-  return request('/pay', { order });\n+export async function pay(order: Order, key = order.id) {\n+  if (sent.has(key)) return sent.get(key);\n+  const done = request('/pay', { order, key });\n+  sent.set(key, done);\n+  return done;\n }\n";
const GIT = [
  { path: 'README.md', xy: ' M' },
  { path: 'src/Login.tsx', xy: '??' },
  { path: 'src/pay.ts', xy: ' M' },
];

const actions: Record<string, (b: any) => unknown> = {
  'project.open': (b) => {
    const list = listOf(b.dir);
    if (!list.length) throw new Error('예시 화면에서는 예시 폴더만 열 수 있어요');
    active = found(b.session ?? list[0].id);
    page.project = b.dir;
    tellAll();
    return b.dir;
  },
  'session.switch': (b) => {
    active = found(b.id);
    tellAll();
    return true;
  },
  'session.new': () => {
    const s = add('새 세션', 0, { ...withoutTwins(active.room.settings), mode: 'chat' });
    s.meta.createdAt = s.meta.updatedAt = Date.now();
    active = s;
    tellAll();
    return s.meta.id;
  },
  'session.summarize': async (b) => {
    const from = found(b.inSession ?? active.meta.id);
    const text = `지금까지 「${from.meta.title}」에서 한 일을 이어받았어요.\n\n- 마지막으로 나눈 이야기와 바꾼 파일을 정리했어요\n- 이어서 할 일을 적어 주면 여기서 시작할게요`;
    if (!(await answer(from, b.agentId, [], '이 대화를 요약했어요. 새 세션에서 이어갈게요.'))) return null;
    const s = add(`${from.meta.title} (이어서)`, 0, { ...from.room.settings, mode: 'chat' }, [say(b.agentId, text)], { from: from.meta.id });
    s.meta.createdAt = s.meta.updatedAt = Date.now();
    active = s;
    tellAll();
    return true;
  },
  'session.compact': async (b) => {
    const s = found(b.inSession ?? active.meta.id);
    const mine = s.run;
    for (const a of b.agentIds as string[]) {
      s.room.activeAgentId = a;
      s.room.step = 'shortening';
      status(s);
      await sleep(2500);
      const ok = mine === s.run;
      s.room.activeAgentId = s.room.step = undefined;
      status(s);
      if (!ok) return true;
      s.room.context = { ...s.room.context, [a]: { size: s.room.context[a].size, short: true } };
      tell(s, { type: 'context', context: s.room.context });
      put(s, say('system', `${nameOf(a)}의 컨텍스트를 줄였어요. 앞의 대화는 요약해서 기억하고 있어요.`, { kind: 'system' }));
    }
    return true;
  },
  'session.seen': (b) => {
    found(b.id).meta.seen = Date.now();
    tellSessions();
    return true;
  },
  'session.rename': (b) => {
    found(b.id).meta.title = String(b.title);
    tellSessions();
    return true;
  },
  'session.delete': (b) => {
    const s = found(b.id);
    s.run++;
    sessions.splice(sessions.indexOf(s), 1);
    if (active === s) {
      const rest = listOf(s.room.projectDir);
      if (rest.length) active = found(rest[0].id);
      else actions['session.new']({});
    }
    tellAll();
    return true;
  },
  'session.search': (b) =>
    sessions.flatMap((s) => {
      const hits = s.room.messages.filter((m) => !m.side && m.text.includes(b.query)).slice(0, 3);
      const of = (m?: ChatMessage) => ({ sessionId: s.meta.id, title: s.meta.title, messageId: m?.id ?? '', author: m?.author ?? '', ts: m?.ts ?? 0, snippet: m?.text.slice(0, 80) ?? '' });
      return hits.length ? hits.map(of) : s.meta.title.includes(b.query) ? [of()] : [];
    }),
  'room.post': (b) => void post(active, String(b.text), b.replyTo),
  'room.retry': (b) => {
    const m = active.room.messages.find((x) => x.id === b.id);
    if (m) void answer(active, m.author, [read('src/App.tsx')], HONEST);
    return true;
  },
  'room.stop': () => {
    const s = active;
    s.run++;
    s.room.queue = [];
    for (const a of [...s.answers.values()]) a(null);
    const m = s.room.messages.findLast((x) => x.job?.state === 'work');
    if (m) put(s, { ...m, job: { ...m.job!, state: 'stopped', since: undefined } });
    s.room.tasks = s.room.tasks.map((t) => (t.status === 'running' ? { ...t, status: 'cancelled' } : t));
    tell(s, { type: 'tasks', tasks: s.room.tasks });
    s.room.activeAgentId = undefined;
    status(s);
  },
  'room.settings': (b) => {
    active.room.settings = { ...active.room.settings, ...b.patch };
    tell(active, { type: 'settings', settings: active.room.settings });
  },
  'room.member': (b) => {
    const { memberIds } = active.room.settings;
    const stays = memberIds.filter((x) => x !== b.id && (b.on || agentBy(profiles, x)?.of !== b.id));
    actions['room.settings']({ patch: { memberIds: [...stays, ...(b.on ? [b.id] : [])], twins: active.room.settings.twins?.filter((t) => stays.includes(t.id)) } });
  },
  'room.twin': ({ of, ...pick }) => {
    const { memberIds, listenerIds = [], twins = [] } = active.room.settings;
    const id = twinId(profiles, twins, of)!;
    actions['room.settings']({ patch: { memberIds: [...memberIds, id], listenerIds: [...listenerIds, id], twins: [...twins, { id, ...pick }] } });
    return id;
  },
  'perm.answer': (b) => active.answers.get(b.id)?.(b.optionId),
  'msg.react': (b) => {
    const m = active.room.messages.find((x) => x.id === b.id)!;
    const list = m.reactions ?? [];
    const was = list.find((r) => r.emoji === b.emoji);
    const rest = list.filter((r) => r !== was);
    put(active, { ...m, reactions: was?.by.includes('user') ? rest : [...rest, { emoji: b.emoji, by: ['user'] }] });
  },
  'job.start': (b) => {
    const { m, j } = jobOf(b.id);
    if (Array.isArray(b.parts)) j.parts = b.parts.map((p: any, i: number) => ({ ...(j.parts[p.at ?? i] ?? j.parts[0]), ...p, state: 'todo' }));
    void work(active, m, 0.8);
  },
  'job.stop': () => actions['room.stop']({}),
  'job.resume': (b) => {
    const { m, j } = jobOf(b.id);
    for (const p of j.parts) if (p.state !== 'passed') Object.assign(p, { state: 'todo', taskId: undefined });
    j.whole = undefined;
    void work(active, m, 0.8);
  },
  'job.alone': (b) => {
    const { m, j } = jobOf(b.id);
    j.state = 'alone';
    settle(m);
    void answer(active, j.leaderId, [read('src/App.tsx'), edit('src/App.tsx', 30, 6)], `혼자 해 볼게요.\n\n${HONEST}`, { pace: 3500 });
  },
  'job.merge': async (b) => {
    const { m, j } = jobOf(b.id);
    await sleep(900);
    j.state = 'merged';
    settle(m);
    active.room.tasks = active.room.tasks.map((t) => (t.job?.id === j.id ? { ...t, status: 'merged' } : t));
    tell(active, { type: 'tasks', tasks: active.room.tasks });
    return { merged: true };
  },
  'job.drop': (b) => {
    const { m, j } = jobOf(b.id);
    j.state = 'dropped';
    active.run++;
    active.room.tasks = active.room.tasks.filter((t) => t.job?.id !== j.id);
    settle(m);
    tell(active, { type: 'tasks', tasks: active.room.tasks });
  },
  'job.change': (b) => {
    const { m, j } = jobOf(b.id);
    j.state = 'work';
    j.whole = undefined;
    void work(active, m, 0.6);
  },
  'agents.setModel': ({ id, model, effort }) => {
    const { twins } = active.room.settings;
    if (twins?.some((t) => t.id === id)) return actions['room.settings']({ patch: { twins: twins.map((t) => (t.id === id ? { ...t, model, effort } : t)) } });
    profiles.splice(0, profiles.length, ...profiles.map((p) => (p.id === id ? { ...p, model, effort } : p)));
    tellAll();
  },
  'tools.look': () => null,
  'tools.install': (b) => {
    const info: InstallInfo = { tool: b.tool, app: !!b.app, state: 'running', startedAt: Date.now() };
    onEvent({ type: 'install', info, tools });
    setTimeout(() => {
      Object.assign(tools[info.tool], b.app ? { app: '1.0.0' } : { cli: true });
      onEvent({ type: 'install', info: { ...info, state: 'done' }, tools });
    }, 3000);
  },
  'agents.loginInfo': async () => {
    await sleep(900);
    return { agent: '', status: 'unauthenticated', methods: [{ id: 'web', name: '브라우저', kind: 'agent' }] };
  },
  'agents.login': async () => {
    await sleep(3000);
    return {};
  },
  'agents.check': async (b) => {
    await sleep(900);
    return { models: ['large', 'small'].map((x) => ({ id: `${b.profile.id}-${x}-latest` })) };
  },
  'agents.checkCancel': () => null,
  'local.find': async () => {
    await sleep(700);
    return [];
  },
  'agents.save': (b) => {
    const came = (b.profiles as AgentProfile[]).filter((p) => p.enabled && !profiles.some((x) => x.id === p.id && x.enabled)).map((p) => p.id);
    profiles.splice(0, profiles.length, ...b.profiles);
    active.room.settings = { ...active.room.settings, memberIds: [...active.room.settings.memberIds, ...came] };
    tellAll();
    return null;
  },
  'agents.logs': () => ['예시 화면이라 로그가 없어요'],
  'agents.registry': () => ({ agents: [] }),
  'tool.detail': () => null,
  'task.diff': () => ({ diff: DIFF }),
  'task.prStatus': () => null,
  'checkpoint.diff': () => ({ diff: DIFF }),
  'git.status': () => ({ isRepo: true, branch: 'main', ahead: 0, behind: 0, files: GIT, hasRemote: false }),
  'git.diff': () => ({ diff: DIFF, status: GIT.map((f) => `${f.xy} ${f.path}`).join('\n'), isRepo: true }),
  'fs.files': () => ({ files: Object.keys(FILES), capped: false }),
  'fs.search': (b) => {
    const q = String(b.query).toLowerCase();
    const files = Object.entries(FILES).flatMap(([rel, text]) => {
      const lines = text.split('\n').flatMap((t, i) => {
        const col = t.toLowerCase().indexOf(q);
        return col < 0 ? [] : [{ line: i + 1, col, len: q.length, before: t.slice(0, col).trimStart(), hit: t.slice(col, col + q.length), after: t.slice(col + q.length) }];
      });
      return lines.length ? [{ rel, lines, more: 0 }] : [];
    });
    return { files, count: files.reduce((n, f) => n + f.lines.length, 0), big: 0 };
  },
  'fs.list': (b) => {
    const at = b.rel ? `${b.rel}/` : '';
    const names = new Map<string, boolean>();
    for (const f of Object.keys(FILES)) if (f.startsWith(at)) names.set(f.slice(at.length).split('/')[0], f.slice(at.length).includes('/'));
    return [...names].map(([name, dir]) => ({ name, dir, rel: at + name })).sort((x, y) => Number(y.dir) - Number(x.dir) || x.name.localeCompare(y.name));
  },
  'fs.write': (b) => ((FILES[b.rel] = b.text), { mtimeMs: T0, size: b.text.length }),
  'fs.read': (b) => ({ rel: b.rel, text: FILES[b.rel] ?? '', mtimeMs: T0, eol: 'lf', bom: false, size: (FILES[b.rel] ?? '').length }),
  'pty.info': () => ({ available: false, reason: '예시 화면에는 터미널이 없어요', shells: [], terms: [] }),
  'setups.list': () => ({ list: [] }),
  'instructions.get': () => ({ global: '', project: '' }),
  'app.closing': () => ({ work: [], keep: true }),
  'app.commands': () => false,
  'crash.seen': () => null,
  'guide.seen': () => null,
};

export async function call<T = any>(action: string, body: Record<string, unknown> = {}): Promise<T> {
  await sleep(30);
  const f = actions[action];
  if (!f) throw new Error('예시 화면에서는 안 되는 기능이에요');
  return ((await f(body)) ?? null) as T;
}

export function connectEvents(on: (ev: any) => void, onStatus: (connected: boolean) => void): () => void {
  onEvent = on;
  const t = setTimeout(() => {
    onStatus(true);
    tellAll();
  });
  return () => clearTimeout(t);
}

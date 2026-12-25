// 「리더에게 맡기기」 with scripted fake agents (no AI calls): the leader's plan, the parts' way through check, review and
// send-backs, what the user decides on the card, putting the parts together and the merge.
// Usage: npx tsx scripts/job-test.ts [part/parts]   (needs git on PATH)
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { checkFrom, offerCheck } from '../src/core/checkoffer';
import * as G from '../src/core/git';
import { isFine, lineOf, planFromLines, readPlan, sizeOf, stillLetBe, testsPassed } from '../src/core/jobs';
import type { Room } from '../src/core/room';
import { commitContext, commitFiles, gitStatus } from '../src/server/gitops';
import type { AgentProfile, ChatMessage, DriverEvents, Job, RoomSettings } from '../src/core/types';
import { base, check, failed, gate, git, makeRoom, mine, profiles, sleep, until, type RoomExtras, type Script } from './fake-room';

const three: AgentProfile[] = [...profiles, { ...profiles[1], id: 'c', name: 'C' }];

interface Ctx {
  cwd: string;
  stop: Promise<void>;
  ev: DriverEvents;
  /** Which agent, and how often it was asked for this kind of thing (for this part) before, from 1. */
  id: string;
  n: number;
}
type Say = (prompt: string, ctx: Ctx) => Promise<string> | string;

/** What the fake agents do; whatever is left out goes well. */
interface Play {
  /** The leader's answer in the conversation. */
  lead?: (prompt: string, ctx: Ctx, room: Room) => Promise<string> | string;
  /** A part, by its title. */
  work?: Record<string, Say>;
  review?: Say;
  judge?: Say;
  whole?: Say;
  resolve?: Say;
}

const PLAN = {
  title: '할 일 앱 다듬기',
  tasks: [
    { title: '마감일 넣기', agent: 'b', work: 'due.ts에 마감일을 만들어', done: '마감일을 고를 수 있다', files: ['due.ts'] },
    { title: '검색 넣기', agent: 'c', work: 'find.ts에 검색을 만들어', done: '제목으로 찾을 수 있다', files: ['find.ts'] },
  ],
  finish: 'main.ts에 연결하고 시험하기',
};
const put = (cwd: string, file: string, text: string) => writeFileSync(path.join(cwd, file), text);
const read = (dir: string, file: string) => (existsSync(path.join(dir, file)) ? readFileSync(path.join(dir, file), 'utf8').replace(/\r\n/g, '\n') : undefined);

async function open(name: string, play: Play = {}, settings: Partial<RoomSettings> = {}, extras: RoomExtras = {}) {
  const asked: { kind: string; id: string; prompt: string; cwd: string }[] = [];
  const counts = new Map<string, number>();
  let room!: Room;
  const script =
    (id: string): Script =>
    async (p, role, _n, { cwd, stop, ev }) => {
      const title = /\[작업 #\w+\] \(요청: .*\)\n(.+)/.exec(p)?.[1] ?? '';
      const kind = p.includes('[리뷰 요청]') ? 'review' : p.includes('[리더가 정할 차례]') ? 'judge' : p.includes('[충돌 해결 요청]') ? 'resolve' : role !== 'worker' ? 'main' : /전체 목표: /.test(title) ? 'whole' : 'work';
      const key = `${kind}:${kind === 'work' ? title : kind === 'review' ? (/맡은 일:\n(.+)/.exec(p)?.[1] ?? 'whole') : ''}`;
      const n = (counts.get(key) ?? 0) + 1;
      counts.set(key, n);
      asked.push({ kind, id, prompt: p, cwd });
      const ctx: Ctx = { cwd, stop, ev, id, n };
      if (kind === 'review') return play.review?.(p, ctx) ?? 'LGTM';
      if (kind === 'judge') return play.judge?.(p, ctx) ?? 'LGTM';
      if (kind === 'resolve') return play.resolve?.(p, ctx) ?? '풀지 못했어요';
      if (kind === 'whole') {
        if (play.whole) return play.whole(p, ctx);
        put(cwd, 'main.ts', 'export const x = 1; // connected\n');
        return '다 됐어요. 둘을 합쳤고, 아직 프로젝트에는 넣지 않았어요.';
      }
      if (kind === 'work') {
        const own = Object.entries(play.work ?? {}).find(([t]) => title.startsWith(t))?.[1];
        if (own) return own(p, ctx);
        put(cwd, title.startsWith('마감일') ? 'due.ts' : 'find.ts', `// ${title} ${n}\n`);
        return `${title}: 다 했어요.\n- 파일 하나`;
      }
      if (id !== 'a') return '네';
      if (play.lead) return play.lead(p, ctx, room);
      if (!p.includes('나눠 줘')) return '네';
      await room.planTasks('a', PLAN);
      return '둘로 나눴어요.';
    };
  const t = await makeRoom(name, { mode: 'parallel', leaderId: 'a', maxConcurrentTasks: 2, ...settings }, { a: script('a'), b: script('b'), c: script('c'), 'a-2': script('a-2'), 'a-3': script('a-3') }, { git: true, profiles: three, ...extras });
  room = t.room;
  const card = (): ChatMessage | undefined => room.snapshot().messages.findLast((m) => m.job);
  const job = (): Job => card()!.job!;
  const kinds = (k: string) => asked.filter((x) => x.kind === k);
  const idle = (what: string) => until(() => !room.isBusy(), what, 60000);
  return { ...t, asked, kinds, card, job, idle };
}
/** The whole waits for the user, for this reason. */
const stuckWith = (j: Job, say: string): boolean => j.state === 'work' && j.whole?.state === 'stuck' && j.whole.say === say;
/** The message of what it throws, or '' when it doesn't. */
const refusal = (fn: () => unknown): Promise<string> => Promise.resolve().then(fn).then(() => '', (e) => String(e?.message ?? e));

// 0. The helpers: a review's yes, one-line texts, test counts, sizes, plans.
if (mine()) {
  const yes = ['LGTM', 'lgtm.', '**LGTM**', '통과', '통과.', ' "LGTM"\n좋아', '✅ LGTM', 'LGTM 👍', 'LGTM입니다.', 'LGTM. 완료 기준을 모두 채웠어요.', 'LGTM - 리뷰의 지적은 취향 차이예요', 'LGTM\n\n- 확인 못 한 것: 실제 화면'];
  const no = ['LGTMish', '통과하지 못했어요', '이건 LGTM이 아니야', '고쳐 주세요', '통과 못 해요. 날짜가 저장되지 않아요.', '통과 기준을 못 채웠어요.', '통과 시키면 안 돼요', 'LGTM 아니에요.', '**LGTM** 아니에요', 'LGTM이라고 하기 어려워요', 'LGTM은 아직 일러요', 'LGTM, 다만 빈 값은 고쳐야 해요', 'LGTM\n\n다만 빈 값을 확인해 주세요.', 'LGTM, but the empty case must be handled'];
  check(yes.every(isFine) && !no.some(isFine), 'what counts as "nothing to fix"', [...yes.filter((x) => !isFine(x)), ...no.filter(isFine)].join(' | '));
  check(lineOf('\n## **제목**\n본문') === '제목' && lineOf('- `a.ts`를 고쳐요') === 'a.ts를 고쳐요' && lineOf('가'.repeat(300)).length === 160, 'one line for the card, without Markdown');
  check(
    testsPassed(' Test Files  2 passed (2)\n      Tests  12 passed (12)\n') === 12 && testsPassed('# tests 5\n# pass 5\n# fail 0') === 5 && testsPassed('Tests: 1 skipped, 7 passed, 8 total') === 7 && testsPassed('  9 passing (12ms)') === 9 && testsPassed('> echo 12 passed\n4 passed') === 4 && testsPassed('12 passed\n3 passed') === undefined && testsPassed('ok') === undefined,
    'how many tests passed, only when the output says it once',
    [testsPassed(' Test Files  2 passed (2)\n      Tests  12 passed (12)\n'), testsPassed('# tests 5\n# pass 5\n# fail 0'), testsPassed('Tests: 1 skipped, 7 passed, 8 total'), testsPassed('  9 passing (12ms)')].join(),
  );
  check(JSON.stringify(sizeOf(' a | 2 +-\n 6 files changed, 184 insertions(+), 9 deletions(-)')) === '{"files":6,"added":184,"removed":9}' && sizeOf('') === undefined, 'files and lines from a diffstat');
  const fix = async (more: object, i = 0) => refusal(() => readPlan({ ...PLAN, tasks: PLAN.tasks.map((t, k) => (k === i ? { ...t, ...more } : t)) }, three, 'a', 'C:\\work\\app'));
  const gone = await fix({ agent: 'zzz', done: '' });
  check(gone.includes('참가자가 아니야') && gone.includes('a, b, c') && gone.includes('done가 비어'), 'a plan is refused with everything that is wrong with it', gone);
  check((await fix({ files: ['./Find.ts'] })).includes('같은 곳을 고쳐') && (await fix({ files: ['src/'] })) === '' && (await fix({ files: ['.'] })).includes('같은 곳을 고쳐'), 'two parts can not change the same file, or a folder around it');
  check((await fix({ files: ['src/../x.ts'] })).includes('안의 경로') && (await fix({ files: ['src/./find.ts'] }, 0)) === '' && (await refusal(() => readPlan({ ...PLAN, tasks: [{ ...PLAN.tasks[0], files: ['src/./a.ts'] }, { ...PLAN.tasks[1], files: ['src//a.ts'] }] }, three, 'a'))).includes('같은 곳을 고쳐'), 'one file written in two ways is still one file');
  check((await fix({ files: ['../x.ts'] })).includes('안의 경로') && (await fix({ files: ['D:/x.ts'] })).includes('안의 경로'), 'files outside the project are refused');
  const plan = readPlan({ ...PLAN, tasks: JSON.stringify([{ ...PLAN.tasks[0], agent: '@B', files: 'C:\\work\\app\\src\\due.ts, b.ts' }, PLAN.tasks[1]]) }, three, 'a', 'C:\\work\\app');
  check(plan.parts[0].agentId === 'b' && plan.parts[0].files.join() === 'src/due.ts,b.ts', 'a list sent as text, a name with @ and whole paths are understood', JSON.stringify(plan.parts[0]));
  check((await refusal(() => readPlan({ title: 't', tasks: [{ ...PLAN.tasks[0], agent: 'a' }] }, three, 'a'))).includes('직접 해') && !(await refusal(() => readPlan({ title: 't', tasks: [PLAN.tasks[0]] }, three, 'a'))), 'one part is a plan only for another agent');
  const l = planFromLines([{ agentIds: ['b', 'c'], description: '화면 | 화면을 만들어 | 완료 기준: 보인다 | 파일: a.ts, b.ts' }, { agentIds: ['c'], description: '테스트 쓰기' }]).parts;
  check(l[0].agentId === 'b' && l[0].title === '화면' && l[0].work === '화면을 만들어' && l[0].done === '보인다' && l[0].files.join() === 'a.ts,b.ts' && l[1].work === '테스트 쓰기', 'a plan from /task lines', JSON.stringify(l));
}

// 1. All goes well: the plan waits, the parts are done side by side and reviewed, the leader puts them together, and only the user's click changes the project.
if (mine()) {
  // The card as a window has it: what was last sent, not what the room holds.
  let sent = '';
  let seen = '';
  const t = await open('happy', {
    review: (p, { ev }) => {
      const run = (id: string, command: string) => (ev.onTool({ id, title: 'Bash', kind: 'execute', status: 'in_progress' }), ev.onTool({ id, title: command, brief: command, kind: 'execute', status: 'completed' }));
      run('r', 'cat due.ts | head -5');
      run('w', 'node -e "1"');
      if (p.includes('맡은 일:\n검색')) run('x', 'rm -rf ../../other');
      return 'LGTM';
    },
    whole: (_p, { cwd }) => {
      seen = sent;
      put(cwd, 'main.ts', 'export const x = 1; // connected\n');
      return '다 됐어요. 둘을 합쳤고, 아직 프로젝트에는 넣지 않았어요.';
    },
    work: {
      '마감일 넣기': (_p, { cwd, ev }) => {
        ev.onUsage?.({ tokens: 1200 });
        ev.onText('먼저 볼게요.');
        ev.onTool({ id: 'x', title: 'edit', kind: 'edit', status: 'completed' });
        put(cwd, 'due.ts', 'export const due = 1;\n');
        return '**마감일**을 고를 수 있어요.\n- due.ts';
      },
    },
  }, {}, { onEvent: (e) => e.type === 'message' && e.message.job && (sent = JSON.stringify(e.message.job)) });
  await t.post('마감일과 검색을 나눠 줘');
  const m = t.card()!;
  check(m.author === 'a' && m.text === '둘로 나눴어요.' && t.job().state === 'plan' && t.job().parts.length === 2 && !t.room.snapshot().tasks.length && !t.room.isBusy(), "the leader's plan waits on its message, nothing has started", JSON.stringify(t.job()));
  check(t.kinds('main')[0].prompt.includes('plan_tasks') && t.kinds('main')[0].prompt.includes('「리더에게 맡기기」'), 'the leader is told when to split and how');
  await t.post('어떻게 돼 가?');
  check(t.kinds('main')[1].prompt.includes('[나눠 맡긴 일]') && t.kinds('main')[1].prompt.includes('카드의 시작 버튼'), "the leader's next turn knows of the plan");
  const id = t.job().id;
  await t.room.jobs.start(id, [{ at: 0, title: '마감일 넣기', work: 'due.ts에 마감일을 만들어 (고침)', done: '마감일을 고를 수 있다', agentId: 'b' }, { at: 1, title: '검색 넣기', work: PLAN.tasks[1].work, done: PLAN.tasks[1].done, agentId: 'c' }]);
  check((await refusal(() => t.room.jobs.start(id))).includes('이미 시작한'), 'a plan starts once');
  await until(() => t.job().state === 'ready', 'the job is ready', 60000);
  await t.idle('idle after ready');
  const work = t.kinds('work');
  check(work.length === 2 && work[0].prompt.includes('(고침)') && work.every((w) => w.prompt.includes('[전체 목표] 마감일과 검색을 나눠 줘') && w.prompt.includes('완료 기준:') && w.prompt.includes('적힌 파일만') && !w.prompt.includes('[같은 프로젝트의 다른 작업]')), 'each agent gets the goal, its part, when it is done and its files, as the user edited it');
  const rev = t.kinds('review');
  check(rev.length === 3 && !rev.some((r) => r.prompt.includes('@b가 맡은') && r.id === 'b') && rev[0].id !== 'a' && rev[1].id !== 'a' && rev[2].id !== 'a' && rev[2].prompt.includes('// connected') && !rev[2].prompt.includes('export const due'), 'each part is reviewed by another agent, not the leader; the last review is about what the leader added', rev.map((r) => r.id).join());
  const last = t.card()!;
  check(last !== m && !m.job && last.told === true && last.author === 'a' && last.text.startsWith('다 됐어요') && t.room.snapshot().messages.filter((x) => x.job).length === 1, "the card moves to a new message with the leader's words");
  const j = t.job();
  check(j.parts[0].result === '마감일을 고를 수 있어요.' && j.parts.every((p) => p.state === 'passed' && p.reviewer) && j.tokens === 1200 && j.size?.files === 3 && j.ms > 0 && j.since === undefined, 'the card has what came of each part, the size, time and tokens', JSON.stringify([j.parts[0], j.size, j.tokens]));
  check(read(t.dir, 'due.ts') === undefined && read(t.dir, 'main.ts') === 'export const x = 1;\n' && !(await G.hasChanges(t.dir)), "the project's files are as they were");
  const news = () => t.systemMsgs().filter((x) => !x.startsWith('⚠'));
  const warned = t.systemMsgs().filter((x) => x.startsWith('⚠'));
  check(!news().length && t.room.snapshot().messages.filter((x) => x.taskId).every((x) => x.side), 'the runs and reviews are not news in the conversation', news().join(' | '));
  const details = t.room.snapshot().messages.filter((m) => m.kind === 'system' && m.text.startsWith('⚠')).map((m) => `${m.text.slice(3)} ${m.detail}`);
  check(details.join() === '은(는) 의견만 내는 역할인데 파일을 바꿨을 수도 있어요. rm -rf ../../other', 'but a review that reaches out of its folder is; one that only tried something in it is not', details.join(' | '));
  const whole = t.room.snapshot().tasks.find((x) => x.job?.whole)!;
  check(JSON.parse(seen).whole.taskId === whole.id, 'while the leader puts it together, the card knows which task to follow', seen.slice(-200));
  check(t.room.snapshot().messages.some((x) => x.text === '먼저 볼게요.\n\n**마감일**을 고를 수 있어요.\n- due.ts'), 'what is said after a step is a paragraph of its own');
  for (const [what, fn] of [['merge', () => t.room.mergeTask(whole.id)], ['discard', () => t.room.discardTask(whole.id)], ['follow-up', () => t.room.followUpTask(whole.id, 'x')], ['sync', () => t.room.syncTask(whole.id)], ['PR', () => t.room.beginPr(whole.id)]] as const)
    check((await refusal(fn)).includes('카드에서 정해'), `the tab leaves it to the card: ${what}`);
  check((await t.room.taskDiff(whole.id)).includes('due.ts'), 'its changes can be looked at');
  t.room.updateSettings({ hooks: { copy: [], setup: '', check: '', postMerge: 'cd .', dev: '' } });
  check((await t.room.jobs.merge(id)) === true && t.job().state === 'merged', 'the user puts it in the project');
  check(read(t.dir, 'due.ts') === 'export const due = 1;\n' && !!read(t.dir, 'find.ts') && read(t.dir, 'main.ts')!.includes('connected') && !(await G.hasChanges(t.dir)), 'then the project has it all');
  const s = t.room.snapshot();
  check(s.tasks.every((x) => x.status === 'merged' && !existsSync(x.worktree)) && !git(t.dir, 'branch', '--list', 'ai-de/*').trim(), 'folders and branches are gone', git(t.dir, 'branch', '--list', 'ai-de/*'));
  await until(() => news().length > 1, 'the command after it is done', 20000);
  check(news().length === 2 && news()[0].includes('「할 일 앱 다듬기」 결과를 프로젝트에 합쳤어요') && news()[1].includes('병합 후 명령'), 'one notice says so, before the one of the command after it', news().join(' | '));
  await t.post('고마워');
  const now = t.kinds('main').at(-1)!.prompt;
  check(now.includes('다 됐어요') && now.includes('합쳤어요') && !now.includes('[나눠 맡긴 일]') && !now.includes('LGTM'), 'the leader hears in the conversation how it ended', now.slice(-600));
  check((await refusal(() => t.room.jobs.merge(id))).includes('합칠 수 없어요') && (await refusal(() => t.room.jobs.drop(id))).includes('끝난'), 'and that is that');
  await t.room.dispose();
}

// 2. Who may hand in a plan, and when it counts.
if (mine()) {
  const errors: string[] = [];
  const t = await open('rules', {
    lead: async (p, { n }, room) => {
      const plan = (x: any) => room.planTasks('a', x).catch((e) => void errors.push(e.message));
      if (n === 1) return '작은 일이라 제가 했어요.';
      if (n === 2) {
        await plan({ title: 'x', tasks: [] });
        await room.planTasks('b', PLAN).catch((e) => errors.push(e.message));
        await plan(PLAN);
        await plan({ ...PLAN, title: '두 번째' });
        return '';
      }
      if (n === 3) {
        await plan(PLAN);
        throw new Error('사용량 한도');
      }
      if (p.includes('[사용자의 결정]')) {
        await plan(PLAN);
        return '혼자 할게요.\n/task @b 몰래 나누기';
      }
      if (p.includes('줄로')) return '이렇게요.\n/task @b 화면 | 화면을 만들어 | 완료 기준: 보인다 | 파일: s.ts\n/task @c 테스트 쓰기';
      return '네';
    },
  });
  await t.post('오타 고쳐 줘');
  check(!t.card() && !t.room.snapshot().tasks.length, 'a small job has no card');
  await t.post('나눠 줘');
  check(t.job().title === '두 번째' && errors.length === 2 && errors[0].includes('비어') && errors[1].includes('리더만') && !!t.card()!.text.trim(), 'the last plan of a turn counts; only the leader makes one', errors.join(' | '));
  const first = t.job();
  await t.post('실패할 차례');
  check(t.job() === first && first.state === 'plan', 'a turn that failed leaves no plan');
  await t.post('줄로 써 줘');
  const lines = t.job();
  check(lines !== first && first.state === 'dropped' && lines.parts.map((p) => `${p.agentId}:${p.title}`).join() === 'b:화면,c:테스트 쓰기' && t.card()!.text === '이렇게요.', '/task lines of the leader are a plan too, and a new plan replaces the old one', JSON.stringify(lines.parts));
  check((await refusal(() => t.room.jobs.start(first.id))).includes('취소한'), 'the replaced one can not be started');
  check((await refusal(() => t.room.jobs.start(lines.id, []))).includes('남은 작업이 없어요') && (await refusal(() => t.room.jobs.start(lines.id, [{ at: 0, title: 'x', work: 'y', agentId: 'zzz' }]))).includes('골라'), 'a plan without parts or with an agent that is not there does not start');
  t.room.jobs.alone(lines.id);
  await t.settled();
  check(lines.state === 'alone' && t.kinds('main').at(-1)!.prompt.includes('너 혼자') && errors.at(-1)!.includes('혼자') && t.job() === lines && !t.room.snapshot().tasks.length, 'told to do it alone, the leader can not split it again', JSON.stringify([lines.state, t.kinds('main').at(-1)!.prompt.includes('너 혼자'), errors.at(-1), t.job() === lines, t.room.snapshot().tasks.length]));
  check(t.room.updateSettings({ redoLimit: 99 }).redoLimit === 2 && t.room.updateSettings({ redoLimit: 0 }).redoLimit === 0, 'only the offered numbers of send-backs are taken');
  t.room.updateSettings({ mode: 'lead' });
  await t.post('이제 혼자');
  check(t.kinds('main').at(-1)!.prompt.includes('[역할 안내가 바뀌었어') && !t.kinds('main').at(-1)!.prompt.includes('plan_tasks'), 'the way of working is told again when it changes');
  await t.post('또');
  check(!t.kinds('main').at(-1)!.prompt.includes('[역할 안내가 바뀌었어'), 'and only then');
  await t.room.dispose();
}

// 3. A failing check goes back with its output, a review's finding through the leader; at the limit the user decides.
if (mine()) {
  // Who was asked about a command, each time a card came up; every card is answered "until the task ends".
  const cards: string[] = [];
  const ask = { title: 'Bash', kind: 'execute', detail: 'npm test', raw: 'npm test', command: 'npm test', options: [{ optionId: 'once', name: 'Yes', kind: 'allow_once' }, { optionId: 'no', name: 'No', kind: 'reject_once' }] };
  const t = await open(
    'back',
    {
      work: {
        '마감일 넣기': (_p, { cwd, n }) => (put(cwd, 'due.ts', n >= 2 ? 'ok\n' : 'bad\n'), '마감일을 넣었어요.'),
        '검색 넣기': async (_p, { cwd, n, ev }) => (await ev.onPermission(ask), put(cwd, 'find.ts', `ok ${n}\n`), '검색을 넣었어요.'),
      },
      review: (p) => (p.includes('맡은 일:\n검색') ? '대소문자를 가려서 찾아요.\n소문자로 바꿔 비교해.' : 'LGTM'),
      judge: () => '대소문자를 가리지 않게 해 주세요.\ntoLowerCase를 써.',
    },
    { hooks: { copy: [], setup: '', check: `node -e "const f=require('fs');if(f.existsSync('due.ts')&&f.readFileSync('due.ts','utf8').includes('bad')){console.log('fine\\nError: due is bad');process.exit(1)}console.log('Tests  3 passed')"`, postMerge: '', dev: '' }, redoLimit: 2 },
    {
      onEvent: (e) => {
        if (e.type !== 'permissions') return;
        for (const c of e.permissions) cards.push(c.agentId), queueMicrotask(() => t.room.answerPermission(c.id, c.options.find((o) => o.name === '이 작업이 끝날 때까지 허용')!.optionId));
      },
    },
  );
  await t.post('나눠 줘');
  const j = t.job();
  await t.room.jobs.start(j.id);
  await until(() => j.parts[0].state === 'passed' && j.parts[1].state === 'stuck', 'one passes, one is stuck', 90000);
  await t.idle('idle at the stuck part');
  const due = t.kinds('work').filter((x) => x.prompt.includes('마감일을 만들어'));
  check(due.length === 2 && due[1].prompt.includes('확인 명령(') && due[1].prompt.includes('Error: due is bad') && due[1].cwd === due[0].cwd && j.parts[0].tries === 1, 'a failed check goes back to the same agent, with the output, in the same folder', due[1]?.prompt.slice(-500));
  const find = t.kinds('work').filter((x) => x.prompt.includes('검색을 만들어'));
  check(find.length === 3 && find[1].prompt.includes('(요청: @a (A))') && find[1].prompt.includes('toLowerCase') && t.kinds('judge').length === 3 && t.kinds('judge').every((x) => x.id === 'a'), 'the leader decides about a finding, and its words go back', `${find.length} ${t.kinds('judge').length}`);
  check(j.state === 'work' && j.parts[1].tries === 2 && j.parts[1].say === '대소문자를 가리지 않게 해 주세요.' && j.parts[1].by === 'a' && !t.room.isBusy() && j.since === undefined, 'after two send-backs it waits for the user, and nothing runs', JSON.stringify(j.parts[1]));
  check(cards.join() === 'c', 'what is allowed until the task ends holds while the app sends the part back', cards.join());
  const looks = (what: string) => t.kinds('review').filter((x) => x.prompt.includes(`맡은 일:\n${what}`)).map((x) => x.prompt.includes('다시 보는 거야')).join();
  check(looks('마감일') === 'false' && looks('검색') === 'false,true,true', 'a second look is about what was found before; after a failed check it is the first look', `${looks('마감일')} | ${looks('검색')}`);
  check(t.card()!.told === true && t.card()!.text === '「검색 넣기」 작업이 두 번 다시 해도 리뷰를 통과하지 못했어요. 나머지는 끝났어요.', 'the leader says so', t.card()!.text);
  const told = t.card();
  await t.room.jobs.again(j.id, 1);
  await until(() => j.parts[1].state === 'stuck', 'stuck again', 60000);
  await t.idle('idle after once more');
  check(j.parts[1].tries === 3 && t.card() === told && t.kinds('work').filter((x) => x.prompt.includes('검색을 만들어')).length === 4, 'once more is one more try; the card stays where it is');
  check(cards.join() === 'c,c', 'and once it waited for the user, it is asked again', cards.join());
  await t.room.jobs.again(j.id, 1, true);
  await until(() => j.parts[1].state === 'stuck', 'stuck with the leader', 60000);
  await t.idle('idle after the leader');
  const byLeader = t.kinds('work').at(-1)!;
  check(j.parts[1].agentId === 'a' && byLeader.id === 'a' && byLeader.prompt.includes('넘겨받았어') && byLeader.prompt.includes('toLowerCase') && byLeader.cwd === find[0].cwd, 'the leader takes it over, in the same folder', byLeader.prompt.slice(-500));
  t.room.jobs.skip(j.id, 1);
  await until(() => j.state === 'ready', 'ready without it', 60000);
  await t.idle('idle when ready');
  const s = t.room.snapshot();
  check(!t.kinds('whole')[0].prompt.includes('- 검색 넣기') && t.kinds('whole')[0].prompt.includes('사용자가 뺀 작업(넣지 마): 검색 넣기'), 'the leader puts together what is left');
  const out = s.tasks.find((x) => x.title === '검색 넣기')!;
  check(out.status === 'done' && !out.job && existsSync(out.worktree) && !!out.note, 'the one left out is a task of its own now');
  check((await t.room.jobs.merge(j.id)) && read(t.dir, 'due.ts') === 'ok\n' && read(t.dir, 'find.ts') === undefined && existsSync(out.worktree), 'the merge has only the rest');
  await t.room.dispose();
}

// 4. Two agents only, and one only: the leader reviews its helper's work itself; alone nobody does, and it says so.
if (mine()) {
  const two = await open('two', { review: (p, { n }) => (p.includes('마감일') && n === 1 ? '이름을 고쳐 주세요.' : 'LGTM') }, {}, { profiles });
  await two.post('나눠 줘');
  const errs = await refusal(() => 0);
  check(errs === '' && !two.card(), 'a plan for an agent that is not there is refused');
  await two.room.dispose();
  const plan2 = { ...PLAN, tasks: [PLAN.tasks[0], { ...PLAN.tasks[1], agent: 'a' }] };
  const lead = async (p: string, _c: Ctx, room: Room) => (p.includes('나눠 줘') ? (await room.planTasks('a', plan2), '나눴어요.') : '네');
  const t = await open('two2', { lead, review: (_p, { id, n }) => (id === 'a' && n === 1 ? '이름을 고쳐 주세요.' : 'LGTM') }, {}, { profiles });
  await t.post('나눠 줘');
  await t.room.jobs.start(t.job().id);
  await until(() => t.job().state === 'ready', 'ready with two', 60000);
  check(t.job().parts[0].reviewer === 'a' && t.job().parts[1].reviewer === 'b' && t.job().parts[0].tries === 1 && !t.kinds('judge').length, "with two agents the leader's own finding goes straight back", JSON.stringify(t.job().parts.map((p) => [p.reviewer, p.tries])));
  await t.idle('idle with two');
  await t.room.dispose();
  const both = { ...PLAN, tasks: PLAN.tasks.map((x) => ({ ...x, agent: 'a' })) };
  const one = await open('one', { lead: async (p, _c, room) => (p.includes('나눠 줘') ? (await room.planTasks('a', both), '나눴어요.') : '네') }, { taskApproval: false }, { profiles: profiles.slice(0, 1) });
  await one.post('나눠 줘');
  await until(() => one.job().state === 'ready', 'ready alone', 60000);
  check(one.job().parts.every((p) => !p.reviewer && p.say?.includes('리뷰할 다른 AI가 없어서')) && !one.kinds('review').length, 'nobody else there: no review, and the card says so; without the approval step it starts by itself', JSON.stringify(one.job().parts[0]));
  await one.idle('idle alone');
  await one.room.dispose();

  // The whole does not pass: it can be looked at as it is, without the leader's "all is well" from before.
  const w = await open('asis', { review: (p) => (p.includes('합치면서 고친') ? '버튼이 안 눌려요.' : 'LGTM') }, { redoLimit: 0 });
  await w.post('나눠 줘');
  await w.room.jobs.start(w.job().id);
  await until(() => w.job().whole?.state === 'stuck', 'the whole did not pass', 60000);
  w.room.jobs.asIs(w.job().id);
  check(w.job().state === 'ready' && w.card()!.text.startsWith('통과하지 못한 채로') && w.job().whole!.say === '버튼이 안 눌려요.', 'a whole that did not pass is shown as such', w.card()!.text);
  await w.idle('idle as it is');
  await w.room.jobs.merge(w.job().id);
  check(read(w.dir, 'main.ts')?.includes('connected') === true && w.job().state === 'merged', 'and can still be merged when the user wants it');
  await w.idle('idle after merging it');
  await w.room.dispose();
}

// 5. Two parts change the same file after all: the leader resolves it, and goes on. A setup command that changes a file of a part is no obstacle.
if (mine()) {
  let fix = false;
  const t = await open(
    'clash',
    {
      work: {
        '마감일 넣기': (_p, { cwd }) => (put(cwd, 'due.ts', 'due\n'), put(cwd, 'main.ts', 'export const x = "due";\n'), '했어요.'),
        '검색 넣기': (_p, { cwd }) => (put(cwd, 'find.ts', 'find\n'), put(cwd, 'main.ts', 'export const x = "find";\n'), '했어요.'),
      },
      resolve: (_p, { cwd }) => (fix && put(cwd, 'main.ts', 'export const x = "due find";\n'), '풀었어요.'),
      whole: (_p, { cwd }) => (put(cwd, 'app.ts', read(cwd, 'main.ts')!), '다 됐어요.'),
    },
    { hooks: { copy: [], setup: `node -e "require('fs').appendFileSync('main.ts','// setup\\n')"`, check: '', postMerge: '', dev: '' } },
  );
  await t.post('나눠 줘');
  const j = t.job();
  await t.room.jobs.start(j.id);
  await until(() => j.whole?.state === 'stuck', 'the leader did not resolve it', 90000);
  await t.idle('idle after the failed join');
  check(j.whole!.say!.includes('충돌이 남아 있어요') && t.card()!.text.startsWith('합치는 일이 끝나지 못했어요') && (await refusal(() => t.room.jobs.skip(j.id, 'whole'))).includes('뺄 수 없어요') && (await refusal(() => t.room.jobs.asIs(j.id))).includes('볼 결과가 없어요'), 'a conflict left in stops the job there', JSON.stringify(j.whole));
  check(t.kinds('review').some((r) => r.prompt.includes('맡은 파일이 아닌데 고친 파일: main.ts')), 'the reviewer is told of files that were not its part');
  const before = t.room.snapshot().tasks.filter((x) => x.job?.whole);
  fix = true;
  await t.room.jobs.again(j.id, 'whole');
  await until(() => j.state === 'ready', 'ready after resolving', 90000);
  await t.idle('idle after resolving');
  const seen = t.kinds('review').at(-1)!.prompt;
  check(seen.includes('due find') && seen.includes('충돌이 나서 리더가 맞춘 파일: main.ts'), 'how the leader resolved it is reviewed too, not only what came after', seen.slice(-500));
  check(before[0].status === 'discarded' && t.kinds('resolve').length === 2 && t.kinds('resolve')[0].prompt.includes('main.ts'), 'it is put together afresh, and the leader resolves the conflict');
  await t.room.jobs.merge(j.id);
  check(read(t.dir, 'main.ts') === 'export const x = "due find";\n' && read(t.dir, 'app.ts')!.includes('due find') && read(t.dir, 'due.ts') === 'due\n' && read(t.dir, 'find.ts') === 'find\n', "both parts' changes are in, and what setup did is not", JSON.stringify([read(t.dir, 'main.ts'), read(t.dir, 'app.ts')]));
  await t.room.dispose();
}

// 6. The project moves on before the merge: what the merge would make is checked first; conflicts go to the leader.
if (mine()) {
  const t = await open('moved', {
    resolve: (_p, { cwd }) => (put(cwd, 'main.ts', 'export const x = 2; // connected\n'), '맞췄어요.'),
  });
  await t.post('나눠 줘');
  const j = t.job();
  await t.room.jobs.start(j.id);
  await until(() => j.state === 'ready', 'ready', 60000);
  await t.idle('idle');
  put(t.dir, 'main.ts', 'export const x = 9; // not committed\n');
  check((await refusal(() => t.room.jobs.merge(j.id))).includes('겹쳐요: main.ts') && j.state === 'ready', "the user's own uncommitted edits of the same file stop the merge");
  put(t.dir, 'main.ts', 'export const x = 2;\n');
  put(t.dir, 'other.ts', 'other\n');
  git(t.dir, 'add', '.');
  git(t.dir, 'commit', '-qm', 'the user goes on');
  check((await t.room.jobs.merge(j.id)) === false, 'a conflict with the project is not merged');
  await until(() => j.state === 'ready', 'ready again', 60000);
  await t.idle('idle again');
  const last = t.kinds('review').at(-1)!;
  check(t.kinds('resolve').length === 1 && last.prompt.includes('due.ts') && !last.prompt.includes('other.ts'), 'the leader resolves it, and all of the result is reviewed, not what the project had', last.prompt.slice(-700));
  check((await t.room.jobs.merge(j.id)) === true && read(t.dir, 'main.ts') === 'export const x = 2; // connected\n' && read(t.dir, 'other.ts') === 'other\n' && !!read(t.dir, 'due.ts'), 'then it goes in');
  await t.room.dispose();
}

// 7. Stopping, going on, a restart in between, asking for a change, throwing away.
if (mine()) {
  let hold = gate();
  const t = await open('stop', {
    work: {
      '마감일 넣기': async (_p, { cwd, n, stop }) => {
        put(cwd, 'due.ts', `half ${n}\n`);
        if (n === 1) await stop;
        return '했어요.';
      },
    },
    review: async (p, { stop, n }) => {
      if (p.includes('맡은 일:\n검색') && n === 1) {
        hold.open();
        await stop;
        return '중단';
      }
      return 'LGTM';
    },
  });
  await t.post('나눠 줘');
  let j = t.job();
  await t.room.jobs.start(j.id);
  await hold.wait;
  check(t.room.isBusy() && j.parts[1].state === 'review', 'a review counts as busy');
  await t.room.jobs.stop(j.id);
  check(j.state === 'stopped' && !t.room.isBusy() && t.all.filter((d) => d.cwd !== t.dir).every((d) => d.disposed) && !t.systemMsgs().length, 'stopping ends its agents and reviews', JSON.stringify([j.state, t.room.isBusy(), t.systemMsgs()]));
  await t.room.jobs.resume(j.id);
  await until(() => j.state === 'ready', 'ready after going on', 60000);
  await t.idle('idle after going on');
  const due = t.kinds('work').filter((x) => x.prompt.includes('마감일을 만들어'));
  check(due.length === 2 && due[0].cwd === due[1].cwd && due[1].prompt.includes('이어서') && t.kinds('work').length === 3, 'it goes on where it was: the one half done in its folder, the finished one straight to its review', `${due.length} ${t.kinds('work').length}`);
  await t.room.jobs.change(j.id, '버튼을 오른쪽으로 옮겨 줘');
  await until(() => j.state === 'ready', 'ready after the change', 60000);
  await t.idle('idle after the change');
  const w = t.kinds('whole').at(-1)!;
  check(t.kinds('whole').length === 2 && w.prompt.includes('(요청: @user (사용자))\n버튼을 오른쪽으로') && w.cwd === t.kinds('whole')[0].cwd, 'what the user asks for goes to the leader, on the same result', w.prompt.slice(-600));
  await t.room.jobs.drop(j.id);
  check(j.state === 'dropped' && t.room.snapshot().tasks.every((x) => x.status === 'discarded' && !existsSync(x.worktree)) && !git(t.dir, 'branch', '--list', 'ai-de/*').trim() && read(t.dir, 'due.ts') === undefined, 'thrown away, nothing is left of it');
  await t.room.dispose();

  hold = gate();
  const never: Say = async (_p, { cwd, stop, n }) => (put(cwd, 'due.ts', 'half\n'), n === 1 && (hold.open(), await stop), '했어요.');
  const r1 = await open('restart', { work: { '마감일 넣기': never } });
  await r1.post('나눠 줘');
  await r1.room.jobs.start(r1.job().id);
  await hold.wait;
  await until(() => r1.job().parts[1].state === 'passed', 'the other one passes', 30000);
  const kept = JSON.parse(JSON.stringify({ messages: r1.room.snapshot().messages, tasks: r1.room.snapshot().tasks }));
  await r1.room.dispose();
  const r2 = await open('restart', {}, {}, { from: kept });
  j = r2.job();
  check(j.state === 'stopped' && !!j.note?.includes('다시 시작') && !r2.room.isBusy() && j.parts[1].state === 'passed', 'after a restart it has stopped, with what was finished', JSON.stringify([j.state, j.note]));
  await r2.room.jobs.resume(j.id);
  await until(() => j.state === 'ready', 'ready after a restart', 60000);
  await r2.idle('idle after a restart');
  check(r2.kinds('work').length === 1 && r2.kinds('whole').length === 1, 'and goes on from there');
  await r2.room.clear();
  check(!r2.room.snapshot().messages.length && r2.room.snapshot().tasks.length === 3 && r2.room.snapshot().tasks.every((x) => !x.job && x.note), 'a cleared conversation leaves the tasks to the tab', JSON.stringify(r2.room.snapshot().tasks.map((x) => [x.status, !!x.job])));
  await r2.room.dispose();
}

// 8. Errors: an agent that fails, a reviewer that fails, a task stopped in the tab, a check stopped; another conversation's job is left alone.
if (mine()) {
  const t = await open(
    'errors',
    {
      work: {
        '마감일 넣기': (_p, { n, cwd }) => {
          if (n === 1) throw new Error('사용량 한도에 닿았어요\n자세히');
          put(cwd, 'due.ts', 'due\n');
          return '했어요.';
        },
      },
      review: (p, { id }) => {
        if (id !== 'a') throw new Error('로그인이 필요해요');
        return p.includes('맡은 일:\n마감일') ? 'LGTM' : 'LGTM';
      },
    },
    { maxConcurrentTasks: 1 },
  );
  await t.post('나눠 줘');
  const j = t.job();
  await t.room.jobs.start(j.id);
  await until(() => j.parts[0].state === 'stuck' && j.parts[1].state === 'passed', 'one failed, one passed', 60000);
  await t.idle('idle after errors');
  check(j.parts[0].say === '사용량 한도에 닿았어요' && j.parts[0].tries === 0 && t.card()!.text === '「마감일 넣기」 작업이 끝나지 못했어요. 나머지는 끝났어요.', 'a part whose agent failed waits for the user at once', `${j.parts[0].say} / ${t.card()!.text}`);
  check(j.parts[1].reviewer === 'a', 'a reviewer that fails is replaced by the next one');
  await t.room.jobs.again(j.id, 0);
  await until(() => j.state === 'ready', 'ready after once more', 60000);
  await t.idle('idle after once more');
  const other = await open('errors', {}, {}, { from: { messages: [], tasks: JSON.parse(JSON.stringify(t.room.snapshot().tasks)) } });
  check((await refusal(() => other.room.discardTask(t.room.snapshot().tasks[0].id))).includes('맡긴 대화의 카드'), "another conversation can't take a job's task apart");
  await other.room.dispose();
  await t.room.dispose();

  const s = await open('cancel', { work: { '마감일 넣기': async (_p, { stop }) => (await stop, '중단') } });
  await s.post('나눠 줘');
  await s.room.jobs.start(s.job().id);
  await until(() => s.kinds('work').some((x) => x.prompt.includes('마감일을 만들어')), 'the part runs', 30000);
  await s.room.cancelTask(s.job().parts[0].taskId!);
  await until(() => s.job().parts[0].state === 'stuck' && s.job().parts[1].state === 'passed', 'stopped in the tab', 30000);
  check(s.job().parts[0].say === '작업을 중단했어요.', 'a part stopped in the tab waits for the user');
  await s.idle('idle after the cancel');
  await s.room.jobs.drop(s.job().id);
  await s.room.dispose();
}

// 9. Files not committed yet: named on the plan, committed only when the user ticks it, never one that may hold a secret.
if (mine()) {
  const seen: string[] = [];
  const t = await open('dirty', {}, {}, { risky: (f) => f.filter((x) => x === '.env'), onEvent: (e) => e.type === 'message' && e.message.job && seen.push(e.message.job.state) });
  put(t.dir, 'new.ts', 'new\n');
  put(t.dir, '.env', 'KEY=1\n');
  await t.post('나눠 줘');
  const j = t.job();
  check(j.dirty?.total === 2 && j.dirty.names.join() === '.env,new.ts', 'the plan names what is not committed', JSON.stringify(j.dirty));
  const no = await refusal(() => t.room.jobs.start(j.id, undefined, true));
  check(no.includes('.env') && j.state === 'plan' && git(t.dir, 'log', '--oneline').trim().split('\n').length === 1, 'a file that may hold a secret is not committed, and nothing starts', no);
  const only = [{ at: 1, title: '검색만', work: '검색만 만들어', done: '', agentId: 'b' }];
  await refusal(() => t.room.jobs.start(j.id, only, true));
  check(j.parts.length === 2 && j.parts[1].title === '검색 넣기' && j.parts[1].agentId === 'c' && j.parts[1].files.join() === 'find.ts', 'a plan that did not start is as the leader made it: the next start says again what the user changed', JSON.stringify(j.parts.map((p) => [p.title, p.files])));
  check(!seen.includes('work'), 'the card stays the plan meanwhile, with what the user ticked on it', seen.join());
  put(t.dir, '.gitignore', '.env\n');
  await t.room.jobs.start(j.id, undefined, true);
  await until(() => j.state === 'ready', 'ready', 60000);
  await t.idle('idle');
  check(!j.dirty && git(t.dir, 'show', '--name-only', '--format=', 'HEAD').trim().split('\n').sort().join() === '.gitignore,new.ts' && t.kinds('work').every((w) => existsSync(path.join(w.cwd, 'new.ts'))), 'ticked, the files are committed first and the parts have them', git(t.dir, 'show', '--name-only', '--format=', 'HEAD'));
  await t.room.dispose();

  const u = await open('undirty');
  put(u.dir, 'new.ts', 'new\n');
  await u.post('나눠 줘');
  await u.room.jobs.start(u.job().id);
  check(u.job().note === '커밋하지 않은 파일 1개는 작업에 들어가지 않았어요.' && git(u.dir, 'status', '--porcelain').trim() === '?? new.ts', 'not ticked, they stay as they are and the card says so', u.job().note);
  await u.room.jobs.drop(u.job().id);
  await u.post('다시 나눠 줘');
  git(u.dir, 'add', '-A');
  git(u.dir, 'commit', '-qm', 'by hand');
  await u.room.jobs.start(u.job().id);
  check(!u.job().dirty && !u.job().note, 'committed by the user meanwhile, nothing is said to be left out', JSON.stringify([u.job().dirty, u.job().note]));
  await u.room.jobs.drop(u.job().id);
  await u.room.dispose();

  // Without git the leader is not told to split, and its lines start nothing.
  const n = await open('nogit', { lead: async (p, _c, room) => `${await room.planTasks('a', PLAN).catch((e) => e.message)}\n/task @b 나누기` }, {}, { git: false });
  await n.post('나눠 줘');
  check(!n.kinds('main')[0].prompt.includes('plan_tasks') && n.agentMsgs()[0].text.includes('git 커밋이 없어서') && !n.card() && n.systemMsgs().some((m) => m.includes('커밋이 하나는')), 'without git nothing is split', n.systemMsgs().join(' | '));
  await n.room.dispose();
}

// 10. Thrown away while it goes into the project: nothing of it gets there, or the user is told that it is too late. It never comes back to life.
if (mine()) {
  const slow = { hooks: { copy: [], setup: '', check: `node -e "setTimeout(()=>{},process.cwd().includes('slow')||require('fs').existsSync('other.ts')?20000:0)"`, postMerge: '', dev: '' } };
  // When the user clicks: at once, at a step of the merge, or when git has already changed the project.
  const cases: [string, Partial<RoomSettings>, string, (t: Awaited<ReturnType<typeof open>>) => boolean][] = [
    ['at once', {}, '', () => true],
    ['git takes in a commit that does not fit', {}, 'main.ts', (t) => t.room.snapshot().tasks.at(-1)!.stage === 'sync'],
    ['the check runs', slow, 'other.ts', (t) => t.room.snapshot().tasks.at(-1)!.stage === 'check'],
    ['it is in', {}, '', (t) => existsSync(path.join(t.dir, 'due.ts'))],
  ];
  for (const [i, [what, settings, file, now]] of cases.entries()) {
    const t = await open(`drop${i}`, { resolve: (_p, { cwd }) => (put(cwd, 'main.ts', 'export const x = 3;\n'), '맞췄어요.') }, settings);
    await t.post('나눠 줘');
    const j = t.job();
    await t.room.jobs.start(j.id);
    await until(() => j.state === 'ready', 'ready', 60000);
    await t.idle('idle');
    if (file) {
      put(t.dir, file, 'export const x = 2; // the user\n');
      git(t.dir, 'add', '.');
      git(t.dir, 'commit', '-qm', 'the user goes on');
    }
    const head = git(t.dir, 'rev-parse', 'HEAD');
    const merge = refusal(() => t.room.jobs.merge(j.id));
    await until(() => now(t), what, 60000);
    const at = Date.now();
    const drop = await refusal(() => t.room.jobs.drop(j.id));
    const took = Date.now() - at;
    const merged = await merge;
    await t.idle('idle after it');
    const tasks = t.room.snapshot().tasks;
    const same = git(t.dir, 'rev-parse', 'HEAD') === head;
    const said = `drop: ${drop || 'ok'} (${took} ms) | merge: ${merged || 'ok'} | ${j.state} | ${same ? 'not in' : 'in'} the project | ${tasks.map((x) => x.status).join()}`;
    if (i < 3) check(!drop && !!merged && same && j.state === 'dropped' && took < 15000 && tasks.every((x) => x.status === 'discarded') && !t.kinds('resolve').length, `thrown away when ${what}: nothing gets into the project`, said);
    else check(drop.includes('이미') && !merged && !same && j.state === 'merged' && tasks.every((x) => x.status === 'merged'), 'too late, the user is told so', said);
    await t.room.dispose();
  }
}

// 11. What goes in has passed the check command as it is now, at the commit that goes in; what has is not checked twice.
if (mine()) {
  const mode = path.join(base, 'mode.txt');
  const ran = path.join(base, 'ran.txt');
  const script = path.join(base, 'check.cjs');
  const set = (m: string) => writeFileSync(mode, m);
  const runs = () => readFileSync(ran, 'utf8').length;
  mkdirSync(base, { recursive: true });
  writeFileSync(ran, '');
  set('ok');
  writeFileSync(script, `const f = require('fs');\nconst m = f.readFileSync(${JSON.stringify(mode)}, 'utf8');\nf.appendFileSync(${JSON.stringify(ran)}, 'x');\nif (m === 'slow') setTimeout(() => {}, 20000);\nif (m === 'bad') { console.log('Error: it is bad'); process.exit(1); }\n`);
  const hooks = (more = '') => ({ copy: [], setup: '', check: `node "${script}"${more}`, postMerge: '', dev: '' });
  const t = await open('checked', {}, { redoLimit: 0, hooks: hooks() });
  await t.post('나눠 줘');
  const j = t.job();
  const ready = async (what: string) => (await until(() => j.state === 'ready', what, 60000), await t.idle(what));
  await t.room.jobs.start(j.id);
  await ready('ready');
  const whole = t.room.snapshot().tasks.at(-1)!;
  put(t.dir, 'other.ts', 'other\n');
  git(t.dir, 'add', '.');
  git(t.dir, 'commit', '-qm', 'the user goes on');
  const head = git(t.dir, 'rev-parse', 'HEAD');
  set('slow');
  const stopped = refusal(() => t.room.jobs.merge(j.id));
  await until(() => whole.stage === 'check', 'the check runs', 30000);
  await sleep(300);
  await t.room.cancelTask(whole.id);
  check((await stopped).includes('확인을 멈춰서') && j.state === 'ready', 'the check stopped in the tab stops the merge', await stopped);
  set('bad');
  check((await t.room.jobs.merge(j.id)) === false && stuckWith(j, 'Error: it is bad') && git(t.dir, 'rev-parse', 'HEAD') === head, 'the next click checks it again: a stopped check is not a passed one', JSON.stringify([j.state, j.whole]));
  check(!!j.whole!.last?.includes('확인 명령(') && !j.whole!.last.includes('받아들였더니'), 'the leader is not told of a commit that it already had', j.whole!.last);
  set('ok');
  await t.room.jobs.again(j.id, 'whole');
  await ready('ready again');
  t.room.updateSettings({ hooks: hooks(' --other') });
  set('bad');
  check((await t.room.jobs.merge(j.id)) === false && stuckWith(j, 'Error: it is bad') && git(t.dir, 'rev-parse', 'HEAD') === head, 'a check command changed since then is run before the merge', JSON.stringify([j.state, j.whole]));
  set('ok');
  await t.room.jobs.again(j.id, 'whole');
  await ready('ready once more');
  const n = runs();
  check((await t.room.jobs.merge(j.id)) === true && runs() === n && !!read(t.dir, 'due.ts'), 'what has passed goes in without another run', `${n} ${runs()}`);
  await t.idle('idle after the merge');
  await t.room.dispose();
}

// 12. The leader fails while it puts the parts together: it goes on where it was. A folder whose setup did not finish is made anew.
if (mine()) {
  const mode = path.join(base, 'setup.txt');
  writeFileSync((mkdirSync(base, { recursive: true }), mode), 'bad');
  const setup = `node -e "process.exit(require('fs').readFileSync(process.argv[1],'utf8')==='bad'?1:0)" "${mode}"`;
  const t = await open(
    'goon',
    {
      work: { '마감일 넣기': (_p, { cwd }) => (put(cwd, 'main.ts', 'export const x = "due";\n'), '했어요.'), '검색 넣기': (_p, { cwd }) => (put(cwd, 'main.ts', 'export const x = "find";\n'), '했어요.') },
      resolve: (_p, { cwd }) => (put(cwd, 'main.ts', 'export const x = "due find";\n'), '풀었어요.'),
      whole: (_p, { cwd, n }) => {
        if (n > 1) return '다 됐어요.';
        put(cwd, 'half.ts', 'half\n');
        throw new Error('사용량 한도에 닿았어요');
      },
    },
    { hooks: { copy: [], setup, check: '', postMerge: '', dev: '' } },
  );
  await t.post('나눠 줘');
  const j = t.job();
  await t.room.jobs.start(j.id);
  await until(() => j.parts.every((p) => p.state === 'stuck'), 'setup fails', 60000);
  await t.idle('idle after setup failed');
  const first = t.room.snapshot().tasks.map((x) => x.worktree);
  check(!t.kinds('work').length && j.parts[0].say!.includes('준비 명령이 실패'), 'a setup that fails stops the parts', j.parts[0].say);
  writeFileSync(mode, 'ok');
  await t.room.jobs.again(j.id, 0);
  await t.room.jobs.again(j.id, 1);
  await until(() => j.whole?.state === 'stuck', 'the leader fails', 90000);
  await t.idle('idle after the leader failed');
  check(t.kinds('work').length === 2 && t.kinds('work').every((w) => !first.includes(w.cwd)), 'once more, the setup runs again, in a new folder');
  await t.room.jobs.again(j.id, 'whole');
  await until(() => j.state === 'ready', 'ready after going on', 60000);
  await t.idle('idle after going on');
  const [a, b] = t.kinds('whole');
  check(a.cwd === b.cwd && b.prompt.includes('이어서') && t.kinds('resolve').length === 1 && existsSync(path.join(b.cwd, 'half.ts')), 'the leader goes on in the folder with what it had done', JSON.stringify([a.cwd, b.cwd, t.kinds('resolve').length]));
  check((await t.room.taskDiff(j.whole!.taskId!)).includes('half.ts') && t.kinds('review').at(-1)!.prompt.includes('due find'), 'its work is in the result, and all of it is reviewed');
  await t.room.jobs.drop(j.id);
  await t.room.dispose();
}

// 15. What an ended job left: tasks of a merge the app did not live to clear away, or could not. No task stays without a button.
if (mine()) {
  const t = await open('left');
  await t.post('나눠 줘');
  await t.room.jobs.start(t.job().id);
  await until(() => t.job().state === 'ready', 'ready', 60000);
  await t.idle('idle');
  // The app ends between the merge and the clearing of the parts' folders.
  (t.room.jobs as any).h.settle = () => new Promise(() => undefined);
  void t.room.jobs.merge(t.job().id).catch(() => undefined);
  await until(() => t.job().state === 'merged', 'merged', 30000);
  const kept = JSON.parse(JSON.stringify({ messages: t.room.snapshot().messages, tasks: t.room.snapshot().tasks }));
  const [due, find] = kept.tasks.filter((x: any) => !x.job.whole);
  put(find.worktree, 'more.ts', 'added by hand\n');
  const u = await open('left', {}, {}, { from: kept });
  const now = (id: string) => u.room.snapshot().tasks.find((x) => x.id === id)!;
  await until(() => now(due.id).status === 'merged' && !now(find.id).job && !u.room.isBusy(), 'cleared away', 20000).catch(() => undefined);
  check(now(due.id).status === 'merged' && !existsSync(due.worktree), 'after a restart, the folder of a part that is in the project goes', now(due.id).status);
  check(now(find.id).status === 'done' && !now(find.id).job && !!now(find.id).note?.includes('합치지 않은 수정') && existsSync(path.join(find.worktree, 'more.ts')), 'one with something of its own stays, as a task the tab can discard', JSON.stringify([now(find.id).status, now(find.id).note]));
  check((await refusal(() => u.room.discardTask(find.id))) === '', 'and it can be discarded there');
  await u.room.dispose();

  const v = await open('unsettled');
  await v.post('나눠 줘');
  await v.room.jobs.start(v.job().id);
  await until(() => v.job().state === 'ready', 'ready', 60000);
  await v.idle('idle');
  (v.room.jobs as any).h.settle = () => Promise.reject(new Error('held by another program'));
  await v.room.jobs.merge(v.job().id);
  await v.idle('idle after the merge');
  const held = v.room.snapshot().tasks.filter((x) => x.status !== 'merged');
  check(held.length === 2 && held.every((x) => !x.job && x.note?.includes('남은 작업')), 'a folder that could not be cleared away is a task of its own at once', JSON.stringify(held.map((x) => [!!x.job, x.note])));
  // As a version before this one left it.
  held[0].job = { id: v.job().id, title: v.job().title };
  await v.room.clear();
  check(v.room.snapshot().tasks.every((x) => x.status === 'merged' || !x.job), 'cleared with its card, a merged job leaves no task that only the card could end', JSON.stringify(v.room.snapshot().tasks.map((x) => [x.status, !!x.job])));
  await v.room.dispose();

  const w = await open('cleared');
  await w.post('나눠 줘');
  await w.room.jobs.start(w.job().id);
  await until(() => w.job().state === 'ready', 'ready', 60000);
  await w.idle('idle');
  const { h } = w.room.jobs as any;
  const settle = h.settle;
  let first: Promise<void> | undefined;
  h.settle = async (x: any) => (await (first ??= w.room.clear()), settle(x));
  const went = await w.room.jobs.merge(w.job().id).then(String, (e) => e.message);
  await w.idle('idle after the merge');
  check(went === 'true' && !!read(w.dir, 'due.ts') && w.room.snapshot().tasks.every((x) => x.status === 'merged' || !x.job), 'a conversation cleared while the folders go does not make the merge a failure', `${went} ${JSON.stringify(w.room.snapshot().tasks.map((x) => [x.status, !!x.job]))}`);
  await w.room.dispose();
}

// 16. Stopped and taken up again while a part is still being started: each part gets one task. Nobody to do it alone.
if (mine()) {
  const t = await open('quick');
  await t.post('나눠 줘');
  const j = t.job();
  const host = (t.room.jobs as any).h;
  const start = host.start;
  const hold = gate();
  let calls = 0;
  host.start = async (...a: unknown[]) => (calls++, await hold.wait, start(...a));
  const started = t.room.jobs.start(j.id).catch(() => undefined);
  await until(() => calls === 1, 'the first part is being started');
  const stopped = t.room.jobs.stop(j.id);
  const resumed = t.room.jobs.resume(j.id);
  await sleep(50);
  check((await refusal(() => t.room.jobs.resume(j.id))).includes('멈춘 일이 아니에요'), 'a second click on going on does nothing more');
  hold.open();
  await Promise.all([started, stopped, resumed]);
  await until(() => j.state === 'ready', 'ready', 60000);
  await t.idle('idle');
  check(t.room.snapshot().tasks.length === 3 && t.kinds('work').length === 2, 'taken up again at once, no part is done twice', `${t.room.snapshot().tasks.length} tasks, ${t.kinds('work').length} runs`);
  await t.room.jobs.drop(j.id);

  await t.post('다시 나눠 줘');
  const plan = t.job();
  await t.room.setMembers([]);
  const none = await refusal(() => t.room.jobs.alone(plan.id));
  check(none.includes('참가하는 AI가 없어요') && plan.state === 'plan', 'with nobody taking part there is nobody to do it alone: the plan stays', `${plan.state} ${none}`);
  await t.room.setMembers(['a', 'b', 'c']);
  await t.room.jobs.alone(plan.id);
  await t.idle('idle after alone');
  check((plan.state as string) === 'alone' && t.kinds('main').at(-1)!.prompt.includes('너 혼자 하기로'), 'with the leader back, it does');
  await t.room.dispose();
}

// 17. A check the user stopped has not failed: the card says so, and once more runs the check, not the agent.
if (mine()) {
  const slow = path.join(base, 'slow.txt');
  writeFileSync((mkdirSync(base, { recursive: true }), slow), 'slow');
  const check1 = `node -e "setTimeout(()=>{},require('fs').readFileSync(process.argv[1],'utf8')==='slow'?20000:0)" "${slow}"`;
  const t = await open('stopcheck', { lead: async (p, { n }, room) => (p.includes('나눠 줘') && n === 1 && (await room.planTasks('a', { ...PLAN, tasks: [PLAN.tasks[0]] })), '맡겼어요.') }, { hooks: { copy: [], setup: '', check: check1, postMerge: '', dev: '' } });
  await t.post('나눠 줘');
  const j = t.job();
  await t.room.jobs.start(j.id);
  await until(() => j.parts[0].state === 'check' && t.room.snapshot().tasks[0].stage === 'check', 'the check runs', 30000);
  await (t.room as any).stopTaskHook(j.parts[0].taskId!);
  await until(() => j.parts[0].state === 'stuck', 'stopped', 20000);
  await t.idle('idle after the stop');
  check(j.parts[0].say === '확인 명령을 중지했어요.' && t.card()!.text === '「마감일 넣기」 작업이 끝나지 못했어요.', 'a check the user stopped is not said to have failed', `${j.parts[0].say} / ${t.card()!.text}`);
  writeFileSync(slow, 'fast');
  await t.room.jobs.again(j.id, 0);
  await until(() => j.state === 'ready', 'ready', 60000);
  await t.idle('idle after once more');
  check(t.kinds('work').length === 1 && j.parts[0].tries === 0, 'once more, the check runs again without another turn of the agent', `${t.kinds('work').length} runs, tries ${j.parts[0].tries}`);
  await t.room.jobs.drop(j.id);
  await t.room.dispose();
}

// 18. 「먼저 커밋하기」 in a project that is a folder of a bigger repository, with a folder that leads out of it, and with a commit a hook refuses.
if (mine()) {
  const top = path.join(base, 'inside');
  const dir = path.join(top, 'packages', 'app');
  mkdirSync(path.join(dir, 'src'), { recursive: true });
  put(top, '.env', 'KEY=1\n');
  put(dir, 'main.ts', '1\n');
  git(top, 'init', '-q', '-b', 'main');
  put(top, '.gitignore', 'x\n');
  git(top, 'add', '.gitignore', 'packages/app/main.ts');
  git(top, 'commit', '-qm', 'base');
  put(dir, 'src/key.pem', 'raw\n');
  put(dir, 'src/한글.ts', '1\n');
  const { leadsOut, risky } = await import('../src/server/envcheck');
  const { Room } = await import('../src/core/room');
  const room = new Room({ projectDir: dir, profiles: three, settings: { mode: 'parallel', leaderId: 'a' }, worktreeRoot: path.join(base, 'inside-wt'), createDriver: () => { throw new Error('none here'); }, onEvent: () => undefined, risky: (f) => f.filter((x) => risky(dir, x)), leadsOut: (f) => leadsOut(dir, f) });
  await room.init();
  const host = (room.jobs as any).h;
  const own = (await host.uncommitted()).sort().join();
  check(own === 'src/key.pem,src/한글.ts', "a plan names the project folder's files, from that folder", own);
  const key = await refusal(() => host.commitProject());
  check(key.includes('src/key.pem') && !key.includes('.env'), "only the project's own files are asked about, and a key by what it holds", key);
  put(dir, 'src/key.pem', '-----BEGIN CERTIFICATE-----\n');
  symlinkSync(path.join(base, 'elsewhere'), path.join(dir, 'src', 'link'), (mkdirSync(path.join(base, 'elsewhere')), 'junction'));
  put(path.join(base, 'elsewhere'), 'far.ts', 'far\n');
  const nested = path.join(dir, 'lib');
  mkdirSync(nested);
  git(nested, 'init', '-q');
  put(nested, 'a.ts', '1\n');
  const out = await refusal(() => host.commitProject());
  check(out.includes('src/link/') && out.includes('lib/ (안쪽 git 저장소)'), 'a folder that leads out of the project, or a repository inside, is not committed by itself', out);
  put(top, '.gitignore', 'x\n/packages/app/lib/\n/packages/app/src/link/\n');
  // A hook that says no: what was staged stays staged, and nothing else is.
  put(dir, 'main.ts', '2\n');
  git(top, 'add', 'packages/app/main.ts');
  put(dir, 'main.ts', '3\n');
  put(path.join(top, '.git', 'hooks'), 'pre-commit', '#!/bin/sh\nexit 1\n');
  const before = git(top, 'status', '--porcelain', '-uall');
  const staged = git(top, 'diff', '--cached');
  const hook = await refusal(() => host.commitProject());
  check(hook.includes('커밋하지 못했어요') && git(top, 'status', '--porcelain', '-uall') === before && git(top, 'diff', '--cached') === staged && staged.includes('+2'), 'a commit that a hook refuses leaves what is staged as it was', `${hook.slice(0, 80)} | ${git(top, 'status', '--porcelain', '-uall')}`);
  const tab = await refusal(() => commitFiles(dir, 'x', ['src/한글.ts', 'main.ts']));
  check(tab.includes('커밋하지 못했어요') && git(top, 'status', '--porcelain', '-uall') === before && git(top, 'diff', '--cached') === staged, "so does one of the user's choice", git(top, 'status', '--porcelain', '-uall'));
  put(path.join(top, '.git', 'hooks'), 'pre-commit', '#!/bin/sh\nexit 0\n');
  await host.commitProject();
  check(git(top, 'show', '--name-only', '--format=', 'HEAD').trim().split('\n').length === 3 && git(top, 'status', '--porcelain', '-uall').trim().split('\n').sort().join() === '?? .env,M .gitignore', "then the project's files are in, and the rest of the repository is as it was", git(top, 'status', '--porcelain', '-uall'));
  // A key saved while the commit waits for a merge: looked at again when its turn has come.
  put(dir, 'main.ts', '3 and more\n');
  const line = gate();
  const first = (room as any).inMergeOrder('다른 병합', () => line.wait);
  const waits = refusal(() => host.commitProject());
  await sleep(1000);
  put(dir, 'late.pem', 'raw\n');
  line.open();
  await first;
  const late = await waits;
  check(late.includes('late.pem') && !git(top, 'diff', '--cached', '--name-only').trim() && git(top, 'status', '--porcelain', '-uall').includes('main.ts'), 'one that comes up while the commit waits its turn is not committed either', `${late} | ${git(top, 'status', '--porcelain', '-uall')}`);
  rmSync(path.join(dir, 'late.pem'));
  // Something staged in a terminal while the app's commit was under way is not taken back with the app's own.
  put(dir, 'main.ts', '4\n');
  put(dir, 'other.ts', '1\n');
  const failing = (meanwhile: () => void) => refusal(() => G.orStagedAsBefore(dir, async (done) => (git(dir, 'add', 'main.ts'), await done(), meanwhile(), Promise.reject(new Error('no')))));
  await failing(() => undefined);
  const alone = git(top, 'status', '--porcelain', '-uall').trim();
  await failing(() => git(dir, 'add', 'other.ts'));
  const both = git(top, 'diff', '--cached', '--name-only').trim();
  check(alone.includes(' M packages/app/main.ts') && both === 'packages/app/main.ts\npackages/app/other.ts' && !existsSync(path.join(top, '.git', 'index.lock')), 'what a failed commit staged goes, and stays when something else was staged after it', `${alone} | ${both}`);
  git(top, 'reset', '-q');
  // The folder's name got other capitals than git knows it by.
  renameSync(dir, `${dir}-x`);
  renameSync(`${dir}-x`, path.join(top, 'packages', 'App'));
  const named = (await host.uncommitted()).sort().join();
  await host.commitProject();
  check(named === 'main.ts,other.ts' && git(top, 'show', '--name-only', '--format=', 'HEAD').trim().split('\n').length === 2 && !/main|other/.test(git(top, 'status', '--porcelain', '-uall')), 'a folder whose name got other capitals still has its files named and committed', `${named} | ${git(top, 'status', '--porcelain', '-uall').trim()}`);
  // The changes tab: the list, the diff, what an agent gets for the message, and the commit.
  put(dir, 'main.ts', '5\n');
  put(dir, 'more [1].ts', '1\n');
  const other = git(top, 'ls-files').split('\n').find((f) => f.endsWith('/other.ts'))!;
  git(top, 'mv', other, other.replace('other.ts', 'moved.ts'));
  put(top, 'outside.txt', '1\n');
  const st = await gitStatus(dir);
  const seen = st.files.map((f) => `${f.xy.trim()} ${f.from ? `${f.from}>` : ''}${f.path}`).sort().join();
  const shown = (await G.workingDiff(dir)).diff;
  const told = await commitContext(dir, st.files.map((f) => f.path));
  check(seen === '?? more [1].ts,M main.ts,R other.ts>moved.ts', 'the changes tab lists them, with paths from the folder', seen);
  check([shown, told].every((d) => d.includes('diff --git a/main.ts b/main.ts') && d.includes('+5') && !d.includes('outside')), 'and has their diff', `${shown.slice(0, 200)} | ${told.slice(0, 200)}`);
  const did = await commitFiles(dir, 'from the tab', st.files.map((f) => f.path)).then((c) => c.commit, (e) => String(e.message));
  const rest = git(top, 'status', '--porcelain', '-uall').trim();
  check(git(top, 'log', '-1', '--format=%h %s').trim() === `${did} from the tab` && /outside\.txt/.test(rest) && !/main|other|moved|more/.test(rest), 'and commits them, the rename with both its sides', `${did} | ${rest}`);
  await room.dispose();
}

// 19. A merged job's folders go by themselves: one in which the user left a file .gitignore covers stays, and says why.
if (mine()) {
  const log = (cwd: string, name: string) => appendFileSync(path.join(cwd, name), 'x\n');
  const t = await open('leftfile', {
    work: { '검색 넣기': async (_p, { cwd }) => (put(cwd, 'find.ts', 'ok\n'), log(cwd, 'agent.log'), '했어요.') },
    review: async (_p, { cwd }) => (log(cwd, 'agent.log'), log(cwd, 'review.log'), 'LGTM'),
  }, { hooks: { copy: [], setup: '', check: `node -e "require('fs').appendFileSync('check.log','c')"`, postMerge: '', dev: '' } });
  put(t.dir, '.gitignore', '*.log\n.env*\n');
  git(t.dir, 'add', '.gitignore');
  git(t.dir, 'commit', '-qm', 'ignore');
  await t.post('나눠 줘');
  const j = t.job();
  await t.room.jobs.start(j.id);
  await until(() => j.state === 'ready', 'ready', 60000);
  await t.idle('idle');
  const folder = (p: { taskId?: string }) => t.room.snapshot().tasks.find((x) => x.id === p.taskId)!;
  const [due, find] = j.parts.map(folder);
  put(due.worktree, '.env.local', 'MINE=1\n');
  const merged = await t.room.jobs.merge(j.id);
  const kept = t.room.snapshot().tasks.find((x) => x.id === due.id)!;
  check(merged && existsSync(path.join(due.worktree, '.env.local')) && kept.status === 'done' && !kept.job && !!kept.note?.includes('.env.local') && !existsSync(find.worktree), "the folder with the user's own ignored file is kept with a word, the others go", `${merged} ${kept.status} ${kept.note} ${existsSync(find.worktree)}`);
  await t.room.dispose();
}

// 20. A conflict with the project that the leader leaves unresolved: asked once more, or after a stop, it gets that conflict again.
if (mine()) {
  const hold = gate();
  const t = await open('unfit', {
    resolve: async (_p, { cwd, n, stop }) => {
      if (n === 1) return '못 풀었어요.';
      if (n === 2) return hold.open(), await stop, '중단';
      put(cwd, 'main.ts', 'export const x = 2; // connected\n');
      return '맞췄어요.';
    },
  });
  await t.post('나눠 줘');
  const j = t.job();
  await t.room.jobs.start(j.id);
  await until(() => j.state === 'ready', 'ready', 60000);
  await t.idle('idle');
  put(t.dir, 'main.ts', 'export const x = 2;\n');
  git(t.dir, 'commit', '-qam', 'the user goes on');
  const first = await t.room.jobs.merge(j.id);
  await until(() => j.whole!.state === 'stuck', 'the conflict is not resolved', 60000);
  await t.idle('idle after that');
  const whole = t.room.snapshot().tasks.find((x) => x.id === j.whole!.taskId)!;
  check(!first && j.whole!.say!.includes('충돌 표시가 남아 있는') && read(whole.worktree, 'main.ts') === 'export const x = 1; // connected\n', 'an unresolved conflict waits for the user, with the folder as it was', JSON.stringify([first, j.whole!.say, read(whole.worktree, 'main.ts')]));
  const wholes = t.kinds('whole').length;
  await t.room.jobs.again(j.id, 'whole');
  const asked = await Promise.race([hold.wait.then(() => 'resolve'), until(() => j.state === 'ready', 'or ready', 60000).then(() => 'ready', () => 'neither')]);
  check(asked === 'resolve' && t.kinds('resolve')[1]?.prompt.includes('main.ts'), 'once more means the conflict once more, not "all done"', `${asked} ${t.kinds('resolve').length}`);
  if (asked === 'resolve') {
    await t.room.jobs.stop(j.id);
    await t.room.jobs.resume(j.id);
    await until(() => j.state === 'ready', 'ready again', 60000);
    await t.idle('idle again');
    check(t.kinds('resolve').length === 3 && t.kinds('whole').length === wholes && !j.whole!.unfit, 'so does going on after a stop', `${t.kinds('resolve').length} ${t.kinds('whole').length}`);
    check((await t.room.jobs.merge(j.id)) === true && read(t.dir, 'main.ts') === 'export const x = 2; // connected\n', 'then it goes in');
  }
  await t.room.dispose();
}

// 21. Stopped just as a review begins, when the reviewer has not been started yet.
if (mine()) {
  // Ends only when it is told to.
  const t = await open('early', { review: async (_p, { stop }) => (await stop, '중단') });
  await t.post('나눠 줘');
  const j = t.job();
  const asides = (t.room as any).asides as Map<string, unknown>;
  const set = asides.set.bind(asides);
  let stopping: Promise<string> | undefined;
  asides.set = (k, v) => {
    set(k, v);
    stopping ??= t.room.jobs.stop(j.id).then(() => 'stopped');
    return asides;
  };
  await t.room.jobs.start(j.id);
  await until(() => !!stopping, 'a review begins', 60000);
  const how = await Promise.race([stopping, sleep(15000).then(() => 'still going')]);
  check(how === 'stopped' && j.state === 'stopped' && !t.kinds('review').length, 'a job stopped as a review begins starts none', `${how} ${j.state} ${t.kinds('review').length}`);
  await t.room.dispose();
}

// The leader's own work, reviewed: it decides about each finding as it mends them, and what it lets be is on the card. A second
// look gets only what is new. Where it may not go back again, the leader is asked first whether that is the end of it.
if (mine()) {
  const t = await open(
    'enough',
    {
      review: (p, { n, cwd }) => {
        if (!p.includes('합치면서 고친')) return 'LGTM';
        if (n === 3) put(cwd, 'main.ts', 'tried\n'), put(cwd, 'try.mjs', '1\n');
        return n === 1 ? '버튼이 안 눌려요.\nmain.ts를 고쳐.' : n === 2 ? '저장이 안 돼요.' : '이상한 파일을 넣으면 멈춰요.\n검사를 더 넣어.';
      },
      judge: () => 'LGTM',
      whole: (_p, { cwd, n }) => (put(cwd, `more${n}.ts`, `${n}\n`), `다 됐어요.${n === 2 ? '\n- **넘어간 지적:** 글자가 조금 작아요.' : n === 3 ? '\n넘어간 지적: 없음' : ''}`),
    },
    { redoLimit: 2 },
  );
  await t.post('나눠 줘');
  await t.room.jobs.start(t.job().id);
  await until(() => t.job().state === 'ready' || t.job().whole?.state === 'stuck', 'the whole has been looked at three times', 60000);
  await t.idle('idle after the reviews');
  const j = t.job();
  const looks = t.kinds('review').filter((x) => x.prompt.includes('합치면서 고친'));
  const judged = t.kinds('judge');
  const whole = t.kinds('whole');
  check(j.state === 'ready' && j.whole!.tries === 2 && looks.length === 3 && whole.length === 3 && !j.whole!.asIs, 'the leader ends the review of its own work', JSON.stringify([j.state, j.whole]));
  check(judged.length === 1 && judged[0].id === 'a' && judged[0].prompt.includes('봐주지 마') && judged[0].prompt.includes('합치면서 하기로 한 일') && judged[0].prompt.includes('이상한 파일'), 'it is asked apart only where it may not go back again', `${judged.length}`);
  check(!whole[0].prompt.includes('넘어간 지적') && whole.slice(1).every((x) => x.prompt.includes('`넘어간 지적: `')) && whole[1].prompt.includes('버튼이 안 눌려요') && whole[2].prompt.includes('저장이 안 돼요'), 'else it decides as it mends', whole[1].prompt.slice(-600));
  check(looks[0].prompt.includes('more1.ts') && !looks[1].prompt.includes('more1.ts') && looks[1].prompt.includes('more2.ts') && looks[2].prompt.includes('more3.ts') && !looks[2].prompt.includes('more2.ts') && looks[1].prompt.includes('지난번 리뷰 뒤에 고친 것만'), 'a second look gets what is new since the first', looks[1].prompt.slice(-500));
  check(looks[1].prompt.includes('다시 적지 마:\n글자가 조금 작아요.') && !looks[0].prompt.includes('다시 적지 마:'), 'and hears what was let be');
  check(j.whole!.left === '글자가 조금 작아요.\n이상한 파일을 넣으면 멈춰요.' && j.parts.every((p) => !p.left) && t.card()!.text === '다 됐어요.', 'the user is told of all that was let be, on the card and not in the words', JSON.stringify([j.whole!.left, t.card()!.text]));
  const told = t.room.snapshot().messages.filter((m) => m.kind === 'system' && m.text.startsWith('⚠'));
  check(told.length === 1 && told[0].text.endsWith('이(가) 리뷰하는 동안 작업 폴더의 파일이 바뀌었어요.') && told[0].detail?.split('\n').sort().join() === 'main.ts,try.mjs', 'a review that changed files in its folder is told of, with their names', JSON.stringify(told.map((m) => [m.text, m.detail])));
  check([...looks, ...judged].every((x) => x.prompt.includes('일부러 이상하게 만든')), 'both know what is not worth another round');
  await t.room.jobs.change(j.id, '글자를 크게 해 줘');
  check(t.job().whole!.left === undefined, 'a change the user asks for starts afresh');
  await until(() => t.job().state === 'ready', 'ready again', 60000);
  await t.idle('idle after the change');
  const next = t.kinds('review').filter((x) => x.prompt.includes('합치면서 고친'))[3];
  check(next.prompt.includes('more1.ts') && next.prompt.includes('more4.ts') && !next.prompt.includes('다시 보는 거야') && !t.kinds('whole')[3].prompt.includes('넘어간 지적'), 'and is looked at as a whole', next.prompt.slice(-400));
  await t.room.dispose();

  // It lets all of it be: nothing has changed, so nobody looks again.
  const all = await open('let-be', { review: (p) => (p.includes('합치면서 고친') ? '이름이 별로예요.' : 'LGTM'), whole: (_p, { cwd, n }) => (n === 1 && put(cwd, 'main.ts', 'export const x = 2;\n'), '다 됐어요.') }, { redoLimit: 2 });
  await all.post('나눠 줘');
  await all.room.jobs.start(all.job().id);
  await until(() => all.job().state === 'ready' || all.job().whole?.state === 'stuck', 'ready with what was let be', 60000);
  await all.idle('idle with what was let be');
  check(all.job().state === 'ready' && all.job().whole!.left === '이름이 별로예요.' && all.kinds('review').filter((x) => x.prompt.includes('합치면서 고친')).length === 1 && !all.kinds('judge').length && all.kinds('whole').length === 2, 'where the leader lets all of it be, that is the end, and the card says what', JSON.stringify(all.job().whole));
  await all.room.dispose();
}

// The parts of a job run at the same time, more of them than other tasks do; one who wants fewer on purpose keeps that.
if (mine()) {
  const three = { ...PLAN, tasks: [...PLAN.tasks, { title: '통계 넣기', agent: 'a', work: 'stats.ts에 통계를 만들어', done: '보인다', files: ['stats.ts'] }] };
  for (const [name, most, want] of [['at-once', 2, 3], ['by-one', 1, 1]] as const) {
    let now = 0;
    let top = 0;
    const work: Say = async (_p, { cwd, id }) => {
      top = Math.max(top, ++now);
      await until(() => top >= want, 'as many as may run', 15000);
      await sleep(300);
      now--;
      put(cwd, `${id}.ts`, '1\n');
      return '했어요.';
    };
    const t = await open(name, { lead: async (p, _c, room) => (p.includes('나눠 줘') ? (await room.planTasks('a', three), '셋으로 나눴어요.') : '네'), work: { '마감일 넣기': work, '검색 넣기': work, '통계 넣기': work } }, { maxConcurrentTasks: most });
    await t.post('나눠 줘');
    await t.room.jobs.start(t.job().id);
    await until(() => t.job().state === 'ready', 'the three are done', 60000);
    await t.idle('idle after the three');
    check(top === want, `${want} of three parts at once where the limit is ${most}`, `${top}`);
    await t.room.dispose();
  }
}

// A script an agent wrote turns all line endings of a file over: the commit has them as they were. Meant to be so, it stays.
if (mine()) {
  const crlf = (s: string) => s.replace(/\n/g, '\r\n');
  const lines = 'one\ntwo\nthree\nfour\n';
  const t = await open('ends', {
    work: {
      '마감일 넣기': (_p, { cwd }) => {
        put(cwd, 'lf.txt', crlf(lines + 'five\n'));
        put(cwd, 'crlf.txt', lines + 'five\n');
        put(cwd, 'only.txt', crlf(lines));
        put(cwd, 'mixed.txt', lines + 'five\r\n');
        put(cwd, 'new.txt', crlf(lines));
        return '했어요.';
      },
      '검색 넣기': (_p, { cwd }) => (put(cwd, '.gitattributes', '* -text\n'), put(cwd, 'rules.txt', crlf(lines + 'five\n')), '했어요.'),
    },
  });
  await G.git(t.dir, ['config', 'core.autocrlf', 'false']);
  for (const f of ['lf.txt', 'only.txt', 'mixed.txt', 'rules.txt']) put(t.dir, f, lines);
  put(t.dir, 'crlf.txt', crlf(lines));
  await G.commitFolder(t.dir, 'texts');
  await t.post('나눠 줘');
  await t.room.jobs.start(t.job().id);
  await until(() => t.job().state === 'ready', 'ready with the texts', 60000);
  await t.idle('idle with the texts');
  const at = async (f: string) => (await G.git(t.dir, ['show', `${t.room.snapshot().tasks.find((x) => x.job?.whole)!.branch}:${f}`])).stdout;
  const got = Object.fromEntries(await Promise.all(['lf.txt', 'crlf.txt', 'only.txt', 'mixed.txt', 'new.txt', 'rules.txt'].map(async (f) => [f, await at(f)] as const)));
  check(got['lf.txt'] === lines + 'five\n' && got['crlf.txt'] === crlf(lines + 'five\n'), 'line endings turned over beside a change are as they were, both ways', JSON.stringify(got));
  check(got['only.txt'] === crlf(lines) && got['new.txt'] === crlf(lines) && got['mixed.txt'] === lines + 'five\r\n' && got['rules.txt'] === crlf(lines + 'five\n'), 'not where nothing else changed, in a new file, in some lines only, or with new rules for them', JSON.stringify(got));
  await t.room.dispose();
}

// 24. Another merge goes in while the job's own waits its turn: the check runs on the two together before it does.
if (mine()) {
  const log = path.join(base, 'behind.txt').replace(/\\/g, '/');
  mkdirSync(base, { recursive: true });
  const check24 = `node -e "const f=require('fs');f.appendFileSync('${log}',f.existsSync('other.ts')?'both ':'alone ');process.exit(f.existsSync('other.ts')&&f.existsSync('due.ts')&&!f.existsSync('fixed.ts')?1:0)"`;
  const t = await open('behind', {}, { hooks: { copy: [], setup: '', check: check24, postMerge: '', dev: '' } } as Partial<RoomSettings>);
  await t.post('마감일과 검색을 나눠 줘');
  await t.room.jobs.start(t.job().id);
  await until(() => t.job().state === 'ready', 'ready', 90000);
  await t.idle('idle');
  const from = readFileSync(log, 'utf8').length;
  const other = (t.room as any).inMergeOrder('다른 병합', async () => {
    await sleep(3000);
    put(t.dir, 'other.ts', 'x\n');
    git(t.dir, 'add', '.');
    git(t.dir, 'commit', '-qm', 'other');
  });
  const went = await t.room.jobs.merge(t.job().id);
  await other;
  check(went === false && readFileSync(log, 'utf8').slice(from).startsWith('both') && !existsSync(path.join(t.dir, 'due.ts')) && t.job().state !== 'merged', 'a merge that waited behind another one is checked with it, and goes back when that fails', `${went} ${readFileSync(log, 'utf8').slice(from)} ${t.job().state}`);
  await t.room.dispose();
}

// A fix made in the whole's folder by hand while the check runs, and then let go of: what goes in has to pass by itself.
if (mine()) {
  const began = path.join(base, 'by-hand.txt').replace(/\\/g, '/');
  mkdirSync(base, { recursive: true });
  const chk = `node -e "require('fs').appendFileSync('${began}',process.cwd()+'|');setTimeout(()=>{if(require('fs').readFileSync('main.ts','utf8').includes('BAD')){console.log('Error: BAD');process.exit(1)}},1500)"`;
  const t = await open('by-hand', { whole: (_p, { cwd }) => (put(cwd, 'main.ts', 'BAD\n'), '다 됐어요.') }, { hooks: { copy: [], setup: '', check: chk, postMerge: '', dev: '' }, redoLimit: 0 });
  t.room.postUser('마감일과 검색을 나눠 줘');
  await until(() => !!t.card() && !t.room.isBusy(), 'the plan');
  const id = t.job().id;
  await t.room.jobs.start(id);
  await until(() => t.job().whole?.state === 'check', 'the check of the whole', 90000);
  const wt = t.room.snapshot().tasks.find((x) => x.id === t.job().whole!.taskId)!.worktree;
  // Not a moment after the card says so: the app looks for changes by hand first, and would check without them.
  await until(() => existsSync(began) && readFileSync(began, 'utf8').includes(path.basename(wt)), 'the command itself', 30000);
  put(wt, 'main.ts', 'fixed by hand\n');
  await until(() => t.job().state === 'ready', 'ready', 90000);
  const asked = await t.room.jobs.merge(id, {}).then(() => undefined, (e) => e);
  const went = await t.room.jobs.merge(id, { dropUncommitted: true });
  check(asked?.code === 'UNCOMMITTED' && !went && t.job().state === 'work' && read(t.dir, 'main.ts') === 'export const x = 1;\n', 'a check that passed thanks to a change by hand does not count once that is let go of', `${asked?.code} ${went} ${t.job().state} ${read(t.dir, 'main.ts')}`);
  await t.room.dispose();
}

// A project without a check command: the plan offers its own tests as one, and the user's yes makes them that.
if (mine()) {
  const from = (names: string[], pkg?: unknown, on: string[] | undefined = undefined) => {
    const o = checkFrom(new Set(names), pkg === undefined ? undefined : typeof pkg === 'string' ? pkg : JSON.stringify(pkg), (p) => !on || on.includes(p));
    return o && [o.setup, o.check].join(' > ');
  };
  const test = (script: unknown, more: object = {}) => ({ scripts: { test: script }, devDependencies: { x: '1' }, ...more });
  const found: [string | undefined, string | undefined][] = [
    [from(['package-lock.json'], test('vitest run')), 'npm ci > npm test'],
    [from([], test('vitest')), 'npm install > npm test'],
    [from([], { scripts: { test: 'node --test' }, dependencies: {} }), ' > npm test'],
    [from(['pnpm-lock.yaml'], test('vitest run')), 'pnpm install --frozen-lockfile > pnpm test'],
    [from(['package-lock.json'], test('jest', { packageManager: 'pnpm@9.1.0' })), 'pnpm install > pnpm test'],
    [from(['yarn.lock'], test('jest')), 'yarn install --frozen-lockfile > yarn test'],
    [from(['yarn.lock', '.yarnrc.yml'], test('jest')), 'yarn install --immutable > yarn test'],
    [from(['yarn.lock'], test('jest', { packageManager: 'yarn@4.5.0' })), 'yarn install --immutable > yarn test'],
    [from(['bun.lock'], test('bun test')), 'bun install --frozen-lockfile > bun run test'],
    [from([], '\ufeff' + JSON.stringify(test('jest --watchAll=false'))), 'npm install > npm test'],
    [from(['Cargo.toml']), ' > cargo test'],
    [from(['go.mod']), ' > go test ./...'],
    // Nothing to run, something that never ends, or a program this PC does not have.
    [from([], test('echo "Error: no test specified" && exit 1')), undefined],
    [from([], { name: 'x' }), undefined],
    [from([], '{ broken'), undefined],
    [from([], 'null'), undefined],
    [from([], test(3)), undefined],
    ...['jest --watch', 'jest --watchAll', 'vitest watch', 'react-scripts test', 'ng test', 'vitest --ui', 'tsx --watch=true a.ts'].map((s): [string | undefined, undefined] => [from([], test(s)), undefined]),
    [from(['pnpm-lock.yaml'], test('jest'), ['npm']), undefined],
    [from(['Cargo.toml'], undefined, []), undefined],
    [from(['README.md']), undefined],
  ];
  check(found.every(([a, b]) => a === b), 'which tests a project has, and what they need first', JSON.stringify(found.filter(([a, b]) => a !== b)));

  const t = await open('offer', { work: { '검색 넣기': (_p, { cwd, n }) => (put(cwd, 'find.ts', n === 1 ? 'BAD\n' : 'ok\n'), '찾을 수 있어요.') } });
  const plan = async (words: string) => {
    await t.post(words);
    return t.job();
  };
  check((await plan('마감일과 검색을 나눠 줘')).offer === undefined, 'a project without tests is offered nothing', JSON.stringify(t.job().offer));
  put(t.dir, 'package.json', JSON.stringify({ scripts: { test: 'node check.cjs' } }));
  put(t.dir, 'check.cjs', "const f = require('fs'); if (f.existsSync('find.ts') && f.readFileSync('find.ts', 'utf8').includes('BAD')) { console.log('Error: BAD'); process.exit(1); }\n");
  check((await plan('다시 나눠 줘')).offer === undefined && t.job().dirty?.total === 2, 'nor one whose tests are in no commit: the task folders would not have them', JSON.stringify(t.job().offer));
  git(t.dir, 'add', '.');
  git(t.dir, 'commit', '-qm', 'tests');
  check(JSON.stringify((await plan('또 나눠 줘')).offer) === '{"setup":"","check":"npm test"}', 'then the plan offers them', JSON.stringify(t.job().offer));
  t.room.updateSettings({ hooks: { copy: ['x.env'], setup: 'cd .', check: '', postMerge: '', dev: 'npm run dev' } });
  await t.room.jobs.start(t.job().id, undefined, false, true);
  const now = t.room.snapshot().settings.hooks!;
  check(JSON.stringify(now) === '{"copy":["x.env"],"setup":"cd .","check":"npm test","postMerge":"","dev":"npm run dev"}' && !t.job().offer, 'the yes makes them the check command, next to what the user had set', JSON.stringify(now));
  await until(() => t.job().state === 'ready', 'ready', 240000);
  await t.idle('idle after the offered check');
  const j = t.job();
  check(j.parts[1].tries === 1 && t.kinds('work').some((x) => x.prompt.includes('확인 명령(npm test)이 실패했어')) && j.whole!.checked?.command === 'npm test', 'and it checks the parts and the whole', JSON.stringify([j.parts[1], j.whole]));
  check((await t.room.offerCheck()) === undefined, 'a project that has one is offered none');
  await t.room.jobs.drop(j.id);
  await t.room.dispose();

  // Without the yes nothing is set. A folder inside a repository has its own tests, and the lock file of the workspace.
  const u = await open('offer-no');
  put(u.dir, 'package.json', JSON.stringify({ workspaces: ['app'] }));
  put(u.dir, 'package-lock.json', '{}');
  mkdirSync(path.join(u.dir, 'app'));
  put(path.join(u.dir, 'app'), 'package.json', JSON.stringify({ scripts: { test: 'node --test' }, dependencies: { x: '1' } }));
  git(u.dir, 'add', '.');
  git(u.dir, 'commit', '-qm', 'workspace');
  check((await offerCheck(u.dir)) === undefined && JSON.stringify(await offerCheck(path.join(u.dir, 'app'))) === '{"setup":"npm ci","check":"npm test"}', 'the tests are those of the folder that is open', JSON.stringify(await offerCheck(path.join(u.dir, 'app'))));
  put(u.dir, 'package.json', JSON.stringify({ scripts: { test: 'node --test' } }));
  git(u.dir, 'commit', '-qam', 'tests');
  await u.post('나눠 줘');
  const offered = u.job().offer?.check;
  await u.room.jobs.start(u.job().id);
  check(offered === 'npm test' && !u.room.snapshot().settings.hooks?.check && !u.job().offer, 'a plan started without the yes sets nothing', JSON.stringify([offered, u.room.snapshot().settings.hooks]));
  await u.room.jobs.drop(u.job().id);
  await u.room.dispose();
}

// What the leader let be, taken up by the user: in a change before the merge, or in a message after it.
if (mine()) {
  const t = await open('taken-up', {
    lead: async (p, { n }, room) => {
      if (!p.includes('나눠 줘') || n > 1) return '네';
      await room.planTasks('a', { ...PLAN, tasks: PLAN.tasks.map((x, i) => (i ? x : { ...x, agent: 'a' })) });
      return '나눴어요.';
    },
    review: (p, { n }) => (p.includes('마감일 넣기') && !p.includes('합치면서 고친') && n === 1 ? '색이 흐려요.' : 'LGTM'),
    work: { '마감일 넣기': (_p, { cwd, n }) => (put(cwd, 'due.ts', `${n}\n`), `됐어요.${n > 1 ? '\n넘어간 지적: 색이 조금 흐려요.\n넘어간 지적: 이름이 길어요.' : ''}`) },
  });
  await t.post('마감일과 검색을 나눠 줘');
  await t.room.jobs.start(t.job().id);
  await until(() => t.job().state === 'ready', 'ready', 240000);
  await t.idle('idle with remarks let be');
  const said = () => stillLetBe(t.job(), t.room.snapshot().messages).join('|');
  check(said() === '색이 조금 흐려요.|이름이 길어요.', 'what was let be in a part can be taken up', JSON.stringify([said(), t.job().parts[0]]));
  await t.room.jobs.change(t.job().id, '그대로 둔 지적도 고쳐 줘.\n- 색이 조금 흐려요.');
  check(t.job().parts[0].left === '이름이 길어요.' && t.kinds('whole').length >= 1, 'asked for before the merge, it is let be no longer', t.job().parts[0].left);
  await until(() => t.job().state === 'ready', 'ready again', 240000);
  await t.idle('idle after the change');
  check(t.kinds('whole').at(-1)!.prompt.includes('- 색이 조금 흐려요.'), 'the leader hears of it', t.kinds('whole').at(-1)!.prompt.slice(-300));
  await t.room.jobs.merge(t.job().id);
  check(said() === '이름이 길어요.', 'what is left can be taken up after the merge too', said());
  await t.post('「할 일 앱 다듬기」에서 그대로 둔 지적을 고쳐 줘.\n- 이름이 길어요.');
  check(said() === '' && t.job().parts[0].left === '이름이 길어요.', 'once asked for in a message it is offered no more, and the card still tells of it', said());
  await t.room.dispose();
}

// One more of the leader's AI that only reviews: it gets no part, and another company's AI looks first at what its own kind made.
if (mine()) {
  const t = await open(
    'twin',
    {
      lead: async (p, { n }, room) => {
        if (!p.includes('나눠 줘') || n > 1) return '네';
        const give = (one: string, two: string) => refusal(() => room.planTasks('a', { ...PLAN, tasks: PLAN.tasks.map((x, i) => ({ ...x, agent: i ? two : one })) }));
        const no = await give('a-3', 'b');
        const yes = await give('a', 'b');
        return `나눴어요. [${no.includes('참가자가 아니야') && no.endsWith('쓸 수 있는 이름: a, a-2, b')}] [${yes}]`;
      },
    },
    { memberIds: ['a', 'a-2', 'a-3', 'b'], twins: [{ id: 'a-2' }, { id: 'a-3', review: true }] },
  );
  await t.post('나눠 줘');
  const said = t.card()?.text ?? '';
  const refused = await refusal(() => t.room.jobs.start(t.job().id, [{ at: 0, title: 'x', work: 'x', done: '', agentId: 'a-3' }]));
  check(said.includes('[true] []') && /맡을 AI를 골라/.test(refused), 'one that only reviews gets no part', `${said} | ${refused}`);
  await t.room.jobs.start(t.job().id);
  await until(() => t.job().state === 'ready', 'ready', 60000);
  const by = [...t.job().parts, t.job().whole!].map((p) => `${p.agentId}<${p.reviewer}`).join();
  check(by === 'a<b,b<a-3,a<b', "the parts are reviewed by another company's AI first, then by the one that is there for it", by);
  await t.room.dispose();

  // Taken out of the session while it works: it goes on, as the one it was.
  const hold = gate();
  const o = await open(
    'twin-out',
    {
      lead: async (p, _c, room) => {
        if (!p.includes('나눠 줘')) return '네';
        await room.planTasks('a', { ...PLAN, tasks: PLAN.tasks.map((x, i) => ({ ...x, agent: i ? 'b' : 'a-2' })) });
        return '나눴어요.';
      },
      work: {
        '마감일': async (_p, { cwd, n }) => {
          if (n === 1) await hold.wait;
          put(cwd, 'due.ts', `// ${n}\n`);
          return '했어요';
        },
      },
      review: (p, { n }) => (/맡은 일:\n마감일/.test(p) && n === 1 ? '날짜가 저장되지 않아요. 고쳐 주세요.' : 'LGTM'),
      judge: () => '고쳐야 해요',
    },
    { memberIds: ['a', 'a-2', 'b'], twins: [{ id: 'a-2', model: 'small', effort: 'low' }] },
  );
  await o.post('나눠 줘');
  await o.room.jobs.start(o.job().id);
  await until(() => o.kinds('work').some((x) => x.id === 'a-2'), 'the second one works', 20000);
  await o.room.setMembers(['a', 'b']);
  hold.open();
  await until(() => o.job().state === 'ready', 'ready', 60000);
  const ran = o.all.filter((x) => x.profile.id === 'a-2').map((x) => `${x.profile.name}:${x.profile.model}:${x.profile.effort}`).join();
  check(ran === 'A 2:small:low,A 2:small:low' && o.job().parts[0].tries === 1, 'one more of an AI that is taken out finishes its part with its own model', `${ran} | ${o.job().parts.map((p) => `${p.state}:${p.tries}`)}`);
  await o.room.dispose();
}

console.log(failed() ? `\n${failed()}개 실패` : '\n모두 통과');
process.exit(failed() ? 1 : 0);

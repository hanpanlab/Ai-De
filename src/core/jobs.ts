// 「리더에게 맡기기」: the leader splits a goal into parts, other agents do them side by side, and the app sees to the rest:
// the check command, a review by another agent, sending a part back, putting the parts together, and asking the user where
// that ends. The leader only decides; the order of things and its limits are kept here. The room does the work itself
// (task folders, agents, git) through JobHost. No Node here: the window uses the helpers too.
import { alike, onlyReviews } from './twins';
import type { AgentProfile, ChatMessage, CheckOffer, Job, JobPart, RoomSettings, RoomSnapshot, TaskInfo } from './types';

export const MAX_PARTS = 6;
/** What the user may choose for "다시 시키기". */
export const REDO_LIMITS = [0, 1, 2, 3];
/** Characters of a diff a review carries; the reviewer can read the folder itself. */
const DIFF_MAX = 40_000;
/** The end of a failed check's output, for the agent that has to fix it. */
const OUTPUT_MAX = 4000;

/** A job the user still has to do with: its tasks belong to its card. */
export const jobLive = (j: Job): boolean => j.state === 'plan' || j.state === 'work' || j.state === 'stopped' || j.state === 'ready';
/** Every part, and the whole when it is there. */
export const jobParts = (j: Job): JobPart[] => (j.whole ? [...j.parts, j.whole] : j.parts);
/** Something of this part is under way, or has yet to be. */
export const partGoing = (p: JobPart): boolean => p.state !== 'passed' && p.state !== 'stuck' && p.state !== 'dropped';
/** Parts that wait for the user to say what to do. */
export const stuckParts = (j: Job): JobPart[] => (j.state === 'work' ? jobParts(j).filter((p) => p.state === 'stuck') : []);

/** ok: over and well. on: under way. warn: needs a look, or is done over. */
export interface PartSays {
  text: string;
  tone: 'ok' | 'on' | 'warn' | '';
  /** It was sent back and is done over. */
  over?: boolean;
}
/** How a part stands, in a word or two: the same on the job's card and in the 작업 tab. */
export function partSays(room: Pick<RoomSnapshot, 'tasks' | 'permissions'>, j: Job, p: JobPart, limit: number): PartSays {
  // After the last decision only what came of it counts.
  if (j.state === 'ready' || j.state === 'merged') return { text: p.reviewer ? '리뷰 통과' : '끝남', tone: 'ok' };
  if (p.state === 'passed') return { text: '끝남', tone: 'ok' };
  if (p.state === 'stuck') return { text: p.tries ? `${p.tries}번 다시 했어요` : '막힘', tone: 'warn' };
  if (j.state === 'stopped') return { text: '멈춤', tone: '' };
  if (p.taskId && room.permissions.some((x) => x.taskId === p.taskId)) return { text: '허락 필요', tone: 'warn' };
  if (p.state === 'check') return { text: '확인 중', tone: 'on' };
  if (p.state === 'review' || p.state === 'judge') return { text: '리뷰 중', tone: 'on' };
  if (p.state === 'todo' || room.tasks.find((x) => x.id === p.taskId)?.status === 'queued') return { text: '대기', tone: '' };
  if (p.by && p.say && (p === j.whole || p.by !== 'user')) return { text: `다시 하는 중${p.by !== 'user' && p.tries <= limit ? ` ${p.tries}/${limit}` : ''}`, tone: 'warn', over: true };
  return { text: p.by ? '다시 하는 중' : '하는 중', tone: 'on' };
}

/** A text's first line that says something, without Markdown's signs. */
export function lineOf(text: string, max = 160): string {
  for (const l of text.split(/\r?\n/)) {
    const t = l
      .replace(/^[\s>#*\-•]+/, '')
      .replace(/\*\*|__|`/g, '')
      .trim();
    if (t) return t.length > max ? t.slice(0, max - 1) + '…' : t;
  }
  return '';
}

/** A text of the plan as the card shows it: without Markdown's signs for code and bold. */
export const plain = (text: string): string => text.replace(/\*\*|`/g, '');

/** "LGTM" as it was asked for: by itself. "LGTM 아니에요" and "통과 기준을 못 채웠어요" go on with a word, and are none. */
const YES = /^[^\p{L}\p{N}]*(?:LGTM|통과)(?:이에요|예요|입니다|이야|했어요)?(?![*_`"'」)]*[^\S\n]*[\p{L}\p{N}])/iu;
/** What takes it back later on: "LGTM, 다만 … 고쳐야 해요". */
const YET = /다만|하지만|그러나|단[,\s]|조건|해야|주세요|하세요|하면 좋|필요(?=해|합|하)|\b(but|however|except|unless|should|must|needs?|please)\b/i;
/** The review's "nothing to fix". In doubt it is not: another look costs little, a mistake let through costs more. */
export const isFine = (text: string): boolean => YES.test(text) && !YET.test(text.replace(YES, ''));

/** A check's output in lines, without colours and without the commands themselves, which are printed as "> command". */
const checkLines = (output: string): string[] =>
  output
    .replace(/\x1b\[[0-9;]*m/g, '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !/^[>$] /.test(l));

/** The line of a failed check that says most: the first one that speaks of an error, else the last one. */
function failLine(output: string): string {
  const lines = checkLines(output);
  return lineOf(lines.find((l) => /\b(error|fail(ed|ure|s)?|not ok)\b|실패|오류|✗|✖|×/i.test(l) && !/\b0 (errors?|fail)/i.test(l)) ?? lines.at(-1) ?? '', 140);
}

/** How many tests passed, when the output says so in one place only (several packages would each say their own number). */
export function testsPassed(output: string): number | undefined {
  const found: number[] = [];
  for (const l of checkLines(output)) {
    if (/\b(files?|suites?)\b/i.test(l)) continue;
    const m = /^\W*pass (\d+)\s*$|\b(\d+) (?:passed|passing)\b/i.exec(l);
    if (m) found.push(Number(m[1] ?? m[2]));
  }
  return found.length === 1 && found[0] > 0 ? found[0] : undefined;
}

/** Files, added and removed lines, from the last line of `git diff --stat`. */
export function sizeOf(stat: string | undefined): Job['size'] {
  const n = (re: RegExp) => Number(re.exec(stat ?? '')?.[1] ?? 0);
  const files = n(/(\d+) files? changed/);
  return files ? { files, added: n(/(\d+) insertions?/), removed: n(/(\d+) deletions?/) } : undefined;
}

// ---------------------------------------------------------------- the plan

export interface Plan {
  title: string;
  parts: JobPart[];
  finish: string;
}

const text = (v: unknown, max: number): string => (typeof v === 'string' ? v.trim().slice(0, max) : '');

/** One form for a file or folder in a plan, to compare them: "./src\UI/", "src/./ui" and "src/ui" are the same place. */
const place = (f: string): string =>
  f
    .replace(/\\/g, '/')
    .replace(/(\/\*{1,2})+$/, '')
    .split('/')
    .filter((x) => x && x !== '.')
    .join('/')
    .toLowerCase();

const newPart = (p: Pick<JobPart, 'title' | 'agentId' | 'work' | 'done' | 'files'>): JobPart => ({ ...p, state: 'todo', tries: 0 });

/**
 * The leader's plan as its tool call says it. Everything that is missing or would not work is told at once, in the words
 * the agent gets back: a one-line "do X" leads to misread and doubled work, so each part has to say what it is, when it is
 * done and which files it may change, and no two parts change the same ones.
 */
export function readPlan(raw: any, members: AgentProfile[], leaderId: string, root = ''): Plan {
  let list = raw?.tasks;
  // Some agents send a list as its JSON.
  if (typeof list === 'string') {
    try {
      list = JSON.parse(list);
    } catch {
      /* told below */
    }
  }
  if (!Array.isArray(list) || !list.length) throw new Error('tasks가 비어 있어. 나눈 작업을 목록으로 적어 줘. 나눌 게 없으면 이 도구를 쓰지 말고 네가 직접 해.');
  if (list.length > MAX_PARTS) throw new Error(`작업은 ${MAX_PARTS}개까지만 나눌 수 있어(지금 ${list.length}개). 서로 가까운 것끼리 합쳐 줘.`);
  const wrong: string[] = [];
  const parts = list.map((t: any, i: number): JobPart => {
    const n = `${i + 1}번 작업`;
    const key = text(t?.agent, 80).replace(/^@/, '').toLowerCase();
    const who = members.find((p) => p.id.toLowerCase() === key || p.name.toLowerCase() === key);
    if (!who) wrong.push(`${n}: agent "${text(t?.agent, 80)}"는 참가자가 아니야. 쓸 수 있는 이름: ${members.map((p) => p.id).join(', ')}`);
    // From the project's folder: the agent works in a copy, where a whole path would lead it out of.
    const top = root.replace(/\\/g, '/').replace(/\/+$/, '') + '/';
    const files = (Array.isArray(t?.files) ? t.files : String(t?.files ?? '').split(/[,\n]/))
      .map((f: unknown) => text(f, 300).replace(/\\/g, '/'))
      .map((f: string) => (root && f.toLowerCase().startsWith(top.toLowerCase()) ? f.slice(top.length) : f))
      .filter(Boolean)
      .slice(0, 40);
    const out: string[] = files.filter((f: string) => /^([a-z]:|\/|~)|(^|\/)\.\.(\/|$)/i.test(f));
    if (out.length) wrong.push(`${n}: 프로젝트 폴더 안의 경로로 적어 줘 (${out.slice(0, 3).join(', ')})`);
    const part = newPart({ title: text(t?.title, 80), agentId: who?.id ?? '', work: text(t?.work, 8000), done: text(t?.done, 1000), files });
    for (const [k, v] of [['title', part.title], ['work', part.work], ['done', part.done]]) if (!v) wrong.push(`${n}: ${k}가 비어 있어`);
    if (!files.length) wrong.push(`${n}: files가 비어 있어. 고치거나 새로 만들 파일을 적어 줘`);
    return part;
  });
  for (let i = 0; i < parts.length; i++)
    for (let k = i + 1; k < parts.length; k++) {
      const both = parts[i].files.filter((a) => parts[k].files.some((b) => within(place(a), place(b))));
      if (both.length) wrong.push(`${i + 1}번과 ${k + 1}번이 같은 곳을 고쳐: ${both.slice(0, 5).join(', ')}. 한 작업으로 모으거나, 그 파일은 빼고 네가 마지막에 연결해(finish)`);
    }
  if (parts.length === 1 && parts[0].agentId === leaderId) wrong.push('네 작업 하나뿐이면 나눌 필요가 없어. 네가 직접 해');
  if (wrong.length) throw new Error(`계획을 받지 않았어. 고쳐서 다시 불러 줘.\n- ${wrong.join('\n- ')}`);
  return { title: text(raw?.title, 80) || parts.map((p) => p.title).join(', ').slice(0, 80), parts, finish: text(raw?.finish, 2000) };
}

/** Whether one of two places holds the other. */
const within = (a: string, b: string): boolean => !a || !b || a === '.' || b === '.' || a === b || a.startsWith(b + '/') || b.startsWith(a + '/');

/**
 * A plan from "/task" lines, the way for a leader without the app's tools (an API agent). "제목 | 할 일 | 완료 기준: … |
 * 파일: a, b"; a line that says less is taken as it is, since nobody is there to be asked again.
 */
export function planFromLines(lines: { agentIds: string[]; description: string }[]): Plan {
  const parts = lines.slice(0, MAX_PARTS).map((l) => {
    const seg = l.description.split(/\s*\|\s*/).map((s) => s.trim()).filter(Boolean);
    const take = (re: RegExp) => {
      const i = seg.findIndex((s, k) => k > 0 && re.test(s));
      return i < 0 ? '' : seg.splice(i, 1)[0].replace(re, '').trim();
    };
    const done = take(/^완료\s*기준\s*[:：]\s*/);
    const files = take(/^파일\s*[:：]\s*/).split(/\s*,\s*/).filter(Boolean);
    return newPart({ title: lineOf(seg[0] ?? l.description, 80), agentId: l.agentIds[0], work: seg.slice(1).join('\n') || l.description, done, files });
  });
  return { title: parts.map((p) => p.title).join(', ').slice(0, 80), parts, finish: '' };
}

// ---------------------------------------------------------------- what the agents are told

/** Said to the leader once, with its role. `tool`: it has the app's tools. */
export function leaderRules(tool: boolean, limit: number): string {
  return [
    '이 대화는 「리더에게 맡기기」 방식이야. 사용자는 목표만 말하고, 나눌지 말지는 네가 정해.',
    '- 작은 일, 한두 파일에 몰린 일, 질문은 나누지 말고 네가 직접 해. 나누면 사용량이 몇 배로 들어.',
    '- 서로 다른 파일을 고치고 따로 끝낼 수 있는 부분이 둘 이상일 때만 나눠. 먼저 파일을 읽어서 무엇이 어디에 있는지 확인해.',
    ...(tool
      ? [
          '- 나눌 때는 ai-de MCP 서버의 plan_tasks 도구를 써. 작업마다 할 일, 완료 기준, 고칠 파일을 적어. 맡은 AI는 이 대화를 다 알지 못하니 그 글만 보고 할 수 있게 적어.',
          '- 여러 작업이 함께 고쳐야 하는 파일은 아무에게도 맡기지 말고, 다 끝난 뒤 네가 연결한다고 finish에 적어. 너도 작업 하나를 맡을 수 있어.',
        ]
      : [
          '- 나눌 때는 작업마다 줄 맨 앞에 `/task @에이전트 제목 | 할 일 | 완료 기준: … | 파일: a, b` 형식으로 한 줄씩 써. 맡은 AI는 이 대화를 다 알지 못하니 그 줄만 보고 할 수 있게 적어.',
          '- 두 작업이 같은 파일을 고치게 하지 마. 함께 고쳐야 하는 파일은 다 끝난 뒤 네가 연결하게 돼.',
        ]),
    `- 계획을 낸 다음에는 파일을 고치지 말고, 어떻게 나눴는지 사용자에게 한두 문장으로 말하고 답을 끝내. 리뷰, 다시 시키기(작업마다 ${limit}번까지), 합치기는 Ai-De가 차례대로 진행하면서 너를 불러.`,
  ].join('\n');
}

const STATE: Record<Job['state'], string> = {
  plan: '계획 카드가 사용자의 확인을 기다리는 중',
  work: '진행 중',
  stopped: '사용자나 앱이 멈춰 둠',
  ready: '다 끝나서 합쳐 뒀고, 사용자가 프로젝트에 합칠지 정하는 중',
  merged: '프로젝트에 합침',
  dropped: '취소함',
  alone: '나누지 않고 리더가 혼자 하기로 함',
};
const PART: Record<JobPart['state'], string> = { todo: '대기', work: '하는 중', check: '확인 중', review: '리뷰 중', judge: '리뷰 뒤 결정 중', passed: '끝남', stuck: '막혀서 사용자를 기다림', dropped: '뺌' };

/** How a job stands, for an agent's prompt. */
export function jobText(j: Job): string {
  return `「${j.title}」: ${STATE[j.state]}\n${j.parts.map((p) => `- ${p.title} (@${p.agentId}): ${j.state === 'plan' ? '계획' : PART[p.state]}${p.result ? ` · ${p.result}` : ''}`).join('\n')}`;
}

/** For the leader's own turns while its job is open. */
export function liveNote(j: Job): string {
  return (
    `[나눠 맡긴 일] ${jobText(j)}\n` +
    (j.state === 'plan'
      ? '사용자가 글로 시작하라고 하면, 카드의 시작 버튼을 눌러 달라고 해. 계획을 바꿔 달라고 하면 계획을 다시 내.\n'
      : '이 일의 진행은 사용자가 카드에서 정해. 끝날 때까지 위 작업들이 고치는 파일은 프로젝트에서 직접 고치지 마.\n')
  );
}

export const ALONE_NOTE = '[사용자의 결정] 나누지 않고 너 혼자 하기로 했어. 방금 낸 계획의 일을 네가 이 프로젝트에서 직접 모두 해. plan_tasks 도구와 /task는 쓰지 마.\n';

/** What a part's agent has to do, also shown as the task's text. */
export const partText = (p: JobPart): string =>
  [`${p.title}`, p.work === p.title ? '' : p.work, p.done && `완료 기준: ${p.done}`, p.files.length && `고칠 파일: ${p.files.join(', ')}`].filter(Boolean).join('\n');

const REPORT = '끝나면 첫 줄에 무엇이 달라졌는지 사용자가 볼 한 문장을 사용자가 쓰는 언어의 존댓말(해요체)로 쓰고, 다음 줄부터 바꾼 내용, 확인한 것, 못 한 것을 3줄 이내로 적어. git 커밋은 Ai-De가 대신 하니 하지 않아도 돼.';

/** The part of a worker's prompt that only a job's part has. */
export function workBrief(j: Job, p: JobPart, cwd: string): string {
  return (
    `[전체 목표] ${j.goal || j.title}\n리더(@${j.leaderId})가 이 목표를 ${j.parts.length}개로 나눴고, 너는 위의 작업만 맡았어. 나머지는 다른 AI가 하고 있어.\n` +
    `- 이 작업 폴더(${cwd})에서만 작업해.\n` +
    (p.files.length ? '- 적힌 파일만 고쳐. 다른 파일을 꼭 고쳐야 하면 고치지 말고, 무엇이 필요한지 답에 적어. 리더가 마지막에 연결해.\n' : '') +
    '- 완료 기준을 채웠는지 스스로 확인하고 끝내.\n' +
    REPORT
  );
}

/** What the whole is, also shown as its task's text. */
export function wholeText(j: Job): string {
  const parts = j.parts.filter((p) => p.state !== 'dropped');
  const left = j.parts.filter((p) => p.state === 'dropped');
  return [
    `전체 목표: ${j.goal || j.title}`,
    `합친 작업:\n${parts.map((p) => `- ${p.title} (@${p.agentId})${p.result ? `: ${p.result}` : ''}${p.files.length ? ` · ${p.files.join(', ')}` : ''}`).join('\n')}`,
    ...(left.length ? [`사용자가 뺀 작업(넣지 마): ${left.map((p) => p.title).join(', ')}`] : []),
    `마지막에 리더가 하기로 한 일: ${j.finish || '따로 적지 않았어. 서로 연결이 필요한 곳이 있으면 연결해.'}`,
  ].join('\n');
}

const LET_ALL_BE = '리뷰에서 나온 말은 있었지만 리더가 이대로 두기로 했어요';

/** What the leader gets to put the parts together, in a folder that already has them all. */
export function wholeBrief(check: string | undefined): string {
  return [
    '[합치기] 네가 나눠 맡긴 일이 끝나서, 결과를 모두 이 폴더에 합쳐 뒀어.',
    '- 합친 결과가 서로 잘 맞는지 보고, 위의 일을 해. 이 폴더에서만 작업해.',
    check ? `- 네가 끝내면 Ai-De가 확인 명령(${check})을 실행해. 실패하면 너에게 알려 줄게.` : '- 이 프로젝트에 시험이 있으면 실행해서 확인해.',
    WHOLE_REPORT,
  ].join('\n');
}

const WHOLE_REPORT =
  '- 끝나면 사용자에게 할 말만 3문장 이내로, 사용자가 쓰는 언어의 존댓말(해요체)로 적어: 무엇이 됐는지, 확인한 것과 못 한 것. 이 글이 대화에 그대로 올라가. 아직 프로젝트에는 넣지 않았다고 알려 줘. git 커밋은 Ai-De가 대신 해.';

/** Of the leader's own work: it decides about each finding in the turn that mends them, not in one of its own before. */
const DECIDE =
  '- 지적마다 파일을 보고, 맞는지와 사람이 평소처럼 쓸 때 문제가 되는지부터 정해. 그런 것만 고치고 나머지는 넘어가. 데이터가 사라지거나 보안이 뚫리는 것은 드물어도 고쳐. 네가 한 일이라고 봐주지 마.\n' +
  '- 넘어간 것이 있으면 답의 맨 끝에 하나마다 한 줄씩, `넘어간 지적: `으로 시작하는 존댓말(해요체) 한 문장으로 적어. 사용자가 보는 카드에 그대로 나와. 모두 넘어가면 아무 파일도 고치지 마.';

/** The end of a prompt that sends a part back. `decides`: see below. */
export const againBrief = (whole: boolean, decides: boolean): string =>
  (whole ? `이 폴더에서만 작업해.\n${WHOLE_REPORT}\n사용자는 지적을 보지 못했어. 무엇을 고쳤는지가 아니라 전체 결과를 말해 줘.` : `이 작업 폴더에서만 작업해. 지적이 틀렸다고 보면 고치지 말고 이유를 적어.\n${REPORT}`) + (decides ? `\n${DECIDE}` : '');

/** Whether the leader works on what another agent's review found in its own work. */
export const decides = (j: Job, p: JobPart): boolean => p.agentId === j.leaderId && reviewed(p);

const LET_BE = /^[\s>*_\-•]*넘어간 지적[*_`]*\s*[:：][*_`]*\s*(.+)$/;
/** An answer without its lines on what was let be, and those by themselves. */
export function splitLetBe(text: string): { rest: string; left: string[] } {
  const left: string[] = [];
  const rest = text.split(/\r?\n/).filter((l) => {
    const m = LET_BE.exec(l);
    if (m && !/^(없음|없어요?|없습니다)[.!]?$/.test(m[1].trim())) left.push(lineOf(m[1]));
    return !m;
  });
  return { rest: rest.join('\n').trim(), left };
}
/** All the leader let be in a job, but for what the user has asked for since, in these messages of theirs. */
export function stillLetBe(j: Job, messages: ChatMessage[]): string[] {
  const all = [...new Set([...j.parts.filter((p) => p.state !== 'dropped'), j.whole].flatMap((p) => p?.left?.split('\n') ?? []))];
  if (!all.length) return all;
  const since = messages.slice(messages.findIndex((m) => m.job?.id === j.id) + 1).filter((m) => m.author === 'user');
  return all.filter((l) => !since.some((m) => m.text.includes(l)));
}
const letBe = (p: JobPart, more: string[]): void => {
  if (more.length) p.left = [...new Set([...(p.left?.split('\n') ?? []), ...more])].join('\n');
};

const cut = (diff: string): string => (diff.length > DIFF_MAX ? `${diff.slice(0, DIFF_MAX)}\n(길어서 앞부분만 보여 줘. 나머지는 폴더의 파일을 직접 읽어.)` : diff || '(바뀐 파일이 없어)');

/** Whether what it was last sent back for came from a review. */
const reviewed = (p: JobPart): boolean => !!p.last && p.tries > 0 && !!p.by && p.by !== 'check' && p.by !== 'user';

/** Without it a review goes on to files nobody would make, one stranger than the other. */
const ORDINARY = '- 사람이 평소처럼 쓸 때 생기는 문제가 중요해. 일부러 이상하게 만든 파일이나 값을 넣어야만 생기는 문제는, 데이터가 사라지거나 보안이 뚫리는 게 아니면 넘어가.';

/** `since`: what has changed since the last review, when that is all there is to look at. */
/** For a reviewer that is the same AI as the author: it would find the same things right. */
export const SAME_AI = '- 너와 같은 AI가 쓴 거야. 같은 데서 틀리기 쉬우니 맞을 거라고 여기지 말고 파일을 직접 읽어서 확인해.';

function reviewPrompt(j: Job, p: JobPart, same: boolean, diff: string, outside: string[], clashed: string[] = [], since = ''): string {
  const whole = p === j.whole;
  return [
    `[리뷰 요청] @${p.agentId}가 ${whole ? '나눠서 한 작업들을 합치면서 고친' : '맡은 작업에서 고친'} 내용이야. 지금 폴더에 그 결과가 있어.`,
    `전체 목표: ${j.goal || j.title}`,
    whole ? `합치면서 하기로 한 일: ${j.finish || '서로 연결하기'}` : `맡은 일:\n${partText(p)}`,
    ...(p.result ? [`작업한 AI의 말: ${p.result}`] : []),
    ...(p.last ? [`지난번에 고쳐 달라고 한 것: ${p.last.slice(0, 1500)}`] : []),
    ...(clashed.length ? [`충돌이 나서 리더가 맞춘 파일: ${clashed.slice(0, 20).join(', ')}. 양쪽에서 한 일이 다 살아 있는지 먼저 봐.`] : []),
    ...(outside.length ? [`맡은 파일이 아닌데 고친 파일: ${outside.slice(0, 10).join(', ')}`] : []),
    `- ${whole ? '' : '완료 기준을 채웠는지, '}버그나 빠진 처리가 있는지만 봐. 취향 차이와 맡은 일 밖의 것, 드물게만 생기는 작은 불편은 적지 마.`,
    ORDINARY,
    ...(same ? [SAME_AI] : []),
    // Read afresh each time, an agent finds something smaller every time: it would go round until the limit.
    ...(reviewed(p) ? ['- 다시 보는 거야. 지난번에 고쳐 달라고 한 것이 고쳐졌는지와, 고치면서 새로 생긴 큰 문제만 봐. 지난번에 적지 않은 것을 이제 와서 적지 마.'] : []),
    ...(since ? ['- 아래에는 지난번 리뷰 뒤에 고친 것만 있어. 그 전 것은 이미 봤으니 다시 보지 않아도 돼. 필요하면 폴더에서 읽어.'] : []),
    ...(p.left ? [`- 리더가 넘어가기로 한 지적이야. 다시 적지 마:\n${p.left}`] : []),
    '- 고칠 게 없으면 "LGTM" 한 단어로만 답해.',
    '- 고칠 게 있으면 첫 줄에 사용자도 볼 한 문장을 존댓말(해요체)로 쓰고, 다음 줄부터 무엇을 어떻게 고칠지 짧게 적어. 이 글이 그대로 전달돼.',
    '- 파일을 고치거나 무언가를 바꾸는 명령을 실행하지 마. 필요하면 읽기만 해. @이름은 쓰지 마.',
    `\`\`\`diff\n${cut(since || diff)}\n\`\`\``,
  ].join('\n');
}

/** `own`: the leader did it itself, and it was sent back before. */
function judgePrompt(j: Job, p: JobPart, own: boolean, reviewer: string, found: string, diff: string): string {
  return [
    own
      ? `[리더가 정할 차례] 지난 리뷰대로 고친 네 작업을 @${reviewer}가 다시 리뷰했어. 또 고칠지, 이대로 끝낼지 네가 정해.`
      : `[리더가 정할 차례] 네가 나눠 맡긴 작업을 @${reviewer}가 리뷰했어. 다시 시킬지 네가 정해.`,
    `전체 목표: ${j.goal || j.title}`,
    p === j.whole ? `합치면서 하기로 한 일: ${j.finish || '서로 연결하기'}` : `맡긴 일 (@${p.agentId}):\n${partText(p)}`,
    `@${reviewer}의 리뷰:\n${found.slice(0, 6000)}`,
    ...(own ? ['- 네가 한 일이라고 봐주지 마. LGTM으로 끝내면 이 리뷰의 첫 문장이 사용자가 보는 카드에 나와.'] : []),
    '- 리뷰가 맞는지 파일을 직접 보고, 꼭 고쳐야 할 것만 골라. 완료 기준을 채웠고 큰 문제가 없으면 넘어가.',
    ORDINARY,
    '- 고칠 게 없으면 "LGTM" 한 단어로만 답해.',
    `- 고쳐야 하면 첫 줄에 사용자도 볼 한 문장을 존댓말(해요체)로 쓰고, 다음 줄부터 무엇을 어떻게 고칠지 적어. 이 글이 그대로 @${p.agentId}에게 전달돼.`,
    '- 파일을 고치거나 무언가를 바꾸는 명령을 실행하지 마.',
    `\`\`\`diff\n${cut(diff)}\n\`\`\``,
  ].join('\n');
}

// ---------------------------------------------------------------- the course of a job

export interface CheckOutcome {
  ok: boolean;
  stopped?: boolean;
  output: string;
  /** It ran on the commit by itself, not beside changes in the folder that are in no commit. */
  alone?: boolean;
}

/** What Jobs needs of the room. Nothing here writes to the conversation by itself, except say(). */
export interface JobHost {
  settings(): RoomSettings;
  members(): AgentProfile[];
  /** The agent when it is connected, whether or not it takes part. */
  agent(id: string): AgentProfile | undefined;
  leaderId(): string | undefined;
  messages(): ChatMessage[];
  tasks(): TaskInfo[];
  add(m: Omit<ChatMessage, 'id' | 'ts'>): ChatMessage;
  /** The message changed: windows and the file get it. */
  changed(m: ChatMessage): void;
  tasksChanged(): void;
  /** A notice in the conversation that the agents read too. */
  say(text: string): void;
  /** A turn of the leader in the conversation, with a note only it reads. */
  callLeader(id: string, note: string): void;
  /** Files not committed yet, named from the top of the repository, as `files` names those of a task. */
  dirty(): Promise<string[]>;
  /** Those in the project's folder, which may lie inside a repository, named from it: what commitProject takes. */
  uncommitted(): Promise<string[]>;
  commitProject(): Promise<void>;
  /** What the project could be checked with, when it has no check command. */
  offerCheck(): Promise<CheckOffer | undefined>;
  /** The user's yes to that: the project's check command from now on. */
  takeCheck(offer: CheckOffer): void;
  head(): Promise<string | undefined>;
  /** Makes the part's task (p.taskId) and puts it in line. */
  start(j: Job, p: JobPart): Promise<void>;
  /** Puts more work for a task that has ended in line, in its folder. */
  again(t: TaskInfo, text: string, by?: string): Promise<void>;
  /** The last commit of the task's branch. Throws when its folder has something else checked out. */
  tip(t: TaskInfo): Promise<string | undefined>;
  /** Whether the folder has changes that are in no commit (or git can't tell). */
  edited(t: TaskInfo): Promise<boolean>;
  /** Whether again() can go on in the folder of a task that stopped halfway. */
  canGoOn(t: TaskInfo): boolean;
  /** The part is done with, or waits for the user: what was allowed "until the task ends" ends. */
  over(t: TaskInfo): void;
  /** Stops the task, its check and its review, and waits until they let go of its folder. */
  halt(t: TaskInfo): Promise<void>;
  check(t: TaskInfo, command: string): Promise<CheckOutcome>;
  /** One question to an agent, reading only, in the task's folder. Throws when it gave no answer. */
  ask(agentId: string, t: TaskInfo, prompt: string): Promise<string>;
  /** What the task changed; for the whole, only what the leader did after the parts were together. */
  diff(t: TaskInfo): Promise<{ diff: string; files: string[] }>;
  /** What its branch has that this commit of it had not. */
  since(t: TaskInfo, commit: string): Promise<string>;
  /** Files the task changes, all of them. */
  files(t: TaskInfo): Promise<string[]>;
  /**
   * Takes the project's latest commit in; false when the leader has to resolve conflicts first (a run is in line). Throws,
   * with the folder as it was, when the job was stopped, sent back or thrown away meanwhile.
   */
  latest(t: TaskInfo): Promise<boolean>;
  /**
   * `begin` is called right before git changes the project; when it throws, nothing is merged. `head`: the project's commit
   * that the task was checked with. False, and nothing merged, when the project has another one by the time it is its turn.
   */
  merge(t: TaskInfo, opts: { dropUncommitted?: boolean; head?: string }, begin: () => void): Promise<boolean>;
  /** The part is in the project with the whole: its folder goes, unless there is something in it no commit has. */
  settle(t: TaskInfo): Promise<void>;
  discard(t: TaskInfo): Promise<void>;
  /** A slot may be free. */
  startTasks(): void;
}

/** How a run of a part's task went. */
export interface RunEnd {
  error?: string;
  stopped?: boolean;
  usage?: ChatMessage['usage'];
}

const FITTING = '그사이 프로젝트가 바뀌어서 겹친 곳을 맞추고 있어요';

/** Who a send-back is from, for the agent: the app itself when the check command failed. */
const asker = (by: string | undefined): string | undefined => (by === 'check' ? 'system' : by);

const COUNT = ['', '한', '두', '세', '네', '다섯', '여섯'];

export class Jobs {
  /** Parts with a step of the app's own under way (check, review, …). What isn't here any more has no say in the job. */
  private steps = new Map<JobPart, symbol>();
  /** Decisions of the user being carried out. */
  private acting = 0;
  /** The merge under way: of which job, whether git has begun (it can't be stopped then), and its end. */
  private putting?: { job: Job; late: boolean; over: Promise<unknown> };
  /** Parts being started, which takes git a moment: each until its task is made. */
  private starting = new Set<Promise<unknown>>();
  /** What was stopped is still letting go. */
  private halting: Promise<unknown> = Promise.resolve();
  /** The user wants to go on, once it has. */
  private resuming = false;

  constructor(private h: JobHost) {}

  /** Something runs that is not a task of its own: the project can't be closed now. */
  busy(): boolean {
    return this.steps.size > 0 || this.acting > 0;
  }

  /** Agents or commands running for reviews and checks: they count as tasks that run. */
  slots(): number {
    return this.steps.size;
  }

  /** The job the user still has to do with; there is one at a time. */
  live(): Job | undefined {
    return this.h.messages().findLast((m) => m.job && jobLive(m.job))?.job;
  }

  /** The job and the part a task of this conversation belongs to. */
  of(t: TaskInfo): { job: Job; part: JobPart } | undefined {
    if (!t.job) return undefined;
    const job = this.h.messages().find((m) => m.job?.id === t.job!.id)?.job;
    const part = job && jobParts(job).find((p) => p.taskId === t.id);
    return part && { job, part };
  }

  /** Its run has ended, but not the part: the check and the review come next, and may send it back. */
  goesOn(t: TaskInfo): boolean {
    const at = this.of(t);
    return at?.job.state === 'work' && at.part.state === 'work';
  }

  private over(p: JobPart): void {
    const t = this.task(p);
    if (t) this.h.over(t);
  }

  private find(id: string): Job {
    const j = this.h.messages().find((m) => m.job?.id === id)?.job;
    if (!j) throw new Error('나눠 맡긴 일을 찾을 수 없어요');
    return j;
  }

  private task(p: JobPart | undefined): TaskInfo | undefined {
    return p?.taskId ? this.h.tasks().find((t) => t.id === p.taskId) : undefined;
  }

  private save(j: Job): void {
    const m = this.h.messages().find((x) => x.job === j);
    if (m) this.h.changed(m);
  }

  /** The leader as the job knows it, or whoever leads now when that one is gone. */
  private leader(j: Job): string {
    if (!this.h.agent(j.leaderId)) j.leaderId = this.h.leaderId() ?? j.leaderId;
    return j.leaderId;
  }

  private name(id: string): string {
    return this.h.agent(id)?.name ?? id;
  }

  private limit(): number {
    return this.h.settings().redoLimit ?? 2;
  }

  /** Runs one of the user's decisions; the room is busy meanwhile. */
  private async act<T>(fn: () => Promise<T>): Promise<T> {
    this.acting++;
    try {
      return await fn();
    } finally {
      this.acting--;
      this.h.tasksChanged();
    }
  }

  private clock(j: Job, on: boolean): void {
    if (on) j.since ??= Date.now();
    else if (j.since !== undefined) {
      j.ms += Math.max(0, Date.now() - j.since);
      j.since = undefined;
    }
  }

  /** After a restart: what ran has stopped, and tasks that are gone have to be done again. */
  static wake(j: Job, tasks: TaskInfo[]): void {
    if (!jobLive(j) || j.state === 'plan') return;
    j.since = undefined;
    const has = (p: JobPart) => {
      const t = tasks.find((x) => x.id === p.taskId);
      return !!t && t.status !== 'merged' && t.status !== 'discarded';
    };
    if (j.whole && tasks.some((t) => t.id === j.whole!.taskId && t.status === 'merged')) {
      j.state = 'merged';
      return;
    }
    let lost = false;
    for (const p of j.parts) {
      if (p.state === 'dropped' || p.state === 'todo' || has(p)) continue;
      p.state = 'todo';
      p.taskId = undefined;
      lost = true;
    }
    // Without its parts, or gone itself: it is put together again.
    if (j.whole && (lost || (j.whole.taskId && !has(j.whole)))) j.whole = undefined;
    const waits = jobParts(j).some((p) => p.state === 'stuck');
    if (j.state === 'work' ? jobParts(j).some(partGoing) || !waits : j.state === 'ready' && !j.whole) {
      j.state = 'stopped';
      j.note = '앱이 다시 시작돼서 멈췄어요.';
    }
  }

  /**
   * A job that has ended keeps no task: its card has no button for them. The folders of what is in the project go, but for
   * one that holds something more. After a restart, too: the app may have ended before it got to that.
   */
  async tidy(): Promise<void> {
    const over = new Map(this.h.messages().flatMap((m) => (m.job && !jobLive(m.job) ? [[m.job.id, m.job]] : [])));
    const left = this.h.tasks().filter((t) => t.job && over.has(t.job.id) && t.status !== 'merged' && t.status !== 'discarded');
    if (!left.length) return;
    await this.act(async () => {
      // Let go of meanwhile (the conversation was cleared), a task stays for the user to decide about.
      for (const t of left) if (t.job && over.get(t.job.id)?.state === 'merged') await this.h.settle(t).catch(() => undefined);
    });
    this.free(new Set(over.keys()), '나눠 맡긴 일이 끝난 뒤에 남은 작업이에요. 필요 없으면 폐기해 주세요.');
  }

  // ---- the plan

  /** Puts a plan on the leader's message. With "시작 전에 계획 보기" off it starts by itself. */
  async propose(m: ChatMessage, plan: Plan, goal: string): Promise<void> {
    for (const x of this.h.messages())
      if (x.job?.state === 'plan') {
        x.job.state = 'dropped';
        this.h.changed(x);
      }
    const job: Job = { id: Math.random().toString(36).slice(2, 10), title: plan.title, goal: goal.slice(0, 4000), leaderId: m.author, state: 'plan', parts: plan.parts, finish: plan.finish, ms: 0 };
    m.job = job;
    await this.act(async () => {
      await this.look(job);
      this.h.changed(m);
      if (this.h.settings().taskApproval === false) await this.begin(job, false);
    }).catch((e) => {
      job.note = lineOf(String(e?.message ?? e), 300);
      this.h.changed(m);
    });
  }

  /** What the project has that is not committed, and what it could be checked with, as they are now. */
  private async look(j: Job): Promise<void> {
    const names = await this.h.uncommitted().catch(() => []);
    j.dirty = names.length ? { total: names.length, names: names.slice(0, 30) } : undefined;
    j.offer = await this.h.offerCheck().catch(() => undefined);
  }

  /** The user's yes to the plan, with what they changed in it, and to committing first and the check it offers. */
  async start(id: string, edits?: unknown, commit = false, check = false): Promise<void> {
    const j = this.find(id);
    if (j.state !== 'plan') throw new Error(j.state === 'dropped' ? '취소한 계획이에요' : '이미 시작한 계획이에요');
    // Made aside: a plan that can't start yet stays as the leader made it, since the next click says again what the user
    // changed, by the parts' places in that plan.
    let parts = j.parts;
    if (Array.isArray(edits)) {
      const on = new Set(this.h.members().map((p) => p.id).filter((id) => !onlyReviews(this.h.settings(), id)));
      const next = new Map<JobPart, JobPart>();
      for (const e of edits.slice(0, MAX_PARTS)) {
        const old = j.parts[Number(e?.at)];
        if (!old || next.has(old)) continue;
        const title = text(e.title, 80);
        const work = text(e.work, 8000);
        if (!title || !work) throw new Error('작업의 제목과 할 일을 적어 주세요');
        if (!on.has(String(e.agentId))) throw new Error(`「${title}」을(를) 맡을 AI를 골라 주세요`);
        next.set(old, { ...old, title, work, done: text(e.done, 1000), agentId: String(e.agentId) });
      }
      if (!next.size) throw new Error('남은 작업이 없어요');
      parts = [...next.values()];
    }
    await this.act(() => this.begin(j, commit, parts, check ? j.offer : undefined));
  }

  private async begin(j: Job, commit: boolean, parts = j.parts, check?: CheckOffer): Promise<void> {
    // Set before anything is awaited: a second click finds it started. Told only once it has: a card that turned into the
    // running one and back would have lost what the user ticked, and the next click would start without the commit.
    j.state = 'work';
    j.note = undefined;
    try {
      // The user may have committed since the plan came.
      await this.look(j);
      if (commit && j.dirty) {
        await this.h.commitProject();
        j.dirty = undefined;
      }
      j.base = await this.h.head();
      if (!j.base) throw new Error('나눠서 하려면 커밋이 하나는 있어야 해요. 「변경」 탭에서 먼저 커밋해 주세요.');
    } catch (e) {
      // Cancelled meanwhile, it stays so.
      if (j.state === 'work') j.state = 'plan';
      this.save(j);
      throw e;
    }
    j.parts = parts;
    j.offer = undefined;
    // As the card said it, whatever is found now. One the user has set meanwhile stays.
    if (check) this.h.takeCheck(check);
    // Agents are asked to work on the last commit; what isn't in it would be missed without a word.
    if (j.dirty) j.note = `커밋하지 않은 파일 ${j.dirty.total}개는 작업에 들어가지 않았어요.`;
    this.clock(j, true);
    this.save(j);
    await this.startAll(j, j.parts);
    this.save(j);
  }

  /** The user would rather have the leader do it all. */
  alone(id: string): void {
    const j = this.find(id);
    if (j.state !== 'plan') throw new Error('이미 시작했거나 취소한 계획이에요');
    const leader = this.h.leaderId();
    if (!leader) throw new Error('이 대화에 참가하는 AI가 없어요. 입력창 아래의 「참가자 고르기」에서 고른 뒤에 눌러 주세요.');
    j.state = 'alone';
    this.save(j);
    this.h.callLeader(leader, ALONE_NOTE);
  }

  // ---- a part's way: work, check, review, and back or on

  /**
   * Starts parts one after another. All of it counts as being started until the last one is: one that was stopped while
   * git made its folder would go on beside itself, were the job taken up again before it has seen that (see resume).
   */
  private async startAll(j: Job, parts: JobPart[]): Promise<void> {
    const run = (async () => {
      for (const p of parts) await this.tryGo(j, p);
    })();
    this.starting.add(run);
    try {
      await run;
    } finally {
      this.starting.delete(run);
    }
  }

  /** One that can't be started waits for the user; the others go on. */
  private tryGo(j: Job, p: JobPart): Promise<void> {
    return this.go(j, p).catch((e) => {
      if (j.state === 'work') this.stuck(j, p, lineOf(String(e?.message ?? e), 200));
    });
  }

  /** Starts a part, or takes it up where it stopped. */
  private async go(j: Job, p: JobPart): Promise<void> {
    if (j.state !== 'work') return;
    if (!this.h.agent(p.agentId)) return this.stuck(j, p, `${p.agentId} 연결이 끊겨 있어요.`);
    const t = this.task(p);
    if (t?.status === 'done' && p.unfit) return this.fit(j, p, t);
    const from = p.state;
    if (t?.status === 'done' && from !== 'work' && from !== 'todo' && from !== 'stuck') return this.step(j, p, (live) => this.examine(j, p, t, live));
    p.state = 'work';
    if (from === 'stuck') p.say = p.by = undefined;
    if (t?.status === 'done') await this.h.again(t, p.last ?? '하던 작업을 이어서 끝내 줘.', asker(p.by));
    // The whole only once all parts are in it: before that its folder may hold half of a merge.
    else if (t && (p !== j.whole || t.joined) && this.h.canGoOn(t)) await this.h.again(t, `하던 작업을 이어서 끝내 줘.${p.last ? `\n고쳐 달라고 한 것:\n${p.last}` : ''}`, this.leader(j));
    else {
      if (t) await this.h.discard(t);
      p.taskId = undefined;
      await this.h.start(j, p);
      if (p === j.whole) p.last = undefined;
      // The card follows a part by its task, which it has only now.
      this.save(j);
    }
    this.h.startTasks();
  }

  /**
   * The whole once more with the project's latest commit, which it conflicted with: a run that was stopped or failed took
   * the merge back, so there is nothing in the folder to go on with. It may fit by now, and goes on to the checks then.
   */
  private async fit(j: Job, p: JobPart, t: TaskInfo): Promise<void> {
    Object.assign(p, { state: 'work', say: FITTING, by: undefined, reviewer: undefined });
    this.save(j);
    if (!(await this.h.latest(t))) return;
    p.unfit = undefined;
    this.step(j, p, (live) => this.examine(j, p, t, live));
  }

  /** A task's run has ended. */
  ended(t: TaskInfo, end: RunEnd): void {
    const at = this.of(t);
    if (!at) return;
    const { job: j, part: p } = at;
    this.spend(j, end.usage);
    if (j.state !== 'work' || p.state !== 'work') return this.save(j);
    if (end.stopped) return this.stuck(j, p, '작업을 중단했어요.');
    if (end.error !== undefined) return this.stuck(j, p, lineOf(end.error, 200) || '작업을 끝내지 못했어요.');
    let told = false;
    if (decides(j, p)) {
      const { rest, left } = splitLetBe(t.summary ?? '');
      t.summary = rest;
      letBe(p, left);
      told = left.length > 0;
    }
    p.result = lineOf(t.summary ?? '') || p.result;
    p.unfit = undefined;
    this.step(j, p, (live) => this.examine(j, p, t, live, told));
  }

  /** What agents reported spending outside a task's run (reviews) or in it. */
  spend(j: Job, u: ChatMessage['usage']): void {
    if (!u) return;
    const n = u.tokens ?? (u.input ?? 0) + (u.output ?? 0);
    if (n) j.tokens = (j.tokens ?? 0) + n;
    if (u.cost && Number.isFinite(u.cost.amount) && (!j.cost || j.cost.currency === u.cost.currency)) j.cost = { amount: (j.cost?.amount ?? 0) + u.cost.amount, currency: u.cost.currency };
  }

  /** Runs one of the app's own steps for a part. However it ends, the part is left in a state the user can act on. */
  private step(j: Job, p: JobPart, fn: (live: () => boolean) => Promise<void>): void {
    const key = Symbol();
    this.steps.set(p, key);
    const live = () => this.steps.get(p) === key && j.state === 'work';
    void Promise.resolve()
      .then(() => fn(live))
      .catch((e) => {
        if (live()) this.stuck(j, p, lineOf(String(e?.message ?? e), 200));
      })
      .finally(() => {
        if (this.steps.get(p) === key) this.steps.delete(p);
        this.h.startTasks();
        this.h.tasksChanged();
      });
  }

  /** `told`: the leader said what it let be of the last review. */
  private async examine(j: Job, p: JobPart, t: TaskInfo, live: () => boolean, told = false): Promise<void> {
    const leader = this.leader(j);
    // The leader let all of it be: what passed the check before the review is what there is.
    if (decides(j, p) && p.seen && (await this.h.tip(t)) === p.seen && !(await this.h.edited(t))) {
      if (!live()) return;
      return this.pass(j, p, p.by, LET_ALL_BE, told ? undefined : lineOf(p.last ?? ''));
    }
    const command = this.h.settings().hooks?.check;
    if (command) {
      p.state = 'check';
      this.save(j);
      const r = await this.h.check(t, command);
      if (!live()) return;
      if (r.stopped) {
        // Nothing was found: what it was sent back for before is done, and must not be asked for again.
        p.last = undefined;
        return this.stuck(j, p, '확인 명령을 중지했어요.');
      }
      if (!r.ok)
        return this.sendBack(j, p, t, 'check', failLine(r.output) || '확인 명령이 실패했어요', `확인 명령(${command})이 실패했어. 네 변경 때문이면 고쳐. 네 변경과 상관없으면 고치지 말고 그렇다고 적어.\n${r.output.slice(-OUTPUT_MAX)}`);
      p.checked = { command, commit: await this.h.tip(t), alone: r.alone };
      if (!live()) return;
    }
    const { diff, files } = await this.h.diff(t);
    if (!live()) return;
    // The leader had nothing to add to the parts, and those have been reviewed.
    if (p === j.whole && !diff.trim()) return this.pass(j, p, undefined);
    const outside = p === j.whole || !p.files.length ? [] : files.filter((f) => !p.files.some((x) => within(place(x), place(f))));
    const since = reviewed(p) && p.seen ? await this.h.since(t, p.seen).catch(() => '') : '';
    p.seen = await this.h.tip(t);
    if (!live()) return;
    // Not the leader where there is somebody else: it decides about what they find. Then another company's AI before one
    // that is like the author, and of those the one that is here to review.
    const others = this.h.members().filter((x) => x.id !== p.agentId);
    const chosen = this.h.settings().reviewerId;
    const same = (x: AgentProfile) => alike(x, this.h.agent(p.agentId));
    const reviews = (x: AgentProfile) => onlyReviews(this.h.settings(), x.id);
    others.sort((a, b) => Number(b.id === chosen) - Number(a.id === chosen) || Number(a.id === leader) - Number(b.id === leader) || Number(same(a)) - Number(same(b)) || Number(reviews(b)) - Number(reviews(a)));
    let found: { by: string; text: string } | undefined;
    let why = '리뷰할 다른 AI가 없어서 리뷰는 건너뛰었어요';
    for (const r of others) {
      p.state = 'review';
      p.reviewer = r.id;
      this.save(j);
      try {
        const answer = await this.h.ask(r.id, t, reviewPrompt(j, p, same(r), diff, outside, t.clashed, since.trim() && since));
        if (!live()) return;
        if (isFine(answer)) return this.pass(j, p, r.id);
        found = { by: r.id, text: answer };
        break;
      } catch (e: any) {
        if (!live()) return;
        why = `리뷰를 하지 못했어요 (${this.name(r.id)}: ${lineOf(String(e?.message ?? e), 80)})`;
      }
    }
    if (!found) return this.pass(j, p, undefined, why);
    // About its own work the leader decides as it mends it (DECIDE). Only where it may not go back again is it asked first.
    const own = p.agentId === leader;
    if (found.by !== leader && (!own || (reviewed(p) && p.tries >= this.limit())) && this.h.agent(leader)) {
      p.state = 'judge';
      this.save(j);
      try {
        const answer = await this.h.ask(leader, t, judgePrompt(j, p, own, found.by, found.text, diff));
        if (!live()) return;
        if (isFine(answer)) {
          this.pass(j, p, found.by, LET_ALL_BE, own ? lineOf(found.text) : undefined);
          return;
        }
        found = { by: leader, text: answer };
      } catch {
        // The review itself goes back then.
        if (!live()) return;
      }
    }
    this.sendBack(j, p, t, found.by, lineOf(found.text), found.text);
  }

  private pass(j: Job, p: JobPart, reviewer: string | undefined, say?: string, left?: string): void {
    p.state = 'passed';
    p.reviewer = reviewer;
    if (left) letBe(p, [left]);
    this.over(p);
    p.say = say;
    p.by = undefined;
    this.next(j);
  }

  private sendBack(j: Job, p: JobPart, t: TaskInfo, by: string, say: string, all: string): void {
    if (p.tries >= this.limit()) return this.stuck(j, p, say, by, all);
    p.tries++;
    this.redo(j, p, t, by, say, all);
  }

  private redo(j: Job, p: JobPart, t: TaskInfo, by: string, say: string, all: string): void {
    Object.assign(p, { state: 'work', by, say, last: all, reviewer: undefined, asIs: undefined, ...(by === 'user' && { left: undefined }) });
    this.clock(j, true);
    this.save(j);
    // In line, not run here: a failure to put it there leaves the part waiting for the user.
    const run = this.h
      .again(t, all, asker(by))
      .catch((e) => {
        if (j.state === 'work' && p.state === 'work') this.stuck(j, p, lineOf(String(e?.message ?? e), 200), undefined, all);
      })
      .finally(() => this.starting.delete(run));
    this.starting.add(run);
  }

  private stuck(j: Job, p: JobPart, say: string, by?: string, all?: string): void {
    Object.assign(p, { state: 'stuck', say, by, last: all ?? p.last });
    this.over(p);
    this.next(j);
    if (j.state === 'work' && jobParts(j).some(partGoing)) this.tell(j, this.stuckText(j));
  }

  private stuckText(j: Job): string {
    const list = stuckParts(j);
    const parts = j.parts.filter((p) => p.state !== 'dropped');
    const p = list[0];
    const what = p === j.whole ? '합치는 일이' : `「${p.title}」 작업이`;
    const again = p.tries ? `${COUNT[p.tries] ?? p.tries} 번 다시 해도 ` : '';
    const first = p.by ? `${what} ${again}${p.by === 'check' ? '확인 명령을' : '리뷰를'} 통과하지 못했어요.` : `${what} 끝나지 못했어요.`;
    if (list.length > 1) return `작업 ${list.length}개가 막혔어요.`;
    const rest = parts.filter((x) => x !== p);
    if (p === j.whole || !rest.length) return first;
    return `${first} ${rest.every((x) => x.state === 'passed') ? '나머지는 끝났어요.' : '나머지는 계속하고 있어요.'}`;
  }

  /** What comes after a part has passed, got stuck or was left out. */
  private next(j: Job): void {
    if (j.state !== 'work') return this.save(j);
    const parts = j.parts.filter((p) => p.state !== 'dropped');
    if (!parts.length) {
      j.state = 'dropped';
      this.clock(j, false);
      return this.save(j);
    }
    const all = j.whole ? [...parts, j.whole] : parts;
    if (all.some(partGoing)) return this.save(j);
    if (all.some((p) => p.state === 'stuck')) {
      // It waits for the user: that is not time the job takes.
      this.clock(j, false);
      return this.tell(j, this.stuckText(j));
    }
    if (j.whole) return this.ready(j);
    j.whole = newPart({ title: '합쳐서 확인하기', agentId: this.leader(j), work: j.finish, done: '', files: [] });
    j.whole.state = 'work';
    this.clock(j, true);
    this.save(j);
    const whole = j.whole;
    this.step(j, whole, () => this.startAll(j, [whole]));
  }

  private ready(j: Job): void {
    const t = this.task(j.whole);
    j.state = 'ready';
    this.clock(j, false);
    j.size = sizeOf(t?.diffStat);
    // What the leader said came before the check or the review it did not pass: it may well say that all is fine.
    this.tell(j, j.whole?.asIs ? '통과하지 못한 채로 합쳐 둔 결과예요. 아직 프로젝트에는 넣지 않았어요.' : t?.summary?.trim() || '다 됐어요. 아직 프로젝트에는 넣지 않았어요.');
  }

  /** Says how it stands in the conversation, in the leader's name, and takes the card there: to the end, where the user looks. */
  private tell(j: Job, words: string): void {
    const seen = this.h.messages().filter((m) => !m.side);
    const m = seen.find((x) => x.job === j);
    if (m && m === seen.at(-1) && m.told) {
      m.text = words;
      return this.h.changed(m);
    }
    if (m) {
      m.job = undefined;
      this.h.changed(m);
    }
    this.h.add({ author: this.leader(j), kind: 'text', text: words, told: true, job: j, doneTs: Date.now() });
  }

  // ---- what the user decides on the card

  private stuckPart(j: Job, at: unknown): JobPart {
    const p = at === 'whole' ? j.whole : j.parts[Number(at)];
    if (j.state !== 'work' || p?.state !== 'stuck') throw new Error('이 작업은 이제 기다리고 있지 않아요');
    return p;
  }

  /** 「한 번 더 시키기」, or with `leader` 「리더가 직접 고치기」. */
  async again(id: string, at: unknown, leader = false): Promise<void> {
    const j = this.find(id);
    const p = this.stuckPart(j, at);
    const t = this.task(p);
    await this.act(async () => {
      if (leader && p.agentId !== this.leader(j)) {
        const was = p.agentId;
        p.agentId = this.leader(j);
        p.last = `@${was}가 하던 작업을 네가 넘겨받았어. 이 폴더에 지금까지 한 것이 있어.${p.last ? ` 남은 문제:\n${p.last}` : ' 이어서 끝내 줘.'}`;
        p.by = undefined;
        if (t) t.agentId = p.agentId;
      }
      this.clock(j, true);
      // Its work is done and nothing was found in it: a check that was stopped, or could not run. Only that is done again.
      if (t?.status === 'done' && !p.last && !p.unfit) {
        Object.assign(p, { state: 'review', say: undefined, by: undefined, reviewer: undefined });
        this.save(j);
        return this.step(j, p, (live) => this.examine(j, p, t, live));
      }
      if (t?.status === 'done' && !p.unfit) {
        p.tries++;
        return this.redo(j, p, t, p.by ?? 'user', p.say ?? '', p.last!);
      }
      await this.startAll(j, [p]);
      this.save(j);
    });
  }

  /** 「이 작업만 빼기」: the task stays in the 작업 tab, on its own, for the user to keep or discard. */
  skip(id: string, at: unknown): void {
    const j = this.find(id);
    const p = this.stuckPart(j, at);
    if (p === j.whole) throw new Error('합치는 일은 뺄 수 없어요');
    p.state = 'dropped';
    const t = this.task(p);
    if (t) {
      t.job = undefined;
      t.note = '나눠 맡긴 일에서 뺀 작업이에요. 필요 없으면 폐기해 주세요.';
      this.h.tasksChanged();
    }
    p.taskId = undefined;
    this.next(j);
  }

  /** 「이대로 보기」: the whole as it is, with what it did not pass. */
  asIs(id: string): void {
    const j = this.find(id);
    const p = this.stuckPart(j, 'whole');
    if (this.task(p)?.status !== 'done') throw new Error('합치는 일이 끝나지 않아서 볼 결과가 없어요');
    p.asIs = true;
    p.unfit = undefined;
    p.state = 'passed';
    p.reviewer = undefined;
    this.next(j);
  }

  async stop(id: string): Promise<void> {
    const j = this.find(id);
    if (j.state !== 'work') throw new Error('진행 중인 일이 아니에요');
    j.state = 'stopped';
    this.clock(j, false);
    this.save(j);
    await this.act(() => this.halt(j));
    this.save(j);
  }

  private halt(j: Job): Promise<unknown> {
    for (const p of jobParts(j)) {
      this.steps.delete(p);
      this.over(p);
    }
    return (this.halting = Promise.allSettled([...this.starting, ...jobParts(j).map((p) => this.task(p)).map((t) => t && this.h.halt(t))]));
  }

  /** The conversation is cleared or deleted: what is left goes on as tasks of their own, in the 작업 tab. */
  async leave(): Promise<void> {
    const ids = new Set<string>();
    for (const m of this.h.messages()) {
      const j = m.job;
      if (!j) continue;
      ids.add(j.id);
      if (!jobLive(j)) continue;
      const at = this.putting?.job === j ? this.putting : undefined;
      if (at?.late) await at.over;
      // The merge was on its way in, and is.
      if (!jobLive(j)) continue;
      j.state = 'dropped';
      await this.act(() => this.halt(j));
      await at?.over;
    }
    // Those of jobs that had ended as well: a task whose folder could not be cleared away is still there.
    if (ids.size) this.free(ids);
  }

  /** Tasks of these jobs belong to no card any more. */
  free(ids: Set<string>, note = '나눠 맡긴 일의 대화가 지워져서 따로 남은 작업이에요. 필요 없으면 폐기해 주세요.'): void {
    for (const t of this.h.tasks()) {
      if (!t.job || !ids.has(t.job.id) || t.status === 'merged' || t.status === 'discarded') continue;
      t.job = undefined;
      t.note = note;
    }
    this.h.tasksChanged();
  }

  async resume(id: string): Promise<void> {
    const j = this.find(id);
    if (j.state !== 'stopped' || this.resuming) throw new Error('멈춘 일이 아니에요');
    this.resuming = true;
    await this.act(async () => {
      // It stays stopped until all of it has: what still runs looks at that to give up.
      await this.halting.finally(() => (this.resuming = false));
      if ((j.state as Job['state']) !== 'stopped') return;
      j.state = 'work';
      j.note = undefined;
      this.clock(j, true);
      this.save(j);
      await this.startAll(j, jobParts(j).filter(partGoing));
      this.next(j);
    });
  }

  /** 「고쳐 달라고 하기」 on what is put together. */
  async change(id: string, words: string): Promise<void> {
    const j = this.find(id);
    const t = this.task(j.whole);
    if (j.state !== 'ready' || !t || t.stage) throw new Error('지금은 고쳐 달라고 할 수 없어요');
    const body = words.trim().slice(0, 20000);
    if (!body) throw new Error('고칠 내용을 적어 주세요');
    j.state = 'work';
    j.whole!.tries = 0;
    // Asked for now, what the leader let be in a part is no longer let be. The whole's own goes with the change (redo).
    for (const x of j.parts) x.left = x.left?.split('\n').filter((l) => !body.includes(l)).join('\n') || undefined;
    this.redo(j, j.whole!, t, 'user', lineOf(body), body);
  }

  /** 「프로젝트에 합치기」. False when the project has moved on and the leader has to make it fit first. */
  async merge(id: string, opts: { dropUncommitted?: boolean } = {}): Promise<boolean> {
    const j = this.find(id);
    const p = j.whole!;
    const t = this.task(p);
    if (j.state !== 'ready' || !t || t.status !== 'done') throw new Error('아직 합칠 수 없어요');
    if (this.acting) throw new Error('다른 일을 처리하는 중이에요. 잠시 뒤에 다시 해 주세요.');
    const at: { job: Job; late: boolean; over: Promise<unknown> } = { job: j, late: false, over: Promise.resolve() };
    // Thrown away, or sent back for a change, while a step of this ran: nothing goes in. Asked after every step.
    const still = () => {
      if (j.state !== 'ready') throw new Error(j.state === 'dropped' ? '버려서 합치지 않았어요' : '그사이 바뀌어서 합치지 않았어요. 카드를 봐 주세요.');
    };
    const run = this.act(async () => {
      const mine = new Set(await this.h.files(t));
      const clash = (await this.h.dirty()).filter((f) => mine.has(f));
      still();
      if (clash.length) throw new Error(`프로젝트에 커밋하지 않은 수정이 있는 파일이 겹쳐요: ${clash.slice(0, 5).join(', ')}${clash.length > 5 ? ' …' : ''}. 「변경」 탭에서 커밋하거나 되돌린 뒤에 합쳐 주세요.`);
      // What goes in has the project's latest commit in it, and has passed the check command as it is now. Both may change
      // while the other is seen to.
      let took: string | undefined;
      for (let n = 0; ; n++) {
        const head = await this.h.head();
        still();
        const moved = head !== t.baseCommit && head !== took;
        if (moved) {
          const fits = await this.h.latest(t);
          if (!fits) {
            j.state = 'work';
            Object.assign(p, { state: 'work', by: undefined, last: undefined, say: FITTING, asIs: undefined, tries: 0, unfit: true });
            this.clock(j, true);
            this.save(j);
            return false;
          }
          took = head;
        }
        const command = this.h.settings().hooks?.check;
        const commit = await this.h.tip(t);
        still();
        // Changes that are let go of now may have been what made it pass.
        const beside = !!command && !!opts.dropUncommitted && !p.checked?.alone && (await this.h.edited(t));
        still();
        const passed = !command || p.asIs || (p.checked?.command === command && !!commit && p.checked.commit === commit && !beside);
        if (passed && !moved) {
          // While it waits in line another merge may go in: what was checked is not what this would make then.
          if (await this.h.merge(t, { ...opts, head }, () => (still(), (at.late = true)))) break;
          still();
          if (n < 5) continue;
        }
        if (n >= 5) throw new Error('합치는 사이에 프로젝트가 계속 바뀌어서 합치지 않았어요. 잠시 뒤에 다시 해 주세요.');
        if (passed) continue;
        const r = await this.h.check(t, command);
        still();
        if (r.stopped) throw new Error('확인을 멈춰서 합치지 않았어요');
        if (!r.ok) {
          j.state = 'work';
          p.tries = 0;
          this.sendBack(j, p, t, 'check', failLine(r.output) || '확인 명령이 실패했어요', `${took ? '프로젝트의 최신 커밋을 받아들였더니' : '프로젝트에 합치기 전에 돌린'} 확인 명령(${command})이 실패했어. 고쳐 줘.\n${r.output.slice(-OUTPUT_MAX)}`);
          return false;
        }
        p.checked = { command, commit, alone: r.alone };
      }
      j.state = 'merged';
      this.save(j);
      // Said before anything else is waited for: the command after a merge runs already, and tells when it is done.
      const s = j.size;
      this.h.say(`「${j.title}」 결과를 프로젝트에 합쳤어요.${s ? ` 파일 ${s.files}개, ${s.added}줄 추가, ${s.removed}줄 삭제.` : ''}`);
      await this.tidy();
      return true;
    });
    at.over = run.catch(() => undefined);
    this.putting = at;
    try {
      return await run;
    } catch (e) {
      // A step that was cut short says so in its own words; why it was is what the user needs.
      if ((j.state as Job['state']) === 'dropped') still();
      throw e;
    } finally {
      if (this.putting === at) this.putting = undefined;
    }
  }

  /** 「취소」 of a plan, 「모두 취소」 and 「버리기」: everything it made goes. */
  async drop(id: string): Promise<void> {
    const j = this.find(id);
    if (!jobLive(j)) throw new Error('이미 끝난 일이에요');
    const at = this.putting?.job === j ? this.putting : undefined;
    if (at?.late) throw new Error('이미 프로젝트에 합치고 있어서 버릴 수 없어요');
    j.state = 'dropped';
    this.clock(j, false);
    this.save(j);
    await this.act(async () => {
      await this.halt(j);
      // A merge under way gives up at its next step, and holds the folder until then.
      await at?.over;
      const left: string[] = [];
      for (const p of jobParts(j)) {
        const t = this.task(p);
        if (!t || t.status === 'discarded' || t.status === 'merged') continue;
        await this.h.discard(t).catch(() => {
          // It goes on as a task of its own, so that it can still be discarded in the tab.
          t.job = undefined;
          left.push(t.id);
        });
      }
      if (left.length) j.note = `작업 #${left.join(', #')}은 폴더를 지우지 못해서 작업 탭에 남겨 뒀어요.`;
    });
    this.save(j);
  }
}

// What goes on in a conversation right now, in few words: what the session map shows of it. Made from the room alone, so the
// window can tell it of the open session, and the server of the others.
import { jobLive, jobParts, plain, stuckParts } from './jobs';
import { listens, type ChatMessage, type Job, type JobPart, type RoomSnapshot } from './types';

/** work: a turn or a task of its own runs. wait: it asked the user something. error: its last turn failed. rest: none of these. */
export type Doing = 'work' | 'wait' | 'error' | 'rest';

/** What waits for the user, the most urgent kind first: 기다리는 일 leads through them in this order. */
export const WAITS = ['careful', 'command', 'question', 'stuck', 'ready', 'plan'] as const;
export type WaitKind = (typeof WAITS)[number];

export interface SessionNow {
  /** Only those that do something. */
  agents: Record<string, { doing: Doing; note?: string; /** The agent it asks, or whose work it reviews. */ with?: string }>;
  /** `wants`: what the agent is about to do, as its card says it (「파일을 지우려고 해요」). */
  wait?: { kind: WaitKind; agentId?: string; text: string; wants?: string };
  /** The goal the leader split, while it is under way: which step it is in (계획, 작업, 확인, 합치기) and where its parts are. */
  job?: { step: number; leaderId: string; done: number; parts: { agentId: string; title: string; at: number }[]; stopped?: boolean };
  /** Its agent waits until another session, this one, has changed its files. */
  after?: string;
  /** Agents that only listen. */
  quiet?: string[];
}

/** A list item: the choices a question offers come after it. */
const ITEM = /^(?:[-*•]|\d{1,2}[.)])\s/;
/** A heading may ask too ("왜 그랬나요?"), and the list under it is the answer. */
const HEADING = /^(?:#|\*\*.*\*\*:?$)/;
const QUESTION = /[?？][)\]"'”’」』\s]*(?:\([^()]*\))?$/;
/** Not "알려 주세요": that ends many an answer that asks nothing ("문제가 있으면 알려 주세요"). */
const CHOOSE = /(?:골라|선택해|정해|답해)\s?(?:줘|주세요|주십시오|주시겠어요)[.!]*$/;

/** The line an answer asks the user something with, when it ends so: with a question, the choices it lists, or 「골라 주세요」. */
export function asksWith(text: string): string | undefined {
  const lines = text.trim().split('\n').map((l) => l.trim()).filter(Boolean);
  let i = lines.length - 1;
  while (i > 0 && ITEM.test(lines[i])) i--;
  // Nothing but a list, or an answer in points under its heading.
  if (i < 0 || (i < lines.length - 1 && HEADING.test(lines[i]))) i = lines.length - 1;
  const line = plain(lines[i] ?? '').trim();
  return QUESTION.test(line) || CHOOSE.test(line) ? line : undefined;
}

/** Whether an answer that ended in an error can be asked for again: nothing was said to its agent, or by it, since. */
export function canRetry(messages: readonly ChatMessage[], m: ChatMessage): boolean {
  if (m.kind !== 'error' || m.streaming || m.author === 'user' || m.author === 'system' || m.side || m.taskId || m.review || m.askedBy) return false;
  return !messages.slice(messages.indexOf(m) + 1).some((x) => !x.side && (x.author === 'user' || x.author === m.author));
}

/**
 * The answer whose proposal the user is to see now: the last one, with nobody at work any more. Not while a card waits: a
 * command to allow, or a job, asks for something else. Nor that of an agent that has left: the reply would go to another.
 */
export function proposing(room: RoomSnapshot): ChatMessage | undefined {
  const last = room.messages.findLast((m) => !m.side && m.kind !== 'system');
  if (!last?.next || last.streaming || !room.settings.memberIds.includes(last.author) || room.activeAgentId || room.queue.length || room.asking || room.permissions.length) return undefined;
  return last.job || room.messages.some((m) => m.job && jobLive(m.job)) ? undefined : last;
}

/** What the card of an answer's proposal asks; none when that is for the message box. */
export const cardAsks = (m: ChatMessage | undefined): string | undefined =>
  m?.next?.ask ? plain(m.next.ask) : m?.next && m.next.say.length > 1 ? '어떻게 할까요?' : undefined;

const jobStep = (j: Job): number => (j.state === 'plan' ? 0 : j.state === 'ready' ? 3 : j.whole ? 2 : 1);
const partStep = (j: Job, p: JobPart): number => (j.state === 'plan' ? 0 : j.state === 'ready' ? 3 : p.state === 'passed' ? (j.whole ? 2 : 3) : p.state === 'todo' ? 0 : p.state === 'work' || p.state === 'stuck' ? 1 : 2);

export function nowOf(room: RoomSnapshot): SessionNow {
  const agents: SessionNow['agents'] = {};
  const now: SessionNow = { agents };
  const own = room.messages.filter((m) => !m.side);
  const last = own.findLast((m) => m.kind !== 'system');

  if (last?.kind === 'error' && last.author !== 'system') agents[last.author] = { doing: 'error', note: '오류로 멈췄어요' };
  // A stage: the app checks or merges it.
  for (const t of room.tasks) if ((t.status === 'running' || t.stage) && t.session === room.sessionId) agents[t.agentId] = { doing: 'work', note: t.title };
  if (room.activeAgentId) agents[room.activeAgentId] = { doing: 'work', note: room.step === 'files' ? '다른 세션이 파일을 다 고치기를 기다려요' : '답하고 있어요' };
  if (room.step === 'files') now.after = room.waitsFor ?? '';
  if (room.asking) {
    agents[room.asking.from] = { doing: 'work', note: '다른 AI에게 묻고 있어요', with: room.asking.to };
    agents[room.asking.to] = { doing: 'work', note: '다른 AI의 질문에 답하고 있어요' };
  }

  const job = own.findLast((m) => m.job)?.job;
  if (job && (job.state === 'plan' || job.state === 'work' || job.state === 'stopped' || job.state === 'ready')) {
    const parts = job.parts.filter((p) => p.state !== 'dropped');
    now.job = { step: jobStep(job), leaderId: job.leaderId, done: parts.filter((p) => p.state === 'passed').length, parts: parts.map((p) => ({ agentId: p.agentId, title: p.title, at: partStep(job, p) })), ...(job.state === 'stopped' && { stopped: true }) };
    if (job.state === 'work')
      for (const p of jobParts(job)) {
        if (p.reviewer && p.state === 'review') agents[p.reviewer] = { doing: 'work', note: `「${p.title}」 리뷰`, ...(p.reviewer !== p.agentId && { with: p.agentId }) };
        if (p.state === 'judge') agents[job.leaderId] = { doing: 'work', note: `「${p.title}」 리뷰를 보고 정해요` };
      }
    const stuck = stuckParts(job)[0];
    if (stuck) now.wait = { kind: 'stuck', agentId: stuck.agentId, text: `「${stuck.title}」에서 막혔어요` };
    else if (job.state === 'ready') now.wait = { kind: 'ready', agentId: job.leaderId, text: '결과를 보고 합칠지 정해 주세요' };
    else if (job.state === 'plan') now.wait = { kind: 'plan', agentId: job.leaderId, text: '계획을 보고 시작해 주세요' };
  }

  // An answer that ends in a question, with nobody at work any more. What the leader says to a job's card ("시작을 눌러 줄래?") is
  // no question of its own: the card asks, and once it was answered nobody waits.
  if (!now.wait && last && !last.job && last.author !== 'user' && last.kind === 'text' && !last.streaming && !Object.keys(agents).length && !room.queue.length) {
    const line = (!last.next?.ask && asksWith(last.text)) || cardAsks(last);
    if (line) now.wait = { kind: 'question', agentId: last.author, text: line };
  }
  const ask = room.permissions.find((p) => p.careful) ?? room.permissions[0];
  if (ask) now.wait = { kind: ask.careful ? 'careful' : 'command', agentId: ask.agentId, text: ask.about ?? ask.title, ...(ask.wants && { wants: ask.wants }) };
  for (const p of room.permissions) agents[p.agentId] = { doing: 'wait', note: p.about ?? p.title };
  if (now.wait?.agentId) agents[now.wait.agentId] = { doing: 'wait', note: now.wait.text };

  const quiet = room.settings.memberIds.filter((id) => listens(room.settings, id));
  if (quiet.length) now.quiet = quiet;
  return now;
}

/** What stays of it when nothing runs in the session any more: what the user was asked or told, for as long as it isn't opened again. */
export function leftOf(now: SessionNow): SessionNow | undefined {
  const wait = now.wait && now.wait.kind !== 'careful' && now.wait.kind !== 'command' ? now.wait : undefined;
  const agents = Object.fromEntries(Object.entries(now.agents).filter(([id, a]) => a.doing === 'error' || (a.doing === 'wait' && id === wait?.agentId)));
  // A job under way stops with the app, and says so when its session is opened.
  const job = now.job && (wait?.kind === 'plan' || wait?.kind === 'ready' ? now.job : { ...now.job, stopped: true });
  if (!wait && !job && !Object.keys(agents).length) return undefined;
  return { agents, ...(wait && { wait }), ...(job && { job }) };
}

/** How long nobody has to have used a session for it to be an old one: a weekend is not long enough for that. */
const OLD = 3 * 24 * 60 * 60 * 1000;
/** Whether nobody has used it for days, and nothing goes on in it. A question left so long is no longer waited for; a command or a job is. */
export const isOld = (x: { updatedAt: number }, now: SessionNow | undefined): boolean =>
  Date.now() - x.updatedAt > OLD && (!now?.wait || now.wait.kind === 'question') && !Object.values(now?.agents ?? {}).some((a) => a.doing === 'work');

/** The old sessions of a folder, the latest first. The one used last is never among them: a folder is not left without any. */
export const oldOf = <T extends { updatedAt: number }>(list: readonly T[], old: (x: T) => boolean): T[] => [...list].sort((a, b) => b.updatedAt - a.updatedAt).filter((x, i) => i > 0 && old(x));

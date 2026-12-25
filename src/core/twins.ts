// The same AI once more in a session ("Claude 2"): with a model of its own, to look at the first one's work with fresh
// eyes or to share it. It belongs to that session, which keeps only what is its own; the rest is the AI it is one more of.
import { providerOf } from './providers';
import type { AgentProfile, RoomSettings } from './types';

export interface Twin {
  /** The call name of its AI and a number: claude-2. */
  id: string;
  model?: string;
  effort?: string;
  /** It only reviews what the others change, and gives its opinion when it is called. */
  review?: boolean;
}

/** Of one AI, in one session. */
export const MAX_SAME = 3;
const TWIN = /^(.+)-([2-9])$/;

/** A lighter or a deeper shade of its AI's colour, so that robots and names can be told apart. */
function shade(color: string, n: number): string {
  const rgb = /^#([\da-f]{2})([\da-f]{2})([\da-f]{2})$/i.exec(color)?.slice(1).map((x) => parseInt(x, 16));
  if (!rgb) return color;
  const [to, by] = n % 2 ? [20, 0.32] : [255, 0.5];
  return `#${rgb.map((x) => Math.round(x + (to - x) * by).toString(16).padStart(2, '0')).join('')}`;
}

function asTwin(base: AgentProfile, id: string, t?: Omit<Twin, 'id'>): AgentProfile {
  const n = Number(TWIN.exec(id)![2]);
  return { ...base, id, name: `${base.name} ${n}`, color: shade(base.color, n), model: t?.model ?? (base.driver === 'api' ? base.model : undefined), effort: t?.effort, note: undefined, of: base.id };
}

/** The connected AIs, each with those of the session that are one more of it. */
export function withTwins(profiles: AgentProfile[], twins: readonly Twin[] | undefined): AgentProfile[] {
  if (!twins?.length) return profiles;
  // A call name of the user's own making counts first.
  const more = twins.filter((t) => !profiles.some((p) => p.id === t.id));
  return profiles.flatMap((p) => [p, ...more.filter((t) => TWIN.exec(t.id)?.[1] === p.id).map((t) => asTwin(p, t.id, t))]);
}

/**
 * An AI by its call name, also one more of an AI that is in another session or has left this one: for its name, and
 * with what it had of its own (`was`) to go on with its work. Such a call name may also be that of a deleted AI.
 */
export function agentBy(profiles: readonly AgentProfile[], id: string | undefined, was?: Omit<Twin, 'id'>): AgentProfile | undefined {
  const own = profiles.find((p) => p.id === id);
  if (own || !id) return own;
  const base = profiles.find((p) => p.id === TWIN.exec(id)?.[1]);
  return base && asTwin(base, id, was);
}

/** Which of its AI it is, for one that is one more of it. */
export const nth = (p: AgentProfile | undefined): number | undefined => (p?.of ? Number(TWIN.exec(p.id)?.[2]) : undefined);

/** The call name for one more of an AI; undefined when the session has as many as it may. */
export function twinId(profiles: AgentProfile[], twins: readonly Twin[] | undefined, of: string): string | undefined {
  const mine = (twins ?? []).filter((t) => TWIN.exec(t.id)?.[1] === of);
  if (mine.length >= MAX_SAME - 1) return undefined;
  return [2, 3, 4, 5, 6, 7, 8, 9].map((n) => `${of}-${n}`).find((id) => ![...profiles, ...mine].some((x) => x.id === id));
}

/** Whether it takes part only to review. */
export const onlyReviews = (s: Pick<RoomSettings, 'twins'>, id: string): boolean => !!s.twins?.some((t) => t.id === id && t.review);

/** Whether two are the same company's: they tend to overlook the same things. */
export const alike = (a: AgentProfile | undefined, b: AgentProfile | undefined): boolean => !!a && !!b && ((a.of ?? a.id) === (b.of ?? b.id) || (!!providerOf(a) && providerOf(a) === providerOf(b)));

/** The settings a new session begins with: those that are one more of an AI stay where they were put. */
export function withoutTwins(s: RoomSettings): RoomSettings {
  if (!s.twins?.length) return s;
  const but = (ids: string[] = []) => ids.filter((id) => !s.twins!.some((t) => t.id === id));
  const one = (id?: string) => (id && but([id]).length ? id : undefined);
  return { ...s, twins: undefined, memberIds: but(s.memberIds), executorIds: but(s.executorIds), listenerIds: but(s.listenerIds), leaderId: one(s.leaderId), reviewerId: one(s.reviewerId) };
}

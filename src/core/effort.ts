// How hard a model thinks before it answers. Some agents take that apart from the model (Claude); others have it in the
// name of the model, with an entry for each ("6.3 Astra (high)"). The user picks the two apart either way.
import type { AgentProfile } from './types';

/** A model as its agent lists it. `efforts`: how hard it can think, the least first; missing where that isn't known. */
export interface ModelEntry {
  id: string;
  name: string;
  efforts?: string[];
}

/** A model to choose. `efforts`: what can be chosen for it, '' for its own default. */
export interface ModelChoice {
  id: string;
  name: string;
  efforts: string[];
  /** The entry for each effort, where the agent has it in the model's name. */
  at?: Record<string, string>;
}

const LEVELS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
const NAMES: Record<string, string> = { '': '기본', none: '없음', minimal: '최소', low: '낮음', medium: '보통', high: '높음', xhigh: '매우 높음', max: '최대', ultra: '울트라' };
export const effortName = (x: string): string => NAMES[x] ?? x[0].toUpperCase() + x.slice(1);
const rank = (x: string): number => (x ? LEVELS.indexOf(x) + 1 || LEVELS.length + 1 : 0);

/** What a level is where a model doesn't have it: the next one below, else its lowest. '' (its default) when it has none. */
export function nearest(want: string | undefined, levels: readonly string[]): string {
  if (!want || levels.includes(want)) return want ?? '';
  const own = levels.filter(Boolean);
  return own.filter((x) => rank(x) < rank(want)).at(-1) ?? own[0] ?? '';
}

/** What a Claude model takes, by its name (its agent says it only of the model in use). */
export function claudeEfforts(model: string): string[] {
  if (/claude-[123]\b|haiku-4|sonnet-4-([05]\b|2\d{7})|opus-4-([01]\b|2\d{7})/.test(model)) return [];
  if (/opus-4-5/.test(model)) return ['low', 'medium', 'high'];
  if (/(opus|sonnet)-4-6/.test(model)) return ['low', 'medium', 'high', 'max'];
  return ['low', 'medium', 'high', 'xhigh', 'max'];
}

type Kind = Pick<AgentProfile, 'driver' | 'command' | 'apiFormat'>;
const ofClaude = (p: Kind): boolean => (p.driver === 'api' ? p.apiFormat === 'anthropic' : !!p.command?.startsWith('$claude'));

/** The models of a list, each once. */
export function modelChoices(p: Kind, list: readonly ModelEntry[]): ModelChoice[] {
  const out = new Map<string, ModelChoice>();
  for (const m of list) {
    const [, name, said] = /^(.*\S) \(([a-z]+)\)$/i.exec(m.name) ?? [];
    const level = said?.toLowerCase();
    // gpt-6.3-astra[high], which is also taken without it; gemini-4-neon-high.
    const inside = !!level && m.id.endsWith(`[${level}]`);
    const id = inside ? m.id.slice(0, -level.length - 2) : level && LEVELS.includes(level) && m.id.endsWith(`-${level}`) ? m.id.slice(0, -level.length - 1) : undefined;
    if (!id) {
      const efforts = m.efforts ?? (ofClaude(p) ? claudeEfforts(m.id) : []);
      out.set(m.id, { id: m.id, name: m.name, efforts: efforts.length ? ['', ...efforts] : [] });
      continue;
    }
    const c = out.get(id) ?? { id, name, efforts: [], at: inside ? { '': id } : {} };
    c.at = { ...c.at, [level!]: m.id };
    c.efforts = Object.keys(c.at).sort((a, b) => rank(a) - rank(b));
    out.set(id, c);
  }
  return [...out.values()];
}

/** What the user can choose for an agent, what is chosen, and what each other choice would save. */
export function modelPick(p: Kind & Pick<AgentProfile, 'model' | 'effort'>, list: readonly ModelEntry[]) {
  const choices = modelChoices(p, list);
  const cli = p.driver === 'acp';
  // Claude lists its default as a model of its own, which is what choosing none gives.
  const own = cli ? choices.find((c) => c.id === 'default') : undefined;
  const now = p.model ? choices.find((c) => c.id === p.model || Object.values(c.at ?? {}).includes(p.model!)) : own;
  // Codex takes an effort for its default model as well, whichever that is.
  const any = cli && !p.model ? [...new Set(choices.flatMap((c) => (c.at?.[''] ? c.efforts : [])))].filter((x) => !x || LEVELS.includes(x)).sort((a, b) => rank(a) - rank(b)) : [];
  const efforts = now?.efforts ?? (ofClaude(p) && (p.model || cli) ? ['', ...claudeEfforts(p.model ?? '')] : any);
  const effort = now?.at ? (Object.keys(now.at).find((k) => now.at![k] === p.model) ?? '') : nearest(p.effort, efforts);
  const save = (c: ModelChoice | undefined, model: string, want: string) => {
    if (!c?.at) return { model, effort: want };
    const level = nearest(want, c.efforts);
    return { model: c.at[level] ?? c.at.medium ?? Object.values(c.at)[0], effort: '' };
  };
  return {
    models: [
      ...(cli ? [{ id: '', name: '기본 모델' }] : []),
      ...(p.model && !now ? [{ id: p.model, name: p.model }] : []),
      ...choices.filter((c) => c !== own).map(({ id, name }) => ({ id, name })),
    ],
    model: now === own ? '' : (now?.id ?? p.model ?? ''),
    efforts: efforts.length > 1 ? efforts.map((id) => ({ id, name: effortName(id) })) : [],
    effort,
    /** Another model thinks as hard as this one does, as far as it can. */
    withModel: (id: string) => save(choices.find((c) => c.id === id), id, now?.at ? effort : (p.effort ?? '')),
    withEffort: (x: string) => save(now, p.model ?? '', x),
  };
}

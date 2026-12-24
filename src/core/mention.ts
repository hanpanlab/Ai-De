// Who a text calls with "@": an AI by its call name (its id) or by the name the user sees, or all of them.
import type { AgentProfile } from './types';

type Named = Pick<AgentProfile, 'id' | 'name'>;

/** One "@" that calls somebody. `end`: where the name ends. `ids`: more than one where they share the name. */
export interface Call {
  at: number;
  end: number;
  ids: string[];
  /** @all, @모두, @전원. */
  all?: boolean;
  /** Whether those it names are among `here`. */
  here: boolean;
}

const EVERYONE = ['all', '모두', '전원'];
const WORD = /[A-Za-z0-9_-]/;
/** What may follow a name that ends in a number of its own ("Claude 2"): "@Claude 2개만" is said to Claude. */
const AFTER_NUMBER = /^(?:$|[^\p{L}\p{N}_-]|(?:에게|에겐|한테|께|이랑|랑|하고|와|과|이가|가(?!지)|은|는|을|를|의|도|만|야|아|님)(?![\p{L}\p{N}]))/u;

/** The name as it stands there: 2 written just so, 1 in other capitals, 0 not. A name in Korean ends by itself, since what follows is usually a particle ("@모두에게"). */
function reads(text: string, from: number, name: string): 0 | 1 | 2 {
  if (!name) return 0;
  const said = text.slice(from, from + name.length);
  if (said.toLowerCase() !== name.toLowerCase()) return 0;
  if (WORD.test(name.at(-1)!) && WORD.test(text[from + name.length] ?? '')) return 0;
  if (/ \d+$/.test(name) && !AFTER_NUMBER.test(text.slice(from + name.length, from + name.length + 4))) return 0;
  return said === name ? 2 : 1;
}

/**
 * Whom the "@" at `at` calls. The longest name counts ("GPT (API)" before "GPT"); then one of `here` before one of `others`,
 * one written just so before one in other capitals, and a call name before a shown one.
 */
export function callAt(text: string, at: number, here: readonly Named[], others: readonly Named[] = [], all = false): Call | undefined {
  if (text[at] !== '@') return undefined;
  let best: { rank: number[]; call: Call } | undefined;
  const offer = (name: string, ids: string[], more: number[], call: Partial<Call>) => {
    const how = reads(text, at + 1, name);
    if (!how) return;
    const rank = [name.length, more[0], how, more[1]];
    const i = best ? rank.findIndex((x, k) => x !== best!.rank[k]) : 0;
    if (best && i < 0) for (const id of ids) best.call.ids.includes(id) || best.call.ids.push(id);
    else if (!best || rank[i] > best.rank[i]) best = { rank, call: { at, end: at + 1 + name.length, ids, here: true, ...call } };
  };
  if (all) for (const word of EVERYONE) offer(word, here.map((p) => p.id), [2, 1], { all: true });
  for (const [list, is] of [[here, true], [others, false]] as const)
    for (const p of list) {
      offer(p.id, [p.id], [Number(is), 1], { here: is });
      offer(p.name.trim(), [p.id], [Number(is), 0], { here: is });
    }
  return best?.call;
}

/** All of them in a text. An "@" inside a word ("me@example.com") is none. */
export function callsIn(text: string, here: readonly Named[], others: readonly Named[] = [], all = false): Call[] {
  const out: Call[] = [];
  for (let i = text.indexOf('@'); i >= 0; i = text.indexOf('@', i + 1)) {
    if (i && /[\w@]/.test(text[i - 1])) continue;
    const call = callAt(text, i, here, others, all);
    if (call) out.push(call);
  }
  return out;
}

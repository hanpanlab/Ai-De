// What this window holds that is saved nowhere yet: asked about before the window closes or reloads itself.
import { useEffect } from 'react';

const KEPT = 'ai-de.drafts';

/** What the user is writing in the chat, a commit message, a task (see useDraft). A reload of the page keeps it. */
export const drafts = new Map<string, unknown>(restore());

function restore(): [string, unknown][] {
  try {
    const kept = sessionStorage.getItem(KEPT);
    sessionStorage.removeItem(KEPT);
    return kept ? JSON.parse(kept) : [];
  } catch {
    return [];
  }
}

/** What editors that are there now hold, as the drafts they would leave: a reload of the page takes them away without a word. */
export const inEditors = new Set<() => [string, unknown] | undefined>();

window.addEventListener('pagehide', () => {
  try {
    const open = [...inEditors].map((e) => e()).filter((x) => x !== undefined);
    // A picture still on its way to the server has nobody waiting for it after the reload.
    const list = [...new Map([...drafts, ...open])].map(([k, v]) => [k, k.endsWith(':atts') ? (v as { pending?: boolean }[]).filter((a) => !a.pending) : v]);
    if (list.length) sessionStorage.setItem(KEPT, JSON.stringify(list));
  } catch {
    /* too much for the browser to keep */
  }
});

/** Settings windows with changes in them, by what they are called. */
const forms = new Map<object, string>();

export function useUnsaved(what: string, changed: boolean): void {
  useEffect(() => {
    if (!changed) return;
    const me = {};
    forms.set(me, what);
    return () => void forms.delete(me);
  }, [what, changed]);
}

export const unsavedForms = (): string[] => [...forms.values()];

/** Something is written and not sent: more than `over` letters of it, or comments on a change. */
export function drafted(over = 0): boolean {
  return [...drafts].some(([k, v]) => (typeof v === 'string' ? v.trim().length > over : k.endsWith(':comments') && Array.isArray(v) && v.length > 0));
}

/** One of some length: a word or two is not worth a question. */
export const longDraft = (): boolean => drafted(20);

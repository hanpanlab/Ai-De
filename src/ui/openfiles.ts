// The files open in the right panel, for each project, and their edits that are saved nowhere yet. An editor is gone
// with the panel or when another project is open; its edits are kept here and are in it again when it is back.
import { useSyncExternalStore } from 'react';
import { closed, isUnder, moved, opened, restored, type OpenFiles } from './filetabs';
import type { Place } from './place';
import { drafts, inEditors } from './unsaved';

export interface KeptEdit {
  rel: string;
  text: string;
  /** The file as it was when they were made: saving asks if it has changed since. */
  mtimeMs: number;
}
/** They are drafts, so a reload of the page keeps them too. */
const EDIT = '\nedit';
const editKey = (project: string, rel: string) => `${project}${EDIT}\n${rel}`;
const kept = (project: string): [string, KeptEdit][] => [...drafts].filter(([k]) => k.startsWith(project + EDIT)) as [string, KeptEdit][];

/** Files with edits in an editor that is there now, by project and name. */
const edited = new Map<string, { project: string; rel: string }>();

const files = new Map<string, OpenFiles>();
const saved = (project: string) => `ai-de.tabs:${project}`;
let version = 0;
const listeners = new Set<() => void>();
const tell = () => {
  version++;
  for (const l of listeners) l();
};

function filesOf(project: string): OpenFiles {
  const was = files.get(project);
  if (was) return was;
  let o = restored(null);
  try {
    o = restored(JSON.parse(localStorage.getItem(saved(project)) ?? 'null'));
  } catch {
    /* unreadable: none are open */
  }
  // Edits never wait without a tab that shows them.
  for (const [, e] of kept(project)) if (!o.list.includes(e.rel)) o = opened(o, e.rel, () => true);
  files.set(project, o);
  return o;
}
function put(project: string, o: OpenFiles): void {
  files.set(project, o);
  try {
    localStorage.setItem(saved(project), JSON.stringify(o));
  } catch {
    /* they are open for this time only */
  }
  tell();
}

/** The open files of a project, the shown one first in `recent`. Drawn anew when they or their edits change. */
export function useOpenFiles(project: string | undefined): OpenFiles | undefined {
  useSyncExternalStore(
    (l) => (listeners.add(l), () => void listeners.delete(l)),
    () => version,
  );
  return project ? filesOf(project) : undefined;
}

const places = new Map<string, Place>();
/** Where the editor of a file is to go now. Told once: after that it is where the user left it. */
export function takePlace(project: string, rel: string): Place | undefined {
  const at = places.get(editKey(project, rel));
  places.delete(editKey(project, rel));
  return at;
}

export function showFile(project: string, rel: string, at?: Place): void {
  const now = opened(filesOf(project), rel, (x) => hasEdits(project, x));
  // By the name of its tab, which may have other capitals.
  if (at) places.set(editKey(project, now.recent[0]), at);
  put(project, now);
}
/** Closes a file, or all of a folder, and lets go of what was not saved: ask first. */
export function closeFiles(project: string, entry: string): void {
  for (const [k, e] of edited) if (e.project === project && isUnder(e.rel, entry)) edited.delete(k);
  for (const [k, e] of kept(project)) if (isUnder(e.rel, entry)) drafts.delete(k);
  places.delete(editKey(project, entry));
  put(project, closed(filesOf(project), entry));
}
export const renameFiles = (project: string, from: string, to: string): void => put(project, moved(filesOf(project), from, to));

/** Every file with edits that are saved nowhere. */
export const editedFiles = (): { project: string; rel: string }[] => [
  ...edited.values(),
  ...[...drafts].filter(([k]) => k.includes(EDIT)).map(([k, e]) => ({ project: k.slice(0, k.indexOf(EDIT)), rel: (e as KeptEdit).rel })),
];
/** Those of one project; with `entry`, only that file or what is in that folder. */
export const editedIn = (project: string | undefined, entry?: string): string[] =>
  editedFiles()
    .filter((e) => e.project === project && (entry === undefined || isUnder(e.rel, entry)))
    .map((e) => e.rel);
export const hasEdits = (project: string, rel: string): boolean => editedIn(project).includes(rel);

/** From its editor, while it is there. */
export function setEdited(project: string, rel: string, on: boolean): void {
  const k = editKey(project, rel);
  if (edited.has(k) === on) return;
  if (on) edited.set(k, { project, rel });
  else edited.delete(k);
  tell();
}
/** From an editor that goes: what was not saved in it stays here, unless the file was closed. */
export function keepEdits(project: string, e: KeptEdit): void {
  if (!edited.delete(editKey(project, e.rel))) return;
  drafts.set(editKey(project, e.rel), e);
  tell();
}
/** For as long as an editor is there: what is not saved in it is kept when the page is loaded again. */
export function watchEdits(project: string, now: () => KeptEdit | undefined): () => void {
  const entry = (): [string, unknown] | undefined => {
    const e = now();
    return e && [editKey(project, e.rel), e];
  };
  inEditors.add(entry);
  return () => void inEditors.delete(entry);
}
export const keptEdits = (project: string, rel: string): KeptEdit | undefined => kept(project).find(([, e]) => e.rel === rel)?.[1];
export function dropKept(project: string, rel: string): void {
  const had = kept(project).filter(([, e]) => e.rel === rel);
  for (const [k] of had) drafts.delete(k);
  if (had.length) tell();
}

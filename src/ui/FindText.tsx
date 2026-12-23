// Finds a text in the project's files, in the place of the file tree. A row opens its line in the editor beside or below,
// and the list stays for the next one.
import { useEffect, useRef, useState, type RefObject } from 'react';
import type { FoundLine, FoundText } from '../core/findtext';
import { MAX_FIND } from '../core/types';
import { call } from './api';
import { Icon } from './icons';
import { arrowKeys } from './Menu';
import { sendUiCommand, useApp, useFsVersion } from './util';

/** Asked for from elsewhere (a shortcut, quick open), maybe before the files are on the screen: they take it once they are. */
let asked: { text?: string } | undefined;
export function askFindText(text?: string): void {
  asked = { text: text?.slice(0, MAX_FIND) };
  sendUiCommand('find-text');
}
export function takeAsked(): { text?: string } | undefined {
  const a = asked;
  asked = undefined;
  return a;
}

/** Files were changed or are to be looked at anew: what was found may be old. */
const searches = new Set<() => void>();
export const findAgain = (): void => searches.forEach((again) => again());

/** What was found, and for which text: while the next is typed the last one still shows. */
interface Found {
  of: string;
  result: FoundText;
}
/** The last of it and the row that was opened. In a small window the list moves to the other side with the first file it opens. */
let kept: { project: string; found: Found; last: string } | undefined;
/** Where the keyboard was in it when it opened a file: there it is to be again if the list moved. */
let from: 'box' | 'row' | undefined;

let boxes = 0;

/** What the files have of it, looked up a moment after the last key and again when files may have changed. */
function useFound(project: string, query: string): { found: Found | null; error?: string } {
  const { state } = useApp();
  const [r, setR] = useState<{ found: Found | null; error?: string }>(() => ({ found: kept?.project === project && kept.found.of === query ? kept.found : null }));
  const [who] = useState(() => `${performance.timeOrigin}-${++boxes}`);
  const [nth, setNth] = useState(0);
  useEffect(() => {
    const again = () => setNth((n) => n + 1);
    searches.add(again);
    return () => void searches.delete(again);
  }, []);
  const fsVersion = useFsVersion();
  const tasks = state.room?.tasks.map((t) => t.status).join();
  useEffect(() => {
    if (!query.trim()) return setR({ found: null });
    let going = false;
    let gone = false;
    setR((was) => ({ found: was.found }));
    const t = window.setTimeout(() => {
      going = true;
      void call<FoundText | null>('fs.search', { query, who })
        .then(
          (result) => gone || !result || setR({ found: { of: query, result } }),
          (e) => gone || setR({ found: null, error: e?.message ?? String(e) }),
        )
        .finally(() => (going = false));
    }, 250);
    return () => {
      gone = true;
      window.clearTimeout(t);
      // Nobody waits for it: the server need not look on.
      if (going) void call('fs.search', { query: '', who }).catch(() => undefined);
    };
  }, [query, nth, fsVersion, tasks, state.room?.activeAgentId]);
  return r;
}

const CUT: Record<NonNullable<FoundText['cut']>, string> = {
  many: ' 많아서 여기까지만 보여요. 더 길게 적어 보세요.',
  slow: ' 오래 걸려서 여기까지만 찾았어요.',
  files: ' 파일이 많아서 일부만 찾았어요.',
};

export function FindText({ query, setQuery, box, onClose }: { query: string; setQuery: (q: string) => void; box: RefObject<HTMLInputElement | null>; onClose: () => void }) {
  const { state, openFile } = useApp();
  const project = state.room!.projectDir;
  const { found: now, error } = useFound(project, query);
  const found = now?.result;
  const [last, setLast] = useState(() => (kept?.project === project && kept.found === now ? kept!.last : ''));
  /** Enter was pressed for this text, whose lines are not there yet. */
  const [go, setGo] = useState<string>();
  const list = useRef<HTMLDivElement>(null);
  const open = (rel: string, l: FoundLine) => {
    const key = `${rel}:${l.line}`;
    setLast(key);
    kept = { project, found: now!, last: key };
    from = document.activeElement === box.current ? 'box' : 'row';
    window.setTimeout(() => (from = undefined), 1000);
    openFile(rel, l);
  };
  useEffect(() => {
    if (from === 'box') box.current?.focus();
    else if (from) list.current?.querySelector<HTMLElement>('.on')?.focus();
    from = undefined;
  }, []);
  useEffect(() => {
    if (go === undefined) return;
    const first = now?.of === query ? now.result.files[0] : undefined;
    if (go === query && !error && now?.of !== query) return;
    setGo(undefined);
    if (go === query && first) open(first.rel, first.lines[0]);
  }, [go, query, now, error]);
  const esc = (e: { key: string; preventDefault: () => void }) => {
    if (e.key !== 'Escape') return;
    e.preventDefault();
    onClose();
  };
  const says = error
    ? error
    : !found
      ? query.trim() && '찾는 중…'
      : !found.count
        ? `찾은 게 없어요.${found.cut ? CUT[found.cut] : ''}`
        : `파일 ${found.files.length}개에서 ${found.count}줄을 찾았어요.${found.cut ? CUT[found.cut] : ''}`;
  return (
    <>
      <div className="session-search">
        <input
          ref={box}
          className="inp"
          placeholder="파일 안에서 찾기"
          aria-label="파일 안에서 찾기"
          maxLength={MAX_FIND}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            // The Enter that ends a Korean letter opens nothing.
            if (e.nativeEvent.isComposing) return;
            esc(e);
            arrowKeys(e, list.current);
            if (e.key === 'Enter') setGo(query);
          }}
        />
      </div>
      <div
        ref={list}
        className="tree found"
        onKeyDown={(e) => {
          esc(e);
          arrowKeys(e, list.current);
        }}
      >
        <div className="hint" role="status">
          {says}
          {!!found?.big && ` 1MB가 넘는 파일 ${found.big}개는 뺐어요.`}
        </div>
        {found?.files.map((f) => {
          const cut = f.rel.lastIndexOf('/');
          return (
            <div key={f.rel} role="group" aria-label={f.rel}>
              <div className="found-file" title={f.rel}>
                <Icon name="file" size={14} />
                <b>{f.rel.slice(cut + 1)}</b>
                <span className="dir">{cut > 0 && f.rel.slice(0, cut)}</span>
                <span className="count">{f.lines.length + f.more}</span>
              </div>
              {f.lines.map((l) => (
                <button key={l.line} type="button" className={`found-line${last === `${f.rel}:${l.line}` ? ' on' : ''}`} onClick={() => open(f.rel, l)}>
                  <span className="n">{l.line}</span>
                  <span className="t">
                    {l.before}
                    <mark>{l.hit}</mark>
                    {l.after}
                  </span>
                </button>
              ))}
              {f.more > 0 && <div className="hint">이 파일에 {f.more}줄이 더 있어요.</div>}
            </div>
          );
        })}
      </div>
    </>
  );
}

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

let boxes = 0;

/** What the files have of it, looked up a moment after the last key and again when files may have changed. Not while it is not `shown`. */
function useFound(query: string, shown: boolean): { found: Found | null; error?: string } {
  const { state } = useApp();
  const [r, setR] = useState<{ found: Found | null; error?: string }>({ found: null });
  const [who] = useState(() => `${performance.timeOrigin}-${++boxes}`);
  const [nth, setNth] = useState(0);
  useEffect(() => {
    const again = () => setNth((n) => n + 1);
    searches.add(again);
    return () => void searches.delete(again);
  }, []);
  const fsVersion = useFsVersion();
  // An AI may have changed files once its turn or task is over, not when it begins.
  const turn = state.room?.activeAgentId;
  const turns = useRef({ last: turn, over: 0 });
  if (turns.current.last !== turn) turns.current = { last: turn, over: turns.current.over + (turns.current.last ? 1 : 0) };
  const tasksOver = state.room?.tasks.filter((t) => t.status !== 'running' && t.status !== 'queued').length;
  useEffect(() => {
    if (!query.trim()) return setR({ found: null });
    if (!shown) return;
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
  }, [query, shown, nth, fsVersion, turns.current.over, tasksOver]);
  return r;
}

const CUT: Record<NonNullable<FoundText['cut']>, string> = {
  many: ' 많아서 여기까지만 보여요. 더 길게 적어 보세요.',
  slow: ' 오래 걸려서 여기까지만 찾았어요.',
  files: ' 파일이 많아서 일부만 찾았어요.',
};

interface Props {
  query: string;
  setQuery: (q: string) => void;
  /** Not while another tab of the panel is before it. */
  shown: boolean;
  box: RefObject<HTMLInputElement | null>;
  onClose: () => void;
}

export function FindText({ query, setQuery, shown, box, onClose }: Props) {
  const { openFile } = useApp();
  const { found: now, error } = useFound(query, shown);
  const found = now?.result;
  /** What shows is of the text before. */
  const old = !!now && now.of !== query;
  const [last, setLast] = useState('');
  /** Enter was pressed for this text, whose lines are not there yet. */
  const [go, setGo] = useState<string>();
  const list = useRef<HTMLDivElement>(null);
  const open = (rel: string, l: FoundLine, focus = false) => {
    setLast(`${rel}:${l.line}`);
    openFile(rel, { ...l, focus });
  };
  useEffect(() => {
    if (go === undefined || (go === query && !error && now?.of !== query)) return;
    setGo(undefined);
    const first = go === query && now?.of === query ? now.result.files[0] : undefined;
    if (first) open(first.rel, first.lines[0]);
  }, [go, query, now, error]);
  /** The one row that Tab stops at: hundreds would lie between the box and the editor. The arrows go to the others. */
  const rows = found?.files.flatMap((f) => f.lines.map((l) => `${f.rel}:${l.line}`)) ?? [];
  const stop = rows.includes(last) ? last : rows[0];
  const esc = (e: { key: string; preventDefault: () => void }) => {
    if (e.key !== 'Escape') return;
    e.preventDefault();
    onClose();
  };
  const says = error
    ? error
    : !found || old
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
          // One who went on to something else wants no file opened over it.
          onBlur={() => setGo(undefined)}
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
          {!old && !!found?.big && ` 1MB가 넘는 파일 ${found.big}개는 뺐어요.`}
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
              {f.lines.map((l) => {
                const key = `${f.rel}:${l.line}`;
                return (
                  <button
                    key={l.line}
                    type="button"
                    className={`found-line${last === key ? ' on' : ''}`}
                    aria-current={last === key || undefined}
                    tabIndex={stop === key ? 0 : -1}
                    disabled={old}
                    // Enter on the open one goes on to the editor, as a double click does. (0: not from a mouse.)
                    onClick={(e) => open(f.rel, l, e.detail > 1 || (e.detail === 0 && last === key))}
                  >
                    <span className="n">{l.line}</span>
                    <span className="t">
                      {l.before}
                      <mark>{l.hit}</mark>
                      {l.after}
                    </span>
                  </button>
                );
              })}
              {f.more > 0 && <div className="hint">이 파일에 {f.more}줄이 더 있어요.</div>}
            </div>
          );
        })}
      </div>
    </>
  );
}

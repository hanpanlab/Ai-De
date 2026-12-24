// Talks to the local Ai-De server. The per-launch token arrives in the URL fragment and is kept in sessionStorage.

function readToken(): string {
  const fromHash = new URLSearchParams(location.hash.slice(1)).get('t');
  if (fromHash) {
    sessionStorage.setItem('ai-de-token', fromHash);
    history.replaceState(null, '', location.pathname);
    return fromHash;
  }
  return sessionStorage.getItem('ai-de-token') ?? '';
}

export const token = readToken();

// A relaunch reuses this window with a new token in the fragment. A fragment change doesn't reload the page, so reload here.
window.addEventListener('hashchange', () => {
  if (new URLSearchParams(location.hash.slice(1)).get('t')) location.reload();
});

/** Actions after which the server opens another program's window (Explorer, the editor, the updater, a login's browser). */
const OUTSIDE = new Set(['fs.reveal', 'fs.openInCode', 'plugins.openDir', 'update.apply', 'task.reveal', 'agents.login', 'log.open']);

/** One request, with what the server said to it. */
async function send(action: string, body: Record<string, unknown>): Promise<any> {
  let r: Response;
  let j: any;
  try {
    r = await fetch(`/api/${action}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-ai-de-token': token, 'x-ai-de-later': '1' },
      body: JSON.stringify(body),
    });
    if (r.status !== 401) j = await r.json();
  } catch {
    // The browser's own words for it ("Failed to fetch") tell the user nothing.
    throw Object.assign(new Error('Ai-De 서버에 연결하지 못했어요. 잠시 뒤에 다시 해 보고, 계속 안 되면 창을 닫고 다시 실행해 주세요.'), { offline: true });
  }
  if (r.status === 401) throw new Error('인증이 끝났어요. 창을 닫고 Ai-De를 다시 실행해 주세요.');
  return j;
}

/** Actions whose answer comes later: the server lets go of the connection meanwhile (see HOLD_MS there). */
interface Waiting {
  done: (j: any) => void;
  fail: (e: unknown) => void;
  /** Being asked for now; `again`: told of meanwhile, so what comes back may be too old to say. */
  asking?: boolean;
  again?: boolean;
  /** Since when the server can't be reached for it. */
  lost?: number;
}
/** How long an answer is waited for while the server can't be reached. */
const LOST_MS = 60_000;
const waiting = new Map<string, Waiting>();
/** Answers told of before the number they belong to got here; other windows' numbers are among them. */
const early = new Set<string>();

async function fetchAnswer(id: string): Promise<void> {
  const w = waiting.get(id);
  if (!w) {
    early.add(id);
    if (early.size > 200) early.delete(early.values().next().value!);
    return;
  }
  // Once at a time: the server gives an answer out once.
  if (w.asking) {
    w.again = true;
    return;
  }
  w.asking = true;
  try {
    let j: any;
    do {
      w.again = false;
      j = await send('answer', { id });
      w.lost = undefined;
    } while (j.ok && j.result.waiting && w.again);
    w.asking = false;
    if (j.ok && j.result.waiting) return;
    waiting.delete(id);
    w.done(j.ok ? JSON.parse(j.result.text) : j);
  } catch (e: any) {
    w.asking = false;
    // The work goes on without the connection, and the server keeps its answer: asked for again until it can be reached.
    if (e?.offline && Date.now() - (w.lost ??= Date.now()) < LOST_MS) {
      window.setTimeout(() => waiting.has(id) && void fetchAnswer(id), 2000);
      return;
    }
    waiting.delete(id);
    w.fail(e);
  }
}

function answerOf(id: string): Promise<any> {
  return new Promise((done, fail) => {
    waiting.set(id, { done, fail });
    if (early.delete(id)) void fetchAnswer(id);
  });
}

/** The event stream broke off or is back: an answer may have come meanwhile, or never will. */
const askAgain = () => {
  for (const id of [...waiting.keys()]) void fetchAnswer(id);
};

/** The project and the session this page shows. A request says them, so that one meant for a session never lands in another. */
export const page: { project?: string; session?: string } = {};
/** How often the server has told what it has open, and at which of them each project was. */
let news = 0;
const toldAt = new Map<string, number>();

export async function call<T = any>(action: string, body: Record<string, unknown> = {}): Promise<T> {
  // The server is a hidden program, so Windows would put that window behind this one. The app window has the
  // foreground now (the user just clicked), so it tells Windows to let the next window come up in front.
  if (OUTSIDE.has(action)) (window as any).chrome?.webview?.postMessage('outside');
  const before = news;
  let j = await send(action, { inProject: page.project, inSession: page.session, ...body });
  if (j.later) j = await answerOf(j.later);
  if (!j.ok) {
    throw Object.assign(new Error(j.error ?? '알 수 없는 오류'), { code: j.code as string | undefined, detail: j.detail as string | undefined });
  }
  // Told of already, and another one since: another window has opened that.
  if (action === 'project.open' && typeof j.result === 'string' && j.result !== page.project && (toldAt.get(j.result) ?? 0) <= before) {
    page.project = j.result;
    // Not known yet: what is asked until the news of it comes is for the one the server has open.
    page.session = undefined;
  }
  return j.result as T;
}

/** This window, to the server: which of its event streams is whose. */
export const windowId = crypto.randomUUID();

export function connectEvents(onEvent: (ev: any) => void, onStatus: (connected: boolean) => void): () => void {
  let es: EventSource | undefined;
  let closed = false;
  let retry: number | undefined;
  const open = () => {
    es = new EventSource(`/api/events?t=${encodeURIComponent(token)}&w=${windowId}`);
    es.onopen = () => {
      onStatus(true);
      askAgain();
    };
    es.onerror = () => {
      onStatus(false);
      askAgain();
      // The browser retries by itself unless the stream was closed for good; then retry here (e.g. while the server restarts).
      if (es?.readyState === EventSource.CLOSED && !closed) {
        window.clearTimeout(retry);
        retry = window.setTimeout(open, 2000);
      }
    };
    es.onmessage = (m) => {
      try {
        const ev = JSON.parse(m.data);
        if (ev.type === 'state') {
          page.project = ev.state?.room?.projectDir;
          page.session = ev.state?.room?.sessionId;
          news++;
          if (page.project) toldAt.set(page.project, news);
        }
        if (ev.type === 'answer') void fetchAnswer(ev.id);
        else onEvent(ev);
      } catch {
        /* ignore malformed */
      }
    };
  };
  open();
  return () => {
    closed = true;
    window.clearTimeout(retry);
    es?.close();
  };
}

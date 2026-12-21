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

export async function call<T = any>(action: string, body: Record<string, unknown> = {}): Promise<T> {
  // The server is a hidden program, so Windows would put that window behind this one. The app window has the
  // foreground now (the user just clicked), so it tells Windows to let the next window come up in front.
  if (OUTSIDE.has(action)) (window as any).chrome?.webview?.postMessage('outside');
  let r: Response;
  let j: any;
  try {
    r = await fetch(`/api/${action}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-ai-de-token': token },
      body: JSON.stringify(body),
    });
    if (r.status !== 401) j = await r.json();
  } catch {
    // The browser's own words for it ("Failed to fetch") tell the user nothing.
    throw new Error('Ai-De 서버에 연결하지 못했어요. 잠시 뒤에 다시 해 보고, 계속 안 되면 창을 닫고 다시 실행해 주세요.');
  }
  if (r.status === 401) throw new Error('인증이 끝났어요. 창을 닫고 Ai-De를 다시 실행해 주세요.');
  if (!j.ok) {
    const err: Error & { code?: string } = new Error(j.error ?? '알 수 없는 오류');
    err.code = j.code;
    throw err;
  }
  return j.result as T;
}

export function connectEvents(onEvent: (ev: any) => void, onStatus: (connected: boolean) => void): () => void {
  let es: EventSource | undefined;
  let closed = false;
  let retry: number | undefined;
  const open = () => {
    es = new EventSource(`/api/events?t=${encodeURIComponent(token)}`);
    es.onopen = () => onStatus(true);
    es.onerror = () => {
      onStatus(false);
      // The browser retries by itself unless the stream was closed for good; then retry here (e.g. while the server restarts).
      if (es?.readyState === EventSource.CLOSED && !closed) {
        window.clearTimeout(retry);
        retry = window.setTimeout(open, 2000);
      }
    };
    es.onmessage = (m) => {
      try {
        onEvent(JSON.parse(m.data));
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

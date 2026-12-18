// Minimal newline-delimited JSON-RPC 2.0 peer (ACP over stdio uses this framing).

type Id = number | string;

export interface RpcHandlers {
  onRequest(method: string, params: any): Promise<any>;
  onNotification(method: string, params: any): void;
}

export class RpcError extends Error {
  constructor(message: string, public code?: number, public data?: unknown) {
    super(message);
  }
}

export class JsonRpcPeer {
  private nextId = 1;
  private buf = '';
  private pending = new Map<Id, { resolve: (v: any) => void; reject: (e: Error) => void; timer?: NodeJS.Timeout; method: string }>();

  constructor(private write: (line: string) => void, private handlers: RpcHandlers, private onBadLine?: (line: string) => void) {}

  feed(chunk: string): void {
    this.buf += chunk;
    let i: number;
    while ((i = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, i).trim();
      this.buf = this.buf.slice(i + 1);
      if (line) this.handleLine(line);
    }
  }

  private handleLine(line: string): void {
    let msg: any;
    try {
      msg = JSON.parse(line);
    } catch {
      this.onBadLine?.(line);
      return;
    }
    if (msg && msg.method && msg.id !== undefined && msg.id !== null) {
      // Request from peer.
      this.handlers
        .onRequest(msg.method, msg.params)
        .then((result) => this.send({ jsonrpc: '2.0', id: msg.id, result: result ?? null }))
        .catch((e: any) =>
          this.send({ jsonrpc: '2.0', id: msg.id, error: { code: e?.code ?? -32603, message: String(e?.message ?? e) } }),
        );
    } else if (msg && msg.method) {
      try {
        this.handlers.onNotification(msg.method, msg.params);
      } catch {
        /* notification handlers must not break the stream */
      }
    } else if (msg && msg.id !== undefined && this.pending.has(msg.id)) {
      const p = this.pending.get(msg.id)!;
      this.pending.delete(msg.id);
      if (p.timer) clearTimeout(p.timer);
      if (msg.error) p.reject(new RpcError(`${p.method}: ${msg.error.message ?? 'error'}`, msg.error.code, msg.error.data));
      else p.resolve(msg.result);
    }
  }

  private send(obj: unknown): void {
    this.write(JSON.stringify(obj));
  }

  request<T = any>(method: string, params: unknown, timeoutMs = 0): Promise<T> {
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const entry: { resolve: (v: any) => void; reject: (e: Error) => void; timer?: NodeJS.Timeout; method: string } = { resolve, reject, method };
      if (timeoutMs > 0) {
        entry.timer = setTimeout(() => {
          this.pending.delete(id);
          reject(new RpcError(`${method}: ${Math.round(timeoutMs / 1000)}초 안에 응답이 없어요`));
        }, timeoutMs);
      }
      this.pending.set(id, entry);
      try {
        this.send({ jsonrpc: '2.0', id, method, params });
      } catch (e: any) {
        this.pending.delete(id);
        if (entry.timer) clearTimeout(entry.timer);
        reject(e);
      }
    });
  }

  notify(method: string, params: unknown): void {
    this.send({ jsonrpc: '2.0', method, params });
  }

  failAll(err: Error): void {
    for (const [, p] of this.pending) {
      if (p.timer) clearTimeout(p.timer);
      p.reject(err);
    }
    this.pending.clear();
  }
}

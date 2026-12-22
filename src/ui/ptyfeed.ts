// The output of terminals as a window gets it: in pieces that each say where they start in all there was and, when some
// went by while the connection was away, from the server's copy. Kept apart from the view so that it can be tried
// without one.

interface Piece {
  data: string;
  at: number;
}

/** A terminal as the server has it: its latest output, which ends at character `end` of all there was. */
export interface Copy<T> {
  info: T;
  data: string;
  end: number;
}

/** What shows a terminal. */
export interface Screen {
  write(data: string): void;
  reset(): void;
}

/** What is kept of output that can't be shown yet. */
const KEEP = 256 * 1024;

class Feed {
  screen?: Screen;
  /** How far in the terminal's whole output the screen has got. */
  private at = 0;
  /** Output that waits: for the screen, or for what comes before it. */
  private ahead: Piece[] = [];
  private exit?: { code?: number };
  private over = false;

  /** Output has come. False when some before it is missing. */
  piece(p: Piece): boolean {
    this.take(p);
    return !this.screen || !this.ahead.length;
  }

  private take(p: Piece): void {
    const end = p.at + p.data.length;
    if (end <= this.at) return;
    if (this.screen && p.at <= this.at) {
      this.screen.write(p.data.slice(this.at - p.at));
      this.at = end;
      return;
    }
    this.ahead.push(p);
    let size = this.ahead.reduce((n, x) => n + x.data.length, 0);
    while (size > KEEP && this.ahead.length > 1) size -= this.ahead.shift()!.data.length;
  }

  /** The server's copy: fills what is missing. False when something still is. */
  copy(c: Copy<{ alive: boolean; code?: number }>): boolean {
    const from = c.end - c.data.length;
    // More was missed than the server keeps.
    if (from > this.at) {
      this.screen?.reset();
      this.at = from;
    }
    const later = this.ahead.filter((p) => p.at + p.data.length > c.end);
    this.ahead = [];
    for (const p of [{ data: c.data, at: from }, ...later]) this.take(p);
    if (!c.info.alive) this.exit ??= { code: c.info.code };
    return this.settle();
  }

  ended(code: number | undefined): void {
    this.exit ??= { code };
  }

  /** Shows what can be shown by now, its end last. False when something is missing. */
  settle(): boolean {
    if (!this.screen) return true;
    const rest = this.ahead;
    this.ahead = [];
    for (const p of rest) this.take(p);
    if (this.ahead.length) return false;
    if (this.exit && !this.over) {
      this.over = true;
      this.screen.write(`\r\n\x1b[90m[프로세스가 끝났어요${typeof this.exit.code === 'number' ? ` · 종료 코드 ${this.exit.code}` : ''}]\x1b[0m\r\n`);
    }
    return true;
  }
}

/** The terminals this window knows of. `ask` gets the server's copies. */
export class PtyFeeds<T extends { id: string; alive: boolean; code?: number }> {
  list: T[] = [];
  private feeds = new Map<string, Feed>();
  /** Counts the lists that came by themselves: one of those is newer than the answer to a question asked before it. */
  private lists = 0;
  private syncing?: Promise<void>;
  private again = false;

  constructor(
    private ask: () => Promise<{ terms: Copy<T>[] }>,
    private listed: (list: T[]) => void,
  ) {}

  private feed(id: string): Feed {
    let f = this.feeds.get(id);
    if (!f) this.feeds.set(id, (f = new Feed()));
    return f;
  }

  /** Takes an event of a terminal; false when it is about something else. */
  event(ev: any): boolean {
    if (ev.type === 'pty-data') {
      // What is missing is on its way when it has been asked for; this piece waits for it.
      if (!this.feed(ev.id).piece({ data: ev.data, at: ev.at }) && !this.syncing) void this.sync();
      return true;
    }
    if (ev.type === 'pty-exit') {
      const f = this.feed(ev.id);
      f.ended(ev.code);
      // After a pause of the connection the last output may still be missing.
      if (!this.syncing) f.settle();
      return true;
    }
    if (ev.type === 'pty-list') {
      this.setList(ev.list);
      return true;
    }
    return false;
  }

  /** The terminals there are now. */
  setList(list: T[]): void {
    this.lists++;
    this.show(list);
  }

  private show(list: T[]): void {
    for (const t of this.list) if (!list.some((x) => x.id === t.id)) this.feeds.delete(t.id);
    this.list = list;
    this.listed(list);
  }

  /** From now on a terminal is shown there, with what has come of it so far. */
  attach(id: string, screen: Screen): void {
    const f = this.feed(id);
    f.screen = screen;
    if (!f.settle() && !this.syncing) void this.sync();
  }

  /** Takes in the server's copies. */
  async load<R extends { terms: Copy<T>[] }>(ask: () => Promise<R>): Promise<R> {
    const before = this.lists;
    const r = await ask();
    const whole = r.terms.map((t) => this.feed(t.info.id).copy(t)).every(Boolean);
    if (before === this.lists) this.show(r.terms.map((t) => t.info));
    if (!whole) void this.sync();
    return r;
  }

  /** Gets what came while this window had no connection. */
  sync(): Promise<void> {
    if (!this.feeds.size && !this.list.length) return Promise.resolve();
    this.again = true;
    return (this.syncing ??= (async () => {
      while (this.again) {
        this.again = false;
        await this.load(this.ask);
      }
    })()
      .catch(() => undefined)
      .finally(() => {
        this.syncing = undefined;
        for (const f of this.feeds.values()) f.settle();
      }));
  }
}

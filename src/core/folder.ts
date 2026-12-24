// What the open sessions of one project folder have in common: its parallel tasks and the order they are merged in, and
// whose turn it is to change the project's own files.
import type { HookResult } from './hooks';
import type * as G from './git';
import type { AgentDriver, RoomSettings, TaskInfo } from './types';

/** What a session of the folder does for the others in it (Room). */
export interface FolderSession {
  /** The session's name, for a notice in another one. */
  title(): string;
  /** An agent answers, or waits to. */
  turnRunning(): boolean;
  /** Agents or commands at work for a job of this session, beside its tasks. */
  taskSlots(): number;
  /** The task list changed in another session. */
  tellTasks(): void;
  startOwnTasks(): void;
  /** Another session has changed the project's settings. */
  follow(settings: RoomSettings): void;
  /** The user put files back in another session: this one's agents hear of it. */
  hear(text: string): void;
}

/** Changes files, or wants to: a turn. */
type Editor = object;

export class ProjectFolder {
  readonly sessions = new Set<FolderSession>();
  readonly tasks: TaskInfo[];
  readonly taskDrivers = new Map<string, AgentDriver>();
  /** A task's own command running now (setup, check, after-merge), to stop it. */
  readonly taskHooks = new Map<string, { abort: AbortController; done: Promise<HookResult> }>();
  /** Per task: files its setup made or copied, as setup left them; they stay out of the task's commit. */
  readonly setupKeep = new Map<string, Map<string, string>>();
  /** Each running task's run, so a discard can wait until its agent has let go of the folder. */
  readonly taskRuns = new Map<string, Promise<void>>();
  /** The uncommitted changes of a task the user was last asked about before a merge; 'unread' when git couldn't list them. */
  readonly toldLost = new Map<string, G.Uncommitted[] | 'unread'>();
  /** New files that came up in a task's folder while the check ran there: made by it, or put there by the user meanwhile. */
  readonly cameInCheck = new Map<string, Set<string>>();
  /** Tasks being discarded: merge, PR and check refuse them meanwhile. */
  readonly discarding = new Set<string>();
  /** Merges (and the commands after them) one at a time: two `git merge` in one project would trip over each other. */
  mergeChain: Promise<unknown> = Promise.resolve();
  /** Steps in the chain not finished yet, and what runs now (shown on a merge that waits). */
  mergeDepth = 0;
  mergeNow?: string;
  /** Merges waiting their turn, each with how to take it out of the line (a cancel or a discard). */
  readonly mergeWaits = new Map<string, () => void>();
  /** Each task's merge under way, so a discard can wait until it has let go of the task. */
  readonly merging = new Map<string, Promise<void>>();
  /** Each task's state as last written to the log. */
  readonly taskSeen = new Map<string, string>();
  /** Tasks whose follow-up was taking in the project's latest commit when the app stopped: the first session takes that merge back. */
  readonly unfinishedSyncs: string[] = [];
  /** What the app left in the tasks' folder when it ended in the middle of something is still to be cleared away. */
  untidy = true;

  constructor(tasks: TaskInfo[] = []) {
    this.tasks = tasks.map((t): TaskInfo => {
      const x: TaskInfo = { ...t, stage: undefined, waiting: undefined, discarding: undefined, followUp: undefined };
      if (t.status !== 'running' && t.status !== 'queued') return x;
      // A follow-up on a done task leaves it as it was; one that was taking in the latest commit is taken back (see above).
      if (t.followUp?.from === 'done') {
        if (t.followUp.sync) this.unfinishedSyncs.push(t.id);
        return { ...x, status: 'done', note: '앱이 다시 시작돼서 후속 지시가 중단됐어요. 작업은 그 전 그대로예요.' };
      }
      return { ...x, status: 'cancelled', error: '앱이 다시 시작돼서 중단됐어요' };
    });
    // What changes from here on is news for the log; the finished ones aren't.
    for (const t of tasks) this.taskSeen.set(t.id, t.status);
  }

  /** Open folders that lie in this one, or that this one lies in (a repository and a package of it): they share files. */
  kin: () => ProjectFolder[] = () => [];

  /** A session with these files other than `not` where an agent answers. */
  turning(not?: FolderSession): FolderSession | undefined {
    return [this, ...this.kin()].flatMap((f) => [...f.sessions]).find((s) => s !== not && s.turnRunning());
  }

  // ---------------------------------------------------------------- changing the project's files

  private filesTurn: Promise<unknown> = Promise.resolve();
  /** One at a time: a restore, and each change the user makes to the project's files in the app. */
  changeFiles<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.filesTurn.then(fn, fn);
    this.filesTurn = run.catch(() => undefined);
    return run;
  }

  /**
   * The agents of one session answer in turns; those of several answer side by side. Reading together does no harm, but
   * two that change the same files would overwrite each other, and neither turn could be undone without the other. So one
   * turn at a time changes files, from its first change until it ends, and the next one waits.
   */
  private editor?: { who: Editor; session: FolderSession };
  private line: { who: Editor; session: FolderSession; since: number; go: () => void }[] = [];
  /** How many turns have changed files so far: a turn sees by it that others did since it began. */
  edits = 0;
  /** The checkpoint made after the last of them. */
  lastEdit?: string;

  /** The session that changes files now. */
  get editing(): FolderSession | undefined {
    return [this, ...this.kin()].find((f) => f.editor)?.editor!.session;
  }

  /** Files were changed here; `checkpoint` was made after that. What another folder shares with this one may be among them. */
  edited(checkpoint?: string): void {
    this.edits++;
    this.lastEdit = checkpoint;
    for (const f of this.kin()) {
      f.edits++;
      f.lastEdit = undefined;
    }
  }

  holds(who: Editor): boolean {
    return this.editor?.who === who;
  }

  /** Takes the files for `who` if nobody has them. */
  tryHold(who: Editor, session: FolderSession): boolean {
    if (!this.editing) this.editor = { who, session };
    return this.holds(who);
  }

  /** Waits until `who` has the files. False when `stop` came first. */
  async hold(who: Editor, session: FolderSession, stop: Promise<void>): Promise<boolean> {
    if (this.tryHold(who, session)) return true;
    let go!: () => void;
    const mine = { who, session, since: performance.now(), go: () => go() };
    const came = new Promise<true>((r) => (go = () => r(true)));
    this.line.push(mine);
    if (await Promise.race([came, stop.then(() => false)])) return true;
    const at = this.line.indexOf(mine);
    if (at >= 0) this.line.splice(at, 1);
    // They came at the same moment as the stop.
    else this.release(who);
    return false;
  }

  release(who: Editor): void {
    if (!this.holds(who)) return;
    this.editor = undefined;
    // Whoever has waited longest is next, in whichever of the folders that shared these files; two of those may share none.
    const waiting = [this, ...this.kin()].flatMap((f) => f.line.map((x) => ({ f, x }))).sort((a, b) => a.x.since - b.x.since);
    for (const { f, x } of waiting) {
      if (f.editing) continue;
      f.line.splice(f.line.indexOf(x), 1);
      f.editor = x;
      x.go();
    }
  }
}

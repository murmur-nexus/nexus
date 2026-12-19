// The triggers a process runs, and the clock that runs their checks.
//
// With a store (every window and the transit daemon), the set is one runner over the
// work folder's trigger files. Every `scanMs` it reads the folder, claims each trigger
// it may run that nothing holds, heartbeats what it holds, ends a session trigger whose
// window is gone, lapses an unanswered request, takes a wake left waiting for it, and
// sweeps old ended files. Every change it makes goes through the store's transaction: a
// holder's change is fenced, so a runner that lost its lease writes nothing and stops,
// and a fire is written only by the live holder. Without a store (`store: null`, unit
// tests only) every trigger lives in memory, as 66ebf485 built it.
//
// Checks are chained, never interval-driven: the next starts `everyMs` after the
// previous one started, or when it finished if that is later, so two checks of one
// trigger never run at once in one runner. No check starts once the deadline has come;
// at the deadline a running check is aborted and its result discarded.
//
// A clock source runs nothing: it fires when it is due. Its timer is never armed for
// more than TRIGGER_LIMITS.recheckMs and compares the wall clock with the due time on
// every step. Several due times found past at once fire once, for the latest. A runner
// that picks a clock up (a claim) fires once for every due time no runner reached
// before the deadline, late, then ends it if the deadline has passed.
//
// Nothing here holds a capsule or sends anything anywhere: every outcome is an event for
// whoever listens (the wake queue in wake.ts is one). A wake that cannot be delivered
// by this process waits in the file (`pendingWake`) for a window that can.

import os from "node:os";
import crypto from "node:crypto";

import { realBoardDeps, type BoardReading, type EventRecordOutcome, type TriggerBoardDeps } from "./board.js";
import { runCheckCommand, type CheckResult, type RunCheck } from "./check.js";
import { dueTimesBetween, latestDue, nextDue } from "./clock.js";
import { formatResetTime } from "../quotaWindows.js";
import {
  CHECK_NOT_STARTED_EXIT,
  TRIGGER_LIMITS,
  isLive,
  isRepeating,
  type TriggerBoardSource,
  type TriggerClock,
  type TriggerEventAction,
  type TriggerHistoryEntry,
  type TriggerHistoryEvent,
  type TriggerOrigin,
  type TriggerPendingWake,
  type TriggerRecord,
  type TriggerRunBy,
  type TriggerScope,
  type TriggerState,
} from "./record.js";
import {
  TRIGGER_LEASE,
  TriggerFolderRefused,
  isTriggerLeaseLive,
  runByOf,
  type LeaseToken,
  type RunnerIdentity,
  type SealMode,
  type TriggerChange,
  type TriggerLease,
  type TriggerLeaseTiming,
  type TriggerStore,
} from "./store.js";
import { fireEventWords, labelLine } from "./render.js";
import { wakeOf } from "./wake.js";
import * as words from "./words.js";
import { errorMessage } from "../util.js";

export interface TriggerDeps {
  now(): number;
  setTimer(fn: () => void, ms: number): unknown;
  clearTimer(handle: unknown): void;
  runCheck: RunCheck;
  /** How a board source is read and a transit-event action recorded; Transit's own paths (realBoardDeps) by default. */
  board?: TriggerBoardDeps;
}

/** `injected`, with the wall clock, unref'd timers and the real check for what it leaves out. */
export function triggerDepsWith(injected: Partial<TriggerDeps> = {}): TriggerDeps {
  return {
    now: injected.now ?? Date.now,
    setTimer:
      injected.setTimer ??
      ((fn, ms) => {
        const handle = setTimeout(fn, ms);
        handle.unref?.();
        return handle;
      }),
    clearTimer: injected.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>)),
    runCheck: injected.runCheck ?? runCheckCommand,
  };
}

/** A command source. `wake` makes its action a wake with that prompt. */
interface TriggerSpec {
  label: string;
  command: string;
  cwd: string;
  everyMs: number;
  forMs: number;
  wake?: string;
  /** Records a domain event on a fire; never with `wake`. */
  event?: TriggerEventAction;
  /** `project` when left out. */
  scope?: TriggerScope;
}

/**
 * A clock source. For `at`, the lifetime is the time until it is due, whatever `forMs`
 * says: it lapses unapproved, and ends once started, at its due time.
 */
interface TriggerClockSpec {
  label: string;
  clock: TriggerClock;
  forMs: number;
  wake?: string;
  event?: TriggerEventAction;
  scope?: TriggerScope;
}

/** A board source: it reads the board every `board.everyMs` until `condition` holds, and fires once. */
interface TriggerBoardSpec {
  label: string;
  board: TriggerBoardSource;
  condition: { kind: "reaches-stage"; stage: string } | { kind: "event-recorded"; name: string };
  forMs: number;
  wake?: string;
  event?: TriggerEventAction;
  scope?: TriggerScope;
}

export type TriggerAnySpec = TriggerSpec | TriggerClockSpec | TriggerBoardSpec;

type TriggerEventKind =
  | "requested"
  | "added"
  | "approved"
  | "refused"
  | "check"
  | "changed"
  | "fired"
  | "expired"
  | "cancelled"
  | "renewed"
  | "wake";

export interface TriggerEvent {
  kind: TriggerEventKind;
  /** A copy, taken when the event happened. */
  record: TriggerRecord;
  /** On `changed`: the exit of the check before this one. */
  previousExit?: number;
  /** On `fired` of a wake action: false when the wake was left in the file for another window. */
  wakeHere?: boolean;
  /** On `fired` of a transit-event action: what recording the event came to. */
  eventOutcome?: EventRecordOutcome;
  /** On `changed` of a board source: what the reading says now, against the one before (`card 4 is now in Test (was in Work)`). */
  readingChange?: string;
}

/** What a runner learns from the folder rather than from its own work. */
export type TriggerFolderEvent =
  /**
   * Entries another runner (or a shell) wrote that a person needs: the first scan's
   * catch-up (entries after `shownAt`), or a later scan's new ones; oldest first.
   */
  | { kind: "seen"; items: { record: TriggerRecord; entry: TriggerHistoryEntry }[]; catchUp: boolean }
  /** A request awaiting approval, or a waiting record whose seal does not verify: once per set. */
  | { kind: "needs-approval"; record: TriggerRecord; changed: boolean }
  /** A wake taken from the file: `here` when this process runs the conversation that asked. */
  | { kind: "pending-wake"; record: TriggerRecord; wake: TriggerPendingWake; here: boolean }
  /** A scan finished. */
  | { kind: "scanned" };

/** The wake events a delivery queue records on a trigger. */
type TriggerWakeEvent = "woke" | "wake-held" | "wake-coalesced" | "wake-undelivered";

type TriggerRefusal = { refused: string };

export interface TriggerSetOptions {
  /** The work folder's store. Null keeps every trigger in memory: unit tests only; no window or daemon passes it. */
  store?: TriggerStore | null;
  /** Who this runner is; a fresh window identity by default. */
  runner?: RunnerIdentity;
  /** The conversation this process's capsule runs (`ctx_…`): a wake for it is delivered here. Null: none. */
  conversation?: string | null;
  /** A window: its writes move `shownAt`, and it shows what others wrote. */
  showsPerson?: boolean;
  lease?: Partial<TriggerLeaseTiming>;
  endedKeepMs?: number;
  /** Why no trigger is offered here (a refused folder or key); the set then runs nothing. */
  unavailable?: string | null;
  /** The `released` detail when this runner stops: the window closed, or the daemon stopped. */
  stopDetail?: string;
}

/** A fresh window's runner identity: `win_` and 32 random hex digits. */
export function windowRunner(pid: number = process.pid, host: string = os.hostname()): RunnerIdentity {
  return { id: `win_${crypto.randomBytes(16).toString("hex")}`, kind: "window", pid, host };
}

/** History events a person is shown when another runner wrote them. */
const SHOWN_EVENTS = new Set<TriggerHistoryEvent>(["fired", "expired", "cancelled", "wake-undelivered"]);

interface Alarm {
  handle: unknown;
  cancelled: boolean;
}

interface Running {
  record: TriggerRecord;
  /** Whether the seal verifies; null when it is not known (no store). */
  sealed: boolean | null;
  /** The lease this runner holds. Without a store, a live trigger is always held. */
  held: LeaseToken | null;
  /** The next check or clock step, or the lapse of a request awaiting approval. */
  timer: Alarm | null;
  deadlineTimer: Alarm | null;
  check: { controller: AbortController; startedAt: number; dueAt: number } | null;
  /** When the next check of a command source (or reading of a board source) is planned to start. */
  plannedAt: number | null;
  /** The card's stage at this runner's last reading of a board source; undefined before one. */
  lastStage?: string | null;
  /** A transit-event action's event is being recorded: nothing else runs until its fire is written. */
  firing?: boolean;
  /** How much of the history this set has looked at: its length, and its last entry. */
  seen: { count: number; last: string | null };
}

type Emit = { kind: TriggerEventKind; previousExit?: number; wakeHere?: boolean; eventOutcome?: EventRecordOutcome; readingChange?: string };

/** A fire's change on a record: false leaves it as it is. */
type FireChange = (record: TriggerRecord, emits: Emit[]) => boolean | void;

const IN_MEMORY: LeaseToken = { id: "", runner: "", fence: 0 };

function copy(record: TriggerRecord): TriggerRecord {
  return structuredClone(record);
}

function lastOf(record: TriggerRecord, event: TriggerHistoryEvent): TriggerHistoryEntry | null {
  for (let i = record.history.length - 1; i >= 0; i--) if (record.history[i].event === event) return record.history[i];
  return null;
}

export class TriggerSet {
  private readonly all = new Map<string, Running>();
  private readonly listeners = new Set<(event: TriggerEvent) => void>();
  private readonly folderListeners = new Set<(event: TriggerFolderEvent) => void>();
  private next = 0;
  private stopped = false;
  private readonly store: TriggerStore | null;
  readonly runner: RunnerIdentity;
  private conversation: string | null;
  private readonly showsPerson: boolean;
  private readonly lease: TriggerLeaseTiming;
  private readonly endedKeepMs: number;
  private unavailableReason: string | null;
  private readonly stopDetail: string;
  private scanTimer: unknown = null;
  private scanned = false;
  private lastBeat = 0;
  private leases = new Map<string, TriggerLease>();
  private unreadableFiles: { id: string; reason: string }[] = [];
  private readonly approvalShown = new Set<string>();
  private boardDeps: TriggerBoardDeps | null = null;

  constructor(
    private readonly deps: TriggerDeps,
    options: TriggerSetOptions = {},
  ) {
    this.store = options.store ?? null;
    this.runner = options.runner ?? windowRunner();
    this.conversation = options.conversation ?? null;
    this.showsPerson = options.showsPerson ?? false;
    this.lease = { ...TRIGGER_LEASE, ...options.lease };
    this.endedKeepMs = options.endedKeepMs ?? TRIGGER_LIMITS.endedKeepMs;
    this.unavailableReason = options.unavailable ?? null;
    this.stopDetail = options.stopDetail ?? words.RELEASED_WINDOW_CLOSED;
  }

  onEvent(listener: (event: TriggerEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  onFolder(listener: (event: TriggerFolderEvent) => void): () => void {
    this.folderListeners.add(listener);
    return () => {
      this.folderListeners.delete(listener);
    };
  }

  /** How this set reads boards and records events: the injected seam, else Transit's own (built on first use). */
  get board(): TriggerBoardDeps {
    this.boardDeps ??= this.deps.board ?? realBoardDeps();
    return this.boardDeps;
  }

  /** Why no trigger is offered here; null when they are. */
  unavailable(): string | null {
    return this.unavailableReason;
  }

  /** Whether this set runs over a work folder (and so shows scope and who runs what). */
  get persistent(): boolean {
    return this.store !== null;
  }

  /** Starts the scan loop, after one scan now. Without a store, nothing. */
  start(): void {
    if (!this.store || this.stopped || this.unavailableReason !== null || this.scanTimer !== null) return;
    this.scan();
    this.armScan();
  }

  private armScan(): void {
    if (this.stopped || !this.store) return;
    this.scanTimer = this.deps.setTimer(() => {
      this.scanTimer = null;
      this.scan();
      this.armScan();
    }, this.lease.scanMs);
  }

  private get by(): string | undefined {
    return this.store ? this.runner.id : undefined;
  }

  // ── Adding, and the person's commands ──

  /**
   * A person's trigger starts at once; a command source runs its first check before
   * this returns. A capsule's waits for approve(); unanswered, it lapses at `forMs` (an
   * `at` clock: at its due time) and ends expired.
   */
  add(spec: TriggerAnySpec, origin: TriggerOrigin): TriggerRecord | TriggerRefusal {
    if (this.stopped) return { refused: words.WINDOW_CLOSING };
    if (this.unavailableReason !== null) return { refused: words.notOffered(this.unavailableReason) };
    const now = this.deps.now();
    const build = (n: number, folder: readonly TriggerRecord[]): TriggerRecord | TriggerRefusal => {
      const live = folder.filter(isLive);
      if (live.length >= TRIGGER_LIMITS.liveMax) return { refused: words.liveLimit(TRIGGER_LIMITS.liveMax) };
      const awaiting = live.filter((r) => r.state === "awaiting-approval").length;
      if (origin === "capsule" && awaiting >= TRIGGER_LIMITS.awaitingMax) return { refused: words.awaitingLimit(TRIGGER_LIMITS.awaitingMax) };
      return buildTriggerRecord(spec, origin, words.triggerId(n), now, {
        by: this.by,
        owner: origin === "person" && spec.scope === "session" ? this.runner.id : null,
        conversation: origin === "person" ? this.conversation : null,
        shownAt: this.store && this.showsPerson ? now : null,
      });
    };
    let t: Running;
    if (!this.store) {
      const built = build(this.next + 1, this.list());
      if ("refused" in built) return built;
      this.next++;
      t = this.running(built, IN_MEMORY, null);
    } else {
      const result = this.store.add({
        now,
        build,
        seal: origin === "person",
        claim: origin === "person" ? { runner: this.runner, ttlMs: this.lease.ttlMs, onClaim: (r) => this.noteClaim(r, now) } : null,
      });
      if ("refused" in result) return result;
      t = this.running(result.record, result.token, true);
      if (origin !== "person") t.sealed = false;
      if (origin !== "person") this.approvalShown.add(t.record.id);
    }
    if (origin === "person") {
      this.emit("added", t);
      if (t.held) this.arm(t);
    } else {
      if (!this.store) {
        t.timer = this.alarm(t.record.lifetime.deadlineAt, () => {
          t.timer = null;
          if (t.record.state === "awaiting-approval") this.endHeld(t, "expired", null);
        });
      }
      this.emit("requested", t);
    }
    return copy(t.record);
  }

  private running(record: TriggerRecord, held: LeaseToken | null, sealed: boolean | null): Running {
    const t: Running = { record, sealed, held, timer: null, deadlineTimer: null, check: null, plannedAt: null, seen: { count: 0, last: null } };
    this.markSeen(t);
    this.all.set(record.id, t);
    return t;
  }

  private markSeen(t: Running): void {
    const h = t.record.history;
    t.seen = { count: h.length, last: h.length > 0 ? JSON.stringify(h[h.length - 1]) : null };
  }

  /** The entries after what this set last looked at. */
  private newEntries(t: Running, record: TriggerRecord): TriggerHistoryEntry[] {
    const h = record.history;
    const { count, last } = t.seen;
    if (count > 0 && count <= h.length && JSON.stringify(h[count - 1]) === last) return h.slice(count);
    if (last === null) return [...h];
    // Trimmed: find the last entry seen, from the end.
    for (let i = h.length - 1; i >= 0; i--) if (JSON.stringify(h[i]) === last) return h.slice(i + 1);
    const lastAt = (JSON.parse(last) as TriggerHistoryEntry).at;
    return h.filter((e) => e.at > lastAt);
  }

  private noteClaim(r: TriggerRecord, now: number): void {
    if (lastOf(r, "claimed")?.by === this.runner.id) return;
    const detail = this.runner.kind === "daemon" ? words.claimedByDaemon(this.runner.pid) : words.claimedByWindow(this.runner.pid);
    noteOn(r, "claimed", now, detail, undefined, this.by);
  }

  /** Starts a trigger awaiting approval (or seals again one changed outside nexus). */
  approve(id: string): TriggerRecord | TriggerRefusal {
    const t = this.find(id);
    if (!t) return { refused: words.noSuchTrigger(id) };
    const changedOutside = t.record.state === "waiting" && t.sealed === false;
    if (t.record.state !== "awaiting-approval" && !changedOutside) return { refused: this.notAwaiting(t) };
    const now = this.deps.now();
    const emits: Emit[] = [];
    const change: TriggerChange = (r, ctx) => {
      if (r.state === "waiting" && !ctx.sealed) {
        noteOn(r, "approved", now, null, undefined, this.by);
        emits.push({ kind: "approved" });
        return true;
      }
      if (r.state !== "awaiting-approval") return false;
      r.state = "waiting";
      const source = r.source;
      if (source.kind === "clock" && source.clock.kind === "at") {
        r.lifetime.deadlineAt = source.clock.at;
        r.lifetime.forMs = Math.max(0, source.clock.at - now);
      } else {
        r.lifetime.deadlineAt = now + r.lifetime.forMs;
      }
      r.startedAt = now;
      if (r.scope === "session") r.owner = this.runner.id;
      if (r.action.kind === "wake") r.action.conversation = this.conversation;
      noteOn(r, "approved", now, null, undefined, this.by);
      if (source.kind === "clock") r.nextDueAt = nextDue(source.clock, now, now, r.lifetime.deadlineAt);
      emits.push({ kind: "approved" });
      return true;
    };
    if (!this.store) {
      this.clear(t);
      change(t.record, { lease: null, sealed: false });
      this.emitAll(t, emits);
      this.arm(t);
      return copy(t.record);
    }
    const result = this.control(t, change, "always");
    if ("refused" in result) return result;
    this.approvalShown.delete(id);
    this.emitAll(t, emits);
    this.tryClaim(t);
    return copy(t.record);
  }

  /** Ends a trigger awaiting approval without running it. */
  refuse(id: string): TriggerRecord | TriggerRefusal {
    const t = this.find(id);
    if (!t) return { refused: words.noSuchTrigger(id) };
    if (t.record.state !== "awaiting-approval") return { refused: this.notAwaiting(t) };
    if (!this.store) {
      this.endHeld(t, "refused", null);
      return copy(t.record);
    }
    const now = this.deps.now();
    const result = this.control(t, (r) => {
      if (r.state !== "awaiting-approval") return false;
      endOn(r, "refused", null, now, undefined, this.by);
    }, "if-verified");
    if ("refused" in result) return result;
    this.emit("refused", t);
    return copy(t.record);
  }

  /** Ends a live trigger; a running check is killed and nothing runs after. Its lease is let go. */
  cancel(id: string): TriggerRecord | TriggerRefusal {
    const t = this.find(id);
    if (!t) return { refused: words.noSuchTrigger(id) };
    if (!isLive(t.record)) return { refused: words.alreadyEnded(id, t.record.state) };
    if (!this.store) {
      this.endHeld(t, "cancelled", null);
      return copy(t.record);
    }
    const now = this.deps.now();
    const result = this.control(t, (r) => {
      if (!isLive(r)) return false;
      endOn(r, "cancelled", null, now, undefined, this.by);
    }, "if-verified");
    if ("refused" in result) return result;
    this.emit("cancelled", t);
    return copy(t.record);
  }

  /**
   * Moves a waiting trigger's deadline to now + `forMs` (else its own lifetime), within
   * the limits of its source, and seals it again.
   */
  renew(id: string, forMs: number | null): TriggerRecord | TriggerRefusal {
    const t = this.find(id);
    if (!t) return { refused: words.noSuchTrigger(id) };
    const r0 = t.record;
    const now = this.deps.now();
    if (!isLive(r0)) return { refused: words.renewEnded(id, r0.state) };
    if (r0.state === "awaiting-approval") return { refused: words.renewAwaiting(id) };
    if (t.sealed === false) return { refused: words.renewChanged(id) };
    if (r0.source.kind === "clock" && r0.source.clock.kind === "at") return { refused: words.renewAt(id, formatResetTime(r0.source.clock.at, now)) };
    const limits = r0.source.kind === "command" ? TRIGGER_LIMITS.forMs : r0.source.kind === "board" ? TRIGGER_LIMITS.boardForMs : TRIGGER_LIMITS.clockForMs;
    const want = forMs ?? r0.lifetime.forMs;
    if (want < limits.min || want > limits.max) {
      return { refused: words.renewForRange(fmt(limits.min), fmt(limits.max), fmt(want)) };
    }
    const change: TriggerChange = (r) => {
      if (r.state !== "waiting") return false;
      const deadlineAt = now + want;
      r.lifetime = { forMs: want, deadlineAt };
      if (r.source.kind === "clock" && (r.nextDueAt === null || r.nextDueAt > deadlineAt)) {
        r.nextDueAt = nextDue(r.source.clock, r.startedAt ?? now, now, deadlineAt);
      }
      noteOn(r, "renewed", now, words.renewedDetail(formatResetTime(deadlineAt, now)), undefined, this.by);
    };
    if (!this.store) {
      change(t.record, { lease: null, sealed: true });
    } else {
      const result = this.control(t, change, "if-verified");
      if ("refused" in result) return result;
    }
    if (t.held && t.record.state === "waiting") this.rearm(t);
    this.emit("renewed", t);
    return copy(t.record);
  }

  /** Ends every live trigger that wakes the capsule, cancelled with `detail`; the others run on. */
  cancelWaking(detail: string): TriggerRecord[] {
    const ended: TriggerRecord[] = [];
    if (!this.store) {
      for (const t of this.all.values()) {
        if (!isLive(t.record) || t.record.action.kind !== "wake") continue;
        this.endHeld(t, "cancelled", detail);
        ended.push(copy(t.record));
      }
      return ended;
    }
    // From here no capsule runs in this window: later fires of its wakes wait in the file.
    this.conversation = null;
    const now = this.deps.now();
    for (const t of this.all.values()) {
      if (t.record.state !== "waiting" || t.record.action.kind !== "wake") continue;
      if (t.record.scope === "session" && t.record.owner === this.runner.id) {
        const change: TriggerChange = (r) => {
          if (!isLive(r)) return false;
          endOn(r, "cancelled", detail, now, undefined, this.by);
        };
        const done = t.held ? this.commitHeld(t, change) : this.control(t, change, "if-verified");
        if (done && !("refused" in done)) {
          this.emit("cancelled", t);
          ended.push(copy(t.record));
        }
      } else if (t.held) {
        this.releaseHeld(t, words.CAPSULE_ENDED_DETAIL);
      }
    }
    return ended;
  }

  /**
   * Records what became of a fire's wake on the trigger's history, live or ended, and
   * tells listeners. `fire` carries the due and run times of the fire it is about.
   */
  noteWake(id: string, event: TriggerWakeEvent, detail: string | null, at?: number, fire?: { dueAt: number; ranAt: number }): void {
    const t = this.find(id);
    if (!t) return;
    const when = at ?? this.deps.now();
    const change: TriggerChange = (r) => {
      noteOn(r, event, when, detail, fire, this.by);
    };
    if (!this.store) change(t.record, { lease: null, sealed: true });
    else if ("refused" in this.control(t, change, "if-verified")) return;
    this.emit("wake", t);
  }

  get(id: string): TriggerRecord | undefined {
    const t = this.find(id);
    return t ? copy(t.record) : undefined;
  }

  /** Every trigger: in a folder, in id order; in memory, in the order added. */
  list(): TriggerRecord[] {
    return this.sorted().map((t) => copy(t.record));
  }

  live(): TriggerRecord[] {
    return this.sorted()
      .filter((t) => isLive(t.record))
      .map((t) => copy(t.record));
  }

  /** Who runs each trigger, as `list` and the strip say it; empty without a store. */
  status(): Map<string, TriggerRunBy> {
    const out = new Map<string, TriggerRunBy>();
    if (!this.store) return out;
    const now = this.deps.now();
    for (const t of this.all.values()) {
      const runBy = t.held && t.record.state === "waiting" ? ({ kind: "this-window" } as const) : runByOf(t.record, t.sealed, this.leases.get(t.record.id), this.runner, now, this.runner.host);
      if (runBy) out.set(t.record.id, runBy);
    }
    return out;
  }

  /** The files that could not be read, with why. */
  unreadable(): { id: string; reason: string }[] {
    return [...this.unreadableFiles];
  }

  /** Whether `id` is a file this set could not read; its reason. */
  unreadableReason(id: string): string | null {
    return this.unreadableFiles.find((u) => u.id === id)?.reason ?? null;
  }

  /**
   * For a process going away. In memory: every live trigger ends cancelled. Over a folder:
   * a project trigger it holds is released (`released`, with the stop detail) and stays
   * waiting for another runner; a session trigger it owns ends cancelled. Running checks
   * are killed, and no event is sent. Nothing is taken after.
   */
  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    if (this.scanTimer !== null) this.deps.clearTimer(this.scanTimer);
    this.scanTimer = null;
    const now = this.deps.now();
    if (!this.store) {
      for (const t of this.all.values()) {
        if (!isLive(t.record)) continue;
        this.clear(t);
        t.record.state = "cancelled";
        t.record.endedAt = now;
        t.record.nextDueAt = null;
        noteOn(t.record, "cancelled", now, words.RELEASED_WINDOW_CLOSED);
      }
      return;
    }
    try {
      for (const t of this.all.values()) {
        this.clear(t);
        const owned = t.record.scope === "session" && t.record.owner === this.runner.id && t.record.state === "waiting";
        if (owned) {
          const change: TriggerChange = (r) => {
            if (!isLive(r)) return false;
            endOn(r, "cancelled", words.RELEASED_WINDOW_CLOSED, now, undefined, this.by);
          };
          if (!(t.held && this.commitHeld(t, change))) this.control(t, change, "if-verified");
        } else if (t.held && t.record.state === "waiting") {
          this.releaseHeld(t, this.stopDetail);
        }
        t.held = null;
      }
    } catch {
      // A folder that went away under the window: nothing more can be said there.
    }
    this.store.close();
  }

  // ── The scan ──

  /**
   * One pass over the folder: read it, follow what changed, then claim, heartbeat, end
   * session triggers whose window is gone, lapse requests, take wakes left for this
   * process, and sweep old ended files. Never throws. Without a store, nothing.
   */
  scan(): void {
    const store = this.store;
    if (!store || this.stopped || this.unavailableReason !== null) return;
    try {
      this.scanFolder(store);
    } catch (err) {
      if (err instanceof TriggerFolderRefused) {
        this.unavailableReason = err.message;
        for (const t of this.all.values()) this.drop(t);
      }
      // Anything else: the folder changed under the scan; the next one looks again.
    }
    this.emitFolder({ kind: "scanned" });
  }

  private scanFolder(store: TriggerStore): void {
    const now = this.deps.now();
    const read = store.read();
    this.leases = read.leases;
    this.unreadableFiles = read.entries.filter((e) => e.unreadable !== undefined).map((e) => ({ id: e.id, reason: e.unreadable }));
    const present = new Set<string>();
    const seen: { record: TriggerRecord; entry: TriggerHistoryEntry }[] = [];
    const firstScan = !this.scanned;
    this.scanned = true;
    for (const entry of read.entries) {
      present.add(entry.id);
      if (!entry.record) {
        const gone = this.all.get(entry.id);
        if (gone) this.forget(gone);
        continue;
      }
      const record = entry.record;
      let t = this.all.get(entry.id);
      const fresh = !t;
      if (!t) {
        t = { record, sealed: entry.sealed, held: null, timer: null, deadlineTimer: null, check: null, plannedAt: null, seen: { count: 0, last: null } };
        this.all.set(entry.id, t);
      }
      const news = fresh
        ? record.history.filter((e) => record.shownAt === null || e.at > record.shownAt)
        : this.newEntries(t, record);
      const before = t.record;
      t.record = record;
      t.sealed = entry.sealed;
      this.markSeen(t);
      if (this.showsPerson) {
        for (const e of news) if (SHOWN_EVENTS.has(e.event) && e.by !== this.runner.id) seen.push({ record, entry: e });
      }
      if (t.held) this.follow(t, before, read.leases.get(entry.id));
    }
    for (const t of [...this.all.values()]) if (!present.has(t.record.id)) this.forget(t);

    if (seen.length > 0) {
      seen.sort((a, b) => a.entry.at - b.entry.at);
      this.emitFolder({ kind: "seen", items: seen.map((s) => ({ record: copy(s.record), entry: { ...s.entry } })), catchUp: firstScan });
      this.markShown([...new Set(seen.map((s) => s.record.id))], now);
    }
    if (this.showsPerson) {
      for (const t of this.all.values()) {
        const needs = t.record.state === "awaiting-approval" || (t.record.state === "waiting" && t.sealed === false);
        if (!needs) {
          this.approvalShown.delete(t.record.id);
          continue;
        }
        if (this.approvalShown.has(t.record.id)) continue;
        this.approvalShown.add(t.record.id);
        this.emitFolder({ kind: "needs-approval", record: copy(t.record), changed: t.record.state === "waiting" });
      }
    } else {
      for (const t of this.all.values()) {
        if (t.record.state === "waiting" && t.sealed === false && !this.approvalShown.has(t.record.id)) {
          this.approvalShown.add(t.record.id);
          this.emitFolder({ kind: "needs-approval", record: copy(t.record), changed: true });
        }
      }
    }

    // The runner's duties.
    for (const t of [...this.all.values()]) {
      if (this.stopped) return;
      const r = t.record;
      const lease = this.leases.get(r.id);
      if (r.state === "awaiting-approval" && now >= r.lifetime.deadlineAt) this.lapse(t);
      else if (r.state === "waiting" && !t.held) {
        if (r.scope === "session" && r.owner !== this.runner.id && !isTriggerLeaseLive(lease, now)) this.endOrphan(t);
        else if (t.sealed === true && this.admits(r) && !isTriggerLeaseLive(lease, now)) this.tryClaim(t);
      } else if (!isLive(r) && r.endedAt !== null && now - r.endedAt >= this.endedKeepMs) {
        if (store.sweep(r.id, now, this.endedKeepMs)) this.forget(t);
      }
    }
    if (now - this.lastBeat >= this.lease.heartbeatMs) {
      this.lastBeat = now;
      for (const t of this.all.values()) {
        if (t.held && !store.heartbeat(t.held, now, this.lease.ttlMs)) this.drop(t);
      }
    }
    if (this.conversation !== null) {
      for (const t of [...this.all.values()]) if (t.record.pendingWake) this.takePendingWake(t);
    }
  }

  /** A held trigger's file was read: stop when the lease or the record says this runner no longer runs it. */
  private follow(t: Running, before: TriggerRecord, lease: TriggerLease | undefined): void {
    const token = t.held!;
    if (t.record.state !== "waiting" || !lease || lease.holder !== token.runner || lease.fence !== token.fence) {
      this.drop(t);
      return;
    }
    if (t.sealed === false) {
      this.store?.releaseLease(token);
      this.drop(t);
      return;
    }
    if (before.lifetime.deadlineAt !== t.record.lifetime.deadlineAt || before.nextDueAt !== t.record.nextDueAt) this.rearm(t);
  }

  /** Whether this runner may run `record`: any runner a project one, only its owning window a session one. */
  private admits(record: TriggerRecord): boolean {
    if (record.scope === "project") return true;
    return this.runner.kind === "window" && record.owner === this.runner.id;
  }

  /**
   * Claims a runnable trigger and picks it up: a command whose deadline passed while
   * nothing ran ends expired; a clock fires once for every due time no runner reached.
   */
  private tryClaim(t: Running): void {
    const store = this.store;
    if (!store || this.stopped) return;
    const now = this.deps.now();
    const emits: Emit[] = [];
    // A transit-event clock's missed due times: its event is recorded after the claim, outside the transaction.
    let lateFire: { latest: number; missed: number; firstDueAt: number } | null = null;
    const pickup = (r: TriggerRecord): boolean => {
      lateFire = null;
      const before = r.history.length;
      this.noteClaim(r, now);
      const claimedNow = r.history.length > before;
      if (r.source.kind !== "clock") {
        if (now < r.lifetime.deadlineAt) return claimedNow;
        endOn(r, "expired", words.DEADLINE_PASSED_UNRUN, now, undefined, this.by);
        emits.push({ kind: "expired" });
        return true;
      }
      const deadline = r.lifetime.deadlineAt;
      const due = r.nextDueAt;
      if (due !== null && due <= now && due <= deadline) {
        const { count, latest } = dueTimesBetween(r.source.clock, r.startedAt ?? now, due, now, deadline);
        if (r.action.kind === "transit-event") {
          lateFire = { latest, missed: count, firstDueAt: due };
          return claimedNow;
        }
        this.fireClockOn(r, latest, now, { missed: count, firstDueAt: due }, emits);
        return true;
      }
      if (now < deadline) return claimedNow;
      endOn(r, "expired", words.DEADLINE_PASSED_UNRUN, now, undefined, this.by);
      emits.push({ kind: "expired" });
      return true;
    };
    const outcome = store.claim(t.record.id, this.runner, now, this.lease.ttlMs, (r) => this.admits(r), (r) => {
      if (!pickup(r)) return false;
      if (this.showsPerson) r.shownAt = now;
      return true;
    });
    if (!outcome.claimed) {
      if (outcome.record) t.record = outcome.record;
      return;
    }
    t.record = outcome.record;
    t.sealed = true;
    this.markSeen(t);
    this.leases.set(t.record.id, {
      id: t.record.id,
      holder: isLive(t.record) ? this.runner.id : null,
      holderKind: this.runner.kind,
      holderPid: this.runner.pid,
      holderHost: this.runner.host,
      fence: outcome.token.fence + (isLive(t.record) ? 0 : 1),
      acquiredAt: now,
      expiresAt: now + this.lease.ttlMs,
    });
    t.held = isLive(t.record) ? outcome.token : null;
    this.emitAll(t, emits);
    const late = lateFire as { latest: number; missed: number; firstDueAt: number } | null;
    if (t.held && late) {
      void this.fireWithEvent(t, (r, out) => {
        this.fireClockOn(r, late.latest, now, { missed: late.missed, firstDueAt: late.firstDueAt }, out);
      });
    } else if (t.held) this.arm(t);
  }

  /** A request nobody answered in time ends expired. */
  private lapse(t: Running): void {
    const now = this.deps.now();
    const result = this.control(t, (r) => {
      if (r.state !== "awaiting-approval" || now < r.lifetime.deadlineAt) return false;
      endOn(r, "expired", null, now, undefined, this.by);
    }, "if-verified");
    if (!("refused" in result)) this.emit("expired", t);
  }

  /** A session trigger whose window's lease lapsed ends cancelled. */
  private endOrphan(t: Running): void {
    const now = this.deps.now();
    const result = this.control(t, (r, ctx) => {
      if (r.state !== "waiting" || r.scope !== "session" || r.owner === this.runner.id || isTriggerLeaseLive(ctx.lease ?? undefined, now)) return false;
      endOn(r, "cancelled", words.WINDOW_GONE_DETAIL, now, undefined, this.by);
    }, "if-verified");
    if (!("refused" in result)) this.emit("cancelled", t);
  }

  /** Takes a wake left in the file, so only one window does; one this process cannot deliver is recorded undelivered. */
  private takePendingWake(t: Running): void {
    const now = this.deps.now();
    let taken: TriggerPendingWake | null = null;
    let here = false;
    const result = this.control(t, (r) => {
      if (!r.pendingWake) return false;
      taken = r.pendingWake;
      here = r.action.kind === "wake" && r.action.conversation !== null && r.action.conversation === this.conversation;
      r.pendingWake = null;
      if (!here) noteOn(r, "wake-undelivered", now, words.NOT_RUNNING_HERE_DETAIL, { dueAt: taken.dueAt, ranAt: taken.ranAt }, this.by);
    }, "if-verified");
    if ("refused" in result || taken === null) return;
    this.emitFolder({ kind: "pending-wake", record: copy(t.record), wake: taken, here });
    this.emit("wake", t);
  }

  /** Writes `shownAt = now` on what a person was just shown. */
  private markShown(ids: readonly string[], now: number): void {
    if (!this.showsPerson) return;
    for (const id of ids) {
      const t = this.all.get(id);
      if (!t) continue;
      this.control(t, (r) => {
        r.shownAt = now;
      }, "if-verified");
    }
  }

  // ── Writes ──

  /**
   * A held trigger's change: in memory, or fenced in the file. Returns the record it
   * wrote; null when it did not land. A refused write drops the trigger from this
   * runner: its check is aborted and its timers forgotten.
   */
  private commitHeld(t: Running, change: TriggerChange, options: { release?: boolean } = {}): TriggerRecord | null {
    if (!this.store) {
      if (change(t.record, { lease: null, sealed: true }) === false) return null;
      if (!isLive(t.record)) this.clear(t);
      return t.record;
    }
    if (!t.held) return null;
    const now = this.deps.now();
    const result = this.store.writeHeld(t.held, now, (r, ctx) => {
      if (r.state !== "waiting") return false;
      if (change(r, ctx) === false) return false;
      if (this.showsPerson) r.shownAt = now;
      return true;
    }, options);
    if (result.ok) {
      t.record = result.record;
      this.markSeen(t);
      if (!isLive(t.record) || options.release) {
        this.clear(t);
        t.held = null;
      }
      return t.record;
    }
    if (result.reason === "skipped") {
      if (result.record) t.record = result.record;
      this.markSeen(t);
      return null;
    }
    if (result.reason === "changed") this.store.releaseLease(t.held);
    this.drop(t);
    return null;
  }

  /** A change any process may make, guarded only by the transaction. */
  private control(t: Running, change: TriggerChange, seal: SealMode): TriggerRecord | TriggerRefusal {
    const store = this.store;
    if (!store) {
      if (change(t.record, { lease: null, sealed: true }) === false) return { refused: words.alreadyEnded(t.record.id, t.record.state) };
      return t.record;
    }
    const now = this.deps.now();
    const result = store.control(t.record.id, now, (r, ctx) => {
      if (change(r, ctx) === false) return false;
      if (this.showsPerson && seal !== "never") r.shownAt = now;
      return true;
    }, seal);
    if (!result.ok) {
      if (result.record) {
        t.record = result.record;
        this.markSeen(t);
      }
      if (result.reason === "skipped") {
        return { refused: isLive(t.record) ? words.notAwaitingApproval(t.record.id, t.record.state) : words.alreadyEnded(t.record.id, t.record.state) };
      }
      return { refused: result.reason === "busy" ? words.busyFolder(store.dir) : words.noSuchTrigger(t.record.id) };
    }
    t.record = result.record;
    if (seal === "always") t.sealed = true;
    else if (seal === "never") t.sealed = false;
    this.markSeen(t);
    if (!isLive(t.record) && t.held) {
      this.clear(t);
      t.held = null;
    }
    return t.record;
  }

  /** Lets a held project trigger go, recording why; it stays waiting for another runner. */
  private releaseHeld(t: Running, detail: string): void {
    const now = this.deps.now();
    this.clear(t);
    this.commitHeld(t, (r) => {
      noteOn(r, "released", now, detail, undefined, this.by);
    }, { release: true });
    t.held = null;
  }

  /** Stops running `t` here: its check is aborted and its timers forgotten. Writes nothing. */
  private drop(t: Running): void {
    this.clear(t);
    t.held = null;
  }

  private forget(t: Running): void {
    this.drop(t);
    this.all.delete(t.record.id);
    this.approvalShown.delete(t.record.id);
  }

  private find(id: string): Running | undefined {
    return this.all.get(id);
  }

  private sorted(): Running[] {
    return [...this.all.values()].sort((a, b) => Number(a.record.id.slice(1)) - Number(b.record.id.slice(1)));
  }

  private notAwaiting(t: Running): string {
    return isLive(t.record) ? words.notAwaitingApproval(t.record.id, t.record.state) : words.alreadyEnded(t.record.id, t.record.state);
  }

  // ── Timers ──

  /** Calls `fn` once the wall clock reaches `at`, never sleeping more than `recheckMs` at a time. */
  private alarm(at: number, fn: () => void): Alarm {
    const alarm: Alarm = { handle: null, cancelled: false };
    const step = (): void => {
      alarm.handle = null;
      if (alarm.cancelled) return;
      const left = at - this.deps.now();
      if (left <= 0) {
        fn();
        return;
      }
      alarm.handle = this.deps.setTimer(step, Math.min(TRIGGER_LIMITS.recheckMs, left));
    };
    alarm.handle = this.deps.setTimer(step, Math.min(TRIGGER_LIMITS.recheckMs, Math.max(0, at - this.deps.now())));
    return alarm;
  }

  private disarm(alarm: Alarm | null): void {
    if (!alarm) return;
    alarm.cancelled = true;
    if (alarm.handle !== null) this.deps.clearTimer(alarm.handle);
    alarm.handle = null;
  }

  /** Starts running a held, waiting trigger: its deadline, and its next check or clock step. */
  private arm(t: Running): void {
    if (t.record.state !== "waiting" || !t.held || t.firing) return;
    const source = t.record.source;
    if (source.kind === "clock") {
      this.armClock(t);
      return;
    }
    this.armDeadline(t);
    const now = this.deps.now();
    const last = t.record.lastCheckAt;
    const plannedAt = last === null ? now : Math.max(last + source.everyMs, now);
    t.plannedAt = plannedAt;
    const start = source.kind === "board" ? () => this.startReading(t) : () => this.startCheck(t);
    if (plannedAt <= now) start();
    else t.timer = this.alarm(plannedAt, start);
  }

  private armDeadline(t: Running): void {
    this.disarm(t.deadlineTimer);
    t.deadlineTimer = this.alarm(t.record.lifetime.deadlineAt, () => {
      t.deadlineTimer = null;
      if (t.record.state !== "waiting") return;
      const now = this.deps.now();
      const ended = this.endHeld(t, "expired", null, undefined, (r) => now >= r.lifetime.deadlineAt);
      // Renewed meanwhile: the file has the new deadline.
      if (!ended && t.held && t.record.state === "waiting") this.rearm(t);
    });
  }

  /** The deadline or due time changed: arm again from the record, leaving a running check alone. */
  private rearm(t: Running): void {
    if (t.record.source.kind === "clock") {
      this.disarm(t.timer);
      t.timer = null;
      this.armClock(t);
    } else {
      this.armDeadline(t);
    }
  }

  // ── Clock sources ──

  private armClock(t: Running): void {
    if (t.record.state !== "waiting") return;
    const deadline = t.record.lifetime.deadlineAt;
    const target = t.record.nextDueAt === null ? deadline : Math.min(t.record.nextDueAt, deadline);
    t.timer = this.alarm(target, () => {
      t.timer = null;
      this.clockStep(t);
    });
  }

  /**
   * The clock's moment came: a due time passed (several, after a sleep: one fire for the
   * latest), or the deadline did.
   *
   * The decision is made on the due time, never on `now`: every due time lies at or
   * before the deadline (nextDue keeps it so), and a timer's callback lands a little
   * after the moment it was armed for, so `now` is usually past a due time that equals
   * the deadline (every `--at`, and a repeating clock's last fire). Past the deadline a
   * due time still fires when it is at most one re-check step old; a sleep that carried
   * the clock further past its deadline ends it without a fire.
   */
  private clockStep(t: Running): void {
    if (t.record.state !== "waiting" || t.record.source.kind !== "clock") return;
    const now = this.deps.now();
    const deadline = t.record.lifetime.deadlineAt;
    const clock = t.record.source.clock;
    const startedAt = t.record.startedAt ?? now;
    const due = t.record.nextDueAt;
    if (due !== null && due <= now && due <= deadline) {
      const dueAt = latestDue(clock, startedAt, due, now, deadline);
      if (now <= deadline || now - dueAt <= TRIGGER_LIMITS.recheckMs) {
        const { count } = dueTimesBetween(clock, startedAt, due, now, deadline);
        const emits: Emit[] = [];
        // Only the live holder's write lands (the fence); a deadline moved earlier meanwhile is respected.
        const fire: FireChange = (r, out) => {
          if (dueAt > r.lifetime.deadlineAt && now > r.lifetime.deadlineAt + TRIGGER_LIMITS.recheckMs) return false;
          this.fireClockOn(r, dueAt, now, { missed: count, firstDueAt: due }, out);
        };
        if (t.record.action.kind === "transit-event") {
          void this.fireWithEvent(t, fire);
          return;
        }
        const done = this.commitHeld(t, (r) => fire(r, emits));
        if (done) {
          this.emitAll(t, emits);
          if (t.held && t.record.state === "waiting") this.armClock(t);
        } else if (t.held && t.record.state === "waiting") {
          this.armClock(t);
        }
        return;
      }
    }
    if (now >= deadline) {
      const ended = this.endHeld(t, "expired", null, undefined, (r) => now >= r.lifetime.deadlineAt);
      if (!ended && t.held && t.record.state === "waiting") this.armClock(t);
      return;
    }
    this.armClock(t);
  }

  /**
   * One fire of a clock on `r`, for `dueAt`, ran at `ranAt`. `late` (the count and the
   * earliest of the due times it stands for) is kept on the entry when the fire was late.
   * A once clock ends fired; a repeating one moves to its next due time, or ends expired
   * after its last.
   */
  private fireClockOn(r: TriggerRecord, dueAt: number, ranAt: number, late: { missed: number; firstDueAt: number }, emits: Emit[]): void {
    const source = r.source;
    if (source.kind !== "clock") return;
    r.fires += 1;
    const fire: FireTimes = { dueAt, ranAt };
    if (late.missed > 1 || ranAt - late.firstDueAt > TRIGGER_LIMITS.recheckMs) {
      fire.missed = late.missed;
      fire.firstDueAt = late.firstDueAt;
    }
    const detail = `fire ${r.fires}`;
    const deadline = r.lifetime.deadlineAt;
    if (!isRepeating(r)) {
      r.nextDueAt = null;
      endOn(r, "fired", detail, ranAt, fire, this.by);
      emits.push({ kind: "fired", wakeHere: this.leaveWake(r, ranAt) });
      return;
    }
    r.nextDueAt = nextDue(source.clock, r.startedAt ?? ranAt, ranAt, deadline);
    noteOn(r, "fired", ranAt, detail, fire, this.by);
    emits.push({ kind: "fired", wakeHere: this.leaveWake(r, ranAt) });
    // A fire at (or, late, past) the deadline was the last: end it now.
    if (r.nextDueAt === null && (dueAt >= deadline || ranAt >= deadline)) {
      endOn(r, "expired", null, ranAt, undefined, this.by);
      emits.push({ kind: "expired" });
    }
  }

  /**
   * For a fire of a wake action this process cannot deliver (no capsule here, or another
   * conversation's): the message waits in the file, replacing an older one. Returns
   * whether the wake is delivered here.
   */
  private leaveWake(r: TriggerRecord, now: number): boolean {
    if (r.action.kind !== "wake") return true;
    if (!this.store) return true;
    if (this.conversation !== null && r.action.conversation === this.conversation) return true;
    const wake = wakeOf(r);
    if (!wake) return true;
    if (r.pendingWake) {
      const older = r.pendingWake;
      noteOn(r, "wake-coalesced", now, words.coalescedDetail(older.fire, wake.fire), { dueAt: older.dueAt, ranAt: older.ranAt }, this.by);
    }
    r.pendingWake = { text: wake.text, dueAt: wake.dueAt, ranAt: wake.ranAt, fire: wake.fire };
    return false;
  }

  // ── Command sources ──

  private startCheck(t: Running): void {
    t.timer = null;
    const now = this.deps.now();
    if (t.record.state !== "waiting" || !t.held || t.check || now >= t.record.lifetime.deadlineAt) return;
    if (t.record.source.kind !== "command") return;
    const controller = new AbortController();
    const check = { controller, startedAt: now, dueAt: t.plannedAt ?? now };
    t.check = check;
    const { command, cwd, everyMs } = t.record.source;
    const limitMs = Math.max(TRIGGER_LIMITS.checkLimitFactor * everyMs, TRIGGER_LIMITS.checkLimitFloorMs);
    let pending: Promise<CheckResult>;
    try {
      pending = this.deps.runCheck(command, cwd, limitMs, controller.signal);
    } catch (err) {
      pending = Promise.resolve({ exit: CHECK_NOT_STARTED_EXIT, lastOutput: errorMessage(err) });
    }
    pending.then(
      (result) => this.finishCheck(t, check, result),
      (err: unknown) => this.finishCheck(t, check, { exit: CHECK_NOT_STARTED_EXIT, lastOutput: errorMessage(err) }),
    );
  }

  private finishCheck(t: Running, check: NonNullable<Running["check"]>, result: CheckResult): void {
    // A check aborted by a deadline, a cancel, a lost lease or the window closing is discarded.
    if (t.check !== check || check.controller.signal.aborted || t.record.state !== "waiting") return;
    if (t.record.source.kind !== "command") return;
    t.check = null;
    const now = this.deps.now();
    const emits: Emit[] = [];
    const apply: FireChange = (r, out) => {
      if (r.source.kind !== "command" || now >= r.lifetime.deadlineAt) return false;
      const previousExit = r.lastExit;
      r.checks += 1;
      r.lastExit = result.exit;
      r.lastOutput = result.lastOutput === "" ? null : result.lastOutput;
      r.lastCheckAt = now;
      const detail = `check ${r.checks} exited ${result.exit}`;
      if (result.exit === 0) {
        r.fires += 1;
        endOn(r, "fired", detail, now, { dueAt: check.dueAt, ranAt: now }, this.by);
        out.push({ kind: "fired", wakeHere: this.leaveWake(r, now) });
        return;
      }
      if (previousExit !== null && previousExit !== result.exit) {
        noteOn(r, "changed", now, `${detail} (check ${r.checks - 1} exited ${previousExit})`, undefined, this.by);
        out.push({ kind: "changed", previousExit });
      } else {
        out.push({ kind: "check" });
      }
    };
    if (result.exit === 0 && t.record.action.kind === "transit-event") {
      void this.fireWithEvent(t, apply);
      return;
    }
    const done = this.commitHeld(t, (r) => apply(r, emits));
    if (!done) return;
    this.emitAll(t, emits);
    if (t.record.state !== "waiting" || !t.held || t.record.source.kind !== "command") return;
    const nextAt = Math.max(check.startedAt + t.record.source.everyMs, now);
    if (nextAt >= t.record.lifetime.deadlineAt) return; // the deadline timer ends it
    t.plannedAt = nextAt;
    t.timer = this.alarm(nextAt, () => this.startCheck(t));
  }

  // ── Board sources ──

  private startReading(t: Running): void {
    t.timer = null;
    const now = this.deps.now();
    if (t.record.state !== "waiting" || !t.held || t.check || t.firing || now >= t.record.lifetime.deadlineAt) return;
    const source = t.record.source;
    if (source.kind !== "board") return;
    const check = { controller: new AbortController(), startedAt: now, dueAt: t.plannedAt ?? now };
    t.check = check;
    const cursor = t.record.boardCursor;
    const failed = (err: unknown): BoardReading => ({ kind: "reading", detail: words.boardUnreadable(errorText(err)), stage: null, cursor });
    let pending: Promise<BoardReading>;
    try {
      pending = this.board.read(source, t.record.condition, { startedAt: t.record.startedAt ?? now, cursor });
    } catch (err) {
      pending = Promise.resolve(failed(err));
    }
    pending.then(
      (reading) => this.finishReading(t, check, reading),
      (err: unknown) => this.finishReading(t, check, failed(err)),
    );
  }

  /**
   * A reading came back. A busy board is not a reading: the next interval tries again.
   * A reading counts as a check; one whose detail differs from the last writes `changed`;
   * one that meets the condition fires, once.
   */
  private finishReading(t: Running, check: NonNullable<Running["check"]>, reading: BoardReading): void {
    if (t.check !== check || check.controller.signal.aborted || t.record.state !== "waiting") return;
    if (t.record.source.kind !== "board") return;
    t.check = null;
    const now = this.deps.now();
    if (reading.kind === "busy") {
      this.planReading(t, check.startedAt, now);
      return;
    }
    const previousStage = t.lastStage;
    t.lastStage = reading.stage;
    const apply: FireChange = (r, out) => {
      if (r.source.kind !== "board" || now >= r.lifetime.deadlineAt) return false;
      const previous = r.lastOutput;
      r.checks += 1;
      r.lastOutput = reading.detail;
      r.lastCheckAt = now;
      r.boardCursor = reading.cursor;
      if (reading.kind === "met") {
        r.fires += 1;
        const condition = r.condition;
        const detail =
          reading.event !== null && condition.kind === "event-recorded"
            ? words.eventSeenLine(condition.name, reading.card.number, reading.event.eventId, reading.event.actor)
            : words.reachedLine(reading.card.number, labelLine(reading.card.title), condition.kind === "reaches-stage" ? condition.stage : "", r.checks);
        endOn(r, "fired", detail, now, { dueAt: check.dueAt, ranAt: now }, this.by);
        out.push({ kind: "fired", wakeHere: this.leaveWake(r, now) });
        return;
      }
      if (previous === null || previous === reading.detail) {
        out.push({ kind: "check" });
        return;
      }
      const n = r.source.card?.number ?? null;
      const moved = n !== null && previousStage && reading.stage && previousStage !== reading.stage;
      const detail = moved ? words.cardMoved(n, previousStage, reading.stage!) : words.readingChanged(reading.detail, previous);
      const tail = moved ? words.cardNowIn(n, reading.stage!, previousStage) : words.readingChanged(reading.detail, previous);
      noteOn(r, "changed", now, detail, undefined, this.by);
      out.push({ kind: "changed", readingChange: tail });
    };
    if (reading.kind === "met" && t.record.action.kind === "transit-event") {
      void this.fireWithEvent(t, apply);
      return;
    }
    const emits: Emit[] = [];
    const done = this.commitHeld(t, (r) => apply(r, emits));
    if (!done) return;
    this.emitAll(t, emits);
    this.planReading(t, check.startedAt, now);
  }

  /** The next reading: `everyMs` after the last one started, or now if that is later; none once the deadline has come. */
  private planReading(t: Running, startedAt: number, now: number): void {
    if (t.record.state !== "waiting" || !t.held || t.record.source.kind !== "board") return;
    const nextAt = Math.max(startedAt + t.record.source.everyMs, now);
    if (nextAt >= t.record.lifetime.deadlineAt) return; // the deadline timer ends it
    t.plannedAt = nextAt;
    t.timer = this.alarm(nextAt, () => this.startReading(t));
  }

  // ── The transit-event action ──

  /**
   * A fire of a trigger that records a domain event. The holder first confirms its lease
   * with a fenced heartbeat, and records nothing when that fails. Then the event is
   * recorded (before the fire: at least once), and the fire is written with
   * `event-recorded` or `event-not-recorded` after `fired`, in one fenced write. A failed
   * record is not retried. `fire` is the fire's change on the record.
   */
  private async fireWithEvent(t: Running, fire: FireChange): Promise<void> {
    const action = t.record.action;
    if (action.kind !== "transit-event" || t.firing) return;
    this.disarm(t.timer);
    this.disarm(t.deadlineTimer);
    t.timer = null;
    t.deadlineTimer = null;
    const now = this.deps.now();
    if (this.store && (!t.held || !this.store.heartbeat(t.held, now, this.lease.ttlMs))) {
      this.drop(t);
      return;
    }
    // What the fire will say, for the event's note: the fire applied to a copy.
    const preview = copy(t.record);
    if (fire(preview, []) === false) {
      this.arm(t);
      return;
    }
    const note = words.eventNote(t.record.id, labelLine(t.record.label), fireEventWords(preview));
    const actor = words.eventActor(this.board.user(), t.record.id);
    t.firing = true;
    let outcome: EventRecordOutcome;
    try {
      outcome = await this.board.record(action, { actor, reason: note, note });
    } catch (err) {
      outcome = { ok: false, message: errorText(err) };
    }
    t.firing = false;
    if (this.stopped) return;
    const at = this.deps.now();
    const emits: Emit[] = [];
    const done = this.commitHeld(t, (r) => {
      if (r.action.kind !== "transit-event" || fire(r, emits) === false) return false;
      const entry: TriggerHistoryEntry = outcome.ok
        ? { at, event: "event-recorded", detail: words.eventRecordedDetail(outcome.eventId, r.action.card.number) }
        : { at, event: "event-not-recorded", detail: outcome.message };
      if (this.by !== undefined) entry.by = this.by;
      let fired = -1;
      for (let i = r.history.length - 1; i >= 0; i--) {
        if (r.history[i].event === "fired") {
          fired = i;
          break;
        }
      }
      r.history.splice(fired < 0 ? r.history.length : fired + 1, 0, entry);
    });
    if (!done) {
      if (t.held && t.record.state === "waiting") this.arm(t);
      return;
    }
    for (const e of emits) if (e.kind === "fired") e.eventOutcome = outcome;
    this.emitAll(t, emits);
    if (t.held && t.record.state === "waiting") this.arm(t);
  }

  /** Ends a held trigger (without a store: any trigger); `when` must hold of the file's record. */
  private endHeld(
    t: Running,
    state: Exclude<TriggerState, "awaiting-approval" | "waiting">,
    detail: string | null,
    fire?: FireTimes,
    when?: (r: TriggerRecord) => boolean,
  ): boolean {
    const now = this.deps.now();
    this.clear(t);
    if (!this.store) {
      endOn(t.record, state, detail, now, fire);
      this.emit(state, t);
      return true;
    }
    const done = this.commitHeld(t, (r) => {
      if (when && !when(r)) return false;
      endOn(r, state, detail, now, fire, this.by);
    });
    if (!done) return false;
    this.emit(state, t);
    return true;
  }

  /** Stops its timers and aborts a running check. */
  private clear(t: Running): void {
    this.disarm(t.timer);
    this.disarm(t.deadlineTimer);
    t.timer = null;
    t.deadlineTimer = null;
    if (t.check) {
      t.check.controller.abort();
      t.check = null;
    }
  }

  private emit(kind: TriggerEventKind, t: Running, previousExit?: number, wakeHere?: boolean, extra: Pick<Emit, "eventOutcome" | "readingChange"> = {}): void {
    const event: TriggerEvent = { kind, record: copy(t.record) };
    if (previousExit !== undefined) event.previousExit = previousExit;
    if (wakeHere !== undefined) event.wakeHere = wakeHere;
    if (extra.eventOutcome !== undefined) event.eventOutcome = extra.eventOutcome;
    if (extra.readingChange !== undefined) event.readingChange = extra.readingChange;
    for (const listener of [...this.listeners]) listener(event);
  }

  private emitAll(t: Running, emits: readonly Emit[]): void {
    for (const e of emits) this.emit(e.kind, t, e.previousExit, e.wakeHere, e);
  }

  private emitFolder(event: TriggerFolderEvent): void {
    for (const listener of [...this.folderListeners]) listener(event);
  }
}

type FireTimes = { dueAt: number; ranAt: number; missed?: number; firstDueAt?: number };

function errorText(err: unknown): string {
  return (errorMessage(err)).replace(/\s*[\r\n]+\s*/g, " ").trim();
}

function fmt(ms: number): string {
  if (ms > 0 && ms % 3_600_000 === 0) return `${ms / 3_600_000}h`;
  if (ms > 0 && ms % 60_000 === 0) return `${ms / 60_000}m`;
  return `${Math.round(ms / 1000)}s`;
}

/** Appends a history entry; `by` and the fire's times only when given. */
function noteOn(r: TriggerRecord, event: TriggerHistoryEvent, at: number, detail: string | null = null, fire?: FireTimes, by?: string): void {
  const entry: TriggerHistoryEntry = { at, event, detail };
  if (fire) {
    entry.dueAt = fire.dueAt;
    entry.ranAt = fire.ranAt;
  }
  if (by !== undefined) entry.by = by;
  if (fire?.missed !== undefined) entry.missed = fire.missed;
  if (fire?.firstDueAt !== undefined) entry.firstDueAt = fire.firstDueAt;
  r.history.push(entry);
}

/** Ends `r` in `state` at `at`, with the history entry. */
export function endOn(
  r: TriggerRecord,
  state: Exclude<TriggerState, "awaiting-approval" | "waiting">,
  detail: string | null,
  at: number,
  fire?: FireTimes,
  by?: string,
): void {
  r.state = state;
  r.endedAt = at;
  r.nextDueAt = null;
  noteOn(r, state, at, detail, fire, by);
}

interface BuildOptions {
  /** The runner id that adds it; history `by`. */
  by?: string;
  /** Session scope, added by a person: the window that owns it. */
  owner: string | null;
  /** A wake added by a person: the conversation of the window that added it. */
  conversation: string | null;
  shownAt: number | null;
}

/**
 * The record of a new trigger. A person's starts now (`waiting`, its first due time
 * found); anything else is a request (`awaiting-approval`) that lapses at its lifetime.
 */
export function buildTriggerRecord(
  spec: TriggerAnySpec,
  origin: TriggerOrigin,
  id: string,
  now: number,
  options: BuildOptions,
): TriggerRecord {
  const clock = "clock" in spec ? spec.clock : null;
  const board = "board" in spec ? spec : null;
  const forMs = clock?.kind === "at" ? Math.max(0, clock.at - now) : spec.forMs;
  const person = origin === "person";
  const record: TriggerRecord = {
    v: 1,
    id,
    label: spec.label,
    origin,
    scope: spec.scope ?? "project",
    owner: options.owner,
    state: person ? "waiting" : "awaiting-approval",
    source: "clock" in spec
      ? { kind: "clock", clock: structuredClone(spec.clock) }
      : "board" in spec
        ? structuredClone(spec.board)
        : { kind: "command", command: spec.command, cwd: spec.cwd, everyMs: spec.everyMs },
    condition: clock ? { kind: "due" } : board ? structuredClone(board.condition) : { kind: "exit-zero" },
    action:
      spec.wake !== undefined
        ? { kind: "wake", prompt: spec.wake, conversation: options.conversation }
        : spec.event !== undefined
          ? structuredClone(spec.event)
          : { kind: "tell-person" },
    lifetime: { forMs, deadlineAt: now + forMs },
    createdAt: now,
    startedAt: person ? now : null,
    endedAt: null,
    checks: 0,
    lastExit: null,
    lastOutput: null,
    lastCheckAt: null,
    fires: 0,
    nextDueAt: person && clock ? nextDue(clock, now, now, now + forMs) : null,
    pendingWake: null,
    shownAt: options.shownAt,
    boardCursor: null,
    history: [],
  };
  noteOn(record, person ? "added" : "requested", now, null, undefined, options.by);
  return record;
}

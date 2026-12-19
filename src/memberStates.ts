import {
  A2AAbortError,
  A2AMethodNotServedError,
  A2AProtocolError,
  A2ATransportError,
  A2AUnauthorizedError,
  CapsuleNotReachableError,
  capsuleUrl,
  connect,
  freshProcessState,
  hasDoor,
  NO_DOOR_REASON,
} from "./capsuleRegistry.js";
import type { CapsuleHandle, CapsuleRecord, Formation, ProcessState } from "./capsuleRegistry.js";

// ── What each member of an open team is doing, kept current ─────────────────
//
// A member's state is read from its own door: the live tasks it holds, by state. The
// local process check comes first, so a member whose process is gone is ended without a
// request, and is never asked again.

export type MemberState =
  | { kind: "working"; tasks: number }
  | { kind: "waiting"; tasks: number } // input-required on the door
  | { kind: "idle" }
  | { kind: "not-answering"; reason: string }
  | { kind: "ended"; reason: string };

/** Time from the end of one round of probes to the start of the next. */
export const MEMBER_STATE_INTERVAL_MS = 5000;

/** What FormationScreen reads; undefined from get() means not probed yet ("checking…"). */
export interface MemberStateSource {
  get(sessionId: string): MemberState | undefined;
  /** A round at once, then one every interval after the last finished. */
  resume(onChange: () => void): void;
  pause(): void;
  /** Sticky: the member is never probed again. */
  markEnded(sessionId: string, reason: string): void;
}

interface MemberProbeDeps {
  processState?: (record: Pick<CapsuleRecord, "pid" | "processStart">) => ProcessState;
  /** Per request; default 2000. */
  timeoutMs?: number;
}

// Asked in this order, stopping at the first that answers any task: a member waiting
// for input is waiting whatever else it does, and one with a task under way is working.
const FILTERS = [
  { status: "input-required", kind: "waiting" },
  { status: "working", kind: "working" },
  { status: "submitted", kind: "working" },
] as const;

/** Why a door did not answer `ListTasks`, in words that never carry the error's own text. */
function doorReason(err: unknown): string {
  if (err instanceof CapsuleNotReachableError || err instanceof A2ATransportError) return "its door did not answer";
  if (err instanceof A2AAbortError) return "its door did not answer in time";
  if (err instanceof A2AUnauthorizedError) {
    if (err.status === 403) return "its door refused the record's door token for listing its tasks (HTTP 403)";
    return err.tokenPresented
      ? "its door did not accept the record's door token (HTTP 401)"
      : "its door requires a door token and none was presented (HTTP 401)";
  }
  if (err instanceof A2AMethodNotServedError) return "its door does not list its tasks";
  if (err instanceof A2AProtocolError) return "its door's answer could not be read";
  return "its door could not be asked";
}

/**
 * A probe for one member at a time: the process check, then up to three filtered
 * `ListTasks` requests. A running member with no door reads `not-answering` with
 * {@link NO_DOOR_REASON}, and nothing is dialled. One connection per session is kept and reused, and dropped
 * after a failed probe so the next one connects afresh. Never rejects.
 */
export function createMemberProbe(deps: MemberProbeDeps = {}): (record: CapsuleRecord) => Promise<MemberState> {
  const processState = deps.processState ?? freshProcessState;
  const timeoutMs = deps.timeoutMs ?? 2000;
  const handles = new Map<string, Promise<CapsuleHandle>>();

  return async (record) => {
    const { sessionId } = record;
    let proc: ProcessState;
    try {
      proc = processState(record);
    } catch {
      proc = { kind: "unverified", reason: "its process could not be checked" };
    }
    if (proc.kind === "gone") {
      handles.delete(sessionId);
      return { kind: "ended", reason: proc.reason };
    }
    // A running member `mur ps` lists with no door has nothing to ask.
    if (!hasDoor(record)) return { kind: "not-answering", reason: NO_DOOR_REASON };

    try {
      let pending = handles.get(sessionId);
      if (pending === undefined) {
        // Read off the record itself: the token is non-enumerable and never copied.
        const token = typeof record.doorToken === "string" && record.doorToken !== "" ? record.doorToken : undefined;
        pending = connect(capsuleUrl(record.url), { timeoutMs, ...(token === undefined ? {} : { token }) });
        handles.set(sessionId, pending);
      }
      const handle = await pending;
      for (const filter of FILTERS) {
        const tasks = await handle.listTasks({ status: filter.status }, { timeoutMs });
        if (tasks.length > 0) return { kind: filter.kind, tasks: tasks.length };
      }
      return { kind: "idle" };
    } catch (err) {
      handles.delete(sessionId);
      return { kind: "not-answering", reason: doorReason(err) };
    }
  };
}

function sameState(a: MemberState | undefined, b: MemberState): boolean {
  if (a === undefined || a.kind !== b.kind) return false;
  switch (b.kind) {
    case "working":
    case "waiting":
      return (a as { tasks: number }).tasks === b.tasks;
    case "not-answering":
    case "ended":
      return (a as { reason: string }).reason === b.reason;
    case "idle":
      return true;
  }
}

/**
 * Probes every member of one team not yet ended, in parallel, one round at a time. The
 * next round starts `intervalMs` after the previous one finished, so rounds never
 * overlap. Its timer never holds the process open.
 */
export class MemberStatePoller implements MemberStateSource {
  private readonly states = new Map<string, MemberState>();
  private readonly intervalMs: number;
  private readonly probe: (record: CapsuleRecord) => Promise<MemberState>;
  private onChange: (() => void) | undefined;
  private active = false;
  private inRound = false;
  // A resume that came while a round was still out: the next round runs as soon as it is back.
  private roundOwed = false;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly formation: Formation,
    opts: { intervalMs?: number; probe?: (record: CapsuleRecord) => Promise<MemberState> } = {},
  ) {
    this.intervalMs = opts.intervalMs ?? MEMBER_STATE_INTERVAL_MS;
    this.probe = opts.probe ?? createMemberProbe();
  }

  get(sessionId: string): MemberState | undefined {
    return this.states.get(sessionId);
  }

  resume(onChange: () => void): void {
    this.onChange = onChange;
    if (this.active) return;
    this.active = true;
    if (this.inRound) this.roundOwed = true;
    else void this.round();
  }

  pause(): void {
    this.active = false;
    this.roundOwed = false;
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
  }

  markEnded(sessionId: string, reason: string): void {
    if (this.states.get(sessionId)?.kind === "ended") return;
    this.states.set(sessionId, { kind: "ended", reason });
  }

  private async round(): Promise<void> {
    this.inRound = true;
    const due = this.formation.members.filter((m) => this.states.get(m.record.sessionId)?.kind !== "ended");
    const answers = await Promise.all(
      due.map(async (m) => {
        try {
          return await this.probe(m.record);
        } catch {
          return undefined;
        }
      }),
    );
    let changed = false;
    due.forEach((m, i) => {
      const id = m.record.sessionId;
      const answer = answers[i];
      const before = this.states.get(id);
      // Marked ended while this round was out: that stays.
      if (answer === undefined || before?.kind === "ended" || sameState(before, answer)) return;
      this.states.set(id, answer);
      changed = true;
    });
    this.inRound = false;
    if (changed) this.onChange?.();
    if (!this.active) return;
    if (this.roundOwed) {
      this.roundOwed = false;
      void this.round();
      return;
    }
    this.timer = setTimeout(() => {
      this.timer = undefined;
      if (this.active) void this.round();
    }, this.intervalMs);
    this.timer.unref?.();
  }
}

// The words, the summary and which member can be watched are pure, and live with the
// rest of the team's words so the screens can draw them without importing this module.
export {
  isWatchable,
  liveCounts,
  liveSummary,
  memberState,
  memberStateWords,
  memberStatusDetail,
} from "./formationView.js";
export type { LiveCounts } from "./formationView.js";

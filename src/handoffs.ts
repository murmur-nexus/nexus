// The work a session handed on: every `delegate-task` (a sub-capsule) and `call-member`
// (another team member) its tasks called, and the subagents and background shells a
// harness ran inside itself, as rows of a tree. Pure: no terminal, no door, no clock —
// every call is given its `now`.
//
// The rows come only from what nexus already receives: a tool call's started event and
// its result artifact on the calling task, that task's end, and — once nexus follows a
// child's own door — the child's events. Murmur marks no single hand-off's end on any
// stream, so a row ends when its child's task ends (seen on the child's door) or when the
// task that handed it on ends, whichever nexus sees first.

import type { A2AEvent, TaskStatus } from "./client.js";

type HandoffKind = "sub-capsule" | "member" | "subagent" | "background-shell";

/** `starting`: the call is still being written, or has not answered yet. */
type HandoffState = "starting" | "working" | "waiting" | "done" | "failed";

/**
 * Whether nexus can open a watch on the row's capsule: not looked up yet, found, not
 * found (with why), or run inside the harness, where no door exists.
 */
export type HandoffReach =
  | { kind: "pending" }
  | { kind: "reachable" }
  | { kind: "unreachable"; reason: string }
  | { kind: "inside-harness" };

/** Where an event came from: the session's own door, or the door of row `rowId`'s child. */
export type HandoffSource = { kind: "session" } | { kind: "row"; rowId: string };

export interface HandoffRow {
  readonly id: string;
  readonly parentId?: string;
  /** 0 for what the session handed on, 1 for what that child handed on, and so on. */
  readonly depth: number;
  readonly kind: HandoffKind;
  /** The member's roster name, the sub-capsule's bare name, or the shell's id. */
  readonly name?: string;
  /** `name@version`: a sub-capsule's from its result, a member's once its record is found. */
  readonly capsule?: string;
  readonly state: HandoffState;
  /** Why a failed row failed. */
  readonly reason?: string;
  readonly startedAt: number;
  /** When nexus saw the row end. */
  readonly settledAt?: number;
  /** The task that made the call. */
  readonly callerTaskId: string;
  /** A sub-capsule's own session. */
  readonly sessionId?: string;
  /** The task a member call started on the member. */
  readonly memberTaskId?: string;
  readonly callId?: string;
  readonly delegationId?: string;
  readonly reach: HandoffReach;
  /** Whether nexus follows the child's door with an observer watch. */
  readonly followed: boolean;
}

/** How long a finished row stays after nexus saw it finish. */
export const HANDOFF_DONE_LINGER_MS = 30_000;
/** Depths 0, 1 and 2 exist; only rows above the deepest level are followed. */
const HANDOFF_MAX_DEPTH = 3;
export const HANDOFF_PANEL_MAX_ROWS = 8;
/** Time between two `mur ps --json` reads for rows whose door is not found yet. */
export const HANDOFF_REACH_RETRY_MS = 5_000;
export const HANDOFF_TICK_MS = 1_000;
export const INSIDE_HARNESS_NOTE = "inside the harness, nexus cannot open it";
export const NOTHING_HANDED_ON = "Nothing has been handed on in this session.";

/** The subagent tool of Claude Code; older builds call it `Task`. Murmur's names are lowercase, so these cannot collide. */
const SUBAGENT_TOOLS = new Set(["Agent", "Task"]);
const BACKGROUND_SHELL = /Command running in background with ID: *(\S+)/;

type MutableRow = { -readonly [K in keyof HandoffRow]: HandoffRow[K] };

// ── Wire text ────────────────────────────────────────────────────────────────

/**
 * Text from a capsule made safe for one terminal row: escape sequences and every other
 * C0/C1 control character removed, whitespace collapsed to single spaces, trimmed.
 */
export function sanitizeWireText(text: string): string {
  return text
    // CSI, OSC (BEL- or ST-terminated), and the other ESC-introduced strings.
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?/g, "")
    .replace(/\x1b[PX^_][^\x1b]*(?:\x1b\\)?/g, "")
    .replace(/\x1b[@-_]?/g, "")
    .replace(/\x9b[0-?]*[ -/]*[@-~]/g, "")
    .replace(/[\t\n\v\f\r]/g, " ")
    .replace(/[\x00-\x1f\x7f-\x9f]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function wire(value: unknown): string | undefined {
  if (typeof value !== "string" && typeof value !== "number") return undefined;
  const text = sanitizeWireText(String(value));
  return text === "" ? undefined : text;
}

// ── Results ──────────────────────────────────────────────────────────────────

const FENCE_OPEN = "<untrusted-content source=";

/**
 * The JSON object a tool's result carries: the content itself when it is an object, a
 * JSON string, or a fenced string — the fence's opening line dropped, and the first line
 * that parses as a JSON object taken, so a closing fence and a note line after it are
 * allowed. Undefined when there is none.
 */
function resultObject(content: unknown): Record<string, unknown> | undefined {
  if (content !== null && typeof content === "object" && !Array.isArray(content)) {
    return content as Record<string, unknown>;
  }
  if (typeof content !== "string") return undefined;
  let text = content.trim();
  if (text.startsWith(FENCE_OPEN)) {
    const nl = text.indexOf("\n");
    text = nl < 0 ? "" : text.slice(nl + 1);
  }
  const whole = parseObject(text.trim());
  if (whole) return whole;
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    const parsed = parseObject(trimmed);
    if (parsed) return parsed;
  }
  return undefined;
}

function parseObject(text: string): Record<string, unknown> | undefined {
  if (!text.startsWith("{")) return undefined;
  try {
    const value: unknown = JSON.parse(text);
    return value !== null && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

interface DelegateResult {
  delegation_id?: string;
  session_id?: string;
  capsule?: string;
  version?: string;
  status?: string;
  output?: string;
  child_workdir?: string;
}

interface MemberCallResult {
  call_id?: string;
  member?: string;
  status?: string;
  task_id?: string;
  output?: string;
}

function stringFields<T>(obj: Record<string, unknown>, keys: readonly string[]): T {
  const out: Record<string, string> = {};
  for (const key of keys) {
    const value = obj[key];
    if (typeof value === "string") out[key] = value;
  }
  return out as T;
}

/** A `delegate-task` result in any shape it arrives in; undefined when it carries no JSON (a refusal). */
export function parseDelegateResult(content: unknown): DelegateResult | undefined {
  const obj = resultObject(content);
  return obj
    ? stringFields<DelegateResult>(obj, ["delegation_id", "session_id", "capsule", "version", "status", "output", "child_workdir"])
    : undefined;
}

/** A `call-member` result in any shape it arrives in; undefined when it carries no JSON (a refusal). */
export function parseMemberCallResult(content: unknown): MemberCallResult | undefined {
  const obj = resultObject(content);
  return obj ? stringFields<MemberCallResult>(obj, ["call_id", "member", "status", "task_id", "output"]) : undefined;
}

function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (content == null) return "";
  try {
    return JSON.stringify(content);
  } catch {
    return "";
  }
}

// ── Words ────────────────────────────────────────────────────────────────────

/** `12s`, `3m 05s`, `1h 07m`. */
export function formatElapsed(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, "0")}s`;
  return `${Math.floor(seconds / 3600)}h ${String(Math.floor((seconds % 3600) / 60)).padStart(2, "0")}m`;
}

function endWord(state: TaskStatus["state"]): string {
  return state === "unknown" ? "in an unknown state" : state;
}

function isSettled(row: Pick<HandoffRow, "state">): boolean {
  return row.state === "done" || row.state === "failed";
}

function isHarness(row: Pick<HandoffRow, "kind">): boolean {
  return row.kind === "subagent" || row.kind === "background-shell";
}

/** One row as plain text, before styling: kind and name, capsule, state, time, then a note. */
export function handoffRowText(row: HandoffRow, now: number): string {
  const parts: string[] = [];
  switch (row.kind) {
    case "member":
      parts.push(row.name !== undefined ? `member ${row.name}` : "member");
      if (row.capsule !== undefined) parts.push(row.capsule);
      break;
    case "sub-capsule": {
      const label = row.capsule ?? row.name;
      parts.push(label !== undefined ? `sub-capsule ${label}` : "sub-capsule");
      break;
    }
    case "subagent":
      parts.push("subagent");
      break;
    case "background-shell":
      parts.push(row.name !== undefined ? `background shell ${row.name}` : "background shell");
      break;
  }
  if (isHarness(row)) parts.push(INSIDE_HARNESS_NOTE);
  parts.push(row.state);
  parts.push(formatElapsed((row.settledAt ?? now) - row.startedAt));
  if (row.state === "failed") {
    if (row.reason !== undefined) parts.push(row.reason);
  } else if (!isSettled(row) && row.state !== "starting") {
    if (row.reach.kind === "pending") parts.push("finding its door…");
    else if (row.reach.kind === "unreachable") parts.push(`nexus cannot reach it: ${row.reach.reason}`);
  }
  return parts.join(" · ");
}

// ── The tracker ──────────────────────────────────────────────────────────────

export class HandoffTracker {
  private readonly byId = new Map<string, MutableRow>();
  // Insertion order breaks ties between rows that started in the same millisecond.
  private readonly order = new Map<string, number>();
  private counter = 0;

  /**
   * Takes one event from `source`. Returns whether any row changed. Only tool-call
   * started events, artifacts and statuses can change anything.
   */
  note(source: HandoffSource, event: A2AEvent, now: number): boolean {
    if (source.kind === "session") return this.noteCaller(undefined, event, now);
    const parent = this.byId.get(source.rowId);
    if (!parent || isSettled(parent) || !("taskId" in event)) return false;
    // A member's door carries every task the member runs; only the one this call started is the hand-off's.
    if (parent.kind === "member" && (parent.memberTaskId === undefined || parent.memberTaskId !== event.taskId)) return false;
    if (parent.kind !== "member" && parent.kind !== "sub-capsule") return false;
    let changed = false;
    if (event.type === "TaskStatusUpdateEvent") changed = this.noteChildStatus(parent, event, now) || changed;
    return this.noteCaller(parent, event, now) || changed;
  }

  /** Fills a row's reach, and a member's capsule once its record is found. */
  setReach(rowId: string, reach: HandoffReach, capsule?: string): boolean {
    const row = this.byId.get(rowId);
    if (!row) return false;
    const nextCapsule = capsule !== undefined ? wire(capsule) : undefined;
    const same =
      JSON.stringify(row.reach) === JSON.stringify(reach) && (nextCapsule === undefined || nextCapsule === row.capsule);
    if (same) return false;
    row.reach = reach.kind === "unreachable" ? { kind: "unreachable", reason: sanitizeWireText(reach.reason) } : reach;
    if (nextCapsule !== undefined) row.capsule = nextCapsule;
    return true;
  }

  setFollowed(rowId: string, followed: boolean): void {
    const row = this.byId.get(rowId);
    if (row) row.followed = followed;
  }

  /**
   * Removes a settled row and its settled descendants. False, and nothing removed, when
   * the row is live or has a live descendant.
   */
  dismiss(rowId: string): boolean {
    const row = this.byId.get(rowId);
    if (!row || !isSettled(row)) return false;
    const descendants = this.descendantsOf(rowId);
    if (descendants.some((d) => !isSettled(d))) return false;
    for (const d of descendants) this.remove(d.id);
    this.remove(rowId);
    return true;
  }

  /**
   * Removes `done` rows that finished at least {@link HANDOFF_DONE_LINGER_MS} ago and
   * have no row left under them. `failed` rows stay until dismissed.
   */
  prune(now: number): boolean {
    let changed = false;
    let removed = true;
    while (removed) {
      removed = false;
      for (const row of [...this.byId.values()]) {
        if (row.state !== "done" || row.settledAt === undefined) continue;
        if (row.settledAt + HANDOFF_DONE_LINGER_MS > now) continue;
        if (this.childrenOf(row.id).length > 0) continue;
        this.remove(row.id);
        removed = true;
        changed = true;
      }
    }
    return changed;
  }

  /** Every row in tree order: parents by start, each followed by its descendants. */
  rows(): HandoffRow[] {
    const out: HandoffRow[] = [];
    const walk = (parentId: string | undefined): void => {
      for (const row of this.sorted([...this.byId.values()].filter((r) => r.parentId === parentId))) {
        out.push(row);
        walk(row.id);
      }
    };
    walk(undefined);
    return out;
  }

  get(rowId: string): HandoffRow | undefined {
    return this.byId.get(rowId);
  }

  isEmpty(): boolean {
    return this.byId.size === 0;
  }

  /** Live, answered sub-capsule and member rows whose door has not been found. */
  needingReach(): HandoffRow[] {
    return this.rows().filter(
      (r) =>
        (r.kind === "sub-capsule" || r.kind === "member") &&
        !isSettled(r) &&
        r.state !== "starting" &&
        (r.reach.kind === "pending" || r.reach.kind === "unreachable"),
    );
  }

  /** Live rows whose door was found and that nexus does not follow yet, above the deepest level. */
  toFollow(): HandoffRow[] {
    return this.rows().filter(
      (r) => r.reach.kind === "reachable" && !isSettled(r) && !r.followed && r.depth < HANDOFF_MAX_DEPTH - 1,
    );
  }

  // ── Internals ──

  /**
   * A hand-off event of the calling task, on the session's door (`parent` undefined) or
   * on `parent`'s child's door.
   */
  private noteCaller(parent: MutableRow | undefined, event: A2AEvent, now: number): boolean {
    if (event.type === "TaskToolCallStartedEvent") return this.noteStarted(parent, event.taskId, event, now);
    if (event.type === "TaskArtifactUpdateEvent") return this.noteArtifact(parent, event.taskId, event.artifact, now);
    // `unknown` is never marked final, yet nexus settles a task on it, so its rows end with it too.
    if (event.type === "TaskStatusUpdateEvent" && (event.final || event.status.state === "unknown")) {
      return this.noteCallerEnd(parent, event.taskId, event.status, now);
    }
    return false;
  }

  private depthUnder(parent: MutableRow | undefined): number | undefined {
    const depth = parent === undefined ? 0 : parent.depth + 1;
    return depth < HANDOFF_MAX_DEPTH ? depth : undefined;
  }

  private keyOf(parent: MutableRow | undefined, key: string): string {
    // A child's call ids are its provider's, and may repeat another capsule's.
    return parent === undefined ? key : `${parent.id}/${key}`;
  }

  private add(parent: MutableRow | undefined, row: Omit<MutableRow, "parentId" | "depth" | "followed">): MutableRow | undefined {
    const depth = this.depthUnder(parent);
    if (depth === undefined) return undefined;
    const full: MutableRow = { ...row, depth, followed: false, ...(parent ? { parentId: parent.id } : {}) };
    this.byId.set(full.id, full);
    this.order.set(full.id, ++this.counter);
    return full;
  }

  private noteStarted(
    parent: MutableRow | undefined,
    taskId: string,
    event: { toolCallId: string; toolName: string },
    now: number,
  ): boolean {
    const { toolName } = event;
    const id = this.keyOf(parent, event.toolCallId);
    if (this.byId.has(id)) return false;
    if (toolName === "delegate-task" || toolName === "call-member") {
      return this.add(parent, {
        id,
        kind: toolName === "delegate-task" ? "sub-capsule" : "member",
        state: "starting",
        startedAt: now,
        callerTaskId: taskId,
        reach: { kind: "pending" },
      }) !== undefined;
    }
    if (SUBAGENT_TOOLS.has(toolName)) {
      return this.add(parent, {
        id,
        kind: "subagent",
        state: "working",
        startedAt: now,
        callerTaskId: taskId,
        reach: { kind: "inside-harness" },
      }) !== undefined;
    }
    return false;
  }

  /** The oldest placeholder of `kind` the same task left under the same parent: the call a result without an id answers. */
  private placeholderFor(parent: MutableRow | undefined, taskId: string, kind: HandoffKind): MutableRow | undefined {
    return this.sorted(
      [...this.byId.values()].filter(
        (r) => r.state === "starting" && r.kind === kind && r.callerTaskId === taskId && r.parentId === parent?.id,
      ),
    )[0];
  }

  private noteArtifact(
    parent: MutableRow | undefined,
    taskId: string,
    artifact: { tool_name: string; content: unknown; tool_call_id: string | null; is_error: boolean | undefined },
    now: number,
  ): boolean {
    const toolName = artifact.tool_name;
    const callKey = artifact.tool_call_id ? this.keyOf(parent, artifact.tool_call_id) : undefined;

    if (toolName === "delegate-task" || toolName === "call-member") {
      const kind: HandoffKind = toolName === "delegate-task" ? "sub-capsule" : "member";
      const placeholder = callKey !== undefined ? this.byId.get(callKey) : this.placeholderFor(parent, taskId, kind);
      const fields = kind === "sub-capsule" ? delegateFields(artifact.content) : memberFields(artifact.content);
      if (fields === undefined) {
        // Refused: nothing was handed on.
        if (placeholder && placeholder.state === "starting") {
          this.remove(placeholder.id);
          return true;
        }
        return false;
      }
      const id = callKey ?? placeholder?.id ?? this.keyOf(parent, fields.key);
      const existing = this.byId.get(id);
      if (placeholder && placeholder.id !== id && placeholder.state === "starting") this.remove(placeholder.id);
      if (existing) {
        if (isSettled(existing)) return false;
        Object.assign(existing, fields.set);
        if (isSettled(existing)) existing.settledAt = now;
        return true;
      }
      const row = this.add(parent, {
        id,
        kind,
        startedAt: now,
        callerTaskId: taskId,
        reach: { kind: "pending" },
        ...fields.set,
        state: fields.set.state ?? "working",
      });
      if (row && isSettled(row)) row.settledAt = now;
      return row !== undefined;
    }

    if (SUBAGENT_TOOLS.has(toolName)) {
      const state: HandoffState = artifact.is_error === true ? "failed" : "done";
      const existing = callKey !== undefined ? this.byId.get(callKey) : undefined;
      if (existing) {
        if (isSettled(existing)) return false;
        existing.state = state;
        existing.settledAt = now;
        return true;
      }
      return this.add(parent, {
        id: callKey ?? this.keyOf(parent, `subagent-${this.counter + 1}`),
        kind: "subagent",
        state,
        startedAt: now,
        settledAt: now,
        callerTaskId: taskId,
        reach: { kind: "inside-harness" },
      }) !== undefined;
    }

    if (toolName === "Bash") {
      const match = BACKGROUND_SHELL.exec(contentText(artifact.content));
      const shellId = match ? wire(match[1]) : undefined;
      if (shellId === undefined) return false;
      const id = callKey ?? this.keyOf(parent, `background-shell-${shellId}`);
      if (this.byId.has(id)) return false;
      return this.add(parent, {
        id,
        kind: "background-shell",
        name: shellId,
        state: "working",
        startedAt: now,
        callerTaskId: taskId,
        reach: { kind: "inside-harness" },
      }) !== undefined;
    }
    return false;
  }

  /** The calling task ended: its live rows end with it, and its placeholders go. */
  private noteCallerEnd(parent: MutableRow | undefined, taskId: string, status: TaskStatus, now: number): boolean {
    let changed = false;
    const reason = `the task that handed it on ended ${endWord(status.state)} before it reported back`;
    for (const row of [...this.byId.values()]) {
      if (row.callerTaskId !== taskId || row.parentId !== parent?.id) continue;
      if (row.state === "starting") {
        this.removeWithDescendants(row.id);
        changed = true;
        continue;
      }
      if (isSettled(row)) continue;
      if (status.state === "completed") this.settle(row, "done", undefined, now);
      else this.settle(row, "failed", reason, now);
      changed = true;
    }
    return changed;
  }

  /** A status of the task this row's child runs for it. */
  private noteChildStatus(row: MutableRow, event: { status: TaskStatus; final: boolean }, now: number): boolean {
    if (isSettled(row)) return false;
    const { status } = event;
    switch (status.state) {
      case "input-required":
        return this.setState(row, "waiting");
      case "submitted":
      case "working":
        return this.setState(row, "working");
      case "completed":
        if (!event.final) return false;
        this.settle(row, "done", undefined, now);
        return true;
      case "failed":
      case "rejected":
      case "canceled":
      case "unknown": {
        if (!event.final && status.state !== "unknown") return false;
        const said = "reason" in status ? wire(status.reason) : undefined;
        this.settle(row, "failed", said ?? endWord(status.state), now);
        return true;
      }
    }
  }

  private setState(row: MutableRow, state: HandoffState): boolean {
    if (row.state === state) return false;
    row.state = state;
    return true;
  }

  /**
   * Ends a row. What it handed on cannot report back through it any more, so a live
   * descendant ends with it, and a placeholder under it goes.
   */
  private settle(row: MutableRow, state: "done" | "failed", reason: string | undefined, now: number): void {
    row.state = state;
    row.settledAt = now;
    if (reason !== undefined) row.reason = sanitizeWireText(reason);
    for (const child of this.childrenOf(row.id)) {
      if (child.state === "starting") this.removeWithDescendants(child.id);
      else if (!isSettled(child)) {
        this.settle(child, state, state === "failed" ? "the hand-off above it ended before it reported back" : undefined, now);
      }
    }
  }

  private childrenOf(rowId: string): MutableRow[] {
    return [...this.byId.values()].filter((r) => r.parentId === rowId);
  }

  private descendantsOf(rowId: string): MutableRow[] {
    const out: MutableRow[] = [];
    for (const child of this.childrenOf(rowId)) out.push(child, ...this.descendantsOf(child.id));
    return out;
  }

  private remove(rowId: string): void {
    this.byId.delete(rowId);
    this.order.delete(rowId);
  }

  private removeWithDescendants(rowId: string): void {
    for (const d of this.descendantsOf(rowId)) this.remove(d.id);
    this.remove(rowId);
  }

  private sorted(rows: MutableRow[]): MutableRow[] {
    return rows.sort((a, b) => a.startedAt - b.startedAt || (this.order.get(a.id) ?? 0) - (this.order.get(b.id) ?? 0));
  }
}

type RowFields = { key: string; set: Partial<MutableRow> };

function delegateFields(content: unknown): RowFields | undefined {
  const result = parseDelegateResult(content);
  const delegationId = wire(result?.delegation_id);
  if (!result || delegationId === undefined) return undefined;
  const name = wire(result.capsule);
  const version = wire(result.version);
  const sessionId = wire(result.session_id);
  const failed = result.status === "failed";
  return {
    key: delegationId,
    set: {
      delegationId,
      ...(name !== undefined ? { name, capsule: version !== undefined ? `${name}@${version}` : name } : {}),
      ...(sessionId !== undefined ? { sessionId } : {}),
      state: failed ? "failed" : "working",
      ...(failed ? { reason: wire(result.output) ?? "failed" } : {}),
    },
  };
}

function memberFields(content: unknown): RowFields | undefined {
  const result = parseMemberCallResult(content);
  const callId = wire(result?.call_id);
  if (!result || callId === undefined) return undefined;
  const name = wire(result.member);
  const memberTaskId = wire(result.task_id);
  const failed = result.status === "rejected" || result.status === "failed";
  return {
    key: callId,
    set: {
      callId,
      ...(name !== undefined ? { name } : {}),
      ...(memberTaskId !== undefined ? { memberTaskId } : {}),
      state: failed ? "failed" : result.status === "busy" ? "waiting" : "working",
      ...(failed ? { reason: wire(result.output) ?? result.status } : {}),
    },
  };
}

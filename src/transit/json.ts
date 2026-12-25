import { shortHash } from "./board/commitRef.js";
import type { BoardLogEntry, Card, CardStatus, DeliverableContent, NeedsHumanEntry } from "./board/index.js";
import type { DeliverableState, DeliverableVersion } from "./intervene/deliverableVersions.js";
import type { CardRunId } from "./session/cardRun.js";

// `--json` on the read commands (`status`, `capacity`, `ls`, `show`, `deliverables`,
// `history`, `diff`, `trace`, `cost`) and the refusals of those and `logs`: the error codes, the
// slot a refusal records its code in, and the shapes every document shares.
// docs/content/reference/cli.md lists every key as stable. Every builder is
// pure and copies stored values whole: no `cleanText`, no cut. JSON escapes
// control characters itself, so none reaches a terminal raw.

/** Why a read command refused, under `--json`. `usage` exits 2; every other code exits 1, except where its comment says otherwise. */
export type TransitErrorCode =
  | "usage"
  | "workspace-project"
  | "no-board"
  | "board-unreadable"
  | "no-card"
  | "no-commit"
  | "ambiguous-commit"
  | "not-at-commit"
  /** `trace`: the card has no such run, or the run has no such member, or it started no capsule. */
  | "no-run"
  /** `trace`: the session's records directory, and its trace.jsonl, no longer exist. */
  | "gone"
  /** `trace`: where the session's trace is was not recorded, and mur cannot be asked by id. */
  | "not-recorded"
  /** `trace`: no mur on $PATH to show the trace with. */
  | "no-mur"
  /** A board tool call: a move would enter, leave forward or pass a stage the capsule's grant protects. */
  | "protected-stage"
  /** A board tool call: the capsule's grant is malformed, or protects a stage the preset does not have. */
  | "bad-grant"
  /** A board tool call: this nexus has no command for the verb. */
  | "unavailable"
  /** The board was moved out to a backup (`board/moved-out.json`): this copy refuses writes. */
  | "moved-out"
  /** `target`: no target of that name in targets.yaml. */
  | "unknown-target"
  /** `target`: targets.yaml does not parse, or a key in it is unknown or of the wrong type. */
  | "bad-target-config"
  /** `target --request -`: the request on stdin is not a request this verb takes, or was aimed at a target that is not local. */
  | "bad-request"
  /** `target provision`: the board exists with another preset, version or `--set` values. */
  | "board-exists"
  /** `target provision`: the board was torn down; its id is not used again. */
  | "board-archived"
  /** `target provision`: the preset needs a registry scope the target's `scopes:` does not list. */
  | "scope-refused"
  /** `target` on a command target: the child printed no JSON document, could not start, or ran past its timeout. */
  | "route-failed"
  /** `target provision`: the preset package could not be installed (a missing required value, a package that does not check). */
  | "preset"
  /** `target provision --repo`: the board folder holds another project, no git clone, or a clone with no origin. */
  | "other-project"
  /** `preset verify`: no `.nexus/transit/.preset-install.json` (or no project folder), so there is nothing to compare the files with; exits 3. */
  | "no-install-record"
  /** `preset verify`: the install record is there but does not read as one; exits 3. */
  | "bad-install-record"
  /** `preset verify --package`: the package does not resolve, does not read, or does not render with this board's values; exits 3. */
  | "bad-package"
  | "failed";

/** Where a command records its first refusal; both null until it refuses. */
export interface RefusalSlot {
  code: TransitErrorCode | null;
  message: string | null;
}

/**
 * Says a refusal: `message` as a line on stderr, as text mode always has, and
 * the first refusal's code and message in `io.refusal` when the command runs
 * under `--json`.
 */
export function refuse(io: { stderr: NodeJS.WritableStream; refusal?: RefusalSlot }, code: TransitErrorCode, message: string): void {
  io.stderr.write(`${message}\n`);
  if (io.refusal !== undefined && io.refusal.code === null) {
    io.refusal.code = code;
    io.refusal.message = message;
  }
}

/** Whether `args` ask for JSON: `--json` before any `--` terminator, whether or not the rest parses. */
export function jsonRequested(args: readonly string[]): boolean {
  for (const arg of args) {
    if (arg === "--") return false;
    if (arg === "--json") return true;
  }
  return false;
}

/** One JSON document on one line. */
export function writeJson(stream: NodeJS.WritableStream, value: unknown): void {
  stream.write(`${JSON.stringify(value)}\n`);
}

export interface ErrorDocument {
  error: { code: TransitErrorCode; message: string };
}

export function errorDocument(code: TransitErrorCode, message: string): ErrorDocument {
  return { error: { code, message } };
}

// ── Shared shapes ───────────────────────────────────────────────────────────

export interface CardJson {
  cardId: string;
  number: number;
  title: string;
  stage: string;
  status: CardStatus;
  running: boolean;
  archivedAt: number | null;
  epic: string | null;
  legacyId: string | null;
  position: number;
  dependsOn: string[];
  /** The card's touch declaration, sorted; empty for none. */
  touches: string[];
  createdAt: number;
  updatedAt: number;
}

export function cardJson(card: Card): CardJson {
  return {
    cardId: card.cardId,
    number: card.number,
    title: card.title,
    stage: card.stage,
    status: card.status,
    running: card.running,
    archivedAt: card.archivedAt,
    epic: card.epic,
    legacyId: card.legacyId,
    position: card.position,
    dependsOn: [...card.dependsOn],
    touches: [...card.touches],
    createdAt: card.createdAt,
    updatedAt: card.updatedAt,
  };
}

export interface RunIdJson {
  kind: "session" | "formation" | "script";
  id: string;
}

export function runIdJson(id: CardRunId | null): RunIdJson | null {
  if (id === null) return null;
  switch (id.kind) {
    case "session":
      return { kind: "session", id: id.sessionId };
    case "formation":
      return { kind: "formation", id: id.formationId };
    case "script":
      return { kind: "script", id: id.scriptId };
  }
}

/** The run id a lease or report row names: its session, else its team, else its script; null when it names none. */
export function rowRunIdJson(row: { sessionId: string | null; formationId: string | null; scriptId: string | null }): RunIdJson | null {
  if (row.sessionId !== null) return { kind: "session", id: row.sessionId };
  if (row.formationId !== null) return { kind: "formation", id: row.formationId };
  if (row.scriptId !== null) return { kind: "script", id: row.scriptId };
  return null;
}

export interface CommitJson {
  hash: string;
  shortHash: string;
  at: number;
  author: string;
  email: string;
  message: string;
}

export function commitJson(entry: BoardLogEntry): CommitJson {
  return { hash: entry.hash, shortHash: shortHash(entry.hash), at: entry.at, author: entry.author, email: entry.email, message: entry.message };
}

export interface NeedsPersonJson {
  kind: string;
  name: string | null;
  reason: string;
  since: number;
  raisedAt: number;
  eventId: string;
  sinceEventId: string;
}

export function needsPersonJson(entry: NeedsHumanEntry): NeedsPersonJson {
  return {
    kind: entry.kind,
    name: entry.name,
    reason: entry.reason,
    since: entry.since,
    raisedAt: entry.raisedAt,
    eventId: entry.eventId,
    sinceEventId: entry.sinceEventId,
  };
}

export interface DeliverableJson {
  deliverableId: string;
  producedBy: string;
  kind: string;
  name: string;
  uri: string;
  version: number;
  state: DeliverableState;
  replacedBy: number | null;
  at: number;
  supersededAt: number | null;
  supersededBy: string | null;
  reportId: string;
  content: DeliverableContent;
}

export function deliverableJson(v: DeliverableVersion): DeliverableJson {
  const d = v.deliverable;
  const c = d.content;
  return {
    deliverableId: d.deliverableId,
    producedBy: d.producedBy,
    kind: d.kind,
    name: d.name,
    uri: d.uri,
    version: v.version,
    state: v.state,
    replacedBy: v.replacedBy,
    at: d.at,
    supersededAt: d.supersededAt,
    supersededBy: d.supersededBy,
    reportId: d.reportId,
    content: {
      sha256: c.sha256,
      size: c.size,
      contentNote: c.contentNote,
      gitBlob: c.gitBlob,
      gitCommit: c.gitCommit,
      commitNote: c.commitNote,
    },
  };
}

import {
  listRunningCapsules as sdkListRunningCapsules,
  listRunningFormations,
  A2AAbortError,
  A2AMethodNotServedError,
  A2AProtocolError,
  A2ARefusedError,
  A2ATransportError,
  A2AUnauthorizedError,
  CapsuleNotReachableError,
  capsuleReachable,
  capsuleUrl,
  classifyProcessState,
  connect,
  getExtendedAgentCard,
  parseAgentCard,
  pidAlive,
  processStartToken,
  stopCapsule,
  type CapsuleRecord,
  type ListRunningCapsulesOptions,
  type NotListedReason,
  type ProcessState,
} from "murmur-sdk-ts";
import type { DoorRefusal } from "./doorToken.js";
import { murCannotListLines } from "./murCannotList.js";
import { errorMessage } from "./util.js";

export type { CapsuleRecord, ListRunningCapsulesOptions, ProcessState };
export { capsuleReachable, capsuleUrl, classifyProcessState, pidAlive, processStartToken, stopCapsule };
export {
  connect,
  A2AAbortError,
  A2AMethodNotServedError,
  A2AProtocolError,
  A2ATransportError,
  A2AUnauthorizedError,
  CapsuleNotReachableError,
};
export type { CapsuleHandle } from "murmur-sdk-ts";

/** What a door at a `--url` address said about the session it serves. */
type DoorProbe =
  | { kind: "session"; sessionId: string }
  | { kind: "no-session" }
  | { kind: "token-required" }
  | { kind: "refused"; refusal: DoorRefusal }
  | { kind: "silent" };

/**
 * The session a capsule's door names, as murmur-sdk-ts reads its card — used to identify
 * a capsule reached via `--url` that this project has no local record of, where
 * {@link capsuleReachable}'s "does this url still answer for this session" check does
 * not apply because the session id is exactly what is unknown.
 *
 * A public door is read from its public card alone, whatever `token` holds: it never
 * sees `GetExtendedAgentCard` or an `Authorization` header. An authenticated door
 * (`extendedAgentCard: true`) is `token-required` without a non-empty `token`, and is
 * otherwise read through `GetExtendedAgentCard` with it; a refusal carries the status
 * and challenge only, never the error's message. Never rejects.
 */
export async function probeCapsuleDoor(
  url: string,
  token?: string,
  fetchImpl: typeof fetch = fetch,
  timeoutMs = 2000,
): Promise<DoorProbe> {
  const base = capsuleUrl(url);
  let card: ReturnType<typeof parseAgentCard>;
  try {
    const res = await fetchImpl(`${base}/.well-known/agent-card.json`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return { kind: "silent" };
    card = parseAgentCard(await res.json());
  } catch {
    return { kind: "silent" };
  }

  if (!card.extendedAgentCard) {
    return card.sessionId ? { kind: "session", sessionId: card.sessionId } : { kind: "no-session" };
  }
  if (typeof token !== "string" || token === "") return { kind: "token-required" };
  try {
    const extended = await getExtendedAgentCard(base, { token, fetch: fetchImpl, timeoutMs });
    return extended.sessionId ? { kind: "session", sessionId: extended.sessionId } : { kind: "no-session" };
  } catch (err) {
    if (err instanceof A2AUnauthorizedError) {
      const { status, reason, scope, tokenPresented } = err;
      return { kind: "refused", refusal: { status, reason, scope, tokenPresented } };
    }
    return { kind: "silent" };
  }
}

/** The reason shown wherever nexus cannot reach a capsule because `mur ps` lists it with no door. */
export const NO_DOOR_REASON = "it has no door";

/**
 * Whether `record` has a door to dial: a non-empty `url`. `mur ps` lists a capsule with
 * no door (a script capsule) as `url: null`; such a record is never dialled.
 */
export function hasDoor<R extends Pick<CapsuleRecord, "url">>(record: R): record is R & { readonly url: string } {
  return typeof record.url === "string" && record.url !== "";
}

/** What reattaching to a running record needs: its address with a scheme, and what stopping it re-verifies. */
export type AttachTarget = Pick<CapsuleRecord, "sessionId" | "pid" | "processStart" | "doorToken" | "unconfined"> & {
  url: string;
};

/**
 * The attach target for a running record with a door ({@link hasDoor}). `url` gets a
 * scheme; `doorToken` is carried over non-enumerably, exactly as the record holds it, and
 * only when it is non-empty. `unconfined` is carried only when mur printed it: absent
 * means unknown, never `false`.
 */
export function attachTarget(record: CapsuleRecord & { readonly url: string }): AttachTarget {
  const target: AttachTarget = {
    url: capsuleUrl(record.url),
    sessionId: record.sessionId,
    pid: record.pid,
    processStart: record.processStart,
  };
  if (record.unconfined !== undefined) target.unconfined = record.unconfined;
  if (typeof record.doorToken === "string" && record.doorToken !== "") {
    Object.defineProperty(target, "doorToken", {
      value: record.doorToken,
      enumerable: false,
      writable: false,
      configurable: false,
    });
  }
  return target;
}

/**
 * What asking `mur` for a launched capsule's door token found: the token (`token` is
 * non-enumerable, so logging or spreading this never shows it), a listing that holds
 * none for the session, or a `mur` that could not list, with nexus's lines saying why.
 */
export type RecordDoorToken =
  | { readonly kind: "found"; readonly token: string }
  | { readonly kind: "none" }
  | { readonly kind: "cannot-list"; readonly lines: readonly string[] };

/**
 * The door token `mur token` gives for the capsule serving `sessionId`, through
 * murmur-sdk-ts's listing — asked after a launch, once `mur run` is up.
 *
 * Prints nothing, since it runs while the TUI owns the screen, and never rejects: a `mur` that cannot
 * list is `cannot-list`, so a refusal that follows can say so instead of blaming the
 * record.
 */
export async function recordDoorToken(sessionId: string, options?: ListRunningCapsulesOptions): Promise<RecordDoorToken> {
  let capsules: Map<string, CapsuleRecord>;
  try {
    capsules = (await sdkListRunningCapsules(options)).capsules;
  } catch (err) {
    const message = err instanceof Error ? err.message.split("\n")[0] : String(err);
    const lines = murCannotListLines(err, "nexus") ?? [`mur could not list this machine's running capsules: ${message}`];
    return { kind: "cannot-list", lines };
  }
  const token = capsules.get(sessionId)?.doorToken;
  if (typeof token !== "string" || token === "") return { kind: "none" };
  const found = { kind: "found" } as { kind: "found"; token: string };
  Object.defineProperty(found, "token", { value: token, enumerable: false, writable: false, configurable: false });
  return found;
}

/** Every capsule mur lists, or [] when mur cannot list. Never prints, never rejects. */
export async function listRunningCapsulesQuietly(options?: ListRunningCapsulesOptions): Promise<CapsuleRecord[]> {
  try {
    return [...(await sdkListRunningCapsules(options)).capsules.values()];
  } catch {
    return [];
  }
}

/**
 * Every capsule `mur ps --json` lists on this machine, running and unreachable alike,
 * keyed by the session it serves — mur's listing, through murmur-sdk-ts. What counts
 * as running is mur's call; this prints nothing.
 */
export async function listRunningCapsules(): Promise<Map<string, CapsuleRecord>> {
  return (await sdkListRunningCapsules()).capsules;
}

/** A formation member's state, in nexus's words: mur's `running` and `unreachable`. */
type MemberStatus = "running" | "not-answering";

/** One member of a running formation, as mur lists it. */
export interface FormationMember {
  /** The roster name (`record.formationMember`); undefined when mur names none. */
  readonly name: string | undefined;
  readonly status: MemberStatus;
  /** Why the member does not answer; set for `not-answering` only. */
  readonly reason?: string;
  /** The SDK's record itself — never spread or copied, so its door token stays on it. */
  readonly record: CapsuleRecord;
}

/** A member this read found ended. */
export interface EndedMember {
  readonly name: string | undefined;
  readonly sessionId: string;
  readonly reason: string;
}

/** What mur's read found of a team's members that are no longer listed. */
interface EndedMembers {
  /** Named members by name, then unnamed ones by session id, newest first. */
  readonly members: readonly EndedMember[];
  /** Session roots mur could not list while looking: members that ended there are not shown. */
  readonly unreadableRoots: number;
}

export interface Formation {
  readonly formationId: string;
  /** Named members by name, then unnamed ones by session id, newest first. */
  readonly members: readonly FormationMember[];
  /**
   * The members mur found no longer running; undefined when the mur does not report
   * ended members — unknown, never none.
   */
  readonly ended: EndedMembers | undefined;
  /**
   * The roster name mur names as the team's entry member, the one whose door is the
   * team's door; absent when mur names none or prints no census — unknown, never a
   * guess. It can name a member that is not listed.
   */
  readonly entryMember?: string;
}

/** Every capsule on this machine, grouped into formations and standalone capsules. */
export interface MachineCapsules {
  /** Every listed record, members and standalone, keyed by session id. */
  readonly capsules: Map<string, CapsuleRecord>;
  /** In the SDK's order: the formation with the newest member first. */
  readonly formations: readonly Formation[];
  readonly standalone: readonly CapsuleRecord[];
}

/** Why a member mur lists as `unreachable` is not answering. */
export const NOT_ANSWERING_REASON = "mur could not confirm it is serving its session";

/** Why mur says a member of a listed team is no longer listed, in nexus's words. */
export const ENDED_REASON: Readonly<Record<NotListedReason, string>> = {
  ended: "its session recorded its end",
  gone_without_ending: "it recorded no end: it was killed outright, its records could not be read, or it never wrote one",
};

/** Named members by name, then unnamed ones by session id, newest first — listed and ended alike. */
function compareMembers(
  a: { readonly name: string | undefined; readonly sessionId: string },
  b: { readonly name: string | undefined; readonly sessionId: string },
): number {
  // Plain comparison, not locale-aware: roster names are lowercase ASCII.
  if (a.name !== undefined && b.name !== undefined) return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
  if (a.name !== undefined) return -1;
  if (b.name !== undefined) return 1;
  return a.sessionId < b.sessionId ? 1 : a.sessionId > b.sessionId ? -1 : 0;
}

function compareListed(a: FormationMember, b: FormationMember): number {
  return compareMembers({ name: a.name, sessionId: a.record.sessionId }, { name: b.name, sessionId: b.record.sessionId });
}

/**
 * The capsules running on this machine, with formation members grouped by formation —
 * one `mur ps --json`, through murmur-sdk-ts's `listRunningFormations`. Every path that
 * shows teams reads the machine through this alone.
 *
 * `members` are the records mur lists. `ended` is mur's census of the team's members it
 * no longer lists, passed on by the SDK from the same call; it is undefined when the mur
 * prints no census, which says nothing about whether any member has ended.
 * `entryMember` is the member mur names as the team's entry member, from the same call;
 * each member's own `record.formationEntry` says whether it is that member. Prints
 * nothing. Rejects as the SDK's listing does.
 */
export async function readMachineCapsules(options?: ListRunningCapsulesOptions): Promise<MachineCapsules> {
  const listing = await listRunningFormations(options);
  const capsules = new Map<string, CapsuleRecord>();
  const formations: Formation[] = listing.formations.map((formation) => {
    const members = formation.members.map((record): FormationMember => {
      capsules.set(record.sessionId, record);
      return record.status === "running"
        ? { name: record.formationMember, status: "running", record }
        : { name: record.formationMember, status: "not-answering", reason: NOT_ANSWERING_REASON, record };
    });
    const notListed = formation.notListed;
    const ended: EndedMembers | undefined =
      notListed === undefined
        ? undefined
        : {
            members: notListed.members
              .map((m): EndedMember => ({ name: m.formationMember, sessionId: m.sessionId, reason: ENDED_REASON[m.reason] }))
              .sort(compareMembers),
            unreadableRoots: notListed.unreadableRoots,
          };
    return {
      formationId: formation.formationId,
      members: members.sort(compareListed),
      ended,
      ...(formation.entryMember !== undefined ? { entryMember: formation.entryMember } : {}),
    };
  });
  for (const record of listing.standalone) capsules.set(record.sessionId, record);
  return { capsules, formations, standalone: listing.standalone };
}

/** `mur stop`'s default `--timeout`: seconds between SIGTERM and SIGKILL. */
const STOP_GRACE_MS = 10_000;
/** `mur stop`'s KILL_DEADLINE: how long a SIGKILL is given to take effect. */
const KILL_DEADLINE_MS = 5_000;

/** What the capsule's door did when asked to cancel the session's tasks. */
type DoorStop =
  | { kind: "canceled"; taskIds: string[] }
  | { kind: "failed"; reason: string };

/** How the capsule's process ended, or why it is still running. */
type ProcessEnd =
  | { kind: "ended"; signal: "SIGTERM" | "SIGKILL" }
  | { kind: "already-gone" }
  | { kind: "refused"; reason: string };

/** Both steps of one {@link stopCapsuleByMethod} call, and the one line that names both. */
export interface StopReport {
  door: DoorStop;
  process: ProcessEnd;
  /**
   * One line naming both results, for the caller to show: it begins with `stopped `
   * only when this call saw the process gone after signalling it, and `could not stop `
   * when the process is still running.
   */
  readonly line: string;
}

/**
 * Stops a capsule the way `mur stop` does: first asks its door to cancel the
 * session's tasks, then always ends the process — SIGTERM, `graceMs` for it to shut
 * down its own way, then SIGKILL — re-checking before each signal that the pid still
 * names the capsule.
 *
 * The door step's result never decides whether the process step runs: a door that
 * canceled every task still leaves a running process, and a door that could not be
 * asked stops nothing. A record with no door (`url: null`) makes no request: its door
 * step fails with {@link NO_DOOR_REASON} and its process step runs as for any other. A
 * pid already gone is not signalled, and one whose identity cannot be confirmed is
 * refused rather than signalled.
 *
 * The {@link StopReport} carries both results and `line`, the one line naming both. This
 * prints nothing: where the line goes (the picker's notice, stderr after the screen is
 * gone) is the caller's to decide. No SDK error message reaches that line, since each
 * starts with a wire method name. This never rejects.
 */
export async function stopCapsuleByMethod(
  record: Pick<CapsuleRecord, "sessionId" | "url" | "pid" | "processStart"> & Partial<Pick<CapsuleRecord, "doorToken">>,
  fetchImpl: typeof fetch = fetch,
  timeoutMs = 2000,
  graceMs = STOP_GRACE_MS,
): Promise<StopReport> {
  const door = await stopThroughDoor(record, fetchImpl, timeoutMs);
  const proc = await endTheProcess(record, fetchImpl, timeoutMs, graceMs);
  return { door, process: proc, line: stopLine(record.sessionId, door, proc, graceMs) };
}

async function stopThroughDoor(
  record: Pick<CapsuleRecord, "url"> & Partial<Pick<CapsuleRecord, "doorToken">>,
  fetchImpl: typeof fetch,
  timeoutMs: number,
): Promise<DoorStop> {
  // A capsule with no door has nothing to ask: no request is made.
  if (!hasDoor(record)) return { kind: "failed", reason: NO_DOOR_REASON };
  try {
    const handle = await connect(capsuleUrl(record.url), { fetch: fetchImpl, timeoutMs, token: record.doorToken });
    const result = await handle.stopSession();
    return { kind: "canceled", taskIds: [...result.canceled] };
  } catch (err) {
    return { kind: "failed", reason: doorFailureReason(err) };
  }
}

function doorFailureReason(err: unknown): string {
  if (err instanceof A2AMethodNotServedError) return "its card offers no way to cancel its tasks";
  if (err instanceof CapsuleNotReachableError) return "its door did not answer";
  if (err instanceof A2AUnauthorizedError) {
    if (err.status === 403) return "its door refused the record's door token for this request (HTTP 403)";
    return err.tokenPresented
      ? "its door did not accept the record's door token (HTTP 401)"
      : "its door requires a door token and none was presented (HTTP 401)";
  }
  if (err instanceof A2ARefusedError) return `its door refused to cancel its tasks (error ${err.code})`;
  if (err instanceof A2AAbortError) return "its door did not answer in time";
  if (err instanceof A2ATransportError) return "the request to its door failed";
  if (err instanceof A2AProtocolError) return "its door's answer could not be read";
  return `its door could not be asked: ${errorMessage(err)}`;
}

/** Whether `record`'s process is still the one it names, read now: two `/proc` reads, no subprocess. */
export function freshProcessState(record: Pick<CapsuleRecord, "pid" | "processStart">): ProcessState {
  const alive = pidAlive(record.pid);
  return classifyProcessState(record.pid, record.processStart, alive, alive ? processStartToken(record.pid) : undefined);
}

async function endTheProcess(
  record: Pick<CapsuleRecord, "sessionId" | "url" | "pid" | "processStart"> & Partial<Pick<CapsuleRecord, "doorToken">>,
  fetchImpl: typeof fetch,
  timeoutMs: number,
  graceMs: number,
): Promise<ProcessEnd> {
  if (freshProcessState(record).kind === "gone") return { kind: "already-gone" };

  const outcome = await stopCapsule(record, graceMs, fetchImpl, timeoutMs);
  switch (outcome.kind) {
    case "already-gone":
      // Gone after SIGTERM, or in the instant before it — the SDK counts both as signalled.
      return { kind: "ended", signal: "SIGTERM" };
    case "refused":
      return { kind: "refused", reason: outcome.reason };
    case "signalled": {
      // stopCapsule returns as soon as SIGKILL is sent; whether it took is seen here.
      const deadline = Date.now() + KILL_DEADLINE_MS;
      while (Date.now() < deadline) {
        if (freshProcessState(record).kind === "gone") return { kind: "ended", signal: "SIGKILL" };
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      if (freshProcessState(record).kind === "gone") return { kind: "ended", signal: "SIGKILL" };
      return {
        kind: "refused",
        reason: `pid ${record.pid} was still running ${KILL_DEADLINE_MS / 1000} seconds after SIGKILL`,
      };
    }
  }
}

function stopLine(sessionId: string, door: DoorStop, proc: ProcessEnd, graceMs: number): string {
  const doorClause =
    door.kind === "failed"
      ? door.reason
      : door.taskIds.length === 0
        ? "its door canceled no task"
        : door.taskIds.length === 1
          ? "its door canceled 1 task"
          : `its door canceled ${door.taskIds.length} tasks`;
  switch (proc.kind) {
    case "ended": {
      const processClause =
        proc.signal === "SIGTERM"
          ? "the process ended on SIGTERM"
          : `the process ended on SIGKILL after ${graceMs / 1000}s`;
      return `stopped ${sessionId}: ${doorClause}; ${processClause}`;
    }
    case "already-gone":
      return `${sessionId} was already stopped: ${doorClause}; the process had already exited`;
    case "refused":
      return `could not stop ${sessionId}: ${doorClause}; the process is still running: ${proc.reason}`;
  }
}

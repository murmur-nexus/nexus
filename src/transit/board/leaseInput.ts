import type { ClaimRequest, RunToken } from "./types.js";

// Argument checks for the lease operations. A bad argument is misuse and throws
// TypeError before any file is touched.

const DAEMON_ID_PATTERN = /^dmn_[0-9a-f]{32}$/;
/** ADR 0017's formation id format. */
const FORMATION_ID_PATTERN = /^frm_[0-9a-f]{32}$/;

/** A script run's id: `scr_<pgid>_<8 hex of the process's start token>` (src/transit/run/script.ts). */
export const SCRIPT_ID_PATTERN = /^scr_[1-9][0-9]*_[0-9a-f]{8}$/;

/** `{ sessionId }` for a single capsule, `{ formationId }` for a formation (ADR 0017 d), `{ scriptId }` for a script. */
export type RunId =
  | { sessionId: string; formationId?: undefined; scriptId?: undefined }
  | { formationId: string; sessionId?: undefined; scriptId?: undefined }
  | { scriptId: string; sessionId?: undefined; formationId?: undefined };

function describe(value: unknown): string {
  return typeof value === "string" ? JSON.stringify(value) : String(value);
}

export function assertDaemonId(daemonId: unknown, what = "daemonId"): asserts daemonId is string {
  if (typeof daemonId !== "string" || !DAEMON_ID_PATTERN.test(daemonId)) {
    throw new TypeError(`${what} must be "dmn_" followed by 32 lowercase hex digits, got ${describe(daemonId)}`);
  }
}

function assertKey(cardId: unknown, track: unknown): void {
  if (typeof cardId !== "string" || cardId === "") throw new TypeError(`cardId must be a non-empty string, got ${describe(cardId)}`);
  if (typeof track !== "string" || track === "") throw new TypeError(`track must be a non-empty string, got ${describe(track)}`);
}

export function assertTtl(ttlMs: unknown): asserts ttlMs is number {
  if (typeof ttlMs !== "number" || !Number.isSafeInteger(ttlMs) || ttlMs < 1) {
    throw new TypeError(`ttlMs must be a positive integer, got ${describe(ttlMs)}`);
  }
}

/** A safe integer ≥ 1. */
export function assertCount(value: unknown, what: string): asserts value is number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw new TypeError(`${what} must be an integer of at least 1, got ${describe(value)}`);
  }
}

export function assertClaimRequest(req: ClaimRequest): void {
  if (typeof req !== "object" || req === null) throw new TypeError("claim needs a request object");
  assertKey(req.cardId, req.track);
  assertDaemonId(req.daemonId);
  assertTtl(req.ttlMs);
  // A script reserves no capsule.
  if (typeof req.capsules !== "number" || !Number.isSafeInteger(req.capsules) || req.capsules < 0) {
    throw new TypeError(`capsules must be an integer of at least 0, got ${describe(req.capsules)}`);
  }
  if (req.projectMaxCapsules !== undefined && req.projectMaxCapsules !== null) {
    assertCount(req.projectMaxCapsules, "projectMaxCapsules");
  }
  if (req.stageConcurrency !== undefined && req.stageConcurrency !== null) {
    assertCount(req.stageConcurrency, "stageConcurrency");
  }
  if (req.demand !== undefined && req.demand !== null) {
    const { memoryBytes, cores, measured } = req.demand;
    if (typeof memoryBytes !== "number" || !Number.isFinite(memoryBytes) || memoryBytes < 0) {
      throw new TypeError(`demand.memoryBytes must be a non-negative number, got ${describe(memoryBytes)}`);
    }
    if (typeof cores !== "number" || !Number.isFinite(cores) || cores < 0) {
      throw new TypeError(`demand.cores must be a non-negative number, got ${describe(cores)}`);
    }
    if (typeof measured !== "boolean") {
      throw new TypeError(`demand.measured must be a boolean, got ${describe(measured)}`);
    }
  }
}

export function assertRunToken(run: RunToken): void {
  if (typeof run !== "object" || run === null) throw new TypeError("a lease operation needs a RunToken");
  assertKey(run.cardId, run.track);
  assertDaemonId(run.daemonId, "run.daemonId");
  assertCount(run.fence, "run.fence");
}

export function assertRunId(id: RunId): void {
  if (typeof id !== "object" || id === null) throw new TypeError("recordRun needs { sessionId }, { formationId } or { scriptId }");
  const hasSession = id.sessionId !== undefined;
  const hasFormation = id.formationId !== undefined;
  const hasScript = id.scriptId !== undefined;
  if (Number(hasSession) + Number(hasFormation) + Number(hasScript) !== 1) {
    throw new TypeError("recordRun takes exactly one of sessionId, formationId and scriptId");
  }
  if (hasSession && (typeof id.sessionId !== "string" || id.sessionId === "")) {
    throw new TypeError(`sessionId must be a non-empty string, got ${describe(id.sessionId)}`);
  }
  if (hasFormation && (typeof id.formationId !== "string" || !FORMATION_ID_PATTERN.test(id.formationId))) {
    throw new TypeError(`formationId must be "frm_" followed by 32 lowercase hex digits, got ${describe(id.formationId)}`);
  }
  if (hasScript && (typeof id.scriptId !== "string" || !SCRIPT_ID_PATTERN.test(id.scriptId))) {
    throw new TypeError(`scriptId must be "scr_<pgid>_" followed by 8 lowercase hex digits, got ${describe(id.scriptId)}`);
  }
}

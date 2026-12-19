// What a `target` verb is asked to do, from its flags or, on the receiving side of a
// command target, from one JSON request on stdin. Every caller value is checked here
// and travels only as data: none becomes a command, an argv word or a path outside
// `<boards_dir>/<board>`.

import { PACKAGE_NAME, PACKAGE_VERSION } from "../presetPackage/manifest.js";
import type { TargetVerb } from "./document.js";
import { parseRepo } from "./project.js";
import { isRecord } from "../../util.js";

/** A board id: what the caller names the board, and its folder under `boards_dir`. */
const BOARD_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/;
/** A `--set` parameter name, as a package declares it. */
const SET_NAME_PATTERN = /^[a-z][a-z0-9_]*$/;

export interface TargetRequest {
  board: string;
  preset?: { name: string; version: string | null };
  /** `--set` values by name. */
  set?: Record<string, string>;
  operator?: boolean;
  /** A number sets the limit, null removes it, absent leaves it. */
  maxCards?: number | null;
  maxTokens?: number | null;
  /** `--repo`: the project the board folder is a clone of, a git url or an absolute or `~/` path, as given. */
  repo?: string;
}

/** The keys each verb takes. */
const REQUEST_KEYS: Record<TargetVerb, readonly (keyof TargetRequest)[]> = {
  provision: ["board", "preset", "set", "operator", "maxCards", "maxTokens", "repo"],
  status: ["board"],
  teardown: ["board"],
};

/** A value the caller gave that is not one this verb takes. `usage` from flags, `bad-request` from a request. */
export class TargetRequestError extends Error {
  constructor(
    readonly code: "usage" | "bad-request",
    message: string,
  ) {
    super(message);
  }
}

/** Why `id` is not a board id, or null. */
export function boardIdProblem(id: string): string | null {
  return BOARD_ID_PATTERN.test(id) ? null : `the board id must match ${BOARD_ID_PATTERN.source}, got ${JSON.stringify(id)}`;
}

/**
 * `<name>` or `<name>@<version>` from the target's preset library. Anything holding `/` or
 * `\`, or starting with `.` or `~`, is a path, and refused: a path would let the caller
 * choose which scripts the target runs.
 */
export function parsePresetRef(text: string): { name: string; version: string | null } | { problem: string } {
  if (text.includes("/") || text.includes("\\") || text.startsWith(".") || text.startsWith("~")) {
    return { problem: `--preset takes a package name from the target's library (<name> or <name>@<version>), never a path; got ${JSON.stringify(text)}` };
  }
  const at = text.indexOf("@");
  const name = at < 0 ? text : text.slice(0, at);
  const version = at < 0 ? null : text.slice(at + 1);
  if (!PACKAGE_NAME.test(name)) return { problem: `--preset: ${JSON.stringify(name)} is not a package name` };
  if (version !== null && !PACKAGE_VERSION.test(version)) return { problem: `--preset: the version must be MAJOR.MINOR.PATCH, got ${JSON.stringify(version)}` };
  return { name, version };
}

/** `--max-cards`/`--max-tokens`: a positive whole number, or `none` (null). */
export function parseLimit(flag: string, text: string): number | null | { problem: string } {
  if (text === "none") return null;
  if (!/^[1-9]\d*$/.test(text) || !Number.isSafeInteger(Number(text))) return { problem: `${flag} takes a positive whole number or none, got ${JSON.stringify(text)}` };
  return Number(text);
}

/** One JSON request for `verb`, checked; throws TargetRequestError (`bad-request`). */
export function parseTargetRequest(json: unknown, verb: TargetVerb): TargetRequest {
  const bad = (why: string): never => {
    throw new TargetRequestError("bad-request", `the request: ${why}`);
  };
  if (!isRecord(json)) bad("must be a JSON object");
  const doc = json as Record<string, unknown>;
  const keys = REQUEST_KEYS[verb];
  for (const key of Object.keys(doc)) if (!(keys as readonly string[]).includes(key)) bad(`unknown key ${JSON.stringify(key)}; ${verb} takes ${keys.join(", ")}`);
  if (typeof doc.board !== "string") bad("board must be a string");
  const board = doc.board as string;
  const idProblem = boardIdProblem(board);
  if (idProblem !== null) bad(idProblem);
  const out: TargetRequest = { board };
  if (doc.preset !== undefined) {
    if (!isRecord(doc.preset)) bad("preset must be { name, version }");
    const p = doc.preset as Record<string, unknown>;
    for (const key of Object.keys(p)) if (key !== "name" && key !== "version") bad(`preset: unknown key ${JSON.stringify(key)}`);
    if (typeof p.name !== "string") bad("preset.name must be a string");
    if (p.version !== undefined && p.version !== null && typeof p.version !== "string") bad("preset.version must be a string or null");
    const ref = parsePresetRef(p.version == null ? (p.name as string) : `${p.name as string}@${p.version as string}`);
    if ("problem" in ref) bad(ref.problem);
    out.preset = ref as { name: string; version: string | null };
  } else if (verb === "provision") bad("preset is required");
  if (doc.set !== undefined) {
    if (!isRecord(doc.set)) bad("set must map parameter names to string values");
    const set: Record<string, string> = {};
    for (const [name, value] of Object.entries(doc.set as Record<string, unknown>)) {
      if (!SET_NAME_PATTERN.test(name)) bad(`set: ${JSON.stringify(name)} is not a parameter name`);
      if (typeof value !== "string") bad(`set.${name} must be a string`);
      set[name] = value as string;
    }
    out.set = set;
  }
  if (doc.operator !== undefined) {
    if (typeof doc.operator !== "boolean") bad("operator must be true or false");
    out.operator = doc.operator as boolean;
  }
  for (const key of ["maxCards", "maxTokens"] as const) {
    const v = doc[key];
    if (v === undefined) continue;
    if (v !== null && (typeof v !== "number" || !Number.isSafeInteger(v) || v < 1)) bad(`${key} must be a positive whole number or null`);
    out[key] = v as number | null;
  }
  if (doc.repo !== undefined) {
    if (typeof doc.repo !== "string") bad("repo must be a string");
    const repo = parseRepo(doc.repo as string);
    if ("problem" in repo) bad(repo.problem);
    out.repo = doc.repo as string;
  }
  return out;
}

/** The request as a command target sends it: only the keys given. */
export function requestJson(request: TargetRequest): Record<string, unknown> {
  const out: Record<string, unknown> = { board: request.board };
  if (request.preset !== undefined) out.preset = { name: request.preset.name, version: request.preset.version };
  if (request.set !== undefined) out.set = { ...request.set };
  if (request.operator !== undefined) out.operator = request.operator;
  if (request.maxCards !== undefined) out.maxCards = request.maxCards;
  if (request.maxTokens !== undefined) out.maxTokens = request.maxTokens;
  if (request.repo !== undefined) out.repo = request.repo;
  return out;
}

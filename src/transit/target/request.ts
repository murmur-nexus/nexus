// What a `target` verb is asked to do, from its flags or, on the receiving side of a
// command target, from one JSON request on stdin. Every caller value is checked here
// and travels only as data: none becomes a command, an argv word or a path outside
// `<boards_dir>/<board>`. A card, a stage or a reason reaches a board command run in this
// process only as `--name=value` or after `--`, so none is read as a flag there.

import { ARCHIVE_SUFFIX } from "../presetPackage/archive.js";
import { PACKAGE_NAME, PACKAGE_VERSION } from "../presetPackage/manifest.js";
import { STORE_REFERENCE } from "../presetPackage/readSource.js";
import { parseCardRef } from "../command.js";
import type { TargetVerb } from "./document.js";
import { parseRepo } from "./project.js";
import { isRecord } from "../../util.js";

/** A board id: what the caller names the board, and its folder under `boards_dir`. */
const BOARD_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/;
/** A `--set` parameter name, as a package declares it. */
export const SET_NAME_PATTERN = /^[a-z][a-z0-9_]*$/;
/** The longest `by` a request may carry, in characters. */
export const MAX_ACTOR = 200;
/** The longest stage address (`<stage>[.<track>]`) `mv` takes, in characters. */
const MAX_STAGE = 200;
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

export interface TargetRequest {
  board: string;
  /** `name` is a library package's, or `<scope>/<name>` for a preset in the target's mur store. */
  preset?: { name: string; version: string | null };
  /** `--set` values by name. */
  set?: Record<string, string>;
  operator?: boolean;
  /** A number sets the limit, null removes it, absent leaves it. */
  maxCards?: number | null;
  maxTokens?: number | null;
  /** `--repo`: the project the board folder is a clone of, a git url or an absolute or `~/` path, as given. */
  repo?: string;
  /** The card `mv` or `retry` acts on: its number, `crd_` id or legacy id, as given. */
  card?: string;
  /** `mv`: the `<stage>[.<track>]` the card goes to, as given. */
  to?: string;
  yes?: boolean;
  dryRun?: boolean;
  fromMain?: boolean;
  /** `--reason`: why, kept on everything the verb writes to the board. */
  reason?: string;
  /**
   * Who asked, filled in by the calling nexus: the actor on the far side. A claim by a caller
   * that may already run nexus there, like `TransitCliIo.actor`, not a proof.
   */
  by?: string;
}

/** The keys each verb takes. */
const REQUEST_KEYS: Record<TargetVerb, readonly (keyof TargetRequest)[]> = {
  provision: ["board", "preset", "set", "operator", "maxCards", "maxTokens", "repo"],
  set: ["board", "set", "reason", "by"],
  mv: ["board", "card", "to", "yes", "dryRun", "reason", "by"],
  retry: ["board", "card", "yes", "dryRun", "fromMain", "reason", "by"],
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
 * `<name>[@<version>]` from the target's library, or `<scope>/<name>@<version>` from its mur
 * store (the `name` then holds the scope). Any other text holding `/` or `\`, starting with `.`
 * or `~`, or naming an archive file is a path, and refused: a path would let the caller choose
 * which scripts the target runs.
 */
export function parsePresetRef(text: string): { name: string; version: string | null } | { problem: string } {
  const file = text.endsWith(ARCHIVE_SUFFIX);
  const stored = file ? null : STORE_REFERENCE.exec(text);
  if (stored !== null && stored[3] === undefined) return { problem: `--preset: ${text} names no version: give ${text}@<version>` };
  if (stored === null && (file || text.includes("/") || text.includes("\\") || text.startsWith(".") || text.startsWith("~"))) {
    return {
      problem:
        "--preset takes <name>[@<version>], a package in the target's library, or <scope>/<name>@<version>, " +
        `a packed preset mur install -g stored on the target, never a path; got ${JSON.stringify(text)}`,
    };
  }
  const at = text.indexOf("@");
  const name = at < 0 ? text : text.slice(0, at);
  const version = at < 0 ? null : text.slice(at + 1);
  if (stored === null && !PACKAGE_NAME.test(name)) return { problem: `--preset: ${JSON.stringify(name)} is not a package name` };
  if (version !== null && !PACKAGE_VERSION.test(version)) return { problem: `--preset: the version must be MAJOR.MINOR.PATCH, got ${JSON.stringify(version)}` };
  return { name, version };
}

/** Why `text` is not one line of at most `max` characters that says something, or null. */
function lineProblem(what: string, text: string, max: number): string | null {
  if (text.trim() === "") return `${what} must not be blank`;
  if (CONTROL.test(text)) return `${what} may not hold a control character or a newline`;
  return text.length > max ? `${what} may hold at most ${max} characters` : null;
}

/** Why `text` cannot be who a command acts as (one line of non-blank text, at most MAX_ACTOR characters), or null. */
export function actorProblem(text: string): string | null {
  return lineProblem("by", text, MAX_ACTOR);
}

/** Why `text` cannot be the stage `mv` is given, or null; whether the preset has that stage is the board command's to say. */
export function stageProblem(text: string): string | null {
  return lineProblem("the stage", text, MAX_STAGE);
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
  if (verb === "set" && Object.keys(out.set ?? {}).length === 0) bad("set must name at least one parameter");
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
  for (const key of ["yes", "dryRun", "fromMain"] as const) {
    if (doc[key] === undefined) continue;
    if (typeof doc[key] !== "boolean") bad(`${key} must be true or false`);
    out[key] = doc[key] as boolean;
  }
  if (out.dryRun === true && out.fromMain === true) bad("dryRun cannot preview fromMain, which fetches into the workspace to plan");
  const text = (key: "card" | "to" | "reason" | "by", required: boolean): string | null => {
    if (doc[key] === undefined) return required ? bad(`${key} is required`) : null;
    if (typeof doc[key] !== "string") bad(`${key} must be a string`);
    return doc[key] as string;
  };
  const card = text("card", keys.includes("card"));
  if (card !== null) {
    try {
      parseCardRef(`target ${verb}`, card);
    } catch {
      bad(`card: ${JSON.stringify(card)} is not a crd_ id, a card number or a legacy id`);
    }
    out.card = card;
  }
  const to = text("to", keys.includes("to"));
  if (to !== null) {
    const problem = stageProblem(to);
    if (problem !== null) bad(`to: ${problem}`);
    out.to = to;
  }
  const reason = text("reason", false);
  if (reason !== null) {
    if (reason.trim() === "") bad("reason must not be blank");
    out.reason = reason.trim();
  }
  const by = text("by", keys.includes("by"));
  if (by !== null) {
    const problem = actorProblem(by);
    if (problem !== null) bad(problem);
    out.by = by;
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
  for (const key of ["repo", "card", "to", "yes", "dryRun", "fromMain", "reason", "by"] as const) if (request[key] !== undefined) out[key] = request[key];
  return out;
}

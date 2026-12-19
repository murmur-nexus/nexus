import path from "node:path";

import { BOARD_TOOL_GROUPS, BOARD_TOOL_VERBS, type BoardToolGrantGroup } from "./verbs.js";

// A capsule's grant: the `config:` block of the board tool's entry in the
// capsule's manifest, which the runtime hands the relay alone as
// MURMUR_ARTIFACT_CONFIG and the relay sends on unchanged (ADR 0019). Every
// refusal is one line naming the value and what is accepted.

export interface BoardToolGrant {
  /** The project directory the capsule may act on, as the manifest states it. */
  board: string;
  /** Verb names, groups expanded. */
  verbs: ReadonlySet<string>;
  /** Stages a move may not enter, leave forward or pass. */
  protect: readonly string[];
}

type GrantParse = { ok: true; grant: BoardToolGrant } | { ok: false; message: string };

const KEYS = ["board", "verbs", "protect"];
const PREFIX = "nexus transit tool: the capsule's grant";

function show(value: unknown): string {
  const text = JSON.stringify(value) ?? String(value);
  return text.length > 200 ? `${text.slice(0, 200)}…` : text;
}

function accepted(): string {
  return `verb names (${BOARD_TOOL_VERBS.map((v) => v.verb).join(", ")}) or the groups read, act and author`;
}

/** Parses a grant; never throws. */
export function parseGrant(config: unknown): GrantParse {
  const no = (message: string): GrantParse => ({ ok: false, message: `${PREFIX} ${message}` });
  if (config === null || config === undefined) {
    return no("is missing: the board tool's entry in the capsule's manifest needs a config: block with board (the project directory) and verbs");
  }
  if (typeof config !== "object" || Array.isArray(config)) {
    return no(`must be an object with board, verbs and (optionally) protect, got ${show(config)}`);
  }
  const obj = config as Record<string, unknown>;
  const extra = Object.keys(obj).find((k) => !KEYS.includes(k));
  if (extra !== undefined) return no(`has an unknown key ${show(extra)}; the keys are board, verbs and protect`);

  const board = obj.board;
  if (board === undefined) return no("has no board: name the project directory the capsule may act on, as an absolute path");
  if (typeof board !== "string" || board === "" || /[\0\r\n]/.test(board) || !path.isAbsolute(board)) {
    return no(`board must be an absolute path to the project directory, got ${show(board)}`);
  }

  const rules = parseGrantRules(obj);
  if (!rules.ok) return no(rules.message);
  return { ok: true, grant: { board, verbs: rules.verbs, protect: rules.protect } };
}

/** The grant keys whose rules a preset's `operator:` block shares (preset spec "Operator"). */
type GrantRuleKey = "verbs" | "protect";

type GrantRulesParse =
  | { ok: true; verbs: ReadonlySet<string>; protect: string[] }
  | {
      ok: false;
      key: GrantRuleKey;
      /** parseGrant's refusal without its `nexus transit tool: the capsule's grant ` prefix. */
      message: string;
    };

/**
 * The rules of a grant's `verbs` and `protect`, first
 * refusal wins, in that order. parseGrant and the preset's `operator:` block both
 * apply them, so the two can never disagree. Never throws.
 */
export function parseGrantRules(obj: Record<string, unknown>): GrantRulesParse {
  const rule = (key: GrantRuleKey, message: string): GrantRulesParse => ({ ok: false, key, message });
  const verbs = obj.verbs;
  if (verbs === undefined) return rule("verbs", `has no verbs: list ${accepted()}`);
  if (!Array.isArray(verbs) || verbs.length === 0) return rule("verbs", `verbs must be a non-empty list of ${accepted()}, got ${show(verbs)}`);
  const granted = new Set<string>();
  for (const v of verbs) {
    if (typeof v === "string" && Object.hasOwn(BOARD_TOOL_GROUPS, v)) {
      for (const name of BOARD_TOOL_GROUPS[v as BoardToolGrantGroup]) granted.add(name);
    } else if (typeof v === "string" && BOARD_TOOL_VERBS.some((row) => row.verb === v)) {
      granted.add(v);
    } else {
      return rule("verbs", `names ${show(v)} in verbs, which is not a verb; verbs holds ${accepted()}`);
    }
  }

  const protect = obj.protect ?? [];
  if (!Array.isArray(protect)) return rule("protect", `protect must be a list of stage names, got ${show(protect)}`);
  for (const p of protect) {
    if (typeof p !== "string" || p.trim() === "" || /[\0\r\n]/.test(p)) {
      return rule("protect", `protect must be a list of non-empty stage names, got ${show(p)} in it`);
    }
  }

  return { ok: true, verbs: granted, protect: [...(protect as string[])] };
}

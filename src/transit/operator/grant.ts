import { parse } from "yaml";

import { DEFAULT_ARTIFACTS, toolNameOf } from "../../artifactNames.js";
import { parseGrant } from "../boardTool/grant.js";
import { BOARD_TOOL_GROUPS, BOARD_TOOL_VERBS, type BoardToolGrantGroup } from "../boardTool/verbs.js";
import type { Preset } from "../preset/types.js";
import { errorMessage, isRecord } from "../../util.js";

// The grant an operator capsule's files describe: the preset's `operator:` block,
// else the one read from the board tool's entry in the operator's own
// murmur.yaml, else, for a new operator, the fixed reference grant. Pure: no fs,
// no process.

/** The reference grant's verbs: read the board, recover a card, record a repair. No move verb. */
export const OPERATOR_VERBS: readonly string[] = ["read", "retry", "rerun", "park", "resolve", "log add"];

/** The verbs that move a card or place a new one, which a grant's `protect` stages limit. */
export const OPERATOR_MOVE_VERBS: readonly string[] = ["mv", "restart", "event", "add"];

export interface OperatorGrant {
  source: "manifest" | "reference" | "preset";
  /** `verbs:` as the manifest writes it: names and groups, in its order. */
  written: readonly string[];
  /** Every verb held, groups expanded, in BOARD_TOOL_VERBS order. */
  verbs: readonly string[];
  protect: readonly string[];
  /** The grant's board as written; null for the reference grant and the preset's. */
  board: string | null;
  /** The preset's own rules for its operator, from `operator.guidance`; null elsewhere. */
  guidance: string | null;
}

/** The grant as `.operator-init.json` records it, to report what changed on the next init. */
export interface RecordedGrant {
  verbs: string[];
  protect: string[];
}

const TABLE_ORDER = BOARD_TOOL_VERBS.map((v) => v.verb);

function tableIndex(verb: string): number {
  const i = TABLE_ORDER.indexOf(verb);
  return i === -1 ? TABLE_ORDER.length : i;
}

/** `verbs` sorted into table order; a name the table lacks goes last, in its own order. */
function inTableOrder(verbs: Iterable<string>): string[] {
  return [...verbs].map((v, i) => ({ v, i })).sort((a, b) => tableIndex(a.v) - tableIndex(b.v) || a.i - b.i).map((x) => x.v);
}

function expand(written: readonly string[]): string[] {
  const held = new Set<string>();
  for (const w of written) {
    if (Object.hasOwn(BOARD_TOOL_GROUPS, w)) for (const v of BOARD_TOOL_GROUPS[w as BoardToolGrantGroup]) held.add(v);
    else held.add(w);
  }
  return TABLE_ORDER.filter((v) => held.has(v));
}

/**
 * Every stage a person gates (`advance_on: manual` or `external_confirmation`), in preset
 * order. The last stage is never one: it advances into nothing, so its `advance_on` gates
 * nothing (and a last stage where nothing runs must say `manual`).
 */
export function protectedStages(preset: Preset): string[] {
  return preset.stages
    .slice(0, -1)
    .filter((s) => s.advanceOn === "manual" || s.advanceOn === "external_confirmation")
    .map((s) => s.name);
}

/**
 * The grant the preset's `operator:` block states; null without the block. `verbs`
 * defaults to OPERATOR_VERBS and is written as the block writes it; `protect` is
 * protectedStages(preset) with the block's stages added, in stage order, so the
 * block can never unprotect a stage a person gates.
 */
export function operatorGrantOf(preset: Preset): OperatorGrant | null {
  const block = preset.operator;
  if (block === null) return null;
  const written = block.verbs ?? [...OPERATOR_VERBS];
  const guarded = new Set([...protectedStages(preset), ...block.protect]);
  return {
    source: "preset",
    written: [...written],
    verbs: expand(written),
    protect: preset.stages.map((s) => s.name).filter((name) => guarded.has(name)),
    board: null,
    guidance: block.guidance,
  };
}

function sameSet(a: readonly string[], b: readonly string[]): boolean {
  const x = new Set(a);
  const y = new Set(b);
  return x.size === y.size && [...x].every((v) => y.has(v));
}

/** Whether two grants hold the same verbs and protect (each as a set). */
export function sameGrant(a: OperatorGrant, b: OperatorGrant): boolean {
  return sameSet(a.verbs, b.verbs) && sameSet(a.protect, b.protect);
}

/** `verbs <as written>; protect <stages>`, `none` for an empty list. */
export function describeGrant(g: OperatorGrant): string {
  const list = (items: readonly string[]): string => (items.length === 0 ? "none" : items.join(", "));
  return `verbs ${list(g.written)}; protect ${list(g.protect)}`;
}

/** The grant a new operator gets: OPERATOR_VERBS, protecting `protect`. */
export function referenceGrant(protect: readonly string[]): OperatorGrant {
  return {
    source: "reference",
    written: [...OPERATOR_VERBS],
    verbs: expand(OPERATOR_VERBS),
    protect: [...protect],
    board: null,
    guidance: null,
  };
}

type ManifestGrant =
  | {
      ok: true;
      grant: OperatorGrant;
      /** Every string `artifacts[].name` the manifest declares, in document order. */
      artifacts: readonly string[];
    }
  | { ok: false; reason: string };

/**
 * The grant an operator's murmur.yaml holds: the `config:` of its one board tool
 * entry, as the board tool reads it. A refusal's `reason` completes a sentence
 * that begins with the manifest's path.
 */
export function grantFromManifest(text: string): ManifestGrant {
  let doc: unknown;
  try {
    doc = parse(text);
  } catch (err) {
    const message = errorMessage(err);
    return { ok: false, reason: `does not parse as YAML: ${message.split("\n")[0]}` };
  }
  const artifacts = isRecord(doc) ? doc.artifacts : undefined;
  if (!Array.isArray(artifacts)) return { ok: false, reason: "has no artifacts: list" };
  const relayName = toolNameOf(DEFAULT_ARTIFACTS.toolTransitBoardRelay);
  const relays = artifacts.filter((a): a is Record<string, unknown> => isRecord(a) && typeof a.name === "string" && toolNameOf(a.name) === relayName);
  if (relays.length === 0) {
    return { ok: false, reason: `declares no ${DEFAULT_ARTIFACTS.toolTransitBoardRelay} entry, so it holds no grant` };
  }
  if (relays.length > 1) return { ok: false, reason: `declares ${DEFAULT_ARTIFACTS.toolTransitBoardRelay} more than once` };
  const config = relays[0].config;
  const parsed = parseGrant(config);
  if (!parsed.ok) return { ok: false, reason: `has a grant the board tool refuses: ${parsed.message}` };
  // parseGrant accepted it, so `verbs` is a non-empty list of verb and group names.
  const written = ((config as Record<string, unknown>).verbs as unknown[]).map(String);
  const names = artifacts.filter((a): a is { name: string } => isRecord(a) && typeof a.name === "string").map((a) => a.name);
  return {
    ok: true,
    artifacts: names,
    grant: {
      source: "manifest",
      written,
      verbs: TABLE_ORDER.filter((v) => parsed.grant.verbs.has(v)),
      protect: [...parsed.grant.protect],
      board: parsed.grant.board,
      guidance: null,
    },
  };
}

interface GrantChange {
  verbsAdded: string[];
  verbsRemoved: string[];
  protectAdded: string[];
  protectRemoved: string[];
}

function minus(a: readonly string[], b: readonly string[]): string[] {
  return a.filter((x) => !b.includes(x));
}

/** What differs between the grant init last recorded and the one it renders now. */
export function grantChange(before: RecordedGrant, after: OperatorGrant): GrantChange {
  return {
    verbsAdded: inTableOrder(minus(after.verbs, before.verbs)),
    verbsRemoved: inTableOrder(minus(before.verbs, after.verbs)),
    protectAdded: minus(after.protect, before.protect),
    protectRemoved: minus(before.protect, after.protect),
  };
}

/** The line init prints for a change: `unchanged since the last init`, or what was added and removed. */
export function formatGrantChange(c: GrantChange): string {
  const parts: [string, string[]][] = [
    ["verbs added", c.verbsAdded],
    ["verbs removed", c.verbsRemoved],
    ["protect added", c.protectAdded],
    ["protect removed", c.protectRemoved],
  ];
  const said = parts.filter(([, list]) => list.length > 0).map(([label, list]) => `${label} ${list.join(", ")}`);
  return said.length === 0 ? "unchanged since the last init" : `changed since the last init: ${said.join("; ")}`;
}

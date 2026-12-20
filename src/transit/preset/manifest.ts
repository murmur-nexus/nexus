import fs from "node:fs";

import { parse as parseYaml } from "yaml";

import { GITHUB_TOOL_ARTIFACT } from "../../artifactNames.js";
import { errorMessage } from "../../util.js";

// What transit reads of a capsule manifest beyond its path: the names in its
// `artifacts:` list, shared by the preset loader's warnings and the preflight
// credentials probe, and their pinned versions, which `prove --live` names when an
// artifact install fails, its `lifecycle.conversation`, which decides whether a
// run of it can be resumed and whether `retry` continues it, its `inference` block and settings, which a
// preset's `executor.model`, `effort` and `thinking` replace, and how its tool-github entry merges,
// which the `commit_identity` warning compares, and which deliverable kinds its
// tool-report accepts, which the install's kinds check compares. None of it runs mur.

/** The artifact names a manifest's `artifacts:` list declares; empty when it has none or does not parse. */
export function manifestArtifactNames(manifestText: string): string[] {
  let parsed: unknown;
  try {
    parsed = parseYaml(manifestText);
  } catch {
    return [];
  }
  const artifacts = typeof parsed === "object" && parsed !== null ? (parsed as { artifacts?: unknown }).artifacts : undefined;
  if (!Array.isArray(artifacts)) return [];
  return artifacts
    .map((a) => (typeof a === "object" && a !== null ? (a as { name?: unknown }).name : undefined))
    .filter((n): n is string => typeof n === "string");
}

/**
 * Each `artifacts:` entry with a string `name`, in manifest order, with its `version` as
 * a string (a number is stringified), else null; empty when the text does not parse.
 */
export function manifestArtifactPins(manifestText: string): { name: string; version: string | null }[] {
  let parsed: unknown;
  try {
    parsed = parseYaml(manifestText);
  } catch {
    return [];
  }
  if (!isMapping(parsed) || !Array.isArray(parsed.artifacts)) return [];
  const pins: { name: string; version: string | null }[] = [];
  for (const a of parsed.artifacts) {
    if (!isMapping(a) || typeof a.name !== "string") continue;
    const v = a.version;
    pins.push({ name: a.name, version: typeof v === "string" ? v : typeof v === "number" ? String(v) : null });
  }
  return pins;
}

/**
 * The manifest's `lifecycle.conversation`. Murmur's default when `lifecycle` or its
 * `conversation` is absent or null is `stateless`. `unknown` is text that does not
 * parse, a top level or `lifecycle` that is not a mapping, or any other value.
 */
export function manifestConversation(manifestText: string): "threaded" | "stateless" | "unknown" {
  let parsed: unknown;
  try {
    parsed = parseYaml(manifestText);
  } catch {
    return "unknown";
  }
  if (!isMapping(parsed)) return "unknown";
  const lifecycle = parsed.lifecycle;
  if (lifecycle === undefined || lifecycle === null) return "stateless";
  if (!isMapping(lifecycle)) return "unknown";
  const conversation = lifecycle.conversation;
  if (conversation === undefined || conversation === null) return "stateless";
  if (conversation === "threaded" || conversation === "stateless") return conversation;
  return "unknown";
}

/** `manifestConversation` of the file at `manifestPath`; `unknown` when it cannot be read. */
export function readManifestConversation(manifestPath: string, read?: (file: string) => string): "threaded" | "stateless" | "unknown" {
  let text: string;
  try {
    text = (read ?? ((file: string) => fs.readFileSync(file, "utf8")))(manifestPath);
  } catch {
    return "unknown";
  }
  return manifestConversation(text);
}

/** The three `inference:` settings a preset's executor can replace. */
export interface ManifestInferenceSettings {
  model: string | null;
  effort: string | null;
  thinking: string | null;
}

/**
 * The manifest's `inference.model`, `inference.effort` and `inference.thinking`, each
 * trimmed, and null when absent, blank or not a string. All three are null when the text
 * does not parse or the top level or `inference` is not a mapping.
 */
export function manifestInferenceSettings(manifestText: string): ManifestInferenceSettings {
  const none: ManifestInferenceSettings = { model: null, effort: null, thinking: null };
  let parsed: unknown;
  try {
    parsed = parseYaml(manifestText);
  } catch {
    return none;
  }
  if (!isMapping(parsed) || !isMapping(parsed.inference)) return none;
  const inference = parsed.inference;
  const word = (value: unknown): string | null => (typeof value === "string" && value.trim() !== "" ? value.trim() : null);
  return { model: word(inference.model), effort: word(inference.effort), thinking: word(inference.thinking) };
}

/**
 * Whether the manifest runs a model: `inference` when its `inference:` is a mapping, `none`
 * when the top level is not a mapping or `inference` is absent or not a mapping, and
 * `unreadable` (with the parser's first message line) when the text is not YAML.
 */
export type ManifestInference = { kind: "inference" } | { kind: "none" } | { kind: "unreadable"; detail: string };

export function manifestInference(manifestText: string): ManifestInference {
  let parsed: unknown;
  try {
    parsed = parseYaml(manifestText);
  } catch (err) {
    const text = errorMessage(err);
    return { kind: "unreadable", detail: text.split("\n")[0] };
  }
  return isMapping(parsed) && isMapping(parsed.inference) ? { kind: "inference" } : { kind: "none" };
}

/** How a manifest's `murmur/tool-github` entry merges pull requests: its `config.allow_merge` and `config.merge_trailer`. */
interface ManifestGithubMerge {
  /** `config.allow_merge` is `true`. */
  allowMerge: boolean;
  /** `config.merge_trailer` when it is a non-blank string, else null. */
  mergeTrailer: string | null;
}

/**
 * The manifest's `GITHUB_TOOL_ARTIFACT` entry's merge settings; null when the
 * text does not parse or its `artifacts:` list has no such entry. A missing or
 * non-mapping `config` reads as no merge and no trailer.
 */
export function manifestGithubMerge(manifestText: string): ManifestGithubMerge | null {
  let parsed: unknown;
  try {
    parsed = parseYaml(manifestText);
  } catch {
    return null;
  }
  if (!isMapping(parsed) || !Array.isArray(parsed.artifacts)) return null;
  const entry = parsed.artifacts.find((a): a is Record<string, unknown> => isMapping(a) && a.name === GITHUB_TOOL_ARTIFACT);
  if (entry === undefined) return null;
  const config = isMapping(entry.config) ? entry.config : {};
  return {
    allowMerge: config.allow_merge === true,
    mergeTrailer: typeof config.merge_trailer === "string" && config.merge_trailer.trim() !== "" ? config.merge_trailer : null,
  };
}

function isMapping(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** tool-report under any source prefix (`murmur/tool-report`, `local/tool-report`), as the SDK matches it. */
export function isReportTool(artifact: string): boolean {
  return artifact === "tool-report" || artifact.endsWith("/tool-report");
}

/**
 * Which deliverable kinds a manifest's tool-report accepts, as tool-report reads its
 * `config.deliverables.kinds`: `open` accepts every kind, `listed` only those kinds,
 * `invalid` is a config tool-report refuses (`config_invalid`).
 */
export type ManifestReportKinds =
  | { kind: "no-report-tool" }
  | { kind: "open" }
  | { kind: "listed"; kinds: string[] }
  | { kind: "invalid" }
  | { kind: "unreadable" };

/**
 * The deliverable kinds the manifest's first tool-report entry (`isReportTool`) accepts.
 * `unreadable` when the text does not parse or its top level is not a mapping;
 * `no-report-tool` when `artifacts` holds no tool-report entry; `open` when its `config`
 * is absent or not a mapping, or `deliverables` or `deliverables.kinds` is absent or null;
 * `listed` for a non-empty list of non-empty strings; `invalid` for anything else.
 */
export function manifestReportKinds(manifestText: string): ManifestReportKinds {
  let parsed: unknown;
  try {
    parsed = parseYaml(manifestText);
  } catch {
    return { kind: "unreadable" };
  }
  if (!isMapping(parsed)) return { kind: "unreadable" };
  const artifacts = Array.isArray(parsed.artifacts) ? parsed.artifacts : [];
  const entry = artifacts.find((a): a is Record<string, unknown> => isMapping(a) && typeof a.name === "string" && isReportTool(a.name));
  if (entry === undefined) return { kind: "no-report-tool" };
  if (!isMapping(entry.config)) return { kind: "open" };
  const deliverables = entry.config.deliverables;
  if (deliverables === undefined || deliverables === null) return { kind: "open" };
  if (!isMapping(deliverables)) return { kind: "invalid" };
  const kinds = deliverables.kinds;
  if (kinds === undefined || kinds === null) return { kind: "open" };
  if (Array.isArray(kinds) && kinds.length > 0 && kinds.every((k) => typeof k === "string" && k !== "")) return { kind: "listed", kinds: [...(kinds as string[])] };
  return { kind: "invalid" };
}

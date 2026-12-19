// Declaring and removing a skill artifact in murmur.yaml's `artifacts:` list.
//
// Targeted line splices, never regeneration, so a person's hand edits and comments
// survive (the house style of manifestGithubTool.ts). The YAML library locates the
// list and its items; only the lines of the one item added or removed change, and an
// item's span ends at its last non-blank content line, so removing what was added
// gives back the original bytes.

import { isMap, isScalar, isSeq, parseDocument } from "yaml";
import type { Node } from "yaml";

import { toolNameOf } from "./artifactNames.js";

export interface DeclaredArtifactItem {
  name: string;
  runtime?: string;
  version?: string;
  source?: string;
  /** First line of the item (its `- ` line), 0-based. */
  start: number;
  /** One past its last non-blank content line. */
  end: number;
}

type ArtifactsList =
  | {
      ok: true;
      /** `empty-flow` is `artifacts: []`; `block` is a `- ` list, possibly empty. */
      form: "block" | "empty-flow";
      /** The `artifacts:` line, 0-based. */
      keyLine: number;
      /** Column of the items' `-`: the first item's, else 2. */
      itemIndent: number;
      items: DeclaredArtifactItem[];
    }
  | { ok: false; reason: string };

function lineStarts(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i++) if (text[i] === "\n") starts.push(i + 1);
  return starts;
}

function lineOf(starts: readonly number[], offset: number): number {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid] <= offset) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/** A scalar's text as written: `version: 0.10` is "0.10", not the number 0.1. */
function scalarText(node: unknown): string | undefined {
  if (!isScalar(node)) return undefined;
  const scalar = node;
  if (scalar.value === null || scalar.value === undefined) return undefined;
  if (typeof scalar.value === "string") return scalar.value;
  return scalar.source ?? String(scalar.value);
}

/** murmur.yaml's `artifacts:` list, with each item's fields and line span. */
export function findDeclaredArtifacts(manifestText: string): ArtifactsList {
  const doc = parseDocument(manifestText);
  if (doc.errors.length > 0) return { ok: false, reason: `it does not parse as YAML: ${doc.errors[0].message.split("\n")[0]}` };
  if (!isMap(doc.contents) || doc.contents.flow) return { ok: false, reason: "it is not a YAML mapping" };
  const pair = doc.contents.items.find((p) => isScalar(p.key) && p.key.value === "artifacts");
  if (!pair) return { ok: false, reason: "it has no artifacts: key" };
  const starts = lineStarts(manifestText);
  const keyLine = lineOf(starts, (pair.key as Node).range![0]);
  const value = pair.value;

  if (value === null || (isScalar(value) && value.value === null)) {
    return { ok: true, form: "block", keyLine, itemIndent: 2, items: [] };
  }
  if (!isSeq(value)) return { ok: false, reason: "its artifacts: is not a list" };
  if (value.flow) {
    if (value.items.length === 0) return { ok: true, form: "empty-flow", keyLine, itemIndent: 2, items: [] };
    return { ok: false, reason: "its artifacts: is a [ … ] list, which nexus does not edit; write it as a - list" };
  }

  const items: DeclaredArtifactItem[] = [];
  let itemIndent = 2;
  for (const [i, node] of value.items.entries()) {
    if (!isMap(node) || !node.range) return { ok: false, reason: `its artifacts: item ${i + 1} is not a mapping` };
    // The `-` is the last non-blank character before the item's first key.
    let dash = node.range[0] - 1;
    while (dash >= 0 && /\s/.test(manifestText[dash])) dash--;
    if (manifestText[dash] !== "-") return { ok: false, reason: `its artifacts: item ${i + 1} is not a - item` };
    let last = node.range[1] - 1;
    while (last > dash && /\s/.test(manifestText[last])) last--;
    const start = lineOf(starts, dash);
    if (i === 0) itemIndent = dash - starts[start];
    const name = scalarText(node.get("name", true));
    if (name === undefined) return { ok: false, reason: `its artifacts: item ${i + 1} has no name` };
    const item: DeclaredArtifactItem = { name, start, end: lineOf(starts, last) + 1 };
    const runtime = scalarText(node.get("runtime", true));
    const version = scalarText(node.get("version", true));
    const source = scalarText(node.get("source", true));
    if (runtime !== undefined) item.runtime = runtime;
    if (version !== undefined) item.version = version;
    if (source !== undefined) item.source = source;
    items.push(item);
  }
  return { ok: true, form: "block", keyLine, itemIndent, items };
}

type AddDeclarationResult =
  | { ok: true; text: string }
  | { ok: false; kind: "unreadable"; reason: string }
  | { ok: false; kind: "declared"; item: DeclaredArtifactItem };

/**
 * The manifest with `- name: <name>` / `runtime: skill` / `version: "<version>"` added
 * after the list's last item, before any blank lines that follow it. `artifacts: []`
 * becomes `artifacts:` and the item. Refused as `declared` when an item already has
 * that name, or the same tool name (the part after `/`), at any runtime: mur refuses
 * two artifacts that share a tool name (E-CAP-020).
 */
export function addSkillArtifactDeclaration(manifestText: string, name: string, version: string): AddDeclarationResult {
  const list = findDeclaredArtifacts(manifestText);
  if (!list.ok) return { ok: false, kind: "unreadable", reason: list.reason };
  const declared = list.items.find((item) => item.name === name)
    ?? list.items.find((item) => toolNameOf(item.name) === toolNameOf(name));
  if (declared) return { ok: false, kind: "declared", item: declared };

  const lines = manifestText.split("\n");
  const pad = " ".repeat(list.itemIndent);
  const inserted = [`${pad}- name: ${name}`, `${pad}  runtime: skill`, `${pad}  version: "${version}"`];
  if (list.form === "empty-flow") {
    lines[list.keyLine] = lines[list.keyLine].replace(/^(artifacts:)\s*\[\s*\]/, "$1");
  }
  const at = list.items.length > 0 ? list.items[list.items.length - 1].end : list.keyLine + 1;
  lines.splice(at, 0, ...inserted);
  return { ok: true, text: lines.join("\n") };
}

type RemoveDeclarationResult =
  | { ok: true; text: string; item: DeclaredArtifactItem }
  | { ok: false; kind: "unreadable"; reason: string }
  | { ok: false; kind: "not-declared" }
  | { ok: false; kind: "not-a-skill"; item: DeclaredArtifactItem }
  | { ok: false; kind: "ambiguous"; matches: DeclaredArtifactItem[] };

/**
 * The manifest without the skill artifact `name` names: its scoped name, or the bare
 * name `/` shows. Exactly the item's lines go; the last item leaves `artifacts: []`.
 */
export function removeSkillArtifactDeclaration(manifestText: string, name: string): RemoveDeclarationResult {
  const list = findDeclaredArtifacts(manifestText);
  if (!list.ok) return { ok: false, kind: "unreadable", reason: list.reason };
  const matches = list.items.filter((item) => (name.includes("/") ? item.name === name : toolNameOf(item.name) === name));
  const skills = matches.filter((item) => item.runtime === "skill");
  if (skills.length > 1) return { ok: false, kind: "ambiguous", matches: skills };
  if (skills.length === 0) {
    return matches.length > 0 ? { ok: false, kind: "not-a-skill", item: matches[0] } : { ok: false, kind: "not-declared" };
  }

  const item = skills[0];
  const lines = manifestText.split("\n");
  lines.splice(item.start, item.end - item.start);
  if (list.items.length === 1) {
    lines[list.keyLine] = lines[list.keyLine].replace(/^(artifacts:)/, "$1 []");
  }
  return { ok: true, text: lines.join("\n"), item };
}

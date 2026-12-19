// YAML text → plain JS, with the line of every value kept so a problem can be placed.
// The only file in the preset module that imports `yaml` (YAML 1.2 core schema, so `yes`
// stays a string and dates stay strings).

import { isMap, isScalar, isSeq, LineCounter, parseAllDocuments, type Document, type Node } from "yaml";

import type { YamlPath } from "./errors.js";

interface ParsedPreset {
  /** The document's root as plain JS. Only set when `problems` is empty, and then always a mapping. */
  value: Record<string, unknown> | undefined;
  /** YAML errors and document-shape problems; any one stops validation. */
  problems: { line?: number; column?: number; message: string }[];
  /** The 1-based line and column of the key holding `path`'s value (or of the list item), if it exists. */
  lineOf(path: YamlPath): { line: number; column: number } | undefined;
  /** The text of the scalar at `path` as written, so `version: 1.0` reads as "1.0". */
  sourceOf(path: YamlPath): string | undefined;
}

interface Found {
  node: Node | null;
  key: Node | null;
}

function keyText(key: unknown): string | undefined {
  if (isScalar(key)) return key.value === null ? "" : String(key.value);
  return undefined;
}

function find(doc: Document, path: YamlPath): Found | undefined {
  let node = doc.contents;
  let key: Node | null = null;
  for (const part of path) {
    if (isMap(node)) {
      const pair = node.items.find((p) => keyText(p.key) === String(part));
      if (pair === undefined) return undefined;
      key = (pair.key as Node | null) ?? null;
      node = (pair.value as Node | null) ?? null;
    } else if (isSeq(node) && typeof part === "number") {
      const item = node.items[part] as Node | null | undefined;
      if (item === undefined) return undefined;
      key = null;
      node = item;
    } else {
      return undefined;
    }
  }
  return { node, key };
}

// yaml's messages end with " at line N, column M:" and a source excerpt; the issue
// carries the position itself.
function yamlMessage(message: string): string {
  const first = message.split("\n")[0];
  return first.replace(/ at line \d+, column \d+:?$/, "").replace(/:$/, "");
}

export function parsePresetText(text: string): ParsedPreset {
  const lineCounter = new LineCounter();
  const docs = parseAllDocuments(text, { lineCounter, uniqueKeys: true, prettyErrors: true });
  const list: Document[] = Array.isArray(docs) ? (docs as Document[]) : [];
  const first = list[0];

  const pos = (offset: number) => {
    const { line, col } = lineCounter.linePos(offset);
    return { line, column: col };
  };
  const lineOf = (path: YamlPath) => {
    if (first === undefined) return undefined;
    const found = find(first, path);
    if (found === undefined) return undefined;
    const range = found.key?.range ?? found.node?.range;
    return range ? pos(range[0]) : undefined;
  };
  const sourceOf = (path: YamlPath) => {
    if (first === undefined) return undefined;
    const node = find(first, path)?.node;
    return isScalar(node) && typeof node.source === "string" ? node.source : undefined;
  };

  const problems: ParsedPreset["problems"] = [];
  for (const doc of list) {
    for (const error of doc.errors) {
      const at = error.linePos?.[0];
      problems.push({
        ...(at === undefined ? {} : { line: at.line, column: at.col }),
        message: yamlMessage(error.message),
      });
    }
  }
  if (problems.length > 0) return { value: undefined, problems, lineOf, sourceOf };

  if (list.length > 1) {
    const second = list[1].range ? pos(list[1].range[0]) : undefined;
    problems.push({ ...second, message: `the file holds ${list.length} YAML documents; a preset is one document` });
  } else if (first === undefined || first.contents === null) {
    problems.push({ message: "the file is empty; a preset is a mapping that starts with version: 2" });
  } else if (!isMap(first.contents)) {
    problems.push({ line: 1, column: 1, message: "the file's top level is not a mapping; a preset is a mapping that starts with version: 2" });
  }
  if (problems.length > 0) return { value: undefined, problems, lineOf, sourceOf };

  return { value: first.toJS({ maxAliasCount: 100 }) as Record<string, unknown>, problems, lineOf, sourceOf };
}

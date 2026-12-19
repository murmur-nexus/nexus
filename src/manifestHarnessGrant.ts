import { isMap, isScalar, isSeq, parseDocument } from "yaml";
import type { Document, Node, YAMLMap } from "yaml";

import { MODEL_TABLE } from "./modelTable.js";
import type { ProcessModelEntry } from "./modelTable.js";
import type { LaunchWarning } from "./launchWarnings.js";

// Adds what a process driver's describe() says its harness needs to a manifest that
// predates the requirement: `capabilities.harness.paths` for its directories and
// `capabilities.network.allow` for its hosts. A manifest nexus wrote before the driver
// declared them has neither, and mur refuses its launch with E-CAP-021. The same needs
// are written into a fresh manifest by manifestTemplate.ts (buildHarnessCapability), from
// the same ProcessModelEntry.harnessNeeds.
//
// Only a missing grant is added. An entry the developer wrote is never edited, so one that
// names a need with too little access, or a block that is not the shape mur reads, is
// reported as `refused` and left as it is. Parsed rather than line-scanned, like
// applyLifecycleOverride in manifestOverlay.ts: every key and comment is kept, though
// untouched nodes may be reformatted.

interface HarnessGrantReconcile {
  readonly text: string;
  readonly changed: boolean;
  /** Why a need could not be granted. */
  readonly refused?: string;
}

/** The process model entry whose driver the manifest names, or undefined for any other manifest. */
function processEntryFor(js: unknown): ProcessModelEntry | undefined {
  const inference = (js as { inference?: { transport?: unknown; driver?: { artifact?: unknown } } } | null)?.inference;
  if (inference?.transport !== "process") return undefined;
  const artifact = inference.driver?.artifact;
  for (const entry of Object.values(MODEL_TABLE)) {
    if (entry.transport === "process" && entry.driverArtifact === artifact) return entry;
  }
  return undefined;
}

function pathCovers(granted: string, needed: string): boolean {
  const base = granted.length > 1 ? granted.replace(/\/+$/, "") : granted;
  return needed === base || needed.startsWith(`${base}/`);
}

/** Whether a `network.allow` entry (URL, host, or host:port) admits `host` on HTTPS. */
function entryAdmits(entry: string, host: string): boolean {
  const match = /^(?:(https?):\/\/)?([^/:]+)(?::(\d+))?$/.exec(entry.trim());
  if (!match) return false;
  const [, scheme, name, port] = match;
  if (name.toLowerCase() !== host.toLowerCase()) return false;
  return scheme !== "http" && (port === undefined || port === "443");
}

function asList(value: unknown): unknown[] | undefined {
  if (value === undefined || value === null) return [];
  return Array.isArray(value) ? value : undefined;
}

/** What a manifest lets the harness reach: `capabilities.harness.paths` and `capabilities.network.allow`. */
export interface HarnessGrants {
  /** Each path as the manifest writes it, with ` (read)` or ` (read-write)` when it names an access. */
  readonly paths: readonly string[];
  readonly hosts: readonly string[];
}

/** The harness grants a manifest declares, as the session header shows them; empty when it declares none or is unreadable. */
export function readHarnessGrants(manifestText: string): HarnessGrants {
  const doc = parseDocument(manifestText);
  const caps = (doc.errors.length === 0 ? doc.toJS() : null)?.capabilities as
    | { harness?: { paths?: unknown }; network?: { allow?: unknown } }
    | null
    | undefined;
  const paths: string[] = [];
  for (const item of asList(caps?.harness?.paths) ?? []) {
    if (typeof item === "string") paths.push(item);
    else if (item !== null && typeof item === "object" && typeof (item as { path?: unknown }).path === "string") {
      const { path, access } = item as { path: string; access?: unknown };
      paths.push(typeof access === "string" ? `${path} (${access})` : path);
    }
  }
  const hosts = (asList(caps?.network?.allow) ?? []).filter((h): h is string => typeof h === "string");
  return { paths, hosts };
}

export function reconcileHarnessGrant(manifestText: string): HarnessGrantReconcile {
  const unchanged: HarnessGrantReconcile = { text: manifestText, changed: false };
  const doc = parseDocument(manifestText);
  if (doc.errors.length > 0 || !isMap(doc.contents)) return unchanged;
  const js = doc.toJS() as Record<string, unknown>;
  const entry = processEntryFor(js);
  if (entry === undefined) return unchanged;

  const capabilities = js.capabilities as Record<string, unknown> | null | undefined;
  if (capabilities !== undefined && capabilities !== null && (typeof capabilities !== "object" || Array.isArray(capabilities))) {
    return { ...unchanged, refused: "capabilities: is not a mapping" };
  }
  const harness = capabilities?.harness as Record<string, unknown> | null | undefined;
  const network = capabilities?.network as Record<string, unknown> | null | undefined;
  for (const [key, block] of [["harness", harness], ["network", network]] as const) {
    if (block !== undefined && block !== null && (typeof block !== "object" || Array.isArray(block))) {
      return { ...unchanged, refused: `capabilities.${key} is not a mapping` };
    }
  }
  const granted = asList(harness?.paths);
  const allowed = asList(network?.allow);
  if (granted === undefined) return { ...unchanged, refused: "capabilities.harness.paths is not a list" };
  if (allowed === undefined) return { ...unchanged, refused: "capabilities.network.allow is not a list" };

  const missingPaths: { path: string; access: "read" | "read-write" }[] = [];
  const tooLittle: string[] = [];
  for (const need of entry.harnessNeeds.paths) {
    const covering = granted.filter(
      (g): g is { path: string; access?: unknown } =>
        typeof g === "object" && g !== null && typeof (g as { path?: unknown }).path === "string" && pathCovers((g as { path: string }).path, need.path),
    );
    if (covering.length === 0) missingPaths.push(need);
    else if (need.access === "read-write" && !covering.some((g) => g.access === "read-write")) tooLittle.push(need.path);
  }
  const missingHosts = entry.harnessNeeds.hosts.filter(
    (host) => !allowed.some((a) => typeof a === "string" && entryAdmits(a, host)),
  );

  const refused =
    tooLittle.length > 0
      ? `capabilities.harness.paths grants ${tooLittle.join(", ")} with less access than the ${entry.label} harness needs (read-write)`
      : undefined;
  if (missingPaths.length === 0 && missingHosts.length === 0) return refused === undefined ? unchanged : { ...unchanged, refused };

  const edits = planEdits(doc, manifestText, missingPaths, missingHosts);
  if (typeof edits === "string") return { ...unchanged, refused: edits };
  let text = manifestText;
  for (const edit of [...edits].sort((a, b) => b.offset - a.offset)) {
    text = text.slice(0, edit.offset) + edit.text + text.slice(edit.offset);
  }

  // The splice is checked against the grant it was meant to make; a text that does not
  // parse or still lacks a need is never written.
  const check = reconcileHarnessGrant(text);
  if (check.changed || check.refused !== undefined) {
    return { ...unchanged, refused: "its capabilities block has a shape nexus could not add to" };
  }
  const result: HarnessGrantReconcile = { text, changed: true };
  return refused === undefined ? result : { ...result, refused };
}

interface Edit {
  readonly offset: number;
  readonly text: string;
}

const sp = (n: number): string => " ".repeat(n);

function lineStartsOf(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i++) if (text[i] === "\n") starts.push(i + 1);
  return starts;
}

function lineOf(starts: number[], offset: number): number {
  let line = 0;
  while (line + 1 < starts.length && starts[line + 1] <= offset) line++;
  return line;
}

/**
 * The splices that add the missing needs, each a text insertion that leaves every other byte
 * as it is, or the reason one cannot be made. Block lists get new `- ` lines, a flow list
 * gets its items inserted before the closing bracket, and a missing key is written whole.
 * A `capabilities` written as a flow mapping is refused rather than rewritten.
 */
function planEdits(
  doc: Document.Parsed,
  text: string,
  paths: readonly { path: string; access: string }[],
  hosts: readonly string[],
): Edit[] | string {
  const starts = lineStartsOf(text);
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const columnOf = (offset: number): number => offset - starts[lineOf(starts, offset)];
  /** The offset just before the line break that ends line `line`. */
  const afterLine = (line: number): number => {
    const next = line + 1 < starts.length ? starts[line + 1] - 1 : text.length;
    return next > 0 && text[next - 1] === "\r" && line + 1 < starts.length ? next - 1 : next;
  };
  const insertLines = (line: number, lines: string[]): Edit => ({ offset: afterLine(line), text: lines.map((l) => eol + l).join("") });
  const pairOf = (map: YAMLMap, key: string) => map.items.find((p) => isScalar(p.key) && p.key.value === key);
  const keyLine = (map: YAMLMap, key: string): number => lineOf(starts, (pairOf(map, key)!.key as Node).range![0]);
  const isNull = (node: unknown): boolean => node === null || (isScalar(node) && node.value === null);

  const sections: { name: string; leaf: string; items: string[]; flow: string[]; count: number }[] = [];
  if (paths.length > 0) {
    sections.push({
      name: "harness",
      leaf: "paths",
      items: paths.flatMap((p) => [`- path: ${p.path}`, `  access: ${p.access}`]),
      flow: paths.map((p) => `{ path: ${p.path}, access: ${p.access} }`),
      count: paths.length,
    });
  }
  if (hosts.length > 0) {
    sections.push({ name: "network", leaf: "allow", items: hosts.map((h) => `- ${h}`), flow: [...hosts], count: hosts.length });
  }
  const indented = (lines: string[], n: number): string[] => lines.map((l) => sp(n) + l);
  const sectionLines = (s: (typeof sections)[number], n: number): string[] => [
    `${sp(n)}${s.name}:`,
    `${sp(n + 2)}${s.leaf}:`,
    ...indented(s.items, n + 4),
  ];

  const root = doc.contents as YAMLMap;
  const capabilities = doc.get("capabilities", true);
  if (capabilities === undefined) {
    const tail = text.length === 0 || text.endsWith("\n") ? "" : eol;
    return [
      {
        offset: text.length,
        text: tail + ["capabilities:", ...sections.flatMap((s) => sectionLines(s, 2))].map((l) => l + eol).join(""),
      },
    ];
  }
  if (isNull(capabilities)) {
    return [insertLines(keyLine(root, "capabilities"), sections.flatMap((s) => sectionLines(s, 2)))];
  }
  if (!isMap(capabilities) || capabilities.flow) return "its capabilities: is written inline";

  const capIndent = capabilities.items.length > 0 ? columnOf((capabilities.items[0].key as Node).range![0]) : 2;
  const edits: Edit[] = [];
  const absent: typeof sections = [];
  for (const s of sections) {
    const section = capabilities.get(s.name, true);
    if (section === undefined) {
      absent.push(s);
      continue;
    }
    if (isNull(section)) {
      edits.push(insertLines(keyLine(capabilities, s.name), [`${sp(capIndent + 2)}${s.leaf}:`, ...indented(s.items, capIndent + 4)]));
      continue;
    }
    if (!isMap(section) || section.flow) return `its capabilities.${s.name} is written inline`;
    const secIndent = section.items.length > 0 ? columnOf((section.items[0].key as Node).range![0]) : capIndent + 2;
    const leaf = section.get(s.leaf, true);
    if (leaf === undefined) {
      edits.push(insertLines(keyLine(capabilities, s.name), [`${sp(secIndent)}${s.leaf}:`, ...indented(s.items, secIndent + 2)]));
      continue;
    }
    if (isNull(leaf)) {
      edits.push(insertLines(keyLine(section, s.leaf), indented(s.items, secIndent + 2)));
      continue;
    }
    if (!isSeq(leaf)) return `its capabilities.${s.name}.${s.leaf} is not a list`;
    if (leaf.flow) {
      const last = leaf.items[leaf.items.length - 1] as Node | undefined;
      if (last?.range) edits.push({ offset: last.range[1], text: s.flow.map((f) => `, ${f}`).join("") });
      else edits.push({ offset: (leaf.range as [number, number, number])[0] + 1, text: s.flow.join(", ") });
      continue;
    }
    const first = leaf.items[0] as Node | undefined;
    const last = leaf.items[leaf.items.length - 1] as Node;
    if (!first?.range || !last.range) return `its capabilities.${s.name}.${s.leaf} has no items nexus can place a new one after`;
    let dash = first.range[0] - 1;
    while (dash >= 0 && /\s/.test(text[dash])) dash--;
    if (text[dash] !== "-") return `its capabilities.${s.name}.${s.leaf} is not a - list`;
    let end = last.range[1] - 1;
    while (end > dash && /\s/.test(text[end])) end--;
    edits.push(insertLines(lineOf(starts, end), indented(s.items, columnOf(dash))));
  }
  if (absent.length > 0) {
    // After the block's last line, the order the generator writes them in.
    let end = (capabilities.range as [number, number, number])[1] - 1;
    while (end > 0 && /\s/.test(text[end])) end--;
    edits.push(insertLines(lineOf(starts, end), absent.flatMap((s) => sectionLines(s, capIndent))));
  }
  return edits;
}

/** The launch warning for a harness need `reconcileHarnessGrant` could not grant. */
export function harnessGrantWarning(manifestPath: string, refused: string): LaunchWarning {
  return {
    title: "Harness access not added",
    detail:
      `nexus could not grant the harness what its driver declares it needs in ${manifestPath} (${refused}). ` +
      "The launch is refused with E-CAP-021 until the manifest allows it: see capabilities.harness and capabilities.network in the manifest reference.",
  };
}

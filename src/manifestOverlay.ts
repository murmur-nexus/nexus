import { createHash } from "node:crypto";
import path from "node:path";
import { isMap, isScalar, parseDocument } from "yaml";
import type { LaunchProfile } from "./launchProfile.js";

export interface OverlayResult {
  text: string;
  changed: boolean;
  conflict?: string;
  refused?: string;
}

interface Block {
  /** Line index of the "key:" line itself. */
  keyLine: number;
  /** Indent (in spaces) of the key line. */
  indent: number;
  /** Indent of this block's children. */
  childIndent: number;
  /** One past the last line belonging to this block. */
  endLineExclusive: number;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function findBlock(lines: string[], indent: number, start: number, end: number, key: string): Block | null {
  const re = new RegExp(`^ {${indent}}${escapeRegExp(key)}:\\s*(.*)$`);
  for (let i = start; i < end; i++) {
    if (!re.test(lines[i])) continue;
    let j = i + 1;
    while (j < end) {
      const line = lines[j];
      if (line.trim() === "") {
        j++;
        continue;
      }
      const lineIndent = line.match(/^ */)?.[0].length ?? 0;
      if (lineIndent <= indent) break;
      j++;
    }
    return { keyLine: i, indent, childIndent: indent + 2, endLineExclusive: j };
  }
  return null;
}

function listItems(lines: string[], block: Block): string[] {
  const itemRe = new RegExp(`^ {${block.childIndent}}- (.*)$`);
  const items: string[] = [];
  for (let i = block.keyLine + 1; i < block.endLineExclusive; i++) {
    const m = lines[i].match(itemRe);
    if (m) items.push(m[1].trim().replace(/^["']|["']$/g, ""));
  }
  return items;
}

function replaceWithList(lines: string[], block: Block, items: string[]): string[] {
  const newLines = items.map((it) => `${" ".repeat(block.childIndent)}- ${it}`);
  return [...lines.slice(0, block.keyLine + 1), ...newLines, ...lines.slice(block.endLineExclusive)];
}

// Replaces (or creates) `<parent>.<key>: <valueLiteral>` as a single scalar line,
// dropping any existing children (list items etc.) that line previously had.
function forceScalar(lines: string[], parentBlock: Block, key: string, valueLiteral: string): { lines: string[]; changed: boolean } {
  const desired = `${" ".repeat(parentBlock.childIndent)}${key}: ${valueLiteral}`;
  const block = findBlock(lines, parentBlock.childIndent, parentBlock.keyLine + 1, parentBlock.endLineExclusive, key);
  if (block) {
    if (lines[block.keyLine] === desired && block.endLineExclusive === block.keyLine + 1) {
      return { lines, changed: false };
    }
    return {
      lines: [...lines.slice(0, block.keyLine), desired, ...lines.slice(block.endLineExclusive)],
      changed: true,
    };
  }
  return {
    lines: [...lines.slice(0, parentBlock.keyLine + 1), desired, ...lines.slice(parentBlock.keyLine + 1)],
    changed: true,
  };
}

// Removes `<parent>.<key>` and everything under it, if present.
function removeChild(lines: string[], parentBlock: Block, key: string): { lines: string[]; changed: boolean } {
  const block = findBlock(lines, parentBlock.childIndent, parentBlock.keyLine + 1, parentBlock.endLineExclusive, key);
  if (!block) return { lines, changed: false };
  return { lines: [...lines.slice(0, block.keyLine), ...lines.slice(block.endLineExclusive)], changed: true };
}

// Ensures `<parent>.<key>.allow: <valueLiteral>` exists as a scalar, creating the
// intermediate `<key>:` block if it does not already exist.
function forceNestedAllow(lines: string[], parentBlock: Block, key: string, valueLiteral: string): { lines: string[]; changed: boolean } {
  const block = findBlock(lines, parentBlock.childIndent, parentBlock.keyLine + 1, parentBlock.endLineExclusive, key);
  if (block) {
    return forceScalar(lines, block, "allow", valueLiteral);
  }
  const keyIndent = " ".repeat(parentBlock.childIndent);
  const allowIndent = " ".repeat(parentBlock.childIndent + 2);
  return {
    lines: [
      ...lines.slice(0, parentBlock.keyLine + 1),
      `${keyIndent}${key}:`,
      `${allowIndent}allow: ${valueLiteral}`,
      ...lines.slice(parentBlock.keyLine + 1),
    ],
    changed: true,
  };
}

// Scans the capabilities block for YAML shapes this scanner cannot parse
// reliably — flow-style lists (`allow: [a, b]`) and non-2-space indentation.
// Returns a human-readable reason on the first thing found, so a manifest the
// scanner cannot read never produces a false "handled" result; undefined if
// there is no capabilities block, or nothing unsupported was found in it.
export function detectUnsupportedManifestSyntax(manifestText: string): string | undefined {
  const lines = manifestText.split("\n");
  const caps = findBlock(lines, 0, 0, lines.length, "capabilities");
  if (!caps) return undefined;

  // Tracks the chain of ancestor indents actually seen so far, starting from
  // the `capabilities:` line itself. findBlock (and everything built on it)
  // assumes each nesting level steps in by exactly 2 spaces from its parent,
  // so any line whose indent isn't a valid sibling/child/dedent relative to
  // that chain — including a *consistent* non-2-space step, e.g. 4-space
  // indentation throughout — is a shape the scanner cannot read reliably.
  const indentStack = [caps.indent];
  for (let i = caps.keyLine + 1; i < caps.endLineExclusive; i++) {
    const line = lines[i];
    if (line.trim() === "") continue;

    const flowMatch = line.match(/^\s*[\w-]+:\s*\[(.*)\]\s*$/);
    if (flowMatch && flowMatch[1].trim() !== "") {
      return `manifest's capabilities block uses flow-style YAML (${line.trim()}), which nexus's manifest scanner cannot parse — refusing to apply the launch overlay`;
    }

    const indent = line.match(/^ */)?.[0].length ?? 0;
    while (indentStack.length > 1 && indent < indentStack[indentStack.length - 1]) {
      indentStack.pop();
    }
    const top = indentStack[indentStack.length - 1];
    if (indent === top) {
      continue;
    } else if (indent === top + 2) {
      indentStack.push(indent);
    } else {
      return `manifest's capabilities block uses non-2-space indentation (line: "${line}"), which nexus's manifest scanner cannot parse reliably — refusing to apply the launch overlay`;
    }
  }

  return undefined;
}

function isCoveredByProfile(declaredPath: string, filesystemAllow: readonly string[]): boolean {
  if (!declaredPath.startsWith("/")) return true; // relative — resolves under workdir, always in scope
  return filesystemAllow.some((allowed) => declaredPath === allowed || declaredPath.startsWith(allowed.endsWith("/") ? allowed : allowed + "/"));
}

// Applies nexus's computed launch profile on top of a manifest's text:
//  - narrows `capabilities.filesystem.allow` to profile.filesystemAllow whenever
//    the manifest declares a path outside it (never widens the launch);
//  - when profile.sealed, forces containment: sealed, empties
//    capabilities.network.allow, and removes capabilities.shell and
//    capabilities.filesystem.workdir_exec. murmur refuses a shell block whose
//    allow list is empty (E-MAN-003), so no shell means no shell block at all,
//    its interpreter grants included; and an executable workdir caps the
//    achieved class at advisory, below the sealed floor.
// Returns the input text unchanged (changed: false) when nothing needed to move.
export function applyLaunchProfileOverlay(manifestText: string, profile: LaunchProfile): OverlayResult {
  const refused = detectUnsupportedManifestSyntax(manifestText);
  if (refused) {
    return { text: manifestText, changed: false, refused };
  }

  let lines = manifestText.split("\n");
  let changed = false;
  let conflict: string | undefined;

  const getCaps = () => findBlock(lines, 0, 0, lines.length, "capabilities");

  let caps = getCaps();
  if (caps) {
    const fs_ = findBlock(lines, caps.childIndent, caps.keyLine + 1, caps.endLineExclusive, "filesystem");
    if (fs_) {
      const allow = findBlock(lines, fs_.childIndent, fs_.keyLine + 1, fs_.endLineExclusive, "allow");
      if (allow) {
        const items = listItems(lines, allow);
        const outside = items.filter((it) => !isCoveredByProfile(it, profile.filesystemAllow));
        if (outside.length > 0) {
          lines = replaceWithList(lines, allow, profile.filesystemAllow);
          changed = true;
          conflict = `manifest declared filesystem access to ${outside.join(", ")}, outside nexus's computed scope (${profile.filesystemAllow.join(", ")}) — narrowed to nexus's scope`;
        }
      }
    }
  }

  if (profile.sealed) {
    caps = getCaps();
    if (caps) {
      const containment = forceScalar(lines, caps, "containment", "sealed");
      lines = containment.lines;
      changed = changed || containment.changed;

      caps = getCaps()!;
      const network = forceNestedAllow(lines, caps, "network", "[]");
      lines = network.lines;
      changed = changed || network.changed;

      caps = getCaps()!;
      const shell = removeChild(lines, caps, "shell");
      lines = shell.lines;
      changed = changed || shell.changed;

      caps = getCaps()!;
      const fsBlock = findBlock(lines, caps.childIndent, caps.keyLine + 1, caps.endLineExclusive, "filesystem");
      if (fsBlock) {
        const exec = removeChild(lines, fsBlock, "workdir_exec");
        lines = exec.lines;
        changed = changed || exec.changed;
        caps = getCaps()!;
        const emptied = findBlock(lines, caps.childIndent, caps.keyLine + 1, caps.endLineExclusive, "filesystem");
        // A `filesystem:` left with no children would parse as null; drop the key too.
        const childless = lines.slice(emptied!.keyLine + 1, emptied!.endLineExclusive).every((l) => l.trim() === "");
        if (childless && /:\s*$/.test(lines[emptied!.keyLine])) {
          lines = [...lines.slice(0, emptied!.keyLine), ...lines.slice(emptied!.keyLine + 1)];
        }
      }
    } else {
      lines = [...lines, "capabilities:", "  containment: sealed", "  network:", "    allow: []"];
      changed = true;
    }
  }

  return { text: changed ? lines.join("\n") : manifestText, changed, conflict };
}

// The path a changed overlay should be written to: a new sibling file next to
// the manifest that was read, so relative references (e.g.
// inference.system_prompt_file) keep resolving. The original manifest is never
// modified.
export function overlayManifestPath(manifestPath: string): string {
  return path.join(path.dirname(manifestPath), "murmur.nexus-launch.yaml");
}

/** The two `lifecycle` keys a launch can override, with the values mur accepts for each. */
interface LifecycleOverride {
  taskAcceptance: "none" | "single" | "queue";
  afterTask: "exit" | "sleep";
}

/**
 * The lifecycle of a relaunch that exists only for a conversation: every message is
 * accepted, and the capsule waits for the next one instead of exiting after its first
 * task. Under `after_task: sleep` stopping it is the host's job, so a window launching
 * with this stops its capsule on every way out.
 */
export const CONVERSATION_LIFECYCLE: LifecycleOverride = { taskAcceptance: "queue", afterTask: "sleep" };

// Sets `lifecycle.task_acceptance` and `lifecycle.after_task` on a manifest's text, which
// gives the capsule the lifecycle `mur run --lifecycle-task-acceptance/--lifecycle-after-task`
// would: the SDK's launch() has no way to pass those flags. Parsed rather than line-scanned,
// so a flow-style `lifecycle: { … }` is handled; every other key and comment is kept, though
// untouched nodes may be reformatted. Refused (input text unchanged) when the YAML does not
// parse or `lifecycle` is not a mapping.
export function applyLifecycleOverride(manifestText: string, override: LifecycleOverride): OverlayResult {
  const doc = parseDocument(manifestText);
  if (doc.errors.length > 0) {
    return { text: manifestText, changed: false, refused: `manifest is not valid YAML (${doc.errors[0].message.split("\n")[0]})` };
  }
  const lifecycle = doc.get("lifecycle", true);
  // `lifecycle:` with no value is an empty block, not a non-mapping.
  const empty = lifecycle === null || (isScalar(lifecycle) && lifecycle.value === null);
  if (lifecycle !== undefined && !empty && !isMap(lifecycle)) {
    return { text: manifestText, changed: false, refused: "manifest's lifecycle is not a mapping, so its keys cannot be set" };
  }
  if (
    doc.getIn(["lifecycle", "task_acceptance"]) === override.taskAcceptance &&
    doc.getIn(["lifecycle", "after_task"]) === override.afterTask
  ) {
    return { text: manifestText, changed: false };
  }
  // setIn cannot descend into a null value.
  if (empty) doc.delete("lifecycle");
  doc.setIn(["lifecycle", "task_acceptance"], override.taskAcceptance);
  doc.setIn(["lifecycle", "after_task"], override.afterTask);
  return { text: doc.toString({ lineWidth: 0 }), changed: true };
}

// Where a conversation-only launch writes the manifest it runs: beside the manifest that
// was read, as overlayManifestPath is, under its own name so it never replaces the
// launch overlay another window may be running.
export function chatManifestPath(manifestPath: string): string {
  return path.join(path.dirname(manifestPath), "murmur.nexus-chat.yaml");
}

/**
 * The `inference:` settings a Transit preset's executor sets on the run's manifest: each
 * replaces the manifest's value when non-null.
 */
export interface InferenceOverride {
  model: string | null;
  effort: string | null;
  thinking: string | null;
}

const INFERENCE_SETTINGS = ["model", "effort", "thinking"] as const;

// Sets `inference.model`, `inference.effort` and `inference.thinking` on a manifest's text:
// the settings a Transit preset's `executor.model`, `effort` and `thinking` run the capsule
// with, which reach mur only through the manifest it is given (`mur run` has no flag for
// them). Each non-null value replaces the manifest's. A non-null `model` also removes the
// manifest's `effort` and `thinking` unless the override sets them too, since those words
// were chosen for the manifest's model; an override without `model` keeps the manifest's.
// Parsed as applyLifecycleOverride is, so every other key and comment is kept and a
// flow-style `inference: { … }` stays flow-style; `inference.compaction` and
// `inference.alternates` are left as written. `changed` is false, with the input text, when
// the three settings would end as they are. Refused (input text unchanged) when the YAML
// does not parse, or the top level or `inference` is not a mapping.
export function applyInferenceOverride(manifestText: string, override: InferenceOverride): OverlayResult {
  const doc = parseDocument(manifestText);
  if (doc.errors.length > 0) {
    return { text: manifestText, changed: false, refused: `manifest is not valid YAML (${doc.errors[0].message.split("\n")[0]})` };
  }
  if (!isMap(doc.contents)) {
    return { text: manifestText, changed: false, refused: "manifest's top level is not a mapping, so it has no inference.model to set" };
  }
  const inference = doc.get("inference", true);
  if (inference === undefined || inference === null || (isScalar(inference) && inference.value === null)) {
    return { text: manifestText, changed: false, refused: "manifest has no inference: block, so it runs no model" };
  }
  if (!isMap(inference)) {
    return { text: manifestText, changed: false, refused: "manifest's inference is not a mapping, so its model cannot be set" };
  }
  let changed = false;
  for (const key of INFERENCE_SETTINGS) {
    // An absent key and a null one both leave the setting to mur's default.
    const before = doc.getIn(["inference", key]) ?? undefined;
    const value = override[key];
    if (value !== null) {
      if (before === value) continue;
      doc.setIn(["inference", key], value);
      changed = true;
    } else if (key !== "model" && override.model !== null && doc.hasIn(["inference", key])) {
      doc.deleteIn(["inference", key]);
      if (before !== undefined) changed = true;
    }
  }
  return changed ? { text: doc.toString({ lineWidth: 0 }), changed: true } : { text: manifestText, changed: false };
}

// Sets `capabilities.resources.cgroup_memory_bytes` on a manifest's text: the memory limit a
// Transit board learned for a capsule run (src/transit/resources/learned.ts), which reaches
// mur only through the manifest it is given, as the inference settings do. Parsed as
// applyInferenceOverride is, so every other key and comment is kept. `changed` is false, with
// the input text, when the manifest already declares `bytes`. Refused (input text unchanged)
// when the YAML does not parse, or the top level, `capabilities` or `capabilities.resources`
// is not a mapping.
export function applyMemoryLimitOverride(manifestText: string, bytes: number): OverlayResult {
  const doc = parseDocument(manifestText);
  if (doc.errors.length > 0) {
    return { text: manifestText, changed: false, refused: `manifest is not valid YAML (${doc.errors[0].message.split("\n")[0]})` };
  }
  if (!isMap(doc.contents)) {
    return { text: manifestText, changed: false, refused: "manifest's top level is not a mapping, so it has no memory limit to set" };
  }
  const isEmpty = (node: unknown) => node === undefined || node === null || (isScalar(node) && node.value === null);
  const capabilities = doc.get("capabilities", true);
  if (!isEmpty(capabilities) && !isMap(capabilities)) {
    return { text: manifestText, changed: false, refused: "manifest's capabilities is not a mapping, so its memory limit cannot be set" };
  }
  const resources = isMap(capabilities) ? capabilities.get("resources", true) : undefined;
  if (!isEmpty(resources) && !isMap(resources)) {
    return { text: manifestText, changed: false, refused: "manifest's capabilities.resources is not a mapping, so its memory limit cannot be set" };
  }
  if (doc.getIn(["capabilities", "resources", "cgroup_memory_bytes"]) === bytes) return { text: manifestText, changed: false };
  // setIn cannot descend into a null value.
  if (isEmpty(capabilities) && capabilities !== undefined) doc.delete("capabilities");
  else if (isEmpty(resources) && resources !== undefined) doc.deleteIn(["capabilities", "resources"]);
  doc.setIn(["capabilities", "resources", "cgroup_memory_bytes"], bytes);
  return { text: doc.toString({ lineWidth: 0 }), changed: true };
}

// Where a manifest with a preset's inference settings, or a learned memory limit, is written: beside the manifest that
// was read, as overlayManifestPath is, so relative paths, murmur.lock and the project store
// resolve as they do for the original. Named by the copy's own content (`<stem>.nexus-model-
// <12 hex of its sha256>.yaml`), so a changed manifest or override gets a new file and two
// runs of the same one share it; `stem` is the basename with one `.yaml` or `.yml` taken off.
export function modelManifestPath(manifestPath: string, copyText: string): string {
  const stem = path.basename(manifestPath).replace(/\.ya?ml$/, "");
  const hash = createHash("sha256").update(copyText).digest("hex").slice(0, 12);
  return path.join(path.dirname(manifestPath), `${stem}.nexus-model-${hash}.yaml`);
}

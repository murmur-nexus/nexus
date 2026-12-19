import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { parse as parseYaml } from "yaml";

import { BROWSER_TOOL_ARTIFACT, toolNameOf } from "./artifactNames.js";
import { resolveLockedVersion } from "./artifactPin.js";
import type { LockedVersionResolution } from "./artifactPin.js";
import { registryUnreachable, resolveInstallCwd } from "./artifactSetup.js";
import { nexusBinDir } from "./browserDetect.js";
import type { BrowserFound, BrowserGrantName } from "./browserDetect.js";
import { detectGitHubRateLimit } from "./githubRateLimit.js";
import type { LaunchWarning } from "./launchWarnings.js";
import {
  BROWSER_RESOURCE_KEYS,
  buildBrowserInstructionsSection,
  buildBrowserInterpreterRuntimeEntry,
  buildBrowserResourcesBlock,
  buildBrowserShellAllowLine,
  buildBrowserToolManifestEntry,
  gitignoreCoversToolBrowser,
  withBrowserGitignoreEntry,
} from "./manifestTemplate.js";
import type { BrowserToolValues } from "./manifestTemplate.js";
import { explainMurFailure, parseMurDiagnostics } from "./murDiagnostics.js";
import { readLockedVersions } from "./murmurLock.js";
import type { InstallArtifactFn } from "./scaffold.js";

// Adds murmur/tool-browser to a manifest that exists already — the `/config` path — with
// targeted line splices only, as manifestGithubTool.ts does, so every hand edit elsewhere
// survives. Each fragment comes from the same builder the wizard's fresh build uses, so
// splicing a freshly built manifest gives exactly what building it with the browser gives.

const ARTIFACT_PATTERN = BROWSER_TOOL_ARTIFACT.replace(/[/.]/g, "\\$&");
const ENTRY_NAME_RE = /^ {2}- name:\s*(["']?)([^\s"'#]+)\1\s*(#.*)?$/;
const BROWSER_TOOL_NAME = toolNameOf(BROWSER_TOOL_ARTIFACT);
const LOCK_ENTRY_RE = new RegExp(`^- name: ${ARTIFACT_PATTERN}\\s*$`);
const SECTION_HEADING = "## A browser";
const MODEL_HEADING = "## Model";

/**
 * The name of the tool-browser `manifestText` declares, of any scope (`murmur/tool-browser`,
 * `local/tool-browser`, …), or undefined: the first entry line `  - name: <x>` inside the
 * top-level `artifacts:` block whose bare tool name is `tool-browser`.
 */
export function browserToolEntryName(manifestText: string): string | undefined {
  let inArtifacts = false;
  for (const line of manifestText.split("\n")) {
    if (/^\S/.test(line) && !line.startsWith("#")) {
      inArtifacts = /^artifacts:\s*(#.*)?$/.test(line);
      continue;
    }
    if (!inArtifacts) continue;
    const name = ENTRY_NAME_RE.exec(line)?.[2];
    if (name !== undefined && toolNameOf(name) === BROWSER_TOOL_NAME) return name;
  }
  return undefined;
}

/**
 * Whether `manifestText` declares a tool-browser of any scope. murmur refuses two artifacts
 * sharing one tool name, so any of them means nexus must not add its own.
 */
export function manifestHasBrowserTool(manifestText: string): boolean {
  return browserToolEntryName(manifestText) !== undefined;
}

interface AddBrowserToolResult {
  readonly text: string;
  readonly changed: boolean;
  /** Why nothing was added; `text` is then the input, unchanged. */
  readonly refused?: string;
}

// ── line helpers ──────────────────────────────────────────────────────────────

function indentOf(line: string): number {
  return line.length - line.trimStart().length;
}

/** A line that carries YAML content: not blank, not a comment. */
function isContent(line: string): boolean {
  const t = line.trim();
  return t !== "" && !t.startsWith("#");
}

interface Block {
  /** The key's own line. */
  readonly key: number;
  /** One past the block's last content line. */
  readonly end: number;
  /** The indent of the block's first child line, or undefined when it has none. */
  readonly childIndent: number | undefined;
}

/**
 * The block under the mapping key on line `key` (indent `keyIndent`): every following
 * line until a content line at or left of `keyIndent`. A list item at the key's own
 * indent belongs to it too when `listAtKeyIndent` (YAML lets `allow:` be followed by
 * `- x` at its own column).
 */
function blockAt(lines: readonly string[], key: number, listAtKeyIndent = false): Block {
  const keyIndent = indentOf(lines[key]);
  let lastContent = key;
  let childIndent: number | undefined;
  for (let i = key + 1; i < lines.length; i++) {
    const line = lines[i];
    if (!isContent(line)) continue;
    const ind = indentOf(line);
    const inside = ind > keyIndent || (listAtKeyIndent && ind === keyIndent && line.trimStart().startsWith("- "));
    if (!inside) break;
    childIndent ??= ind;
    lastContent = i;
  }
  return { key, end: lastContent + 1, childIndent };
}

/** The line of mapping key `name` directly inside `parent` (at its child indent), if any. */
function childKey(lines: readonly string[], parent: Block, name: string): number | undefined {
  if (parent.childIndent === undefined) return undefined;
  const re = new RegExp(`^ {${parent.childIndent}}${name}:(\\s.*)?$`);
  for (let i = parent.key + 1; i < parent.end; i++) {
    if (re.test(lines[i])) return i;
  }
  return undefined;
}

/** The value written on a key's own line, without a trailing comment, or "" when there is none. */
function inlineValue(line: string): string {
  const after = line.slice(line.indexOf(":") + 1);
  return after.replace(/\s+#.*$/, "").trim();
}

function blockLines(builderOutput: string): string[] {
  const text = builderOutput.endsWith("\n") ? builderOutput.slice(0, -1) : builderOutput;
  return text.split("\n");
}

function unquote(value: string): string {
  if (value.length >= 2 && (value[0] === '"' || value[0] === "'") && value.at(-1) === value[0]) return value.slice(1, -1);
  return value;
}

// ── manifest ──────────────────────────────────────────────────────────────────

/**
 * Splices the browser tool into existing manifest text:
 *  - the artifact entry, just before the blank lines above the top-level `capabilities:`;
 *  - `grant` at the end of `capabilities.shell.allow`, unless listed;
 *  - with `runtimeDirs`, an `interpreter_runtime` entry for `grant` unless one names it,
 *    creating `interpreter_runtime:` under `shell:` when it is missing;
 *  - `resources:` at the end of `capabilities:` when missing; otherwise each missing value
 *    is added and each lower integer raised. A value is never lowered.
 *
 * Already declared: `changed: false`, text unchanged. No top-level `capabilities:` or no
 * `capabilities.shell.allow` list: `refused`, text unchanged. The result is parsed back,
 * and a parse that lacks the entry, the grant or the resources refuses too.
 */
export function addBrowserTool(manifestText: string, values: BrowserToolValues): AddBrowserToolResult {
  const unchanged = (refused?: string): AddBrowserToolResult => ({
    text: manifestText,
    changed: false,
    ...(refused !== undefined ? { refused } : {}),
  });
  if (manifestHasBrowserTool(manifestText)) return unchanged();

  let lines = manifestText.split("\n");
  const capIdx = lines.findIndex((line) => /^capabilities:\s*(#.*)?$/.test(line));
  if (capIdx === -1) return unchanged("the manifest has no top-level capabilities: block");

  // Each step below re-finds what it needs, since an earlier splice moved the lines.
  const find = () => {
    const capKey = lines.findIndex((line) => /^capabilities:\s*(#.*)?$/.test(line));
    const cap = blockAt(lines, capKey);
    const shellKey = childKey(lines, cap, "shell");
    const shell = shellKey === undefined ? undefined : blockAt(lines, shellKey);
    const allowKey = shell === undefined ? undefined : childKey(lines, shell, "allow");
    return { cap, shell, allowKey };
  };

  // shell.allow
  {
    const { shell, allowKey } = find();
    if (shell === undefined || allowKey === undefined) {
      return unchanged("the manifest has no capabilities.shell.allow list");
    }
    if (inlineValue(lines[allowKey]) !== "") {
      return unchanged("capabilities.shell.allow is not written one item per line");
    }
    const allow = blockAt(lines, allowKey, true);
    if (allow.childIndent === undefined) return unchanged("capabilities.shell.allow lists nothing");
    const items = lines.slice(allowKey + 1, allow.end).filter(isContent);
    if (!items.every((line) => line.trimStart().startsWith("- "))) {
      return unchanged("capabilities.shell.allow is not a list");
    }
    const listed = items.some((line) => unquote(line.trim().slice(2).replace(/\s+#.*$/, "").trim()) === values.grant);
    if (!listed) {
      lines = [
        ...lines.slice(0, allow.end),
        ...blockLines(buildBrowserShellAllowLine(values.grant, allow.childIndent)),
        ...lines.slice(allow.end),
      ];
    }
  }

  // shell.interpreter_runtime
  if (values.runtimeDirs.length > 0) {
    const { shell } = find();
    if (shell === undefined || shell.childIndent === undefined) return unchanged("the manifest has no capabilities.shell block");
    const runtimeKey = childKey(lines, shell, "interpreter_runtime");
    if (runtimeKey === undefined) {
      const keyLine = `${" ".repeat(shell.childIndent)}interpreter_runtime:`;
      const entry = blockLines(buildBrowserInterpreterRuntimeEntry(values.grant, values.runtimeDirs, shell.childIndent + 2));
      lines = [...lines.slice(0, shell.end), keyLine, ...entry, ...lines.slice(shell.end)];
    } else {
      if (inlineValue(lines[runtimeKey]) !== "") {
        return unchanged("capabilities.shell.interpreter_runtime is not written one item per line");
      }
      const runtime = blockAt(lines, runtimeKey, true);
      const binaryRe = new RegExp(`^\\s*(- )?binary:\\s*["']?${values.grant.replace(/[.-]/g, "\\$&")}["']?\\s*(#.*)?$`);
      const named = lines.slice(runtimeKey + 1, runtime.end).some((line) => binaryRe.test(line));
      if (!named) {
        const indent = runtime.childIndent ?? shell.childIndent + 2;
        const entry = blockLines(buildBrowserInterpreterRuntimeEntry(values.grant, values.runtimeDirs, indent));
        lines = [...lines.slice(0, runtime.end), ...entry, ...lines.slice(runtime.end)];
      }
    }
  }

  // resources
  {
    const { cap } = find();
    const childIndent = cap.childIndent ?? 2;
    const resourcesKey = childKey(lines, cap, "resources");
    if (resourcesKey === undefined) {
      lines = [...lines.slice(0, cap.end), ...blockLines(buildBrowserResourcesBlock(childIndent)), ...lines.slice(cap.end)];
    } else {
      if (inlineValue(lines[resourcesKey]) !== "") {
        return unchanged("capabilities.resources is not written one key per line");
      }
      let resources = blockAt(lines, resourcesKey);
      const valueIndent = resources.childIndent ?? childIndent * 2;
      for (const [key, needed] of BROWSER_RESOURCE_KEYS) {
        const at = childKey(lines, resources, key);
        if (at === undefined) {
          lines = [...lines.slice(0, resources.end), `${" ".repeat(valueIndent)}${key}: ${needed}`, ...lines.slice(resources.end)];
          resources = blockAt(lines, resourcesKey);
          continue;
        }
        const raw = inlineValue(lines[at]);
        if (/^\d+$/.test(raw) && Number(raw) < needed) {
          lines = [...lines];
          lines[at] = `${" ".repeat(valueIndent)}${key}: ${needed}`;
        }
      }
    }
  }

  // The artifact entry, last: it sits above capabilities: and would shift every index.
  {
    const capKey = lines.findIndex((line) => /^capabilities:\s*(#.*)?$/.test(line));
    let insertAt = capKey;
    while (insertAt > 0 && lines[insertAt - 1].trim() === "") insertAt--;
    lines = [...lines.slice(0, insertAt), ...blockLines(buildBrowserToolManifestEntry(values)), ...lines.slice(insertAt)];
  }

  const text = lines.join("\n");
  const missing = verifyBrowserManifest(text, values);
  if (missing !== undefined) return unchanged(`the edited manifest would not read back right: ${missing}`);
  return { text, changed: true };
}

/** What the parsed manifest lacks of the browser tool, or undefined when it has all of it. */
function verifyBrowserManifest(text: string, values: BrowserToolValues): string | undefined {
  let doc: unknown;
  try {
    doc = parseYaml(text);
  } catch (err) {
    return `it does not parse (${err instanceof Error ? err.message.split("\n")[0] : String(err)})`;
  }
  const obj = (v: unknown): Record<string, unknown> | undefined =>
    v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
  const root = obj(doc);
  const artifacts = Array.isArray(root?.artifacts) ? (root.artifacts as unknown[]) : [];
  const entry = artifacts.map(obj).find((a) => a?.name === BROWSER_TOOL_ARTIFACT);
  if (entry === undefined || String(entry.version) !== values.version) return `no ${BROWSER_TOOL_ARTIFACT} entry`;
  const caps = obj(root?.capabilities);
  const shell = obj(caps?.shell);
  const allow = Array.isArray(shell?.allow) ? (shell.allow as unknown[]) : [];
  if (!allow.includes(values.grant)) return `capabilities.shell.allow does not grant ${values.grant}`;
  if (values.runtimeDirs.length > 0) {
    const runtime = Array.isArray(shell?.interpreter_runtime) ? (shell.interpreter_runtime as unknown[]) : [];
    if (!runtime.map(obj).some((r) => r?.binary === values.grant)) {
      return `capabilities.shell.interpreter_runtime has no entry for ${values.grant}`;
    }
  }
  const resources = obj(caps?.resources);
  for (const [key, needed] of BROWSER_RESOURCE_KEYS) {
    const v = resources?.[key];
    if (typeof v !== "number" || v < needed) return `capabilities.resources.${key} is not at least ${needed}`;
  }
  return undefined;
}

/**
 * Adds the `## A browser` section just before `## Model`, unless the heading is there
 * already or there is no `## Model`. The section takes its own blank line after it, so
 * the line before `## Model` is the blank line it had.
 */
export function addBrowserInstructions(text: string, grant: BrowserGrantName): { text: string; changed: boolean } {
  const lines = text.split("\n");
  if (lines.includes(SECTION_HEADING)) return { text, changed: false };
  const modelIdx = lines.indexOf(MODEL_HEADING);
  if (modelIdx === -1) return { text, changed: false };
  const section = blockLines(buildBrowserInstructionsSection(grant));
  return { text: [...lines.slice(0, modelIdx), ...section, "", ...lines.slice(modelIdx)].join("\n"), changed: true };
}

/** Removes the `murmur/tool-browser` entry from murmur.lock text, leaving everything else untouched. */
export function removeBrowserToolFromLock(lockText: string): { text: string; changed: boolean } {
  const lines = lockText.split("\n");
  const start = lines.findIndex((line) => LOCK_ENTRY_RE.test(line));
  if (start === -1) return { text: lockText, changed: false };
  let end = start + 1;
  while (end < lines.length && /^ /.test(lines[end])) end++;
  return { text: [...lines.slice(0, start), ...lines.slice(end)].join("\n"), changed: true };
}

// ── the link ──────────────────────────────────────────────────────────────────

type BrowserLink = NonNullable<BrowserFound["link"]>;

type PlaceBrowserLinkResult = { readonly ok: true; readonly created: boolean } | { readonly ok: false; readonly reason: string };

function linkPath(link: BrowserLink, home: string): string {
  return path.join(nexusBinDir(home), link.name);
}

/**
 * Places `<home>/.nexus/bin/<name>` → `target`, creating the folder (0700) when missing.
 * A link already there to `target` is kept; a link elsewhere is replaced, since the folder
 * is nexus's; anything that is not a link is refused and left as it is.
 */
export function placeBrowserLink(link: BrowserLink, home: string = os.homedir()): PlaceBrowserLinkResult {
  const at = linkPath(link, home);
  try {
    fs.mkdirSync(nexusBinDir(home), { recursive: true, mode: 0o700 });
  } catch (err) {
    return { ok: false, reason: `${nexusBinDir(home)} could not be created (${(err as Error).message})` };
  }
  let st: fs.Stats | undefined;
  try {
    st = fs.lstatSync(at);
  } catch {
    st = undefined;
  }
  try {
    if (st === undefined) {
      fs.symlinkSync(link.target, at);
      return { ok: true, created: true };
    }
    if (!st.isSymbolicLink()) {
      return { ok: false, reason: `${at} exists and is not a link nexus placed; move it away to give the capsule a browser` };
    }
    if (fs.readlinkSync(at) === link.target) return { ok: true, created: false };
    fs.rmSync(at);
    fs.symlinkSync(link.target, at);
    return { ok: true, created: true };
  } catch (err) {
    return { ok: false, reason: `${at} could not be linked to ${link.target} (${(err as Error).message})` };
  }
}

/** Removes `<home>/.nexus/bin/<name>` only if it is a link to `link.target`. */
export function removeBrowserLink(link: BrowserLink, home: string = os.homedir()): void {
  const at = linkPath(link, home);
  try {
    if (fs.lstatSync(at).isSymbolicLink() && fs.readlinkSync(at) === link.target) fs.rmSync(at);
  } catch {
    // Nothing there, or nothing nexus placed.
  }
}

// ── install and warning ───────────────────────────────────────────────────────

type BrowserToolResolution = LockedVersionResolution;

/**
 * Installs `murmur/tool-browser` into the project at `dir` with `mur install` and no
 * version, then reads back the version mur pinned in murmur.lock. Never throws.
 */
export async function resolveBrowserToolVersion(dir: string, installArtifact: InstallArtifactFn): Promise<BrowserToolResolution> {
  return resolveLockedVersion(BROWSER_TOOL_ARTIFACT, dir, installArtifact);
}

const NO_BROWSER_SENTENCE = "This session has no browser; /config offers it again.";

/** The warning for a capsule that comes up without the browser tool because adding it failed. */
export function browserToolNotAddedWarning(failure: {
  readonly output: string;
  readonly spawnError?: string;
  readonly reason?: string;
}): LaunchWarning {
  const title = "Browser tool not added";
  if (failure.reason !== undefined) {
    return { title, detail: `${failure.reason}. ${NO_BROWSER_SENTENCE}` };
  }
  if (failure.spawnError !== undefined) {
    return { title, detail: `\`mur\` could not be started (${failure.spawnError}). ${NO_BROWSER_SENTENCE}` };
  }
  if (detectGitHubRateLimit(failure.output)) {
    return { title, detail: `\`mur install ${BROWSER_TOOL_ARTIFACT}\` hit GitHub's rate limit. ${NO_BROWSER_SENTENCE}` };
  }
  if (registryUnreachable(failure.output)) {
    return {
      title,
      detail: `The artifact registry could not be reached, so ${BROWSER_TOOL_ARTIFACT} was not installed. ${NO_BROWSER_SENTENCE}`,
    };
  }
  const lastLine = failure.output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "")
    .at(-1);
  // mur's own refusal, such as E-REG-012 for a tool not built as WASM, says more than the
  // `hint:` line printed after it.
  const refusal = parseMurDiagnostics(failure.output).at(-1);
  const why =
    explainMurFailure(failure.output) ??
    (refusal !== undefined ? `error[${refusal.code}]: ${refusal.message}` : undefined) ??
    lastLine ??
    "mur printed nothing";
  const sentence = /[.!?]$/.test(why) ? why : `${why}.`;
  return { title, detail: `\`mur install ${BROWSER_TOOL_ARTIFACT}\` failed: ${sentence} ${NO_BROWSER_SENTENCE}` };
}

// ── /config ───────────────────────────────────────────────────────────────────

type AddBrowserResult =
  | { readonly kind: "added"; readonly version: string }
  | { readonly kind: "already" }
  | { readonly kind: "refused"; readonly reason: string }
  | { readonly kind: "failed"; readonly warning: LaunchWarning };

interface AddBrowserDeps {
  readonly installArtifact: InstallArtifactFn;
  readonly home?: string;
  readonly cwd?: string;
}

// Stands in for the version in the dry run: the splice's shape does not depend on it.
const PLACEHOLDER_VERSION = "0.0.0";

/**
 * Adds the browser tool to the project whose manifest is `manifestPath`: places the link,
 * installs the tool, splices murmur.yaml and the instructions.md beside it, and adds
 * `/.tool-browser/` to the .gitignore beside it (creating one with a `# Nexus` section
 * when there is none). Already declared at any scope: `already`, nothing touched. Refuses
 * before installing anything when the manifest cannot take the splice, and on every
 * failure removes what it placed. Touches nothing else.
 */
export async function addBrowserToProject(
  manifestPath: string,
  found: BrowserFound,
  deps: AddBrowserDeps,
): Promise<AddBrowserResult> {
  const home = deps.home ?? os.homedir();
  const cwd = deps.cwd ?? process.cwd();
  const absManifest = path.resolve(cwd, manifestPath);
  let manifestText: string;
  try {
    manifestText = fs.readFileSync(absManifest, "utf8");
  } catch (err) {
    return { kind: "refused", reason: `${manifestPath} could not be read (${(err as Error).message})` };
  }
  if (manifestHasBrowserTool(manifestText)) return { kind: "already" };

  const values = (version: string): BrowserToolValues => ({ version, grant: found.grant, runtimeDirs: found.runtimeDirs });
  const dry = addBrowserTool(manifestText, values(PLACEHOLDER_VERSION));
  if (dry.refused !== undefined) return { kind: "refused", reason: dry.refused };

  let createdLink = false;
  if (found.link !== undefined) {
    const placed = placeBrowserLink(found.link, home);
    if (!placed.ok) return { kind: "failed", warning: browserToolNotAddedWarning({ output: "", reason: placed.reason }) };
    createdLink = placed.created;
  }
  const undoLink = (): void => {
    if (createdLink && found.link !== undefined) removeBrowserLink(found.link, home);
  };

  const dir = resolveInstallCwd(manifestPath, cwd);
  const lockPath = path.join(dir, "murmur.lock");
  const lockBefore = readOptional(lockPath);
  const resolution = await resolveBrowserToolVersion(dir, deps.installArtifact);
  if (!resolution.ok) {
    undoLink();
    return { kind: "failed", warning: browserToolNotAddedWarning(resolution) };
  }

  // Takes the tool back out of murmur.lock unless it was pinned there before this call.
  const undoLock = (): void => {
    if (lockBefore !== undefined && readLockedVersions(lockBefore).has(BROWSER_TOOL_ARTIFACT)) return;
    const lockNow = readOptional(lockPath);
    if (lockNow === undefined) return;
    if (lockBefore === undefined) fs.rmSync(lockPath, { force: true });
    else fs.writeFileSync(lockPath, removeBrowserToolFromLock(lockNow).text);
  };

  const spliced = addBrowserTool(manifestText, values(resolution.version));
  if (spliced.refused !== undefined || !spliced.changed) {
    undoLock();
    undoLink();
    return { kind: "refused", reason: spliced.refused ?? `${manifestPath} could not take the browser tool` };
  }

  const projectDir = path.dirname(absManifest);
  const instructionsPath = path.join(projectDir, "instructions.md");
  const gitignorePath = path.join(projectDir, ".gitignore");
  const instructionsBefore = readOptional(instructionsPath);
  const gitignoreBefore = readOptional(gitignorePath);
  const writes: { path: string; before: string | undefined; after: string }[] = [
    { path: absManifest, before: manifestText, after: spliced.text },
  ];
  if (instructionsBefore !== undefined) {
    const added = addBrowserInstructions(instructionsBefore, found.grant);
    if (added.changed) writes.push({ path: instructionsPath, before: instructionsBefore, after: added.text });
  }
  // A .gitignore that is there but cannot be read (a folder, no permission) is left alone.
  const gitignoreAbsent = gitignoreBefore === undefined && !fs.existsSync(gitignorePath);
  if (gitignoreAbsent || (gitignoreBefore !== undefined && !gitignoreCoversToolBrowser(gitignoreBefore))) {
    writes.push({ path: gitignorePath, before: gitignoreBefore, after: withBrowserGitignoreEntry(gitignoreBefore ?? "") });
  }
  const written: (typeof writes)[number][] = [];
  try {
    for (const w of writes) {
      written.push(w);
      fs.writeFileSync(w.path, w.after);
    }
  } catch (err) {
    // Every file goes back to what it held, and a file this call created goes away.
    for (const w of written.reverse()) {
      try {
        if (w.before === undefined) fs.rmSync(w.path, { force: true });
        else fs.writeFileSync(w.path, w.before);
      } catch {
        // Best effort: the error below is what the person needs to see.
      }
    }
    undoLock();
    undoLink();
    return {
      kind: "failed",
      warning: browserToolNotAddedWarning({ output: "", reason: `${manifestPath} could not be written (${(err as Error).message})` }),
    };
  }
  return { kind: "added", version: resolution.version };
}

function readOptional(p: string): string | undefined {
  try {
    return fs.readFileSync(p, "utf8");
  } catch {
    return undefined;
  }
}

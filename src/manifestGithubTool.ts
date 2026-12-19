import { buildGithubToolManifestEntry, buildGithubToolInstructionsSection } from "./manifestTemplate.js";
import type { GithubToolValues } from "./manifestTemplate.js";
import type { GitRemoteRepo } from "./gitRemote.js";
import { GITHUB_TOOL_ARTIFACT } from "./artifactNames.js";
import { resolveLockedVersion } from "./artifactPin.js";
import type { LockedVersionResolution } from "./artifactPin.js";
import { registryUnreachable } from "./artifactSetup.js";
import { detectGitHubRateLimit } from "./githubRateLimit.js";
import type { LaunchWarning } from "./launchWarnings.js";
import { explainMurFailure } from "./murDiagnostics.js";
import type { InstallArtifactFn } from "./scaffold.js";

const GITHUB_TOOL_NAME_PATTERN = GITHUB_TOOL_ARTIFACT.replace(/[/.]/g, "\\$&");

// Matches exactly the scoped name the entry is written under.
const ENTRY_START_RE = new RegExp(`^ {2}- name: ${GITHUB_TOOL_NAME_PATTERN}\\s*$`);
const REPO_LINE_RE = /^ {6}repo: (.+)$/;
const SECTION_HEADING = "## Pushing and opening pull requests";
const MODEL_HEADING_RE = /^## Model$/;

interface LineSpan {
  readonly start: number;
  readonly end: number; // exclusive
}

/**
 * The `- name: murmur/tool-github` artifact entry's line span, if present.
 *
 * `end` is one past the entry's last non-blank content line — never one past a
 * trailing blank line the scan had to look through to find the next dedented line —
 * so removing exactly `[start, end)` undoes an insertion byte-for-byte, leaving the
 * blank-line separator that came before the entry (and belongs to the surrounding
 * file, not to it) untouched.
 */
function findEntryBlock(lines: readonly string[]): LineSpan | undefined {
  for (let i = 0; i < lines.length; i++) {
    if (!ENTRY_START_RE.test(lines[i])) continue;
    let j = i + 1;
    let lastContent = i;
    while (j < lines.length) {
      const line = lines[j];
      if (line.trim() === "") {
        j++;
        continue;
      }
      const indent = line.match(/^ */)?.[0].length ?? 0;
      if (indent <= 2) break;
      lastContent = j;
      j++;
    }
    return { start: i, end: lastContent + 1 };
  }
  return undefined;
}

/** Splices `insertLines` in just before the first of any blank lines preceding `beforeIndex`. */
function spliceBeforeGap(lines: readonly string[], beforeIndex: number, insertLines: readonly string[]): string[] {
  let insertAt = beforeIndex;
  while (insertAt > 0 && lines[insertAt - 1].trim() === "") insertAt--;
  return [...lines.slice(0, insertAt), ...insertLines, ...lines.slice(insertAt)];
}

function blockLines(builderOutput: string): string[] {
  // Builder functions end their output with a trailing "\n" — split() would then
  // produce a spurious empty last element, which is not a line to insert.
  const withoutTrailingNewline = builderOutput.endsWith("\n") ? builderOutput.slice(0, -1) : builderOutput;
  return withoutTrailingNewline.split("\n");
}

interface ReconcileGithubToolInput {
  readonly manifestText: string;
  readonly instructionsText: string;
  readonly repo: GitRemoteRepo | undefined;
  readonly tokenResolves: boolean;
  /**
   * The version `mur install murmur/tool-github` pinned, for adding a new entry.
   * Undefined when nothing was installed, and then no entry is added.
   */
  readonly version: string | undefined;
}

interface ReconcileGithubToolResult {
  readonly manifestText: string;
  readonly instructionsText: string;
  readonly changed: boolean;
}

/**
 * Reconciles a manifest/instructions.md pair's `murmur/tool-github` entry against the
 * current git remote and GITHUB_TOKEN resolution state, following these rules exactly:
 *  - both conditions hold, entry absent, a pinned version given -> add the entry, and
 *    the instructions section unless instructions.md already has its heading.
 *  - entry present, token not resolvable -> leave everything exactly as-is (never
 *    remove an entry just because the token went away).
 *  - entry present, repo changed -> update only config.repo's value in place.
 *  - nothing to do -> return the input text unchanged (byte-for-byte).
 *
 * Every edit is a targeted splice of specific lines — never a full regeneration of
 * either file — so anything a developer hand-edited elsewhere in either file survives.
 */
export function reconcileGithubTool(input: ReconcileGithubToolInput): ReconcileGithubToolResult {
  const manifestLines = input.manifestText.split("\n");
  const entry = findEntryBlock(manifestLines);

  if (!entry) {
    if (!input.repo || !input.tokenResolves || input.version === undefined) {
      return { manifestText: input.manifestText, instructionsText: input.instructionsText, changed: false };
    }
    const values: GithubToolValues = { repo: input.repo, version: input.version };
    const capIdx = manifestLines.findIndex((line) => /^capabilities:\s*$/.test(line));
    const newManifestLines =
      capIdx === -1
        ? manifestLines // no capabilities block found — refuse to guess where to put it
        : spliceBeforeGap(manifestLines, capIdx, blockLines(buildGithubToolManifestEntry(values)));
    if (capIdx === -1) {
      return { manifestText: input.manifestText, instructionsText: input.instructionsText, changed: false };
    }

    const instructionsLines = input.instructionsText.split("\n");
    const hasSection = instructionsLines.some((line) => line === SECTION_HEADING);
    const modelIdx = instructionsLines.findIndex((line) => MODEL_HEADING_RE.test(line));
    const newInstructionsLines =
      hasSection || modelIdx === -1
        ? instructionsLines
        : spliceBeforeGap(instructionsLines, modelIdx, blockLines(buildGithubToolInstructionsSection()));

    return {
      manifestText: newManifestLines.join("\n"),
      instructionsText: newInstructionsLines.join("\n"),
      changed: true,
    };
  }

  if (!input.tokenResolves) {
    return { manifestText: input.manifestText, instructionsText: input.instructionsText, changed: false };
  }

  if (!input.repo) {
    return { manifestText: input.manifestText, instructionsText: input.instructionsText, changed: false };
  }

  const desiredRepoLine = `      repo: ${input.repo.owner}/${input.repo.name}`;
  for (let i = entry.start; i < entry.end; i++) {
    if (REPO_LINE_RE.test(manifestLines[i])) {
      if (manifestLines[i] === desiredRepoLine) {
        return { manifestText: input.manifestText, instructionsText: input.instructionsText, changed: false };
      }
      const newLines = [...manifestLines];
      newLines[i] = desiredRepoLine;
      return { manifestText: newLines.join("\n"), instructionsText: input.instructionsText, changed: true };
    }
  }

  return { manifestText: input.manifestText, instructionsText: input.instructionsText, changed: false };
}

/** Whether `manifestText` currently declares the `murmur/tool-github` artifact entry. */
export function manifestHasGithubTool(manifestText: string): boolean {
  return findEntryBlock(manifestText.split("\n")) !== undefined;
}

/** Removes the `murmur/tool-github` artifact entry from manifest text, leaving everything else untouched. */
export function removeGithubToolFromManifest(manifestText: string): { text: string; changed: boolean } {
  const lines = manifestText.split("\n");
  const entry = findEntryBlock(lines);
  if (!entry) return { text: manifestText, changed: false };
  const newLines = [...lines.slice(0, entry.start), ...lines.slice(entry.end)];
  return { text: newLines.join("\n"), changed: true };
}

/**
 * Removes the GitHub tool's instructions.md section, leaving everything else
 * untouched — including the blank line that separated it from the next heading,
 * which belongs to the surrounding file rather than to the inserted section (see
 * findEntryBlock's matching note for the manifest side of this same discipline).
 */
export function removeGithubToolFromInstructions(instructionsText: string): { text: string; changed: boolean } {
  const lines = instructionsText.split("\n");
  const headingIdx = lines.findIndex((line) => line === SECTION_HEADING);
  if (headingIdx === -1) return { text: instructionsText, changed: false };
  let end = headingIdx + 1;
  let lastContent = headingIdx;
  while (end < lines.length && !/^## /.test(lines[end])) {
    if (lines[end].trim() !== "") lastContent = end;
    end++;
  }
  const newLines = [...lines.slice(0, headingIdx), ...lines.slice(lastContent + 1)];
  return { text: newLines.join("\n"), changed: true };
}

const LOCK_ENTRY_START_RE = new RegExp(`^- name: ${GITHUB_TOOL_NAME_PATTERN}\\s*$`);

/** Removes the `murmur/tool-github` entry from murmur.lock text, leaving everything else untouched. */
export function removeGithubToolFromLock(lockText: string): { text: string; changed: boolean } {
  const lines = lockText.split("\n");
  const startIdx = lines.findIndex((line) => LOCK_ENTRY_START_RE.test(line));
  if (startIdx === -1) return { text: lockText, changed: false };
  let end = startIdx + 1;
  while (end < lines.length && /^ /.test(lines[end])) end++;
  const newLines = [...lines.slice(0, startIdx), ...lines.slice(end)];
  return { text: newLines.join("\n"), changed: true };
}

type GithubToolResolution = LockedVersionResolution;

/**
 * Installs `murmur/tool-github` into the project at `dir` with `mur install` and no
 * version, then reads back the version mur picked and pinned in `dir`/murmur.lock
 * (resolveLockedVersion). A failed add must never block the launch, so a failure is a
 * result rather than a throw.
 */
export async function resolveGithubToolVersion(
  dir: string,
  installArtifact: InstallArtifactFn,
): Promise<GithubToolResolution> {
  return resolveLockedVersion(GITHUB_TOOL_ARTIFACT, dir, installArtifact);
}

const RETRY_SENTENCE = "Nexus tries again the next time it launches here.";

/** The launch warning for a session that opens without the GitHub tool because adding it failed. */
export function githubToolInstallWarning(failure: { readonly output: string; readonly spawnError?: string }): LaunchWarning {
  const title = "GitHub tool not added";
  if (failure.spawnError !== undefined) {
    return {
      title,
      detail: `\`mur\` could not be started (${failure.spawnError}), so this session cannot push or open pull requests. ${RETRY_SENTENCE}`,
    };
  }
  if (detectGitHubRateLimit(failure.output)) {
    return {
      title,
      detail: `\`mur install ${GITHUB_TOOL_ARTIFACT}\` hit GitHub's rate limit, so this session cannot push or open pull requests. ${RETRY_SENTENCE}`,
    };
  }
  if (registryUnreachable(failure.output)) {
    return {
      title,
      detail: `The artifact registry could not be reached, so ${GITHUB_TOOL_ARTIFACT} was not installed and this session cannot push or open pull requests. ${RETRY_SENTENCE}`,
    };
  }
  const lastLine = failure.output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "")
    .at(-1);
  const why = explainMurFailure(failure.output) ?? lastLine ?? "mur printed nothing";
  // explainMurFailure's headlines are sentences that already end in a period.
  const sentence = /[.!?]$/.test(why) ? why : `${why}.`;
  return {
    title,
    detail: `\`mur install ${GITHUB_TOOL_ARTIFACT}\` failed, so this session cannot push or open pull requests: ${sentence} ${RETRY_SENTENCE}`,
  };
}

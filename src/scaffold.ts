import fs from "node:fs";
import path from "node:path";

import { DIFF_SUMMARY_PAIRS_FROM, diffSummaryPairs, requiredArtifacts, writeWizardFiles } from "./manifestTemplate.js";
import type { ManifestValues, WrittenWizardFiles } from "./manifestTemplate.js";
import { MODEL_TABLE } from "./modelTable.js";
import type { ModelChoice } from "./modelTable.js";
import { BROWSER_TOOL_ARTIFACT, DEFAULT_ARTIFACTS } from "./artifactNames.js";
import type { DefaultArtifactName } from "./artifactNames.js";
import { runInstallArtifact } from "./installRunner.js";
import type { InstallRunResult } from "./installRunner.js";
import { readLockedVersions } from "./murmurLock.js";
import { explainMurDiagnostic, parseMurDiagnostics } from "./murDiagnostics.js";
import type { MurDiagnostic } from "./murDiagnostics.js";
import { buildRateLimitGuidance, detectGitHubRateLimit, githubTokenState } from "./githubRateLimit.js";
import { removeAddedSince, snapshotPaths } from "./dirSnapshot.js";
import type { RollbackReport } from "./dirSnapshot.js";
import type { BrowserFound } from "./browserDetect.js";
import { placeBrowserLink, removeBrowserLink, resolveBrowserToolVersion } from "./manifestBrowserTool.js";

// Scaffolds a first-run capsule whose every artifact version is one `mur` chose.
//
// A manifest entry may not omit its version, and no mur command writes one back
// into murmur.yaml, but `mur install <scope>/<name>` with no version picks the
// newest version that fits the installed mur, installs it into the project store
// and pins it in murmur.lock — without parsing murmur.yaml, only needing one to
// find the project root by. So a placeholder manifest goes down first, mur
// resolves each artifact against it, and the real manifest is written over it
// from the versions the lock records. The lock mur wrote is then the lock the
// capsule launches with, and its payloads are already installed.

export interface ScaffoldChoices {
  readonly name: string;
  readonly model: ModelChoice;
  /** The browser the person accepted in the wizard; absent when they declined or none was found. */
  readonly browser?: BrowserFound;
  /** The first run is `nexus --unconfined`: the manifest is written without a containment line. */
  readonly unconfined?: boolean;
}

/** Why the accepted browser tool was left out of a scaffold that otherwise succeeded. */
interface BrowserNotAdded {
  readonly output: string;
  readonly spawnError?: string;
  /** Set when the browser link could not be placed. */
  readonly reason?: string;
}

export type InstallArtifactFn = (
  name: string,
  cwd: string,
  onOutput: (chunk: string) => void,
) => Promise<InstallRunResult>;

export type ScaffoldProgress = { kind: "resolving"; name: string } | { kind: "resolved"; name: string; version: string };

interface ScaffoldFailure {
  /** The artifact being resolved when it failed. */
  readonly artifact: string;
  /** The command that failed, as a developer would type it. */
  readonly command: string;
  readonly output: string;
  readonly diagnostics: readonly MurDiagnostic[];
  /** What the rollback could not undo; both lists empty means the directory is as it was. */
  readonly leftovers: RollbackReport;
}

export type ScaffoldResult =
  | {
      status: "written";
      files: WrittenWizardFiles;
      versions: readonly { name: string; version: string }[];
      /** Set when the person accepted the browser tool and adding it failed; the rest was written. */
      browserNotAdded?: BrowserNotAdded;
    }
  | { status: "blocked"; existing: readonly string[] }
  | ({ status: "failed" } & ScaffoldFailure);

interface ScaffoldOptions {
  readonly installArtifact?: InstallArtifactFn;
  readonly onProgress?: (p: ScaffoldProgress) => void;
  /** Whose `.nexus/bin` holds the browser link; defaults to os.homedir(). */
  readonly home?: string;
}

// Everything a first run writes before the real files go down: the seed manifest,
// and the lock and project store `mur install` writes.
const SCAFFOLD_ROOTS = ["murmur.yaml", "murmur.lock", ".murmur"];
// A linked store is followed, so the payloads a run installs into it are found again.
const FOLLOWED_LINKS = [path.join(".murmur", "artifacts")];
const OUTPUT_TAIL_LINES = 20;

function seedManifest(name: string): string {
  return `name: ${name}\nversion: "1.0.0"\n`;
}

/**
 * Writes murmur.yaml, murmur.lock, instructions.md and — on `transport: http` —
 * compaction.md into `dir`, all of them or none. If any of them already exists,
 * nothing is created and no `mur` runs. A failed resolve removes what the run
 * added — the seed manifest, the lock and everything `mur install` put under
 * .murmur/ — and reports what it could not remove and which earlier paths it
 * changed, in the failure's `leftovers`.
 */
export async function scaffoldCapsule(
  dir: string,
  choices: ScaffoldChoices,
  options: ScaffoldOptions = {},
): Promise<ScaffoldResult> {
  const installArtifact = options.installArtifact ?? runInstallArtifact;
  const onProgress = options.onProgress ?? (() => {});

  const manifestPath = path.join(dir, "murmur.yaml");
  const lockPath = path.join(dir, "murmur.lock");
  const instructionsPath = path.join(dir, "instructions.md");
  const compactionPath =
    MODEL_TABLE[choices.model].transport === "http" ? path.join(dir, "compaction.md") : undefined;
  const targets = [manifestPath, instructionsPath, ...(compactionPath ? [compactionPath] : []), lockPath];

  const existing = targets.filter((p) => fs.existsSync(p));
  if (existing.length > 0) return { status: "blocked", existing };

  const before = snapshotPaths(dir, SCAFFOLD_ROOTS, { followLinks: FOLLOWED_LINKS });

  try {
    fs.writeFileSync(manifestPath, seedManifest(choices.name), { flag: "wx" });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") {
      return { status: "blocked", existing: targets.filter((p) => fs.existsSync(p)) };
    }
    throw err;
  }

  const rollBack = (): RollbackReport => removeAddedSince(before);

  const versions: { name: DefaultArtifactName; version: string }[] = [];
  // One at a time: every run upserts the same murmur.lock.
  for (const name of requiredArtifacts(choices.model)) {
    onProgress({ kind: "resolving", name });
    const command = `mur install ${name}`;
    let output = "";
    let result: InstallRunResult;
    try {
      result = await installArtifact(name, dir, (chunk) => {
        output += chunk;
      });
    } catch (err) {
      return {
        status: "failed",
        artifact: name,
        command,
        output: `\`mur\` could not be started: ${(err as Error).message} — is mur on PATH?`,
        diagnostics: [],
        leftovers: rollBack(),
      };
    }
    if (result.code !== 0 || result.signal !== null) {
      return {
        status: "failed",
        artifact: name,
        command,
        output,
        diagnostics: parseMurDiagnostics(output),
        leftovers: rollBack(),
      };
    }

    let lockText = "";
    try {
      lockText = fs.readFileSync(lockPath, "utf8");
    } catch {
      // No lock reads as no entry, reported below.
    }
    const version = readLockedVersions(lockText).get(name);
    if (version === undefined) {
      return {
        status: "failed",
        artifact: name,
        command,
        output: `mur install exited 0 but murmur.lock has no entry for ${name}`,
        diagnostics: [],
        leftovers: rollBack(),
      };
    }
    // A hook that predates the file tools reads nothing from their calls, and says
    // nothing about it: the manifest would launch with a diff summary that is always
    // empty. Refused rather than written; mur chose the version, and nexus never
    // picks a different one.
    if (name === DEFAULT_ARTIFACTS.hookDiffSummary && !diffSummaryPairs(version)) {
      return {
        status: "failed",
        artifact: name,
        command,
        output:
          `mur pinned ${name} ${version}, which reads no file from ${DEFAULT_ARTIFACTS.toolWrite} or ` +
          `${DEFAULT_ARTIFACTS.toolEdit}; they need ${DIFF_SUMMARY_PAIRS_FROM} or later, so the diff summary ` +
          `would always be empty.`,
        diagnostics: [],
        leftovers: rollBack(),
      };
    }
    versions.push({ name, version });
    onProgress({ kind: "resolved", name, version });
  }

  // The browser is an offer the person accepted, not something the capsule needs: a
  // failure here leaves it out and says why, and never fails the scaffold.
  const browser = choices.browser ? await addScaffoldBrowser(choices.browser, dir, installArtifact, onProgress, options.home) : undefined;

  const values: ManifestValues = {
    name: choices.name,
    model: choices.model,
    artifactVersions: Object.fromEntries(versions.map((v) => [v.name, v.version])),
    ...(browser?.ok ? { browser: browser.values } : {}),
    ...(choices.unconfined ? { unconfined: true } : {}),
  };
  let files: WrittenWizardFiles;
  try {
    files = writeWizardFiles(dir, values);
  } catch (err) {
    if (browser?.ok) browser.undoLink();
    rollBack();
    // Something created instructions.md or compaction.md since the check above.
    if ((err as NodeJS.ErrnoException).code === "EEXIST") {
      return { status: "blocked", existing: targets.filter((p) => fs.existsSync(p)) };
    }
    throw err;
  }
  if (browser?.ok) versions.push({ name: BROWSER_TOOL_ARTIFACT, version: browser.values.version });
  return {
    status: "written",
    files,
    versions,
    ...(browser !== undefined && !browser.ok ? { browserNotAdded: browser.notAdded } : {}),
  };
}

type ScaffoldBrowser =
  | { ok: true; values: NonNullable<ManifestValues["browser"]>; undoLink: () => void }
  | { ok: false; notAdded: BrowserNotAdded };

/**
 * Places the accepted browser's link, if it needs one, then installs murmur/tool-browser
 * and reads its pin back. On any failure the link it created is removed again.
 */
async function addScaffoldBrowser(
  found: BrowserFound,
  dir: string,
  installArtifact: InstallArtifactFn,
  onProgress: (p: ScaffoldProgress) => void,
  home: string | undefined,
): Promise<ScaffoldBrowser> {
  let createdLink = false;
  const undoLink = (): void => {
    if (createdLink && found.link) removeBrowserLink(found.link, home);
  };
  if (found.link) {
    const placed = placeBrowserLink(found.link, home);
    if (!placed.ok) return { ok: false, notAdded: { output: "", reason: placed.reason } };
    createdLink = placed.created;
  }
  onProgress({ kind: "resolving", name: BROWSER_TOOL_ARTIFACT });
  const resolution = await resolveBrowserToolVersion(dir, installArtifact);
  if (!resolution.ok) {
    undoLink();
    return {
      ok: false,
      notAdded: { output: resolution.output, ...(resolution.spawnError !== undefined ? { spawnError: resolution.spawnError } : {}) },
    };
  }
  onProgress({ kind: "resolved", name: BROWSER_TOOL_ARTIFACT, version: resolution.version });
  return { ok: true, values: { version: resolution.version, grant: found.grant, runtimeDirs: found.runtimeDirs }, undoLink };
}

/**
 * A failed scaffold as render-ready lines: what failed, why in plain words, mur's
 * own diagnostic, and what the rollback left — that the directory is as it was,
 * or each path it could not remove and each earlier path the run changed.
 */
export function formatScaffoldFailure(f: ScaffoldFailure): string[] {
  const lines = [`Could not resolve ${f.artifact}: \`${f.command}\` failed.`];
  const first = f.diagnostics[0];
  const headline = first ? explainMurDiagnostic(first) : undefined;
  if (headline) lines.push(headline);
  for (const d of f.diagnostics) {
    lines.push(`error[${d.code}]: ${d.message}`);
    if (d.hint !== undefined) lines.push(`  hint: ${d.hint}`);
  }
  if (f.diagnostics.length === 0) {
    const outputLines = f.output.split(/\r?\n/).filter((l) => l.trim() !== "");
    lines.push(...outputLines.slice(-OUTPUT_TAIL_LINES));
  }
  if (detectGitHubRateLimit(f.output)) {
    lines.push(...buildRateLimitGuidance(githubTokenState(), f.command));
  }
  const { notRemoved, changed } = f.leftovers;
  if (notRemoved.length === 0 && changed.length === 0) {
    lines.push("Removed what this run added; the directory is as it was.");
  } else {
    lines.push("Removed what this run added, except:");
    for (const n of notRemoved) lines.push(`  could not remove ${n.path}: ${n.error}`);
    for (const p of changed) lines.push(`  ${p} was there before and this run changed or deleted it`);
  }
  return lines;
}

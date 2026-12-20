// The install record a project has committed, read for `nexus transit preset needs`: from a
// project folder, where nothing is started, or from a git repository, where git reads that
// one file of the repository's HEAD into a temporary folder that is removed again. Also the
// refusals of a record `nexus transit preset install` cannot install over, which both
// commands print.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { errorMessage } from "../../util.js";
import { workspaceProjectRefusal } from "../command.js";
import { failureLine } from "../failureLine.js";
import type { ParsedRepo } from "../target/project.js";
import { GitTimeoutError, redactUrl, runGit, type GitResult } from "../workspace/git.js";
import { INSTALL_RECORD, parseInstallRecord, readInstallRecord, type InstallRecord } from "./files.js";
import type { PresetPackage } from "./manifest.js";
import { compareVersions, packageTitle } from "./version.js";

/** The seams of `nexus transit preset needs --repo`, for tests. */
export interface PresetNeedsIo {
  /** The environment git runs with; default `process.env`. Its `HOME` is what `~/` in `--repo` expands against. */
  env?: NodeJS.ProcessEnv;
  /** Default `git`. */
  gitBinary?: string;
  /** How long reading the repository may take; default `REPO_RECORD_TIMEOUT_MS`. */
  timeoutMs?: number;
}

/** How long reading a repository's record may take, all of its git commands together. */
export const REPO_RECORD_TIMEOUT_MS = 45_000;

/** The record's path in a repository. */
const RECORD_IN_REPO = `.nexus/transit/${INSTALL_RECORD}`;

/**
 * A project's record, null when it holds none (or one that does not read, as the install
 * takes it). `installedIn` and `recordFile` are how a refusal names its folder and its file.
 */
export type ProjectRecord =
  | { ok: true; record: InstallRecord | null; installedIn: string; recordFile: string }
  | { ok: false; problems: string[] };

/** Why `projectDir` is no project folder: a card's workspace, or no folder at all; null when it is one. */
export function projectFolderRefusal(projectDir: string): string | null {
  const workspace = workspaceProjectRefusal(projectDir);
  if (workspace !== null) return workspace;
  let isFolder = false;
  try {
    isFolder = fs.statSync(projectDir).isDirectory();
  } catch {
    isFolder = false;
  }
  return isFolder ? null : `no project folder at ${projectDir}`;
}

/** The record in the project folder `projectDir`, committed or not. Starts no process. */
export function recordOfFolder(projectDir: string): ProjectRecord {
  const refusal = projectFolderRefusal(projectDir);
  if (refusal !== null) return { ok: false, problems: [refusal] };
  const installedIn = path.join(projectDir, ".nexus", "transit");
  return { ok: true, record: readInstallRecord(installedIn), installedIn, recordFile: path.join(installedIn, INSTALL_RECORD) };
}

/** What git said of a command that failed, as a failed `--repo` clone words it. */
function failureOf(r: GitResult): Error {
  return new Error(failureLine(r.stderr, r.stdout) ?? `git exited ${r.code} and printed no error line`);
}

/**
 * The record at the HEAD of `repo`. Git clones the repository without its history or its
 * files into a temporary folder, with the caller's own git credentials and no prompt, and
 * the folder is removed whether or not that works. A refusal names the repository with any
 * user name in its URL hidden.
 */
export async function recordOfRepo(repo: ParsedRepo, io: PresetNeedsIo = {}): Promise<ProjectRecord> {
  const url = redactUrl(repo.repo);
  const timeoutMs = io.timeoutMs ?? REPO_RECORD_TIMEOUT_MS;
  const deadline = performance.now() + timeoutMs;
  const git = (dir: string, args: readonly string[]): Promise<GitResult> =>
    runGit({ env: io.env, gitBinary: io.gitBinary, ownGroup: true, timeoutMs: Math.max(1, Math.ceil(deadline - performance.now())) }, dir, args);
  const found = (record: InstallRecord | null): ProjectRecord => ({ ok: true, record, installedIn: `.nexus/transit of ${url}`, recordFile: RECORD_IN_REPO });

  let tmp: string | null = null;
  try {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-preset-needs-"));
    // --no-local: a depth and a filter are ignored for a path git would copy instead.
    const clone = await git(tmp, ["clone", "--quiet", "--depth", "1", "--no-checkout", "--no-local", "--filter=blob:none", "--", repo.source, "repo"]);
    if (clone.code !== 0) throw failureOf(clone);
    const dir = path.join(tmp, "repo");
    const head = await git(dir, ["rev-parse", "--verify", "--quiet", "HEAD"]);
    if (head.code !== 0) return found(null); // a repository with no commit
    const listed = await git(dir, ["ls-tree", "HEAD", "--", RECORD_IN_REPO]);
    if (listed.code !== 0) throw failureOf(listed);
    if (listed.stdout.trim() === "") return found(null);
    if (!/^100(?:644|755) /.test(listed.stdout)) return { ok: false, problems: [`the repository ${url}'s ${RECORD_IN_REPO} is not a regular file`] };
    const blob = await git(dir, ["cat-file", "blob", `HEAD:${RECORD_IN_REPO}`]);
    if (blob.code !== 0) throw failureOf(blob);
    return found(parseInstallRecord(blob.stdout));
  } catch (err) {
    const why = err instanceof GitTimeoutError ? `it ran past ${Math.round(timeoutMs / 1000)} s` : redactUrl(errorMessage(err));
    return { ok: false, problems: [`the repository ${url} could not be read: ${why}`] };
  } finally {
    // Retried: a helper of a git that was just killed may still be writing there.
    if (tmp !== null) fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

/**
 * Why `pkg` may not be installed over `record`: it is of another package, or of a newer
 * version of this one. Null when it may. `at` names the folder and the file in the words of
 * whoever read the record.
 */
export function recordRefusal(
  pkg: PresetPackage,
  record: InstallRecord,
  at: { installedIn: string; recordFile: string },
): { kind: "other-package" | "older"; message: string } | null {
  const { name, version } = record.package;
  if (name !== pkg.name) {
    return {
      kind: "other-package",
      message:
        `${packageTitle(name, version)} is installed in ${at.installedIn}, and ${pkg.name} is another package; ` +
        `to install ${pkg.name} anyway, remove ${at.recordFile} first`,
    };
  }
  if (version !== null && pkg.version !== null && compareVersions(pkg.version, version) < 0) {
    return { kind: "older", message: `${pkg.name} ${version} is installed; ${pkg.version} is older` };
  }
  return null;
}

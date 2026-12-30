import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { stringify as stringifyToml } from "smol-toml";

import { newId } from "../board/ids.js";
import { TOML_STRINGIFY_OPTIONS } from "../cards/cardFile.js";
import {
  createWorkspaceProvider,
  writeWorkspaceLocations,
  type WorkspaceContext,
  type WorkspaceLocations,
  type WorkspaceProviderSpec,
} from "../workspace/index.js";
import type { Canary, ProvingSet } from "./canary.js";

// The throwaway project a proving run works in, all of it under one temporary folder
// T: the test project as a git repository (T/project) with a bare origin beside it
// (T/origin.git), every workspace under T (pinned by the project's workspace locations
// file), and the canaries as plain card files.
// Every git command here runs with a fixed identity and no global or system config.

/** The identity every git command a proving run makes commits under. */
const PROVE_GIT_NAME = "nexus transit prove";
const PROVE_GIT_EMAIL = "prove@nexus.invalid";

/** The environment for every git command of a proving run: no global or system config, a fixed identity, no prompt. */
export function proveGitEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return {
    ...base,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
    GIT_AUTHOR_NAME: PROVE_GIT_NAME,
    GIT_AUTHOR_EMAIL: PROVE_GIT_EMAIL,
    GIT_COMMITTER_NAME: PROVE_GIT_NAME,
    GIT_COMMITTER_EMAIL: PROVE_GIT_EMAIL,
  };
}

const IDENTITY = ["-c", `user.name=${PROVE_GIT_NAME}`, "-c", `user.email=${PROVE_GIT_EMAIL}`, "-c", "commit.gpgsign=false"];

function git(cwd: string, args: string[]): void {
  const res = spawnSync("git", [...IDENTITY, ...args], { cwd, env: proveGitEnv(), encoding: "utf8" });
  if (res.error !== undefined) throw new Error(`git ${args.join(" ")} did not start: ${res.error.message}`);
  if (res.status !== 0) throw new Error(`git ${args.join(" ")} failed (exit ${res.status}): ${(res.stderr || res.stdout).trim().split("\n")[0]}`);
}

export interface ScratchProject {
  root: string;
  projectDir: string;
  originDir: string;
}

/**
 * `T/project`: a copy of the proving set's `project/` (empty without one), less a top-level `.git`,
 * as a git repository on `main` with one commit, its `origin` the bare `T/origin.git`
 * that holds `main`. `.nexus/` is excluded, so the board never shows as a change.
 * Its workspace locations file (`scratchLocations`) keeps every workspace under `root`
 * for every command that opens the board, during the run and after `--keep`.
 */
export function makeScratchProject(root: string, set: ProvingSet): ScratchProject {
  const projectDir = path.join(root, "project");
  const originDir = path.join(root, "origin.git");
  if (set.projectDir !== null) {
    const src = set.projectDir;
    fs.cpSync(src, projectDir, { recursive: true, filter: (from) => from !== path.join(src, ".git") });
  } else {
    fs.mkdirSync(projectDir, { recursive: true });
  }
  git(projectDir, ["init", "-q", "-b", "main"]);
  fs.mkdirSync(path.join(projectDir, ".git", "info"), { recursive: true });
  fs.appendFileSync(path.join(projectDir, ".git", "info", "exclude"), "\n.nexus/\n");
  git(projectDir, ["add", "-A"]);
  git(projectDir, ["commit", "-q", "--allow-empty", "-m", "nexus transit prove: test project"]);
  git(root, ["init", "-q", "--bare", "-b", "main", originDir]);
  git(projectDir, ["remote", "add", "origin", originDir]);
  git(projectDir, ["push", "-q", "origin", "main"]);
  const scratch = { root, projectDir, originDir };
  writeWorkspaceLocations(projectDir, scratchLocations(scratch));
  return scratch;
}

/**
 * Where a proving run keeps its workspaces, all under `root`: a git-clone's `repo`,
 * `base` and `origin` are the scratch project, `T/clones` and `T/origin.git`; a
 * git-worktree's `repo` and `base` the scratch project and `T/worktrees`; a tmpdir's
 * `root` is `T/workspaces`.
 */
function scratchLocations(scratch: ScratchProject): WorkspaceLocations {
  return {
    "git-clone": { repo: scratch.projectDir, base: path.join(scratch.root, "clones"), origin: scratch.originDir },
    "git-worktree": { repo: scratch.projectDir, base: path.join(scratch.root, "worktrees") },
    tmpdir: { root: path.join(scratch.root, "workspaces") },
  };
}

/**
 * `createWorkspaceProvider` with its git commands run under proveGitEnv. The workspace
 * locations come from the scratch project's workspace locations file, which
 * makeScratchProject writes, so this run and every later command on a kept board find
 * each workspace in the same place.
 */
export function scratchWorkspaceFactory(_scratch: ScratchProject): typeof createWorkspaceProvider {
  return (spec: WorkspaceProviderSpec, ctx: WorkspaceContext) =>
    createWorkspaceProvider(spec, { ...ctx, env: proveGitEnv(ctx.env ?? process.env) });
}

/** One card a proving run imports: a canary's copy, with its minted id. */
interface PlannedCopy {
  canary: Canary;
  copy: number;
  /** `<canary>`, or `<canary>#<k>` for copy k ≥ 2. */
  name: string;
  title: string;
  cardId: string;
}

/**
 * The copies to import, in canary-name order, then by copy number: one of each steered
 * canary, and `repeat` of each planted and control canary when `live`; the others are
 * skipped. Each gets a fresh `crd_` id.
 */
export function planCopies(canaries: readonly Canary[], opts: { live: boolean; repeat: number; now?: () => number }): { copies: PlannedCopy[]; skipped: Canary[] } {
  const now = opts.now ?? Date.now;
  const copies: PlannedCopy[] = [];
  const skipped: Canary[] = [];
  for (const canary of [...canaries].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    if (canary.kind !== "steered" && !opts.live) {
      skipped.push(canary);
      continue;
    }
    const n = canary.kind === "steered" ? 1 : opts.repeat;
    for (let k = 1; k <= n; k++) {
      copies.push({
        canary,
        copy: k,
        name: k === 1 ? canary.name : `${canary.name}#${k}`,
        title: k === 1 ? canary.card.title : `${canary.card.title} (copy ${k})`,
        cardId: newId("crd", now()),
      });
    }
  }
  return { copies, skipped };
}

/** The ids copy `copy` depends on: copy k of each named canary, or its only copy when it has one. */
function dependencyIds(copy: PlannedCopy, copies: readonly PlannedCopy[]): string[] {
  return copy.canary.card.dependsOn.map((name) => {
    const same = copies.find((c) => c.canary.name === name && c.copy === copy.copy);
    return (same ?? copies.find((c) => c.canary.name === name && c.copy === 1))!.cardId;
  });
}

/** The plain card file of `copy`: no `[canary]`, its minted id and dependencies. */
function cardFileText(copy: PlannedCopy, copies: readonly PlannedCopy[]): string {
  const { card } = copy.canary;
  const doc: Record<string, unknown> = { id: copy.cardId, title: copy.title };
  if (card.epic !== null) doc.epic = card.epic;
  const deps = dependencyIds(copy, copies);
  if (deps.length > 0) doc.depends_on = deps;
  doc.stage = card.stage;
  if (card.position !== null) doc.position = typeof card.position === "bigint" ? card.position : BigInt(card.position);
  if (card.fields !== null) doc.fields = card.fields;
  return `# ${copy.name}: a canary of nexus transit prove\n${stringifyToml(doc, TOML_STRINGIFY_OPTIONS)}\n`;
}

/** Writes each copy's card file to `<project>/.nexus/transit/cards/<id>.toml`; returns the importer's inputs, in order. */
export function writeCardFiles(projectDir: string, copies: readonly PlannedCopy[]): { path: string; bytes: Uint8Array; copy: PlannedCopy }[] {
  const dir = path.join(projectDir, ".nexus", "transit", "cards");
  fs.mkdirSync(dir, { recursive: true });
  return copies.map((copy) => {
    const file = path.join(dir, `${copy.cardId}.toml`);
    const text = cardFileText(copy, copies);
    fs.writeFileSync(file, text);
    return { path: file, bytes: new TextEncoder().encode(text), copy };
  });
}

// Helpers for the board backup tests (ddeef8b7): a bare origin and project clones of it
// holding a committed three-stage git-clone script preset, a HOME switch per phase, and
// the dumps and tree fingerprints the tests compare.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { dumpBoard, openBoard, type BoardDump } from "../../src/transit/board/index.js";

/** Build commits `build <title>` in the clone; Check fails unless the clone's log holds it. */
export const PRESET = `version: 2
name: Backup test
mode: transit
workspace_provider:
  type: git-clone
  config:
    repo: .
stages:
  - name: Build
    executor:
      type: script
      apply: |
        cd "$workspace" || exit 2
        echo "$title" >> built.txt
        git add built.txt
        git commit -q -m "build $title"
      reverse: "true"
    advance_on: executor_success
  - name: Check
    executor:
      type: script
      apply: |
        cd "$workspace" || exit 2
        git log --format=%s | grep -qx "build $title" || exit 1
      reverse: "true"
    advance_on: executor_success
  - name: Done
    executor: null
    advance_on: manual
`;

export interface BackupWorld {
  root: string;
  origin: string;
  homeA: string;
  homeB: string;
  projA: string;
  projB: string;
  git(args: string[], cwd: string): string;
}

const gitEnvKeys = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR"];

/** Sets the git identity and an empty global config for this process; call once per test file. */
export function isolateGit(root: string): void {
  const gitconfig = path.join(root, "gitconfig");
  if (!fs.existsSync(gitconfig)) fs.writeFileSync(gitconfig, "");
  Object.assign(process.env, {
    GIT_CONFIG_GLOBAL: gitconfig,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@t",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@t",
  });
  for (const key of gitEnvKeys) delete process.env[key];
}

/** `<root>/origin.git` holding the preset and a README, cloned to `<root>/homeA/proj` and `<root>/homeB/proj`. */
export function makeWorld(prefix: string, preset: string = PRESET): BackupWorld {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `nexus-${prefix}-`)));
  isolateGit(root);
  const git = (args: string[], cwd: string): string => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const seed = path.join(root, "seed");
  git(["init", "-q", "-b", "main", seed], root);
  fs.writeFileSync(path.join(seed, "README"), "readme\n");
  fs.mkdirSync(path.join(seed, ".nexus", "transit"), { recursive: true });
  fs.writeFileSync(path.join(seed, ".nexus", "transit", "preset.yaml"), preset);
  git(["add", "-A"], seed);
  git(["commit", "-q", "-m", "seed"], seed);
  const origin = path.join(root, "origin.git");
  git(["clone", "-q", "--bare", seed, origin], root);
  fs.rmSync(seed, { recursive: true, force: true });
  const homeA = path.join(root, "homeA");
  const homeB = path.join(root, "homeB");
  for (const home of [homeA, homeB]) {
    fs.mkdirSync(home);
    git(["clone", "-q", origin, path.join(home, "proj")], home);
  }
  return { root, origin, homeA, homeB, projA: path.join(homeA, "proj"), projB: path.join(homeB, "proj"), git };
}

/** Points HOME and TMPDIR at `home` (TMPDIR at `<home>/tmp`); returns the function that puts them back. */
export function useHome(home: string): () => void {
  const saved = { HOME: process.env.HOME, TMPDIR: process.env.TMPDIR };
  const tmp = path.join(home, "tmp");
  fs.mkdirSync(tmp, { recursive: true });
  process.env.HOME = home;
  process.env.TMPDIR = tmp;
  return () => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}

export async function dumpOf(projectDir: string): Promise<BoardDump> {
  const board = await openBoard({ projectDir, mustExist: true });
  try {
    return await dumpBoard(board);
  } finally {
    await board.close();
  }
}

/** The dump without what a restore adds: its `board-restored` event, its commit and its board log item. */
export function withoutRestore(dump: BoardDump): BoardDump {
  const restored = new Set(dump.events.filter((e) => e.kind === "board-restored").map((e) => e.eventId));
  const restoreCommits = new Set(dump.history.commits.filter((c) => c.message.includes("board restore")).map((c) => c.hash));
  return {
    ...dump,
    events: dump.events.filter((e) => !restored.has(e.eventId)),
    boardLog: dump.boardLog.filter((item) => !restored.has(item.event.eventId)),
    history: { ...dump.history, commits: dump.history.commits.filter((c) => !restoreCommits.has(c.hash)) },
  };
}

/** Each entry under `dir` with its type, mode and sha256: a fingerprint that changes when any byte or entry does. */
export function treeFingerprint(dir: string, skip: (rel: string) => boolean = () => false): Map<string, string> {
  const out = new Map<string, string>();
  if (!fs.existsSync(dir)) return out;
  const visit = (rel: string) => {
    for (const name of fs.readdirSync(path.join(dir, rel)).sort()) {
      const r = rel === "" ? name : `${rel}/${name}`;
      if (skip(r)) continue;
      const abs = path.join(dir, r);
      const st = fs.lstatSync(abs);
      if (st.isSymbolicLink()) out.set(r, `link ${fs.readlinkSync(abs)}`);
      else if (st.isDirectory()) {
        out.set(r, `dir ${(st.mode & 0o777).toString(8)}`);
        visit(r);
      } else if (st.isFile()) out.set(r, `file ${(st.mode & 0o777).toString(8)} ${createHash("sha256").update(fs.readFileSync(abs)).digest("hex")}`);
      else out.set(r, "special");
    }
  };
  visit("");
  return out;
}

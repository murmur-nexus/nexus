// A card of preset-runtime-rust-sdlc that Route has sealed, on a world of rustSdlcBoard.ts, and what other cards and Nexus do to
// its branch afterwards.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { bash, commit, git, PACKAGE, world, write, type Ran, type World } from "./rustSdlcBoard.js";

/** A sealed test whose path has a space. */
export const PROOF = "tests/e2e demo.rs";
export const PROOF_TEXT = "// proof\n\n\n\n\n\n\n\n// end\n";
/** A test the trunk has, that Plan adds a line to at the top. */
export const KEPT = "tests/kept.rs";
export const KEPT_TEXT = "\n\n\n\n\n\n\n\n// last\n";

export interface Sealed extends World {
  lib(body: string): Promise<Ran>;
  route(): Promise<Ran>;
  verify(): Promise<Ran>;
  /** gate.sh capsule, with no git subcommand that git would have to execute. */
  gate(): Promise<Ran & { report: string }>;
  read(file: string): string;
}

/**
 * A card after Plan and Route: AGENTS.md and a trunk, a committed proof unless `proof` is false, and the real gate.sh. `added`
 * is a test file the trunk holds as `trunk` and Plan committed as `card`.
 */
export async function sealed(name: string, proof = true, added?: { file: string; trunk: string; card: string }): Promise<Sealed> {
  const w = world(name);
  write(path.join(w.bin, "cargo"), "#!/bin/sh\nexit 0\n", 0o755);
  write(path.join(w.clone, ".transit", "gate.sh"), fs.readFileSync(path.join(PACKAGE, "scripts", "gate.sh"), "utf8"));
  write(path.join(w.clone, ".transit", "contract.md"), "| C1 | new | --demo prints demo | scenario: run tally --demo | stdout is demo |\n");
  write(path.join(w.clone, ".transit", "plan.md"), "Demo.\n\nSplit: no\nTrack: Review.standard\n");
  write(path.join(w.clone, ".transit", "checks.sh"), 'situation() { "$@"; }\n');
  onTrunk(w, { "AGENTS.md": "rules\n", [KEPT]: KEPT_TEXT, ...(added ? { [added.file]: added.trunk } : {}) });
  git(w.clone, ["fetch", "-q", "origin", "main"]);
  git(w.clone, ["merge", "-q", "--no-edit", "FETCH_HEAD"]);
  if (proof) {
    commit(w.clone, KEPT, `// kept by the card\n${KEPT_TEXT}`, "plan(c1): kept");
    commit(w.clone, PROOF, PROOF_TEXT, "plan(c1): proof");
  }
  if (added) commit(w.clone, added.file, added.card, "plan(c1): card");

  // git starts, but no subcommand it hands to its exec path may be executed.
  const exec = path.join(w.dir, "exec");
  write(path.join(exec, "not-executable"), "");
  write(path.join(exec, "git"), `#!${path.join(exec, "not-executable")}\n`, 0o755);

  const env = { ...w.env, RSDLC_BOARD: w.board };
  const lib = (body: string) => bash(["-c", `. .transit/lib.sh; ${body}`], w.clone, env);
  const route = () => bash([path.join(w.clone, ".transit", "route.sh")], w.clone, env);
  const first = await route();
  assert.equal(first.code, 0, first.err);
  return {
    ...w,
    lib,
    route,
    verify: () => lib(`rs_verify_seal "${w.seal("c1.manifest")}"`),
    gate: async () => {
      const r = await bash([path.join(w.clone, ".transit", "gate.sh"), "capsule"], w.clone, { ...w.env, GIT_EXEC_PATH: exec });
      return { ...r, report: fs.readFileSync(path.join(w.clone, ".transit", "gate.md"), "utf8") };
    },
    read: (file) => fs.readFileSync(path.join(w.clone, file), "utf8"),
  };
}

export function onTrunk(w: World, files: Record<string, string>, branch = "main"): string {
  const other = fs.mkdtempSync(path.join(w.dir, "push-"));
  git(w.dir, ["clone", "-q", `file://${w.origin}`, other]);
  for (const [file, text] of Object.entries(files)) write(path.join(other, file), text);
  git(other, ["add", "-A"]);
  git(other, ["commit", "-q", "-m", branch]);
  git(other, ["push", "-q", "origin", `HEAD:${branch}`]);
  return git(other, ["rev-parse", "HEAD"]);
}

/** A dependency that holds the card's proof commit's files changes `files`; the clone takes it as Nexus does. */
export function takeDependency(w: World, files: Record<string, string>): void {
  git(w.clone, ["push", "-q", "origin", "HEAD:refs/heads/base-of-dep"]);
  const other = fs.mkdtempSync(path.join(w.dir, "dep-"));
  git(w.dir, ["clone", "-q", "-b", "base-of-dep", `file://${w.origin}`, other]);
  for (const [file, text] of Object.entries(files)) write(path.join(other, file), text);
  git(other, ["add", "-A"]);
  git(other, ["commit", "-q", "-m", "dependency"]);
  const tip = git(other, ["rev-parse", "HEAD"]);
  git(other, ["push", "-q", "origin", "HEAD:refs/heads/transit/dep"]);
  git(w.clone, ["fetch", "-q", "origin", "transit/dep"]);
  git(w.clone, ["update-ref", `refs/remotes/nexus-transit/dependency/${tip}`, tip]);
  git(w.clone, ["merge", "-q", "--no-edit", "--no-ff", tip]);
}

/** A dependency built on the trunk changes `files`; the clone takes it as Nexus does. */
export function takeTrunkDependency(w: World, branch: string, files: Record<string, string>): void {
  const tip = onTrunk(w, files, `transit/${branch}`);
  git(w.clone, ["fetch", "-q", "origin", `transit/${branch}`]);
  git(w.clone, ["update-ref", `refs/remotes/nexus-transit/dependency/${tip}`, tip]);
  git(w.clone, ["merge", "-q", "--no-edit", "--no-ff", tip]);
}

/** Makes every commit of the card's own again with another author, as Nexus does after a run: same trees, other IDs. */
export function rewrite(w: World): void {
  const deps = git(w.clone, ["for-each-ref", "--format=%(refname)", "refs/remotes/nexus-transit/dependency/"]).split("\n").filter(Boolean);
  const made = new Map<string, string>();
  const list = git(w.clone, ["rev-list", "--reverse", "--topo-order", "HEAD", "--not", "origin/main", ...deps]).split("\n").filter(Boolean);
  for (const c of list) {
    const [tree, parents, message] = git(w.clone, ["log", "-1", "--format=%T%x00%P%x00%B", c]).split("\0");
    const args = parents!.split(" ").flatMap((p) => ["-p", made.get(p) ?? p]);
    made.set(c, git(w.clone, ["commit-tree", tree!, ...args, "-m", message!], { ...w.env, GIT_AUTHOR_NAME: "Board", GIT_AUTHOR_EMAIL: "board@x" }));
  }
  if (list.length > 0) git(w.clone, ["update-ref", "HEAD", made.get(list.at(-1)!)!]);
}

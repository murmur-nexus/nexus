// preset-runtime-rust-sdlc's seal on a branch that holds other cards' work: the card's own change to a sealed file is refused, a
// dependency's or the trunk's is not; and after a rebuild gate.sh commits Plan's tests again, with git as limited as a capsule's.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { bash, commit, git, PACKAGE, world, write, type Ran, type World } from "./support/rustSdlcBoard.js";

/** A sealed test whose path has a space. */
const PROOF = "tests/e2e demo.rs";
const PROOF_TEXT = "// proof\n\n\n\n\n\n\n\n// end\n";
/** A test the trunk has, that Plan adds a line to at the top. */
const KEPT = "tests/kept.rs";
const KEPT_TEXT = "\n\n\n\n\n\n\n\n// last\n";

interface Sealed extends World {
  lib(body: string): Promise<Ran>;
  route(): Promise<Ran>;
  verify(): Promise<Ran>;
  /** gate.sh capsule, with no git subcommand that git would have to execute. */
  gate(): Promise<Ran & { report: string }>;
  read(file: string): string;
}

/** A card after Plan and Route: AGENTS.md and a trunk, a committed proof unless `proof` is false, and the real gate.sh. */
async function sealed(name: string, proof = true): Promise<Sealed> {
  const w = world(name);
  write(path.join(w.bin, "cargo"), "#!/bin/sh\nexit 0\n", 0o755);
  write(path.join(w.clone, ".transit", "gate.sh"), fs.readFileSync(path.join(PACKAGE, "scripts", "gate.sh"), "utf8"));
  write(path.join(w.clone, ".transit", "contract.md"), "| C1 | new | --demo prints demo | scenario: run tally --demo | stdout is demo |\n");
  write(path.join(w.clone, ".transit", "plan.md"), "Demo.\n\nSplit: no\nTrack: Review.standard\n");
  write(path.join(w.clone, ".transit", "checks.sh"), 'situation() { "$@"; }\n');
  onTrunk(w, { "AGENTS.md": "rules\n", [KEPT]: KEPT_TEXT });
  git(w.clone, ["fetch", "-q", "origin", "main"]);
  git(w.clone, ["merge", "-q", "--no-edit", "FETCH_HEAD"]);
  if (proof) {
    commit(w.clone, KEPT, `// kept by the card\n${KEPT_TEXT}`, "plan(c1): kept");
    commit(w.clone, PROOF, PROOF_TEXT, "plan(c1): proof");
  }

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

function onTrunk(w: World, files: Record<string, string>, branch = "main"): string {
  const other = fs.mkdtempSync(path.join(w.dir, "push-"));
  git(w.dir, ["clone", "-q", `file://${w.origin}`, other]);
  for (const [file, text] of Object.entries(files)) write(path.join(other, file), text);
  git(other, ["add", "-A"]);
  git(other, ["commit", "-q", "-m", branch]);
  git(other, ["push", "-q", "origin", `HEAD:${branch}`]);
  return git(other, ["rev-parse", "HEAD"]);
}

/** A dependency that holds the card's proof commit's files changes `files`; the clone takes it as Nexus does. */
function takeDependency(w: World, files: Record<string, string>): void {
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
function takeTrunkDependency(w: World, branch: string, files: Record<string, string>): void {
  const tip = onTrunk(w, files, `transit/${branch}`);
  git(w.clone, ["fetch", "-q", "origin", `transit/${branch}`]);
  git(w.clone, ["update-ref", `refs/remotes/nexus-transit/dependency/${tip}`, tip]);
  git(w.clone, ["merge", "-q", "--no-edit", "--no-ff", tip]);
}

/** Makes every commit of the card's own again with another author, as Nexus does after a run: same trees, other IDs. */
function rewrite(w: World): void {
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

interface Case {
  name: string;
  change(w: Sealed): void;
  /** The files the seal refuses. */
  refused: string[];
}
const merge = (w: Sealed, files: Record<string, string>): void => {
  onTrunk(w, files);
  git(w.clone, ["fetch", "-q", "origin", "main"]);
  git(w.clone, ["merge", "-q", "--no-ff", "--no-edit", "FETCH_HEAD"]);
};
const CASES: Case[] = [
  { name: "nothing changed", change: () => {}, refused: [] },
  { name: "the card changed its proof", change: (w) => commit(w.clone, PROOF, "weaker\n"), refused: [PROOF] },
  { name: "the card changed AGENTS.md", change: (w) => commit(w.clone, "AGENTS.md", "mine\n"), refused: ["AGENTS.md"] },
  { name: "the card left an edit uncommitted", change: (w) => write(path.join(w.clone, PROOF), "weaker\n"), refused: [PROOF] },
  {
    name: "the card edited its proof inside a merge commit",
    change: (w) => {
      onTrunk(w, { "src/other.txt": "trunk\n" });
      git(w.clone, ["fetch", "-q", "origin", "main"]);
      git(w.clone, ["merge", "-q", "--no-commit", "--no-ff", "FETCH_HEAD"]);
      write(path.join(w.clone, PROOF), "weaker\n");
      git(w.clone, ["add", PROOF]);
      git(w.clone, ["commit", "-q", "--no-edit"]);
    },
    refused: [PROOF],
  },
  { name: "a dependency changed the proof", change: (w) => takeDependency(w, { [PROOF]: `${PROOF_TEXT}// dependency\n` }), refused: [] },
  { name: "a dependency changed AGENTS.md", change: (w) => takeDependency(w, { "AGENTS.md": "dependency rules\n" }), refused: [] },
  { name: "the trunk changed a sealed test and AGENTS.md", change: (w) => merge(w, { [KEPT]: `${KEPT_TEXT}// trunk\n`, "AGENTS.md": "trunk rules\n" }), refused: [] },
  {
    name: "the card changed what a dependency had changed",
    change: (w) => {
      takeDependency(w, { [PROOF]: "dependency\n" });
      commit(w.clone, PROOF, "weaker\n");
    },
    refused: [PROOF],
  },
  {
    name: "checks.sh changed",
    change: (w) => write(path.join(w.clone, ".transit", "checks.sh"), 'situation() { true; }\n'),
    refused: [".transit/checks.sh"],
  },
];

describe("preset-runtime-rust-sdlc seal", { concurrency: 8 }, () => {
  for (const [i, c] of CASES.entries()) {
    for (const rewritten of [false, true]) {
      test(`${c.name}${rewritten ? ", after every commit was rewritten" : ""}`, async () => {
        const w = await sealed(`seal-${i}-${rewritten}`);
        c.change(w);
        if (rewritten) rewrite(w);
        const r = await w.verify();
        const files = [...r.out.matchAll(/^protected file (.+?) changed/gm)].map((m) => m[1]);
        assert.deepEqual([...new Set(files)], c.refused, r.out + r.err);
        assert.equal(r.code, c.refused.length === 0 ? 0 : 1, r.out + r.err);
      });
    }
  }

  test("after a rebuild the gate commits Plan's tests again, once, and again after another rebuild", async () => {
    const w = await sealed("restore");
    const rebuild = () => git(w.clone, ["reset", "-q", "--hard", "origin/main"]);
    const first = await w.gate();
    assert.equal(first.code, 0, first.report + first.err);
    assert.doesNotMatch(first.report, /built again/);
    for (let round = 0; round < 2; round++) {
      rebuild();
      const r = await w.gate();
      assert.equal(r.code, 0, r.report + r.err);
      assert.match(r.report, /^NOTE {2}this card was built again without Plan's tests and they are back: tests\/e2e demo\.rs tests\/kept\.rs$/m);
      assert.equal(w.read(PROOF), PROOF_TEXT);
      assert.equal(git(w.clone, ["log", "-1", "--format=%s"]), "plan(sit/c1): tests back after a rebuild".replace("sit/c1", git(w.clone, ["rev-parse", "--abbrev-ref", "HEAD"]).slice(-8)));
      const head = w.head();
      rewrite(w);
      const again = await w.gate();
      assert.equal(again.code, 0, again.report);
      assert.doesNotMatch(again.report, /built again/);
      assert.equal(git(w.clone, ["rev-parse", "HEAD^{tree}"]), git(w.clone, ["rev-parse", `${head}^{tree}`]));
      assert.equal((await w.verify()).code, 0);
    }
  });

  for (const trunkToo of [false, true]) {
    const who = trunkToo ? "a dependency and the trunk" : "a dependency";
    test(`Route after ${who} changed Plan's test keeps only the card's change in the patch, so a rebuild restores it`, async () => {
      const w = await sealed(`restore-dependency-${trunkToo}`);
      takeTrunkDependency(w, "dep", { [KEPT]: `${KEPT_TEXT}// dependency\n` });
      // The fifth line: neither next to the card's line nor to the dependency's.
      const moved = trunkToo ? KEPT_TEXT.replace("\n\n\n\n\n", "\n\n\n\n// trunk\n") : KEPT_TEXT;
      if (trunkToo) onTrunk(w, { [KEPT]: moved });
      const route = await w.route();
      assert.equal(route.code, 0, route.err);
      assert.doesNotMatch(w.read(".transit/plan.patch"), /^[+-]\/\/ (dependency|trunk)/m);

      git(w.clone, ["reset", "-q", "--hard", "origin/main"]);
      takeTrunkDependency(w, "dep-rewritten", { [KEPT]: `${moved}// dependency, rewritten\n` });
      const r = await w.gate();
      assert.equal(r.code, 0, r.report + r.err);
      assert.equal(w.read(KEPT), `// kept by the card\n${moved}// dependency, rewritten\n`);
      assert.equal(w.read(PROOF), PROOF_TEXT);
    });
  }

  test("a card with no Plan commits has nothing to restore", async () => {
    const w = await sealed("restore-none", false);
    assert.equal(w.read(".transit/plan.patch"), "");
    git(w.clone, ["reset", "-q", "--hard", "origin/main"]);
    const r = await w.gate();
    assert.equal(r.code, 0, r.report + r.err);
    assert.doesNotMatch(r.report, /built again|Plan's tests/);
  });

  test("a patch that does not apply fails the gate, names the files and leaves the tree as it was", async () => {
    const w = await sealed("restore-conflict");
    git(w.clone, ["reset", "-q", "--hard", "origin/main"]);
    commit(w.clone, PROOF, "another proof\n");
    write(path.join(w.clone, "src/shared.txt"), "not committed\n");
    const head = w.head();
    const status = git(w.clone, ["status", "--porcelain"]);
    const r = await w.gate();
    assert.equal(r.code, 1, r.report);
    assert.match(r.report, /^FAIL {2}Plan's tests do not apply to the rebuilt branch: tests\/e2e demo\.rs tests\/kept\.rs$/m);
    assert.equal(w.head(), head);
    assert.equal(git(w.clone, ["status", "--porcelain"]), status);
    assert.equal(w.read(PROOF), "another proof\n");
    assert.equal(w.read("src/shared.txt"), "not committed\n");
  });

  test("a merge in progress is never touched: the gate says to finish it first", async () => {
    const w = await sealed("restore-merging");
    git(w.clone, ["reset", "-q", "--hard", "origin/main"]);
    commit(w.clone, "src/shared.txt", "card\n");
    onTrunk(w, { "src/shared.txt": "trunk\n" });
    git(w.clone, ["fetch", "-q", "origin", "main"]);
    assert.throws(() => git(w.clone, ["merge", "-q", "FETCH_HEAD"]));
    const r = await w.gate();
    assert.equal(r.code, 1, r.report);
    assert.match(r.report, /^FAIL {2}Plan's tests are not back yet: finish the merge in progress first/m);
    assert.ok(fs.existsSync(path.join(w.clone, ".git", "MERGE_HEAD")));
    assert.equal(fs.existsSync(path.join(w.clone, PROOF)), false);
  });
});

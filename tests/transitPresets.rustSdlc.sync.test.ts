// preset-runtime-rust-sdlc's Sync script against a bare origin, and the merge steps of Route and Guard: the trunk is merged into
// the card's branch and never replayed, a conflict is left for Build or sends the card to Plan, and Sync pushes nothing.
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { bash, commit, git, moveTrunk, setVerifyDir, world, write, type Ran, type World } from "./support/rustSdlcBoard.js";

// Guard refuses a verify folder under /tmp, where the other folders of a world are.
const VERIFY = fs.mkdtempSync("/var/tmp/nexus-rsdlc-sync-");
after(() => fs.rmSync(VERIFY, { recursive: true, force: true }));

const rustTest = (name: string): string => `#[test]\nfn ${name}() {\n    ${name}_body();\n}\n`;
const tests = (...names: string[]): string => names.map(rustTest).join("\n");

/** Trunk holds two tests; the card and then the trunk each add one between them. Returns the card's commit. */
function twoAdditions(w: World, more: { card?: Record<string, string>; trunk?: Record<string, string> } = {}): string {
  push(w, { "tests/cli.rs": tests("first", "last") });
  git(w.clone, ["fetch", "-q", "origin", "main"]);
  git(w.clone, ["merge", "-q", "--no-edit", "FETCH_HEAD"]);
  for (const [file, text] of Object.entries(more.card ?? {})) commit(w.clone, file, text);
  const mine = commit(w.clone, "tests/cli.rs", tests("first", "card", "last"));
  push(w, { "tests/cli.rs": tests("first", "trunk", "last"), ...more.trunk });
  return mine;
}
const JOINED = tests("first", "card", "trunk", "last");
const RULER = "=".repeat(40);

/** Pushes one commit that writes `files` to origin's main. */
function push(w: World, files: Record<string, string>): void {
  const other = fs.mkdtempSync(path.join(w.dir, "push-"));
  git(w.dir, ["clone", "-q", `file://${w.origin}`, other]);
  for (const [file, text] of Object.entries(files)) write(path.join(other, file), text);
  git(other, ["add", "-A"]);
  git(other, ["commit", "-q", "-m", "trunk"]);
  git(other, ["push", "-q", "origin", "main"]);
}

const run = (w: World, script: string, env: NodeJS.ProcessEnv = {}): Promise<Ran> =>
  bash([path.join(w.clone, ".transit", script)], w.clone, { ...w.env, RSDLC_BOARD: w.board, ...env });
const sync = (w: World, env: NodeJS.ProcessEnv = {}): Promise<Ran> => run(w, "sync.sh", env);
const refs = (w: World): string => git(w.origin, ["for-each-ref"]);
const merging = (w: World): boolean => fs.existsSync(path.join(w.clone, ".git", "MERGE_HEAD"));
const isAncestor = (w: World, commit: string): void => void git(w.clone, ["merge-base", "--is-ancestor", commit, "HEAD"]);
const inClone = (w: World, file: string): string => fs.readFileSync(path.join(w.clone, file), "utf8");

/** What Plan leaves in the clone for Route, and a `cargo` that does nothing. */
function planned(w: World): void {
  write(path.join(w.bin, "cargo"), "#!/bin/sh\nexit 0\n", 0o755);
  write(path.join(w.clone, ".transit", "contract.md"), "| C1 | new | --demo prints demo | scenario: run tally --demo | stdout is demo |\n");
  write(path.join(w.clone, ".transit", "plan.md"), "Demo.\n\nSplit: no\nTrack: Review.standard\n");
}

describe("preset-runtime-rust-sdlc Sync", { concurrency: 8 }, () => {
  test("a trunk that moved is merged in: earlier commits keep their IDs and nothing is pushed", async () => {
    const w = world("sync-clean");
    const mine = w.head();
    const trunk = moveTrunk(w, "src/other.txt");
    const before = refs(w);
    const r = await sync(w);
    assert.equal(r.code, 0, r.err);
    assert.equal(git(w.clone, ["rev-parse", "HEAD^1"]), mine);
    assert.equal(git(w.clone, ["rev-parse", "HEAD^2"]), trunk);
    assert.equal(refs(w), before);

    const merged = w.head();
    const again = await sync(w);   // run twice: up to date
    assert.equal(again.code, 0, again.err);
    assert.equal(w.head(), merged);
  });

  test("a branch with no commit of its own is fast-forwarded, and that commit is not amended", async () => {
    const w = world("sync-forward");
    git(w.clone, ["reset", "-q", "--hard", "origin/main"]);
    const trunk = moveTrunk(w, "CHANGELOG.md");
    const r = await sync(w);
    assert.equal(r.code, 0, r.err);
    assert.equal(w.head(), trunk);
  });

  test("a conflict in source is left in progress with exit 0 and a note, and a second run leaves it there", async () => {
    const w = world("sync-conflict");
    const mine = commit(w.clone, "src/a file.txt", "card\n");
    push(w, { "src/a file.txt": "trunk\n" });
    const before = refs(w);
    for (let i = 0; i < 2; i++) {
      const r = await sync(w);
      assert.equal(r.code, 0, r.err);
      assert.ok(merging(w));
      assert.equal(w.head(), mine);
      assert.match(inClone(w, "src/a file.txt"), /^<{7} [\s\S]*^card$[\s\S]*^trunk$/m);
      assert.match(w.notes().at(-1)!, /^Sync: main conflicts in: src\/a file\.txt\. /);
    }
    assert.equal(refs(w), before);
  });

  test("a conflict in a file only Plan may write is aborted and sends the card to Plan", async () => {
    const w = world("sync-protected");
    const mine = commit(w.clone, "tests/e2e.rs", "card\n");
    push(w, { "tests/e2e.rs": "trunk\n" });
    const r = await sync(w);
    assert.equal(r.code, 99, r.err);
    assert.equal(merging(w), false);
    assert.equal(w.head(), mine);
    assert.equal(git(w.clone, ["status", "--porcelain"]), "");
    assert.match(w.notes().at(-1)!, /^Sync refused this card: .*tests\/e2e\.rs.*git checkout origin\/main -- <file>/);
  });

  test("a proof-gap card skips Build, so a conflict is aborted and sends it to Plan", async () => {
    const w = world("sync-proof-gap");
    const mine = commit(w.clone, "src/shared.txt", "card\n");
    push(w, { "src/shared.txt": "trunk\n" });
    const r = await sync(w, { kind: "proof-gap" });
    assert.equal(r.code, 99, r.err);
    assert.equal(merging(w), false);
    assert.equal(w.head(), mine);
  });

  test("a dependency's change to AGENTS.md is merged, and a card may add its line to a registry file the trunk added to", async () => {
    const w = world("sync-registry");
    push(w, { "tests/it/main.rs": "mod a;\n", "AGENTS.md": "rules\n" });
    assert.equal((await sync(w)).code, 0);
    commit(w.clone, "tests/it/main.rs", "mod a;\nmod card;\n");
    push(w, { "tests/it/main.rs": "mod a;\nmod trunk;\n", "AGENTS.md": "new rules\n" });
    const r = await sync(w);
    assert.equal(r.code, 0, r.err);
    assert.equal(merging(w), false);
    assert.deepEqual(inClone(w, "tests/it/main.rs").trim().split("\n").sort(), ["mod a;", "mod card;", "mod trunk;"]);
    assert.equal(inClone(w, "AGENTS.md"), "new rules\n");
  });

  test("two cards that each added a changelog entry: a dependency's entry stands once after the trunk is merged", async () => {
    const w = world("sync-changelog");
    const log = (...entries: string[]) => `# Changelog\n\n## Unreleased\n\n${entries.map((e) => `- ${e}\n`).join("")}`;
    push(w, { "CHANGELOG.md": log("Old.") });
    assert.equal((await sync(w)).code, 0);
    // The dependency's commit, merged as Nexus merges it, then an unrelated card on the trunk, merged by Sync.
    const dep = fs.mkdtempSync(path.join(w.dir, "dep-"));
    git(w.dir, ["clone", "-q", `file://${w.origin}`, dep]);
    const depTip = commit(dep, "CHANGELOG.md", log("Dep.", "Old."));
    git(dep, ["push", "-q", "origin", "HEAD:transit/dep"]);
    git(w.clone, ["fetch", "-q", "origin", "transit/dep"]);
    git(w.clone, ["update-ref", `refs/remotes/nexus-transit/dependency/${depTip}`, depTip]);
    git(w.clone, ["merge", "-q", "--no-edit", depTip]);
    push(w, { "CHANGELOG.md": log("Other.", "Old.") });
    assert.equal((await sync(w)).code, 0);
    commit(w.clone, "CHANGELOG.md", inClone(w, "CHANGELOG.md").replace("- Old.", "- Card.\n- Old."));
    // The dependency lands.
    git(dep, ["fetch", "-q", "origin"]);
    git(dep, ["checkout", "-q", "-B", "main", "origin/main"]);
    git(dep, ["-c", "core.attributesFile=/dev/null", "merge", "-q", "--no-ff", "-s", "ort", "-X", "ours", "-m", "Merge dep", depTip]);
    write(path.join(dep, "CHANGELOG.md"), log("Other.", "Dep.", "Old."));
    git(dep, ["commit", "-q", "-am", "entries"]);
    git(dep, ["push", "-q", "origin", "main"]);

    const r = await sync(w);
    assert.equal(r.code, 0, r.err);
    const entries = inClone(w, "CHANGELOG.md").split("\n").filter((l) => l.startsWith("- "));
    assert.deepEqual([...entries].sort(), ["- Card.", "- Dep.", "- Old.", "- Other."], entries.join("\n"));
    assert.equal(git(w.clone, ["status", "--porcelain"]), "");
  });

  test("an origin that cannot be reached stalls the card with git's reason, and the branch has not moved", async () => {
    const w = world("sync-gone");
    const mine = w.head();
    git(w.clone, ["remote", "set-url", "origin", `file://${w.dir}/no-such.git`]);
    const r = await sync(w);
    assert.equal(r.code, 1, r.err);
    assert.equal(w.head(), mine);
    assert.match(w.notes().at(-1)!, /^Sync could not run: cannot fetch main: .*(fatal|does not)/);
  });

  test("Route goes on without the trunk's new commits when source conflicts, with uncommitted work kept", async () => {
    const w = world("route-conflict");
    planned(w);
    const mine = commit(w.clone, "src/shared.txt", "card\n");
    write(path.join(w.clone, "src/mine.txt"), "not committed\n");
    push(w, { "src/shared.txt": "trunk\n" });
    const r = await run(w, "route.sh");
    assert.equal(r.code, 0, r.err);
    assert.equal(merging(w), false);
    assert.equal(w.head(), mine);
    assert.equal(inClone(w, "src/mine.txt"), "not committed\n");
    assert.equal(inClone(w, ".transit/sealed-tree").trim(), git(w.clone, ["rev-parse", "HEAD^{tree}"]));
    assert.equal(fs.readFileSync(w.seal("c1.tree"), "utf8"), inClone(w, ".transit/sealed-tree"));
  });

  test("Route merges a moved trunk in, and sends the card to Plan for a conflict in a file only Plan may write", async () => {
    const w = world("route-merge");
    planned(w);
    const trunk = moveTrunk(w, "src/other.txt");
    assert.equal((await run(w, "route.sh")).code, 0);
    isAncestor(w, trunk);

    const p = world("route-protected");
    planned(p);
    const mine = commit(p.clone, "tests/e2e.rs", "card\n");
    push(p, { "tests/e2e.rs": "trunk\n" });
    const r = await run(p, "route.sh");
    assert.equal(r.code, 99, r.err);
    assert.equal(merging(p), false);
    assert.equal(p.head(), mine);
  });

  test("Guard leaves a source conflict in progress for Build, and stalls on one in a file only Plan may write", async () => {
    const w = world("guard-conflict");
    const mine = commit(w.clone, "src/shared.txt", "card\n");
    push(w, { "src/shared.txt": "trunk\n" });
    const r = await run(w, "guard.sh");
    assert.equal(r.code, 99, r.err);
    assert.ok(merging(w));
    assert.equal(w.head(), mine);
    assert.match(w.notes().at(-1)!, /in: src\/shared\.txt\. The merge is in progress: .*git commit --no-edit/);

    const p = world("guard-protected");
    const card = commit(p.clone, "tests/e2e.rs", "card\n");
    push(p, { "tests/e2e.rs": "trunk\n" });
    const refused = await run(p, "guard.sh");
    assert.equal(refused.code, 1, refused.err);
    assert.equal(merging(p), false);
    assert.equal(p.head(), card);
    assert.match(p.notes().at(-1)!, /tests\/e2e\.rs.*nexus transit restart 1 Plan/);
  });

  for (const script of ["route.sh", "sync.sh", "guard.sh"]) {
    test(`${script} joins two tests added at one place: both are whole in the merge commit`, async () => {
      const w = world(`join-${script}`);
      planned(w);
      setVerifyDir(w, path.join(VERIFY, script));
      const mine = twoAdditions(w);
      if (script === "route.sh") write(path.join(w.clone, "src/mine.txt"), "not committed\n");
      const r = await run(w, script);
      assert.equal(r.code, 0, r.out + r.err);
      assert.equal(merging(w), false);
      assert.equal(git(w.clone, ["rev-parse", "HEAD^1"]), mine);
      assert.equal(git(w.clone, ["rev-parse", "HEAD^2"]), w.tip("main"));
      assert.equal(git(w.clone, ["show", "HEAD:tests/cli.rs"]), JOINED.trimEnd());
      assert.equal(inClone(w, "tests/cli.rs"), JOINED);
      // Route merges with --autostash.
      if (script === "route.sh") assert.equal(inClone(w, "src/mine.txt"), "not committed\n");
      assert.equal(git(w.clone, ["status", "--porcelain"]), script === "route.sh" ? "M src/mine.txt" : "");
    });
  }

  test("with a source conflict too, the tests are joined and only the source file stays in conflict", async () => {
    const w = world("join-and-conflict");
    const mine = twoAdditions(w, { card: { "src/shared.txt": "card\n" }, trunk: { "src/shared.txt": "trunk\n" } });
    const r = await sync(w);
    assert.equal(r.code, 0, r.err);
    assert.ok(merging(w));
    assert.equal(w.head(), mine);
    assert.equal(git(w.clone, ["diff", "--name-only", "--diff-filter=U"]), "src/shared.txt");
    assert.equal(git(w.clone, ["show", ":tests/cli.rs"]), JOINED.trimEnd());
    assert.match(w.notes().at(-1)!, /^Sync: main conflicts in: src\/shared\.txt\. /);
  });

  for (const [what, file, base, card, trunk] of [
    ["a line both sides changed", "tests/cli.rs", "one\n", "card\n", "trunk\n"],
    ["a file that is not .rs", "tests/golden/out.txt", "one\ntwo\n", "one\ncard\ntwo\n", "one\ntrunk\ntwo\n"],
    ["a file both sides created", "tests/new.rs", null, rustTest("card"), rustTest("trunk")],
    // The join writes its conflicts with lines of 40 characters, so it cannot tell such a line of the file from its own.
    ["a file whose base holds a line of 40 =", "tests/sep.rs", `${RULER}\nlast\n`, `${RULER}\ncard\nlast\n`, `${RULER}\ntrunk\nlast\n`],
    ["an added line of 40 =", "tests/added.rs", "one\nlast\n", `one\n${RULER}\nlast\n`, "one\ntrunk\nlast\n"],
  ] as const) {
    test(`${what} is not joined: the card goes back to Plan`, async () => {
      const w = world(`no-join-${path.basename(file)}-${base === null}`);
      if (base !== null) {
        push(w, { [file]: base });
        assert.equal((await sync(w)).code, 0);
      }
      const mine = commit(w.clone, file, card);
      push(w, { [file]: trunk });
      const r = await sync(w);
      assert.equal(r.code, 99, r.out + r.err);
      assert.equal(merging(w), false);
      assert.equal(w.head(), mine);
      assert.equal(inClone(w, file), card);
    });
  }
});

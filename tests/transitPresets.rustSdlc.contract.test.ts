// 8ae0aeab: a preset-runtime-rust-sdlc contract stays in the clone's ignored .transit/ and on the board, and no pushed commit holds one.
// The real Route, Guard, Ship and Observe scripts run on the boards of rustSdlcGithub.ts, with a `cargo` that does nothing.
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { parse as parseYaml } from "yaml";

import { ENV, PACKAGE, bash, commit, git, moveTrunk, world, write, type Ran } from "./support/rustSdlcGithub.js";

const CONTRACT = `# Contract: demo

| id | kind | criterion | how to observe | pass when |
|----|------|-----------|----------------|-----------|
| C1 | new | --demo prints demo | scenario: run tally --demo | stdout is demo and the exit code is 0 |
`;

// Guard refuses a verify folder under /tmp, where the other folders of a world are.
const VERIFY = fs.mkdtempSync("/var/tmp/nexus-rsdlc-contract-");
after(() => fs.rmSync(VERIFY, { recursive: true, force: true }));

function contractWorld(name: string) {
  const w = world(name);
  const verify = path.join(VERIFY, name);
  for (const conf of [path.join(w.board, "scripts", "machine.conf"), path.join(w.clone, ".transit", "machine.conf")]) {
    fs.writeFileSync(conf, fs.readFileSync(conf, "utf8").replace(/^RSDLC_VERIFY_DIR=.*$/m, `RSDLC_VERIFY_DIR="${verify}"`));
  }
  for (const s of ["gate.sh", "regress.sh"]) fs.copyFileSync(path.join(w.board, "scripts", s), path.join(w.clone, ".transit", s));
  write(path.join(w.github.bin, "cargo"), "#!/bin/sh\nexit 0\n", 0o755);
  const inClone = (script: string): Promise<Ran> => bash([path.join(w.clone, ".transit", script)], w.clone, { ...w.env, RSDLC_BOARD: w.board });
  return {
    ...w,
    verify,
    route: () => inClone("route.sh"),
    guard: () => inClone("guard.sh"),
    /** What the Plan capsule leaves in the clone. */
    plan(contract: string | null = CONTRACT): void {
      if (contract !== null) write(path.join(w.clone, ".transit", "contract.md"), contract);
      write(path.join(w.clone, ".transit", "plan.md"), "Demo.\n\nSplit: no\nTrack: Review.standard\n");
    },
    contract: path.join(w.clone, ".transit", "contract.md"),
  };
}

describe("preset-runtime-rust-sdlc contracts", { concurrency: 8 }, () => {
test("a card goes from Plan to Observe, its pull request touches no contracts/ path, and the next Plan can read the contract", async () => {
  const w = contractWorld("contract-run");
  commit(w.clone, ".gitignore", "contracts/\n");
  commit(w.clone, "tests/keeps_version.rs", "#[test]\nfn version_stays() {}\n", "plan(c1): tests that keep");
  w.plan();
  let r = await w.route();
  assert.equal(r.code, 0, r.err);
  const sealed = fs.readFileSync(w.seal("c1.manifest"), "utf8");
  for (const f of [".transit/contract.md", ".transit/plan.md", "tests/keeps_version.rs"]) assert.ok(sealed.includes(`  ${f}\n`), `${f} is sealed`);

  commit(w.clone, "src/mine.txt", "built\n", "feat(c1): demo");
  r = await w.guard();
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(fs.readdirSync(path.join(w.verify, "bundles", "c1", "criteria")), ["contract.md"]);
  assert.equal(fs.readFileSync(path.join(w.verify, "bundles", "c1", "criteria", "contract.md"), "utf8"), CONTRACT);

  r = await w.ship();
  assert.equal(r.code, 0, r.err);
  assert.equal(w.github.state().prs.length, 1);
  const paths = git(w.github.remote, ["log", "--name-only", "--format=", "main..transit/c1"]).split("\n").filter(Boolean).sort();
  assert.deepEqual(paths, [".gitignore", "src/mine.txt", "src/mine.txt", "tests/keeps_version.rs"]);

  const observe = path.join(w.dir, "observe");
  fs.mkdirSync(observe);
  r = await bash([path.join(w.board, "scripts", "observe.sh")], observe, { ...w.env, workspace: observe });
  assert.equal(r.code, 0, r.err);
  assert.match(fs.readFileSync(path.join(observe, "observation.md"), "utf8"), /; contracts kept: 1$/m);
  assert.equal(fs.readFileSync(path.join(w.project, ".nexus", "transit-run", "contracts", "1.md"), "utf8"), CONTRACT);
  // As Plan runs it in a capsule: nothing in the environment names the board.
  r = await bash([path.join(w.clone, ".transit", "lib.sh"), "contracts"], w.clone, ENV);
  assert.deepEqual([r.code, r.out], [0, "1.md\n"]);
  assert.equal(fs.readFileSync(path.join(w.clone, ".transit", "earlier", "1.md"), "utf8"), CONTRACT);
});

for (const [name, change] of [
  ["edited", (f: string) => fs.appendFileSync(f, "any output passes\n")],
  ["deleted", (f: string) => fs.unlinkSync(f)],
] as const) {
  test(`Guard refuses a contract Build ${name}, and Verify gets nothing`, async () => {
    const w = contractWorld(`contract-${name}`);
    w.plan();
    assert.equal((await w.route()).code, 0);
    change(w.contract);
    const r = await w.guard();
    assert.deepEqual([r.code, r.err], [99, "Guard refused: protected file .transit/contract.md changed since Plan sealed it\n"]);
    assert.equal(fs.existsSync(path.join(w.verify, "bundles", "c1")), false);
  });
}

test("Ship checks the contract again after a rebase, and pushes nothing when it changed", async () => {
  const w = contractWorld("contract-rebase");
  w.plan();
  assert.equal((await w.route()).code, 0);
  assert.equal((await w.ship()).code, 0);
  moveTrunk(w, "src/elsewhere.txt");
  w.github.update((s) => (s.prs[0].mergeable_state = "behind"));
  fs.appendFileSync(w.contract, "any output passes\n");
  const pushes = w.github.calls("push").length;
  const r = await w.check();
  assert.deepEqual([r.code, r.err], [2, "pull request #1 fails its proofs on the new main\n"]);
  assert.match(w.notes().at(-1)!, /protected file \.transit\/contract\.md changed since Plan sealed it/);
  assert.equal(w.github.calls("push").length, pushes);
});

test("Guard refuses a contract in a pushed commit: under contracts/ even when a later commit deletes it or a merge commit adds it, and the sealed one under any name", async () => {
  const w = contractWorld("contract-committed");
  w.plan();
  assert.equal((await w.route()).code, 0);
  const start = w.head();
  const added = commit(w.clone, "contracts/demo.md", `${CONTRACT}\nreworded\n`);
  git(w.clone, ["rm", "-q", "contracts/demo.md"]);
  git(w.clone, ["commit", "-q", "-m", "remove it"]);
  let r = await w.guard();
  assert.equal(r.code, 99);
  assert.match(r.err, new RegExp(`a contract is in a commit and would reach the remote: ${added.slice(0, 7)}\\w* contracts/demo\\.md;`));
  git(w.clone, ["checkout", "-q", "-B", "transit/c1", start]);
  commit(w.clone, "docs/what we agreed.md", CONTRACT);
  r = await w.guard();
  assert.equal(r.code, 99);
  assert.match(r.err, / docs\/what we agreed\.md;/);
  // Neither parent of the merge commit holds this one.
  git(w.clone, ["checkout", "-q", "-b", "side", start]);
  commit(w.clone, "docs/side.md", "side\n");
  git(w.clone, ["checkout", "-q", "-B", "transit/c1", start]);
  git(w.clone, ["merge", "-q", "--no-ff", "--no-commit", "side"]);
  const merge = commit(w.clone, "contracts/merged.md", `${CONTRACT}\nreworded\n`);
  r = await w.guard();
  assert.equal(r.code, 99);
  assert.match(r.err, new RegExp(`would reach the remote: ${merge.slice(0, 7)}\\w* contracts/merged\\.md; Take`));
});

test("Route returns a card to Plan without a contract, without criteria rows, or with a committed contract", async () => {
  const w = contractWorld("contract-route");
  for (const contract of [null, "# Contract: demo\n", "# Contract: demo\n\n| Criterion | kind | how to observe | pass when |\n|---|---|---|---|\n"]) {
    w.plan(contract);
    const r = await w.route();
    assert.equal(r.code, 99);
    assert.match(r.err, /no contract with criteria rows .* at \.transit\/contract\.md/);
  }
  w.plan();
  commit(w.clone, "contracts/demo.md", CONTRACT, "plan(c1): demo");
  const r = await w.route();
  assert.equal(r.code, 99);
  assert.match(r.err, / contracts\/demo\.md;/);
  assert.equal(fs.readFileSync(w.seal("c1.manifest"), "utf8"), "", "nothing was sealed");
});

test("a project's own contracts/ folder, and a card that deletes the old contracts, pass", async () => {
  const w = contractWorld("contract-own");
  commit(w.clone, "contracts/token.sol", "contract Token {}\n");
  commit(w.clone, "contracts/README.md", "| Contract | Address |\n|---|---|\n| Token | 0x1 |\n");
  moveTrunk(w, "contracts/old.md");
  w.plan();
  let r = await w.route();
  assert.equal(r.code, 0, r.err);
  git(w.clone, ["rm", "-q", "contracts/old.md"]);
  git(w.clone, ["commit", "-q", "-m", "feat(c1): drop the old contracts"]);
  r = await w.guard();
  assert.equal(r.code, 0, r.err);
});

test("the instructions, the stage intents and the planner's grants name the contract where the scripts read it", () => {
  const read = (...p: string[]): string => fs.readFileSync(path.join(PACKAGE, ...p), "utf8");
  // Each capsule folder holds its instructions.md; check-manifests.sh proves the two sets' copies the same.
  const instructions = (role: string): string[] => ["capsules", "set1-process", role, "instructions.md"];
  for (const role of ["planner", "builder", "reviewer"]) assert.match(read(...instructions(role)), /`\.transit\/contract\.md`/, role);
  assert.match(read("preset.yaml"), /write \.transit\/contract\.md with the outcome criteria/);
  for (const file of ["preset.yaml", ...["planner", "builder", "reviewer"].map((r) => path.join(...instructions(r)))]) assert.doesNotMatch(read(file), /contracts\/<slug>|git add contracts/, file);
  for (const heading of ["## Tests that keep", "## What you commit"]) assert.ok(read(...instructions("planner")).split("\n").includes(heading), heading);
  for (const set of ["set1-process", "set2-http"]) {
    for (const role of fs.readdirSync(path.join(PACKAGE, "capsules", set))) {
      const manifest = parseYaml(read("capsules", set, role, "murmur.yaml").replaceAll(/"?\{\{ param\.(\w+) \}\}/g, (m, p) => (m.startsWith('"') ? `"/${p}` : `/${p}`))) as {
        capabilities?: { shell?: { interpreter_runtime?: { binary: string; dirs: { path: string }[] }[] } };
      };
      const may = (manifest.capabilities?.shell?.interpreter_runtime ?? []).filter((r) => r.dirs.some((d) => d.path === "/verify_dir/contracts")).map((r) => r.binary);
      assert.deepEqual(may, role === "planner" ? ["bash", "cp", "ls"] : [], `${set}/${role}`);
    }
  }
});
});

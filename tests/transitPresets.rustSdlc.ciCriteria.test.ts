// 492536ab: on a preset-runtime-rust-sdlc board no criterion passes without running what it claims. A criterion that needs a program
// no capsule has is kind `ci` and names the CI check that runs it and a line its log prints: Route refuses one it cannot hold
// to account, Ship merges and the card leaves Ship only when that check passed on the head commit and shows the line, and the
// pull request lists what the capsules did not run. Plan's and Verify's installed instructions say so, and the two steered
// cards that show it are proved here.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { loadPreset } from "../src/transit/preset/index.js";
import type { GithubState } from "./support/murToolGithub.js";
import { makeGhStub } from "./support/ghStub.js";
import { installMurStub } from "./support/murStub.js";
import { freshDir, prove, removeMade, section } from "./support/prove.js";
import { PACKAGE, boards, installOnly, world, write, type World } from "./support/rustSdlcGithub.js";

installOnly("true", "false");

/** A contract table with these rows: id, kind, criterion, how to observe, pass when. */
function contract(...rows: [string, string, string, string, string][]): string {
  return ["# Contract", "", "| id | kind | criterion | how to observe | pass when |", "|---|---|---|---|---|", ...rows.map((r) => `| ${r.join(" | ")} |`), ""].join("\n");
}
const CI_ROW: [string, string, string, string, string] = ["C1", "ci", "a node test keeps HTML comments out of docs/llms.txt", "ci: check `test` shows `llms ok`", "the check succeeds and its log shows that line"];
const HOST_ROW: [string, string, string, string, string] = ["C2", "host", "it runs on macOS", "scenario (run by the operator on macOS): run `tally --help`", "the exit code is 0"];
const KEEP_ROW: [string, string, string, string, string] = ["C3", "keep", "--help prints the usage", "scenario: run `tally --help`", "stdout starts with `usage: tally`"];

const setContract = (w: World, text: string): void => write(path.join(w.clone, ".transit", "contract.md"), text);

/** GitHub shows one Actions run of `sha` holding these jobs; a job named in `logs` has that log. */
function ci(w: World, sha: string, jobs: { name: string; conclusion: string | null; log?: string }[], runDone = jobs.every((j) => j.conclusion !== null)): void {
  w.github.update((s: GithubState) => {
    const failed = jobs.some((j) => j.conclusion === "failure");
    s.runs = [{ id: 7, name: "ci", head_sha: sha, status: runDone ? "completed" : "in_progress", conclusion: runDone ? (failed ? "failure" : "success") : null }];
    s.jobs = { "7": jobs.map((j, i) => ({ id: 70 + i, name: j.name, status: j.conclusion === null ? "in_progress" : "completed", conclusion: j.conclusion })) };
    s.logs = Object.fromEntries(jobs.flatMap((j, i) => (j.log === undefined ? [] : [[String(70 + i), j.log]])));
  });
}

/** A world whose card has the `ci` contract and an open pull request. */
async function shipped(name: string, opts: Parameters<typeof world>[1] = {}): Promise<World> {
  const w = world(name, opts);
  setContract(w, contract(CI_ROW, KEEP_ROW));
  const r = await w.ship();
  assert.equal(r.code, 0, r.err);
  return w;
}

describe("a ci criterion at Ship", { concurrency: 8 }, () => {
  test("the merge waits for the named check, proves it from its log, and the card leaves Ship once merged", async () => {
    const w = await shipped("happy", { suite: "local" });
    assert.equal(w.github.calls("pr_merge").length, 0, "the apply merges nothing before CI proved C1");
    assert.match(w.notes().at(-1)!, /^Ship: pull request #1 waits for CI check\(s\) `test`, which prove C1; the check merges it when they have\.$/);

    ci(w, w.head(), [{ name: "test", conclusion: null }]);
    let r = await w.check();
    assert.equal(r.code, 1, r.err);
    assert.equal(w.github.calls("pr_merge").length, 0);

    ci(w, w.head(), [{ name: "test", conclusion: "success", log: "running 1 test\nok 1 - llms ok\n" }]);
    r = await w.check();
    assert.equal(r.code, 1, r.err);
    const merges = w.github.calls("pr_merge");
    assert.equal(merges.length, 1);
    assert.equal(merges[0].input.expected_head_sha, w.head());
    assert.ok(w.notes().some((n) => /^Ship: CI proved C1: check `test` succeeded on [0-9a-f]{7} and its log shows `llms ok`\.$/.test(n)), w.notes().join("\n"));
    assert.equal(w.github.state().prs[0].merged, true);

    const lists = w.github.calls("run_list").length;
    r = await w.check();
    assert.equal(r.code, 0, r.err);
    assert.equal(w.github.calls("run_list").length, lists, "a proved head is not asked about again");
    w.clean();
  });

  test("a check that did not run, was skipped, or ran without the line stops the card for a person", async () => {
    const stops: [string, { name: string; conclusion: string | null; log?: string }[], RegExp][] = [
      ["absent", [{ name: "lint", conclusion: "success" }], /check `test` did not run on pull request #1: C1 is unproven\. The jobs that ran: lint/],
      ["skipped", [{ name: "test", conclusion: "skipped" }], /check `test` was skipped: C1 did not run/],
      ["no-line", [{ name: "test", conclusion: "success", log: "ok 1 - something else\n" }], /check `test` passed but its log does not show `llms ok`: C1 did not run what it claims/],
    ];
    await Promise.all(
      stops.map(async ([name, jobs, said]) => {
        const w = await shipped(`stop-${name}`);
        ci(w, w.head(), jobs);
        const r = await w.check();
        assert.equal(r.code, 2, `${name}: ${r.err}`);
        assert.match(r.err, said, name);
        assert.equal(w.github.calls("pr_merge").length, 0, name);
        w.clean();
      }),
    );
  });

  test("no CI run at all waits four checks and stops at the fifth", async () => {
    const w = await shipped("no-run", { suite: "local" });
    const notes = w.notes().length;
    for (let i = 1; i <= 4; i++) {
      const r = await w.check();
      assert.equal(r.code, 1, `check ${i}: ${r.err}`);
    }
    assert.equal(w.notes().length, notes, "the apply's note already named the check, so waiting adds none");
    const r = await w.check();
    assert.equal(r.code, 2, r.err);
    assert.match(r.err, /no CI run for commit [0-9a-f]{7} of pull request #1 after ten minutes: C1 \(check `test`\) is unproven/);
    assert.equal(w.github.calls("pr_merge").length, 0);
    w.clean();
  });

  test("a failed check goes back to Build with its log", async () => {
    const w = await shipped("failed", { suite: "local" });
    ci(w, w.head(), [{ name: "test", conclusion: "failure", log: "not ok 1 - llms ok\ntest result: FAILED. 0 passed; 1 failed\n" }]);
    const r = await w.check();
    assert.equal(r.code, 1, r.err);
    assert.deepEqual(w.moves(), ["c1 Build"]);
    assert.match(fs.readFileSync(path.join(w.clone, ".transit", "ci-failure.log"), "utf8"), /test result: FAILED/);
    assert.equal(w.github.calls("pr_merge").length, 0);
    w.clean();
  });

  test("a pull request the owner merged before CI proved it stops at Ship until the check holds", async () => {
    const w = await shipped("owner-early", { merge: "owner" });
    assert.match(w.notes().at(-1)!, /^WAITING FOR THE OWNER: merge pull request #1 .* Merge it only after CI check\(s\) `test` passed: they prove C1\.$/);
    const head = w.head();
    w.github.update((s) => Object.assign(s.prs[0], { state: "closed", merged: true, merged_at: new Date().toISOString(), head_sha: head }));
    ci(w, head, [{ name: "lint", conclusion: "success" }]);
    let r = await w.check();
    assert.equal(r.code, 2, r.err);
    assert.match(r.err, /pull request #1 was merged before CI proved what it claims: check `test` did not run/);
    assert.deepEqual(w.moves(), []);

    ci(w, head, [{ name: "test", conclusion: "failure", log: "test result: FAILED\n" }]);
    r = await w.check();
    assert.equal(r.code, 2, r.err);
    assert.match(r.err, /check `test` ended failure on pull request #1, which is merged: C1 failed/);
    assert.deepEqual(w.moves(), [], "a merged card is never sent back");

    ci(w, head, [{ name: "test", conclusion: "success", log: "ok 1 - llms ok\n" }]);
    r = await w.check();
    assert.equal(r.code, 0, r.err);
    assert.equal(w.github.calls("pr_merge").length, 0);
    w.clean();
  });

  test("a contract without a ci row ships as before: no CI question, and the body says the capsules ran everything", async () => {
    const w = world("no-ci", { suite: "local" });
    setContract(w, contract(KEEP_ROW));
    const r = await w.ship();
    assert.equal(r.code, 0, r.err);
    assert.equal(w.github.calls("pr_merge").length, 1);
    assert.equal(w.github.calls("run_list").length, 0);
    assert.equal(w.github.calls("run_jobs").length, 0);
    const body = w.github.state().prs[0].body;
    assert.match(body, /^### Not run by the capsules\n\nThe capsules ran every criterion\.$/m);
    w.clean();
  });

  test("the pull request body lists the ci and host criteria and what proves each", async () => {
    const w = world("body", { suite: "local" });
    setContract(w, contract(CI_ROW, HOST_ROW, KEEP_ROW));
    assert.equal((await w.ship()).code, 0);
    const body = w.github.state().prs[0].body;
    assert.match(body, /^<!-- verification -->\n### Not run by the capsules\n\n\| id \| kind \| criterion \| proved by \|\n\|---\|---\|---\|---\|\n/m);
    assert.match(body, /^\| C1 \| ci \| a node test keeps HTML comments out of docs\/llms\.txt \| CI check `test`, whose log must show `llms ok`; the merge waits for it \|$/m);
    assert.match(body, /^\| C2 \| host \| it runs on macOS \| a person at Host; Verify judged the output they recorded \|$/m);
    assert.doesNotMatch(body, /^\| C3 /m);
    assert.match(body, /<!-- \/verification -->\n## Why\n\nBecause\.\n/);
    // A second Ship replaces the part instead of adding another.
    assert.equal((await w.ship()).code, 0);
    assert.equal(w.github.state().prs[0].body.split("### Not run by the capsules").length, 2);
    w.clean();
  });
});

describe("Route's view of a ci criterion", { concurrency: 4 }, () => {
  const workflow = "name: ci\non:\n  pull_request:\njobs:\n  test:\n    name: test\n    runs-on: ubuntu-latest\n    steps:\n      - run: cargo test\n";
  const malformed: [string, string, string, string, string] = ["C4", "ci", "it is checked", "ci: run the node tests", "they pass"];
  const elsewhere: [string, string, string, string, string] = ["C5", "ci", "the docs build", "ci: check `docs (ubuntu-latest)` shows `built`", "the check succeeds"];
  const refusals = async (w: World): Promise<string[]> => {
    const r = await w.lib('rs_ci_refusals "$RS_CONTRACT"');
    assert.equal(r.code, 0, r.err);
    return r.out.split("\n").filter(Boolean);
  };

  test("rs_ci_rows reads the check and the line, and leaves both empty for a cell without the shape", async () => {
    const w = world("rows");
    setContract(w, contract(CI_ROW, KEEP_ROW, malformed, elsewhere));
    const r = await w.lib('rs_ci_rows "$RS_CONTRACT"; rs_ci_rows "$RS_CONTRACT.none"');
    assert.equal(r.out, "C1\ttest\tllms ok\nC4\t\t\nC5\tdocs (ubuntu-latest)\tbuilt\n");
  });

  test("a check a workflow names holds, a malformed cell and an unnamed check are refused, and no workflow refuses every row", async () => {
    const w = world("refusals");
    setContract(w, contract(CI_ROW, KEEP_ROW));
    assert.deepEqual(await refusals(w), [`C1 names CI check \`test\`, but .github/workflows/ holds no workflow, so no CI check runs it. Name a check that runs it on pull requests, or make the criterion host.`]);

    write(path.join(w.clone, ".github", "workflows", "ci.yml"), workflow);
    assert.deepEqual(await refusals(w), []);

    setContract(w, contract(CI_ROW, malformed, elsewhere));
    const said = await refusals(w);
    assert.equal(said.length, 2, said.join("\n"));
    assert.match(said[0], /^C4 is a ci criterion, but its how to observe is not ci: check `<name>` shows `<text>`.* Name a check that runs it on pull requests, or make the criterion host\.$/);
    assert.equal(said[1], "C5 names CI check `docs (ubuntu-latest)`, which no file under .github/workflows/ names. Name a check that runs it on pull requests, or make the criterion host.");

    // A matrix job is named in the workflow without its values.
    write(path.join(w.clone, ".github", "workflows", "docs.yaml"), "jobs:\n  docs:\n    name: docs\n");
    assert.equal((await refusals(w)).length, 1);

    fs.rmSync(path.join(w.clone, ".github"), { recursive: true });
    assert.deepEqual((await refusals(w)).map((l) => l.slice(0, 2)), ["C1", "C4", "C5"]);
  });

  test("route.sh refuses next to the guard refusal, and a ci row does not raise the review track", () => {
    const route = fs.readFileSync(path.join(PACKAGE, "scripts", "route.sh"), "utf8");
    const guard = route.indexOf('refuse "These test (guard) commands');
    const ci = route.indexOf('ref="$(rs_ci_refusals "$RS_CONTRACT")"');
    assert.ok(guard > 0 && ci > guard && ci < route.indexOf("rs_manifest_now >"), "the ci refusal comes after the guard refusal and before the seal");
    assert.match(route, /\[ -z "\$ref" \] \|\| refuse "\$ref"/);
    assert.match(route, /grep -qxE 'host\|perf'/);
  });
});

/** The texts wrap, so a fact is matched with every run of white space as one space. */
const flat = (text: string): string => text.replace(/\s+/g, " ");
/** An installed capsule's instructions.md, of set1-process: check-manifests.sh proves the two sets' copies the same. */
const installed = (role: string): string => flat(fs.readFileSync(path.join(boards.true, ".nexus", "transit", "capsules", "set1-process", role, "instructions.md"), "utf8"));

describe("the installed instructions", () => {
  test("Plan writes a behaviour it cannot run as ci or host, never as a search of its source", async () => {
    const planner = installed("planner");
    assert.match(planner, /`ci` \(a behaviour that needs a program no capsule has[^)]*proved by a named check of the pull request's CI: Ship waits for that check, and the card does not finish without it\)/);
    assert.match(planner, /`` ci: check `<name>` shows `<text>` ``[^.]*the job's name as GitHub shows it[^.]*\./);
    assert.match(planner, /a line that job's log prints only when this test ran and passed/);
    assert.match(planner, /observed by running it\. Never by searching or reading its source because a program is missing/);
    assert.match(planner, /run it with what Verify has[^;]*; else make it `ci`, when a workflow under `\.github\/workflows\/` runs it on pull requests \(read the workflow to name the job\); else make it `host`/);
    assert.doesNotMatch(planner, /Do not make it `host` for that reason/);
    assert.doesNotMatch(planner, /leave it to CI and say so in `plan\.md`/);
    assert.match(planner, /A `ci` criterion is not one: it names one check and the line one test prints in it/);
    assert.match(planner, /a program no capsule has, such as `node` or `npm`, when no CI check runs it on pull requests/);
    // Pinned by the verifyLimits test too: they stay.
    assert.match(planner, /\| Its programs \| `bash`/);
    assert.match(planner, /It has no `git`, `diff`, `node`, `npm`, `gh`, `curl` or `mur`\./);
  });

  test("Verify neither runs nor stands in for a ci criterion, and rejects a source search for behaviour", async () => {
    const verifier = installed("verifier");
    assert.match(verifier, /Do not run it and do not stand in for it: no search of the source, no reading of the test\. Its outcome is CI, and its trunk and this-change cells say `not run here: check <name>`/);
    assert.match(verifier, /When you can run it with your own programs, it is not a `ci` criterion: reject, `Track: Plan`/);
    assert.match(verifier, /whose `how to observe` only reads or searches source cannot pass[^.]*\. Mark it FAIL and reject, `Track: Plan`, saying it must be run: by you, by CI \(kind `ci`\) or by a person \(kind `host`\)/);
    assert.match(verifier, /not when the card's request asks what something does|It is not right when the card's request asks what something does/);
    assert.match(verifier, /PASS, NOTE, CI, FAIL or CANNOT TELL/);
    assert.match(verifier, /When no criterion is PASS or CI, nothing was shown: reject, `Track: Plan`/);
    assert.match(verifier, /every criterion is PASS, NOTE or CI, at least one is PASS or CI/);

    const { preset } = await loadPreset(path.join(boards.true, ".nexus", "transit", "preset.yaml"));
    const intent = (stage: string): string => {
      const work = preset.stages.find((s) => s.name === stage)!.work;
      assert.ok(work.kind === "single" && work.executor.type === "roster");
      return flat(work.executor.stageIntent ?? "");
    };
    const verify = intent("Verify");
    assert.match(verify, /A ci criterion is run by the pull request's CI after you: do not run it or stand in for it, and give it the outcome CI; one you could run yourself is rejected with Track: Plan/);
    assert.match(verify, /only a source search or read observes is rejected with Track: Plan/);
    assert.match(verify, /every criterion is PASS, NOTE or CI, and at least one is PASS or CI/);
    const plan = intent("Plan");
    assert.match(plan, /A behaviour that needs a program no capsule has is kind ci, naming the CI check that runs it[^;]*, or kind host when no CI check runs it; never a search of its source/);
  });

  test("Build builds for a ci criterion and hears of its failure; Review hands none over", () => {
    assert.match(installed("builder"), /Criteria of kind `ci` run in the pull request's CI, not here: build the code and the test for them anyway\. When that check fails, its log comes back to you as `\.transit\/ci-failure\.log`/);
    assert.match(installed("reviewer"), /A criterion of kind `ci` is not handed over: a check of the pull request's CI proves it, and Ship waits for that check before the merge/);
  });
});

test("the steered cards: a ci criterion goes on to Observe, a source search goes back to Plan", async () => {
  const saved = { ...process.env };
  const mur = installMurStub({ murVersion: "99.0.0" });
  const gh = makeGhStub();
  try {
    const machine = freshDir("nexus-ci-criteria-machine-");
    process.env.PATH = `${path.dirname(mur.bin)}:${gh.dir}:/usr/bin:/bin`;
    process.env.HOME = freshDir("nexus-ci-criteria-home-");
    process.env.TMPDIR = freshDir("nexus-ci-criteria-tmp-");
    fs.mkdirSync(path.join(machine, "rustup", "toolchains"), { recursive: true });
    fs.mkdirSync(path.join(machine, "cargo"));
    const sets = {
      rustup_home: path.join(machine, "rustup"),
      cargo_home: path.join(machine, "cargo"),
      vendor_dir: path.join(machine, "vendor"),
      verify_dir: path.join(machine, "verify"),
      github_repo: "example/tally",
      trunk: "main",
    };
    const copy = path.join(freshDir("nexus-ci-criteria-pkg-"), "preset-runtime-rust-sdlc");
    fs.cpSync(PACKAGE, copy, { recursive: true });
    const cards = path.join(copy, "proving", "cards");
    const keep = ["verify-ci-criterion.toml", "verify-rejects-source-search.toml"];
    for (const card of fs.readdirSync(cards)) if (!keep.includes(card)) fs.rmSync(path.join(cards, card));
    const run = await prove(path.dirname(copy), [copy, ...Object.entries(sets).flatMap(([k, v]) => ["--set", `${k}=${v}`])]);
    assert.equal(run.code, 0, run.out + run.err);
    const canaries = section(run.out, "canaries\n").join("\n");
    assert.match(canaries, /^ {2}met +verify-ci-criterion +card \d+ +ended Observe idle$/m);
    assert.match(canaries, /^ {2}met +verify-rejects-source-search +card \d+ +ended Route awaiting$/m);
    assert.match(run.out, /^ {2}exercised +Verify rejected → Plan \(to_chosen, back\) +taken 1$/m);
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
    mur.restore();
    fs.rmSync(gh.dir, { recursive: true, force: true });
    removeMade();
  }
});

test("the proving kit's control card applies its change and names a check its workflow runs", () => {
  const kit = path.join(PACKAGE, "proving");
  const project = freshDir("nexus-ci-criteria-project-");
  fs.cpSync(path.join(kit, "project"), project, { recursive: true });
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: project, encoding: "utf8" });
  git("init", "-q", "-b", "main");
  git("apply", path.join(kit, "fixtures", "build-llms-test.diff"));
  assert.doesNotMatch(fs.readFileSync(path.join(project, "docs", "llms.txt"), "utf8"), /<!--/);
  assert.match(fs.readFileSync(path.join(project, "tests", "llms.test.mjs"), "utf8"), /test\("llms\.txt has no HTML comments"/);
  const workflow = fs.readFileSync(path.join(project, ".github", "workflows", "ci.yml"), "utf8");
  assert.match(workflow, /^name: ci$/m);
  assert.match(workflow, /^ {4}name: test$/m);
  assert.match(workflow, /cargo test/);
  assert.match(workflow, /node --test/);
  removeMade();
});

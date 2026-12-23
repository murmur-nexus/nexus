// 285a527a: a CI failure the card's change cannot have caused leaves the card at Ship for the owner: Ship reruns it once, says
// on the card why it looks unrelated and what the owner can do, and each of the three choices works. Anything related or in
// doubt goes back to Build. S9 and S10 are in unrelatedCiDoubt, S12 in ciFailures; ciCriteria, github and githubChecks hold
// S6 and S11.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { CARD_TEST, cargo, ciFails, crates, failureLog, goesToBuild, nextest, shippedAndFailed, stamped, touch, waiting, waits } from "./support/rustSdlcCi.js";
import { bash, checkRun, git, moveTrunk, passed, write, type World } from "./support/rustSdlcGithub.js";

const HEAD = String.raw`[0-9a-f]{7}`;
const hasLog = (w: World): boolean => fs.existsSync(path.join(w.clone, ".transit", "ci-failure.log"));
const rerunPasses = (w: World): void =>
  w.github.update((s) => {
    passed(s);
    Object.assign(s.runs[0], { status: "completed", conclusion: "success" });
  });
const CI_ROW = "| id | kind | criterion | how to observe | pass when |\n|---|---|---|---|---|\n| C1 | ci | it holds | ci: check `suite` shows `llms ok` | it succeeds |\n";
const ownerMerges = (w: World): void => w.github.update((s) => void Object.assign(s.prs[0], { state: "closed", merged: true, merged_at: new Date().toISOString(), head_sha: w.head() }));

describe("a CI failure at Ship", { concurrency: 8 }, () => {
  test("S1: an unrelated failure is rerun once and then waits for the owner, with one line on the card", async () => {
    const w = await shippedAndFailed(crates("s1"));
    let r = await w.check();
    assert.deepEqual([r.code, r.err], [1, ""]);
    assert.equal(w.github.calls("run_rerun_failed").length, 1);
    assert.equal(w.notes().at(-1), "Ship: CI failed on pull request #1 in runtime guest::refuses, which this change cannot have caused; rerunning the failed jobs once.");
    assert.deepEqual(waits(w), []);

    ciFails(w, w.head(), { 5: [{ id: 21, name: "suite", log: nextest("runtime guest::refuses") }] });
    const notes = w.notes().length;
    r = await w.check();
    assert.deepEqual([r.code, r.err], [2, "CI failed on pull request #1 and this change cannot have caused it (check `suite`: runtime guest::refuses): rerun the failed jobs, merge the pull request, or send the card back to Build; the card's log says how\n"]);
    assert.equal(w.notes().length, notes + 1);
    assert.equal(
      w.notes().at(-1),
      `WAITING FOR THE OWNER: CI failed on pull request #1 at ${w.head().slice(0, 7)} after one rerun, and this change cannot have caused it. Check \`suite\`: runtime guest::refuses, in a crate this change does not reach (it reaches cli). You can rerun the failed jobs on GitHub, merge the pull request as it is, or send the card back: nexus transit mv 1 Build --reason "<why>" (the failing log is in .transit/ci-failure.log).`,
    );
    assert.deepEqual(w.moves(), []);
    assert.equal(w.github.calls("pr_merge").length, 0);
    assert.equal(w.github.calls("run_rerun_failed").length, 1);
    assert.deepEqual(w.github.calls("run_list").filter((c) => c.input.head_sha !== w.head()), [], "the trunk is not asked when the reach settles every item");
    w.clean();
  });

  test("S1: the line names three items at most, a check that names no test, and why a rerun was refused", async () => {
    const w = crates("s1-words");
    assert.equal((await w.ship()).code, 0);
    const tests = ["a", "b", "c", "d", "e"].map((t) => `runtime guest::${t}`);
    ciFails(w, w.head(), { 5: [{ id: 11, name: "suite", log: nextest(...tests) }], 6: [{ id: 12, name: "cargo-test", log: stamped("the runner has received a shutdown signal") }] });
    w.github.update((s) => void (s.may.actionsWrite = false));
    const r = await w.check();
    assert.equal(r.code, 2, r.err);
    assert.match(r.err, /\(check `suite`: runtime guest::a; runtime guest::b; runtime guest::c and 2 more\)/);
    assert.equal(waits(w).length, 1);
    assert.match(waits(w)[0], new RegExp(`at ${HEAD} \\(the failed jobs could not be rerun: run_rerun_failed: .*\\), and this change cannot have caused it\\. Check \`suite\`: runtime guest::a, in a crate this change does not reach \\(it reaches cli\\); runtime guest::b, in a crate this change does not reach; runtime guest::c, in a crate this change does not reach and 2 more\\. Check \`cargo-test\` failed too and names no test\\. You can rerun`));
    assert.deepEqual(w.moves(), []);
    assert.equal(fs.existsSync(w.seal("c1.ci.rerun")), false);
    w.clean();
  });

  test("S2: a failure in a crate the touch list names goes to Build", async () => {
    const w = await shippedAndFailed(crates("s2"));
    touch(w, [CARD_TEST, "crates/runtime/src/lib.rs"]);
    await goesToBuild(w, "touch list");
  });

  for (const kind of [null, "dev"] as const) {
    test(`S3: a failure in a crate that depends on the changed one goes to Build (${kind ?? "normal"} dependency)`, async () => {
      const w = crates(`s3-${kind}`, {}, { "crates/runtime/src/lib.rs": "pub fn guest() { panic!() }\n" });
      cargo(w, { runtime: [], cli: ["runtime"] }, kind);
      await shippedAndFailed(w, "cli::help prints");
      await goesToBuild(w, String(kind));
    });
  }

  test("S4: the owner merges the waiting pull request and the card finishes", async () => {
    const w = await waiting(crates("s4"));
    ownerMerges(w);
    const r = await w.check();
    assert.deepEqual([r.code, r.out], [0, "merged: pull request #1\n"], r.err);
    assert.deepEqual(w.moves(), []);
    w.clean();
  });

  test("S5: a failed check of a ci criterion waits too, and a merge finishes the card without calling it proved", async () => {
    const w = crates("s5", { suite: "local" });
    write(path.join(w.clone, ".transit", "contract.md"), CI_ROW);
    await waiting(w);
    assert.match(waits(w)[0], / C1 is not proven: merging finishes the card without that proof\. You can rerun/);
    assert.equal(w.github.calls("pr_merge").length, 0);
    ownerMerges(w);
    const r = await w.check();
    assert.deepEqual([r.code, r.out], [0, "merged: pull request #1\n"], r.err);
    assert.equal(w.notes().at(-1), "Ship: the owner merged pull request #1 while it waited for them, so the card finishes. C1 was not proven by CI: check `suite` ended failure on pull request #1, which is merged: C1 failed.");
    assert.ok(!w.notes().some((n) => n.includes("CI proved")), w.notes().join("\n"));
    assert.equal(fs.existsSync(w.seal("c1.ci.proven")), false);
    w.clean();
  });

  test("S7: the owner's rerun passes and the board goes on to the merge", async () => {
    const w = await waiting(crates("s7-pass"));
    rerunPasses(w);
    assert.equal((await w.check()).code, 1);
    assert.equal(w.github.state().prs[0].merged, true);
    const r = await w.check();
    assert.deepEqual([r.code, r.out], [0, "merged: pull request #1\n"], r.err);
    w.clean();
  });

  test("S7: the owner's rerun fails the same way: one more line, and none while nothing changes", async () => {
    const w = await waiting(crates("s7-fail"));
    ciFails(w, w.head(), { 5: [{ id: 31, name: "suite", log: nextest("runtime guest::refuses") }] });
    const first = await w.check();
    assert.equal(first.code, 2, first.err);
    assert.equal(waits(w).length, 2);
    const notes = w.notes().length;
    const logs = w.github.calls("job_log").length;
    for (let i = 0; i < 3; i++) assert.deepEqual(await w.check(), first);
    assert.equal(w.notes().length, notes);
    assert.equal(w.github.calls("job_log").length, logs, "a failure the owner has is not read again");
    assert.equal(w.github.calls("run_rerun_failed").length, 1);
    assert.deepEqual(w.moves(), []);
    w.clean();
  });

  test("S7: a failure that is over leaves no log for a later send-back", async () => {
    const gone = async (w: World, why: string): Promise<void> => {
      assert.equal(hasLog(w), false, why);
      assert.equal(fs.existsSync(w.seal("c1.ci.owner")), false, why);
      const r = await w.reverse();
      assert.equal(r.code, 0, r.err);
      assert.equal(hasLog(w), false, why);
      w.clean();
    };
    await Promise.all([
      (async () => {
        const w = await waiting(crates("s7-over", { merge: "owner" }));
        // The rerun is pending: a merge now must still finish the card, and a send-back must still take the log.
        w.github.update((s) => {
          s.checks = { "*": [checkRun("suite", null)] };
          Object.assign(s.runs[0], { status: "in_progress", conclusion: null });
        });
        assert.equal((await w.check()).code, 1);
        assert.deepEqual([hasLog(w), fs.existsSync(w.seal("c1.ci.owner"))], [true, true]);
        rerunPasses(w);
        const r = await w.check();
        assert.equal(r.code, 1, r.err);
        assert.equal(w.github.state().prs[0].state, "open");
        await gone(w, "full_suite=ci");
      })(),
      (async () => {
        const w = crates("s7-over-local", { merge: "owner", suite: "local" });
        write(path.join(w.clone, ".transit", "contract.md"), CI_ROW);
        await waiting(w);
        rerunPasses(w);
        w.github.update((s) => {
          s.jobs["5"] = [{ id: 31, name: "suite", status: "completed", conclusion: "success" }];
          s.logs["31"] = "llms ok\n";
        });
        const r = await w.check();
        assert.equal(r.code, 1, r.err);
        assert.equal(fs.existsSync(w.seal("c1.ci.proven")), true);
        await gone(w, "the ci criterion is proven");
      })(),
      (async () => {
        const w = await waiting(crates("s7-over-merged", { merge: "owner" }));
        rerunPasses(w);
        ownerMerges(w);
        for (let i = 0; i < 2; i++) assert.equal((await w.check()).code, 0);
        assert.equal(hasLog(w), false, "merged before a check saw the pass");
        w.clean();
      })(),
      (async () => {
        const w = await waiting(crates("s7-over-rebased", { merge: "owner" }));
        const [old, tip] = [w.head(), moveTrunk(w, "docs/elsewhere.txt")];
        w.github.update((s) => {
          s.checks = { [old]: s.checks["*"], "*": [checkRun("suite", null)] };
          s.prs[0].mergeable_state = "behind";
        });
        const r = await w.check();
        assert.equal(r.code, 1, r.err);
        assert.notEqual(w.head(), old);
        assert.equal(git(w.clone, ["merge-base", "HEAD", "origin/main"]), tip);
        await gone(w, "a rebase pushed a new head");
      })(),
    ]);
  });

  test("S7: a rerun that fails in the changed crate goes to Build with its own log, and the wait is over", async () => {
    const w = await waiting(crates("s7-related"));
    ciFails(w, w.head(), { 5: [{ id: 31, name: "suite", log: nextest("cli::help prints") }] });
    const r = await w.check();
    assert.equal(r.code, 1, r.err);
    assert.deepEqual(w.moves(), ["c1 Build"]);
    assert.match(failureLog(w), /^CI failed on pull request #1 at commit [0-9a-f]{40} \(fix attempt 1 of 3\)\.\n== job 31\n/);
    assert.equal(fs.existsSync(w.seal("c1.ci.owner")), false);
    w.clean();
  });

  test("S8: a card sent back takes the log along, uses no fix attempt, and ships as a new pull request", async () => {
    const w = await waiting(crates("s8"));
    const log = failureLog(w);
    assert.ok(log.startsWith(`CI failed on pull request #1 at commit ${w.head()}. Ship judged that this change did not cause it and left the card with the owner. If you read this, the owner sent the card back to Build: fix what the log shows where its cause is, and report blocked only when you cannot.\n== job 21\n`), log);
    assert.match(log, /FAIL \[ +0\.007s\] \(2\/2\) runtime guest::refuses/);
    for (const f of ["c1.ci.tries", "c1.ci.keeppr", "c1.ci.sent"]) assert.equal(fs.existsSync(w.seal(f)), false, f);
    let r = await w.reverse();
    assert.equal(r.code, 0, r.err);
    assert.equal(w.github.state().prs[0].state, "closed");
    assert.equal(failureLog(w), log);
    r = await w.ship();
    assert.equal(r.code, 0, r.err);
    assert.deepEqual(w.github.state().prs.map((p) => [p.number, p.state]), [[1, "closed"], [2, "open"]]);
    assert.equal(fs.existsSync(w.seal("c1.ci.owner")), false);
    assert.equal(hasLog(w), false, "the failure of the closed pull request does not outlive the next Ship");
    w.clean();
  });

  test("S8: Route removes the log of an earlier round", async () => {
    const w = await waiting(crates("s8-route"));
    const r = await bash([path.join(w.clone, ".transit", "route.sh")], w.clone, { ...w.env, RSDLC_BOARD: w.board });
    assert.equal(r.code, 99, "the world has no contract, so Route refuses after it cleaned up");
    assert.equal(fs.existsSync(path.join(w.clone, ".transit", "ci-failure.log")), false);
  });
});

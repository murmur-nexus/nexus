// 26c10781: what preset-runtime-rust-sdlc asks GitHub before it merges, with no `gh` on the host: the CI verdict, the trunk, the
// seal and the merge queue (S7). S1 to S6 are in transitPresets.rustSdlc.github.test.ts, S8 and S9 in .githubPreflight.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import type { Check, GithubState } from "./support/murToolGithub.js";
import { CO_AUTHOR, checkRun, commit, git, moveTrunk, passed, world, write } from "./support/rustSdlcGithub.js";

const status = (conclusion: string | null): Check => ({ name: "cla", kind: "status", status: conclusion ? "completed" : "pending", conclusion });
const forbidden = "GitHub answered HTTP 403: Resource not accessible by personal access token";

/** A world with an open pull request, whose GitHub shows only the CI that `set` gives it. */
async function ciWorld(name: string) {
  const w = world(name);
  assert.equal((await w.ship()).code, 0);
  const sha = w.head();
  const run = (id: number, conclusion: string | null) => ({ id, name: "ci", head_sha: sha, status: conclusion ? "completed" : "in_progress", conclusion });
  return {
    w,
    sha,
    run,
    /** Everything passed but one commit status. */
    hiddenFailure(s: GithubState): void {
      s.checks["*"] = [checkRun("a", "success"), status("failure")];
      s.runs = [run(1, "success")];
    },
    set(change: (s: GithubState) => void): void {
      w.github.update((s) => {
        Object.assign(s, { checks: {}, runs: [], runsTotal: null, lost: {} });
        Object.assign(s.may, { checks: true, statuses: true, actionsRead: true });
        change(s);
      });
    },
  };
}

// Each test has its own folders and waits on processes, so they run side by side.
describe("preset-runtime-rust-sdlc without gh", { concurrency: 8 }, () => {
test("S7: a trunk that moved in other files is merged onto when the repository does not ask for up-to-date branches", async () => {
  const w = world("s7-trunk");
  assert.equal((await w.ship()).code, 0);
  moveTrunk(w, "src/elsewhere.txt");
  w.github.update(passed);
  const before = w.head();
  const r = await w.check();
  assert.equal(r.code, 1, r.err);
  assert.equal(w.head(), before);
  assert.equal(w.github.state().prs[0].merged, true);
  assert.equal(fs.existsSync(path.join(w.dir, "proofs.log")), false);
  w.clean();
});

test("S7: a branch GitHub calls behind is rebased, proved again and pushed before any merge", async () => {
  const w = world("s7-behind");
  assert.equal((await w.ship()).code, 0);
  const tip = moveTrunk(w, "src/elsewhere.txt");
  w.github.update((s) => {
    passed(s);
    s.prs[0].mergeable_state = "behind";
  });
  const said = await w.lib("rs_merge_pr 1");
  assert.deepEqual([said.code, said.out], [1, "trunk moved and main requires an up-to-date branch: it is rebased and re-proved first\n"]);
  assert.equal(w.github.calls("pr_merge").length, 0);
  const r = await w.check();
  assert.equal(r.code, 1, r.err);
  assert.equal(git(w.clone, ["merge-base", "HEAD", "origin/main"]), tip);
  assert.equal(w.github.tip("transit/c1"), w.head());
  assert.equal(fs.readFileSync(path.join(w.dir, "proofs.log"), "utf8"), "gate.sh\nregress.sh\n");
  w.clean();
});

test("S7: a trunk that moved in a file the card changes is not merged onto, and a conflict needs a person", async () => {
  const w = world("s7-overlap");
  assert.equal((await w.ship()).code, 0);
  moveTrunk(w, "src/mine.txt");
  w.github.update(passed);
  const said = await w.lib("rs_merge_pr 1");
  assert.deepEqual([said.code, said.out], [1, "trunk moved in files this change also touches: it is re-proved on the new trunk first\n"]);
  const r = await w.check();
  assert.deepEqual([r.code, r.err], [2, "pull request #1 conflicts with main\n"]);
  assert.match(w.notes().at(-1)!, /nexus transit restart 1 Plan/);
  w.clean();
});

test("S7: a sealed file that is not what Plan sealed stops the push after a rebase", async () => {
  const w = world("s7-seal");
  assert.equal((await w.ship()).code, 0);
  moveTrunk(w, "src/elsewhere.txt");
  write(w.seal("c1.manifest"), `${"0".repeat(64)}  src/mine.txt\n`);
  w.github.update((s) => {
    passed(s);
    s.prs[0].mergeable_state = "behind";
  });
  const pushes = w.github.calls("push").length;
  const r = await w.check();
  assert.deepEqual([r.code, r.err], [2, "pull request #1 fails its proofs on the new main\n"]);
  assert.match(w.notes().at(-1)!, /protected file src\/mine\.txt changed since Plan sealed it/);
  assert.equal(w.github.calls("push").length, pushes);
  w.clean();
});

test("S7: what counts as passed, failed, pending and unreadable CI", async () => {
  const { w, sha, run, hiddenFailure, set } = await ciWorld("s7-ci");
  /** The state rs_ci_state prints, its stderr, and how often it listed the Actions runs. */
  const state = async (change: (s: GithubState) => void): Promise<[string, string, number]> => {
    set(change);
    const lists = w.github.calls("run_list").length;
    const r = await w.lib("rs_ci_state 1");
    return [r.out.trim(), r.err.trim(), w.github.calls("run_list").length - lists];
  };

  assert.deepEqual(await state(passed), ["success", "", 0]);
  assert.deepEqual(await state((s) => void (s.checks["*"] = [checkRun("a", "success"), checkRun("b", "skipped"), checkRun("c", "neutral"), status("success")])), ["success", "", 0]);
  assert.deepEqual(await state((s) => void (s.checks["*"] = [checkRun("a", "success"), checkRun("b", null)])), ["pending", "", 0]);
  assert.deepEqual(await state((s) => void (s.checks["*"] = [checkRun("a", "success"), status(null)])), ["pending", "", 0]);
  assert.deepEqual(await state((s) => void (s.checks["*"] = [checkRun("a", "success"), checkRun("b", "cancelled")])), ["failure", "", 0]);
  assert.deepEqual(await state(() => {}), ["none", "", 1]);
  // A passing status is all the pull request shows when the token cannot read check runs: the workflow run beside it failed.
  assert.deepEqual(await state((s) => {
    s.may.checks = false;
    s.checks["*"] = [status("success")];
    s.runs = [run(1, "failure")];
  }), ["failure", "", 1]);
  assert.deepEqual(await state((s) => {
    s.may.checks = false;
    s.checks["*"] = [status("success")];
    s.runs = [run(1, "success"), run(2, null)];
  }), ["pending", "", 1]);
  // GitHub shows the first 30 check runs; the failing one is further down.
  assert.deepEqual(await state((s) => {
    s.checks["*"] = [...Array.from({ length: 30 }, (_, i) => checkRun(`c${i}`, "success")), checkRun("late", "failure")];
    s.runs = [run(1, "failure")];
  }), ["failure", "", 1]);
  assert.deepEqual(await state((s) => void (s.may.actionsRead = false)), ["unknown", `run_list: ${forbidden} (upstream_forbidden)`, 1]);
  assert.deepEqual(await state((s) => {
    s.runs = [run(1, "success")];
    s.runsTotal = 101;
  }), ["unknown", `run_list: GitHub has 101 workflow runs for commit ${sha} and gives only 1`, 1]);

  const lostTo = (needs: string, why: string, kind: string) => ["unknown", `pr_view: ${why} (${kind}, needs ${needs})`, 0];
  const badGateway = { error_kind: "upstream_error", http_status: 502, message: "GitHub answered HTTP 502: Bad Gateway" };
  const limited = { error_kind: "rate_limited", http_status: 403, message: "GitHub answered HTTP 403: API rate limit exceeded" };
  // A status that cannot be read: no Actions run says that it failed.
  assert.deepEqual(await state((s) => {
    hiddenFailure(s);
    s.lost.statuses = badGateway;
  }), lostTo("Commit statuses: read", badGateway.message, "upstream_error"));
  // The check runs are lost too, in the way that alone would leave the decision to the Actions runs.
  assert.deepEqual(await state((s) => {
    hiddenFailure(s);
    Object.assign(s.may, { checks: false, statuses: false });
  }), lostTo("Commit statuses: read", forbidden, "upstream_forbidden"));
  // Check runs: only the refusal every fine-grained token gets on a private repository is decided by the Actions runs.
  const passing = (s: GithubState): void => {
    s.checks["*"] = [checkRun("a", "success"), status("success")];
    s.runs = [run(1, "success")];
  };
  for (const why of [badGateway, limited, { error_kind: "transport_error", message: "connection reset" }]) {
    assert.deepEqual(await state((s) => {
      passing(s);
      s.lost.checks = why;
    }), lostTo("Checks: read", why.message, why.error_kind));
  }
  assert.deepEqual(await state((s) => {
    passing(s);
    s.may.checks = false;
  }), ["success", "", 1]);
  w.clean();
});

test("S7: nothing merges on CI that is unreadable, absent or not for this commit", async () => {
  const { w, sha, run, hiddenFailure, set } = await ciWorld("s7-ci-merge");
  set((s) => {
    hiddenFailure(s);
    s.may.statuses = false;
  });
  let r = await w.check();
  assert.deepEqual([r.code, r.err], [3, `cannot read the checks of pull request #1: pr_view: ${forbidden} (upstream_forbidden, needs Commit statuses: read)\n`]);
  r = await w.lib("rs_merge_pr 1");
  assert.deepEqual([r.code, r.out], [1, `CI has not passed on pull request #1: pr_view: ${forbidden} (upstream_forbidden, needs Commit statuses: read)\n`]);
  assert.equal(w.github.calls("pr_merge").length, 0);
  set((s) => {
    s.runs = [run(1, "success")];
    s.runsTotal = 101;
  });
  r = await w.check();
  assert.deepEqual([r.code, r.err], [3, `cannot read the checks of pull request #1: run_list: GitHub has 101 workflow runs for commit ${sha} and gives only 1\n`]);
  set(() => {});
  for (let i = 1; i < 5; i++) assert.equal((await w.check()).code, 1);
  r = await w.check();
  assert.equal(r.code, 2);
  assert.match(r.err, /^pull request #1 has no CI check after ten minutes/);
  // HEAD is not what GitHub shows: CI has not run for it.
  set(passed);
  commit(w.clone, "src/mine.txt", "more\n");
  assert.equal((await w.lib("rs_ci_state 1")).out, "pending\n");
  assert.equal(w.github.calls("pr_merge").length, 0);
  w.clean();
});

test("S7: a CI failure with no sign of the code in it is rerun once, and then a person gets GitHub's reason", async () => {
  const w = world("s7-rerun");
  assert.equal((await w.ship()).code, 0);
  const sha = w.head();
  const fail = (s: GithubState): void => {
    s.checks = { "*": [checkRun("test", "failure")] };
    s.runs = [{ id: 5, name: "ci", head_sha: sha, status: "completed", conclusion: "failure" }];
    s.jobs = { 5: [{ id: 11, name: "test", status: "completed", conclusion: "failure" }] };
    s.logs = { 11: "the runner has received a shutdown signal\n" };
  };
  w.github.update(fail);
  assert.equal((await w.check()).code, 1);
  assert.equal(w.github.calls("run_rerun_failed").length, 1);
  assert.match(w.notes().at(-1)!, /rerunning the failed jobs once/);

  const host = "murmur refused the job log download from https://productionresultssa99.blob.core.windows.net: GitHub keeps job logs on that host, and it is not in this entry's network allow-list. Add https://productionresultssa99.blob.core.windows.net to the tool-github entry's capabilities.network.allow";
  w.github.update((s) => {
    fail(s);
    s.fail.push({ op: "job_log", error_kind: "log_host_not_allowed", message: host });
  });
  let r = await w.check();
  assert.equal(r.code, 2);
  assert.equal(r.err, `CI failed on pull request #1 and nothing in the log says the code did it (NO LOG of job 11: job_log: ${host} (log_host_not_allowed))\n`);
  assert.equal(w.github.calls("run_rerun_failed").length, 1);

  // A rerun GitHub refuses is in the message too.
  fs.rmSync(w.seal("c1.ci.rerun"));
  w.github.update((s) => {
    fail(s);
    s.may.actionsWrite = false;
  });
  r = await w.check();
  assert.equal(r.code, 2);
  assert.match(r.err, /\(the failed jobs could not be rerun: run_rerun_failed: GitHub answered HTTP 403: .* \(upstream_forbidden\)\)\n$/);
  assert.deepEqual(w.moves(), []);

  // Three fixes at most.
  w.github.update((s) => {
    fail(s);
    s.logs = { 11: "error[E0308]: mismatched types\n" };
  });
  write(w.seal("c1.ci.tries"), "3\n");
  r = await w.check();
  assert.deepEqual([r.code, r.err, w.moves()], [2, "CI still fails on pull request #1 after three fixes\n", []]);
  w.clean();
});

test("S7: a merge queue gets the pull request once, with the co-author line in its body, and being queued already is not a refusal", async () => {
  const w = world("s7-queue");
  w.github.update((s) => {
    s.queue = true;
    passed(s);
  });
  let r = await w.ship();
  assert.equal(r.code, 0, r.err);
  assert.match(w.notes().at(-1)!, /asked GitHub to merge pull request #1 \(squash\) from the host: queued in the merge queue\.$/);
  assert.deepEqual(w.github.state().queued, [1]);
  assert.ok(w.github.state().prs[0].body.endsWith(`\n\n${CO_AUTHOR}\n`));
  assert.equal(w.github.calls("pr_enqueue")[0].input.expected_head_sha, w.head());

  r = await w.check();
  assert.deepEqual([r.code, r.err], [1, ""]);
  assert.deepEqual(w.github.calls("pr_enqueue").map((c) => c.error_kind), [null, "not_mergeable"]);
  assert.equal(w.github.calls("pr_edit").length, 1, "the line is in the body already");
  assert.equal(fs.existsSync(w.seal("c1.toolfail.merge")), false);
  w.clean();
});

test("S7: a merge GitHub refuses waits for the owner, and stays with a person after the second check that finds it blocked", async () => {
  const w = world("s7-blocked", { suite: "local" });
  w.github.update(passed);
  assert.equal((await w.ship()).code, 0);
  assert.equal(w.github.state().prs[0].merged, true, "with no rule against it, Ship merges");

  const b = world("s7-blocked-2", { suite: "local" });
  b.github.update((s) => {
    passed(s);
    s.fail.push({ op: "pr_merge", error_kind: "not_mergeable", http_status: 405, message: "GitHub reports this pull request is not mergeable", github_message: "At least 1 approving review is required." });
  });
  assert.equal((await b.ship()).code, 0);
  assert.match(b.notes().at(-1)!, /could not be merged now \(pr_merge: GitHub reports this pull request is not mergeable: At least 1 approving review is required\. \(not_mergeable\)\)/);
  b.github.update((s) => {
    s.prs[0].mergeable_state = "blocked";
    s.prs[0].reviews = [{ user: "ann", state: "APPROVED" }, { user: "bo", state: "COMMENTED" }, { user: "ann", state: "CHANGES_REQUESTED" }];
  });
  const seen = b.github.calls("pr_view").length;
  assert.equal((await b.check()).code, 1);
  assert.equal(b.github.calls("pr_view").length, seen + 1, "one check reads the pull request once");
  assert.match(b.notes().at(-1)!, /^WAITING FOR THE OWNER: pull request #1 is verified but GitHub refuses the board's merge/);
  const r = await b.check();
  assert.deepEqual([r.code, r.err], [2, "pull request #1 stays blocked on GitHub and its checks are done: reviews: ann changes_requested, bo commented; commits without a verified signature: 1\n"]);
  b.clean();
});
});

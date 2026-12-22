// 26c10781: preset-runtime-rust-sdlc ships, checks, merges, closes and observes pull requests with no `gh` and no git login for
// GitHub on the host: its scripts run murmur/tool-github in the script capsule capsules/github. S7 is in
// transitPresets.rustSdlc.githubChecks.test.ts, S8 and S9 in .githubPreflight: together they come too near the time limit
// for a file.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { parse as parseYaml } from "yaml";

import type { GithubState } from "./support/murToolGithub.js";
import { CO_AUTHOR, ORIGIN, PACKAGE, TITLE, bash, boards, checkRun, commit, git, moveTrunk, passed, world, write, type Ran, type World } from "./support/rustSdlcGithub.js";

// Each test has its own folders and waits on processes, so they run side by side.
describe("preset-runtime-rust-sdlc without gh", { concurrency: 8 }, () => {
test("S1: a card's pull request is opened, its CI failure goes back to Build with the log, and the fix merges on the same pull request", async () => {
  const w = world("s1");
  let r = await w.ship();
  assert.equal(r.code, 0, r.err);
  let pr = w.github.state().prs[0];
  assert.equal(pr.title, `feat: ${TITLE}`);
  assert.equal(pr.body, fs.readFileSync(path.join(w.clone, ".transit", "pr-body.md"), "utf8"));
  assert.equal(w.github.tip("transit/c1"), w.head());
  assert.match(fs.readFileSync(w.env.TRANSIT_DELIVERABLES!, "utf8"), /^change https:\/\/github\.com\/example\/tally\/pull\/1$/m);
  assert.match(w.notes().at(-1)!, /waits for CI/);
  // mur install runs once for the board; every later run finds the tool.
  assert.equal(w.github.runs().filter((a) => a[0] === "install").length, 1);

  // CI is still running: nothing changes, and the pull request is read once.
  w.github.update((s) => void (s.checks = { "*": [checkRun("test", null)] }));
  let seen = w.github.calls().length;
  assert.deepEqual({ ...(await w.check()), out: "" }, { code: 1, out: "", err: "" });
  assert.deepEqual(w.github.calls().slice(seen).map((c) => c.op), ["fetch", "pr_list", "branch_view", "pr_view"]);

  const first = w.head();
  w.github.update((s) => {
    s.checks = { [first]: [checkRun("test", "failure")], "*": [checkRun("test", "success")] };
    s.runs = [{ id: 5, name: "ci", head_sha: first, status: "completed", conclusion: "failure" }];
    s.jobs = { 5: [{ id: 11, name: "test", status: "completed", conclusion: "failure" }, { id: 12, name: "lint", status: "completed", conclusion: "success" }] };
    s.logs = { 11: "running 1 test\n\x1b[1m\x1b[91mtest result: FAILED\x1b[0m. 0 passed; 1 failed\n" };
  });
  r = await w.check();
  assert.equal(r.code, 1, r.err);
  assert.deepEqual(w.moves(), ["c1 Build"]);
  const log = fs.readFileSync(path.join(w.clone, ".transit", "ci-failure.log"), "utf8");
  assert.match(log, new RegExp(`^CI failed on pull request #1 at commit ${first} \\(fix attempt 1 of 3\\)\\.\n== job 11\n`));
  assert.match(log, /^test result: FAILED\. 0 passed; 1 failed$/m);

  // The move runs Ship's reverse, which leaves the pull request open once.
  seen = w.github.calls().length;
  assert.equal(fs.existsSync(w.seal("c1.ci.keeppr")), true);
  assert.equal((await w.reverse()).code, 0);
  assert.equal(w.github.calls().length, seen);
  assert.equal(fs.existsSync(w.seal("c1.ci.keeppr")), false);

  commit(w.clone, "src/mine.txt", "fixed\n");
  write(path.join(w.clone, ".transit", "pr-body.md"), "## Why\n\nFixed.\n");
  r = await w.ship();
  assert.equal(r.code, 0, r.err);
  assert.equal(w.github.state().prs.length, 1);
  pr = w.github.state().prs[0];
  assert.equal(pr.head_sha, w.head());
  assert.notEqual(w.head(), first);
  assert.equal(pr.merged, true, "every check has passed, so Ship's own run asks for the merge");
  assert.equal(pr.body, "## Why\n\nFixed.\n");
  assert.equal(pr.merge_message, `## Why\n\nFixed.\n\n\n${CO_AUTHOR}\n`);
  assert.deepEqual(w.github.calls("pr_merge").map((c) => [c.input.method, c.input.expected_head_sha]), [["squash", w.head()]]);

  r = await w.check();
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out, "merged: pull request #1\n");
  // A rerun after the merge opens no second pull request.
  assert.equal((await w.ship()).code, 0);
  assert.equal(w.github.calls("pr_create").length, 1);
  assert.match(w.notes().at(-1)!, /#1 for this card is already merged/);
  w.clean();
});

test("S1: a clone that no longer holds the merged commit still finds its merge, through the pull request's head", async () => {
  const w = world("s1-head", { merge: "owner" });
  assert.equal((await w.ship()).code, 0);
  const mine = w.head();
  // Someone added a commit to the pull request before merging it.
  const other = path.join(w.dir, "other");
  git(w.dir, ["clone", "-q", "-b", "transit/c1", `file://${w.github.remote}`, other]);
  const theirs = commit(other, "src/theirs.txt", "x\n");
  git(other, ["push", "-q", "origin", "transit/c1"]);
  git(w.github.remote, ["update-ref", "refs/pull/1/head", theirs]);
  w.github.update((s) => void Object.assign(s.prs[0], { state: "closed", merged: true, merged_at: "2026-01-01T00:00:00Z", head_sha: theirs }));
  const r = await w.check();
  assert.equal(r.code, 0, r.err);
  assert.equal(w.head(), mine);
  assert.deepEqual(w.github.calls("fetch").at(-1)!.input.number, 1);
  w.clean();
});

test("S2: reverse closes the pull request and deletes its branch, and a failure says why and changes nothing more", async () => {
  const w = world("s2", { merge: "owner" });
  assert.equal((await w.ship()).code, 0);

  // Refused close: the reason is the one line on stderr, and Nexus leaves the card where it is.
  w.github.update((s) => void s.fail.push({ op: "pr_close", error_kind: "upstream_forbidden", http_status: 403, message: "GitHub answered HTTP 403: Resource not accessible by personal access token" }));
  let r = await w.reverse();
  assert.equal(r.code, 1);
  assert.equal(r.err, "pr_close: GitHub answered HTTP 403: Resource not accessible by personal access token (upstream_forbidden)\n");
  assert.equal(w.github.state().prs[0].state, "open");
  assert.notEqual(w.github.tip("transit/c1"), null);

  // The close succeeds and the delete does not: the next reverse still deletes the branch.
  w.github.update((s) => void s.fail.push({ op: "branch_delete", error_kind: "upstream_error", http_status: 422, message: "GitHub answered HTTP 422: Cannot delete protected branch" }));
  r = await w.reverse();
  assert.equal(r.code, 1);
  assert.equal(r.err, "branch_delete: GitHub answered HTTP 422: Cannot delete protected branch (upstream_error)\n");
  assert.equal(w.github.state().prs[0].state, "closed");
  assert.equal(w.github.state().prs[0].comments.at(-1)!.body, "Superseded: this change is being redone on the current trunk.");
  r = await w.reverse();
  assert.deepEqual(r, { code: 0, out: "", err: "" });
  assert.equal(w.github.tip("transit/c1"), null);
  assert.equal(w.github.calls("pr_close").length, 2);

  // Nothing left to close or delete.
  const seen = w.github.calls().length;
  assert.equal((await w.reverse()).code, 0);
  assert.deepEqual(w.github.calls().slice(seen).map((c) => c.op), ["pr_list", "branch_view"]);

  // The closed pull request is the board's own, so it is not "closed by a person": the check asks for one to be opened.
  r = await w.check();
  assert.equal(r.code, 3);
  assert.match(r.err, /^no pull request has head transit\/c1 into main/);

  // The restarted card opens its own.
  assert.equal((await w.ship()).code, 0);
  assert.deepEqual(w.github.state().prs.map((p) => [p.number, p.state]), [[1, "closed"], [2, "open"]]);

  w.github.update((s) => void s.fail.push({ op: "pr_list", error_kind: "not_found", http_status: 404, message: "GitHub answered HTTP 404: Not Found" }));
  r = await w.reverse();
  assert.deepEqual([r.code, r.err], [1, "pr_list: GitHub answered HTTP 404: Not Found (not_found)\n"]);
  w.clean();
});

test("S2: a pull request a person closed stops for a person, and unreadable comments are a tool failure", async () => {
  const w = world("s2-closed", { merge: "owner" });
  assert.equal((await w.ship()).code, 0);
  w.github.update((s) => {
    s.prs[0].state = "closed";
    s.prs[0].comments = [{ user: "ann", body: "not now", created_at: "2026-01-01T00:00:00Z" }];
    s.may.comments = false;
  });
  let r = await w.check();
  assert.equal(r.code, 3);
  assert.equal(r.err, "cannot read the comments of the closed pull request #1: GitHub answered HTTP 403: Resource not accessible by personal access token (needs Pull requests: read)\n");
  w.github.update((s) => void (s.may.comments = true));
  r = await w.check();
  assert.deepEqual([r.code, r.err], [2, "pull request #1 was closed without merging\n"]);
  w.clean();
});

/** Runs Observe as preset.yaml does, in a fresh folder of its own. */
async function observe(w: World, n: number): Promise<Ran & { workspace: string; checkout: string }> {
  const workspace = path.join(w.dir, `observe-${n}`);
  fs.mkdirSync(workspace);
  const deliverables = path.join(w.board, "runs", "observe");
  const r = await bash([path.join(w.board, "scripts", "observe.sh")], w.project, { ...w.env, workspace, TRANSIT_DELIVERABLES: deliverables });
  return { ...r, workspace, checkout: path.join(workspace, "main") };
}

test("S3: Observe checks out trunk as GitHub has it: the first time, again from what it holds, and not at all when GitHub refuses", async () => {
  const w = world("s3");
  let tip = moveTrunk(w, "src/new.txt");
  let o = await observe(w, 1);
  assert.equal(o.code, 0, o.err);
  assert.equal(git(o.checkout, ["rev-parse", "HEAD"]), tip);
  assert.equal(git(o.checkout, ["rev-parse", "origin/main"]), tip);
  assert.equal(git(o.checkout, ["rev-parse", "--abbrev-ref", "HEAD"]), "main");
  assert.equal(git(o.checkout, ["remote", "get-url", "origin"]), ORIGIN);
  assert.equal(git(o.checkout, ["rev-list", "--count", "HEAD"]), "1", "depth 1");
  assert.equal(fs.existsSync(path.join(o.checkout, "src", "new.txt")), true);
  assert.match(fs.readFileSync(path.join(o.workspace, "observation.md"), "utf8"), /^# Observation of main at /);
  assert.deepEqual(w.github.calls().map((c) => [c.op, c.input.depth]), [["fetch", 1]]);
  fs.writeFileSync(path.join(o.checkout, "left-over.txt"), "");

  tip = moveTrunk(w, "src/newer.txt");
  o = await observe(w, 2);
  assert.equal(o.code, 0, o.err);
  assert.equal(git(o.checkout, ["rev-parse", "HEAD"]), tip);
  assert.equal(git(o.checkout, ["rev-list", "--count", "HEAD"]), "1");
  assert.equal(fs.existsSync(path.join(o.checkout, "left-over.txt")), false, "a new checkout, not the old one updated");

  moveTrunk(w, "src/newest.txt");
  w.github.update((s) => void s.fail.push({ op: "fetch", error_kind: "upstream_unauthorized", http_status: 401, message: "GitHub answered HTTP 401: Bad credentials" }));
  const held = fs.realpathSync(o.checkout);
  o = await observe(w, 3);
  assert.equal(o.code, 1);
  assert.equal(o.err, "cannot fetch main: fetch: GitHub answered HTTP 401: Bad credentials (upstream_unauthorized)\n");
  assert.equal(git(held, ["rev-parse", "HEAD"]), tip, "the checkout held before stays");
  w.clean();
});

test("S3: a card an Observe already covered is skipped by its merge time, and a list GitHub refuses stops Observe", async () => {
  const w = world("s3-covered");
  write(w.seal("observed.at"), `${Math.floor(Date.parse("2026-02-01T00:00:00Z") / 1000)}\n`);
  w.github.openPr("main", { head_ref: "transit/c1", state: "closed", merged: true, merged_at: "2026-01-01T00:00:00Z" });
  let o = await observe(w, 1);
  assert.equal(o.code, 0, o.err);
  assert.match(fs.readFileSync(path.join(o.workspace, "observation.md"), "utf8"), /^# Observation\nCovered: /);
  assert.equal(w.github.calls("fetch").length, 0);
  w.github.update((s) => void (s.visible = false));
  o = await observe(w, 2);
  assert.deepEqual([o.code, o.err], [1, "pr_list: GitHub answered HTTP 404: Not Found (not_found)\n"]);
  w.clean();
});

test("S4: no installed script names gh, and only preflight's check and fetch of the trunk may use a git login", async () => {
  const scripts = path.join(boards.true, ".nexus", "transit", "scripts");
  const network: string[] = [];
  for (const f of fs.readdirSync(scripts).sort()) {
    for (const line of fs.readFileSync(path.join(scripts, f), "utf8").split("\n")) {
      assert.doesNotMatch(line, /(^|[^A-Za-z0-9_])gh([^A-Za-z0-9_]|$)/, `${f}: ${line}`);
      const code = line.replace(/(^|\s)#.*$/, "");
      if (!/\bgit\b[^|;]*\s(clone|fetch|push|pull|ls-remote|submodule|remote update)\s/.test(code)) continue;
      // Between this clone, a work folder, the project and Observe's checkout, all on this machine.
      if (/\bfetch -q --no-tags (--update-shallow|--depth 1) "\$(PWD|1\/repo|d\/repo|clone|P)"/.test(code)) continue;
      network.push(`${f}: ${code.trim()}`);
    }
  }
  assert.deepEqual(network.map((l) => l.slice(0, 88)), [
    'lib.sh: if rs_origin_local; then git fetch -q origin "$spec" || return 1',
    'observe.sh: git clone -q --branch "$STACK_TRUNK" "$url" "$clone" || { echo "cannot clone $STACK_TRUNK of $url" >&2; exit 1; }'.slice(0, 88),
    'preflight.sh: GIT_TERMINAL_PROMPT=0 git fetch -q --no-tags origin "+refs/heads/$trunk:refs/remotes/origin/$trunk" &&'.slice(0, 88),
    'preflight.sh: if why="$(GIT_TERMINAL_PROMPT=0 git ls-remote origin "refs/heads/$trunk" 2>&1 >/dev/null)"; then'.slice(0, 88),
  ]);
  const observeText = fs.readFileSync(path.join(scripts, "observe.sh"), "utf8");
  assert.match(observeText, /if rs_origin_local "\$url"; then\n[^\n]*\n +git clone /, "only a local origin is cloned");
  const preset = parseYaml(fs.readFileSync(path.join(PACKAGE, "preset.yaml"), "utf8")) as { board_files: { from: string; to: string }[] };
  assert.ok(preset.board_files.some((f) => f.from === "scripts/github.sh" && f.to === ".transit/github.sh"));
});

test("S5: the script capsule holds no model and these grants; the shipper capsules still may not merge", async () => {
  const sha256 = (f: string): string => createHash("sha256").update(fs.readFileSync(f)).digest("hex");
  for (const allow of ["true", "false"] as const) {
    const folder = path.join(boards[allow], ".nexus", "transit", "capsules", "github");
    const text = fs.readFileSync(path.join(folder, "murmur.yaml"), "utf8");
    const m = parseYaml(text) as Record<string, any>;
    assert.equal("inference" in m, false);
    assert.deepEqual(m.artifacts.map((a: { name: string; version: string }) => [a.name, a.version]), [["murmur/tool-github", "0.18.0"]]);
    assert.equal(m.artifacts[0].gateway.api_key, "${GITHUB_TOKEN}");
    assert.deepEqual(m.artifacts[0].config, {
      config_version: 1,
      repo: "example/tally",
      allow_merge: allow === "true",
      merge_methods: ["squash"],
      allow_rerun: true,
      allow_close_pr: true,
      allow_delete_branch: true,
      allow_force_push: true,
      allow_push_default_branch: false,
    });
    const hosts = Array.from({ length: 40 }, (_, i) => `https://productionresultssa${i}.blob.core.windows.net`);
    assert.deepEqual(m.artifacts[0].capabilities.network.allow, hosts);
    assert.deepEqual(m.capabilities.network.allow.filter((h: string) => h !== "https://api.github.com"), hosts);
    assert.equal(sha256(path.join(folder, "capsule.wasm")), "1dd89ea76422512458e6b7ec87b7738d641e6b8b7d19e7a15925f2ca589a7445");
    const lock = parseYaml(fs.readFileSync(path.join(folder, "murmur.lock"), "utf8")) as { artifacts: { name: string; resolved_version: string; sha256: Record<string, string> }[] };
    assert.deepEqual(lock.artifacts.map((a) => [a.name, a.resolved_version]), [["murmur/tool-github", "0.18.0"]]);
    assert.deepEqual(lock.artifacts[0].sha256, { any: "9182fd3e353fdceeb55b09438f2f3494dbf7436f2bb83b4fd772038c38ca6503" });
    for (const set of ["set1-process", "set2-http"]) {
      const shipper = parseYaml(fs.readFileSync(path.join(boards[allow], ".nexus", "transit", "capsules", set, "shipper", "murmur.yaml"), "utf8")) as { artifacts: { name: string; config?: Record<string, unknown> }[] };
      const config = shipper.artifacts.find((a) => a.name === "murmur/tool-github")!.config!;
      assert.equal(config.allow_merge, false);
      for (const grant of ["allow_close_pr", "allow_delete_branch", "allow_rerun"]) assert.equal(grant in config, false, `${set}/shipper holds ${grant}`);
    }
  }
});

test("S5: on an owner board the capsule itself refuses a merge, and the script says so", async () => {
  const w = world("s5-owner", { merge: "owner" });
  assert.equal((await w.ship()).code, 0);
  assert.match(w.notes().at(-1)!, /^WAITING FOR THE OWNER: merge pull request #1 \(https:/);
  w.github.update(passed);
  const r = await w.lib("rs_merge_pr 1");
  assert.equal(r.code, 1);
  assert.equal(r.out, "pr_merge: this tool's config: does not set allow_merge: true (operation_not_allowed)\n");
  assert.equal(w.github.state().prs[0].merged, false);
  w.clean();
});

test("S6: a call GitHub refuses or mur cannot run stops the check with the reason, and the second in a row calls the rescue capsule", async () => {
  const w = world("s6");
  assert.equal((await w.ship()).code, 0);
  const says = async (change: (s: GithubState) => void, err: string): Promise<void> => {
    fs.rmSync(w.seal("c1.toolfail"), { force: true });
    w.github.update(change);
    const r = await w.check();
    assert.deepEqual([r.code, r.err], [3, `${err}\n`]);
  };
  await says((s) => void s.fail.push({ op: "pr_list", error_kind: "rate_limited", http_status: 403, message: "GitHub answered HTTP 403: API rate limit exceeded" }), "cannot read this card's pull requests: pr_list: GitHub answered HTTP 403: API rate limit exceeded (rate_limited)");
  await says((s) => void s.fail.push({ op: "fetch", error_kind: "response_invalid", message: "object 1234567 does not hash to its name" }), "cannot fetch main: fetch: object 1234567 does not hash to its name (response_invalid)");
  const credential = "error[E-MAN-003]: murmur.yaml: gateway.api_key references ${GITHUB_TOKEN}, but neither credentials.GITHUB_TOKEN nor the environment variable GITHUB_TOKEN is set";
  await says((s) => void (s.noResult = credential), `cannot fetch main: ${credential}`);

  // Two in a row: the card goes to Ship.rescue, with the reason on the card.
  assert.deepEqual(w.moves(), []);
  const r = await w.check();
  assert.equal(r.code, 3);
  assert.deepEqual(w.moves(), ["c1 Ship.rescue"]);
  assert.ok(w.notes().at(-1)!.startsWith(`Ship: the host check failed twice (cannot fetch main: ${credential}). Handing the card to the shipper capsule`));

  // A check that can read GitHub again starts the count over.
  w.github.update((s) => void (s.noResult = null));
  assert.equal((await w.check()).code, 1);
  assert.equal(fs.existsSync(w.seal("c1.toolfail")), false);
  w.clean();
});

test("S6: the limit on a run, a failed install, and which calls are tried again", async () => {
  const w = world("s6-run");
  const ask = `rs_gh_ask '[{op: "branch_view", branch: "main"}]' >/dev/null`;
  w.github.update((s) => void (s.installFails = "error[E-REG-001]: could not resolve murmur/tool-github@0.18.0"));
  let r = await w.lib(ask);
  assert.deepEqual([r.code, r.err], [1, `mur install --frozen in ${w.board}/capsules/github: error[E-REG-001]: could not resolve murmur/tool-github@0.18.0\n`]);
  w.github.update((s) => void Object.assign(s, { installFails: null, delay: 3 }));
  r = await w.lib(ask, { RS_GH_TIMEOUT: "1" });
  assert.deepEqual([r.code, r.err], [1, "mur run did not finish within 1 seconds\n"]);
  w.github.update((s) => void (s.delay = 0));

  const tries = async (op: string, body: string, failure: { error_kind: string; http_status?: number }): Promise<[number | null, number]> => {
    const before = w.github.calls(op).length;
    w.github.update((s) => void (s.fail = [{ op, message: "no", times: 1, ...failure }]));
    const code = (await w.lib(body)).code;
    w.github.update((s) => void (s.fail = []));
    return [code, w.github.calls(op).length - before];
  };
  assert.deepEqual(await tries("branch_view", ask, { error_kind: "transport_error" }), [0, 2]);
  assert.deepEqual(await tries("branch_view", ask, { error_kind: "upstream_error", http_status: 502 }), [0, 2]);
  assert.deepEqual(await tries("branch_view", ask, { error_kind: "upstream_error", http_status: 422 }), [1, 1]);
  assert.deepEqual(await tries("branch_view", ask, { error_kind: "not_found", http_status: 404 }), [1, 1]);
  // A list with a write in it is never run twice, whichever call failed.
  const mixed = `rs_gh_ask '[{op: "branch_view", branch: "main"}, {op: "branch_delete", branch: "none"}]' >/dev/null`;
  assert.deepEqual(await tries("branch_view", mixed, { error_kind: "transport_error" }), [1, 1]);
  assert.deepEqual(await tries("branch_delete", mixed, { error_kind: "transport_error" }), [1, 1]);
  w.clean();
});

test("S6: a branch that moved is not pushed over, a head that moved is not merged, and a pull request not opened goes to the rescue", async () => {
  const w = world("s6-moved");
  const other = path.join(w.dir, "other");
  git(w.dir, ["clone", "-q", `file://${w.github.remote}`, other]);
  git(other, ["checkout", "-q", "-b", "transit/c1"]);
  // The branch appears between the read and the push: the lease stops the push.
  w.github.update((s) => void s.fail.push({ op: "push", error_kind: "remote_moved", message: "the lease expected 'transit/c1' to not exist, but it is at 1234567; the branch did not move." }));
  let r = await w.ship();
  assert.equal(r.code, 0, r.err);
  assert.match(w.notes().at(-1)!, /^Ship: the host could not push transit\/c1 \(push: the lease expected 'transit\/c1' to not exist, but it is at 1234567; the branch did not move\. \(remote_moved\)\); the rescue capsule will\.$/);
  assert.equal(w.github.calls("pr_create").length, 0);

  w.github.update((s) => void s.fail.push({ op: "pr_create", error_kind: "upstream_forbidden", http_status: 403, message: "GitHub answered HTTP 403: Resource not accessible by personal access token" }));
  r = await w.ship();
  assert.equal(r.code, 0, r.err);
  assert.match(w.notes().at(-1)!, /^Ship: the host could not open the pull request \(pr_create: GitHub answered HTTP 403: .* \(upstream_forbidden\)\); the rescue capsule will\.$/);

  // The lease names the commit that was read.
  assert.equal(w.github.calls("push").at(-1)!.input.expected_remote_sha, "0".repeat(40));
  const pushed = w.head();
  commit(w.clone, "src/mine.txt", "more\n");
  assert.equal((await w.ship()).code, 0);
  assert.equal(w.github.calls("push").at(-1)!.input.expected_remote_sha, pushed);
  const pushes = w.github.calls("push").length;
  assert.equal((await w.ship()).code, 0);
  assert.equal(w.github.calls("push").length, pushes, "a branch that holds HEAD is not pushed again");

  // GitHub's head is not HEAD any more.
  w.github.update(passed);
  w.github.update((s) => void s.fail.push({ op: "pr_merge", error_kind: "head_moved", http_status: 409, message: "the pull request's head moved since it was read", github_message: "Head branch was modified." }));
  const said = await w.lib("rs_merge_pr 1");
  assert.deepEqual([said.code, said.out], [1, "pr_merge: the pull request's head moved since it was read: Head branch was modified. (head_moved)\n"]);
  w.clean();
});

test("S6: a body GitHub did not keep is sent once more, and an open pull request that cannot be edited stops Ship", async () => {
  const w = world("s6-body", { merge: "owner" });
  w.github.update((s) => void s.fail.push({ op: "pr_create", error_kind: "body_mismatch", message: "GitHub kept another body", after: true }));
  let r = await w.ship();
  assert.equal(r.code, 0, r.err);
  assert.equal(w.github.state().prs.length, 1);
  assert.deepEqual(w.github.calls("pr_edit").map((c) => [c.input.number, c.input.body_file, c.error_kind]), [[1, "pr-body.md", null]]);
  assert.match(fs.readFileSync(w.env.TRANSIT_DELIVERABLES!, "utf8"), /pull\/1$/m);
  w.github.update((s) => void s.fail.push({ op: "pr_edit", error_kind: "upstream_forbidden", http_status: 403, message: "GitHub answered HTTP 403: no" }));
  r = await w.ship();
  assert.deepEqual([r.code, r.err], [1, "could not write the body of pull request #1: pr_edit: GitHub answered HTTP 403: no (upstream_forbidden)\n"]);
  w.clean();
});
});

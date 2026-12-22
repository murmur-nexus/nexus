// 7eeef3bb: the preset-runtime-rust-sdlc steps a repository's pull request checks depend on. A DCO check needs every commit
// signed off for its author, also after a CI fix round and after a rebase onto a moved trunk; a release-note check
// needs a `release-note` block in the body; a repository that requires up-to-date branches reports BEHIND, and Ship
// rebases and re-proves such a pull request instead of asking GitHub to merge it.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { installMurToolGithub, type MurToolGithub } from "./support/murToolGithub.js";

const LIB = path.resolve(import.meta.dirname, "..", "presets", "transit", "preset-runtime-rust-sdlc", "scripts", "lib.sh");
const CAPSULE = path.resolve(import.meta.dirname, "..", "presets", "transit", "preset-runtime-rust-sdlc", "capsules", "github");
const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-rsdlc-prchecks-test-")));
after(() => fs.rmSync(TMP, { recursive: true, force: true }));

const HOME = path.join(TMP, "home");
fs.mkdirSync(HOME);
fs.writeFileSync(path.join(HOME, "gitconfig"), "");
const ENV: NodeJS.ProcessEnv = { ...process.env, HOME, GIT_CONFIG_GLOBAL: path.join(HOME, "gitconfig"), GIT_CONFIG_NOSYSTEM: "1", GIT_COMMITTER_NAME: "c", GIT_COMMITTER_EMAIL: "c@x" };
for (const k of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_AUTHOR_DATE"]) delete ENV[k];

const A = { name: "A", email: "a@x" };
const B = { name: "B", email: "b@x" };

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, env: ENV, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function commit(cwd: string, who: { name: string; email: string }, file: string, text: string): string {
  fs.writeFileSync(path.join(cwd, file), text);
  git(cwd, ["add", file]);
  git(cwd, ["-c", `user.name=${who.name}`, "-c", `user.email=${who.email}`, "commit", "-q", "-m", `change ${file}`]);
  return git(cwd, ["rev-parse", "HEAD"]);
}

/** A bare `origin` with `main` holding a.txt and shared.txt, and a clone on `transit/c1`. */
function setup(name: string): { origin: string; clone: string; dir: string } {
  const dir = path.join(TMP, name);
  const seed = path.join(dir, "seed");
  const origin = path.join(dir, "origin.git");
  const clone = path.join(dir, "clone");
  fs.mkdirSync(seed, { recursive: true });
  git(dir, ["init", "-q", "--bare", "-b", "main", origin]);
  git(dir, ["init", "-q", "-b", "main", seed]);
  commit(seed, A, "a.txt", "a\n");
  commit(seed, A, "shared.txt", "one\n");
  git(seed, ["push", "-q", origin, "main"]);
  git(dir, ["clone", "-q", origin, clone]);
  git(clone, ["checkout", "-q", "-b", "transit/c1"]);
  return { origin, clone, dir };
}

/** Pushes one trunk commit by B to origin's main, from a second clone. */
function moveTrunk(origin: string, dir: string, file: string): void {
  const other = path.join(dir, `other-${file}`);
  git(dir, ["clone", "-q", origin, other]);
  commit(other, B, file, `trunk ${file}\n`);
  git(other, ["push", "-q", "origin", "main"]);
}

/** Sources lib.sh, then sets what an installed board.conf would, then runs `body`. stderr is discarded. */
function sh(cwd: string, body: string, env: NodeJS.ProcessEnv = {}): { code: number; out: string } {
  const r = spawnSync(
    "bash",
    ["-c", `. "${LIB}" 2>/dev/null; STACK_TRUNK=main RSDLC_SIGNOFF=on RSDLC_FULL_SUITE=local RSDLC_RELEASE_NOTE=on; ${body}`],
    { cwd, env: { ...ENV, ...env }, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
  );
  return { code: r.status ?? -1, out: r.stdout };
}

/** Each commit of origin/main..HEAD, oldest first: hash, author and its Signed-off-by values. */
function signoffs(cwd: string): { sha: string; author: string; by: string[] }[] {
  const out = git(cwd, ["log", "--reverse", "--format=%H%x09%an <%ae>%x09%(trailers:key=Signed-off-by,valueonly,separator=|)", "origin/main..HEAD"]);
  return out.split("\n").map((l) => {
    const [sha, author, by] = l.split("\t");
    return { sha, author, by: by ? by.split("|") : [] };
  });
}

test("S1: rs_sign_branch signs off each commit for its author, and a CI fix round signs only the new commit", () => {
  const { clone } = setup("s1");
  commit(clone, A, "f1.txt", "1\n");
  commit(clone, A, "f2.txt", "2\n");
  git(clone, ["fetch", "-q"]);
  assert.equal(sh(clone, "rs_sign_branch").code, 0);
  const first = signoffs(clone);
  assert.deepEqual(first.map((c) => c.by), [["A <a@x>"], ["A <a@x>"]]);

  commit(clone, B, "f3.txt", "3\n");
  assert.equal(sh(clone, "rs_sign_branch").code, 0);
  const second = signoffs(clone);
  assert.deepEqual(second.map((c) => c.sha).slice(0, 2), first.map((c) => c.sha), "A's commits keep their hashes");
  assert.deepEqual(second.map((c) => c.by), [["A <a@x>"], ["A <a@x>"], ["B <b@x>"]]);
});

test("S2: a rebase onto a moved trunk keeps every commit's sign-off", () => {
  const { origin, clone, dir } = setup("s2");
  commit(clone, A, "f1.txt", "1\n");
  commit(clone, A, "f2.txt", "2\n");
  git(clone, ["fetch", "-q"]);
  assert.equal(sh(clone, "rs_sign_branch").code, 0);
  commit(clone, B, "f3.txt", "3\n");
  assert.equal(sh(clone, "rs_sign_branch").code, 0);

  moveTrunk(origin, dir, "other.txt");
  assert.equal(sh(clone, "rs_fetch_trunk && git rebase -q origin/main && rs_sign_branch").code, 0);
  assert.equal(git(clone, ["merge-base", "HEAD", "origin/main"]), git(clone, ["rev-parse", "origin/main"]));
  const after = signoffs(clone);
  assert.equal(after.length, 3);
  for (const c of after) assert.deepEqual(c.by, [c.author], `${c.sha} is signed off once, by its author`);
});

test("S3: rs_release_note_block gives a block Murmur's release-note validator accepts", () => {
  const block = (type: string, note = "on") => sh(TMP, `RSDLC_RELEASE_NOTE=${note}; title='Add --verbose'; commit_type=${type}; rs_release_note_block`).out;
  const validator = /```release-note([^\n]*)\n([\s\S]*?)```/;
  for (const [type, body] of [
    ["feat", "Add --verbose"],
    ["fix", "Add --verbose"],
    ["chore", "NONE"],
  ]) {
    const out = block(type);
    assert.equal(out, `\n\`\`\`release-note\n${body}\n\`\`\`\n`);
    const m = validator.exec(out);
    assert.ok(m, `${type}: the validator finds the block`);
    assert.equal(m[2].trim(), body);
  }
  assert.equal(sh(TMP, `title=t; unset commit_type; rs_release_note_block`).out, "\n```release-note\nNONE\n```\n");
  assert.equal(block("feat", "off"), "");
});

/** An installed board's part the GitHub calls need, and a `mur` that answers for GitHub, whose copy is `seed`. */
function github(dir: string, seed: string): { gh: MurToolGithub; env: NodeJS.ProcessEnv } {
  const gh = installMurToolGithub(dir, seed);
  const board = path.join(dir, "proj", ".nexus", "transit");
  const capsule = path.join(board, "capsules", "github");
  fs.mkdirSync(capsule, { recursive: true });
  fs.copyFileSync(path.join(CAPSULE, "murmur.lock"), path.join(capsule, "murmur.lock"));
  fs.writeFileSync(path.join(capsule, "murmur.yaml"), fs.readFileSync(path.join(CAPSULE, "murmur.yaml"), "utf8").replaceAll("${{{ credential.github }}}", "${GITHUB_TOKEN}").replaceAll("{{ param.github_repo }}", "example/tally").replaceAll('"{{ param.allow_merge }}"', "true"));
  return { gh, env: { PATH: `${gh.bin}:${process.env.PATH}`, RSDLC_BOARD: board, RSDLC_GITHUB_REPO: "example/tally", RS_GH_RETRY_WAIT: "0" } };
}

function mergeCase(name: string, trunkFile: string, state: string) {
  const { origin, clone, dir } = setup(name);
  commit(clone, A, "shared.txt", "mine\n");
  git(clone, ["fetch", "-q"]);
  moveTrunk(origin, dir, trunkFile);
  fs.mkdirSync(path.join(clone, ".transit"));
  fs.writeFileSync(path.join(clone, ".transit", "pr-body.md"), "body\n");
  // GitHub's copy holds the trunk as it is now and the card's branch; git itself only ever reads the local origin.
  git(clone, ["push", "-q", "origin", "HEAD:refs/heads/transit/c1"]);
  const { gh, env } = github(dir, origin);
  gh.openPr("transit/c1", { number: 7, mergeable_state: state });
  const vars = "card_id=c1 number=1 title=t commit_type=feat;";
  const merges = () => gh.calls("pr_merge").filter((c) => c.input.number === 7 && c.input.method === "squash" && c.input.expected_head_sha === git(clone, ["rev-parse", "HEAD"])).length;
  return {
    wanted: () => sh(clone, `${vars} rs_fetch_trunk; rs_rebase_wanted 7`, env).code,
    merge: () => sh(clone, `${vars} rs_merge_pr 7`, env),
    merges,
  };
}

test("S4a: trunk moved in another file and GitHub does not report BEHIND: no rebase, and the merge is asked for", () => {
  const c = mergeCase("s4a", "other.txt", "clean");
  assert.equal(c.wanted(), 1);
  assert.equal(c.merge().code, 0);
  assert.equal(c.merges(), 1);
});

test("S4b: GitHub reports BEHIND: the rebase is wanted, and the merge waits for it without counting a refusal", () => {
  const c = mergeCase("s4b", "other.txt", "behind");
  assert.equal(c.wanted(), 0);
  const r = c.merge();
  assert.equal(r.code, 1);
  assert.match(r.out, /^trunk moved and main requires an up-to-date branch/);
  assert.equal(c.merges(), 0);
});

test("S4c: trunk changed a file the branch also changes: the rebase is wanted, as before", () => {
  const c = mergeCase("s4c", "shared.txt", "clean");
  assert.equal(c.wanted(), 0);
  const r = c.merge();
  assert.equal(r.code, 1);
  assert.match(r.out, /^trunk moved in files this change also touches/);
  assert.equal(c.merges(), 0);
});

/** One failed CI job whose log holds colour codes, as a cargo test log on GitHub does. */
function failedJob(name: string): { dir: string; gh: MurToolGithub; env: NodeJS.ProcessEnv } {
  const { dir, origin } = setup(name);
  const { gh, env } = github(dir, origin);
  gh.update((s) => {
    s.jobs = { 5: [{ id: 11, name: "test", status: "completed", conclusion: "failure" }] };
    s.logs = { 11: "running 1 test\n\x1b[1m\x1b[91mtest result: FAILED\x1b[0m. 0 passed; 1 failed\nthread 'x' panicked at tests/a.rs:3:5\n" };
  });
  return { dir, gh, env };
}

test("live fix: rs_ci_log reads a job log with colour codes, and the code failure is seen", () => {
  const { dir, env, gh } = failedJob("cilog");
  const r = sh(dir, `rs_ci_log 5 > out.txt; printf '%s' "$STACK_CI_CODE_FAILURE" > re.txt`, env);
  assert.equal(r.code, 0);
  const out = fs.readFileSync(path.join(dir, "out.txt"), "utf8");
  assert.match(out, /^== job 11\n/);
  assert.match(out, /test result: FAILED\. 0 passed/);
  assert.doesNotMatch(out, /\x1b/);
  assert.match(out, new RegExp(fs.readFileSync(path.join(dir, "re.txt"), "utf8")), "the log matches STACK_CI_CODE_FAILURE, so the card goes back to Build");
  assert.equal(gh.calls("job_log")[0].input.tail_lines, 5000);
});

test("live fix: a job log that cannot be read is in rs_ci_log's text as a line with GitHub's reason", () => {
  const { dir, env, gh } = failedJob("cilog-refused");
  gh.update((s) => void (s.logs = {}));
  const r = sh(dir, "rs_ci_log 5", env);
  assert.equal(r.code, 0);
  assert.equal(r.out, "== job 11\nNO LOG of job 11: job_log: GitHub answered HTTP 404: Not Found (not_found)\n");
});

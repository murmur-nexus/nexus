// 26c10781: preset-runtime-rust-sdlc pushes commits unsigned, whatever the host's git signs (S8), and preflight names what the
// token and this host lack before the board starts (S9). S1 to S7 are in transitPresets.rustSdlc.github.test.ts and
// .githubChecks.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { runStartCommand } from "../src/transit/target/startCommand.js";
import type { GithubState } from "./support/murToolGithub.js";
import { ENV, ORIGIN, bash, git, world, write, type Ran, type World } from "./support/rustSdlcGithub.js";

// Each test has its own folders and waits on processes, so they run side by side.
describe("preset-runtime-rust-sdlc without gh", { concurrency: 8 }, () => {
test("S8: signed commits are pushed unsigned with the same trees, authors, dates and messages, whatever the host's git signs", async () => {
  const w = world("s8");
  // A git that signs: a gpg that prints a signature, and commit.gpgsign on.
  const gpg = path.join(w.dir, "gpg");
  write(gpg, `#!/bin/sh\ncat >/dev/null\necho "[GNUPG:] SIG_CREATED D 1 8 00 1 ABC" >&2\nprintf -- '-----BEGIN PGP SIGNATURE-----\\n\\nabc\\n-----END PGP SIGNATURE-----\\n'\n`, 0o755);
  const config = path.join(w.dir, "signing");
  write(config, `[gpg]\n\tprogram = ${gpg}\n[commit]\n\tgpgsign = true\n`);
  const signing = { ...ENV, GIT_CONFIG_GLOBAL: config };
  for (const [file, date] of [["src/a.txt", "2026-01-02T03:04:05+0100"], ["src/b.txt", "2026-01-03T03:04:05+0100"]]) {
    write(path.join(w.clone, file), file);
    git(w.clone, ["add", file]);
    git(w.clone, ["commit", "-q", "-m", `add ${file}\n\nWith a body.`], { ...signing, GIT_AUTHOR_NAME: "Bo", GIT_AUTHOR_EMAIL: "bo@x", GIT_AUTHOR_DATE: date });
  }
  assert.match(git(w.clone, ["cat-file", "commit", "HEAD"]), /^gpgsig /m);
  const facts = (ref: string) => git(w.clone, ["log", "--format=%T|%an|%ae|%aI|%B", "--max-count=3", ref]);
  const before = facts("HEAD");

  const r = await w.ship({ GIT_CONFIG_GLOBAL: config });
  assert.equal(r.code, 0, r.err);
  assert.equal(w.github.tip("transit/c1"), w.head());
  assert.equal(facts("HEAD"), before);
  for (const c of git(w.clone, ["rev-list", "--max-count=3", "HEAD"]).split("\n")) assert.doesNotMatch(git(w.clone, ["cat-file", "commit", c]), /^gpgsig/m);
  assert.match(git(w.clone, ["log", "-1", "--format=%B"]), /^add src\/b\.txt\n\nWith a body\.$/);

  // The setting goes after the entries the environment holds, and once, also in a script this one starts.
  const env = { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "user.name", GIT_CONFIG_VALUE_0: "Kept" };
  const body = `bash -c '. "$0"; echo "$GIT_CONFIG_COUNT $GIT_CONFIG_KEY_1=$GIT_CONFIG_VALUE_1 $(git config user.name) $(git config commit.gpgsign)"' "${w.clone}/.transit/lib.sh"`;
  assert.equal((await w.lib(body, env)).out, "2 commit.gpgsign=false Kept false\n");
  w.clean();
});

/** preflight.sh with every program it names on PATH, and an origin git can read unless `origin` says otherwise. */
function preflight(w: World, change: (s: GithubState) => void = () => {}, env: NodeJS.ProcessEnv = {}): Promise<Ran> {
  w.github.update(change);
  return bash([path.join(w.board, "scripts", "board.sh"), "preflight"], w.dir, { ...w.env, RUSTUP_TOOLCHAIN: "stable", ...env });
}

/** A world whose project git can read from this machine, with one pull request to read statuses from. */
function preflightWorld(name: string): World {
  const w = world(name);
  git(w.project, ["remote", "set-url", "origin", `file://${w.github.remote}`]);
  for (const c of ["cargo", "cargo-nextest"]) write(path.join(w.github.bin, c), "#!/bin/sh\nexit 0\n", 0o755);
  w.github.openPr("main", { head_ref: "someone/else" });
  return w;
}
const probes = (w: World): string[] => git(w.github.remote, ["for-each-ref", "--format=%(refname:short)", "refs/heads"]).split("\n").filter((b) => b.startsWith("rsdlc-preflight-"));

/** How preflight's last line starts when something is missing. */
const NOTHING_STARTED = "preflight: nothing was started. Missing: ";

test("S9: preflight names each permission the token lacks and leaves no branch", async () => {
  const w = preflightWorld("s9");
  let r = await preflight(w);
  assert.equal(r.code, 0, r.out);
  assert.equal(r.err, "");
  assert.deepEqual(r.out.trimEnd().split("\n"), [
    "ok       nexus",
    "ok       cargo",
    "ok       mur",
    "ok       murmur/tool-github is installed",
    "ok       token can read example/tally",
    "ok       example/tally has the branch main",
    "ok       token can read Actions",
    "ok       token can read Commit statuses",
    "ok       token can write Actions (re-run)",
    "ok       token can write Pull requests",
    "ok       token can push a branch (Contents write)",
    "ok       token can push a workflow file (Workflows write)",
    "ok       this host's git can read origin (Transit fetches main for each card)",
    "ok       the builder, reviewer and verifier capsules run: cargo",
    "note     main has no Cargo.toml: there are no tests to compile",
    "preflight: all present",
  ]);
  const names = w.github.calls("push").map((c) => String(c.input.remote_branch));
  assert.equal(names.length, 2);
  assert.match(names[0], /^rsdlc-preflight-\d+-\d+$/);
  assert.equal(names[1], `${names[0]}-wf`);
  assert.deepEqual(w.github.calls("branch_delete").map((c) => c.input.branch), names);
  assert.deepEqual(probes(w), []);

  // Each row: the permissions taken away in one run, and the line each one gives.
  const all = { contents: true, workflows: true, pulls: true, actionsRead: true, actionsWrite: true, statuses: true, checks: true, comments: true };
  const lacks: [Partial<GithubState["may"]>, RegExp[]][] = [
    [
      { statuses: false, actionsWrite: false, pulls: false, workflows: false },
      [
        /^MISSING {2}token cannot read Commit statuses on example\/tally: give it Commit statuses: read$/,
        /^MISSING {2}token cannot write Actions on example\/tally: give it Actions: read and write .*HTTP 403/,
        /^MISSING {2}token cannot open pull requests on example\/tally: give it Pull requests: read and write.*HTTP 403/,
        /^MISSING {2}token cannot push a workflow file to example\/tally: give it Workflows: read and write .*HTTP 403/,
      ],
    ],
    [
      { actionsRead: false, contents: false },
      [/^MISSING {2}token cannot read Actions on example\/tally: give it Actions: read and write/, /^MISSING {2}token cannot push a branch to example\/tally: give it Contents: read and write.*HTTP 403/],
    ],
  ];
  for (const [may, want] of lacks) {
    r = await preflight(w, (s) => void (s.may = { ...all, ...may }));
    const missing = r.out.split("\n").filter((l) => l.startsWith("MISSING"));
    assert.equal(missing.length, want.length, r.out);
    want.forEach((line, n) => assert.match(missing[n], line));
    assert.equal(r.code, 1);
    // The last line: every reason once more, in the same order, on stderr and nowhere else.
    assert.equal(r.err, `${NOTHING_STARTED}${missing.map((l) => l.slice("MISSING  ".length)).join("; ")}\n`);
    assert.doesNotMatch(r.out, /^preflight:/m);
    assert.deepEqual(probes(w), []);
  }
  // A fine-grained token cannot hold Checks: read; nothing is missing without it.
  r = await preflight(w, (s) => void (s.may = { ...all, checks: false }));
  assert.equal(r.code, 0, r.out);
  w.clean();
});

test("S9: preflight on a token, a repository or a host that cannot be asked, a delete GitHub refuses, and an interrupted run", async () => {
  const w = preflightWorld("s9-cannot");
  const missing = (r: Ran): string[] => r.out.split("\n").filter((l) => l.startsWith("MISSING"));
  let r = await preflight(w, (s) => void (s.tokenValid = false));
  assert.deepEqual(missing(r), ["MISSING  the GitHub token in mur's credentials is not valid: pr_list: GitHub answered HTTP 401: Bad credentials (upstream_unauthorized)"]);
  r = await preflight(w, (s) => void Object.assign(s, { tokenValid: true, visible: false }));
  assert.deepEqual(missing(r), ["MISSING  the token cannot see example/tally: the repository name, or the token's access to it: pr_list: GitHub answered HTTP 404: Not Found (not_found)"]);
  r = await preflight(w, (s) => void Object.assign(s, { visible: true, noResult: "error[E-MAN-003]: no GITHUB_TOKEN" }));
  assert.deepEqual(missing(r), ["MISSING  cannot read example/tally: error[E-MAN-003]: no GITHUB_TOKEN"]);
  w.github.update((s) => void (s.noResult = null));

  // Transit's own fetch is this host's git: a private repository needs a credential here.
  git(w.project, ["remote", "set-url", "origin", ORIGIN]);
  r = await preflight(w);
  assert.equal(r.code, 1);
  assert.match(missing(r).join("\n"), /^MISSING {2}this host's git cannot read origin \(fatal: .*\): Transit fetches main for each card with this host's git, so a private repository needs a read-only git credential here \(Contents: read\)\. A public repository needs none\.$/);
  git(w.project, ["remote", "set-url", "origin", `file://${w.github.remote}`]);

  // No pull request to read statuses from: it cannot be told, and nothing is missing.
  const prs = w.github.state().prs;
  r = await preflight(w, (s) => void (s.prs = []));
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /^note {5}could not tell whether the token can read Commit statuses: example\/tally has no pull request/m);

  r = await preflight(w, (s) => {
    s.prs = prs;
    s.fail.push({ op: "branch_delete", error_kind: "upstream_error", http_status: 500, message: "GitHub answered HTTP 500: no" });
  });
  assert.equal(r.code, 0, r.out);
  const left = probes(w);
  assert.equal(left.length, 1);
  assert.ok(r.out.includes(`note     delete the branch ${left[0]} on example/tally by hand: branch_delete: GitHub answered HTTP 500: no (upstream_error)\n`), r.out);
  git(w.github.remote, ["update-ref", "-d", `refs/heads/${left[0]}`]);

  // Stopped once the branch is there: it is deleted on the way out.
  const pushes = w.github.calls("push").length;
  const child = spawn("bash", [path.join(w.board, "scripts", "preflight.sh")], { cwd: w.dir, env: w.env, stdio: "ignore" });
  const ended = new Promise<number | null>((resolve) => child.on("exit", resolve));
  while (w.github.calls("push").length === pushes) await new Promise((resolve) => setTimeout(resolve, 10));
  child.kill("SIGTERM");
  assert.equal(await ended, 1);
  assert.deepEqual(probes(w), []);
  w.clean();
});

test("75b24ee0: a reason of several lines is one part of the one stderr line", async () => {
  const w = preflightWorld("one-line");
  // github.sh puts what mur and GitHub say on one line; the install's reason also holds what the programs around it say.
  write(path.join(w.github.bin, "mkdir"), `#!/bin/sh\nprintf 'mkdir: first warning\\r\\n\\n  mkdir:\\tsecond warning  \\n' >&2\nPATH="\${PATH#*:}" exec mkdir "$@"\n`, 0o755);
  git(w.project, ["remote", "set-url", "origin", ORIGIN]);
  const r = await preflight(w, (s) => void (s.installFails = "error[E-REG-006]: rate limited"));
  assert.equal(r.code, 1);
  assert.match(r.out, /^MISSING {2}the GitHub tool could not be installed: mkdir: first warning\r\n\n {2}mkdir:\tsecond warning {2}\nmur install --frozen in .*: error\[E-REG-006\]: rate limited$/m, "the MISSING line keeps the reason as it came");
  const tool = `the GitHub tool could not be installed: mkdir: first warning mkdir:\tsecond warning mur install --frozen in ${path.join(w.board, "capsules", "github")}: error[E-REG-006]: rate limited`;
  assert.ok(r.err.startsWith(`${NOTHING_STARTED}${tool}; this host's git cannot read origin (fatal: `), r.err);
  assert.match(r.err, /^[^\r\n]+\n$/);
  fs.rmSync(path.join(w.github.bin, "mkdir"));
  git(w.project, ["remote", "set-url", "origin", `file://${w.github.remote}`]);

  const failed = await preflight(w, (s) => void Object.assign(s, { installFails: null, noResult: "error[E-MAN-003]: no GITHUB_TOKEN" }));
  assert.equal(failed.err, `${NOTHING_STARTED}cannot read example/tally: error[E-MAN-003]: no GITHUB_TOKEN\n`);
  w.clean();
});

test("75b24ee0: target provision's start command run gives preflight's reasons", async () => {
  const w = preflightWorld("start-command");
  w.github.update((s) => void (s.tokenValid = false));
  const logFile = path.join(w.dir, "daemon.log");
  const r = await runStartCommand({
    command: "bash .nexus/transit/scripts/board.sh start",
    projectDir: w.project,
    baseEnv: { ...w.env, RUSTUP_TOOLCHAIN: "stable" },
    logFile,
    timeoutMs: 120_000,
  });
  assert.equal(r.ok, false);
  assert.ok(!r.ok && r.why.startsWith(`exited 1: ${NOTHING_STARTED}the GitHub token in mur's credentials is not valid: pr_list: GitHub answered HTTP 401`), JSON.stringify(r));
  const log = fs.readFileSync(logFile, "utf8").trimEnd().split("\n");
  assert.equal(log.filter((l) => l.startsWith("MISSING")).length, 1);
  assert.equal(`exited 1: ${log[log.length - 1]}`, !r.ok && r.why);
  w.clean();
});
});

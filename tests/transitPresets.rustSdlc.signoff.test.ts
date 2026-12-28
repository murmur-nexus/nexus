// 7eeef3bb, 26c10781: preset-runtime-rust-sdlc's rs_sign_branch, which Guard runs: every commit of a card's branch is signed
// off for its author (DCO), and unsigned whatever the host's git signs.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const LIB = path.resolve(import.meta.dirname, "..", "presets", "transit", "preset-runtime-rust-sdlc", "scripts", "lib.sh");
const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-rsdlc-signoff-test-")));
after(() => fs.rmSync(TMP, { recursive: true, force: true }));

const HOME = path.join(TMP, "home");
fs.mkdirSync(HOME);
fs.writeFileSync(path.join(HOME, "gitconfig"), "");
const ENV: NodeJS.ProcessEnv = { ...process.env, HOME, GIT_CONFIG_GLOBAL: path.join(HOME, "gitconfig"), GIT_CONFIG_NOSYSTEM: "1", GIT_COMMITTER_NAME: "c", GIT_COMMITTER_EMAIL: "c@x" };
for (const k of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_AUTHOR_DATE", "GIT_CONFIG_COUNT"]) delete ENV[k];

const A = { name: "A", email: "a@x" };
const B = { name: "B", email: "b@x" };

function git(cwd: string, args: string[], env: NodeJS.ProcessEnv = ENV): string {
  return execFileSync("git", args, { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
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
  const r = spawnSync("bash", ["-c", `. "${LIB}" 2>/dev/null; STACK_TRUNK=main RSDLC_SIGNOFF="\${SIGNOFF:-on}"; ${body}`], {
    cwd,
    env: { ...ENV, ...env },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
  return { code: r.status ?? -1, out: r.stdout };
}

/** Each commit of origin/main..HEAD, oldest first: hash, author and its Signed-off-by values. */
function signoffs(cwd: string): { sha: string; author: string; by: string[] }[] {
  const out = git(cwd, ["log", "--reverse", "--topo-order", "--format=%H%x09%an <%ae>%x09%(trailers:key=Signed-off-by,valueonly,separator=|)", "origin/main..HEAD"]);
  return out.split("\n").map((l) => {
    const [sha, author, by] = l.split("\t");
    return { sha, author, by: by ? by.split("|") : [] };
  });
}

test("S1: rs_sign_branch signs off each commit for its author, and a later round signs only the new commit", () => {
  const { clone } = setup("s1");
  commit(clone, A, "f1.txt", "1\n");
  commit(clone, A, "f2.txt", "2\n");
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

test("a merge commit stays a merge of the same trees, and is signed off with its parents rewritten", () => {
  const { origin, clone, dir } = setup("merge");
  commit(clone, A, "f1.txt", "1\n");
  moveTrunk(origin, dir, "other.txt");
  git(clone, ["fetch", "-q"]);
  git(clone, ["-c", "user.name=A", "-c", "user.email=a@x", "merge", "-q", "--no-edit", "origin/main"], { ...ENV, GIT_AUTHOR_NAME: "A", GIT_AUTHOR_EMAIL: "a@x" });
  const tree = git(clone, ["rev-parse", "HEAD^{tree}"]);
  assert.equal(sh(clone, "rs_sign_branch").code, 0);
  assert.equal(git(clone, ["rev-parse", "HEAD^{tree}"]), tree);
  assert.equal(git(clone, ["rev-parse", "HEAD^2"]), git(clone, ["rev-parse", "origin/main"]));
  for (const c of signoffs(clone)) assert.deepEqual(c.by, ["A <a@x>"]);
  assert.equal(git(clone, ["status", "--porcelain"]), "");
});

test("S8: signed commits become unsigned with the same trees, authors, dates and messages, whatever the host's git signs", () => {
  const { clone, dir } = setup("s8");
  // A git that signs: a gpg that prints a signature, and commit.gpgsign on.
  const gpg = path.join(dir, "gpg");
  fs.writeFileSync(gpg, `#!/bin/sh\ncat >/dev/null\necho "[GNUPG:] SIG_CREATED D 1 8 00 1 ABC" >&2\nprintf -- '-----BEGIN PGP SIGNATURE-----\\n\\nabc\\n-----END PGP SIGNATURE-----\\n'\n`, { mode: 0o755 });
  const config = path.join(dir, "signing");
  fs.writeFileSync(config, `[gpg]\n\tprogram = ${gpg}\n[commit]\n\tgpgsign = true\n`);
  const signing = { ...ENV, GIT_CONFIG_GLOBAL: config };
  for (const [file, date] of [["a2.txt", "2026-01-02T03:04:05+0100"], ["b.txt", "2026-01-03T03:04:05+0100"]]) {
    fs.writeFileSync(path.join(clone, file), file);
    git(clone, ["add", file]);
    git(clone, ["commit", "-q", "-m", `add ${file}\n\nWith a body.`], { ...signing, GIT_AUTHOR_NAME: "Bo", GIT_AUTHOR_EMAIL: "bo@x", GIT_AUTHOR_DATE: date });
  }
  assert.match(git(clone, ["cat-file", "commit", "HEAD"]), /^gpgsig /m);
  const facts = (): string => git(clone, ["log", "--format=%T|%an|%ae|%aI|%B", "--max-count=2"]);
  const before = facts();

  assert.equal(sh(clone, "rs_sign_branch", { GIT_CONFIG_GLOBAL: config, SIGNOFF: "off" }).code, 0);
  assert.equal(facts(), before);
  for (const c of git(clone, ["rev-list", "--max-count=2", "HEAD"]).split("\n")) assert.doesNotMatch(git(clone, ["cat-file", "commit", c]), /^gpgsig/m);

  // The setting goes after the entries the environment holds, and once, also in a script this one starts.
  const env = { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "user.name", GIT_CONFIG_VALUE_0: "Kept" };
  const body = `bash -c '. "$0"; echo "$GIT_CONFIG_COUNT $GIT_CONFIG_KEY_1=$GIT_CONFIG_VALUE_1 $(git config user.name) $(git config commit.gpgsign)"' "${LIB}"`;
  assert.equal(sh(clone, body, env).out, "2 commit.gpgsign=false Kept false\n");
});

/** The hook as installed, with what rs_note would write on the card printed instead. */
const hooked = (cwd: string, signoff = "on") => sh(cwd, "rs_note() { echo \"NOTE $*\"; }; rs_signoff_hook", { SIGNOFF: signoff });
const hookFile = (clone: string): string => path.join(clone, ".git", "hooks", "prepare-commit-msg");
const body = (clone: string): string => git(clone, ["log", "-1", "--format=%B"]);

test("the hook signs a commit and a merge off as they are made, once, so rs_sign_branch makes none again", () => {
  const { origin, clone, dir } = setup("hook");
  assert.equal(hooked(clone).code, 0);
  assert.equal(hooked(clone).code, 0);
  const env = { ...ENV, GIT_AUTHOR_NAME: "A", GIT_AUTHOR_EMAIL: "a@x" };
  fs.writeFileSync(path.join(clone, "f1.txt"), "1\n");
  git(clone, ["add", "f1.txt"]);
  git(clone, ["commit", "-q", "-m", "one"], env);
  moveTrunk(origin, dir, "other.txt");
  git(clone, ["fetch", "-q"]);
  git(clone, ["merge", "-q", "--no-edit", "--no-verify", "origin/main"], env);
  assert.deepEqual(signoffs(clone).map((c) => c.by), [["A <a@x>"], ["A <a@x>"]]);
  git(clone, ["commit", "-q", "--amend", "--no-edit"], env);
  assert.equal(body(clone).split("Signed-off-by").length, 2);

  const head = git(clone, ["rev-parse", "HEAD"]);
  assert.equal(sh(clone, "rs_sign_branch").code, 0);
  assert.equal(git(clone, ["rev-parse", "HEAD"]), head);
});

test("with signoff off the hook is removed, and a hook that is not the board's is left alone with a note", () => {
  const { clone } = setup("hook-other");
  assert.equal(hooked(clone).code, 0);
  assert.ok(fs.existsSync(hookFile(clone)));
  assert.deepEqual(hooked(clone, "off"), { code: 0, out: "" });
  assert.equal(fs.existsSync(hookFile(clone)), false);

  fs.writeFileSync(hookFile(clone), "#!/bin/sh\n# the project's own\n", { mode: 0o755 });
  for (const signoff of ["on", "off"]) {
    const r = hooked(clone, signoff);
    assert.equal(r.code, 0);
    assert.equal(/NOTE .*left alone/.test(r.out), signoff === "on", r.out);
    assert.match(fs.readFileSync(hookFile(clone), "utf8"), /the project's own/);
  }
});

test("rs_sign_branch never makes a dependency's commit again", () => {
  const { clone } = setup("dependency");
  const theirs = commit(clone, B, "dep.txt", "dep\n");
  git(clone, ["update-ref", `refs/remotes/nexus-transit/dependency/${theirs}`, theirs]);
  commit(clone, A, "mine.txt", "mine\n");
  assert.equal(sh(clone, "rs_sign_branch").code, 0);
  assert.equal(git(clone, ["rev-parse", "HEAD^"]), theirs);
  assert.deepEqual(signoffs(clone).map((c) => c.by), [[], ["A <a@x>"]]);
});

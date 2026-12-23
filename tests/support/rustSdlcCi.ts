// A card on a Rust workspace whose CI fails, for tests/transitPresets.rustSdlc.unrelatedCi, .unrelatedCiDoubt and .ciFailures:
// two crates on GitHub's main, `runtime` and `cli`, which depends on it, the card's branch on top with one new test file in
// `cli`, a stand-in cargo that answers `metadata`, and logs as GitHub gives them.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { checkRun, git, world, write, type World } from "./rustSdlcGithub.js";
import { push } from "./rustSdlcPrograms.js";

export const CARD_TEST = "crates/cli/tests/help.rs";

/** `cargo metadata` answers these packages, each with the workspace packages it depends on; `null` makes it fail. */
export function cargo(w: World, packages: Record<string, string[]> | null, kind: "dev" | "build" | null = null): void {
  const metadata = packages && {
    workspace_root: w.clone,
    packages: Object.entries(packages).map(([name, deps]) => ({
      name,
      manifest_path: path.join(w.clone, "crates", name, "Cargo.toml"),
      dependencies: [{ name: "serde", kind: null }, ...deps.map((d) => ({ name: d, kind, path: path.join(w.clone, "crates", d) }))],
    })),
  };
  if (metadata) write(path.join(w.dir, "metadata.json"), JSON.stringify(metadata));
  write(path.join(w.github.bin, "cargo"), `#!/bin/sh\n${metadata ? `[ "$1" != metadata ] || cat "${w.dir}/metadata.json"` : 'echo "error: no manifest" >&2; exit 101'}\n`, 0o755);
}

/** The card's touch list; `null` for none. */
export function touch(w: World, files: string[] | null): void {
  write(path.join(w.clone, ".transit", "touch.txt"), files === null ? "" : `${files.join("\n")}\n`);
}

/** A world on the two crates. The card's commit writes `change`, and its touch list names those files. */
export function crates(name: string, opts: Parameters<typeof world>[1] = {}, change: Record<string, string> = { [CARD_TEST]: "#[test]\nfn prints() {}\n" }): World {
  const w = world(name, opts);
  const manifest = (crate: string, more = "") => `[package]\nname = "${crate}"\n${more}`;
  push(w, {
    "Cargo.toml": '[workspace]\nmembers = ["crates/*"]\n',
    "Cargo.lock": "version = 4\n",
    "crates/runtime/Cargo.toml": manifest("runtime"),
    "crates/runtime/src/lib.rs": "pub fn guest() {}\n",
    "crates/cli/Cargo.toml": manifest("cli", '[dependencies]\nruntime = { path = "../runtime" }\n'),
    "crates/cli/src/lib.rs": "pub fn cli() {}\n",
  });
  git(w.clone, ["fetch", "-q", `file://${w.github.remote}`, "+refs/heads/main:refs/remotes/origin/main"]);
  git(w.clone, ["checkout", "-q", "-B", "transit/c1", "origin/main"]);
  for (const [f, text] of Object.entries(change)) write(path.join(w.clone, f), text);
  git(w.clone, ["add", "-A"]);
  git(w.clone, ["commit", "-q", "-m", "the change"]);
  touch(w, Object.keys(change));
  cargo(w, { runtime: [], cli: ["runtime"] });
  return w;
}

/** The lines as GitHub's log has them: each with its time stamp, the first after a byte order mark. */
export const stamped = (...lines: string[]): string => `\ufeff${lines.map((l) => `2026-12-23T14:25:28.1234567Z ${l}\n`).join("")}`;

/** A nextest log in which these tests ("<binary id> <test>") fail twice and one passes. */
export function nextest(...failing: string[]): string {
  const total = failing.length + 1;
  return stamped(
    `        PASS [   0.010s] (1/${total}) other tests::ok`,
    ...failing.flatMap((t, i) => [`  TRY 1 FAIL [   0.006s] (───) ${t}`, "    thread 'x' panicked at src/lib.rs:3:5:", `  TRY 2 FAIL [   0.007s] (${i + 2}/${total}) ${t}`]),
    "────────────",
    `     Summary [   4.006s] ${total} tests run: 1 passed, ${failing.length} failed, 0 skipped`,
    ...failing.map((t, i) => `  TRY 2 FAIL [   0.007s] (${i + 2}/${total}) ${t}`),
    "error: test run failed",
  );
}

/** The line murmur/tool-github puts before a log whose start it cut off. */
export const CUT = "[tool-github: 1500 lines cut, showing the last 500 of 2000 lines]";
/** The errors of a crate that does not compile, `lines` of them. */
export const compileErrors = (crate: string, lines = 1): string[] => [...Array.from({ length: lines }, (_, i) => `error[E0308]: mismatched types, number ${i}`), `error: could not compile \`${crate}\` (lib) due to ${lines} previous errors`];

export interface FailedJob {
  id: number;
  name: string;
  /** No log: GitHub does not give it. */
  log?: string;
}

/** GitHub shows failed Actions runs of `sha`, by run id, whose jobs failed. Runs of another commit stay. */
export function ciFails(w: World, sha: string, runs: Record<number, FailedJob[]>): void {
  w.github.update((s) => {
    if (sha === git(w.clone, ["rev-parse", "HEAD"])) s.checks = { "*": [checkRun("suite", "failure")] };
    s.runs = [...s.runs.filter((r) => r.head_sha !== sha), ...Object.keys(runs).map((id) => ({ id: Number(id), name: "ci", head_sha: sha, status: "completed", conclusion: "failure" }))];
    for (const [id, jobs] of Object.entries(runs)) {
      s.jobs[id] = [{ id: Number(id) * 1000, name: "lint", status: "completed", conclusion: "success" }, ...jobs.map((j) => ({ id: j.id, name: j.name, status: "completed", conclusion: "failure" }))];
      for (const j of jobs) if (j.log !== undefined) s.logs[j.id] = j.log;
    }
  });
}

/** Ship opened the pull request, and check `suite` failed in `test` ("<binary id> <test>"). */
export async function shippedAndFailed(w: World, test = "runtime guest::refuses"): Promise<World> {
  const r = await w.ship();
  assert.equal(r.code, 0, r.err);
  ciFails(w, w.head(), { 5: [{ id: 11, name: "suite", log: nextest(test) }] });
  return w;
}

/** Runs the check that reruns an unrelated failure and the one that finds it again, with a new job id, and leaves the card with the owner. */
export async function waiting(w: World): Promise<World> {
  await shippedAndFailed(w);
  let r = await w.check();
  assert.equal(r.code, 1, r.err);
  assert.equal(w.github.calls("run_rerun_failed").length, 1);
  ciFails(w, w.head(), { 5: [{ id: 21, name: "suite", log: nextest("runtime guest::refuses") }] });
  r = await w.check();
  assert.equal(r.code, 2, r.err);
  return w;
}

export const failureLog = (w: World): string => fs.readFileSync(path.join(w.clone, ".transit", "ci-failure.log"), "utf8");
/** The lines that leave a CI failure with the owner. */
export const waits = (w: World): string[] => w.notes().filter((n) => n.startsWith("WAITING FOR THE OWNER: CI failed"));

/** The first check sends the card to Build, as before this rule, and reruns nothing. */
export async function goesToBuild(w: World, why: string): Promise<void> {
  const r = await w.check();
  assert.equal(r.code, 1, `${why}: ${r.err}`);
  assert.deepEqual(w.moves(), ["c1 Build"], why);
  assert.equal(w.github.calls("run_rerun_failed").length, 0, why);
  assert.match(failureLog(w), new RegExp(`^CI failed on pull request #1 at commit ${w.head()} \\(fix attempt 1 of 3\\)\\.\n== job `), why);
  assert.equal(fs.existsSync(w.seal("c1.ci.owner")), false, why);
  w.clean();
}

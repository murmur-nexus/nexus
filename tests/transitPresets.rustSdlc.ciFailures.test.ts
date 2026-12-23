// 285a527a, S12: the functions of preset-runtime-rust-sdlc's stack.sh that read a CI job's log for what failed and find the
// workspace packages a change reaches. The logs are what cargo-nextest 0.9.148 and cargo test print.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";

import { CARD_TEST, cargo, compileErrors, crates, CUT, stamped, touch } from "./support/rustSdlcCi.js";
import { git, installOnly, world, write, type World } from "./support/rustSdlcGithub.js";

installOnly("true");

let logs = 0;
async function failures(w: World, log: string): Promise<string[]> {
  const file = path.join(w.dir, `log-${++logs}`);
  write(file, log);
  const r = await w.lib(`stack_ci_failures < "${file}"`);
  assert.deepEqual([r.code, r.err], [0, ""]);
  return r.out.split("\n").filter(Boolean);
}
const NEXTEST = [
  "        PASS [   0.010s] (1/6) alpha tests::ok",
  "  TRY 1 FAIL [   0.006s] (───) alpha tests::flaky",
  "    test tests::flaky ... FAILED",
  "    test result: FAILED. 0 passed; 1 failed; 0 ignored",
  "  TRY 2 PASS [   0.008s] (4/6) alpha tests::flaky",
  "  TRY 1 FAIL [   0.006s] (───) beta::int it",
  "        SLOW [>  1.000s] (───) alpha ab::slow",
  "   TRY 2 TMT [   2.003s] (6/6) alpha ab::slow",
  "────────────",
  "     Summary [   4.006s] 6 tests run: 2 passed (1 flaky), 3 failed, 1 timed out, 0 skipped",
  "   FLAKY 2/2 [   0.008s] (4/6) alpha tests::flaky",
  "  TRY 2 FAIL [   0.007s] (2/6) beta::int it",
  "  TRY 2 FAIL [   0.007s] (3/6) alpha tests::refuses",
  "  TRY 2 ABRT [   1.153s] (5/6) alpha ab::aborts",
  "   TRY 2 TMT [   2.003s] (6/6) alpha ab::slow",
  "error: test run failed",
];
const NAMED = ["alpha\talpha ab::aborts", "alpha\talpha ab::slow", "alpha\talpha tests::refuses", "beta\tbeta::int it"];

describe("the failing items of a log", { concurrency: 8 }, () => {
  test("S12: nextest's retries, an abort and a timeout are items, a flaky test and a test's own output are not", async () => {
    const w = world("nextest");
    assert.deepEqual((await failures(w, `${NEXTEST.join("\n")}\n`)).sort(), NAMED);
    assert.deepEqual((await failures(w, stamped(...NEXTEST).replaceAll("\n", "\r\n"))).sort(), NAMED, "time stamps, a byte order mark and CRLF change nothing");
    // The log arrives with its start cut off: the end still names every failure, or the reader is told that it does not.
    assert.deepEqual((await failures(w, NEXTEST.slice(8).join("\n"))).sort(), NAMED);
    assert.deepEqual((await failures(w, NEXTEST.filter((l) => !l.includes("ABRT")).join("\n"))).at(-1), "?\ta test the log no longer shows");
    assert.deepEqual((await failures(w, NEXTEST.slice(11).join("\n"))).at(-1), "?\ta test the log no longer shows", "no Summary line");
    assert.deepEqual(await failures(w, NEXTEST.slice(0, 1).join("\n")), []);
  });

  test("S12: cargo test's failures get the package of the line that says how to rerun them, doc tests too", async () => {
    const w = world("cargo-test");
    const target = (args: string, ...tests: string[]) => [...tests.map((t) => `test ${t} ... FAILED`), `test result: FAILED. 1 passed; ${tests.length} failed; 0 ignored`, "", `error: ${args.endsWith("--doc") ? "doctest" : "test"} failed, to rerun pass \`${args}\``];
    const log = [...target("-p alpha --lib", "tests::refuses", "tests::other"), ...target("-p alpha --doc", "src/lib.rs - d (line 1)"), ...target("-p beta --test int", "it")];
    const named = ["alpha\ttests::refuses", "alpha\ttests::other", "alpha\tsrc/lib.rs - d (line 1)", "beta\tit"];
    assert.deepEqual(await failures(w, stamped(...log, "error: 3 targets failed:")), named);
    assert.deepEqual(await failures(w, stamped(...log, "error: 4 targets failed:")), [...named, "?\ta target the log no longer shows"]);
    assert.deepEqual(await failures(w, log.slice(1).join("\n")), ["alpha\ttests of -p alpha --lib", ...named.slice(1)], "a target with more failures than the log names");
    assert.deepEqual(await failures(w, target("--lib", "tests::refuses").join("\n")), ["?\ttests::refuses"], "no package named");
    assert.deepEqual(await failures(w, "test tests::refuses ... FAILED\n"), ["?\ttests::refuses"]);
  });

  test("S12: a compile error names its package, a format difference its file, and other failures nothing", async () => {
    const w = world("compile");
    assert.deepEqual(await failures(w, stamped("error[E0308]: mismatched types", "error: could not compile `alpha` (lib test) due to 1 previous error", "error: could not compile `alpha` (lib) due to 1 previous error")), ["alpha\tdoes not compile"]);
    assert.deepEqual(await failures(w, stamped("Diff in /home/runner/work/x/x/crates/cli/src/lib.rs:10:", "-a", "+b", "Diff in /home/runner/work/x/x/crates/cli/src/lib.rs:20:")), ["@/home/runner/work/x/x/crates/cli/src/lib.rs\tis not formatted"]);
    assert.deepEqual(await failures(w, stamped("test result: FAILED", "thread 'x' panicked at src/lib.rs:1:1", "error: something else")), []);
  });

  test("S12: a cut log may have lost a compile error or a format difference, and has lost a test only when its counts say so", async () => {
    const w = world("cut");
    const lost = "?\ta failure the log no longer shows";
    const cut = (...lines: string[]) => `${CUT}\n${stamped(...lines).slice(1)}`;
    assert.deepEqual(await failures(w, cut(...compileErrors("alpha"))), ["alpha\tdoes not compile", lost]);
    assert.deepEqual(await failures(w, cut("Diff in /x/crates/cli/src/lib.rs:10:", "-a", "+b")), ["@/x/crates/cli/src/lib.rs\tis not formatted", lost]);
    assert.deepEqual((await failures(w, cut(...NEXTEST))).sort(), NAMED, "the Summary counts every failure");
    const cargoTest = ["test tests::refuses ... FAILED", "test result: FAILED. 1 passed; 1 failed; 0 ignored", "error: test failed, to rerun pass `-p alpha --lib`"];
    assert.deepEqual(await failures(w, cut(...cargoTest)), ["alpha\ttests::refuses"], "cargo test counts them too");
    assert.deepEqual(await failures(w, stamped(...compileErrors("alpha"), CUT)), ["alpha\tdoes not compile"], "only the first line says that a log was cut");
  });
});

describe("the packages a change reaches", { concurrency: 8 }, () => {
  const reach = async (w: World): Promise<string[] | string> => {
    const r = await w.lib('stack_ci_reach "$(git merge-base HEAD origin/main)"');
    return r.code === 0 ? r.out.split("\n").filter(Boolean) : r.err.trim();
  };
  const ROWS = "binary_id\ttest\tclass\n";
  const NEXTEST_TOML = '[profile.ci]\nretries = 2\n';

  test("S12: one test file with a row in each test registry reaches its own crate and no crate it depends on", async () => {
    const w = crates("registries", {}, { [CARD_TEST]: "#[test]\nfn prints() {}\n" });
    // The registries are on the trunk; the change adds a line to each.
    git(w.clone, ["checkout", "-q", "-B", "side", "origin/main"]);
    write(path.join(w.clone, ".config", "nextest.toml"), NEXTEST_TOML);
    write(path.join(w.clone, ".config", "test-classes.tsv"), ROWS);
    git(w.clone, ["add", "-A"]);
    git(w.clone, ["commit", "-q", "-m", "registries"]);
    git(w.clone, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
    const change = (files: Record<string, string>): void => {
      git(w.clone, ["checkout", "-q", "-B", "transit/c1", "origin/main"]);
      for (const [f, text] of Object.entries(files)) write(path.join(w.clone, f), text);
      git(w.clone, ["add", "-A"]);
      git(w.clone, ["commit", "-q", "-m", "change"]);
      touch(w, Object.keys(files));
    };
    const row = `${ROWS}cli::help\tprints\tcapsule\n`;
    change({ [CARD_TEST]: "fn a() {}\n", ".config/nextest.toml": `${NEXTEST_TOML}# help\nfilter = "binary_id(cli::help)"\n`, ".config/test-classes.tsv": row });
    assert.deepEqual(await reach(w), ["cli"]);
    change({ [CARD_TEST]: "fn a() {}\n", ".config/nextest.toml": NEXTEST_TOML.replace("2", "3"), ".config/test-classes.tsv": row });
    assert.equal(await reach(w), ".config/nextest.toml changes a line that names no package");
  });

  test("S12: dependents, build files, listed folders, files that code names, and cross tests", async () => {
    const w = crates("reach");
    assert.deepEqual(await reach(w), ["cli"]);
    for (const listed of ["crates/runtime/src/lib.rs", "crates/runtime", "crates/runtime/", "crates", "./crates/runtime/src/new.rs"]) {
      touch(w, ["# a comment", CARD_TEST, listed]);
      assert.deepEqual(await reach(w), ["cli", "runtime"], listed);
    }
    for (const file of ["Cargo.lock", "Cargo.toml", "crates/runtime/Cargo.toml", "rust-toolchain.toml", ".github/workflows/ci.yml", ".github", ".cargo/config.toml", ".config/other.toml"]) {
      touch(w, [file]);
      assert.equal(await reach(w), `${file} is part of every build`);
    }
    touch(w, ["# only a comment", ""]);
    assert.equal(await reach(w), "no touch list");

    // docs/ is in no package: only code that names it is reached.
    touch(w, ["docs/guide.md"]);
    assert.deepEqual(await reach(w), ["cli"]);
    write(path.join(w.clone, "crates/runtime/src/lib.rs"), 'const G: &str = include_str!("../../../docs/guide.md");\n');
    git(w.clone, ["commit", "-q", "-am", "x"]);
    git(w.clone, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
    cargo(w, { runtime: [], cli: [] });
    assert.deepEqual(await reach(w), ["runtime"]);

    touch(w, [CARD_TEST]);
    assert.deepEqual(await reach(w), ["cli"]);
    write(path.join(w.clone, ".config", "rsdlc-cross-tests"), "^crates/cli/\truntime\tint\tm");
    assert.deepEqual(await reach(w), ["cli", "runtime"]);
    cargo(w, null);
    assert.equal(await reach(w), "cargo metadata gave no package");
  });

  test("S12: an item is outside only when its package is known and not reached", async () => {
    const w = crates("in-reach");
    const items = ["runtime\truntime guest::refuses", "cli\tcli::help prints", "?\ttests::x", "serde\tdoes not compile", "@/home/runner/work/x/x/crates/runtime/src/lib.rs\tis not formatted", "@/home/runner/work/x/x/crates/cli/src/lib.rs\tis not formatted", "@*\tis not formatted"];
    write(path.join(w.dir, "items"), `${items.join("\n")}\n`);
    const inReach = async (): Promise<string[]> => (await w.lib(`stack_ci_in_reach cli < "${w.dir}/items"`)).out.split("\n").filter(Boolean);
    assert.deepEqual(await inReach(), [items[1], items[2], items[3], items[5], items[6]]);
    cargo(w, null);
    assert.deepEqual(await inReach(), items, "with no package known, nothing is outside");
  });
});

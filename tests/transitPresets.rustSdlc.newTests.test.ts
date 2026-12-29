// preset-runtime-rust-sdlc: when the project's rules ask for a committed test of a new behaviour, Plan commits one that fails on
// the trunk, Route checks plan.md's list and seals the file, Build makes the test pass and Guard refuses a change to it. The real
// Route, Sync, gate and Guard run on a world of rustSdlcBoard.ts. The project's program is a shell script at src/main.rs, and the
// stand-in `cargo` runs it for each test of tests/cli.rs, so a test really runs its flag through the program.
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { parse as parseYaml } from "yaml";

import { bash, commit, git, INSTALLED, PACKAGE, setVerifyDir, world, write, type Ran, type World } from "./support/rustSdlcBoard.js";

// Guard refuses a verify folder under /tmp, where the other folders of a world are.
const VERIFY = fs.mkdtempSync("/var/tmp/nexus-rsdlc-new-tests-");
after(() => fs.rmSync(VERIFY, { recursive: true, force: true }));

const RULE = "A command line behavior needs a test in `tests/cli.rs`.";
const PROGRAM = `#!/bin/sh
case "$1" in
  --version) echo "tally 1" ;;
  *) echo "tally: unknown option $1" >&2; exit 2 ;;
esac
`;
const BUILT = PROGRAM.replace("  *)", '  --demo) echo "demo" ;;\n  *)');
const testOf = (name: string, flag: string, out: string): string => `#[test]\nfn ${name}() {\n    assert_eq!(run(&["${flag}"]), "${out}\\n");\n}\n`;
const TRUNK_TESTS = testOf("version_is_printed", "--version", "tally 1");
const NEW_TESTS = `${TRUNK_TESTS}\n${testOf("demo_prints_demo", "--demo", "demo")}`;

/** `cargo test` runs src/main.rs once for each test of tests/cli.rs and prints results as cargo does; `cargo build` names a program. */
const CARGO = `#!/bin/bash
dir=target prev=
for a in "$@"; do [ "$prev" = --target-dir ] && dir="$a"; prev="$a"; done
case "$1" in
  test)
    case " $* " in *" --no-run "*) exit 0 ;; esac
    passed=0 failed=0
    while read -r name flag want; do
      if [ "$(sh src/main.rs "$flag" 2>/dev/null)" = "$want" ]; then echo "test $name ... ok"; passed=$((passed + 1))
      else echo "test $name ... FAILED"; failed=$((failed + 1)); fi
    done < <(sed -nE -e 's/^fn ([a-z_]+)\\(.*/\\1/p' -e 's/.*run\\(&\\["([^"]*)"\\]\\), "(.*)\\\\n"\\);$/= \\1 \\2/p' tests/cli.rs | paste -d' ' - - | sed 's/ = / /')
    [ "$failed" = 0 ] || { echo "test result: FAILED. $passed passed; $failed failed"; exit 101; }
    echo "test result: ok. $passed passed; 0 failed" ;;
  build)
    mkdir -p "$dir/debug" && cp src/main.rs "$dir/debug/tally"
    printf '{"reason":"compiler-artifact","executable":"%s","target":{"kind":["bin"]}}\\n' "$dir/debug/tally" ;;
esac
`;

const CONTRACT = "| C1 | new | --demo prints demo | scenario: run tally --demo | stdout is demo |\n";
const LISTED = "- C1: tests/cli.rs::demo_prints_demo (fails on trunk)";
const section = (...lines: string[]): string => `\n## New by tests\nRule: AGENTS.md: "${RULE}"\n${lines.map((l) => `${l}\n`).join("")}`;
const plan = (more: string): string => `Demo.\n${more}\n## Other\nSplit: no\nTrack: Review.standard\n`;

interface Project extends World {
  run(script: string, ...args: string[]): Promise<Ran>;
  /** What Plan leaves in .transit/ for Route. */
  planned(more: string): void;
  sealedFiles(): string;
}

/** A trunk that holds the program, its passing test and the rule, and the card's clone on it. */
function project(name: string, rules = RULE): Project {
  const w = world(name);
  const seed = path.join(w.dir, "seed-cargo");
  git(w.dir, ["clone", "-q", `file://${w.origin}`, seed]);
  write(path.join(seed, "Cargo.toml"), '[package]\nname = "tally"\nversion = "0.1.0"\n');
  write(path.join(seed, "src", "main.rs"), PROGRAM);
  write(path.join(seed, "tests", "cli.rs"), TRUNK_TESTS);
  write(path.join(seed, "AGENTS.md"), `${rules}\n`);
  git(seed, ["add", "-A"]);
  git(seed, ["commit", "-q", "-m", "a cargo project"]);
  git(seed, ["push", "-q", "origin", "main"]);
  git(w.clone, ["fetch", "-q", "origin", "+main:refs/remotes/origin/main"]);
  git(w.clone, ["reset", "-q", "--hard", "origin/main"]);
  for (const s of ["gate.sh", "regress.sh"]) fs.copyFileSync(path.join(PACKAGE, "scripts", s), path.join(w.clone, ".transit", s));
  setVerifyDir(w, path.join(VERIFY, name));
  write(path.join(w.bin, "cargo"), CARGO, 0o755);
  const env = { ...w.env, RSDLC_BOARD: w.board };
  return {
    ...w,
    env,
    run: (script, ...args) => bash([path.join(w.clone, ".transit", script), ...args], w.clone, env),
    planned(more) {
      write(path.join(w.clone, ".transit", "contract.md"), CONTRACT);
      write(path.join(w.clone, ".transit", "plan.md"), plan(more));
    },
    sealedFiles: () => fs.readFileSync(w.seal("c1.manifest"), "utf8"),
  };
}

const commitTests = (w: Project): void => void commit(w.clone, "tests/cli.rs", NEW_TESTS, "plan(c1): demo");

/** Plan, Route, Sync and Build, up to the program that has the flag. */
async function built(name: string): Promise<Project> {
  const w = project(name);
  commitTests(w);
  w.planned(section(LISTED));
  const trunk = await bash(["-c", "cargo test"], w.clone, w.env);
  assert.equal(trunk.code, 101, trunk.out);
  assert.match(trunk.out, /^test version_is_printed \.\.\. ok\ntest demo_prints_demo \.\.\. FAILED$/m);
  for (const script of ["route.sh", "sync.sh"]) {
    const r = await w.run(script);
    assert.equal(r.code, 0, `${script}: ${r.out}${r.err}`);
  }
  assert.match(w.sealedFiles(), / {2}tests\/cli\.rs$/m);
  commit(w.clone, "src/main.rs", BUILT, "feat(c1): demo");
  return w;
}

describe("preset-runtime-rust-sdlc new behaviour tests", { concurrency: 8 }, () => {
  test("Plan's failing test is sealed, Build makes it pass, and the gate and Guard accept", async () => {
    const w = await built("new-happy");
    for (const mode of ["capsule", "review"]) {
      const gate = await w.run("gate.sh", mode);
      assert.equal(gate.code, 0, gate.out + gate.err);
      assert.match(gate.out, /^GATE PASS/m);
    }
    const guard = await w.run("guard.sh");
    assert.equal(guard.code, 0, guard.out + guard.err);
  });

  for (const [what, text] of [
    ["changes the new test's assertion", NEW_TESTS.replace('"demo\\n"', '"tally: unknown option --demo\\n"')],
    ["deletes the new test", TRUNK_TESTS],
  ] as const) {
    test(`Guard refuses when Build ${what}`, async () => {
      const w = await built(`new-guard-${text.length}`);
      assert.notEqual(text, NEW_TESTS);
      commit(w.clone, "tests/cli.rs", text, "feat(c1): test");
      const r = await w.run("guard.sh");
      assert.equal(r.code, 99, r.out + r.err);
      assert.match(r.err, /^Guard refused: protected file tests\/cli\.rs changed since Plan sealed it/);
    });
  }

  for (const [i, [what, lines, said, uncommitted]] of (
    [
      ["a listed test no commit holds", [LISTED], "C1 names tests/cli.rs::demo_prints_demo, which no commit of the branch holds.", true],
      ["a new criterion with no line", [], "C1 is new and has no line.", false],
      ["a test file left to Build", ["- C1: Build, tests/cli.rs::demo_prints_demo"], "C1 leaves tests/cli.rs to Build, which may not change it", false],
      ["a line with no test name", ["- C1: tests/cli.rs (fails on trunk)"], "C1 names no <file>::<test>.", false],
      ["a src/ file not given to Build", ["- C1: src/main.rs::demo_prints_demo (fails on trunk)"], "C1 names src/main.rs, which is not a test file of Plan's: write 'Build, src/main.rs::demo_prints_demo'", false],
    ] as const
  ).entries()) {
    test(`Route returns the card to Plan and seals nothing for ${what}`, async () => {
      const w = project(`new-refused-${i}`);
      if (uncommitted) write(path.join(w.clone, "tests", "cli.rs"), NEW_TESTS);
      else commitTests(w);
      w.planned(section(...lines));
      const r = await w.run("route.sh");
      assert.equal(r.code, 99, r.out + r.err);
      assert.ok(r.err.includes(said), r.err);
      assert.ok(r.err.includes("The section ## New by tests of .transit/plan.md holds"), r.err);
      assert.equal(w.sealedFiles(), "");
    });
  }

  for (const [i, line] of ["- C1: no test, because the rule does not cover it", "- C1: Build, src/main.rs::demo_prints_demo"].entries()) {
    test(`Route seals a list that says '${line}'`, async () => {
      const w = project(`new-accepted-${i}`);
      w.planned(section(line));
      const r = await w.run("route.sh");
      assert.equal(r.code, 0, r.out + r.err);
    });
  }

  test("without the rule and the section, Route seals with the same notes as before", async () => {
    const w = project("new-no-rule", "Rules.");
    w.planned("");
    const r = await w.run("route.sh");
    assert.equal(r.code, 0, r.out + r.err);
    assert.deepEqual(w.notes().map((n) => n.replace(/seal [0-9a-f]{16}/, "seal X")), [
      "Route: the reviewer is Review.standard, as Plan chose (0 file(s) besides documentation).",
      "Route: Plan wrote no .transit/touch.txt, so this card declares no paths and Nexus cannot hold it back for overlapping another.",
      "Sealed 2 file(s), seal X.",
    ]);
  });

  test("the three roles of both sets hold the rules, and an install fills rules_files in", () => {
    const pkg = parseYaml(fs.readFileSync(path.join(PACKAGE, "package.yaml"), "utf8")) as { parameters: Record<string, string>[] };
    const param = pkg.parameters[pkg.parameters.findIndex((p) => p.name === "changelog_files") + 1]!;
    assert.deepEqual([param.name, param.type, param.default, param.pattern], ["rules_files", "text", "AGENTS.md CONTRIBUTING.md", "^[A-Za-z0-9._/-]+( [A-Za-z0-9._/-]+)*$"]);
    const holds: Record<string, string[]> = {
      planner: ["## Tests for what is new", "`{{ param.rules_files }}`", "see it **fail**", "## New by tests", "Build, <file>::<test>", "no test, because <why>"],
      builder: ["fails until your change makes it pass", "## New by tests", "bash .transit/lib.sh merge-tests", "Do not edit a file it prints as `joined` or `cannot join`", "report `blocked` with the name", "Every other conflict, under `tests/` too, is yours to resolve"],
      reviewer: ["`{{ param.rules_files }}`", "## New by tests", "5. **A new test the project does not class.**", "9. **A new test that cannot fail.**"],
    };
    for (const set of ["set1-process", "set2-http"]) {
      for (const [role, phrases] of Object.entries(holds)) {
        const text = fs.readFileSync(path.join(PACKAGE, "capsules", set, role, "instructions.md"), "utf8");
        for (const phrase of phrases) assert.ok(text.includes(phrase), `${set}/${role}: ${phrase}`);
        if (role === "builder") continue;
        const installed = fs.readFileSync(path.join(INSTALLED, ".nexus", "transit", "capsules", set, role, "instructions.md"), "utf8");
        assert.ok(installed.includes("AGENTS.md CONTRIBUTING.md"), `${set}/${role}`);
        assert.ok(!installed.includes("param.rules_files"), `${set}/${role}`);
      }
    }
  });
});

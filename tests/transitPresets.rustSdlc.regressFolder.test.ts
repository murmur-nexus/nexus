// 12b822cd: preset-runtime-rust-sdlc's regression comparison leaves its folder nowhere: the package's own regress.sh, guard.sh
// and the cleaning line of observe.sh with a stand-in `cargo`, on the boards of rustSdlcGithub.ts. The stand-in writes a
// target folder as cargo does and prints test results.
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { spawnScript } from "../src/transit/run/index.js";
import { bash, commit, git, PACKAGE, TMP, world, write, type Ran, type World } from "./support/rustSdlcGithub.js";

// Guard refuses a verify folder under /tmp, where the other folders of a world are.
const VERIFY = fs.mkdtempSync("/var/tmp/nexus-rsdlc-build-output-");
after(() => fs.rmSync(VERIFY, { recursive: true, force: true }));

function walk(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]));
}
const tags = (dir: string): string[] => walk(dir).filter((f) => path.basename(f) === "CACHEDIR.TAG");

/**
 * The stand-in cargo. `cargo test` passes on both sides, unless the source says `broken`; with STUB_TRUNK_FAILS the
 * trunk does not compile. With STUB_WAITS it makes its target folder, names itself in that file and waits.
 */
const CARGO = `#!/bin/bash
dir=target prev=
for a in "$@"; do [ "$prev" = --target-dir ] && dir="$a"; prev="$a"; done
mkdir -p "$dir/debug" && echo tag > "$dir/CACHEDIR.TAG"
printf '%s %s\\n' "$1" "$dir" >> "$STUB_LOG"
[ -z "\${STUB_WAITS:-}" ] || { echo $$ > "$STUB_WAITS"; exec sleep 60; }
case "$1" in
  test)
    if [ -n "\${STUB_TRUNK_FAILS:-}" ] && ! grep -q change src/lib.rs; then echo 'error: could not compile tally'; exit 101; fi
    echo 'test tests::stays ... ok'
    if grep -q broken src/lib.rs; then echo 'test tests::adds ... FAILED'; echo 'test result: FAILED. 1 passed; 1 failed'; exit 101; fi
    echo 'test tests::adds ... ok'; echo 'test result: ok. 2 passed; 0 failed' ;;
  build)
    echo program > "$dir/debug/tally"
    printf '{"reason":"compiler-artifact","executable":"%s","target":{"kind":["bin"]}}\\n' "$dir/debug/tally" ;;
esac
`;

/** Removing a regression folder takes a second, and says that it started. */
const SLOW_RM = `#!/bin/bash
case "$*" in *regress-*.gone.*) echo x >> "$STUB_RM"; sleep 1 ;; esac
PATH="\${PATH#*:}" exec rm "$@"
`;

interface Compare extends World {
  key: string;
  cache: string;
  env: NodeJS.ProcessEnv;
  bundle: string;
  /** What is in the cache folder for the comparison of any clone. */
  regress: () => string[];
  run: (script: "regress.sh" | "guard.sh", env?: NodeJS.ProcessEnv) => Promise<Ran>;
  log: () => string[];
}

/** The card's clone as a cargo project whose change is `change`, with the package's own scripts in it. */
function compareWorld(name: string, change = "change"): Compare {
  const w = world(name);
  const seed = path.join(w.dir, "trunk");
  git(w.dir, ["clone", "-q", `file://${w.github.remote}`, seed]);
  write(path.join(seed, "Cargo.toml"), '[package]\nname = "tally"\nversion = "0.1.0"\n');
  write(path.join(seed, "src", "main.rs"), "fn main() {}\n");
  git(seed, ["add", "."]);
  commit(seed, "src/lib.rs", "// trunk\n");
  git(seed, ["push", "-q", "origin", "main"]);
  git(w.clone, ["fetch", "-q", `file://${w.github.remote}`, "+main:refs/remotes/origin/main"]);
  git(w.clone, ["rebase", "-q", "origin/main"]);
  commit(w.clone, "src/lib.rs", `// ${change}\n`);
  write(path.join(w.clone, ".transit", "contract.md"), "| C1 | new | prints demo | run it | exit 0 |\n");
  for (const s of ["regress.sh", "guard.sh"]) fs.copyFileSync(path.join(PACKAGE, "scripts", s), path.join(w.clone, ".transit", s));
  const verify = path.join(VERIFY, name);
  const conf = path.join(w.clone, ".transit", "machine.conf");
  fs.writeFileSync(conf, fs.readFileSync(conf, "utf8").replace(/^RSDLC_VERIFY_DIR=.*$/m, `RSDLC_VERIFY_DIR="${verify}"`));
  write(path.join(w.github.bin, "cargo"), CARGO, 0o755);
  const cache = path.join(w.dir, "cache");
  const log = path.join(w.dir, "cargo.log");
  const env = { ...w.env, RSDLC_BOARD: w.board, STUB_LOG: log };
  // What must outlive every script: another clone's comparison, this clone's build folder, the vendored crates.
  for (const f of ["regress-0123456789/target-base/CACHEDIR.TAG", "target-0123456789/CACHEDIR.TAG", "vendor/serde/lib.rs"]) write(path.join(cache, f), "x\n");
  return {
    ...w,
    key: createHash("sha1").update(`${w.clone}\n`).digest("hex").slice(0, 10),
    cache,
    env,
    bundle: path.join(verify, "bundles", "c1"),
    regress: () => fs.readdirSync(cache).filter((f) => f.startsWith("regress-")).sort(),
    run: (script, more) => bash([path.join(w.clone, ".transit", script)], w.clone, { ...env, ...more }),
    log: () => fs.readFileSync(log, "utf8").split("\n").filter(Boolean),
  };
}

const OTHERS = ["regress-0123456789"];

function othersStay(w: Compare): void {
  assert.deepEqual(w.regress(), OTHERS);
  for (const f of ["regress-0123456789/target-base/CACHEDIR.TAG", "target-0123456789/CACHEDIR.TAG", `target-${w.key}/CACHEDIR.TAG`, "vendor/serde/lib.rs"]) {
    assert.ok(fs.existsSync(path.join(w.cache, f)), f);
  }
}

/** The comparison's lines, without its commits and times. */
const lines = (out: string): string[] =>
  out.trimEnd().split("\n").map((l) => l.replace(/trunk [0-9a-f]{7,} against [0-9a-f]{7,}/, "trunk A against B").replace(/took \d+ s$/, "took N s"));

const HEAD = ["regression comparison, in an ordinary checkout, trunk A against B:", "  tally\t--lib\t-"];
const VARIATIONS = ["home_under_tmp", "tree_under_tmp", "umask_0002", "no_cargo_target_dir"];
const SAME = [
  ...HEAD,
  "  tally --lib: 2 pass on trunk; 0 of them fail with the change",
  ...VARIATIONS.flatMap((v) => [`variation ${v}:`, `  tally --lib (under ${v}): 2 pass on trunk; 0 of them fail with the change`, `variation ${v} took N s`]),
  "regression comparison: nothing that passes on trunk fails with the change (10 tests compared)",
];
const REGRESSED = [...HEAD, "  tally --lib: 2 pass on trunk; 1 of them fail with the change", "REGRESSED tally tests::adds"];
const NOT_RUN = [...HEAD, "error: could not compile tally", "regression comparison: tally --lib did not run on trunk in the card's situation"];

// Each test has its own folders and waits on processes, so they run side by side.
describe("the regression comparison's folder", { concurrency: 8 }, () => {
for (const [what, change, env, regressCode, guardCode, printed] of [
  ["nothing regressed", "change", {}, 0, 0, SAME],
  ["a test regressed", "change broken", {}, 3, 99, REGRESSED],
  ["the trunk does not run", "change", { STUB_TRUNK_FAILS: "1" }, 1, 1, NOT_RUN],
] as [string, string, NodeJS.ProcessEnv, number, number, string[]][]) {
  test(`S12: regress.sh alone removes it and exits ${regressCode} as before when ${what}`, async () => {
    const w = compareWorld(`regress-${regressCode}`, change);
    const r = await w.run("regress.sh", env);
    assert.equal(r.code, regressCode, `${r.out}\n${r.err}`);
    assert.deepEqual(lines(r.out), printed);
    assert.ok(w.log().includes(`test ${w.cache}/regress-${w.key}/target-base`), w.log().join("\n"));
    othersStay(w);
  });

  test(`S12: Guard removes it and exits ${guardCode} as before when ${what}`, async () => {
    const w = compareWorld(`guard-${guardCode}`, change);
    const r = await w.run("guard.sh", env);
    assert.equal(r.code, guardCode, `${r.out}\n${r.err}`);
    assert.deepEqual(lines(r.out), printed);
    othersStay(w);
    if (guardCode === 0) {
      for (const side of ["main", "result"]) assert.deepEqual(fs.readdirSync(path.join(w.bundle, "bin", side)), ["tally"], side);
      assert.deepEqual(tags(w.bundle), []);
      // The result's programs are built where the comparison built its tests.
      assert.ok(w.log().includes(`build ${w.cache}/regress-${w.key}/target-result`), w.log().join("\n"));
    } else assert.match(r.err, guardCode === 99 ? /^Guard refused: tests that pass on main fail .*tally tests::adds;/ : /^Guard could not finish: the regression comparison could not run: /);
  });
}

async function until(what: string, ms: number, done: () => boolean): Promise<void> {
  const by = Date.now() + ms;
  while (!done()) {
    assert.ok(Date.now() < by, `not within ${ms} ms: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

for (const script of ["regress.sh", "guard.sh"] as const) {
  test(`S13: ${script} stopped while cargo runs leaves no folder behind, though the removal outlasts the script`, async () => {
    const w = compareWorld(`stopped-${script}`);
    write(path.join(w.github.bin, "rm"), SLOW_RM, 0o755);
    const waits = path.join(w.dir, "waits");
    const rm = path.join(w.dir, "rm.log");
    // As Nexus runs a script stage: SIGTERM to its group, SIGKILL 5 s later, and what is left of the group with the shell.
    const run = await spawnScript({ script: `exec bash .transit/${script}`, cwd: w.clone, env: { ...w.env, STUB_WAITS: waits, STUB_RM: rm }, timeoutMs: 60_000, outputFile: null });
    await until("cargo runs", 20_000, () => fs.existsSync(waits));
    assert.deepEqual(w.regress(), [...OTHERS, `regress-${w.key}`].sort());
    const asked = Date.now();
    await run.stop();
    assert.equal((await run.ended).stoppedByTransit, "stop");
    await until("the folder is gone", 10_000 - (Date.now() - asked), () => w.regress().length === OTHERS.length);
    assert.ok(fs.existsSync(rm), "the slow removal ran");
    othersStay(w);
  });
}

test("S13: a script stopped while it removes the folder at its normal end leaves none either", async () => {
  const w = compareWorld("stopped-removing");
  write(path.join(w.github.bin, "rm"), SLOW_RM, 0o755);
  const rm = path.join(w.dir, "rm.log");
  const run = await spawnScript({ script: "exec bash .transit/regress.sh", cwd: w.clone, env: { ...w.env, STUB_RM: rm }, timeoutMs: 60_000, outputFile: null });
  await until("the removal runs", 30_000, () => fs.existsSync(rm));
  await run.stop();
  await until("the folder is gone", 10_000, () => w.regress().length === OTHERS.length);
  othersStay(w);
});

test("S13: what a killed script left under the same key is gone after the next run, also without write permission", async () => {
  const w = compareWorld("leftover");
  for (const f of [`regress-${w.key}/target-base/old`, `regress-${w.key}.gone.1/target-main/old`, `regress-${w.key}.gone.2/base/ro/old`]) write(path.join(w.cache, f), "x\n");
  fs.chmodSync(path.join(w.cache, `regress-${w.key}.gone.2`, "base", "ro"), 0o500);
  const r = await w.run("regress.sh");
  assert.equal(r.code, 0, r.err);
  othersStay(w);
});

test("S14: Observe's cleaning line removes regression and build folders older than 7 days and no younger one", () => {
  const cache = path.join(TMP, "observe-cache");
  const days = (n: number): Date => new Date(Date.now() - n * 24 * 3600 * 1000);
  for (const [name, age] of [["regress-a", 9], ["target-c", 9], ["regress-b", 1], ["clone-observe-d", 9]] as const) {
    write(path.join(cache, name, "file"), "x\n");
    fs.utimesSync(path.join(cache, name), days(age), days(age));
  }
  const cleaning = fs.readFileSync(path.join(PACKAGE, "scripts", "observe.sh"), "utf8").split("\n").filter((l) => l.startsWith("find "));
  assert.equal(cleaning.length, 1);
  execFileSync("bash", ["-c", cleaning[0]], { env: { ...process.env, RSDLC_CACHE: cache } });
  assert.deepEqual(fs.readdirSync(cache).sort(), ["clone-observe-d", "regress-b"]);
});
});

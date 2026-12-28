// preset-runtime-rust-sdlc's land-check.sh, Ship's check: the whole suite of the candidate, in a build slot of its own, with no
// login of the board's; and with land-precheck.sh on a real tick engine, a rejection and then a landing. `cargo` is a
// stand-in that records what it is asked.
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { world as queueWorld } from "./support/mergeQueue.js";
import { git, INSTALLED, world, write, type Ran, type World } from "./support/rustSdlcBoard.js";

const VERIFY = fs.mkdtempSync("/var/tmp/nexus-rsdlc-land-");
after(() => fs.rmSync(VERIFY, { recursive: true, force: true }));

/**
 * One line a call: the arguments, whether it is offline and its target folder. It fails with a failing test's output where
 * the checkout holds `broken`, waits while the file named in STUB_WAIT is absent, and says the project has no doc test
 * where STUB_DOCTEST is `false`. Its `vendor` fails while `vendor-fails` is beside its folder.
 */
const CARGO = `#!/bin/bash
dir="$(cd "$(dirname "$0")/.." && pwd)"
[ "$1" = metadata ] || echo "$*|offline=\${CARGO_NET_OFFLINE:-}|$(basename "\${CARGO_TARGET_DIR:-none}")" >> "$dir/cargo.log"
case "$1" in
  vendor) [ ! -f "$dir/vendor-fails" ] || { echo "error: no network" >&2; exit 101; }; mkdir -p "$3" ;;
  metadata) printf '{"packages":[{"targets":[{"doctest":%s}]}]}\\n' "\${STUB_DOCTEST:-true}" ;;
  test|nextest)
    [ -z "\${STUB_WAIT:-}" ] || while [ ! -e "$STUB_WAIT" ]; do sleep 0.05; done
    if [ -e broken ]; then echo 'test tests::adds_two ... FAILED'; echo 'test result: FAILED. 0 passed; 1 failed'; exit 101; fi
    exit "\${STUB_EXIT:-0}" ;;
esac
`;
const REGISTRY_LOCK = 'version = 4\n[[package]]\nname = "itoa"\nversion = "1.0.0"\nsource = "registry+https://github.com/rust-lang/crates.io-index"\n';
const CLASSES = "[profile.class-capsule]\n[profile.class-isolation]\n";

interface Check extends World {
  /** The queue's checkout of the commit that would land. */
  candidate(name: string, files?: Record<string, string>): string;
  check(candidate: string, env?: NodeJS.ProcessEnv): Promise<Ran>;
  calls(): string[];
  cache: string;
}

/** `programs` are stand-ins beside `cargo`; no other cargo-nextest of this machine is on PATH. */
function checkWorld(name: string, programs: Record<string, string> = {}): Check {
  const w = world(name);
  write(path.join(w.bin, "cargo"), CARGO, 0o755);
  for (const [program, text] of Object.entries(programs)) write(path.join(w.bin, program), text, 0o755);
  const PATH = w.env.PATH!.split(":").filter((d) => d === w.bin || !fs.existsSync(path.join(d, "cargo-nextest"))).join(":");
  return {
    ...w,
    cache: path.join(w.dir, "cache"),
    candidate(dir, files = { "Cargo.toml": '[package]\nname = "tally"\n' }) {
      const candidate = path.join(w.dir, dir);
      git(w.dir, ["clone", "-q", w.clone, candidate]);
      for (const [file, text] of Object.entries(files)) write(path.join(candidate, file), text);
      git(candidate, ["add", "-A"]);
      git(candidate, ["commit", "-q", "--allow-empty", "-m", "candidate"]);
      return candidate;
    },
    check: (candidate, env = {}) =>
      new Promise((resolve) => {
        execFile("bash", [path.join(w.clone, ".transit", "land-check.sh")], { cwd: candidate, env: { ...w.env, PATH, ...env }, encoding: "utf8" }, (err, out, stderr) =>
          resolve({ code: err ? (typeof err.code === "number" ? err.code : null) : 0, out, err: stderr }),
        );
      }),
    calls: () => (fs.existsSync(path.join(w.dir, "cargo.log")) ? fs.readFileSync(path.join(w.dir, "cargo.log"), "utf8").split("\n").filter(Boolean) : []),
  };
}

const NEXTEST = { "cargo-nextest": "#!/bin/sh\nexit 0\n" };
const SCOPE = '#!/bin/bash\nwhile [ "$1" != -- ]; do shift; done\nshift\nexec "$@"\n';
const commands = (w: Check): string[] => w.calls().map((l) => l.split("|")[0]);
const age = (file: string): number => Date.now() - fs.statSync(file).mtimeMs;

describe("preset-runtime-rust-sdlc's landing check", { concurrency: 8 }, () => {
  test("without cargo-nextest the whole suite is one cargo test, offline, in the slot's build folder", async () => {
    const w = checkWorld("check-plain");
    const r = await w.check(w.candidate("c"));
    assert.equal(r.code, 0, r.out + r.err);
    assert.deepEqual(w.calls(), ["test --workspace|offline=true|target-land-1"]);
  });

  for (const [what, env, want] of [
    ["a library", {}, ["nextest run --workspace", "test --doc --workspace"]],
    ["only binaries, so no doc test", { STUB_DOCTEST: "false" }, ["nextest run --workspace"]],
  ] as const) {
    test(`with cargo-nextest it runs the tests and then the doc tests: ${what}`, async () => {
      const w = checkWorld(`check-nextest-${want.length}`, NEXTEST);
      const r = await w.check(w.candidate("c"), env);
      assert.equal(r.code, 0, r.out + r.err);
      assert.deepEqual(commands(w), [...want]);
    });
  }

  test("a project with no tests passes: cargo-nextest's exit 4", async () => {
    const w = checkWorld("check-none", NEXTEST);
    const r = await w.check(w.candidate("c"), { STUB_EXIT: "4", STUB_DOCTEST: "false" });
    assert.equal(r.code, 0, r.out + r.err);
  });

  test("a project with test classes runs both classes and the doc tests", async () => {
    const w = checkWorld("check-classes", { ...NEXTEST, "systemd-run": SCOPE });
    const r = await w.check(w.candidate("c", { "Cargo.toml": "[workspace]\n", ".config/nextest.toml": CLASSES }));
    assert.equal(r.code, 0, r.out + r.err);
    assert.deepEqual(commands(w), ["nextest run --profile class-capsule --no-fail-fast", "nextest run --profile class-isolation --no-fail-fast", "test --doc --workspace"]);
  });

  test("a test that fails on the candidate fails the check, and its output ends with the test's name", async () => {
    const w = checkWorld("check-fails");
    const r = await w.check(w.candidate("c", { broken: "" }));
    assert.equal(r.code, 101, r.out + r.err);
    assert.match(r.out.trimEnd().split("\n").slice(-2).join("\n"), /tests::adds_two \.\.\. FAILED\ntest result: FAILED/);
  });

  test("dependencies are vendored into the slot's own folder, and ones that cannot be fail the check with that reason", async () => {
    const w = checkWorld("check-vendor");
    const candidate = w.candidate("c", { "Cargo.toml": "[workspace]\n", "Cargo.lock": REGISTRY_LOCK });
    write(path.join(w.dir, "vendor-fails"), "");
    const failed = await w.check(candidate);
    assert.equal(failed.code, 1);
    assert.equal(failed.out, "could not vendor the dependencies (cargo vendor --locked failed)\n");
    fs.rmSync(path.join(w.dir, "vendor-fails"));
    const r = await w.check(candidate);
    assert.equal(r.code, 0, r.out + r.err);
    assert.ok(w.calls().some((l) => l.startsWith(`vendor --locked ${path.join(w.cache, "vendor-land-1")}/`)), w.calls().join("\n"));
    assert.equal(w.calls().at(-1), "test --workspace|offline=true|target-land-1");
  });

  test("two candidates at once take two slots, the next one takes a slot that was left, and its files and folders are touched", async () => {
    const w = checkWorld("check-slots");
    const gate = path.join(w.dir, "go");
    const first = w.candidate("a");
    const running = [w.check(first, { STUB_WAIT: gate })];
    for (const stop = Date.now() + 30_000; w.calls().length < 1; await new Promise((r) => setTimeout(r, 20))) assert.ok(Date.now() < stop);
    running.push(w.check(w.candidate("b"), { STUB_WAIT: gate }));
    for (const stop = Date.now() + 30_000; w.calls().length < 2; await new Promise((r) => setTimeout(r, 20))) assert.ok(Date.now() < stop);
    write(gate, "");
    for (const r of await Promise.all(running)) assert.equal(r.code, 0, r.out + r.err);
    assert.deepEqual(w.calls().map((l) => l.split("|")[2]), ["target-land-1", "target-land-2"]);

    const old = new Date("2020-01-01T00:00:00Z");
    const next = w.candidate("c");
    const touched = [path.join(next, "src", "mine.txt"), path.join(w.cache, "target-land-1"), path.join(w.cache, "vendor-land-1")];
    for (const f of touched) fs.utimesSync(f, old, old);
    const r = await w.check(next);
    assert.equal(r.code, 0, r.out + r.err);
    assert.equal(w.calls().at(-1)!.split("|")[2], "target-land-1");
    for (const f of touched) assert.ok(age(f) < 60_000, f);
  });

  test("the project's tests see neither the board's git login nor the token", async () => {
    const w = checkWorld("check-env");
    write(path.join(w.bin, "cargo"), `#!/bin/sh\nenv > "${w.dir}/test.env"\n`, 0o755);
    const r = await w.check(w.candidate("c"), {
      GITHUB_TOKEN: "ghp_secret",
      GIT_CONFIG_PARAMETERS: "'user.name=x'",
      GIT_CONFIG_COUNT: "2",
      GIT_CONFIG_KEY_0: "credential.helper",
      GIT_CONFIG_VALUE_0: "",
      GIT_CONFIG_KEY_1: "credential.helper",
      GIT_CONFIG_VALUE_1: "!bash git-credential.sh",
    });
    assert.equal(r.code, 0, r.out + r.err);
    const env = fs.readFileSync(path.join(w.dir, "test.env"), "utf8").split("\n");
    assert.deepEqual(env.filter((l) => /^(GIT_CONFIG_(COUNT|KEY|VALUE|PARAMETERS)|GITHUB_TOKEN)/.test(l)).sort(), ["GIT_CONFIG_COUNT=1", "GIT_CONFIG_KEY_0=commit.gpgsign", "GIT_CONFIG_VALUE_0=false"]);
    assert.ok(env.includes("CARGO_NET_OFFLINE=true"));
  });
});

test("on a real tick engine a card the precheck or the check refuses goes back to Build, and what then lands is the commit the check ran on", async () => {
  const gates = path.join(VERIFY, "gates");
  const verify = path.join(VERIFY, "verify");
  fs.mkdirSync(gates);
  // Stands for Build, Guard and Verify: takes the broken file out and records the commit that results.
  const record = `head="$(git rev-parse HEAD)"; mkdir -p ${verify}/bundles/$card_id ${verify}/work/$card_id; echo "$head" > ${verify}/bundles/$card_id/commit; echo "Commit: $head" > ${verify}/work/$card_id/verification.md`;
  const q = await queueWorld("rsdlc-land", {
    cards: [{ title: "card 1", stage: "Land" }],
    patch: (land, preset) => {
      const executor = land.executor as Record<string, unknown>;
      executor.precheck = 'bash "$workspace/.transit/land-precheck.sh"';
      executor.check = 'bash "$workspace/.transit/land-check.sh"';
      const build = (preset.stages as { name: string; executor: Record<string, unknown> }[]).find((s) => s.name === "Build")!;
      build.executor.apply = `cd "$workspace" && { [ ! -e broken ] || { git rm -q broken && git commit -qm fix; }; } && ${record}`;
    },
  });
  const bin = path.join(gates, "bin");
  write(path.join(bin, "cargo"), CARGO.replace('case "$1" in', 'git rev-parse HEAD >> "$dir/tested"\ncase "$1" in'), 0o755);
  const saved = { PATH: process.env.PATH, RSDLC_CACHE: process.env.RSDLC_CACHE };
  process.env.PATH = [bin, ...saved.PATH!.split(":").filter((d) => !fs.existsSync(path.join(d, "cargo-nextest")))].join(":");
  process.env.RSDLC_CACHE = path.join(gates, "cache");
  after(() => Object.assign(process.env, saved));

  const clone = q.clone(0);
  fs.appendFileSync(path.join(clone, ".git", "info", "exclude"), ".transit/\n");
  const scripts = path.join(INSTALLED, ".nexus", "transit", "scripts");
  for (const f of ["lib.sh", "stack.sh", "board.conf", "machine.conf", "land-check.sh", "land-precheck.sh"]) write(path.join(clone, ".transit", f), fs.readFileSync(path.join(scripts, f), "utf8"));
  const conf = path.join(clone, ".transit", "machine.conf");
  fs.writeFileSync(conf, fs.readFileSync(conf, "utf8").replace(/^RSDLC_VERIFY_DIR=.*$/m, `RSDLC_VERIFY_DIR="${verify}"`));
  q.commit(0, "broken");

  // No record yet: the precheck refuses. Build records the fixed commit, which the check passes and the queue lands.
  const start = q.main();
  await q.until(async () => (await q.card(0)).stage === "Done", "the card to land");
  const events = JSON.stringify(await q.board.listEvents({ cardId: q.cards[0].cardId }));
  assert.match(events, /Guard's record of the commit is missing/);
  const tested = fs.readFileSync(path.join(gates, "tested"), "utf8").trim().split("\n");
  assert.equal(q.main(), tested.at(-1), "what landed is what the check ran on");
  assert.notEqual(q.main(), start);
  assert.ok(!q.files().includes("broken"));
});

test("on a real tick engine a failing test sends the card to Build with the test's name in the note, and the trunk stays", async () => {
  const dir = path.join(VERIFY, "failing");
  const q = await queueWorld("rsdlc-reject", {
    cards: [{ title: "card 1", stage: "Land" }],
    patch: (land) => {
      (land.executor as Record<string, unknown>).check = 'bash "$workspace/.transit/land-check.sh"';
      land.on_outcome = { rejected: { return_to: "Wait" } };
    },
  });
  write(path.join(dir, "bin", "cargo"), CARGO, 0o755);
  const saved = { PATH: process.env.PATH, RSDLC_CACHE: process.env.RSDLC_CACHE };
  process.env.PATH = [path.join(dir, "bin"), ...saved.PATH!.split(":").filter((d) => !fs.existsSync(path.join(d, "cargo-nextest")))].join(":");
  process.env.RSDLC_CACHE = path.join(dir, "cache");
  after(() => Object.assign(process.env, saved));
  const clone = q.clone(0);
  fs.appendFileSync(path.join(clone, ".git", "info", "exclude"), ".transit/\n");
  const scripts = path.join(INSTALLED, ".nexus", "transit", "scripts");
  for (const f of ["lib.sh", "stack.sh", "board.conf", "machine.conf", "land-check.sh"]) write(path.join(clone, ".transit", f), fs.readFileSync(path.join(scripts, f), "utf8"));
  q.commit(0, "broken");
  const start = q.main();
  await q.until(async () => (await q.card(0)).stage === "Wait", "the card to be rejected");
  assert.match(JSON.stringify(await q.board.listEvents({ cardId: q.cards[0].cardId })), /tests::adds_two \.\.\. FAILED/);
  assert.equal(q.main(), start);
});

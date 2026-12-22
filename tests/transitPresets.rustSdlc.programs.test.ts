// 12604fd8: `board.sh start` and `board.sh preflight` of preset-runtime-rust-sdlc start each program inside the Build, Review and
// Verify capsules (`mur doctor --programs`) and compile the trunk's tests once, offline, before any card runs. `mur` and
// GitHub are the stand-in of murToolGithub.ts; `cargo` is the one below. What the manifests hold is in
// transitPresetsRustSdlc.sets.test.ts.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { bash, git, installWithExtraPrograms, world, write, type Ran, type World } from "./support/rustSdlcGithub.js";

installWithExtraPrograms("python3,cmake", "npm");

const NOTHING_STARTED = "preflight: nothing was started. Missing: ";
const CAPSULES = "builder, reviewer and verifier capsules";
const COMPILING = "note     compiling the tests of main (the first time can take as long as a full build)";
const LOCK = "version = 4\n";
const REGISTRY_LOCK = `${LOCK}[[package]]\nname = "itoa"\nversion = "1.0.0"\nsource = "registry+https://github.com/rust-lang/crates.io-index"\n`;
const CRATE = { "Cargo.toml": '[package]\nname = "tally"\n', "Cargo.lock": LOCK, "tests/adds.rs": "fn adds() {}\n" };

/**
 * Records its arguments, whether it is offline and its target folder, one line a call. As the real one does, `vendor` fails
 * where .cargo/config.toml says offline. A compile fails the way rustc words it when a file under tests/ holds BROKEN or
 * NOLIB, and never ends when one holds SLOW.
 */
const CARGO = `#!/bin/bash
dir="$(cd "$(dirname "$0")/.." && pwd)"
echo "$*|offline=\${CARGO_NET_OFFLINE:-}|$(basename "\${CARGO_TARGET_DIR:-none}")" >> "$dir/cargo.log"
case "$1" in
  vendor)
    [ ! -f "$dir/vendor-fails" ] && ! grep -q 'offline = true' .cargo/config.toml 2>/dev/null || { echo "error: no network" >&2; exit 101; }
    mkdir -p "$3" ;;
  test|nextest)
    if grep -rqs SLOW tests; then echo $$ > "$dir/cargo.pid"; exec sleep 300; fi
    if grep -rqs NOLIB tests; then
      printf 'error: linking with \`cc\` failed: exit status: 1\\n  |\\n  = note: rust-lld: error: unable to find library -lfoo\\n' >&2; exit 101
    fi
    if grep -rqs BROKEN tests; then
      printf 'warning: unused variable\\n --> src/lib.rs:1:1\\n' | sed 2d >&2
      printf 'error[E0425]: cannot find function \`missing\` in this scope\\n  --> tests/adds.rs:3:30\\n   |\\nerror: could not compile\\n' >&2; exit 101
    fi ;;
esac
`;

/** A world whose project this machine's git can read, with the stand-in cargo, and `files` on origin's main. */
function programsWorld(name: string, files: Record<string, string> = CRATE, opts: Parameters<typeof world>[1] = { extraPrograms: "python3,cmake" }): World {
  const w = world(name, opts);
  git(w.project, ["remote", "set-url", "origin", `file://${w.github.remote}`]);
  for (const c of ["cargo", "cargo-nextest"]) write(path.join(w.github.bin, c), CARGO, 0o755);
  w.github.openPr("main", { head_ref: "someone/else" });
  push(w, files);
  return w;
}

/** Commits `files` to origin's main. */
function push(w: World, files: Record<string, string>): void {
  const other = path.join(w.dir, "other");
  if (!fs.existsSync(other)) git(w.dir, ["clone", "-q", `file://${w.github.remote}`, other]);
  for (const [f, text] of Object.entries(files)) write(path.join(other, f), text);
  git(other, ["add", "-A"]);
  git(other, ["commit", "-q", "--allow-empty", "-m", "trunk"]);
  git(other, ["push", "-q", "origin", "main"]);
}

const board = (w: World, command: "start" | "preflight", env: NodeJS.ProcessEnv = {}): Promise<Ran> =>
  bash([path.join(w.board, "scripts", "board.sh"), command], w.dir, { ...w.env, RUSTUP_TOOLCHAIN: "stable", ...env });

const lines = (w: World, file: string): string[] => (fs.existsSync(path.join(w.dir, file)) ? fs.readFileSync(path.join(w.dir, file), "utf8").split("\n").filter(Boolean) : []);
const compiles = (w: World): string[] => lines(w, "cargo.log").filter((l) => /^(test|nextest)/.test(l));
/** The lines from the first of the two checks on. */
const checked = (r: Ran): string[] => r.out.trimEnd().split("\n").slice(r.out.split("\n").findIndex((l) => l.includes("can read origin")) + 1);
const daemons = (w: World): string[] => lines(w, "nexus.log").filter((l) => l.startsWith('["transit","daemon"'));
const clones = (w: World): string[] => fs.readdirSync(path.join(w.dir, "cache")).filter((f) => f.startsWith("clone-") && !f.endsWith(".log"));
const probes = (w: World): string => git(w.github.remote, ["for-each-ref", "refs/heads/rsdlc-preflight-*"]);

/** What a failed run must be: exit 1, every MISSING reason on the one stderr line, no daemon, no branch left. */
function assertStopped(w: World, r: Ran, reasons: string[]): void {
  assert.equal(r.code, 1, r.out);
  assert.deepEqual(r.out.split("\n").filter((l) => l.startsWith("MISSING")), reasons.map((x) => `MISSING  ${x}`));
  assert.equal(r.err, `${NOTHING_STARTED}${reasons.join("; ")}\n`);
  assert.deepEqual(daemons(w), []);
  assert.equal(probes(w), "");
  w.clean();
}

/** A stand-in for `program` on this machine, which records its arguments and exits with `code`. */
function onHost(w: World, program: string, code: number): void {
  write(path.join(w.github.bin, program), `#!/bin/sh\necho "$*" >> "${w.dir}/${program}.log"\nexit ${code}\n`, 0o755);
}

/** Changes a setting of the installed board.conf. */
function setting(w: World, name: string, value: string): void {
  const conf = path.join(w.board, "scripts", "board.conf");
  const text = fs.readFileSync(conf, "utf8");
  const next = text.replace(new RegExp(`^${name}=.*$`, "m"), `${name}="${value}"`);
  assert.notEqual(next, text);
  fs.writeFileSync(conf, next);
}

describe("preset-runtime-rust-sdlc checks the programs and the tests", { concurrency: 8 }, () => {
test("start runs the programs in the three capsules, compiles the trunk's tests offline, then starts the daemon", async () => {
  const w = programsWorld("happy");
  const head = git(w.project, ["rev-parse", "HEAD"]);
  const status = git(w.project, ["status", "--porcelain", "--ignored"]);
  const r = await board(w, "start");
  assert.equal(r.code, 0, r.out + r.err);
  assert.equal(r.err, "");
  assert.deepEqual(checked(r), [`ok       the ${CAPSULES} run: cargo, python3, cmake`, COMPILING, "ok       the tests of main compile", "preflight: all present"]);
  assert.deepEqual(daemons(w), [JSON.stringify(["transit", "daemon", "--project", w.project])]);
  assert.deepEqual(w.github.runs().filter((a) => a[0] === "doctor"), Array(3).fill(["doctor", "--json", "--programs", "cargo,python3,cmake"]));
  const [clone] = clones(w);
  assert.match(clone, /^clone-preflight-[0-9a-f]{8}$/);
  assert.deepEqual(lines(w, "cargo.log"), [`test --workspace --no-run --all-targets -q|offline=true|target-${clone.slice("clone-".length)}`]);
  assert.equal(git(path.join(w.dir, "cache", clone), ["rev-parse", "HEAD"]), w.github.tip("main"));
  // The project's checkout is as it was: only its view of origin's main moved.
  assert.equal(git(w.project, ["rev-parse", "HEAD"]), head);
  assert.equal(git(w.project, ["status", "--porcelain", "--ignored"]), status);
  assert.equal(git(w.project, ["rev-parse", "refs/remotes/origin/main"]), w.github.tip("main"));
  assert.equal(probes(w), "");
  w.clean();
});

test("one start names a program that is missing and tests that do not compile; once both are mended the next one passes", async () => {
  const w = programsWorld("both", { ...CRATE, "tests/adds.rs": "BROKEN\n" });
  w.github.update((s) => void (s.doctor.refuses = { cmake: { cause: "not-installed", reason: "cmake is not on the capsule's PATH" } }));
  const r = await board(w, "start");
  const log = path.join(w.dir, "cache", `${clones(w)[0]}.log`);
  assertStopped(w, r, [
    `cmake does not run in the ${CAPSULES}: cmake is not on the capsule's PATH; install it on this machine`,
    `the tests of main do not compile: error[E0425]: cannot find function \`missing\` in this scope at tests/adds.rs:3:30 (cargo's output: ${log})`,
  ]);
  assert.match(fs.readFileSync(log, "utf8"), /^warning: unused variable\nerror\[E0425\]/);
  w.github.update((s) => void (s.doctor.refuses = {}));
  push(w, { "tests/adds.rs": "fn adds() {}\n" });
  const again = await board(w, "start");
  assert.equal(again.code, 0, again.out + again.err);
  assert.equal(daemons(w).length, 1);
});

test("a missing library is named by its -l name", async () => {
  const w = programsWorld("library", { ...CRATE, "tests/adds.rs": "NOLIB\n" });
  const r = await board(w, "preflight");
  assertStopped(w, r, [`the tests of main do not compile: unable to find library -lfoo error: linking with \`cc\` failed: exit status: 1 (cargo's output: ${path.join(w.dir, "cache", `${clones(w)[0]}.log`)})`]);
});

/** A stand-in dpkg-query that records each package asked about: `installed` for zlib1g-dev, exit 1 for libseccomp-dev, else `not-installed`; with `code`, only that exit. */
function dpkgQuery(w: World, code?: number): void {
  const answer = code !== undefined
    ? `exit ${code}`
    : `case "$3" in zlib1g-dev) printf installed ;; libseccomp-dev) echo "dpkg-query: no packages found matching $3" >&2; exit 1 ;; *) printf not-installed ;; esac`;
  write(path.join(w.github.bin, "dpkg-query"), `#!/bin/sh\necho "$*" >> "${w.dir}/dpkg-query.log"\n${answer}\n`, 0o755);
}

test("e05f7857: tests that do not compile name the apt packages dpkg-query says this machine lacks, in apt_packages order", async () => {
  const w = programsWorld("apt-missing", { ...CRATE, "tests/adds.rs": "NOLIB\n" });
  setting(w, "RSDLC_APT_PACKAGES", "libseccomp-dev zlib1g-dev libfoo-dev");
  dpkgQuery(w);
  const r = await board(w, "preflight");
  const log = path.join(w.dir, "cache", `${clones(w)[0]}.log`);
  assertStopped(w, r, [
    `the tests of main do not compile: unable to find library -lfoo error: linking with \`cc\` failed: exit status: 1 (cargo's output: ${log}); apt_packages names packages this machine does not have: libseccomp-dev, libfoo-dev`,
  ]);
  assert.deepEqual(lines(w, "dpkg-query.log"), ["libseccomp-dev", "zlib1g-dev", "libfoo-dev"].map((p) => `-W -f=\${db:Status-Status} ${p}`));
});

test("e05f7857: a dpkg-query that cannot answer adds nothing to the line", async () => {
  const w = programsWorld("apt-unknown", { ...CRATE, "tests/adds.rs": "NOLIB\n" });
  setting(w, "RSDLC_APT_PACKAGES", "libseccomp-dev zlib1g-dev");
  dpkgQuery(w, 2);
  const r = await board(w, "start");
  assertStopped(w, r, [`the tests of main do not compile: unable to find library -lfoo error: linking with \`cc\` failed: exit status: 1 (cargo's output: ${path.join(w.dir, "cache", `${clones(w)[0]}.log`)})`]);
  assert.equal(lines(w, "dpkg-query.log").length, 2);
});

test("e05f7857: tests that compile never ask dpkg-query", async () => {
  const w = programsWorld("apt-compiles");
  setting(w, "RSDLC_APT_PACKAGES", "libseccomp-dev");
  dpkgQuery(w);
  const r = await board(w, "preflight");
  assert.equal(r.code, 0, r.out + r.err);
  assert.deepEqual(checked(r).slice(-2), ["ok       the tests of main compile", "preflight: all present"]);
  assert.deepEqual(lines(w, "dpkg-query.log"), []);
  w.clean();
});

test("a program that needs more than its name is refused, and said to leave extra_programs", async () => {
  const w = programsWorld("npm", CRATE, { extraPrograms: "npm" });
  w.github.update((s) => void (s.doctor.refuses = { npm: { cause: "interpreter-runtime-needed", reason: "npm, or a program it runs, cannot read /usr/bin/env, which no grant reaches; it exited 126" } }));
  const more = 'extra_programs only allows a program by name, and this one needs more (README.md, "Extra programs"): take it out of extra_programs';
  assertStopped(w, await board(w, "start"), [`npm does not run in the ${CAPSULES}: npm, or a program it runs, cannot read /usr/bin/env, which no grant reaches; it exited 126; ${more}`]);
  // A program that starts and fails in the capsule only: the first line it printed. cargo's probe cannot be repeated on this
  // machine, and cargo is no extra program, so nothing is said of them.
  onHost(w, "npm", 0);
  w.github.update((s) => void (s.doctor.refuses = { npm: { cause: "failed", reason: "exited 13", detail: "no configuration\nmore" }, cargo: { cause: "failed", reason: "exited 1", detail: "no toolchain" } }));
  assertStopped(w, await board(w, "preflight"), [`cargo does not run in the ${CAPSULES}: exited 1 (no toolchain)`, `npm does not run in the ${CAPSULES}: exited 13 (no configuration); ${more}`]);
});

test("a program whose probe fails on this machine too is a note, and the board starts", async () => {
  const w = programsWorld("no-version");
  const cmake = { cause: "failed", reason: "exited 1", detail: "unknown argument --version" };
  w.github.update((s) => void (s.doctor.refuses = { cmake }));
  onHost(w, "cmake", 1);
  const unchecked = 'note     cmake starts in the capsules, but "cmake --version" fails on this machine too, so it could not be checked';
  const r = await board(w, "start");
  assert.equal(r.code, 0, r.out + r.err);
  assert.equal(r.err, "");
  assert.deepEqual(checked(r), [unchecked, `ok       the ${CAPSULES} run: cargo, python3`, COMPILING, "ok       the tests of main compile", "preflight: all present"]);
  assert.deepEqual(lines(w, "cmake.log"), ["--version"], "asked once, not once a capsule");
  assert.equal(daemons(w).length, 1);

  // It hides no other reason.
  w.github.update((s) => void (s.doctor.refuses = { cmake, python3: { cause: "not-installed", reason: "python3 is not on the capsule's PATH" } }));
  const other = await board(w, "preflight");
  assert.equal(other.code, 1);
  assert.equal(checked(other)[0], unchecked);
  assert.equal(other.err, `${NOTHING_STARTED}python3 does not run in the ${CAPSULES}: python3 is not on the capsule's PATH; install it on this machine\n`);
});

test("manifests older than the settings: the capsules that lack the program, and to install again", async () => {
  const w = programsWorld("older", CRATE, {});
  setting(w, "RSDLC_EXTRA_PROGRAMS", "python3 cargo");
  assertStopped(w, await board(w, "start"), [
    "python3 does not run in the builder and reviewer capsules: python3 is not in capabilities.shell.allow; the manifests on this machine are older than the settings: run nexus transit preset install preset-runtime-rust-sdlc again",
  ]);
  assert.equal(w.github.runs().filter((a) => a[0] === "doctor")[0][3], "cargo,python3", "a program is asked about once");
  // The set that runs is the one that is checked.
  setting(w, "RSDLC_TRANSPORT", "set2-http");
  for (const role of ["builder", "reviewer", "verifier"]) {
    const manifest = path.join(w.board, "capsules", "set2-http", role, "murmur.yaml");
    fs.writeFileSync(manifest, fs.readFileSync(manifest, "utf8").replace("cargo-nextest", "cargo-nextest, python3"));
  }
  const r = await board(w, "preflight");
  assert.equal(r.code, 0, r.out + r.err);
});

test("mur doctor that answers nothing, no JSON or a refused manifest gives one line for the three capsules", async () => {
  const w = programsWorld("no-answer");
  const cannot = `mur doctor could not check the programs of the ${CAPSULES}: `;
  for (const [change, why] of [
    [{ prints: "" }, "it named no program"],
    [{ prints: "error: no\n" }, "it gave no result"],
    [{ prints: null, manifestRefused: "shell.allow holds g++" }, "shell.allow holds g++"],
  ] as const) {
    w.github.update((s) => void Object.assign(s.doctor, change));
    assertStopped(w, await board(w, "preflight"), [cannot + why]);
  }
});

test("no Cargo.lock, dependencies that cannot be vendored, and a compile past its limit are each a MISSING line", async () => {
  const w = programsWorld("compile-fails", { "Cargo.toml": CRATE["Cargo.toml"], "tests/adds.rs": CRATE["tests/adds.rs"] });
  const reason = (r: Ran): string => {
    assert.equal(r.code, 1, r.out);
    const missing = r.out.split("\n").filter((l) => l.startsWith("MISSING"));
    assert.equal(missing.length, 1, r.out);
    assert.equal(r.err, `${NOTHING_STARTED}${missing[0].slice("MISSING  ".length)}\n`);
    return missing[0].slice("MISSING  ".length);
  };
  assert.ok(reason(await board(w, "preflight")).startsWith(`the tests of main do not compile: it holds no Cargo.lock: commit it (cargo's output: `));
  write(path.join(w.dir, "vendor-fails"), "");
  push(w, { "Cargo.lock": REGISTRY_LOCK });
  assert.ok(reason(await board(w, "preflight")).startsWith(`the tests of main do not compile: could not vendor the dependencies (cargo vendor --locked failed) (cargo's output: `));
  assert.deepEqual(compiles(w), []);
  fs.rmSync(path.join(w.dir, "vendor-fails"));
  push(w, { "tests/adds.rs": "SLOW\n" });
  setting(w, "RSDLC_ROUTE_TIMEOUT_SECS", "2");
  assert.equal(reason(await board(w, "preflight")), "the tests of main did not compile within 2 s (route_timeout_secs): what is built is kept, so start again, or raise it");
  assert.equal(alive(Number(lines(w, "cargo.pid")[0])), false, "cargo ends with its limit");
});

test("a Cargo.lock that changes after the first start is vendored again, never in the folder the running cards compile from", async () => {
  const w = programsWorld("lock-changes", { ...CRATE, "Cargo.lock": REGISTRY_LOCK });
  // What Route vendored for the cards in flight, in the project's vendor folder of machine.conf.
  const shared = path.join(w.dir, "vendor");
  const conf = path.join(w.board, "scripts", "machine.conf");
  fs.writeFileSync(conf, fs.readFileSync(conf, "utf8").replace(/^RSDLC_VENDOR_DIR=.*$/m, `RSDLC_VENDOR_DIR="${shared}"`));
  const id = createHash("sha1").update(w.project).digest("hex").slice(0, 10);
  write(path.join(shared, id, "itoa-1.0.0", "marker"), "a card's\n");
  write(path.join(shared, id, ".lockhash"), "a card's lock\n");
  const before = tree(shared);
  assert.equal((await board(w, "preflight")).code, 0);
  const config = path.join(w.dir, "cache", clones(w)[0], ".cargo", "config.toml");
  assert.match(fs.readFileSync(config, "utf8"), /offline = true/);
  push(w, { "Cargo.lock": REGISTRY_LOCK.replace("1.0.0", "1.0.1") });
  const r = await board(w, "preflight");
  assert.equal(r.code, 0, r.out + r.err);
  const calls = lines(w, "cargo.log").map((l) => l.replace(/^(vendor --locked) [^|]+/, "$1").split("|").slice(0, 2).join("|"));
  const once = ["vendor --locked|offline=", "test --workspace --no-run --all-targets -q|offline=true"];
  assert.deepEqual(calls, [...once, ...once]);
  const own = path.join(w.dir, "cache", "vendor-preflight", id);
  assert.deepEqual(lines(w, "cargo.log").filter((l) => l.startsWith("vendor")).map((l) => l.split("|")[0]), Array(2).fill(`vendor --locked ${own}`));
  assert.ok(fs.readFileSync(config, "utf8").includes(`directory = "${own}"`));
  assert.deepEqual(tree(shared), before);
});

test("a trunk with no Cargo.toml is a note, and the board starts", async () => {
  const w = programsWorld("no-crate", {});
  const r = await board(w, "start");
  assert.equal(r.code, 0, r.out + r.err);
  assert.deepEqual(checked(r), [`ok       the ${CAPSULES} run: cargo, python3, cmake`, "note     main has no Cargo.toml: there are no tests to compile", "preflight: all present"]);
  assert.deepEqual(compiles(w), []);
  assert.equal(daemons(w).length, 1);
});

test("a project with test classes: cargo-nextest is checked and compiles them, and is missing when this machine has none", async () => {
  const w = programsWorld("classes", { ...CRATE, ".config/nextest.toml": "[profile.class-capsule]\n" });
  const r = await board(w, "preflight");
  assert.equal(r.code, 0, r.out + r.err);
  assert.equal(checked(r)[0], `ok       the ${CAPSULES} run: cargo, cargo-nextest, python3, cmake`);
  assert.deepEqual(compiles(w).map((l) => l.split("|")[0]), ["nextest run --profile class-capsule --no-run"]);

  fs.rmSync(path.join(w.github.bin, "cargo-nextest"));
  const PATH = w.env.PATH!.split(":").filter((d) => !fs.existsSync(path.join(d, "cargo-nextest"))).join(":");
  const none = await board(w, "preflight", { PATH });
  assertStopped(w, none, ["cargo-nextest is not on PATH, and the project has test classes (.config/nextest.toml)"]);
  assert.deepEqual(checked(none).slice(1, 2), [`ok       the ${CAPSULES} run: cargo, python3, cmake`]);
});

test("a trunk that cannot be read: the programs are still checked, and nothing is compiled", async () => {
  const w = programsWorld("no-origin");
  git(w.project, ["remote", "set-url", "origin", `file://${w.dir}/gone.git`]);
  const r = await board(w, "preflight");
  assert.equal(r.code, 1);
  assert.match(r.out, /^MISSING {2}this host's git cannot read origin /m);
  assert.match(r.out, new RegExp(`^ok {7}the ${CAPSULES} run: cargo, python3, cmake$`, "m"));
  assert.deepEqual(lines(w, "cargo.log"), []);
});

test("a trunk that cannot be fetched is a MISSING line without the login its remote holds", async () => {
  const w = programsWorld("no-fetch");
  // git itself hides a login in some of its errors and not in others.
  write(
    path.join(w.github.bin, "git"),
    `#!/bin/bash\ncase "$*" in "fetch -q --no-tags origin "*) echo "fatal: unable to access 'https://x-access-token:SECRET@github.com/example/tally.git/': no route" >&2; exit 128 ;; esac\nPATH="\${PATH#*:}" exec git "$@"\n`,
    0o755,
  );
  const r = await board(w, "preflight");
  assertStopped(w, r, ["cannot check out main to compile its tests: fatal: unable to access 'https://github.com/example/tally.git/': no route"]);
  assert.doesNotMatch(r.out + r.err, /SECRET/);
});

test("a project that is a shallow clone is compiled too", async () => {
  const w = programsWorld("shallow");
  const board0 = path.join(w.project, ".nexus");
  const shallow = path.join(w.dir, "shallow");
  git(w.dir, ["clone", "-q", "--depth", "1", `file://${w.github.remote}`, shallow]);
  fs.cpSync(board0, path.join(shallow, ".nexus"), { recursive: true });
  const r = await bash([path.join(shallow, ".nexus", "transit", "scripts", "board.sh"), "preflight"], w.dir, { ...w.env, RUSTUP_TOOLCHAIN: "stable" });
  assert.equal(r.code, 0, r.out + r.err);
  assert.equal(compiles(w).length, 1);
});

test("stopping preflight during the compile stops cargo", async () => {
  const w = programsWorld("stopped", { ...CRATE, "tests/adds.rs": "SLOW\n" });
  const child = spawn("bash", [path.join(w.board, "scripts", "board.sh"), "preflight"], { cwd: w.dir, env: { ...w.env, RUSTUP_TOOLCHAIN: "stable" }, stdio: "ignore" });
  const ended = new Promise<number | null>((resolve) => child.on("exit", resolve));
  await until(() => lines(w, "cargo.pid").length === 1);
  const pid = Number(lines(w, "cargo.pid")[0]);
  assert.ok(alive(pid));
  child.kill("SIGTERM");
  assert.equal(await ended, 1);
  await until(() => !alive(pid));
  assert.equal(probes(w), "");
});

test("preflight and start need a toolchain, and name themselves when there is none", async () => {
  const w = programsWorld("no-toolchain", {});
  write(path.join(w.github.bin, "rustup"), "#!/bin/sh\nexit 1\n", 0o755);
  for (const command of ["start", "preflight"] as const) {
    const r = await board(w, command, { RUSTUP_TOOLCHAIN: "" });
    assert.deepEqual([r.code, r.out, r.err], [1, "", `board.sh ${command}: no active rust toolchain; set RUSTUP_TOOLCHAIN\n`]);
  }
});
});

/** Every file under `dir` with its text. */
function tree(dir: string): Record<string, string> {
  const files = (fs.readdirSync(dir, { recursive: true }) as string[]).filter((f) => fs.statSync(path.join(dir, f)).isFile());
  return Object.fromEntries(files.sort().map((f) => [f, fs.readFileSync(path.join(dir, f), "utf8")]));
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    // A process that ended and nobody waited for is still listed.
    return !/^State:\s+Z/m.test(fs.readFileSync(`/proc/${pid}/status`, "utf8"));
  } catch {
    return false;
  }
}

async function until(done: () => boolean): Promise<void> {
  for (const stop = Date.now() + 30_000; !done(); ) {
    assert.ok(Date.now() < stop, "waited 30 s");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

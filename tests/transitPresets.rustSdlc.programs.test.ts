// 12604fd8: `board.sh start` and `board.sh preflight` of preset-runtime-rust-sdlc start each program inside the Build, Review and
// Verify capsules (`mur doctor --programs`) and compile the trunk's tests once, offline, before any card runs. `mur` and
// GitHub are the stand-in of murToolGithub.ts; `cargo` is the one in support/rustSdlcPrograms.ts. What the manifests hold
// is in transitPresetsRustSdlc.setsPrograms.test.ts. The rest of these checks are in
// transitPresets.rustSdlc.programsCompile.test.ts.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { installOnly, installWithExtraPrograms, git } from "./support/rustSdlcGithub.js";
import {
  NOTHING_STARTED,
  CAPSULES,
  COMPILING,
  CRATE,
  programsWorld,
  push,
  board,
  lines,
  checked,
  daemons,
  clones,
  probes,
  assertStopped,
  onHost,
  setting,
  dpkgQuery,
} from "./support/rustSdlcPrograms.js";

// Every world here names its extra_programs, so neither allow_merge board is installed.
installOnly();
installWithExtraPrograms("python3,cmake", "npm");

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
});

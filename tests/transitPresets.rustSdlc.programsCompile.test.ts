// 12604fd8: the rest of transitPresets.rustSdlc.programs.test.ts: older manifests, a mur doctor that cannot answer,
// the compile's MISSING lines, a Cargo.lock that changes, test classes, a trunk that cannot be read or fetched, a
// shallow clone, a stopped preflight and no toolchain. The world and its stand-in cargo are tests/support/rustSdlcPrograms.ts.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { installOnly, installWithExtraPrograms, bash, git, write, type Ran } from "./support/rustSdlcGithub.js";
import {
  NOTHING_STARTED,
  CAPSULES,
  REGISTRY_LOCK,
  CRATE,
  programsWorld,
  push,
  board,
  lines,
  compiles,
  checked,
  daemons,
  clones,
  probes,
  assertStopped,
  setting,
  tree,
  alive,
  until,
} from "./support/rustSdlcPrograms.js";

// Only the "older" world, which names no extra_programs, uses an allow_merge board.
installOnly("true");
installWithExtraPrograms("python3,cmake");

describe("preset-runtime-rust-sdlc checks the programs and the tests: compiles, clones and toolchains", { concurrency: 8 }, () => {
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

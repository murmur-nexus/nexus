// c247a673: on a large workspace (more than RSDLC_SEED_MIN_PACKAGES packages in Cargo.lock) `board.sh start` of
// preset-runtime-rust-sdlc gives the daemon CARGO_PROFILE_DEV_DEBUG and CARGO_PROFILE_TEST_DEBUG, and the builder's and the
// planner's manifests let their commands receive them, so the cargo these capsules start builds without debug info.
// The daemon is a stand-in `nexus` that records its environment. A capsule's environment is worked out from the installed
// manifest; no capsule runs.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { parse } from "yaml";

import { bash, installOnly, installWithExtraPrograms, write, type World } from "./support/rustSdlcGithub.js";
import { board, daemons, LOCK, programsWorld } from "./support/rustSdlcPrograms.js";

installOnly();
installWithExtraPrograms("python3,cmake");

const VARIABLES = ["CARGO_PROFILE_DEV_DEBUG", "CARGO_PROFILE_TEST_DEBUG"] as const;
/** What mur gives every command of a capsule, whatever its manifest says. */
const ALWAYS = ["PATH", "HOME", "USER", "LOGNAME", "LANG", "LC_ALL", "CARGO_HOME", "RUSTUP_HOME", "TERM"];
const SETS = ["set1-process", "set2-http"];
const lock = (packages: number): string => LOCK + Array.from({ length: packages }, (_, i) => `[[package]]\nname = "p${i}"\nversion = "1.0.0"\n`).join("\n");

/** What this machine or a CI sets itself must not decide the test. */
const CLEAN = { CARGO_PROFILE_DEV_DEBUG: undefined, CARGO_PROFILE_TEST_DEBUG: undefined, RSDLC_DEBUGINFO: undefined, RSDLC_SEED_MIN_PACKAGES: undefined };

/** A world whose project has a Cargo.lock of so many packages (null: none) and whose `nexus` records the environment it starts with. */
function largeWorld(name: string, packages: number | null): World {
  const w = programsWorld(name);
  const file = path.join(w.project, "Cargo.lock");
  if (packages === null) fs.rmSync(file, { force: true });
  else write(file, lock(packages));
  const nexus = path.join(w.github.bin, "nexus");
  const [first, ...rest] = fs.readFileSync(nexus, "utf8").split("\n");
  write(nexus, [first, `[ "$2" != daemon ] || env -0 > "${w.dir}/daemon.env"`, ...rest].join("\n"), 0o755);
  return w;
}

/** The environment `board.sh start` gave the daemon. */
async function daemonEnv(w: World, env: NodeJS.ProcessEnv = {}): Promise<Record<string, string>> {
  const r = await board(w, "start", { ...CLEAN, ...env });
  assert.equal(r.code, 0, r.out + r.err);
  assert.equal(daemons(w).length, 1);
  const entries = fs.readFileSync(path.join(w.dir, "daemon.env"), "utf8").split("\0").filter(Boolean);
  return Object.fromEntries(entries.map((e) => [e.slice(0, e.indexOf("=")), e.slice(e.indexOf("=") + 1)]));
}

const picked = (env: Record<string, string | undefined>): (string | undefined)[] => VARIABLES.map((v) => env[v]);

/** What a cargo started by a command of the capsule sees of the two variables. */
function capsuleCargo(w: World, daemon: Record<string, string>, set: string, role: string): (string | undefined)[] {
  const manifest = parse(fs.readFileSync(path.join(w.board, "capsules", set, role, "murmur.yaml"), "utf8")) as { capabilities: { shell: { baseline_env: string[] } } };
  const names = [...ALWAYS, ...manifest.capabilities.shell.baseline_env];
  const env = Object.fromEntries(names.filter((n) => daemon[n] !== undefined).map((n) => [n, daemon[n]]));
  const cargo = path.join(w.dir, "capsule-bin", "cargo");
  write(cargo, "#!/bin/sh\nexec env -0\n", 0o755);
  const seen = execFileSync(cargo, ["build"], { env, encoding: "utf8" }).split("\0");
  return VARIABLES.map((v) => seen.find((e) => e.startsWith(`${v}=`))?.slice(v.length + 1));
}

/** The two variables after `stack_env` of a host stage, in the project's folder. */
async function hostStage(w: World, env: NodeJS.ProcessEnv = {}): Promise<(string | undefined)[]> {
  const body = `. "${w.board}/scripts/stack.sh"; stack_env; for v in ${VARIABLES.join(" ")}; do printf '%s\\n' "\${!v-unset}"; done`;
  const r = await bash(["-c", body], w.project, { ...w.env, ...CLEAN, RSDLC_HOST: "1", ...env });
  assert.equal(r.code, 0, r.err);
  return r.out.trimEnd().split("\n").map((v) => (v === "unset" ? undefined : v));
}

const NEITHER = [undefined, undefined];

describe("preset-runtime-rust-sdlc: the capsules' own cargo and debug info", { concurrency: 4 }, () => {
  test("S1: with 301 packages the daemon holds both variables at 0, and so does the cargo of the builder and the planner, in both sets", async () => {
    const w = largeWorld("s1", 301);
    const daemon = await daemonEnv(w);
    assert.deepEqual(picked(daemon), ["0", "0"]);
    for (const set of SETS) {
      for (const role of ["builder", "planner"]) assert.deepEqual(capsuleCargo(w, daemon, set, role), ["0", "0"], `${set}/${role}`);
      for (const role of ["reviewer", "verifier"]) assert.deepEqual(capsuleCargo(w, daemon, set, role), NEITHER, `${set}/${role} is as it was`);
    }
    w.clean();
  });

  test("S1: the builder and the planner may use 100 GiB, the reviewer 100 GiB and the verifier 150 GiB, and Route's build cache follows", async () => {
    const w = largeWorld("s1-ceilings", 301);
    for (const set of SETS) {
      const ceiling = (role: string): number => parse(fs.readFileSync(path.join(w.board, "capsules", set, role, "murmur.yaml"), "utf8")).capabilities.resources.workdir_max_bytes;
      assert.deepEqual(["builder", "planner", "reviewer", "verifier"].map(ceiling), [107374182400, 107374182400, 107374182400, 161061273600], set);
    }
    // The stand-ins: a mur that records what it is asked, and a workspace with one crate of its own.
    const bin = path.join(w.dir, "seed-bin");
    write(path.join(bin, "mur"), `#!/bin/sh\necho "$*" >> "${w.dir}/seed.log"\n`, 0o755);
    write(path.join(bin, "cargo"), `#!/bin/sh\necho '{"packages":[{"name":"tally","source":null}]}'\n`, 0o755);
    const target = path.join(w.dir, "seed-target");
    fs.mkdirSync(target);
    const seed = (env: NodeJS.ProcessEnv = {}) =>
      bash(["-c", `. "${w.board}/scripts/stack.sh"; stack_seed_build_cache`], w.project, { ...w.env, ...CLEAN, PATH: `${bin}:${w.env.PATH}`, CARGO_TARGET_DIR: target, RSDLC_WORKDIR_MAX_BYTES: undefined, ...env });
    const r = await seed();
    assert.equal(r.code, 0, r.err);
    const asked = `build-cache add --lockfile ${w.project}/Cargo.lock --workdir-max-bytes 107374182400 ${target}\n`;
    assert.equal(fs.readFileSync(path.join(w.dir, "seed.log"), "utf8"), asked);
    // A workspace that is not large is not seeded.
    await seed({ RSDLC_SEED_MIN_PACKAGES: "301" });
    assert.equal(fs.readFileSync(path.join(w.dir, "seed.log"), "utf8"), asked);
  });

  for (const [name, packages] of [["300 packages", 300], ["no Cargo.lock", null]] as const) {
    test(`S2: with ${name} the board sets neither variable`, async () => {
      const w = largeWorld(`s2-${packages}`, packages);
      const daemon = await daemonEnv(w);
      assert.deepEqual(picked(daemon), NEITHER);
      for (const set of SETS) for (const role of ["builder", "planner"]) assert.deepEqual(capsuleCargo(w, daemon, set, role), NEITHER, `${set}/${role}`);
      assert.deepEqual(await hostStage(w), NEITHER);
      w.clean();
    });
  }

  test("S3: RSDLC_DEBUGINFO=1 gives 1 in both, to the daemon and to a host stage", async () => {
    const w = largeWorld("s3-debuginfo", 301);
    const daemon = await daemonEnv(w, { RSDLC_DEBUGINFO: "1" });
    assert.deepEqual(picked(daemon), ["1", "1"]);
    assert.deepEqual(capsuleCargo(w, daemon, "set1-process", "builder"), ["1", "1"]);
    assert.deepEqual(await hostStage(w, { RSDLC_DEBUGINFO: "1" }), ["1", "1"]);
    assert.deepEqual(await hostStage(w), ["0", "0"]);
  });

  test("S3: RSDLC_SEED_MIN_PACKAGES=400 with 301 packages gives neither, to the daemon and to a host stage", async () => {
    const w = largeWorld("s3-min", 301);
    assert.deepEqual(picked(await daemonEnv(w, { RSDLC_SEED_MIN_PACKAGES: "400" })), NEITHER);
    assert.deepEqual(await hostStage(w, { RSDLC_SEED_MIN_PACKAGES: "400" }), NEITHER);
  });
});

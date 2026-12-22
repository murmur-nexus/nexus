// b7a710cf: a preset-runtime-rust-sdlc board asks Verify only for checks it can make. Plan's installed
// instructions name what the verifier manifests allow and what they lack; Verify's say that a
// `keep` criterion failing the same way on trunk and on the result is NOTE and does not block,
// and that a criterion nobody can observe goes back to Plan. The two steered cards that show it
// are proved here, and the note reaches the pull request.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { PassThrough } from "node:stream";

import { parse as parseYaml } from "yaml";

import { runTransitCli } from "../src/transit/cli.js";
import { loadPreset } from "../src/transit/preset/index.js";
import { makeGhStub, type GhStub } from "./support/ghStub.js";
import { installMurStub, type InstalledMurStub } from "./support/murStub.js";
import { freshDir, prove, removeMade, section } from "./support/prove.js";

const PACKAGE = path.resolve(import.meta.dirname, "..", "presets", "transit", "preset-runtime-rust-sdlc");
const SAVED = { ...process.env };

let mur: InstalledMurStub;
let gh: GhStub;
let sets: Record<string, string>;
/** The installed `.nexus/transit/` of a board with each `full_suite`. */
const boards: Record<"ci" | "local", string> = { ci: "", local: "" };

async function install(fullSuite: "ci" | "local"): Promise<string> {
  const project = freshDir("nexus-verify-limits-board-");
  execFileSync("git", ["init", "-q", "-b", "main", project]);
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let out = "";
  stdout.on("data", (c) => (out += c));
  stderr.on("data", (c) => (out += c));
  const args = Object.entries({ ...sets, full_suite: fullSuite }).flatMap(([k, v]) => ["--set", `${k}=${v}`]);
  const code = await runTransitCli(["preset", "install", PACKAGE, "--project", project, "--yes", "--no-install", ...args], {
    cwd: project,
    stdout,
    stderr,
    interactive: false,
    hostName: "test-host",
    presetInstall: { env: {}, home: process.env.HOME! },
  });
  assert.equal(code, 0, out);
  return path.join(project, ".nexus", "transit");
}

before(async () => {
  mur = installMurStub({ murVersion: "99.0.0" });
  gh = makeGhStub();
  const home = freshDir("nexus-verify-limits-home-");
  const tmp = freshDir("nexus-verify-limits-tmp-");
  const machine = freshDir("nexus-verify-limits-machine-");
  process.env.PATH = `${path.dirname(mur.bin)}:${gh.dir}:/usr/bin:/bin`;
  process.env.HOME = home;
  process.env.TMPDIR = tmp;
  fs.mkdirSync(path.join(machine, "rustup", "toolchains"), { recursive: true });
  fs.mkdirSync(path.join(machine, "cargo"));
  sets = {
    rustup_home: path.join(machine, "rustup"),
    cargo_home: path.join(machine, "cargo"),
    vendor_dir: path.join(machine, "vendor"),
    verify_dir: path.join(machine, "verify"),
    github_repo: "example/tally",
    trunk: "main",
  };
  boards.ci = await install("ci");
  boards.local = await install("local");
});

after(() => {
  for (const key of Object.keys(process.env)) if (!(key in SAVED)) delete process.env[key];
  Object.assign(process.env, SAVED);
  mur.restore();
  fs.rmSync(gh.dir, { recursive: true, force: true });
  removeMade();
});

/** A capsule's instructions.md on a board, of set1-process: check-manifests.sh proves the two sets' copies the same. */
const instruction = (board: string, role: string) => fs.readFileSync(path.join(board, "capsules", "set1-process", role, "instructions.md"), "utf8");
/** The texts wrap, so a fact is matched with every run of white space as one space. */
const flat = (text: string) => text.replace(/\s+/g, " ");

/** The section of planner.md that lists Verify's limits, up to the next heading. */
function limits(board: string): string {
  const text = instruction(board, "planner");
  const start = text.indexOf("\n## What Verify can run\n");
  assert.notEqual(start, -1, "planner.md has no section What Verify can run");
  const end = text.indexOf("\n## ", start + 1);
  assert.notEqual(end, -1);
  return text.slice(start, end);
}

function allows(set: string, capsule: "planner" | "verifier"): string[] {
  const manifest = parseYaml(fs.readFileSync(path.join(boards.local, "capsules", set, capsule, "murmur.yaml"), "utf8")) as {
    capabilities: { shell: { allow: unknown[] } };
  };
  // Unquoted, `true` and `false` are YAML booleans.
  return manifest.capabilities.shell.allow.map(String);
}

const verifierAllows = (set: string) => allows(set, "verifier");

const backticked = (text: string) => [...text.matchAll(/`([^`]+)`/g)].map((m) => m[1]);

test("Plan's instructions name what Verify has and what it lacks", () => {
  const text = flat(limits(boards.local));
  assert.match(text, /built programs/i);
  assert.match(text, /without git history/);
  assert.match(text, /No registry and no network/i);
  const lacks = /It has no [^.]*\./.exec(text);
  assert.ok(lacks, "no sentence says what Verify lacks");
  assert.deepEqual(backticked(lacks[0]).sort(), ["curl", "diff", "gh", "git", "mur", "node", "npm"]);
});

test("the program list in planner.md is the one the verifier manifests allow", () => {
  const row = limits(boards.local).split("\n").find((l) => l.startsWith("| Its programs |"));
  assert.ok(row, "no row Its programs");
  const listed = backticked(row).sort();
  assert.deepEqual(listed, verifierAllows("set2-http").sort());
  // The HTTP provider refuses dotted tool names, so only set1-process has these two linkers.
  assert.deepEqual(listed, verifierAllows("set1-process").filter((p) => p !== "ld.bfd" && p !== "ld.lld").sort());
});

test("planner.md names every program Verify has and Plan does not", () => {
  const sentence = /Verify has ((?:`[^`]+`(?:, | and )?)+) and you do not, so no `keep` criterion may use them/.exec(flat(limits(boards.local)));
  assert.ok(sentence, "no sentence says which programs Plan cannot try");
  const named = backticked(sentence[1]).sort();
  for (const set of ["set1-process", "set2-http"]) {
    const planner = new Set(allows(set, "planner"));
    assert.deepEqual(named, verifierAllows(set).filter((p) => !planner.has(p)).sort(), set);
  }
});

test("the copy Plan tries a keep criterion in is trunk, also after a return with Build's commits", () => {
  const command = backticked(limits(boards.local)).find((c) => c.includes("git archive"));
  assert.ok(command, "planner.md gives no command for a plain copy of trunk");
  const repo = freshDir("nexus-verify-limits-repo-");
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: repo });
  const commit = (text: string) => {
    fs.writeFileSync(path.join(repo, "usage.txt"), text);
    git("add", "usage.txt");
    git("commit", "-q", "-m", text);
  };
  git("init", "-q", "-b", "main");
  commit("trunk");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  git("checkout", "-q", "-b", "transit/card");
  commit("the change");
  const copy = execFileSync("bash", ["-c", `${command} && printf %s "$d"`], { cwd: repo, encoding: "utf8" });
  assert.deepEqual(fs.readdirSync(copy), ["usage.txt"]);
  assert.equal(fs.readFileSync(path.join(copy, "usage.txt"), "utf8"), "trunk");
});

test("Verify got no git and no diff", () => {
  for (const set of ["set1-process", "set2-http"]) {
    for (const program of ["git", "diff"]) assert.ok(!verifierAllows(set).includes(program), `${set} allows ${program}`);
  }
});

test("planner.md states the board's full_suite and the rule for ci", () => {
  for (const value of ["ci", "local"] as const) {
    const text = flat(limits(boards[value]));
    assert.ok(text.includes(`\`full_suite\` is \`${value}\``), `${value} is not stated`);
    assert.match(text, /With `ci`, write no criterion that runs the whole suite/);
    // 492536ab: a `ci` criterion names one check and one test's line, which is not a whole-suite criterion.
    assert.match(text, /A `ci` criterion is not one: it names one check and the line one test prints in it/);
    assert.doesNotMatch(instruction(boards[value], "planner"), /\{\{ param\./);
  }
});

test("verifier.md and Verify's stage_intent agree on NOTE, on CI, on new and on what nobody can observe", async () => {
  const { preset } = await loadPreset(path.join(boards.local, "preset.yaml"));
  const work = preset.stages.find((s) => s.name === "Verify")!.work;
  assert.ok(work.kind === "single" && work.executor.type === "roster");
  const intent = flat(work.executor.stageIntent ?? "");
  const verifier = flat(instruction(boards.local, "verifier"));
  assert.notEqual(intent, "");
  for (const [name, text] of [
    ["stage_intent", intent],
    ["verifier.md", verifier],
  ] as const) {
    assert.match(text, /fails the same way[^.]*\bNOTE\b[^.]*\.?[^.]*does not block/, `${name}: the NOTE rule`);
    // 492536ab: a `ci` criterion's outcome is CI, which counts beside PASS.
    assert.match(text, /every criterion is PASS, NOTE or CI,( and)? at least one is PASS or CI/, `${name}: when it is a success`);
    assert.match(text, /\bCI\b[^.]*\bTrack: Plan`?/, `${name}: a ci criterion Verify could run goes back to Plan`);
    assert.match(text, /Track: Plan`? when the criterion is wrong or (nobody can observe it|cannot be observed)/, `${name}: Track: Plan`);
    assert.doesNotMatch(text, /keep criterion must pass on both|passes only when main and result both meet it/, `${name}: the old rule`);
  }
  assert.match(intent, /new criterion must differ between the two/);
  assert.match(verifier, /\*\*new\*\* criterion passes only when result meets it \*\*and main does not\*\*/);
  assert.match(verifier, /Never for a `new` criterion/);
  assert.match(verifier, /\*\*Noted:\*\*/);
});

test("the steered cards: a noted keep criterion goes on, a regressed one goes back to Build", async () => {
  const copy = path.join(freshDir("nexus-verify-limits-pkg-"), "preset-runtime-rust-sdlc");
  fs.cpSync(PACKAGE, copy, { recursive: true });
  const cards = path.join(copy, "proving", "cards");
  for (const card of fs.readdirSync(cards)) if (!card.startsWith("verify-keep-")) fs.rmSync(path.join(cards, card));
  const run = await prove(path.dirname(copy), [copy, ...Object.entries(sets).flatMap(([k, v]) => ["--set", `${k}=${v}`])]);
  assert.equal(run.code, 0, run.out + run.err);
  const canaries = section(run.out, "canaries\n").join("\n");
  for (const name of ["verify-keep-noted", "verify-keep-regressed"]) {
    assert.match(canaries, new RegExp(`^ {2}met +${name} +card \\d+ +ended Observe idle$`, "m"));
  }
  assert.match(run.out, /^ {2}exercised +Verify rejected → Build \(to_chosen, back\) +taken 1$/m);
});

test("a NOTE row and the Noted line open the pull request", () => {
  const lib = path.join(PACKAGE, "scripts", "lib.sh");
  const report = path.join(PACKAGE, "proving", "fixtures", "verification-keep-noted.md");
  // Sourced from the package, board.conf still holds its placeholders and bash complains on stderr.
  const out = execFileSync("bash", ["-c", `. "${lib}"; rs_verification "${report}"`], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  const fold = out.indexOf("<details>");
  assert.notEqual(fold, -1, out);
  const top = out.slice(0, fold);
  assert.match(top, /^\| C2 \| keep \|.*\| NOTE \|$/m);
  assert.match(top, /^\*\*Noted:\*\* C2 /m);
});

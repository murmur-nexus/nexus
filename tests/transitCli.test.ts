// `nexus transit import|export` through the real entry point, in its own process
// with tsx as a loader, in a temp project with a temp HOME. The child's cwd is
// the project, where a bare `tsx` specifier would not resolve, so the loader is
// passed as the URL this file resolves it to.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { PassThrough } from "node:stream";

import Database from "better-sqlite3";

import { processStartToken } from "murmur-sdk-ts";

import { openBoard } from "../src/transit/board/index.js";
import { runTransitCli } from "../src/transit/cli.js";
import { cardsDir } from "../src/transit/cards/index.js";
import { cid, lid, waitFor, writeCardFile } from "./support/cardFiles.js";
import { makeProject } from "./support/transitBoard.js";
import { createTickEngine } from "../src/transit/run/index.js";
import { daemonIdFor } from "../src/transit/run/driverLock.js";
import { fakeLauncher, type FakeLauncher } from "./support/fakeLauncher.js";
import { installMurStub, runningCapsule } from "./support/murStub.js";
import { NO_REPORT_STORE } from "./support/reportStore.js";
import { dmn, loadTestPreset, makeRunProject, seedCards, type RunProject } from "./support/transitRun.js";

const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const indexTs = path.join(repoRoot, "src", "index.ts");
const tsxLoader = import.meta.resolve("tsx");
const ALT_SCREEN = "\x1b[?1049h";

interface Run {
  code: number | null;
  stdout: string;
  stderr: string;
}

function start(cwd: string, args: string[], env: NodeJS.ProcessEnv = {}): ChildProcessWithoutNullStreams {
  const home = makeProject("transit-cli-home");
  return spawn(process.execPath, ["--import", tsxLoader, indexTs, ...args], {
    cwd,
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, HOME: home, NODE_TEST_CONTEXT: undefined, ...env },
  });
}

function nexus(cwd: string, ...args: string[]): Promise<Run> {
  return nexusWith({}, cwd, ...args);
}

function nexusWith(env: NodeJS.ProcessEnv, cwd: string, ...args: string[]): Promise<Run> {
  return new Promise((resolve, reject) => {
    const child = start(cwd, args, env);
    child.stdin.end();
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (c: string) => (stdout += c));
    child.stderr.setEncoding("utf8").on("data", (c: string) => (stderr += c));
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`nexus ${args.join(" ")} did not exit within 30s\n${stdout}\n${stderr}`));
    }, 30_000);
    child.on("error", reject);
    child.on("close", (code) => {
      clearTimeout(timer);
      assert.ok(!stdout.includes(ALT_SCREEN) && !stderr.includes(ALT_SCREEN), "the TUI started");
      resolve({ code, stdout, stderr });
    });
  });
}

function seed(project: string): void {
  const dir = cardsDir(project);
  writeCardFile(dir, cid(1), `id = "${cid(1)}"\ntitle = "One"\ndepends_on = ["${lid(1)}"]\n[fields]\nn = 3\n`);
  writeCardFile(dir, lid(1), `id = "${lid(1)}"\ntitle = "Legacy"\n`);
}

test("transit --help prints the usage and exits 0", async () => {
  const project = makeProject("transit-cli");
  const run = await nexus(project, "transit", "--help");
  assert.equal(run.code, 0, run.stderr);
  assert.match(run.stdout, /\$ nexus transit import \[<path>\.\.\.\] \[--project <dir>\] \[--preset <file>\] \[--watch\]/);
  assert.match(run.stdout, /^ {4}\$ nexus transit cost {9}\[<card>\] \[--by <stage,track,model>\] \[--json\] \[--project <dir>\] \[--preset <file>\]$/m);
  assert.match(run.stdout, /^ {4}cost {5}What runs spent per stage and track, for the card or, with no card, the whole board/m);
  assert.deepEqual(fs.readdirSync(project), []);
});

test("an unknown transit command exits 2", async () => {
  const run = await nexus(makeProject("transit-cli"), "transit", "frobnicate");
  assert.equal(run.code, 2);
  assert.equal(
    run.stderr.trim(),
    `nexus transit: unknown command "frobnicate"; commands: import, add, edit, dep, touches, tick, run, daemon, status, needs, capacity, show, attach, resume, ls, deliverables, logs, shell, retry, rerun, stop, park, resolve, archive, delete, mv, restart, history, cost, event, log, subscribe, unsubscribe, subscribers, serve, operator, doctor, why, preset, prove, target, board`,
  );
});

test("--watch with paths and an unknown flag are usage errors (2)", async () => {
  const project = makeProject("transit-cli");
  const runs = await Promise.all([
    nexus(project, "transit", "import", "--watch", "a.toml"),
    nexus(project, "transit", "import", "--bogus"),
  ]);
  assert.deepEqual(runs.map((r) => r.code), [2, 2], runs.map((r) => r.stderr).join("\n"));
  assert.deepEqual(fs.readdirSync(project), []);
});

test("import, re-import and a refused file", async () => {
  const project = makeProject("transit-cli");
  seed(project);
  const dir = cardsDir(project);

  const first = await nexus(project, "transit", "import");
  assert.equal(first.code, 0, first.stderr);
  const lines = first.stdout.trim().split("\n");
  assert.equal(lines.length, 4);
  assert.match(lines[0], new RegExp(`^created   card 1  crd_[0-9a-f]{32}  ${path.join(dir, `${lid(1)}.toml`)}$`));
  assert.equal(lines[1], `created   card 2  ${cid(1)}  ${path.join(dir, `${cid(1)}.toml`)}`);
  assert.equal(lines[2], `fields: not checked; no preset at ${path.join(project, ".nexus", "transit", "preset.yaml")} (name one with --preset)`);
  assert.equal(lines[3], "import: 2 created, 0 updated, 0 unchanged, 0 refused");

  const second = await nexus(project, "transit", "import", "--project", project);
  assert.equal(second.code, 0, second.stderr);
  assert.match(second.stdout, new RegExp(`^unchanged card 2  ${cid(1)}  `, "m"));
  assert.match(second.stdout, /import: 0 created, 0 updated, 2 unchanged, 0 refused/);

  const refusedFile = writeCardFile(dir, cid(2), `id = "${cid(2)}"\ntitle = "Done?"\nstatus = "complete"\n`);
  const third = await nexus(project, "transit", "import");
  assert.equal(third.code, 1);
  assert.match(third.stderr, new RegExp(`^refused   ${refusedFile}: "status" is board state`, "m"));
  assert.match(third.stdout, /import: 0 created, 0 updated, 2 unchanged, 1 refused/);
  fs.rmSync(refusedFile);

  // Event payloads name paths inside the project relative to it.
  const board = await openBoard({ projectDir: project });
  try {
    const events = await board.listEvents({ cardId: cid(1) });
    assert.deepEqual(events.map((e) => (e.payload as { path: string }).path), [path.join(".nexus", "transit", "cards", `${cid(1)}.toml`)]);
  } finally {
    await board.close();
  }
});

test("import with no card folder says so and exits 0", async () => {
  const project = makeProject("transit-cli");
  const run = await nexus(project, "transit", "import");
  assert.equal(run.code, 0, run.stderr);
  assert.equal(run.stdout.trim(), `no card files in ${cardsDir(project)}`);
});

test("a missing --project exits 1 with the board's message", async () => {
  const project = makeProject("transit-cli");
  const run = await nexus(project, "transit", "import", "--project", "nope");
  assert.equal(run.code, 1);
  assert.match(run.stderr, /^nexus transit: .*nope does not exist or is not a directory/);
});

test("import --watch picks up a file renamed in, and exits 0 on SIGINT", async () => {
  const project = makeProject("transit-cli");
  seed(project);
  const dir = cardsDir(project);
  const child = start(project, ["transit", "import", "--watch"]);
  child.stdin.end();
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (c: string) => (stdout += c));
  child.stderr.setEncoding("utf8").on("data", (c: string) => (stderr += c));
  const exited = new Promise<number | null>((resolve) => child.on("close", (code) => resolve(code)));
  try {
    await waitFor(() => stdout.includes("import: 2 created"), 20_000, `the first import\n${stdout}\n${stderr}`);
    const file = writeCardFile(dir, cid(3), `id = "${cid(3)}"\ntitle = "Watched"\n`);
    await waitFor(() => stdout.includes(`created   card 3  ${cid(3)}  ${file}`), 10_000, `the watched card\n${stdout}\n${stderr}`);
    child.kill("SIGINT");
    assert.equal(await exited, 0, stderr);
    assert.ok(!stdout.includes(ALT_SCREEN));
    assert.equal(stderr, "");
  } finally {
    child.kill("SIGKILL");
  }
});

// `nexus transit import` with a preset: card fields checked against its card_fields.

const COMMIT_TYPES = "feat, fix, chore, docs, refactor, test, perf";
const FIELDS_PRESET =
  "version: 2\nname: Fields\nmode: transit\ncard_fields:\n" +
  `  - { name: commit_type, type: select, options: [${COMMIT_TYPES}] }\n` +
  "stages:\n  - name: Backlog\n    executor: null\n    advance_on: manual\n  - name: Done\n    executor: null\n    advance_on: manual\n";

function writePreset(file: string, text: string): string {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
}

function defaultPreset(project: string): string {
  return path.join(project, ".nexus", "transit", "preset.yaml");
}

/** Card 1 has a value commit_type does not offer, card 2 an undeclared field, card 3 matches. */
function seedFieldCards(dir: string): { badOption: string; undeclared: string; matching: string } {
  return {
    badOption: writeCardFile(dir, cid(1), `id = "${cid(1)}"\ntitle = "Bad"\n[fields]\ncommit_type = { type = "select", value = "feature" }\n`),
    undeclared: writeCardFile(dir, cid(2), `id = "${cid(2)}"\ntitle = "Extra"\n[fields]\nowner = "ann"\n`),
    matching: writeCardFile(dir, cid(3), `id = "${cid(3)}"\ntitle = "Good"\n[fields]\ncommit_type = { type = "select", value = "feat" }\n`),
  };
}

const escapeRe = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

test("import checks card fields against the default preset's card_fields, refusing each bad file by its field", async () => {
  const project = makeProject("transit-cli");
  const preset = writePreset(defaultPreset(project), FIELDS_PRESET);
  const files = seedFieldCards(cardsDir(project));
  const run = await inProcess(project, "import");
  assert.equal(run.code, 1);
  assert.match(
    run.err,
    new RegExp(`^refused   ${escapeRe(files.badOption)}: field "commit_type" is "feature", which is not one of its options in the preset's card_fields: ${COMMIT_TYPES}$`, "m"),
  );
  assert.match(
    run.err,
    new RegExp(`^refused   ${escapeRe(files.undeclared)}: field "owner" is not declared in the preset's card_fields \\(declared: commit_type\\)`, "m"),
  );
  assert.deepEqual(run.out.trim().split("\n"), [
    `created   card 1  ${cid(3)}  ${files.matching}`,
    `fields: checked against the card_fields of ${preset}`,
    "import: 1 created, 0 updated, 0 unchanged, 2 refused",
  ]);
});

test("import --preset checks against the named file; a --preset that does not exist exits 1 and opens no board", async () => {
  const project = makeProject("transit-cli");
  const elsewhere = writePreset(path.join(project, "elsewhere.yaml"), FIELDS_PRESET);
  const files = seedFieldCards(cardsDir(project));
  const run = await inProcess(project, "import", "--preset", "elsewhere.yaml");
  assert.equal(run.code, 1);
  assert.match(run.err, new RegExp(`^refused   ${escapeRe(files.badOption)}: field "commit_type"`, "m"));
  assert.match(run.out, new RegExp(`^fields: checked against the card_fields of ${escapeRe(elsewhere)}$`, "m"));
  assert.match(run.out, /^import: 1 created, 0 updated, 0 unchanged, 2 refused$/m);

  const fresh = makeProject("transit-cli");
  seedFieldCards(cardsDir(fresh));
  const missing = await inProcess(fresh, "import", "--preset", "missing.yaml");
  assert.equal(missing.code, 1);
  assert.equal(
    missing.err.trim(),
    `nexus transit import: no preset at ${path.join(fresh, "missing.yaml")}; write one there, or name another file with --preset`,
  );
  assert.equal(missing.out, "");
  assert.equal(fs.existsSync(path.join(fresh, ".nexus", "transit", "board")), false);
});

test("import with a structurally broken preset prints its issues, imports nothing and opens no board", async () => {
  const project = makeProject("transit-cli");
  const preset = writePreset(
    defaultPreset(project),
    "version: 2\nname: Broken\nmode: transit\ncard_fields:\n  - { name: commit_type, type: select }\n" +
      "stages:\n  - name: Backlog\n    executor: null\n    advance_on: manual\n",
  );
  seedFieldCards(cardsDir(project));
  const run = await inProcess(project, "import");
  assert.equal(run.code, 1);
  assert.match(run.err, new RegExp(`^${escapeRe(preset)}:\\d+: card_fields\\[0\\]\\.options: a select field needs options`, "m"));
  assert.equal(run.err.trim().split("\n").at(-1), `nexus transit import: the preset ${preset} did not load; nothing was imported`);
  assert.equal(run.out, "");
  assert.equal(fs.existsSync(path.join(project, ".nexus", "transit", "board")), false);
});

test("import reads only the preset's structure: a missing roster and template do not stop it, and mur is never run", async () => {
  const project = makeProject("transit-cli");
  const preset = writePreset(
    defaultPreset(project),
    `version: 2\nname: Unchecked references\nmode: transit\ncard_fields:\n  - { name: commit_type, type: select, options: [${COMMIT_TYPES}] }\n` +
      "stages:\n  - name: Build\n    executor: { type: roster, roster: { path: rosters/nowhere }, template: missing.md }\n    advance_on: executor_success\n",
  );
  const files = seedFieldCards(cardsDir(project));
  // The child's PATH holds only a mur that records being run.
  const bin = makeProject("transit-cli-bin");
  const marker = path.join(bin, "mur-ran");
  fs.writeFileSync(path.join(bin, "mur"), `#!/bin/sh\ntouch "${marker}"\nexit 1\n`, { mode: 0o755 });
  const run = await nexusWith({ PATH: bin }, project, "transit", "import");
  assert.equal(run.code, 1, run.stderr);
  assert.match(run.stderr, new RegExp(`^refused   ${escapeRe(files.badOption)}: field "commit_type"`, "m"));
  assert.match(run.stdout, new RegExp(`^created   card 1  ${cid(3)}  `, "m"));
  assert.match(run.stdout, new RegExp(`^fields: checked against the card_fields of ${escapeRe(preset)}$`, "m"));
  assert.equal(fs.existsSync(marker), false, "mur was run");
});

test("import --watch with a preset checks fields from the first import on, and exits 0 on SIGINT", async () => {
  const project = makeProject("transit-cli");
  const preset = writePreset(defaultPreset(project), FIELDS_PRESET);
  const dir = cardsDir(project);
  writeCardFile(dir, cid(1), `id = "${cid(1)}"\ntitle = "One"\n`);
  const child = start(project, ["transit", "import", "--watch"]);
  child.stdin.end();
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (c: string) => (stdout += c));
  child.stderr.setEncoding("utf8").on("data", (c: string) => (stderr += c));
  const exited = new Promise<number | null>((resolve) => child.on("close", (code) => resolve(code)));
  try {
    await waitFor(() => stdout.includes("watching "), 20_000, `the first import\n${stdout}\n${stderr}`);
    const checked = stdout.indexOf(`fields: checked against the card_fields of ${preset}\n`);
    assert.ok(checked >= 0 && checked < stdout.indexOf("import: 1 created"), stdout);
    const bad = writeCardFile(dir, cid(2), `id = "${cid(2)}"\ntitle = "Bad"\n[fields]\ncommit_type = { type = "select", value = "feature" }\n`);
    await waitFor(() => stderr.includes(`refused   ${bad}: field "commit_type" is "feature"`), 10_000, `the refusal\n${stdout}\n${stderr}`);
    const good = writeCardFile(dir, cid(3), `id = "${cid(3)}"\ntitle = "Good"\n[fields]\ncommit_type = { type = "select", value = "feat" }\n`);
    await waitFor(() => stdout.includes(`created   card 2  ${cid(3)}  ${good}`), 10_000, `the matching card\n${stdout}\n${stderr}`);
    child.kill("SIGINT");
    assert.equal(await exited, 0, stderr);
  } finally {
    child.kill("SIGKILL");
  }
});

// `nexus transit tick|run|daemon`: flags and the refusals before any pass runs, in process.

async function inProcess(cwd: string, ...args: string[]): Promise<{ code: number; out: string; err: string }> {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let out = "";
  let err = "";
  stdout.on("data", (c) => (out += c));
  stderr.on("data", (c) => (err += c));
  const code = await runTransitCli(args, { cwd, stdout, stderr });
  return { code, out, err };
}

test("transit --help lists tick, run and daemon with --preset, --max-capsules and --interval", async () => {
  const run = await nexus(makeProject("transit-cli"), "transit", "--help");
  assert.equal(run.code, 0, run.stderr);
  assert.match(run.stdout, /\$ nexus transit tick +\[--project <dir>\] \[--preset <file>\] \[--max-capsules auto\|<n>\] \[--reason <text>\]\n/);
  assert.match(run.stdout, /\$ nexus transit run +\[--project <dir>\] \[--preset <file>\] \[--max-capsules auto\|<n>\] \[--interval <secs>\]/);
  assert.match(run.stdout, /\$ nexus transit daemon \[--project <dir>\] \[--preset <file>\] \[--max-capsules auto\|<n>\] \[--interval <secs>\]/);
  for (const flag of ["--preset <file>", "--max-capsules auto|<n>", "--interval <secs>"]) assert.ok(run.stdout.includes(`    ${flag}`), flag);
  assert.ok(
    run.stdout.includes(
      "    --max-capsules auto|<n>\n" +
        "                          Capsules start only when the host can carry them, always: a run waits until the\n",
    ),
    run.stdout,
  );
  assert.ok(run.stdout.includes("<n> is a count ceiling on top: at most <n>\n"), run.stdout);
});

test("a machine capsule count that cannot be opened: --max-capsules exits 1, without it one warning and the pass runs", async (t) => {
  // A capsule stage: the driver checks the mur on $PATH before it opens anything.
  const mur = installMurStub();
  t.after(() => mur.restore());
  const project = makeRunProject({ stages: [{ name: "Build" }] });
  const blocker = path.join(makeProject("transit-cli-machine"), "a-file");
  fs.writeFileSync(blocker, "");
  const machineFile = path.join(blocker, "machine.sqlite");
  const drive = async (...args: string[]) => {
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    let out = "";
    let err = "";
    stdout.on("data", (c) => (out += c));
    stderr.on("data", (c) => (err += c));
    const code = await runTransitCli(args, { cwd: project.dir, stdout, stderr, machineFile });
    return { code, out, err };
  };

  const capped = await drive("tick", "--max-capsules", "1");
  assert.equal(capped.code, 1, capped.err);
  assert.match(capped.err, new RegExp(`^nexus transit tick: cannot open the machine capsule count ${escape(machineFile)}: .+$`, "m"));
  assert.equal(capped.out, "");

  const uncapped = await drive("tick");
  assert.equal(uncapped.code, 0, uncapped.err);
  const lines = uncapped.err.split("\n").filter((l) => l !== "");
  assert.equal(lines.length, 1, uncapped.err);
  assert.ok(lines[0].startsWith(`warning: the machine capsule count ${machineFile} could not be opened (`), lines[0]);
  assert.ok(lines[0].endsWith("); other drivers' --max-capsules will not count this driver's capsules"), lines[0]);
});

test("tick registers its board in the machine capsule count", async (t) => {
  const mur = installMurStub();
  t.after(() => mur.restore());
  const project = makeRunProject({ stages: [{ name: "Build" }] });
  const machineFile = path.join(makeProject("transit-cli-machine"), "nested", "machine.sqlite");
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let err = "";
  stderr.on("data", (c) => (err += c));
  stdout.resume();
  assert.equal(await runTransitCli(["tick"], { cwd: project.dir, stdout, stderr, machineFile }), 0, err);
  const db = new Database(machineFile, { readonly: true, fileMustExist: true });
  try {
    assert.deepEqual(db.prepare("SELECT lease_file, daemon_id FROM boards").all(), [
      { lease_file: path.join(project.dir, ".nexus", "transit", "board", "leases.sqlite"), daemon_id: daemonIdFor(project.dir) },
    ]);
  } finally {
    db.close();
  }
});

function escape(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

test("tick with no preset exits 1 naming the default path and --preset, and creates no board", async () => {
  const project = makeProject("transit-cli");
  const run = await inProcess(project, "tick");
  assert.equal(run.code, 1);
  const expected = path.join(project, ".nexus", "transit", "preset.yaml");
  assert.equal(run.err.trim(), `nexus transit tick: no preset at ${expected}; write one there, or name another file with --preset`);
  assert.deepEqual(fs.readdirSync(project), []);
});

test("run with a --preset file that does not exist exits 1 naming it", async () => {
  const project = makeProject("transit-cli");
  const run = await inProcess(project, "run", "--preset", "elsewhere.yaml");
  assert.equal(run.code, 1);
  assert.match(run.err, new RegExp(`no preset at ${path.join(project, "elsewhere.yaml").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
});

test("bad --interval and --max-capsules values are usage errors naming the flag", async () => {
  const project = makeProject("transit-cli");
  const interval = await inProcess(project, "run", "--interval", "0");
  assert.equal(interval.code, 2);
  assert.match(interval.err, /^nexus transit run: --interval must be a positive integer, got "0"$/m);
  const capsules = await inProcess(project, "daemon", "--max-capsules", "x");
  assert.equal(capsules.code, 2);
  assert.match(capsules.err, /^nexus transit daemon: --max-capsules must be a positive integer or auto, got "x"$/m);
  const tickInterval = await inProcess(project, "tick", "--interval", "5");
  assert.equal(tickInterval.code, 2);
  assert.match(tickInterval.err, /--interval applies to run and daemon/);
  const unknown = await inProcess(project, "tick", "--frobnicate");
  assert.equal(unknown.code, 2);
});

test("a preset that fails to load prints each issue and exits 1", async () => {
  const project = makeProject("transit-cli");
  const file = path.join(project, ".nexus", "transit", "preset.yaml");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    "version: 2\nname: Broken\nmode: transit\nstages:\n  - name: Build\n    executor: { type: roster, roster: { path: rosters/nowhere }, template: missing.md }\n    advance_on: executor_success\n",
  );
  const run = await inProcess(project, "tick");
  assert.equal(run.code, 1);
  assert.match(run.err, new RegExp(`^${file.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}:\\d+: stage "Build", executor\\.roster\\.path: no file or directory at`, "m"));
  assert.match(run.err, /stage "Build", executor\.template: no template file at/);
  assert.match(run.err, /the preset .* did not load/);
  assert.equal(fs.existsSync(path.join(project, ".nexus", "transit", "board")), false);
});

// `nexus transit show|attach|resume`: flags, and the refusals that come before any screen.

async function card(io: { interactive?: boolean }, cwd: string, ...args: string[]): Promise<{ code: number; out: string; err: string }> {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let out = "";
  let err = "";
  stdout.on("data", (c) => (out += c));
  stderr.on("data", (c) => (err += c));
  const code = await runTransitCli(args, { cwd, stdout, stderr, ...io });
  assert.ok(!out.includes(ALT_SCREEN) && !err.includes(ALT_SCREEN), "the TUI started");
  return { code, out, err };
}

/** A project with card 1 in Build: running (its run launched, not ended) or stalled (its run ended with exit 1). */
/** One card at Build whose run is a team (ADR 0022): `formationId`, and its lead's session `leadSessionId`. */
async function cardProject(state: "running" | "stalled"): Promise<{ project: RunProject; launcher: FakeLauncher; formationId: string; leadSessionId: string }> {
  const project = makeRunProject({ stages: [{ name: "Build" }, { name: "Check" }] });
  const board = await openBoard({ projectDir: project.dir });
  const preset = await loadTestPreset(project.presetFile);
  const launcher = fakeLauncher();
  const engine = await createTickEngine({ reports: NO_REPORT_STORE, board, preset, projectDir: project.dir, launcher, daemonId: dmn(1) });
  try {
    await seedCards(board, [{ title: "Teach the dog to sit", stage: "Build" }]);
    await engine.tick();
    assert.equal(launcher.launches.length, 1, "the card was launched");
    if (state === "stalled") {
      launcher.end(0, { exitCode: 1, firstError: "error[E-RUN-040]: the task failed" });
      await engine.tick();
    }
  } finally {
    await board.close();
  }
  return { project, launcher, formationId: launcher.launches[0].runId.formationId!, leadSessionId: launcher.launches[0].reportSessionId };
}

test("transit --help lists show, attach and resume with their flags", async () => {
  const run = await nexus(makeProject("transit-cli"), "transit", "--help");
  assert.equal(run.code, 0, run.stderr);
  assert.match(run.stdout, /\$ nexus transit show +<card> \[--at <commit>\] \[--project <dir>\] \[--preset <file>\] \[--json\]\n/);
  assert.match(run.stdout, /\$ nexus transit history +\[<card>\] \[--limit <n>\] \[--project <dir>\] \[--json\]\n/);
  assert.match(run.stdout, /\$ nexus transit attach <card> \[--project <dir>\] \[--member <name>\] \[--track <name>\]\n/);
  assert.match(run.stdout, /\$ nexus transit resume <card> \[--project <dir>\] \[--preset <file>\] \[--track <name>\]\n/);
  assert.ok(run.stdout.includes("    --track <name>        The track to use when the card has runs on several (Stage.track or the track name)."));
});

test("show, attach and resume take exactly one card; resume takes no --member", async () => {
  const project = makeProject("transit-cli");
  for (const args of [["attach"], ["resume", "1", "2"], ["show", "1", "--member", "x"], ["resume", "1", "--member", "x"], ["attach", "nope!"]]) {
    const run = await card({ interactive: false }, project, ...args);
    assert.equal(run.code, 2, args.join(" "));
    assert.ok(run.err.endsWith('\nRun "nexus transit --help" for the full usage.\n'), args.join(" "));
    assert.ok(!run.err.includes("Usage"), args.join(" "));
  }
  const bad = await card({ interactive: false }, project, "attach", "nope!");
  assert.match(bad.err, /^nexus transit attach: "nope!" is not a crd_ id, a card number or a legacy id$/m);
  assert.deepEqual(fs.readdirSync(project), [], "nothing was created");
});

test("attach on a running card resolves its team's lead, then needs a terminal and names show", async () => {
  const { project, formationId, leadSessionId } = await cardProject("running");
  const mur = installMurStub();
  try {
    mur.setRunning([
      runningCapsule({
        session_id: leadSessionId,
        records_dir: `/nowhere/${leadSessionId}`,
        formation_id: formationId,
        formation_member: "lead",
        formation_entry: true,
      }),
    ]);
    const run = await card({ interactive: false }, project.dir, "attach", "1");
    assert.equal(run.code, 1, run.err);
    assert.equal(run.err.trim(), "nexus transit attach needs a terminal to show card 1's run; nexus transit show 1 prints it");
    assert.ok(mur.calls().some((argv) => argv[0] === "ps"), "mur ps was asked");

    // A team mur does not list is the refusal, terminal or not.
    mur.setRunning([]);
    const gone = await card({ interactive: false }, project.dir, "attach", "1");
    assert.equal(gone.code, 1);
    assert.equal(gone.err.trim(), `card 1's team ${formationId} is not running on this machine`);
  } finally {
    mur.restore();
  }
});

test("resume takes no chat hold: it refuses a running card and a stopped team alike, and leaves another nexus's hold alone", async () => {
  const running = await cardProject("running");
  const holds = path.join(running.project.dir, ".nexus", "transit", "board", "chat-holds");
  const refused = await card({ interactive: true }, running.project.dir, "resume", "1");
  assert.equal(refused.code, 1);
  assert.deepEqual(fs.existsSync(holds) ? fs.readdirSync(holds) : [], [], "the refusal took no hold");

  const stalled = await cardProject("stalled");
  const board = await openBoard({ projectDir: stalled.project.dir });
  const [c] = await board.listCards();
  await board.close();
  // Another nexus, alive: this test's parent process, under its own start token.
  const other = { pid: process.ppid, startToken: processStartToken(process.ppid) ?? null, cardId: c.cardId, startedAt: 0 };
  const dir = path.join(stalled.project.dir, ".nexus", "transit", "board", "chat-holds");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${c.cardId}.json`), JSON.stringify(other));
  const teamLine =
    `card 1 ran as team ${stalled.formationId} at Build; mur run --roster takes no --resume, so there is no session to reopen. ` +
    "nexus transit retry 1 continues the lead's conversation\n";
  for (const interactive of [true, false]) {
    const answer = await card({ interactive }, stalled.project.dir, "resume", "1");
    assert.deepEqual(answer, { code: 1, out: "", err: teamLine });
  }
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, `${c.cardId}.json`), "utf8")).pid, process.ppid, "the other chat's hold is untouched");
  assert.deepEqual(fs.readdirSync(dir), [`${c.cardId}.json`]);
});

test("resume on a running card and attach on a stopped one are refused before any screen", async () => {
  const running = await cardProject("running");
  const resume = await card({ interactive: true }, running.project.dir, "resume", "1");
  assert.deepEqual(resume, { code: 1, out: "", err: "card 1 is still running; nexus transit attach 1 watches it\n" });

  const stalled = await cardProject("stalled");
  const attach = await card({ interactive: true }, stalled.project.dir, "attach", "1");
  assert.deepEqual(attach, {
    code: 1,
    out: "",
    err: "card 1 is not running (stalled in Build); its team is not running, so there is nothing to attach to\n",
  });

  const resumeNoPreset = await card({ interactive: true }, stalled.project.dir, "resume", "1", "--preset", "elsewhere.yaml");
  assert.equal(resumeNoPreset.code, 1);
  assert.match(resumeNoPreset.err, /^nexus transit resume: no preset at .*elsewhere\.yaml; write one there, or name another file with --preset$/m);

  // Through the real entry point too: the child's own stdout would carry the alt screen.
  const child = await nexus(stalled.project.dir, "transit", "attach", "1");
  assert.equal(child.code, 1);
  assert.equal(child.stderr, "card 1 is not running (stalled in Build); its team is not running, so there is nothing to attach to\n");

  const unknown = await card({ interactive: true }, stalled.project.dir, "attach", "42");
  assert.deepEqual(unknown, { code: 1, out: "", err: "nexus transit attach: no card 42 on the board\n" });
});

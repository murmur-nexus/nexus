// 96117c75: the board's daemon in a real systemd user unit of its own. Capsule memory is
// measured there: Build's stand-in, in a scope named as mur names a run's, is counted by
// `nexus transit capacity`, and its kill at the `auto` limit is seen in its control group and
// writes the learned limit. So it is when the process that launched the capsule stays in the
// daemon's group, as `mur run --roster` does. A run left in the daemon's own group is not measured. Arguments,
// folder and environment reach the daemon unchanged, and the unit holds no value. The host is the real one, but for
// `loginctl`, which answers that the user lingers. The daemon is tests/support/unitDaemon.ts:
// no mur and no model. Skips, naming why, on a host without a user manager or cgroup v2.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { LEARNED_LIMITS_FILE, probeMeasurement } from "../src/transit/resources/index.js";
import { daemonArgv } from "../src/transit/run/daemonStart.js";
import { controlGroupOf, innermostUnit } from "../src/transit/target/daemonGroup.js";
import { ownUnitService, runHostCommand, startDaemonInUnit, stopDaemonUnit, type HostCommand } from "../src/transit/target/ownUnit.js";
import { fakeHost, GiB, hostFacts, installedProject, MiB, nexus, scratchDir, stubMur, transitPath } from "./support/memoryRaise.js";
import { userScopeSkipReason } from "./support/scopeLauncher.js";

const ENTRY = [process.execPath, "--import", import.meta.resolve("tsx"), path.resolve(import.meta.dirname, "support", "unitDaemon.ts")];

function skipReason(): string | null {
  const scopes = userScopeSkipReason();
  if (scopes !== null) return scopes;
  const measured = probeMeasurement();
  return measured.available ? null : `runs cannot be measured here: ${measured.reason}`;
}

const lingering: HostCommand = (program, args, opts) =>
  program === "loginctl" ? Promise.resolve({ code: 0, stdout: "yes\n", stderr: "", missing: false }) : runHostCommand(program, args, opts);

const skip = skipReason();
const mur = stubMur();
const made: string[] = [];
const boards: string[] = [];
after(() => {
  for (const board of boards) spawnSync("systemctl", ["--user", "stop", ownUnitService(board)], { timeout: 20_000 });
  mur.restore();
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
});

function newBoard(): string {
  const board = `test-${randomBytes(6).toString("hex")}`;
  boards.push(board);
  return board;
}

/** Starts the stand-in daemon for `project` in the board's unit. */
async function start(board: string, project: string, mode: string, more: { env?: NodeJS.ProcessEnv; presetFile?: string; maxCapsules?: string } = {}) {
  const file = path.join(project, "seen.json");
  const opts = {
    board,
    projectDir: project,
    presetFile: more.presetFile ?? null,
    maxCapsules: more.maxCapsules ?? null,
    logFile: path.join(project, "daemon.log"),
    env: { ...process.env, ...more.env, UNIT_DAEMON_MODE: mode, UNIT_DAEMON_FILE: file },
    entry: ENTRY,
    held: () => false,
  };
  const started = await startDaemonInUnit(opts, { run: lingering });
  assert.equal(started.kind, "started", JSON.stringify(started));
  return { opts, started: started as Extract<typeof started, { kind: "started" }>, file };
}

/** What the daemon wrote once `done` accepts it, looked for at most `boundMs`. */
async function seen(file: string, log: string, done: (s: any) => boolean, boundMs = 20_000): Promise<any> {
  const deadline = Date.now() + boundMs;
  let last: any = null;
  while (Date.now() < deadline) {
    if (fs.existsSync(file)) last = JSON.parse(fs.readFileSync(file, "utf8"));
    if (last !== null && last.phase === "failed") break;
    if (last !== null && done(last)) return last;
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.fail(`the daemon did not get there: ${JSON.stringify(last)}\n${fs.existsSync(log) ? fs.readFileSync(log, "utf8") : "(no log)"}`);
}

async function capacity(project: string): Promise<string> {
  const ran = await nexus(["capacity"], { cwd: project, host: fakeHost(hostFacts(2)) });
  assert.equal(ran.code, 0, ran.err);
  return ran.out;
}

test("a run under a daemon in its own unit is measured, and its kill at the auto limit writes a learned limit", { timeout: 40_000 }, async (t) => {
  if (skip !== null) return t.skip(skip);
  const project = await installedProject("own-unit", { installGiB: 2 });
  made.push(project);
  const board = newBoard();
  const { opts, started, file } = await start(board, project, "murmur");
  assert.equal(started.adopted, false);
  const pid = started.pid!;
  const group = controlGroupOf("/proc", pid)!;
  assert.equal(innermostUnit(group), `nexus-transit-${board}.service`);
  assert.notEqual(group, controlGroupOf("/proc", "self"), "not the group of the process that started it");

  // The run's scope is beside the daemon's unit, whose group holds the daemon and not the run.
  const running = await seen(file, opts.logFile, (s) => s.phase !== undefined);
  assert.equal(running.pid, pid);
  const scope = `murmur-${running.run}-0.scope`;
  const deadline = Date.now() + 10_000;
  let runGroup: string | null = null;
  while (Date.now() < deadline && (runGroup === null || !runGroup.endsWith(scope))) {
    runGroup = controlGroupOf("/proc", running.run) ?? runGroup;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(runGroup, path.posix.join(path.posix.dirname(group), scope));
  const beside = fs.readFileSync(path.join("/sys/fs/cgroup", group, "cgroup.procs"), "utf8").trim().split("\n");
  assert.ok(beside.includes(String(pid)) && !beside.includes(String(running.run)), beside.join(" "));

  const ended = await seen(file, opts.logFile, (s) => s.phase === "ended");
  assert.deepEqual(ended.limits, [512 * MiB, GiB], "Build runs again at the raised limit");
  assert.equal(ended.raised.length, 1, JSON.stringify(ended));

  const out = await capacity(project);
  assert.match(out, /\n {2}Build .*\(1 of 3 runs measured\)/);
  const suggested = out.slice(out.indexOf("suggested limits"), out.indexOf("learned limits"));
  assert.match(suggested, /\n {2}Build {2}measured in 1 run: peak \d/, out);
  const learned = JSON.parse(fs.readFileSync(transitPath(project, LEARNED_LIMITS_FILE), "utf8"));
  assert.deepEqual(learned.memory.Build["mr-builder"], { limitBytes: 1073741824, reachedBytes: 536870912 });

  process.kill(pid, "SIGTERM");
  assert.equal(await stopDaemonUnit({ board, project }), "gone", "it ends by itself, its run drained");
  assert.equal(fs.existsSync(path.join("/sys/fs/cgroup", group)), false);
});

test("a run whose launching process stays in the daemon's group is measured from its capsule's scope, and its kill writes a learned limit", { timeout: 40_000 }, async (t) => {
  if (skip !== null) return t.skip(skip);
  const project = await installedProject("own-unit-member", { installGiB: 2 });
  made.push(project);
  const board = newBoard();
  const { opts, started, file } = await start(board, project, "member");
  const running = await seen(file, opts.logFile, (s) => s.phase !== undefined);
  assert.equal(controlGroupOf("/proc", running.run), controlGroupOf("/proc", started.pid!), "the launched process stays in the daemon's group");
  const ended = await seen(file, opts.logFile, (s) => s.phase === "ended");
  assert.deepEqual(ended.limits, [512 * MiB, GiB], "Build runs again at the raised limit");

  const out = await capacity(project);
  assert.match(out, /\n {2}Build .*\(1 of 3 runs measured\).*; mur's own launching process not counted in 1 run \(outside the scope, up to \d+ MB\)/, out);
  const suggested = out.slice(out.indexOf("suggested limits"), out.indexOf("learned limits"));
  assert.match(suggested, /\n {2}Build {2}measured in 1 run: peak \d/, out);
  const learned = JSON.parse(fs.readFileSync(transitPath(project, LEARNED_LIMITS_FILE), "utf8"));
  assert.deepEqual(learned.memory.Build["mr-builder"], { limitBytes: 1073741824, reachedBytes: 536870912 });

  process.kill(started.pid!, "SIGTERM");
  assert.equal(await stopDaemonUnit({ board, project }), "gone", "it ends by itself, its run drained");
});

test("a run left in the daemon's own control group is not measured", { timeout: 30_000 }, async (t) => {
  if (skip !== null) return t.skip(skip);
  const project = await installedProject("own-unit-none", { installGiB: 2 });
  made.push(project);
  const board = newBoard();
  const { opts, started, file } = await start(board, project, "none");
  await seen(file, opts.logFile, (s) => s.phase === "ended");
  const out = await capacity(project);
  assert.match(out, /\n {2}Build .*\(0 of 3 runs measured\)/);
  assert.match(out, new RegExp(`last unmeasured: cgroup \\S*nexus-transit-${board}\\.service also holds pid ${started.pid} `), out);
  assert.equal(fs.existsSync(transitPath(project, LEARNED_LIMITS_FILE)), false);
  process.kill(started.pid!, "SIGTERM");
  assert.equal(await stopDaemonUnit({ board, project }), "gone");
});

/** Every file below `dir` that reads, with its text. */
function filesBelow(dir: string): [string, string][] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e): [string, string][] => {
    const at = path.join(dir, e.name);
    try {
      if (e.isDirectory()) return filesBelow(at);
      return e.isFile() ? [[at, fs.readFileSync(at, "utf8")]] : [];
    } catch {
      return [];
    }
  });
}

/** What `systemctl --user show` prints of the board's unit. */
function shown(board: string, ...args: string[]): string {
  const ran = spawnSync("systemctl", ["--user", "show", ownUnitService(board), ...args], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024, timeout: 10_000 });
  assert.equal(ran.status, 0, ran.stderr);
  return ran.stdout;
}

test("the arguments, the folder and the variables reach the daemon unchanged, and the running unit holds no value", { timeout: 30_000 }, async (t) => {
  if (skip !== null) return t.skip(skip);
  const project = path.join(scratchDir("own-unit-echo"), "a $HOME ${PATH} %h folder");
  made.push(path.dirname(project));
  fs.mkdirSync(project);
  const board = newBoard();
  const canaries: string[] = [];
  const holding = (before: string, after: string): string => {
    const canary = `canary-${randomBytes(8).toString("hex")}`;
    canaries.push(canary);
    return before + canary + after;
  };
  const awkward: Record<string, string> = {
    SPACES: holding("  ", "  "),
    QUOTES: holding("'two' \"q\" ", " \"' "),
    EXPANSIONS: holding("$HOME ${PATH} $$ `id` %h ", ""),
    BACKSLASHES: holding("a\\nb \\\nnext ", " end\\"),
    NEWLINES: holding("line one\n\nline two ", "\n"),
    CONTROLS: holding("\ttab \u001b[31mred\u001b[0m \r ", " # not a comment"),
    HASH: holding("# ", ""),
  };
  const { LANG: _lang, ...env } = process.env;
  const file = path.join(project, "seen.json");
  const opts = {
    board,
    projectDir: project,
    presetFile: "/p $HOME ${PATH} $$ %h 'q'.yaml",
    maxCapsules: "$HOME",
    logFile: path.join(project, "daemon.log"),
    env: { ...env, UNIT_DAEMON_MODE: "hold", UNIT_DAEMON_FILE: file, ...awkward, EMPTY: "", "NOT-TAKEN": "x", NONCHARACTER: "a\uffff" } as NodeJS.ProcessEnv,
    entry: ENTRY,
    held: () => false,
  };
  const left = ["NONCHARACTER", "NOT-TAKEN"];
  const started = await startDaemonInUnit(opts, { run: lingering });
  assert.equal(started.kind, "started", JSON.stringify(started));
  assert.deepEqual((started as any).skipped, left);
  const got = await seen(file, opts.logFile, () => true);
  assert.deepEqual(got.args, daemonArgv(opts).slice(ENTRY.length));
  assert.equal(got.cwd, project);
  for (const [name, value] of Object.entries(opts.env)) {
    if (!left.includes(name)) assert.equal(got.env[name], value, name);
  }
  for (const name of left) assert.equal(got.env[name], undefined, name);
  assert.equal(got.env.LANG, undefined, "a variable only the user manager has is not added");

  // The daemon still runs: what the unit says of itself now is what anyone of this user can read.
  assert.equal(shown(board, "-p", "Environment", "--value").trim(), "");
  const properties = shown(board, "-a");
  const units = filesBelow(`/run/user/${process.getuid!()}/systemd`);
  assert.ok(units.some(([at]) => path.basename(at) === ownUnitService(board)), "the unit's own file is among those read");
  for (const canary of canaries) {
    assert.ok(!properties.includes(canary), "no property holds a value");
    assert.deepEqual(units.filter(([, text]) => text.includes(canary)).map(([at]) => at), []);
  }
  const named = /^(\/.*) \(ignore_errors=no\)$/.exec(shown(board, "-p", "EnvironmentFiles", "--value").trim());
  assert.ok(named !== null, "the unit names its variables file");
  assert.equal(fs.existsSync(named[1]!), false);

  process.kill(got.pid, "SIGTERM");
  assert.equal(await stopDaemonUnit({ board, project }), "gone");
  assert.match(fs.readFileSync(opts.logFile, "utf8"), /^the daemon wrote this$/m);
});

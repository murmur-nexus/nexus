// e1087f7c: a failed artifact install hands over the line that says what failed, never a
// summary printed after it. `twostep` pins two capsules in order: the planner always
// passes, the worker fails as each test says. Provision, status and `preset install` show
// the same chosen line; the `--repo` clone picks git's `fatal:`/`error:` line the same way.
// Doctor answers from the stub mur (ready); the pins, the daemon and git are faked.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";

import { runTransitCli } from "../src/transit/cli.js";
import { FAILURE_LINE_MAX, failureLine } from "../src/transit/failureLine.js";
import { shellQuote } from "../src/transit/host/shell.js";
import type { PresetInstallRunResult } from "../src/transit/presetPackage/command.js";
import { cloneRepo } from "../src/transit/target/project.js";
import { installMurStub } from "./support/murStub.js";
import { fakeDaemon, runTarget, writePackage } from "./support/targetLibrary.js";

const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-target-errorline-")));
const MACHINE_DIR = path.join(TMP, "machine");
fs.mkdirSync(MACHINE_DIR);
const MACHINE_FILE = path.join(MACHINE_DIR, "machine.sqlite");
const ORIGINAL_MACHINE = process.env.NEXUS_TRANSIT_MACHINE_FILE;
process.env.NEXUS_TRANSIT_MACHINE_FILE = MACHINE_FILE;
const ORIGINAL_HOME = process.env.HOME;
process.env.HOME = path.join(TMP, "home");
fs.mkdirSync(process.env.HOME);
const LIBRARY = path.join(TMP, "lib");
const stub = installMurStub({ murVersion: "99.0.0" });
after(() => {
  stub.restore();
  if (ORIGINAL_MACHINE === undefined) delete process.env.NEXUS_TRANSIT_MACHINE_FILE;
  else process.env.NEXUS_TRANSIT_MACHINE_FILE = ORIGINAL_MACHINE;
  if (ORIGINAL_HOME === undefined) delete process.env.HOME;
  else process.env.HOME = ORIGINAL_HOME;
  fs.rmSync(TMP, { recursive: true, force: true });
});

const manifest = (name: string) =>
  `name: local/${name}\nversion: "0.1.0"\nruntime: capsule\ninference:\n  model: stub\nartifacts:\n  - name: murmur/tool-read\n    runtime: tool\n    version: "0.6.0"\n`;
const roster = (capsule: string) => `roster_version: 1\nmembers:\n  - name: lead\n    source: ../../capsules/${capsule}\n    entry: true\n`;
const stage = (name: string, capsule: string, intent: string) => `  - name: ${name}
    executor:
      type: roster
      roster: { path: rosters/${capsule} }
      template: templates/brief.md
      stage_intent: "${intent}"
    advance_on: executor_success
`;
const PACKAGE = writePackage(LIBRARY, "twostep", {
  "package.yaml": 'format: 1\nname: twostep\nversion: "0.1.0"\nrequires: { mur: ">=0.18.0" }\n',
  "preset.yaml": `version: 2
name: "twostep"
mode: transit
workspace_provider: { type: none }
stages:
  - name: Backlog
    executor: null
    advance_on: manual
${stage("Plan", "planner", "Plan.")}${stage("Work", "worker", "Work.")}  - name: Done
    executor: null
    advance_on: manual
`,
  "rosters/planner/roster.yaml": roster("planner"),
  "rosters/worker/roster.yaml": roster("worker"),
  "capsules/planner/murmur.yaml": manifest("planner"),
  "capsules/planner/murmur.lock": "lock\n",
  "capsules/worker/murmur.yaml": manifest("worker"),
  "capsules/worker/murmur.lock": "lock\n",
  "templates/brief.md": "# Brief\n\n{{ card }}\n",
});

const HOST = "host-e";
const SUMMARY = "installed 2 artifacts  645 KB\n";
const E_REG_006_LINE =
  "error[E-REG-006]: could not look up murmur/tool-read@0.6.0: github:murmur-nexus/murmur-artifacts did not answer — HTTP 502";
const S1_RUN: PresetInstallRunResult = { exit: 1, stdout: "", stderr: `Resolving murmur/tool-read@0.6.0\n${E_REG_006_LINE}\n  hint: retry later\n${SUMMARY}` };
const S3_RUN: PresetInstallRunResult = { exit: 1, stdout: "", stderr: SUMMARY };
const WORKER = "roster .nexus/transit/rosters/worker";
const PLANNER = "roster .nexus/transit/rosters/planner";
const S2_WHY = `pinning the artifacts of ${WORKER}: mur install --frozen failed: ${E_REG_006_LINE}`;

/** The planner passes with a summary line; the worker gives `worker`. */
function runWith(worker: PresetInstallRunResult) {
  return async (_argv: string[], cwd?: string): Promise<PresetInstallRunResult> =>
    path.basename(cwd ?? "") === "planner" ? { exit: 0, stdout: "", stderr: SUMMARY } : worker;
}

let pid = 6100;
function ioWith(worker: PresetInstallRunResult) {
  pid += 10;
  return {
    cwd: TMP,
    machineFile: MACHINE_FILE,
    presetLibrary: LIBRARY,
    hostName: HOST,
    presetInstall: { run: runWith(worker) },
    target: { ...fakeDaemon(pid).io, allowedScopes: async () => ["murmur"] },
  };
}

const project = (board: string) => path.join(MACHINE_DIR, "boards", board);

async function provision(board: string, worker: PresetInstallRunResult) {
  const r = await runTarget(["provision", "local", "--board", board, "--preset", "twostep"], ioWith(worker));
  assert.equal(r.code, 0, r.out + r.err);
  assert.equal(r.doc.state, "needs-person");
  const installs = r.doc.handOver.filter((h: any) => h.kind === "install");
  assert.equal(installs.length, 1, JSON.stringify(r.doc.handOver));
  for (const h of r.doc.handOver) assert.doesNotMatch(h.why, /installed 2 artifacts/);
  return { r, item: installs[0] };
}

test("S1: the item gives mur's error line, not the summary after it, and the step that passed is a change", async () => {
  const { r, item } = await provision("e-1", S1_RUN);
  assert.ok(item.why.includes(E_REG_006_LINE), item.why);
  assert.equal(item.code, "E-REG-006");
  assert.equal(item.subject, WORKER);
  assert.ok(r.doc.changes.includes(`pinned the artifacts of ${PLANNER} (mur install --frozen in ../../capsules/planner)`), JSON.stringify(r.doc.changes));
  assert.ok(!r.doc.changes.some((c: string) => c.startsWith("pinned") && c.includes("worker")), JSON.stringify(r.doc.changes));
});

test("S2: the why names the step and the failing command; command and runOn are unchanged", async () => {
  const { item } = await provision("e-2", S1_RUN);
  assert.equal(item.why, S2_WHY);
  assert.equal(item.command, `cd ${shellQuote([path.join(project("e-2"), ".nexus", "transit", "capsules", "worker")])} && mur install --frozen`);
  assert.equal(item.runOn, HOST);
});

test("S3: with no error line the why says so and gives the exit code, and no output line", async () => {
  const { item } = await provision("e-3", S3_RUN);
  assert.equal(item.why, `pinning the artifacts of ${WORKER}: mur install --frozen exited 1 and printed no error line`);
  assert.equal(item.code, null);
});

test("S4: an error line on stdout only is found past the summary on stderr", async () => {
  const { item } = await provision("e-4", { exit: 2, stdout: "error[E-REG-001]: no such artifact murmur/tool-read@0.6.0\n", stderr: SUMMARY });
  assert.ok(item.why.endsWith("mur install --frozen failed: error[E-REG-001]: no such artifact murmur/tool-read@0.6.0"), item.why);
  assert.equal(item.code, "E-REG-001");
});

test("S5: a command that did not start says so, with node's reason", async () => {
  const { item } = await provision("e-5", { exit: null, stdout: "", stderr: "spawn mur ENOENT\n" });
  assert.equal(item.why, `pinning the artifacts of ${WORKER}: mur install --frozen did not start: spawn mur ENOENT`);
});

test("S6: status shows the same why under handOver and lastProvision.handOver", async () => {
  await provision("e-6", S1_RUN);
  const r = await runTarget(["status", "local", "--board", "e-6"], ioWith(S1_RUN));
  assert.equal(r.code, 0, r.out + r.err);
  assert.equal(r.doc.handOver[0].why, S2_WHY);
  assert.equal(r.doc.lastProvision.handOver[0].why, S2_WHY);
});

async function presetInstall(worker: PresetInstallRunResult, dir: string): Promise<{ code: number; out: string; err: string }> {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let out = "";
  let err = "";
  stdout.on("data", (c) => (out += c));
  stderr.on("data", (c) => (err += c));
  const projectDir = path.join(TMP, dir);
  fs.mkdirSync(projectDir);
  const code = await runTransitCli(["preset", "install", PACKAGE, "--project", projectDir, "--yes"], {
    cwd: TMP,
    stdout,
    stderr,
    interactive: false,
    hostName: HOST,
    presetInstall: { run: runWith(worker) },
  });
  return { code, out, err };
}

test("S7: preset install's failed line carries the same chosen line", async () => {
  const r = await presetInstall(S1_RUN, "pi-1");
  assert.equal(r.code, 1, r.out + r.err);
  assert.match(
    r.out,
    /^ {2}failed +roster \.nexus\/transit\/rosters\/worker: mur install --frozen in \.\.\/\.\.\/capsules\/worker: error\[E-REG-006\]: could not look up murmur\/tool-read@0\.6\.0: github:murmur-nexus\/murmur-artifacts did not answer — HTTP 502$/m,
    r.out + r.err,
  );
  assert.match(r.out, /^ {2}done +roster \.nexus\/transit\/rosters\/planner: mur install --frozen in \.\.\/\.\.\/capsules\/planner$/m);

  const none = await presetInstall(S3_RUN, "pi-3");
  assert.equal(none.code, 1, none.out + none.err);
  assert.match(none.out, /^ {2}failed +roster \.nexus\/transit\/rosters\/worker: mur install --frozen in \.\.\/\.\.\/capsules\/worker: it exited 1 and printed no error line$/m);
});

test("S8: the clone gives git's fatal line, url redacted, or says git printed none", async () => {
  const gitA = path.join(TMP, "git-a");
  fs.writeFileSync(
    gitA,
    "#!/bin/sh\necho \"Cloning into 'x'...\" >&2\necho \"fatal: repository 'https://u:pw@example.invalid/x.git/' not found\" >&2\necho 'hint: a trailing line' >&2\nexit 128\n",
    { mode: 0o755 },
  );
  const gitB = path.join(TMP, "git-b");
  fs.writeFileSync(gitB, "#!/bin/sh\necho \"Cloning into 'x'...\" >&2\nexit 1\n", { mode: 0o755 });

  const a = path.join(TMP, "proj-a");
  assert.deepEqual(await cloneRepo("/nowhere/x.git", a, { gitBinary: gitA }), { ok: false, why: "fatal: repository 'https://***@example.invalid/x.git/' not found" });
  assert.ok(!fs.existsSync(a));
  const b = path.join(TMP, "proj-b");
  assert.deepEqual(await cloneRepo("/nowhere/x.git", b, { gitBinary: gitB }), { ok: false, why: "git exited 1 and printed no error line" });
  assert.ok(!fs.existsSync(b));
});

test("S9: failureLine picks by tier, then stream, then order", () => {
  assert.equal(failureLine("a\nerror[E-X-001]: boom\n  hint: h\ndone 2"), "error[E-X-001]: boom");
  assert.equal(failureLine("[planner] error[E-RUN-001]: bad"), "error[E-RUN-001]: bad");
  assert.equal(failureLine("fatal: nope"), "fatal: nope");
  assert.equal(failureLine("Error: EACCES x"), "Error: EACCES x");
  assert.equal(failureLine("error: wrapper", "error[E-A-001]: real"), "error[E-A-001]: real");
  assert.equal(failureLine("error: one", "error: two"), "error: one");
  assert.equal(failureLine("warning: w\nhint: h\nW-SEC-028 x\ninstalled 2"), null);
  assert.equal(failureLine(""), null);
  assert.equal(failureLine("\n\n"), null);
  assert.equal(failureLine("\x1b[31merror[E-A-001]: red\x1b[0m"), "error[E-A-001]: red");
  const long = failureLine("error: " + "x".repeat(2000));
  assert.equal(long?.length, FAILURE_LINE_MAX);
  assert.equal(long?.length, 500);
  assert.ok(long?.endsWith("…"));
});

// f19c466b S3: readiness in `target provision`. Each failed check `mur doctor --json` gives
// (a finding, the host's cgroup_host, a refused program the capsule's shell allows) becomes
// a `readiness` hand-over item whose command is mur's fix verbatim, run on this host; the
// board is built and its daemon started all the same. `programs: true` on the target adds
// `--programs` to doctor. The doctor documents come from the stub mur, the pins and the
// daemon are faked; parseDoctorJson's reading of the two host keys is pinned here too.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { parseDoctorJson } from "../src/transit/readiness/index.js";
import { READY, REFUSED_MISSING_ARTIFACT } from "./fixtures/murDoctorJson.js";
import { installMurStub } from "./support/murStub.js";
import { boardFingerprint, capsulePackage, fakeDaemon, runTarget, writePackage } from "./support/targetLibrary.js";

const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-target-readiness-")));
const MACHINE_DIR = path.join(TMP, "machine");
fs.mkdirSync(MACHINE_DIR);
const MACHINE_FILE = path.join(MACHINE_DIR, "machine.sqlite");
const ORIGINAL_MACHINE = process.env.NEXUS_TRANSIT_MACHINE_FILE;
process.env.NEXUS_TRANSIT_MACHINE_FILE = MACHINE_FILE;
const LIBRARY = path.join(TMP, "lib");
writePackage(LIBRARY, "agent", capsulePackage("agent", ["murmur/tool-read@0.3.0"]));
const stub = installMurStub({ murVersion: "99.0.0" });
after(() => {
  stub.restore();
  if (ORIGINAL_MACHINE === undefined) delete process.env.NEXUS_TRANSIT_MACHINE_FILE;
  else process.env.NEXUS_TRANSIT_MACHINE_FILE = ORIGINAL_MACHINE;
  fs.rmSync(TMP, { recursive: true, force: true });
});

const HOST = "host-r";
const MISSING = {
  severity: "error",
  code: "E-RUN-008",
  block: "artifacts",
  subject: "murmur/tool-read@0.3.0",
  message: "murmur/tool-read@0.3.0 — missing",
  fix: "mur install murmur/tool-read@0.3.0",
};
const WARNING = {
  severity: "warning",
  code: "W-RUN-016",
  block: "inference",
  subject: null,
  message: "the model stub is not one the driver lists",
  fix: "set inference.model to a model the driver lists",
};
const CGROUP = { ready: false, cause: "no delegated cgroup", fix: "loginctl enable-linger u", missing: ["cpu"], open_files: { soft: 1024, hard: 524288 } };

function doctorDoc(extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ verdict: "refused", exit_code: 1, checks_passed: 3, errors: 1, warnings: 1, findings: [MISSING, WARNING], cgroup_host: CGROUP, ...extra });
}

const daemon = fakeDaemon(5100);
const installs: string[][] = [];
const io = {
  cwd: TMP,
  machineFile: MACHINE_FILE,
  presetLibrary: LIBRARY,
  hostName: HOST,
  presetInstall: {
    run: async (argv: string[]) => {
      installs.push(argv);
      return { exit: 0, stdout: "", stderr: "" };
    },
  },
  target: { ...daemon.io, allowedScopes: async () => ["murmur"] },
};

test("failed checks are handed over with mur's fix", async () => {
  stub.setDoctor("*", { exit: 1, stdout: `${doctorDoc()}\n` });
  const r = await runTarget(["provision", "local", "--board", "r-1", "--preset", "agent"], io);
  assert.equal(r.code, 0, r.out + r.err);
  const doc = r.doc;
  assert.equal(doc.state, "needs-person");
  assert.equal(doc.readiness.checked, true);
  assert.equal(doc.readiness.verdict, "refused");

  const failed = doc.readiness.failed;
  assert.equal(failed.length, 2, JSON.stringify(failed));
  const finding = failed.find((c: any) => c.code === "E-RUN-008");
  assert.deepEqual(
    { code: finding.code, block: finding.block, subject: finding.subject, message: finding.message, fix: finding.fix },
    { code: MISSING.code, block: MISSING.block, subject: MISSING.subject, message: MISSING.message, fix: MISSING.fix },
  );
  assert.notEqual(finding.capsule, null);
  assert.deepEqual(failed.find((c: any) => c.code === "cgroup_host"), {
    capsule: null,
    code: "cgroup_host",
    block: "cgroup",
    subject: null,
    message: "no delegated cgroup",
    fix: "loginctl enable-linger u",
  });
  assert.deepEqual(doc.readiness.warnings.map((c: any) => [c.code, c.fix]), [[WARNING.code, WARNING.fix]]);
  assert.deepEqual(doc.readiness.cgroup, { ready: false, cause: "no delegated cgroup", fix: "loginctl enable-linger u", openFiles: { soft: 1024, hard: 524288 } });

  assert.deepEqual(
    doc.handOver.map((h: any) => ({ kind: h.kind, code: h.code, command: h.command, runOn: h.runOn })),
    [
      { kind: "readiness", code: "E-RUN-008", command: "mur install murmur/tool-read@0.3.0", runOn: HOST },
      { kind: "readiness", code: "cgroup_host", command: "loginctl enable-linger u", runOn: HOST },
    ],
  );
  for (const h of doc.handOver) assert.ok(typeof h.why === "string" && h.why !== "");

  // The board stays: built, its daemon started, its record written.
  assert.equal(daemon.starts.length, 1);
  assert.deepEqual(doc.daemon, { running: true, pid: 5100, env: [], group: null });
  const project = path.join(MACHINE_DIR, "boards", "r-1");
  assert.ok(fs.existsSync(path.join(project, ".nexus", "transit", "board", "target.json")));
  assert.equal(installs.length, 1, "the capsule's pins were installed");

  // Without programs on the target, doctor ran without --programs.
  const runs = stub.doctorRuns();
  assert.ok(runs.length > 0);
  for (const run of runs) assert.ok(run.args.includes("--json") && !run.args.includes("--programs"), run.args.join(" "));
});

test("programs: true runs doctor with --programs; a refused program the shell allows is a check, one it does not allow is not", async () => {
  fs.writeFileSync(path.join(MACHINE_DIR, "targets.yaml"), "targets:\n  local:\n    type: local\n    programs: true\n");
  const programs = {
    probed: [
      { program: "git", status: "refused", in_shell_allow: true, reason: "git cannot read /etc/gitconfig in the capsule", grant: "grant /etc/gitconfig read in murmur.yaml" },
      { program: "curl", status: "refused", in_shell_allow: false, reason: "curl is not allowed", grant: "add curl to shell.allow" },
      { program: "ls", status: "runs", in_shell_allow: true, reason: null, grant: null },
    ],
  };
  stub.setDoctor("*", { exit: 0, stdout: `${JSON.stringify({ verdict: "ready", exit_code: 0, checks_passed: 4, errors: 0, warnings: 0, findings: [], programs })}\n` });
  const before = stub.doctorRuns().length;
  const r = await runTarget(["provision", "local", "--board", "r-2", "--preset", "agent"], io);
  assert.equal(r.code, 0, r.out + r.err);
  const runs = stub.doctorRuns().slice(before);
  assert.ok(runs.length > 0);
  for (const run of runs) assert.ok(run.args.includes("--programs"), run.args.join(" "));

  assert.equal(r.doc.state, "needs-person");
  assert.deepEqual(
    r.doc.readiness.failed.map((c: any) => ({ code: c.code, block: c.block, subject: c.subject, message: c.message, fix: c.fix })),
    [{ code: "program", block: "programs", subject: "git", message: "git cannot read /etc/gitconfig in the capsule", fix: "grant /etc/gitconfig read in murmur.yaml" }],
  );
  assert.deepEqual(
    r.doc.handOver.map((h: any) => [h.kind, h.code, h.subject, h.command]),
    [["readiness", "program", "git", "grant /etc/gitconfig read in murmur.yaml"]],
  );
  assert.equal(r.doc.readiness.cgroup, null, "a document with no cgroup_host has no cgroup part");
  fs.rmSync(path.join(MACHINE_DIR, "targets.yaml"));
});

test("a ready capsule gives a ready board with no hand-over", async () => {
  stub.setDoctor("*", { exit: 0, stdout: `${READY}\n` });
  const r = await runTarget(["provision", "local", "--board", "r-3", "--preset", "agent"], io);
  assert.equal(r.code, 0, r.out + r.err);
  assert.equal(r.doc.state, "ready");
  assert.deepEqual(r.doc.readiness.failed, []);
  assert.deepEqual(r.doc.handOver, []);
});

test("parseDoctorJson reads cgroup_host and programs when present", () => {
  const parsed = parseDoctorJson(doctorDoc({ programs: { probed: [{ program: "git", status: "refused", in_shell_allow: true, reason: "r", grant: "g", extra: 1 }, { nonsense: true }] } }));
  assert.ok(parsed.ok);
  assert.deepEqual(parsed.report.cgroupHost, { ready: false, cause: "no delegated cgroup", fix: "loginctl enable-linger u", openFiles: { soft: 1024, hard: 524288 } });
  assert.deepEqual(parsed.report.programs, [{ program: "git", status: "refused", inShellAllow: true, reason: "r", grant: "g" }]);
  assert.equal(parsed.report.findings.length, 2);
  assert.equal(parsed.report.verdict, "refused");

  const ready = parseDoctorJson(JSON.stringify({ verdict: "ready", exit_code: 0, checks_passed: 1, errors: 0, warnings: 0, findings: [], cgroup_host: { ready: true, cause: null, fix: null } }));
  assert.ok(ready.ok);
  assert.deepEqual(ready.report.cgroupHost, { ready: true, cause: null, fix: null, openFiles: null });
});

test("parseDoctorJson leaves cgroup_host and programs out when absent, as on a mur before them", () => {
  for (const text of [READY, REFUSED_MISSING_ARTIFACT]) {
    const parsed = parseDoctorJson(text);
    assert.ok(parsed.ok);
    assert.equal(parsed.report.cgroupHost ?? null, null);
    assert.equal(parsed.report.programs ?? null, null);
    assert.ok(!("cgroupHost" in parsed.report) && !("programs" in parsed.report), "the keys are absent, so earlier deepEquals hold");
  }
  // A malformed cgroup_host is read as absent, never a refusal of the document.
  const odd = parseDoctorJson(JSON.stringify({ verdict: "ready", exit_code: 0, checks_passed: 1, errors: 0, warnings: 0, findings: [], cgroup_host: "yes", programs: [] }));
  assert.ok(odd.ok);
  assert.ok(!("cgroupHost" in odd.report) && !("programs" in odd.report));
});

test("a finding mur gives no fix (\"\") is a check with no command, never an empty one", async () => {
  const noFix = { severity: "error", code: "E-MAN-003", block: "project", subject: null, message: "murmur.yaml: invalid inference config", fix: "" };
  const programs = { probed: [{ program: "git", status: "refused", in_shell_allow: true, reason: "git is refused", grant: null }] };
  fs.writeFileSync(path.join(MACHINE_DIR, "targets.yaml"), "targets:\n  local:\n    type: local\n    programs: true\n");
  stub.setDoctor("*", { exit: 1, stdout: `${JSON.stringify({ verdict: "refused", exit_code: 1, checks_passed: 0, errors: 1, warnings: 0, findings: [noFix], cgroup_host: { ready: false, cause: "no delegated cgroup", fix: "" }, programs })}\n` });
  try {
    const r = await runTarget(["provision", "local", "--board", "r-4", "--preset", "agent"], io);
    assert.equal(r.code, 0, r.out + r.err);
    assert.deepEqual(r.doc.readiness.failed.map((c: any) => [c.code, c.fix]), [["E-MAN-003", null], ["program", null], ["cgroup_host", null]]);
    assert.deepEqual(r.doc.handOver.map((h: any) => [h.kind, h.code, h.command]), [["readiness", "E-MAN-003", null], ["readiness", "program", null], ["readiness", "cgroup_host", null]]);
  } finally {
    fs.rmSync(path.join(MACHINE_DIR, "targets.yaml"));
  }
});

test("a same-request re-run on a capsule board runs doctor again, changes nothing and writes no file", async () => {
  stub.setDoctor("*", { exit: 1, stdout: `${doctorDoc()}\n` });
  const argv = ["provision", "local", "--board", "r-rerun", "--preset", "agent"];
  const first = await runTarget(argv, io);
  assert.equal(first.code, 0, first.out + first.err);
  assert.equal(first.doc.state, "needs-person");
  const project = path.join(MACHINE_DIR, "boards", "r-rerun");
  const before = boardFingerprint(project);
  const runsBefore = stub.doctorRuns().length;

  const again = await runTarget(argv, io);
  assert.equal(again.code, 0, again.out + again.err);
  assert.ok(stub.doctorRuns().length > runsBefore, "doctor ran on the re-run");
  assert.deepEqual(again.doc.changes, []);
  assert.deepEqual(again.doc.handOver.map((h: any) => [h.kind, h.code, h.command]), first.doc.handOver.map((h: any) => [h.kind, h.code, h.command]));
  assert.deepEqual(boardFingerprint(project), before, "no file was written");
});

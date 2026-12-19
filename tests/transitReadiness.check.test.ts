// Readiness checks: `mur doctor --json` read (parseDoctorJson), run (runDoctorJson, every
// way it can give no document), and placed (checkReadiness: once per capsule, from the
// folder it runs from, at most 4 at once); and the preset content digest.
import { test, afterEach, after } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { loadPreset } from "../src/transit/preset/index.js";
import {
  checkReadiness,
  holdOf,
  parseDoctorJson,
  presetContentDigest,
  probeRosterYaml,
  READINESS_CONCURRENCY,
  runDoctorJson,
  type DoctorRun,
} from "../src/transit/readiness/index.js";
import { MISSING_ARTIFACT_FINDING, READY, READY_WITH_WARNING, REFUSED_MISSING_ARTIFACT, REFUSED_TWO_ERRORS } from "./fixtures/murDoctorJson.js";
import { installMurStub, type InstalledMurStub } from "./support/murStub.js";
import { HOST, makeReadinessProject, manifestStage } from "./support/readiness.js";
import { writePanelRoster } from "./support/transitRun.js";

const SCRATCH = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-readiness-check-")));
after(() => fs.rmSync(SCRATCH, { recursive: true, force: true }));

let stubs: InstalledMurStub[] = [];
afterEach(() => {
  for (const s of stubs.splice(0).reverse()) s.restore();
});
function stub(): InstalledMurStub {
  const s = installMurStub();
  stubs.push(s);
  return s;
}

/** A fake mur at `<SCRATCH>/<name>` running `body` (sh). */
function fakeMur(name: string, body: string): string {
  const file = path.join(SCRATCH, name);
  fs.writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return file;
}

// ── parseDoctorJson ─────────────────────────────────────────────────────────

test("parseDoctorJson reads ready, refused and warning documents, findings verbatim, and ignores unknown keys", () => {
  const ready = parseDoctorJson(READY);
  assert.ok(ready.ok);
  assert.deepEqual(ready.report, { verdict: "ready", exitCode: 0, checksPassed: 1, errors: 0, warnings: 0, findings: [] });

  const refused = parseDoctorJson(REFUSED_MISSING_ARTIFACT);
  assert.ok(refused.ok);
  assert.equal(refused.report.verdict, "refused");
  assert.deepEqual(refused.report.findings, [MISSING_ARTIFACT_FINDING]);

  const warned = parseDoctorJson(READY_WITH_WARNING);
  assert.ok(warned.ok && warned.report.findings[0].severity === "warning" && warned.report.findings[0].code === "W-REG-004");

  const extra = parseDoctorJson(JSON.stringify({ ...JSON.parse(REFUSED_MISSING_ARTIFACT), schema_note: "new", findings: [{ ...MISSING_ARTIFACT_FINDING, extra: 1 }] }));
  assert.ok(extra.ok);
  assert.deepEqual(extra.report.findings, [MISSING_ARTIFACT_FINDING]);
});

test("parseDoctorJson refuses a document it cannot read, naming the first fault", () => {
  const base = JSON.parse(REFUSED_MISSING_ARTIFACT) as Record<string, unknown>;
  const finding = { ...MISSING_ARTIFACT_FINDING } as Record<string, unknown>;
  const cases: [unknown, RegExp][] = [
    [{ ...base, findings: undefined }, /^findings is not an array$/],
    [{ ...base, findings: [{ ...finding, code: 8 }] }, /^findings\[0\]\.code is not a string$/],
    [{ ...base, findings: [{ ...finding, severity: "info" }] }, /^findings\[0\]\.severity is "info", not "error" or "warning"$/],
    [{ ...base, findings: [{ ...finding, subject: 3 }] }, /^findings\[0\]\.subject is neither a string nor null$/],
    [{ ...base, verdict: "maybe" }, /^verdict is "maybe", not "ready" or "refused"$/],
    [{ ...base, exit_code: "1" }, /^exit_code is not a number$/],
    [[1, 2], /^the document is not a JSON object$/],
  ];
  for (const [doc, problem] of cases) {
    const parsed = parseDoctorJson(JSON.stringify(doc));
    assert.ok(!parsed.ok, JSON.stringify(doc));
    assert.match(parsed.problem, problem);
  }
  const notJson = parseDoctorJson("Doctor\n  ✓ ok\n");
  assert.ok(!notJson.ok && notJson.problem.startsWith("not JSON"));
});

// ── runDoctorJson ───────────────────────────────────────────────────────────

test("runDoctorJson: a refused document decides even with exit 0, and a ready one with exit 1", async () => {
  const refused0 = await runDoctorJson(SCRATCH, { mur: fakeMur("refused0", `printf '%s' '${REFUSED_MISSING_ARTIFACT}'; exit 0`), timeoutMs: 5000 });
  assert.ok(refused0.kind === "report" && refused0.report.verdict === "refused");
  const ready1 = await runDoctorJson(SCRATCH, { mur: fakeMur("ready1", `printf '%s' '${READY}'; exit 1`), timeoutMs: 5000 });
  assert.ok(ready1.kind === "report" && ready1.report.verdict === "ready");
});

test("runDoctorJson: every way to give no document has its reason", async () => {
  const cases: [string, string, string | RegExp][] = [
    ["exit2", `printf '\\033[31merror[E-IO-001]: cannot read murmur.yaml\\033[0m\\n  hint: x\\n' >&2; exit 2`, "mur doctor --json exited 2: error[E-IO-001]: cannot read murmur.yaml"],
    ["exit3-silent", "exit 3", "mur doctor --json exited 3"],
    ["text", "echo 'Doctor: all good'; exit 0", "mur doctor --json printed no JSON document"],
    ["empty", "exit 0", "mur doctor --json printed no JSON document"],
    ["badverdict", `printf '%s' '{"verdict":"maybe","exit_code":0,"checks_passed":0,"errors":0,"warnings":0,"findings":[]}'`, /^mur doctor --json printed a document nexus cannot read: verdict is "maybe"/],
    ["signal", "kill -TERM $$", "mur doctor --json killed by SIGTERM"],
  ];
  for (const [name, body, reason] of cases) {
    const run = await runDoctorJson(SCRATCH, { mur: fakeMur(name, body), timeoutMs: 5000 });
    assert.equal(run.kind, "no-report", name);
    if (run.kind !== "no-report") continue;
    if (typeof reason === "string") assert.equal(run.reason, reason, name);
    else assert.match(run.reason, reason, name);
  }

  const slow = await runDoctorJson(SCRATCH, { mur: fakeMur("slow", "sleep 5"), timeoutMs: 1000 });
  assert.deepEqual(slow, { kind: "no-report", reason: "mur doctor --json did not finish in 1 s" });

  const missing = path.join(SCRATCH, "no-such-mur");
  assert.deepEqual(await runDoctorJson(SCRATCH, { mur: missing, timeoutMs: 1000 }), { kind: "no-report", reason: `${missing} could not be run (ENOENT)` });
  const notExec = path.join(SCRATCH, "not-executable");
  fs.writeFileSync(notExec, "#!/bin/sh\n", { mode: 0o644 });
  assert.deepEqual(await runDoctorJson(SCRATCH, { mur: notExec, timeoutMs: 1000 }), { kind: "no-report", reason: `${notExec} could not be run (EACCES)` });
});

test("runDoctorJson runs `doctor --json` in the folder, with this process's environment", async () => {
  const mur = fakeMur("env", `echo "$1 $2 $(pwd) $NEXUS_READINESS_PROBE" >&2; exit 4`);
  process.env.NEXUS_READINESS_PROBE = "seen";
  try {
    const run = await runDoctorJson(SCRATCH, { mur, timeoutMs: 5000 });
    assert.deepEqual(run, { kind: "no-report", reason: `mur doctor --json exited 4: doctor --json ${SCRATCH} seen` });
  } finally {
    delete process.env.NEXUS_READINESS_PROBE;
  }
});

// ── checkReadiness ──────────────────────────────────────────────────────────

const STATIC_MUR = { murCheck: async () => ({ ok: true as const, mur: "/stub/mur", murVersion: "stub", lines: [] }) };

test("S7: a doctor that gives no document holds its capsule's addresses as unchecked with its reason", async () => {
  const p = makeReadinessProject(["build"], [manifestStage("Build", "build"), { name: "Done", executor: null, advance_on: "manual" }]);
  const preset = (await loadPreset(p.presetFile)).preset;
  for (const reason of [
    "mur doctor --json exited 2: error[E-IO-001]: cannot read murmur.yaml",
    "mur doctor --json printed no JSON document",
    'mur doctor --json printed a document nexus cannot read: verdict is "maybe", not "ready" or "refused"',
    "mur doctor --json did not finish in 60 s",
  ]) {
    const report = await checkReadiness(preset, {
      projectDir: p.dir,
      rerun: "nexus transit tick",
      host: HOST,
      deps: { ...STATIC_MUR, doctor: async () => ({ kind: "no-report", reason }) },
    });
    assert.ok(report.kind === "checked");
    const [build] = report.addresses;
    assert.equal(build.verdict, "unchecked");
    assert.equal(build.reason, reason);
    assert.deepEqual(holdOf(build, HOST), { address: "Build", capsule: "manifest build/murmur.yaml", verdict: "unchecked", host: HOST, reason });
  }
});

test("checkReadiness splits doctor's findings into errors and warnings in mur's order", async () => {
  const p = makeReadinessProject(["build"], [manifestStage("Build", "build"), { name: "Done", executor: null, advance_on: "manual" }]);
  const preset = (await loadPreset(p.presetFile)).preset;
  const parsed = parseDoctorJson(REFUSED_TWO_ERRORS);
  assert.ok(parsed.ok);
  const report = await checkReadiness(preset, {
    projectDir: p.dir,
    rerun: "nexus transit tick",
    host: HOST,
    deps: { ...STATIC_MUR, doctor: async () => ({ kind: "report", report: parsed.report }) },
  });
  assert.ok(report.kind === "checked");
  const [build] = report.addresses;
  assert.equal(build.verdict, "refused");
  assert.deepEqual(build.errors.map((f) => f.code), ["E-RUN-008", "E-WIT-LEVEL-001"]);
  assert.deepEqual(build.warnings.map((f) => f.code), ["W-REG-004"]);
  assert.equal(holdOf(build, HOST)?.reason, "E-RUN-008 murmur/tool-git@0.3.0 — missing");
});

test("checkReadiness: a mur refused at the commands is mur-refused, and a preset with no capsule runs no mur", async () => {
  const p = makeReadinessProject(["build"], [manifestStage("Build", "build"), { name: "Done", executor: null, advance_on: "manual" }]);
  const preset = (await loadPreset(p.presetFile)).preset;
  const refused = await checkReadiness(preset, {
    projectDir: p.dir,
    rerun: "nexus transit tick",
    host: HOST,
    deps: { murCheck: async () => ({ ok: false, kind: "commands", lines: ["no mur"] }), doctor: () => assert.fail("doctor ran") },
  });
  assert.deepEqual(refused, { kind: "mur-refused", lines: ["no mur"] });

  const scripts = makeReadinessProject([], [
    { name: "Build", executor: { type: "script", apply: "true", reverse: "true" }, advance_on: "executor_success" },
    { name: "Done", executor: null, advance_on: "manual" },
  ]);
  const none = await checkReadiness((await loadPreset(scripts.presetFile)).preset, {
    projectDir: scripts.dir,
    rerun: "nexus transit tick",
    host: HOST,
    deps: { doctor: () => assert.fail("doctor ran") },
  });
  assert.deepEqual(none, { kind: "checked", host: HOST, mur: null, murVersion: null, capsules: [], addresses: [] });
});

/** S8's preset: a shared murmur.yaml, a build.yaml, a mur roster, an installed capsule, a fan-out on two manifests, a script. */
function placementProject() {
  const p = makeReadinessProject(["shared", "fe", "be"], [
    manifestStage("Alpha", "shared"),
    manifestStage("Beta", "shared"),
    {
      name: "Gamma",
      executor: { type: "roster", roster: { manifest: "../../plain/build.yaml" }, template: "../../templates/brief.md", stage_intent: "g" },
      advance_on: "executor_success",
    },
    {
      name: "Team",
      executor: { type: "roster", roster: { path: "../../rosters/panel" }, template: "../../templates/brief.md", stage_intent: "t" },
      advance_on: "executor_success",
      workspace_provider: { type: "none" },
    },
    {
      name: "Inst",
      executor: { type: "roster", roster: { capsule: "local/judge", version: "1.0.0" }, template: "../../templates/brief.md", stage_intent: "i" },
      advance_on: "executor_success",
    },
    {
      name: "Fan",
      mode: "fan_out",
      tracks: [
        { name: "fe", executor: manifestStage("x", "fe").executor },
        { name: "be", executor: manifestStage("x", "be").executor },
      ],
      advance_on: "executor_success",
    },
    { name: "Merge", join: "all", executor: null, advance_on: "manual" },
    { name: "Ship", executor: { type: "script", apply: "true", reverse: "true" }, advance_on: "executor_success" },
    { name: "Done", executor: null, advance_on: "manual" },
  ]);
  fs.mkdirSync(path.join(p.dir, "plain"));
  const buildYaml = path.join(p.dir, "plain", "build.yaml");
  fs.writeFileSync(buildYaml, "name: local/plain\nversion: 0.1.0\ninference:\n  model: stub\n");
  const roster = fs.realpathSync(writePanelRoster(p.dir));
  return { ...p, buildYaml, roster };
}

test("S8: doctor runs once per capsule in the folder it runs from, with --json, and temporary folders are removed", async () => {
  const p = placementProject();
  const preset = (await loadPreset(p.presetFile)).preset;
  const s = stub();
  s.setDoctor(p.folders.fe, { exit: 1, stdout: REFUSED_MISSING_ARTIFACT });
  s.setDoctor(p.folders.be, { exit: 0, stdout: READY_WITH_WARNING });
  const report = await checkReadiness(preset, { projectDir: p.dir, rerun: "nexus transit doctor", host: HOST });
  assert.ok(report.kind === "checked", JSON.stringify(report));
  assert.equal(report.mur, s.bin);
  assert.equal(report.murVersion, "nexus-stub");

  const runs = s.doctorRuns();
  assert.equal(runs.length, 6, JSON.stringify(runs, null, 2));
  assert.ok(runs.every((r) => r.args.join(" ") === "doctor --json"));
  const byCwd = new Map(runs.map((r) => [r.cwd, r]));
  assert.ok(byCwd.has(p.folders.shared), "the shared murmur.yaml is doctored in its own folder");
  assert.ok(byCwd.has(p.roster), "the roster is doctored in its folder");
  assert.ok(byCwd.has(p.folders.fe) && byCwd.has(p.folders.be));
  const copied = runs.filter((r) => r.murmurYaml === fs.readFileSync(p.buildYaml, "utf8") && r.rosterYaml === null);
  assert.equal(copied.length, 1);
  assert.notEqual(copied[0].cwd, path.dirname(p.buildYaml));
  assert.match(path.basename(copied[0].cwd), /^nexus-readiness-/);
  const probe = runs.filter((r) => r.rosterYaml === probeRosterYaml("local/judge", "1.0.0"));
  assert.equal(probe.length, 1);
  for (const temp of [copied[0].cwd, probe[0].cwd]) assert.equal(fs.existsSync(temp), false, `${temp} is removed`);

  assert.deepEqual(
    report.addresses.map((a) => [a.address, a.verdict, a.capsule.label]),
    [
      ["Alpha", "ready", "manifest shared/murmur.yaml"],
      ["Beta", "ready", "manifest shared/murmur.yaml"],
      ["Gamma", "ready", "manifest plain/build.yaml"],
      ["Team", "ready", "roster rosters/panel"],
      ["Inst", "ready", "capsule local/judge@1.0.0"],
      ["Fan.fe", "refused", "manifest fe/murmur.yaml"],
      ["Fan.be", "ready", "manifest be/murmur.yaml"],
    ],
  );
  assert.ok(!report.addresses.some((a) => a.stage === "Ship"), "the script stage binds nothing");
  assert.equal(report.addresses.find((a) => a.address === "Fan.be")!.warnings[0].code, "W-REG-004");
  assert.equal(report.capsules.length, 6);
});

test("S8: at most READINESS_CONCURRENCY doctors run at once", async () => {
  const p = placementProject();
  const preset = (await loadPreset(p.presetFile)).preset;
  let running = 0;
  let most = 0;
  const doctor = async (): Promise<DoctorRun> => {
    running++;
    most = Math.max(most, running);
    await new Promise((r) => setTimeout(r, 30));
    running--;
    return { kind: "report", report: { verdict: "ready", exitCode: 0, checksPassed: 1, errors: 0, warnings: 0, findings: [] } };
  };
  const report = await checkReadiness(preset, { projectDir: p.dir, rerun: "nexus transit tick", host: HOST, deps: { ...STATIC_MUR, doctor } });
  assert.ok(report.kind === "checked");
  assert.equal(READINESS_CONCURRENCY, 4);
  assert.equal(most, 4);
  assert.equal(report.addresses.length, 7);
});

// ── presetContentDigest ─────────────────────────────────────────────────────

test("S11: the preset content digest covers the preset, templates, manifests and rosters, sorted, sha256sum-style", async () => {
  const p = placementProject();
  const preset = (await loadPreset(p.presetFile)).preset;
  const content = presetContentDigest(preset, p.dir);
  assert.deepEqual(
    content.files.map((f) => f.path),
    [".nexus/transit/preset.yaml", "be/murmur.yaml", "fe/murmur.yaml", "plain/build.yaml", "rosters/panel/roster.yaml", "shared/murmur.yaml", "templates/brief.md"],
  );
  const hex = (file: string) => createHash("sha256").update(fs.readFileSync(path.join(p.dir, file))).digest("hex");
  for (const f of content.files) assert.equal(f.sha256, hex(f.path), f.path);
  const lines = content.files.map((f) => `${f.sha256}  ${f.path}\n`).join("");
  assert.equal(content.digest, `sha256:${createHash("sha256").update(lines).digest("hex")}`);

  // A touch changes nothing.
  const later = new Date(Date.now() + 60_000);
  fs.utimesSync(path.join(p.dir, "shared", "murmur.yaml"), later, later);
  assert.equal(presetContentDigest(preset, p.dir).digest, content.digest);

  // The template is taken as loaded: editing it changes the digest once the preset is loaded again.
  fs.appendFileSync(path.join(p.dir, "templates", "brief.md"), "\nMore.\n");
  const reloaded = (await loadPreset(p.presetFile)).preset;
  assert.notEqual(presetContentDigest(reloaded, p.dir).digest, content.digest);

  // An unreadable manifest is listed with a null sha256.
  fs.rmSync(path.join(p.dir, "fe", "murmur.yaml"));
  const gone = presetContentDigest(reloaded, p.dir);
  assert.equal(gone.files.find((f) => f.path === "fe/murmur.yaml")!.sha256, null);
  assert.ok(gone.digest.startsWith("sha256:"));
});

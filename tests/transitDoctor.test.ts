// S3: `nexus transit doctor` against the stub mur, as host-a: a block per capsule stage,
// mur's own words, the exit status, one JSON document, and never a board.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";

import { runTransitCli } from "../src/transit/cli.js";
import { MISSING_ARTIFACT_FINDING, READY, READY_WITH_WARNING, REFUSED_MISSING_ARTIFACT, REGISTRY_WARNING_FINDING } from "./fixtures/murDoctorJson.js";
import { DOCUMENTED_COMMANDS, installMurStub, type InstalledMurStub } from "./support/murStub.js";
import { buildReviewProject, HOST, makeReadinessProject, type ReadinessProject } from "./support/readiness.js";

let stub: InstalledMurStub | null = null;
test.afterEach(() => {
  stub?.restore();
  stub = null;
});

async function doctor(...args: string[]): Promise<{ code: number; out: string; err: string }> {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let out = "";
  let err = "";
  stdout.on("data", (c) => (out += c));
  stderr.on("data", (c) => (err += c));
  const code = await runTransitCli(["doctor", ...args], { cwd: os.tmpdir(), stdout, stderr, interactive: false, hostName: HOST });
  return { code, out, err };
}

function noBoard(p: ReadinessProject): void {
  assert.equal(fs.existsSync(path.join(p.dir, ".nexus", "transit", "board")), false, "no board was created");
}

function project(review: string, build = READY): ReadinessProject {
  const p = buildReviewProject();
  stub = installMurStub();
  stub.setDoctor(p.folders.build, { exit: 0, stdout: build });
  stub.setDoctor(p.folders.review, { exit: review === READY ? 0 : 1, stdout: review });
  return p;
}

test("S3: doctor lists both stages, mur's error and Fix: under the refused one, and exits 1", async () => {
  const p = project(REFUSED_MISSING_ARTIFACT);
  const run = await doctor("--project", p.dir);
  assert.equal(run.code, 1, run.err);
  assert.equal(run.err, "");
  assert.deepEqual(run.out.split("\n"), [
    `host ${HOST}  mur ${stub!.bin}  (mur_version "nexus-stub")`,
    "Build  ready  manifest build/murmur.yaml",
    "Review  refused  manifest review/murmur.yaml",
    "    error E-RUN-008  murmur/tool-git@0.3.0 — missing",
    "      Fix: mur install murmur/tool-git@0.3.0",
    `1 ready, 1 refused, 0 unchecked of 2 capsule stages and tracks on ${HOST}`,
    "",
  ]);
  noBoard(p);
});

test("S3: --json prints exactly one document with mur's findings verbatim, and exits 1", async () => {
  const p = project(REFUSED_MISSING_ARTIFACT);
  const run = await doctor("--project", p.dir, "--json");
  assert.equal(run.code, 1, run.err);
  assert.equal(run.out.trimEnd().split("\n").length, 1);
  const doc = JSON.parse(run.out);
  assert.equal(doc.host, HOST);
  assert.equal(doc.preset, p.presetFile);
  assert.deepEqual(doc.mur, { path: stub!.bin, murVersion: "nexus-stub" });
  assert.equal(doc.murRefusal, null);
  assert.equal(doc.verdict, "refused");
  assert.equal(doc.stages.length, 2);
  assert.deepEqual(doc.stages[0], {
    address: "Build",
    stage: "Build",
    track: null,
    capsule: { kind: "manifest", label: "manifest build/murmur.yaml", path: path.join(p.folders.build, "murmur.yaml"), dir: p.folders.build },
    verdict: "ready",
    errors: [],
    warnings: [],
    reason: null,
  });
  assert.equal(doc.stages[1].verdict, "refused");
  assert.deepEqual(doc.stages[1].errors, [MISSING_ARTIFACT_FINDING]);
  noBoard(p);
});

test("S3: with both ready, text and JSON say ready and exit 0; a warning prints under its block and changes no exit", async () => {
  const p = project(READY, READY_WITH_WARNING);
  const run = await doctor("--project", p.dir);
  assert.equal(run.code, 0, run.err);
  assert.deepEqual(run.out.split("\n").slice(1), [
    "Build  ready  manifest build/murmur.yaml",
    `    warning ${REGISTRY_WARNING_FINDING.code}  ${REGISTRY_WARNING_FINDING.message}`,
    `      Fix: ${REGISTRY_WARNING_FINDING.fix}`,
    "Review  ready  manifest review/murmur.yaml",
    `2 ready, 0 refused, 0 unchecked of 2 capsule stages and tracks on ${HOST}`,
    "",
  ]);
  const json = await doctor("--project", p.dir, "--json");
  assert.equal(json.code, 0, json.err);
  const doc = JSON.parse(json.out);
  assert.equal(doc.verdict, "ready");
  assert.deepEqual(doc.stages[0].warnings, [REGISTRY_WARNING_FINDING]);
  noBoard(p);
});

test("an unchecked capsule prints its reason and exits 1", async () => {
  const p = project("Doctor says hello\n");
  const run = await doctor("--project", p.dir);
  assert.equal(run.code, 1);
  assert.ok(run.out.includes("Review  unchecked  manifest review/murmur.yaml: mur doctor --json printed no JSON document\n"), run.out);
  assert.ok(run.out.includes(`1 ready, 0 refused, 1 unchecked of 2 capsule stages and tracks on ${HOST}`), run.out);
});

test("a mur without doctor --json is refused on stderr, exit 1; under --json the refusal is in the document", async () => {
  const p = buildReviewProject();
  const served: Record<string, number> = { ...DOCUMENTED_COMMANDS };
  delete served["doctor --json"];
  stub = installMurStub({ servedCommands: served });
  const run = await doctor("--project", p.dir);
  assert.equal(run.code, 1);
  assert.equal(run.out, "");
  const lines = run.err.split("\n");
  assert.equal(lines[0], "nexus transit doctor: the mur it would run cannot check this preset's capsules");
  assert.match(lines[1], /does not serve `mur doctor --json`/);
  assert.deepEqual(stub.doctorRuns(), []);

  const json = await doctor("--project", p.dir, "--json");
  assert.equal(json.code, 1);
  const doc = JSON.parse(json.out);
  assert.equal(doc.verdict, "refused");
  assert.equal(doc.mur, null);
  assert.equal(doc.murRefusal[0], "nexus transit doctor: the mur it would run cannot check this preset's capsules");
  assert.deepEqual(doc.stages, []);
  noBoard(p);
});

test("a preset with no capsule stage has nothing to check, runs no mur, and exits 0", async (t) => {
  const saved = process.env.PATH ?? "";
  process.env.PATH = path.join(os.tmpdir(), "nexus-no-mur-here");
  t.after(() => {
    process.env.PATH = saved;
  });
  const p = makeReadinessProject([], [
    { name: "Build", executor: { type: "script", apply: "true", reverse: "true" }, advance_on: "executor_success" },
    { name: "Done", executor: null, advance_on: "manual" },
  ]);
  const run = await doctor("--project", p.dir);
  assert.equal(run.code, 0, run.err);
  assert.equal(run.out, "no stage or track runs a capsule; nothing to check\n");
  noBoard(p);
});

test("a usage error exits 2; a preset that does not load exits 1 with nothing on stdout", async () => {
  const usage = await doctor("--bogus");
  assert.equal(usage.code, 2);
  const p = buildReviewProject();
  fs.appendFileSync(p.presetFile, "stages: [\n");
  const broken = await doctor("--project", p.dir, "--json");
  assert.equal(broken.code, 1);
  assert.equal(broken.out, "");
  assert.match(broken.err, /nexus transit doctor: the preset .* did not load/);
  noBoard(p);
});

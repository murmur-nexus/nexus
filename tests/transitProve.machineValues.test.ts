// 3ff5c639: `nexus transit prove .nexus/transit` copies an installed board without its two
// install records (they are the board's own paths), so the copy's preset would load with a
// machine placeholder left as written. prepareProveRun fills it in from this machine's record
// before the copy is loaded, and refuses, as every other read does, when this machine has none.
import { test, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { PassThrough } from "node:stream";

import { buildInfo } from "../src/buildInfo.js";
import { runTransitCli } from "../src/transit/cli.js";
import { MACHINE_INSTALL_RECORD } from "../src/transit/presetPackage/index.js";
import { prepareProveRun } from "../src/transit/prove/source.js";
import { installMurStub } from "./support/murStub.js";
import { FOUR_STAGES, freshDir, makeProvePackage, removeMade, restoreTmp, useEmptyTmp } from "./support/prove.js";

const ORIGINAL_HOME = process.env.HOME;
const HOME = freshDir("nexus-prove-machine-home-");
process.env.HOME = HOME;
const stub = installMurStub({ murVersion: "99.0.0" });
after(() => {
  stub.restore();
  process.env.HOME = ORIGINAL_HOME;
  removeMade();
});
afterEach(restoreTmp);

const NEXUS_VERSION = buildInfo().version;

const CANARY = `title = "Say hello"
stage = "Draft"

[canary]
kind = "steered"

[canary.expect]
stage = "Done"
status = "idle"

[[canary.steer]]
at = "Draft"
outcome = "success"

[[canary.steer]]
at = "Review"
outcome = "success"
`;

const PRESET_TEXT = `version: 2
name: "Prove machine values"
mode: transit
deliverable_kinds: [{ name: doc }]
card_fields: [{ name: topic, type: text }]
stages:
  - name: Inbox
    executor: null
    advance_on: manual
  - name: Draft
    workspace_provider: { type: tmpdir, config: { root: "{{ param.cache_dir }}/work" } }
    executor: { type: roster, roster: { path: rosters/agent }, template: templates/brief.md, stage_intent: "Draft it." }
    advance_on: executor_success
    produces: [doc]
  - name: Review
    executor: { type: roster, roster: { path: rosters/agent }, template: templates/brief.md, stage_intent: "Review it." }
    advance_on: executor_success
    on_outcome: { rejected: { return_to: Draft } }
  - name: Done
    executor: null
    advance_on: manual
`;

async function installBoard(): Promise<string> {
  const pkg = makeProvePackage({
    stages: FOUR_STAGES,
    cards: { hello: CANARY },
    presetText: PRESET_TEXT,
    package: { name: "provemachine", parameters: [{ name: "cache_dir", type: "path", question: "Where is the cache?", default: "~/.cache/pm", create: true }] },
  });
  // Its stages bind a roster, which preset install takes only from a package that requires a newer mur.
  fs.appendFileSync(path.join(pkg.dir, "package.yaml"), 'requires: { mur: ">=0.18.0" }\n');
  const project = freshDir("nexus-prove-machine-project-");
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let out = "";
  stdout.on("data", (c) => (out += c));
  stderr.on("data", (c) => (out += c));
  const code = await runTransitCli(["preset", "install", pkg.dir, "--project", project, "--yes", "--no-install"], {
    cwd: project,
    stdout,
    stderr,
    interactive: false,
    hostName: "test-host",
    presetInstall: { env: {}, home: HOME, run: async () => ({ exit: 0, stdout: "", stderr: "" }) },
  });
  assert.equal(code === 0 || code === 1, true, out);
  const transit = path.join(project, ".nexus", "transit");
  assert.match(fs.readFileSync(path.join(transit, "preset.yaml"), "utf8"), /\{\{ param\.cache_dir \}\}/, "the installed preset keeps the machine placeholder");
  return transit;
}

test("prove on an installed board fills its machine placeholders in the copy: the workspace root is this machine's absolute folder", async () => {
  const transit = await installBoard();
  useEmptyTmp();
  const prepared = await prepareProveRun({
    source: { kind: "plain", dir: transit, presetFile: path.join(transit, "preset.yaml") },
    files: null,
    cwd: transit,
    nexusVersion: NEXUS_VERSION,
    warn: () => {},
  });
  assert.ok(prepared.ok, prepared.ok ? "" : prepared.lines.join("\n"));
  const run = prepared.run;
  try {
    assert.equal(fs.existsSync(path.join(run.copyDir, MACHINE_INSTALL_RECORD)), false, "the copy holds no install record");
    const root = run.preset.stages.find((s) => s.name === "Draft")!.workspaceProvider?.config.root;
    assert.equal(root, path.join(HOME, ".cache", "pm", "work"));
    assert.ok(path.isAbsolute(String(root)));
    assert.doesNotMatch(fs.readFileSync(run.runPresetFile, "utf8"), /\{\{/);
  } finally {
    fs.rmSync(run.root, { recursive: true, force: true });
  }
});

test("prove on an installed board this machine has no record for refuses with the install to run", async () => {
  const transit = await installBoard();
  fs.rmSync(path.join(transit, MACHINE_INSTALL_RECORD));
  useEmptyTmp();
  const prepared = await prepareProveRun({
    source: { kind: "plain", dir: transit, presetFile: path.join(transit, "preset.yaml") },
    files: null,
    cwd: transit,
    nexusVersion: NEXUS_VERSION,
    warn: () => {},
  });
  assert.equal(prepared.ok, false);
  const lines = prepared.ok ? [] : prepared.lines;
  assert.match(lines[0], /\(machine\).*this machine has no value for cache_dir; run nexus transit preset install provemachine --project /);
  assert.match(lines[lines.length - 1], /did not load$/);
});

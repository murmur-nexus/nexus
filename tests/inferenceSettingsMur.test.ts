// A manifest Nexus writes with `inference.thinking` is refused at launch, before `mur run` runs,
// by a mur that serves `mur run --explain-scope --json` at a schema older than the SDK reads; the
// refusal is worded by murCannotListLines like every other mur that lacks a command. The Claude
// Code manifest sets neither field, so the same mur still gets as far as `mur run`.
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { MurCommandNotServedError } from "murmur-sdk-ts";

import { DEFAULT_ARTIFACTS } from "../src/artifactNames.js";
import { launch } from "../src/client.js";
import { buildCompactionMd, buildInstructionsMd, buildManifestYaml, requiredArtifacts } from "../src/manifestTemplate.js";
import type { ModelChoice } from "../src/modelTable.js";
import { murCannotListLines } from "../src/murCannotList.js";
import { DOCUMENTED_COMMANDS, installMurStub, type InstalledMurStub } from "./support/murStub.js";
import { DECLARING_DRIVERS } from "./fixtures/driverInferenceSettings.js";

let stub: InstalledMurStub | undefined;
const scratch: string[] = [];

afterEach(() => {
  stub?.restore();
  stub = undefined;
  for (const dir of scratch.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/** A work folder holding the wizard's manifest for `model` and the files it references. */
function workFolder(model: ModelChoice): { workdir: string; manifestPath: string } {
  const workdir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-inference-settings-")));
  scratch.push(workdir);
  // Fake pins, the driver's from the snapshot; nothing here installs or resolves them.
  const artifactVersions = Object.fromEntries(requiredArtifacts(model).map((n) => [n, DECLARING_DRIVERS[n]?.version ?? (n === DEFAULT_ARTIFACTS.hookDiffSummary ? "0.13.0" : "0.1.0")]));
  const values = { name: "settings-cap", model, artifactVersions };
  const manifestPath = path.join(workdir, "murmur.yaml");
  fs.writeFileSync(manifestPath, buildManifestYaml(values));
  fs.writeFileSync(path.join(workdir, "instructions.md"), buildInstructionsMd(values));
  fs.writeFileSync(path.join(workdir, "compaction.md"), buildCompactionMd(values));
  return { workdir, manifestPath };
}

// A mur that serves explain-scope at the schema before the one that reports effort and thinking.
const OLDER = { ...DOCUMENTED_COMMANDS, "run --explain-scope --json": 2 };

test("the Anthropic manifest is refused by an older mur before `mur run`, in nexus's words", async () => {
  stub = installMurStub({ servedCommands: OLDER, murVersion: "older-stub" });
  const { workdir, manifestPath } = workFolder("anthropic");
  assert.match(fs.readFileSync(manifestPath, "utf8"), /^  thinking: enabled$/m);

  const err = await launch(manifestPath, { workdir }).then(
    () => assert.fail("the launch went ahead"),
    (e: unknown) => e,
  );
  assert.ok(err instanceof MurCommandNotServedError, String(err));
  assert.equal(err.command, "mur run --explain-scope --json");
  assert.equal(err.reason, "other-schema");
  assert.equal(err.served, 2);
  assert.equal(typeof err.needed, "number");

  assert.deepEqual(murCannotListLines(err, "nexus"), [
    `The mur on $PATH, ${stub.bin} (mur_version older-stub), serves \`mur run --explain-scope --json\` at schema 2, and nexus reads schema ${err.needed}.`,
    `Nexus needs a mur that serves \`mur run --explain-scope --json\` at schema ${err.needed}.`,
    "To use one, put its directory first on $PATH:",
    "  PATH=<directory holding that mur>:$PATH nexus",
  ]);
  assert.deepEqual(stub.calls(), [["version", "--json"]], "nothing but `mur version --json` ran");
});

test("the Claude Code manifest gets past the command check on the same mur: `mur run` is asked", async () => {
  stub = installMurStub({ servedCommands: OLDER, murVersion: "older-stub" });
  const { workdir, manifestPath } = workFolder("claude-subscription");
  // The run itself is refused, so no capsule is left behind; only reaching it matters here.
  stub.setRun(manifestPath, { refuse: "error[E-RUN-001]: the stub runs no capsule\n" });
  assert.doesNotMatch(fs.readFileSync(manifestPath, "utf8"), /thinking|effort/);

  const outcome = await launch(manifestPath, { workdir }).then(
    async (capsule) => {
      await capsule.kill();
      return undefined;
    },
    (e: unknown) => e,
  );
  assert.ok(!(outcome instanceof MurCommandNotServedError), String(outcome));
  assert.ok(stub.calls().some((argv) => argv[0] === "run" && !argv.includes("--explain-scope")), JSON.stringify(stub.calls()));
});

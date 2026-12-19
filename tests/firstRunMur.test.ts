// A first run asks the mur on $PATH, through the SDK, whether it serves `mur run --json`,
// and runs nothing else, before it asks the user anything.
import { test, describe, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { FIRST_RUN_COMMANDS, firstRunMurRefusal, inferenceSettingsCommands } from "../src/firstRunMur.js";
import { MODEL_TABLE } from "../src/modelTable.js";
import { DOCUMENTED_COMMANDS, installMurStub, NO_COMMANDS_MAP, servedWithout, type InstalledMurStub } from "./support/murStub.js";

let stub: InstalledMurStub | undefined;

afterEach(() => {
  stub?.restore();
  stub = undefined;
});

const onPath = ["To use one, put its directory first on $PATH:", "  PATH=<directory holding that mur>:$PATH nexus"];

describe("firstRunMurRefusal", () => {
  test("a first run needs exactly `mur run --json`", () => {
    assert.deepEqual(FIRST_RUN_COMMANDS, ["mur run --json"]);
  });

  test("(a) a mur with no commands map is refused in nexus's words, after only `mur version --json`", () => {
    stub = installMurStub({ ...NO_COMMANDS_MAP, murVersion: "nexus-stub" });

    assert.deepEqual(firstRunMurRefusal(), [
      `The mur on $PATH, ${stub.bin} (mur_version nexus-stub), has no \`commands\` map in its \`mur version --json\`, so it does not say whether it serves \`mur run --json\`.`,
      "Nexus needs a mur that serves `mur run --json` at schema 1.",
      ...onPath,
    ]);
    assert.deepEqual(stub.calls(), [["version", "--json"]]);
  });

  test("(a) a mur whose map leaves out `run --json` is refused for that command", () => {
    stub = installMurStub({ servedCommands: servedWithout("mur run --json") });

    assert.deepEqual(firstRunMurRefusal(), [
      `The mur on $PATH, ${stub.bin} (mur_version nexus-stub), does not serve \`mur run --json\`: its \`mur version --json\` does not list it.`,
      "Nexus needs a mur that serves `mur run --json` at schema 1.",
      ...onPath,
    ]);
    assert.deepEqual(stub.calls(), [["version", "--json"]]);
  });

  test("(b) no mur on $PATH is refused, starting with that", () => {
    const empty = mkdtempSync(path.join(tmpdir(), "nexus-no-mur-"));
    const prevPath = process.env.PATH;
    process.env.PATH = empty;
    try {
      assert.deepEqual(firstRunMurRefusal(), [
        "There is no mur on $PATH.",
        "Nexus needs a mur whose `mur version --json` lists the commands nexus runs.",
        ...onPath,
      ]);
    } finally {
      process.env.PATH = prevPath;
      rmSync(empty, { recursive: true, force: true });
    }
  });

  test("(c) a mur that serves `run --json` can set up a first run, and was asked only `mur version --json`", () => {
    stub = installMurStub();

    assert.equal(firstRunMurRefusal(), undefined);
    assert.deepEqual(stub.calls(), [["version", "--json"]]);
  });
});

describe("firstRunMurRefusal(entry): the commands the chosen model's manifest needs", () => {
  // A mur that serves explain-scope at the schema before the one that reports effort and thinking.
  const OLDER = { ...DOCUMENTED_COMMANDS, "run --explain-scope --json": 2 };

  test("the three check sets: no entry and Claude Code need only `mur run --json`; Anthropic and OpenAI add explain-scope", () => {
    assert.deepEqual(inferenceSettingsCommands(MODEL_TABLE["claude-subscription"]), []);
    assert.deepEqual(inferenceSettingsCommands(MODEL_TABLE.anthropic), ["mur run --explain-scope --json"]);
    assert.deepEqual(inferenceSettingsCommands(MODEL_TABLE.openai), ["mur run --explain-scope --json"]);
    const { thinking: _dropped, ...noThinking } = MODEL_TABLE.anthropic;
    assert.deepEqual(inferenceSettingsCommands(noThinking), [], "an http entry that sets nothing adds nothing");
  });

  test("an older mur still sets up a first run with no entry, and with Claude Code", () => {
    stub = installMurStub({ servedCommands: OLDER });
    assert.equal(firstRunMurRefusal(), undefined);
    assert.equal(firstRunMurRefusal(MODEL_TABLE["claude-subscription"]), undefined);
    assert.ok(stub.calls().length > 0 && stub.calls().every((argv) => argv.join(" ") === "version --json"), "only `mur version --json` ran");
  });

  for (const choice of ["anthropic", "openai"] as const) {
    test(`an older mur is refused for ${choice}, in nexus's words for a command at another schema`, () => {
      stub = installMurStub({ servedCommands: OLDER, murVersion: "older-stub" });
      const lines = firstRunMurRefusal(MODEL_TABLE[choice]);
      assert.ok(lines !== undefined);
      assert.match(lines[0], /^The mur on \$PATH, .* \(mur_version older-stub\), serves `mur run --explain-scope --json` at schema 2, and nexus reads schema \d+\.$/);
      assert.ok(lines[0].includes(stub.bin));
      assert.match(lines[1], /^Nexus needs a mur that serves `mur run --explain-scope --json` at schema \d+\.$/);
      assert.deepEqual(lines.slice(2), onPath);
      assert.deepEqual(stub.calls(), [["version", "--json"]], "nothing but `mur version --json` ran");
    });
  }

  test("the newest mur sets up every choice", () => {
    stub = installMurStub();
    for (const entry of Object.values(MODEL_TABLE)) assert.equal(firstRunMurRefusal(entry), undefined, entry.label);
  });
});

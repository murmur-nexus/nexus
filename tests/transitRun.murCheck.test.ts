// What Transit needs from mur for its model stages, every one of them a team (ADR 0022),
// and checkPresetMur over injected command checks and version reports: the order of its
// two checks (the SDK's commands, then `doctor --json` at schema 1) and each refusal's lines.
import { test } from "node:test";
import assert from "node:assert/strict";
import { MurBinaryNotFoundError, MurCommandNotServedError, type MurCommand } from "murmur-sdk-ts";

import { checkPresetMur, DOCTOR_REFUSAL_HEADLINE, MUR_REFUSAL_HEADLINE, transitMurCommands } from "../src/transit/run/index.js";
import { loadTestPreset, makeRunProject, type StageSpec } from "./support/transitRun.js";

const TEAM_COMMANDS: MurCommand[] = ["mur run --roster --json", "mur ps --json", "mur token", "mur run --explain-scope --json"];

async function presetOf(stages: StageSpec[]) {
  const p = makeRunProject({ stages });
  return { p, preset: await loadTestPreset(p.presetFile) };
}

test("transitMurCommands: a one member roster's stage needs the roster launch, ps, token and explain-scope, each for that stage", async () => {
  const { preset } = await presetOf([{ name: "Build" }, { name: "Done", roster: null }]);
  const needs = transitMurCommands(preset);
  assert.deepEqual(
    needs.map((n) => n.command),
    TEAM_COMMANDS,
  );
  assert.ok(needs.every((n) => n.addresses.length === 1 && n.addresses[0] === "Build"));
  assert.deepEqual(
    needs.map((n) => n.why),
    ["to launch a team", "to find a launched capsule and to stop one", "to reach a launched capsule's door", "to find each run's task report"],
  );
});

test("transitMurCommands: a roster of an installed capsule and a roster of two members need what a one member roster needs", async () => {
  const installed = await presetOf([{ name: "Inst", roster: { capsule: "local/demo", version: "0.1.0" } }]);
  assert.deepEqual(
    transitMurCommands(installed.preset).map((n) => n.command),
    TEAM_COMMANDS,
  );
  const team = await presetOf([{ name: "Team", roster: { path: "../../rosters/panel" }, workspace: "none" }]);
  const needs = transitMurCommands(team.preset);
  assert.deepEqual(
    needs.map((n) => n.command),
    TEAM_COMMANDS,
  );
  assert.equal(needs[0].why, "to launch a team");
  assert.equal(needs.some((n) => n.command === "mur run --json"), false, "no stage launches a single capsule");
});

test("transitMurCommands: tracks are named by Stage.track; a mixed preset lists each command's addresses in stage order", async () => {
  const { preset } = await presetOf([
    { name: "Build", tracks: true },
    { name: "Team", roster: { path: "../../rosters/panel" }, workspace: "none" },
    { name: "Ship", script: true },
    { name: "Inst", roster: { capsule: "local/demo", version: "0.1.0" } },
    { name: "Done", roster: null },
  ]);
  assert.deepEqual(
    transitMurCommands(preset).map((n) => [n.command, n.addresses]),
    [
      ["mur run --roster --json", ["Build.a", "Build.b", "Team", "Inst"]],
      ["mur ps --json", ["Build.a", "Build.b", "Team", "Inst"]],
      ["mur token", ["Build.a", "Build.b", "Team", "Inst"]],
      ["mur run --explain-scope --json", ["Build.a", "Build.b", "Team", "Inst"]],
    ],
  );
});

test("transitMurCommands: script stages and stages where nothing runs need nothing", async () => {
  const { preset } = await presetOf([{ name: "Build", script: true }, { name: "Done", roster: null }]);
  assert.deepEqual(transitMurCommands(preset), []);
});

test("checkPresetMur: a preset with no capsule stage checks nothing and reads no version report", async () => {
  const { preset } = await presetOf([{ name: "Build", script: true }, { name: "Done", roster: null }]);
  const result = await checkPresetMur(preset, {
    rerun: "nexus transit tick",
    deps: {
      checkCommands: () => assert.fail("the commands were checked"),
      versionReport: () => assert.fail("the version report was read"),
    },
  });
  assert.deepEqual(result, { ok: true, mur: null, murVersion: null, lines: [] });
});

test("checkPresetMur: the commands are checked in table order, once; a refusal names the stages and why, and reads no version report", async () => {
  const { preset } = await presetOf([{ name: "Build" }, { name: "Review" }]);
  const asked: (readonly MurCommand[])[] = [];
  const result = await checkPresetMur(preset, {
    rerun: "nexus transit daemon --project /p",
    deps: {
      checkCommands: (commands) => {
        asked.push(commands);
        throw new MurCommandNotServedError("/opt/mur", "$PATH", "mur run --explain-scope --json", "other-schema", { served: 99, murVersion: "x" });
      },
      versionReport: () => assert.fail("the version report was read"),
    },
  });
  assert.deepEqual(asked, [TEAM_COMMANDS]);
  assert.equal(result.ok, false);
  assert.ok(!result.ok && result.kind === "commands");
  const needed = new MurCommandNotServedError("/opt/mur", "$PATH", "mur run --explain-scope --json", "other-schema").needed;
  assert.deepEqual(result.lines, [
    MUR_REFUSAL_HEADLINE.replace("<command>", "daemon"),
    `The mur on $PATH, /opt/mur (mur_version x), serves \`mur run --explain-scope --json\` at schema 99, and nexus reads schema ${needed}.`,
    'Transit runs `mur run --explain-scope --json` to find each run\'s task report, for stages "Build", "Review".',
    `Nexus needs a mur that serves \`mur run --explain-scope --json\` at schema ${needed}.`,
    "To use one, put its directory first on $PATH:",
    "  PATH=<directory holding that mur>:$PATH nexus transit daemon --project /p",
    "Or use a nexus built on a murmur-sdk-ts that reads schema 99.",
  ]);
  assert.equal(result.lines[0], "nexus transit daemon: the mur it would run cannot run this preset's capsule stages; nothing was dispatched");
});

test("checkPresetMur: an older schema gets no other-nexus line; no mur names no command", async () => {
  const { preset } = await presetOf([{ name: "Build" }]);
  const older = await checkPresetMur(preset, {
    rerun: "nexus transit tick",
    deps: {
      checkCommands: () => {
        throw new MurCommandNotServedError("/opt/mur", "$PATH", "mur run --roster --json", "other-schema", { served: 0 });
      },
    },
  });
  assert.ok(!older.ok);
  assert.ok(!older.lines.some((l) => l.startsWith("Or use a nexus")), older.lines.join("\n"));
  assert.ok(older.lines.includes('Transit runs `mur run --roster --json` to launch a team, for stage "Build".'), older.lines.join("\n"));

  const none = await checkPresetMur(preset, {
    rerun: "nexus transit tick",
    deps: {
      checkCommands: () => {
        throw new MurBinaryNotFoundError();
      },
    },
  });
  assert.ok(!none.ok && none.kind === "commands");
  assert.equal(none.lines[1], "There is no mur on $PATH.");
  assert.ok(!none.lines.some((l) => l.startsWith("Transit runs")));
});

test("checkPresetMur: any other throw from the command check propagates", async () => {
  const { preset } = await presetOf([{ name: "Build" }]);
  await assert.rejects(
    checkPresetMur(preset, {
      rerun: "nexus transit tick",
      deps: {
        checkCommands: () => {
          throw new Error("boom");
        },
      },
    }),
    /boom/,
  );
});

const SERVED = { mur_version: "stub-1", commit: null, commands: { "run --json": 1, "doctor --json": 1 } };

test("checkPresetMur: a mur that serves doctor --json at schema 1 passes, with its mur_version, after the commands", async () => {
  const { preset } = await presetOf([{ name: "Build" }]);
  const order: string[] = [];
  const result = await checkPresetMur(preset, {
    rerun: "nexus transit tick",
    deps: {
      checkCommands: () => (order.push("commands"), "/opt/mur"),
      versionReport: (mur) => (order.push(`version ${mur}`), SERVED),
    },
  });
  assert.deepEqual(order, ["commands", "version /opt/mur"]);
  assert.deepEqual(result, { ok: true, mur: "/opt/mur", murVersion: "stub-1", lines: [] });
});

test("checkPresetMur: no doctor --json in the commands map refuses with the driver headline, the mur and where to get one", async () => {
  const { preset } = await presetOf([{ name: "Build" }]);
  const result = await checkPresetMur(preset, {
    rerun: "nexus transit tick --project /p",
    deps: { checkCommands: () => "/opt/mur", versionReport: () => ({ mur_version: "stub-1", commands: { "run --json": 1 } }) },
  });
  assert.ok(!result.ok && result.kind === "doctor-json");
  assert.deepEqual(result.lines, [
    MUR_REFUSAL_HEADLINE.replace("<command>", "tick"),
    '/opt/mur (mur_version "stub-1") does not serve `mur doctor --json`: the `commands` map of its `mur version --json` has no "doctor --json". ' +
      "Nexus reads `mur doctor --json` at schema 1 to check each capsule this preset binds.",
    "Install a mur that serves it from https://github.com/murmur-nexus/murmur/releases and put it first on $PATH.",
  ]);
});

test("checkPresetMur: another doctor --json schema, no commands map, or no report refuses; doctor's own headline for nexus transit doctor", async () => {
  const { preset } = await presetOf([{ name: "Build" }]);
  const other = await checkPresetMur(preset, {
    rerun: "nexus transit doctor",
    deps: { checkCommands: () => "/opt/mur", versionReport: () => ({ mur_version: "stub-2", commands: { "doctor --json": 2 } }) },
  });
  assert.ok(!other.ok && other.kind === "doctor-json");
  assert.equal(other.lines[0], DOCTOR_REFUSAL_HEADLINE);
  assert.equal(other.lines[0], "nexus transit doctor: the mur it would run cannot check this preset's capsules");
  assert.equal(other.lines[1], '/opt/mur (mur_version "stub-2") serves `mur doctor --json` at schema 2, and this nexus reads schema 1.');

  const noMap = await checkPresetMur(preset, {
    rerun: "nexus transit run",
    deps: { checkCommands: () => "/opt/mur", versionReport: () => ({ mur_version: "stub-3" }) },
  });
  assert.ok(!noMap.ok && noMap.kind === "doctor-json");
  assert.match(noMap.lines[1], /^\/opt\/mur \(mur_version "stub-3"\) does not serve `mur doctor --json`/);

  const none = await checkPresetMur(preset, {
    rerun: "nexus transit run",
    deps: { checkCommands: () => "/opt/mur", versionReport: () => undefined },
  });
  assert.ok(!none.ok && none.kind === "doctor-json");
  assert.match(none.lines[1], /^\/opt\/mur \(no mur_version\) does not serve/);
});

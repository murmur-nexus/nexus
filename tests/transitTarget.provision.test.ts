// f19c466b S1, S2: `nexus transit target provision` on the local target builds
// <boards_dir>/<id>/ from a library package, opens the board and starts its daemon (a fake
// here); the same request again changes nothing and writes nothing; another preset,
// version or --set value refuses with board-exists, and a torn-down id with board-archived.
// The cap raise through provision (S8's last part) is here too.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { openBoard } from "../src/transit/board/index.js";
import { createTickEngine, readBoardCap, writeBoardCap } from "../src/transit/run/index.js";
import { loadPreset } from "../src/transit/preset/index.js";
import { readTargetRecord, valueDigest } from "../src/transit/target/record.js";
import { fakeLauncher } from "./support/fakeLauncher.js";
import { NO_REPORT_STORE, PASSING_PREFLIGHT } from "./support/reportStore.js";
import { dmn, seedCards } from "./support/transitRun.js";
import { boardFingerprint, DEMO_PRESET, demoPackage, fakeDaemon, makeTargetLibrary, runTarget, writePackage } from "./support/targetLibrary.js";

const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-target-provision-")));
const MACHINE_DIR = path.join(TMP, "machine");
fs.mkdirSync(MACHINE_DIR);
const MACHINE_FILE = path.join(MACHINE_DIR, "machine.sqlite");
const ORIGINAL_MACHINE = process.env.NEXUS_TRANSIT_MACHINE_FILE;
process.env.NEXUS_TRANSIT_MACHINE_FILE = MACHINE_FILE;
const LIBRARY = makeTargetLibrary(TMP);
after(() => {
  if (ORIGINAL_MACHINE === undefined) delete process.env.NEXUS_TRANSIT_MACHINE_FILE;
  else process.env.NEXUS_TRANSIT_MACHINE_FILE = ORIGINAL_MACHINE;
  fs.rmSync(TMP, { recursive: true, force: true });
});

const SECRET = `hi-${randomBytes(6).toString("hex")}`;
const daemon = fakeDaemon(4242);
const io = { cwd: TMP, machineFile: MACHINE_FILE, presetLibrary: LIBRARY, hostName: "host-a", target: { ...daemon.io } };
const PROJECT = path.join(MACHINE_DIR, "boards", "demo-1");
const DOC_KEYS = [
  "schema", "verb", "target", "route", "board", "boardId", "project", "repo", "host", "state", "preset", "parameters", "changes",
  "retried", "card", "daemon", "operator", "cap", "readiness", "hostCheck", "handOver", "stages", "needsYou", "spend", "lastProvision",
];

test("provision on local builds the board and starts the daemon", async () => {
  const r = await runTarget(["provision", "local", "--board", "demo-1", "--preset", "demo", "--set", `greeting=${SECRET}`], io);
  assert.equal(r.code, 0, r.out + r.err);
  assert.ok(r.out.endsWith("\n") && r.out.trim().split("\n").length === 1, "one JSON line on stdout");
  const doc = r.doc;
  assert.deepEqual(Object.keys(doc), DOC_KEYS);
  assert.equal(doc.schema, 1);
  assert.equal(doc.verb, "provision");
  assert.equal(doc.target, "local");
  assert.equal(doc.route, "local");
  assert.equal(doc.board, "demo-1");
  assert.equal(doc.project, PROJECT);
  assert.equal(doc.repo, null, "a board made without --repo names no project");
  assert.equal(doc.host, "host-a");
  assert.equal(doc.state, "ready");
  assert.deepEqual(doc.preset, { name: "demo", version: "0.1.0" });
  assert.deepEqual(doc.parameters, [{ name: "greeting", source: "set" }]);
  assert.deepEqual(doc.daemon, { running: true, pid: 4242, env: [], group: null });
  assert.deepEqual(doc.handOver, []);
  assert.deepEqual(doc.operator, { requested: false, state: "not-requested", running: false, name: null, door: null });
  assert.equal(doc.readiness.verdict, "ready");
  assert.equal(doc.hostCheck, null, "a preset with no host_check carries none");
  assert.equal(doc.card, null, "only mv and retry act on a card");
  assert.equal(doc.stages, null);
  assert.equal(doc.needsYou, null);
  assert.equal(doc.spend, null);
  assert.equal(doc.lastProvision, null);

  const board = await openBoard({ projectDir: PROJECT, mustExist: true });
  assert.equal(doc.boardId, (await board.info()).boardId);
  await board.close();

  const changes = doc.changes.join("\n");
  assert.match(changes, /created the board folder /);
  assert.match(changes, /installed demo 0\.1\.0 into /);
  assert.match(changes, /created the board brd_/);
  assert.match(changes, /started the daemon \(pid 4242\)/);

  assert.ok(!r.out.includes(SECRET) && !r.err.includes(SECRET), "the --set value is printed nowhere");
  assert.equal(daemon.starts.length, 1);
  assert.equal(daemon.starts[0].projectDir, PROJECT);
  assert.equal(daemon.starts[0].presetFile, null, "the package's preset is .nexus/transit/preset.yaml");
  assert.equal(daemon.starts[0].logFile, path.join(PROJECT, ".nexus", "transit", "board", "daemon.log"));

  const record = readTargetRecord(PROJECT)!;
  assert.equal(record.state, "provisioned");
  assert.equal(record.boardId, doc.boardId);
  assert.deepEqual(record.valueDigests, { greeting: valueDigest("greeting", SECRET) });
  assert.ok(!fs.readFileSync(path.join(PROJECT, ".nexus", "transit", "board", "target.json"), "utf8").includes(SECRET), "target.json holds no value");
  assert.ok(fs.existsSync(path.join(PROJECT, ".nexus", "transit", "preset.yaml")));
  assert.equal(fs.readFileSync(path.join(PROJECT, ".nexus", "transit", "notes", "greeting.txt"), "utf8"), `${SECRET}\n`);
  assert.ok(fs.existsSync(path.join(PROJECT, ".nexus", "transit", ".preset-install.json")));
});

test("provision again returns the same board and changes nothing", async () => {
  const first = readTargetRecord(PROJECT)!;
  const before = boardFingerprint(PROJECT);
  await new Promise((r) => setTimeout(r, 20));
  const r = await runTarget(["provision", "local", "--board", "demo-1", "--preset", "demo", "--set", `greeting=${SECRET}`], io);
  assert.equal(r.code, 0, r.out + r.err);
  assert.equal(r.doc.boardId, first.boardId);
  assert.deepEqual(r.doc.changes, []);
  assert.equal(r.doc.state, "ready");
  assert.equal(daemon.starts.length, 1, "no second daemon");
  assert.deepEqual(boardFingerprint(PROJECT), before, "no file under the project changed");
  assert.ok(!r.out.includes(SECRET) && !r.err.includes(SECRET));

  // Another version, or another value: board-exists, naming what differs, never the value.
  const other = `other-${randomBytes(4).toString("hex")}`;
  const version = await runTarget(["provision", "local", "--board", "demo-1", "--preset", "demo@0.2.0"], io);
  assert.equal(version.code, 1);
  assert.equal(version.doc.error.code, "board-exists");
  assert.match(version.doc.error.message, /demo 0\.1\.0, not 0\.2\.0/);
  const value = await runTarget(["provision", "local", "--board", "demo-1", "--preset", "demo", "--set", `greeting=${other}`], io);
  assert.equal(value.code, 1);
  assert.equal(value.doc.error.code, "board-exists");
  assert.match(value.doc.error.message, /greeting/);
  for (const run of [version, value]) {
    assert.ok(!run.out.includes(other) && !run.err.includes(other) && !run.out.includes(SECRET), "no value in the refusal");
  }
  const name = await runTarget(["provision", "local", "--board", "demo-1", "--preset", "other"], io);
  assert.equal(name.doc.error.code, "board-exists");
  assert.match(name.doc.error.message, /preset demo, not other/);
  assert.deepEqual(boardFingerprint(PROJECT), before, "a refusal changes nothing");

  // A daemon that died is started again, and only that is a change.
  daemon.stop(PROJECT);
  const again = await runTarget(["provision", "local", "--board", "demo-1", "--preset", "demo", "--set", `greeting=${SECRET}`], io);
  assert.equal(again.code, 0, again.out + again.err);
  assert.deepEqual(again.doc.changes, ["started the daemon (pid 4243)"]);
  assert.deepEqual(again.doc.daemon, { running: true, pid: 4243, env: [], group: null });
  assert.equal(readTargetRecord(PROJECT)!.daemonPid, 4243);
});

test("a required parameter with no value refuses with preset and leaves no folder", async () => {
  writePackage(LIBRARY, "needy", {
    "package.yaml": 'format: 1\nname: needy\nversion: "0.1.0"\nparameters:\n  - name: repo\n    type: text\n    question: "Which repository?"\n',
    "preset.yaml": fs.readFileSync(path.join(LIBRARY, "demo", "preset.yaml"), "utf8"),
  });
  const r = await runTarget(["provision", "local", "--board", "needy-1", "--preset", "needy"], io);
  assert.equal(r.code, 1);
  assert.equal(r.doc.error.code, "preset");
  assert.match(r.doc.error.message, /parameter repo: has no value and no default/);
  assert.ok(!fs.existsSync(path.join(MACHINE_DIR, "boards", "needy-1")));

  // A --set value the parameter refuses is not printed either.
  writePackage(LIBRARY, "picky", {
    "package.yaml": 'format: 1\nname: picky\nversion: "0.1.0"\nparameters:\n  - name: repo\n    type: text\n    question: "Which repository?"\n    pattern: "^[a-z]+/[a-z]+$"\n',
    "preset.yaml": fs.readFileSync(path.join(LIBRARY, "demo", "preset.yaml"), "utf8"),
  });
  const bad = `Bad-Value-${randomBytes(3).toString("hex")}`;
  const p = await runTarget(["provision", "local", "--board", "picky-1", "--preset", "picky", "--set", `repo=${bad}`], io);
  assert.equal(p.doc.error.code, "preset");
  assert.ok(!p.out.includes(bad) && !p.err.includes(bad), p.out);
  assert.ok(!fs.existsSync(path.join(MACHINE_DIR, "boards", "picky-1")));
  assert.equal(daemon.starts.length, 2, "no daemon for a refused board");
});

test("raising the cap through provision resolves a card the cap held, with the note", async () => {
  writePackage(LIBRARY, "capped", { ...demoPackage(), "package.yaml": (demoPackage()["package.yaml"] as string).replace("name: demo", "name: capped") });
  const first = await runTarget(["provision", "local", "--board", "cap-1", "--preset", "capped", "--max-cards", "2"], io);
  assert.equal(first.code, 0, first.out + first.err);
  const project = first.doc.project;
  assert.deepEqual(readBoardCap({ capFile: path.join(project, ".nexus", "transit", "board", "cap.json") }), { maxCards: 2, maxTokens: null });
  assert.deepEqual(first.doc.cap, { maxCards: 2, maxTokens: null, cardsStarted: 0, tokensUsed: null, held: 0 });

  // Four cards at Build.
  const board = await openBoard({ projectDir: project, mustExist: true });
  const cards = await seedCards(board, [1, 2, 3, 4].map((n) => ({ title: `card ${n}`, stage: "Build" })));
  const engine = await createTickEngine({
    board,
    preset: (await loadPreset(path.join(project, ".nexus", "transit", "preset.yaml"))).preset,
    projectDir: project,
    launcher: fakeLauncher(),
    reports: NO_REPORT_STORE,
    daemonId: dmn(7),
    preflight: PASSING_PREFLIGHT,
  });
  // Script stages run two at a time: the first pass claims cards 1 and 2, the second caps 3 and 4.
  const entries = [...(await engine.tick()).entries, ...(await engine.drain()).entries];
  entries.push(...(await engine.tick()).entries, ...(await engine.drain()).entries);
  const { formatEntry } = await import("../src/transit/run/index.js");
  assert.deepEqual(entries.filter((e) => e.kind === "capped").map((e) => e.number), [3, 4], entries.map(formatEntry).join("\n"));
  await board.close();
  // A person archives card 3; raising the cap to 3 lets card 4 start.
  const { runTransitCli } = await import("../src/transit/cli.js");
  let said = "";
  const sink = { write: (t: string) => ((said += t), true) } as unknown as NodeJS.WritableStream;
  assert.equal(await runTransitCli(["archive", "3", "--yes", "--project", project], { cwd: project, stdout: sink, stderr: sink, interactive: false }), 0, said);

  const raised = await runTarget(["provision", "local", "--board", "cap-1", "--preset", "capped", "--max-cards", "3"], io);
  assert.equal(raised.code, 0, raised.out + raised.err);
  assert.ok(raised.doc.changes.includes("resolved card 4: cap raised to 3 cards"), JSON.stringify(raised.doc.changes));
  assert.deepEqual(raised.doc.cap, { maxCards: 3, maxTokens: null, cardsStarted: 2, tokensUsed: null, held: 0 });
  const check = await openBoard({ projectDir: project, mustExist: true });
  const resolved = (await check.listEvents({ cardId: cards[3].cardId })).find((e) => e.kind === "needs-human-resolved");
  assert.ok(resolved !== undefined);
  assert.match(JSON.stringify(resolved.payload), /cap raised to 3 cards/);
  await check.close();

  // none removes a limit; the same cap again is no change.
  writeBoardCap({ capFile: path.join(project, ".nexus", "transit", "board", "cap.json") }, { maxCards: 3, maxTokens: null });
  const same = await runTarget(["provision", "local", "--board", "cap-1", "--preset", "capped", "--max-cards", "3"], io);
  assert.deepEqual(same.doc.changes, []);
  const none = await runTarget(["provision", "local", "--board", "cap-1", "--preset", "capped", "--max-cards", "none"], io);
  assert.match(none.doc.changes[0], /no card limit/);
  assert.deepEqual(readBoardCap({ capFile: path.join(project, ".nexus", "transit", "board", "cap.json") }), { maxCards: null, maxTokens: null });
});

test("provision of a torn-down id refuses with board-archived", async () => {
  const r = await runTarget(["teardown", "local", "--board", "demo-1"], io);
  assert.equal(r.code, 0, r.out + r.err);
  assert.equal(r.doc.state, "archived");
  const again = await runTarget(["provision", "local", "--board", "demo-1", "--preset", "demo", "--set", `greeting=${SECRET}`], io);
  assert.equal(again.code, 1);
  assert.deepEqual(again.doc, { error: { code: "board-archived", message: "board demo-1 was torn down; choose another id" } });
});

test("a credential the preset declares that is not set is handed over with install's command, and no value is printed or stored", async () => {
  // Two credentials: forge is set nowhere; relay is set in the scratch mur config, with a canary value.
  const relayValue = `canary-${randomBytes(8).toString("hex")}`;
  const repo = `org-${randomBytes(6).toString("hex")}/repo`;
  const home = path.join(TMP, "cred-home");
  fs.mkdirSync(path.join(home, ".murmur"), { recursive: true });
  fs.writeFileSync(path.join(home, ".murmur", "config.yaml"), `credentials:\n  F19C_RELAY_TOKEN: ${relayValue}\n`);
  writePackage(LIBRARY, "credo", {
    "package.yaml": `format: 1
name: credo
version: "0.1.0"
parameters:
  - { name: repo, type: text, question: "Repo?" }
credentials:
  - name: forge
    default: F19C_FORGE_TOKEN
    description: "a token for {{ param.repo }}"
  - name: relay
    default: F19C_RELAY_TOKEN
`,
    "preset.yaml": DEMO_PRESET,
    "scripts/env.sh": { text: "#!/bin/sh\nexport A={{ credential.forge }}\nexport B={{ credential.relay }}\n", mode: 0o755 },
  });
  const credDaemon = fakeDaemon(4800);
  const credIo = { ...io, presetInstall: { env: {}, home }, target: { ...credDaemon.io } };
  const argv = ["provision", "local", "--board", "cred-1", "--preset", "credo", "--set", `repo=${repo}`];
  const r = await runTarget(argv, credIo);
  assert.equal(r.code, 0, r.out + r.err);
  assert.equal(r.doc.state, "needs-person");
  assert.deepEqual(
    r.doc.handOver.map((h: any) => ({ kind: h.kind, subject: h.subject, command: h.command, runOn: h.runOn })),
    [{ kind: "credential", subject: "forge", command: "mur config set -g credentials.F19C_FORGE_TOKEN <a token for <the --set value>>   # credential forge is not set", runOn: "host-a" }],
  );
  assert.match(r.doc.handOver[0].why, /F19C_FORGE_TOKEN/);
  assert.equal(credDaemon.starts.length, 1, "the board is provisioned and runs");
  const project = path.join(MACHINE_DIR, "boards", "cred-1");
  const targetJson = fs.readFileSync(path.join(project, ".nexus", "transit", "board", "target.json"), "utf8");
  for (const text of [r.out, r.err, targetJson]) {
    assert.ok(!text.includes(relayValue), "no credential value");
    assert.ok(!text.includes(repo), "no --set value");
  }

  // The same request again: the item stays, nothing changes and nothing is written.
  const before = boardFingerprint(project);
  const again = await runTarget(argv, credIo);
  assert.equal(again.code, 0, again.out + again.err);
  assert.deepEqual(again.doc.changes, []);
  assert.deepEqual(again.doc.handOver.map((h: any) => [h.kind, h.subject, h.command]), r.doc.handOver.map((h: any) => [h.kind, h.subject, h.command]));
  assert.equal(again.doc.state, "needs-person");
  assert.deepEqual(boardFingerprint(project), before);
  for (const text of [again.out, again.err]) assert.ok(!text.includes(relayValue) && !text.includes(repo));
});

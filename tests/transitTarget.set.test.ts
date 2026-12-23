// 2b4995a2 S2–S9: `nexus transit target set` installs a board's own package again with only
// the named settings changed, keeps its cards, events, cap and record identity, updates the
// provision record so a later provision with the new value is accepted, pins the capsules of
// the new setting, and hands over what it cannot put in force: a file a person edited and a
// briefing a live daemon has already read. It stops and signals no daemon, and no output,
// record or event holds a value. The daemon, the installs and doctor are fakes.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { openBoard, type BoardEvent } from "../src/transit/board/index.js";
import type { PlaceOutcome } from "../src/transit/presetPackage/files.js";
import { writeBoardCap } from "../src/transit/run/index.js";
import type { HandOverItem } from "../src/transit/target/document.js";
import { readTargetRecord, valueDigest, writeTargetRecord } from "../src/transit/target/record.js";
import { carriedItems, settingHandOver, stillOpen } from "../src/transit/target/steer.js";
import { REFUSED_MISSING_ARTIFACT } from "./fixtures/murDoctorJson.js";
import { cli } from "./support/intervene.js";
import { installMurStub } from "./support/murStub.js";
import { seedCards } from "./support/transitRun.js";
import { boardFingerprint, DEMO_PRESET, demoPackage, fakeDaemon, filesHolding, runTarget, transportCapsulePackage, transportPackage, treeFingerprint, writePackage } from "./support/targetLibrary.js";

const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-target-set-")));
const MACHINE_DIR = path.join(TMP, "machine");
fs.mkdirSync(MACHINE_DIR);
const MACHINE_FILE = path.join(MACHINE_DIR, "machine.sqlite");
const ORIGINAL_MACHINE = process.env.NEXUS_TRANSIT_MACHINE_FILE;
process.env.NEXUS_TRANSIT_MACHINE_FILE = MACHINE_FILE;
const LIBRARY = path.join(TMP, "lib");
writePackage(LIBRARY, "transport", transportPackage());
// The roster names the capsule the transport picks; the preset file holds the transport too (in
// Work's intent), so a change of the setting is a change of the preset file the daemon takes up.
const transportCaps = transportCapsulePackage();
transportCaps["preset.yaml"] = (transportCaps["preset.yaml"] as string).replace('stage_intent: "Do the work."', 'stage_intent: "Do the work over {{ param.transport }}."');
writePackage(LIBRARY, "transportcaps", transportCaps);
writePackage(LIBRARY, "demo", demoPackage());
const stub = installMurStub({ murVersion: "99.0.0" });
after(() => {
  stub.restore();
  if (ORIGINAL_MACHINE === undefined) delete process.env.NEXUS_TRANSIT_MACHINE_FILE;
  else process.env.NEXUS_TRANSIT_MACHINE_FILE = ORIGINAL_MACHINE;
  fs.rmSync(TMP, { recursive: true, force: true });
});

const ADA = "ada via nexus transit target set";
const project = (board: string) => path.join(MACHINE_DIR, "boards", board);
const transit = (board: string, ...rel: string[]) => path.join(project(board), ".nexus", "transit", ...rel);
const read = (file: string) => fs.readFileSync(file, "utf8");

/** An io with its own daemon and install runner; installs fail in a folder named in `failIn`. */
function world(firstPid = 4242) {
  const daemon = fakeDaemon(firstPid);
  const calls: string[] = [];
  const failIn = new Set<string>();
  const io = {
    cwd: TMP,
    machineFile: MACHINE_FILE,
    presetLibrary: LIBRARY,
    hostName: "host-set",
    actor: ADA,
    presetInstall: {
      env: {},
      home: path.join(TMP, "no-home"),
      run: async (_argv: string[], cwd?: string) => {
        const dir = path.basename(cwd ?? "");
        calls.push(dir);
        return failIn.has(dir) ? { exit: 1, stdout: "", stderr: "error[E-REG-006]: rate limit exceeded" } : { exit: 0, stdout: "", stderr: "" };
      },
    },
    target: { ...daemon.io, allowedScopes: async () => "*" as const },
  };
  return { daemon, calls, failIn, io };
}

type World = ReturnType<typeof world>;

async function ok(argv: string[], io: World["io"]) {
  const r = await runTarget(argv, io);
  assert.equal(r.code, 0, `${argv.join(" ")}: ${r.out}${r.err}`);
  return r.doc;
}

async function refused(argv: string[], io: World["io"], code: string) {
  const r = await runTarget(argv, io);
  assert.equal(r.code, 1, `${argv.join(" ")}: ${r.out}`);
  assert.equal(r.doc.error.code, code, r.out);
  return r.doc.error.message as string;
}

async function eventsOf(board: string): Promise<BoardEvent[]> {
  const b = await openBoard({ projectDir: project(board), mustExist: true });
  try {
    return await b.listEvents({});
  } finally {
    await b.close();
  }
}

const shape = (items: HandOverItem[]) => items.map((h) => ({ kind: h.kind, code: h.code, subject: h.subject, command: h.command }));
const keptItem = (board: string) => ({
  kind: "install",
  code: "file-kept",
  subject: ".nexus/transit/preset.yaml",
  command: `diff ${transit(board, "preset.yaml")} ${transit(board, "preset.yaml.new")}`,
});
const restartItem = (pid: number) => ({ kind: "daemon", code: "restart", subject: String(pid), command: `kill ${pid}` });

test("S2, S3, S4: set changes the preset and the record and keeps the cards; provision then takes the new value; the same value again changes nothing", async () => {
  const { io, daemon } = world();
  const set = ["set", "local", "--board", "b", "--set", "transport=set2-http", "--reason", "host has no CLI"];
  await ok(["provision", "local", "--board", "b", "--preset", "transport"], io);
  writeBoardCap({ capFile: transit("b", "board", "cap.json") }, { maxCards: 7, maxTokens: null });
  const board = await openBoard({ projectDir: project("b"), mustExist: true });
  const cards = await seedCards(board, [{ title: "one", stage: "Backlog" }, { title: "two", stage: "Build" }]);
  await board.close();
  const before = readTargetRecord(project("b"))!;
  const earlier = await eventsOf("b");

  const doc = await ok(set, io);
  assert.equal(doc.verb, "set");
  assert.equal(doc.state, "ready", JSON.stringify(doc.handOver));
  assert.equal(doc.card, null);
  assert.deepEqual(doc.parameters, [{ name: "transport", source: "set" }]);
  assert.equal(doc.readiness.verdict, "ready");
  assert.deepEqual(doc.changes, ["changed the setting transport", `updated preset.yaml in ${transit("b")}`]);
  assert.deepEqual(doc.retried, []);
  assert.equal(doc.cap.maxCards, 7);
  assert.equal(doc.daemon.pid, 4242);
  assert.match(read(transit("b", "preset.yaml")), /transports\/set2-http\/run\.sh/);

  const record = readTargetRecord(project("b"))!;
  assert.deepEqual(record.valueDigests, { transport: valueDigest("transport", "set2-http") });
  assert.equal(record.boardId, before.boardId);
  assert.equal(record.createdAt, before.createdAt);
  assert.deepEqual(record.preset, before.preset);
  assert.ok(!read(transit("b", "board", "target.json")).includes("set2-http"), "the record holds no value");

  const after = await openBoard({ projectDir: project("b"), mustExist: true });
  assert.deepEqual(
    (await after.listCards()).map((c) => [c.cardId, c.stage, c.status]),
    cards.map((c) => [c.cardId, c.stage, c.status]),
  );
  await after.close();
  const events = await eventsOf("b");
  assert.deepEqual(events.slice(0, earlier.length), earlier, "every earlier event is as it was");
  assert.deepEqual(
    events.slice(earlier.length).map((e) => [e.kind, e.payload, e.actor, e.actorReason]),
    [["log-entry", { what: "changed the setting transport with nexus transit target set" }, ADA, "host has no CLI"]],
  );
  const log = await cli(TMP, ["log", "--project", project("b")]);
  assert.match(log.out, /ada via nexus transit target set .*logged: changed the setting transport with nexus transit target set/);
  assert.equal(daemon.starts.length, 1);
  assert.deepEqual(daemon.signals, []);

  // S3: provision takes the new value, and names `set` for another one.
  const same = await ok(["provision", "local", "--board", "b", "--preset", "transport", "--set", "transport=set2-http"], io);
  assert.deepEqual(same.changes, []);
  const ending = "; to change it, run nexus transit target set <target> --board b --set transport=<value>, or choose another id";
  for (const extra of [["--set", "transport=set1-process"], []]) {
    const message = await refused(["provision", "local", "--board", "b", "--preset", "transport", ...extra], io, "board-exists");
    assert.equal(message, `board b exists on target local: the --set value of transport differs from the one it was provisioned with${ending}`);
  }
  for (const preset of ["demo", "transport@0.2.0"]) {
    const other = await refused(["provision", "local", "--board", "b", "--preset", preset], io, "board-exists");
    assert.ok(other.endsWith("; tear it down first, or choose another id"), other);
    assert.ok(!other.includes("target set"), other);
  }

  // S4: nothing to do, so nothing is written but the install's own records, with the same bytes.
  const bytes = treeFingerprint(transit("b")).map((l) => l.split(" ")).filter(([f]) => !/doltlite|sqlite/.test(f)).map(([f, size, , sha]) => `${f} ${size} ${sha}`);
  const again = await ok(set, io);
  assert.deepEqual(again.changes, []);
  assert.deepEqual(again.retried, []);
  assert.deepEqual(treeFingerprint(transit("b")).map((l) => l.split(" ")).filter(([f]) => !/doltlite|sqlite/.test(f)).map(([f, size, , sha]) => `${f} ${size} ${sha}`), bytes);
  assert.equal((await eventsOf("b")).length, events.length, "no new entry");
});

test("set changes only the settings named, and several at once are one log entry", async () => {
  writePackage(LIBRARY, "typed", {
    "package.yaml": `format: 1
name: typed
version: "0.1.0"
parameters:
  - { name: allow, type: boolean, question: "Allow?", default: true }
  - { name: count, type: integer, question: "How many?", default: 3 }
  - { name: word, type: text, question: "Which?", default: plain }
`,
    "preset.yaml": DEMO_PRESET,
    "notes/all.txt": "{{ param.allow }} {{ param.count }} {{ param.word }}\n",
  });
  const { io } = world();
  const kept = `kept-${randomBytes(4).toString("hex")}`;
  await ok(["provision", "local", "--board", "ty", "--preset", "typed", "--set", `word=${kept}`], io);
  // The value a boolean and a number already have is no change of the setting, only of the record.
  const same = await ok(["set", "local", "--board", "ty", "--set", "allow=true", "--set", "count=3"], io);
  assert.deepEqual(same.changes, ["updated the provision record for allow, count"]);
  assert.deepEqual((await ok(["set", "local", "--board", "ty", "--set", "allow=true", "--set", "count=3"], io)).changes, []);

  const r = await runTarget(["set", "local", "--board", "ty", "--set", "count=4", "--set", "allow=false"], io);
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(r.doc.changes, ["changed the settings allow, count", `updated notes/all.txt in ${transit("ty")}`]);
  assert.equal(read(transit("ty", "notes", "all.txt")), `false 4 ${kept}\n`, "word stays as provision set it");
  assert.deepEqual(Object.keys(readTargetRecord(project("ty"))!.valueDigests).sort(), ["allow", "count", "word"]);
  assert.ok(!r.out.includes(kept) && !r.err.includes(kept));
  const entries = (await eventsOf("ty")).filter((e) => e.kind === "log-entry");
  assert.equal((entries.at(-1)!.payload as { what: string }).what, "changed the settings allow, count with nexus transit target set");
  assert.match(await refused(["provision", "local", "--board", "ty", "--preset", "typed"], io, "board-exists"), /differ from the ones .*; to change them, run nexus transit target set <target> --board ty --set allow=<value> --set count=<value> --set word=<value>, or choose another id$/);
});

test("a value an earlier provision gave is in no hand-over of a later set of another setting", async () => {
  writePackage(LIBRARY, "credset", {
    "package.yaml": `format: 1
name: credset
version: "0.1.0"
parameters:
  - { name: repo, type: text, question: "Repo?" }
  - { name: word, type: text, question: "Which?", default: plain }
credentials:
  - { name: forge, default: SET_FORGE_TOKEN, description: "a token for {{ param.repo }}" }
`,
    "preset.yaml": DEMO_PRESET,
    "scripts/env.sh": "export A={{ credential.forge }}\n# {{ param.word }}\n",
  });
  const { io } = world();
  const repo = `org-${randomBytes(6).toString("hex")}`;
  await ok(["provision", "local", "--board", "cr", "--preset", "credset", "--set", `repo=${repo}`], io);
  const r = await runTarget(["set", "local", "--board", "cr", "--set", "word=other"], io);
  assert.equal(r.code, 0, r.out);
  assert.equal(r.doc.handOver[0].kind, "credential");
  assert.match(r.doc.handOver[0].command, /<a token for <the --set value>>/);
  assert.ok(!r.out.includes(repo) && !r.err.includes(repo), r.out);
  assert.ok(!read(transit("cr", "board", "target.json")).includes(repo));
});

test("S5: set repairs the record a hand-run preset install left behind", async () => {
  const { io } = world();
  await ok(["provision", "local", "--board", "s5", "--preset", "transport"], io);
  const byHand = await cli(TMP, ["preset", "install", path.join(LIBRARY, "transport"), "--project", project("s5"), "--set", "transport=set2-http", "--yes"]);
  assert.equal(byHand.code, 0, byHand.out + byHand.err);
  const preset = fs.statSync(transit("s5", "preset.yaml")).mtimeMs;

  const doc = await ok(["set", "local", "--board", "s5", "--set", "transport=set2-http"], io);
  assert.deepEqual(doc.changes, ["updated the provision record for transport"]);
  assert.equal(fs.statSync(transit("s5", "preset.yaml")).mtimeMs, preset, "no preset file is written");
  assert.deepEqual(readTargetRecord(project("s5"))!.valueDigests, { transport: valueDigest("transport", "set2-http") });
  assert.deepEqual((await ok(["provision", "local", "--board", "s5", "--preset", "transport", "--set", "transport=set2-http"], io)).changes, []);
});

test("S6: the capsules of the new setting are pinned and checked; a failed pin is retried by the same set", async () => {
  const { io, calls, failIn } = world();
  const set = ["set", "local", "--board", "s6", "--set", "transport=set2-http"];
  await ok(["provision", "local", "--board", "s6", "--preset", "transportcaps"], io);
  assert.deepEqual(calls.splice(0), ["set1-process"]);

  failIn.add("set2-http");
  const first = await ok(set, io);
  const label = "roster .nexus/transit/rosters/work";
  assert.deepEqual(calls.splice(0), ["set2-http"]);
  assert.equal(first.state, "needs-person");
  assert.deepEqual(first.handOver.map((h: HandOverItem) => [h.kind, h.code, h.subject]), [["install", "E-REG-006", label]]);
  assert.deepEqual(first.retried, []);
  assert.deepEqual(readTargetRecord(project("s6"))!.unfinishedInstalls!.map((u) => [u.label, u.status]), [[label, "failed"]]);

  failIn.clear();
  const second = await ok(set, io);
  assert.deepEqual(calls.splice(0), ["set2-http"]);
  assert.deepEqual(second.retried, [{ step: "install", subject: label, what: "mur install --frozen in ../../capsules/set2-http", result: "done", detail: null }]);
  assert.deepEqual(second.changes, [`pinned the artifacts of ${label} (mur install --frozen in ../../capsules/set2-http) on retry`]);
  assert.equal(second.state, "ready");
  assert.deepEqual((await ok(set, io)).changes, []);
  assert.deepEqual(calls, [], "nothing unfinished, nothing installed");

  // A first pin that works says so without `on retry`, and doctor's refusal is handed over, exit 0.
  stub.setDoctor("*", { exit: 1, stdout: `${REFUSED_MISSING_ARTIFACT}\n` });
  try {
    const back = await ok(["set", "local", "--board", "s6", "--set", "transport=set1-process"], io);
    assert.ok(back.changes.includes("pinned the artifacts of roster .nexus/transit/rosters/work (mur install --frozen in ../../capsules/set1-process)"), JSON.stringify(back.changes));
    assert.deepEqual(back.retried, []);
    assert.equal(back.readiness.verdict, "refused");
    assert.ok(back.readiness.failed.length > 0);
    assert.ok(back.handOver.length > 0 && back.handOver.every((h: HandOverItem) => h.kind === "readiness"));
  } finally {
    stub.setDoctor("*", { exit: 0, stdout: `${JSON.stringify({ verdict: "ready", exit_code: 0, checks_passed: 1, errors: 0, warnings: 0, findings: [] })}\n` });
  }
});

test("S6: a set killed while it pins leaves a record that matches the preset, and the next provision finishes the job", async () => {
  const { io, calls } = world();
  await ok(["provision", "local", "--board", "s6k", "--preset", "transportcaps"], io);
  const dying = { ...io, presetInstall: { ...io.presetInstall, run: async () => Promise.reject(new Error("killed")) } };
  assert.equal((await runTarget(["set", "local", "--board", "s6k", "--set", "transport=set2-http"], dying)).code, 1);
  assert.deepEqual(readTargetRecord(project("s6k"))!.valueDigests, { transport: valueDigest("transport", "set2-http") });
  calls.length = 0;
  const next = await ok(["provision", "local", "--board", "s6k", "--preset", "transportcaps", "--set", "transport=set2-http"], io);
  assert.deepEqual(calls, ["set2-http"]);
  assert.equal(next.retried.length, 1);
  assert.equal(next.state, "ready");
});

test("S7: set refuses, and writes nothing", async () => {
  const { io, daemon } = world();
  const set = (board: string, pair: string) => ["set", "local", "--board", board, "--set", pair];
  assert.match(await refused(set("nope", "transport=set2-http"), io, "no-board"), /no board nope on target local/);
  assert.ok(!fs.existsSync(project("nope")));

  await ok(["provision", "local", "--board", "s7", "--preset", "transport"], io);
  const refuse = async (board: string, pair: string, code: string, over: Partial<World["io"]> = {}) => {
    const before = boardFingerprint(project(board));
    const starts = daemon.starts.length;
    const message = await refused(set(board, pair), { ...io, ...over }, code);
    assert.deepEqual(boardFingerprint(project(board)), before, `${pair}: nothing changed`);
    assert.equal(daemon.starts.length, starts);
    return message;
  };
  assert.match(await refuse("s7", "color=red", "preset"), /parameter color: the package declares no parameter color; it declares transport/);
  const bad = `bad-${randomBytes(4).toString("hex")}`;
  const pattern = await refuse("s7", `transport=${bad}`, "preset");
  assert.match(pattern, /parameter transport: /);
  assert.ok(!pattern.includes(bad), pattern);

  const moved = path.join(TMP, "lib-next");
  writePackage(moved, "transport", transportPackage("0.2.0"));
  assert.match(await refuse("s7", "transport=set2-http", "preset", { presetLibrary: moved }), /the library holds transport 0\.2\.0, not 0\.1\.0/);

  await ok(["provision", "local", "--board", "s7s", "--preset", "transportcaps"], io);
  const targets = path.join(MACHINE_DIR, "targets.yaml");
  fs.writeFileSync(targets, "targets:\n  local:\n    type: local\n    scopes: [murmur]\n");
  try {
    assert.match(await refuse("s7s", "transport=set2-http", "scope-refused"), /registry scope acme, which target local does not allow/);
  } finally {
    fs.rmSync(targets);
  }

  // Without the install's own record, the settings not named would fall back to their defaults.
  fs.renameSync(transit("s7s", ".preset-install.json"), path.join(TMP, "record-away"));
  assert.match(await refuse("s7s", "transport=set2-http", "preset"), /\.preset-install\.json does not read/);

  daemon.stop(project("s7"));
  const backup = path.join(TMP, "bk");
  const out = await cli(project("s7"), ["board", "backup", backup, "--move"]);
  assert.equal(out.code, 0, out.out + out.err);
  const movedOut = await refuse("s7", "transport=set2-http", "moved-out");
  assert.ok(movedOut.startsWith("nexus transit target set: this board was moved out to the backup ") && movedOut.includes(backup), movedOut);

  await ok(["provision", "local", "--board", "s7t", "--preset", "transport"], io);
  await ok(["teardown", "local", "--board", "s7t"], io);
  assert.equal(await refuse("s7t", "transport=set2-http", "board-archived"), "board s7t was torn down; nothing on it can be changed");
});

test("a board whose package has no version: the library is asked for the name alone, and a version it has since is refused", async () => {
  // Only a folder with no package.yaml has no version, and it declares no parameter.
  writePackage(LIBRARY, "unversioned", { "preset.yaml": DEMO_PRESET });
  const { io } = world();
  await ok(["provision", "local", "--board", "nov", "--preset", "unversioned"], io);
  assert.equal(readTargetRecord(project("nov"))!.preset.version, null);
  const set = ["set", "local", "--board", "nov", "--set", "transport=set2-http"];
  assert.match(await refused(set, io, "preset"), /declares no parameter transport; it declares none/);
  writePackage(LIBRARY, "unversioned", transportPackage("0.1.0", "unversioned"));
  assert.match(await refused(set, io, "preset"), /the library holds unversioned 0\.1\.0, not unversioned with no version/);
});

test("S8: a file a person changed is handed over until they merge it", async () => {
  const { io } = world();
  await ok(["provision", "local", "--board", "s8", "--preset", "transport"], io);
  const preset = transit("s8", "preset.yaml");
  const edited = `# ours\n${read(preset)}`;
  fs.writeFileSync(preset, edited);
  const provision = ["provision", "local", "--board", "s8", "--preset", "transport", "--set", "transport=set2-http"];

  const doc = await ok(["set", "local", "--board", "s8", "--set", "transport=set2-http"], io);
  assert.equal(doc.state, "needs-person");
  assert.deepEqual(shape(doc.handOver), [keptItem("s8")]);
  assert.deepEqual(doc.changes, ["changed the setting transport"]);
  assert.equal(read(preset), edited);
  assert.match(read(`${preset}.new`), /set2-http/);

  const again = await ok(provision, io);
  assert.equal(again.state, "needs-person");
  assert.deepEqual(shape(again.handOver), [keptItem("s8")]);
  assert.deepEqual(shape((await ok(["status", "local", "--board", "s8"], io)).handOver), [keptItem("s8")]);

  fs.writeFileSync(preset, `# ours\n${read(`${preset}.new`)}`);
  fs.rmSync(`${preset}.new`);
  assert.deepEqual((await ok(["status", "local", "--board", "s8"], io)).handOver, []);
  const merged = await ok(provision, io);
  assert.deepEqual(merged.handOver, []);
  assert.equal(merged.state, "ready");
});

test("S8: an edited file that does not hold the setting gives no item, and one still open is carried by a set of another setting", async () => {
  const { io } = world();
  await ok(["provision", "local", "--board", "s8n", "--preset", "transportcaps"], io);
  const preset = transit("s8n", "preset.yaml");
  fs.writeFileSync(preset, `# ours\n${read(preset)}`);
  const note = await ok(["set", "local", "--board", "s8n", "--set", "note=first"], io);
  assert.deepEqual(note.handOver.filter((h: HandOverItem) => h.kind === "install"), [], "preset.yaml does not hold note");

  assert.ok(shape((await ok(["set", "local", "--board", "s8n", "--set", "transport=set2-http"], io)).handOver).some((h) => h.code === "file-kept"));
  const later = await ok(["set", "local", "--board", "s8n", "--set", "note=second"], io);
  assert.deepEqual(shape(later.handOver).filter((h) => h.code === "file-kept"), [keptItem("s8n")], "the transport item is still open");
});

test("an installed preset a person broke is reported as provision reports it", async () => {
  const { io } = world();
  await ok(["provision", "local", "--board", "broken", "--preset", "transport"], io);
  fs.writeFileSync(transit("broken", "preset.yaml"), "stages: [\n");
  const doc = await ok(["set", "local", "--board", "broken", "--set", "transport=set2-http"], io);
  assert.equal(doc.state, "needs-person");
  assert.equal(doc.readiness.verdict, "refused");
  assert.deepEqual(doc.handOver.map((h: HandOverItem) => [h.kind, h.code]), [["readiness", "preset"], ["install", "file-kept"]]);
});

test("S9: a briefing a live daemon has read is handed over until that daemon is gone, and nothing signals it", async () => {
  const { io, daemon } = world(4242);
  const text = `note-${randomBytes(4).toString("hex")}`;
  const provision = ["provision", "local", "--board", "s9", "--preset", "transportcaps", "--set", `note=${text}`];
  await ok(["provision", "local", "--board", "s9", "--preset", "transportcaps"], io);

  const doc = await ok(["set", "local", "--board", "s9", "--set", `note=${text}`], io);
  assert.deepEqual(shape(doc.handOver), [restartItem(4242)]);
  assert.match(doc.handOver[0].why, /\.nexus\/transit\/templates\/brief\.md/);
  assert.equal(doc.state, "needs-person");
  const carried = await ok(provision, io);
  assert.deepEqual(shape(carried.handOver), [restartItem(4242)]);
  assert.deepEqual(daemon.signals, []);
  assert.deepEqual(filesHolding(transit("s9", "board"), text), [], "no board file holds the value");

  daemon.stop(project("s9"));
  assert.deepEqual((await ok(["status", "local", "--board", "s9"], io)).handOver, []);
  const started = await ok(provision, io);
  assert.equal(started.daemon.pid, 4243);
  assert.deepEqual(started.handOver, []);

  // A change of the preset file itself is taken up by the daemon, and settles an open restart with it.
  assert.deepEqual(shape((await ok(["set", "local", "--board", "s9", "--set", "note=again"], io)).handOver), [restartItem(4243)]);
  const reload = await ok(["set", "local", "--board", "s9", "--set", "transport=set2-http"], io);
  assert.deepEqual(reload.handOver, []);
  assert.equal(reload.daemon.pid, 4243);

  // With no daemon, set starts one, which reads the new text.
  daemon.stop(project("s9"));
  const fresh = await ok(["set", "local", "--board", "s9", "--set", "note=last"], io);
  assert.equal(fresh.daemon.pid, 4244);
  assert.deepEqual(fresh.handOver, []);
  assert.deepEqual(daemon.signals, []);
});

test("settingHandOver, stillOpen and carriedItems: a blocked file, and which items are settled", async () => {
  const { io } = world();
  await ok(["provision", "local", "--board", "unit", "--preset", "transportcaps"], io);
  const blocked: PlaceOutcome = { rel: "templates/brief.md", action: "blocked", why: "templates is a symlink or not a folder" };
  const at = { project: project("unit"), presetFile: transit("unit", "preset.yaml"), host: "h" };
  const items = settingHandOver({ ...at, files: [blocked], names: ["note"], presetReloads: false, livePid: 7 });
  assert.deepEqual(shape(items), [{ kind: "install", code: "file-blocked", subject: ".nexus/transit/templates/brief.md", command: null }]);
  assert.deepEqual(settingHandOver({ ...at, files: [blocked], names: ["transport"], presetReloads: false, livePid: 7 }), [], "the template does not hold transport");

  const other: HandOverItem = { kind: "scope", code: "E-REG-018", subject: "acme", why: "w", command: null, runOn: "h" };
  const restart: HandOverItem = { kind: "daemon", code: "restart", subject: "7", why: "w", command: "kill 7", runOn: "h" };
  const kept: HandOverItem = { ...items[0], code: "file-kept" };
  assert.deepEqual(stillOpen([other, items[0], restart, kept], { project: at.project, livePid: 8 }), [other, items[0]]);
  assert.deepEqual(stillOpen([restart], { project: at.project, livePid: 7 }), [restart]);
  const noUnit: HandOverItem = { kind: "daemon", code: "no-own-unit", subject: "7", why: "w", command: null, runOn: "h" };
  assert.deepEqual(stillOpen([noUnit], { project: at.project, livePid: 7 }), [noUnit], "its daemon runs");
  assert.deepEqual(stillOpen([noUnit], { project: at.project, livePid: null }), [noUnit], "no daemon runs");
  assert.deepEqual(stillOpen([noUnit], { project: at.project, livePid: 8 }), [], "another daemon runs");
  assert.deepEqual(carriedItems([other, items[0], restart], { files: [{ rel: "templates/brief.md", action: "unchanged" }], fresh: [], presetReloads: false }), [restart]);
  assert.deepEqual(carriedItems([items[0], restart], { files: [blocked], fresh: [], presetReloads: true }), [items[0]]);

  // An item recorded earlier is what provision carries, whoever recorded it.
  const record = readTargetRecord(at.project)!;
  writeTargetRecord(at.project, { ...record, lastProvision: { ...record.lastProvision, handOver: [items[0]] } });
  assert.deepEqual(shape((await ok(["provision", "local", "--board", "unit", "--preset", "transportcaps"], io)).handOver), shape(items));
});

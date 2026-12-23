// f19c466b S10, S11: `nexus transit target` takes fixed verbs and checks every caller
// value before anything runs (usage, exit 2; a stdin request's faults are bad-request), and
// the targets file beside the machine file is checked key by key (bad-target-config naming
// the file and the key; unknown-target listing the names there are). Nothing here builds a
// board.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";

import { hasTransitCommand, TRANSIT_USAGE } from "../src/transit/usage.js";
import { readTargets, targetsFilePath } from "../src/transit/target/config.js";
import { actorProblem, MAX_ACTOR, parsePresetRef, parseTargetRequest, requestJson } from "../src/transit/target/request.js";
import { childEnv } from "../src/transit/target/route.js";
import { runTarget } from "./support/targetLibrary.js";

const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-target-cli-")));
const ORIGINAL_MACHINE = process.env.NEXUS_TRANSIT_MACHINE_FILE;
let n = 0;
/** A fresh machine folder, with `targets` as its targets.yaml when given. */
function machine(targets?: string): { dir: string; file: string; targetsFile: string } {
  const dir = path.join(TMP, `m${n++}`);
  fs.mkdirSync(dir);
  const targetsFile = path.join(dir, "targets.yaml");
  if (targets !== undefined) fs.writeFileSync(targetsFile, targets);
  return { dir, file: path.join(dir, "machine.sqlite"), targetsFile };
}
const plain = machine();
process.env.NEXUS_TRANSIT_MACHINE_FILE = plain.file;
after(() => {
  if (ORIGINAL_MACHINE === undefined) delete process.env.NEXUS_TRANSIT_MACHINE_FILE;
  else process.env.NEXUS_TRANSIT_MACHINE_FILE = ORIGINAL_MACHINE;
  fs.rmSync(TMP, { recursive: true, force: true });
});

const BOX = `targets:\n  box:\n    type: command\n    command: ["${process.execPath}", "-e", "process.exit(9)"]\n`;

test("only the fixed verbs, and every flag checked: usage, exit 2", async () => {
  const cases: string[][] = [
    [],
    ["run"],
    ["provision"],
    ["provision", "local"],
    ["provision", "local", "--board", "b"],
    ["provision", "local", "--board", "Bad_Id", "--preset", "demo"],
    ["provision", "local", "--board", "../x", "--preset", "demo"],
    ["provision", "local", "--board", "b", "--preset", "./demo"],
    ["provision", "local", "--board", "b", "--preset", "/tmp/demo"],
    ["provision", "local", "--board", "b", "--preset", "~/demo"],
    ["provision", "local", "--board", "b", "--preset", "demo@1"],
    ["provision", "local", "--board", "b", "--preset", "demo", "--max-cards", "0"],
    ["provision", "local", "--board", "b", "--preset", "demo", "--max-cards", "x"],
    ["provision", "local", "--board", "b", "--preset", "demo", "--max-tokens", "-5"],
    ["provision", "local", "--board", "b", "--preset", "demo", "--set", "=v"],
    ["provision", "local", "--board", "b", "--preset", "demo", "--set", "Bad=v"],
    ["provision", "local", "--board", "b", "--preset", "demo", "--set", "a=1", "--set", "a=2"],
    ["status", "local", "--board", "b", "--preset", "demo"],
    ["teardown", "local", "--board", "b", "--operator"],
    ["status", "local", "extra", "--board", "b"],
    ["status", "local", "--request", "-", "--board", "b"],
    ["status", "local", "--request", "file.json"],
  ];
  for (const argv of cases) {
    const r = await runTarget(argv, { cwd: TMP, machineFile: plain.file });
    assert.equal(r.code, 2, `${argv.join(" ")}: ${r.out}${r.err}`);
    assert.equal(r.doc?.error?.code, "usage", `${argv.join(" ")}: ${r.out}`);
    assert.ok(r.err.trim() !== "", "the message is on stderr too");
  }
  assert.deepEqual(fs.readdirSync(plain.dir), [], "no usage error wrote anything");
});

const PATH_REFUSAL =
  "--preset takes <name>[@<version>], a package in the target's library, or <scope>/<name>@<version>, a packed preset mur install -g stored on the target, never a path; got ";

test("60418f45 S6: --preset takes a library name or a stored reference with its version, and a path is refused naming both", async () => {
  const paths = ["/tmp/dist/preset-demo-0.1.0.mur.zip", "./preset-demo", "~/preset-demo", "../local/preset-demo@0.1.0", "local/../preset-demo@0.1.0", "a/b/c@0.1.0", "local\\preset-demo@0.1.0", "Local/preset-demo@0.1.0", "preset-demo-0.1.0.mur.zip", "local/preset-demo@0.1.0.mur.zip", ".", "~"];
  const cases: [preset: string, message: string][] = [
    ...paths.map((p): [string, string] => [p, `${PATH_REFUSAL}${JSON.stringify(p)}`]),
    ["local/preset-demo", "--preset: local/preset-demo names no version: give local/preset-demo@<version>"],
    ["local/preset-demo@1", '--preset: the version must be MAJOR.MINOR.PATCH, got "1"'],
    ["local/preset-demo@../0.1.0", '--preset: the version must be MAJOR.MINOR.PATCH, got "../0.1.0"'],
    ["demo@1", '--preset: the version must be MAJOR.MINOR.PATCH, got "1"'],
    ["Demo", '--preset: "Demo" is not a package name'],
  ];
  for (const [preset, message] of cases) {
    const flag = await runTarget(["provision", "local", "--board", "b", "--preset", preset], { cwd: TMP, machineFile: plain.file });
    assert.equal(flag.code, 2, `${preset}: ${flag.out}`);
    assert.deepEqual(flag.doc, { error: { code: "usage", message: `nexus transit target provision: ${message}` } });

    // The receiving side checks the same text again.
    const doc = JSON.stringify({ board: "b", preset: { name: preset, version: null } });
    const request = await runTarget(["provision", "local", "--request", "-"], { cwd: TMP, machineFile: plain.file, target: { stdin: Readable.from([doc]) } });
    assert.equal(request.code, 1, `${preset}: ${request.out}`);
    assert.equal(request.doc.error.code, "bad-request");
    assert.ok(request.doc.error.message.endsWith(`the request: ${message}`), request.doc.error.message);
  }
  const missing = await runTarget(["provision", "local", "--board", "b"], { cwd: TMP, machineFile: plain.file });
  assert.equal(missing.doc.error.message, "nexus transit target provision: --preset <name>[@<version>] or <scope>/<name>@<version> is required");
  assert.deepEqual(fs.readdirSync(plain.dir), [], "nothing was written");

  assert.deepEqual(parsePresetRef("local/preset-demo@0.1.0"), { name: "local/preset-demo", version: "0.1.0" });
  assert.deepEqual(parsePresetRef("demo"), { name: "demo", version: null });
  assert.deepEqual(parsePresetRef("demo@0.1.0"), { name: "demo", version: "0.1.0" });
  const stored = parsePresetRef("local/preset-demo@0.1.0") as { name: string; version: string };
  assert.deepEqual(parseTargetRequest(JSON.parse(JSON.stringify(requestJson({ board: "b", preset: stored }))), "provision").preset, stored, "a stored name crosses to the far host whole");
});

test("2b4995a2 S14: set, mv and retry check every flag and word: usage, exit 2, and no message holds a --set value", async () => {
  const secret = "s3cret-value";
  const dir = machine().dir;
  const file = path.join(dir, "machine.sqlite");
  const cases: string[][] = [
    ["set"],
    ["set", "local", "--set", `a=${secret}`],
    ["set", "local", "--board", "b"],
    ["set", "local", "--board", "b", "--set", secret],
    ["set", "local", "--board", "b", "--set", `Bad=${secret}`],
    ["set", "local", "--board", "b", "--set", `a=${secret}`, "--set", `a=${secret}2`],
    ["set", "local", `a=${secret}`, "--board", "b", "--set", "a=1"],
    ["set", "local", "--board", "b", "--set", `a=${secret}`, "--dry-run"],
    ["set", "local", "--board", "b", "--set", `a=${secret}`, "--yes"],
    ["set", "local", "--board", "b", "--set", `a=${secret}`, "--reason", "  "],
    ["set", "local", "--request", "-", "--set", `a=${secret}`],
    ["mv", "local", "--board", "b"],
    ["mv", "local", "1", "--board", "b"],
    ["mv", "local", "1", "Build", "extra", "--board", "b"],
    ["mv", "local", "1", "Build"],
    ["mv", "local", "x!", "Build", "--board", "b"],
    ["mv", "local", "1", " ", "--board", "b"],
    ["mv", "local", "1", "Build", "--board", "b", "--from-main"],
    ["mv", "local", "1", "Build", "--board", "b", "--set", `a=${secret}`],
    ["mv", "local", "1", "Build", "--board", "b", "--reason", ""],
    ["mv", "local", "1", "Build", "--request", "-"],
    ["retry", "local", "--board", "b"],
    ["retry", "local", "1", "Build", "--board", "b"],
    ["retry", "local", "x!", "--board", "b"],
    ["retry", "local", "1", "--board", "b", "--from-main", "--dry-run"],
  ];
  for (const argv of cases) {
    const r = await runTarget(argv, { cwd: TMP, machineFile: file });
    assert.equal(r.code, 2, `${argv.join(" ")}: ${r.out}${r.err}`);
    assert.equal(r.doc?.error?.code, "usage", `${argv.join(" ")}: ${r.out}`);
    assert.ok(r.doc.error.message.startsWith(`nexus transit target ${argv[0]}: `), r.doc.error.message);
    assert.ok(!r.out.includes(secret) && !r.err.includes(secret), r.out);
  }
  assert.deepEqual(fs.readdirSync(dir), [], "no usage error wrote anything");
});

test("2b4995a2 S14: a request for set, mv or retry is checked the same way: bad-request", async () => {
  const by = "ada via nexus transit target mv";
  const cases: [string, object, RegExp][] = [
    ["set", { board: "b", set: { a: "1" }, by, yes: true }, /unknown key "yes"; set takes board, set, reason, by/],
    ["set", { board: "b", set: { a: "1" } }, /by is required/],
    ["set", { board: "b", by }, /set must name at least one parameter/],
    ["set", { board: "b", set: {}, by }, /set must name at least one parameter/],
    ["set", { board: "b", set: { a: "1" }, by: "ada\nroot" }, /by may not hold a control character or a newline/],
    ["set", { board: "b", set: { a: "1" }, by: "a".repeat(201) }, /by may hold at most 200 characters/],
    ["set", { board: "b", set: { a: "1" }, by: " " }, /by must not be blank/],
    ["set", { board: "b", set: { a: "1" }, by, reason: " " }, /reason must not be blank/],
    ["mv", { board: "b", card: "x!", to: "Build", by }, /card: "x!" is not a crd_ id/],
    ["mv", { board: "b", to: "Build", by }, /card is required/],
    ["mv", { board: "b", card: "1", by }, /to is required/],
    ["mv", { board: "b", card: "1", to: "a\u0007", by }, /to: the stage may not hold a control character/],
    ["mv", { board: "b", card: "1", to: "a".repeat(201), by }, /to: the stage may hold at most 200 characters/],
    ["mv", { board: "b", card: "1", to: "Build", by, fromMain: true }, /unknown key "fromMain"/],
    ["mv", { board: "b", card: 1, to: "Build", by }, /card must be a string/],
    ["retry", { board: "b", card: "1", by, yes: "true" }, /yes must be true or false/],
    ["retry", { board: "b", card: "1", by, fromMain: true, dryRun: true }, /dryRun cannot preview fromMain/],
    ["status", { board: "b", by }, /unknown key "by"; status takes board/],
  ];
  const request = (verb: string, doc: object) => runTarget([verb, "local", "--request", "-"], { cwd: TMP, machineFile: plain.file, target: { stdin: Readable.from([JSON.stringify(doc)]) } });
  for (const [verb, doc, message] of cases) {
    const r = await request(verb, doc);
    assert.equal(r.code, 1, `${JSON.stringify(doc)}: ${r.out}`);
    assert.equal(r.doc.error.code, "bad-request", r.out);
    assert.match(r.doc.error.message, message);
  }
  for (const [verb, doc] of [["set", { board: "none", set: { a: "1" }, by }], ["mv", { board: "none", card: "1", to: "Build", by }], ["retry", { board: "none", card: "1", by, reason: "why" }]] as const) {
    assert.equal((await request(verb, doc)).doc.error.code, "no-board", "a well-formed request reaches the local target");
  }
});

test("requestJson sends only the keys given, and actorProblem takes one line of at most 200 characters", () => {
  assert.deepEqual(requestJson({ board: "b", card: "1", to: "Build", dryRun: true, by: "ada" }), { board: "b", card: "1", to: "Build", dryRun: true, by: "ada" });
  assert.deepEqual(requestJson({ board: "b", set: { a: "1" }, reason: "why", by: "ada" }), { board: "b", set: { a: "1" }, reason: "why", by: "ada" });
  assert.equal(actorProblem("a".repeat(MAX_ACTOR)), null);
  for (const bad of ["", " ", "a\tb", "a\u2028b", "a".repeat(MAX_ACTOR + 1)]) assert.notEqual(actorProblem(bad), null, JSON.stringify(bad));
});

test("a request on stdin is checked: unknown keys, a bad board, a command target, not JSON", async () => {
  const withStdin = (text: string, file = plain.file) => ({ cwd: TMP, machineFile: file, target: { stdin: Readable.from([text]) } });
  const cases: [string, string[], string][] = [
    ['{"board":"b","shell":"rm"}', ["status", "local", "--request", "-"], "bad-request"],
    ['{"board":7}', ["status", "local", "--request", "-"], "bad-request"],
    ['{"board":"../x"}', ["teardown", "local", "--request", "-"], "bad-request"],
    ['{"board":"b","preset":{"name":"/etc/demo"}}', ["provision", "local", "--request", "-"], "bad-request"],
    ['{"board":"b"}', ["provision", "local", "--request", "-"], "bad-request"],
    ["not json", ["status", "local", "--request", "-"], "bad-request"],
  ];
  for (const [text, argv, code] of cases) {
    const r = await runTarget(argv, withStdin(text));
    assert.equal(r.code, 1, `${text}: ${r.out}`);
    assert.equal(r.doc.error.code, code, `${text}: ${r.out}`);
  }
  // A well-formed request reaches the local target: here, a board it does not have.
  const ok = await runTarget(["status", "local", "--request", "-"], withStdin('{"board":"nothing-here"}'));
  assert.equal(ok.code, 1);
  assert.equal(ok.doc.error.code, "no-board");

  // A request is answered only by a local target, never forwarded again.
  const box = machine(BOX);
  const forwarded = await runTarget(["status", "box", "--request", "-"], withStdin('{"board":"b"}', box.file));
  assert.equal(forwarded.code, 1);
  assert.equal(forwarded.doc.error.code, "bad-request");
  assert.match(forwarded.doc.error.message, /command target/);
});

test("target is a transit command, and the usage holds a line for each verb", () => {
  assert.equal(hasTransitCommand("target"), true);
  for (const line of [
    "nexus transit target provision <target> --board <id> --preset <name>[@<version>]|<scope>/<name>@<version> [--set <name>=<value>]... [--operator] [--max-cards <n>|none] [--max-tokens <n>|none]",
    "nexus transit target set       <target> --board <id> --set <name>=<value>... [--reason <text>]",
    "nexus transit target mv        <target> <card> <stage>[.<track>] --board <id> [--yes] [--dry-run] [--reason <text>]",
    "nexus transit target retry     <target> <card> --board <id> [--yes] [--from-main | --dry-run] [--reason <text>]",
    "nexus transit target status    <target> --board <id>",
    "nexus transit target teardown  <target> --board <id>",
  ]) {
    assert.ok(TRANSIT_USAGE.includes(line), line);
  }
});

test("childEnv is the allowlist and the target's env, exactly", () => {
  assert.deepEqual(childEnv({ PATH: "/p", SECRET: "s", HOME: "/h" }, { X: "1" }), { PATH: "/p", HOME: "/h", X: "1" });
});

// ── S11: the targets file ───────────────────────────────────────────────────

test("without the file, local is the only target, with every default", () => {
  const m = machine();
  assert.equal(targetsFilePath({ NEXUS_TRANSIT_MACHINE_FILE: m.file }), m.targetsFile);
  assert.equal(targetsFilePath({}, m.file), m.targetsFile);
  const config = readTargets(m.targetsFile, "/home/test");
  assert.deepEqual([...config.targets.keys()], ["local"]);
  assert.deepEqual(config.targets.get("local"), {
    name: "local",
    type: "local",
    boardsDir: path.join(m.dir, "boards"),
    presets: null,
    scopes: null,
    programs: false,
    maxCapsules: null,
  });
});

test("each fault in the targets file refuses with bad-target-config, naming the file and the key", async () => {
  const cases: [string, RegExp][] = [
    ["targets: [unclosed\n", /does not parse as YAML/],
    ["targets:\n  far:\n    type: ssh\n", /targets\.far\.type: must be local or command, got "ssh"/],
    ["targets:\n  local:\n    type: local\n    boards: /x\n", /targets\.local\.boards: unknown key/],
    ["targets:\n  far:\n    type: command\n    command: \"ssh x\"\n", /targets\.far\.command: must be a non-empty list of strings/],
    ["targets:\n  far:\n    type: command\n    command: []\n", /targets\.far\.command: must be a non-empty list of strings/],
    ["targets:\n  Far_Box:\n    type: command\n    command: [ssh]\n", /targets\.Far_Box: the name must match/],
    ["targets:\n  local:\n    type: command\n    command: [ssh]\n", /targets\.local: local is this host's own target/],
    ["targets:\n  far:\n    type: command\n    command: [ssh]\n    env: { A: 1 }\n", /targets\.far\.env\.A: must be a literal string value/],
    ["targets:\n  far:\n    type: command\n    command: [ssh]\n    timeout_secs: 0\n", /targets\.far\.timeout_secs: must be a positive whole number/],
    ["targets:\n  local:\n    type: local\n    programs: yes please\n", /targets\.local\.programs: must be true or false/],
    ["other: 1\n", /other: unknown key; the only top-level key is targets/],
  ];
  for (const [text, message] of cases) {
    const m = machine(text);
    const r = await runTarget(["status", "local", "--board", "b"], { cwd: TMP, machineFile: m.file });
    assert.equal(r.code, 1, text);
    assert.equal(r.doc.error.code, "bad-target-config", `${text}: ${r.out}`);
    assert.ok(r.doc.error.message.startsWith(`${m.targetsFile}: `), r.doc.error.message);
    assert.match(r.doc.error.message, message);
  }
});

test("an unknown target refuses with unknown-target, listing the targets there are", async () => {
  const m = machine(BOX);
  const r = await runTarget(["status", "elsewhere", "--board", "b"], { cwd: TMP, machineFile: m.file });
  assert.equal(r.code, 1);
  assert.equal(r.doc.error.code, "unknown-target");
  assert.match(r.doc.error.message, /the targets are box, local$/);
});

test("paths resolve: ~/ under HOME, relative ones beside the file", () => {
  const m = machine("targets:\n  local:\n    type: local\n    boards_dir: ~/b\n    presets: lib\n    scopes: [murmur, acme, murmur]\n    max_capsules: 3\n");
  const local = readTargets(m.targetsFile, "/home/test").targets.get("local");
  assert.deepEqual(local, {
    name: "local",
    type: "local",
    boardsDir: "/home/test/b",
    presets: path.join(m.dir, "lib"),
    scopes: ["acme", "murmur"],
    programs: false,
    maxCapsules: "3",
  });
  const box = readTargets(machine(BOX).targetsFile).targets.get("box");
  assert.deepEqual(box, { name: "box", type: "command", command: [process.execPath, "-e", "process.exit(9)"], env: {}, timeoutSecs: 900 });
});

// c5c5ee06: a second `target provision` with the same id runs again exactly the capsule
// installs that did not finish the first time (the record's `unfinishedInstalls`, or, on an
// older record, the `install` items of its last provision), in preset order, and lists each
// in the document's `retried`. A retry that succeeds is a `changes` line and leaves the
// board ready; one that fails keeps the first provision's hand-over item; nothing unfinished
// runs nothing and writes nothing. Doctor's findings never choose a retry. Doctor answers
// from the stub mur, the pins and the daemon are faked.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { shellQuote } from "../src/transit/host/shell.js";
import { pinCapsuleArtifacts } from "../src/transit/presetPackage/command.js";
import type { BoundCapsule } from "../src/transit/readiness/index.js";
import type { HandOverItem } from "../src/transit/target/document.js";
import type { TargetRecord } from "../src/transit/target/record.js";
import { unfinishedInstallsOf } from "../src/transit/target/retry.js";
import { REFUSED_MISSING_ARTIFACT } from "./fixtures/murDoctorJson.js";
import { installMurStub } from "./support/murStub.js";
import { boardFingerprint, capsulePackage, fakeDaemon, runTarget, twoCapsulePackage, writePackage } from "./support/targetLibrary.js";

const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-target-retry-")));
const MACHINE_DIR = path.join(TMP, "machine");
fs.mkdirSync(MACHINE_DIR);
const MACHINE_FILE = path.join(MACHINE_DIR, "machine.sqlite");
const ORIGINAL_MACHINE = process.env.NEXUS_TRANSIT_MACHINE_FILE;
process.env.NEXUS_TRANSIT_MACHINE_FILE = MACHINE_FILE;
const LIBRARY = path.join(TMP, "lib");
writePackage(LIBRARY, "two", twoCapsulePackage("two"));
writePackage(LIBRARY, "scoped", capsulePackage("scoped", ["acme/tool-x@0.1.0", "murmur/tool-read@0.3.0"]));
// A manifest not named murmur.yaml: no install command can run for it.
const odd = capsulePackage("odd", ["murmur/tool-read@0.3.0"]);
odd["capsules/agent/agent.yaml"] = odd["capsules/agent/murmur.yaml"];
delete odd["capsules/agent/murmur.yaml"];
odd["preset.yaml"] = (odd["preset.yaml"] as string).replace("capsules/agent/murmur.yaml", "capsules/agent/agent.yaml");
writePackage(LIBRARY, "odd", odd);
const stub = installMurStub();
after(() => {
  stub.restore();
  if (ORIGINAL_MACHINE === undefined) delete process.env.NEXUS_TRANSIT_MACHINE_FILE;
  else process.env.NEXUS_TRANSIT_MACHINE_FILE = ORIGINAL_MACHINE;
  fs.rmSync(TMP, { recursive: true, force: true });
});

const HOST = "host-retry";
const E_REG_006 = "error[E-REG-006]: could not look up murmur/tool-read: rate limit exceeded for anonymous requests";
const E_REG_018 =
  "Resolving acme/tool-x@0.1.0\nerror[E-REG-018]: acme/tool-x@0.1.0 cannot be fetched: the scope 'acme' is not allowed, and only the global config can allow it\n  hint: mur config set -g registry.scopes.allow acme,murmur\n";

const project = (board: string) => path.join(MACHINE_DIR, "boards", board);
const capsuleDir = (board: string, name: string) => path.join(project(board), ".nexus", "transit", "capsules", name);
const BUILD_LABEL = "manifest .nexus/transit/capsules/build/murmur.yaml";
const record = (board: string): TargetRecord => JSON.parse(fs.readFileSync(path.join(project(board), ".nexus", "transit", "board", "target.json"), "utf8"));

/** An io whose installs fail in a Build folder while `state.failBuild`, and everywhere while `state.failAll` (with `state.stderr`). */
function ioWith(opts: { allowed?: string[] | "*" | null } = {}) {
  const daemon = fakeDaemon(6100);
  const calls: [string[], string | undefined][] = [];
  const state = { failBuild: true, failAll: false, stderr: E_REG_006, allowed: opts.allowed ?? ("*" as string[] | "*" | null) };
  return {
    daemon,
    calls,
    state,
    io: {
      cwd: TMP,
      machineFile: MACHINE_FILE,
      presetLibrary: LIBRARY,
      hostName: HOST,
      presetInstall: {
        run: async (argv: string[], cwd?: string) => {
          calls.push([argv, cwd]);
          const fail = state.failAll || (state.failBuild && cwd !== undefined && path.basename(cwd) === "build");
          return fail ? { exit: 1, stdout: "", stderr: state.stderr } : { exit: 0, stdout: "", stderr: "" };
        },
      },
      target: { ...daemon.io, allowedScopes: async () => state.allowed },
    },
  };
}

const kinds = (handOver: HandOverItem[]) => handOver.map((h) => ({ kind: h.kind, code: h.code, subject: h.subject, command: h.command }));

test("S1: a failed install is retried by the second run, which makes the board ready; a third run does nothing", async () => {
  const { io, calls, state } = ioWith();
  const argv = ["provision", "local", "--board", "r-1", "--preset", "two"];
  const buildDir = capsuleDir("r-1", "build");
  const buildItem = { kind: "install", code: "E-REG-006", subject: BUILD_LABEL, command: `cd ${shellQuote([buildDir])} && mur install --frozen` };

  const first = await runTarget(argv, io);
  assert.equal(first.code, 0, first.out + first.err);
  assert.equal(first.doc.state, "needs-person");
  assert.deepEqual(kinds(first.doc.handOver), [buildItem]);
  assert.deepEqual(first.doc.retried, []);
  assert.equal(calls.length, 2, "Plan and Build installed");
  assert.deepEqual(record("r-1").unfinishedInstalls, [{ key: `manifest:${path.join(buildDir, "murmur.yaml")}`, label: BUILD_LABEL, status: "failed" }]);

  state.failBuild = false;
  const second = await runTarget(argv, io);
  assert.equal(second.code, 0, second.out + second.err);
  assert.deepEqual(calls.slice(2), [[["mur", "install", "--frozen"], buildDir]], "only Build ran again");
  assert.deepEqual(second.doc.changes, [`pinned the artifacts of ${BUILD_LABEL} (mur install --frozen) on retry`]);
  assert.deepEqual(second.doc.retried, [{ step: "install", subject: BUILD_LABEL, what: "mur install --frozen", result: "done", detail: null }]);
  assert.deepEqual(second.doc.handOver, []);
  assert.equal(second.doc.state, "ready");
  assert.deepEqual(record("r-1").unfinishedInstalls, []);
  assert.deepEqual(Object.keys(second.doc).slice(Object.keys(second.doc).indexOf("changes"), Object.keys(second.doc).indexOf("changes") + 4), ["changes", "retried", "card", "daemon"]);

  const before = boardFingerprint(project("r-1"));
  const third = await runTarget(argv, io);
  assert.equal(third.code, 0, third.out + third.err);
  assert.equal(calls.length, 3, "no install ran");
  assert.deepEqual(third.doc.changes, []);
  assert.deepEqual(third.doc.retried, []);
  assert.equal(third.doc.state, "ready");
  assert.deepEqual(boardFingerprint(project("r-1")), before, "no file was written");
});

test("S2: an install that fails again keeps its hand-over item, and status shows it", async () => {
  const { io, calls } = ioWith();
  const argv = ["provision", "local", "--board", "r-2", "--preset", "two"];
  const first = await runTarget(argv, io);
  assert.equal(first.code, 0, first.out + first.err);

  const second = await runTarget(argv, io);
  assert.equal(second.code, 0, second.out + second.err);
  assert.deepEqual(calls.slice(2), [[["mur", "install", "--frozen"], capsuleDir("r-2", "build")]]);
  assert.deepEqual(second.doc.retried, [{ step: "install", subject: BUILD_LABEL, what: "mur install --frozen", result: "failed", detail: E_REG_006 }]);
  assert.deepEqual(second.doc.changes, []);
  assert.equal(second.doc.state, "needs-person");
  assert.deepEqual(second.doc.handOver, first.doc.handOver);
  assert.equal(record("r-2").unfinishedInstalls!.length, 1);

  const status = await runTarget(["status", "local", "--board", "r-2"], io);
  assert.equal(status.code, 0, status.out + status.err);
  assert.deepEqual(kinds(status.doc.handOver), kinds(first.doc.handOver));
  assert.deepEqual(kinds(status.doc.lastProvision.handOver), kinds(first.doc.handOver));
  assert.deepEqual(status.doc.retried, []);
});

test("S3: when every install finished, a second run installs nothing and writes nothing", async () => {
  const { io, calls, state } = ioWith();
  state.failBuild = false;
  const argv = ["provision", "local", "--board", "r-3", "--preset", "two"];
  const first = await runTarget(argv, io);
  assert.equal(first.code, 0, first.out + first.err);
  assert.equal(first.doc.state, "ready");
  assert.deepEqual(record("r-3").unfinishedInstalls, []);
  const before = boardFingerprint(project("r-3"));

  const second = await runTarget(argv, io);
  assert.equal(second.code, 0, second.out + second.err);
  assert.equal(calls.length, 2);
  assert.deepEqual(second.doc.changes, []);
  assert.deepEqual(second.doc.retried, []);
  assert.deepEqual(boardFingerprint(project("r-3")), before);
});

test("S4: a doctor refusal alone retries nothing", async () => {
  const { io, calls, state } = ioWith();
  state.failBuild = false;
  stub.setDoctor("*", { exit: 1, stdout: `${REFUSED_MISSING_ARTIFACT}\n` });
  try {
    const argv = ["provision", "local", "--board", "r-4", "--preset", "two"];
    const first = await runTarget(argv, io);
    assert.equal(first.code, 0, first.out + first.err);
    assert.equal(first.doc.state, "needs-person");
    assert.ok(first.doc.handOver.length > 0 && first.doc.handOver.every((h: HandOverItem) => h.kind === "readiness"), JSON.stringify(first.doc.handOver));
    const before = boardFingerprint(project("r-4"));

    const second = await runTarget(argv, io);
    assert.equal(second.code, 0, second.out + second.err);
    assert.equal(calls.length, 2, "no install ran");
    assert.deepEqual(second.doc.retried, []);
    assert.deepEqual(second.doc.changes, []);
    assert.deepEqual(kinds(second.doc.handOver), kinds(first.doc.handOver));
    assert.deepEqual(boardFingerprint(project("r-4")), before);
  } finally {
    stub.setDoctor("*", { exit: 0, stdout: `${JSON.stringify({ verdict: "ready", exit_code: 0, checks_passed: 1, errors: 0, warnings: 0, findings: [] })}\n` });
  }
});

test("S5: an install refused for a scope stays a scope item when retried, and finishes once mur allows it", async () => {
  const { io, calls, state } = ioWith({ allowed: ["murmur"] });
  state.failAll = true;
  state.stderr = E_REG_018;
  const argv = ["provision", "local", "--board", "r-5", "--preset", "scoped"];
  const scopeItem = { kind: "scope", code: "E-REG-018", subject: "acme", command: "mur config set -g registry.scopes.allow acme,murmur" };
  const label = "manifest .nexus/transit/capsules/agent/murmur.yaml";

  const first = await runTarget(argv, io);
  assert.equal(first.code, 0, first.out + first.err);
  assert.deepEqual(kinds(first.doc.handOver), [scopeItem]);
  assert.deepEqual(record("r-5").unfinishedInstalls!.map((u) => u.status), ["failed"]);

  const second = await runTarget(argv, io);
  assert.equal(second.code, 0, second.out + second.err);
  assert.equal(calls.length, 2);
  assert.equal(second.doc.retried.length, 1);
  assert.equal(second.doc.retried[0].result, "failed");
  assert.equal(second.doc.retried[0].subject, label);
  assert.deepEqual(kinds(second.doc.handOver), [scopeItem]);
  assert.equal(second.doc.state, "needs-person");

  state.allowed = ["acme", "murmur"];
  state.failAll = false;
  const third = await runTarget(argv, io);
  assert.equal(third.code, 0, third.out + third.err);
  assert.equal(calls.length, 3);
  assert.deepEqual(third.doc.retried, [{ step: "install", subject: label, what: "mur install", result: "done", detail: null }]);
  assert.deepEqual(third.doc.changes, [`pinned the artifacts of ${label} (mur install) on retry`]);
  assert.equal(third.doc.state, "ready");
});

test("S6: a capsule no install command can run for is never run, and stays handed over", async () => {
  const { io, calls } = ioWith();
  const argv = ["provision", "local", "--board", "r-6", "--preset", "odd"];
  const label = "manifest .nexus/transit/capsules/agent/agent.yaml";
  const first = await runTarget(argv, io);
  assert.equal(first.code, 0, first.out + first.err);
  assert.equal(first.doc.state, "needs-person");
  assert.deepEqual(kinds(first.doc.handOver), [{ kind: "install", code: null, subject: label, command: null }]);
  assert.deepEqual(record("r-6").unfinishedInstalls!.map((u) => [u.label, u.status]), [[label, "to-do"]]);

  const second = await runTarget(argv, io);
  assert.equal(second.code, 0, second.out + second.err);
  assert.equal(calls.length, 0, "no install ran on either run");
  assert.deepEqual(second.doc.retried, []);
  assert.deepEqual(second.doc.changes, []);
  assert.equal(second.doc.state, "needs-person");
  assert.deepEqual(second.doc.handOver, first.doc.handOver);
  assert.deepEqual(record("r-6").unfinishedInstalls!.map((u) => u.status), ["to-do"]);
});

test("S7: a record without unfinishedInstalls is read from its last provision's install items", async () => {
  const { io, calls, state } = ioWith();
  const argv = ["provision", "local", "--board", "r-7", "--preset", "two"];
  const first = await runTarget(argv, io);
  assert.equal(first.code, 0, first.out + first.err);
  const file = path.join(project("r-7"), ".nexus", "transit", "board", "target.json");
  const older = record("r-7");
  delete older.unfinishedInstalls;
  fs.writeFileSync(file, `${JSON.stringify(older, null, 2)}\n`);

  state.failBuild = false;
  const second = await runTarget(argv, io);
  assert.equal(second.code, 0, second.out + second.err);
  assert.deepEqual(calls.slice(2), [[["mur", "install", "--frozen"], capsuleDir("r-7", "build")]]);
  assert.deepEqual(second.doc.retried.map((r: any) => r.result), ["done"]);
  assert.equal(second.doc.state, "ready");
  assert.deepEqual(record("r-7").unfinishedInstalls, []);
});

test("S8: a first provision, status and teardown give retried: []", async () => {
  const { io, state } = ioWith();
  state.failBuild = false;
  const first = await runTarget(["provision", "local", "--board", "r-8", "--preset", "two"], io);
  assert.equal(first.code, 0, first.out + first.err);
  assert.deepEqual(first.doc.retried, []);
  const status = await runTarget(["status", "local", "--board", "r-8"], io);
  assert.deepEqual(status.doc.retried, []);
  const down = await runTarget(["teardown", "local", "--board", "r-8"], io);
  assert.equal(down.code, 0, down.out + down.err);
  assert.deepEqual(down.doc.retried, []);
});

// ── unfinishedInstallsOf ───────────────────────────────────────────────────

function capsule(name: string): BoundCapsule {
  return { key: `manifest:/p/${name}/murmur.yaml`, kind: "manifest", label: `manifest ${name}/murmur.yaml`, path: `/p/${name}/murmur.yaml`, dir: `/p/${name}`, addresses: [] } as unknown as BoundCapsule;
}

function recordWith(extra: Partial<TargetRecord>): TargetRecord {
  return {
    schema: 1,
    board: "b",
    boardId: "id",
    state: "provisioned",
    preset: { name: "p", version: null },
    presetFile: "/p/preset.yaml",
    valueDigests: {},
    parameters: [],
    operator: null,
    daemonPid: null,
    createdAt: 0,
    archivedAt: null,
    lastProvision: { at: 0, readiness: null, handOver: [] },
    ...extra,
  };
}

const installItem = (subject: string, command: string | null): HandOverItem => ({ kind: "install", code: null, subject, why: "w", command, runOn: "h" });

test("unfinishedInstallsOf: a recorded list, in capsule order, without capsules no longer bound", () => {
  const a = capsule("a");
  const b = capsule("b");
  const r = recordWith({
    unfinishedInstalls: [
      { key: b.key, label: b.label, status: "to-do" },
      { key: "manifest:/gone/murmur.yaml", label: "manifest gone/murmur.yaml", status: "failed" },
      { key: a.key, label: a.label, status: "failed" },
    ],
    lastProvision: { at: 0, readiness: null, handOver: [installItem(b.label, "x")] },
  });
  assert.deepEqual(unfinishedInstallsOf(r, [a, b]), [
    { key: a.key, label: a.label, status: "failed" },
    { key: b.key, label: b.label, status: "to-do" },
  ]);
  assert.deepEqual(unfinishedInstallsOf(recordWith({ unfinishedInstalls: [] }), [a, b]), []);
});

test("unfinishedInstallsOf: an older record's install items, failed with a command and to-do without", () => {
  const a = capsule("a");
  const b = capsule("b");
  const c = capsule("c");
  const r = recordWith({
    lastProvision: {
      at: 0,
      readiness: null,
      handOver: [
        installItem(b.label, null),
        { kind: "readiness", code: "E-RUN-008", subject: a.label, why: "w", command: "mur install", runOn: "h" },
        installItem(a.label, "cd /p/a && mur install --frozen"),
        installItem("manifest gone/murmur.yaml", "x"),
      ],
    },
  });
  assert.deepEqual(unfinishedInstallsOf(r, [a, b, c]), [
    { key: a.key, label: a.label, status: "failed" },
    { key: b.key, label: b.label, status: "to-do" },
  ]);
});

// ── pinCapsuleArtifacts ────────────────────────────────────────────────────

test("pinCapsuleArtifacts: done, failed with codes and refused scopes, and to-do", async () => {
  const dir = fs.mkdtempSync(path.join(TMP, "pin-"));
  fs.writeFileSync(path.join(dir, "murmur.yaml"), "name: x\n");
  fs.writeFileSync(path.join(dir, "murmur.lock"), "");
  const c: BoundCapsule = { key: `manifest:${dir}/murmur.yaml`, kind: "manifest", label: "manifest x/murmur.yaml", path: path.join(dir, "murmur.yaml"), dir, addresses: [] } as unknown as BoundCapsule;
  const seen: [string[], string | undefined][] = [];

  const done = await pinCapsuleArtifacts(c, async (argv, cwd) => {
    seen.push([argv, cwd]);
    return { exit: 0, stdout: "", stderr: "" };
  });
  assert.deepEqual(done, { key: c.key, label: c.label, what: "mur install --frozen", status: "done", detail: null, command: null, cwd: null, codes: [], refusedScopes: [], errorLine: null, exit: null });
  assert.deepEqual(seen, [[["mur", "install", "--frozen"], dir]]);

  const failed = await pinCapsuleArtifacts(c, async () => ({ exit: 1, stdout: "", stderr: E_REG_018 }));
  assert.equal(failed.status, "failed");
  const errorLine = "error[E-REG-018]: acme/tool-x@0.1.0 cannot be fetched: the scope 'acme' is not allowed, and only the global config can allow it";
  assert.equal(failed.detail, errorLine);
  assert.equal(failed.errorLine, errorLine);
  assert.equal(failed.exit, 1);
  assert.deepEqual(failed.command, ["mur", "install", "--frozen"]);
  assert.equal(failed.cwd, dir);
  assert.deepEqual(failed.codes, ["E-REG-018"]);
  assert.deepEqual(failed.refusedScopes, ["acme"]);
  assert.equal(failed.key, c.key);

  const toDo = await pinCapsuleArtifacts({ ...c, dir: null } as unknown as BoundCapsule, async () => {
    throw new Error("must not run");
  });
  assert.equal(toDo.status, "to-do");
  assert.equal(toDo.detail, "mur install reads only a murmur.yaml, and this manifest has another name");
  assert.equal(toDo.command, null);
});

// The inbox (acff45f7): a program that is not the shell asks a window for a trigger by
// writing one JSON file into `.nexus/<words>/inbox/`, and the window answers as `nexus
// <word>` would. Every add waits for a person's approval; nothing outside the folder is
// read, written, renamed or removed, whatever is swapped in.
import { test, describe, before } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import type { TriggerBoardDeps } from "../src/triggers/board.js";
import { runTriggerCli } from "../src/triggers/cli.js";
import { INBOX_LIMITS, INBOX_RUNNER_ID } from "../src/triggers/inbox.js";
import { procFdUsable } from "../src/triggers/pinnedFolder.js";
import type { TriggerRecord } from "../src/triggers/record.js";
import { TriggerFolderRefused } from "../src/triggers/store.js";
import * as words from "../src/triggers/words.js";
import {
  FakeClock,
  folderInbox,
  folderWindow,
  inboxDir,
  openStore,
  readAnswer,
  readTrigger,
  surfaceText,
  tempFolder,
  triggerFile,
  writeRequest,
  type InboxAnswer,
} from "./support/triggers.js";

const RID = "f0f0f0f0f0f0f0f0";
const RID2 = "0123456789abcdef";
const fdHalf = process.platform === "linux" ? {} : { skip: "/proc/self/fd is Linux only" };

/** A bare inbox over a fresh store of `dir` (no window). */
function bareInbox(dir: string, options: Parameters<typeof folderInbox>[3] = {}, clock = new FakeClock()) {
  const store = openStore(dir);
  return { store, clock, inbox: folderInbox(dir, store, clock, options) };
}

/** Writes `body` as RID into a fresh folder, polls once, and returns the answer and folder. */
async function ask(body: string | Buffer | object, options: { dir?: string; board?: TriggerBoardDeps; clock?: FakeClock } = {}) {
  const dir = options.dir ?? tempFolder();
  const { store, inbox } = bareInbox(dir, options.board ? { board: options.board } : {}, options.clock);
  writeRequest(dir, RID, body);
  await inbox.poll();
  store.close();
  return { dir, answer: readAnswer(dir, RID) };
}

function cliIo(cwd: string, clock: FakeClock, board?: TriggerBoardDeps) {
  let out = "";
  let err = "";
  return {
    io: { cwd, stdout: { write: (t: string) => (out += t) }, stderr: { write: (t: string) => (err += t) }, interactive: false, now: clock.now, ...(board ? { board } : {}) },
    answer: (exit: number): Omit<InboxAnswer, "v"> => ({ exit, out: lines(out), err: lines(err) }),
  };
}

function lines(text: string): string[] {
  return text === "" ? [] : text.replace(/\n$/, "").split("\n");
}

/** Every file name under the inbox, sorted. */
function inboxNames(dir: string): string[] {
  return fs.existsSync(inboxDir(dir)) ? fs.readdirSync(inboxDir(dir)).sort() : [];
}

function triggerFiles(dir: string): string[] {
  const folder = path.join(dir, words.TRIGGER_DIR);
  return fs.existsSync(folder) ? fs.readdirSync(folder).filter((n) => /^t\d+\.toml$/.test(n)) : [];
}

describe("S1: a structured add is answered and waits for approval", () => {
  test("the answer, no leftovers, an unsealed request by inbox, the approval block, and no check until approved", async () => {
    const dir = tempFolder();
    const w = folderWindow(dir);
    const inbox = folderInbox(dir, w.store, w.clock);
    fs.mkdirSync(inboxDir(dir), { recursive: true });
    const tmp = path.join(inboxDir(dir), `${RID}.tmp`);
    fs.writeFileSync(tmp, JSON.stringify({ v: 1, op: "add", until: `test -f ${dir}/done`, every: "1s", label: "done file" }));
    fs.renameSync(tmp, path.join(inboxDir(dir), `${RID}.json`));
    await inbox.poll();

    assert.equal(fs.readFileSync(path.join(inboxDir(dir), `${RID}.answer.json`), "utf8"), JSON.stringify({ v: 1, exit: 0, out: [words.requestedInFolder("t1", dir)], err: [] }) + "\n");
    assert.deepEqual(inboxNames(dir), [`${RID}.answer.json`]);
    const t1 = readTrigger(dir, "t1");
    assert.equal(t1.record.state, "awaiting-approval");
    assert.equal(t1.record.origin, "capsule");
    assert.equal(t1.approval, null);
    assert.ok(!fs.readFileSync(triggerFile(dir, "t1"), "utf8").includes("[approval]"));
    assert.deepEqual(t1.record.history.map((h) => [h.event, h.by]), [["requested", INBOX_RUNNER_ID]]);

    await w.clock.advance(1_000);
    assert.ok(surfaceText(w.calls).includes(words.approvalTitle("t1")), surfaceText(w.calls).join("\n"));
    await w.clock.advance(60_000);
    assert.equal(w.checks.calls.length, 0, "nothing runs before approval");
    const approved = w.set.approve("t1");
    assert.ok(!("refused" in approved), JSON.stringify(approved));
    await w.clock.advance(3_000);
    assert.ok(w.checks.calls.length > 0, "checks run once approved");
    assert.equal(w.checks.calls[0].command, `test -f ${dir}/done`);
    w.stop();
  });
});

/** A record with its times zeroed and its folder written `<dir>`, for comparing adds made in different folders. */
function normalized(record: TriggerRecord, dir: string): unknown {
  const r = JSON.parse(JSON.stringify(record).split(dir).join("<dir>")) as TriggerRecord;
  r.createdAt = 0;
  r.lifetime.deadlineAt = 0;
  for (const h of r.history) h.at = 0;
  return r;
}

function normalizedAnswer(answer: Omit<InboxAnswer, "v"> | InboxAnswer | null, dir: string): unknown {
  assert.ok(answer);
  return JSON.parse(JSON.stringify({ exit: answer.exit, out: answer.out, err: answer.err }).split(dir).join("<dir>"));
}

const fakeBoard: TriggerBoardDeps = {
  user: () => "ann",
  resolve: async (req) => ({ project: req.project, presetFile: path.join(req.project, ".nexus/transit/preset.yaml"), card: { cardId: "crd_4", number: 4, title: "Fix login" }, event: null }),
  read: async () => ({ kind: "busy" }),
  record: async () => ({ ok: false, message: "not here" }),
};

/** The three ways in, each in its own fresh folder: the records and answers. */
async function threeWays(structured: Record<string, unknown>, argv: string[], board?: TriggerBoardDeps) {
  const s = await ask({ v: 1, ...structured }, { board });
  const a = await ask({ v: 1, argv }, { board });
  const cliDir = tempFolder();
  const c = cliIo(cliDir, new FakeClock(), board);
  const exit = await runTriggerCli(["-w", cliDir, ...argv], c.io);
  return {
    s: { dir: s.dir, answer: s.answer },
    a: { dir: a.dir, answer: a.answer },
    c: { dir: cliDir, answer: c.answer(exit) },
  };
}

describe("S2: the structured form, its argv twin and the shell write equal records", () => {
  const cases: { name: string; structured: Record<string, unknown>; argv: string[]; board?: boolean }[] = [
    {
      name: "a command add with scope and wake",
      structured: { op: "add", until: "test -f /tmp/x", every: "5s", for: "10m", label: "x file", scope: "session", wake: "look at x" },
      argv: ["add", "--every", "5s", "--for", "10m", "--label", "x file", "--scope", "session", "--wake", "look at x", "--", "test -f /tmp/x"],
    },
    { name: "a clock every add", structured: { op: "add", every: "5m", label: "tick" }, argv: ["add", "--every", "5m", "--label", "tick"] },
    { name: "an --at add", structured: { op: "add", at: "+2h", wake: "go" }, argv: ["add", "--at", "+2h", "--wake", "go"] },
    { name: "a board card + reaches add", structured: { op: "add", card: "4", reaches: "Review", every: "1m" }, argv: ["add", "--card", "4", "--reaches", "Review", "--every", "1m"], board: true },
  ];
  for (const c of cases) {
    test(c.name, async () => {
      const ways = await threeWays(c.structured, c.argv, c.board ? fakeBoard : undefined);
      for (const [name, way] of Object.entries(ways)) assert.equal(way.answer?.exit, 0, `${name}: ${JSON.stringify(way.answer)}`);
      const s = normalized(readTrigger(ways.s.dir, "t1").record, ways.s.dir);
      const a = normalized(readTrigger(ways.a.dir, "t1").record, ways.a.dir);
      const cli = readTrigger(ways.c.dir, "t1").record;
      assert.equal(cli.history[0].by, "cli");
      assert.equal((s as TriggerRecord).history[0].by, "inbox");
      cli.history[0].by = "inbox";
      assert.deepEqual(s, a);
      assert.deepEqual(s, normalized(cli, ways.c.dir));
      assert.deepEqual(normalizedAnswer(ways.s.answer, ways.s.dir), normalizedAnswer(ways.a.answer, ways.a.dir));
      assert.deepEqual(normalizedAnswer(ways.s.answer, ways.s.dir), normalizedAnswer(ways.c.answer, ways.c.dir));
    });
  }
});

describe("S3: --project is left out", () => {
  test("structured project is an unknown field; argv --project answers projectNotFromInbox; nothing written, resolve never called", async () => {
    let resolves = 0;
    const board: TriggerBoardDeps = { ...fakeBoard, resolve: async (req) => (resolves++, fakeBoard.resolve(req)) };
    const structured = await ask({ v: 1, op: "add", project: "/x", card: "4", reaches: "Review" }, { board });
    assert.deepEqual(structured.answer, { v: 1, exit: 2, out: [], err: [words.malformedRequest("unknown field project")] });
    assert.deepEqual(triggerFiles(structured.dir), []);
    for (const argv of [
      ["add", "--project", "/x", "--card", "4", "--reaches", "Review"],
      ["add", "--project=/x", "--card", "4", "--reaches", "Review"],
      ["add", "--project", "/x", "--until", "true"],
    ]) {
      const r = await ask({ v: 1, argv }, { board });
      assert.deepEqual(r.answer, { v: 1, exit: 2, out: [], err: [words.projectNotFromInbox()] }, argv.join(" "));
      assert.deepEqual(triggerFiles(r.dir), []);
    }
    // A --project after `--` is part of the command, and a label may say --project.
    const inCommand = await ask({ v: 1, argv: ["add", "--label", "--project", "--", "echo", "--project"] }, { board });
    assert.equal(inCommand.answer?.exit, 0, JSON.stringify(inCommand.answer));
    assert.equal(readTrigger(inCommand.dir, "t1").record.label, "--project");
    assert.equal(resolves, 0);
  });

  test("-w is the parser's unknown option", async () => {
    const r = await ask({ v: 1, argv: ["add", "-w", "/x", "--until", "true"] });
    assert.equal(r.answer?.exit, 2);
    assert.equal(r.answer?.err[0], words.usageUnknownOption("-w"));
    assert.deepEqual(triggerFiles(r.dir), []);
  });
});

describe("S4: limits answer as the shell does", () => {
  const long = "x".repeat(81);
  const cases: { name: string; structured: Record<string, unknown>; argv: string[] }[] = [
    { name: "label 81 chars", structured: { op: "add", until: "true", label: long }, argv: ["add", "--label", long, "--until", "true"] },
    { name: "every 0s with a command", structured: { op: "add", until: "true", every: "0s" }, argv: ["add", "--every", "0s", "--until", "true"] },
    { name: "every 2h with a command", structured: { op: "add", until: "true", every: "2h" }, argv: ["add", "--every", "2h", "--until", "true"] },
    { name: "for 25h", structured: { op: "add", until: "true", for: "25h" }, argv: ["add", "--for", "25h", "--until", "true"] },
    { name: "a 4001-byte command", structured: { op: "add", until: "y".repeat(4001) }, argv: ["add", "--until", "y".repeat(4001)] },
  ];
  for (const c of cases) {
    test(c.name, async () => {
      const ways = await threeWays(c.structured, c.argv);
      assert.notEqual(ways.s.answer?.exit, 0);
      assert.deepEqual(normalizedAnswer(ways.s.answer, ways.s.dir), normalizedAnswer(ways.a.answer, ways.a.dir));
      assert.deepEqual(normalizedAnswer(ways.s.answer, ways.s.dir), normalizedAnswer(ways.c.answer, ways.c.dir));
      for (const way of Object.values(ways)) assert.deepEqual(triggerFiles(way.dir), []);
    });
  }

  test("a 5th request while 4 await approval", async () => {
    const answers: unknown[] = [];
    for (const way of ["structured", "argv", "cli"] as const) {
      const dir = tempFolder();
      const clock = new FakeClock();
      for (let i = 0; i < 4; i++) assert.equal(await runTriggerCli(["add", "--until", "true", "-w", dir], cliIo(dir, clock).io), 0);
      if (way === "cli") {
        const c = cliIo(dir, clock);
        answers.push(normalizedAnswer(c.answer(await runTriggerCli(["add", "--until", "true", "-w", dir], c.io)), dir));
      } else {
        const body = way === "structured" ? { v: 1, op: "add", until: "true" } : { v: 1, argv: ["add", "--until", "true"] };
        answers.push(normalizedAnswer((await ask(body, { dir, clock })).answer, dir));
      }
      assert.equal(triggerFiles(dir).length, 4);
    }
    assert.deepEqual(answers[0], { exit: 1, out: [], err: [words.awaitingLimit(4)] });
    assert.deepEqual(answers[1], answers[0]);
    assert.deepEqual(answers[2], answers[0]);
  });

  test("a 16385-byte request is removed with no answer and no trigger", async () => {
    const json = JSON.stringify({ v: 1, op: "add", until: "true" });
    const body = json + " ".repeat(INBOX_LIMITS.requestMaxBytes + 1 - json.length);
    assert.equal(Buffer.byteLength(body), 16385);
    const { dir, answer } = await ask(body);
    assert.equal(answer, null);
    assert.deepEqual(inboxNames(dir), []);
    assert.deepEqual(triggerFiles(dir), []);
    // Exactly at the limit it is read.
    const ok = await ask(json + " ".repeat(INBOX_LIMITS.requestMaxBytes - json.length));
    assert.equal(ok.answer?.exit, 0);
  });
});

describe("S5: approval", () => {
  test("a hand edit to waiting is not claimed and lists as changed", async () => {
    const dir = tempFolder();
    const w = folderWindow(dir);
    const inbox = folderInbox(dir, w.store, w.clock);
    writeRequest(dir, RID, { v: 1, op: "add", until: "true", every: "1s" });
    await inbox.poll();
    const file = triggerFile(dir, "t1");
    fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace(`state = "awaiting-approval"`, `state = "waiting"`));
    await w.clock.advance(10_000);
    assert.equal(w.checks.calls.length, 0);
    assert.equal(readTrigger(dir, "t1").record.history.some((h) => h.event === "claimed"), false);
    const line = (await w.console.run({ text: "list" }, "person")).out[0];
    assert.ok(line.endsWith(words.changedOutside("t1")), line);
    w.stop();
  });

  test("cancel: without yes exit 1 and nothing changes; with yes, cancelled by inbox", async () => {
    const dir = tempFolder();
    const clock = new FakeClock();
    assert.equal(await runTriggerCli(["add", "--label", "deploy", "--until", "true", "-w", dir], cliIo(dir, clock).io), 0);
    const before = fs.readFileSync(triggerFile(dir, "t1"));
    const no = await ask({ v: 1, op: "cancel", id: "t1" }, { dir, clock });
    assert.deepEqual(no.answer, { v: 1, exit: 1, out: [], err: [words.cancelNeedsYes("t1", "deploy")] });
    assert.deepEqual(fs.readFileSync(triggerFile(dir, "t1")), before);
    const yes = await ask({ v: 1, op: "cancel", id: "t1", yes: true }, { dir, clock });
    assert.deepEqual(yes.answer, { v: 1, exit: 0, out: [words.cancelledLine("t1", "deploy")], err: [] });
    const t1 = readTrigger(dir, "t1").record;
    assert.equal(t1.state, "cancelled");
    assert.equal(t1.history.at(-1)?.by, INBOX_RUNNER_ID);
    // yes: false is a cancel without yes.
    const again = await ask({ v: 1, op: "cancel", id: "t1", yes: false }, { dir, clock });
    assert.deepEqual(again.answer, { v: 1, exit: 1, out: [], err: [words.alreadyEnded("t1", "cancelled")] });
  });

  test("list and show answer as the shell does", async () => {
    const dir = tempFolder();
    const clock = new FakeClock();
    const none = await ask({ v: 1, op: "list" }, { dir, clock });
    assert.deepEqual(none.answer, { v: 1, exit: 0, out: [words.noTriggersIn(dir)], err: [] });
    assert.equal(await runTriggerCli(["add", "--label", "deploy", "--until", "true", "-w", dir], cliIo(dir, clock).io), 0);
    for (const [body, argv] of [
      [{ v: 1, op: "list" }, ["list"]],
      [{ v: 1, op: "show", id: "t1" }, ["show", "t1"]],
      [{ v: 1, op: "show", id: "t9" }, ["show", "t9"]],
    ] as const) {
      const c = cliIo(dir, clock);
      const cli = c.answer(await runTriggerCli([...argv, "-w", dir], c.io));
      const got = await ask(body, { dir, clock });
      assert.deepEqual(got.answer, { v: 1, ...cli }, argv.join(" "));
    }
  });

  test("argv approve and renew answer exit 2 with where to do them; a structured approve is an unknown op", async () => {
    const approve = await ask({ v: 1, argv: ["approve", "t1"] });
    assert.deepEqual(approve.answer, { v: 1, exit: 2, out: [], err: [words.approveInWindow("t1")] });
    const renew = await ask({ v: 1, argv: ["renew", "t1"] });
    assert.deepEqual(renew.answer, { v: 1, exit: 2, out: [], err: [words.renewInWindow("t1")] });
    const refuse = await ask({ v: 1, argv: ["refuse", "t1"] });
    assert.deepEqual(refuse.answer, { v: 1, exit: 2, out: [], err: [words.refuseInWindow("t1")] });
    const structured = await ask({ v: 1, op: "approve", id: "t1" });
    assert.deepEqual(structured.answer, { v: 1, exit: 2, out: [], err: [words.malformedRequest("unknown op approve")] });
    const unknown = await ask({ v: 1, argv: ["frob"] });
    assert.deepEqual(unknown.answer, { v: 1, exit: 2, out: [], err: [words.usageUnknownSubcommand("frob"), ...words.CLI_USAGE.split("\n")] });
  });
});

describe("S6: a request or an answer swapped for a link", () => {
  for (const when of ["beforeTake", "afterTake"] as const) {
    test(`${when}: a link to an outside request is removed unanswered, and the outside file is unchanged`, async () => {
      const dir = tempFolder();
      const victim = path.join(tempFolder(), "victim.json");
      const valid = JSON.stringify({ v: 1, op: "add", until: "true" });
      fs.writeFileSync(victim, valid);
      const swap = (name: string) => {
        const at = path.join(inboxDir(dir), when === "beforeTake" ? name : name.replace(/\.json$/, ".taken"));
        fs.unlinkSync(at);
        fs.symlinkSync(victim, at);
      };
      const { store, inbox } = bareInbox(dir, { internals: { [when]: swap } });
      writeRequest(dir, RID, valid);
      await inbox.poll();
      store.close();
      assert.equal(readAnswer(dir, RID), null);
      assert.deepEqual(inboxNames(dir), []);
      assert.deepEqual(triggerFiles(dir), []);
      assert.equal(fs.readFileSync(victim, "utf8"), valid);
    });
  }

  test("control: the same request without a swap is answered exit 0", async () => {
    const { answer } = await ask({ v: 1, op: "add", until: "true" });
    assert.equal(answer?.exit, 0);
  });

  test("planted answer links: the outside files are unchanged and the answer ends a regular file", async () => {
    const dir = tempFolder();
    const outside = tempFolder();
    const a = path.join(outside, "a");
    const b = path.join(outside, "b");
    fs.writeFileSync(a, "keep a");
    fs.writeFileSync(b, "keep b");
    fs.mkdirSync(inboxDir(dir), { recursive: true });
    fs.symlinkSync(a, path.join(inboxDir(dir), `${RID}.answer.json`));
    fs.symlinkSync(b, path.join(inboxDir(dir), `${RID}.answer.tmp`));
    const { answer } = await ask({ v: 1, op: "list" }, { dir });
    assert.equal(answer?.exit, 0);
    assert.ok(fs.lstatSync(path.join(inboxDir(dir), `${RID}.answer.json`)).isFile());
    assert.equal(fs.readFileSync(a, "utf8"), "keep a");
    assert.equal(fs.readFileSync(b, "utf8"), "keep b");
    assert.deepEqual(inboxNames(dir), [`${RID}.answer.json`]);
  });
});

describe("S7: the inbox folder swapped for a link after the pin", () => {
  /** An inbox with a request, whose afterPin moves it to inbox.old and links inbox to elsewhere (holding RID2). */
  function swappedInbox(procFd: boolean) {
    const dir = tempFolder();
    const elsewhere = tempFolder();
    const theirs = JSON.stringify({ v: 1, op: "add", until: "echo elsewhere" });
    fs.writeFileSync(path.join(elsewhere, `${RID2}.json`), theirs);
    writeRequest(dir, RID, { v: 1, op: "add", until: "echo pinned" });
    const inbox = inboxDir(dir);
    const made = bareInbox(dir, {
      internals: {
        procFd,
        afterPin: () => {
          fs.renameSync(inbox, `${inbox}.old`);
          fs.symlinkSync(elsewhere, inbox);
        },
      },
    });
    return { dir, elsewhere, theirs, ...made };
  }

  test("fd mode: elsewhere is unchanged, and the pinned folder's request is answered in inbox.old", { ...fdHalf }, async () => {
    assert.equal(procFdUsable(), true);
    const { dir, elsewhere, theirs, store, inbox } = swappedInbox(true);
    await inbox.poll();
    store.close();
    assert.deepEqual(fs.readdirSync(elsewhere), [`${RID2}.json`]);
    assert.equal(fs.readFileSync(path.join(elsewhere, `${RID2}.json`), "utf8"), theirs);
    const old = `${inboxDir(dir)}.old`;
    assert.deepEqual(fs.readdirSync(old), [`${RID}.answer.json`]);
    assert.equal((JSON.parse(fs.readFileSync(path.join(old, `${RID}.answer.json`), "utf8")) as InboxAnswer).exit, 0);
    assert.equal((readTrigger(dir, "t1").record.source as { command: string }).command, "echo pinned");
  });

  test("checked mode: elsewhere is unchanged, and nothing is done", async () => {
    const { dir, elsewhere, theirs, store, inbox } = swappedInbox(false);
    await inbox.poll();
    store.close();
    assert.deepEqual(fs.readdirSync(elsewhere), [`${RID2}.json`]);
    assert.equal(fs.readFileSync(path.join(elsewhere, `${RID2}.json`), "utf8"), theirs);
    assert.deepEqual(fs.readdirSync(`${inboxDir(dir)}.old`), [`${RID}.json`]);
    assert.deepEqual(triggerFiles(dir), []);
  });
});

describe("S7: the store's folder swapped for a link after the pin", () => {
  /** A store whose next pin (once armed) moves `.nexus/<words>` aside and links it to elsewhere. */
  function swappingStore(dir: string, procFd: boolean) {
    const elsewhere = tempFolder();
    const folder = path.join(dir, words.TRIGGER_DIR);
    let armed = false;
    const store = openStore(dir, {
      pin: {
        procFd,
        afterPin: () => {
          if (!armed) return;
          armed = false;
          fs.renameSync(folder, `${folder}.old`);
          fs.symlinkSync(elsewhere, folder);
        },
      },
    });
    return { store, elsewhere, folder, arm: () => (armed = true) };
  }

  const add = (store: ReturnType<typeof openStore>, clock: FakeClock, label: string) =>
    store.add({
      now: clock.now(),
      seal: false,
      build: (n) => ({ ...readTrigger(templateDir, "t1").record, id: words.triggerId(n), label }),
    });

  let templateDir = "";
  before(async () => {
    templateDir = tempFolder();
    assert.equal(await runTriggerCli(["add", "--until", "true", "-w", templateDir], cliIo(templateDir, new FakeClock()).io), 0);
  });

  test("fd mode: the add lands in the pinned folder and nothing in the target", { ...fdHalf }, () => {
    const dir = tempFolder();
    const clock = new FakeClock();
    const { store, elsewhere, folder, arm } = swappingStore(dir, true);
    // The lease file is opened once, before the swap, as a window's is.
    assert.ok(!("refused" in add(store, clock, "first")));
    arm();
    const second = add(store, clock, "second");
    assert.ok(!("refused" in second), JSON.stringify(second));
    store.close();
    assert.deepEqual(fs.readdirSync(elsewhere), []);
    assert.ok(fs.readdirSync(`${folder}.old`).includes("t2.toml"), fs.readdirSync(`${folder}.old`).join(" "));
  });

  test("checked mode: the add throws TriggerFolderRefused and nothing lands in the target", () => {
    const dir = tempFolder();
    const clock = new FakeClock();
    const { store, elsewhere, arm } = swappingStore(dir, false);
    assert.ok(!("refused" in add(store, clock, "first")));
    arm();
    assert.throws(() => add(store, clock, "second"), TriggerFolderRefused);
    store.close();
    assert.deepEqual(fs.readdirSync(elsewhere), []);
  });

  test("checked mode through the inbox: the refusal is answered exit 1, and nothing lands in the target", async () => {
    const dir = tempFolder();
    const clock = new FakeClock();
    const { store, elsewhere, folder, arm } = swappingStore(dir, false);
    assert.ok(!("refused" in add(store, clock, "first")));
    const inbox = folderInbox(dir, store, clock, { internals: { beforeTake: () => arm() } });
    writeRequest(dir, RID, { v: 1, op: "add", until: "true" });
    await inbox.poll();
    store.close();
    assert.deepEqual(fs.readdirSync(elsewhere), []);
    // The inbox was pinned before the swap: its answer is in the folder that moved.
    const answer = JSON.parse(fs.readFileSync(path.join(`${folder}.old`, "inbox", `${RID}.answer.json`), "utf8")) as InboxAnswer;
    assert.deepEqual(answer, { v: 1, exit: 1, out: [], err: [words.folderRefused(folder)] });
  });
});

describe("S8: hostile bytes", () => {
  const cases: [string | Buffer, string][] = [
    [Buffer.from([0xff, 0xfe, 0x7b]), "not UTF-8"],
    ["{", "not JSON"],
    ["﻿" + JSON.stringify({ v: 1, op: "list" }), "not JSON"],
    ["[1]", "not a JSON object"],
    ["null", "not a JSON object"],
    ["3", "not a JSON object"],
    [JSON.stringify({ v: 2, op: "list" }), "v is not 1"],
    [JSON.stringify({ op: "list" }), "v is not 1"],
    [JSON.stringify({ v: "1", op: "list" }), "v is not 1"],
    [JSON.stringify({ v: 1, argv: ["list"], op: "list" }), "give argv or op, not both"],
    [JSON.stringify({ v: 1 }), "no argv and no op"],
    [JSON.stringify({ v: 1, argv: [] }), "argv is empty"],
    [JSON.stringify({ v: 1, argv: "list" }), "argv is not a list of words"],
    [JSON.stringify({ v: 1, argv: ["list", 3] }), "argv is not a list of words"],
    [JSON.stringify({ v: 1, op: "frob" }), "unknown op frob"],
    [JSON.stringify({ v: 1, op: "$(id) > /tmp/x" }), "unknown op"],
    [JSON.stringify({ v: 1, op: 3 }), "unknown op"],
    [JSON.stringify({ v: 1, op: "a".repeat(33) }), "unknown op"],
    [JSON.stringify({ v: 1, op: "add", until: "true", project: "/x" }), "unknown field project"],
    [JSON.stringify({ v: 1, op: "list", until: "true" }), "unknown field until"],
    [JSON.stringify({ v: 1, op: "add", "$(id)": "x" }), "unknown field"],
    ['{"v":1,"op":"add","__proto__":{"x":1}}', "unknown field"],
    [JSON.stringify({ v: 1, argv: ["list"], extra: 1 }), "unknown field extra"],
    [JSON.stringify({ v: 1, op: "add", until: 5 }), "until is not text"],
    [JSON.stringify({ v: 1, op: "show", id: null }), "id is not text"],
    [JSON.stringify({ v: 1, op: "cancel", id: "t1", yes: "true" }), "yes is not true or false"],
  ];
  test("each malformed request answers exit 2 with its fixed reason, and writes no trigger", async () => {
    for (const [body, reason] of cases) {
      const { dir, answer } = await ask(body);
      assert.deepEqual(answer, { v: 1, exit: 2, out: [], err: [words.malformedRequest(reason)] }, `${String(body)} → ${reason}`);
      assert.deepEqual(triggerFiles(dir), []);
      assert.deepEqual(inboxNames(dir), [`${RID}.answer.json`]);
    }
  });

  test("a FIFO, a second name of an outside file and an empty folder are removed unanswered, without blocking", async () => {
    const dir = tempFolder();
    const outside = path.join(tempFolder(), "outside.json");
    const valid = JSON.stringify({ v: 1, op: "add", until: "true" });
    fs.writeFileSync(outside, valid);
    const inbox = inboxDir(dir);
    fs.mkdirSync(inbox, { recursive: true });
    const fifo = "1111111111111111";
    const hard = "2222222222222222";
    const folder = "3333333333333333";
    assert.equal(spawnSync("mkfifo", [path.join(inbox, `${fifo}.json`)]).status, 0);
    fs.linkSync(outside, path.join(inbox, `${hard}.json`));
    fs.mkdirSync(path.join(inbox, `${folder}.json`));
    fs.writeFileSync(path.join(inbox, "ABC.json"), valid);
    fs.writeFileSync(path.join(inbox, "0123.json"), valid);
    const { store, inbox: reader } = bareInbox(dir);
    await reader.poll();
    store.close();
    assert.deepEqual(inboxNames(dir), ["0123.json", "ABC.json"]);
    assert.equal(fs.readFileSync(outside, "utf8"), valid);
    assert.equal(fs.statSync(outside).nlink, 1);
    assert.equal(fs.readFileSync(path.join(inbox, "ABC.json"), "utf8"), valid);
    assert.deepEqual(triggerFiles(dir), []);
  });
});

describe("S9: two windows on one folder", () => {
  test("polled in the same tick: one answer and one t1", async () => {
    const dir = tempFolder();
    const clock = new FakeClock();
    const a = bareInbox(dir, {}, clock);
    const b = bareInbox(dir, {}, clock);
    writeRequest(dir, RID, { v: 1, op: "add", until: "true" });
    await Promise.all([a.inbox.poll(), b.inbox.poll()]);
    assert.deepEqual(inboxNames(dir), [`${RID}.answer.json`]);
    assert.deepEqual(triggerFiles(dir), ["t1.toml"]);
    a.store.close();
    b.store.close();
  });

  test("the rename decides: a window that finds the request gone skips it", async () => {
    const dir = tempFolder();
    const clock = new FakeClock();
    const b = bareInbox(dir, {}, clock);
    let skipped = true;
    // A reads the folder, then B takes the request before A's rename.
    const a = bareInbox(dir, { internals: { beforeTake: () => void b.inbox.poll(), afterTake: () => (skipped = false) } }, clock);
    writeRequest(dir, RID, { v: 1, op: "add", until: "true" });
    await a.inbox.poll();
    await b.inbox.poll();
    assert.equal(skipped, true, "A's rename failed, so A never got past it");
    assert.equal(readAnswer(dir, RID)?.exit, 0);
    assert.deepEqual(triggerFiles(dir), ["t1.toml"]);
    a.store.close();
    b.store.close();
  });
});

describe("S10: no inbox, and leftovers", () => {
  test("with no inbox a poll makes nothing", async () => {
    const dir = tempFolder();
    const { store, inbox } = bareInbox(dir);
    await inbox.poll();
    store.close();
    assert.deepEqual(fs.readdirSync(dir), []);
    // With the store's folder there but no inbox, the inbox is not made either.
    const other = tempFolder();
    assert.equal(await runTriggerCli(["add", "--until", "true", "-w", other], cliIo(other, new FakeClock()).io), 0);
    const second = bareInbox(other);
    await second.inbox.poll();
    second.store.close();
    assert.equal(fs.existsSync(inboxDir(other)), false);
  });

  test("leftovers older than 60 s are swept, a stale request is not answered, and other names stay", async () => {
    const dir = tempFolder();
    const inbox = inboxDir(dir);
    fs.mkdirSync(inbox, { recursive: true });
    const old = (Date.now() - 61_000) / 1000;
    const rids = ["a000000000000001", "a000000000000002", "a000000000000003", "a000000000000004", "a000000000000005"];
    const stale = [`${rids[0]}.tmp`, `${rids[1]}.taken`, `${rids[2]}.answer.tmp`, `${rids[3]}.answer.json`, `${rids[4]}.json`];
    for (const name of stale) {
      fs.writeFileSync(path.join(inbox, name), JSON.stringify({ v: 1, op: "add", until: "true" }));
      fs.utimesSync(path.join(inbox, name), old, old);
    }
    const staleDir = "a000000000000006.taken";
    fs.mkdirSync(path.join(inbox, staleDir));
    fs.utimesSync(path.join(inbox, staleDir), old, old);
    fs.writeFileSync(path.join(inbox, "notes.txt"), "mine");
    fs.utimesSync(path.join(inbox, "notes.txt"), old, old);
    const recent = "b000000000000001.answer.json";
    fs.writeFileSync(path.join(inbox, recent), "{}\n");
    const tenAgo = (Date.now() - 10_000) / 1000;
    fs.utimesSync(path.join(inbox, recent), tenAgo, tenAgo);

    const { store, inbox: reader } = bareInbox(dir);
    await reader.poll();
    store.close();
    assert.deepEqual(inboxNames(dir), [recent, "notes.txt"]);
    assert.deepEqual(triggerFiles(dir), []);
  });
});

describe("the inbox's own rules", () => {
  test("a poll while one runs returns that run; after stop, a poll does nothing", async () => {
    const dir = tempFolder();
    let resolveBoard: (() => void) | null = null;
    const board: TriggerBoardDeps = {
      ...fakeBoard,
      resolve: (req) => new Promise((resolve) => (resolveBoard = () => resolve(fakeBoard.resolve(req)))),
    };
    const { store, inbox } = bareInbox(dir, { board });
    writeRequest(dir, RID, { v: 1, op: "add", card: "4", reaches: "Review" });
    const first = inbox.poll();
    assert.equal(inbox.poll(), first);
    while (resolveBoard === null) await new Promise((r) => setImmediate(r));
    (resolveBoard as () => void)();
    await first;
    assert.equal(readAnswer(dir, RID)?.exit, 0);

    inbox.stop();
    writeRequest(dir, RID2, { v: 1, op: "list" });
    await inbox.poll();
    assert.equal(readAnswer(dir, RID2), null);
    assert.ok(inboxNames(dir).includes(`${RID2}.json`));
    store.close();
  });

  test("at most 8 requests a poll, in name order", async () => {
    const dir = tempFolder();
    const { store, inbox } = bareInbox(dir);
    const rids = Array.from({ length: 10 }, (_, i) => `c00000000000000${i.toString(16)}`);
    for (const rid of [...rids].reverse()) writeRequest(dir, rid, { v: 1, op: "list" });
    await inbox.poll();
    assert.deepEqual(rids.map((rid) => readAnswer(dir, rid) !== null), [true, true, true, true, true, true, true, true, false, false]);
    await inbox.poll();
    assert.ok(rids.every((rid) => readAnswer(dir, rid) !== null));
    store.close();
  });
});

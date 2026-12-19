// The board tool (e1d8aa46, ADR 0019): a capsule acts on a board through
// verbs its manifest grants, every write recorded under its name with its
// reason, and every refusal writing nothing.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { openBoard } from "../src/transit/board/index.js";
import { boardToolActor } from "../src/transit/boardTool/call.js";
import { BOARD_TOOL_GROUPS, BOARD_TOOL_VERBS, findVerb, verbArgv } from "../src/transit/boardTool/verbs.js";
import { SES, boardCounts, cardIdOf, contentFileOf, run, runJson, runLines, serve, type Served } from "./support/boardTool.js";
import { snapshot } from "./support/intervene.js";
import { doltLog } from "./support/transitBoard.js";
import { makeRunProject, seedCards } from "./support/transitRun.js";

const ACTOR = (command: string) => boardToolActor("ops-1", SES, command);

/** Build (a script that fails), Review and Done; `titles` seeded in Build and stalled by one tick. */
async function stalledProject(titles: string[], extra: { cardFields?: string[] } = {}): Promise<string> {
  const p = makeRunProject({
    stages: [{ name: "Build", script: { apply: "exit 1" } }, { name: "Review", roster: null }, { name: "Done", roster: null }],
    workspace: "none",
    ...extra,
  });
  const board = await openBoard({ projectDir: p.dir });
  try {
    await seedCards(
      board,
      titles.map((title) => ({ title, stage: "Build" })),
    );
  } finally {
    await board.close();
  }
  const tick = await run(p.dir, ["tick"]);
  assert.equal(tick.code, 0, tick.err);
  return p.dir;
}

const servers: Served[] = [];
after(async () => {
  for (const s of servers) await s.close();
});

async function served(dir: string): Promise<Served> {
  const s = await serve(dir);
  servers.push(s);
  return s;
}

function assertOneLine(message: string): void {
  assert.ok(!message.includes("\n"), `not one line: ${JSON.stringify(message)}`);
}

test("S1: status reads, retry writes under the capsule's name with its reason, mv is not granted; reads and refusals write nothing", async () => {
  const dir = await stalledProject(["one", "two"]);
  const s = await served(dir);
  const grant = { board: dir, verbs: ["read", "retry"] };
  const card2 = await cardIdOf(dir, 2);
  const board = await openBoard({ projectDir: dir, mustExist: true });
  try {
    const before1 = boardCounts(dir);
    const snap1 = await snapshot(board, card2);

    const status = await s.call(grant, { verb: "status" });
    assert.equal(status.ok, true, JSON.stringify(status));
    assert.ok(status.ok);
    assert.equal(status.effect, "read");
    assert.deepEqual(status.logged, []);
    assert.deepEqual(status.result, await runJson(dir, ["status", "--json"]));
    assert.deepEqual(boardCounts(dir), before1);

    const retry = await s.call(grant, { verb: "retry", card: 1, reason: "flaky network" });
    assert.equal(retry.ok, true, JSON.stringify(retry));
    assert.ok(retry.ok);
    assert.equal(retry.effect, "mutate");
    assert.ok(retry.logged.length > 0);
    for (const entry of retry.logged as { actor: string; actorReason: string; number: number }[]) {
      assert.equal(entry.actor, `capsule ops-1 session ${SES} via nexus transit retry`);
      assert.equal(entry.actorReason, "flaky network");
      assert.equal(entry.number, 1);
    }
    const shown = (await runJson(dir, ["show", "1", "--json"])) as { card: { status: string } };
    assert.notEqual(shown.card.status, "stalled");

    const before3 = boardCounts(dir);
    const mv = await s.call(grant, { verb: "mv", card: 2, to: "Review", reason: "x" });
    assert.equal(mv.ok, false);
    assert.ok(!mv.ok);
    assert.equal(mv.error.code, "not-granted");
    // The refusal line, then the command a person runs to make the move (3b81edc6).
    assert.equal(
      mv.error.message,
      "nexus transit tool: mv is not granted to capsule ops-1; granted: status, needs, ls, show, deliverables, logs, log, history, retry\n" +
        "to move it: a person runs nexus transit mv 2 Review",
    );
    assert.deepEqual(boardCounts(dir), before3);
    assert.deepEqual(await snapshot(board, card2), snap1);
  } finally {
    await board.close();
  }
  assert.deepEqual(
    s.lines.map((l) => l.replace(/^\S+ \S+ UTC {2}/, "")),
    [
      `capsule ops-1 session ${SES} via nexus transit status  status  ok`,
      `capsule ops-1 session ${SES} via nexus transit retry  retry  ok`,
      `capsule ops-1 session ${SES} via nexus transit mv  mv  refused not-granted`,
    ],
  );
});

test("S3: every act, author and log add verb makes one commit by the capsule's actor, logged with its reason; reads afterwards write nothing", async () => {
  const dir = await stalledProject(["one", "two"], { cardFields: ["notes"] });
  const s = await served(dir);
  const grant = { board: dir, verbs: ["read", "act", "author", "log add"] };
  const contentFile = contentFileOf(dir);
  const allLogged: unknown[] = [];

  const write = async (input: Record<string, unknown>, command: string) => {
    const commits = doltLog(contentFile).length;
    const answer = await s.call(grant, { ...input, reason: `r-${input.verb}` });
    assert.equal(answer.ok, true, `${command}: ${JSON.stringify(answer)}`);
    assert.ok(answer.ok);
    assert.equal(answer.effect, "mutate");
    const log = doltLog(contentFile);
    assert.equal(log.length, commits + 1, `${command}: ${JSON.stringify(log.slice(0, log.length - commits))}`);
    assert.equal(log[0].committer, ACTOR(command), command);
    assert.ok(answer.logged.length > 0, `${command} logged nothing`);
    for (const entry of answer.logged as { actor: string; actorReason: string }[]) {
      assert.equal(entry.actor, ACTOR(command), command);
      assert.equal(entry.actorReason, `r-${input.verb}`, command);
    }
    allLogged.push(...answer.logged);
    return answer;
  };

  await write({ verb: "park", card: 1 }, "park");
  await write({ verb: "retry", card: 1 }, "retry");
  await write({ verb: "resolve", card: 2 }, "resolve");
  const added = await write({ verb: "add", title: "Split A", fields: { notes: "x" } }, "add");
  assert.ok(added.ok);
  const made = (added.result as { card: { number: number } }).card.number;
  await write({ verb: "edit", card: made, title: "Split A2" }, "edit");
  await write({ verb: "dep", op: "add", card: made, on: 1 }, "dep add");
  await write({ verb: "log add", what: "reset the clone", card: 1 }, "log add");

  assert.deepEqual(await runLines(dir, ["log", "--actor", "capsule ops-1", "--json"]), allLogged);

  const counts = boardCounts(dir);
  for (const input of [
    { verb: "status" },
    { verb: "ls" },
    { verb: "show", card: 1 },
    { verb: "deliverables", card: 1 },
    { verb: "logs", card: 1 },
    { verb: "log" },
    { verb: "history" },
  ]) {
    const answer = await s.call(grant, { ...input, reason: "ignored on a read" });
    assert.equal(answer.ok, true, `${input.verb}: ${JSON.stringify(answer)}`);
    assert.ok(answer.ok);
    assert.equal(answer.effect, "read");
    assert.deepEqual(answer.logged, []);
  }
  assert.deepEqual(boardCounts(dir), counts);
});

test("S4: a grant that is missing, malformed or names another board is refused in one line, writing nothing", async () => {
  const dir = await stalledProject(["one"]);
  const other = makeRunProject({ stages: [{ name: "Build", roster: null }], workspace: "none" }).dir;
  const s = await served(dir);
  const counts = boardCounts(dir);
  const cases: [unknown, unknown, string][] = [
    [null, { verb: "ls" }, "bad-grant"],
    [{ verbs: ["read"] }, { verb: "ls" }, "bad-grant"],
    [{ board: "relative/dir", verbs: ["read"] }, { verb: "ls" }, "bad-grant"],
    [{ board: dir, verbs: [] }, { verb: "ls" }, "bad-grant"],
    [{ board: dir, verbs: ["teleport"] }, { verb: "ls" }, "bad-grant"],
    [{ board: dir, verbs: ["read"], extra: true }, { verb: "ls" }, "bad-grant"],
    [{ board: dir, verbs: ["read"], protect: "Review" }, { verb: "ls" }, "bad-grant"],
    [{ board: other, verbs: ["read"] }, { verb: "ls" }, "wrong-board"],
    [{ board: path.join(dir, "no-such-dir"), verbs: ["read"] }, { verb: "ls" }, "wrong-board"],
    [{ board: dir, verbs: ["read"] }, { verb: "frobnicate" }, "unknown-verb"],
    [{ board: dir, verbs: ["read", "act"] }, { verb: "clear", card: 1, reason: "x" }, "unknown-verb"],
    [{ board: dir, verbs: ["ls"] }, { verb: "show", card: 1 }, "not-granted"],
  ];
  for (const [config, input, code] of cases) {
    const answer = await s.call(config, input);
    assert.equal(answer.ok, false, JSON.stringify({ config, answer }));
    assert.ok(!answer.ok);
    assert.equal(answer.error.code, code, JSON.stringify({ config, input, answer }));
    // not-granted alone ends with the line naming the command a person runs (3b81edc6).
    if (code === "not-granted") assert.equal(answer.error.message, "nexus transit tool: show is not granted to capsule ops-1; granted: ls\nto move it: a person runs nexus transit show 1");
    else assertOneLine(answer.error.message);
  }
  const nullGrant = await s.call(null, { verb: "ls" });
  assert.ok(!nullGrant.ok);
  assert.match(nullGrant.error.message, /config: block with board .* and verbs/);
  const teleport = await s.call({ board: dir, verbs: ["teleport"] }, { verb: "ls" });
  assert.ok(!teleport.ok);
  assert.match(teleport.error.message, /"teleport" in verbs, which is not a verb; verbs holds verb names \(status, needs, ls, .*\) or the groups read, act and author/);

  const linkDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-tool-link-"));
  const link = path.join(linkDir, "board");
  fs.symlinkSync(dir, link);
  const viaLink = await s.call({ board: link, verbs: ["ls"] }, { verb: "ls" });
  assert.equal(viaLink.ok, true, JSON.stringify(viaLink));
  assert.deepEqual(boardCounts(dir), counts);
});

test("S5: input is checked against the verb's fields; values that look like flags stay values", async () => {
  const dir = await stalledProject(["one"], { cardFields: ["notes"] });
  const s = await served(dir);
  const grant = { board: dir, verbs: ["read", "act", "author"] };
  const counts = boardCounts(dir);
  const refusals: [Record<string, unknown>, string][] = [
    [{ verb: "retry", card: 1 }, "no-reason"],
    [{ verb: "retry", card: 1, reason: "   " }, "no-reason"],
    [{ verb: "retry", reason: "x" }, "bad-input"],
    [{ verb: "retry", card: "--project=/tmp", reason: "x" }, "bad-input"],
    [{ verb: "retry", card: -1, reason: "x" }, "bad-input"],
    [{ verb: "logs", card: 1, follow: true }, "bad-input"],
    [{ verb: "deliverables", card: 1, show: "plan" }, "bad-input"],
    [{ verb: "log", limit: 0 }, "bad-input"],
    [{ verb: "mv", card: 1, to: "-Review", reason: "x" }, "bad-input"],
    [{ verb: "edit", card: 1, title: "a\u0000b", reason: "x" }, "bad-input"],
    [{ verb: "show", card: 1, project: "/tmp" }, "bad-input"],
  ];
  for (const [input, code] of refusals) {
    const answer = await s.call(grant, input);
    assert.ok(!answer.ok, JSON.stringify(input));
    assert.equal(answer.error.code, code, JSON.stringify({ input, answer }));
    assertOneLine(answer.error.message);
  }
  const unknown = await s.call(grant, { verb: "logs", card: 1, follow: true });
  assert.ok(!unknown.ok);
  assert.equal(unknown.error.message, 'nexus transit tool: logs: takes no field "follow"; its fields are card!, limit (and reason)');
  assert.deepEqual(boardCounts(dir), counts);

  const added = await s.call(grant, { verb: "add", title: "-x --all", reason: "split" });
  assert.equal(added.ok, true, JSON.stringify(added));
  assert.ok(added.ok);
  const made = (added.result as { card: { number: number; title: string } }).card;
  assert.equal(made.title, "-x --all");
  const edited = await s.call(grant, { verb: "edit", card: made.number, fields: { notes: "--json" }, reason: "note it" });
  assert.equal(edited.ok, true, JSON.stringify(edited));
  const shown = (await runJson(dir, ["show", String(made.number), "--json"])) as { card: { title: string }; fields: { name: string; value: unknown }[] };
  assert.equal(shown.card.title, "-x --all");
  assert.deepEqual(
    shown.fields.filter((f) => f.name === "notes").map((f) => f.value),
    ["--json"],
  );
});

test("S7: help lists exactly the granted verbs with their fields and the protected stages, and writes nothing", async () => {
  const dir = await stalledProject(["one"]);
  const s = await served(dir);
  const counts = boardCounts(dir);
  const help = await s.call({ board: dir, verbs: ["read", "retry"], protect: ["Review"] }, { verb: "help" });
  assert.ok(help.ok, JSON.stringify(help));
  const result = help.result as { board: string; verbs: { verb: string; group: string; fields: Record<string, unknown> }[]; protect: string[] };
  assert.equal(result.board, dir);
  assert.deepEqual(
    result.verbs.map((v) => v.verb),
    [...BOARD_TOOL_GROUPS.read, "retry"],
  );
  assert.equal(result.verbs.length, 9);
  assert.deepEqual(result.verbs.find((v) => v.verb === "retry"), { verb: "retry", group: "act", fields: { card: { type: "card", required: true } } });
  assert.deepEqual(result.verbs.find((v) => v.verb === "ls")?.fields, { stage: { type: "string", required: false }, all: { type: "bool", required: false } });
  assert.deepEqual(result.protect, ["Review"]);

  const two = await s.call({ board: dir, verbs: ["add", "dep"] }, { verb: "help" });
  assert.ok(two.ok);
  assert.deepEqual(
    (two.result as { verbs: { verb: string }[] }).verbs.map((v) => v.verb),
    ["add", "dep"],
  );
  assert.deepEqual(boardCounts(dir), counts);
});

test("verbArgv: options as --name=value, positionals after --, the served project and preset last; pure", () => {
  const ctx = { projectDir: "/srv/shop", presetFile: "/srv/shop/p.yaml", reason: "why" };
  const argv = (verb: string, input: Record<string, unknown>) => verbArgv(findVerb(verb)!, input, ctx);
  assert.deepEqual(
    BOARD_TOOL_VERBS.map((v) => v.verb),
    ["status", "needs", "ls", "show", "deliverables", "logs", "log", "history", "mv", "restart", "retry", "rerun", "park", "resolve", "stop", "event", "archive", "add", "edit", "dep", "log add"],
  );
  assert.deepEqual(argv("status", {}), ["status", "--json", "--project=/srv/shop", "--preset=/srv/shop/p.yaml", "--"]);
  assert.deepEqual(argv("logs", { card: 2, limit: 5 }), ["logs", "--json", "--limit=5", "--project=/srv/shop", "--", "2"]);
  assert.deepEqual(argv("mv", { card: "crd_x", to: "Review.a" }), ["mv", "--yes", "--reason=why", "--project=/srv/shop", "--preset=/srv/shop/p.yaml", "--", "crd_x", "Review.a"]);
  assert.deepEqual(argv("park", { card: 1 }), ["park", "--reason=why", "--project=/srv/shop", "--", "1"]);
  assert.deepEqual(argv("stop", { card: 1 }), ["stop", "--yes", "--reason=why", "--project=/srv/shop", "--", "1"]);
  assert.deepEqual(argv("event", { name: "approved", card: 3, note: "-n" }), [
    "event", "--reason=why", "--card=3", "--note=-n", "--project=/srv/shop", "--preset=/srv/shop/p.yaml", "--", "approved",
  ]);
  assert.deepEqual(argv("add", { title: "-x", dependsOn: [1, "crd_y"], fields: { notes: "--json", size: 3 } }), [
    "add", "--json", "--reason=why", "--depends-on=1", "--depends-on=crd_y", "--field=notes=--json", "--field=size=3",
    "--project=/srv/shop", "--preset=/srv/shop/p.yaml", "--", "-x",
  ]);
  assert.deepEqual(argv("edit", { card: 4, unset: ["a", "b"] }), ["edit", "--reason=why", "--unset=a", "--unset=b", "--project=/srv/shop", "--preset=/srv/shop/p.yaml", "--", "4"]);
  assert.deepEqual(argv("dep", { op: "rm", card: 4, on: 1 }), ["dep", "rm", "--reason=why", "--on=1", "--project=/srv/shop", "--", "4"]);
  assert.deepEqual(argv("log add", { what: "reset", card: 1 }), ["log", "add", "--reason=why", "--card=1", "--project=/srv/shop", "--", "reset"]);
  assert.deepEqual(verbArgv(findVerb("ls")!, {}, { projectDir: "/p" }), ["ls", "--json", "--project=/p", "--"]);
});

test("every verb's command line parses: a call naming a card that is not there is refused as no card, never as usage", async () => {
  const dir = await stalledProject(["one"]);
  const s = await served(dir);
  const grant = { board: dir, verbs: ["read", "act", "author", "log add"] };
  const counts = boardCounts(dir);
  const inputs: Record<string, unknown>[] = [
    { verb: "show", card: 99, at: "abcd" },
    { verb: "deliverables", card: 99, kind: "plan", all: true },
    { verb: "logs", card: 99 },
    { verb: "log", card: 99 },
    { verb: "history", card: 99, limit: 2 },
    { verb: "mv", card: 99, to: "Review" },
    { verb: "retry", card: 99 },
    { verb: "rerun", card: 99 },
    { verb: "park", card: 99 },
    { verb: "resolve", card: 99, note: "n" },
    { verb: "stop", card: 99 },
    { verb: "event", name: "approved", card: 99, note: "n" },
    { verb: "archive", card: 99 },
    { verb: "edit", card: 99, title: "t", epic: "e" },
    { verb: "dep", op: "add", card: 99, on: 1 },
    { verb: "log add", what: "w", card: 99 },
  ];
  for (const input of inputs) {
    const answer = await s.call(grant, { ...input, reason: "check" });
    assert.ok(!answer.ok, JSON.stringify(input));
    assert.notEqual(answer.error.code, "usage", JSON.stringify({ input, answer }));
    assert.equal(answer.exit, 1, JSON.stringify({ input, answer }));
    assert.match(answer.error.message, /99/, JSON.stringify({ input, answer }));
  }
  assert.deepEqual(boardCounts(dir), counts);
});

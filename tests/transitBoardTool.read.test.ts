// S8 (e1d8aa46): the board tool's answers are the commands' own --json output,
// and a command's refusal comes back with its code, message and exit code.
import { test, after } from "node:test";
import assert from "node:assert/strict";

import { openBoard } from "../src/transit/board/index.js";
import { run, runJson, runLines, serve, type Served } from "./support/boardTool.js";
import { makeRunProject, seedCards } from "./support/transitRun.js";

const servers: Served[] = [];
after(async () => {
  for (const s of servers) await s.close();
});

/** The fields every new card has its own value of. */
function withoutIdentity(doc: unknown): unknown {
  const d = structuredClone(doc) as { card: Record<string, unknown> };
  for (const key of ["cardId", "number", "createdAt", "updatedAt", "position"]) delete d.card[key];
  return d;
}

test("S8: show, ls, history, deliverables, logs, log and add answer what the CLI prints under --json", async () => {
  const p = makeRunProject({
    stages: [{ name: "Build", script: { apply: "exit 1" } }, { name: "Review", roster: null }, { name: "Done", roster: null }],
    workspace: "none",
    cardFields: ["notes"],
  });
  const dir = p.dir;
  const board = await openBoard({ projectDir: dir });
  try {
    await seedCards(board, [{ title: "one", stage: "Build" }, { title: "two", stage: "Review" }]);
  } finally {
    await board.close();
  }
  assert.equal((await run(dir, ["tick"])).code, 0);
  const s = await serve(dir);
  servers.push(s);
  const grant = { board: dir, verbs: ["read", "author"] };

  const same = async (input: Record<string, unknown>, argv: string[], lines = false) => {
    const answer = await s.call(grant, input);
    assert.equal(answer.ok, true, `${input.verb}: ${JSON.stringify(answer)}`);
    assert.ok(answer.ok);
    assert.deepEqual(answer.result, lines ? await runLines(dir, argv) : await runJson(dir, argv), String(input.verb));
  };
  await same({ verb: "show", card: 1 }, ["show", "1", "--json"]);
  await same({ verb: "ls" }, ["ls", "--json"]);
  await same({ verb: "ls", stage: "Review", all: true }, ["ls", "--stage", "Review", "--all", "--json"]);
  await same({ verb: "history" }, ["history", "--json"]);
  await same({ verb: "history", card: 1, limit: 1 }, ["history", "1", "--limit", "1", "--json"]);
  await same({ verb: "deliverables", card: 1 }, ["deliverables", "1", "--json"]);
  await same({ verb: "logs", card: 1 }, ["logs", "1", "--json"], true);
  await same({ verb: "logs", card: 1, limit: 2 }, ["logs", "1", "--limit", "2", "--json"], true);
  await same({ verb: "log" }, ["log", "--json"], true);
  await same({ verb: "log", card: 2, limit: 1 }, ["log", "--card", "2", "--limit", "1", "--json"], true);

  const missing = await s.call(grant, { verb: "show", card: 99 });
  const cli = await run(dir, ["show", "99", "--json"]);
  assert.ok(!missing.ok);
  assert.deepEqual(missing.error, (JSON.parse(cli.out) as { error: unknown }).error);
  assert.equal(missing.error.code, "no-card");
  assert.equal(missing.exit, 1);
  assert.equal(cli.code, 1);

  const added = await s.call(grant, { verb: "add", title: "Split", epic: "E", stage: "Review", fields: { notes: "n" }, reason: "split" });
  assert.ok(added.ok, JSON.stringify(added));
  const viaCli = await runJson(dir, ["add", "Split", "--epic", "E", "--stage", "Review", "--field", "notes=n", "--json"]);
  assert.deepEqual(withoutIdentity(added.result), withoutIdentity(viaCli));
});

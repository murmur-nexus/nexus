// `logs` (S4): the card's event log, and `-f` following it until the card is deleted;
// `logs --json` (05d90b57 S8): each stored event whole, one JSON object per line.
import { test } from "node:test";
import assert from "node:assert/strict";

import { openBoard, type BoardEvent, type BoardService, type StoredCard } from "../src/transit/board/index.js";
import { defaultInterventionDeps, interventionActor, type InterventionContext } from "../src/transit/intervene/context.js";
import { executePlan } from "../src/transit/intervene/execute.js";
import { planDelete } from "../src/transit/intervene/plan.js";
import { formatEventLine } from "../src/transit/intervene/read.js";
import { cli } from "./support/intervene.js";
import { loadTestPreset, makeRunProject, seedCards, type RunProject } from "./support/transitRun.js";

const LONG_PATH = `/c/${"p".repeat(400)}.toml`;

/** A board with card 1 in Work: a `card-updated` with a 400-character path, then a stall raising needs_human. */
async function seeded(): Promise<{ p: RunProject; board: BoardService; card: StoredCard; events: BoardEvent[] }> {
  const p = makeRunProject({ stages: [{ name: "Work" }] });
  const board = await openBoard({ projectDir: p.dir });
  const [card] = await seedCards(board, [{ title: "Watch me", stage: "Work" }]);
  await board.write((tx) => {
    tx.appendEvent({ cardId: card.cardId, kind: "card-updated", payload: { source: "card-file", path: LONG_PATH, changed: ["title"] } });
    tx.setCardStatus(card.cardId, "stalled");
    tx.appendEvent({ cardId: card.cardId, kind: "card-stalled", needsHuman: true, reason: "the run failed\nsecond line" });
  });
  return { p, board, card, events: await board.listEvents({ cardId: card.cardId }) };
}

/** A `sleep` for `logs -f`: the first call appends two `card-updated`, the second deletes the card. */
async function followSleep(p: RunProject, board: BoardService, card: StoredCard): Promise<(ms: number) => Promise<void>> {
  const preset = await loadTestPreset(p.presetFile);
  let calls = 0;
  return async (ms: number) => {
    assert.equal(ms, 1000);
    calls++;
    await new Promise((resolve) => setImmediate(resolve));
    if (calls === 1) {
      await board.write((tx) => {
        tx.appendEvent({ cardId: card.cardId, kind: "card-updated", payload: { source: "card-file", path: "/c/1.toml", changed: ["title"] } });
        tx.appendEvent({ cardId: card.cardId, kind: "card-updated", payload: { source: "card-file", path: "/c/2.toml", changed: ["title"] } });
      });
    } else if (calls === 2) {
      const ctx: InterventionContext = {
        board,
        preset,
        projectDir: p.dir,
        command: "delete",
        actor: interventionActor("delete"),
        deps: defaultInterventionDeps(),
      };
      const planned = await planDelete(ctx, { card: await board.getCard(card.cardId) });
      assert.equal(planned.kind, "plan");
      if (planned.kind === "plan") assert.equal((await executePlan(ctx, planned.plan)).done, true);
    }
  };
}

test("S4: logs prints every event oldest first, --limit the last n, and -f follows until card-deleted", async () => {
  const { p, board, card, events } = await seeded();
  try {
    const all = await cli(p.dir, ["logs", "1"]);
    assert.equal(all.code, 0, all.err);
    const lines = all.out.trimEnd().split("\n");
    assert.deepEqual(lines, events.map(formatEventLine));
    const updated = lines.find((l) => l.includes("card-updated"))!;
    assert.ok(updated.endsWith(`card-updated  from the card file ${LONG_PATH} · changed title`), updated);
    assert.ok(!updated.includes("…"), updated);
    assert.match(lines.at(-1)!, /card-stalled  the run failed ↵ second line  \(needs a person\)$/);

    const last = await cli(p.dir, ["logs", "1", "--limit", "2"]);
    assert.deepEqual(last.out.trimEnd().split("\n"), events.slice(-2).map(formatEventLine));
    assert.equal((await cli(p.dir, ["logs", "1", "--limit", "0"])).code, 2);

    const followed = await cli(p.dir, ["logs", "1", "-f"], { interventions: { sleep: await followSleep(p, board, card) } });
    assert.equal(followed.code, 0, followed.err);
    const tail = followed.out.trimEnd().split("\n").slice(events.length);
    assert.equal(tail.length, 4, followed.out);
    assert.match(tail[0], /card-updated  from the card file \/c\/1\.toml · changed title$/);
    assert.match(tail[1], /card-updated  from the card file \/c\/2\.toml · changed title$/);
    assert.match(tail[2], /needs-human-cleared  card deleted · Work → none · clears evt_/);
    assert.match(tail[3], /card-deleted  card 1 "Watch me"  by .* via nexus transit delete$/);
  } finally {
    await board.close();
  }
});

test("S8: logs --json prints each stored event whole, one per line, with --limit and -f; --json --output is refused", async () => {
  const { p, board, card, events } = await seeded();
  try {
    const all = await cli(p.dir, ["logs", "1", "--json"]);
    assert.equal(all.code, 0, all.err);
    const parsed = all.out.trimEnd().split("\n").map((l) => JSON.parse(l) as BoardEvent);
    assert.deepEqual(parsed, events);
    assert.deepEqual(Object.keys(parsed[0]), ["eventId", "boardId", "cardId", "kind", "name", "payload", "needsHuman", "reason", "at", "actor", "actorReason"]);
    assert.equal((parsed.find((e) => e.kind === "card-updated")!.payload as { path: string }).path, LONG_PATH);

    const last = await cli(p.dir, ["logs", "1", "--json", "--limit", "2"]);
    assert.equal(last.code, 0, last.err);
    assert.deepEqual(last.out.trimEnd().split("\n").map((l) => JSON.parse(l)), events.slice(-2));

    const followed = await cli(p.dir, ["logs", "1", "--json", "-f"], { interventions: { sleep: await followSleep(p, board, card) } });
    assert.equal(followed.code, 0, followed.err);
    const tail = followed.out.trimEnd().split("\n").slice(events.length).map((l) => JSON.parse(l) as BoardEvent);
    assert.equal(tail.length, 4, followed.out);
    assert.deepEqual(tail.map((e) => e.kind), ["card-updated", "card-updated", "needs-human-cleared", "card-deleted"]);
    assert.equal(tail.at(-1)!.kind, "card-deleted");

    // Under --json the refusal is one error document on stdout (fef1c862), without the hint line.
    const both = await cli(p.dir, ["logs", "1", "--json", "--output"]);
    assert.equal(both.code, 2);
    assert.deepEqual(JSON.parse(both.out), {
      error: {
        code: "usage",
        message: "nexus transit logs: --json prints the event log as JSON; --output prints a script's output, which is not JSON: drop one of them",
      },
    });
    assert.equal(both.err, "");

    // show takes --json since fef1c862; card 1 is deleted by now.
    const shown = await cli(p.dir, ["show", "1", "--json"]);
    assert.equal(shown.code, 1);
    assert.equal((JSON.parse(shown.out) as { error: { code: string } }).error.code, "no-card");
  } finally {
    await board.close();
  }
});

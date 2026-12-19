// f19c466b S8: the board cap (`.nexus/transit/board/cap.json`) in the tick engine. After
// admission admits a card that never started, and before its claim, the cap holds it once
// the board has started maxCards cards or spent maxTokens tokens: one `card-capped`
// needs-a-person item, which keeps it out of later passes. `resolve` lets it start for
// good; a started card is never held; no cap.json changes nothing. Real /bin/sh scripts.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

import { openBoard, type BoardService } from "../src/transit/board/index.js";
import { CAP_FILE, createTickEngine, formatEntry, readBoardCap, writeBoardCap, type TickEntry } from "../src/transit/run/index.js";
import { fakeLauncher } from "./support/fakeLauncher.js";
import { cli } from "./support/intervene.js";
import { NO_REPORT_STORE, PASSING_PREFLIGHT } from "./support/reportStore.js";
import { dmn, loadTestPreset, makeRunProject, seedCards } from "./support/transitRun.js";

const made: string[] = [];
after(() => {
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
});

const REASON_2 = "the board's cap of 2 cards is reached (2 used); resolve lets this card start, or raise the cap";

interface World {
  dir: string;
  board: BoardService;
  cards: { cardId: string; number: number }[];
  /** One pass, then the runs it started drained. */
  pass: () => Promise<TickEntry[]>;
  tokenReads: () => number;
}

async function world(opts: { cap?: { maxCards: number | null; maxTokens: number | null }; tokens?: () => number } = {}): Promise<World> {
  const project = makeRunProject({
    stages: [
      { name: "Backlog", roster: null },
      { name: "Build", script: true, concurrency: 4 },
      { name: "Done", roster: null },
    ],
    workspace: "none",
  });
  made.push(project.dir, project.workspaceRoot);
  const board = await openBoard({ projectDir: project.dir });
  if (opts.cap !== undefined) writeBoardCap(board.paths, opts.cap);
  const cards = await seedCards(board, [1, 2, 3, 4].map((n) => ({ title: `card ${n}`, stage: "Build" })));
  let reads = 0;
  const engine = await createTickEngine({
    board,
    preset: await loadTestPreset(project.presetFile),
    projectDir: project.dir,
    launcher: fakeLauncher(),
    reports: NO_REPORT_STORE,
    daemonId: dmn(1),
    preflight: PASSING_PREFLIGHT,
    capTokensUsed: async () => {
      reads++;
      return opts.tokens?.() ?? 0;
    },
  });
  const pass = async () => [...(await engine.tick()).entries, ...(await engine.drain()).entries];
  return { dir: project.dir, board, cards: cards.map((c) => ({ cardId: c.cardId, number: c.number })), pass, tokenReads: () => reads };
}

const claimed = (entries: TickEntry[]) => entries.filter((e) => e.kind === "dispatched").map((e) => e.number);
const capped = (entries: TickEntry[]) => entries.filter((e) => e.kind === "capped").map((e) => e.number);

test("maxCards 2: the first pass claims cards 1 and 2, and holds 3 and 4 with one card-capped item each", async () => {
  const w = await world({ cap: { maxCards: 2, maxTokens: null } });
  assert.deepEqual(readBoardCap(w.board.paths), { maxCards: 2, maxTokens: null });
  assert.ok(w.board.paths.capFile.endsWith(`/board/${CAP_FILE}`));
  const first = await w.pass();
  assert.deepEqual(claimed(first), [1, 2]);
  assert.deepEqual(capped(first), [3, 4]);
  const line = first.find((e) => e.kind === "capped" && e.number === 3)!;
  assert.equal(formatEntry(line), "capped     card 3 at Build: the board's cap of 2 cards is reached (2 used)");
  for (const c of w.cards.slice(2)) {
    const events = (await w.board.listEvents({ cardId: c.cardId })).filter((e) => e.kind === "card-capped");
    assert.equal(events.length, 1);
    assert.equal(events[0].needsHuman, true);
    assert.equal(events[0].reason, REASON_2);
    const p = events[0].payload as Record<string, unknown>;
    assert.deepEqual({ limit: p.limit, max: p.max, used: p.used }, { limit: "cards", max: 2, used: 2 });
  }

  // A second pass writes no second event.
  const second = await w.pass();
  assert.deepEqual(capped(second), []);
  assert.deepEqual(claimed(second), []);
  for (const c of w.cards.slice(2)) assert.equal((await w.board.listEvents({ cardId: c.cardId })).filter((e) => e.kind === "card-capped").length, 1);

  // The needs list shows both, each with resolve.
  const needs = await cli(w.dir, ["needs", "--json", "--project", w.dir]);
  assert.equal(needs.code, 0, needs.err);
  assert.match(needs.out, /nexus transit resolve 3/);
  assert.match(needs.out, /nexus transit resolve 4/);

  // resolve 3: the next pass claims card 3, and card 4 stays held.
  const resolved = await cli(w.dir, ["resolve", "3", "--project", w.dir]);
  assert.equal(resolved.code, 0, resolved.err);
  const third = await w.pass();
  assert.deepEqual(claimed(third), [3]);
  assert.deepEqual(capped(third), []);
  assert.equal((await w.board.needsHuman()).filter((i) => i.kind === "card-capped").map((i) => i.card.number).join(), "4");

  // A started card that goes back to Build is never held, though three have started.
  const back = await cli(w.dir, ["mv", "1", "Build", "--yes", "--project", w.dir]);
  assert.equal(back.code, 0, back.err + back.out);
  const fourth = await w.pass();
  assert.deepEqual(claimed(fourth), [1]);
  assert.deepEqual(capped(fourth), []);
  assert.equal(w.tokenReads(), 0, "no token limit, no token read");
  await w.board.close();
});

test("maxTokens 1000: a never-started card is held at 1200 tokens and claimed at 900", async () => {
  let tokens = 1200;
  const w = await world({ cap: { maxCards: null, maxTokens: 1000 }, tokens: () => tokens });
  const first = await w.pass();
  assert.deepEqual(claimed(first), []);
  assert.deepEqual(capped(first), [1, 2, 3, 4]);
  assert.equal(w.tokenReads(), 1, "read once per pass");
  const p = (await w.board.listEvents({ cardId: w.cards[0].cardId })).find((e) => e.kind === "card-capped")!.payload as Record<string, unknown>;
  assert.deepEqual({ limit: p.limit, max: p.max, used: p.used }, { limit: "tokens", max: 1000, used: 1200 });
  assert.equal(formatEntry(first[0]), "capped     card 1 at Build: the board's cap of 1000 tokens is reached (1200 used)");
  await w.board.close();

  tokens = 900;
  const v = await world({ cap: { maxCards: null, maxTokens: 1000 }, tokens: () => tokens });
  const pass = await v.pass();
  assert.deepEqual(claimed(pass), [1, 2, 3, 4]);
  assert.deepEqual(capped(pass), []);
  await v.board.close();
});

test("no cap.json: every card is claimed as before, and the token reader is never called", async () => {
  const w = await world();
  assert.equal(readBoardCap(w.board.paths), null);
  const pass = await w.pass();
  assert.deepEqual(claimed(pass), [1, 2, 3, 4]);
  assert.deepEqual(capped(pass), []);
  assert.equal(w.tokenReads(), 0);
  await w.board.close();

  // A cap with neither limit is no cap either.
  const n = await world({ cap: { maxCards: null, maxTokens: null } });
  assert.deepEqual(claimed(await n.pass()), [1, 2, 3, 4]);
  assert.equal(n.tokenReads(), 0);
  await n.board.close();
});

test("an unreadable cap.json is reported and applies no cap", async () => {
  const w = await world();
  fs.writeFileSync(w.board.paths.capFile, "{ not json");
  const pass = await w.pass();
  assert.deepEqual(claimed(pass), [1, 2, 3, 4]);
  const warning = pass.find((e) => e.kind === "warning");
  assert.ok(warning !== undefined && /the board's cap is not applied: .*cap\.json is not JSON/.test(formatEntry(warning)), pass.map(formatEntry).join("\n"));
  await w.board.close();
});

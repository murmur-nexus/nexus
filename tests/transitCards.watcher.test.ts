import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { BoardBusyError, openBoard, type BoardService, type OpenBoardOptions } from "../src/transit/board/index.js";
import {
  cardsDir,
  startCardWatcher,
  type CardWatcher,
  type CardWatcherOptions,
  type FileOutcome,
  type WatchReport,
} from "../src/transit/cards/index.js";
import { ageFile, cid, snapshotDir, waitFor, writeCardFile } from "./support/cardFiles.js";
import { holdWriteLock, makeProject } from "./support/transitBoard.js";

const SETTLE = 200;

interface Harness {
  project: string;
  dir: string;
  board: BoardService;
  watcher: CardWatcher;
  reports: WatchReport[];
  errors: unknown[];
  outcomes(): FileOutcome[];
  close(): Promise<void>;
}

async function harness(
  watch: Partial<CardWatcherOptions> = {},
  boardOpts: Partial<OpenBoardOptions> = {},
  before?: (dir: string) => void,
): Promise<Harness> {
  const project = makeProject("cards-watch");
  const dir = cardsDir(project);
  const board = await openBoard({ projectDir: project, ...boardOpts });
  before?.(dir);
  const reports: WatchReport[] = [];
  const errors: unknown[] = [];
  const watcher = await startCardWatcher({
    board,
    dir,
    settleMs: SETTLE,
    debounceMs: 20,
    rescanMs: 0,
    onReport: (r) => reports.push(r),
    onError: (e) => errors.push(e),
    ...watch,
  });
  return {
    project,
    dir,
    board,
    watcher,
    reports,
    errors,
    outcomes: () => reports.flatMap((r) => r.outcomes),
    async close() {
      await watcher.close();
      await board.close();
    },
  };
}

const body = (id: string, title: string, extra = "") => `id = "${id}"\ntitle = "${title}"\n${extra}`;

function created(h: Harness): string[] {
  return h.outcomes().flatMap((o) => (o.kind === "created" ? [o.cardId] : []));
}

test("a file written then renamed in becomes a card; temporary names are never read; the folder is never written", async () => {
  const h = await harness({ rescanMs: 100 });
  try {
    fs.writeFileSync(path.join(h.dir, `${cid(2)}.toml.tmp`), body(cid(2), "tmp"));
    fs.writeFileSync(path.join(h.dir, `.${cid(3)}.toml.part`), body(cid(3), "part"));
    fs.writeFileSync(path.join(h.dir, `.${cid(4)}.toml`), body(cid(4), "dot"));
    fs.writeFileSync(path.join(h.dir, `${cid(5)}.toml.tmp`), `id = "${cid(5)}"\ntitle = "half`);
    writeCardFile(h.dir, cid(1), body(cid(1), "Renamed in"));
    const snapshot = snapshotDir(h.dir);
    await waitFor(() => created(h).length === 1, 5000, "the card");
    await sleep(SETTLE + 300);
    assert.deepEqual(created(h), [cid(1)]);
    assert.deepEqual(h.outcomes().filter((o) => o.kind !== "created"), []);
    assert.deepEqual((await h.board.listCards()).map((c) => c.cardId), [cid(1)]);
    assert.deepEqual(snapshotDir(h.dir), snapshot);
    assert.deepEqual(h.errors, []);
  } finally {
    await h.close();
  }
});

test("a truncated file written in place and completed within the settle window gives one created and no refused", async () => {
  const h = await harness({ rescanMs: 50 });
  try {
    const file = path.join(h.dir, `${cid(1)}.toml`);
    fs.writeFileSync(file, `id = "${cid(1)}"\ntitle = "Hal`);
    await sleep(SETTLE / 2);
    fs.writeFileSync(file, body(cid(1), "Half, then whole"));
    await waitFor(() => created(h).length === 1, 5000, "the card");
    await sleep(SETTLE);
    assert.deepEqual(h.outcomes().map((o) => o.kind), ["created"]);
    assert.equal((await h.board.getCard(cid(1))).title, "Half, then whole");
  } finally {
    await h.close();
  }
});

test("a malformed settled file is reported once, not again on a rescan, and again after its bytes change", async () => {
  const h = await harness();
  try {
    const file = path.join(h.dir, `${cid(1)}.toml`);
    fs.writeFileSync(file, `id = "${cid(1)}"\ntitle = "broken`);
    ageFile(file, SETTLE * 5);
    await h.watcher.scan();
    await h.watcher.scan();
    await h.watcher.scan();
    const refused = h.outcomes().filter((o) => o.kind === "refused");
    assert.equal(refused.length, 1);
    assert.equal(refused[0].kind === "refused" && refused[0].problem.reason, "toml-syntax");

    fs.writeFileSync(file, `id = "${cid(1)}"\ntitle = "still broken`);
    ageFile(file, SETTLE * 5);
    await h.watcher.scan();
    await h.watcher.scan();
    assert.equal(h.outcomes().filter((o) => o.kind === "refused").length, 2);

    fs.writeFileSync(file, body(cid(1), "Fixed"));
    ageFile(file, SETTLE * 5);
    await h.watcher.scan();
    assert.deepEqual(created(h), [cid(1)]);
  } finally {
    await h.close();
  }
});

test("with cardFields, an undeclared field is refused once, not again on a rescan, and created once declared", async () => {
  const h = await harness({ cardFields: [{ name: "estimate", type: "number", options: null }] });
  try {
    const file = path.join(h.dir, `${cid(1)}.toml`);
    fs.writeFileSync(file, body(cid(1), "One", `[fields]\nowner = "ann"\n`));
    ageFile(file, SETTLE * 5);
    await h.watcher.scan();
    await h.watcher.scan();
    const refused = h.outcomes().filter((o) => o.kind === "refused");
    assert.equal(refused.length, 1);
    assert.equal(refused[0].kind === "refused" && refused[0].problem.reason, "undeclared-field");
    assert.deepEqual(await h.board.listCards(), []);

    fs.writeFileSync(file, body(cid(1), "One", `[fields]\nestimate = 2\n`));
    ageFile(file, SETTLE * 5);
    await h.watcher.scan();
    assert.deepEqual(created(h), [cid(1)]);
    assert.equal(h.outcomes().filter((o) => o.kind === "refused").length, 1);
  } finally {
    await h.close();
  }
});

test("five interdependent files written in one pass, dependency last, give five cards with their edges and no refused", async () => {
  const h = await harness();
  try {
    for (let i = 0; i < 5; i++) {
      const deps = i < 4 ? `depends_on = ["${cid(i + 1)}"]\n` : "";
      writeCardFile(h.dir, cid(i), body(cid(i), `Batch card ${i}`, deps));
    }
    await waitFor(() => created(h).length === 5, 8000, "five cards");
    assert.deepEqual(h.outcomes().filter((o) => o.kind === "refused"), []);
    for (let i = 0; i < 4; i++) assert.deepEqual((await h.board.getCard(cid(i))).dependsOn, [cid(i + 1)]);
  } finally {
    await h.close();
  }
});

test("an unresolved dependency waits out its grace: it imports when the dependency arrives", async () => {
  const h = await harness({ unresolvedGraceMs: 2000 });
  try {
    const a = writeCardFile(h.dir, cid(1), body(cid(1), "Needs two", `depends_on = ["${cid(2)}"]\n`));
    ageFile(a, SETTLE * 5);
    await h.watcher.scan();
    assert.deepEqual(h.reports, []);
    const b = writeCardFile(h.dir, cid(2), body(cid(2), "Two"));
    ageFile(b, SETTLE * 5);
    await h.watcher.scan();
    assert.deepEqual(created(h).sort(), [cid(1), cid(2)]);
    assert.deepEqual(h.outcomes().filter((o) => o.kind === "refused"), []);
    assert.deepEqual((await h.board.getCard(cid(1))).dependsOn, [cid(2)]);
  } finally {
    await h.close();
  }
});

test("an unresolved dependency whose grace expires is reported once, naming the id", async () => {
  const h = await harness({ unresolvedGraceMs: 300, rescanMs: 50 });
  try {
    const a = writeCardFile(h.dir, cid(1), body(cid(1), "Needs nine", `depends_on = ["${cid(9)}"]\n`));
    ageFile(a, SETTLE * 5);
    await waitFor(() => h.outcomes().length > 0, 5000, "the refusal");
    await sleep(300);
    const outcomes = h.outcomes();
    assert.equal(outcomes.length, 1);
    assert.equal(outcomes[0].kind, "refused");
    if (outcomes[0].kind === "refused") {
      assert.equal(outcomes[0].problem.reason, "unresolved-dependency");
      assert.equal(outcomes[0].problem.missingId, cid(9));
    }
    assert.deepEqual(await h.board.listCards(), []);
  } finally {
    await h.close();
  }
});

test("a file removed while the watcher runs archives its card, with one card-archived event", async () => {
  const h = await harness();
  try {
    const file = writeCardFile(h.dir, cid(1), body(cid(1), "Doomed"));
    await waitFor(() => created(h).length === 1, 5000, "the card");
    fs.rmSync(file);
    await waitFor(() => h.reports.some((r) => r.archived.length > 0), 5000, "the archive");
    const archived = h.reports.flatMap((r) => r.archived);
    assert.deepEqual(archived, [{ path: file, cardId: cid(1), number: 1 }]);
    assert.notEqual((await h.board.getCard(cid(1))).archivedAt, null);
    const events = (await h.board.listEvents()).filter((e) => e.kind === "card-archived");
    assert.equal(events.length, 1);
    assert.deepEqual(events[0].payload, { source: "card-file", path: file, reason: "file-removed" });
    await h.watcher.scan();
    assert.equal((await h.board.listEvents()).filter((e) => e.kind === "card-archived").length, 1);
  } finally {
    await h.close();
  }
});

test("a file present when the watcher starts, then removed, archives its card too", async () => {
  let file = "";
  const h = await harness({}, {}, (dir) => {
    file = writeCardFile(dir, cid(1), body(cid(1), "There at start"));
    ageFile(file, SETTLE * 5);
  });
  try {
    assert.deepEqual(h.watcher.firstReport.outcomes.map((o) => o.kind), ["created"]);
    fs.rmSync(file);
    await h.watcher.scan();
    assert.deepEqual(h.reports.flatMap((r) => r.archived).map((a) => a.cardId), [cid(1)]);
  } finally {
    await h.close();
  }
});

test("removing the folder archives nothing and calls onError", async () => {
  const h = await harness();
  try {
    const file = writeCardFile(h.dir, cid(1), body(cid(1), "Kept"));
    ageFile(file, SETTLE * 5);
    await h.watcher.scan();
    fs.rmSync(h.dir, { recursive: true });
    await h.watcher.scan();
    assert.ok(h.errors.some((e) => e instanceof Error && e.message === `${h.dir} is missing; no card is archived`));
    assert.equal((await h.board.getCard(cid(1))).archivedAt, null);
    assert.deepEqual(h.reports.flatMap((r) => r.archived), []);
  } finally {
    await h.close();
  }
});

test("a board error during a scan goes to onError, records nothing, and the next scan retries", async () => {
  const h = await harness({}, { busy: { busyTimeoutMs: 0, maxAttempts: 1 } });
  try {
    const file = writeCardFile(h.dir, cid(1), body(cid(1), "Busy"));
    ageFile(file, SETTLE * 5);
    const lock = holdWriteLock(h.board.paths.contentFile);
    try {
      await h.watcher.scan();
    } finally {
      lock.release();
    }
    assert.ok(h.errors.some((e) => e instanceof BoardBusyError));
    assert.deepEqual(h.reports, []);
    await h.watcher.scan();
    assert.deepEqual(created(h), [cid(1)]);
  } finally {
    await h.close();
  }
});

test("close is idempotent, stops scanning, and leaves the board open", async () => {
  const h = await harness({ rescanMs: 20 });
  await h.watcher.close();
  await h.watcher.close();
  const file = writeCardFile(h.dir, cid(1), body(cid(1), "After close"));
  ageFile(file, SETTLE * 5);
  assert.deepEqual(await h.watcher.scan(), { outcomes: [], archived: [], unchanged: 0 });
  await sleep(100);
  assert.deepEqual(h.reports, []);
  assert.deepEqual(await h.board.listCards(), []);
  await h.board.close();
});

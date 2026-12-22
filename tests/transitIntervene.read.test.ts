// `ls`, `show` and `deliverables` (S2, S3): read through the board service,
// agreeing with `status`, printing the capsule's own words and nothing else.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { formatWait } from "../src/transit/admission/index.js";
import { openBoard } from "../src/transit/board/index.js";
import { showViewOf } from "../src/transit/intervene/history.js";
import {
  changedWhileRunning,
  chosenEntryOf,
  cleanText,
  formatEventLine,
  formatShow,
  reportSummaryLine,
  sortForLs,
  utcMinute,
  type ShowView,
} from "../src/transit/intervene/read.js";
import type { BoardEvent, Transition } from "../src/transit/board/index.js";
import { explainAdmission } from "../src/transit/run/index.js";
import { createWorkspaceProvider } from "../src/transit/workspace/index.js";
import { cli, produce } from "./support/intervene.js";
import { fakeClock, makeProject, plantLease } from "./support/transitBoard.js";
import { dmn, loadTestPreset, makeRunProject, seedCards } from "./support/transitRun.js";

/** The content line of a row attached before nexus kept content hashes, as `produce` attaches them. */
const PRE_CONTENT = "      content not recorded: attached before nexus kept content hashes";

test("S2: ls lists the board in preset order, aligned, and agrees with status", async () => {
  const p = makeRunProject({ stages: [{ name: "Backlog", roster: null }, { name: "Work" }, { name: "Review" }] });
  const board = await openBoard({ projectDir: p.dir });
  try {
    // Board order (by stage name) is Backlog, Review, Work; preset order puts Work before Review.
    const cards = await seedCards(board, [
      { title: "In review", stage: "Review" },
      { title: "Working", stage: "Work" },
      { title: "Waiting", stage: "Backlog" },
      { title: "Stuck", stage: "Work" },
      { title: "Old", stage: "Backlog" },
      { title: "Leased", stage: "Work" },
    ]);
    await board.write((tx) => {
      tx.setCardStatus(cards[3].cardId, "stalled");
      tx.appendEvent({ cardId: cards[3].cardId, kind: "card-stalled", needsHuman: true, reason: "the run failed" });
      tx.archiveCard(cards[4].cardId);
    });
    plantLease(board.paths.leaseFile, { cardId: cards[5].cardId, track: "Work", daemonId: dmn(1), fence: 1, acquiredAt: Date.now(), expiresAt: Date.now() + 600_000 });

    const ls = await cli(p.dir, ["ls"]);
    assert.equal(ls.code, 0, ls.err);
    assert.equal(
      ls.out,
      [
        "card 3  Backlog  idle                     Waiting",
        "card 2  Work     idle                     Working",
        "card 4  Work     stalled, needs a person  Stuck",
        "card 6  Work     idle, running            Leased",
        "card 1  Review   idle                     In review",
        "",
      ].join("\n"),
    );
    const work = await cli(p.dir, ["ls", "--stage", "Work"]);
    assert.deepEqual(work.out.split("\n").filter(Boolean).map((l) => l.split(/\s+/)[1]), ["2", "4", "6"]);
    const all = await cli(p.dir, ["ls", "--all"]);
    assert.match(all.out, /card 5  Backlog  idle, archived\s+Old/);

    const status = await cli(p.dir, ["status"]);
    const needing = status.out.split("\nrunning\n")[0];
    for (const line of ls.out.trim().split("\n")) {
      const n = line.split(/\s+/)[1];
      assert.equal(line.includes("needs a person"), needing.includes(`card ${n}  `), line);
    }

    fs.rmSync(p.presetFile);
    const noPreset = await cli(p.dir, ["ls"]);
    assert.deepEqual(noPreset.out.trim().split("\n").map((l) => l.split(/\s+/)[1]), ["3", "1", "2", "4", "6"]);
    assert.deepEqual(await cli(p.dir, ["ls", "--stage", "Nowhere"]), { code: 0, out: "no cards in Nowhere\n", err: "" });
  } finally {
    await board.close();
  }
});

test("sortForLs puts stages the preset lacks after all others, in board order", async () => {
  const p = makeRunProject({ stages: [{ name: "A" }, { name: "B" }] });
  const preset = await loadTestPreset(p.presetFile);
  const card = (n: number, stage: string, position: number) => ({ card: { cardId: `c${n}`, number: n, stage, position } as never });
  const rows = [card(1, "Gone", 0), card(2, "B", 0), card(3, "Lost", 0), card(4, "A", 5), card(5, "A", 1)];
  assert.deepEqual(sortForLs(rows, preset).map((r) => (r.card as { number: number }).number), [5, 4, 2, 1, 3]);
});

test("S3: show prints every section in order, the capsule's own summary, ten events, and no exit code", async () => {
  const p = makeRunProject({ stages: [{ name: "Design" }, { name: "Work", epicSlots: 1 }, { name: "Review" }] });
  const board = await openBoard({ projectDir: p.dir });
  try {
    const [dep, card, held] = await seedCards(board, [
      { title: "Shared client", stage: "Design" },
      { title: "Rate \x1b[31mlimits\x1b[0m", stage: "Work", epic: "api", dependsOn: [0] },
      { title: "Second in epic", stage: "Design", epic: "api" },
    ]);
    const provider = (await createWorkspaceProvider({ type: "tmpdir", config: { root: p.workspaceRoot } }, { projectDir: p.dir }))!;
    const { handle } = await provider.provision({ cardId: card.cardId, stage: "Work" });
    fs.writeFileSync(path.join(handle.path, "plan.md"), "# plan\n");
    await board.write((tx) => {
      tx.setField(card.cardId, { name: "owner", type: "text", value: "ana" });
      tx.setField(card.cardId, { name: "priority", type: "number", value: "2" });
    });
    await produce(board, card.cardId, "Design", [{ name: "spec", uri: "https://example.test/spec" }]);
    await produce(board, card.cardId, "Work", [{ name: "plan", kind: "plan", uri: "plan.md" }], { summary: "Per-key limits are missing." });
    await board.write((tx) => {
      tx.putStageNote({ cardId: card.cardId, stage: "Design", originStage: "Work", body: "Name the limits.\nAnd the keys.\nAnd the window." });
      for (let i = 0; i < 11; i++) tx.appendEvent({ cardId: card.cardId, kind: "card-updated", payload: { i } });
      tx.setCardStatus(card.cardId, "stalled");
      tx.appendEvent({ cardId: card.cardId, kind: "card-stalled", needsHuman: true, reason: "the run failed\nsee the log" });
      tx.setCardStatus(held.cardId, "complete");
    });

    const show = await cli(p.dir, ["show", "2"]);
    assert.equal(show.code, 0, show.err);
    const lines = show.out.trimEnd().split("\n");
    assert.equal(lines[0], "card 2  Rate limits");
    assert.doesNotMatch(show.out, /\x1b/);
    assert.match(lines[1], /^stage    Work · stalled · visit 1$/);
    assert.match(lines[2], new RegExp(`^id       ${card.cardId} · epic api$`));
    assert.match(lines[3], /^needs a person since \d{4}-\d\d-\d\d \d\d:\d\d UTC$/);
    assert.deepEqual(lines.slice(4, 6), ["    the run failed", "    see the log"]);
    // Card 2 depends on card 1, still in Design: `mv 2 Review` would be refused, so it is named, not offered.
    assert.deepEqual(lines.slice(6, 11), [
      "    $ nexus transit retry 2",
      "      keeps everything if the session of Work's team lead can be continued; else drops this visit's files and deliverables at Work and starts a new conversation. Preview: nexus transit retry 2 --dry-run",
      "    $ nexus transit park 2",
      "      drops nothing: keeps every commit, deliverable and conversation; nothing runs the card until nexus transit retry 2",
      '    not offered: nexus transit mv 2 Review: card 2 cannot enter Review: dependencies: 1 of 1 dependencies has not cleared Review; held by #1 "Shared client" (Design); released when each has moved past Review',
    ]);
    assert.equal(lines[11], `workspace ${handle.path} · present`);
    assert.equal(lines[12], "run      none at Work");
    const order = ["fields", "depends on", "deliverables", "notes", "last report", "recent events"].map((h) => lines.indexOf(h));
    assert.deepEqual([...order].sort((a, b) => a - b), order);
    assert.ok(order.every((i) => i > 12));
    assert.ok(lines.includes("  owner  ana"));
    assert.ok(lines.includes(`  card ${dep.number}  Design · idle  Shared client`));
    assert.ok(lines.includes("  Work  plan  plan  plan.md"));
    assert.ok(lines.includes("  for Design from Work  Name the limits. (+2 more lines)"));
    assert.ok(lines.includes('  "Per-key limits are missing." — the capsule\'s own summary'));
    assert.equal(lines.length - lines.indexOf("recent events") - 1, 10);
    assert.doesNotMatch(show.out, /exit code/);

    const held2 = await cli(p.dir, ["show", "3"]);
    const preset = await loadTestPreset(p.presetFile);
    const explained = await explainAdmission({ board, preset, cardId: held.cardId });
    assert.ok(explained && !explained.decision.admitted);
    assert.ok(held2.out.includes(`waiting  ${formatWait(explained.decision.wait)}`), held2.out);

    const deliverables = await cli(p.dir, ["deliverables", "2"]);
    assert.equal(
      deliverables.out,
      [
        `workspace present · ${handle.path}`,
        "Design",
        "  doc v1  spec  https://example.test/spec",
        PRE_CONTENT,
        "Work",
        `  plan v1  plan  plan.md → ${path.join(handle.path, "plan.md")}`,
        PRE_CONTENT,
        "",
      ].join("\n"),
    );
    assert.deepEqual(await cli(p.dir, ["deliverables", "2", "--kind", "nope"]), {
      code: 0,
      out: `workspace present · ${handle.path}\ncard 2 has no deliverables of kind "nope"\n`,
      err: "",
    });
    assert.deepEqual(await cli(p.dir, ["show", "99"]), { code: 1, out: "", err: "nexus transit show: no card 99 on the board\n" });
    assert.equal((await cli(p.dir, ["show", "nope!"])).code, 2);
  } finally {
    await board.close();
  }

  const empty = makeProject("intervene-noboard");
  const none = await cli(empty, ["show", "1"]);
  assert.equal(none.code, 1);
  assert.equal(none.err, `nexus transit: no board in ${empty}: ${path.join(empty, ".nexus", "transit", "board", "content.doltlite")} does not exist\n`);
  assert.equal(fs.existsSync(path.join(empty, ".nexus", "transit", "board")), false);
});

test("superseded deliverables: show and deliverables leave them out and say how many; --all lists them, marked", async () => {
  const p = makeRunProject({ stages: [{ name: "Design" }, { name: "Work" }, { name: "Review" }] });
  const board = await openBoard({ projectDir: p.dir });
  try {
    const [card] = await seedCards(board, [{ title: "Rate limits", stage: "Work" }]);
    await produce(board, card.cardId, "Design", [{ name: "spec" }]);
    await produce(board, card.cardId, "Work", [{ name: "build", kind: "implementation-record" }]);
    await produce(board, card.cardId, "Review", [{ name: "review-1", kind: "assessment" }]);
    const supersede = (producers: string[]) =>
      board.write((tx) => {
        const t = tx.recordTransition({ cardId: card.cardId, fromStage: "Review", toStage: "Work", outcome: "routed", exit: "return_to", actor: dmn(1) });
        tx.supersedeDeliverables(card.cardId, producers, t.transitionId);
        return t;
      });
    const back = await supersede(["Work", "Review"]);
    const mark = ` (superseded ${utcMinute(back.at)})`;

    const show = (await cli(p.dir, ["show", "1"])).out.split("\n");
    const at = show.indexOf("deliverables");
    assert.deepEqual(show.slice(at + 1, at + 3), [
      "  Design  doc  spec  https://example.test/spec",
      "  2 superseded or replaced not shown: nexus transit deliverables 1 --all",
    ]);

    assert.deepEqual(await cli(p.dir, ["deliverables", "1"]), {
      code: 0,
      out: ["Design", "  doc v1  spec  https://example.test/spec", PRE_CONTENT, "2 superseded or replaced not shown: --all lists them", ""].join("\n"),
      err: "",
    });
    assert.deepEqual(await cli(p.dir, ["deliverables", "1", "--kind", "assessment"]), {
      code: 0,
      out: ['card 1 has no current deliverables of kind "assessment"', "1 superseded or replaced not shown: --all lists them", ""].join("\n"),
      err: "",
    });
    assert.deepEqual(await cli(p.dir, ["deliverables", "1", "--all", "--kind", "assessment"]), {
      code: 0,
      out: ["Review", `  assessment v1  review-1  https://example.test/review-1${mark}`, PRE_CONTENT, ""].join("\n"),
      err: "",
    });
    assert.deepEqual(await cli(p.dir, ["deliverables", "1", "--all"]), {
      code: 0,
      out: [
        "Design",
        "  doc v1  spec  https://example.test/spec",
        PRE_CONTENT,
        "Work",
        `  implementation-record v1  build  https://example.test/build${mark}`,
        PRE_CONTENT,
        "Review",
        `  assessment v1  review-1  https://example.test/review-1${mark}`,
        PRE_CONTENT,
        "",
      ].join("\n"),
      err: "",
    });
    assert.equal((await cli(p.dir, ["deliverables", "1", "--all", "--kind", "nope"])).out, 'card 1 has no deliverables of kind "nope"\n');

    await supersede(["Design"]);
    assert.deepEqual(await cli(p.dir, ["deliverables", "1"]), {
      code: 0,
      out: ["card 1 has no current deliverables", "3 superseded or replaced not shown: --all lists them", ""].join("\n"),
      err: "",
    });
    const all = (await cli(p.dir, ["show", "1"])).out.split("\n");
    assert.deepEqual(all.slice(all.indexOf("deliverables") + 1, all.indexOf("deliverables") + 3), [
      "  none",
      "  3 superseded or replaced not shown: nexus transit deliverables 1 --all",
    ]);
  } finally {
    await board.close();
  }
});

test("the summary rule: concluded words verbatim, else why there are none", () => {
  const report = (extra: unknown) => ({ outcome: "failed", extra }) as never;
  assert.equal(reportSummaryLine(report({ report: { state: "concluded", summary: "Done.", outcome: "success" } })), '"Done." — the capsule\'s own summary');
  assert.equal(
    reportSummaryLine(report({ report: { state: "concluded", summary: "  ", outcome: "rejected" } })),
    'no summary: the capsule concluded "rejected" and wrote no summary',
  );
  assert.equal(reportSummaryLine(report({ report: { state: "refused" } })), "no summary: transit refused this run's task report");
  assert.equal(reportSummaryLine(report({ report: { state: "never-reported" } })), "no summary: this run filed no task report");
  assert.equal(reportSummaryLine(report({ exitCode: 1 })), "no summary: this run filed no task report");
  assert.equal(cleanText("a\tb\x1b[2Jc\x9bd\ne\x7f"), "a bcde");
  const line = formatEventLine({ eventId: "e", boardId: "b", cardId: "c", kind: "card-stalled", name: null, payload: null, needsHuman: true, reason: "why\nmore", at: Date.UTC(2026, 9, 24, 8, 5, 3), actor: null, actorReason: null });
  assert.equal(line, "2026-10-24 08:05:03 UTC  card-stalled  why ↵ more  (needs a person)");
});

test("show's workspace line: released with when and where, else the provider's path and state, right after waiting", () => {
  const view = (workspace: ShowView["workspace"], waiting: string | null = null): ShowView => ({
    card: { cardId: "crd_x", number: 7, title: "T", stage: "Done", status: "idle", running: false, legacyId: null, epic: null, archivedAt: null, touches: [] as string[] } as ShowView["card"],
    track: null,
    visit: 1,
    chosen: null,
    open: null,
    resolved: null,
    ways: null,
    notOffered: null,
    waiting,
    workspace,
    runBlock: ["run      none at Done"],
    changedWhileRunning: null,
    fields: [],
    dependencies: [],
    deliverables: [],
    hidden: 0,
    notes: [],
    lastReport: null,
    events: [],
    rounds: [],
  });
  const at = Date.UTC(2026, 9, 28, 14, 5);
  assert.equal(formatShow(view({ state: "released", at, path: "/w/crd_x", keptBranch: null }))[3], "workspace released 2026-10-28 14:05 UTC · was /w/crd_x");
  for (const state of ["present", "missing", "foreign"] as const) {
    assert.equal(formatShow(view({ state, path: "/w/crd_x", base: null }))[3], `workspace /w/crd_x · ${state}`);
  }
  const both = formatShow(view({ state: "present", path: "/w/\x1b[31mx", base: null }, "workspace-budget: full"));
  assert.deepEqual(both.slice(3, 6), ["waiting  workspace-budget: full", `workspace ${cleanText("/w/\x1b[31mx")} · present`, "run      none at Done"]);
  assert.doesNotMatch(both.join("\n"), /\x1b/);
  assert.equal(formatShow(view(null))[3], "run      none at Done");
});

test("show's workspace line: a release that kept the card's branch names the ref, the commit's first 12 and the repo; without one it is as before", () => {
  const view = (workspace: ShowView["workspace"]): ShowView => ({
    card: { cardId: "crd_x", number: 7, title: "T", stage: "Done", status: "idle", running: false, legacyId: null, epic: null, archivedAt: null, touches: [] as string[] } as ShowView["card"],
    track: null,
    visit: 1,
    chosen: null,
    open: null,
    resolved: null,
    ways: null,
    notOffered: null,
    waiting: null,
    workspace,
    runBlock: ["run      none at Done"],
    changedWhileRunning: null,
    fields: [],
    dependencies: [],
    deliverables: [],
    hidden: 0,
    notes: [],
    lastReport: null,
    events: [],
    rounds: [],
  });
  const at = Date.UTC(2026, 10, 5, 9, 30);
  const commit = "0123456789abcdef0123456789abcdef01234567";
  assert.equal(
    formatShow(view({ state: "released", at, path: "/w/crd_x", keptBranch: { ref: "refs/heads/transit/crd_x", commit, repo: "/p/proj" } }))[3],
    "workspace released 2026-11-05 09:30 UTC · was /w/crd_x · work kept on refs/heads/transit/crd_x at 0123456789ab in /p/proj",
  );
  assert.equal(formatShow(view({ state: "released", at, path: "/w/crd_x", keptBranch: null }))[3], "workspace released 2026-11-05 09:30 UTC · was /w/crd_x");
  const dirty = formatShow(view({ state: "released", at, path: "/w/x", keptBranch: { ref: "refs/heads/\x1b[31mt", commit, repo: "/p/\x1b[2Jq" } }))[3]!;
  assert.doesNotMatch(dirty, /\x1b/);
  assert.equal(dirty, `workspace released 2026-11-05 09:30 UTC · was /w/x · work kept on ${cleanText("refs/heads/\x1b[31mt")} at 0123456789ab in ${cleanText("/p/\x1b[2Jq")}`);
});

test("show's rounds line sits right under stage, one entry per capped exit; without capped exits there is none", () => {
  const view = (rounds: ShowView["rounds"], chosen: ShowView["chosen"] = null): ShowView => ({
    card: { cardId: "crd_x", number: 7, title: "T", stage: "Review", status: "stalled", running: false, legacyId: null, epic: null, archivedAt: null, touches: [] as string[] } as ShowView["card"],
    track: null,
    visit: 4,
    chosen,
    open: null,
    resolved: null,
    ways: null,
    notOffered: null,
    waiting: null,
    workspace: null,
    runBlock: ["run      none at Review"],
    changedWhileRunning: null,
    fields: [],
    dependencies: [],
    deliverables: [],
    hidden: 0,
    notes: [],
    lastReport: null,
    events: [],
    rounds,
  });
  const capped = formatShow(
    view([
      { label: "Review rejected", exit: "Review", outcome: "rejected", to: "Build", used: 2, maxRounds: 3 },
      { label: "Verify rejected", exit: "Verify", outcome: "rejected", to: "Build", used: 0, maxRounds: 2 },
    ]),
  );
  assert.deepEqual(capped.slice(0, 4), [
    "card 7  T",
    "stage    Review · stalled · visit 4",
    "rounds   Review rejected: 2 of 3 · Verify rejected: 0 of 2",
    "id       crd_x",
  ]);
  // A chosen line (23ade1b4) comes after the rounds line.
  const both = formatShow(
    view([{ label: "Review rejected", exit: "Review", outcome: "rejected", to: "Build", used: 1, maxRounds: 3 }], {
      to: "Review",
      from: "Build",
      at: Date.UTC(2026, 10, 6, 14, 2),
      deliverableId: "dlv_1",
      by: { kind: "plan", name: "plan" },
    }),
  );
  assert.deepEqual(both.slice(1, 4), [
    "stage    Review · stalled · visit 4",
    "rounds   Review rejected: 1 of 3",
    'chosen   Review by plan "plan" · from Build · 2026-11-06 14:02 UTC',
  ]);
  const plain = formatShow(view([]));
  assert.deepEqual(plain.slice(0, 3), ["card 7  T", "stage    Review · stalled · visit 4", "id       crd_x"]);
  assert.ok(!plain.some((line) => line.startsWith("rounds")));
});

// ── a resolved card that stays stalled (S6) ──────────────────────────────

const HINT = (n: number, next: string) =>
  `nothing runs it until a person moves it on: nexus transit retry ${n}, nexus transit mv ${n} ${next} or nexus transit park ${n}`;

function stalledView(resolved: ShowView["resolved"]): ShowView {
  return {
    card: { cardId: "crd_x", number: 3, title: "T", stage: "Design", status: "stalled", running: false, legacyId: null, epic: null, archivedAt: null, touches: [] as string[] } as ShowView["card"],
    track: null,
    visit: 1,
    chosen: null,
    open: null,
    resolved,
    ways: null,
    notOffered: null,
    waiting: null,
    workspace: null,
    runBlock: ["run      none at Design"],
    changedWhileRunning: null,
    fields: [],
    dependencies: [],
    deliverables: [],
    hidden: 0,
    notes: [],
    lastReport: null,
    events: [],
    rounds: [],
  };
}

test("S6: formatShow prints the resolved line as line 4, right after id; with resolved null nothing new", () => {
  const at = Date.UTC(2026, 10, 3, 9, 12);
  const lines = formatShow(stalledView({ at, hint: HINT(3, "Work") }));
  assert.equal(lines[3], `resolved 2026-11-03 09:12 UTC; ${HINT(3, "Work")}`);
  assert.equal(lines[4], "run      none at Design");
  const plain = formatShow(stalledView(null));
  assert.equal(plain[3], "run      none at Design");
  assert.deepEqual(lines.filter((_, i) => i !== 3), plain);
});

test("S6: show on a resolved stalled card has the resolved line once; a card with an open item has none", async () => {
  const p = makeRunProject({ stages: [{ name: "Build" }, { name: "Check" }] });
  const board = await openBoard({ projectDir: p.dir });
  try {
    const cards = await seedCards(board, [
      { title: "Teach the dog to sit", stage: "Build" },
      { title: "Teach the dog to stay", stage: "Build" },
    ]);
    for (const c of cards) {
      await board.write((tx) => {
        tx.setCardStatus(c.cardId, "stalled");
        tx.appendEvent({ cardId: c.cardId, kind: "card-stalled", needsHuman: true, reason: "the run failed" });
      });
    }
    const resolve = await cli(p.dir, ["resolve", "1"]);
    assert.equal(resolve.code, 0, resolve.err);
    const at = (await board.listEvents({ cardId: cards[0].cardId })).filter((e) => e.kind === "needs-human-resolved").at(-1)!.at;

    const one = await cli(p.dir, ["show", "1"]);
    assert.equal(one.code, 0, one.err);
    const lines = one.out.split("\n");
    // show loads the preset, so the hint names the next stage.
    const expected = `resolved ${utcMinute(at)}; ${HINT(1, "Check")}`;
    assert.equal(lines[3], expected);
    assert.equal(lines.filter((l) => l.startsWith("resolved ")).length, 1);
    assert.ok(!one.out.includes("needs a person since"));

    const two = await cli(p.dir, ["show", "2"]);
    assert.equal(two.code, 0, two.err);
    assert.equal(two.out.split("\n")[3].startsWith("needs a person since "), true);
    assert.ok(!two.out.split("\n").some((l) => l.startsWith("resolved ")));
  } finally {
    await board.close();
  }
});

test("S6: show --at's view (showViewOf) has no resolved line", () => {
  const card = { cardId: "crd_x", boardId: "brd_x", number: 3, title: "T", stage: "Design", status: "stalled", position: 1, epic: null, legacyId: null, archivedAt: null, createdAt: 0, updatedAt: 0, dependsOn: [], touches: [] };
  const view = showViewOf({
    card,
    deletedAt: null,
    fields: [],
    dependencies: [],
    deliverables: [],
    notes: [],
    open: null,
    transitions: [],
    lastReport: null,
    recentEvents: [],
  } as Parameters<typeof showViewOf>[0]);
  assert.equal(view.resolved, null);
});

// b0e44943: a change written while the card runs is named in show.

function boardEvent(kind: string, payload: unknown, at: number): BoardEvent {
  return { eventId: `evt_${at}`, boardId: "brd_1", cardId: "crd_x", kind, name: null, payload, needsHuman: false, reason: null, at, actor: null, actorReason: null };
}

test("changedWhileRunning: null unless running and updated after the latest claim; else the union, the sources and the newest time", () => {
  const T = Date.UTC(2026, 10, 6, 12, 0);
  const claim = (at: number) => boardEvent("card-claimed", { track: "Work", fence: 1, visit: 1, sessionId: "ses_1" }, at);
  const byCommand = (at: number, changed: string[], actor = "ann via nexus transit edit") =>
    boardEvent("card-updated", { source: "command", command: "edit", actor, changed }, at);
  const byFile = (at: number, changed: string[]) => boardEvent("card-updated", { source: "card-file", path: ".nexus/transit/cards/c.toml", changed }, at);

  const events = [byCommand(T - 3, ["epic"]), claim(T - 2), byCommand(T - 1, ["title"]), byFile(T, ["fields.b", "title"]), byCommand(T + 1, ["fields.a"])];
  assert.equal(changedWhileRunning({ running: false }, events), null);
  assert.equal(changedWhileRunning({ running: true }, [byCommand(T - 3, ["epic"]), claim(T - 2)]), null);
  assert.equal(changedWhileRunning({ running: true }, [claim(T - 9), byCommand(T - 3, ["epic"]), claim(T - 2)]), null);
  assert.deepEqual(changedWhileRunning({ running: true }, events), {
    changed: ["fields.a", "fields.b", "title"],
    by: ["ann via nexus transit edit", "the card file .nexus/transit/cards/c.toml"],
    at: T + 1,
  });
});

test("show prints the changed while running line right after the run block", () => {
  const at = Date.UTC(2026, 10, 6, 12, 7);
  const view: ShowView = {
    card: { cardId: "crd_x", number: 7, title: "T", stage: "Work", status: "idle", running: true, legacyId: null, epic: null, archivedAt: null, touches: [] as string[] } as ShowView["card"],
    track: null,
    visit: 1,
    chosen: null,
    open: null,
    resolved: null,
    ways: null,
    notOffered: null,
    waiting: null,
    workspace: null,
    runBlock: ["run      ses_1 at Work"],
    changedWhileRunning: { changed: ["fields.a", "title"], by: ["ann via nexus transit edit", "the card file \x1b[31mc.toml"], at },
    fields: [],
    dependencies: [],
    deliverables: [],
    hidden: 0,
    notes: [],
    lastReport: null,
    events: [],
  rounds: [],
  };
  const lines = formatShow(view);
  const run = lines.indexOf("run      ses_1 at Work");
  assert.equal(
    lines[run + 1],
    `changed while running: fields.a, title by ann via nexus transit edit, ${cleanText("the card file \x1b[31mc.toml")} at 2026-11-06 12:07 UTC; ` +
      "the run in flight keeps what it was briefed with, and the card's next stage reads the new values",
  );
  assert.doesNotMatch(lines.join("\n"), /\x1b/);
  assert.equal(lines[run + 2], "fields");
  assert.ok(!formatShow({ ...view, changedWhileRunning: null }).some((l) => l.startsWith("changed while running")));
});

// ── The chosen line (23ade1b4) ──────────────────────────────────────────────

function transition(fields: Partial<Transition> & Pick<Transition, "toStage" | "outcome">): Transition {
  return {
    transitionId: `t_${fields.at ?? 0}`,
    cardId: "crd_x",
    fromStage: "Triage",
    fromTrack: null,
    toTrack: null,
    exit: null,
    chosenBy: null,
    reportId: null,
    reportOutcome: null,
    sessionId: null,
    formationId: null,
    scriptId: null,
    resultSummary: null,
    actor: "dmn_x",
    at: 0,
    ...fields,
  };
}

test("chosenEntryOf: the latest entry into the card's stage that is not a stall, when a deliverable chose it", () => {
  const AT = Date.UTC(2026, 10, 6, 14, 2);
  const plan = { deliverableId: "dlv_1", kind: "plan", name: "plan" };
  const chosen = transition({ toStage: "Build", toTrack: "standard", outcome: "routed", exit: "to", chosenBy: "dlv_1", at: AT });
  const want = { to: "Build.standard", from: "Triage", at: AT, deliverableId: "dlv_1", by: { kind: "plan", name: "plan" } };
  assert.deepEqual(chosenEntryOf({ stage: "Build" }, [chosen], [plan]), want);
  // A stall in place after it keeps the line.
  const stall = transition({ fromStage: "Build", fromTrack: "standard", toStage: "Build", toTrack: "standard", outcome: "stalled", at: AT + 1 });
  assert.deepEqual(chosenEntryOf({ stage: "Build" }, [chosen, stall], [plan]), want);
  // A later entry that no deliverable chose (a manual move) has no line.
  const manual = transition({ fromStage: "Build", toStage: "Build", toTrack: "frontier", outcome: "manual", at: AT + 2 });
  assert.equal(chosenEntryOf({ stage: "Build" }, [chosen, manual], [plan]), null);
  // Another stage, or no chosen entry at all.
  assert.equal(chosenEntryOf({ stage: "Review" }, [chosen], [plan]), null);
  assert.equal(chosenEntryOf({ stage: "Build" }, [transition({ toStage: "Build", outcome: "routed", exit: "to" })], [plan]), null);
  // The row gone: the id stays, the kind and name do not.
  assert.deepEqual(chosenEntryOf({ stage: "Build" }, [chosen], []), { ...want, by: null });
});

test("show's chosen line sits right after the stage line; a removed row reads by id; names are cleaned", () => {
  const AT = Date.UTC(2026, 10, 6, 14, 2);
  const view = (chosen: ShowView["chosen"]): ShowView => ({
    card: { cardId: "crd_x", number: 7, title: "T", stage: "Build", status: "idle", running: false, legacyId: null, epic: null, archivedAt: null, touches: [] as string[] } as ShowView["card"],
    track: "standard",
    visit: 1,
    chosen,
    open: null,
    resolved: null,
    ways: null,
    notOffered: null,
    waiting: null,
    workspace: null,
    runBlock: ["run      none at Build.standard"],
    changedWhileRunning: null,
    fields: [],
    dependencies: [],
    deliverables: [],
    hidden: 0,
    notes: [],
    lastReport: null,
    events: [],
   rounds: [],
  });
  const base = { to: "Build.standard", from: "Triage", at: AT, deliverableId: "dlv_1" };
  const lines = formatShow(view({ ...base, by: { kind: "plan", name: "plan" } }));
  assert.equal(lines[1], "stage    Build.standard · idle · visit 1");
  assert.equal(lines[2], 'chosen   Build.standard by plan "plan" · from Triage · 2026-11-06 14:02 UTC');
  assert.match(lines[3], /^id {7}crd_x$/);
  assert.equal(formatShow(view({ ...base, by: null }))[2], "chosen   Build.standard by deliverable dlv_1 (removed) · from Triage · 2026-11-06 14:02 UTC");
  const dirty = formatShow(view({ ...base, by: { kind: "plan", name: "the\x1b[31m plan" } }))[2];
  assert.equal(dirty, 'chosen   Build.standard by plan "the plan" · from Triage · 2026-11-06 14:02 UTC');
  assert.equal(formatShow(view(null)).some((l) => l.startsWith("chosen")), false);
});

test("show and show --json print the chosen entry; after the row is removed, by id; after a manual move, none", async () => {
  const AT = Date.UTC(2026, 10, 6, 14, 2);
  const p = makeRunProject({ stages: [{ name: "Triage", roster: null }, { name: "Build", tracks: true }, { name: "Done", roster: null }] });
  const board = await openBoard({ projectDir: p.dir, clock: fakeClock(AT) });
  let planId = "";
  try {
    const [card] = await seedCards(board, [{ title: "Chosen", stage: "Triage" }]);
    planId = await board.write((tx) => {
      const report = tx.recordReport({ cardId: card.cardId, stage: "Triage", sessionId: "ses_1", outcome: "success" });
      const plan = tx.addDeliverable({ cardId: card.cardId, name: "plan", kind: "plan", uri: "plan.md", producedBy: "Triage", reportId: report.reportId });
      tx.moveCard(card.cardId, { stage: "Build" });
      tx.recordTransition({
        cardId: card.cardId,
        fromStage: "Triage",
        toStage: "Build",
        toTrack: "b",
        outcome: "routed",
        exit: "to",
        chosenBy: plan.deliverableId,
        reportId: report.reportId,
        actor: dmn(1),
      });
      const chosenBy = { deliverableId: plan.deliverableId, name: "plan", kind: "plan", uri: "plan.md" };
      tx.appendEvent({ cardId: card.cardId, kind: "card-routed", payload: { from: "Triage", to: "Build.b", exit: "to_chosen", direction: "forward", chosenBy, visit: 1 } });
      return plan.deliverableId;
    });
  } finally {
    await board.close();
  }
  try {
    const show = await cli(p.dir, ["show", "1"]);
    assert.equal(show.code, 0, show.err);
    const lines = show.out.trimEnd().split("\n");
    assert.equal(lines[1], "stage    Build.b · idle · visit 1");
    assert.equal(lines[2], `chosen   Build.b by plan "plan" · from Triage · ${utcMinute(AT)}`);
    assert.ok(lines.some((l) => l.includes('card-routed  Triage → Build.b · exit to_chosen (forward) · chosen by plan "plan" · visit 1')), show.out);
    const json = await cli(p.dir, ["show", "1", "--json"]);
    assert.equal(json.code, 0, json.err);
    assert.deepEqual(JSON.parse(json.out).chosen, { to: "Build.b", from: "Triage", at: AT, deliverableId: planId, kind: "plan", name: "plan", removed: false });

    const reopened = await openBoard({ projectDir: p.dir });
    try {
      const [card] = await reopened.listCards({});
      await reopened.write((tx) => tx.removeDeliverables(card.cardId, [planId]));
    } finally {
      await reopened.close();
    }
    const removed = await cli(p.dir, ["show", "1"]);
    assert.equal(removed.out.split("\n")[2], `chosen   Build.b by deliverable ${planId} (removed) · from Triage · ${utcMinute(AT)}`);
    const removedJson = JSON.parse((await cli(p.dir, ["show", "1", "--json"])).out);
    assert.deepEqual(removedJson.chosen, { to: "Build.b", from: "Triage", at: AT, deliverableId: planId, kind: null, name: null, removed: true });

    assert.equal((await cli(p.dir, ["mv", "1", "Build.a", "--yes"])).code, 0);
    const moved = await cli(p.dir, ["show", "1"]);
    assert.equal(moved.out.split("\n").some((l) => l.startsWith("chosen")), false, moved.out);
    assert.equal(JSON.parse((await cli(p.dir, ["show", "1", "--json"])).out).chosen, null);
  } finally {
    fs.rmSync(p.dir, { recursive: true, force: true });
  }
});

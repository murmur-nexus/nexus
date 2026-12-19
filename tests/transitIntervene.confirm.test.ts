// S17: every command that removes something prints exactly what it removes
// first, then asks; without a terminal it needs --yes. A refusal changes nothing.
import { test } from "node:test";
import assert from "node:assert/strict";

import { openBoard, type Card } from "../src/transit/board/index.js";
import { formatPlan, isDestructive, type InterventionPlan } from "../src/transit/intervene/plan.js";
import { createWorkspaceProvider, type WorkspaceProvider } from "../src/transit/workspace/index.js";
import { cli, produce, setStageKeys, snapshot } from "./support/intervene.js";
import { plantLease } from "./support/transitBoard.js";
import { dmn, makeRunProject, seedCards } from "./support/transitRun.js";

/** Providers whose reset and teardown fail the test. */
const describeOnly: typeof createWorkspaceProvider = async (spec, ctx) => {
  const provider = await createWorkspaceProvider(spec, ctx);
  if (provider === null) return null;
  return new Proxy(provider, {
    get(target, key, receiver) {
      if (key === "reset" || key === "teardown") return () => assert.fail(`workspace ${String(key)} was called`);
      const value = Reflect.get(target, key, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as WorkspaceProvider;
};

test("S17: each destructive command prints its plan, then refuses without --yes or on a no, changing nothing", async () => {
  const p = makeRunProject({ stages: [{ name: "Design" }, { name: "Work" }, { name: "Review" }] });
  setStageKeys(p.presetFile, { Work: { reverse_unattended: true }, Review: { reverse_unattended: true } });
  const board = await openBoard({ projectDir: p.dir });
  try {
    const cards = await seedCards(board, [
      { title: "rerun", stage: "Work" },
      { title: "retry", stage: "Work" },
      { title: "stop", stage: "Work" },
      { title: "archive", stage: "Work" },
      { title: "delete", stage: "Work" },
      { title: "mv", stage: "Review" },
    ]);
    const live = (card: Card, n: number) =>
      plantLease(board.paths.leaseFile, {
        cardId: card.cardId,
        track: card.stage,
        daemonId: dmn(9),
        fence: 1,
        acquiredAt: Date.now(),
        expiresAt: Date.now() + 600_000,
        sessionId: `ses_${n}`,
      });
    for (const i of [0, 1]) await produce(board, cards[i].cardId, "Work", [{ name: `out-${i + 1}` }]);
    await produce(board, cards[5].cardId, "Review", [{ name: "verdict" }]);
    for (const i of [2, 3]) live(cards[i] as Card, i + 1);

    const table: [string, string[]][] = [
      ["rerun", ["rerun", "1"]],
      ["retry", ["retry", "2"]],
      ["stop", ["stop", "3"]],
      ["archive", ["archive", "4"]],
      ["delete", ["delete", "5"]],
      ["mv", ["mv", "6", "Work"]],
    ];
    for (const [i, [command, argv]] of table.entries()) {
      const card = cards[i];
      const before = { board: await snapshot(board, card.cardId), leases: await board.listLeases({ cardId: card.cardId }) };
      const unattended = await cli(p.dir, argv, { interactive: false, interventions: { workspace: describeOnly } });
      assert.equal(unattended.code, 1, `${command}: ${unattended.err}`);
      assert.ok(unattended.out.startsWith(`card ${i + 1} "${card.title}" — nexus transit ${command} will:\n`), `${command}: ${unattended.out}`);
      assert.ok(
        unattended.err.endsWith(`nexus transit ${command}: card ${i + 1}: this removes what is listed above; pass --yes to do it without a terminal. Nothing was changed.\n`),
        `${command}: ${unattended.err}`,
      );
      let asked = 0;
      const declined = await cli(p.dir, argv, {
        interactive: true,
        confirm: async () => (asked++, false),
        interventions: { workspace: describeOnly },
      });
      assert.equal(declined.code, 1, command);
      assert.equal(asked, 1, command);
      assert.ok(declined.out.startsWith(`card ${i + 1} "`), command);
      assert.ok(declined.out.endsWith("nothing was changed\n"), `${command}: ${declined.out}`);
      assert.deepEqual({ board: await snapshot(board, card.cardId), leases: await board.listLeases({ cardId: card.cardId }) }, before, command);
    }
  } finally {
    await board.close();
  }
});

function plan(over: Partial<InterventionPlan>): InterventionPlan {
  return {
    command: "mv",
    card: { number: 7, title: "Rate\tlimits\x1b[1m", stage: "Review", status: "stalled" } as Card,
    seen: { stage: "Review", status: "stalled", visit: 1, eventId: null },
    keys: [],
    stops: [],
    reverses: [],
    deliverables: [],
    cardDeliverables: [],
    notes: [],
    workspaces: [],
    releases: [],
    move: null,
    status: null,
    archive: false,
    delete: null,
    keeps: [],
    warnings: [],
    write: "move",
    presetFile: "/p/preset.yaml",
    continues: null,
    degraded: null,
    note: null,
    ...over,
  };
}

test("formatPlan: every line form of D-6, in order, and isDestructive", () => {
  const ws = { provider: {} as WorkspaceProvider, handle: {} as never };
  const lines = formatPlan(
    plan({
      stops: [
        { address: "Review", runId: "ses_a", since: Date.UTC(2026, 9, 24, 9, 30) },
        { address: "Review.b", runId: null, since: null },
      ],
      reverses: [
        { stage: "Review", address: "Review", track: null, kind: "script", script: "undo", cwd: "/ws/c", workspace: "/ws/c", timeoutSecs: null, reverseUnattended: true, confirmationBeforeReverse: false, output: "/p/.nexus/transit/scripts/c/r.log" },
        { stage: "Work", address: "Work", track: null, kind: "claims", script: null, cwd: "/p", workspace: null, timeoutSecs: null, reverseUnattended: true, confirmationBeforeReverse: false, output: null },
      ],
      deliverables: [{ name: "verdict", kind: "doc", producedBy: "Review", uri: "https://x/v", supersededAt: null, supersededBy: null } as never],
      notes: [{ stage: "Work", originStage: "Review", body: "b" } as never],
      workspaces: [
        { ...ws, path: "/wt/c", kind: "git-worktree", reset: { path: "/wt/c", discarded: ["a.txt", "d.txt"], commits: [{ commit: "0123456789abcdef0123456789abcdef01234567", subject: "Work: one" }], detail: { baseCommit: "abc123", droppedCommits: "1" } }, resetTo: null, resetAfterStop: false, remove: true, branch: "transit/c" },
        { ...ws, path: "/tmp/c", kind: "tmpdir", reset: { path: "/tmp/c", discarded: ["x"], commits: [], detail: {} }, resetTo: null, resetAfterStop: false, remove: false, branch: null },
      ],
      move: { from: "Review", fromTrack: null, to: "Work", toTrack: "a", outcome: "reversed" },
      status: "idle",
      archive: true,
      delete: { dependents: [{ number: 9, title: "Later" } as Card] },
      keeps: ["the title", "the epic", "2 field(s)", "1 dependency", 'the notes for "Work"', "the card's history"],
    }),
  );
  assert.deepEqual(lines, [
    'card 7 "Rate limits" — nexus transit mv will:',
    "  stop run ses_a at Review, in flight since 2026-10-24 09:30 UTC",
    "  stop the run starting at Review.b (it has not launched yet)",
    '  run the reverse script of "Review" in /ws/c; its output goes to /p/.nexus/transit/scripts/c/r.log',
    '  reverse "Work": remove its run claims (a roster stage gets no reverse task in this build)',
    '  remove deliverable "verdict" (doc, from Review): https://x/v',
    '  remove the note for "Work" from "Review"',
    "  reset workspace /wt/c: discard 2 changed path(s) and 1 commit(s) since abc123:",
    "      commit 0123456789ab Work: one",
    "      a.txt",
    "      d.txt",
    "  remove workspace /wt/c (git-worktree, branch transit/c)",
    "  reset workspace /tmp/c: remove 1 path(s):",
    "      x",
    "  move the card from Review to Work.a, idle",
    "  archive the card",
    '  delete the card; card 9 "Later" no longer depends on it',
    `It keeps: the title, the epic, 2 field(s), 1 dependency, the notes for "Work", and the card's history.`,
  ]);
  assert.deepEqual(formatPlan(plan({ status: "idle", write: "rerun" })).slice(1), ["  set the card idle in Review"]);
  assert.deepEqual(formatPlan(plan({ status: "stalled", write: "stop" })).slice(1), ["  mark the card stalled in Review, needing a person"]);
  assert.equal(isDestructive(plan({ status: "idle", move: { from: "Review", fromTrack: null, to: "Work", toTrack: null, outcome: "manual" } })), false);
  assert.equal(isDestructive(plan({ stops: [{ address: "Review", runId: "ses_a", since: null }] })), true);
  assert.equal(isDestructive(plan({ write: "restart" })), true);
  assert.equal(isDestructive(plan({ delete: { dependents: [] } })), true);
});

test("formatPlan: a reset to the entry point names the commit, where the card entered and from where, and lists dropped commits first", () => {
  const ws = { provider: {} as WorkspaceProvider, handle: {} as never, remove: false, branch: null };
  const entry = "a".repeat(40);
  const commits = Array.from({ length: 22 }, (_, i) => ({ commit: `${String(i).padStart(2, "0")}${"b".repeat(38)}`, subject: `Work: step ${i}\u001b[31m` }));
  const lines = formatPlan(
    plan({
      write: "rerun",
      workspaces: [
        {
          ...ws,
          path: "/c/1",
          kind: "git-clone",
          reset: { path: "/c/1", discarded: ["x.txt"], commits, detail: { baseCommit: "base", resetTo: entry, droppedCommits: "22" } },
          resetTo: { commit: entry, address: "Work", from: "Design", restore: null },
          resetAfterStop: false,
        },
      ],
    }),
  );
  assert.equal(lines[1], `  reset workspace /c/1 to ${entry} — where the card entered Work from Design: discard 1 changed path(s) and 22 commit(s) made since:`);
  assert.equal(lines[2], "      commit 00bbbbbbbbbb Work: step 0");
  assert.equal(lines[21], "      commit 19bbbbbbbbbb Work: step 19");
  assert.equal(lines[22], "      … and 2 more commit(s)");
  assert.equal(lines[23], "      x.txt");
  assert.ok(!lines.join("\n").includes("\u001b"), "subjects go through cleanText");

  const made = formatPlan(
    plan({
      write: "rerun",
      workspaces: [
        { ...ws, path: "/c/1", kind: "git-worktree", reset: null, resetTo: { commit: entry, address: "Build.api", from: null, restore: null }, resetAfterStop: true },
      ],
    }),
  );
  assert.equal(
    made[1],
    `  reset workspace /c/1 to ${entry} — where the card entered Build.api: discard every changed path and commit made since, read once the run has stopped`,
  );
});

test("formatPlan: a reset that restores names the uncommitted paths it puts back, the first five then `, …`, before the discard list", () => {
  const ws = { provider: {} as WorkspaceProvider, handle: {} as never, remove: false, branch: null };
  const entry = "a".repeat(40);
  const restore = { id: "b".repeat(40), ref: `refs/worktree/transit/entry/c/1/Work/${"b".repeat(40)}`, dirty: 7, dirtyPaths: ["a", "b", "c", "d", "e", "f", "g"] };
  const previewed = formatPlan(
    plan({
      write: "rerun",
      workspaces: [
        {
          ...ws,
          path: "/c/1",
          kind: "git-clone",
          reset: { path: "/c/1", discarded: ["x.txt"], commits: [], detail: { baseCommit: "base", resetTo: entry, droppedCommits: "0", restoredFrom: restore.id } },
          resetTo: { commit: entry, address: "Work", from: "Design", restore },
          resetAfterStop: false,
        },
      ],
    }),
  );
  assert.equal(
    previewed[1],
    `  reset workspace /c/1 to ${entry} — where the card entered Work from Design, then restore 7 uncommitted path(s) it entered with: a, b, c, d, e, …; discard 1 changed path(s) and 0 commit(s) made since:`,
  );
  assert.equal(previewed[2], "      x.txt");
  const deferred = formatPlan(
    plan({
      write: "rerun",
      workspaces: [{ ...ws, path: "/c/1", kind: "git-worktree", reset: null, resetTo: { commit: entry, address: "Work", from: null, restore: { ...restore, dirty: 1, dirtyPaths: ["spec.md"] } }, resetAfterStop: true }],
    }),
  );
  assert.equal(
    deferred[1],
    `  reset workspace /c/1 to ${entry} — where the card entered Work, then restore 1 uncommitted path(s) it entered with: spec.md; discard every changed path and commit made since, read once the run has stopped`,
  );
});

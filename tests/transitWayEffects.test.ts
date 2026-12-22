// 6be20f2b: what each command the needs list offers keeps and drops
// (src/transit/wayEffects.ts), worked out from the preset alone; the needs
// list's `effects` and effect lines; and what a retry drops
// (src/transit/intervene/retryDrops.ts `formatDrops`). Pure: no board, no git.
import { test } from "node:test";
import assert from "node:assert/strict";

import type { Card, NeedsHumanItem } from "../src/transit/board/index.js";
import { FORWARD_MV_WHAT, formatNeeds, needsFrom, needsJson, stalledOffer, type NeedsFacts } from "../src/transit/needs.js";
import { POST_CONDITIONS_FAILED } from "../src/transit/run/verdict.js";
import { UNKNOWN_WAY_EFFECT, wayEffect } from "../src/transit/wayEffects.js";
import { formatDrops, type DropCounts } from "../src/transit/intervene/retryDrops.js";
import type { Executor, Preset, Stage, StageWork, Track } from "../src/transit/preset/index.js";

// ── a preset by hand ────────────────────────────────────────────────────────

// Every model stage binds a roster (ADR 0022): a one-member roster and a team read alike.
const CAPSULE = { type: "roster", roster: { kind: "roster", dir: "rosters/capsule", file: "roster.yaml" } } as unknown as Executor;
const INSTALLED = { type: "roster", roster: { kind: "roster", dir: "rosters/installed", file: "roster.yaml" } } as unknown as Executor;
const SCRIPT = { type: "script", apply: "true", reverse: "true", timeoutSecs: null } as Executor;
const TEAM = { type: "roster", roster: { kind: "roster", dir: "rosters/panel", file: "roster.yaml" } } as unknown as Executor;

type ProviderType = "git-clone" | "git-worktree" | "tmpdir" | "object-prefix" | "none";

interface StageDef {
  name: string;
  work: StageWork;
  provider?: ProviderType;
  unblock?: { commands: string[]; hide: string[] };
  /** Left out, the stage carries no `postConditions` field at all, as a hand-built test preset may. */
  postConditions?: unknown[];
}

const single = (executor: Executor): StageWork => ({ kind: "single", executor });
const NONE: StageWork = { kind: "none" };

function track(stage: string, name: string, executor: Executor, provider: ProviderType): Track {
  return { name, address: `${stage}.${name}`, executor, workspaceProvider: null, effectiveWorkspaceProvider: { type: provider }, onOutcome: {} } as unknown as Track;
}

function preset(defs: StageDef[]): Preset {
  const stages = defs.map(
    (d, index) =>
      ({
        name: d.name,
        index,
        work: d.work,
        workspaceProvider: null,
        effectiveWorkspaceProvider: { type: d.provider ?? "git-clone" },
        confirmedBy: null,
        confirmCheck: null,
        unblock: d.unblock ?? null,
        ...(d.postConditions === undefined ? {} : { postConditions: d.postConditions }),
      }) as unknown as Stage,
  );
  return { file: "/p/preset.yaml", stages } as unknown as Preset;
}

/** Design → Work → Review (one-member rosters on a git-clone) → Done (runs nothing). */
const LINE = preset([
  { name: "Design", work: single(CAPSULE) },
  { name: "Work", work: single(CAPSULE) },
  { name: "Review", work: single(INSTALLED) },
  { name: "Done", work: NONE },
]);

/** Build (script, tmpdir) → Panel (team, none) → Pick (branch: a one-member roster on a git-worktree, b a script with none; default a) → In Review (one-member roster, object-prefix) → Notes (one-member roster, none). */
const SHAPES = preset([
  { name: "Build", work: single(SCRIPT), provider: "tmpdir" },
  { name: "Panel", work: single(TEAM), provider: "none" },
  {
    name: "Pick",
    work: { kind: "tracks", mode: "branch", defaultTrack: "a", tracks: [track("Pick", "a", CAPSULE, "git-worktree"), track("Pick", "b", SCRIPT, "none")] },
    provider: "none",
  },
  { name: "In Review", work: single(CAPSULE), provider: "object-prefix" },
  { name: "Notes", work: single(CAPSULE), provider: "none" },
]);

const T = Date.UTC(2026, 11, 6, 9, 0, 0);

function card(number: number, stage: string, over: Partial<Card> = {}): Card {
  return {
    cardId: `crd_${String(number).padStart(4, "0")}`,
    boardId: "brd_x",
    title: `Card ${number}`,
    status: "stalled",
    position: number,
    epic: null,
    legacyId: null,
    archivedAt: null,
    createdAt: T,
    updatedAt: T,
    dependsOn: [],
    touches: [],
    running: false,
    stage,
    number,
    ...over,
  };
}

const W1 = card(1, "Work");
const P = (n: number) => ` Preview: nexus transit retry ${n} --dry-run`;

// ── wayEffect ───────────────────────────────────────────────────────────────

test("wayEffect: retry for a one-member roster, script, team and mixed stage, and with no preset", () => {
  assert.equal(
    wayEffect(LINE, W1, "nexus transit retry 1"),
    `keeps everything if the session of Work's team lead can be continued; else drops this visit's commits and deliverables at Work and starts a new conversation.${P(1)}`,
  );
  assert.equal(wayEffect(LINE, W1, "nexus transit retry crd_0001"), wayEffect(LINE, W1, "nexus transit retry 1"), "the crd_ id names the card too");
  assert.equal(wayEffect(LINE, W1, "nexus transit retry 1 --yes"), wayEffect(LINE, W1, "nexus transit retry 1"));
  assert.equal(
    wayEffect(LINE, card(1, "Review"), "nexus transit retry 1"),
    `keeps everything if the session of Review's team lead can be continued; else drops this visit's commits and deliverables at Review and starts a new conversation.${P(1)}`,
    "a roster of an installed capsule is a team",
  );
  assert.equal(
    wayEffect(SHAPES, card(3, "Build"), "nexus transit retry 3"),
    `reruns Build's script: drops this visit's files and deliverables at Build; a script keeps no conversation.${P(3)}`,
  );
  assert.equal(
    wayEffect(SHAPES, card(3, "Panel"), "nexus transit retry 3"),
    `keeps everything if the session of Panel's team lead can be continued; else drops this visit's deliverables at Panel and starts a new conversation.${P(3)}`,
  );
  assert.equal(
    wayEffect(SHAPES, card(3, "Pick"), "nexus transit retry 3"),
    `continues Pick's session when it can; else drops this visit's commits and deliverables at Pick.${P(3)}`,
    "mixed tracks; any track's git workspace names commits",
  );
  assert.equal(wayEffect(null, W1, "nexus transit retry 1"), `continues Work's session when it can; else drops this visit's work at Work.${P(1)}`);
  assert.equal(wayEffect(LINE, card(1, "Gone"), "nexus transit retry 1"), `continues Gone's session when it can; else drops this visit's work at Gone.${P(1)}`);
});

test("wayEffect: the work a tmpdir, object-prefix and none stage drops", () => {
  assert.match(wayEffect(SHAPES, card(3, "Build"), "nexus transit rerun 3"), /^drops this visit's files and deliverables at Build;/);
  assert.match(wayEffect(SHAPES, card(3, "In Review"), "nexus transit rerun 3"), /^drops this visit's files and deliverables at In Review;/);
  assert.equal(
    wayEffect(SHAPES, card(3, "Notes"), "nexus transit retry 3"),
    `keeps everything if the session of Notes's team lead can be continued; else drops this visit's deliverables at Notes and starts a new conversation.${P(3)}`,
  );
});

test("wayEffect: --from-main and rerun", () => {
  const fromMain = "restarts Work from the current tip of its start point: drops this visit's commits and deliverables at Work; refuses if earlier stages' commits would go";
  assert.equal(wayEffect(LINE, W1, "nexus transit retry 1 --from-main"), fromMain);
  assert.equal(wayEffect(LINE, W1, "nexus transit rerun 1 --from-main --yes"), fromMain);
  assert.equal(
    wayEffect(LINE, W1, "nexus transit rerun 1"),
    "drops this visit's commits and deliverables at Work; keeps earlier stages' commits, and Work's conversation if mur still has it",
  );
});

test("wayEffect: forward and backward mv, restart; skip and clear are unknown ways", () => {
  assert.equal(wayEffect(LINE, W1, "nexus transit mv 1 Review"), "drops nothing: keeps every commit, deliverable and Work's conversation; Review runs next");
  assert.equal(wayEffect(LINE, W1, "nexus transit mv 1 Done --yes"), "drops nothing: keeps every commit, deliverable and Work's conversation; Done runs next");
  assert.equal(
    wayEffect(SHAPES, card(3, "Panel"), "nexus transit mv 3 Pick.a"),
    "drops nothing: keeps every commit, deliverable and Panel's conversation; Pick.a runs next",
    "a branch track",
  );
  assert.equal(
    wayEffect(SHAPES, card(3, "Pick"), "nexus transit mv 3 'In Review'"),
    "drops nothing: keeps every commit, deliverable and Pick's conversation; In Review runs next",
    "a shell-quoted stage name with a space",
  );
  assert.equal(
    wayEffect(LINE, W1, "nexus transit mv 1 Design"),
    "drops the commits and deliverables of every stage after Design; keeps Design's own and earlier work",
  );
  assert.equal(
    wayEffect(SHAPES, card(3, "Notes"), "nexus transit mv 3 'In Review'"),
    "drops the commits and deliverables of every stage after In Review; keeps In Review's own and earlier work",
  );
  assert.equal(
    wayEffect(LINE, W1, "nexus transit restart 1 Design"),
    "drops the commits the start point's tip lacks and the deliverables of Design and every stage after it; Design starts over from that tip",
  );
  for (const removed of ["nexus transit skip 1", "nexus transit clear 1", "nexus transit clear 1 --yes"]) {
    assert.equal(wayEffect(LINE, W1, removed), UNKNOWN_WAY_EFFECT, removed);
    assert.equal(wayEffect(null, W1, removed), UNKNOWN_WAY_EFFECT, removed);
  }
  for (const unknown of ["nexus transit mv 1 Work", "nexus transit mv 1 Gone", "nexus transit restart 1 Work", "nexus transit restart 1 Gone.x"]) {
    assert.equal(wayEffect(LINE, W1, unknown), UNKNOWN_WAY_EFFECT, unknown);
  }
  assert.equal(wayEffect(null, W1, "nexus transit mv 1 Review"), UNKNOWN_WAY_EFFECT);
  assert.equal(wayEffect(null, W1, "nexus transit restart 1 Design"), UNKNOWN_WAY_EFFECT);
  assert.equal(wayEffect(LINE, card(1, "Gone"), "nexus transit mv 1 Review"), UNKNOWN_WAY_EFFECT, "the card's stage is not in the preset");
});

test("wayEffect: park, resolve, event", () => {
  assert.equal(
    wayEffect(LINE, W1, "nexus transit park 1"),
    "drops nothing: keeps every commit, deliverable and conversation; nothing runs the card until nexus transit retry 1",
  );
  assert.equal(wayEffect(LINE, W1, "nexus transit resolve 1"), "drops nothing: ends the needs-a-person item; the card stays where it is");
  assert.equal(wayEffect(LINE, W1, "nexus transit event shipped --card 1"), "drops nothing: records shipped on the card");
  assert.equal(wayEffect(LINE, W1, "nexus transit event shipped --card crd_0001"), "drops nothing: records shipped on the card");
});

test("wayEffect: another card, an unknown flag, an extra word, or a command that is not nexus transit's is UNKNOWN_WAY_EFFECT", () => {
  assert.equal(UNKNOWN_WAY_EFFECT, "a command of the preset; nexus cannot say what it keeps or drops");
  for (const command of [
    "nexus transit retry 2",
    "nexus transit retry crd_0002",
    "nexus transit retry 1 --force",
    "nexus transit park 1 --from-main",
    "nexus transit mv 1 Review --from-main",
    "nexus transit retry 1 2",
    "nexus transit retry",
    "nexus transit event shipped --card 2",
    "nexus transit event shipped",
    "nexus transit status",
    "nexus transit stop 1",
    "nexus retry 1",
    "./fix-headings.sh 1",
    "nexus transit mv 1 'Review",
  ]) {
    assert.equal(wayEffect(LINE, W1, command), UNKNOWN_WAY_EFFECT, command);
  }
});

// ── the needs list ──────────────────────────────────────────────────────────

function item(c: Card, over: Partial<NeedsHumanItem> = {}): NeedsHumanItem {
  return {
    cardId: c.cardId,
    eventId: `evt_${c.number}`,
    sinceEventId: `evt_${c.number}`,
    kind: "card-stalled",
    name: null,
    reason: "the run failed",
    raisedAt: T,
    since: T,
    card: c,
    ...over,
  } as NeedsHumanItem;
}

function facts(p: Preset, over: Partial<NeedsFacts>): NeedsFacts {
  return { now: T, items: [], resolved: [], waiting: [], created: [], preset: { ok: true, preset: p }, protect: new Map(), ...over };
}

test("needs: a stalled card at a script stage and at a team stage gets one effect line per command, in text and JSON", () => {
  const build = card(3, "Build", { title: "Build it" });
  const panel = card(4, "Panel", { title: "Judge it" });
  const view = needsFrom(facts(SHAPES, { items: [item(build), item(panel)] }));
  assert.equal(
    formatNeeds(view),
    "needs you\n" +
      "card 3  Build  stalled  since 2026-12-06 09:00 UTC  Build it\n" +
      "    the run failed\n" +
      "    $ nexus transit retry 3\n" +
      `      reruns Build's script: drops this visit's files and deliverables at Build; a script keeps no conversation.${P(3)}\n` +
      "    $ nexus transit mv 3 Panel\n" +
      "      drops nothing: keeps every commit, deliverable and Build's conversation; Panel runs next\n" +
      "    $ nexus transit park 3\n" +
      "      drops nothing: keeps every commit, deliverable and conversation; nothing runs the card until nexus transit retry 3\n" +
      "card 4  Panel  stalled  since 2026-12-06 09:00 UTC  Judge it\n" +
      "    the run failed\n" +
      "    $ nexus transit retry 4\n" +
      `      keeps everything if the session of Panel's team lead can be continued; else drops this visit's deliverables at Panel and starts a new conversation.${P(4)}\n` +
      "    $ nexus transit mv 4 Pick.a\n" +
      "      drops nothing: keeps every commit, deliverable and Panel's conversation; Pick.a runs next\n" +
      "    $ nexus transit park 4\n" +
      "      drops nothing: keeps every commit, deliverable and conversation; nothing runs the card until nexus transit retry 4\n",
  );
  const json = needsJson(view);
  for (const [i, need] of json.needs.entries()) {
    assert.equal(need.effects.length, need.commands.length);
    assert.deepEqual(need.effects, view.items[i].effects);
  }
  assert.deepEqual(stalledOffer(SHAPES, build).ways.map((w) => w.command), view.items[0].commands);
  assert.deepEqual(stalledOffer(SHAPES, build).ways.map((w) => w.effect), view.items[0].effects);
});

test("needs: a stage's unblock commands get their own lines; a preset command nexus does not know says so", () => {
  const p = preset([
    { name: "Draft", work: single(CAPSULE) },
    { name: "Edit", work: single(CAPSULE), unblock: { commands: ["nexus transit mv {{ card.number }} Review", "./fix-headings.sh {{ card.number }}"], hide: [] } },
    { name: "Review", work: single(CAPSULE) },
  ]);
  const c = card(7, "Edit", { title: "Tidy" });
  const view = needsFrom(facts(p, { items: [item(c)] }));
  assert.deepEqual(view.items[0].commands, [
    "nexus transit mv 7 Review",
    "./fix-headings.sh 7",
    "nexus transit retry 7",
    "nexus transit park 7",
  ]);
  assert.deepEqual(view.items[0].effects, [
    "drops nothing: keeps every commit, deliverable and Edit's conversation; Review runs next",
    UNKNOWN_WAY_EFFECT,
    `keeps everything if the session of Edit's team lead can be continued; else drops this visit's commits and deliverables at Edit and starts a new conversation.${P(7)}`,
    "drops nothing: keeps every commit, deliverable and conversation; nothing runs the card until nexus transit retry 7",
  ]);
  assert.ok(formatNeeds(view).includes(`    $ ./fix-headings.sh 7\n      ${UNKNOWN_WAY_EFFECT}\n`));
  assert.deepEqual(needsJson(view).needs[0].effects, view.items[0].effects);
});

// ── a stalled card at a stage with post_conditions (287ebc25) ──────────────

/** Plan → Build (post_conditions) → Prove → Done; Build's unblock offers `skip`, a way nexus does not know. */
const PC = preset([
  { name: "Plan", work: single(CAPSULE), postConditions: [] },
  { name: "Build", work: single(CAPSULE), postConditions: [{ deliverableKind: "build-record" }], unblock: { commands: ["nexus transit skip {{ card.number }}"], hide: [] } },
  { name: "Prove", work: single(CAPSULE) },
  { name: "Done", work: NONE },
]);
const KEEPS = (s: string) => `drops nothing: keeps every commit, deliverable and ${s}'s conversation; `;
const FAILED_PC = "skips Build's failed post_conditions, which nothing checks again; ";
const SKIPPED_PC = "skips Build's post_conditions, which nothing checks; ";

/** The effect `view`'s only item gives `command`. */
function effectOf(view: ReturnType<typeof needsFrom>, command: string): string | null {
  const i = view.items[0].commands.indexOf(command);
  assert.notEqual(i, -1, `${command} in ${view.items[0].commands.join(" | ")}`);
  return view.items[0].effects[i];
}

test("POST_CONDITIONS_FAILED is the prefix guardVerdict writes", () => {
  assert.equal(POST_CONDITIONS_FAILED, "post_conditions failed: ");
});

test("wayEffect with a stalled context: a forward mv off a post_conditions stage names them, failed or not", () => {
  const b = card(5, "Build");
  const failed = { stalled: { postConditionsFailed: true } };
  const other = { stalled: { postConditionsFailed: false } };
  assert.equal(wayEffect(PC, b, "nexus transit mv 5 Prove", failed), `${KEEPS("Build")}${FAILED_PC}Prove runs next`);
  assert.equal(wayEffect(PC, b, "nexus transit mv 5 Done", other), `${KEEPS("Build")}${SKIPPED_PC}Done runs next`);
  assert.equal(wayEffect(PC, b, "nexus transit skip 5", failed), UNKNOWN_WAY_EFFECT);
  assert.equal(wayEffect(PC, b, "nexus transit mv 5 Plan", failed), wayEffect(PC, b, "nexus transit mv 5 Plan"), "a backward move is unchanged");
  assert.equal(wayEffect(PC, b, "nexus transit retry 5", failed), wayEffect(PC, b, "nexus transit retry 5"));
  assert.equal(wayEffect(PC, b, "nexus transit mv 5 Prove", {}), `${KEEPS("Build")}Prove runs next`, "no stalled context");
  assert.equal(wayEffect(PC, card(5, "Plan"), "nexus transit mv 5 Build", failed), `${KEEPS("Plan")}Build runs next`, "empty post_conditions");
  assert.equal(wayEffect(PC, card(5, "Prove"), "nexus transit mv 5 Done", failed), `${KEEPS("Prove")}Done runs next`, "the field left out");
});

test("wayEffect with three arguments returns its old text for every row, at a post_conditions stage too", () => {
  const b = card(5, "Build");
  const rows = [
    "nexus transit retry 5",
    "nexus transit retry 5 --from-main",
    "nexus transit rerun 5",
    "nexus transit mv 5 Prove",
    "nexus transit mv 5 Plan",
    "nexus transit restart 5 Plan",
    "nexus transit skip 5",
    "nexus transit park 5",
    "nexus transit resolve 5",
    "nexus transit event shipped --card 5",
    "./fix.sh 5",
  ];
  const old: Record<string, string> = {
    "nexus transit mv 5 Prove": `${KEEPS("Build")}Prove runs next`,
    "nexus transit skip 5": UNKNOWN_WAY_EFFECT,
  };
  for (const command of rows) {
    const three = wayEffect(PC, b, command);
    if (old[command] !== undefined) assert.equal(three, old[command], command);
    assert.equal(wayEffect(PC, b, command, undefined), three, command);
    if (old[command] === undefined) assert.equal(wayEffect(PC, b, command, { stalled: { postConditionsFailed: true } }), three, command);
  }
});

test("needs: a stalled card at a post_conditions stage, by its reason; a resolved one; a stage without them", () => {
  const b = card(5, "Build");
  const plain = needsFrom(facts(PC, { items: [item(b)] }));
  assert.equal(effectOf(plain, "nexus transit mv 5 Prove"), `${KEEPS("Build")}${SKIPPED_PC}Prove runs next`);
  assert.equal(effectOf(plain, "nexus transit skip 5"), UNKNOWN_WAY_EFFECT, "a preset unblock skip is a way nexus does not know");
  assert.deepEqual(plain.items[0].notOffered, []);

  const reason = `${POST_CONDITIONS_FAILED}the build-record deliverable "build" has no "Summary" section. The run reported: done`;
  const failed = needsFrom(facts(PC, { items: [item(b, { reason })] }));
  assert.equal(effectOf(failed, "nexus transit mv 5 Prove"), `${KEEPS("Build")}${FAILED_PC}Prove runs next`);
  assert.equal(effectOf(failed, "nexus transit skip 5"), UNKNOWN_WAY_EFFECT);
  assert.ok(formatNeeds(failed).includes(`    $ nexus transit mv 5 Prove\n      ${KEEPS("Build")}${FAILED_PC}Prove runs next\n`));

  const resolved = needsFrom(facts(PC, { resolved: [{ card: b, since: T }] }));
  assert.equal(resolved.items[0].eventId, null);
  assert.equal(effectOf(resolved, "nexus transit mv 5 Prove"), `${KEEPS("Build")}${SKIPPED_PC}Prove runs next`);

  const atPlan = needsFrom(facts(PC, { items: [item(card(6, "Plan"), { reason })] }));
  assert.equal(effectOf(atPlan, "nexus transit mv 6 Build"), `${KEEPS("Plan")}Build runs next`, "#254's line, unchanged");
});

test("needs: manual and confirm items at a post_conditions stage keep #254's line and an empty notOffered", () => {
  const reason = `${POST_CONDITIONS_FAILED}x`;
  const held = needsFrom(facts(PC, { items: [item(card(5, "Build", { status: "complete" }), { kind: "card-held", reason })] }));
  assert.equal(held.items[0].kind, "manual");
  assert.equal(effectOf(held, "nexus transit mv 5 Prove"), `${KEEPS("Build")}Prove runs next`);
  assert.deepEqual(held.items[0].notOffered, []);
  const awaiting = needsFrom(facts(PC, { items: [item(card(5, "Build", { status: "awaiting" }), { reason })] }));
  assert.equal(awaiting.items[0].kind, "confirm");
  assert.equal(effectOf(awaiting, "nexus transit mv 5 Prove"), `${KEEPS("Build")}Prove runs next`);
  assert.deepEqual(awaiting.items[0].notOffered, []);
});

test("needs: a stalled card names why it offers no forward move when the preset was not read, did not load, or lacks its stage", () => {
  const b = card(5, "Build");
  const notRead = needsFrom(facts(PC, { items: [item(b)], preset: null }));
  assert.deepEqual(notRead.items[0].notOffered, [{ what: FORWARD_MV_WHAT, why: "the preset was not read" }]);
  assert.equal(FORWARD_MV_WHAT, "the forward mv");
  assert.deepEqual(notRead.items[0].commands, ["nexus transit retry 5", "nexus transit park 5"]);
  const failed = needsFrom(facts(PC, { items: [item(b)], preset: { ok: false, why: "W" } }));
  assert.deepEqual(failed.items[0].notOffered, [{ what: "the forward mv", why: "W" }]);
  assert.ok(formatNeeds(failed).endsWith("    $ nexus transit park 5\n" + `      ${wayEffect(null, b, "nexus transit park 5")}\n` + "    not offered: the forward mv: W\n"), formatNeeds(failed));
  const lacking = needsFrom(facts(PC, { items: [item(card(5, "X"))] }));
  assert.deepEqual(lacking.items[0].notOffered, [{ what: "the forward mv", why: 'stage "X" is not in the preset /p/preset.yaml' }]);
  const resolved = needsFrom(facts(PC, { resolved: [{ card: b, since: T }], preset: null }));
  assert.deepEqual(resolved.items[0].notOffered, [{ what: "the forward mv", why: "the preset was not read" }]);
  const last = needsFrom(facts(PC, { items: [item(card(5, "Done"))] }));
  assert.deepEqual(last.items[0].notOffered, [], "the last stage has no forward move to name");
  assert.deepEqual(needsJson(failed).needs[0].notOffered, failed.items[0].notOffered);
});

// ── formatDrops ─────────────────────────────────────────────────────────────

const counts = (over: Partial<DropCounts>): DropCounts => ({ commits: 0, paths: 0, deliverables: 0, notes: 0, git: false, since: null, ...over });
const SINCE = { card: 1, stage: "Work" };

test("formatDrops: each part, singular and plural, in order", () => {
  assert.equal(formatDrops(counts({})), "nothing");
  assert.equal(formatDrops(counts({ git: true, commits: 1, paths: 1, deliverables: 1, notes: 1, since: SINCE })), "1 commit in the clone, 1 changed path, 1 deliverable, 1 note");
  assert.equal(formatDrops(counts({ git: true, commits: 2, paths: 3, deliverables: 2, notes: 4, since: SINCE })), "2 commits in the clone, 3 changed paths, 2 deliverables, 4 notes");
  assert.equal(formatDrops(counts({ paths: 1 })), "1 file in the workspace");
  assert.equal(formatDrops(counts({ paths: 2, deliverables: 1 })), "2 files in the workspace, 1 deliverable");
  assert.equal(formatDrops(counts({ notes: 2 })), "2 notes");
});

test("formatDrops: commits not counted, and the clone that holds no commit", () => {
  assert.equal(
    formatDrops(counts({ git: true, commits: null, deliverables: 1, since: SINCE })),
    "the commits made since card 1 entered Work (counted once its run has stopped), 1 deliverable",
  );
  assert.equal(formatDrops(counts({ git: true, commits: null })), "the commits made since its base (counted once its run has stopped)");
  assert.equal(formatDrops(counts({ git: true, since: SINCE })), "nothing; the clone holds no commit since card 1 entered Work");
  assert.equal(formatDrops(counts({ git: true, paths: 2, since: SINCE })), "2 changed paths; the clone holds no commit since card 1 entered Work");
  assert.equal(formatDrops(counts({ git: true })), "nothing; the clone holds no commit since its base");
  assert.equal(formatDrops(counts({ git: false, commits: null, deliverables: 1 })), "1 deliverable", "commits are a git workspace's");
});

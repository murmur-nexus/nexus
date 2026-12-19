// A card walks through a git-based coding pipeline (a fixture) and the shipped research
// preset, each loaded in place, with the real tick
// engine and a fake launcher: each launch gets the files its stage's
// post-conditions read written into its workspace and a task report, then ends.
// The coding pipeline's workspace is a real shallow clone of the project, and research's
// Publish runs its real script under /bin/sh.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { openBoard, type BoardService, type FieldType } from "../src/transit/board/index.js";
import type { Preset } from "../src/transit/preset/index.js";
import { createTickEngine, formatEntry, type TickEngine, type TickEntry } from "../src/transit/run/index.js";
import { createWorkspaceProvider } from "../src/transit/workspace/index.js";
import { fakeLauncher, type FakeLauncher } from "./support/fakeLauncher.js";
import { makeGhStub, type GhStub } from "./support/ghStub.js";
import { cli } from "./support/intervene.js";
import { makeReportStore, PASSING_PREFLIGHT, type ReportFileFields, type ReportStoreFixture } from "./support/reportStore.js";
import { fakeClock, makeProject, type FakeClock } from "./support/transitBoard.js";
import { dmn, loadTestPreset } from "./support/transitRun.js";

const PRESETS = path.resolve(import.meta.dirname, "..", "presets", "transit");
const CODING = path.join(import.meta.dirname, "fixtures", "transit", "presets", "coding-pipeline", "preset.yaml");
const RESEARCH = path.join(PRESETS, "research", "preset.yaml");

interface Walk {
  dir: string;
  presetFile: string;
  board: BoardService;
  preset: Preset;
  launcher: FakeLauncher;
  store: ReportStoreFixture;
  engine: TickEngine;
  cardId: string;
  /** Every tick entry so far, in order. */
  entries: TickEntry[];
  workspace: typeof createWorkspaceProvider;
  /** The engine's clock, which schedules confirm_check. */
  clock: FakeClock;
  /** The `gh` the coding pipeline's Test check runs: a stub, never the real one. */
  gh: GhStub;
}

function git(dir: string, args: string[]): string {
  return execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" }).trim();
}

interface WalkOptions {
  /**
   * Copy the whole preset folder into `<project>/.nexus/transit/`, load it from there,
   * and commit `.nexus/transit` (the process and the `.gitignore` opening the board
   * wrote) before the walk, as a project committing its board's process does.
   */
  commitProcess?: boolean;
}

const COMMIT = ["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q"];

async function walk(
  shippedPresetFile: string,
  card: { title: string; stage: string; fields: { name: string; type: FieldType; value: string }[] },
  opts: WalkOptions = {},
): Promise<Walk> {
  // The project is a checkout with one commit, as a git-clone workspace needs.
  // Without commitProcess the board's .nexus/ stays uncommitted in it and the preset loads
  // in place from presets/transit/; with it, .nexus/transit/ is committed and the board's
  // state stays out of git through the .gitignore opening the board writes.
  const dir = makeProject("transit-presets-walk");
  git(dir, ["init", "-q", "-b", "main"]);
  fs.writeFileSync(path.join(dir, "README.md"), "# A project\n");
  git(dir, ["add", "README.md"]);
  git(dir, [...COMMIT, "-m", "init"]);
  let presetFile = shippedPresetFile;
  if (opts.commitProcess) {
    const transit = path.join(dir, ".nexus", "transit");
    fs.cpSync(path.dirname(shippedPresetFile), transit, { recursive: true });
    presetFile = path.join(transit, path.basename(shippedPresetFile));
    await (await openBoard({ projectDir: dir })).close();
    assert.ok(fs.existsSync(path.join(transit, ".gitignore")), "opening the board wrote .gitignore");
    git(dir, ["add", ".nexus/transit"]);
    git(dir, [...COMMIT, "-m", "transit: board process"]);
    assert.equal(git(dir, ["ls-files", ".nexus/transit/board"]), "", "nothing of the board's state is committed");
  }
  // The shipped providers have no root or base; the test keeps its workspaces in temp
  // directories outside the project.
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-transit-presets-ws-")));
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-transit-presets-clones-")));
  const workspace: typeof createWorkspaceProvider = (spec, ctx) =>
    createWorkspaceProvider({ ...spec, config: { ...(spec.config ?? {}), ...(spec.type === "git-clone" ? { base } : { root }) } }, ctx);
  const board = await openBoard({ projectDir: dir });
  const preset = await loadTestPreset(presetFile);
  const cardId = await board.write((tx) => {
    const made = tx.createCard({ title: card.title, stage: card.stage });
    for (const field of card.fields) tx.setField(made.cardId, field);
    return made.cardId;
  });
  const launcher = fakeLauncher();
  const store = makeReportStore();
  const clock = fakeClock(Date.now());
  const gh = makeGhStub();
  const engine = await createTickEngine({
    board,
    preset,
    projectDir: dir,
    launcher,
    daemonId: dmn(1),
    reports: store.reader,
    preflight: PASSING_PREFLIGHT,
    workspace,
    clock,
    checks: gh.runner(),
  });
  return { dir, presetFile, board, preset, launcher, store, engine, cardId, entries: [], workspace, clock, gh };
}

async function tick(w: Walk): Promise<TickEntry[]> {
  const report = await w.engine.tick();
  w.entries.push(...report.entries);
  return report.entries;
}

/** Launch `i` is a run at `stage`: write `files` into its workspace, file `report`, end it, and tick. */
async function finish(w: Walk, i: number, stage: string, files: Record<string, string>, report: ReportFileFields): Promise<TickEntry[]> {
  const launch = w.launcher.launches[i];
  assert.ok(launch, `launch ${i} never happened; entries: ${w.entries.map(formatEntry).join("\n")}`);
  assert.equal(launch.kind, "single");
  if (launch.kind !== "single") return [];
  const card = await w.board.getCard(w.cardId);
  assert.deepEqual([card.stage, card.running], [stage, true], `launch ${i} is the run at ${stage}`);
  const workdir = launch.request.workdir;
  assert.ok(workdir, `launch ${i} has a workspace`);
  for (const [rel, text] of Object.entries(files)) {
    const file = path.join(workdir, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  }
  w.store.write(launch.reportSessionId, report);
  w.launcher.end(i);
  return tick(w);
}

function briefing(w: Walk, i: number): string {
  const launch = w.launcher.launches[i];
  return launch.kind === "single" ? launch.request.briefing : "";
}

const SLICE = "# Slice\n\n## Scope\n\nA slugify helper.\n\n## Deliverables\n\n- src/slugify.mjs\n";
const DESIGN_FILES = {
  ".nexus/transit/docs/card-1/slice.md": SLICE,
  ".nexus/transit/docs/card-1/brief.md": "Implement src/slugify.mjs and its tests.\n",
  ".nexus/transit/docs/card-1/release-note.txt": "Adds a slugify helper.\n",
};
const DESIGN_REPORT: ReportFileFields = {
  outcome: "success",
  summary: "Cut the slugify slice.",
  deliverables: [
    { name: "slice", kind: "specification", uri: ".nexus/transit/docs/card-1/slice.md" },
    { name: "brief", kind: "brief", uri: ".nexus/transit/docs/card-1/brief.md" },
    { name: "release-note", kind: "release-note", uri: ".nexus/transit/docs/card-1/release-note.txt" },
  ],
};
const BUILD = { name: "build-summary", kind: "implementation-record", uri: ".nexus/transit/docs/card-1/build.md" };

const CODING_FIELDS = [
  { name: "source_doc", type: "file" as const, value: "docs/specs/slugify.md" },
  { name: "commit_type", type: "select" as const, value: "feat" },
];

test("S7: a slice card walks the coding pipeline from Design to an open pull request, with one Review rejection and its loop, and Test's check sees the merge; its clone carries the committed .nexus/transit/ (process S8)", async () => {
  const w = await walk(CODING, { title: "Add a slugify helper", stage: "Design", fields: CODING_FIELDS }, { commitProcess: true });
  const url = "https://github.com/o/r/pull/1";
  w.gh.answer([`OPEN ${url}`]);
  await tick(w);
  await finish(w, 0, "Design", DESIGN_FILES, DESIGN_REPORT);
  await finish(w, 1, "Work", { ".nexus/transit/docs/card-1/build.md": "# Build\n\n## Summary\n\nAdded slugify.\n" }, {
    outcome: "success",
    summary: "Implemented slugify.",
    deliverables: [BUILD],
  });
  await finish(w, 2, "Review", { ".nexus/transit/docs/card-1/review-1.md": "## Verdict\n\nFail.\n\n## Findings\n\n- no empty-input test\n" }, {
    outcome: "rejected",
    summary: "Empty input is untested.",
    deliverables: [{ name: "review-1", kind: "assessment", uri: ".nexus/transit/docs/card-1/review-1.md" }],
    notes_for: [{ stage: "Work", body: "add a test for empty input" }],
  });
  await finish(w, 3, "Work", { ".nexus/transit/docs/card-1/build.md": "# Build\n\n## Summary\n\nAdded slugify and an empty-input test.\n" }, {
    outcome: "success",
    summary: "Added the empty-input test.",
    deliverables: [BUILD],
    notes_for: [{ stage: "Review", body: "added test/slugify.test.mjs covering empty input" }],
  });
  await finish(w, 4, "Review", { ".nexus/transit/docs/card-1/review-2.md": "## Verdict\n\nPass.\n\n## Findings\n\nnone\n" }, {
    outcome: "success",
    summary: "Passes.",
    deliverables: [{ name: "review-2", kind: "assessment", uri: ".nexus/transit/docs/card-1/review-2.md" }],
  });
  await finish(w, 5, "Test", {}, {
    outcome: "success",
    summary: "Opened the pull request.",
    deliverables: [{ name: "pull-request", kind: "artifact", uri: "https://github.com/o/r/pull/1" }],
  });

  const routed = w.entries.filter((e) => e.kind === "routed");
  assert.equal(routed.length, 1, w.entries.map(formatEntry).join("\n"));
  assert.match(formatEntry(routed[0]), /^routed {5}card 1 {2}Review {2}to Work \(return_to, back\)/);
  assert.ok(briefing(w, 3).includes("- from Review: add a test for empty input"), briefing(w, 3));
  assert.ok(!briefing(w, 1).includes("from Review:"), "the first Work run had no findings");
  assert.ok(briefing(w, 4).includes("- from Work: added test/slugify.test.mjs covering empty input"), briefing(w, 4));
  assert.ok(briefing(w, 0).includes("commit_type: feat") && briefing(w, 0).includes("source_doc: docs/specs/slugify.md"));
  assert.ok(briefing(w, 1).includes(".nexus/transit/docs/card-1/brief.md"), "Work is briefed with Design's brief");

  // The return superseded the first build record and review-1: no later briefing lists them.
  const rendered = (i: number, kind: string, producer: string) =>
    briefing(w, i).split("\n").filter((l) => /^- \S+ \(/.test(l) && l.includes(`(${kind}, from ${producer}):`));
  assert.equal(rendered(4, "implementation-record", "Work").length, 1, briefing(w, 4));
  assert.ok(rendered(4, "implementation-record", "Work")[0].startsWith("- build-summary (implementation-record, from Work):"));
  assert.deepEqual(rendered(4, "assessment", "Review"), [], briefing(w, 4));
  assert.equal(rendered(5, "implementation-record", "Work").length, 1, briefing(w, 5));
  assert.deepEqual(
    rendered(5, "assessment", "Review").map((l) => l.split(" ")[1]),
    ["review-2"],
    briefing(w, 5),
  );
  const listed = await cli(w.dir, ["deliverables", "1", "--project", w.dir, "--preset", w.presetFile]);
  assert.equal(listed.code, 0, listed.err);
  const current = listed.out.trimEnd().split("\n");
  assert.equal(current.filter((l) => /^  implementation-record v\d+  build-summary  /.test(l)).length, 1, listed.out);
  assert.ok(current.some((l) => /^  assessment v\d+  review-2  /.test(l)), listed.out);
  assert.ok(!listed.out.includes("review-1"), listed.out);
  assert.equal(current.at(-1), "2 superseded or replaced not shown: --all lists them");
  const every = await cli(w.dir, ["deliverables", "1", "--all", "--project", w.dir, "--preset", w.presetFile]);
  assert.equal(every.code, 0, every.err);
  const rows = every.out.trimEnd().split("\n").filter((l) => l.startsWith("  "));
  const marked = rows.filter((l) => / \(superseded \d{4}-\d\d-\d\d \d\d:\d\d UTC\)$/.test(l));
  const builds = rows.filter((l) => l.startsWith("  implementation-record v"));
  assert.equal(builds.length, 2, every.out);
  assert.ok(rows.some((l) => l.startsWith("  assessment v1  review-1  ")) && rows.some((l) => l.startsWith("  assessment v2  review-2  ")), every.out);
  assert.deepEqual(marked, [builds[0], rows.find((l) => l.startsWith("  assessment v1  review-1  "))], every.out);

  const card = await w.board.getCard(w.cardId);
  assert.deepEqual([card.stage, card.status], ["Test", "awaiting"]);
  const awaiting = (await w.board.listEvents({ cardId: w.cardId })).filter((e) => e.kind === "card-awaiting");
  assert.equal(awaiting.length, 1);
  assert.equal((awaiting[0].payload as { confirmedBy: string }).confirmedBy, "pr-merged");
  assert.equal(w.launcher.launches.length, 6);
  assert.deepEqual(
    w.launcher.launches.map((l) => (l.kind === "single" ? path.relative(path.dirname(w.presetFile), l.request.manifestPath!) : l.kind)),
    Array(6).fill("capsules/coding-agent/murmur.yaml"),
  );
  const workdirs = new Set(w.launcher.launches.map((l) => (l.kind === "single" ? l.request.workdir : "")));
  assert.equal(workdirs.size, 1, "one workspace for the card's whole life");
  // That workspace is a shallow clone of the project, on the card's own branch, with its base at origin/HEAD.
  const [wd] = [...workdirs];
  assert.ok(wd);
  assert.ok(fs.lstatSync(path.join(wd, ".git")).isDirectory(), "the clone's .git is a directory inside the workspace");
  assert.equal(git(wd, ["rev-parse", "--is-shallow-repository"]), "true");
  assert.equal(git(wd, ["branch", "--show-current"]), `transit/${w.cardId}`);
  assert.equal(git(wd, ["rev-parse", "--abbrev-ref", "origin/HEAD"]), "origin/main");
  // Process S8: the clone holds the project's committed .nexus/transit/, preset included,
  // none of the board's state, and the card's documents under .nexus/transit/docs/card-1/.
  assert.equal(fs.readFileSync(path.join(wd, ".nexus", "transit", "preset.yaml"), "utf8"), fs.readFileSync(CODING, "utf8"));
  assert.ok(fs.existsSync(path.join(wd, ".nexus", "transit", ".gitignore")));
  assert.equal(fs.existsSync(path.join(wd, ".nexus", "transit", "board")), false);
  for (const doc of ["slice.md", "brief.md", "release-note.txt", "build.md", "review-1.md", "review-2.md"]) {
    assert.ok(fs.existsSync(path.join(wd, ".nexus", "transit", "docs", "card-1", doc)), doc);
  }
  assert.deepEqual(w.entries.filter((e) => e.kind === "skipped"), []);
  // The tick that reaped Test ran its check at once: the pull request is open.
  const notYet = w.entries.filter((e) => e.kind === "checked");
  assert.deepEqual(notYet.map(formatEntry), ['checked    card 1  Test  "pr-merged": not yet (exit 1); next check in 5m']);
  assert.equal((await tick(w)).filter((e) => e.kind === "dispatched" || e.kind === "checked").length, 0, "nothing runs while the card awaits pr-merged");

  // The pull request merges on GitHub. Nobody types an event: the next check sees it.
  w.gh.answer([`MERGED ${url}`]);
  w.clock.advance(300_000);
  const entries = await tick(w);
  assert.deepEqual(entries.map((e) => e.kind), ["checked", "confirmed", "kept"]);
  const [checked, confirmed, kept] = entries;
  const domain = (await w.board.listEvents({ cardId: w.cardId })).filter((e) => e.kind === "domain");
  assert.equal(domain.length, 1);
  assert.deepEqual(domain[0].payload, { note: `merged: ${url}`, actor: dmn(1), source: "confirm_check", stage: "Test" });
  assert.equal(formatEntry(checked), `checked    card 1  Test  "pr-merged": exit 0; recorded ${domain[0].eventId} (merged: ${url})`);
  assert.equal(confirmed.kind === "confirmed" && confirmed.eventId, domain[0].eventId);
  assert.equal(confirmed.kind === "confirmed" && confirmed.to, "Done");
  const done = await w.board.getCard(w.cardId);
  assert.deepEqual([done.stage, done.status], ["Done", "idle"]);
  // Done gives the clone back (release_workspace). The stand-in capsules commit nothing, so nexus
  // committed each attached document (commit_deliverables: true), and the stand-in Test pushed
  // nothing: the clone stays and the card raises a person with the provider's words.
  assert.equal(kept.kind === "kept" && kept.refusal, "unpushed");
  assert.match(kept.kind === "kept" ? kept.message : "", new RegExp(`has \\d+ unpushed commit\\(s\\) on transit/${w.cardId} \\(\\d+\\)`));
  assert.match(git(wd, ["log", "--format=%s"]), /^transit: Review deliverables for card 1$/m);
  assert.ok(fs.existsSync(path.join(wd, ".nexus", "transit", "docs", "card-1", "build.md")), "the kept clone is untouched");
  assert.deepEqual((await w.board.needsHuman({ cardId: w.cardId })).map((i) => i.kind), ["workspace-kept"]);
  // The check asked about the card's own branch, by --repo.
  const asked = w.gh.calls();
  assert.equal(asked.length, 2);
  for (const args of asked) assert.equal(args[args.indexOf("--head") + 1], `transit/${w.cardId}`);
  assert.equal(asked[0][asked[0].indexOf("--repo") + 1], "owner/name");

  // Typed now, the event finds nothing waiting.
  const late = await cli(w.dir, ["event", "pr-merged", "--card", "1", "--project", w.dir, "--preset", w.presetFile]);
  assert.equal(late.code, 0, late.err);
  assert.equal(late.out.split("\n")[1], "nothing was waiting on it: card 1 is idle in Done");
});

test("S8: a build summary with no Summary section stalls the card at Work, and Review never runs", async () => {
  const w = await walk(CODING, { title: "Add a slugify helper", stage: "Design", fields: CODING_FIELDS });
  await tick(w);
  await finish(w, 0, "Design", DESIGN_FILES, DESIGN_REPORT);
  await finish(w, 1, "Work", { ".nexus/transit/docs/card-1/build.md": "# Build\n\nAdded slugify.\n" }, {
    outcome: "success",
    summary: "Implemented slugify.",
    deliverables: [BUILD],
  });
  await tick(w);
  const card = await w.board.getCard(w.cardId);
  assert.deepEqual([card.stage, card.status], ["Work", "stalled"]);
  const [item] = await w.board.needsHuman({ cardId: w.cardId });
  assert.ok(item, "an open needs_human item");
  assert.match(item.reason, /has no "Summary" section/);
  assert.equal(w.launcher.launches.length, 2, "Review is never launched");
});

test("S12: a card without a commit type waits at Design under requires_fields and is not dispatched; with one, it runs", async () => {
  const w = await walk(CODING, { title: "Add a slugify helper", stage: "Design", fields: CODING_FIELDS.slice(0, 1) });
  const entries = await tick(w);
  assert.equal(w.launcher.launches.length, 0, "Design is not launched");
  const waiting = entries.find((e) => e.kind === "waiting");
  assert.ok(waiting?.kind === "waiting", entries.map(formatEntry).join("\n"));
  assert.equal(waiting.rule, "requires-fields");
  assert.equal(waiting.point, "dispatch");
  assert.match(waiting.reason, /commit_type/);
  const card = await w.board.getCard(w.cardId);
  assert.deepEqual([card.stage, card.status], ["Design", "idle"]);
  assert.deepEqual(await w.board.needsHuman({ cardId: w.cardId }), []);

  await w.board.write((tx) => tx.setField(w.cardId, CODING_FIELDS[1]));
  assert.ok((await tick(w)).some((e) => e.kind === "dispatched"));
  assert.equal(w.launcher.launches.length, 1);
  assert.ok(briefing(w, 0).includes("commit_type: feat"));
});

/** Ticks until the card is no longer running at `stage`, as a script stage ends on its own. */
async function tickUntilIdle(w: Walk, stage: string, ms = 10_000): Promise<void> {
  const until = Date.now() + ms;
  for (;;) {
    await tick(w);
    const card = await w.board.getCard(w.cardId);
    if (!(card.stage === stage && card.running)) return;
    if (Date.now() > until) assert.fail(`timed out waiting for card ${card.number} to finish at ${stage}; entries: ${w.entries.map(formatEntry).join("\n")}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

test("S10: a research card walks Gather to Done, with one Edit rejection, a hold at Approve and a person's move", async () => {
  const w = await walk(RESEARCH, {
    title: "Carbon-14 dating limits",
    stage: "Gather",
    fields: [{ name: "question", type: "text", value: "What limits the accuracy of radiocarbon dating?" }],
  });
  await tick(w);
  assert.ok(briefing(w, 0).includes("question: What limits the accuracy of radiocarbon dating?"));
  assert.ok(briefing(w, 0).includes("gather/card-<n>.md"), "the stage intent names the output");
  await finish(w, 0, "Gather", { "gather/card-1.md": "## Findings\n\nCalibration matters.\n\n## Sources\n\n- https://en.wikipedia.org/wiki/Radiocarbon_dating\n" }, {
    outcome: "success",
    summary: "Gathered sources.",
    deliverables: [{ name: "sources", kind: "source-set", uri: "gather/card-1.md" }],
  });
  await finish(w, 1, "Synthesize", { "synthesis/card-1.md": "Radiocarbon dating is limited by...\n" }, {
    outcome: "success",
    summary: "Wrote the synthesis.",
    deliverables: [{ name: "synthesis", kind: "synthesis", uri: "synthesis/card-1.md" }],
  });
  await finish(w, 2, "Edit", { "edit/card-1-1.md": "## Verdict\n\nDoes not hold up.\n\n## Findings\n\n- no calibration curve named\n" }, {
    outcome: "rejected",
    summary: "The synthesis names no calibration curve.",
    deliverables: [{ name: "edit-1", kind: "assessment", uri: "edit/card-1-1.md" }],
    notes_for: [{ stage: "Synthesize", body: "name IntCal20 and say what it corrects" }],
  });
  assert.ok(briefing(w, 3).includes("- from Edit: name IntCal20 and say what it corrects"), briefing(w, 3));
  await finish(w, 3, "Synthesize", { "synthesis/card-1.md": "Radiocarbon dating is limited by... IntCal20 corrects...\n" }, {
    outcome: "success",
    summary: "Named IntCal20.",
    deliverables: [{ name: "synthesis", kind: "synthesis", uri: "synthesis/card-1.md" }],
    notes_for: [{ stage: "Edit", body: "named IntCal20 in the second paragraph" }],
  });
  await finish(w, 4, "Edit", { "edit/card-1-2.md": "## Verdict\n\nHolds up.\n\n## Findings\n\nnone\n" }, {
    outcome: "success",
    summary: "Holds up.",
    deliverables: [{ name: "edit-2", kind: "assessment", uri: "edit/card-1-2.md" }],
  });

  const atApprove = await tick(w);
  assert.equal(atApprove.filter((e) => e.kind === "dispatched").length, 0, "nothing runs at Approve");
  assert.equal(w.launcher.launches.length, 5);
  let card = await w.board.getCard(w.cardId);
  assert.deepEqual([card.stage, card.status], ["Approve", "idle"]);

  // A run moved the card to Approve, where nothing runs: status says it waits on a person.
  const waiting = await cli(w.dir, ["status", "--project", w.dir, "--preset", w.presetFile]);
  assert.equal(waiting.code, 0, waiting.err);
  assert.ok(waiting.out.startsWith("needs you\ncard 1  Approve  manual  "), waiting.out);
  assert.ok(waiting.out.includes(`    "Approve" runs nothing and moves on by hand\n    $ nexus transit mv 1 Publish\n`), waiting.out);

  const moved = await cli(w.dir, ["mv", String(card.number), "Publish", "--project", w.dir, "--preset", w.presetFile], {
    interventions: { workspace: w.workspace },
  });
  assert.equal(moved.code, 0, moved.err);

  // Publish is the preset's own script, run by /bin/sh in the card's workspace.
  await tickUntilIdle(w, "Publish");
  const dispatched = w.entries.filter((e) => e.kind === "dispatched").at(-1);
  assert.ok(dispatched?.kind === "dispatched");
  assert.match(formatEntry(dispatched), /^dispatched card 1 {2}Publish {2}scr_\S+ {2}fence \d+ {2}deadline 60s \(transit\)/);

  card = await w.board.getCard(w.cardId);
  assert.deepEqual([card.stage, card.status], ["Done", "idle"], w.entries.map(formatEntry).join("\n"));
  const workdir = (w.launcher.launches[0].kind === "single" && w.launcher.launches[0].request.workdir) || "";
  const published = fs.readFileSync(path.join(workdir, "published", "card-1.md"), "utf8");
  assert.ok(
    published.startsWith("# Carbon-14 dating limits\n\n**Question:** What limits the accuracy of radiocarbon dating?\n\n"),
    published,
  );
  assert.ok(published.includes("IntCal20 corrects"), published);
  assert.ok(published.includes("## Sources") && published.includes("https://en.wikipedia.org/wiki/Radiocarbon_dating"), published);
  // Done is terminal: nothing waits there.
  assert.deepEqual(await cli(w.dir, ["status", "--project", w.dir, "--preset", w.presetFile]), {
    code: 0,
    out: "nothing needs you\n",
    err: "",
  });
  const routed = w.entries.filter((e) => e.kind === "routed");
  assert.equal(routed.length, 1, w.entries.map(formatEntry).join("\n"));
  assert.match(formatEntry(routed[0]), /to Synthesize \(return_to, back\)/);
  assert.equal(w.launcher.launches.length, 5, "Publish launches no capsule");
  assert.deepEqual(
    w.launcher.launches.map((l) => (l.kind === "single" ? path.basename(path.dirname(l.request.manifestPath!)) : l.kind)),
    ["research-agent", "writer-agent", "editor-agent", "writer-agent", "editor-agent"],
  );
});

test("process S7: with the research board's process committed, a card's walk to Done leaves git status clean, and a preset edit is the one change git sees", async () => {
  const w = await walk(
    RESEARCH,
    {
      title: "Carbon-14 dating limits",
      stage: "Gather",
      fields: [{ name: "question", type: "text", value: "What limits the accuracy of radiocarbon dating?" }],
    },
    { commitProcess: true },
  );
  try {
    await tick(w);
    await finish(w, 0, "Gather", { "gather/card-1.md": "## Findings\n\nCalibration matters.\n\n## Sources\n\n- https://en.wikipedia.org/wiki/Radiocarbon_dating\n" }, {
      outcome: "success",
      summary: "Gathered sources.",
      deliverables: [{ name: "sources", kind: "source-set", uri: "gather/card-1.md" }],
    });
    await finish(w, 1, "Synthesize", { "synthesis/card-1.md": "Radiocarbon dating is limited by... IntCal20 corrects...\n" }, {
      outcome: "success",
      summary: "Wrote the synthesis.",
      deliverables: [{ name: "synthesis", kind: "synthesis", uri: "synthesis/card-1.md" }],
    });
    await finish(w, 2, "Edit", { "edit/card-1-1.md": "## Verdict\n\nHolds up.\n\n## Findings\n\nnone\n" }, {
      outcome: "success",
      summary: "Holds up.",
      deliverables: [{ name: "edit-1", kind: "assessment", uri: "edit/card-1-1.md" }],
    });
    await tick(w);
    const moved = await cli(w.dir, ["mv", "1", "Publish", "--project", w.dir, "--preset", w.presetFile], {
      interventions: { workspace: w.workspace },
    });
    assert.equal(moved.code, 0, moved.err);
    await tickUntilIdle(w, "Publish");
    const card = await w.board.getCard(w.cardId);
    assert.deepEqual([card.stage, card.status], ["Done", "idle"], w.entries.map(formatEntry).join("\n"));

    const status = () => git(w.dir, ["status", "--porcelain", "--untracked-files=all"]);
    assert.equal(status(), "");
    assert.ok(fs.existsSync(path.join(w.dir, ".nexus", "transit", "board", "content.doltlite")));
    const scripts = path.join(w.dir, ".nexus", "transit", "scripts");
    const logDirs = fs.readdirSync(scripts).filter((n) => n.startsWith("crd_"));
    assert.deepEqual(logDirs, [w.cardId]);
    assert.ok(fs.readdirSync(path.join(scripts, w.cardId)).some((n) => n.endsWith(".log")), "Publish's log is there");

    fs.appendFileSync(w.presetFile, "# a person's comment\n");
    assert.equal(status(), "M .nexus/transit/preset.yaml");
    assert.equal(execFileSync("git", ["-C", w.dir, "status", "--porcelain", "--untracked-files=all"], { encoding: "utf8" }), " M .nexus/transit/preset.yaml\n");
  } finally {
    await w.board.close();
  }
});

test("S11: Publish with no synthesis to publish stalls the card with the script's reason", async () => {
  const w = await walk(RESEARCH, {
    title: "Carbon-14 dating limits",
    stage: "Publish",
    fields: [{ name: "question", type: "text", value: "What limits the accuracy of radiocarbon dating?" }],
  });
  await tickUntilIdle(w, "Publish");
  const card = await w.board.getCard(w.cardId);
  assert.deepEqual([card.stage, card.status], ["Publish", "stalled"], w.entries.map(formatEntry).join("\n"));
  const [item] = await w.board.needsHuman({ cardId: w.cardId });
  assert.ok(item, "an open needs_human item");
  assert.ok(
    item.reason.startsWith('the apply script of "Publish" failed (exit 1): there is no synthesis to publish at synthesis/card-1.md; its output is in '),
    item.reason,
  );
  assert.equal(w.launcher.launches.length, 0);
});

// A card's deliverables as versions (deliverableVersions.ts): numbered per
// kind, a record superseded by a return or replaced by a later run of the same
// file. `deliverables`, `show` and every plan agree because they all use it;
// and `deliverables --show` prints one version or says why it cannot.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { PassThrough } from "node:stream";

import { openBoard, type BoardService, type Card, type Deliverable, type DeliverableContent } from "../src/transit/board/index.js";
import { runTransitCli } from "../src/transit/cli.js";
import { deliverableVersions } from "../src/transit/intervene/deliverableVersions.js";
import { formatPlan, isDestructive, type InterventionPlan } from "../src/transit/intervene/plan.js";
import { cli, NO_EFFECTS, produce, setStageKeys, snapshot } from "./support/intervene.js";
import { dmn, makeRunProject, seedCards } from "./support/transitRun.js";

const NONE: DeliverableContent = { sha256: null, size: null, contentNote: null, gitBlob: null, gitCommit: null, commitNote: null };
const sha = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");

function record(id: string, over: Partial<Deliverable> = {}): Deliverable {
  return {
    deliverableId: id,
    cardId: "crd_x",
    name: `n-${id}`,
    kind: "build",
    uri: "build.md",
    producedBy: "Work",
    reportId: "rpt_1",
    at: Number(id.replace(/\D/g, "")),
    supersededAt: null,
    supersededBy: null,
    content: NONE,
    ...over,
  };
}

/** A report at `address` attaching one deliverable with `content`, as the engine writes it. */
async function attach(board: BoardService, cardId: string, address: string, d: { name: string; kind: string; uri: string; content: DeliverableContent }) {
  await board.write((tx) => {
    const report = tx.recordReport({ cardId, stage: address, track: null, sessionId: "ses_a", outcome: "success", summary: null, visit: 1, extra: null });
    tx.addDeliverable({ cardId, name: d.name, kind: d.kind, uri: d.uri, producedBy: address, reportId: report.reportId, content: d.content });
  });
}

test("S9: versions count per kind across producers in age order; replaced applies only within producer, kind and uri; the input is not changed", () => {
  const input = [
    record("d5", { kind: "panel", producedBy: "Panel.b", uri: "p.md" }),
    record("d1", { kind: "panel", producedBy: "Panel.a", uri: "p.md" }),
    record("d2", { kind: "panel", producedBy: "Panel.b", uri: "p.md" }),
    record("d3", { kind: "build", uri: "build.md", supersededAt: 9, supersededBy: "t_1" }),
    record("d4", { kind: "build", uri: "build.md" }),
    record("d6", { kind: "build", uri: "other.md" }),
    record("d7", { kind: "build", uri: "build.md" }),
    record("d8", { kind: "panel", producedBy: "Panel.a", uri: "q.md" }),
  ];
  const copy = structuredClone(input);
  const versions = deliverableVersions(input);
  assert.deepEqual(input, copy, "the input is unchanged");
  assert.deepEqual(
    versions.map((v) => [v.deliverable.deliverableId, v.version, v.state, v.replacedBy]),
    [
      ["d5", 3, "current", null],
      ["d1", 1, "current", null],
      ["d2", 2, "replaced", 3],
      ["d3", 1, "superseded", null],
      ["d4", 2, "replaced", 4],
      ["d6", 3, "current", null],
      ["d7", 4, "current", null],
      ["d8", 4, "current", null],
    ],
  );
  assert.deepEqual(deliverableVersions([]), []);
  // Same `at`: the deliverable id decides.
  assert.deepEqual(
    deliverableVersions([record("b", { at: 5 }), record("a", { at: 5 })]).map((v) => [v.deliverable.deliverableId, v.version, v.state]),
    [["b", 2, "current"], ["a", 1, "replaced"]],
  );
});

function plan(over: Partial<InterventionPlan>): InterventionPlan {
  return {
    command: "mv",
    card: { number: 7, title: "Rate limits", stage: "Review", status: "idle" } as Card,
    seen: { stage: "Review", status: "idle", visit: 1, eventId: null },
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

test("S8: formatPlan prints one line per file: a single record as before, several as one line naming each version newest first", () => {
  const single = plan({ deliverables: [record("d1", { name: "build-1" })] });
  assert.deepEqual(formatPlan(single).slice(1, 2), ['  remove deliverable "build-1" (build, from Work): build.md']);
  const superseded = plan({ deliverables: [record("d1", { name: "build-1", supersededAt: 5, supersededBy: "t_1" })] });
  assert.deepEqual(formatPlan(superseded).slice(1, 2), ['  remove deliverable "build-1" (build, from Work, superseded): build.md']);
  const group = plan({
    deliverables: [
      record("d1", { name: "build-1", supersededAt: 5, supersededBy: "t_1" }),
      record("d2", { name: "build-2" }),
      record("d3", { name: "build-3" }),
      record("d4", { name: "notes", kind: "doc", uri: "notes.md" }),
    ],
  });
  assert.deepEqual(formatPlan(group).slice(1, 3), [
    '  remove deliverable "build-3" (build, from Work): build.md — 3 versions: v3 current, v2 replaced, v1 superseded',
    '  remove deliverable "notes" (doc, from Work): notes.md',
  ]);
  assert.deepEqual([isDestructive(single), isDestructive(group), isDestructive(plan({}))], [true, true, false]);
  assert.equal(group.deliverables.length, 4, "the plan's records are unchanged");
});

test("S8: a plan numbers versions across the card's records, not only the ones it removes (a kind two stages produce)", () => {
  // Design attached doc v1; Work attached doc.md twice (v2 replaced, v3 current). A Work rerun removes only Work's two.
  const design = record("d1", { name: "spec", kind: "doc", uri: "spec.md", producedBy: "Design" });
  const work1 = record("d2", { name: "doc-1", kind: "doc", uri: "doc.md" });
  const work2 = record("d3", { name: "doc-2", kind: "doc", uri: "doc.md" });
  const rerun = plan({ command: "rerun", deliverables: [work1, work2], cardDeliverables: [design, work1, work2] });
  assert.deepEqual(formatPlan(rerun).slice(1, 2), [
    '  remove deliverable "doc-2" (doc, from Work): doc.md — 2 versions: v3 current, v2 replaced',
  ]);
  // Without the card's records the plan falls back to numbering what it removes.
  const alone = plan({ command: "rerun", deliverables: [work1, work2] });
  assert.deepEqual(formatPlan(alone).slice(1, 2), [
    '  remove deliverable "doc-2" (doc, from Work): doc.md — 2 versions: v2 current, v1 replaced',
  ]);
});

test("S7: two current records of one file (C.13): the listing shows the later, --all marks the earlier replaced, show hides it, and a plan names the file once", async () => {
  const p = makeRunProject({ stages: [{ name: "Design" }, { name: "Work" }, { name: "Review" }] });
  setStageKeys(p.presetFile, { Work: { reverse_unattended: true }, Review: { reverse_unattended: true } });
  const board = await openBoard({ projectDir: p.dir });
  try {
    const [card] = await seedCards(board, [{ title: "Rate limits", stage: "Review" }]);
    await produce(board, card.cardId, "Work", [{ name: "build-1", kind: "build", uri: "build.md" }]);
    await produce(board, card.cardId, "Work", [{ name: "build-2", kind: "build", uri: "build.md" }]);
    await produce(board, card.cardId, "Review", [{ name: "review-1", kind: "assessment" }]);

    const listed = await cli(p.dir, ["deliverables", "1"]);
    assert.equal(listed.code, 0, listed.err);
    const rows = listed.out.trimEnd().split("\n");
    assert.deepEqual(rows.filter((l) => /^  \S+ v\d/.test(l)).map((l) => l.split("  ").slice(1, 3).join("  ")), [
      "build v2  build-2",
      "assessment v1  review-1",
    ]);
    assert.equal(rows.at(-1), "1 superseded or replaced not shown: --all lists them");

    const every = await cli(p.dir, ["deliverables", "1", "--all"]);
    const firsts = every.out.split("\n").filter((l) => l.startsWith("  build v"));
    assert.equal(firsts.length, 2, every.out);
    assert.match(firsts[0], /^ {2}build v1 {2}build-1 {2}build\.md → .* \(missing\) \(replaced by v2\)$/);
    assert.doesNotMatch(firsts[1], /replaced|superseded/);

    const show = (await cli(p.dir, ["show", "1"])).out.split("\n");
    const at = show.indexOf("deliverables");
    assert.deepEqual(show.slice(at + 1, at + 4), [
      "  Work  build  build-2  build.md",
      "  Review  assessment  review-1  https://example.test/review-1",
      "  1 superseded or replaced not shown: nexus transit deliverables 1 --all",
    ]);

    const before = await snapshot(board, card.cardId);
    const asked: string[] = [];
    const moved = await cli(p.dir, ["mv", "1", "Design"], { interactive: true, confirm: async (q) => (asked.push(q), false) });
    assert.equal(moved.code, 1);
    assert.deepEqual(asked, ["Proceed? [y/N] "]);
    assert.ok(moved.out.endsWith("nothing was changed\n"), moved.out);
    const removals = moved.out.split("\n").filter((l) => l.startsWith("  remove deliverable"));
    assert.deepEqual(removals, [
      '  remove deliverable "build-2" (build, from Work): build.md — 2 versions: v2 current, v1 replaced',
      '  remove deliverable "review-1" (assessment, from Review): https://example.test/review-1',
    ]);
    assert.deepEqual(await snapshot(board, card.cardId), before);
  } finally {
    await board.close();
  }
});

/** A run-test project with a card at Work and its tmpdir workspace made, for `--show`. */
async function showProject(opts: { workspace?: "none" } = {}) {
  const p = makeRunProject({ stages: [{ name: "Work" }, { name: "Review" }], ...(opts.workspace === undefined ? {} : { workspace: opts.workspace }) });
  const board = await openBoard({ projectDir: p.dir });
  const [card] = await seedCards(board, [{ title: "Rate limits", stage: "Work" }]);
  const ws = path.join(p.workspaceRoot, card.cardId);
  return { ...p, board, card, ws };
}

test("S10: every --show usage error exits 2 with its words and a pointer to --help", async () => {
  const p = await showProject();
  try {
    for (const [argv, words] of [
      [["--at", "1"], "nexus transit deliverables: --at needs --show"],
      [["--show", "build", "--kind", "build"], "nexus transit deliverables: give the kind to --show alone"],
      [["--show", "build", "--all"], "nexus transit deliverables: --all lists versions; --show prints one"],
      [["--show", "build", "--at", "0"], "nexus transit deliverables: --at must be a version number --all prints (1 or more)"],
      [["--show", "build", "--at", "abc1"], "nexus transit deliverables: --at must be a version number --all prints (1 or more)"],
      [["--show", "build", "--at", "-1"], null],
    ] as const) {
      const run = await cli(p.dir, ["deliverables", "1", ...argv]);
      assert.equal(run.code, 2, `${argv.join(" ")}: ${run.err}`);
      assert.equal(run.out, "");
      if (words !== null) assert.ok(run.err.startsWith(`${words}\n`), run.err);
      assert.ok(run.err.endsWith('\nRun "nexus transit --help" for the full usage.\n'), run.err);
      assert.ok(!run.err.includes("Usage"), run.err);
    }
  } finally {
    await p.board.close();
  }
});

test("S10: every --show refusal exits 1 on stderr with its words, and prints nothing to stdout", async () => {
  const p = await showProject();
  try {
    const { cardId } = p.card;
    await produce(p.board, cardId, "Work", [{ name: "pr", kind: "link" }]);
    await produce(p.board, cardId, "Work", [{ name: "old", kind: "legacy", uri: "old.md" }]);
    await attach(p.board, cardId, "Review", { name: "gone", kind: "assessment", uri: "a.md", content: { ...NONE, sha256: sha("a"), size: 1, commitNote: "no commit: the workspace keeps no history" } });
    await p.board.write((tx) => {
      const t = tx.recordTransition({ cardId, fromStage: "Review", toStage: "Work", outcome: "routed", exit: "return_to", actor: dmn(1) });
      tx.supersedeDeliverables(cardId, ["Review"], t.transitionId);
    });
    await attach(p.board, cardId, "Work", { name: "big", kind: "blob", uri: "big.bin", content: { ...NONE, size: 99, contentNote: "larger than 64 MiB; nexus keeps its size only" } });
    const refusal = async (argv: string[], words: string) => {
      const run = await cli(p.dir, ["deliverables", "1", ...argv]);
      assert.deepEqual(run, { code: 1, out: "", err: `nexus transit deliverables: ${words}\n` }, argv.join(" "));
    };
    await refusal(["--show", "nope"], 'card 1 has no deliverable of kind "nope"');
    await refusal(["--show", "link", "--at", "2"], "card 1 has 1 versions of link: --at 1 to 1");
    await refusal(["--show", "assessment"], "card 1 has no current assessment; --all lists its versions and --at picks one");
    await refusal(["--show", "link"], "card 1's link v1 is a URL, not a file: https://example.test/pr");
    await refusal(["--show", "legacy", "--at", "1"], "card 1's legacy v1 was attached before nexus kept content hashes, so which content it had is not known");
    await refusal(["--show", "blob"], "card 1's blob v1 has no recorded content to compare against: larger than 64 MiB; nexus keeps its size only");
    await refusal(
      ["--show", "assessment", "--at", "1"],
      `card 1's assessment v1 was overwritten: ${path.join(p.ws, "a.md")} no longer exists, and no commit holds what was recorded`,
    );
    const missingPreset = path.join(p.dir, "elsewhere.yaml");
    await refusal(
      ["--show", "assessment", "--at", "1", "--preset", missingPreset],
      `card 1's assessment v1 needs the preset to find its workspace, and no preset loaded from ${missingPreset}`,
    );
  } finally {
    await p.board.close();
  }
});

test("--show: the newest current record when two producers hold the kind; a stage without a workspace reads its recorded absolute path", async () => {
  const p = await showProject({ workspace: "none" });
  try {
    const { cardId } = p.card;
    const dir = fs.mkdtempSync(path.join(p.dir, "abs-"));
    const file = path.join(dir, "plan.md");
    fs.writeFileSync(file, "plan two\n");
    const content = (text: string) => ({ ...NONE, sha256: sha(text), size: Buffer.byteLength(text), commitNote: "no commit: the stage runs without a workspace" });
    await attach(p.board, cardId, "Work", { name: "plan-1", kind: "plan", uri: path.join(dir, "one.md"), content: content("plan one\n") });
    await attach(p.board, cardId, "Review", { name: "plan-2", kind: "plan", uri: file, content: content("plan two\n") });
    const run = await cli(p.dir, ["deliverables", "1", "--show", "plan"]);
    assert.equal(run.code, 0, run.err);
    assert.equal(run.out, "plan two\n");
    assert.deepEqual(run.err.split("\n"), [
      `card 1 plan v2 from Review (current): ${file}`,
      `sha256 ${sha("plan two\n")} · 9 bytes · read from ${file}, which still holds it`,
      "",
    ]);
    const first = await cli(p.dir, ["deliverables", "1", "--show", "plan", "--at", "1"]);
    assert.deepEqual(first, {
      code: 1,
      out: "",
      err: `nexus transit deliverables: card 1's plan v1 was overwritten: ${path.join(dir, "one.md")} no longer exists, and no commit holds what was recorded\n`,
    });
    fs.writeFileSync(file, "plan three\n");
    const changed = await cli(p.dir, ["deliverables", "1", "--show", "plan"]);
    assert.equal(changed.code, 1);
    assert.equal(
      changed.err,
      `nexus transit deliverables: card 1's plan v2 was overwritten: ${file} now holds other content (sha256 ${sha("plan three\n").slice(0, 12)}, recorded ${sha("plan two\n").slice(0, 12)}), and no commit holds what was recorded\n`,
    );
  } finally {
    await p.board.close();
  }
});

/** `nexus transit <argv>` with stdout a stream whose `isTTY` is `tty`, collecting its bytes. */
async function rawCli(cwd: string, argv: string[], tty: boolean): Promise<{ code: number; out: Buffer; err: string }> {
  const stdout = new PassThrough() as PassThrough & { isTTY?: boolean };
  if (tty) stdout.isTTY = true;
  const stderr = new PassThrough();
  const chunks: Buffer[] = [];
  let err = "";
  stdout.on("data", (c: Buffer) => chunks.push(c));
  stderr.on("data", (c) => (err += c));
  const code = await runTransitCli(argv, {
    cwd,
    stdout,
    stderr,
    interactive: false,
    confirm: async () => assert.fail("confirm was called"),
    interventions: NO_EFFECTS,
  });
  return { code, out: Buffer.concat(chunks), err };
}

test("S11: --show prints the exact bytes to a pipe, and each line through cleanText on a terminal", async () => {
  const p = await showProject();
  try {
    const body = "\x1b[31mred\x1b[0m\tx\n";
    fs.mkdirSync(p.ws, { recursive: true });
    fs.writeFileSync(path.join(p.ws, "colour.md"), body);
    const { cardId } = p.card;
    await attach(p.board, cardId, "Work", {
      name: "colour",
      kind: "doc",
      uri: "colour.md",
      content: { ...NONE, sha256: sha(body), size: Buffer.byteLength(body), commitNote: "no commit: the workspace keeps no history" },
    });
    const piped = await rawCli(p.dir, ["deliverables", "1", "--show", "doc"], false);
    assert.equal(piped.code, 0, piped.err);
    assert.ok(piped.out.equals(Buffer.from(body)), JSON.stringify(piped.out.toString()));
    const tty = await rawCli(p.dir, ["deliverables", "1", "--show", "doc"], true);
    assert.equal(tty.code, 0, tty.err);
    assert.equal(tty.out.toString(), "red x\n");
    assert.equal(tty.err, piped.err);
  } finally {
    await p.board.close();
  }
});

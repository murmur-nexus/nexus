// A script stage attaches documents by writing `<kind> <uri>` lines to the
// file named in $TRANSIT_DELIVERABLES: checked after an exit 0, all or nothing,
// and its post_conditions read what this run attached. Real /bin/sh.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { openBoard } from "../src/transit/board/index.js";
import {
  createTickEngine,
  deliverableName,
  formatEntry,
  judgeScript,
  parseScriptDeliverables,
  readScriptDeliverables,
  SCRIPT_DELIVERABLES_MAX_BYTES,
  SCRIPT_DELIVERABLES_VAR,
  scriptEnv,
  type ScriptDeliverablesCheck,
  type TickEntry,
  type TickReport,
} from "../src/transit/run/index.js";
import { fakeLauncher } from "./support/fakeLauncher.js";
import { cli } from "./support/intervene.js";
import { NO_REPORT_STORE, PASSING_PREFLIGHT } from "./support/reportStore.js";
import { dmn, loadTestPreset, makeRunProject, seedCards, type RunProjectSpec, type StageSpec } from "./support/transitRun.js";

async function setup(stages: StageSpec[], extra: Partial<RunProjectSpec> = {}) {
  const project = makeRunProject({ stages, ...extra });
  const board = await openBoard({ projectDir: project.dir });
  const preset = await loadTestPreset(project.presetFile);
  const engine = () =>
    createTickEngine({
      board,
      preset,
      projectDir: project.dir,
      launcher: fakeLauncher(),
      reports: NO_REPORT_STORE,
      daemonId: dmn(1),
      preflight: PASSING_PREFLIGHT,
    });
  return { project, board, preset, engine };
}

function all<K extends TickEntry["kind"]>(report: TickReport, kind: K): Extract<TickEntry, { kind: K }>[] {
  return report.entries.filter((e) => e.kind === kind) as Extract<TickEntry, { kind: K }>[];
}

function only<K extends TickEntry["kind"]>(report: TickReport, kind: K): Extract<TickEntry, { kind: K }> {
  const found = all(report, kind);
  assert.equal(found.length, 1, `${kind} in ${JSON.stringify(report.entries)}`);
  return found[0];
}

/** Build (a script producing `artifact`) then Ship, a manual stage. */
function buildShip(apply: string, opts: { requires?: boolean; produces?: string[]; postConditions?: Record<string, unknown>[] } = {}): StageSpec[] {
  return [
    {
      name: "Build",
      script: { apply },
      produces: opts.produces ?? ["artifact"],
      ...(opts.postConditions === undefined ? {} : { postConditions: opts.postConditions }),
    },
    { name: "Ship", roster: null, advanceOn: "manual", ...(opts.requires === false ? {} : { requires: ["artifact"] }) },
  ];
}

async function lastReport(board: Awaited<ReturnType<typeof setup>>["board"], cardId: string) {
  const reports = await board.listReports(cardId);
  return reports.at(-1)!;
}

async function eventPayload(board: Awaited<ReturnType<typeof setup>>["board"], cardId: string, kind: string): Promise<Record<string, unknown>> {
  const events = await board.listEvents({ cardId });
  const found = events.filter((e) => e.kind === kind).at(-1);
  assert.ok(found, `${kind} in ${events.map((e) => e.kind).join(" ")}`);
  return found.payload as Record<string, unknown>;
}

test("S1: a script attaches the deliverable it names, a later stage requires it, and deliverables lists it", async () => {
  const s = await setup(buildShip('mkdir -p out && echo hi > out/a.md && echo "artifact out/a.md" >> "$TRANSIT_DELIVERABLES"'), {
    deliverableKinds: ["artifact"],
  });
  try {
    const [card] = await seedCards(s.board, [{ title: "Attach one", stage: "Build" }]);
    const engine = await s.engine();
    const dispatched = only(await engine.tick(), "dispatched");
    const ws = dispatched.workspace!;
    const drained = await engine.drain();
    assert.equal(only(drained, "advanced").to, "Ship");
    assert.equal((await s.board.getCard(card.cardId)).stage, "Ship");

    const report = await lastReport(s.board, card.cardId);
    const deliverables = await s.board.listDeliverables(card.cardId);
    assert.deepEqual(
      deliverables.map((d) => ({ kind: d.kind, uri: d.uri, name: d.name, producedBy: d.producedBy, reportId: d.reportId })),
      [{ kind: "artifact", uri: "out/a.md", name: "a.md", producedBy: "Build", reportId: report.reportId }],
    );
    assert.equal((await eventPayload(s.board, card.cardId, "card-reported")).deliverables, 1);
    const file = dispatched.output!.replace(/\.log$/, ".deliverables");
    assert.deepEqual((report.extra as Record<string, unknown>).deliverables, { file, attached: 1, problems: [] });
    // The row keeps what the script attached; a script sends no notes.
    assert.deepEqual((report.extra as Record<string, unknown>).attached, [{ name: "a.md", kind: "artifact", uri: "out/a.md" }]);
    assert.deepEqual((report.extra as Record<string, unknown>).notes, []);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.dirname(file)).mode & 0o777, 0o700);

    const listed = await cli(s.project.dir, ["deliverables", "1"]);
    assert.equal(listed.code, 0, listed.err);
    assert.ok(listed.out.includes(`  artifact v1  a.md  out/a.md → ${ws}/out/a.md\n`), listed.out);
  } finally {
    await s.board.close();
  }
});

test("S2: a line whose kind the stage does not produce, or the preset does not declare, refuses the whole file", async () => {
  const s = await setup(buildShip('echo "artifact out/a.md" >> "$TRANSIT_DELIVERABLES"; echo "synthesis out/s.md" >> "$TRANSIT_DELIVERABLES"'), {
    deliverableKinds: ["artifact", "synthesis"],
  });
  const u = await setup(buildShip('echo "report x.md" >> "$TRANSIT_DELIVERABLES"'), { deliverableKinds: ["artifact"] });
  try {
    const [card] = await seedCards(s.board, [{ title: "Wrong kind", stage: "Build" }]);
    const engine = await s.engine();
    const output = only(await engine.tick(), "dispatched").output!;
    const drained = await engine.drain();
    const after = await s.board.getCard(card.cardId);
    assert.deepEqual([after.stage, after.status], ["Build", "stalled"]);
    assert.deepEqual(await s.board.listDeliverables(card.cardId), []);
    assert.equal(
      only(drained, "stalled").reason,
      `the apply script of "Build" exited 0, but its deliverables did not check: line 2 "synthesis out/s.md": stage "Build" does not list kind "synthesis" in produces; its output is in ${output}`,
    );
    const ended = only(drained, "ended");
    assert.deepEqual(ended.verdict, { outcome: "failed", source: "script", guarded: false, deliverablesRefused: true });
    assert.ok(formatEntry(ended).endsWith("script; exit code decides (deliverables refused)"), formatEntry(ended));
    const extra = (await lastReport(s.board, card.cardId)).extra as Record<string, unknown>;
    assert.deepEqual(extra.deliverables, {
      file: output.replace(/\.log$/, ".deliverables"),
      attached: 0,
      problems: ['line 2 "synthesis out/s.md": stage "Build" does not list kind "synthesis" in produces'],
    });
    assert.equal((await eventPayload(s.board, card.cardId, "card-reported")).deliverables, 0);

    const [other] = await seedCards(u.board, [{ title: "Undeclared kind", stage: "Build" }]);
    const second = await u.engine();
    only(await second.tick(), "dispatched");
    const reason = only(await second.drain(), "stalled").reason;
    assert.ok(reason.includes(`line 1 "report x.md": kind "report" is not one of the preset's deliverable_kinds`), reason);
    assert.deepEqual(await u.board.listDeliverables(other.cardId), []);
  } finally {
    await s.board.close();
    await u.board.close();
  }
});

test("S3: a script that writes nothing, or removes the file, advances as before with no deliverable", async () => {
  const s = await setup(buildShip("true", { requires: false }), { deliverableKinds: ["artifact"] });
  const r = await setup(buildShip('rm -f "$TRANSIT_DELIVERABLES"', { requires: false }), { deliverableKinds: ["artifact"] });
  try {
    for (const p of [s, r]) {
      const [card] = await seedCards(p.board, [{ title: "Nothing", stage: "Build" }]);
      const engine = await p.engine();
      const output = only(await engine.tick(), "dispatched").output!;
      const drained = await engine.drain();
      assert.equal(only(drained, "advanced").to, "Ship");
      assert.equal(only(drained, "ended").summary, `the apply script of "Build" exited 0; its output is in ${output}`);
      assert.deepEqual(only(drained, "ended").verdict, { outcome: "success", source: "script", guarded: false });
      assert.deepEqual(await p.board.listDeliverables(card.cardId), []);
      assert.equal((await eventPayload(p.board, card.cardId, "card-reported")).deliverables, 0);
    }
  } finally {
    await s.board.close();
    await r.board.close();
  }
});

const CHECK: ScriptDeliverablesCheck = { kinds: ["artifact", "synthesis", "doc"], produces: ["artifact", "doc"], stage: "Build", workspace: "/ws/1" };

test("S4: parseScriptDeliverables accepts and refuses line by line, all or nothing", () => {
  // Accepted: blank lines, CRLF, a URL, inner spaces, a repeat kept once, a relative path with a harmless `..`.
  assert.deepEqual(
    parseScriptDeliverables(
      "\n  \nartifact out/a.md\r\n\tdoc   https://example.test/reports/r1/  \nartifact out/my file.md\nartifact out/a.md\nartifact out/../b.md\n",
      CHECK,
    ),
    {
      ok: true,
      deliverables: [
        { name: "a.md", kind: "artifact", uri: "out/a.md" },
        { name: "r1", kind: "doc", uri: "https://example.test/reports/r1/" },
        { name: "my file.md", kind: "artifact", uri: "out/my file.md" },
        { name: "b.md", kind: "artifact", uri: "out/../b.md" },
      ],
    },
  );
  assert.deepEqual(parseScriptDeliverables("", CHECK), { ok: true, deliverables: [] });
  // A URL is accepted even when the stage runs without a workspace.
  assert.deepEqual(parseScriptDeliverables("doc https://example.test", { ...CHECK, workspace: null }), {
    ok: true,
    deliverables: [{ name: "example.test", kind: "doc", uri: "https://example.test" }],
  });

  const refused = (line: string, check: ScriptDeliverablesCheck = CHECK) => parseScriptDeliverables(`doc https://example.test/ok\n${line}\n`, check);
  const cases: [string, string, ScriptDeliverablesCheck?][] = [
    ["artifact", `line 2 "artifact": expected "<kind> <uri>"`],
    ["   artifact   ", `line 2 "artifact": expected "<kind> <uri>"`],
    ["report x.md", `line 2 "report x.md": kind "report" is not one of the preset's deliverable_kinds`],
    ["synthesis s.md", `line 2 "synthesis s.md": stage "Build" does not list kind "synthesis" in produces`],
    ["artifact /etc/passwd", `line 2 "artifact /etc/passwd": uri "/etc/passwd" is not a URL or a path relative to the workspace`],
    ["artifact file:///ws/1/a.md", `line 2 "artifact file:///ws/1/a.md": uri "file:///ws/1/a.md" is not a URL or a path relative to the workspace`],
    ["artifact ../a.md", `line 2 "artifact ../a.md": uri "../a.md" leaves the workspace`],
    ["artifact out/../../a.md", `line 2 "artifact out/../../a.md": uri "out/../../a.md" leaves the workspace`],
    ["artifact ..", `line 2 "artifact ..": uri ".." leaves the workspace`],
    ["artifact a.md", `line 2 "artifact a.md": uri "a.md" is relative and stage "Build" runs without a workspace`, { ...CHECK, workspace: null }],
    ["artifact a\x1b[31m.md", `line 2 "artifact a.md": the line holds a control character`],
    ["artifact a\rb.md", `line 2 "artifact ab.md": the line holds a control character`],
    ["artifact a\x7f.md", `line 2 "artifact a.md": the line holds a control character`],
    ["artifact a\u0085.md", `line 2 "artifact a.md": the line holds a control character`],
  ];
  for (const [line, problem, check] of cases) assert.deepEqual(refused(line, check), { ok: false, problems: [problem] }, line);
  // A tab is whitespace, not a control character.
  assert.equal(parseScriptDeliverables("artifact\tout/t.md", CHECK).ok, true);

  // Every bad line is reported, numbered counting blank lines; a long line is cut at 200 characters.
  const long = `artifact /${"x".repeat(300)}`;
  const many = parseScriptDeliverables(`report a\n\nartifact /b\n${long}\n`, CHECK);
  assert.equal(many.ok, false);
  if (!many.ok) {
    assert.equal(many.problems.length, 3);
    assert.match(many.problems[0], /^line 1 "report a"/);
    assert.match(many.problems[1], /^line 3 "artifact \/b"/);
    assert.ok(many.problems[2].startsWith(`line 4 "${long.slice(0, 199)}…": uri`), many.problems[2]);
  }

  // A file over the limit is refused whole.
  assert.deepEqual(parseScriptDeliverables(`artifact ${"a".repeat(SCRIPT_DELIVERABLES_MAX_BYTES)}`, CHECK), {
    ok: false,
    problems: [`the deliverables file is larger than 65536 bytes`],
  });

  // More than five problems: the summary names five, then counts the rest.
  const seven = parseScriptDeliverables(Array.from({ length: 7 }, (_, i) => `report r${i}`).join("\n"), CHECK);
  assert.equal(seven.ok, false);
  const end = { exitCode: 0, signal: null, firstError: null, stoppedByTransit: null, endedAt: 0 };
  const verdict = judgeScript({ scriptId: "scr_1_x", stage: "Build", end, deadlineSecs: 60, outputFile: "/o.log", deliverableProblems: seven.ok ? [] : seven.problems });
  assert.equal(verdict.outcome, "failed");
  assert.match(verdict.summary, /^the apply script of "Build" exited 0, but its deliverables did not check: line 1 "report r0": .*line 5 "report r4": [^;]*; and 2 more; its output is in \/o\.log$/);
  assert.ok(!verdict.summary.includes("r5"));
  // A failed end is unchanged by deliverable problems.
  assert.match(judgeScript({ scriptId: "s", stage: "Build", end: { ...end, exitCode: 3 }, deadlineSecs: 60, outputFile: "/o.log", deliverableProblems: ["x"] }).summary, /failed \(exit 3\)/);
});

test("S4: deliverableName and readScriptDeliverables", async () => {
  const names: [string, string][] = [
    ["out/a.md", "a.md"],
    ["a.md", "a.md"],
    ["out/dir/", "dir"],
    ["https://example.test/a/b.pdf?x=1", "b.pdf"],
    ["https://example.test/a/b/", "b"],
    ["https://example.test", "example.test"],
    ["https://example.test/", "example.test"],
    ["mailto:someone@example.test", "someone@example.test"],
    ["urn:isbn:0451450523", "isbn:0451450523"],
    ["http://[bad", "http://[bad"],
  ];
  for (const [uri, name] of names) assert.equal(deliverableName(uri), name, uri);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-deliverables-"));
  assert.deepEqual(await readScriptDeliverables(path.join(dir, "missing"), CHECK), { ok: true, deliverables: [] });
  assert.deepEqual(await readScriptDeliverables(dir, CHECK), { ok: false, problems: [`${dir} is not a regular file`] });
  const big = path.join(dir, "big");
  fs.writeFileSync(big, "x".repeat(SCRIPT_DELIVERABLES_MAX_BYTES + 1));
  assert.deepEqual(await readScriptDeliverables(big, CHECK), { ok: false, problems: ["the deliverables file is larger than 65536 bytes"] });
  const link = path.join(dir, "link");
  fs.symlinkSync(big, link);
  assert.deepEqual(await readScriptDeliverables(link, CHECK), { ok: false, problems: [`${link} is not a regular file`] });
  const good = path.join(dir, "good");
  fs.writeFileSync(good, "artifact out/a.md\n");
  assert.deepEqual(await readScriptDeliverables(good, CHECK), { ok: true, deliverables: [{ name: "a.md", kind: "artifact", uri: "out/a.md" }] });
});

test("S5: a script that names a deliverable and then fails attaches nothing, and its deliverables file is not read", async () => {
  const s = await setup(buildShip('mkdir -p out && echo hi > out/a.md && echo "artifact out/a.md" >> "$TRANSIT_DELIVERABLES"; exit 3'), {
    deliverableKinds: ["artifact"],
  });
  try {
    const [card] = await seedCards(s.board, [{ title: "Fails", stage: "Build" }]);
    const engine = await s.engine();
    const output = only(await engine.tick(), "dispatched").output!;
    const drained = await engine.drain();
    assert.equal(only(drained, "stalled").reason, `the apply script of "Build" failed (exit 3); its output is in ${output}`);
    assert.equal((await s.board.getCard(card.cardId)).status, "stalled");
    assert.deepEqual(await s.board.listDeliverables(card.cardId), []);
    assert.equal(((await lastReport(s.board, card.cardId)).extra as Record<string, unknown>).deliverables, null);
  } finally {
    await s.board.close();
  }
});

test("S6: a script stage's post_conditions check the deliverables this run attached", async () => {
  const guard = [{ deliverable_kind: "artifact", non_empty: true }];
  const empty = await setup(buildShip('mkdir -p out && : > out/a.md && echo "artifact out/a.md" >> "$TRANSIT_DELIVERABLES"', { postConditions: guard }), {
    deliverableKinds: ["artifact"],
  });
  const earlier = await setup(buildShip("mkdir -p out && echo hi > out/a.md", { postConditions: guard }), { deliverableKinds: ["artifact"] });
  const full = await setup(buildShip('mkdir -p out && echo hi > out/a.md && echo "artifact out/a.md" >> "$TRANSIT_DELIVERABLES"', { postConditions: guard }), {
    deliverableKinds: ["artifact"],
  });
  try {
    // 1. An attached empty file: the post-condition fails, and the deliverable stays attached.
    const [one] = await seedCards(empty.board, [{ title: "Empty", stage: "Build" }]);
    let engine = await empty.engine();
    const dispatched = only(await engine.tick(), "dispatched");
    let drained = await engine.drain();
    assert.equal(
      only(drained, "stalled").reason,
      `post_conditions failed: deliverable "a.md" (artifact): ${dispatched.workspace}/out/a.md is empty. The run reported: the apply script of "Build" exited 0; its output is in ${dispatched.output}`,
    );
    assert.deepEqual(only(drained, "ended").verdict, { outcome: "failed", source: "script", guarded: true });
    assert.deepEqual((await empty.board.listDeliverables(one.cardId)).map((d) => [d.kind, d.uri]), [["artifact", "out/a.md"]]);

    // 2. Nothing attached, while the card already holds an earlier Build artifact.
    const [two] = await seedCards(earlier.board, [{ title: "Earlier", stage: "Build" }]);
    await earlier.board.write((tx) => {
      const report = tx.recordReport({ cardId: two.cardId, stage: "Build", sessionId: "ses_old", outcome: "success" });
      tx.addDeliverable({ cardId: two.cardId, name: "old.md", kind: "artifact", uri: "https://example.test/old.md", producedBy: "Build", reportId: report.reportId });
    });
    engine = await earlier.engine();
    only(await engine.tick(), "dispatched");
    drained = await engine.drain();
    assert.ok(only(drained, "stalled").reason.startsWith(`post_conditions failed: no deliverable of kind "artifact" was attached. `), only(drained, "stalled").reason);

    // 3. A non-empty file: it advances.
    await seedCards(full.board, [{ title: "Full", stage: "Build" }]);
    engine = await full.engine();
    only(await engine.tick(), "dispatched");
    drained = await engine.drain();
    assert.deepEqual(only(drained, "ended").verdict, { outcome: "success", source: "script", guarded: false });
    assert.equal(only(drained, "advanced").to, "Ship");
  } finally {
    await empty.board.close();
    await earlier.board.close();
    await full.board.close();
  }
});

test("S10: scriptEnv sets TRANSIT_DELIVERABLES last, or removes it", () => {
  const card = { cardId: "crd_1", number: 7, title: "Ship it", stage: "Publish", epic: null };
  const fields = [{ name: SCRIPT_DELIVERABLES_VAR, type: "text" as const, value: "/from/a/field" }];
  const base = { HOME: "/home/x", TRANSIT_DELIVERABLES: "/from/the/driver" };
  assert.equal(SCRIPT_DELIVERABLES_VAR, "TRANSIT_DELIVERABLES");
  assert.equal(scriptEnv(card, fields, "/ws/1", base, "/run/file.deliverables").TRANSIT_DELIVERABLES, "/run/file.deliverables");
  assert.equal("TRANSIT_DELIVERABLES" in scriptEnv(card, fields, "/ws/1", base), false);
  assert.equal("TRANSIT_DELIVERABLES" in scriptEnv(card, [], null, base, null), false);
  assert.equal(base.TRANSIT_DELIVERABLES, "/from/the/driver", "base is not changed");
});

test("S10: the apply script sees its run's deliverables file, the one script-started names", async () => {
  const s = await setup(buildShip('echo "$TRANSIT_DELIVERABLES" > seen.txt', { requires: false }), { deliverableKinds: ["artifact"] });
  try {
    const [card] = await seedCards(s.board, [{ title: "Env", stage: "Build" }]);
    await s.board.write((tx) => tx.setField(card.cardId, { name: "TRANSIT_DELIVERABLES", type: "text", value: "/from/a/field" }));
    const engine = await s.engine();
    const dispatched = only(await engine.tick(), "dispatched");
    await engine.drain();
    const started = await eventPayload(s.board, card.cardId, "script-started");
    assert.equal(typeof started.deliverables, "string");
    assert.equal(started.deliverables, dispatched.output!.replace(/\.log$/, ".deliverables"));
    assert.equal(fs.readFileSync(path.join(dispatched.workspace!, "seen.txt"), "utf8"), `${started.deliverables}\n`);
  } finally {
    await s.board.close();
  }
});

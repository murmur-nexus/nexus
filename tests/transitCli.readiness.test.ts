// Readiness through `nexus transit tick|why|log`, against the stub mur, as host-a: a
// refused capsule holds only its own stage's cards, why names it from the board record,
// and the board log says when a verdict changed on which host. A mur that cannot run
// capsule stages at all still refuses the start.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";

import { openBoard } from "../src/transit/board/index.js";
import { runTransitCli } from "../src/transit/cli.js";
import type { TransitCliIo } from "../src/transit/command.js";
import { READY, REFUSED_MISSING_ARTIFACT } from "./fixtures/murDoctorJson.js";
import { DOCUMENTED_COMMANDS, installMurStub, type InstalledMurStub } from "./support/murStub.js";
import { buildReviewProject, HOST, makeReadinessProject, type ReadinessProject } from "./support/readiness.js";
import { seedCards } from "./support/transitRun.js";

let stub: InstalledMurStub | null = null;
test.afterEach(() => {
  stub?.restore();
  stub = null;
});

async function nexus(args: string[], extra: Partial<TransitCliIo> = {}): Promise<{ code: number; out: string; err: string }> {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let out = "";
  let err = "";
  stdout.on("data", (c) => (out += c));
  stderr.on("data", (c) => (err += c));
  const code = await runTransitCli(args, { cwd: os.tmpdir(), stdout, stderr, interactive: false, hostName: HOST, host: null, cgroups: null, ...extra });
  return { code, out, err };
}

/** S1's project: Build and Review on their own murmur.yaml folders, a card at each, Review refused by the stub. */
async function s1(): Promise<ReadinessProject> {
  const p = buildReviewProject();
  const board = await openBoard({ projectDir: p.dir });
  await seedCards(board, [
    { title: "Build card", stage: "Build" },
    { title: "Review card", stage: "Review" },
  ]);
  await board.close();
  stub = installMurStub();
  stub.setDoctor(p.folders.build, { exit: 0, stdout: READY });
  stub.setDoctor(p.folders.review, { exit: 1, stdout: REFUSED_MISSING_ARTIFACT });
  return p;
}

const UNREADY_LINE = `unready    card 2  Review  manifest review/murmur.yaml is refused on ${HOST}: E-RUN-008 murmur/tool-git@0.3.0 — missing`;

test("S1: a preset with one ready and one refused stage claims only the ready stage's cards", async () => {
  const p = await s1();
  const run = await nexus(["tick", "--project", p.dir]);
  assert.equal(run.code, 0, run.err);
  assert.ok(run.out.split("\n").includes(UNREADY_LINE), run.out);
  assert.ok(run.out.includes(`unready    Review  manifest review/murmur.yaml is refused on ${HOST}: E-RUN-008 murmur/tool-git@0.3.0 — missing\n`), run.out);
  assert.ok(run.err.includes("Review  refused  manifest review/murmur.yaml\n    error E-RUN-008  murmur/tool-git@0.3.0 — missing\n      Fix: mur install murmur/tool-git@0.3.0\n"), run.err);
  assert.match(run.out, /dispatched card 1 {2}Build /);

  const runs = stub!.runCalls();
  assert.equal(runs.length, 1, "only the Build card was launched");
  assert.ok(runs[0].some((a) => a.includes(path.join("build", "murmur.yaml"))), runs[0].join(" "));
  const doctors = stub!.doctorRuns();
  assert.deepEqual(doctors.map((d) => d.cwd).sort(), [p.folders.build, p.folders.review].sort());
  assert.ok(doctors.every((d) => d.args.includes("--json")));

  const board = await openBoard({ projectDir: p.dir });
  try {
    const review = await board.findCard({ number: 2 });
    assert.equal(review!.status, "idle");
    assert.equal(review!.stage, "Review");
    assert.deepEqual(await board.listReports(review!.cardId), []);
    assert.ok(!(await board.liveLeases()).some((l) => l.cardId === review!.cardId));
  } finally {
    await board.close();
  }
});

test("S2: why on a held card names the capsule and the first error, from the board, running no mur", async () => {
  const p = await s1();
  assert.equal((await nexus(["tick", "--project", p.dir])).code, 0);
  const callsBefore = stub!.calls().length;

  const text = await nexus(["why", "2", "--project", p.dir]);
  assert.equal(text.code, 0, text.err);
  const lines = text.out.split("\n");
  assert.equal(lines[0], "card 2  Review  idle  Review card");
  assert.match(lines[1], new RegExp(`^held at Review: manifest review/murmur\\.yaml is refused on ${HOST} \\(checked \\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d UTC\\)$`));
  assert.equal(lines[2], "    E-RUN-008: murmur/tool-git@0.3.0 — missing");
  assert.equal(lines[3], "    Fix: mur install murmur/tool-git@0.3.0");
  assert.equal(lines.length, 5);

  const json = await nexus(["why", "2", "--project", p.dir, "--json"]);
  assert.equal(json.code, 0, json.err);
  assert.equal(json.out.trimEnd().split("\n").length, 1, "one document");
  const doc = JSON.parse(json.out) as { card: { number: number }; reason: { kind: string; holds: { address: string; host: string; verdict: string; errors: { code: string }[] }[] } };
  assert.equal(doc.card.number, 2);
  assert.equal(doc.reason.kind, "unready");
  assert.equal(doc.reason.holds[0].address, "Review");
  assert.equal(doc.reason.holds[0].host, HOST);
  assert.equal(doc.reason.holds[0].verdict, "refused");
  assert.equal(doc.reason.holds[0].errors[0].code, "E-RUN-008");

  // The Build card ran, ended and moved on to Review, where it is held too.
  const moved = await nexus(["why", "1", "--project", p.dir]);
  assert.equal(moved.code, 0, moved.err);
  assert.match(moved.out, /^card 1 {2}Review {2}idle {2}Build card\nheld at Review: /);

  const unknown = await nexus(["why", "99", "--project", p.dir, "--json"]);
  assert.equal(unknown.code, 1);
  assert.deepEqual(JSON.parse(unknown.out), { error: { code: "no-card", message: "nexus transit why: no card 99 on the board" } });

  assert.equal(stub!.calls().length, callsBefore, "why ran no mur");
});

test("S5: a verdict change goes to the board log once, with the host name", async () => {
  const p = await s1();
  assert.equal((await nexus(["tick", "--project", p.dir])).code, 0);

  const log = await nexus(["log", "--project", p.dir]);
  assert.equal(log.code, 0, log.err);
  const lines = log.out.trimEnd().split("\n");
  const build = lines.findIndex((l) => / {2}board {2}stage-readiness {2}Build · ready on host-a · capsule manifest build\/murmur\.yaml {2}by dmn_/.test(l));
  const review = lines.findIndex((l) =>
    / {2}board {2}stage-readiness {2}Review · refused on host-a · capsule manifest review\/murmur\.yaml · E-RUN-008 murmur\/tool-git@0\.3\.0 — missing {2}by dmn_/.test(l),
  );
  const content = lines.findIndex((l) => / {2}board {2}preset-content-recorded {2}preset content [0-9a-f]{12} · on host-a · 4 files {2}by dmn_/.test(l));
  const claimed = lines.findIndex((l) => l.includes("card-claimed"));
  assert.ok(build >= 0 && review >= 0 && content >= 0, log.out);
  assert.ok(claimed > Math.max(build, review), "the verdicts come before the tick's dispatch events");

  const count = async () => {
    const board = await openBoard({ projectDir: p.dir });
    try {
      return {
        readiness: (await board.listEvents({ kinds: ["stage-readiness"] })).length,
        content: (await board.listEvents({ kinds: ["preset-content-recorded"] })).length,
      };
    } finally {
      await board.close();
    }
  };
  assert.deepEqual(await count(), { readiness: 2, content: 1 });

  assert.equal((await nexus(["tick", "--project", p.dir])).code, 0);
  assert.deepEqual(await count(), { readiness: 2, content: 1 }, "nothing changed, nothing written");

  stub!.restore();
  stub = installMurStub();
  assert.equal((await nexus(["tick", "--project", p.dir])).code, 0);
  assert.deepEqual(await count(), { readiness: 3, content: 1 });
  const after = await nexus(["log", "--project", p.dir, "--json"]);
  const entries = after.out
    .trimEnd()
    .split("\n")
    .map((l) => JSON.parse(l) as { kind: string; payload: Record<string, unknown> });
  const readiness = entries.filter((e) => e.kind === "stage-readiness");
  assert.equal(readiness.length, 3);
  const last = readiness[2].payload;
  assert.equal(last.address, "Review");
  assert.equal(last.verdict, "ready");
  assert.equal(last.host, HOST);
  assert.equal(last.capsule, "manifest review/murmur.yaml");
  assert.deepEqual(last.errors, []);
  assert.deepEqual((readiness[1].payload.errors as { code: string }[]).map((e) => e.code), ["E-RUN-008"]);
});

async function commitCount(dir: string): Promise<number> {
  const board = await openBoard({ projectDir: dir });
  try {
    return (await board.history()).commits.length;
  } finally {
    await board.close();
  }
}

async function seededBuildReview(): Promise<ReadinessProject> {
  const p = buildReviewProject();
  const board = await openBoard({ projectDir: p.dir });
  await seedCards(board, [{ title: "Build card", stage: "Build" }]);
  await board.close();
  return p;
}

test("S6: no mur refuses the start, nothing dispatched and no commit; a script-only preset starts with no mur", async (t) => {
  const saved = process.env.PATH ?? "";
  process.env.PATH = saved
    .split(path.delimiter)
    .filter((dir) => !fs.existsSync(path.join(dir, "mur")))
    .join(path.delimiter);
  t.after(() => {
    process.env.PATH = saved;
  });
  const p = await seededBuildReview();
  const before = await commitCount(p.dir);
  const run = await nexus(["tick", "--project", p.dir]);
  assert.equal(run.code, 1, run.out + run.err);
  assert.equal(run.out, "");
  const lines = run.err.split("\n");
  assert.equal(lines[0], "nexus transit tick: the mur it would run cannot run this preset's capsule stages; nothing was dispatched");
  assert.equal(lines[1], "There is no mur on $PATH.");
  assert.equal(await commitCount(p.dir), before);

  const scripts = makeReadinessProject([], [
    { name: "Build", executor: { type: "script", apply: "true", reverse: "true" }, advance_on: "executor_success" },
    { name: "Done", executor: null, advance_on: "manual" },
  ]);
  const board = await openBoard({ projectDir: scripts.dir });
  await seedCards(board, [{ title: "Script card", stage: "Build" }]);
  await board.close();
  const started = await nexus(["tick", "--project", scripts.dir]);
  assert.equal(started.code, 0, started.err);
  assert.match(started.out, /advanced +card 1 {2}Build {2}to Done/);
});

test("S6: a mur that does not serve doctor --json refuses the start, naming it, the mur and the schema", async () => {
  const served: Record<string, number> = { ...DOCUMENTED_COMMANDS };
  delete served["doctor --json"];
  stub = installMurStub({ servedCommands: served });
  const p = await seededBuildReview();
  const before = await commitCount(p.dir);
  const run = await nexus(["tick", "--project", p.dir]);
  assert.equal(run.code, 1, run.out + run.err);
  assert.equal(run.out, "");
  assert.deepEqual(run.err.split("\n"), [
    "nexus transit tick: the mur it would run cannot run this preset's capsule stages; nothing was dispatched",
    `${stub.bin} (mur_version "nexus-stub") does not serve \`mur doctor --json\`: the \`commands\` map of its \`mur version --json\` has no "doctor --json". ` +
      "Nexus reads `mur doctor --json` at schema 1 to check each capsule this preset binds.",
    "Install a mur that serves it from https://github.com/murmur-nexus/murmur/releases and put it first on $PATH.",
    "",
  ]);
  assert.deepEqual(stub.runCalls(), []);
  assert.deepEqual(stub.doctorRuns(), []);
  assert.equal(await commitCount(p.dir), before);
});

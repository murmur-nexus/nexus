// A roster stage with a workspace (b0563b32), through the SDK and the stub mur: its lead is
// launched with `mur run --roster --workdir <card workspace> --context <card conversation>`,
// whether the roster has one `source:` member or a lead and an installed peer on a git-clone
// board; and a mur whose `mur run --roster` takes no --workdir stalls the card naming the
// release that has it.
import { test, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { openBoard } from "../src/transit/board/index.js";
import { createTickEngine, sdkRunLauncher, transitContextId } from "../src/transit/run/index.js";
import { MUR_RELEASES, ROSTER_LEAD_FOLDER_MUR } from "../src/transit/run/murCheck.js";
import { makeRepo } from "./support/gitRepo.js";
import { installMurStub, type InstalledMurStub } from "./support/murStub.js";
import { NO_REPORT_STORE, PASSING_PREFLIGHT, reportFile } from "./support/reportStore.js";
import { flagValue, nexus, project, reportStoreDir } from "./support/stubMurRun.js";
import { dmn, loadTestPreset, type RunProjectSpec } from "./support/transitRun.js";

// Every git in this process, the provider's and the test's, runs without the user's own config.
const GIT_HOME = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-roster-workspace-git-")));
fs.writeFileSync(path.join(GIT_HOME, "gitconfig"), "");
Object.assign(process.env, {
  GIT_CONFIG_GLOBAL: path.join(GIT_HOME, "gitconfig"),
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@t",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@t",
});
after(() => fs.rmSync(GIT_HOME, { recursive: true, force: true }));

let stub: InstalledMurStub | null = null;
afterEach(() => {
  stub?.restore();
  stub = null;
});

const PEER = "local/demo-reviewer";

/** A Build stage bound to `rosters/build`, whose lead is `source: ../../capsule` (the project's manifest), then Done. */
async function buildProject(spec: Partial<RunProjectSpec>, peer: boolean) {
  const p = await project(
    { stages: [{ name: "Build", roster: { path: "../../rosters/build" } }, { name: "Done", roster: null }], ...spec },
    [{ title: "Build it as a team", stage: "Build" }],
  );
  const rosterDir = path.join(p.dir, "rosters", "build");
  fs.mkdirSync(rosterDir, { recursive: true });
  fs.writeFileSync(
    path.join(rosterDir, "roster.yaml"),
    "roster_version: 1\nmembers:\n  - name: lead\n    source: ../../capsule\n    entry: true\n    effort: high\n" +
      (peer ? `  - name: reviewer\n    capsule: ${PEER}\n    version: "0.1.0"\n` : ""),
  );
  return { ...p, rosterDir };
}

/** The stub files the lead's `success` under the store mur names for the lead's manifest. */
function leadReports(s: InstalledMurStub, manifest: string, rosterDir: string, peers: { name: string }[] = []): void {
  const hostPath = reportStoreDir();
  s.setExplainScope(manifest, { stateStores: [{ artifact: "local/tool-report", store: "stub-agent", host_path: hostPath }] });
  s.setRun(rosterDir, { reportScope: manifest, report: reportFile(null, { outcome: "success", summary: "Built." }), peers });
}

const lead = { name: "lead", entry: true, model: "stub", modelFrom: "manifest", effort: "high", effortFrom: "roster", thinking: null, thinkingFrom: null };

test("S1: a one-member source: roster with a workspace launches its lead there under the card's conversation, and its success advances the card", async () => {
  stub = installMurStub();
  const p = await buildProject({}, false);
  leadReports(stub, p.manifest, p.rosterDir);
  const tick = await nexus(["tick", "--project", p.dir], p.dir);
  assert.equal(tick.code, 0, tick.out + tick.err);

  const card = p.cards[0];
  const workspace = path.join(p.workspaceRoot, card.cardId);
  const contextId = transitContextId(p.boardId, card.cardId, "Build");
  const [argv, ...more] = stub.runCalls();
  assert.equal(more.length, 0);
  assert.equal(flagValue(argv, "--roster"), p.rosterDir);
  assert.equal(flagValue(argv, "--workdir"), workspace);
  assert.equal(flagValue(argv, "--context"), contextId);

  const board = await openBoard({ projectDir: p.dir });
  try {
    const now = await board.getCard(card.cardId);
    assert.deepEqual([now.stage, now.status], ["Done", "idle"]);
    const events = await board.listEvents({ cardId: card.cardId });
    const start = events.find((e) => e.kind === "formation-start")!.payload as Record<string, unknown>;
    assert.equal(start.workspace, workspace);
    assert.equal(start.contextId, contextId);
    assert.deepEqual(start.memberSettings, [lead]);
    assert.equal((start.sessions as { workdirRoot: string }[])[0].workdirRoot, workspace);
    const claimed = events.find((e) => e.kind === "card-claimed")!.payload as Record<string, unknown>;
    assert.equal(claimed.contextId, contextId);
    assert.equal(claimed.workspace, workspace);
    const [report] = await board.listReports(card.cardId);
    assert.equal(report.outcome, "success");
  } finally {
    await board.close();
  }
});

test("S3: a two-member roster on a git-clone board runs once with the card's clone as its lead's workdir, and the lead's report decides", async () => {
  stub = installMurStub();
  const repo = makeRepo("roster-clone");
  const base = path.join(repo.parent, "clones");
  try {
    const p = await buildProject({ gitClone: { repo: repo.dir, base, config: { start_point: "main" } } }, true);
    leadReports(stub, p.manifest, p.rosterDir, [{ name: "reviewer" }]);
    const tick = await nexus(["tick", "--project", p.dir], p.dir);
    assert.equal(tick.code, 0, tick.out + tick.err);

    const card = p.cards[0];
    const clone = path.join(base, card.cardId);
    assert.ok(fs.existsSync(path.join(clone, ".git")), "the card's clone was made");
    const calls = stub.runCalls();
    assert.equal(calls.length, 1);
    assert.equal(flagValue(calls[0], "--workdir"), clone);
    assert.equal(flagValue(calls[0], "--context"), transitContextId(p.boardId, card.cardId, "Build"));

    const board = await openBoard({ projectDir: p.dir });
    try {
      const events = await board.listEvents({ cardId: card.cardId });
      const start = events.find((e) => e.kind === "formation-start")!.payload as Record<string, unknown>;
      assert.equal(start.members, 2);
      assert.deepEqual(start.memberSettings, [
        lead,
        { name: "reviewer", entry: false, model: null, modelFrom: null, effort: null, effortFrom: null, thinking: null, thinkingFrom: null },
      ]);
      const sessions = start.sessions as { member: string; entry: boolean; workdirRoot: string }[];
      assert.deepEqual(
        sessions.map((s) => [s.member, s.entry]),
        [
          ["lead", true],
          ["reviewer", false],
        ],
      );
      assert.equal(sessions[0].workdirRoot, clone);
      assert.equal(sessions[1].workdirRoot, `/nowhere/formations/${start.formationId as string}/reviewer`);
      assert.equal(start.workspace, clone);
      const now = await board.getCard(card.cardId);
      assert.deepEqual([now.stage, now.status], ["Done", "idle"]);
      const [report] = await board.listReports(card.cardId);
      assert.equal(report.outcome, "success");
    } finally {
      await board.close();
    }
  } finally {
    fs.rmSync(repo.parent, { recursive: true, force: true });
  }
});

test("S12: a mur whose mur run --roster takes no --workdir stalls the card naming the release that has it", async () => {
  // Its own stub, at its own path: the SDK reads `mur run --help` once per binary.
  stub = installMurStub({ rosterFlags: false });
  const p = await buildProject({}, false);
  const board = await openBoard({ projectDir: p.dir });
  try {
    const preset = await loadTestPreset(p.presetFile);
    // In process, past the mur check a CLI command makes, so only the launch's own refusal decides.
    const engine = await createTickEngine({
      board,
      preset,
      projectDir: p.dir,
      launcher: sdkRunLauncher({ murBinary: stub.bin }),
      reports: NO_REPORT_STORE,
      daemonId: dmn(1),
      preflight: PASSING_PREFLIGHT,
    });
    const t = await engine.tick();
    await engine.drain();
    const stalled = t.entries.find((e) => e.kind === "stalled");
    assert.ok(stalled !== undefined && stalled.kind === "stalled", JSON.stringify(t.entries));
    assert.equal(
      stalled.reason,
      `the run did not start: this mur's \`mur run --roster\` takes no --workdir; a roster stage needs mur ${ROSTER_LEAD_FOLDER_MUR} or later (${MUR_RELEASES})`,
    );
    assert.deepEqual(stub.runCalls(), [], "nothing was launched");
    assert.equal((await board.getCard(p.cards[0].cardId)).status, "stalled");
  } finally {
    await board.close();
  }
});

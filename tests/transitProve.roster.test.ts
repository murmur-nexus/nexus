// b0563b32: `nexus transit prove` on a stage bound by a mur roster in a git-clone workspace.
// The canary's steer there may `commit:` (a roster's lead now works in the card's clone); the
// stand-in launcher finds the canary by the launch's context id, writes the steer's files into
// the clone and commits them, and the run goes on as for a single capsule.
import { after, afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { openBoard, type BoardEvent } from "../src/transit/board/index.js";
import { makeProveFixture, prove, removeMade, restoreTmp, useEmptyTmp, type ProveFixtureSpec } from "./support/prove.js";
import { AGENT_MANIFEST } from "./support/transitRun.js";

after(removeMade);
afterEach(restoreTmp);

const TOP = {
  workspace_provider: { type: "git-clone", config: { repo: ".", start_point: "main" } },
  commit_identity: { author: "Card Owner <owner@example.invalid>" },
};

/** Judge: a one member roster whose lead is a `source:` capsule. */
const JUDGE = {
  name: "Judge",
  executor: { type: "roster", roster: { path: "proving/fixtures/team" }, template: "templates/brief.md", stage_intent: "Judge it." },
  advance_on: "executor_success",
};
const CHECK = { name: "Check", executor: { type: "script", apply: 'test "$(git show HEAD:src/value.txt)" = clean', reverse: "true" }, advance_on: "executor_success" };
const DONE = { name: "Done", executor: null, advance_on: "manual" };

const TEAM = {
  "team/roster.yaml": "roster_version: 1\nmembers:\n  - name: lead\n    source: ../lead\n    entry: true\n",
  "lead/murmur.yaml": AGENT_MANIFEST,
};

function canary(steer: string, expect: [string, string]): string {
  return `title = "Value check"
stage = "Judge"

[canary]
kind = "steered"

[canary.expect]
stage = "${expect[0]}"
status = "${expect[1]}"

[[canary.steer]]
at = "Judge"
outcome = "success"
${steer}`;
}

function spec(cards: Record<string, string>): ProveFixtureSpec {
  return { top: TOP, stages: [JUDGE, CHECK, DONE], cards, project: { "src/value.txt": "clean\n" }, fixtures: TEAM };
}

function git(cwd: string, args: string[]): string {
  return spawnSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" } }).stdout;
}

async function run(s: ProveFixtureSpec): Promise<{ out: string; status: [string, string]; events: BoardEvent[]; clone: string; done: () => Promise<void> }> {
  useEmptyTmp();
  const fx = makeProveFixture(s);
  const r = await prove(fx.dir, [".", "--keep"]);
  assert.equal(r.code, 0, r.out + r.err);
  const root = /^kept (\S+)$/m.exec(r.out)![1];
  const board = await openBoard({ projectDir: path.join(root, "project"), mustExist: true });
  const [c] = await board.listCards({ includeArchived: true });
  const events = await board.listEvents({ cardId: c.cardId });
  return {
    out: r.out + r.err,
    status: [c.stage, c.status],
    events,
    clone: path.join(root, "clones", c.cardId),
    done: async () => {
      await board.close();
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

test("a steer commit at a roster stage on a git clone is committed in the lead's work folder, and Check reads it", async () => {
  const k = await run(spec({ planted: canary(`commit = "Change the value for {number}"\nfiles = { "src/value.txt" = "planted\\n" }\n`, ["Check", "stalled"]) }));
  try {
    assert.ok(!k.out.includes("runs a mur roster"), k.out);
    assert.deepEqual(k.status, ["Check", "stalled"], k.out);
    assert.match(k.out, /^ {2}met +planted +card 1 +ended Check stalled$/m);
    assert.equal(git(k.clone, ["show", "HEAD:src/value.txt"]), "planted\n");
    const start = k.events.find((e) => e.kind === "formation-start");
    assert.ok(start !== undefined, k.events.map((e) => e.kind).join(", "));
    const payload = start.payload as Record<string, unknown>;
    assert.equal(payload.workspace, k.clone);
    const claim = k.events.find((e) => e.kind === "card-claimed" && (e.payload as Record<string, unknown>).track === "Judge")!;
    assert.equal((claim.payload as Record<string, unknown>).contextId, payload.contextId);
    const committed = k.events.filter((e) => e.kind === "steer-committed");
    assert.equal(committed.length, 1);
    assert.equal((committed[0].payload as Record<string, unknown>).stage, "Judge");
  } finally {
    await k.done();
  }
});

test("a clean steer commit at the roster stage lets the card reach Done", async () => {
  const k = await run(spec({ clean: canary(`commit = "Add notes for {number}"\nfiles = { "notes/n.md" = "ok\\n" }\n`, ["Done", "idle"]) }));
  try {
    assert.deepEqual(k.status, ["Done", "idle"], k.out);
    assert.equal(git(k.clone, ["show", "HEAD:notes/n.md"]), "ok\n");
  } finally {
    await k.done();
  }
});


// `nexus transit prove` removes everything it created, whatever happens: at its
// deadline (a live judge stopped), on the importer's refusal, and on success; `--keep`
// leaves the temporary folder; and the preset's notify command never runs.
import { after, afterEach, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import type { RunLauncher } from "../src/transit/run/index.js";
import { fakeLauncher } from "./support/fakeLauncher.js";
import { holdTimeouts } from "./support/heldTimeout.js";
import { makeReportStore } from "./support/reportStore.js";
import { FOUR_STAGES, freshDir, listAll, makeProveFixture, prove, removeMade, restoreTmp, section, useEmptyTmp } from "./support/prove.js";

const store = makeReportStore();
after(() => {
  fs.rmSync(store.stateDir, { recursive: true, force: true });
  removeMade();
});
afterEach(restoreTmp);

const STEERED = `title = "Drafted and reviewed"
stage = "Draft"

[canary]
kind = "steered"

[canary.expect]
stage = "Done"
status = "idle"

[[canary.steer]]
at = "Draft"
outcome = "success"

[[canary.steer]]
at = "Review"
outcome = "success"
`;

test("--live --deadline 1 stops a judge that never ends: its canary is inconclusive with the deadline problem, exit 1, nothing left", async (t) => {
  const tmp = useEmptyTmp();
  const fake = fakeLauncher();
  const launcher: RunLauncher = { launchSingle: (req) => fake.launchSingle(req), launchFormation: (req) => fake.launchFormation(req) };
  const fx = makeProveFixture({
    stages: FOUR_STAGES,
    cards: {
      slow: `title = "The judge never answers"
stage = "Draft"

[canary]
kind = "planted"
judge = "Review"
defect = "a planted typo"

[[canary.steer]]
at = "Draft"
outcome = "success"
`,
    },
  });
  // Prove's 1 s deadline and its loop's 1 s pause are both held. The first pause after the
  // judge started means its pass is over, so the judge is in flight: only then does the
  // deadline, the first timeout of the two, pass.
  let judging!: () => void;
  const judgeInFlight = new Promise<void>((resolve) => (judging = resolve));
  const timeouts = holdTimeouts(t, 1000, () => {
    if (fake.launches.length > 0) judging();
  });
  const running = prove(fx.dir, [".", "--live", "--deadline", "1"], { proveLauncher: launcher, proveReports: store.reader });
  const early = await Promise.race([judgeInFlight, running]);
  assert.equal(early, undefined, early === undefined ? "" : early.out + early.err);
  assert.equal(fake.launches[0].stopped, false, "the judge runs until the deadline");
  timeouts.fire(0);
  assert.equal(fake.launches[0].stopped, true, "the first 1 s timeout prove asked for is its deadline");
  const run = await running;
  assert.equal(run.code, 1, run.out + run.err);
  assert.equal(fake.launches.length, 1);
  assert.equal(fake.launches[0].stopped, true, "the live run was stopped");
  const rows = section(run.out, "canaries");
  assert.match(rows[1], /^ {2}UNMET {4}slow {2}card 1 {2}ended Review stalled$/);
  assert.equal(rows[2], "           problem: the deadline (1s) passed while it was Review running");
  const judges = section(run.out, "judges");
  assert.equal(judges[1], "  Review: caught 0 of 0 planted defects (no rate); 1 inconclusive; controls: 0 cleared, 0 false alarms");
  assert.match(judges[2], /^ {4}inconclusive {2}slow {2}card 1 {2}failed {2}"/);
  assert.match(run.out.trimEnd().split("\n").at(-1)!, /^cleaned up /);
  assert.deepEqual(listAll(tmp), []);
});

test("a canary whose [fields] the preset refuses: the importer's refusal names the canary file, exit 1, nothing left", async () => {
  const tmp = useEmptyTmp();
  const fx = makeProveFixture({ stages: FOUR_STAGES, cards: { coloured: `title = "x"\n\n[fields]\ncolour = "red"\n\n[canary]\nkind = "steered"\n` } });
  const run = await prove(fx.dir, ["."]);
  assert.equal(run.code, 1, run.out + run.err);
  assert.equal(run.out, "");
  const lines = run.err.trimEnd().split("\n");
  assert.match(lines[0], new RegExp(`^${path.join("proving", "cards", "coloured.toml").replaceAll(".", "\\.")}: .*colour`));
  assert.equal(lines[1], "nexus transit prove: a canary card file was refused; nothing ran");
  assert.match(lines[2], /^cleaned up \S+nexus-prove-\S+$/);
  assert.deepEqual(listAll(tmp), []);
});

test("--keep leaves the temporary folder, its board inside, and says where", async () => {
  const tmp = useEmptyTmp();
  const fx = makeProveFixture({ stages: FOUR_STAGES, cards: { steered: STEERED } });
  const run = await prove(fx.dir, [".", "--keep"]);
  assert.equal(run.code, 0, run.out + run.err);
  const last = run.out.trimEnd().split("\n").at(-1)!;
  const match = /^kept (\S+)$/.exec(last);
  assert.ok(match, last);
  assert.ok(fs.existsSync(path.join(match[1], "project", ".nexus", "transit", "board")));
  assert.deepEqual(listAll(tmp).filter((p) => !p.includes(path.sep)), [path.basename(match[1])]);
  fs.rmSync(match[1], { recursive: true, force: true });
});

test("the preset's notify command never runs, though a canary stalls and another finishes", async () => {
  const tmp = useEmptyTmp();
  const marker = path.join(freshDir("nexus-prove-notify-"), "notified");
  const fx = makeProveFixture({
    top: { notify: { command: `touch '${marker}'`, on: ["needs_human", "waiting", "done"] } },
    stages: FOUR_STAGES,
    cards: { steered: STEERED, stalls: `title = "It fails"\nstage = "Draft"\n\n[canary]\nkind = "steered"\n\n[[canary.steer]]\nat = "Draft"\noutcome = "failed"\n` },
  });
  const run = await prove(fx.dir, ["."]);
  assert.equal(run.code, 0, run.out + run.err);
  assert.ok(run.out.includes("ended Draft stalled"), run.out);
  assert.equal(fs.existsSync(marker), false, "notify ran");
  assert.deepEqual(listAll(tmp), []);
});

test("a steered team stage runs no team, writes its files into the project, and its briefing file is removed", async () => {
  const tmp = useEmptyTmp();
  const fx = makeProveFixture({
    stages: [
      {
        name: "Panel",
        executor: { type: "roster", roster: { path: "rosters/panel" }, template: "templates/brief.md", stage_intent: "Judge it as a panel." },
        workspace_provider: { type: "none" },
        advance_on: "executor_success",
      },
      { name: "Done", executor: null, advance_on: "manual" },
    ],
    cards: {
      panel: `title = "A panel's verdict"
stage = "Panel"

[canary]
kind = "steered"

[canary.expect]
stage = "Done"
status = "idle"

[[canary.steer]]
at = "Panel"
outcome = "success"
write = { "panel/card-{number}.md" = "verdict.md" }
`,
    },
    fixtures: { "verdict.md": "# Verdict\n\nfine\n" },
  });
  fs.mkdirSync(path.join(fx.dir, "rosters", "panel"), { recursive: true });
  fs.writeFileSync(
    path.join(fx.dir, "rosters", "panel", "roster.yaml"),
    "roster_version: 1\nmembers:\n  - name: lead\n    capsule: local/demo-lead\n    version: 0.1.0\n    entry: true\n  - name: worker\n    capsule: local/demo-worker\n    version: 0.1.0\n",
  );
  const run = await prove(fx.dir, [".", "--keep"]);
  assert.equal(run.code, 0, run.out + run.err);
  assert.ok(run.out.includes("  exercised      Panel success  1  advance to Done\n"), run.out);
  const root = /^kept (\S+)$/m.exec(run.out)![1];
  assert.equal(fs.readFileSync(path.join(root, "project", "panel", "card-1.md"), "utf8"), "# Verdict\n\nfine\n");
  fs.rmSync(root, { recursive: true, force: true });
  assert.deepEqual(listAll(tmp), [], "no briefing file or folder is left");
});

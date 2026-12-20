// Runs that fail or are refused through the SDK and the stub mur: a run that exits 1, an
// installed capsule mur cannot find (E-RUN-008), and an effort word the driver does not take
// (E-RUN-070).
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

import { applyInferenceOverride, modelManifestPath } from "../src/manifestOverlay.js";
import { openBoard } from "../src/transit/board/index.js";
import { installMurStub, type InstalledMurStub } from "./support/murStub.js";
import { INSTALLED_KEY, cardEvents, flagValue, installedProject, nexus, project } from "./support/stubMurRun.js";
import { makeTracksProject, rosterExec, seedCards } from "./support/transitRun.js";

let stub: InstalledMurStub | null = null;
afterEach(() => {
  stub?.restore();
  stub = null;
});

test("tick: a run that exits 1 stalls its card with mur's first error line", async () => {
  stub = installMurStub();
  const p = await project({ stages: [{ name: "Build" }, { name: "Check" }] }, [{ title: "Fails", stage: "Build" }]);
  stub.setRun(p.manifest, { exit: 1, stderr: "[mur run] starting\nerror[E-RUN-040]: the task failed\nhint: read the trace" });
  const tick = await nexus(["tick", "--project", p.dir], p.dir);
  assert.equal(tick.code, 0, tick.out + tick.err);
  assert.match(tick.out, /^stalled +card 1 {2}Build {2}run ses_[0-9a-f]+ ended with exit code 1: error\[E-RUN-040\]: the task failed$/m);
  const board = await openBoard({ projectDir: p.dir });
  try {
    const [report] = await board.listReports(p.cards[0].cardId);
    assert.equal(report.outcome, "failed");
    assert.equal((report.extra as { source: string }).source, "exit-code");
    assert.equal((await board.getCard(p.cards[0].cardId)).status, "stalled");
  } finally {
    await board.close();
  }
});

test("tick: an installed capsule mur cannot find stalls with mur's E-RUN-008 line and is launched once", async () => {
  stub = installMurStub();
  const p = await installedProject(stub);
  stub.setRun(INSTALLED_KEY, { refuse: "error[E-RUN-008]: capsule 'local/stub-agent@0.1.0' is not installed: run mur install" });
  const tick = await nexus(["tick", "--project", p.dir], p.dir);
  assert.equal(tick.code, 0, tick.out + tick.err);
  assert.equal(stub.runCalls().length, 1);
  const stalled = (await cardEvents(p.dir, p.cards[0].cardId)).find((e) => e.kind === "card-stalled");
  const reason = (stalled?.payload as { reason: string }).reason;
  assert.ok(reason.startsWith("the run did not start:"), reason);
  assert.ok(reason.includes("error[E-RUN-008]"), reason);
});

test("tick: an effort word the driver does not take stalls with mur's E-RUN-070 line; the copy is what mur was given (6a489f68)", async () => {
  stub = installMurStub();
  const p = makeTracksProject({
    manifests: ["writer"],
    stages: [
      { name: "Check", executor: rosterExec("writer", { effort: "turbo" }), advance_on: "executor_success" },
      { name: "Done", executor: null, advance_on: "manual" },
    ],
  });
  const seededBoard = await openBoard({ projectDir: p.dir });
  const [card] = await seedCards(seededBoard, [{ title: "Think hard", stage: "Check" }]);
  await seededBoard.close();
  const original = p.manifests.writer;
  const text = fs.readFileSync(original, "utf8");
  const copy = modelManifestPath(original, applyInferenceOverride(text, { model: null, effort: "turbo", thinking: null }).text);
  // The shape of mur's own refusal (murmur's diagnostics reference, E-RUN-070); nexus passes it through unparsed.
  const line = "error[E-RUN-070]: inference.effort is 'turbo', which driver murmur/driver-stub@0.1.0 does not take for model 'stub'; it takes: low, high";
  stub.setRun(copy, { refuse: line });

  const tick = await nexus(["tick", "--project", p.dir], p.dir);
  assert.equal(tick.code, 0, tick.out + tick.err);
  const calls = stub.runCalls();
  assert.equal(calls.length, 1);
  assert.equal(flagValue(calls[0], "--manifest"), copy);
  assert.equal(fs.readFileSync(copy, "utf8").includes("effort: turbo"), true);
  assert.equal(fs.readFileSync(original, "utf8"), text, "the original is never written");

  const events = await cardEvents(p.dir, card.cardId);
  const stalled = events.find((e) => e.kind === "card-stalled");
  const reason = (stalled?.payload as { reason: string }).reason;
  assert.ok(reason.startsWith("the run did not start:"), reason);
  assert.ok(reason.includes("error[E-RUN-070]: inference.effort is 'turbo'"), reason);
  const starting = events.find((e) => e.kind === "capsule-starting");
  const payload = starting?.payload as Record<string, unknown>;
  assert.deepEqual(
    [payload.model, payload.modelFrom, payload.effort, payload.effortFrom, payload.thinking, payload.thinkingFrom, payload.modelManifest],
    ["stub", "manifest", "turbo", "preset", null, null, copy],
  );
  fs.rmSync(p.dir, { recursive: true, force: true });
  fs.rmSync(p.workspaceRoot, { recursive: true, force: true });
});

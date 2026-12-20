// A stage's deadline through the SDK and the stub mur: mur ends an agent capsule's run at
// --deadline, and transit sends SIGTERM to a run mur takes no deadline for.
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";

import { openBoard } from "../src/transit/board/index.js";
import { installMurStub, type InstalledMurStub } from "./support/murStub.js";
import { INSTALLED_KEY, cardEvents, flagValue, installedProject, nexus, nexusToDeadline, project } from "./support/stubMurRun.js";

let stub: InstalledMurStub | null = null;
afterEach(() => {
  stub?.restore();
  stub = null;
});

test("deadline: an agent capsule takes --deadline and mur ends it there", async () => {
  stub = installMurStub();
  const p = await project({ stages: [{ name: "Build", timeoutSecs: 1 }, { name: "Check" }] }, [{ title: "Slow", stage: "Build" }]);
  stub.setRun(p.manifest, { delayMs: 5000, deadlineFrom: "task" });
  const tick = await nexus(["tick", "--project", p.dir], p.dir);
  assert.equal(tick.code, 0, tick.out + tick.err);
  assert.equal(flagValue(stub.runCalls()[0], "--deadline"), "1");
  assert.match(tick.out, /^stalled .*exit code 1: error\[E-RUN-053\]/m);
  assert.deepEqual(stub.runSignals(), []);
});

test("deadline: a manifest with no inference: block gets no --deadline, and transit sends SIGTERM at it", async (t) => {
  stub = installMurStub();
  const p = await project({ stages: [{ name: "Build", roster: "plain-manifest", timeoutSecs: 1 }, { name: "Check" }] }, [
    { title: "Tool", stage: "Build" },
  ]);
  stub.setRun(p.plainManifest, { delayMs: 120_000 });
  const tick = await nexusToDeadline(t, stub, ["tick", "--project", p.dir], p.dir, 1);
  assert.equal(tick.code, 0, tick.out + tick.err);
  assert.equal(flagValue(stub.runCalls()[0], "--deadline"), undefined);
  const [signal] = stub.runSignals();
  assert.equal(signal.signal, "SIGTERM");
  assert.match(tick.out, /^dispatched .*deadline 1s \(transit\)/m);
  const board = await openBoard({ projectDir: p.dir });
  try {
    const stalled = (await board.listEvents({ cardId: p.cards[0].cardId })).find((e) => e.kind === "card-stalled");
    assert.match((stalled?.payload as { reason: string }).reason, /stopped by transit at its 1s deadline/);
  } finally {
    await board.close();
  }
});

test("deadline: an installed capsule mur refuses a deadline for is relaunched once without one, and transit sends SIGTERM at it", async (t) => {
  stub = installMurStub();
  const p = await installedProject(stub, { timeoutSecs: 1 });
  stub.setRun(INSTALLED_KEY, { noInference: true, delayMs: 120_000 });
  const tick = await nexusToDeadline(t, stub, ["tick", "--project", p.dir], p.dir, 1);
  assert.equal(tick.code, 0, tick.out + tick.err);
  const calls = stub.runCalls();
  assert.equal(calls.length, 2);
  assert.equal(flagValue(calls[0], "--deadline"), "1");
  assert.equal(flagValue(calls[1], "--deadline"), undefined);
  assert.equal(flagValue(calls[1], "--capsule"), "local/stub-agent");
  assert.match(tick.out, /^dispatched .*deadline 1s \(transit\)/m);
  const signals = stub.runSignals();
  assert.equal(signals.length, 1);
  assert.equal(signals[0].signal, "SIGTERM");
  const stalled = (await cardEvents(p.dir, p.cards[0].cardId)).find((e) => e.kind === "card-stalled");
  assert.match((stalled?.payload as { reason: string }).reason, /stopped by transit at its 1s deadline/);
});

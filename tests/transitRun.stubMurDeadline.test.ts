// A stage's deadline through the SDK and the stub mur: every model stage runs as a roster, and
// `mur run --roster` takes --deadline and ends the run there, whatever its members are.
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";

import { installMurStub, type InstalledMurStub } from "./support/murStub.js";
import { cardEvents, flagValue, installedProject, nexus, project } from "./support/stubMurRun.js";

let stub: InstalledMurStub | null = null;
afterEach(() => {
  stub?.restore();
  stub = null;
});

test("deadline: a roster takes --deadline and mur ends it there", async () => {
  stub = installMurStub();
  const p = await project({ stages: [{ name: "Build", timeoutSecs: 1 }, { name: "Check" }] }, [{ title: "Slow", stage: "Build" }]);
  stub.setRun(p.roster, { delayMs: 5000 });
  const tick = await nexus(["tick", "--project", p.dir], p.dir);
  assert.equal(tick.code, 0, tick.out + tick.err);
  assert.equal(flagValue(stub.runCalls()[0], "--deadline"), "1");
  assert.match(tick.out, /^dispatched .*deadline 1s \(mur\)/m);
  assert.match(tick.out, /^stalled .*exit code 1: error\[E-RUN-053\]/m);
  assert.deepEqual(stub.runSignals(), []);
});

test("deadline: a roster of a capsule with no inference: block, and one of an installed capsule, each launch once with --deadline", async () => {
  stub = installMurStub();
  const plain = await project({ stages: [{ name: "Build", roster: "plain-manifest", timeoutSecs: 1 }, { name: "Check" }] }, [{ title: "Tool", stage: "Build" }]);
  stub.setRun(path.join(plain.dir, "rosters", "plain"), { delayMs: 5000 });
  const installed = await installedProject(stub, { timeoutSecs: 1 });
  stub.setRun(path.join(installed.dir, "rosters", "installed-local-stub-agent-0-1-0"), { delayMs: 5000 });
  for (const p of [plain, installed]) {
    const from = stub.runCalls().length;
    const tick = await nexus(["tick", "--project", p.dir], p.dir);
    assert.equal(tick.code, 0, tick.out + tick.err);
    const calls = stub.runCalls().slice(from);
    assert.equal(calls.length, 1, "nexus does not launch again without a deadline");
    assert.equal(flagValue(calls[0], "--deadline"), "1");
    const stalled = (await cardEvents(p.dir, p.cards[0].cardId)).find((e) => e.kind === "card-stalled");
    assert.match((stalled?.payload as { reason: string }).reason, /exit code 1: error\[E-RUN-053\]/);
  }
  assert.deepEqual(stub.runSignals(), []);
});

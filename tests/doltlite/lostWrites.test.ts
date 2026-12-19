// Does @dolthub/doltlite 0.51.4 keep every acknowledged autocommit write while another connection on
// the same file runs dolt_add, dolt_commit or dolt_gc? The same harness runs first on 0.50.12, which
// lost writes in the 2026-09-24 spike and must lose here too, or the pinned result proves nothing.
// Run with `npm run test:doltlite`; results go to docs/transit/doltlite-contract.md.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { CONTROL, loadDoltlite, openChecked, PINNED } from "./doltlite.mjs";
import {
  contractSecs, FLOOR_GRACE_SECS, KILL_GRACE_SECS, runLostWriteScenario,
} from "./lostWrites.mjs";
import { formatResultLine, formatSummary, judgeLostWrite } from "./verdict.mjs";
import type { Judgement, LostWriteResult, Pattern, Shape } from "./verdict.mjs";

const SECS = contractSecs();
const SHAPES: Shape[] = ["threads", "procs"];
const PATTERNS: Pattern[] = ["content", "add", "commit", "gc"];
const BUILDS = [CONTROL, PINNED];
const SCENARIO_TIMEOUT_MS = (SECS + FLOOR_GRACE_SECS + KILL_GRACE_SECS + 60) * 1000;
const REPORT = process.env.DOLTLITE_CONTRACT_REPORT;

const entries: Array<{ result: LostWriteResult; judgement: Judgement }> = [];

test("guard: each build loads at its pinned version and opens a prolly database", () => {
  assert.throws(() => loadDoltlite(PINNED.moduleName, CONTROL.version), /doltlite build @dolthub\/doltlite is 0\.51\.4, expected 0\.50\.12/);
  assert.throws(() => loadDoltlite(CONTROL.moduleName, PINNED.version), /doltlite build doltlite-control is 0\.50\.12, expected 0\.51\.4/);

  const pinned = loadDoltlite("@dolthub/doltlite", "0.51.4");
  const control = loadDoltlite("doltlite-control", "0.50.12");
  assert.equal(pinned.version, "0.51.4");
  assert.equal(control.version, "0.50.12");
  assert.notEqual(pinned.resolvedPath, control.resolvedPath);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "doltlite-guard-"));
  try {
    for (const [name, binding] of [["pinned", pinned], ["control", control]] as const) {
      const db = openChecked(binding, path.join(dir, `${name}.db`), 1000);
      try {
        assert.equal(db.prepare("SELECT doltlite_engine() AS v").get().v, "prolly");
      } finally {
        db.close();
      }
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // The matrix below runs exactly these builds.
  assert.deepEqual(
    BUILDS.map((b) => [b.build, b.moduleName, b.version]),
    [["control", "doltlite-control", "0.50.12"], ["pinned", "@dolthub/doltlite", "0.51.4"]],
  );
});

for (const b of BUILDS) {
  for (const shape of SHAPES) {
    for (const pattern of PATTERNS) {
      test(`lostwrite ${b.build} ${b.version} ${shape} ${pattern}`, { timeout: SCENARIO_TIMEOUT_MS }, async (t) => {
        const result = await runLostWriteScenario({
          build: b.build as LostWriteResult["build"], moduleName: b.moduleName, version: b.version,
          shape, pattern, secs: SECS,
        });
        const judgement = judgeLostWrite(result, result.build);
        entries.push({ result, judgement });
        t.diagnostic(formatResultLine(result, judgement));
        if (REPORT) fs.appendFileSync(REPORT, `${JSON.stringify({ ...result, judgement })}\n`);
        assert.ok(judgement.ok, judgement.message);
      });
    }
  }
}

test("lostwrite summary", (t) => {
  t.diagnostic(formatSummary(entries, SECS));
});

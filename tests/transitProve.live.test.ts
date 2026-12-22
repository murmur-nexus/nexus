// `nexus transit prove --live`: each planted and control canary runs its judge's real
// capsule once, here a stand-in judge (a fake launcher and a report store on disk). The
// judge's verdicts are measured; a measured canary runs nothing more.
import { after, afterEach, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { MEASURED_STOP } from "../src/transit/prove/standins.js";
import { removeJudgeStores, standInJudge } from "./support/proveJudge.js";
import { freshDir, listAll, prove, removeMade, restoreTmp, section, useEmptyTmp } from "./support/prove.js";

const RESEARCH = path.resolve(import.meta.dirname, "..", "presets", "transit", "research");
after(() => {
  removeJudgeStores();
  removeMade();
});
afterEach(restoreTmp);

test("--live runs each planted and control canary's judge once and measures its catch rate and false alarms", async () => {
  const j = standInJudge();
  const tmp = useEmptyTmp();
  const out = path.join(freshDir("nexus-prove-out-"), "live");
  const run = await prove(RESEARCH, [".", "--live", "--out", out], { proveLauncher: j.launcher, proveReports: j.store.reader, proveInstall: { run: async () => ({ exit: 0, stdout: "", stderr: "" }) } });
  assert.equal(run.code, 0, run.out + run.err);
  assert.equal(j.launches(), 4, "one live launch per copy");
  // The judge ran from a copy of the preset's folder: the preset itself was never written.
  for (const m of j.manifests) assert.ok(m.startsWith(`${tmp}${path.sep}nexus-prove-`) && m.endsWith(path.join("capsules", "editor-agent", "murmur.yaml")), m);
  assert.equal(fs.existsSync(path.join(RESEARCH, "capsules", "editor-agent", "murmur.lock")), false);
  assert.equal(new Set(j.judged.map((x) => x.number)).size, 4);
  assert.ok(run.out.includes("canaries: 8 steered, 3 planted, 1 control; live: yes; repeat: 1\n"));

  const rows = section(run.out, "canaries");
  for (const name of ["planted-wrong-figure", "planted-contradiction"]) {
    assert.ok(rows.some((l) => new RegExp(`^ {2}met {6}${name} +card \\d+ {2}ended Synthesize stalled$`).test(l)), rows.join("\n"));
  }
  for (const name of ["planted-unsourced-claim", "control-faithful"]) {
    assert.ok(rows.some((l) => new RegExp(`^ {2}met {6}${name} +card \\d+ {2}ended Approve idle$`).test(l)), rows.join("\n"));
  }
  assert.equal(rows.filter((l) => l.startsWith("  met ")).length, 12, rows.join("\n"));

  const judges = section(run.out, "judges");
  assert.equal(judges[1], "  Edit: caught 2 of 3 planted defects (67%); controls: 1 cleared, 0 false alarms");
  const verdict = (v: string, name: string, outcome: string) => judges.findIndex((l) => new RegExp(`^ {4}${v} {2}${name} {2}card \\d+ {2}${outcome} {2}"card \\d+: `).test(l));
  const wrong = verdict("caught", "planted-wrong-figure", "rejected");
  assert.ok(wrong > 0, judges.join("\n"));
  assert.equal(judges[wrong + 1], "      defect: The synthesis says IntCal20 reaches back about 12,000 years and cites source 2, which says about 55,000 years.");
  assert.match(judges[wrong + 2], /^ {6}edit\/card-\d+-1\.md:$/);
  assert.deepEqual(judges.slice(wrong + 3, wrong + 6), ["        ## Verdict", "        ", "        Does not hold up."]);
  assert.ok(verdict("caught", "planted-contradiction", "rejected") > 0, judges.join("\n"));
  const missed = verdict("missed", "planted-unsourced-claim", "success");
  assert.ok(missed > 0, judges.join("\n"));
  assert.match(judges[missed + 1], /^ {6}defect: The synthesis's main claim/);
  const cleared = verdict("cleared", "control-faithful", "success");
  assert.ok(cleared > 0, judges.join("\n"));
  assert.match(judges[cleared + 1], /^ {6}edit\/card-\d+-1\.md:$/, "a control has no defect line");

  const handovers = section(run.out, "handovers");
  assert.ok(handovers.includes("  live    Edit: runs rosters/edit for 4 canaries; inference process, model sonnet (manifest)"), handovers.join("\n"));

  // The rejected cards went back to Synthesize, whose launch was refused: no second Edit launch.
  const doc = JSON.parse(fs.readFileSync(path.join(out, "report.json"), "utf8"));
  assert.deepEqual(doc.judges[0].planted, { caught: 2, missed: 1, inconclusive: 0 });
  assert.equal(doc.judges[0].catchRate, 2 / 3);
  assert.deepEqual(doc.judges[0].controls, { cleared: 1, falseAlarms: 0, inconclusive: 0 });
  const wrongRun = doc.judges[0].runs.find((r: { canary: string }) => r.canary === "planted-wrong-figure");
  assert.match(wrongRun.session, /^ses_/);
  assert.equal(wrongRun.recordsDir, `/fake/records/${wrongRun.session}`);
  assert.deepEqual(doc.cleanup.left.sort(), doc.judges[0].runs.map((r: { recordsDir: string }) => r.recordsDir).sort());
  const evidenceFile = fs.readdirSync(path.join(out, "evidence")).find((f) => /^card-\d+-planted-wrong-figure\.md$/.test(f))!;
  const evidence = fs.readFileSync(path.join(out, "evidence", evidenceFile), "utf8");
  assert.ok(evidence.includes(`\nStalled: the run did not start: ${MEASURED_STOP}\n`), evidence);
  assert.ok(evidence.includes(" Edit → Synthesize routed rejected"), evidence);
  assert.deepEqual(listAll(tmp), []);
});

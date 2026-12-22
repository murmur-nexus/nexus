// The research preset's proving report as JSON and files: `nexus transit prove --json --out`,
// with a recording mur and gh first on PATH and HOME and TMPDIR empty; a second run into the
// same --out is refused before anything is made.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { makeGhStub, type GhStub } from "./support/ghStub.js";
import { installMurStub, type InstalledMurStub } from "./support/murStub.js";
import { freshDir, listAll, prove, removeMade } from "./support/prove.js";

const RESEARCH = path.resolve(import.meta.dirname, "..", "presets", "transit", "research");
const SAVED = { ...process.env };

let mur: InstalledMurStub;
let gh: GhStub;
let home: string;
let tmp: string;

before(() => {
  mur = installMurStub();
  gh = makeGhStub();
  home = freshDir("nexus-prove-home-");
  tmp = freshDir("nexus-prove-tmp-");
  process.env.PATH = `${path.dirname(mur.bin)}:${gh.dir}:/usr/bin:/bin`;
  process.env.HOME = home;
  process.env.TMPDIR = tmp;
});

after(() => {
  for (const key of Object.keys(process.env)) if (!(key in SAVED)) delete process.env[key];
  Object.assign(process.env, SAVED);
  mur.restore();
  fs.rmSync(gh.dir, { recursive: true, force: true });
  removeMade();
});

test("--json --out writes report.md, report.json and evidence/, and a second run into the same --out is refused, making nothing", async () => {
  const out = path.join(freshDir("nexus-prove-out-"), "report");
  const run = await prove(RESEARCH, [".", "--json", "--out", out]);
  assert.equal(run.code, 0, run.err);
  const doc = JSON.parse(run.out);
  for (const key of ["preset", "proving", "live", "repeat", "handovers", "canaries", "coverage", "judges", "cleanup", "exitCode"]) assert.ok(key in doc, key);
  assert.deepEqual(doc.package, { name: "research", version: "0.1.0", dir: RESEARCH, parameters: [] }, "research is a package with no parameters");
  assert.equal(doc.exitCode, 0);
  assert.equal(doc.live, false);
  assert.deepEqual(doc.coverage.totals.stages, { exercised: 7, of: 7 });
  assert.equal(doc.preset.file, path.join(RESEARCH, "preset.yaml"));
  assert.match(doc.preset.digest, /\S/);
  assert.equal(doc.canaries.length, 12);
  assert.deepEqual(doc.cleanup.left, []);
  assert.equal(doc.cleanup.kept, null);

  assert.deepEqual(fs.readdirSync(out).sort(), ["evidence", "report.json", "report.md"]);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(out, "report.json"), "utf8")), doc);
  const text = fs.readFileSync(path.join(out, "report.md"), "utf8");
  assert.ok(text.startsWith("proving Research Pipeline  "), text);
  const evidence = fs.readdirSync(path.join(out, "evidence")).sort();
  assert.equal(evidence.length, 8, evidence.join(", "));
  const happy = evidence.find((f) => /^card-\d+-happy-path\.md$/.test(f));
  assert.ok(happy, evidence.join(", "));
  const body = fs.readFileSync(path.join(out, "evidence", happy), "utf8");
  assert.match(body, /^# Card \d+: Happy path: what limits radiocarbon dating\?\n/);
  for (const head of ["## Journey", "## Reports", "## Deliverables"]) assert.ok(body.includes(`\n${head}\n`), head);
  assert.ok(body.includes("IntCal20 reaches back about 55,000 years [2]"), "the synthesis is there in full");
  assert.deepEqual(listAll(tmp), []);

  const again = await prove(RESEARCH, [".", "--json", "--out", out]);
  assert.equal(again.code, 1);
  assert.match(JSON.parse(again.out).error.message, /--out .* exists and is not empty/);
  assert.deepEqual(listAll(tmp), [], "nothing was created");
  assert.deepEqual(mur.calls(), []);
  assert.deepEqual(listAll(home), []);
});

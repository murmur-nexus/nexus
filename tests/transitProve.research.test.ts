// The research preset proves itself: `nexus transit prove presets/transit/research`
// in-process, with a recording mur and gh first on PATH, and HOME and TMPDIR empty. The
// steered run calls neither, exercises what its canaries promise, and leaves nothing.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { makeGhStub, type GhStub } from "./support/ghStub.js";
import { installMurStub, type InstalledMurStub } from "./support/murStub.js";
import { freshDir, listAll, prove, removeMade, section } from "./support/prove.js";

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

const EXERCISED = [
  "Gather success",
  "Gather failed",
  "Edit rejected",
  "Edit blocked",
  "Publish success",
  "Publish failed",
  "Edit rejected → Synthesize (return_to, back)",
  "Synthesize max_visits 3",
  "Edit requires synthesis",
  "Gather post_conditions",
  "Requests manual",
];
const NOT_EXERCISED = ["Gather rejected", "Synthesize blocked", "Synthesize failed", "Approve requires assessment", "Synthesize post_conditions"];

test("the steered research run meets every canary, exercises what they promise, calls no mur or gh, and leaves nothing", async () => {
  const run = await prove(path.dirname(RESEARCH), [RESEARCH]);
  assert.equal(run.code, 0, run.out + run.err);
  assert.equal(run.err, "");
  const lines = run.out.split("\n");
  assert.equal(lines[0], `proving Research Pipeline  ${path.join(RESEARCH, "preset.yaml")}`);
  assert.equal(lines[1], "canaries: 8 steered, 3 planted, 1 control; live: no; repeat: 1");
  for (const head of ["handovers", "canaries", "stages: ", "outcomes: ", "loops: ", "forward exits: ", "caps: ", "gates: ", "judges"]) {
    assert.ok(run.out.includes(`\n\n${head}`), `no ${head} section`);
  }
  assert.ok(lines.includes("stages: 7 of 7 exercised"), run.out);

  const canaries = section(run.out, "canaries").slice(1);
  const met = canaries.filter((l) => l.startsWith("  met      "));
  assert.equal(met.length, 8, run.out);
  assert.deepEqual(
    canaries.filter((l) => l.startsWith("  not run  ")).map((l) => l.trim()),
    ["control-faithful", "planted-contradiction", "planted-unsourced-claim", "planted-wrong-figure"].map((n) => `not run  ${n}  needs --live`),
  );
  assert.ok(!run.out.includes("UNMET"), run.out);
  assert.ok(met.some((l) => /^ {2}met {6}synthesis-loop-capped +card \d+ {2}ended Edit stalled$/.test(l)), met.join("\n"));
  assert.ok(met.some((l) => /^ {2}met {6}happy-path +card \d+ {2}ended Done idle$/.test(l)), met.join("\n"));

  assert.deepEqual(section(run.out, "judges"), ["judges", "  Edit: not measured: needs --live (3 planted, 1 control)"]);
  for (const what of EXERCISED) assert.ok(lines.some((l) => l.startsWith(`  exercised      ${what}  `)), `${what} is not exercised:\n${run.out}`);
  for (const what of NOT_EXERCISED) assert.ok(lines.some((l) => l.startsWith(`  not exercised  ${what}  `)), `${what} is not listed not exercised:\n${run.out}`);
  assert.ok(lines.some((l) => /^ {2}not exercised {2}Approve requires assessment {2}held 0, passed \d+$/.test(l)), run.out);
  assert.ok(lines.includes("forward exits: none in this preset"));

  const handovers = section(run.out, "handovers");
  assert.ok(handovers.some((l) => /^ {2}person {2}Requests: moves cards [\d, ]+ to Gather$/.test(l)), handovers.join("\n"));
  assert.ok(handovers.includes("  script  Publish: runs its apply script on this host"), handovers.join("\n"));
  assert.ok(
    handovers.includes("  live    Edit: not run (pass --live to run) capsules/editor-agent/murmur.yaml for 4 canaries; inference process, model sonnet"),
    handovers.join("\n"),
  );
  assert.ok(handovers.includes("  never   notify, confirm_check, preflight probes, operators and subscribers do not run"));
  assert.ok(handovers.includes("  never   workspace budgets and this machine's capacity (--max-capsules, memory, CPU) hold no canary back"), handovers.join("\n"));
  assert.ok(!lines.some((l) => l.includes("workspace budget ")), "no workspace budget gate row");

  const last = lines.at(-2)!;
  assert.match(last, /^cleaned up (\S+)$/);
  assert.ok(last.slice("cleaned up ".length).startsWith(`${tmp}${path.sep}nexus-prove-`), last);
  assert.deepEqual(mur.calls(), [], "no mur was run");
  assert.deepEqual(gh.calls(), [], "no gh was run");
  assert.deepEqual(listAll(home), []);
  assert.deepEqual(listAll(tmp), []);
});

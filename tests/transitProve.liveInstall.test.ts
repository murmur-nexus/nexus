// `nexus transit prove --live` on a preset package, the refusals: an install that cannot
// run (mur fails, mur does not start, the manifest is not named murmur.yaml) or is
// interrupted stops the run before any canary, names every artifact the copy lacks with
// the `mur install -g` line for each, leaves the package unwritten and removes the
// temporary folder. The successful installs are in transitProve.liveInstall.run.test.ts,
// the runs that install nothing in transitProve.liveInstall.steered.test.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import type { PresetInstallRunResult } from "../src/transit/presetPackage/index.js";
import type { BoundCapsule } from "../src/transit/readiness/index.js";
import { manifestArtifactPins } from "../src/transit/preset/manifest.js";
import { installLiveArtifacts } from "../src/transit/prove/install.js";
import { FOUR_STAGES, freshDir, listAll, makeProvePackage, prove, snapshot } from "./support/prove.js";
import { EDITOR_MANIFEST, EDITOR_REFS, REG_006, escapeRegExp, judgeIo, liveInstallHooks, lockText, researchPackage } from "./support/proveLiveInstall.js";

const c = liveInstallHooks();

test("S3: a failed install refuses before any canary, naming each missing artifact and its mur install -g line", async () => {
  const pkg = researchPackage();
  const before = snapshot(pkg);
  c.stub.setProjectInstall({ exit: 1, stderr: `warming up\n${REG_006}\n` });
  const j = c.judgeThenTmp();
  const run = await prove(pkg, [".", "--live"], judgeIo(j));
  assert.equal(run.code, 1, run.out + run.err);
  assert.equal(run.out, "");
  assert.equal(j.launches(), 0);
  const lines = run.err.trimEnd().split("\n");
  const expected = [
    `nexus transit prove: mur install in the run's copy of capsules/editor-agent failed: ${REG_006}`,
    `nexus transit prove: capsules/editor-agent/murmur.yaml is missing ${EDITOR_REFS.join(", ")}`,
    "nexus transit prove: install them where every project finds them, then run this prove again:",
    ...EDITOR_REFS.map((r) => `  mur install -g ${r}`),
    `nexus transit prove: nothing ran; ${pkg} was not written`,
  ];
  assert.deepEqual(lines.slice(0, -1), expected);
  assert.match(lines.at(-1)!, new RegExp(`^cleaned up ${escapeRegExp(c.tmp)}/nexus-prove-[^/]+$`));
  assert.ok(!run.err.includes("E-RUN-008"), run.err);
  assert.deepEqual(snapshot(pkg), before);
  assert.deepEqual(listAll(c.tmp), []);

  // --json: one error document holding the same lines.
  const json = await prove(pkg, [".", "--live", "--json"], judgeIo(j));
  assert.equal(json.code, 1, json.out + json.err);
  const doc = JSON.parse(json.out) as { error: { code: string; message: string } };
  assert.equal(doc.error.code, "failed");
  const message = doc.error.message.split("\n");
  assert.deepEqual(message.slice(0, -1), expected);
  assert.match(message.at(-1)!, /^cleaned up /);
  assert.equal(j.launches(), 0);
  assert.deepEqual(listAll(c.tmp), []);
});

test("S3: a murmur.lock in the package pins the missing version", async () => {
  const pkg = researchPackage();
  fs.writeFileSync(path.join(pkg, "capsules", "editor-agent", "murmur.lock"), lockText({ "murmur/driver-claude-code": "0.12.0" }));
  c.stub.setProjectInstall({ exit: 1, stderr: `${REG_006}\n` });
  const j = c.judgeThenTmp();
  const run = await prove(pkg, [".", "--live"], judgeIo(j));
  assert.equal(run.code, 1, run.out + run.err);
  const lines = run.err.trimEnd().split("\n");
  assert.equal(lines[0], `nexus transit prove: mur install --frozen in the run's copy of capsules/editor-agent failed: ${REG_006}`);
  assert.ok(lines[1].includes(" is missing murmur/driver-claude-code@0.12.0, murmur/tool-report@0.9.0,"), lines[1]);
  assert.ok(lines.includes("  mur install -g murmur/driver-claude-code@0.12.0"), run.err);
  assert.ok(!lines.includes("  mur install -g murmur/driver-claude-code@0.11.0"), run.err);
  assert.equal(j.launches(), 0);
  assert.deepEqual(listAll(c.tmp), []);
});

test("S3: mur's own missing-artifacts list is the one named", async () => {
  const pkg = researchPackage();
  const said = "error[E-RUN-008]: missing artifacts: murmur/tool-read@0.5.0, murmur/tool-find@0.5.0";
  c.stub.setProjectInstall({ exit: 1, stderr: `${said}\n` });
  const j = c.judgeThenTmp();
  const run = await prove(pkg, [".", "--live"], judgeIo(j));
  assert.equal(run.code, 1, run.out + run.err);
  const lines = run.err.trimEnd().split("\n");
  assert.deepEqual(lines.slice(0, 6), [
    `nexus transit prove: mur install in the run's copy of capsules/editor-agent failed: ${said}`,
    "nexus transit prove: capsules/editor-agent/murmur.yaml is missing murmur/tool-read@0.5.0, murmur/tool-find@0.5.0",
    "nexus transit prove: install them where every project finds them, then run this prove again:",
    "  mur install -g murmur/tool-read@0.5.0",
    "  mur install -g murmur/tool-find@0.5.0",
    `nexus transit prove: nothing ran; ${pkg} was not written`,
  ]);
  assert.equal(j.launches(), 0);
  assert.deepEqual(listAll(c.tmp), []);
});

test("S4: a mur that does not start refuses the same way", async () => {
  const pkg = researchPackage();
  const empty = freshDir("nexus-prove-nopath-");
  const prevPath = process.env.PATH;
  process.env.PATH = `${empty}${path.delimiter}${path.dirname(process.execPath)}`;
  const j = c.judgeThenTmp();
  let run;
  try {
    run = await prove(pkg, [".", "--live"], judgeIo(j));
  } finally {
    process.env.PATH = prevPath;
  }
  assert.equal(run.code, 1, run.out + run.err);
  assert.equal(j.launches(), 0);
  const lines = run.err.trimEnd().split("\n");
  assert.match(lines[0], /^nexus transit prove: mur install in the run's copy of capsules\/editor-agent failed: \S.*$/);
  assert.equal(lines[1], `nexus transit prove: capsules/editor-agent/murmur.yaml is missing ${EDITOR_REFS.join(", ")}`);
  assert.equal(lines[2], "nexus transit prove: install them where every project finds them, then run this prove again:");
  assert.deepEqual(lines.slice(3, 9), EDITOR_REFS.map((r) => `  mur install -g ${r}`));
  assert.equal(lines[9], `nexus transit prove: nothing ran; ${pkg} was not written`);
  assert.equal(c.stub.installCalls().length, 0, "the stub was not on $PATH");
  assert.deepEqual(listAll(c.tmp), []);
});

const PLANTED_AT_REVIEW = `title = "A planted typo"
stage = "Draft"

[canary]
kind = "planted"
judge = "Review"
defect = "a planted typo"

[[canary.steer]]
at = "Draft"
outcome = "success"
`;

test("S5: a judge manifest not named murmur.yaml refuses with no mur call", async () => {
  const fx = makeProvePackage({ stages: FOUR_STAGES, cards: { planted: PLANTED_AT_REVIEW }, package: { name: "agent-pkg", parameters: [] } });
  const j = c.judgeThenTmp();
  const run = await prove(fx.dir, [".", "--live"], judgeIo(j));
  assert.equal(run.code, 1, run.out + run.err);
  assert.deepEqual(c.stub.installCalls(), []);
  const lines = run.err.trimEnd().split("\n");
  assert.equal(lines[0], "nexus transit prove: capsule/agent.yaml: mur install reads only a murmur.yaml, and this manifest has another name");
  assert.equal(lines[1], `nexus transit prove: nothing ran; ${fx.dir} was not written`);
  assert.match(lines[2], /^cleaned up /);
  assert.equal(j.launches(), 0);
  assert.deepEqual(listAll(c.tmp), []);
});

test("S5: the same with an artifacts list names each one and its mur install -g line", async () => {
  const fx = makeProvePackage({ stages: FOUR_STAGES, cards: { planted: PLANTED_AT_REVIEW }, package: { name: "agent-pkg", parameters: [] } });
  fs.appendFileSync(path.join(fx.dir, "capsule", "agent.yaml"), `artifacts:\n  - { name: murmur/tool-read, runtime: tool, version: "0.5.0" }\n`);
  const j = c.judgeThenTmp();
  const run = await prove(fx.dir, [".", "--live"], judgeIo(j));
  assert.equal(run.code, 1, run.out + run.err);
  assert.deepEqual(c.stub.installCalls(), []);
  const lines = run.err.trimEnd().split("\n");
  assert.deepEqual(lines.slice(0, 5), [
    "nexus transit prove: capsule/agent.yaml: mur install reads only a murmur.yaml, and this manifest has another name",
    "nexus transit prove: capsule/agent.yaml is missing murmur/tool-read@0.5.0",
    "nexus transit prove: install them where every project finds them, then run this prove again:",
    "  mur install -g murmur/tool-read@0.5.0",
    `nexus transit prove: nothing ran; ${fx.dir} was not written`,
  ]);
  assert.equal(j.launches(), 0);
  assert.deepEqual(listAll(c.tmp), []);
});

test("S7: two judge capsules are each installed in order; the refusal names only the one that failed", async () => {
  const brief = { template: "templates/brief.md" };
  const stages = [
    { name: "Inbox", executor: null, advance_on: "manual" },
    { name: "Draft", executor: { type: "roster", roster: { manifest: "capsules/a/murmur.yaml" }, ...brief, stage_intent: "Draft it." }, advance_on: "executor_success" },
    {
      name: "Review",
      executor: { type: "roster", roster: { manifest: "capsules/b/murmur.yaml" }, ...brief, stage_intent: "Review it." },
      advance_on: "executor_success",
      on_outcome: { rejected: { return_to: "Draft" } },
    },
    { name: "Done", executor: null, advance_on: "manual" },
  ];
  const plantedAtDraft = `title = "Judged at Draft"\nstage = "Draft"\n\n[canary]\nkind = "planted"\njudge = "Draft"\ndefect = "a planted typo"\n`;
  const fx = makeProvePackage({ stages, cards: { a: plantedAtDraft, b: PLANTED_AT_REVIEW }, package: { name: "two-pkg", parameters: [] } });
  for (const c of ["a", "b"]) {
    fs.mkdirSync(path.join(fx.dir, "capsules", c), { recursive: true });
    fs.writeFileSync(path.join(fx.dir, "capsules", c, "murmur.yaml"), EDITOR_MANIFEST);
  }
  c.stub.setProjectInstall({ exit: 1, stderr: "boom\n" }, "/capsules/b");
  const j = c.judgeThenTmp();
  const run = await prove(fx.dir, [".", "--live"], judgeIo(j));
  assert.equal(run.code, 1, run.out + run.err);
  const installs = c.stub.installCalls();
  assert.equal(installs.length, 2, JSON.stringify(installs));
  assert.match(installs[0].cwd, /\/preset\/capsules\/a$/);
  assert.match(installs[1].cwd, /\/preset\/capsules\/b$/);
  assert.ok(run.err.includes("prove: mur install in the run's copy of capsules/a: done\n"), run.err);
  const lines = run.err.trimEnd().split("\n");
  const failures = lines.filter((l) => l.includes(" failed: "));
  assert.deepEqual(failures, ["nexus transit prove: mur install in the run's copy of capsules/b failed: boom"]);
  assert.ok(lines.includes(`nexus transit prove: capsules/b/murmur.yaml is missing ${EDITOR_REFS.join(", ")}`), run.err);
  assert.ok(!run.err.includes("capsules/a/murmur.yaml is missing"), run.err);
  assert.equal(j.launches(), 0);
  assert.deepEqual(listAll(c.tmp), []);
});

test("S7: installLiveArtifacts tries every capsule after a failure and skips installed and roster judges", async () => {
  const copy = freshDir("nexus-prove-copy-");
  const source = freshDir("nexus-prove-source-");
  for (const c of ["a", "b"]) {
    fs.mkdirSync(path.join(copy, "capsules", c), { recursive: true });
    fs.writeFileSync(path.join(copy, "capsules", c, "murmur.yaml"), EDITOR_MANIFEST);
  }
  const manifest = (c: string): BoundCapsule => ({
    key: `manifest:${c}`,
    kind: "manifest",
    label: c,
    path: path.join(copy, "capsules", c, "murmur.yaml"),
    dir: path.join(copy, "capsules", c),
    addresses: [],
  });
  const installed: BoundCapsule = { key: "installed:x@1", kind: "installed", label: "x", path: null, dir: null, addresses: [], installed: { capsule: "x", version: "1" } };
  const ran: { argv: string[]; cwd?: string }[] = [];
  const notes: string[] = [];
  const before = [process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")];
  const result = await installLiveArtifacts({
    capsules: [manifest("a"), installed, manifest("b")],
    copyDir: copy,
    sourceDir: source,
    shown: (abs) => path.join(source, path.relative(copy, abs)),
    run: async (argv, cwd): Promise<PresetInstallRunResult> => {
      ran.push({ argv, cwd });
      return cwd!.endsWith("a") ? { exit: 2, stdout: "", stderr: "" } : { exit: 0, stdout: "", stderr: "" };
    },
    note: (l) => notes.push(l),
  });
  assert.deepEqual([process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")], before);
  assert.deepEqual(
    ran.map((r) => [r.argv, path.relative(copy, r.cwd!)]),
    [
      [["mur", "install"], path.join("capsules", "a")],
      [["mur", "install"], path.join("capsules", "b")],
    ],
  );
  assert.deepEqual(notes, ["prove: mur install in the run's copy of capsules/b: done"]);
  assert.equal(result.kind, "refused");
  assert.equal(result.kind === "refused" && result.lines[0], "nexus transit prove: mur install in the run's copy of capsules/a failed: exit 2");

  // A folder outside the copy is never installed in.
  const outside = await installLiveArtifacts({
    capsules: [{ ...manifest("a"), path: path.join(source, "x", "murmur.yaml"), dir: path.join(source, "x") }],
    copyDir: copy,
    sourceDir: source,
    shown: (abs) => abs,
    run: async () => assert.fail("no install outside the copy"),
    note: () => {},
  });
  assert.equal(outside.kind, "refused");
  assert.match(outside.kind === "refused" ? outside.lines[0] : "", /^nexus transit prove: x\/murmur\.yaml: its folder lies outside the run's copy/);
});

test("S8: an interrupt during an install stops the run before any canary, exit 130, nothing left", async () => {
  const pkg = researchPackage();
  const j = c.judgeThenTmp();
  const before = process.listenerCount("SIGINT");
  const run = await prove(pkg, [".", "--live"], {
    ...judgeIo(j),
    proveInstall: {
      run: async () => {
        process.emit("SIGINT");
        return { exit: 130, stdout: "", stderr: "" };
      },
    },
  });
  assert.equal(run.code, 130, run.out + run.err);
  assert.ok(run.err.includes("nexus transit prove: interrupted while installing artifacts; nothing ran\n"), run.err);
  assert.ok(run.err.includes("cleaned up "), run.err);
  assert.equal(j.launches(), 0);
  assert.equal(process.listenerCount("SIGINT"), before);
  assert.deepEqual(listAll(c.tmp), []);
});

test("--keep on a refused install keeps the temporary folder and says where", async () => {
  const pkg = researchPackage();
  c.stub.setProjectInstall({ exit: 1, stderr: `${REG_006}\n` });
  const j = c.judgeThenTmp();
  const run = await prove(pkg, [".", "--live", "--keep"], judgeIo(j));
  assert.equal(run.code, 1, run.out + run.err);
  const last = run.err.trimEnd().split("\n").at(-1)!;
  const kept = /^kept (\S+)$/.exec(last);
  assert.ok(kept !== null, last);
  assert.ok(fs.existsSync(path.join(kept[1], "preset", "capsules", "editor-agent", "murmur.yaml")));
  fs.rmSync(kept[1], { recursive: true, force: true });
  assert.deepEqual(listAll(c.tmp), []);
});

test("manifestArtifactPins: each named entry in order, a numeric version stringified, else null; empty when the text does not parse", () => {
  assert.deepEqual(manifestArtifactPins("artifacts:\n  - { name: a/x, version: \"0.5.0\" }\n  - { name: a/y, version: 1.5 }\n  - { name: a/z }\n  - { version: \"1\" }\n  - just-text\n"), [
    { name: "a/x", version: "0.5.0" },
    { name: "a/y", version: "1.5" },
    { name: "a/z", version: null },
  ]);
  assert.deepEqual(manifestArtifactPins("name: x\n"), []);
  assert.deepEqual(manifestArtifactPins("artifacts: [\n"), []);
});

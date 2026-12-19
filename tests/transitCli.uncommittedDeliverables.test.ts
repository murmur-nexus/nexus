// `uncommitted_deliverables` on every command path that prints preset warnings:
// each reads `LoadedPreset.warnings`, so the one filter in
// `deliverableTravelWarnings` reaches them all. One fixture project: git-clone,
// kinds spec and notes, spec marked, Build producing [spec, notes] and Draft
// [spec]. Each path warns about notes and never names spec. S6 pins the set of
// files outside src/transit/preset/ that load a preset, so a new load site is
// listed here before it ships. S7: `nexus transit doctor` lists the marks.
import { after, afterEach, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";

import { parse as parseYaml, stringify } from "yaml";

import { openBoard } from "../src/transit/board/index.js";
import { runTransitCli } from "../src/transit/cli.js";
import type { TransitCliIo } from "../src/transit/command.js";
import { prepareProveRun } from "../src/transit/prove/source.js";
import { loadPresetFile } from "../src/transit/run/presetReload.js";
import { buildInfo } from "../src/buildInfo.js";
import { READY } from "./fixtures/murDoctorJson.js";
import { makeRepo } from "./support/gitRepo.js";
import { cli } from "./support/intervene.js";
import { DOCUMENTED_COMMANDS, installMurStub, type InstalledMurStub } from "./support/murStub.js";
import { buildReviewProject, HOST, type ReadinessProject } from "./support/readiness.js";
import { makeRunProject, seedCards, type RunProject } from "./support/transitRun.js";

// Every git in this process, the provider's and the test's, runs without the user's own config.
const GIT_HOME = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-uncommitted-cli-git-")));
fs.writeFileSync(path.join(GIT_HOME, "gitconfig"), "");
const ORIGINAL_HOME = process.env.HOME;
Object.assign(process.env, { GIT_CONFIG_GLOBAL: path.join(GIT_HOME, "gitconfig"), GIT_CONFIG_NOSYSTEM: "1" });
const made: string[] = [GIT_HOME];
let stub: InstalledMurStub | null = null;
afterEach(() => {
  stub?.restore();
  stub = null;
});
after(() => {
  process.env.HOME = ORIGINAL_HOME;
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
});

const repo = makeRepo("uncommitted-cli");
made.push(repo.parent);

const MARKS = [{ kind: "spec", reason: "kept in .transit/ on purpose" }];
const NOTES_WARNING = /produces: nothing in the preset commits these deliverables \(notes\): /;
const NAMES_SPEC = /these deliverables \([^)]*\bspec\b/;

/** The output warns about notes, at stage Build, and no commit_deliverables warning names spec. */
function assertWarnsNotesOnly(text: string, label: string): void {
  assert.match(text, NOTES_WARNING, `${label}:\n${text}`);
  assert.match(text, /stage "Build", produces: nothing in the preset commits these deliverables \(notes\)/, label);
  for (const l of text.split("\n")) assert.doesNotMatch(l, NAMES_SPEC, `${label}: ${l}`);
}

function fixture(): RunProject {
  const p = makeRunProject({
    stages: [
      { name: "Build", script: true, produces: ["spec", "notes"] },
      { name: "Draft", script: true, produces: ["spec"] },
      { name: "Done", roster: null },
    ],
    deliverableKinds: ["spec", "notes"],
    uncommittedDeliverables: MARKS,
    gitClone: { repo: repo.dir, base: path.join(repo.parent, "clones") },
  });
  made.push(p.dir, p.workspaceRoot);
  return p;
}

/** The fixture with card 1 at Build. */
async function fixtureWithCard(): Promise<RunProject> {
  const p = fixture();
  const board = await openBoard({ projectDir: p.dir });
  try {
    await seedCards(board, [{ title: "first", stage: "Build" }]);
  } finally {
    await board.close();
  }
  return p;
}

async function run(cwd: string, argv: string[], io: Partial<TransitCliIo> = {}): Promise<{ code: number; out: string; err: string }> {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let out = "";
  let err = "";
  stdout.on("data", (c) => (out += c));
  stderr.on("data", (c) => (err += c));
  const code = await runTransitCli(argv, { cwd, stdout, stderr, interactive: false, hostName: HOST, ...io });
  return { code, out, err };
}

// ── Each command path ───────────────────────────────────────────────────────

test("tick (cli.ts loadCommandPreset) warns about notes only", async () => {
  const p = fixture();
  const r = await cli(p.dir, ["tick"]);
  assert.equal(r.code, 0, r.err);
  assertWarnsNotesOnly(r.err, "tick");
});

test("an intervene command that needs the preset (mv --yes) warns about notes only", async () => {
  const p = await fixtureWithCard();
  const r = await cli(p.dir, ["mv", "1", "Draft", "--yes"]);
  assert.equal(r.code, 0, r.err);
  assertWarnsNotesOnly(r.err, "mv");
});

test("capacity warns about notes only", async () => {
  const p = await fixtureWithCard();
  const r = await cli(p.dir, ["capacity"]);
  assert.equal(r.code, 0, r.err);
  assertWarnsNotesOnly(r.err, "capacity");
});

test("event on an existing card (loadProjectPreset) warns about notes only", async () => {
  const p = await fixtureWithCard();
  const r = await cli(p.dir, ["event", "ci-green", "--card", "1"]);
  assert.equal(r.code, 0, r.err);
  assertWarnsNotesOnly(r.err, "event");
});

test("doctor warns about notes only on stderr and lists the mark on stdout", async (t) => {
  // No stage runs a capsule, so doctor runs no mur.
  const saved = process.env.PATH ?? "";
  process.env.PATH = path.join(os.tmpdir(), "nexus-no-mur-here");
  t.after(() => {
    process.env.PATH = saved;
  });
  const p = fixture();
  const r = await run(p.dir, ["doctor", "--project", p.dir]);
  assert.equal(r.code, 0, r.err);
  assertWarnsNotesOnly(r.err, "doctor");
  assert.equal(
    r.out,
    "deliverable kinds left uncommitted on purpose:\n  spec  kept in .transit/ on purpose\nno stage or track runs a capsule; nothing to check\n",
  );
});

test("the daemon's preset reload (loadPresetFile) carries the notes warning only", async () => {
  const p = fixture();
  const loaded = await loadPresetFile(p.presetFile);
  assert.equal(loaded.check.kind, "reloaded");
  if (loaded.check.kind !== "reloaded") return;
  const text = loaded.check.warnings.map((w) => `warning: ${w.file}: stage "${w.stage}", ${w.field}: ${w.message}`).join("\n");
  assert.equal(loaded.check.warnings.filter((w) => w.field === "produces").length, 1);
  assertWarnsNotesOnly(text, "reload");
});

/** A plain preset folder (no board) with the fixture's preset, for prove and install. */
function presetFolder(extra: Record<string, string> = {}): string {
  const p = fixture();
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-uncommitted-src-")));
  made.push(dir);
  const doc = parseYaml(fs.readFileSync(p.presetFile, "utf8")) as Record<string, unknown>;
  fs.writeFileSync(path.join(dir, "preset.yaml"), stringify(doc));
  for (const [rel, text] of Object.entries(extra)) fs.writeFileSync(path.join(dir, rel), text);
  return dir;
}

test("prove (prepareProveRun) passes the notes warning only to warn", async () => {
  const dir = presetFolder();
  const warned: string[] = [];
  const prepared = await prepareProveRun({
    source: { kind: "plain", dir, presetFile: path.join(dir, "preset.yaml") },
    files: null,
    cwd: dir,
    nexusVersion: buildInfo().version,
    warn: (l) => warned.push(l),
  });
  if (prepared.ok) fs.rmSync(prepared.run.root, { recursive: true, force: true });
  assert.equal(warned.filter((l) => /produces: /.test(l)).length, 1, warned.join("\n"));
  assertWarnsNotesOnly(warned.join("\n"), "prove");
});

test("preset install prints the notes warning only", async () => {
  const pkg = presetFolder({ "package.yaml": 'format: 1\nname: marked\nversion: "0.1.0"\n' });
  const project = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-uncommitted-install-")));
  made.push(project);
  const home = path.join(project, "home");
  fs.mkdirSync(home);
  process.env.HOME = home;
  stub = installMurStub();
  const r = await run(project, ["preset", "install", pkg, "--project", project], {
    presetInstall: { run: async () => ({ exit: 0, stdout: "", stderr: "" }), home },
  });
  process.env.HOME = ORIGINAL_HOME;
  const text = `${r.out}\n${r.err}`;
  assert.equal(text.split("\n").filter((l) => /produces: nothing in the preset commits/.test(l)).length, 1, text);
  assertWarnsNotesOnly(text, "preset install");
});

// ── S6: every load site outside src/transit/preset/ is accounted for ────────

const LOAD_SITES: Readonly<Record<string, string>> = {
  "src/transit/cli.ts": "prints warnings: tick",
  "src/transit/intervene/commands.ts": "prints warnings: mv --yes",
  "src/transit/capacityCommand.ts": "prints warnings: capacity",
  "src/transit/domainEvent.ts": "prints warnings: event",
  "src/transit/readiness/doctorCommand.ts": "prints warnings: doctor",
  "src/transit/run/presetReload.ts": "prints warnings: the daemon's preset reload",
  "src/transit/prove/source.ts": "prints warnings: prove (a second load drops them)",
  "src/transit/presetPackage/command.ts": "prints warnings: preset install (checkRender's load drops them)",
  "src/transit/waiting.ts": "drops warnings",
  "src/transit/authorCommand.ts": "drops warnings",
  "src/transit/touchesCommand.ts": "drops warnings",
  "src/transit/operator/command.ts": "drops warnings",
  "src/transit/target/operator.ts": "drops warnings",
  "src/transit/target/local.ts": "drops warnings",
  "src/transit/readiness/whyCommand.ts": "drops warnings",
  "src/transit/backup/backup.ts": "drops warnings: board backup (needs only the workspace providers)",
  "src/transit/backup/restore.ts": "drops warnings: board restore (needs only the workspace providers)",
};

function tsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...tsFiles(abs));
    else if (e.name.endsWith(".ts")) out.push(abs);
  }
  return out;
}

test("S6: the files outside src/transit/preset/ that call loadPreset( or loadPresetText( are exactly the listed ones", () => {
  const root = path.resolve(import.meta.dirname, "..");
  const found = tsFiles(path.join(root, "src"))
    .map((abs) => path.relative(root, abs).split(path.sep).join("/"))
    .filter((rel) => !rel.startsWith("src/transit/preset/"))
    .filter((rel) => /\bloadPreset(Text)?\(/.test(fs.readFileSync(path.join(root, rel), "utf8")))
    .sort();
  assert.deepEqual(found, Object.keys(LOAD_SITES).sort());
});

// ── S7: doctor lists the marks ──────────────────────────────────────────────

const TWO_MARKS = [
  { kind: "spec", reason: "kept in .transit/ on purpose" },
  { kind: "notes", reason: "scratch, read in place" },
];

/** buildReviewProject with deliverable kinds and, when given, marks; the stub mur on PATH. */
function doctorProject(marks: { kind: string; reason: string }[] | null, served?: Record<string, number>): ReadinessProject {
  const p = buildReviewProject();
  made.push(p.dir, p.workspaceRoot);
  const doc = parseYaml(fs.readFileSync(p.presetFile, "utf8")) as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(doc)) {
    if (k === "stages") {
      out.deliverable_kinds = [{ name: "spec" }, { name: "notes" }];
      if (marks !== null) out.uncommitted_deliverables = marks;
    }
    out[k] = v;
  }
  fs.writeFileSync(p.presetFile, stringify(out));
  stub = installMurStub(served === undefined ? {} : { servedCommands: served });
  if (served === undefined) {
    stub.setDoctor(p.folders.build, { exit: 0, stdout: READY });
    stub.setDoctor(p.folders.review, { exit: 0, stdout: READY });
  }
  return p;
}

const BLOCK = ["deliverable kinds left uncommitted on purpose:", "  spec  kept in .transit/ on purpose", "  notes  scratch, read in place"];

test("S7: with two marks, doctor's stdout starts with the block, then today's lines; --json carries the marks", async () => {
  const p = doctorProject(TWO_MARKS);
  const text = await run(p.dir, ["doctor", "--project", p.dir]);
  assert.equal(text.code, 0, text.err);
  assert.deepEqual(text.out.split("\n"), [
    ...BLOCK,
    `host ${HOST}  mur ${stub!.bin}  (mur_version "nexus-stub")`,
    "Build  ready  manifest build/murmur.yaml",
    "Review  ready  manifest review/murmur.yaml",
    `2 ready, 0 refused, 0 unchecked of 2 capsule stages and tracks on ${HOST}`,
    "",
  ]);
  for (const kind of ["spec", "notes"]) assert.equal(text.out.split("\n").filter((l) => l.startsWith(`  ${kind}  `)).length, 1, kind);
  const json = await run(p.dir, ["doctor", "--project", p.dir, "--json"]);
  assert.equal(json.code, 0, json.err);
  assert.equal(json.out.trimEnd().split("\n").length, 1);
  assert.deepEqual(JSON.parse(json.out).uncommittedDeliverables, TWO_MARKS);
});

test("S7: with no marks, doctor's stdout is today's lines exactly and --json has uncommittedDeliverables: []", async () => {
  const p = doctorProject(null);
  const text = await run(p.dir, ["doctor", "--project", p.dir]);
  assert.equal(text.code, 0, text.err);
  assert.deepEqual(text.out.split("\n"), [
    `host ${HOST}  mur ${stub!.bin}  (mur_version "nexus-stub")`,
    "Build  ready  manifest build/murmur.yaml",
    "Review  ready  manifest review/murmur.yaml",
    `2 ready, 0 refused, 0 unchecked of 2 capsule stages and tracks on ${HOST}`,
    "",
  ]);
  const json = await run(p.dir, ["doctor", "--project", p.dir, "--json"]);
  assert.deepEqual(JSON.parse(json.out).uncommittedDeliverables, []);
});

test("S7: with a refused mur, the block still prints on stdout and the JSON field is present", async () => {
  const served: Record<string, number> = { ...DOCUMENTED_COMMANDS };
  delete served["doctor --json"];
  const p = doctorProject(TWO_MARKS, served);
  const text = await run(p.dir, ["doctor", "--project", p.dir]);
  assert.equal(text.code, 1);
  assert.equal(text.out, `${BLOCK.join("\n")}\n`);
  assert.match(text.err, /^nexus transit doctor: the mur it would run cannot check this preset's capsules\n/);
  const json = await run(p.dir, ["doctor", "--project", p.dir, "--json"]);
  assert.equal(json.code, 1);
  const doc = JSON.parse(json.out);
  assert.equal(doc.verdict, "refused");
  assert.deepEqual(doc.stages, []);
  assert.deepEqual(doc.uncommittedDeliverables, TWO_MARKS);
});

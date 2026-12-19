// S1–S5, S7, S8 (f8d82632): `nexus transit operator init` against stub mur.
// It writes the operator folder and starts nothing; a second run leaves its own
// files alone or refreshes them, and never touches a file the person changed;
// a failed resolve writes nothing; every refusal changes nothing and calls no mur.
// S1, S6–S8 (49abd454): a second init reads the grant from the operator's own
// murmur.yaml and reports what changed.
// S4–S6 (25ca5ae8): init asks mur for the model's artifacts only, names the
// preset's first stage for new cards, and notes what a kept murmur.yaml lacks.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";

import { createHash } from "node:crypto";

import { parse, stringify } from "yaml";

import { UNPUBLISHED_OPERATOR_SKILL } from "../src/artifactNames.js";

import { boardPaths, openBoard } from "../src/transit/board/index.js";
import { runBoardToolCall } from "../src/transit/boardTool/call.js";
import { BOARD_TOOL_GROUPS, BOARD_TOOL_VERBS } from "../src/transit/boardTool/verbs.js";
import { toolKeyPath } from "../src/transit/boardTool/serve.js";
import { runTransitCli } from "../src/transit/cli.js";
import { TRANSIT_USAGE_HINT } from "../src/transit/usage.js";
import { OPERATOR_RECORD } from "../src/transit/operator/files.js";
import { referenceGrant } from "../src/transit/operator/grant.js";
import {
  defaultToolPort,
  operatorAddLine,
  operatorArtifacts,
  operatorNextCommands,
  type OperatorValues,
} from "../src/transit/operator/render.js";
import { SES } from "./support/boardTool.js";
import { makeRepo } from "./support/gitRepo.js";
import { NO_EFFECTS } from "./support/intervene.js";
import { installMurStub, type InstalledMurStub } from "./support/murStub.js";
import { doltLog, makeProject } from "./support/transitBoard.js";
import { seedCards } from "./support/transitRun.js";
import { FAKE_VERSIONS } from "./fixtures/operatorCapsule/values.js";

// Every temporary directory this file makes, staging included, lands here, so a
// staging directory left behind is seen.
const ORIGINAL_TMP = os.tmpdir();
const TMP = fs.realpathSync(fs.mkdtempSync(path.join(ORIGINAL_TMP, "nexus-op-init-")));
process.env.TMPDIR = TMP;
const MACHINE_FILE = path.join(TMP, "machine", "machine.sqlite");
const KEY_FILE = toolKeyPath(process.env, MACHINE_FILE);

const stubs: InstalledMurStub[] = [];
after(() => {
  for (const s of stubs) s.restore();
  process.env.TMPDIR = ORIGINAL_TMP;
});

const DRIVER = "murmur/driver-anthropic";
const HOOK = "murmur/hook-compact";
const RELAY = "murmur/tool-transit-board-relay";
const SKILL = UNPUBLISHED_OPERATOR_SKILL;
const FILES = ["murmur.yaml", "instructions.md", "README.md"];

/** A stub mur on PATH with an install pin for each of `refs` (default: the anthropic three). */
function stubWith(refs: readonly string[] = [DRIVER, HOOK, RELAY], versions: Record<string, string> = {}): InstalledMurStub {
  const stub = installMurStub();
  stubs.push(stub);
  for (const ref of refs) {
    stub.setInstall(ref, { name: ref, version: versions[ref] ?? FAKE_VERSIONS[ref], runtime: ref.split("/")[1].split("-")[0] });
  }
  return stub;
}

function done(stub: InstalledMurStub): void {
  stub.restore();
  stubs.splice(stubs.indexOf(stub), 1);
}

function stagingLeft(): string[] {
  return fs.readdirSync(TMP).filter((n) => n.startsWith("nexus-operator-"));
}

interface ProjectOpts {
  /** The stages' YAML; default: Build (git-clone), Review (manual), Merge (external_confirmation), Done. */
  stages?: Record<string, unknown>[];
  /** The board's workspace_provider; default none. */
  workspace?: Record<string, unknown>;
  board?: boolean;
  preset?: boolean;
}

interface Project {
  dir: string;
  presetFile: string;
  opsDir: (name?: string) => string;
}

function fixtureStages(repoDir: string): Record<string, unknown>[] {
  return [
    {
      name: "Build",
      executor: { type: "script", apply: "true", reverse: "true" },
      advance_on: "executor_success",
      workspace_provider: { type: "git-clone", config: { repo: repoDir } },
    },
    { name: "Review", executor: null, advance_on: "manual" },
    {
      name: "Merge",
      executor: { type: "script", apply: "true", reverse: "true" },
      advance_on: "external_confirmation",
      confirmed_by: "merged",
      confirm_check: { command: "exit 1" },
    },
    { name: "Done", executor: null, advance_on: "manual" },
  ];
}

async function makeOperatorProject(opts: ProjectOpts = {}): Promise<Project> {
  const dir = makeProject("op-init");
  const repo = makeRepo("op-init-repo");
  const presetFile = path.join(dir, ".nexus", "transit", "preset.yaml");
  if (opts.preset !== false) {
    fs.mkdirSync(path.dirname(presetFile), { recursive: true });
    fs.writeFileSync(
      presetFile,
      stringify({
        version: 2,
        name: "Operator test",
        mode: "transit",
        workspace_provider: opts.workspace ?? { type: "none" },
        stages: opts.stages ?? fixtureStages(repo.dir),
      }),
    );
  }
  if (opts.board !== false) {
    const board = await openBoard({ projectDir: dir });
    try {
      await seedCards(board, [{ title: "first", stage: "Build" }]);
    } finally {
      await board.close();
    }
  }
  return { dir, presetFile, opsDir: (name = "ops") => path.join(dir, ".nexus", "transit", "operators", name) };
}

async function cli(cwd: string, argv: string[]): Promise<{ code: number; out: string; err: string }> {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let out = "";
  let err = "";
  stdout.on("data", (c) => (out += c));
  stderr.on("data", (c) => (err += c));
  const code = await runTransitCli(argv, { cwd, stdout, stderr, interactive: false, machineFile: MACHINE_FILE, interventions: NO_EFFECTS });
  return { code, out, err };
}

function init(p: Project, extra: string[] = []): Promise<{ code: number; out: string; err: string }> {
  return cli(p.dir, ["operator", "init", "--name", "ops", "--project", p.dir, ...extra]);
}

/** Every path under `dir` with its bytes (or `->target` for a link), for byte-identical checks. */
function tree(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!fs.existsSync(dir)) return out;
  const walk = (d: string): void => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      const rel = path.relative(dir, p);
      if (e.isSymbolicLink()) out[rel] = `->${fs.readlinkSync(p)}`;
      else if (e.isDirectory()) {
        out[`${rel}/`] = "";
        walk(p);
      } else out[rel] = fs.readFileSync(p, "base64");
    }
  };
  walk(dir);
  return out;
}

function expectedValues(p: Project, over: Partial<OperatorValues> = {}): OperatorValues {
  const repoParent = path.dirname(readPresetRepo(p));
  return {
    name: "ops",
    model: "anthropic",
    versions: { [DRIVER]: FAKE_VERSIONS[DRIVER], [HOOK]: FAKE_VERSIONS[HOOK], [RELAY]: FAKE_VERSIONS[RELAY] },
    board: p.dir,
    grant: referenceGrant(["Review", "Merge"]),
    toolPort: defaultToolPort(p.dir),
    keyFile: KEY_FILE,
    operatorDir: p.opsDir(),
    workRoots: [{ root: path.join(repoParent, "proj-clones"), kind: "git-clone" }],
    rootNotes: [],
    firstStage: "Build",
    ...over,
  };
}

function readPresetRepo(p: Project): string {
  const doc = parse(fs.readFileSync(p.presetFile, "utf8")) as { stages: { workspace_provider?: { config: { repo: string } } }[] };
  return doc.stages[0].workspace_provider!.config.repo;
}

test("S1: init writes the three files and the record, prints what to run, and starts nothing", async () => {
  const stub = stubWith();
  try {
    const p = await makeOperatorProject();
    const r = await init(p);
    assert.equal(r.code, 0, r.err);
    assert.equal(r.err, "");
    const ops = p.opsDir();
    assert.deepEqual(fs.readdirSync(ops).sort(), [OPERATOR_RECORD, ...FILES].sort());
    const v = expectedValues(p);
    assert.equal(
      r.out,
      [
        ...FILES.map((f) => `wrote     ${path.join(ops, f)}`),
        `versions: ${DRIVER} ${FAKE_VERSIONS[DRIVER]}, ${HOOK} ${FAKE_VERSIONS[HOOK]}, ${RELAY} ${FAKE_VERSIONS[RELAY]}`,
        "grant: the reference grant (a new operator)",
        `verbs: ${referenceGrant([]).verbs.join(", ")}`,
        "protected stages: Review, Merge",
        "nothing was started and nothing was subscribed. To run it, on this host:",
        ...operatorNextCommands(v).map((c, i) => `  ${i + 1}. ${c}`),
        `The same steps, and how to attach from another machine and stop it, are in ${path.join(ops, "README.md")}.`,
        "",
      ].join("\n"),
    );
    assert.ok(r.out.includes(`mur run --workdir ${v.workRoots[0].root}`));
    assert.deepEqual(
      stub.calls().map((c) => c[0]),
      ["install", "install", "install"],
    );
    assert.deepEqual(
      stub.calls().map((c) => c[1]),
      [DRIVER, HOOK, RELAY],
    );
    const subs = await cli(p.dir, ["subscribers", "--json", "--project", p.dir]);
    assert.equal(subs.out.trim(), "[]");
    assert.ok(!fs.existsSync(path.join(ops, "murmur.lock")));
    assert.ok(!fs.existsSync(path.join(ops, ".murmur")));
    assert.ok(!fs.existsSync(KEY_FILE), "init never makes the tool key");
    assert.deepEqual(stagingLeft(), []);

    const record = JSON.parse(fs.readFileSync(path.join(ops, OPERATOR_RECORD), "utf8"));
    assert.equal(record.operatorInit, 1);
    assert.deepEqual(Object.keys(record.files), FILES);
    assert.deepEqual(record.grant, { verbs: [...v.grant.verbs], protect: ["Review", "Merge"] });
    for (const f of FILES) assert.match(record.files[f], /^sha256:[0-9a-f]{64}$/);
    const manifest = parse(fs.readFileSync(path.join(ops, "murmur.yaml"), "utf8"));
    assert.equal(manifest.artifacts[2].gateway.endpoint, `http://127.0.0.1:${defaultToolPort(p.dir)}`);
  } finally {
    done(stub);
  }
});

test("S2: a second run with the same pins changes nothing; a new pin refreshes murmur.yaml and README.md", async () => {
  const stub = stubWith();
  try {
    const p = await makeOperatorProject();
    assert.equal((await init(p)).code, 0);
    const ops = p.opsDir();
    const stat = (f: string) => {
      const s = fs.statSync(path.join(ops, f));
      return [s.ino, s.mtimeMs];
    };
    const before = FILES.map(stat);
    const again = await init(p);
    assert.equal(again.code, 0, again.err);
    assert.deepEqual(again.out.split("\n").slice(0, 3), FILES.map((f) => `unchanged ${path.join(ops, f)}`));
    assert.deepEqual(FILES.map(stat), before);

    stub.setInstall(RELAY, { name: RELAY, version: "0.2.0", runtime: "tool" });
    const bumped = await init(p);
    assert.equal(bumped.code, 0, bumped.err);
    assert.deepEqual(bumped.out.split("\n").slice(0, 3), [
      `refreshed ${path.join(ops, "murmur.yaml")}`,
      `unchanged ${path.join(ops, "instructions.md")}`,
      `refreshed ${path.join(ops, "README.md")}`,
    ]);
    assert.match(fs.readFileSync(path.join(ops, "murmur.yaml"), "utf8"), /name: murmur\/tool-transit-board-relay\n {4}runtime: tool\n {4}version: "0\.2\.0"/);
    assert.ok(!fs.readdirSync(ops).some((f) => f.endsWith(".new")));
    assert.deepEqual(stagingLeft(), []);
  } finally {
    done(stub);
  }
});

test("S3: a changed file is kept with the fresh copy beside it, every run; a deleted one is written again", async () => {
  const stub = stubWith();
  try {
    const p = await makeOperatorProject();
    assert.equal((await init(p)).code, 0);
    const ops = p.opsDir();
    const instructions = path.join(ops, "instructions.md");
    const fresh = fs.readFileSync(instructions, "utf8");
    fs.writeFileSync(instructions, fresh + "\nAlso check the CI logs.\n");
    const edited = fs.readFileSync(instructions);
    fs.rmSync(path.join(ops, "README.md"));

    const third = await init(p);
    assert.equal(third.code, 0, third.err);
    assert.deepEqual(third.out.split("\n").slice(0, 3), [
      `unchanged ${path.join(ops, "murmur.yaml")}`,
      `kept      ${instructions} (changed since operator init wrote it); the fresh copy is ${instructions}.new — compare with diff`,
      `wrote     ${path.join(ops, "README.md")}`,
    ]);
    assert.deepEqual(fs.readFileSync(instructions), edited);
    assert.equal(fs.readFileSync(`${instructions}.new`, "utf8"), fresh);

    // The .new file is init's own: overwritten freely. The person's file stays kept.
    fs.writeFileSync(`${instructions}.new`, "stale");
    const fourth = await init(p);
    assert.equal(fourth.code, 0, fourth.err);
    assert.match(fourth.out.split("\n")[1], /^kept {6}/);
    assert.deepEqual(fs.readFileSync(instructions), edited);
    assert.equal(fs.readFileSync(`${instructions}.new`, "utf8"), fresh);

    // A symlink is kept and never written through.
    const manifest = path.join(ops, "murmur.yaml");
    const outside = path.join(TMP, `outside-${path.basename(p.dir)}.yaml`);
    const mine = `${fs.readFileSync(manifest, "utf8")}# mine\n`;
    fs.writeFileSync(outside, mine);
    fs.rmSync(manifest);
    fs.symlinkSync(outside, manifest);
    const linked = await init(p);
    assert.equal(linked.code, 0, linked.err);
    assert.match(linked.out.split("\n")[0], /^kept {6}.*murmur\.yaml \(changed since operator init wrote it\)/);
    assert.ok(fs.lstatSync(manifest).isSymbolicLink());
    assert.equal(fs.readFileSync(outside, "utf8"), mine);
    assert.ok(linked.out.includes(`grant: read from ${manifest}\n`), "the grant is read through the link");
    assert.ok(fs.lstatSync(`${manifest}.new`).isFile());
  } finally {
    done(stub);
  }
});

test("S3: with no record, a file that differs from the render is kept and one that matches is unchanged", async () => {
  const stub = stubWith();
  try {
    const p = await makeOperatorProject();
    assert.equal((await init(p)).code, 0);
    const ops = p.opsDir();
    fs.writeFileSync(path.join(ops, OPERATOR_RECORD), "{not json");
    fs.appendFileSync(path.join(ops, "README.md"), "\nmy note\n");
    const r = await init(p);
    assert.equal(r.code, 0, r.err);
    assert.deepEqual(
      r.out.split("\n").slice(0, 3).map((l) => l.split(" ")[0]),
      ["unchanged", "unchanged", "kept"],
    );
    const record = JSON.parse(fs.readFileSync(path.join(ops, OPERATOR_RECORD), "utf8"));
    assert.deepEqual(Object.keys(record.files), ["murmur.yaml", "instructions.md"], "a kept file with no recorded hash gets none");
    // Still kept on the next run.
    const again = await init(p);
    assert.match(again.out.split("\n")[2], /^kept {6}/);
  } finally {
    done(stub);
  }
});

test("S4: a relay mur cannot resolve writes nothing: the folder stays absent, or byte-identical", async () => {
  const stub = stubWith([DRIVER, HOOK]);
  try {
    const p = await makeOperatorProject();
    const r = await init(p);
    assert.equal(r.code, 1);
    assert.equal(r.out, "");
    const lines = r.err.trimEnd().split("\n");
    assert.equal(lines[0], `nexus transit operator: could not resolve ${RELAY}: \`mur install ${RELAY}\` failed.`);
    assert.ok(r.err.includes("error[E-REG-001]"), r.err);
    assert.ok(
      lines.includes(
        `${RELAY} is the board tool's relay, published from murmur-artifacts; no capsule can reach the board tool until \`mur install ${RELAY}\` succeeds.`,
      ),
    );
    assert.equal(lines[lines.length - 1], "nothing was written");
    assert.ok(!fs.existsSync(p.opsDir()));
    assert.ok(!fs.existsSync(path.join(p.dir, ".nexus", "transit", "operators")));
    assert.deepEqual(stagingLeft(), []);

    // A folder that was there is left byte for byte.
    fs.mkdirSync(p.opsDir(), { recursive: true });
    fs.writeFileSync(
      path.join(p.opsDir(), "murmur.yaml"),
      stringify({ name: "mine", artifacts: [{ name: RELAY, runtime: "tool", config: { board: p.dir, verbs: ["read"] } }] }),
    );
    fs.writeFileSync(path.join(p.opsDir(), OPERATOR_RECORD), '{"operatorInit":1,"files":{}}\n');
    const before = tree(p.opsDir());
    const again = await init(p);
    assert.equal(again.code, 1);
    assert.match(again.err, /^nexus transit operator: could not resolve murmur\/tool-transit-board-relay: /);
    assert.deepEqual(tree(p.opsDir()), before);
    assert.deepEqual(stagingLeft(), []);
  } finally {
    done(stub);
  }
});

test("S4: a driver mur cannot resolve stops at the driver, without the relay line", async () => {
  const stub = stubWith([HOOK, RELAY]);
  try {
    const p = await makeOperatorProject();
    const r = await init(p);
    assert.equal(r.code, 1);
    assert.match(r.err, /^nexus transit operator: could not resolve murmur\/driver-anthropic: /);
    assert.ok(!r.err.includes("board tool's relay"));
    assert.deepEqual(
      stub.calls().map((c) => c[1]),
      [DRIVER],
    );
    assert.ok(!fs.existsSync(p.opsDir()));
    assert.deepEqual(stagingLeft(), []);
  } finally {
    done(stub);
  }
});

test("S5: each refusal says one thing, calls no mur and changes nothing", async () => {
  const stub = stubWith();
  try {
    const p = await makeOperatorProject();
    const noBoard = await makeOperatorProject({ board: false });
    const noPreset = await makeOperatorProject({ preset: false });
    const badPreset = await makeOperatorProject();
    fs.writeFileSync(badPreset.presetFile, "version: 2\nname: bad\nstages: nope\n");
    const fileInTheWay = await makeOperatorProject();
    fs.mkdirSync(path.dirname(fileInTheWay.opsDir()), { recursive: true });
    fs.writeFileSync(fileInTheWay.opsDir(), "not a folder");

    const cases: { p: Project; argv: string[]; code: number; check: (err: string) => void }[] = [
      {
        p: noBoard,
        argv: ["operator", "init", "--project", noBoard.dir],
        code: 1,
        check: (err) => assert.equal(err, `nexus transit: no board in ${noBoard.dir}: ${boardPaths(noBoard.dir).contentFile} does not exist\n`),
      },
      {
        p: noPreset,
        argv: ["operator", "init", "--project", noPreset.dir],
        code: 1,
        check: (err) =>
          assert.equal(err, `nexus transit operator: no preset at ${noPreset.presetFile}; write one there, or name another file with --preset\n`),
      },
      {
        p: badPreset,
        argv: ["operator", "init", "--project", badPreset.dir],
        code: 1,
        check: (err) => {
          const lines = err.trimEnd().split("\n");
          assert.equal(lines[0], `nexus transit operator: the preset ${badPreset.presetFile} did not load`);
          assert.ok(lines.length >= 2 && lines.slice(1).every((l) => l.startsWith(`  ${badPreset.presetFile}`)), err);
        },
      },
      {
        p,
        argv: ["operator", "init", "--name", "Ops_1", "--project", p.dir],
        code: 2,
        check: (err) => assert.equal(err, `nexus transit operator init: --name "Ops_1": Name must start with a lowercase letter or digit.\n${TRANSIT_USAGE_HINT}\n`),
      },
      {
        p,
        argv: ["operator", "init", "--model", "gpt", "--project", p.dir],
        code: 2,
        check: (err) => assert.match(err, /^nexus transit operator init: --model must be one of anthropic, openai, claude-subscription, got "gpt"\n/),
      },
      ...["0", "70000", "x"].map((port) => ({
        p,
        argv: ["operator", "init", "--tool-port", port, "--project", p.dir],
        code: 2,
        check: (err: string) => assert.match(err, new RegExp(`^nexus transit operator init: --tool-port must be an integer from 1 to 65535, got "${port}"\\n`)),
      })),
      ...[["operator"], ["operator", "start"]].map((argv) => ({
        p,
        argv,
        code: 2,
        check: (err: string) => assert.equal(err, `nexus transit operator: the only subcommand is init\n${TRANSIT_USAGE_HINT}\n`),
      })),
      {
        p: fileInTheWay,
        argv: ["operator", "init", "--name", "ops", "--project", fileInTheWay.dir],
        code: 1,
        check: (err) => assert.equal(err, `nexus transit operator: ${fileInTheWay.opsDir()} exists and is not a directory; move it away, or pick another --name\n`),
      },
    ];
    for (const c of cases) {
      const operators = path.join(c.p.dir, ".nexus", "transit", "operators");
      const before = tree(operators);
      const r = await cli(c.p.dir, c.argv);
      assert.equal(r.code, c.code, `${c.argv.join(" ")}: ${r.err}`);
      assert.equal(r.out, "", c.argv.join(" "));
      c.check(r.err);
      assert.deepEqual(tree(operators), before, c.argv.join(" "));
      assert.deepEqual(stub.calls(), [], c.argv.join(" "));
    }
  } finally {
    done(stub);
  }
});

test("--help prints the usage, which names the command", async () => {
  const p = await makeOperatorProject({ board: false, preset: false });
  const r = await cli(p.dir, ["operator", "init", "--help"]);
  assert.equal(r.code, 0);
  assert.ok(
    r.out.includes(
      "$ nexus transit operator init [--name <n>] [--project <dir>] [--preset <file>] [--model <choice>] [--tool-port <n>]",
    ),
  );
});

test("S7: the written grant holds no move verb, and protects the stages a person gates", async () => {
  const stub = stubWith();
  try {
    const p = await makeOperatorProject();
    assert.equal((await init(p)).code, 0);
    const manifest = parse(fs.readFileSync(path.join(p.opsDir(), "murmur.yaml"), "utf8"));
    const config = manifest.artifacts.find((a: { name: string }) => a.name === RELAY).config;
    const ctx = { projectDir: p.dir, io: { interventions: NO_EFFECTS } };
    const call = async (cfg: unknown, input: Record<string, unknown>) =>
      (await runBoardToolCall({ envelope: 1, capsule: "ops", session: SES, config: cfg, input }, ctx)).answer;
    const contentFile = boardPaths(p.dir).contentFile;
    const history = doltLog(contentFile).length;

    const help = await call(config, { verb: "help" });
    assert.ok(help.ok, JSON.stringify(help));
    const doc = help.result as { verbs: { verb: string }[]; protect: string[]; board: string };
    assert.deepEqual(new Set(doc.verbs.map((v) => v.verb).filter((v) => v !== "help")), new Set([...BOARD_TOOL_GROUPS.read, "retry", "rerun", "park", "resolve", "log add"]));
    assert.deepEqual(doc.protect, ["Review", "Merge"]);

    const mv = await call(config, { verb: "mv", card: 1, to: "Review", reason: "move it" });
    assert.ok(!mv.ok);
    assert.equal(mv.error.code, "not-granted");

    const widened = await call({ ...config, verbs: [...config.verbs, "mv"] }, { verb: "mv", card: 1, to: "Review", reason: "move it" });
    assert.ok(!widened.ok, JSON.stringify(widened));
    assert.equal(widened.error.code, "protected-stage");
    assert.equal(doltLog(contentFile).length, history);
  } finally {
    done(stub);
  }
});

test("S8: the README and stdout give each literal command; a preset with no workspace gives no --workdir", async () => {
  const stub = stubWith();
  try {
    const p = await makeOperatorProject();
    const r = await init(p);
    assert.equal(r.code, 0, r.err);
    const readme = fs.readFileSync(path.join(p.opsDir(), "README.md"), "utf8");
    const v = expectedValues(p);
    const literal = [
      ...operatorNextCommands(v),
      `nexus transit serve --port ${v.toolPort} --project ${p.dir}`,
      `mur config set -g credentials.NEXUS_TRANSIT_TOOL_KEY "$(cat ${KEY_FILE})"`,
      `cd ${p.opsDir()} && mur install`,
      `mur run --workdir ${v.workRoots[0].root}`,
      `nexus transit subscribe <door> --name ops --operator --events escalation --project ${p.dir}`,
      `nexus transit subscribers --project ${p.dir}`,
      "ssh -N -L <door-port>:127.0.0.1:<door-port> <host>",
      `MURMUR_DOOR_TOKEN="$(ssh <host> mur token <session>)" nexus --url localhost:<door-port>`,
      `MURMUR_DOOR_TOKEN="$(ssh <host> mur token <session>)" mur watch --url localhost:<door-port>`,
      `nexus transit log --actor capsule --project ${p.dir}`,
      "mur stop <session>",
      `nexus transit unsubscribe ops --project ${p.dir}`,
      `nexus transit subscribe <door> --name ops --events needs_human --project ${p.dir}`,
      `nexus transit operator init --name ops --project ${p.dir}`,
    ];
    for (const cmd of literal) assert.ok(readme.includes(cmd), cmd);
    for (const cmd of operatorNextCommands(v)) assert.ok(r.out.includes(cmd), cmd);

    const bare = await makeOperatorProject({
      stages: [
        { name: "Build", executor: { type: "script", apply: "true", reverse: "true" }, advance_on: "executor_success" },
        { name: "Done", executor: null, advance_on: "manual" },
      ],
    });
    const b = await init(bare);
    assert.equal(b.code, 0, b.err);
    assert.ok(b.out.includes("  4. mur run\n"));
    assert.ok(!b.out.includes("--workdir"));
    assert.ok(b.out.includes("protected stages: none"));
    const bareReadme = fs.readFileSync(path.join(bare.opsDir(), "README.md"), "utf8");
    assert.ok(!bareReadme.includes("mur run --workdir"));
    assert.ok(bareReadme.includes("the capsule can repair no clone"));
  } finally {
    done(stub);
  }
});

test("edge: a symlinked project is granted by its real path; tracks with different providers give several roots; one that will not build is a note", async () => {
  const stub = stubWith();
  try {
    const rootA = fs.realpathSync(fs.mkdtempSync(path.join(TMP, "roots-a-")));
    const rootB = fs.realpathSync(fs.mkdtempSync(path.join(TMP, "roots-b-")));
    const track = (name: string, root: string) => ({
      name,
      executor: { type: "script", apply: "true", reverse: "true" },
      workspace_provider: { type: "tmpdir", config: { root } },
    });
    const p = await makeOperatorProject({
      stages: [
        { name: "Build", mode: "fan_out", tracks: [track("a", rootA), track("b", rootB)], advance_on: "executor_success" },
        {
          name: "Lint",
          join: "all",
          executor: { type: "script", apply: "true", reverse: "true" },
          advance_on: "executor_success",
          workspace_provider: { type: "git-clone", config: { repo: path.join(TMP, "no-such-repo") } },
        },
        { name: "Code \"Review\"", executor: null, advance_on: "manual" },
        { name: "Done", executor: null, advance_on: "manual" },
      ],
    });
    const link = path.join(TMP, `link-${path.basename(p.dir)}`);
    fs.symlinkSync(p.dir, link);
    const r = await cli(link, ["operator", "init", "--name", "ops", "--project", link]);
    assert.equal(r.code, 0, r.err);
    assert.match(r.err, /^note: could not find where Lint's workspaces live: /);
    assert.equal(r.err.trimEnd().split("\n").length, 1);
    const manifest = parse(fs.readFileSync(path.join(p.opsDir(), "murmur.yaml"), "utf8"));
    const config = manifest.artifacts.find((a: { name: string }) => a.name === RELAY).config;
    assert.equal(config.board, p.dir);
    assert.deepEqual(config.protect, ['Code "Review"']);
    assert.ok(r.out.includes(`mur run --workdir ${rootA}\n`));
    const readme = fs.readFileSync(path.join(p.opsDir(), "README.md"), "utf8");
    assert.ok(readme.includes(`- \`${rootB}\` (tmpdir`));
    assert.ok(readme.includes("- note: could not find where Lint's workspaces live: "));
    assert.ok(r.out.includes("protected stages: Code \"Review\""));
  } finally {
    done(stub);
  }
});

// 49abd454 ---------------------------------------------------------------

const ALL_VERBS = BOARD_TOOL_VERBS.map((v) => v.verb);

type Manifest = { artifacts: { name: string; config?: Record<string, unknown> }[] } & Record<string, unknown>;

function readManifest(file: string): Manifest {
  return parse(fs.readFileSync(file, "utf8")) as Manifest;
}

function relayConfig(file: string): Record<string, unknown> {
  return readManifest(file).artifacts.find((a) => a.name === RELAY)!.config!;
}

/** Rewrites ops/murmur.yaml with `edit` applied to its parsed form, as a person editing it would. */
function editManifest(p: Project, edit: (doc: Manifest) => void): void {
  const file = path.join(p.opsDir(), "murmur.yaml");
  const doc = readManifest(file);
  edit(doc);
  fs.writeFileSync(file, stringify(doc));
}

function editRelay(p: Project, config: Record<string, unknown>): void {
  editManifest(p, (doc) => {
    const relay = doc.artifacts.find((a) => a.name === RELAY)!;
    relay.config = { ...relay.config, ...config };
  });
}

/** The `## Your tool` writing bullets' verbs. */
function writeBullets(instructions: string): string[] {
  const section = instructions.slice(instructions.indexOf("## Your tool"), instructions.indexOf("`help` is always allowed"));
  return section
    .split("\n")
    .filter((l) => l.startsWith("- `") && !l.endsWith("they change nothing."))
    .map((l) => /^- `([^`]+)`: /.exec(l)![1]);
}

function recordedGrant(p: Project): unknown {
  return JSON.parse(fs.readFileSync(path.join(p.opsDir(), OPERATOR_RECORD), "utf8")).grant;
}

test("49abd454 S1: a widened grant in murmur.yaml is what init describes, and murmur.yaml.new carries it", async () => {
  const stub = stubWith();
  try {
    const p = await makeOperatorProject();
    const ops = p.opsDir();
    const first = await init(p);
    assert.equal(first.code, 0, first.err);
    assert.ok(first.out.includes("\ngrant: the reference grant (a new operator)\n"));
    assert.ok(!first.out.includes("since the last init"));

    const written = ["read", "act", "author", "log add"];
    editRelay(p, { verbs: written });
    const second = await init(p);
    assert.equal(second.code, 0, second.err);
    assert.equal(second.err, "");
    const lines = second.out.split("\n");
    assert.match(lines[0], new RegExp(`^kept {6}${path.join(ops, "murmur.yaml").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} `));
    assert.equal(lines[1], `refreshed ${path.join(ops, "instructions.md")}`);
    assert.equal(lines[2], `refreshed ${path.join(ops, "README.md")}`);
    assert.ok(lines.includes(`grant: read from ${path.join(ops, "murmur.yaml")}`));
    assert.ok(lines.includes(`verbs: ${ALL_VERBS.join(", ")}`));
    assert.ok(lines.includes("protected stages: Review, Merge"));
    assert.ok(lines.includes("changed since the last init: verbs added mv, restart, stop, event, archive, add, edit, dep"));
    const order = ["versions: ", "grant: ", "verbs: ", "protected stages: ", "changed since", "nothing was started"].map((pre) =>
      lines.findIndex((l) => l.startsWith(pre)),
    );
    assert.deepEqual([...order].sort((a, b) => a - b), order, "the lines come in order");

    const instructions = fs.readFileSync(path.join(ops, "instructions.md"), "utf8");
    assert.ok(instructions.includes("- `mv`: "));
    assert.ok(!instructions.includes("no move verb") && !instructions.includes("You have no move"));
    assert.ok(instructions.includes("A person gates these stages: `Review` and `Merge`. You hold `mv`, `restart`, `event` and `add`"));
    assert.ok(instructions.includes(`- \`add\`: ${operatorAddLine("Build")}.\n`));
    assert.ok(!instructions.includes("Backlog"));

    const fresh = relayConfig(path.join(ops, "murmur.yaml.new"));
    assert.deepEqual(fresh.verbs, written);
    assert.deepEqual(fresh.protect, ["Review", "Merge"]);
    assert.equal(fresh.board, p.dir);

    const kept = relayConfig(path.join(ops, "murmur.yaml"));
    const { answer: help } = await runBoardToolCall(
      { envelope: 1, capsule: "ops", session: SES, config: kept, input: { verb: "help" } },
      { projectDir: p.dir, io: { interventions: NO_EFFECTS } },
    );
    assert.ok(help.ok, JSON.stringify(help));
    const helpWrites = (help.result as { verbs: { verb: string; group: string }[] }).verbs.filter((v) => v.group !== "read").map((v) => v.verb);
    assert.deepEqual(writeBullets(instructions), helpWrites);
    assert.deepEqual(recordedGrant(p), { verbs: ALL_VERBS, protect: ["Review", "Merge"] });
  } finally {
    done(stub);
  }
});

test("25ca5ae8 S4: init asks mur for the model's artifacts only, and no file names the unpublished skill", async () => {
  const CC = "murmur/driver-claude-code";
  for (const [model, refs] of [
    ["anthropic", [DRIVER, HOOK, RELAY]],
    ["claude-subscription", [CC, RELAY]],
  ] as const) {
    const run = async (pins: readonly string[]): Promise<{ calls: string[][]; files: Record<string, string> }> => {
      const stub = stubWith(pins);
      try {
        const p = await makeOperatorProject();
        const r = await init(p, ["--model", model, "--tool-port", "47391"]);
        assert.equal(r.code, 0, r.err);
        assert.equal(r.err, "", model);
        assert.ok(r.out.includes(`\nversions: ${operatorArtifacts(model).map((a) => `${a} ${FAKE_VERSIONS[a]}`).join(", ")}\n`), model);
        const files: Record<string, string> = {};
        for (const f of FILES) {
          files[f] = fs.readFileSync(path.join(p.opsDir(), f), "utf8");
          assert.ok(!files[f].includes("skill-transit-operator"), `${model} ${f}`);
        }
        // The board and clone paths differ per project; compare the files with them masked.
        const repoParent = path.dirname(readPresetRepo(p));
        for (const f of FILES) files[f] = files[f].split(p.dir).join("<board>").split(repoParent).join("<repos>");
        assert.deepEqual(stagingLeft(), []);
        return { calls: stub.calls().map((c) => c.slice(0, 2)), files };
      } finally {
        done(stub);
      }
    };
    const plain = await run([...refs]);
    assert.deepEqual(plain.calls, operatorArtifacts(model).map((a) => ["install", a]), model);
    assert.deepEqual([...refs], [...operatorArtifacts(model)]);
    const withSkill = await run([...refs, SKILL]);
    assert.deepEqual(withSkill.calls, plain.calls, `${model}: a stub that also pins the skill is never asked for it`);
    assert.deepEqual(withSkill.files, plain.files, model);
  }
});

test("25ca5ae8 S5: an Intake-first preset with a widened grant names Intake and the protected-add exception", async () => {
  const stub = stubWith();
  try {
    const p = await makeOperatorProject({
      stages: [
        { name: "Intake", executor: null, advance_on: "manual" },
        { name: "Build", executor: { type: "script", apply: "true", reverse: "true" }, advance_on: "executor_success" },
        { name: "Done", executor: null, advance_on: "manual" },
      ],
    });
    assert.equal((await init(p)).code, 0);
    editRelay(p, { verbs: ["read", "act", "author", "log add"], protect: ["Intake"] });
    const r = await init(p);
    assert.equal(r.code, 0, r.err);
    assert.equal(r.err, "");
    for (const f of ["instructions.md", "README.md"]) {
      const text = fs.readFileSync(path.join(p.opsDir(), f), "utf8");
      assert.ok(text.includes(operatorAddLine("Intake")), f);
      assert.ok(!text.includes("Backlog"), f);
    }
    const instructions = fs.readFileSync(path.join(p.opsDir(), "instructions.md"), "utf8");
    assert.ok(instructions.includes(`- \`add\`: ${operatorAddLine("Intake")}.\n`));
    assert.ok(
      instructions.includes(
        "One exception: `add` may place a new card in `Intake`, the first stage,\nthough it is protected; moving it forward out of `Intake` stays with a person.\n\n## Your shell",
      ),
    );
  } finally {
    done(stub);
  }
});

const SKILL_NOTE = `note: murmur.yaml declares murmur/skill-transit-operator, which no release publishes, so mur install fails until that entry is removed; murmur.yaml.new has none`;
const HARNESS_NOTE =
  "note: murmur.yaml was kept and lacks the harness grant its driver needs, so mur refuses its launch with E-CAP-021; copy capabilities.harness and capabilities.network from murmur.yaml.new";

test("25ca5ae8 S6: a kept murmur.yaml with the skill and no harness grant gets both notes; init's own old file is refreshed", async () => {
  const CC = "murmur/driver-claude-code";
  const stub = stubWith([DRIVER, HOOK, RELAY, CC]);
  try {
    // A person-edited claude-subscription manifest: the old skill entry, no harness grant.
    const p = await makeOperatorProject();
    const cc = ["--model", "claude-subscription"];
    assert.equal((await init(p, cc)).code, 0);
    const file = path.join(p.opsDir(), "murmur.yaml");
    editManifest(p, (doc) => {
      doc.artifacts.push({ name: SKILL, runtime: "skill", version: "0.1.0" } as Manifest["artifacts"][number]);
      const caps = doc.capabilities as Record<string, unknown>;
      delete caps.harness;
      delete caps.network;
    });
    const before = fs.readFileSync(file);
    const r = await init(p, cc);
    assert.equal(r.code, 0, r.err);
    assert.equal(r.err, `${SKILL_NOTE}\n${HARNESS_NOTE}\n`);
    assert.ok(r.out.startsWith(`kept      ${file} `), r.out);
    assert.deepEqual(fs.readFileSync(file), before, "the kept file's bytes never change");
    const fresh = readManifest(`${file}.new`);
    assert.ok(!fresh.artifacts.some((a) => a.name === SKILL));
    const caps = fresh.capabilities as Record<string, unknown>;
    assert.deepEqual(caps.harness, { paths: [{ path: "~/.claude", access: "read-write" }] });
    assert.deepEqual(caps.network, { allow: ["api.anthropic.com"] });

    // A kept http manifest with neither defect: no note.
    const h = await makeOperatorProject();
    assert.equal((await init(h)).code, 0);
    editRelay(h, { verbs: ["read", "log add"] });
    const hr = await init(h);
    assert.equal(hr.code, 0, hr.err);
    assert.ok(hr.out.startsWith("kept "), hr.out);
    assert.equal(hr.err, "");

    // A kept claude-subscription manifest that only lacks the harness grant: the harness note alone.
    const q = await makeOperatorProject();
    assert.equal((await init(q, cc)).code, 0);
    editManifest(q, (doc) => {
      delete (doc.capabilities as Record<string, unknown>).harness;
    });
    const qr = await init(q, cc);
    assert.equal(qr.code, 0, qr.err);
    assert.equal(qr.err, `${HARNESS_NOTE}\n`);

    // A murmur.yaml init wrote before, with the old skill entry and no harness grant, recorded
    // by hash: init's own file, so it is refreshed, with no note.
    const o = await makeOperatorProject();
    assert.equal((await init(o, cc)).code, 0);
    const oFile = path.join(o.opsDir(), "murmur.yaml");
    const current = fs.readFileSync(oFile, "utf8");
    const old = current
      .replace(/ {2}harness:\n(?: {4,}.*\n)+ {2}network:\n(?: {4,}.*\n)+/, "")
      .replace(`\n\nnetwork:\n`, `\n  - name: ${SKILL}\n    runtime: skill\n    version: "0.1.0"\n\nnetwork:\n`);
    assert.notEqual(old, current);
    assert.ok(old.includes(SKILL) && !old.includes("harness:"));
    fs.writeFileSync(oFile, old);
    const recordFile = path.join(o.opsDir(), OPERATOR_RECORD);
    const record = JSON.parse(fs.readFileSync(recordFile, "utf8"));
    record.files["murmur.yaml"] = `sha256:${createHash("sha256").update(old).digest("hex")}`;
    fs.writeFileSync(recordFile, JSON.stringify(record));
    const or = await init(o, cc);
    assert.equal(or.code, 0, or.err);
    assert.equal(or.err, "");
    assert.ok(or.out.startsWith(`refreshed ${oFile}\n`), or.out);
    assert.equal(fs.readFileSync(oFile, "utf8"), current);
    assert.ok(!fs.existsSync(`${oFile}.new`));
  } finally {
    done(stub);
  }
});

test("49abd454 S6: a murmur.yaml init cannot read a grant from is refused: no mur call, nothing changed", async () => {
  const p = await makeOperatorProject();
  const stub0 = stubWith();
  try {
    assert.equal((await init(p)).code, 0);
  } finally {
    done(stub0);
  }
  const ops = p.opsDir();
  const file = path.join(ops, "murmur.yaml");
  const relay = (config: unknown) => ({ name: RELAY, runtime: "tool", config });
  const ok = { board: p.dir, verbs: ["read"] };
  const cases: [string, string | null, RegExp][] = [
    ["garbage", ": : :", /^does not parse as YAML: /],
    ["artifacts: 3", "artifacts: 3\n", /^has no artifacts: list$/],
    ["no relay", stringify({ artifacts: [{ name: DRIVER, runtime: "driver" }] }), /^declares no murmur\/tool-transit-board-relay entry, so it holds no grant$/],
    ["two relays", stringify({ artifacts: [relay(ok), relay(ok)] }), /^declares murmur\/tool-transit-board-relay more than once$/],
    ["bad verb", stringify({ artifacts: [relay({ ...ok, verbs: ["nope"] })] }), /^has a grant the board tool refuses: nexus transit tool: the capsule's grant names "nope"/],
    ["bogus key", stringify({ artifacts: [relay({ ...ok, bogus: 1 })] }), /^has a grant the board tool refuses: nexus transit tool: the capsule's grant has an unknown key "bogus"/],
    ["no board", stringify({ artifacts: [relay({ verbs: ["read"] })] }), /^has a grant the board tool refuses: nexus transit tool: the capsule's grant has no board/],
    ["dangling link", null, /^cannot be read: /],
  ];
  const stub = stubWith();
  try {
    for (const [label, text, reason] of cases) {
      fs.rmSync(file, { force: true });
      if (text === null) fs.symlinkSync(path.join(TMP, "no-such-manifest.yaml"), file);
      else fs.writeFileSync(file, text);
      const before = tree(ops);
      const r = await init(p);
      assert.equal(r.code, 1, label);
      assert.equal(r.out, "", label);
      const lines = r.err.split("\n");
      assert.equal(lines.length, 4, `${label}: ${r.err}`);
      const head = `nexus transit operator: ${file} `;
      assert.ok(lines[0].startsWith(head), `${label}: ${lines[0]}`);
      assert.match(lines[0].slice(head.length), reason, label);
      assert.equal(lines[1], "fix it, or move it away to start again from the reference grant", label);
      assert.equal(lines[2], "nothing was written", label);
      assert.equal(lines[3], "", label);
      assert.deepEqual(stub.calls(), [], label);
      assert.deepEqual(tree(ops), before, label);
    }
  } finally {
    done(stub);
  }
});

test("49abd454 S7: a grant protecting no stage of the preset, or naming another board, is a note", async () => {
  const stub = stubWith();
  try {
    const p = await makeOperatorProject();
    assert.equal((await init(p)).code, 0);
    editRelay(p, { protect: ["Review", "Ship"] });
    const ship = await init(p);
    assert.equal(ship.code, 0, ship.err);
    assert.equal(
      ship.err,
      `note: the capsule's grant protects "Ship", which is not a stage of this board's preset; its stages are Build, Review, Merge, Done; the board tool refuses every move under this grant until murmur.yaml is fixed\n`,
    );
    assert.ok(ship.out.includes("\nprotected stages: Review, Ship\n"));
    assert.deepEqual(relayConfig(path.join(p.opsDir(), "murmur.yaml.new")).protect, ["Review", "Ship"]);

    editRelay(p, { protect: ["Review", "Merge"], board: "/elsewhere" });
    const elsewhere = await init(p);
    assert.equal(elsewhere.code, 0, elsewhere.err);
    assert.equal(
      elsewhere.err,
      `note: murmur.yaml grants the board /elsewhere, not ${p.dir}; the board tool refuses every call until they match. The fresh murmur.yaml.new grants ${p.dir}.\n`,
    );
    assert.equal(relayConfig(path.join(p.opsDir(), "murmur.yaml.new")).board, p.dir);
    assert.equal(relayConfig(path.join(p.opsDir(), "murmur.yaml")).board, "/elsewhere");
  } finally {
    done(stub);
  }
});

test("49abd454 S8: init reports what changed in the grant since the last init, and records it", async () => {
  const stub = stubWith();
  try {
    const p = await makeOperatorProject();
    const ops = p.opsDir();
    const ref = referenceGrant(["Review", "Merge"]);
    assert.equal((await init(p)).code, 0);

    const same = await init(p);
    assert.equal(same.code, 0, same.err);
    assert.deepEqual(same.out.split("\n").slice(0, 3), FILES.map((f) => `unchanged ${path.join(ops, f)}`));
    assert.ok(same.out.includes("\nunchanged since the last init\n"));
    assert.deepEqual(recordedGrant(p), { verbs: [...ref.verbs], protect: ["Review", "Merge"] });

    editRelay(p, { verbs: ["read", "retry", "rerun", "resolve", "log add"], protect: ["Review"] });
    const narrowed = await init(p);
    assert.equal(narrowed.code, 0, narrowed.err);
    assert.ok(narrowed.out.includes("\nchanged since the last init: verbs removed park; protect removed Merge\n"), narrowed.out);
    assert.deepEqual(recordedGrant(p), { verbs: ref.verbs.filter((v) => v !== "park"), protect: ["Review"] });
    assert.ok(!fs.readFileSync(path.join(ops, "instructions.md"), "utf8").includes("`park`"));

    const recordFile = path.join(ops, OPERATOR_RECORD);
    const record = JSON.parse(fs.readFileSync(recordFile, "utf8"));
    delete record.grant;
    fs.writeFileSync(recordFile, `${JSON.stringify(record)}\n`);
    editRelay(p, { verbs: ["read", "retry", "rerun", "park", "resolve", "log add"] });
    const stripped = await init(p);
    assert.equal(stripped.code, 0, stripped.err);
    assert.ok(stripped.out.includes("\nchanged since the last init: protect removed Merge\n"), stripped.out);
    assert.deepEqual(recordedGrant(p), { verbs: [...ref.verbs], protect: ["Review"] });
  } finally {
    done(stub);
  }
});

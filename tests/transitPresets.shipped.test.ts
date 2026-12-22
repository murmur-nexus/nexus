// The presets shipped under presets/transit/ load as they stand, say what the
// slice promises. The coding-pipeline fixture carries the parts only a git-based board
// has: the merge check and the clone given back at Done.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { parse as parseYaml } from "yaml";

import { deliverableTravelWarnings, loadPreset, PresetLoadError, type Exit, type Preset, type Stage } from "../src/transit/preset/index.js";
import { readRoster } from "../src/transit/preset/rosterMembers.js";
import { hostConfirmCheckRunner, readScriptDeliverables, scriptEnv, spawnScript } from "../src/transit/run/index.js";
import { DEFAULT_ARTIFACTS, RETIRED_FILE_TOOL, toolNameOf } from "../src/artifactNames.js";
import { makeGhStub } from "./support/ghStub.js";

const PRESETS = path.resolve(import.meta.dirname, "..", "presets");
const RESEARCH = path.join(PRESETS, "transit", "research");
const FIXTURES = path.resolve(import.meta.dirname, "fixtures", "transit", "presets");
const CODING = path.join(FIXTURES, "coding-pipeline");
const PRESET_FILES = [path.join(RESEARCH, "preset.yaml")];
const MANIFESTS = ["research-agent", "writer-agent", "editor-agent"].map((c) => path.join(RESEARCH, "capsules", c, "murmur.yaml"));

async function load(file: string): Promise<Preset> {
  return (await loadPreset(file)).preset;
}

function stage(preset: Preset, name: string): Stage {
  const s = preset.stages.find((x) => x.name === name);
  assert.ok(s, `${preset.file} has no stage "${name}"`);
  return s;
}

function routeTo(exit: Exit | undefined): unknown {
  assert.ok(exit, "no exit");
  return exit.kind === "route" ? { to: exit.to.stage, direction: exit.direction, written: exit.written } : exit;
}

test("S2: every shipped preset loads with no issue and no warning", async () => {
  for (const file of PRESET_FILES) {
    const { warnings } = await loadPreset(file);
    assert.deepEqual(warnings, [], file);
  }
});

test("615d3b0e: no shipped preset has a deliverable travel warning: every stage producing in a git-clone workspace sets commit_deliverables", async () => {
  for (const file of PRESET_FILES) {
    const p = await load(file);
    assert.deepEqual(deliverableTravelWarnings(p), [], file);
    for (const s of p.stages) {
      const producesInClone = s.work.kind !== "none" && s.produces.length > 0 && s.effectiveWorkspaceProvider.type === "git-clone";
      assert.equal(s.commitDeliverables, producesInClone, `${file}: stage "${s.name}"`);
    }
  }
  // Shipped presets do not push.
  for (const file of PRESET_FILES) {
    const p = await load(file);
    for (const s of p.stages) assert.notEqual(s.effectiveWorkspaceProvider.config?.push, "stage", `${file}: stage "${s.name}"`);
  }
});

test("S3: the research pipeline's stages, kinds, Edit loop and capsules", async () => {
  const p = await load(path.join(RESEARCH, "preset.yaml"));
  assert.deepEqual(p.stages.map((s) => s.name), ["Requests", "Gather", "Synthesize", "Edit", "Approve", "Publish", "Done"]);
  assert.deepEqual(p.deliverableKinds.map((k) => k.name), ["source-set", "synthesis", "assessment", "artifact"]);
  assert.equal(p.workspaceProvider?.type, "tmpdir");
  assert.equal(p.workspaceProvider?.budget, 20);
  assert.equal(p.maxConcurrentCapsules, 8);
  assert.deepEqual(
    Object.fromEntries(p.stages.map((s) => [s.name, { requires: s.requires, produces: s.produces, advanceOn: s.advanceOn }])),
    {
      Requests: { requires: [], produces: [], advanceOn: "manual" },
      Gather: { requires: [], produces: ["source-set"], advanceOn: "executor_success" },
      Synthesize: { requires: ["source-set"], produces: ["synthesis"], advanceOn: "executor_success" },
      Edit: { requires: ["synthesis"], produces: ["assessment"], advanceOn: "executor_success" },
      Approve: { requires: ["assessment"], produces: [], advanceOn: "manual" },
      Publish: { requires: [], produces: ["artifact"], advanceOn: "executor_success" },
      Done: { requires: [], produces: [], advanceOn: "manual" },
    },
  );
  assert.deepEqual(routeTo(stage(p, "Edit").onOutcome.rejected), { to: "Synthesize", direction: "back", written: "return_to" });
  assert.equal(stage(p, "Gather").concurrency, 4);
  assert.equal(stage(p, "Synthesize").maxVisits, 3);
  // Each model stage binds a roster folder whose one member, the entry, is the stage's capsule.
  const capsule = (s: Stage) => {
    assert.equal(s.work.kind, "single");
    const ex = s.work.kind === "single" ? s.work.executor : null;
    assert.ok(ex?.type === "roster");
    const { members } = readRoster(ex.roster.file);
    assert.equal(members.length, 1, s.name);
    const [lead] = members;
    assert.ok(lead.form === "source" && lead.entry, s.name);
    return [path.relative(RESEARCH, ex.roster.dir), path.relative(RESEARCH, lead.manifest)];
  };
  assert.deepEqual(
    p.stages.filter((s) => s.work.kind !== "none" && s.name !== "Publish").map((s) => [s.name, ...capsule(s), s.requireReport, s.effectiveWorkspaceProvider.type]),
    [
      ["Gather", "rosters/gather", "capsules/research-agent/murmur.yaml", true, "tmpdir"],
      ["Synthesize", "rosters/synthesize", "capsules/writer-agent/murmur.yaml", true, "tmpdir"],
      ["Edit", "rosters/edit", "capsules/editor-agent/murmur.yaml", true, "tmpdir"],
    ],
  );

  // Publish is the spec's script: it files no report and attaches its published file through $TRANSIT_DELIVERABLES.
  const publish = stage(p, "Publish");
  assert.equal(publish.work.kind, "single");
  const script = publish.work.kind === "single" ? publish.work.executor : null;
  assert.ok(script?.type === "script", "Publish runs a script");
  assert.ok(script.apply.trim() !== "" && script.reverse.trim() !== "");
  assert.equal(script.timeoutSecs, 60);
  assert.equal(publish.requireReport, false);
  assert.deepEqual(publish.postConditions, [{ deliverableKind: "artifact", nonEmpty: true, sections: [] }]);
  assert.deepEqual(publish.produces, ["artifact"]);
  assert.equal(publish.advanceOn, "executor_success");
  assert.equal(publish.effectiveWorkspaceProvider.type, "tmpdir");
});

test("S5: a preset file copied without its directory does not load, and names what is missing", async () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-preset-alone-")));
  const file = path.join(dir, "preset.yaml");
  fs.copyFileSync(path.join(RESEARCH, "preset.yaml"), file);
  await assert.rejects(
    () => loadPreset(file),
    (err: unknown) => {
      assert.ok(err instanceof PresetLoadError);
      const text = err.issues.map((i) => i.message).join("\n");
      assert.ok(text.includes(path.join(dir, "rosters", "gather")), text);
      assert.ok(text.includes(path.join(dir, "templates")), text);
      return true;
    },
  );
});

interface Manifest {
  name: string;
  version: string;
  runtime?: string;
  execution?: string;
  artifacts: { name: string; runtime: string; version?: string; capabilities?: { state?: { store?: unknown } }; gateway?: Record<string, unknown>; config?: Record<string, unknown> }[];
  capabilities: { env: { allow: string[] }; shell?: { allow: string[]; interpreter_runtime?: unknown }; network?: { allow: string[] } };
  inference: { transport: string; driver: { artifact: string } };
  context: { record_store: string };
  lifecycle?: unknown;
}

const ONE_SEGMENT = /^[a-z0-9][a-z0-9_-]*$/;
const FILE_TOOLS = [DEFAULT_ARTIFACTS.toolRead, DEFAULT_ARTIFACTS.toolWrite, DEFAULT_ARTIFACTS.toolEdit, DEFAULT_ARTIFACTS.toolFind];
const BRIEFING_TEMPLATES = [path.join(RESEARCH, "templates", "briefing.md")];

test("S6: every capsule builds and runs on registry artifacts: driver-claude-code 0.11.0, tool-report 0.9.0, the four file tools 0.5.0, one-segment stores", () => {
  for (const file of MANIFESTS) {
    const m = parseYaml(fs.readFileSync(file, "utf8")) as Manifest;
    assert.match(m.name, /^transit-[a-z]+-agent$/, `${file}: \`mur build\` refuses a scoped name`);
    assert.equal(m.version, "0.1.0", file);
    assert.equal(m.runtime, "capsule", file);
    assert.equal(m.execution, "static", file);
    const driver = m.artifacts.find((a) => a.name === "murmur/driver-claude-code");
    assert.deepEqual(driver, { name: "murmur/driver-claude-code", runtime: "driver", version: "0.11.0" }, file);
    assert.equal(m.inference.transport, "process", file);
    assert.equal(m.inference.driver.artifact, "murmur/driver-claude-code", file);
    const reports = m.artifacts.filter((a) => a.name.endsWith("/tool-report"));
    assert.equal(reports.length, 1, file);
    assert.equal(reports[0].name, "murmur/tool-report", file);
    assert.equal(reports[0].version, "0.9.0", file);
    assert.match(String(reports[0].capabilities?.state?.store), ONE_SEGMENT, file);
    for (const tool of FILE_TOOLS) {
      assert.deepEqual(
        m.artifacts.find((a) => a.name === tool),
        { name: tool, runtime: "tool", version: "0.5.0" },
        `${file}: ${tool}`,
      );
    }
    assert.ok(!m.artifacts.some((a) => a.name === RETIRED_FILE_TOOL), `${file} declares ${RETIRED_FILE_TOOL}`);
    assert.deepEqual(m.artifacts.filter((a) => a.name.startsWith("local/")).map((a) => a.name), [], `${file}: every artifact comes from the registry`);
    assert.equal(m.capabilities.shell?.interpreter_runtime, undefined, `${file}: mur grants the trust store to networked shell tools`);
    assert.match(m.context.record_store, ONE_SEGMENT, file);
    assert.ok(m.capabilities.env.allow.includes("HOME") && m.capabilities.env.allow.includes("PATH"), file);
    assert.equal(m.lifecycle, undefined, `${file}: each run starts from its briefing alone`);
  }
  const research = parseYaml(fs.readFileSync(MANIFESTS[0], "utf8")) as Manifest;
  assert.deepEqual(research.capabilities.shell?.allow, ["curl"]);
  assert.deepEqual(research.capabilities.network?.allow, ["api.anthropic.com", "en.wikipedia.org", "export.arxiv.org"]);
});

test("S6: the shipped-presets how-to installs exactly what the shipped capsules pin", () => {
  const howTo = path.resolve(PRESETS, "..", "docs", "content", "how-to", "shipped-presets.md");
  const lines = fs.readFileSync(howTo, "utf8").split("\n");
  const pinned = new Set<string>();
  for (const file of MANIFESTS) {
    const m = parseYaml(fs.readFileSync(file, "utf8")) as Manifest;
    for (const a of m.artifacts) {
      const line = `mur install -g ${a.name}@${a.version}`;
      pinned.add(line);
      assert.ok(lines.includes(line), `${howTo} has no line "${line}", which ${file} pins`);
    }
  }
  const installs = lines.filter((l) => /^mur install -g murmur\/[^@\s]+@\S+$/.test(l.trim()));
  assert.ok(installs.length > 0, `${howTo} installs nothing`);
  for (const line of installs) assert.ok(pinned.has(line.trim()), `${howTo}: "${line}" names a version no shipped capsule pins`);
});

test("S6: every template and briefing teaches the four file tools by name, and none of the retired editor's operations", () => {
  for (const file of BRIEFING_TEMPLATES) {
    const text = fs.readFileSync(file, "utf8");
    for (const tool of FILE_TOOLS.map(toolNameOf)) assert.ok(text.includes(`\`${tool}\``), `${file} names ${tool}`);
    for (const stale of ["write_file", "dest_path", toolNameOf(RETIRED_FILE_TOOL)]) {
      assert.ok(!text.includes(stale), `${file} names ${stale}`);
    }
  }
});

function presetFiles(): string[] {
  const walk = (dir: string): string[] =>
    fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]));
  return walk(PRESETS);
}

test("S6: no file under presets/ holds a GitHub token", () => {
  const files = presetFiles();
  assert.ok(files.length >= 15);
  for (const file of files) {
    assert.doesNotMatch(fs.readFileSync(file, "utf8"), /gh[pousr]_[A-Za-z0-9]{20,}|github_pat_/, file);
  }
});

test("S6: no file under presets/ names nexus-tool-github, its token, the old card branch, git init or a local tool build", () => {
  // `transit/card-<n>` is the branch the presets used before Transit made the clone, and
  // `.transit/card-<n>/` the documents' folder before it moved to `.nexus/transit/docs/`;
  // `docs/transit/card-file-format.md` remains.
  const stale = [/nexus-tool-github/, /NEXUS_GITHUB_TOKEN/, /(?<![./])transit\/card-/, /(?<![\w/])\.transit\/card-/, /git init/, /local\/tool-/];
  for (const file of presetFiles()) {
    const text = fs.readFileSync(file, "utf8");
    for (const pattern of stale) assert.doesNotMatch(text, pattern, file);
  }
});

test("S10: the coding pipeline's check exits 0 on a merge, 1 while open, 2 when closed or absent, 3 when gh fails", async () => {
  const command = stage(await load(path.join(CODING, "preset.yaml")), "Test").confirmCheck!.command;
  const gh = makeGhStub();
  const run = hostConfirmCheckRunner();
  const cardId = "crd_019a00000001700080000000000000c1";
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-check-cwd-")));
  const check = async (lines: string[], code = 0) => {
    gh.answer(lines, code);
    return run({ command, cwd, env: { ...process.env, PATH: `${gh.dir}:${process.env.PATH}`, card_id: cardId }, timeoutSecs: 30 });
  };
  const url = "https://github.com/owner/name/pull/7";

  const merged = await check([`MERGED ${url}`]);
  assert.deepEqual([merged.exitCode, merged.stdout], [0, `merged: ${url}\n`]);
  assert.equal((await check([`OPEN ${url}`])).exitCode, 1);
  const closed = await check([`CLOSED ${url}`]);
  assert.equal(closed.exitCode, 2);
  assert.equal(closed.stderr, `closed without merging: ${url}\n`);
  const twice = await check(["CLOSED https://github.com/owner/name/pull/6", `MERGED ${url}`]);
  assert.deepEqual([twice.exitCode, twice.stdout], [0, `merged: ${url}\n`]);
  const reopened = await check(["CLOSED https://github.com/owner/name/pull/6", `OPEN ${url}`]);
  assert.equal(reopened.exitCode, 1, "an open one after a closed one is not yet");
  const none = await check([]);
  assert.equal(none.exitCode, 2);
  assert.equal(none.stderr, `no pull request has head transit/${cardId} in owner/name\n`);
  for (const code of [1, 4]) {
    const failed = await check([], code);
    assert.equal(failed.exitCode, 3, `gh exit ${code} is a failure, never "not yet"`);
  }
  const noGh = await run({ command, cwd, env: { ...process.env, PATH: "/nonexistent", card_id: cardId }, timeoutSecs: 30 });
  assert.equal(noGh.exitCode, 3, "no gh on PATH is a failure too");

  const calls = gh.calls();
  assert.equal(calls.length, 8);
  for (const args of calls) {
    assert.deepEqual(args.slice(0, 2), ["pr", "list"]);
    const after = (flag: string) => args[args.indexOf(flag) + 1];
    assert.equal(after("--repo"), "owner/name");
    assert.equal(after("--head"), `transit/${cardId}`);
    assert.equal(after("--state"), "all");
  }
});

test("release_workspace: the coding pipeline's Done gives the card's clone back, and no other stage does; so does the VM board's Done", async () => {
  const coding = await load(path.join(CODING, "preset.yaml"));
  assert.deepEqual(coding.stages.filter((s) => s.releaseWorkspace).map((s) => s.name), ["Done"]);
  // The fixture is the manual's preset file and its roster; its capsule and templates are stubbed beside a copy.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-vm-preset-"));
  fs.copyFileSync(path.join(FIXTURES, "vm-murmur-coding", "preset.yaml"), path.join(dir, "preset.yaml"));
  fs.cpSync(path.join(FIXTURES, "vm-murmur-coding", "rosters"), path.join(dir, "rosters"), { recursive: true });
  fs.mkdirSync(path.join(dir, "capsules", "murmur-coder"), { recursive: true });
  fs.copyFileSync(path.join(CODING, "capsules", "coding-agent", "murmur.yaml"), path.join(dir, "capsules", "murmur-coder", "murmur.yaml"));
  fs.mkdirSync(path.join(dir, "templates"));
  for (const t of ["design", "work", "review", "test"]) fs.writeFileSync(path.join(dir, "templates", `${t}.md`), `${t}\n`);
  const vm = await load(path.join(dir, "preset.yaml"));
  fs.rmSync(dir, { recursive: true, force: true });
  assert.deepEqual(vm.stages.filter((s) => s.releaseWorkspace).map((s) => s.name), ["Done"]);
  const research = await load(path.join(RESEARCH, "preset.yaml"));
  assert.deepEqual(research.stages.filter((s) => s.releaseWorkspace), []);
});

test("S11 (a6fd1190): research Publish attaches its published file as an artifact through $TRANSIT_DELIVERABLES", async () => {
  const p = await load(path.join(RESEARCH, "preset.yaml"));
  const publish = stage(p, "Publish");
  const script = publish.work.kind === "single" ? publish.work.executor : null;
  assert.ok(script?.type === "script", "Publish runs a script");
  const ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-publish-ws-")));
  fs.mkdirSync(path.join(ws, "synthesis"));
  fs.writeFileSync(path.join(ws, "synthesis", "card-7.md"), "# Answer\n\nYes.\n");
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-publish-out-")), "run.deliverables");
  fs.writeFileSync(file, "", { mode: 0o600 });
  const env = scriptEnv(
    { cardId: "crd_7", number: 7, title: "Hand check", stage: "Publish", epic: null },
    [{ name: "question", type: "text", value: "q" }],
    ws,
    process.env,
    file,
  );
  const run = await spawnScript({ script: script.apply, cwd: ws, env, timeoutMs: 30_000, outputFile: null });
  const end = await run.ended;
  assert.equal(end.exitCode, 0, end.stderr);
  assert.match(fs.readFileSync(path.join(ws, "published", "card-7.md"), "utf8"), /^# Hand check\n\n\*\*Question:\*\* q\n\n# Answer/);
  const read = await readScriptDeliverables(file, {
    kinds: p.deliverableKinds.map((k) => k.name),
    produces: publish.produces,
    stage: "Publish",
    workspace: ws,
  });
  assert.deepEqual(read, { ok: true, deliverables: [{ kind: "artifact", uri: "published/card-7.md", name: "card-7.md" }] });
});

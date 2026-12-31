// b5adc4e3: `nexus transit preset pack <source> [--out <dir>]`. S1 a package packs into one
// archive, the same bytes each time, holding the generated murmur.yaml and murmur-summary.json,
// package.yaml and every package file. S4 a package that cannot be one artifact is refused with
// the problem's file and field, and nothing is written. S5 the shipped rust preset packs, and
// the research preset is refused.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";

import { parse as parseYaml } from "yaml";

import { runTransitCli } from "../src/transit/cli.js";
import type { TransitCliIo } from "../src/transit/command.js";
import { readZip } from "../src/transit/presetPackage/zip.js";
import { installMurStub } from "./support/murStub.js";

const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-preset-pack-test-")));
after(() => fs.rmSync(TMP, { recursive: true, force: true }));
const REPO = path.resolve(import.meta.dirname, "..");
let counter = 0;

function freshDir(name: string): string {
  const dir = path.join(TMP, `${name}-${++counter}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

type FileSpec = string | { text: string; mode: number };

/** A package folder holding `files` (path → text, or text and mode). */
function makePackage(files: Record<string, FileSpec>, name = "pkg"): string {
  const dir = freshDir(name);
  for (const [rel, spec] of Object.entries(files)) {
    const file = path.join(dir, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof spec === "string" ? spec : spec.text);
    if (typeof spec !== "string") fs.chmodSync(file, spec.mode);
  }
  return dir;
}

async function cli(argv: string[], io: Partial<TransitCliIo> = {}): Promise<{ code: number; out: string; err: string }> {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let out = "";
  let err = "";
  stdout.on("data", (c) => (out += c));
  stderr.on("data", (c) => (err += c));
  const code = await runTransitCli(argv, { cwd: TMP, stdout, stderr, interactive: false, hostName: "test-host", ...io });
  return { code, out, err };
}

const PRESET = `version: 2
name: "Demo"
stages:
  - name: Backlog
    executor: null
    advance_on: manual
  - name: Work
    executor:
      type: roster
      roster: { path: rosters/agent }
      template: templates/briefing.md
    advance_on: executor_success
  - name: Ship
    executor:
      type: script
      purpose: Says go
      apply: "sh scripts/go.sh"
      reverse: "true"
      timeout_secs: 60
    advance_on: executor_success
  - name: Done
    executor: null
    advance_on: manual
`;

const MANIFEST = `name: agent
version: "0.1.0"
runtime: capsule
artifacts:
  - name: murmur/tool-github
    runtime: tool
    version: "0.6.0"
capabilities:
  resources:
    cgroup_memory_bytes: "{{ param.mem }}"
`;

const LOCK = "lock_version: 3\nartifacts:\n  - name: murmur/tool-github\n    resolved_version: 0.6.0\n    sha256:\n      any: 5555555555555555555555555555555555555555555555555555555555555555\n";

const ROSTER = "roster_version: 1\nmembers:\n  - name: lead\n    source: ../../capsules/agent\n    entry: true\n";

const PACKAGE = `format: 1
name: preset-demo
version: "1.2.0"
requires: { mur: ">=0.18.0" }
parameters:
  - name: mem
    type: integer
    question: "Memory?"
    default: 1073741824
`;

/** S1's package; `over` replaces or adds files. */
function demo(over: Record<string, FileSpec> = {}): Record<string, FileSpec> {
  return {
    "package.yaml": PACKAGE,
    "preset.yaml": PRESET,
    "rosters/agent/roster.yaml": ROSTER,
    "capsules/agent/murmur.yaml": MANIFEST,
    "capsules/agent/murmur.lock": LOCK,
    "templates/briefing.md": "# Briefing\n\n{{ card }}\n",
    "scripts/go.sh": { text: "#!/bin/sh\necho go\n", mode: 0o755 },
    ...over,
  };
}

test("S1: a package packs into one archive, byte for byte the same each time", async () => {
  const pkg = makePackage(demo());
  const outA = freshDir("out");
  const outB = freshDir("out");
  const a = await cli(["preset", "pack", pkg, "--out", outA]);
  const b = await cli(["preset", "pack", pkg, "--out", outB]);
  for (const r of [a, b]) {
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /preset-demo-1\.2\.0\.mur\.zip/);
  }
  const zipA = path.join(outA, "preset-demo-1.2.0.mur.zip");
  const bytes = fs.readFileSync(zipA);
  assert.deepEqual(bytes, fs.readFileSync(path.join(outB, "preset-demo-1.2.0.mur.zip")), "the two archives are byte-identical");
  assert.deepEqual(fs.readdirSync(outA), ["preset-demo-1.2.0.mur.zip"], "nothing else is written");

  const lines = a.out.trimEnd().split("\n");
  assert.equal(lines[0], "packed preset-demo 1.2.0");
  assert.equal(lines[1], `  ${zipA}`);
  assert.match(lines[2], /^ {2}sha256:[0-9a-f]{64} {2}9 files$/);

  const read = readZip(bytes);
  assert.ok(read.ok);
  assert.deepEqual(
    read.entries.map((e) => e.name),
    [
      "capsules/agent/murmur.lock",
      "capsules/agent/murmur.yaml",
      "murmur-summary.json",
      "murmur.yaml",
      "package.yaml",
      "preset.yaml",
      "rosters/agent/roster.yaml",
      "scripts/go.sh",
      "templates/briefing.md",
    ],
  );
  assert.deepEqual(read.entries.filter((e) => e.executable).map((e) => e.name), ["scripts/go.sh"]);
  const entry = (name: string) => read.entries.find((e) => e.name === name)!.bytes.toString("utf8");
  assert.deepEqual(parseYaml(entry("murmur.yaml")), { name: "preset-demo", version: "1.2.0", runtime: "preset", requires: { mur: "0.18.0" } });
  assert.equal(entry("package.yaml"), PACKAGE);
  assert.equal(entry("capsules/agent/murmur.yaml"), MANIFEST, "templates stay unfilled");
  const summary = JSON.parse(entry("murmur-summary.json"));
  assert.deepEqual(summary.scripts, [{ stage: "Ship", track: null, apply: "sh scripts/go.sh", reverse: "true", timeout_secs: 60, purpose: "Says go", templated: [], templated_parameters: {} }]);
  assert.deepEqual(
    summary.stages.map((s: { name: string; kind: string; roster: string | null; script: number | null }) => [s.name, s.kind, s.roster, s.script]),
    [
      ["Backlog", "person", null, null],
      ["Work", "roster", "rosters/agent", null],
      ["Ship", "script", null, 0],
      ["Done", "resting", null, null],
    ],
  );
});

test("S1: --out defaults to the current folder; an archive, a store reference or a missing --out is a usage error", async () => {
  const pkg = makePackage(demo());
  const cwd = freshDir("cwd");
  const r = await cli(["preset", "pack", pkg], { cwd });
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(fs.readdirSync(cwd), ["preset-demo-1.2.0.mur.zip"]);
  assert.equal((await cli(["preset", "pack", path.join(cwd, "preset-demo-1.2.0.mur.zip")])).code, 2);
  assert.equal((await cli(["preset", "pack", "local/preset-demo@1.2.0"])).code, 2);
  assert.equal((await cli(["preset", "pack", pkg, "--out", path.join(TMP, "no-such-folder")])).code, 2);
  assert.equal((await cli(["preset", "pack"])).code, 2);
  const unknown = await cli(["preset", "nope"]);
  assert.equal(unknown.code, 2);
  assert.match(unknown.err, /subcommands: install, verify, needs, pack/);
});

const BROKEN: { what: string; files: Record<string, FileSpec>; problem: RegExp }[] = [
  { what: "a name without preset-", files: demo({ "package.yaml": PACKAGE.replace("preset-demo", "demo") }), problem: /package\.yaml: name: demo does not start with preset-/ },
  { what: "a root murmur.yaml", files: demo({ "murmur.yaml": "name: x\n" }), problem: /murmur\.yaml: the package holds a root murmur\.yaml/ },
  {
    what: "a member without murmur.lock",
    files: (() => {
      const f = demo();
      delete f["capsules/agent/murmur.lock"];
      return f;
    })(),
    problem: /rosters\/agent\/roster\.yaml: member lead: the package holds no capsules\/agent\/murmur\.lock/,
  },
  {
    what: "a lock missing an artifact",
    files: demo({ "capsules/agent/murmur.lock": "lock_version: 3\nartifacts: []\n" }),
    problem: /capsules\/agent\/murmur\.lock: artifacts: pins no 'murmur\/tool-github', which capsules\/agent\/murmur\.yaml artifacts\[0\] names/,
  },
  {
    what: "a lock with another resolved_version",
    files: demo({ "capsules/agent/murmur.lock": LOCK.replace("resolved_version: 0.6.0", "resolved_version: 0.5.0") }),
    problem: /capsules\/agent\/murmur\.lock: murmur\/tool-github: resolved_version 0\.5\.0 is not the version 0\.6\.0 that capsules\/agent\/murmur\.yaml artifacts\[0\]\.version names/,
  },
  {
    what: "a templated artifact version",
    files: demo({ "capsules/agent/murmur.yaml": MANIFEST.replace('version: "0.6.0"', 'version: "{{ param.mem }}"') }),
    problem: /capsules\/agent\/murmur\.yaml: artifacts\[0\]\.version: holds a template/,
  },
  {
    what: "a templated member version",
    files: demo({
      "rosters/agent/roster.yaml": `${ROSTER}  - name: helper\n    capsule: ana/helper\n    version: "{{ param.mem }}"\n`,
    }),
    problem: /rosters\/agent\/roster\.yaml: members\[1\]\.version: holds a template/,
  },
  {
    what: "a source templated by a text setting",
    files: demo({
      "package.yaml": `${PACKAGE}  - name: set\n    type: text\n    question: "Which set?"\n    default: agent\n`,
      "rosters/agent/roster.yaml": ROSTER.replace("capsules/agent", "capsules/{{ param.set }}"),
    }),
    problem: /rosters\/agent\/roster\.yaml: members\[0\]\.source: set is used in a roster source path, so it must declare its values: make it a select/,
  },
  {
    what: "a source out of the package",
    files: demo({ "rosters/agent/roster.yaml": ROSTER.replace("../../capsules/agent", "../../../elsewhere") }),
    problem: /rosters\/agent\/roster\.yaml: member lead: source \.\.\/\.\.\/\.\.\/elsewhere lies outside the package/,
  },
  {
    what: "an environment variable no credential declares",
    files: demo({ "capsules/agent/murmur.yaml": MANIFEST.replace('version: "0.6.0"', 'version: "0.6.0"\n    gateway: { endpoint: "https://x", api_key: "${SOME_KEY}" }') }),
    problem: /capsules\/agent\/murmur\.yaml: \/artifacts\/0\/gateway\/api_key: \$\{SOME_KEY\} is read from the environment/,
  },
  {
    what: "a templated roster path",
    files: demo({
      "package.yaml": `${PACKAGE}  - name: which\n    type: select\n    question: "Which roster?"\n    options: [agent]\n    default: agent\n`,
      "preset.yaml": PRESET.replace("{ path: rosters/agent }", "{ path: \"rosters/{{ param.which }}\" }"),
    }),
    problem: /preset\.yaml: stages\[1\]\.executor\.roster\.path: holds a template/,
  },
];

for (const { what, files, problem } of BROKEN) {
  test(`S4: ${what} is refused with its file and field, and nothing is written`, async () => {
    const pkg = makePackage(files);
    const out = freshDir("out");
    const r = await cli(["preset", "pack", pkg, "--out", out]);
    assert.equal(r.code, 1, `${r.out}\n${r.err}`);
    assert.match(r.err, problem);
    assert.match(r.err, /^nexus transit preset pack: /);
    assert.match(r.err, /nothing was written/);
    assert.equal(r.out, "");
    assert.deepEqual(fs.readdirSync(out), [], "--out is still empty");
  });
}

test("S5: the shipped rust preset packs, with every roster, variant, script and credential in its summary", async () => {
  const pkg = path.join(REPO, "presets", "transit", "preset-runtime-rust-sdlc");
  const out = freshDir("out");
  const r = await cli(["preset", "pack", pkg, "--out", out]);
  assert.equal(r.code, 0, r.err);
  const version = fs.readFileSync(path.join(pkg, "VERSION"), "utf8").trim();
  assert.equal(version, "0.34.5");
  const zip = path.join(out, `preset-runtime-rust-sdlc-${version}.mur.zip`);
  assert.match(r.out, new RegExp(zip.replaceAll(".", "\\.")));
  const read = readZip(fs.readFileSync(zip));
  assert.ok(read.ok);
  // The proving kit is beside the package folder, so the archive holds none of it.
  const names = read.entries.map((e) => e.name);
  const kit = `${pkg}.proving`;
  const kitFiles = (fs.readdirSync(kit, { recursive: true, withFileTypes: true }) as fs.Dirent[])
    .filter((e) => e.isFile())
    .map((e) => path.relative(kit, path.join(e.parentPath, e.name)).split(path.sep).join("/"));
  assert.ok(kitFiles.includes("check-manifests.sh"));
  assert.deepEqual(names.filter((n) => n.startsWith("proving/")), []);
  assert.deepEqual(names.filter((n) => n.endsWith("check-manifests.sh") || n.includes("manifest-differences")), []);
  assert.deepEqual(names.filter((n) => kitFiles.includes(n)), []);
  const doc = JSON.parse(read.entries.find((e) => e.name === "murmur-summary.json")!.bytes.toString("utf8"));
  assert.ok(!doc.settings.some((x: { name: string }) => x.name === "proving"));
  assert.deepEqual(
    doc.conditional_files.map((x: { path: string }) => x.path),
    ["capsules/set1-process/", "capsules/set2-http/"],
  );
  assert.deepEqual(
    doc.rosters.map((x: { path: string }) => x.path),
    ["rosters/build", "rosters/plan", "rosters/review-careful", "rosters/review-standard", "rosters/verify"],
  );
  for (const roster of doc.rosters) {
    assert.deepEqual(
      roster.variants.map((v: { when: unknown }) => v.when),
      [{ transport: "set1-process" }, { transport: "set2-http" }],
      roster.path,
    );
  }
  assert.deepEqual(
    doc.script_capsules.map((c: { manifest: string }) => c.manifest),
    [],
  );
  const preset = parseYaml(fs.readFileSync(path.join(pkg, "preset.yaml"), "utf8")) as { stages: { name: string; executor?: { type?: string }; tracks?: { name: string; executor?: { type?: string } }[] }[] };
  const scripts = preset.stages.flatMap((s) => [
    ...(s.executor?.type === "script" ? [{ stage: s.name, track: null }] : []),
    ...(s.tracks ?? []).filter((t) => t.executor?.type === "script").map((t) => ({ stage: s.name, track: t.name })),
  ]);
  assert.ok(scripts.length > 0);
  assert.deepEqual(
    doc.scripts.map((s: { stage: string; track: string | null }) => ({ stage: s.stage, track: s.track })),
    scripts,
  );
  for (const s of doc.scripts) assert.ok(s.purpose.length > 0 && s.purpose.length <= 120, s.stage);
  // The stages of preset.yaml in order, each reference resolving, and every roster and script referred to.
  type Ref = { name: string; kind: string; roster: string | null; script: number | null };
  const stages = doc.stages as (Ref & { tracks: (Ref & { default: boolean })[] })[];
  assert.deepEqual(stages.map((s) => s.name), preset.stages.map((s) => s.name));
  assert.deepEqual(
    stages.map((s) => s.kind),
    ["person", "roster", "script", "script", "roster", "roster", "person", "script", "roster", "merge_queue", "script", "resting"],
  );
  const refs = stages.flatMap((s) => [s, ...s.tracks]);
  assert.deepEqual([...new Set(refs.flatMap((r) => (r.roster === null ? [] : [r.roster])))].sort(), doc.rosters.map((r: { path: string }) => r.path));
  assert.deepEqual(refs.flatMap((r) => (r.script === null ? [] : [r.script])), doc.scripts.map((_: unknown, i: number) => i));
  assert.deepEqual(stages.find((s) => s.name === "Ship")!.tracks, []);
  assert.deepEqual(doc.merge_queues.map((q: { stage: string }) => q.stage), ["Ship"]);
  assert.deepEqual(doc.scripts[0].templated_parameters, { "/timeout_secs": ["route_timeout_secs"] });
  assert.deepEqual(
    doc.credentials.map((c: { name: string; when: unknown }) => ({ name: c.name, when: c.when })),
    [
      { name: "github", when: null },
      { name: "anthropic", when: { transport: "set2-http" } },
    ],
  );
});

test("S5: an install from the shipped rust preset's archive places no proving kit", async () => {
  const out = freshDir("out");
  const packed = await cli(["preset", "pack", path.join(REPO, "presets", "transit", "preset-runtime-rust-sdlc"), "--out", out]);
  assert.equal(packed.code, 0, packed.err);
  const archive = path.join(out, fs.readdirSync(out)[0]);
  const stub = installMurStub({ murVersion: "99.0.0" });
  after(() => stub.restore());
  const host = freshDir("host");
  fs.mkdirSync(path.join(host, "rustup", "toolchains"), { recursive: true });
  const project = freshDir("project");
  execFileSync("git", ["init", "-q", "-b", "main", project]);
  const sets = ["rustup_home", "cargo_home", "vendor_dir", "verify_dir"].flatMap((n) => ["--set", `${n}=${path.join(host, n === "rustup_home" ? "rustup" : n)}`]);
  const r = await cli(["preset", "install", archive, "--project", project, "--yes", "--no-install", ...sets], { presetInstall: { env: {}, home: host } });
  assert.equal(r.code, 0, `${r.out}\n${r.err}`);
  const transit = path.join(project, ".nexus", "transit");
  assert.ok(fs.existsSync(path.join(transit, "preset.yaml")));
  assert.equal(fs.existsSync(path.join(transit, "proving")), false);
});

test("S5: the research preset is refused for its name and each capsule folder without murmur.lock", async () => {
  const out = freshDir("out");
  const r = await cli(["preset", "pack", path.join(REPO, "presets", "transit", "research"), "--out", out]);
  assert.equal(r.code, 1, r.out);
  assert.match(r.err, /package\.yaml: name: research does not start with preset-/);
  for (const capsule of ["editor-agent", "research-agent", "writer-agent"]) assert.match(r.err, new RegExp(`the package holds no capsules/${capsule}/murmur\\.lock`));
  assert.deepEqual(fs.readdirSync(out), []);
});

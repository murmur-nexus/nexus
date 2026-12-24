// 08b8803f: `nexus transit preset needs`. S1 to S3 read nexus's own preset library; the rest
// build packages in temporary folders. Nothing here needs mur: the command starts no process,
// and the installs of S5, S7 and S10 pin no artifact. Every model stage binds a roster folder
//; a capsule of the package is a one member roster whose member is its `source:`.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";

import { parse } from "yaml";

import { runTransitCli } from "../src/transit/cli.js";
import { TRANSIT_USAGE, TRANSIT_USAGE_HINT } from "../src/transit/usage.js";
import type { TransitCliIo } from "../src/transit/command.js";
import { defaultPresetLibrary, NEEDS_SCHEMA, presetNeeds, readPackage, REQUIRED_VERSION, type PresetNeedsDocument } from "../src/transit/presetPackage/index.js";
import { installMurStub } from "./support/murStub.js";
import { ROSTER_LEAD_FOLDER_MUR } from "../src/transit/run/murCheck.js";

const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-preset-needs-test-")));
const ORIGINAL_HOME = process.env.HOME;
process.env.HOME = path.join(TMP, "home");
fs.mkdirSync(process.env.HOME);
// An install of a package that binds a roster asks mur for its version (requires.mur).
const stub = installMurStub({ murVersion: ROSTER_LEAD_FOLDER_MUR });
after(() => {
  stub.restore();
  process.env.HOME = ORIGINAL_HOME;
  fs.rmSync(TMP, { recursive: true, force: true });
});

const SHIPPED = defaultPresetLibrary()!;
const PREFIX = "nexus transit preset needs: ";
/** A library that holds one package, `demo` 1.0.0. */
const LIBRARY = path.join(TMP, "library");

let counter = 0;
function freshDir(name: string): string {
  const dir = path.join(TMP, `${name}-${++counter}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function writeFiles(dir: string, files: Record<string, string>): string {
  for (const [rel, text] of Object.entries(files)) {
    const file = path.join(dir, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  }
  return dir;
}

interface Ran {
  code: number;
  out: string;
  err: string;
}

async function cli(argv: string[], io: Partial<TransitCliIo> = {}): Promise<Ran> {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let out = "";
  let err = "";
  stdout.on("data", (c) => (out += c));
  stderr.on("data", (c) => (err += c));
  const code = await runTransitCli(argv, {
    cwd: TMP,
    stdout,
    stderr,
    interactive: false,
    hostName: "test-host",
    presetLibrary: LIBRARY,
    presetInstall: { run: async () => ({ exit: 0, stdout: "", stderr: "" }) },
    ...io,
  });
  return { code, out, err };
}

/** The document `needs` prints for `source`; asserts exit 0, one stdout line and an empty stderr. */
async function needs(source: string, args: string[] = [], io: Partial<TransitCliIo> = {}): Promise<PresetNeedsDocument> {
  const r = await cli(["preset", "needs", source, ...args, "--json"], io);
  assert.equal(r.err, "");
  assert.equal(r.code, 0);
  assert.match(r.out, /^[^\n]+\n$/, "one line");
  return JSON.parse(r.out) as PresetNeedsDocument;
}

/** The stderr lines of a refusal, without the prefix; asserts exit 1 and an empty stdout. */
async function refusal(source: string, args: string[] = [], io: Partial<TransitCliIo> = {}): Promise<string[]> {
  const r = await cli(["preset", "needs", source, ...args, "--json"], io);
  assert.equal(r.out, "");
  assert.equal(r.code, 1, r.err);
  const lines = r.err.trimEnd().split("\n");
  for (const l of lines) assert.ok(l.startsWith(PREFIX), l);
  return lines.map((l) => l.slice(PREFIX.length));
}

function manifests(doc: PresetNeedsDocument): (string | null)[] {
  return doc.capsules.map((c) => c.manifest ?? c.installed);
}

function preset(...executors: string[]): string {
  const stages = executors.map((e, i) => `  - name: Work${i + 1}\n    executor:\n${e.replace(/^/gm, "      ")}\n    advance_on: executor_success\n`);
  return `version: 2
name: "Demo"
stages:
  - name: Backlog
    executor: null
    advance_on: manual
${stages.join("")}  - name: Done
    executor: null
    advance_on: manual
`;
}

function roster(ref: string): string {
  return `type: roster\nroster: ${ref}\ntemplate: templates/briefing.md`;
}

/** A package that binds a roster asks for the mur whose `mur run --roster` takes --workdir and --context. */
const ROSTER_REQUIRES = `requires: { mur: ">=${ROSTER_LEAD_FOLDER_MUR}" }\n`;

/** package.yaml with `rest` from its line 4, and `requires` after it. */
function packageYaml(rest = "", requires = ROSTER_REQUIRES): string {
  return `format: 1\nname: demo\nversion: "1.0.0"\n${rest}${requires}`;
}

/** A roster.yaml with one `source:` member, `lead`, the entry. */
function oneMember(source: string): string {
  return `roster_version: 1\nmembers:\n  - name: lead\n    source: ${source}\n    entry: true\n`;
}

/** For each name, the roster `rosters/<name>` whose one member is `capsules/<name>`. */
function capsuleRosters(...names: string[]): Record<string, string> {
  return Object.fromEntries(names.map((n) => [`rosters/${n}/roster.yaml`, oneMember(`../../capsules/${n}`)]));
}

/** A roster.yaml with one installed member, `lead`, the entry. */
function installedMember(capsule: string, version: string): string {
  return `roster_version: 1\nmembers:\n  - { name: lead, capsule: ${capsule}, version: ${version}, entry: true }\n`;
}

const TEXT = (name: string, more = ""): string => `  - { name: ${name}, type: text, question: "${name}?"${more} }\n`;
const PLAIN = 'name: agent\nversion: "0.1.0"\nruntime: capsule\n';
const TEMPLATE = { "templates/briefing.md": "# Briefing\n\n{{ card }}\n" };

/** A package whose one stage runs `rosters/agent`, whose one member is `capsules/agent`, with `files` on top. */
function makePackage(files: Record<string, string> = {}): string {
  return writeFiles(freshDir("pkg"), {
    "package.yaml": packageYaml(),
    "preset.yaml": preset(roster("{ path: rosters/agent }")),
    ...capsuleRosters("agent"),
    "capsules/agent/murmur.yaml": PLAIN,
    ...TEMPLATE,
    ...files,
  });
}

writeFiles(path.join(LIBRARY, "demo"), {
  "package.yaml": packageYaml(),
  "preset.yaml": preset(roster("{ path: rosters/agent }")),
  ...capsuleRosters("agent"),
  "capsules/agent/murmur.yaml": PLAIN,
  ...TEMPLATE,
});

const ROLES = ["planner", "builder", "reviewer", "verifier", "shipper"];

/** The `capabilities.env.allow` of a manifest in a package folder. */
function allowed(dir: string, rel: string): string[] {
  return (parse(fs.readFileSync(path.join(dir, rel), "utf8")) as { capabilities?: { env?: { allow?: string[] } } }).capabilities?.env?.allow ?? [];
}

test("S1: preset-runtime-rust-sdlc from nexus's own library", async () => {
  const dir = path.join(SHIPPED, "preset-runtime-rust-sdlc");
  const pkg = readPackage(dir);
  const io = { presetLibrary: undefined };
  const doc = await needs("preset-runtime-rust-sdlc", [], io);
  assert.deepEqual(Object.keys(doc), ["schema", "package", "capsules", "reach", "credentials", "harnessLogins", "systemPackages", "requires", "unresolved", "firstInstall"]);
  assert.equal(doc.schema, NEEDS_SCHEMA);
  assert.equal(NEEDS_SCHEMA, 4);
  assert.deepEqual(doc.systemPackages, []);
  assert.deepEqual(doc.package, { name: "preset-runtime-rust-sdlc", version: pkg.version });
  const set1 = ROLES.map((r) => `capsules/set1-process/${r}/murmur.yaml`);
  assert.deepEqual(manifests(doc), [...set1, "capsules/github/murmur.yaml"]);
  for (const c of doc.capsules.slice(0, 5)) {
    assert.equal(c.driver?.artifact, "murmur/driver-claude-code");
    assert.match(c.driver?.version ?? "", /^\d+\.\d+\.\d+$/);
  }
  assert.deepEqual(doc.capsules[5], { manifest: "capsules/github/murmur.yaml", installed: null, driver: null });
  assert.deepEqual(doc.credentials, [{ name: "GITHUB_TOKEN", declaredAs: ["github"], manifests: ["capsules/set1-process/shipper/murmur.yaml", "capsules/github/murmur.yaml"] }]);
  assert.deepEqual(doc.harnessLogins, [
    {
      driver: "murmur/driver-claude-code",
      harness: "claude-code",
      tokenVariable: "CLAUDE_CODE_OAUTH_TOKEN",
      tokenNotAllowedIn: set1.filter((rel) => !allowed(dir, rel).includes("CLAUDE_CODE_OAUTH_TOKEN")),
    },
  ]);
  assert.match(doc.requires.mur ?? "", REQUIRED_VERSION);
  assert.match(doc.requires.nexus ?? "", REQUIRED_VERSION);
  assert.deepEqual(doc.requires, pkg.requires, "as package.yaml declares them");
  assert.deepEqual(doc.unresolved, []);
  assert.deepEqual(doc.firstInstall, [
    {
      parameter: "rustup_home",
      reason: "it must be a folder that exists and holds toolchains/; the default is $RUSTUP_HOME, else ~/.rustup; give another with --set rustup_home=<path>",
    },
    {
      parameter: "github_repo",
      reason: "it has no default: an install takes it from the project's github.com origin, so it fails outside a clone; give it with --set github_repo=<value>",
    },
  ]);

  const bytes = (await cli(["preset", "needs", "preset-runtime-rust-sdlc", "--json"], io)).out;
  assert.equal((await cli(["preset", "needs", "preset-runtime-rust-sdlc", "--set", "transport=set1-process", "--json"], io)).out, bytes);
  assert.equal((await cli(["preset", "needs", `preset-runtime-rust-sdlc@${pkg.version}`, "--json"], io)).out, bytes);
  assert.equal((await cli(["preset", "needs", dir, "--json"], io)).out, bytes);
  const direct = presetNeeds(pkg, new Map());
  assert.ok(direct.ok);
  assert.equal(`${JSON.stringify(direct.document)}\n`, bytes);
});

test("S2: preset-runtime-rust-sdlc with the set2-http transport", async () => {
  const doc = await needs("preset-runtime-rust-sdlc", ["--set", "transport=set2-http"], { presetLibrary: undefined });
  const set2 = ROLES.map((r) => `capsules/set2-http/${r}/murmur.yaml`);
  assert.deepEqual(manifests(doc), [...set2, "capsules/github/murmur.yaml"]);
  for (const c of doc.capsules.slice(0, 5)) assert.equal(c.driver?.artifact, "murmur/driver-anthropic");
  assert.deepEqual(doc.credentials, [
    { name: "ANTHROPIC_API_KEY", declaredAs: ["anthropic"], manifests: set2 },
    { name: "GITHUB_TOKEN", declaredAs: ["github"], manifests: ["capsules/set2-http/shipper/murmur.yaml", "capsules/github/murmur.yaml"] },
  ]);
  assert.deepEqual(doc.harnessLogins, []);
  assert.deepEqual(doc.unresolved, []);
});

test("S3: a coding pipeline and research, packages with no package.yaml", async () => {
  const coding = await needs(path.join(import.meta.dirname, "fixtures", "transit", "presets", "coding-pipeline"), [], { presetLibrary: undefined });
  assert.deepEqual(coding.package, { name: "coding-pipeline", version: null });
  assert.deepEqual(manifests(coding), ["capsules/coding-agent/murmur.yaml"]);
  assert.deepEqual(coding.credentials, [{ name: "GITHUB_TOKEN", declaredAs: [], manifests: ["capsules/coding-agent/murmur.yaml"] }]);
  const research = await needs("research", [], { presetLibrary: undefined });
  assert.deepEqual(manifests(research), ["research", "writer", "editor"].map((r) => `capsules/${r}-agent/murmur.yaml`));
  assert.deepEqual(research.credentials, []);
});

test("requires is the versions package.yaml declares, as written, and compares none of them", async () => {
  const rows: [declared: string, expected: PresetNeedsDocument["requires"]][] = [
    ["", { mur: null, nexus: null }],
    ['requires: { mur: ">=99.0.0" }\n', { mur: ">=99.0.0", nexus: null }],
    ['requires: { nexus: ">=99.1.0" }\n', { mur: null, nexus: ">=99.1.0" }],
    ['requires: { nexus: ">=99.1.0", mur: ">=99.0.0" }\n', { mur: ">=99.0.0", nexus: ">=99.1.0" }],
  ];
  const calls = stub.calls().length;
  for (const [declared, expected] of rows) {
    const doc = await needs(makePackage({ "package.yaml": packageYaml(declared, "") }), [], { nexusVersion: "0.1.0" });
    assert.deepEqual(doc.requires, expected);
  }
  assert.equal(stub.calls().length, calls, "mur is not started");
  assert.deepEqual(await refusal(makePackage({ "package.yaml": packageYaml('requires: { mur: "99.0.0" }\n', "") })).then((l) => l.map((x) => x.replace(/^.*package\.yaml/, "package.yaml"))), [
    'package.yaml line 4: requires.mur: must be ">=" followed by MAJOR.MINOR.PATCH, quoted, such as ">=1.2.0", got "99.0.0"',
  ]);
});

test("S4: a parameter with no value that decides the document is unresolved, never guessed", async () => {
  process.env.NEEDS_SET = "a";
  try {
    const pkg = makePackage({
      "package.yaml": packageYaml(
        `parameters:\n${TEXT("unread")}${TEXT("extra", ", default_from: env:NEEDS_SET")}${TEXT("set", ", default_from: env:NEEDS_SET")}` +
          "conditional_files:\n  - path: capsules/agent/\n    when: { extra: a }\n",
      ),
      "preset.yaml": preset(roster("{ path: rosters/pick }"), roster("{ path: rosters/agent }")),
      "rosters/pick/roster.yaml": oneMember('"../../capsules/{{ param.set }}/agent"'),
      "capsules/a/agent/murmur.yaml": PLAIN,
      "capsules/agent/murmur.yaml": `${PLAIN}description: "{{ param.unread }}"\n`,
    });
    const open = await needs(pkg);
    // In package.yaml order; `unread` stands in a part the document does not read.
    assert.deepEqual(open.unresolved, ["extra", "set"]);
    assert.deepEqual(manifests(open), ["capsules/agent/murmur.yaml"], "the undecided file is listed, the unnamed one is not");
    const given = await needs(pkg, ["--set", "set=a"]);
    assert.deepEqual(given.unresolved, ["extra"]);
    assert.deepEqual(manifests(given), ["capsules/a/agent/murmur.yaml", "capsules/agent/murmur.yaml"]);
    assert.deepEqual((await needs(pkg, ["--set", "set=a", "--set", "extra=a"])).unresolved, []);
  } finally {
    delete process.env.NEEDS_SET;
  }
});

test("S4: a when parameter is unresolved only while its conditional_files entry is undecided", async () => {
  const pkg = makePackage({
    "package.yaml": packageYaml(
      `parameters:\n  - { name: on, type: boolean, question: "On?", default: false }\n${TEXT("kind")}` +
        "conditional_files:\n  - path: capsules/extra/\n    when: { on: true, kind: x }\nscript_capsules: [capsules/extra/murmur.yaml]\n",
    ),
    "capsules/extra/murmur.yaml": PLAIN,
  });
  const off = await needs(pkg);
  assert.deepEqual(manifests(off), ["capsules/agent/murmur.yaml"]);
  assert.deepEqual(off.unresolved, [], "the entry is left out whatever kind is");
  const on = await needs(pkg, ["--set", "on=true"]);
  assert.deepEqual(manifests(on), ["capsules/agent/murmur.yaml", "capsules/extra/murmur.yaml"]);
  assert.deepEqual(on.unresolved, ["kind"]);
});

test("S4: an executor's type, a track's roster, a roster member and a member's version are read for parameters too", async () => {
  const pkg = makePackage({
    "package.yaml": packageYaml(`parameters:\n${TEXT("kind")}${TEXT("lane")}${TEXT("member")}${TEXT("version")}`),
    "preset.yaml": `version: 2
name: "Demo"
stages:
  - name: One
    executor: { type: "{{ param.kind }}", roster: { path: rosters/agent }, template: templates/briefing.md }
    advance_on: executor_success
  - name: Two
    mode: branch
    tracks:
      - name: left
        executor: { type: roster, roster: { path: "rosters/{{ param.lane }}" }, template: templates/briefing.md }
      - name: right
        executor: { type: roster, roster: { path: rosters/panel }, template: templates/briefing.md }
    advance_on: executor_success
  - name: Three
    executor: { type: roster, roster: { path: rosters/judge }, template: templates/briefing.md }
    advance_on: executor_success
`,
    "rosters/judge/roster.yaml": installedMember("local/judge", '"{{ param.version }}"'),
    "rosters/panel/roster.yaml": 'roster_version: 1\nmembers:\n  - { name: a, capsule: local/a, version: "0.1.0", entry: true }\n  - { name: b, capsule: "local/{{ param.member }}", version: "0.1.0" }\n',
  });
  const doc = await needs(pkg);
  assert.deepEqual(manifests(doc), ["local/a@0.1.0"]);
  assert.deepEqual(doc.unresolved, ["kind", "lane", "member", "version"]);
});

test("S4: a placeholder in a driver, a transport, env.allow or a variable is unresolved, and never printed", async () => {
  const names = ["driver", "pin", "transport", "variable", "secret", "model"];
  const pkg = makePackage({
    "package.yaml": packageYaml(`parameters:\n${names.map((n) => TEXT(n)).join("")}`),
    "preset.yaml": preset(...["a", "b", "c"].map((n) => roster(`{ path: rosters/${n} }`))),
    ...capsuleRosters("a", "b", "c"),
    "capsules/a/murmur.yaml": `${PLAIN}inference:\n  transport: process\n  driver: { artifact: "murmur/{{ param.driver }}" }\n`,
    "capsules/b/murmur.yaml": `${PLAIN}artifacts:
  - { name: murmur/driver-claude-code, runtime: driver, version: "{{ param.pin }}" }
  - name: murmur/tool-github
    runtime: tool
    gateway: { api_key: "\${{{ param.secret }}}" }
capabilities:
  env: { allow: [HOME, "{{ param.variable }}"] }
inference: { transport: process, model: "{{ param.model }}" }
`,
    "capsules/c/murmur.yaml": `${PLAIN}inference: { transport: "{{ param.transport }}", driver: { artifact: murmur/driver-codex-cli@1.2.3 } }\n`,
  });
  const r = await cli(["preset", "needs", pkg, "--json"]);
  assert.equal(r.code, 0, r.err);
  assert.ok(!r.out.includes("{{"), r.out);
  const doc = JSON.parse(r.out) as PresetNeedsDocument;
  assert.deepEqual(
    doc.capsules.map((c) => c.driver),
    [null, { artifact: "murmur/driver-claude-code", version: null }, { artifact: "murmur/driver-codex-cli", version: "1.2.3" }],
  );
  assert.deepEqual(doc.credentials, []);
  assert.deepEqual(doc.harnessLogins, [
    { driver: null, harness: null, tokenVariable: null, tokenNotAllowedIn: [] },
    { driver: "murmur/driver-claude-code", harness: "claude-code", tokenVariable: "CLAUDE_CODE_OAUTH_TOKEN", tokenNotAllowedIn: ["capsules/b/murmur.yaml"] },
  ]);
  assert.deepEqual(doc.unresolved, ["driver", "pin", "transport", "variable", "secret"]);
});

test("S5: needs lists the path preset install places and preset verify accepts", async () => {
  const pkg = makePackage({
    "package.yaml": packageYaml(`parameters:\n  - { name: set, type: select, options: [a, b], question: "Set?", default: a }\n`),
    "rosters/agent/roster.yaml": oneMember('"../../capsules/{{ param.set }}/agent"'),
    "capsules/a/agent/murmur.yaml": PLAIN,
    "capsules/b/agent/murmur.yaml": PLAIN,
  });
  for (const set of ["a", "b"]) {
    const doc = await needs(pkg, ["--set", `set=${set}`]);
    const rel = `capsules/${set}/agent/murmur.yaml`;
    assert.deepEqual(manifests(doc), [rel]);
    const project = freshDir("project");
    const r = await cli(["preset", "install", pkg, "--project", project, "--no-install", "--set", `set=${set}`]);
    assert.equal(r.code, 0, r.out + r.err);
    const placed = parse(fs.readFileSync(path.join(project, ".nexus/transit/rosters/agent/roster.yaml"), "utf8")) as { members: { source: string }[] };
    assert.equal(placed.members[0].source, `../../capsules/${set}/agent`);
    assert.ok(fs.existsSync(path.join(project, ".nexus/transit", rel)), rel);
    const v = await cli(["preset", "verify", "--project", project, "--package", pkg]);
    assert.equal(v.code, 0, v.out + v.err);
  }
});

/** Every path under `dirs` with its kind, or the hash of its bytes. */
function snapshot(...dirs: string[]): string[] {
  return dirs.flatMap((dir) =>
    (fs.readdirSync(dir, { recursive: true }) as string[]).sort().map((rel) => {
      const file = path.join(dir, rel);
      const st = fs.statSync(file);
      return `${file} ${st.isFile() ? createHash("sha256").update(fs.readFileSync(file)).digest("hex") : "folder"} ${st.mtimeMs}`;
    }),
  );
}

test("S6: nothing on disk changes, nothing of this machine is read or printed, and no process starts", async () => {
  const pkg = makePackage({
    "package.yaml": packageYaml(
      "parameters:\n" +
        '  - { name: made, type: path, question: "Made?", default: ~/made, create: true }\n' +
        '  - { name: tools, type: path, question: "Tools?", default: ~/none, exists: directory, contains: [toolchains] }\n' +
        '  - { name: file, type: path, question: "File?", default_from: env:HOME, exists: file }\n' +
        '  - { name: set, type: text, question: "Set?", default: agent }\n',
    ),
    "rosters/agent/roster.yaml": oneMember('"../../capsules/{{ param.set }}"'),
    "capsules/agent/murmur.yaml": `${PLAIN}capabilities:\n  filesystem: { read: ["{{ param.made }}", "{{ param.tools }}", "{{ param.file }}"] }\n`,
  });
  const work = freshDir("work");
  const tmp = freshDir("tmp");
  const home = process.env.HOME!;
  const plain = await needs(pkg);
  const project = freshDir("project");
  await cli(["preset", "install", pkg, "--project", project, "--no-install", "--set", `tools=${writeFiles(freshDir("tools"), { "toolchains/x": "" })}`, "--set", `file=${path.join(pkg, "preset.yaml")}`]);
  fs.cpSync(path.join(project, ".nexus"), path.join(work, ".nexus"), { recursive: true });
  const record = path.join(work, ".nexus/transit/.preset-install.json");
  fs.writeFileSync(record, fs.readFileSync(record, "utf8").replace('"agent"', '"other"'));

  const before = snapshot(pkg, work, home, tmp);
  const env = { PATH: process.env.PATH, TMPDIR: process.env.TMPDIR };
  process.env.PATH = "";
  process.env.TMPDIR = tmp;
  let doc: PresetNeedsDocument;
  try {
    const gone = path.join(work, "gone");
    doc = await needs(pkg, ["--set", `tools=${gone}`, "--set", `file=${gone}`], { cwd: work });
  } finally {
    process.env.PATH = env.PATH;
    if (env.TMPDIR === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = env.TMPDIR;
  }
  assert.deepEqual(snapshot(pkg, work, home, tmp), before);
  assert.deepEqual(plain.firstInstall.map((f) => f.parameter), ["tools", "file"]);
  assert.deepEqual(doc, { ...plain, firstInstall: [] }, "the install record changes nothing, and a path given with --set only leaves firstInstall");
  const text = JSON.stringify(doc);
  for (const dir of [pkg, work, home, tmp, TMP, "/home/none"]) assert.ok(!text.includes(dir), dir);
});

test("S6: a path value that would name a capsule or its driver is refused, not printed", async () => {
  const parameters = 'parameters:\n  - { name: dir, type: path, question: "Dir?", default: ~/x }\n';
  const driver = makePackage({
    "package.yaml": packageYaml(parameters),
    "capsules/agent/murmur.yaml": `${PLAIN}inference: { transport: process, driver: { artifact: "{{ param.dir }}" } }\n`,
  });
  const why = "parameter dir is a path, which belongs to one machine, and may not name a capsule or its driver";
  assert.deepEqual(await refusal(driver), [`capsules/agent/murmur.yaml: ${why}`]);
  const version = makePackage({ "package.yaml": packageYaml(parameters), "rosters/agent/roster.yaml": installedMember("local/a", '"{{ param.dir }}"') });
  assert.deepEqual(await refusal(version), [`rosters/agent/roster.yaml: ${why}`]);
  const member = makePackage({
    "package.yaml": packageYaml(parameters),
    "preset.yaml": preset(roster("{ path: rosters/panel }")),
    "rosters/panel/roster.yaml": 'roster_version: 1\nmembers:\n  - { name: a, capsule: local/a, version: "0.1.0", entry: true }\n  - { name: b, capsule: "local{{ param.dir }}", version: "0.1.0" }\n',
  });
  assert.deepEqual(await refusal(member), [`rosters/panel/roster.yaml: ${why}`]);
});

test("S6: a path value whose text is part of a name it does not give changes nothing", async () => {
  const pkg = makePackage({
    "package.yaml": packageYaml(`parameters:\n  - { name: repo, type: path, question: "Repo?" }\n`),
    "preset.yaml": preset(
      roster("{ path: rosters/worker }"),
      roster("{ path: rosters/panel }"),
      roster("{ path: rosters/agent }"),
      'type: script\napply: "ls {{ param.repo }}"\nreverse: "true"',
    ),
    "rosters/worker/roster.yaml": installedMember("local/worker", "0.1.0"),
    "rosters/panel/roster.yaml": '# {{ param.repo }}\nroster_version: 1\nmembers:\n  - { name: a, capsule: local/work, version: "0.1.0", entry: true }\n',
    "capsules/agent/murmur.yaml": `${PLAIN}artifacts:
  - { name: acme/worker-driver, runtime: driver, version: "1.0.0" }
capabilities:
  filesystem: { read: ["{{ param.repo }}"] }
inference: { transport: process }
`,
  });
  const printed = async (repo: string): Promise<string> => JSON.stringify(await needs(pkg, ["--set", `repo=${repo}`]));
  const elsewhere = await printed("/srv/x");
  for (const repo of ["/work", "/worker", "/"]) assert.equal(await printed(repo), elsewhere, repo);
  assert.deepEqual(manifests(JSON.parse(elsewhere) as PresetNeedsDocument), ["local/worker@0.1.0", "local/work@0.1.0", "capsules/agent/murmur.yaml"]);
  const { firstInstall, ...rest } = await needs(pkg);
  assert.deepEqual(firstInstall, [{ parameter: "repo", reason: "it has no default, and an install takes it from nowhere else; give it with --set repo=<path>" }]);
  assert.equal(elsewhere, JSON.stringify({ ...rest, firstInstall: [] }), "and no value is needed to read the rest");
  const project = freshDir("project");
  const r = await cli(["preset", "install", pkg, "--project", project, "--no-install", "--set", "repo=/work"]);
  assert.ok(fs.existsSync(path.join(project, ".nexus/transit/preset.yaml")), r.err);
});

test("firstInstall: each parameter with no value that works everywhere, in package.yaml order, and why", async () => {
  const pkg = makePackage({
    "package.yaml": packageYaml(
      "parameters:\n" +
        TEXT("plain", ", default: x") +
        TEXT("bare") +
        TEXT("from_env", ", default_from: env:SOME_NAME") +
        TEXT("both", ", default: x, default_from: env:SOME_NAME") +
        TEXT("origin", ', default_from: "git:origin-github-repo"') +
        TEXT("branch", ', default_from: "git:origin-head-branch"') +
        TEXT("email", ', default_from: "git:user-email"') +
        '  - { name: made, type: path, question: "Made?", default: ~/made, exists: directory, create: true }\n' +
        '  - { name: anywhere, type: path, question: "Where?", default: ~/any }\n' +
        '  - { name: tools, type: path, question: "Tools?", default: ~/tools, exists: directory, contains: [bin, lib] }\n' +
        '  - { name: key, type: path, question: "Key?", exists: file }\n' +
        '  - { name: home, type: path, question: "Home?", default: ~/h, default_from: env:SOME_HOME, exists: directory }\n' +
        '  - { name: mem, type: integer, question: "Memory?", auto: memory, default: 1073741824 }\n',
    ),
    "capsules/agent/murmur.yaml": `${PLAIN}capabilities: { resources: { cgroup_memory_bytes: "{{ param.mem }}" } }\n`,
  });
  const doc = await needs(pkg);
  assert.deepEqual(doc.firstInstall, [
    { parameter: "bare", reason: "it has no default, and an install takes it from nowhere else; give it with --set bare=<value>" },
    { parameter: "from_env", reason: "it has no default: an install takes it from $SOME_NAME, so it fails where that is not set; give it with --set from_env=<value>" },
    { parameter: "origin", reason: "it has no default: an install takes it from the project's github.com origin, so it fails outside a clone; give it with --set origin=<value>" },
    { parameter: "branch", reason: "it has no default: an install takes it from the branch the project's origin/HEAD names, so it fails in a project without one; give it with --set branch=<value>" },
    { parameter: "email", reason: "it has no default: an install takes it from git's user.email, so it fails where git has none; give it with --set email=<value>" },
    { parameter: "tools", reason: "it must be a folder that exists and holds bin/, lib/; the default is ~/tools; give another with --set tools=<path>" },
    { parameter: "key", reason: "it must be a file that exists; it has no default, and an install takes it from nowhere else; give it with --set key=<path>" },
    { parameter: "home", reason: "it must be a folder that exists; the default is $SOME_HOME, else ~/h; give another with --set home=<path>" },
  ]);
  // The environment changes nothing; a --set takes its parameter out, and so does a recorded value that is not a path.
  process.env.SOME_NAME = "x";
  process.env.SOME_HOME = TMP;
  try {
    assert.deepEqual(await needs(pkg), doc);
  } finally {
    delete process.env.SOME_NAME;
    delete process.env.SOME_HOME;
  }
  const names = (d: PresetNeedsDocument) => d.firstInstall.map((f) => f.parameter);
  assert.deepEqual(names(await needs(pkg, ["--set", "tools=/opt/tools", "--set", "bare=1"])), ["from_env", "origin", "branch", "email", "key", "home"]);
  const recorded = presetNeeds(readPackage(pkg), new Map(), { values: { bare: "1", from_env: "1", origin: "a/b", branch: "main", email: "e", tools: "/opt/tools", key: "/k", home: "/h" }, credentials: {} });
  assert.ok(recorded.ok);
  assert.deepEqual(names(recorded.document), ["tools", "key", "home"], "a recorded path belongs to one machine");
});

test("S7: usage errors exit 2 with an empty stdout, and --help prints the usage", async () => {
  const pkg = makePackage();
  const cases: [string[], string][] = [
    [["--json"], "name the package: a folder, a file in it, or <name>[@<version>]"],
    [[pkg, "other", "--json"], 'unexpected argument "other"'],
    [[pkg, "--set", "a", "--json"], '--set takes <name>=<value>, got "a"'],
    [[pkg, "--set", "=a", "--json"], '--set takes <name>=<value>, got "=a"'],
    [[pkg, "--set", "a=1", "--set", "a=2", "--json"], "--set a is given twice"],
    [[pkg], "give --json: JSON is the only form this command prints"],
  ];
  for (const [args, message] of cases) {
    const r = await cli(["preset", "needs", ...args]);
    assert.deepEqual(r, { code: 2, out: "", err: `${PREFIX}${message}\n${TRANSIT_USAGE_HINT}\n` });
  }
  const unknown = await cli(["preset", "needs", pkg, "--nope", ".", "--json"]);
  assert.equal(unknown.code, 2);
  assert.equal(unknown.out, "");
  assert.match(unknown.err, /^nexus transit preset needs: Unknown option '--nope'/);
  for (const h of ["--help", "-h"]) assert.deepEqual(await cli(["preset", "needs", h]), { code: 0, out: TRANSIT_USAGE, err: "" });
  assert.match(TRANSIT_USAGE, /^ {4}\$ nexus transit preset needs <source> \[--set <name>=<value>\]\.\.\. --json$/m);
  assert.match(TRANSIT_USAGE, /^ {4}preset needs {2}/m);
});

test("S7: a source, a package.yaml or a value that is wrong is refused as preset install refuses it", async () => {
  const parameters = `parameters:\n${TEXT("word", ', pattern: "[a-z]+", default: ok')}  - { name: dir, type: path, question: "Dir?", default: ~/x }\n`;
  const good = makePackage({ "package.yaml": packageYaml(parameters) });
  const cases: [string, string[], RegExp][] = [
    ["./nowhere", [], /^\.\/nowhere is not a file, a folder, or a package name/],
    ["absent", [], /holds no package absent; it holds demo$/],
    ["demo@2.0.0", [], /^the library holds demo 1\.0\.0, not 2\.0\.0$/],
    [makePackage({ "package.yaml": "format: 2\nname: demo\n" }), [], /package\.yaml line 1: format: must be 1, got 2$/],
    [good, ["--set", "nope=1"], /^parameter nope: the package declares no parameter nope; it declares word, dir$/],
    [good, ["--set", "word=A1"], /^parameter word: "A1" from --set does not match the pattern \[a-z\]\+$/],
    [good, ["--set", "dir=a/b"], /^parameter dir: "a\/b" from --set is a relative path; give an absolute path, or one starting with ~\/$/],
  ];
  for (const [source, args, pattern] of cases) {
    const lines = await refusal(source, args);
    assert.match(lines[0], pattern);
    const project = freshDir("project");
    const installed = await cli(["preset", "install", source, "--project", project, "--no-install", ...args]);
    assert.deepEqual(installed.err.trimEnd().split("\n"), [...lines.map((l) => `nexus transit preset install: ${l}`), "nothing was written"]);
  }
});

test("S7: a placeholder where none may stand is refused whether or not its parameter has a value", async () => {
  const pkg = makePackage({ "package.yaml": packageYaml(`parameters:\n${TEXT("d")}`), "capsules/agent/murmur.yaml": `${PLAIN}inference:\n  driver: { artifact: {{ param.d }} }\n` });
  const open = await refusal(pkg);
  assert.match(open[0], /^capsules\/agent\/murmur\.yaml line 5: \{\{ param\.d \}\} stands outside any scalar value/);
  assert.deepEqual(await refusal(pkg, ["--set", "d=x"]), open);
});

test("S7: a preset that does not load is refused, naming the package's own file", async () => {
  const last = "the preset preset.yaml does not load once its parameters are filled in";
  const yaml = makePackage({ "preset.yaml": "version: 2\nstages: [\n" });
  const lines = await refusal(yaml);
  assert.ok(lines[0].startsWith(path.join(yaml, "preset.yaml")), lines[0]);
  assert.equal(lines.at(-1), last);

  // With a placeholder left, only a malformed roster that holds none is refused.
  const parameters = packageYaml(`parameters:\n${TEXT("secs")}`);
  const loose = `${roster("{ path: rosters/agent }")}\ntimeout_secs: "{{ param.secs }}"`;
  assert.deepEqual((await needs(makePackage({ "package.yaml": parameters, "preset.yaml": preset(loose) }))).unresolved, []);
  const bad = await refusal(makePackage({ "package.yaml": parameters, "preset.yaml": preset(loose, roster("capsules/agent/murmur.yaml")) }));
  assert.equal(bad.length, 2);
  assert.match(bad[0], /stage "Work2", executor\.roster: /);
  assert.equal(bad[1], last);
  const filled = await refusal(makePackage({ "package.yaml": parameters, "preset.yaml": preset(loose) }), ["--set", "secs=soon"]);
  assert.match(filled[0], /stage "Work1", executor\.timeout_secs: /);
});

test("S7: a manifest the package does not hold, cannot parse, or keeps outside is refused", async () => {
  const missing = makePackage({ "preset.yaml": preset(roster("{ path: rosters/lost }"), roster("{ path: rosters/gone }")), ...capsuleRosters("lost") });
  assert.deepEqual(await refusal(missing), [
    "rosters/lost/roster.yaml: member lead: source ../../capsules/lost holds no murmur.yaml in the package (capsules/lost/murmur.yaml)",
    `stage "Work2": roster rosters/gone/roster.yaml is not a file of the package ${missing}`,
  ]);
  assert.match((await refusal(makePackage({ "capsules/agent/murmur.yaml": "a: [\n" })))[0], /^capsules\/agent\/murmur\.yaml does not parse as YAML: /);
  assert.deepEqual(await refusal(makePackage({ "capsules/agent/murmur.yaml": "- a\n" })), ["capsules/agent/murmur.yaml is not a capsule manifest: its top level is not a mapping"]);
  const outside = makePackage({ "preset.yaml": preset(roster("{ path: ../other }")) });
  assert.deepEqual(await refusal(outside), [
    `stage "Work1": roster ../other (${path.join(path.dirname(outside), "other")}) lies outside the package; ` +
      "every file a preset names must be inside the package folder, or it would not travel with it",
  ]);
  const member = makePackage({ "rosters/agent/roster.yaml": oneMember("../../../other") });
  assert.deepEqual(await refusal(member), [
    "rosters/agent/roster.yaml: member lead: source ../../../other lies outside the package; " +
      "every file a preset names must be inside the package folder, or it would not travel with it",
  ]);
});

test("S7: a file conditional_files leaves out is refused with the sentence preset install prints", async () => {
  const pkg = makePackage({
    "package.yaml": packageYaml(`parameters:\n${TEXT("set", ", default: b")}${TEXT("other")}conditional_files:\n  - path: rosters/agent/\n    when: { set: a, other: x }\n`),
  });
  const lines = await refusal(pkg);
  assert.equal(
    lines[0],
    'the preset names rosters/agent (stage "Work1", roster), which package.yaml places only when set is a and other is x; ' +
      "to place it give --set set=a --set other=x, or change the value that makes the preset name it",
  );
  const r = await cli(["preset", "install", pkg, "--project", freshDir("project"), "--no-install", "--set", "other=y"]);
  assert.ok(r.err.includes(`nexus transit preset install: ${lines[0]}\n`), r.err);
});

test("d565e242: a roster member's folder conditional_files leaves out is refused the same way, by needs and by install", async () => {
  const pkg = makePackage({
    "package.yaml": packageYaml(`parameters:\n${TEXT("set", ", default: b")}conditional_files:\n  - path: capsules/agent/\n    when: { set: a }\n`),
  });
  const lines = await refusal(pkg);
  assert.equal(
    lines[0],
    'the preset names capsules/agent/murmur.yaml (stage "Work1", roster), which package.yaml places only when set is a; ' +
      "to place it give --set set=a, or change the value that makes the preset name it",
  );
  const r = await cli(["preset", "install", pkg, "--project", freshDir("project"), "--no-install"]);
  assert.ok(r.err.includes(`nexus transit preset install: ${lines[0]}\n`), r.err);
});

test("S8: harness logins, one per process driver", async () => {
  const manifest = (driver: string, allow: string, transport = "process  # the harness"): string =>
    `${PLAIN}artifacts:\n  - { name: ${driver}, runtime: driver, version: "1.0.0" }\ncapabilities:\n  env: { allow: [${allow}] }\ninference:\n  transport: ${transport}\n`;
  const kinds: Record<string, string> = {
    codex: manifest("murmur/driver-codex-cli", "HOME, CLAUDE_CODE_OAUTH_TOKEN"),
    allows: manifest("murmur/driver-claude-code", "HOME, CLAUDE_CODE_OAUTH_TOKEN"),
    refuses: `# \${COMMENTED_OUT} is no need\n${manifest("murmur/driver-claude-code", "HOME")}`,
    unknown: manifest("acme/driver-own", "HOME"),
    http: manifest("murmur/driver-anthropic", "HOME", "http"),
  };
  const pkg = makePackage({
    "preset.yaml": preset(...Object.keys(kinds).map((k) => roster(`{ path: rosters/${k} }`))),
    ...capsuleRosters(...Object.keys(kinds)),
    ...Object.fromEntries(Object.entries(kinds).map(([k, text]) => [`capsules/${k}/murmur.yaml`, text])),
  });
  const doc = await needs(pkg);
  assert.deepEqual(doc.harnessLogins, [
    { driver: "murmur/driver-codex-cli", harness: "codex", tokenVariable: null, tokenNotAllowedIn: [] },
    { driver: "murmur/driver-claude-code", harness: "claude-code", tokenVariable: "CLAUDE_CODE_OAUTH_TOKEN", tokenNotAllowedIn: ["capsules/refuses/murmur.yaml"] },
    { driver: "acme/driver-own", harness: null, tokenVariable: null, tokenNotAllowedIn: [] },
  ]);
  assert.deepEqual(doc.credentials, []);
  assert.deepEqual(doc.capsules.at(-1)?.driver, { artifact: "murmur/driver-anthropic", version: "1.0.0" });
});

test("S8: a credential is a variable that is a whole gateway.api_key of an artifact, and nothing else", async () => {
  const pkg = makePackage({
    "package.yaml": packageYaml(`parameters:\n${TEXT("word")}`),
    "capsules/agent/murmur.yaml": `${PLAIN}description: "Uses \${DESCRIBED}."
gateway: { api_key: "\${TOP_LEVEL}" }
artifacts:
  - { name: murmur/tool-github, runtime: tool, gateway: { endpoint: "https://\${HOST_NAME}", api_key: " \${GITHUB_TOKEN} " } }
  - { name: acme/tool-a, runtime: tool, gateway: { api_key: "Bearer \${PART_OF_IT}" } }
  - { name: acme/tool-b, runtime: tool, gateway: { api_key: "\${lower_case}" } }
  - { name: acme/tool-c, runtime: tool, gateway: { api_key: literal } }
inference:
  transport: http
  system_prompt: "Quote paths, as in cp \${SRC_FILE} \${{{ param.word }}}."
`,
  });
  const doc = await needs(pkg);
  assert.deepEqual(doc.credentials, [{ name: "GITHUB_TOKEN", declaredAs: [], manifests: ["capsules/agent/murmur.yaml"] }]);
  assert.deepEqual(doc.unresolved, []);
});

test("S9: installed members and the members of a mur roster are listed once each", async () => {
  const panel = fs.readFileSync(new URL("./fixtures/transit/presets/tracks/rosters/panel/roster.yaml", import.meta.url), "utf8");
  const pkg = makePackage({
    "preset.yaml": preset(
      roster("{ path: rosters/judge }"),
      roster("{ path: rosters/panel }"),
      roster("{ path: rosters/panel/roster.yaml }"),
      roster("{ path: rosters/worker }"),
    ),
    "rosters/judge/roster.yaml": installedMember("local/judge", "0.10"),
    "rosters/worker/roster.yaml": installedMember("local/demo-worker", "0.1.0"),
    "rosters/panel/roster.yaml": panel,
  });
  const doc = await needs(pkg);
  assert.deepEqual(
    doc.capsules,
    ["local/judge@0.10", "local/demo-lead@0.1.0", "local/demo-worker@0.1.0"].map((installed) => ({ manifest: null, installed, driver: null })),
  );
  const empty = makePackage({ "preset.yaml": preset(roster("{ path: rosters/panel }")), "rosters/panel/roster.yaml": "roster_version: 1\n" });
  assert.deepEqual(await refusal(empty), ['stage "Work1": roster rosters/panel/roster.yaml: it declares no members list']);
});

test("S10: script_capsules lists a manifest no stage names; a bad entry refuses the package", async () => {
  const github = { "capsules/github/murmur.yaml": `${PLAIN}artifacts:\n  - { name: murmur/tool-github, runtime: tool, gateway: { api_key: "\${GITHUB_TOKEN}" } }\n` };
  const listed = makePackage({ ...github, "package.yaml": packageYaml("script_capsules: [./capsules/github/murmur.yaml, capsules/agent/murmur.yaml]\n") });
  assert.deepEqual(readPackage(listed).scriptCapsules, ["capsules/github/murmur.yaml", "capsules/agent/murmur.yaml"]);
  const doc = await needs(listed);
  assert.deepEqual(manifests(doc), ["capsules/agent/murmur.yaml", "capsules/github/murmur.yaml"]);
  assert.deepEqual(doc.credentials, [{ name: "GITHUB_TOKEN", declaredAs: [], manifests: ["capsules/github/murmur.yaml"] }]);

  const conditional = (value: string): string =>
    packageYaml(`parameters:\n${TEXT("gh", value)}conditional_files:\n  - path: capsules/github/\n    when: { gh: yes }\nscript_capsules: [capsules/github/murmur.yaml]\n`);
  const left = await needs(makePackage({ ...github, "package.yaml": conditional(', default: "no"') }));
  assert.deepEqual(manifests(left), ["capsules/agent/murmur.yaml"]);
  const undecided = await needs(makePackage({ ...github, "package.yaml": conditional("") }));
  assert.deepEqual(manifests(undecided), ["capsules/agent/murmur.yaml", "capsules/github/murmur.yaml"]);
  assert.deepEqual(undecided.unresolved, ["gh"]);

  const bad: [string, (dir: string) => string][] = [
    ["capsules/agent/murmur.yaml", (d) => `${d}/package.yaml line 4: script_capsules: must be a list of paths to capsule manifests`],
    ["[3]", (d) => `${d}/package.yaml line 4: script_capsules[0]: must be a path inside the package folder`],
    ['[""]', (d) => `${d}/package.yaml line 4: script_capsules[0]: is empty`],
    ["[/abs/murmur.yaml]", (d) => `${d}/package.yaml line 4: script_capsules[0]: must be a path inside the package folder, not an absolute one`],
    ["[../murmur.yaml]", (d) => `${d}/package.yaml line 4: script_capsules[0]: must be a path inside the package folder`],
    ["[capsules/agent/murmur.yaml, ./capsules/agent/murmur.yaml]", (d) => `${d}/package.yaml line 4: script_capsules[1]: capsules/agent/murmur.yaml is listed twice`],
    ["[capsules/agent]", (d) => `package.yaml script_capsules[0]: capsules/agent is not a file of the package ${d}`],
  ];
  for (const [value, message] of bad) {
    const pkg = makePackage({ "package.yaml": packageYaml(`script_capsules: ${value}\n`) });
    assert.deepEqual(await refusal(pkg), [message(pkg)]);
    const project = freshDir("project");
    const r = await cli(["preset", "install", pkg, "--project", project, "--no-install"]);
    assert.equal(r.err, `nexus transit preset install: ${message(pkg)}\nnothing was written\n`);
    assert.deepEqual(fs.readdirSync(project), []);
  }
});

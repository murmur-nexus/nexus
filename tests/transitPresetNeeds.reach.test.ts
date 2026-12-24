// 0411579a: `preset needs` lists what each capsule of a package may reach (`reach`, schema 4):
// the hosts, the programs, and a member's `reads_lead`. A packed preset's lists come from the
// summary nexus makes again from its files, a folder's from its own manifests. Runs `preset
// pack` and `preset needs` alone, so it needs no mur, with a scratch HOME and TMPDIR.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";

import { parse } from "yaml";

import { runTransitCli } from "../src/transit/cli.js";
import {
  allowedItems,
  ARCHIVE_TEMP_PREFIX,
  capsulePermissions,
  presetNeeds,
  readPackage,
  type CapsuleReach,
  type Json,
  type MemberReach,
  type PresetNeedsDocument,
} from "../src/transit/presetPackage/index.js";
import { readZip, writeZip } from "../src/transit/presetPackage/zip.js";

const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-needs-reach-test-")));
const ORIGINAL = { HOME: process.env.HOME, TMPDIR: process.env.TMPDIR };
process.env.HOME = path.join(TMP, "home");
fs.mkdirSync(process.env.HOME);
// The folder an archive's files are read from lands here, so a test can see none is left.
const SCRATCH_TMP = path.join(TMP, "tmp");
fs.mkdirSync(SCRATCH_TMP);
process.env.TMPDIR = SCRATCH_TMP;
after(() => {
  for (const [name, value] of Object.entries(ORIGINAL)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  fs.rmSync(TMP, { recursive: true, force: true });
});

const PREFIX = "nexus transit preset needs: ";
const PRESETS = path.resolve(import.meta.dirname, "..", "presets", "transit");
const RUST = path.join(PRESETS, "preset-runtime-rust-sdlc");
const PACKABLE = path.resolve(import.meta.dirname, "fixtures", "preset-packages", "packable");

let counter = 0;
function freshDir(name: string): string {
  const dir = path.join(TMP, `${name}-${++counter}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

async function cli(argv: string[]): Promise<{ code: number; out: string; err: string }> {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let out = "";
  let err = "";
  stdout.on("data", (c) => (out += c));
  stderr.on("data", (c) => (err += c));
  const code = await runTransitCli(argv, { cwd: TMP, stdout, stderr, interactive: false, hostName: "test-host" });
  return { code, out, err };
}

/** `--set` once per `<name>=<value>`. */
const set = (...pairs: string[]): string[] => pairs.flatMap((p) => ["--set", p]);

/** What `needs` prints for `source`; asserts exit 0 and an empty stderr. */
async function printed(source: string, ...pairs: string[]): Promise<string> {
  const r = await cli(["preset", "needs", source, ...set(...pairs), "--json"]);
  assert.equal(r.err, "");
  assert.equal(r.code, 0);
  return r.out;
}

async function needs(source: string, ...pairs: string[]): Promise<PresetNeedsDocument> {
  return JSON.parse(await printed(source, ...pairs)) as PresetNeedsDocument;
}

/** The stderr lines of a refusal, without the prefix; asserts exit 1 and an empty stdout. */
async function refusal(source: string): Promise<string[]> {
  const r = await cli(["preset", "needs", source, "--json"]);
  assert.equal(r.out, "");
  assert.equal(r.code, 1, r.err);
  return r.err.trimEnd().split("\n").map((l) => {
    assert.ok(l.startsWith(PREFIX), l);
    return l.slice(PREFIX.length);
  });
}

/** The archive `preset pack` makes of the package folder `dir`. */
async function pack(dir: string): Promise<string> {
  const out = freshDir("packed");
  const r = await cli(["preset", "pack", dir, "--out", out]);
  assert.equal(r.code, 0, r.err);
  const file = fs.readdirSync(out).find((n) => n.endsWith(".mur.zip"));
  assert.ok(file !== undefined);
  return path.join(out, file);
}
const RUST_ZIP = await pack(RUST);
const PACKABLE_ZIP = await pack(PACKABLE);

function entries(archive: string): Map<string, Buffer> {
  const read = readZip(fs.readFileSync(archive));
  assert.ok(read.ok);
  return new Map(read.entries.map((e) => [e.name, e.bytes]));
}

/** A copy of `archive` whose entry `name` is `change`d and nothing else. */
function edited(archive: string, name: string, change: (text: string) => string): string {
  const read = readZip(fs.readFileSync(archive));
  assert.ok(read.ok);
  const entry = read.entries.find((e) => e.name === name);
  assert.ok(entry !== undefined, name);
  const text = entry.bytes.toString("utf8");
  assert.notEqual(change(text), text, "the edit changes the entry");
  const file = path.join(freshDir("edited"), path.basename(archive));
  fs.writeFileSync(file, writeZip(read.entries.map((e) => (e === entry ? { ...e, bytes: Buffer.from(change(text), "utf8") } : e))));
  return file;
}

function leftTemp(): string[] {
  return fs.readdirSync(SCRATCH_TMP).filter((n) => n.startsWith(ARCHIVE_TEMP_PREFIX));
}

/** The `allow` list of a manifest on disk, each item as text. */
function manifestAllow(file: string, block: "network" | "shell"): string[] {
  const manifest = parse(fs.readFileSync(file, "utf8")) as { capabilities?: Record<string, { allow?: unknown[] }> };
  return (manifest.capabilities?.[block]?.allow ?? []).map(String);
}

function members(doc: PresetNeedsDocument): MemberReach[] {
  return doc.reach.rosters.flatMap((r) => r.members);
}

const PLAIN = 'name: agent\nversion: "0.1.0"\nruntime: capsule\n';
const TEXT = (name: string): string => `  - { name: ${name}, type: text, question: "${name}?" }\n`;
const executor = (name: string): string => `{ type: roster, roster: { path: rosters/${name} }, template: templates/briefing.md }`;

/** A manifest with these flow lists; an absent one leaves its block out. */
function manifest(allow: { network?: string; shell?: string }): string {
  const blocks = Object.entries(allow).map(([block, list]) => `  ${block}: { allow: ${list} }\n`);
  return blocks.length === 0 ? PLAIN : `${PLAIN}capabilities:\n${blocks.join("")}`;
}

/** A package whose one stage, Work, runs `rosters/agent`, whose one member, `lead`, is `capsules/agent`. `rest` is in package.yaml. */
function makePackage(rest: string, files: Record<string, string> = {}): string {
  const dir = freshDir("pkg");
  const all: Record<string, string> = {
    "package.yaml": `format: 1\nname: demo\nversion: "1.0.0"\n${rest}`,
    "preset.yaml": `version: 2\nname: "Demo"\nstages:\n  - name: Work\n    executor: ${executor("agent")}\n    advance_on: executor_success\n`,
    "rosters/agent/roster.yaml": "roster_version: 1\nmembers:\n  - { name: lead, source: ../../capsules/agent, entry: true }\n",
    "capsules/agent/murmur.yaml": PLAIN,
    "templates/briefing.md": "# Briefing\n\n{{ card }}\n",
    ...files,
  };
  for (const [rel, text] of Object.entries(all)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  }
  return dir;
}

test("(a) the packed shipped package: every roster, member and script capsule", async () => {
  const doc = await needs(RUST_ZIP);
  assert.equal(doc.schema, 4);
  assert.deepEqual(Object.keys(doc), ["schema", "package", "capsules", "reach", "credentials", "harnessLogins", "systemPackages", "requires", "unresolved", "firstInstall"]);
  assert.deepEqual(Object.keys(doc.reach), ["rosters", "scriptCapsules"]);
  assert.deepEqual(Object.keys(doc.reach.rosters[0]), ["path", "stages", "members"]);
  assert.deepEqual(Object.keys(members(doc)[0]), ["name", "manifest", "installed", "readsLead", "network", "programs", "templated"]);
  assert.deepEqual(Object.keys(doc.reach.scriptCapsules[0]), ["manifest", "network", "programs", "templated"]);
  assert.deepEqual(
    doc.reach.rosters.map((r) => [r.path, r.stages, r.members.map((m) => m.name)]),
    [
      ["rosters/plan", [{ stage: "Plan", track: null }], ["planner"]],
      ["rosters/build", [{ stage: "Build", track: null }], ["builder"]],
      ["rosters/review-standard", [{ stage: "Review", track: "standard" }], ["reviewer"]],
      ["rosters/review-careful", [{ stage: "Review", track: "careful" }], ["reviewer"]],
      ["rosters/verify", [{ stage: "Verify", track: null }], ["verifier"]],
      ["rosters/ship-rescue", [{ stage: "Ship", track: "rescue" }], ["shipper"]],
    ],
  );
  for (const m of members(doc)) {
    assert.equal(m.manifest, `capsules/set1-process/${m.name}/murmur.yaml`);
    assert.equal(m.installed, null);
    assert.equal(m.readsLead, false);
    assert.deepEqual(m.network, ["api.anthropic.com"]);
    assert.deepEqual(m.programs, manifestAllow(path.join(RUST, m.manifest!), "shell"), m.name);
    assert.ok(m.programs!.includes("bash"), m.name);
    const widened = ["builder", "reviewer", "verifier"].includes(m.name);
    assert.deepEqual(m.templated, widened ? [{ value: "{{ param.extra_programs }}", settings: ["extra_programs"], filled: [] }] : [], m.name);
  }
  assert.equal(doc.reach.scriptCapsules.length, 1);
  const [github] = doc.reach.scriptCapsules;
  assert.equal(github.manifest, "capsules/github/murmur.yaml");
  assert.equal(github.network!.length, 40);
  assert.equal(github.network![0], "https://productionresultssa0.blob.core.windows.net");
  assert.equal(github.network!.at(-1), "https://productionresultssa39.blob.core.windows.net");
  assert.deepEqual(github.programs, [], "it declares no shell: nothing, and not unknown");
  assert.deepEqual(github.templated, []);
  assert.deepEqual(doc.unresolved, []);
  assert.deepEqual(leftTemp(), []);
});

test("(b) the chosen values pick the members and fill the templates, from --set and from a record", async () => {
  const doc = await needs(RUST_ZIP, "transport=set2-http", "extra_programs=just,python3");
  for (const m of members(doc)) {
    assert.equal(m.manifest, `capsules/set2-http/${m.name}/murmur.yaml`);
    assert.deepEqual(m.network, []);
    assert.deepEqual(m.programs, manifestAllow(path.join(RUST, m.manifest!), "shell"), m.name);
    assert.deepEqual(m.templated.map((t) => t.filled), ["builder", "reviewer", "verifier"].includes(m.name) ? [["just", "python3"]] : [], m.name);
  }
  const recorded = presetNeeds(readPackage(RUST), new Map(), { values: { extra_programs: "just" }, credentials: {} });
  assert.ok(recorded.ok);
  const builder = members(recorded.document).find((m) => m.name === "builder")!;
  assert.deepEqual(builder.templated, [{ value: "{{ param.extra_programs }}", settings: ["extra_programs"], filled: ["just"] }]);
  assert.equal(builder.programs!.at(-1), "{{ param.extra_programs }}", "the list itself stays as written");
});

interface SummaryCapsule {
  permissions: { network?: { allow?: unknown[] }; shell?: { allow?: unknown[] } };
}
interface Summary {
  rosters: { path: string; stages: unknown[]; variants: { when: Record<string, unknown>; roster: { members: (SummaryCapsule & { name: string; reads_lead: boolean; source: string })[] } }[] }[];
  script_capsules: { manifest: string; member: SummaryCapsule }[];
}

for (const { what, folder, archive, transports } of [
  { what: "the shipped package", folder: RUST, archive: RUST_ZIP, transports: ["set1-process", "set2-http"] },
  { what: "packable", folder: PACKABLE, archive: PACKABLE_ZIP, transports: ["set-a", "set-b"] },
]) {
  test(`(c) ${what}: the lists equal the packed summary's, and the archive prints what its folder prints`, async () => {
    const summary = JSON.parse(entries(archive).get("murmur-summary.json")!.toString("utf8")) as Summary;
    const same = (reach: CapsuleReach, capsule: SummaryCapsule, at: string) => {
      assert.deepEqual(reach.network, (capsule.permissions.network?.allow ?? []).map(String), at);
      assert.deepEqual(reach.programs, (capsule.permissions.shell?.allow ?? []).map(String), at);
    };
    for (const transport of transports) {
      const out = await printed(archive, `transport=${transport}`);
      assert.equal(await printed(folder, `transport=${transport}`), out);
      const { reach } = JSON.parse(out) as PresetNeedsDocument;
      assert.deepEqual(reach.rosters.map((r) => r.path).sort(), summary.rosters.map((r) => r.path));
      for (const roster of reach.rosters) {
        const packed = summary.rosters.find((r) => r.path === roster.path)!;
        assert.deepEqual(roster.stages, packed.stages);
        const variant = packed.variants.find((v) => v.when.transport === transport)!;
        assert.equal(roster.members.length, variant.roster.members.length);
        variant.roster.members.forEach((m, i) => {
          const at = `${roster.path} ${m.name}`;
          assert.equal(roster.members[i].name, m.name);
          assert.equal(roster.members[i].manifest, `${m.source}/murmur.yaml`, at);
          assert.equal(roster.members[i].readsLead, m.reads_lead, at);
          same(roster.members[i], m, at);
        });
      }
      assert.deepEqual(reach.scriptCapsules.map((c) => c.manifest), summary.script_capsules.map((c) => c.manifest));
      reach.scriptCapsules.forEach((c, i) => same(c, summary.script_capsules[i].member, c.manifest));
    }
  });
}

test("(d) a permissions map is read in place of the files, and a manifest it does not hold is refused", () => {
  const pkg = readPackage(PACKABLE);
  const planner = "capsules/set-a/planner/murmur.yaml";
  const map = new Map<string, Json>([
    [planner, { network: { allow: ["from.the.map"] }, shell: { allow: ["mapped"] } }],
    ["capsules/set-a/builder/murmur.yaml", {}],
    ["capsules/tool/murmur.yaml", { network: { allow: ["tool.map"] } }],
  ]);
  const read = presetNeeds(pkg, new Map(), null, map);
  assert.ok(read.ok);
  assert.deepEqual(
    [...members(read.document), ...read.document.reach.scriptCapsules].map((c) => [c.manifest, c.network, c.programs]),
    [
      [planner, ["from.the.map"], ["mapped"]],
      ["capsules/set-a/builder/murmur.yaml", [], []],
      ["capsules/tool/murmur.yaml", ["tool.map"], []],
    ],
  );
  map.delete(planner);
  assert.deepEqual(presetNeeds(pkg, new Map(), null, map), { ok: false, problems: [`${planner}: the package's summary lists no such capsule`] });
});

test("(e) research, a folder that does not pack, is read from its own manifests", async () => {
  const doc = await needs(path.join(PRESETS, "research"));
  assert.deepEqual(
    members(doc).map((m) => [m.manifest, m.network, m.programs, m.readsLead, m.templated]),
    [
      ["capsules/research-agent/murmur.yaml", ["api.anthropic.com", "en.wikipedia.org", "export.arxiv.org"], ["curl"], false, []],
      ["capsules/writer-agent/murmur.yaml", ["api.anthropic.com"], [], false, []],
      ["capsules/editor-agent/murmur.yaml", ["api.anthropic.com"], [], false, []],
    ],
  );
  assert.deepEqual(doc.reach.scriptCapsules, []);
});

test("(f) an archive whose packed summary does not match its files is refused, with nothing on stdout", async () => {
  // One byte of the summary, and one capsule's programs with the summary kept.
  const summary = edited(PACKABLE_ZIP, "murmur-summary.json", (t) => t.replace("https://api.github.com", "https://api.github.con"));
  const files = edited(PACKABLE_ZIP, "capsules/set-a/planner/murmur.yaml", (t) => t.replace("allow: [bash, git]", "allow: [bash, git, curl]"));
  for (const archive of [summary, files]) {
    const lines = await refusal(archive);
    assert.equal(lines.length, 1);
    assert.ok(lines[0].startsWith(`${archive}: murmur-summary.json does not match the package's files: line `), lines[0]);
    assert.deepEqual(leftTemp(), []);
  }
});

test("(g) a parameter with no value in a source, an allow or reads_lead is unresolved, and --set answers it", async () => {
  const pkg = makePackage(`parameters:\n${TEXT("which")}${TEXT("host")}${TEXT("tool")}  - { name: reads, type: boolean, question: "Reads?" }\n${TEXT("unread")}`, {
    "rosters/agent/roster.yaml":
      "roster_version: 1\nmembers:\n" +
      "  - { name: lead, source: ../../capsules/agent, entry: true }\n" +
      '  - { name: chosen, source: "../../capsules/{{ param.which }}" }\n' +
      '  - { name: helper, source: ../../capsules/agent, reads_lead: "{{ param.reads }}" }\n',
    "capsules/agent/murmur.yaml": manifest({ network: '["https://{{ param.host }}:443", "https://{{ param.host }}:443"]', shell: '[bash, "{{ param.tool }}"]' }),
    "capsules/b/murmur.yaml": `${PLAIN}description: "{{ param.unread }}"\n`,
  });
  const host = (filled: string[] | null) => ({ value: "https://{{ param.host }}:443", settings: ["host"], filled });
  const tool = (filled: string[] | null) => ({ value: "{{ param.tool }}", settings: ["tool"], filled });
  const reads = (filled: string[] | null) => ({ value: "{{ param.reads }}", settings: ["reads"], filled });

  const open = await needs(pkg);
  const lists = { network: ["https://{{ param.host }}:443", "https://{{ param.host }}:443"], programs: ["bash", "{{ param.tool }}"] };
  const agent = { manifest: "capsules/agent/murmur.yaml", installed: null, ...lists };
  assert.deepEqual(members(open), [
    { name: "lead", ...agent, readsLead: false, templated: [host(null), tool(null)] },
    { name: "chosen", manifest: null, installed: null, readsLead: false, network: null, programs: null, templated: [] },
    { name: "helper", ...agent, readsLead: null, templated: [reads(null), host(null), tool(null)] },
  ]);
  assert.deepEqual(open.unresolved, ["which", "host", "tool", "reads"], "unread stands in no part the document reads");
  assert.deepEqual(open.capsules.map((c) => c.manifest), ["capsules/agent/murmur.yaml"]);

  const given = await needs(pkg, "which=b", "host=example.org", "tool=jq", "reads=true");
  assert.deepEqual(members(given), [
    { name: "lead", ...agent, readsLead: false, templated: [host(["https://example.org:443"]), tool(["jq"])] },
    { name: "chosen", manifest: "capsules/b/murmur.yaml", installed: null, readsLead: false, network: [], programs: [], templated: [] },
    { name: "helper", ...agent, readsLead: true, templated: [reads(["true"]), host(["https://example.org:443"]), tool(["jq"])] },
  ]);
  assert.deepEqual(given.unresolved, []);
});

test("(g) a credential in an allow is filled with its variable, and names no setting", async () => {
  const pkg = makePackage('credentials:\n  - { name: gh, default: GH_TOKEN, description: "a token" }\n', { "capsules/agent/murmur.yaml": manifest({ shell: '["x-{{ credential.gh }}"]' }) });
  assert.deepEqual(members(await needs(pkg))[0].templated, [{ value: "x-{{ credential.gh }}", settings: [], filled: ["x-GH_TOKEN"] }]);
});

test("(h) a path in an allow is marked and its value is never printed", async () => {
  const pkg = makePackage('parameters:\n  - { name: dir, type: path, question: "Dir?" }\n', { "capsules/agent/murmur.yaml": manifest({ network: '["unix:{{ param.dir }}/s"]' }) });
  const marked = [{ value: "unix:{{ param.dir }}/s", settings: ["dir"], filled: null }];
  const out = await printed(pkg, "dir=/srv/only-here");
  assert.ok(!out.includes("only-here"), out);
  const doc = JSON.parse(out) as PresetNeedsDocument;
  assert.deepEqual(members(doc)[0].network, ["unix:{{ param.dir }}/s"]);
  assert.deepEqual(members(doc)[0].templated, marked);
  assert.deepEqual(doc.unresolved, []);
  const open = await needs(pkg);
  assert.deepEqual(members(open)[0].templated, marked);
  assert.deepEqual(open.unresolved, ["dir"]);
});

test("(h) a path in a stage's name, and a parameter with no value in a member's name, stay as written", async () => {
  const pkg = makePackage(`parameters:\n  - { name: dir, type: path, question: "Dir?" }\n${TEXT("who")}`, {
    "preset.yaml": `version: 2\nname: "Demo"\nstages:\n  - name: "Work {{ param.dir }}"\n    executor: ${executor("agent")}\n    advance_on: executor_success\n`,
    "rosters/agent/roster.yaml": 'roster_version: 1\nmembers:\n  - { name: "{{ param.who }}", source: ../../capsules/agent, entry: true }\n',
  });
  const out = await printed(pkg, "dir=/srv/only-here");
  assert.ok(!out.includes("only-here"), out);
  const [bound] = (JSON.parse(out) as PresetNeedsDocument).reach.rosters;
  assert.deepEqual(bound.stages, [{ stage: "Work {{ param.dir }}", track: null }]);
  assert.equal(bound.members[0].name, "{{ param.who }}");
  assert.equal(members(await needs(pkg, "who=lead"))[0].name, "lead");
});

test("(i) an installed member is listed, and what it may reach is not known", async () => {
  const pkg = makePackage("", {
    "rosters/agent/roster.yaml":
      "roster_version: 1\nmembers:\n  - { name: lead, source: ../../capsules/agent, entry: true }\n" +
      '  - { name: judge, capsule: local/judge, version: "0.2.0", reads_lead: true }\n',
  });
  assert.deepEqual(members(await needs(pkg)), [
    { name: "lead", manifest: "capsules/agent/murmur.yaml", installed: null, readsLead: false, network: [], programs: [], templated: [] },
    { name: "judge", manifest: null, installed: "local/judge@0.2.0", readsLead: true, network: null, programs: null, templated: [] },
  ]);
});

test("(j) a script capsule left out is not listed, and one still undecided is", async () => {
  const pkg = makePackage(
    `parameters:\n${TEXT("kind")}conditional_files:\n  - path: capsules/extra/\n    when: { kind: x }\nscript_capsules: [capsules/extra/murmur.yaml, capsules/tool/murmur.yaml]\n`,
    { "capsules/extra/murmur.yaml": manifest({ network: "[extra.example]" }), "capsules/tool/murmur.yaml": manifest({ shell: "[jq]" }) },
  );
  const extra = { manifest: "capsules/extra/murmur.yaml", network: ["extra.example"], programs: [], templated: [] };
  const tool = { manifest: "capsules/tool/murmur.yaml", network: [], programs: ["jq"], templated: [] };
  assert.deepEqual((await needs(pkg, "kind=y")).reach.scriptCapsules, [tool]);
  assert.deepEqual((await needs(pkg, "kind=x")).reach.scriptCapsules, [extra, tool]);
  const open = await needs(pkg);
  assert.deepEqual(open.reach.scriptCapsules, [extra, tool]);
  assert.deepEqual(open.unresolved, ["kind"]);
});

test("(j) a roster bound by two tracks, by its folder and by its file, is one entry", async () => {
  const pkg = makePackage("", {
    "preset.yaml": `version: 2
name: "Demo"
stages:
  - name: Check
    mode: branch
    default_track: left
    tracks:
      - name: left
        executor: ${executor("agent")}
      - name: right
        executor: ${executor("agent/roster.yaml")}
    advance_on: executor_success
`,
  });
  const { rosters } = (await needs(pkg)).reach;
  assert.deepEqual(rosters.map((r) => [r.path, r.stages, r.members.length]), [["rosters/agent", [{ stage: "Check", track: "left" }, { stage: "Check", track: "right" }], 1]]);
});

test("(k) an allow that is not a list of names is refused, and the program true is a name", async () => {
  const rel = "capsules/agent/murmur.yaml";
  const network = `${rel}: capabilities.network.allow must be a list of names`;
  const shell = `${rel}: capabilities.shell.allow must be a list of names`;
  const cases: [manifest: string, problems: string[]][] = [
    [manifest({ network: "example.org" }), [network]],
    [manifest({ shell: "[bash, { name: git }]" }), [shell]],
    [manifest({ shell: "[bash, null]" }), [shell]],
    [manifest({ network: "{ a: b }", shell: "[[bash]]" }), [network, shell]],
    [`${PLAIN}capabilities: { network: all }\n`, [network]],
    [`${PLAIN}capabilities: [network]\n`, [network, shell]],
  ];
  for (const [text, problems] of cases) assert.deepEqual(await refusal(makePackage("", { [rel]: text })), problems, text);

  const names = await needs(makePackage("", { [rel]: manifest({ shell: "[true, 7, bash]" }) }));
  assert.deepEqual(members(names)[0].programs, ["true", "7", "bash"]);
  for (const text of [PLAIN, `${PLAIN}capabilities:\n`, `${PLAIN}capabilities: { network: , shell: { allow: } }\n`]) {
    const [lead] = members(await needs(makePackage("", { [rel]: text })));
    assert.deepEqual([lead.network, lead.programs], [[], []], text);
  }
  assert.deepEqual(capsulePermissions({ name: "a" }), {});
  assert.deepEqual(allowedItems({ network: { allow: ["a"] } }, "shell"), []);
});

// 12604fd8: a package parameter of type `list`. The declaration checks at load, the one rule
// that reads a list (`checkValue`), the prompt, how an empty list is shown, and the renderer
// writing the items into a flow list while every other place takes the list as text.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";

import { parse } from "yaml";

import { runTransitCli } from "../src/transit/cli.js";
import {
  checkValue,
  displayText,
  INSTALL_RECORD,
  PackageError,
  parsePackageText,
  renderFile,
  resolveValues,
  type PackageParameter,
  type SubstitutionValue,
} from "../src/transit/presetPackage/index.js";
import { formatProvingReport, provingReportJson, type ProvingReport } from "../src/transit/prove/report.js";

const FILE = "/pkg/package.yaml";

function load(parameters: string, rest = ""): ReturnType<typeof parsePackageText> {
  return parsePackageText(`format: 1\nname: p\nversion: "0.1.0"\nparameters:\n${parameters}${rest}`, FILE, "/pkg");
}

/** The problems loading `parameters` gives; fails when it loads. */
function problems(parameters: string, rest = ""): string[] {
  try {
    load(parameters, rest);
  } catch (err) {
    assert.ok(err instanceof PackageError, String(err));
    return [...err.problems];
  }
  assert.fail("the package loaded");
}

const TOOLS = `  - name: tools
    type: list
    question: "Which tools?"
`;

// ── Declaration ────────────────────────────────────────────────────────────

test("a list parameter loads with its pattern, and its default as one string", () => {
  assert.equal(load(`${TOOLS}    default: []\n`).parameters[0].default, "");
  const p = load(`${TOOLS}    pattern: '[a-z]+'\n    default: [python3, cmake]\n`).parameters[0];
  assert.deepEqual([p.type, p.pattern, p.default], ["list", "[a-z]+", "python3 cmake"]);
  assert.equal(load(TOOLS).parameters[0].default, null);
  assert.equal(load(`${TOOLS}    default_from: env:TOOLS\n`).parameters[0].defaultFrom?.kind, "env");
});

test("a default that is not a list of plain items is refused with its field, line and value", () => {
  for (const [written, got] of [
    ["python3", '"python3"'],
    ['""', '""'],
    ["[1]", "[1]"],
    ["[true]", "[true]"],
    ['[a, ""]', '["a",""]'],
    ['["a b"]', '["a b"]'],
    ['["a,b"]', '["a,b"]'],
    ['["a\\n"]', '["a\\n"]'],
    ["[[a]]", '[["a"]]'],
    ["{ a: b }", '{"a":"b"}'],
  ]) {
    assert.deepEqual(problems(`${TOOLS}    default: ${written}\n`), [`${FILE} line 8: parameters[0].default: must be a list of text items without spaces or commas, such as [], got ${got}`]);
  }
});

test("another type's keys on a list are refused, and pattern on a type that takes none names text and list", () => {
  assert.deepEqual(problems(`${TOOLS}    options: [a]\n    min: 1\n`), [
    `${FILE} line 8: parameters[0].options: is only for a select parameter, and this one is list`,
    `${FILE} line 9: parameters[0].min: is only for an integer parameter, and this one is list`,
  ]);
  assert.deepEqual(problems(`${TOOLS}    pattern: '['\n`).length, 1);
  assert.deepEqual(problems(`  - name: on\n    type: boolean\n    question: "On?"\n    pattern: a\n`), [`${FILE} line 8: parameters[0].pattern: is only for a text or list parameter, and this one is boolean`]);
});

test("a condition may not name a list parameter", () => {
  assert.deepEqual(problems(TOOLS, "conditional_files:\n  - path: x/\n    when: { tools: a }\n"), [`${FILE} line 10: conditional_files[0].when.tools: tools is a list parameter; a condition may not name one`]);
});

// ── Values ─────────────────────────────────────────────────────────────────

function list(over: Partial<PackageParameter> = {}): PackageParameter {
  return { name: "tools", type: "list", question: "Which tools?", default: null, defaultFrom: null, exists: null, contains: [], create: false, pattern: null, options: null, min: null, max: null, systemPackages: null, auto: null, ...over };
}

test("checkValue splits on spaces and commas, keeps the first of repeated items, and takes an empty list", () => {
  const ok = (raw: string) => {
    const r = checkValue(list(), raw, { home: "/home/x" });
    return r.ok ? r.value : assert.fail(r.why);
  };
  assert.equal(ok("python3,cmake"), "python3 cmake");
  assert.equal(ok("  python3 , cmake,,\tnode\n"), "python3 cmake node");
  assert.equal(ok("b a b a"), "b a");
  assert.equal(ok(""), "");
  assert.equal(ok(" , "), "");
});

test("checkValue matches the pattern against each whole item and names the first that does not", () => {
  const p = list({ pattern: "[a-z]+|[0-9]+" });
  const opts = { home: "/home/x" };
  assert.deepEqual(checkValue(p, "abc 12", opts), { ok: true, value: "abc 12", create: null });
  assert.deepEqual(checkValue(p, "", opts), { ok: true, value: "", create: null });
  assert.deepEqual(checkValue(p, "abc,g++,a1", opts), { ok: false, why: 'holds "g++", which does not match the pattern [a-z]+|[0-9]+' });
  assert.deepEqual(checkValue(p, "a1", opts), { ok: false, why: 'holds "a1", which does not match the pattern [a-z]+|[0-9]+' });
});

const QUIET = { out: new PassThrough(), projectDir: "/nowhere", home: "/home/x", env: {} };

test("resolveValues: --set, an empty --set over a recorded list, the recorded string, the default, a refusal", async () => {
  const p = list({ pattern: "[a-z0-9]+", default: "" });
  const of = async (sets: [string, string][], recorded: Record<string, unknown> = {}) => {
    const r = await resolveValues([p], { ...QUIET, ask: null, sets: new Map(sets), recorded });
    return [...r.problems, ...r.values.map((v) => [v.value, v.source.kind])];
  };
  assert.deepEqual(await of([["tools", "a,b"]]), [["a b", "set"]]);
  assert.deepEqual(await of([["tools", ""]], { tools: "a b" }), [["", "set"]]);
  assert.deepEqual(await of([], { tools: "a b" }), [["a b", "recorded"]]);
  assert.deepEqual(await of([], { tools: "" }), [["", "recorded"]]);
  assert.deepEqual(await of([]), [["", "default"]]);
  assert.deepEqual(await of([["tools", "a g++"]]), ['parameter tools: "a g++" from --set holds "g++", which does not match the pattern [a-z0-9]+']);
});

test("the prompt says how items are separated and shows an empty default as none", async () => {
  const asked: string[] = [];
  const ask = (answer: string) => async (prompt: string) => {
    asked.push(prompt);
    return answer;
  };
  const base = { ...QUIET, sets: new Map<string, string>(), recorded: {} };
  const empty = await resolveValues([list({ default: "" })], { ...base, ask: ask("") });
  assert.deepEqual(empty.values.map((v) => [v.value, v.source.kind]), [["", "default"]]);
  const given = await resolveValues([list({ default: "a b" })], { ...base, ask: ask("c, d") });
  assert.deepEqual(given.values.map((v) => [v.value, v.source.kind]), [["c d", "answer"]]);
  await resolveValues([list()], { ...base, ask: ask("c") });
  assert.deepEqual(asked, ["Which tools? (separated by spaces) [none] ", "Which tools? (separated by spaces) [a b] ", "Which tools? (separated by spaces) "]);
});

test("displayText shows an empty list as none and every other value as its text", () => {
  assert.deepEqual(["", "a b", true, 6].map(displayText), ["none", "a b", "true", "6"]);
});

test("prove's text report shows an empty list as none, and its JSON keeps the empty string", () => {
  const none = { exercised: 0, of: 0 };
  const report: ProvingReport = {
    preset: { name: "p", file: "/pkg/preset.yaml", digest: "d" },
    package: { name: "p", version: "0.1.0", dir: "/pkg", parameters: [{ name: "tools", value: "", source: "default" }] },
    proving: "/pkg/proving",
    nexus: "0.0.0",
    startedAt: 0,
    endedAt: 0,
    live: false,
    repeat: 1,
    deadlineSecs: 1,
    counts: { steered: 0, planted: 0, control: 0 },
    handovers: [],
    canaries: [],
    coverage: { stages: [], outcomes: [], loops: [], exits: [], caps: [], gates: [], totals: { stages: none, outcomes: none, loops: none, exits: none, caps: none, gates: none } },
    judges: [],
    problems: [],
    root: "/tmp/x",
    cleanup: { removed: [], kept: null, left: [], errors: [] },
    exitCode: 0,
  };
  assert.match(formatProvingReport(report), /^parameters\n {2}tools +none +default$/m);
  assert.deepEqual((provingReportJson(report).package as ProvingReport["package"])?.parameters[0].value, "");
});

// ── Rendering ──────────────────────────────────────────────────────────────

function vals(entries: Record<string, [string | boolean | number, SubstitutionValue["type"]]>): Map<string, SubstitutionValue> {
  return new Map(Object.entries(entries).map(([k, [value, type]]) => [k, { value, type }]));
}

function render(rel: string, text: string, values: Map<string, SubstitutionValue>) {
  const r = renderFile(rel, Buffer.from(text), values);
  return { text: r.bytes.toString("utf8"), packageErrors: r.packageErrors, refusals: r.refusals };
}

/** `text` with `tools` filled in; fails on any problem. */
function filled(text: string, tools: string): string {
  const r = render("m.yaml", text, vals({ tools: [tools, "list"], label: ["x", "text"] }));
  assert.deepEqual([r.packageErrors, r.refusals], [[], []], text);
  return r.text;
}

test("a placeholder that is an item of a flow list becomes the items, and the rest stays byte for byte", () => {
  assert.equal(filled('allow:  [bash,  "{{ param.tools }}"]   # c\nb: 1\n', "python3 cmake"), "allow:  [bash,  python3, cmake]   # c\nb: 1\n");
  assert.equal(filled(`allow: ['{{param.tools}}', bash]\n`, "a"), "allow: [a, bash]\n");
  assert.equal(filled('- ["{{ param.tools }}"]\n', "a b"), "- [a, b]\n");
  const odd = filled('a: ["{{ param.tools }}"]\n', "600 true null a:b #x *y [z]");
  assert.deepEqual(parse(odd).a, ["600", "true", "null", "a:b", "#x", "*y", "[z]"], odd);
});

test("items the list already holds are left out, whatever their quotes", () => {
  assert.equal(filled('a: [python3, "cmake", true, "{{ param.label }}", "{{ param.tools }}"]\n', "cmake node python3 x true"), 'a: [python3, "cmake", true, "x", node]\n');
  assert.equal(filled('a: [python3, "{{ param.tools }}"]\n', "python3"), "a: [python3]\n");
  assert.equal(filled('a: [[python3], "{{ param.tools }}"]\n', "python3"), "a: [[python3], python3]\n", "only the items of that list count");
});

test("an empty list takes its comma with it, in every place of a list", () => {
  for (const [text, want] of [
    ['a: [x, "{{ param.tools }}"]\n', "a: [x]\n"],
    ['a: [x, "{{ param.tools }}", y]\n', "a: [x, y]\n"],
    ['a: ["{{ param.tools }}", y]\n', "a: [y]\n"],
    ['a: ["{{ param.tools }}" , y]\n', "a: [y]\n"],
    ['a: ["{{ param.tools }}"]\n', "a: []\n"],
    ['a: ["{{ param.tools }}",]\n', "a: []\n"],
    ['a: [x, "{{ param.tools }}",]\n', "a: [x,]\n"],
    ['a: [[x], "{{ param.tools }}"]\n', "a: [[x]]\n"],
    ['a: [\n  x,\n  "{{ param.tools }}"\n]\n', "a: [\n  x\n]\n"],
    ['a: [\n  x, # one, two\n  "{{ param.tools }}"\n]\n', "a: [\n  x # one, two\n  \n]\n"],
    ['a: [\n  "{{ param.tools }}" # one, two\n  , y\n]\n', "a: [\n   # one, two\n  y\n]\n"],
    ['a: ["{{ param.tools }}", # one\n  y]\n', "a: [ # one\n  y]\n"],
  ]) {
    const got = filled(text, "");
    assert.equal(got, want);
    assert.deepEqual(parse(got), parse(want));
  }
});

test("an item of a list written with dashes, and a second list placeholder in one list, are package errors", () => {
  const v = vals({ tools: ["", "list"], more: ["a", "list"] });
  assert.deepEqual(render("m.yaml", 'b: 1\na:\n  - x\n  - "{{ param.tools }}"\n', v).packageErrors, [
    "m.yaml line 4: {{ param.tools }} is an item of a list written with dashes; a list parameter may fill only a list written as [ … ]",
  ]);
  assert.deepEqual(render("m.yaml", 'a: [x, "{{ param.tools }}",\n  "{{ param.more }}"]\n', v).packageErrors, [
    "m.yaml line 2: {{ param.more }} is the second list parameter in one list; a list written as [ … ] may hold only one",
  ]);
  assert.deepEqual(render("m.yaml", 'a: ["{{ param.tools }}"]\nb: ["{{ param.more }}"]\n', v), { text: "a: []\nb: [a]\n", packageErrors: [], refusals: [] });
});

test("anywhere else a list is text", () => {
  assert.equal(filled('a: "{{ param.tools }}"\nb: ["+{{ param.tools }}"]\nc: { d: "{{ param.tools }}" }\n', "p q"), 'a: "p q"\nb: ["+p q"]\nc: { d: "p q" }\n');
  assert.equal(filled('a: "{{ param.tools }}"\n', ""), 'a: ""\n');
  assert.equal(filled('- "with {{ param.tools }}"\n', "p q"), '- "with p q"\n');
  assert.equal(filled('a: [x, !!str "{{ param.tools }}"]\n', "p q"), 'a: [x, !!str "p q"]\n');
  assert.equal(filled("# {{ param.tools }}\na: |\n  {{ param.tools }}\n", "p q"), "# p q\na: |\n  p q\n");
  assert.equal(render("x.conf", 'T="{{ param.tools }}"\n', vals({ tools: ["", "list"] })).text, 'T=""\n');
  assert.equal(render("x.conf", 'T="{{ param.tools }}"\n', vals({ tools: ["p q", "list"] })).text, 'T="p q"\n');
});

// ── An install ─────────────────────────────────────────────────────────────

test("an install lists an empty list as none and records it as an empty string", async (t) => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-list-parameter-")));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const pkg = path.join(tmp, "pkg");
  const project = path.join(tmp, "project");
  fs.mkdirSync(pkg);
  fs.mkdirSync(project);
  fs.writeFileSync(path.join(pkg, "package.yaml"), `format: 1\nname: p\nversion: "0.1.0"\nparameters:\n${TOOLS}    default: []\n`);
  fs.writeFileSync(path.join(pkg, "preset.yaml"), 'version: 2\nname: "P"\nstages:\n  - { name: Todo, executor: null, advance_on: manual }\n  - { name: Done, executor: null, advance_on: manual }\n');
  fs.writeFileSync(path.join(pkg, "tools.conf"), 'TOOLS="{{ param.tools }}"\n');
  const install = async (...more: string[]) => {
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    let out = "";
    for (const s of [stdout, stderr]) s.on("data", (c) => (out += c));
    const code = await runTransitCli(["preset", "install", pkg, "--project", project, "--yes", "--no-install", ...more], { cwd: tmp, stdout, stderr, interactive: false, hostName: "test-host", presetInstall: { env: {}, home: tmp } });
    assert.equal(code, 0, out);
    return out;
  };
  const recorded = () => JSON.parse(fs.readFileSync(path.join(project, ".nexus", "transit", INSTALL_RECORD), "utf8")).values.tools;
  const conf = () => fs.readFileSync(path.join(project, ".nexus", "transit", "tools.conf"), "utf8");
  assert.match(await install(), /^ {2}tools +none +default$/m);
  assert.deepEqual([recorded(), conf()], ["", 'TOOLS=""\n']);
  assert.match(await install("--set", "tools=b,a"), /^ {2}tools +b a +--set$/m);
  assert.deepEqual([recorded(), conf()], ["b a", 'TOOLS="b a"\n']);
  assert.match(await install("--set", "tools="), /^ {2}tools +none +--set$/m);
  assert.deepEqual([recorded(), conf()], ["", 'TOOLS=""\n']);
});

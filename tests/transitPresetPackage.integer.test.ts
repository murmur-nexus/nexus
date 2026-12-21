// 41b7ea1b: a package parameter of type `integer`, with `min` and `max`. The declaration
// checks at load, the one text rule for a whole number (`parseWholeNumber`), `checkValue`'s
// range, the prompt's range hint, and the renderer writing a YAML value that is exactly
// one integer placeholder as a plain YAML integer, so `mur install --frozen` takes it.
// Text around a placeholder, a text parameter's "600", comments, block scalars and text
// files keep their present behaviour. No CLI here: transitPresetInstall.integer.test.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";

import { parse } from "yaml";

import {
  checkValue,
  PackageError,
  parsePackageText,
  parseWholeNumber,
  renderFile,
  resolveValues,
  type PackageParameter,
  type SubstitutionValue,
} from "../src/transit/presetPackage/index.js";

const FILE = "/pkg/package.yaml";

function load(parameters: string): ReturnType<typeof parsePackageText> {
  return parsePackageText(`format: 1\nname: p\nversion: "0.1.0"\nparameters:\n${parameters}`, FILE, "/pkg");
}

/** The problems loading `parameters` gives; fails when it loads. */
function problems(parameters: string): string[] {
  try {
    load(parameters);
  } catch (err) {
    assert.ok(err instanceof PackageError, String(err));
    return [...err.problems];
  }
  assert.fail("the package loaded");
}

const CPU = `  - name: cpu_percent
    type: integer
    question: "How many percent?"
`;

// ── Declaration ────────────────────────────────────────────────────────────

test("an integer parameter loads with its default, min and max; other types get null min and max", () => {
  const pkg = load(`${CPU}    default: 400\n    min: 100\n    max: 800\n  - name: label\n    type: text\n    question: "Label?"\n    default: "600"\n`);
  const [cpu, label] = pkg.parameters;
  assert.equal(cpu.type, "integer");
  assert.equal(cpu.default, 400);
  assert.equal(cpu.min, 100);
  assert.equal(cpu.max, 800);
  assert.equal(label.default, "600");
  assert.equal(label.min, null);
  assert.equal(label.max, null);
  const bare = load(CPU).parameters[0];
  assert.deepEqual([bare.default, bare.min, bare.max], [null, null, null]);
  const negative = load(`${CPU}    default: -5\n    min: -10\n    max: 0\n`).parameters[0];
  assert.deepEqual([negative.default, negative.min, negative.max], [-5, -10, 0]);
  assert.equal(load(`${CPU}    default_from: env:CPU\n`).parameters[0].defaultFrom?.kind, "env", "default_from is allowed");
});

test("a default that is not a YAML integer is refused with its field, line and value", () => {
  assert.deepEqual(problems(`${CPU}    default: "400"\n`), [`${FILE} line 8: parameters[0].default: must be a whole number (unquoted), got "400"`]);
  assert.deepEqual(problems(`${CPU}    default: 4.5\n`), [`${FILE} line 8: parameters[0].default: must be a whole number (unquoted), got 4.5`]);
  assert.deepEqual(problems(`${CPU}    default: 4.0\n`), [`${FILE} line 8: parameters[0].default: must be a whole number (unquoted), got 4.0`]);
  assert.deepEqual(problems(`${CPU}    default: true\n`), [`${FILE} line 8: parameters[0].default: must be a whole number (unquoted), got true`]);
  assert.deepEqual(problems(`${CPU}    default: 9007199254740993\n`), [
    `${FILE} line 8: parameters[0].default: must be a whole number from -9007199254740991 to 9007199254740991, got 9007199254740992`,
  ]);
});

test("min or max that is not a whole number, and min above max, are refused", () => {
  assert.deepEqual(problems(`${CPU}    min: "1"\n    max: 2.5\n`), [
    `${FILE} line 8: parameters[0].min: must be a whole number, got "1"`,
    `${FILE} line 9: parameters[0].max: must be a whole number, got 2.5`,
  ]);
  assert.deepEqual(problems(`${CPU}    min: 800\n    max: 100\n`), [`${FILE} line 8: parameters[0].min: min 800 is above max 100`]);
});

test("a default outside min…max is refused, naming the parameter", () => {
  assert.deepEqual(problems(`${CPU}    default: 900\n    min: 100\n    max: 800\n`), [`${FILE} line 8: parameters[0].default: cpu_percent's default 900 is above max 800`]);
  assert.deepEqual(problems(`${CPU}    default: 50\n    min: 100\n`), [`${FILE} line 8: parameters[0].default: cpu_percent's default 50 is below min 100`]);
});

test("min and max on another type, and another type's keys on an integer, are refused through only(), with 'an integer'", () => {
  assert.deepEqual(problems(`  - name: label\n    type: text\n    question: "Label?"\n    min: 1\n    max: 2\n`), [
    `${FILE} line 8: parameters[0].min: is only for an integer parameter, and this one is text`,
    `${FILE} line 9: parameters[0].max: is only for an integer parameter, and this one is text`,
  ]);
  assert.deepEqual(problems(`${CPU}    pattern: "^[0-9]+$"\n    options: [a]\n    exists: file\n`), [
    `${FILE} line 10: parameters[0].exists: is only for a path parameter, and this one is integer`,
    `${FILE} line 8: parameters[0].pattern: is only for a text or list parameter, and this one is integer`,
    `${FILE} line 9: parameters[0].options: is only for a select parameter, and this one is integer`,
  ]);
});

test("the unknown-key and type messages list min, max and integer; every problem is reported together", () => {
  const got = problems(`${CPU}    least: 1\n  - name: x\n    type: number\n    question: "X?"\n`);
  assert.deepEqual(got, [
    `${FILE} line 8: parameters[0].least: unknown key; a parameter takes name, type, question, default, default_from, exists, contains, create, pattern, options, min, max, system_packages, auto`,
    `${FILE} line 10: parameters[1].type: must be one of text, path, boolean, select, integer, list, got "number"`,
  ]);
});

// ── One text rule for a whole number ───────────────────────────────────────

test("parseWholeNumber accepts -?(0|[1-9][0-9]*) inside the safe range, trimmed, and nothing else", () => {
  assert.equal(parseWholeNumber("600"), 600);
  assert.equal(parseWholeNumber("0"), 0);
  assert.equal(parseWholeNumber("-3"), -3);
  assert.equal(parseWholeNumber("  600\n"), 600);
  assert.equal(parseWholeNumber(String(Number.MAX_SAFE_INTEGER)), Number.MAX_SAFE_INTEGER);
  assert.equal(parseWholeNumber(String(-Number.MAX_SAFE_INTEGER)), -Number.MAX_SAFE_INTEGER);
  for (const bad of ["+600", "0600", "6.5", "6e2", "0x10", "abc", "", " ", "-", "600 1", "9007199254740992", "99999999999999999999"]) {
    assert.equal(parseWholeNumber(bad), null, JSON.stringify(bad));
  }
});

function integer(min: number | null, max: number | null): PackageParameter {
  return { name: "cpu_percent", type: "integer", question: "How many percent?", default: null, defaultFrom: null, exists: null, contains: [], create: false, pattern: null, options: null, min, max, systemPackages: null, auto: null };
}

test("checkValue for an integer: the text rule, a number raw, then the range; the value is a number", () => {
  const p = integer(100, 800);
  const home = "/home/x";
  assert.deepEqual(checkValue(p, "600", { home }), { ok: true, value: 600, create: null });
  assert.deepEqual(checkValue(p, 600, { home }), { ok: true, value: 600, create: null });
  assert.deepEqual(checkValue(p, " 100 ", { home, answering: true }), { ok: true, value: 100, create: null });
  assert.deepEqual(checkValue(p, "800", { home }), { ok: true, value: 800, create: null });
  for (const bad of ["+600", "0600", "6.5", "6e2", "0x10", "abc", ""]) assert.deepEqual(checkValue(p, bad, { home }), { ok: false, why: "is not a whole number" }, bad);
  assert.deepEqual(checkValue(p, 6.5, { home }), { ok: false, why: "is not a whole number" });
  assert.deepEqual(checkValue(p, true, { home }), { ok: false, why: "is not a whole number" });
  assert.deepEqual(checkValue(p, "900", { home }), { ok: false, why: "is above the largest value 800" });
  assert.deepEqual(checkValue(p, "50", { home }), { ok: false, why: "is below the smallest value 100" });
  assert.deepEqual(checkValue(integer(null, null), "-3", { home }), { ok: true, value: -3, create: null });
});

// ── Resolving ──────────────────────────────────────────────────────────────

test("resolveValues: --set, a recorded number, a recorded string, a bad recorded value, the default", async () => {
  const p = { ...integer(100, 800), default: 400 };
  const base = { ask: null, out: new PassThrough(), projectDir: "/nowhere", home: "/home/x", env: {} };
  const set = await resolveValues([p], { ...base, sets: new Map([["cpu_percent", "600"]]), recorded: {} });
  assert.deepEqual(set.problems, []);
  assert.deepEqual(set.values.map((v) => [v.value, v.source.kind]), [[600, "set"]]);
  const recNumber = await resolveValues([p], { ...base, sets: new Map(), recorded: { cpu_percent: 700 } });
  assert.deepEqual(recNumber.values.map((v) => [v.value, v.source.kind]), [[700, "recorded"]]);
  const recString = await resolveValues([p], { ...base, sets: new Map(), recorded: { cpu_percent: "600" } });
  assert.deepEqual(recString.values.map((v) => [v.value, v.source.kind]), [[600, "recorded"]], "a record from when the parameter was text still works");
  const recBad = await resolveValues([p], { ...base, sets: new Map(), recorded: { cpu_percent: 900 } });
  assert.deepEqual(recBad.problems, ["parameter cpu_percent: 900 from the recorded value is above the largest value 800; give another with --set cpu_percent=<value>"]);
  const recList = await resolveValues([p], { ...base, sets: new Map(), recorded: { cpu_percent: [1] } });
  assert.deepEqual(recList.problems, ["parameter cpu_percent: the recorded value [1] is not text, a number or a boolean; give one with --set cpu_percent=<value>"]);
  const def = await resolveValues([p], { ...base, sets: new Map(), recorded: {} });
  assert.deepEqual(def.values.map((v) => [v.value, v.source.kind]), [[400, "default"]]);
  const env = await resolveValues([{ ...p, defaultFrom: { kind: "env", name: "CPU" } }], { ...base, env: { CPU: "6.5" }, sets: new Map(), recorded: {} });
  assert.deepEqual(env.problems, [`parameter cpu_percent: "6.5" from $CPU is not a whole number`]);
});

test("the prompt carries the range hint, and an answer is checked by the same rule", async () => {
  const asked: string[] = [];
  const answers = ["abc", "900", "600"];
  const out = new PassThrough();
  let said = "";
  out.on("data", (c) => (said += c));
  const ask = async (prompt: string) => {
    asked.push(prompt);
    return answers.shift() ?? null;
  };
  const base = { sets: new Map<string, string>(), recorded: {}, out, projectDir: "/nowhere", home: "/home/x", env: {} };
  const r = await resolveValues([{ ...integer(100, 800), default: 400 }], { ...base, ask });
  assert.deepEqual(r.values.map((v) => [v.value, v.source.kind]), [[600, "answer"]]);
  assert.equal(asked[0], "How many percent? (a whole number from 100 to 800) [400] ");
  assert.equal(said, `  "abc" is not a whole number\n  "900" is above the largest value 800\n`);
  const hints: string[] = [];
  const one = async (prompt: string) => {
    hints.push(prompt);
    return "5";
  };
  for (const [min, max] of [[1, null], [null, 9], [null, null]] as const) await resolveValues([integer(min, max)], { ...base, ask: one });
  assert.deepEqual(hints, ["How many percent? (a whole number, at least 1) ", "How many percent? (a whole number, at most 9) ", "How many percent? (a whole number) "]);
});

// ── Rendering ──────────────────────────────────────────────────────────────

function vals(entries: Record<string, [string | boolean | number, SubstitutionValue["type"]]>): Map<string, SubstitutionValue> {
  return new Map(Object.entries(entries).map(([k, [value, type]]) => [k, { value, type }]));
}

function render(rel: string, text: string, values: Map<string, SubstitutionValue>) {
  const r = renderFile(rel, Buffer.from(text), values);
  return { text: r.bytes.toString("utf8"), packageErrors: r.packageErrors, refusals: r.refusals };
}

const CPU600 = vals({ cpu_percent: [600, "integer"] });

test("a value that is exactly one integer placeholder, double-quoted, becomes a plain YAML integer", () => {
  const r = render("capsules/probe/murmur.yaml", `name: probe\ncapabilities:\n  resources:\n    cgroup_cpu_percent: "{{ param.cpu_percent }}"\n`, CPU600);
  assert.deepEqual([r.packageErrors, r.refusals], [[], []]);
  assert.equal(r.text, "name: probe\ncapabilities:\n  resources:\n    cgroup_cpu_percent: 600\n");
  const v = parse(r.text).capabilities.resources.cgroup_cpu_percent;
  assert.equal(typeof v, "number");
  assert.equal(v, 600);
});

test("single-quoted, flow-mapping and list forms, a negative value and a preset's max_concurrent_capsules are YAML integers too", () => {
  const single = render("m.yaml", `cpu: '{{param.cpu_percent}}'\n`, CPU600);
  assert.equal(single.text, "cpu: 600\n");
  assert.equal(parse(single.text).cpu, 600);
  const flow = render("m.yaml", `limits: { cpu: "{{ param.cpu_percent }}", name: x }\n`, CPU600);
  assert.equal(flow.text, `limits: { cpu: 600, name: x }\n`);
  assert.deepEqual(parse(flow.text).limits, { cpu: 600, name: "x" });
  const list = render("m.yaml", `cpus:\n  - "{{ param.cpu_percent }}"\n  - [ "{{ param.cpu_percent }}" ]\n`, CPU600);
  assert.deepEqual(parse(list.text).cpus, [600, [600]]);
  const negative = render("m.yaml", `offset: "{{ param.cpu_percent }}"\n`, vals({ cpu_percent: [-5, "integer"] }));
  assert.equal(negative.text, "offset: -5\n");
  assert.equal(parse(negative.text).offset, -5);
  const big = render("m.yaml", `memory_bytes: "{{ param.cpu_percent }}"\n`, vals({ cpu_percent: [274877906944, "integer"] }));
  assert.equal(parse(big.text).memory_bytes, 274877906944);
  const preset = render("preset.yaml", `version: 2\nname: "x"\nmax_concurrent_capsules: "{{ param.capsules }}"\n`, vals({ capsules: [2, "integer"] }));
  assert.equal(preset.text, "version: 2\nname: \"x\"\nmax_concurrent_capsules: 2\n");
  assert.equal(parse(preset.text).max_concurrent_capsules, 2);
  for (const r of [single, flow, list, negative, big, preset]) assert.deepEqual([r.packageErrors, r.refusals], [[], []]);
});

test("unchanged: a text '600' stays a string, unquoted is refused, text around a placeholder stays a string", () => {
  const text = render("m.yaml", `label: "{{ param.label }}"\n`, vals({ label: ["600", "text"] }));
  assert.equal(text.text, `label: "600"\n`);
  assert.equal(parse(text.text).label, "600");
  const select = render("m.yaml", `mode: "{{ param.mode }}"\n`, vals({ mode: ["600", "select"] }));
  assert.equal(parse(select.text).mode, "600");
  const unquoted = render("m.yaml", `cpu: {{ param.cpu_percent }}\n`, CPU600);
  assert.deepEqual(unquoted.packageErrors, [
    `m.yaml line 1: {{ param.cpu_percent }} stands outside any scalar value (in a key, an anchor or a tag, or unquoted at the start of a value, where YAML reads { as a mapping); a parameter may stand only in a value: write "{{ param.cpu_percent }}"`,
  ]);
  const key = render("m.yaml", `"{{ param.cpu_percent }}": x\n`, CPU600);
  assert.deepEqual(key.packageErrors, ["m.yaml line 1: {{ param.cpu_percent }} stands in a mapping key; a parameter may stand only in a value"]);
  const plus = render("m.yaml", `a: "+{{ param.cpu_percent }}"\nb: "{{ param.cpu_percent }}%"\n`, CPU600);
  assert.equal(plus.text, `a: "+600"\nb: "600%"\n`);
  assert.deepEqual(parse(plus.text), { a: "+600", b: "600%" });
});

test("unchanged: a comment, a block scalar and a text file splice the digits and never refuse them", () => {
  const yaml = render("m.yaml", `# cpu {{ param.cpu_percent }} percent\nnote: |\n  cpu {{ param.cpu_percent }}\nname: probe\n`, vals({ cpu_percent: [-600, "integer"] }));
  assert.deepEqual([yaml.packageErrors, yaml.refusals], [[], []]);
  assert.equal(yaml.text, "# cpu -600 percent\nnote: |\n  cpu -600\nname: probe\n");
  const conf = render("scripts/limits.conf", `CPU={{ param.cpu_percent }}\nLABEL="{{ param.label }}"\n`, vals({ cpu_percent: [600, "integer"], label: ["600", "text"] }));
  assert.deepEqual([conf.packageErrors, conf.refusals], [[], []]);
  assert.equal(conf.text, `CPU=600\nLABEL="600"\n`);
});

// 7fe1c8be: an integer parameter that declares `auto: cpu` or `auto: memory` takes the value
// `auto`, its value when nothing else gives one. The declaration checks at load, `checkValue`,
// `resolveValues` and `packageValues` with `auto`, the prompt, the board's share
// (`boardShareOf`), the CPU and memory shares worked out from a host, the renderer leaving
// an `auto: cpu` key out of a YAML block mapping (and refusing it anywhere else), the share
// spliced as text elsewhere, the preset file's refusal, and `typedValues` refusing an
// `auto` nobody worked out. No CLI here: transitPresetInstall.auto.test.ts.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";

import { parse } from "yaml";

import {
  AUTO_MEMORY_STEP_BYTES,
  autoCpuSharePercent,
  autoHostOf,
  autoMemoryBytes,
  autoParameters,
  boardShareOf,
  checkValue,
  isAuto,
  PackageError,
  packageFileProblems,
  packageValues,
  parsePackageText,
  readPackage,
  renderFile,
  resolveValues,
  typedValues,
  workOutAutoValues,
  type PackageParameter,
  type SubstitutionValue,
} from "../src/transit/presetPackage/index.js";

const FILE = "/pkg/package.yaml";
const FIXTURE = path.resolve(import.meta.dirname, "fixtures", "preset-packages", "auto-param");
const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-preset-auto-unit-")));
after(() => fs.rmSync(TMP, { recursive: true, force: true }));

function load(parameters: string): ReturnType<typeof parsePackageText> {
  return parsePackageText(`format: 1\nname: p\nversion: "0.1.0"\nparameters:\n${parameters}`, FILE, "/pkg");
}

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

test("auto: cpu and auto: memory load on an integer parameter, with the default as the fallback; others have auto null", () => {
  const pkg = load(`${CPU}    auto: cpu\n    default: 400\n    min: 50\n    max: 6400\n  - name: mem\n    type: integer\n    question: "Mem?"\n    auto: memory\n    default: 2147483648\n  - name: plain\n    type: integer\n    question: "N?"\n    default: 2\n`);
  assert.deepEqual(
    pkg.parameters.map((p) => [p.name, p.auto, p.default]),
    [
      ["cpu_percent", "cpu", 400],
      ["mem", "memory", 2147483648],
      ["plain", null, 2],
    ],
  );
});

test("every way to declare auto wrongly is refused with its field and line", () => {
  assert.deepEqual(problems(`  - name: label\n    type: text\n    question: "L?"\n    auto: cpu\n    default: "x"\n`), [
    `${FILE} line 8: parameters[0].auto: is only for an integer parameter, and this one is text`,
  ]);
  assert.deepEqual(problems(`${CPU}    auto: disk\n    default: 400\n`), [`${FILE} line 8: parameters[0].auto: must be cpu or memory, got "disk"`]);
  assert.deepEqual(problems(`${CPU}    auto: true\n    default: 400\n`), [`${FILE} line 8: parameters[0].auto: must be cpu or memory, got true`]);
  assert.deepEqual(problems(`${CPU}    auto: cpu\n`), [
    `${FILE} line 8: parameters[0].auto: cpu_percent takes auto, so it needs a default: the whole number auto gives where the host cannot be read`,
  ]);
  assert.deepEqual(problems(`${CPU}    auto: cpu\n    default: 400\n    default_from: env:CPU\n`), [
    `${FILE} line 10: parameters[0].default_from: cannot go with auto: when nothing gives cpu_percent a value, it is auto`,
  ]);
  assert.deepEqual(problems(`${CPU}    default: auto\n`), [
    `${FILE} line 8: parameters[0].default: must be a whole number (unquoted), got "auto"; to make auto the default, write auto: cpu or auto: memory`,
  ]);
  assert.deepEqual(problems(`${CPU}    auto: memory\n    default: auto\n`), [
    `${FILE} line 9: parameters[0].default: must be a whole number (unquoted), got "auto"; to make auto the default, write auto: cpu or auto: memory`,
  ]);
  // The default stays checked against min and max.
  assert.deepEqual(problems(`${CPU}    auto: cpu\n    default: 10\n    min: 50\n`), [`${FILE} line 9: parameters[0].default: cpu_percent's default 10 is below min 50`]);
});

// ── Values ─────────────────────────────────────────────────────────────────

function param(over: Partial<PackageParameter> = {}): PackageParameter {
  return {
    name: "cpu_percent",
    type: "integer",
    question: "How many percent?",
    default: 400,
    defaultFrom: null,
    exists: null,
    contains: [],
    create: false,
    pattern: null,
    options: null,
    min: 50,
    max: 6400,
    systemPackages: null,
    auto: "cpu",
    ...over,
  };
}

test("checkValue takes auto only for a parameter that declares auto:", () => {
  const home = "/home/x";
  assert.deepEqual(checkValue(param(), "auto", { home }), { ok: true, value: "auto", create: null });
  assert.deepEqual(checkValue(param(), " auto ", { home, answering: true }), { ok: true, value: "auto", create: null });
  assert.deepEqual(checkValue(param(), "600", { home }), { ok: true, value: 600, create: null });
  assert.deepEqual(checkValue(param(), "7000", { home }), { ok: false, why: "is above the largest value 6400" });
  assert.deepEqual(checkValue(param({ auto: null }), "auto", { home }), { ok: false, why: "is not a whole number" });
  assert.deepEqual(checkValue(param(), "Auto", { home }), { ok: false, why: "is not a whole number" });
});

test("resolveValues: auto is the value nothing else gives; --set, a recorded auto and a recorded number", async () => {
  const base = { ask: null, out: new PassThrough(), projectDir: "/nowhere", home: "/home/x", env: {} };
  const none = await resolveValues([param()], { ...base, sets: new Map(), recorded: {} });
  assert.deepEqual(none.values.map((v) => [v.value, v.source.kind]), [["auto", "default"]]);
  const set = await resolveValues([param()], { ...base, sets: new Map([["cpu_percent", "600"]]), recorded: { cpu_percent: "auto" } });
  assert.deepEqual(set.values.map((v) => [v.value, v.source.kind]), [[600, "set"]]);
  const setAuto = await resolveValues([param()], { ...base, sets: new Map([["cpu_percent", "auto"]]), recorded: { cpu_percent: 600 } });
  assert.deepEqual(setAuto.values.map((v) => [v.value, v.source.kind]), [["auto", "set"]]);
  const recAuto = await resolveValues([param()], { ...base, sets: new Map(), recorded: { cpu_percent: "auto" } });
  assert.deepEqual(recAuto.values.map((v) => [v.value, v.source.kind]), [["auto", "recorded"]]);
  // An older record's number is kept, never turned into auto.
  const recNumber = await resolveValues([param()], { ...base, sets: new Map(), recorded: { cpu_percent: 400 } });
  assert.deepEqual(recNumber.values.map((v) => [v.value, v.source.kind]), [[400, "recorded"]]);
  // A parameter without auto: refuses it from --set.
  const refused = await resolveValues([param({ auto: null })], { ...base, sets: new Map([["cpu_percent", "auto"]]), recorded: {} });
  assert.deepEqual(refused.problems, ['parameter cpu_percent: "auto" from --set is not a whole number']);
  // Without auto:, the default is still the fallback.
  const plain = await resolveValues([param({ auto: null })], { ...base, sets: new Map(), recorded: {} });
  assert.deepEqual(plain.values.map((v) => [v.value, v.source.kind]), [[400, "default"]]);
});

test("packageValues: auto from the package alone, a recorded number kept", () => {
  assert.deepEqual(packageValues([param()], new Map()).values.map((v) => [v.value, v.source.kind]), [["auto", "default"]]);
  assert.deepEqual(packageValues([param()], new Map(), { cpu_percent: 800 }).values.map((v) => [v.value, v.source.kind]), [[800, "recorded"]]);
  assert.deepEqual(packageValues([param()], new Map([["cpu_percent", "auto"]]), { cpu_percent: 800 }).values.map((v) => [v.value, v.source.kind]), [["auto", "set"]]);
  assert.deepEqual(packageValues([param({ auto: null })], new Map([["cpu_percent", "auto"]])).problems, ['parameter cpu_percent: "auto" from --set is not a whole number']);
});

test("the prompt names auto in its hint and shows [auto]; an empty answer and the answer auto both give auto", async () => {
  const out = new PassThrough();
  const base = { sets: new Map<string, string>(), recorded: {}, out, projectDir: "/nowhere", home: "/home/x", env: {} };
  for (const answer of ["", "auto"]) {
    const asked: string[] = [];
    const r = await resolveValues([param()], {
      ...base,
      ask: async (prompt) => {
        asked.push(prompt);
        return answer;
      },
    });
    assert.deepEqual(asked, ["How many percent? (a whole number from 50 to 6400, or auto) [auto] "], JSON.stringify(answer));
    assert.deepEqual(r.values.map((v) => [v.value, v.source.kind]), [["auto", answer === "" ? "default" : "answer"]], JSON.stringify(answer));
  }
  const hints: string[] = [];
  for (const over of [{ max: null }, { min: null }, { min: null, max: null }]) {
    await resolveValues([param(over)], {
      ...base,
      ask: async (prompt) => {
        hints.push(prompt);
        return "500";
      },
    });
  }
  assert.deepEqual(hints, [
    "How many percent? (a whole number, at least 50, or auto) [auto] ",
    "How many percent? (a whole number, at most 6400, or auto) [auto] ",
    "How many percent? (a whole number, or auto) [auto] ",
  ]);
});

// ── Working auto out ───────────────────────────────────────────────────────

test("boardShareOf: max_concurrent_capsules absent, auto or a number, and the memory reserve", () => {
  assert.deepEqual(boardShareOf("version: 2\n"), { capsules: 1, memoryReserveBytes: 2 ** 30 });
  assert.deepEqual(boardShareOf("max_concurrent_capsules: auto\n"), { capsules: 1, memoryReserveBytes: 2 ** 30 });
  assert.deepEqual(boardShareOf("max_concurrent_capsules: null\n"), { capsules: 1, memoryReserveBytes: 2 ** 30 });
  assert.deepEqual(boardShareOf("max_concurrent_capsules: 0\n"), { capsules: 1, memoryReserveBytes: 2 ** 30 });
  assert.deepEqual(boardShareOf("max_concurrent_capsules: 3\ncapacity:\n  memory_reserve: 4GiB\n"), { capsules: 3, memoryReserveBytes: 4 * 2 ** 30 });
  assert.deepEqual(boardShareOf("max_concurrent_capsules: 2\ncapacity: { memory_reserve: 512MiB }\n"), { capsules: 2, memoryReserveBytes: 512 * 2 ** 20 });
  assert.deepEqual(boardShareOf("capacity:\n  memory_reserve: lots\n"), { capsules: 1, memoryReserveBytes: 2 ** 30 });
  assert.deepEqual(boardShareOf(": not yaml : ["), { capsules: 1, memoryReserveBytes: 2 ** 30 });
});

const MEMORY = param({ name: "memory_bytes", auto: "memory", default: 2147483648, min: 536870912, max: 68719476736 });
const SHARE3 = { capsules: 3, memoryReserveBytes: 2 ** 30 };

test("the memory and CPU shares: the worked examples, the min floor, and no host", () => {
  const big = { vcpus: 32, memTotalBytes: 137438953472 };
  assert.deepEqual(autoMemoryBytes(MEMORY, SHARE3, big), { value: 45097156608, from: "host" });
  assert.deepEqual(autoCpuSharePercent(param(), SHARE3, big), { value: 1066, from: "host" });
  const suite = { vcpus: 64, memTotalBytes: 2 ** 40 };
  assert.deepEqual(autoMemoryBytes(MEMORY, SHARE3, suite), { value: 366145961984, from: "host" });
  assert.deepEqual(autoCpuSharePercent(param(), SHARE3, suite), { value: 2133, from: "host" });
  assert.equal(45097156608 % AUTO_MEMORY_STEP_BYTES, 0);
  // No memory figure: the default; no host at all: both defaults.
  assert.deepEqual(autoMemoryBytes(MEMORY, SHARE3, { vcpus: 32, memTotalBytes: null }), { value: 2147483648, from: "default" });
  assert.deepEqual(autoMemoryBytes(MEMORY, SHARE3, null), { value: 2147483648, from: "default" });
  assert.deepEqual(autoCpuSharePercent(param(), SHARE3, null), { value: 400, from: "default" });
  // The floor: min, else one step (memory) or 1 (cpu). max does not bound auto.
  const tiny = { vcpus: 1, memTotalBytes: 2 ** 30 };
  assert.deepEqual(autoMemoryBytes(MEMORY, SHARE3, tiny), { value: 536870912, from: "host" });
  assert.deepEqual(autoMemoryBytes({ ...MEMORY, min: null }, SHARE3, tiny), { value: AUTO_MEMORY_STEP_BYTES, from: "host" });
  assert.deepEqual(autoCpuSharePercent(param(), { capsules: 8, memoryReserveBytes: 0 }, tiny), { value: 50, from: "host" });
  assert.deepEqual(autoCpuSharePercent(param({ min: null }), { capsules: 8, memoryReserveBytes: 0 }, tiny), { value: 12, from: "host" });
  assert.deepEqual(autoMemoryBytes({ ...MEMORY, max: 2 ** 30 }, { capsules: 1, memoryReserveBytes: 0 }, { vcpus: 1, memTotalBytes: 2 ** 36 }), { value: 2 ** 36, from: "host" });
  assert.deepEqual(autoCpuSharePercent(param({ max: 100 }), { capsules: 1, memoryReserveBytes: 0 }, { vcpus: 4, memTotalBytes: null }), { value: 400, from: "host" });
});

test("autoHostOf has no memory figure where available memory is unknown", () => {
  const facts = { memAvailableBytes: 1, memoryUnknown: null, memTotalBytes: 99, vcpus: 4, source: "measured" as const };
  assert.deepEqual(autoHostOf(facts), { vcpus: 4, memTotalBytes: 99 });
  assert.deepEqual(autoHostOf({ ...facts, memAvailableBytes: null, memoryUnknown: "none" }), { vcpus: 4, memTotalBytes: null });
});

test("workOutAutoValues works out each auto value; autoParameters names them", () => {
  const pkg = { parameters: [param(), MEMORY, param({ name: "plain", auto: null })] } as unknown as Parameters<typeof workOutAutoValues>[0];
  const values = [
    { name: "cpu_percent", value: "auto" },
    { name: "memory_bytes", value: "auto" },
    { name: "plain", value: 7 },
  ];
  assert.deepEqual(autoParameters(pkg, values), ["cpu_percent", "memory_bytes"]);
  // A select or text whose value is the text auto is not an auto value.
  const select = { ...param({ name: "mode", auto: null }), type: "select" as const, options: ["auto", "manual"], default: "auto", min: null, max: null };
  const withSelect = { parameters: [...pkg.parameters, select] } as unknown as Parameters<typeof workOutAutoValues>[0];
  assert.deepEqual(autoParameters(withSelect, [...values, { name: "mode", value: "auto" }]), ["cpu_percent", "memory_bytes"]);
  assert.deepEqual(typedValues(withSelect as never, [{ name: "mode", value: "auto" }]).get("mode"), { value: "auto", type: "select" });
  assert.equal(isAuto("auto"), true);
  assert.equal(isAuto(400), false);
  const worked = workOutAutoValues(pkg, values, SHARE3, { vcpus: 32, memTotalBytes: 137438953472 });
  assert.deepEqual([...worked.values()], [
    { name: "cpu_percent", rule: "cpu", value: 1066, from: "host" },
    { name: "memory_bytes", rule: "memory", value: 45097156608, from: "host" },
  ]);
  const typed = typedValues(pkg as never, values, worked);
  assert.deepEqual(typed.get("cpu_percent"), { value: 1066, type: "integer", omitWhole: true });
  assert.deepEqual(typed.get("memory_bytes"), { value: 45097156608, type: "integer" });
  assert.deepEqual(typed.get("plain"), { value: 7, type: "integer" });
  assert.throws(() => typedValues(pkg as never, values), /parameter cpu_percent is auto, and its value was not worked out for this host/);
});

// ── Rendering ──────────────────────────────────────────────────────────────

const AUTO_VALUES = new Map<string, SubstitutionValue>([
  ["cpu", { value: 1066, type: "integer", omitWhole: true }],
  ["mem", { value: 45097156608, type: "integer" }],
]);

function render(rel: string, text: string) {
  const r = renderFile(rel, Buffer.from(text), AUTO_VALUES);
  return { text: r.bytes.toString("utf8"), packageErrors: r.packageErrors, refusals: r.refusals };
}

test("an auto: cpu placeholder that is a block-mapping key's whole value removes that key's line", () => {
  const src = `# cpu {{ param.cpu }} percent\nname: probe\ncapabilities:\n  resources:\n    cgroup_memory_bytes: "{{ param.mem }}"\n    cgroup_cpu_percent: "{{ param.cpu }}"\n    other: 1\n`;
  const r = render("murmur.yaml", src);
  assert.deepEqual(r.packageErrors, []);
  assert.equal(r.text, `# cpu 1066 percent\nname: probe\ncapabilities:\n  resources:\n    cgroup_memory_bytes: 45097156608\n    other: 1\n`);
  assert.deepEqual(parse(r.text).capabilities.resources, { cgroup_memory_bytes: 45097156608, other: 1 });
  // With a trailing comment, unquoted-safe single quotes, and on the last line with no line break.
  const commented = render("m.yaml", `resources:\n  cgroup_memory_bytes: 1\n  cgroup_cpu_percent: '{{ param.cpu }}'   # {{ param.cpu }} no cap\n  after: 2\n`);
  assert.deepEqual(commented.packageErrors, []);
  assert.equal(commented.text, "resources:\n  cgroup_memory_bytes: 1\n  after: 2\n");
  const last = render("m.yaml", `resources:\n  cgroup_memory_bytes: 1\n  cgroup_cpu_percent: "{{ param.cpu }}"`);
  assert.equal(last.text, "resources:\n  cgroup_memory_bytes: 1\n");
});

test("an auto: cpu placeholder anywhere else alone in a scalar is a package error, and the file is not written", () => {
  const msg = (line: number) =>
    `f.yaml line ${line}: {{ param.cpu }} is auto: cpu, which leaves its key out; it may stand only as the whole value of a key in a block mapping, on that key's own line`;
  assert.deepEqual(render("f.yaml", `resources: { cgroup_cpu_percent: "{{ param.cpu }}" }\n`).packageErrors, [msg(1)]);
  assert.deepEqual(render("f.yaml", `cpus:\n  - "{{ param.cpu }}"\n`).packageErrors, [msg(2)]);
  assert.deepEqual(render("f.yaml", `cpus: ["{{ param.cpu }}"]\n`).packageErrors, [msg(1)]);
  assert.deepEqual(render("f.yaml", `list:\n  - cgroup_cpu_percent: "{{ param.cpu }}"\n`).packageErrors, [msg(2)]);
  assert.deepEqual(render("f.yaml", `cgroup_cpu_percent:\n  "{{ param.cpu }}"\n`).packageErrors, [msg(2)]);
  assert.deepEqual(render("f.yaml", `"{{ param.cpu }}"\n`).packageErrors, [msg(1)]);
});

test("the CPU share is text in a .conf, a comment, a block scalar and a longer scalar", () => {
  assert.equal(render("limits.conf", "JOBS=$(( {{ param.cpu }} / 100 ))\n").text, "JOBS=$(( 1066 / 100 ))\n");
  const yaml = render("x.yaml", `# {{ param.cpu }}\nnote: "cpu {{ param.cpu }}"\nscript: |\n  echo {{ param.cpu }}\n`);
  assert.deepEqual(yaml.packageErrors, []);
  assert.equal(yaml.text, `# 1066\nnote: "cpu 1066"\nscript: |\n  echo 1066\n`);
});

test("the preset file may not use an auto parameter; the check runs before any value is resolved", () => {
  const dir = path.join(TMP, "preset-uses-auto");
  fs.cpSync(FIXTURE, dir, { recursive: true });
  fs.appendFileSync(path.join(dir, "preset.yaml"), `# work cpu "{{ param.cpu_percent }}"\n`);
  const lines = fs.readFileSync(path.join(dir, "preset.yaml"), "utf8").split("\n").length - 1;
  assert.deepEqual(packageFileProblems(readPackage(dir)).problems, [
    `preset.yaml line ${lines}: {{ param.cpu_percent }} takes auto, whose value belongs to one machine; the preset file may not use it`,
  ]);
  assert.deepEqual(packageFileProblems(readPackage(FIXTURE)).problems, []);
});

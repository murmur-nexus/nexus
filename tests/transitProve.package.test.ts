// `nexus transit prove <package>`: a preset package proves from its folder, each parameter
// given with --set (then default_from, then default) the way `preset install` takes it. A
// missing or wrong value is refused before anything is created, naming the parameter; the
// run works from a rendered copy in its temporary folder and never writes the package.
import { after, afterEach, before, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { stringify as stringifyYaml } from "yaml";

import { installMurStub, type InstalledMurStub } from "./support/murStub.js";
import {
  capsule,
  FOUR_STAGES,
  freshDir,
  listAll,
  makeProveFixture,
  makeProvePackage,
  prove,
  removeMade,
  restoreTmp,
  section,
  snapshot,
  useEmptyTmp,
} from "./support/prove.js";

const SAVED_PATH = process.env.PATH;
let mur: InstalledMurStub;

before(() => {
  mur = installMurStub();
  process.env.PATH = `${path.dirname(mur.bin)}:/usr/bin:/bin`;
});
after(() => {
  process.env.PATH = SAVED_PATH;
  mur.restore();
  removeMade();
});
afterEach(restoreTmp);

/** The fixture's preset as raw YAML, `name` the greeting placeholder and Draft's advance_on the advance one. */
function presetText(): string {
  const stages = FOUR_STAGES.map((s) => (s.name === "Draft" ? { ...s, advance_on: "__ADVANCE__" } : s));
  const text = stringifyYaml({
    version: 2,
    name: "__NAME__",
    mode: "transit",
    workspace_provider: { type: "tmpdir" },
    deliverable_kinds: [{ name: "doc" }],
    card_fields: [{ name: "topic", type: "text" }],
    stages,
  });
  return text.replace("__NAME__", `"{{ param.greeting }}"`).replace("__ADVANCE__", `"{{ param.advance }}"`);
}

const PARAMETERS: Record<string, unknown>[] = [
  { name: "greeting", type: "text", question: "What greeting?", pattern: "^[a-z]+$" },
  { name: "colour", type: "select", question: "Which colour?", options: ["red", "blue"], default: "red" },
  { name: "advance", type: "text", question: "How does Draft advance?", default: "executor_success" },
];

const CANARY = `title = "Say {{ param.greeting }}"
stage = "Draft"

[canary]
kind = "steered"

[canary.expect]
stage = "Done"
status = "idle"

[[canary.steer]]
at = "Draft"
outcome = "success"

[[canary.steer]]
at = "Review"
outcome = "success"
`;

function makePackage() {
  return makeProvePackage({ stages: FOUR_STAGES, cards: { greet: CANARY }, presetText: presetText(), package: { name: "greet-pkg", parameters: PARAMETERS } });
}

test("S1: a package proves from its folder, preset.yaml or package.yaml with --set; the report lists each value and its source; the package is unchanged", async () => {
  const fx = makePackage();
  const before = snapshot(fx.dir);
  for (const arg of [".", "preset.yaml", "package.yaml"]) {
    const tmp = useEmptyTmp();
    const out = path.join(freshDir("nexus-prove-out-"), "out");
    const run = await prove(fx.dir, [arg, "--set", "greeting=hello", "--out", out]);
    assert.equal(run.code, 0, run.out + run.err);
    assert.equal(run.err, "");
    const lines = run.out.split("\n");
    assert.equal(lines[0], `proving hello  ${fx.presetFile}`);
    assert.equal(lines[1], "canaries: 1 steered, 0 planted, 0 control; live: no; repeat: 1");
    assert.equal(lines[2], "");
    assert.deepEqual(section(run.out, "parameters"), ["parameters", "  greeting  hello             --set", "  colour    red               default", "  advance   executor_success  default"]);
    assert.ok(run.out.includes("\n\nhandovers\n"), "the parameters section stands on its own");
    assert.ok(section(run.out, "canaries").some((l) => /^ {2}met {6}greet {2}card 1 {2}ended Done idle$/.test(l)), run.out);
    // The canary file was rendered too.
    assert.equal(fs.readFileSync(path.join(out, "evidence", "card-1-greet.md"), "utf8").split("\n")[0], "# Card 1: Say hello");
    for (const l of lines.filter((l) => !l.startsWith("cleaned up "))) assert.ok(!l.includes(tmp), l);
    assert.deepEqual(listAll(tmp), [], "nothing is left in TMPDIR");
  }

  const tmp = useEmptyTmp();
  const json = await prove(fx.dir, [".", "--set", "greeting=hello", "--json"]);
  assert.equal(json.code, 0, json.out + json.err);
  const doc = JSON.parse(json.out);
  assert.deepEqual(doc.package, {
    name: "greet-pkg",
    version: "0.1.0",
    dir: fx.dir,
    parameters: [
      { name: "greeting", value: "hello", source: "--set" },
      { name: "colour", value: "red", source: "default" },
      { name: "advance", value: "executor_success", source: "default" },
    ],
  });
  assert.deepEqual(doc.preset.name, "hello");
  assert.equal(doc.preset.file, fx.presetFile);
  assert.equal(doc.proving, fx.proving);
  assert.equal(doc.canaries[0].file, fx.card("greet"));
  assert.deepEqual(listAll(tmp), []);

  assert.deepEqual(snapshot(fx.dir), before, "the package folder is unchanged");
  assert.deepEqual(mur.calls(), [], "no mur was run");
});

test("S2: a parameter with no value and no default is refused before anything is created, naming it", async () => {
  const fx = makePackage();
  const tmp = useEmptyTmp();
  const run = await prove(fx.dir, ["."]);
  assert.equal(run.code, 1, run.out + run.err);
  assert.equal(run.out, "");
  assert.equal(run.err, "nexus transit prove: parameter greeting: has no value and no default; give it with --set greeting=<value>\n");
  const json = await prove(fx.dir, [".", "--json"]);
  assert.equal(json.code, 1);
  assert.equal(json.err, "");
  const doc = JSON.parse(json.out);
  assert.equal(doc.error.code, "failed");
  assert.equal(doc.error.message, "nexus transit prove: parameter greeting: has no value and no default; give it with --set greeting=<value>");
  assert.deepEqual(listAll(tmp), []);
});

test("S3: a wrong, an unknown and an invalid value are each refused, all listed", async () => {
  const fx = makePackage();
  const tmp = useEmptyTmp();
  const run = await prove(fx.dir, [".", "--set", "greeting=Hello1", "--set", "colour=green", "--set", "nope=1"]);
  assert.equal(run.code, 1, run.out + run.err);
  assert.equal(run.out, "");
  const lines = run.err.trimEnd().split("\n");
  assert.equal(lines.length, 3, run.err);
  assert.equal(lines[0], "nexus transit prove: parameter nope: the package declares no parameter nope; it declares greeting, colour, advance");
  assert.equal(lines[1], `nexus transit prove: parameter greeting: "Hello1" from --set does not match the pattern ^[a-z]+$`);
  assert.equal(lines[2], `nexus transit prove: parameter colour: "green" from --set is not one of the options: red, blue`);
  assert.deepEqual(listAll(tmp), []);
});

test("S4: a malformed or repeated --set is a usage error; --set on a plain preset and a stray file of a package are refused", async () => {
  const fx = makePackage();
  const tmp = useEmptyTmp();
  for (const [argv, first] of [
    [["--set", "greeting"], `nexus transit prove: --set takes <name>=<value>, got "greeting"`],
    [["--set", "=hello"], `nexus transit prove: --set takes <name>=<value>, got "=hello"`],
    [["--set", "greeting=a", "--set", "greeting=b"], "nexus transit prove: --set greeting is given twice"],
  ] as const) {
    const run = await prove(fx.dir, [".", ...argv]);
    assert.equal(run.code, 2, run.out + run.err);
    assert.equal(run.err.split("\n")[0], first);
    assert.match(run.err, /nexus transit --help/);
  }

  const plain = makeProveFixture({ stages: FOUR_STAGES, cards: { greet: CANARY.replace("{{ param.greeting }}", "hello") } });
  const refused = await prove(plain.dir, [".", "--set", "greeting=hello"]);
  assert.equal(refused.code, 1, refused.out + refused.err);
  assert.equal(refused.err, `nexus transit prove: --set gives a preset package's parameters, and ${plain.dir} holds no package.yaml\n`);

  fs.writeFileSync(path.join(fx.dir, "other.yaml"), "a: 1\n");
  const stray = await prove(fx.dir, ["other.yaml", "--set", "greeting=hello"]);
  fs.rmSync(path.join(fx.dir, "other.yaml"));
  assert.equal(stray.code, 1);
  assert.equal(stray.err, `nexus transit prove: ${path.join(fx.dir, "other.yaml")} is in the package greet-pkg, whose preset is preset.yaml; name the package folder\n`);

  const nested = path.join(fx.dir, "notes", "deep", "other.yaml");
  fs.mkdirSync(path.dirname(nested), { recursive: true });
  fs.writeFileSync(nested, "a: 1\n");
  const deep = await prove(fx.dir, ["notes/deep/other.yaml", "--set", "greeting=hello"]);
  fs.rmSync(path.join(fx.dir, "notes"), { recursive: true });
  assert.equal(deep.code, 1, deep.out + deep.err);
  assert.equal(deep.err, `nexus transit prove: ${nested} is in the package greet-pkg, whose preset is preset.yaml; name the package folder\n`);
  assert.deepEqual(listAll(tmp), []);

  // Another tool's package.yaml above a plain preset (hpack's, say) makes it no package.
  const lib = freshDir("nexus-prove-hpack-");
  fs.writeFileSync(path.join(lib, "package.yaml"), "name: some-haskell-lib\nversion: 1.0\n");
  fs.cpSync(plain.dir, path.join(lib, "board"), { recursive: true });
  const inLib = await prove(path.join(lib, "board"), ["preset.yaml"]);
  assert.equal(inLib.code, 0, inLib.out + inLib.err);
  assert.deepEqual(listAll(tmp), []);
});

test("S5: a render that does not load names the source preset file, and TMPDIR is left empty", async () => {
  const fx = makePackage();
  const tmp = useEmptyTmp();
  const run = await prove(fx.dir, [".", "--set", "greeting=hello", "--set", "advance=whenever"]);
  assert.equal(run.code, 1, run.out + run.err);
  assert.equal(run.out, "");
  const lines = run.err.trimEnd().split("\n");
  assert.equal(lines.at(-1), `nexus transit prove: the preset ${fx.presetFile} does not load once its parameters are filled in`);
  assert.ok(lines.length >= 2, run.err);
  for (const l of lines.slice(0, -1)) assert.ok(l.startsWith(`${fx.presetFile}:`), l);
  assert.ok(lines.some((l) => l.includes(`stage "Draft"`) && l.includes("advance_on")), run.err);
  assert.ok(!run.err.includes(tmp), run.err);
  assert.deepEqual(listAll(tmp), []);
});

test("S10: an installed board proves from .nexus/transit without copying board/, docs/ or its records, keeping its .murmur/ stores", async () => {
  const fx = makeProveFixture({ stages: FOUR_STAGES, cards: { greet: CANARY.replace("{{ param.greeting }}", "hello") } });
  const project = freshDir("nexus-prove-installed-");
  const transit = path.join(project, ".nexus", "transit");
  fs.mkdirSync(path.dirname(transit), { recursive: true });
  fs.cpSync(fx.dir, transit, { recursive: true });
  for (const [rel, text] of Object.entries({
    "board/lease.sqlite": "lease",
    "docs/card-1/plan.md": "# Plan\n",
    "operators/op/operator.yaml": "name: op\n",
    "scripts/crd_0192a4b8c9d07e3f8a1b2c3d4e5f6a7b/run.log": "log\n",
    ".preset-install.json": "{}\n",
    ".operator-init.json": "{}\n",
    ".git/HEAD": "ref: refs/heads/main\n",
    "capsule/.murmur/store": "x\n",
  })) {
    fs.mkdirSync(path.dirname(path.join(transit, rel)), { recursive: true });
    fs.writeFileSync(path.join(transit, rel), text);
  }
  const before = snapshot(transit);
  const tmp = useEmptyTmp();
  const run = await prove(project, [".nexus/transit", "--keep"]);
  assert.equal(run.code, 0, run.out + run.err);
  assert.equal(run.out.split("\n")[0], `proving Prove fixture  ${path.join(transit, "preset.yaml")}`);
  const root = /^kept (\S+)$/m.exec(run.out)![1];
  const copy = path.join(root, "preset");
  // scripts/ itself stays (empty): only scripts/crd_*/ is the board's. The capsule's project
  // store, where preset install pinned its artifacts, is kept as it is.
  const store = path.join("capsule", ".murmur");
  assert.deepEqual(
    listAll(copy),
    [...listAll(fx.dir), "scripts", store, path.join(store, "store")].sort(),
    "the copy holds the preset's files, its stores and nothing the board wrote",
  );
  assert.equal(fs.readFileSync(path.join(copy, store, "store"), "utf8"), "x\n");
  for (const gone of ["board", "docs", "operators", path.join("scripts", "crd_0192a4b8c9d07e3f8a1b2c3d4e5f6a7b"), ".preset-install.json", ".operator-init.json", ".git"]) {
    assert.equal(fs.existsSync(path.join(copy, gone)), false, gone);
  }
  fs.rmSync(root, { recursive: true, force: true });
  assert.deepEqual(listAll(tmp), []);
  assert.deepEqual(snapshot(transit), before, "the installed board is unchanged");
});

test("S10: a plain preset naming a file outside its folder is refused before anything is created", async () => {
  const fx = makeProveFixture({
    stages: [
      { name: "Draft", executor: { ...capsule("Draft it."), roster: { manifest: "../elsewhere/agent.yaml" } }, advance_on: "executor_success" },
      { name: "Done", executor: null, advance_on: "manual" },
    ],
    cards: { greet: `title = "x"\nstage = "Draft"\n[canary]\nkind = "steered"\n` },
  });
  const tmp = useEmptyTmp();
  const run = await prove(fx.dir, ["."]);
  assert.equal(run.code, 1, run.out + run.err);
  assert.equal(run.out, "");
  assert.equal(
    run.err,
    `nexus transit prove: stage "Draft": roster ${path.join(path.dirname(fx.dir), "elsewhere", "agent.yaml")} lies outside ${fx.dir}; ` +
      "prove runs a copy of the preset's folder, so every file the preset names must be inside it\n",
  );
  assert.deepEqual(listAll(tmp), []);
});

test("41b7ea1b: a package with an integer parameter proves with --set and with its default; --json gives the number; out of range is refused before anything is made", async () => {
  const dir = freshDir("nexus-prove-integer-");
  fs.cpSync(path.join(import.meta.dirname, "fixtures", "preset-packages", "integer-param"), dir, { recursive: true });
  const before = snapshot(dir);

  let tmp = useEmptyTmp();
  const json = await prove(dir, [".", "--set", "cpu_percent=600", "--json"]);
  assert.equal(json.code, 0, json.out + json.err);
  const doc = JSON.parse(json.out);
  assert.deepEqual(doc.package.parameters, [
    { name: "cpu_percent", value: 600, source: "--set" },
    { name: "capsules", value: 2, source: "default" },
    { name: "label", value: "600", source: "default" },
  ]);
  assert.deepEqual(listAll(tmp), []);

  tmp = useEmptyTmp();
  const text = await prove(dir, ["."]);
  assert.equal(text.code, 0, text.out + text.err);
  assert.deepEqual(section(text.out, "parameters"), ["parameters", "  cpu_percent  400  default", "  capsules     2    default", "  label        600  default"]);
  assert.ok(section(text.out, "canaries").some((l) => /^ {2}met {6}hello {2}card 1 {2}ended Done idle$/.test(l)), text.out);
  assert.deepEqual(listAll(tmp), []);

  tmp = useEmptyTmp();
  const bad = await prove(dir, [".", "--set", "cpu_percent=900"]);
  assert.equal(bad.code, 1, bad.out + bad.err);
  assert.equal(bad.out, "");
  assert.equal(bad.err, `nexus transit prove: parameter cpu_percent: "900" from --set is above the largest value 800\n`);
  assert.deepEqual(listAll(tmp), [], "no temporary folder is made");
  assert.deepEqual(snapshot(dir), before, "the package is unchanged");
});

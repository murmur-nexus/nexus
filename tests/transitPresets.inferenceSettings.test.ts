// 9c396da2: the shipped presets' effort and thinking. runtime-rust-sdlc states both on every
// executor that names a model, each value one its driver declares for that model on both manifest
// sets, its drivers pinned at the snapshot's versions and its locks following its manifests.
// Research names no model, effort or thinking.
// Every check is a pure function over parsed data or text, so the planted cases at the end call the
// same functions the real cases do. Nothing under presets/ is written, and no mur runs.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { parse } from "yaml";

import { DECLARING_DRIVERS, declaredFor } from "./fixtures/driverInferenceSettings.js";

const TRANSIT = path.resolve(import.meta.dirname, "..", "presets", "transit");
const RSDLC = path.join(TRANSIT, "runtime-rust-sdlc");
const RESEARCH = path.join(TRANSIT, "research");

/** Every shipped preset file, with the folder its manifest paths are relative to. */
const PRESET_FILES: readonly { file: string; dir: string }[] = [
  { file: path.join(RESEARCH, "preset.yaml"), dir: RESEARCH },
  { file: path.join(RSDLC, "preset.yaml"), dir: RSDLC },
];
const RSDLC_PRESET = path.join(RSDLC, "preset.yaml");
const RSDLC_MODEL_EXECUTORS = ["Plan", "Build", "Review.standard", "Review.careful", "Verify", "Ship.rescue"];
const TRANSPORT_PATTERN = "^(set1-process|set2-http)$";
const TRANSPORTS = ["set1-process", "set2-http"] as const;

type Doc = Record<string, unknown>;

/** A roster executor as written in a preset file, named `<stage>` or `<stage>.<track>`. */
interface RosterExecutor {
  readonly name: string;
  readonly manifest: string;
  readonly model?: string;
  readonly effort?: string;
  readonly thinking?: string;
}

function readText(file: string): string {
  return fs.readFileSync(file, "utf8");
}

function readYaml(file: string): Doc {
  return parse(readText(file)) as Doc;
}

function asDoc(value: unknown): Doc | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Doc) : undefined;
}

function str(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

/** Every roster executor of a parsed preset, on stages and on tracks, in preset order. */
function rosterExecutors(preset: Doc): RosterExecutor[] {
  const out: RosterExecutor[] = [];
  const add = (name: string, executor: unknown): void => {
    const e = asDoc(executor);
    const manifest = str(asDoc(e?.roster)?.manifest);
    if (e === undefined || e.type !== "roster" || manifest === undefined) return;
    out.push({ name, manifest, model: str(e.model), effort: str(e.effort), thinking: str(e.thinking) });
  };
  for (const s of (preset.stages as unknown[] | undefined) ?? []) {
    const stage = asDoc(s);
    if (stage === undefined) continue;
    const name = String(stage.name);
    add(name, stage.executor);
    for (const t of (stage.tracks as unknown[] | undefined) ?? []) {
      const track = asDoc(t);
      if (track !== undefined) add(`${name}.${String(track.name)}`, track.executor);
    }
  }
  return out;
}

function modelExecutors(preset: Doc): RosterExecutor[] {
  return rosterExecutors(preset).filter((e) => e.model !== undefined);
}

/** (a) Each model-naming executor that lacks `effort` or `thinking`, as "<name>: no <key>". */
function missingSettings(executors: readonly RosterExecutor[]): string[] {
  return executors.flatMap((e) =>
    e.model === undefined ? [] : (["effort", "thinking"] as const).filter((k) => e[k] === undefined).map((k) => `${e.name}: no ${k}`),
  );
}

/** The manifest path an executor names, with `{{ param.transport }}` filled in. */
function manifestFor(executor: RosterExecutor, transport: string): string {
  return executor.manifest.replace(/\{\{\s*param\.transport\s*\}\}/g, transport);
}

/** (b) Each value `executor` sets that the driver of `manifest` does not declare for its model. */
function undeclaredValues(executor: RosterExecutor, manifest: Doc): string[] {
  const artifact = str(asDoc(asDoc(manifest.inference)?.driver)?.artifact);
  if (artifact === undefined) return [`${executor.name}: the manifest names no inference.driver.artifact`];
  const driver = DECLARING_DRIVERS[artifact];
  if (driver === undefined) return [`${executor.name}: ${artifact} is not in the driver snapshot`];
  const model = executor.model ?? str(asDoc(manifest.inference)?.model);
  const declared = declaredFor(driver, model);
  const problems: string[] = [];
  for (const key of ["effort", "thinking"] as const) {
    const value = executor[key];
    if (value === undefined) continue;
    if (!(declared?.[key] ?? []).includes(value)) problems.push(`${executor.name}: ${key} ${value} is not declared by ${artifact} for ${model ?? "(no model)"}`);
  }
  return problems;
}

/** (b) over both manifest sets of runtime-rust-sdlc: each problem prefixed by its transport. */
function undeclaredOnSets(executor: RosterExecutor): string[] {
  return TRANSPORTS.flatMap((t) => undeclaredValues(executor, readYaml(path.join(RSDLC, manifestFor(executor, t)))).map((p) => `${t}: ${p}`));
}

/** The artifacts a parsed manifest pins, as name → version. */
function pins(manifest: Doc): Map<string, string> {
  const out = new Map<string, string>();
  for (const a of (manifest.artifacts as unknown[] | undefined) ?? []) {
    const d = asDoc(a);
    const name = str(d?.name);
    if (name !== undefined) out.set(name, String(d?.version));
  }
  return out;
}

/** (c) Each driver from the snapshot that `manifestText` pins at a version other than the snapshot's. */
function pinProblems(manifestText: string): string[] {
  const problems: string[] = [];
  for (const [name, version] of pins(parse(manifestText) as Doc)) {
    const driver = DECLARING_DRIVERS[name];
    if (driver !== undefined && version !== driver.version) problems.push(`${name} pinned at ${version}, the snapshot declares ${driver.version}`);
  }
  return problems;
}

/** Whether a parsed manifest sets `inference.effort` or `inference.thinking` itself. */
function setsInferenceValue(manifest: Doc): boolean {
  const inference = asDoc(manifest.inference);
  return inference?.effort !== undefined || inference?.thinking !== undefined;
}

/** (d) Each artifact `manifestText` pins that `lockText` does not list at the pinned version. */
function lockProblems(manifestText: string, lockText: string): string[] {
  const locked = new Map<string, string>();
  for (const a of ((parse(lockText) as Doc).artifacts as unknown[] | undefined) ?? []) {
    const d = asDoc(a);
    const name = str(d?.name);
    if (name !== undefined) locked.set(name, String(d?.resolved_version));
  }
  const problems: string[] = [];
  for (const [name, version] of pins(parse(manifestText) as Doc)) {
    const got = locked.get(name);
    if (got === undefined) problems.push(`${name}: not in the lock`);
    else if (got !== version) problems.push(`${name}: pinned ${version}, locked ${got}`);
  }
  return problems;
}

/** (e) A removed key, or an effort/thinking line anywhere but directly under `inference:`. */
function removedKeyProblems(manifestText: string): string[] {
  const problems: string[] = [];
  if (asDoc(asDoc(asDoc((parse(manifestText) as Doc).inference)?.driver)?.config) !== undefined) problems.push("inference.driver.config is set");
  if (manifestText.includes("reasoning_effort")) problems.push("reasoning_effort appears");
  let top: string | undefined;
  manifestText.split("\n").forEach((line, i) => {
    const key = /^([A-Za-z_][\w-]*):/.exec(line);
    if (key) top = key[1];
    if (!/^\s*(effort|thinking)\s*:/.test(line)) return;
    if (!/^ {2}(effort|thinking): /.test(line) || top !== "inference") problems.push(`line ${i + 1}: ${line.trim()} is not a direct child of inference`);
  });
  return problems;
}

/** Every shipped capsule manifest. */
function shippedManifests(): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name === "murmur.yaml" && full.includes(`${path.sep}capsules${path.sep}`)) out.push(full);
    }
  };
  walk(TRANSIT);
  return out.sort();
}

/** The manifests some shipped executor setting `effort` or `thinking` runs, for every transport. */
function manifestsWithPresetValues(): Set<string> {
  const used = new Set<string>();
  for (const { file, dir } of PRESET_FILES) {
    for (const e of rosterExecutors(readYaml(file))) {
      if (e.effort === undefined && e.thinking === undefined) continue;
      const paths = e.manifest.includes("param.transport") ? TRANSPORTS.map((t) => manifestFor(e, t)) : [e.manifest];
      for (const p of paths) used.add(path.join(dir, p));
    }
  }
  return used;
}

function rsdlcExecutors(): RosterExecutor[] {
  return modelExecutors(readYaml(RSDLC_PRESET));
}

function rsdlcExecutor(name: string): RosterExecutor {
  const e = rsdlcExecutors().find((x) => x.name === name);
  assert.ok(e, `runtime-rust-sdlc has no model executor ${name}`);
  return e;
}

describe("(a) model-naming executors state effort and thinking", () => {
  test("every model executor of every shipped preset file has both", () => {
    for (const { file } of PRESET_FILES) assert.deepEqual(missingSettings(modelExecutors(readYaml(file))), [], file);
  });

  test("runtime-rust-sdlc names a model on exactly its six capsule executors; research on none", () => {
    for (const { file } of PRESET_FILES) {
      const names = modelExecutors(readYaml(file)).map((e) => e.name);
      assert.deepEqual(names, file === RSDLC_PRESET ? RSDLC_MODEL_EXECUTORS : [], file);
    }
  });

  test("research sets no effort or thinking either", () => {
    for (const { file } of PRESET_FILES.filter((p) => p.file !== RSDLC_PRESET)) {
      const set = rosterExecutors(readYaml(file)).filter((e) => e.effort !== undefined || e.thinking !== undefined);
      assert.deepEqual(set.map((e) => e.name), [], file);
    }
  });
});

describe("(b) every value is one the driver declares for the model", () => {
  test("the transport parameter selects exactly the two manifest sets", () => {
    const pkg = readYaml(path.join(RSDLC, "package.yaml"));
    const transport = (pkg.parameters as Doc[]).find((p) => p.name === "transport");
    assert.equal(transport?.pattern, TRANSPORT_PATTERN);
  });

  test("on both sets, each executor's driver is in the snapshot and declares its effort and thinking", () => {
    for (const e of rsdlcExecutors()) assert.deepEqual(undeclaredOnSets(e), [], e.name);
  });
});

describe("(c) driver pins", () => {
  test("there are fourteen shipped manifests, and the ten runtime-rust-sdlc ones with a model are those preset values reach", () => {
    const all = shippedManifests();
    assert.equal(all.length, 14);
    const rsdlc = all.filter((m) => m.startsWith(RSDLC + path.sep));
    assert.equal(rsdlc.length, 11);
    // The eleventh is the scripts' own capsule for GitHub calls: no stage names it, and it has no model to set.
    const scripts = path.join(RSDLC, "capsules", "github", "murmur.yaml");
    assert.equal(readYaml(scripts).inference, undefined);
    assert.deepEqual([...manifestsWithPresetValues()].sort(), rsdlc.filter((m) => m !== scripts));
  });

  test("a manifest preset values reach, or one that sets a value itself, pins its driver at the snapshot's version", () => {
    const used = manifestsWithPresetValues();
    const checked: string[] = [];
    for (const m of shippedManifests()) {
      const text = readText(m);
      const doc = parse(text) as Doc;
      const driver = str(asDoc(asDoc(doc.inference)?.driver)?.artifact);
      if (!used.has(m) && !setsInferenceValue(doc)) continue;
      assert.ok(driver !== undefined && DECLARING_DRIVERS[driver] !== undefined, `${m}: driver ${driver} is not in the snapshot`);
      assert.deepEqual(pinProblems(text), [], m);
      checked.push(m);
    }
    assert.equal(checked.length, 10);
  });

  test("no shipped manifest sets inference.effort or inference.thinking itself", () => {
    assert.deepEqual(shippedManifests().filter((m) => setsInferenceValue(readYaml(m))), []);
  });
});

describe("(d) locks follow their manifests", () => {
  test("each runtime-rust-sdlc lock lists every pinned artifact at the pinned version", () => {
    for (const m of shippedManifests().filter((x) => x.startsWith(RSDLC + path.sep))) {
      const lock = path.join(path.dirname(m), "murmur.lock");
      assert.ok(fs.existsSync(lock), `${lock} is missing`);
      assert.deepEqual(lockProblems(readText(m), readText(lock)), [], m);
    }
  });
});

describe("(e) no removed key", () => {
  test("no shipped manifest has inference.driver.config, reasoning_effort, or a stray effort/thinking line", () => {
    for (const m of shippedManifests()) assert.deepEqual(removedKeyProblems(readText(m)), [], m);
  });
});

describe("(g) check-manifests.sh", () => {
  test("the two manifest sets differ only where the package lists", () => {
    const r = spawnSync("bash", [path.join(RSDLC, "proving", "check-manifests.sh")], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.doesNotMatch(r.stdout, /FAIL/);
  });
});

describe("(h) the checks catch a planted defect", () => {
  test("a Plan executor without effort", () => {
    const { effort: _dropped, ...plan } = rsdlcExecutor("Plan");
    assert.deepEqual(missingSettings([plan]), ["Plan: no effort"]);
  });

  test("Ship.rescue with thinking disabled: undeclared on set1-process only", () => {
    const problems = undeclaredOnSets({ ...rsdlcExecutor("Ship.rescue"), thinking: "disabled" });
    assert.equal(problems.length, 1, problems.join("\n"));
    assert.match(problems[0], /^set1-process: Ship\.rescue: thinking disabled /);
  });

  test("Review.careful with thinking disabled: undeclared on both sets", () => {
    const problems = undeclaredOnSets({ ...rsdlcExecutor("Review.careful"), thinking: "disabled" });
    assert.deepEqual(problems.map((p) => p.split(":")[0]), [...TRANSPORTS]);
    for (const p of problems) assert.match(p, /thinking disabled is not declared/);
  });

  test("effort turbo: undeclared on both sets", () => {
    const problems = undeclaredOnSets({ ...rsdlcExecutor("Build"), effort: "turbo" });
    assert.deepEqual(problems.map((p) => p.split(":")[0]), [...TRANSPORTS]);
    for (const p of problems) assert.match(p, /effort turbo is not declared/);
  });

  test("a manifest pinning driver-claude-code at another version", () => {
    const want = DECLARING_DRIVERS["murmur/driver-claude-code"].version;
    const parts = want.split(".");
    parts[parts.length - 1] = String(Number(parts[parts.length - 1]) + 1);
    const other = parts.join(".");
    const text = readText(path.join(RSDLC, "capsules", "set1-process", "planner", "murmur.yaml"));
    assert.ok(text.includes(`version: "${want}"`));
    const planted = text.replace(`version: "${want}"`, `version: "${other}"`);
    assert.deepEqual(pinProblems(planted), [`murmur/driver-claude-code pinned at ${other}, the snapshot declares ${want}`]);
  });

  test("a lock whose driver resolved_version differs", () => {
    const dir = path.join(RSDLC, "capsules", "set2-http", "builder");
    const version = DECLARING_DRIVERS["murmur/driver-anthropic"].version;
    const lock = readText(path.join(dir, "murmur.lock"));
    assert.ok(lock.includes(`resolved_version: ${version}\n`));
    const planted = lock.replace(`resolved_version: ${version}\n`, `resolved_version: ${version}-old\n`);
    assert.deepEqual(lockProblems(readText(path.join(dir, "murmur.yaml")), planted), [`murmur/driver-anthropic: pinned ${version}, locked ${version}-old`]);
  });

  test("a manifest with inference.driver.config.reasoning_effort", () => {
    const text = readText(path.join(RSDLC, "capsules", "set2-http", "verifier", "murmur.yaml"));
    const planted = text.replace("  driver:\n    artifact: murmur/driver-anthropic\n", "  driver:\n    artifact: murmur/driver-anthropic\n    config:\n      reasoning_effort: high\n");
    assert.notEqual(planted, text);
    assert.deepEqual(removedKeyProblems(planted), ["inference.driver.config is set", "reasoning_effort appears"]);
  });

  test("an effort line outside inference", () => {
    const text = readText(path.join(RSDLC, "capsules", "set1-process", "shipper", "murmur.yaml"));
    assert.equal(removedKeyProblems(`${text}\nplanted:\n  effort: high\n`).length, 1);
    const driver = "  driver:\n    artifact: murmur/driver-claude-code\n";
    assert.ok(text.includes(driver));
    assert.equal(removedKeyProblems(text.replace(driver, `${driver}    thinking: enabled\n`)).length, 1);
  });
});

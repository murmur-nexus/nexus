// 9c396da2: the shipped presets' effort and thinking, since the move to roster folders. Each
// preset-runtime-rust-sdlc stage binds a roster whose one member sets model, effort and thinking
// (members[].model|effort|thinking), over the defaults its capsule's manifest holds in `inference:`.
// Every value a member runs with, on both manifest sets, is one its driver declares for that model;
// its drivers are pinned at the snapshot's versions and its locks follow its manifests. Research's
// rosters set no model, effort or thinking, and its manifests no effort or thinking.
// tests/transitPresets.rustSdlc.effortTable.test.ts holds the table of values itself; this file
// holds what a value must be wherever it stands.
// Every check is a pure function over parsed data or text, so the planted cases at the end call the
// same functions the real cases do. Nothing under presets/ is written, and no mur runs.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { parse } from "yaml";

import { fillParamDefaults } from "./support/paramDefaults.js";
import { memberSettings, readRosterText, type RosterMember } from "../src/transit/preset/rosterMembers.js";
import { DECLARING_DRIVERS, declaredFor } from "./fixtures/driverInferenceSettings.js";

const TRANSIT = path.resolve(import.meta.dirname, "..", "presets", "transit");
const RSDLC = path.join(TRANSIT, "preset-runtime-rust-sdlc");
const RESEARCH = path.join(TRANSIT, "research");

/** Every shipped preset file, with the folder its roster paths are relative to. */
const PRESET_FILES: readonly { file: string; dir: string }[] = [
  { file: path.join(RESEARCH, "preset.yaml"), dir: RESEARCH },
  { file: path.join(RSDLC, "preset.yaml"), dir: RSDLC },
];
const RSDLC_PRESET = path.join(RSDLC, "preset.yaml");
const RSDLC_MODEL_ROSTERS = ["Plan", "Build", "Review.standard", "Review.careful", "Verify", "Ship.rescue"];
const TRANSPORTS = ["set1-process", "set2-http"] as const;

type Doc = Record<string, unknown>;

/** A roster a preset file binds, named `<stage>` or `<stage>.<track>`: its folder as written, relative to `dir`. */
interface Binding {
  readonly name: string;
  readonly dir: string;
  readonly roster: string;
}

/** A model, effort and thinking, as roster.yaml or a manifest states them, named by where they stand. */
interface Settings {
  readonly name: string;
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

/** `text` with `{{ param.transport }}` filled in. */
function withTransport(text: string, transport: string): string {
  return text.replace(/\{\{\s*param\.transport\s*\}\}/g, transport);
}

/** Every roster executor of a parsed preset, on stages and on tracks, in preset order. */
function rosterBindings(preset: Doc, dir: string): Binding[] {
  const out: Binding[] = [];
  const add = (name: string, executor: unknown): void => {
    const e = asDoc(executor);
    const roster = str(asDoc(e?.roster)?.path);
    if (e === undefined || e.type !== "roster" || roster === undefined) return;
    out.push({ name, dir, roster });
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

function bindingsOf({ file, dir }: { file: string; dir: string }): Binding[] {
  return rosterBindings(readYaml(file), dir);
}

/** The roster's members as a run reads them, with the transport filled in. */
function membersOf(b: Binding, transport: string): RosterMember[] {
  const file = path.join(b.dir, b.roster, "roster.yaml");
  return readRosterText(fillParamDefaults(withTransport(readText(file), transport), b.dir), file).members;
}

/** What roster.yaml sets on each member, named by the binding, and by `<binding>/<member>` in a roster of more than one. */
function rosterSettings(b: Binding): Settings[] {
  const members = membersOf(b, TRANSPORTS[0]);
  return members.map((m) => ({
    name: members.length === 1 ? b.name : `${b.name}/${m.name}`,
    model: m.overrides.model ?? undefined,
    effort: m.overrides.effort ?? undefined,
    thinking: m.overrides.thinking ?? undefined,
  }));
}

/** What a parsed manifest's `inference:` states, named `name`. */
function manifestSettings(name: string, manifest: Doc): Settings {
  const inference = asDoc(manifest.inference);
  return { name, model: str(inference?.model), effort: str(inference?.effort), thinking: str(inference?.thinking) };
}

/** (a) Each of `settings` that states a model but lacks `effort` or `thinking`, as "<name>: no <key>". */
function missingSettings(settings: readonly Settings[]): string[] {
  return settings.flatMap((e) =>
    e.model === undefined ? [] : (["effort", "thinking"] as const).filter((k) => e[k] === undefined).map((k) => `${e.name}: no ${k}`),
  );
}

/** (b) Each value of `settings` that the driver of `manifest` does not declare for the model, the manifest's when `settings` names none. */
function undeclaredValues(settings: Settings, manifest: Doc): string[] {
  const artifact = str(asDoc(asDoc(manifest.inference)?.driver)?.artifact);
  if (artifact === undefined) return [`${settings.name}: the manifest names no inference.driver.artifact`];
  const driver = DECLARING_DRIVERS[artifact];
  if (driver === undefined) return [`${settings.name}: ${artifact} is not in the driver snapshot`];
  const model = settings.model ?? str(asDoc(manifest.inference)?.model);
  const declared = declaredFor(driver, model);
  const problems: string[] = [];
  for (const key of ["effort", "thinking"] as const) {
    const value = settings[key];
    if (value === undefined) continue;
    if (!(declared?.[key] ?? []).includes(value)) problems.push(`${settings.name}: ${key} ${value} is not declared by ${artifact} for ${model ?? "(no model)"}`);
  }
  return problems;
}

/**
 * (b) over both manifest sets of preset-runtime-rust-sdlc: what each member of `b` runs with, as
 * memberSettings reads it (roster.yaml's value, else its manifest's), checked against that
 * manifest's driver; `planted` replaces values. Each problem is prefixed by its transport.
 */
function undeclaredOnSets(b: Binding, planted: Partial<Omit<Settings, "name">> = {}): string[] {
  return TRANSPORTS.flatMap((t) =>
    membersOf(b, t).flatMap((m) => {
      assert.ok(m.form === "source", `${b.name}: member ${m.name} is not a source: member`);
      const run = memberSettings(m);
      const settings: Settings = {
        name: b.name,
        model: planted.model ?? run.model ?? undefined,
        effort: planted.effort ?? run.effort ?? undefined,
        thinking: planted.thinking ?? run.thinking ?? undefined,
      };
      return undeclaredValues(settings, readYaml(m.manifest)).map((p) => `${t}: ${p}`);
    }),
  );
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

/** The manifests some shipped roster member setting `effort` or `thinking` runs, for every transport. */
function manifestsWithRosterValues(): Set<string> {
  const used = new Set<string>();
  for (const preset of PRESET_FILES) {
    for (const b of bindingsOf(preset)) {
      for (const t of TRANSPORTS) {
        for (const m of membersOf(b, t)) {
          if (m.form !== "source" || (m.overrides.effort === null && m.overrides.thinking === null)) continue;
          used.add(m.manifest);
        }
      }
    }
  }
  return used;
}

/** preset-runtime-rust-sdlc's manifests that name a driver: all but the scripts' own capsule for GitHub calls. */
function rsdlcModelManifests(): string[] {
  const scripts = path.join(RSDLC, "capsules", "github", "murmur.yaml");
  return shippedManifests().filter((m) => m.startsWith(RSDLC + path.sep) && m !== scripts);
}

function rsdlcBinding(name: string): Binding {
  const b = bindingsOf({ file: RSDLC_PRESET, dir: RSDLC }).find((x) => x.name === name);
  assert.ok(b, `preset-runtime-rust-sdlc binds no roster at ${name}`);
  return b;
}

describe("(a) a member that names a model states effort and thinking", () => {
  test("every roster member of every shipped preset file that sets a model in roster.yaml sets both there", () => {
    for (const preset of PRESET_FILES) assert.deepEqual(missingSettings(bindingsOf(preset).flatMap(rosterSettings)), [], preset.file);
  });

  test("preset-runtime-rust-sdlc's six rosters each set a model on their one member; research's on none", () => {
    for (const preset of PRESET_FILES) {
      const names = bindingsOf(preset).flatMap(rosterSettings).filter((e) => e.model !== undefined).map((e) => e.name);
      assert.deepEqual(names, preset.file === RSDLC_PRESET ? RSDLC_MODEL_ROSTERS : [], preset.file);
    }
    for (const name of RSDLC_MODEL_ROSTERS) assert.equal(rosterSettings(rsdlcBinding(name)).length, 1, name);
  });

  test("each preset-runtime-rust-sdlc manifest that names a driver holds its capsule's defaults: model, effort and thinking", () => {
    const manifests = rsdlcModelManifests();
    assert.equal(manifests.length, 10);
    const missing = manifests.flatMap((m) => {
      const own = manifestSettings(path.relative(RSDLC, m), readYaml(m));
      return [...(own.model === undefined ? [`${own.name}: no model`] : []), ...missingSettings([own])];
    });
    assert.deepEqual(missing, []);
  });

  test("research sets no effort or thinking, in its rosters or its manifests", () => {
    const research = PRESET_FILES.find((p) => p.file !== RSDLC_PRESET)!;
    const set = bindingsOf(research).flatMap(rosterSettings).filter((e) => e.effort !== undefined || e.thinking !== undefined);
    assert.deepEqual(set.map((e) => e.name), []);
    const manifests = shippedManifests().filter((m) => m.startsWith(RESEARCH + path.sep));
    assert.equal(manifests.length, 3);
    assert.deepEqual(manifests.filter((m) => setsInferenceValue(readYaml(m))), []);
  });
});

describe("(b) every value is one the driver declares for the model", () => {
  test("the transport parameter selects exactly the two manifest sets", () => {
    const pkg = readYaml(path.join(RSDLC, "package.yaml"));
    const transport = (pkg.parameters as Doc[]).find((p) => p.name === "transport");
    assert.equal(transport?.type, "select");
    assert.deepEqual(transport?.options, [...TRANSPORTS]);
  });

  test("on both sets, each roster member's driver is in the snapshot and declares the effort and thinking it runs with", () => {
    for (const name of RSDLC_MODEL_ROSTERS) assert.deepEqual(undeclaredOnSets(rsdlcBinding(name)), [], name);
  });

  test("each manifest's own defaults are values its driver declares for its model", () => {
    for (const m of rsdlcModelManifests()) {
      const doc = readYaml(m);
      assert.deepEqual(undeclaredValues(manifestSettings(path.relative(RSDLC, m), doc), doc), [], m);
    }
  });
});

describe("(c) driver pins", () => {
  test("there are fourteen shipped manifests, and the ten preset-runtime-rust-sdlc ones with a model are those roster values reach", () => {
    const all = shippedManifests();
    assert.equal(all.length, 14);
    const rsdlc = all.filter((m) => m.startsWith(RSDLC + path.sep));
    assert.equal(rsdlc.length, 11);
    // The eleventh is the scripts' own capsule for GitHub calls: no stage binds it, and it has no model to set.
    const scripts = path.join(RSDLC, "capsules", "github", "murmur.yaml");
    assert.equal(readYaml(scripts).inference, undefined);
    assert.deepEqual([...manifestsWithRosterValues()].sort(), rsdlc.filter((m) => m !== scripts));
  });

  test("a manifest roster values reach, or one that sets a value itself, pins its driver at the snapshot's version", () => {
    const used = manifestsWithRosterValues();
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

  test("the manifests that set inference.effort or inference.thinking themselves are exactly preset-runtime-rust-sdlc's ten", () => {
    assert.deepEqual(shippedManifests().filter((m) => setsInferenceValue(readYaml(m))), rsdlcModelManifests());
  });
});

describe("(d) locks follow their manifests", () => {
  test("each preset-runtime-rust-sdlc lock lists every pinned artifact at the pinned version", () => {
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
  test("a Plan member without effort", () => {
    const [plan] = rosterSettings(rsdlcBinding("Plan"));
    const { effort: _dropped, ...planted } = plan;
    assert.deepEqual(missingSettings([planted]), ["Plan: no effort"]);
  });

  test("a manifest with a model and no thinking", () => {
    const doc = readYaml(path.join(RSDLC, "capsules", "set1-process", "builder", "murmur.yaml"));
    const { thinking: _dropped, ...planted } = manifestSettings("builder", doc);
    assert.deepEqual(missingSettings([planted]), ["builder: no thinking"]);
  });

  test("Ship.rescue with thinking disabled: undeclared on set1-process only", () => {
    const problems = undeclaredOnSets(rsdlcBinding("Ship.rescue"), { thinking: "disabled" });
    assert.equal(problems.length, 1, problems.join("\n"));
    assert.match(problems[0], /^set1-process: Ship\.rescue: thinking disabled /);
  });

  test("Review.careful with thinking disabled: undeclared on both sets", () => {
    const problems = undeclaredOnSets(rsdlcBinding("Review.careful"), { thinking: "disabled" });
    assert.deepEqual(problems.map((p) => p.split(":")[0]), [...TRANSPORTS]);
    for (const p of problems) assert.match(p, /thinking disabled is not declared/);
  });

  test("effort turbo: undeclared on both sets", () => {
    const problems = undeclaredOnSets(rsdlcBinding("Build"), { effort: "turbo" });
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

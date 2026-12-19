// Every effort and thinking value Nexus writes is one its driver declares for the model
// (checked against the snapshot in tests/fixtures/driverInferenceSettings.ts); no manifest
// Nexus writes carries the old driver `config:` keys; and every fixture manifest that sets
// either value pins its driver at the snapshot's version, the first that declares them.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { parse } from "yaml";

import { DEFAULT_ARTIFACTS } from "../src/artifactNames.js";
import { buildManifestYaml, requiredArtifacts, type ManifestValues } from "../src/manifestTemplate.js";
import { MODEL_TABLE, type ModelChoice, type ModelTableEntry } from "../src/modelTable.js";
import { buildOperatorManifest, operatorArtifacts } from "../src/transit/operator/render.js";
import { DECLARING_DRIVERS, declaredFor } from "./fixtures/driverInferenceSettings.js";
import { GOLDEN_VALUES, pinsFor } from "./fixtures/operatorCapsule/values.js";

const CHOICES = Object.keys(MODEL_TABLE) as ModelChoice[];
const SETTINGS = ["effort", "thinking"] as const;

/** The model an entry writes as `inference.model`; undefined on a process entry, which names none. */
function modelOf(entry: ModelTableEntry): string | undefined {
  return entry.transport === "http" ? entry.model : undefined;
}

/** Each value `entry` sets that its driver does not declare for its model, as "<setting> <value>". */
function undeclared(entry: ModelTableEntry): string[] {
  const set = SETTINGS.flatMap((s) => {
    const value = (entry as Partial<Record<(typeof SETTINGS)[number], string>>)[s];
    return value === undefined ? [] : [[s, value] as const];
  });
  if (set.length === 0) return [];
  const driver = DECLARING_DRIVERS[entry.driverArtifact];
  const declared = driver === undefined ? undefined : declaredFor(driver, modelOf(entry));
  return set.filter(([s, v]) => !declared?.[s].includes(v)).map(([s, v]) => `${s} ${v}`);
}

describe("(a) every value MODEL_TABLE writes is declared by its driver", () => {
  test("the snapshot names every driver the table writes, and every http model it names", () => {
    for (const entry of Object.values(MODEL_TABLE)) {
      const driver = DECLARING_DRIVERS[entry.driverArtifact];
      assert.ok(driver, `${entry.driverArtifact} is not in the snapshot`);
      const model = modelOf(entry);
      if (model !== undefined) assert.ok(driver.models[model], `${entry.driverArtifact} lists no ${model}`);
    }
  });

  for (const choice of CHOICES) {
    test(`${choice}: nothing undeclared`, () => {
      assert.deepEqual(undeclared(MODEL_TABLE[choice]), []);
    });
  }

  test("the check can fail: an undeclared value on a copied entry is reported", () => {
    const planted = { ...MODEL_TABLE.anthropic, thinking: "sometimes" } as unknown as ModelTableEntry;
    assert.deepEqual(undeclared(planted), ["thinking sometimes"]);
    const effort = { ...MODEL_TABLE.openai, effort: "ludicrous" } as unknown as ModelTableEntry;
    assert.deepEqual(undeclared(effort), ["effort ludicrous"]);
    // An unlisted model on a driver that serves only listed models declares nothing.
    const unlisted = { ...MODEL_TABLE.openai, model: "gpt-unlisted" } as ModelTableEntry;
    assert.deepEqual(undeclared(unlisted), ["thinking enabled"]);
    // An unlisted model on a driver without inference_settings declares nothing either.
    const noSettings = { ...MODEL_TABLE.anthropic, model: "claude-unlisted" } as ModelTableEntry;
    assert.deepEqual(undeclared(noSettings), ["thinking enabled"]);
    // A process entry falls back to the harness driver's inference_settings, which hold no `disabled`.
    const process = { ...MODEL_TABLE["claude-subscription"], thinking: "disabled" } as ModelTableEntry;
    assert.deepEqual(undeclared(process), ["thinking disabled"]);
    assert.deepEqual(undeclared({ ...process, thinking: "enabled" }), []);
  });
});

/** The pins `mur install` would write: fake, except each driver's, which is the snapshot's. */
function pins(names: readonly string[]): Record<string, string> {
  return Object.fromEntries(
    names.map((n) => [n, DECLARING_DRIVERS[n]?.version ?? (n === DEFAULT_ARTIFACTS.hookDiffSummary ? "0.13.0" : "0.1.0")]),
  );
}

/** Every manifest Nexus writes: the wizard's for each choice and option, and the operator's for each choice. */
function everyManifest(): { label: string; text: string }[] {
  const out: { label: string; text: string }[] = [];
  const browser = { version: "0.4.2", grant: "chromium" as const, runtimeDirs: ["/proc", "/sys"] };
  for (const model of CHOICES) {
    const options: [string, Partial<ManifestValues>][] = [
      ["plain", {}],
      ["githubTool", { githubTool: { repo: { owner: "acme", name: "widgets" }, version: "0.9.3" } }],
      ["browser", { browser }],
      ["unconfined", { unconfined: true }],
    ];
    for (const [option, over] of options) {
      const text = buildManifestYaml({ name: "cap", model, artifactVersions: pins(requiredArtifacts(model)), ...over });
      out.push({ label: `wizard ${model} ${option}`, text });
    }
    out.push({
      label: `operator ${model}`,
      text: buildOperatorManifest({ ...GOLDEN_VALUES, model, versions: pinsFor(operatorArtifacts(model)) }),
    });
  }
  return out;
}

describe("(b) no manifest Nexus writes carries the old key", () => {
  for (const { label, text } of everyManifest()) {
    test(label, () => {
      const doc = parse(text) as { inference: { driver: Record<string, unknown> } };
      assert.equal("config" in doc.inference.driver, false, "inference.driver has no config");
      assert.ok(!text.includes("reasoning_effort"));
      for (const line of text.split("\n")) {
        // Only as a direct child of `inference:`, the one place either is written.
        if (/^\s*(thinking|effort):/.test(line)) assert.match(line, /^ {2}(thinking|effort): /, `nested: ${line}`);
      }
    });
  }
});

/** Every `*.yaml` under tests/fixtures, recursively. */
function fixtureYamls(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((d) => {
    const p = path.join(dir, d.name);
    if (d.isDirectory()) return fixtureYamls(p);
    return d.name.endsWith(".yaml") ? [p] : [];
  });
}

describe("(c) every fixture manifest that sets effort or thinking pins a driver that declares them", () => {
  const root = path.join(import.meta.dirname, "fixtures");
  const setting = fixtureYamls(root).flatMap((file) => {
    let doc: unknown;
    try {
      doc = parse(fs.readFileSync(file, "utf8"));
    } catch {
      return [];
    }
    const d = doc as { inference?: Record<string, unknown> & { driver?: { artifact?: string } }; artifacts?: { name: string; version?: string }[] } | null;
    const inference = d?.inference;
    if (!inference || (inference.thinking === undefined && inference.effort === undefined)) return [];
    const artifact = inference.driver?.artifact;
    if (artifact === undefined || DECLARING_DRIVERS[artifact] === undefined) return [];
    return [{ file: path.relative(root, file), artifact, pinned: d?.artifacts?.find((a) => a.name === artifact)?.version }];
  });

  test("there are such fixtures to check", () => {
    assert.ok(setting.length >= 3, JSON.stringify(setting));
  });

  for (const { file, artifact, pinned } of setting) {
    test(file, () => {
      assert.equal(pinned, DECLARING_DRIVERS[artifact].version, `${artifact} pinned at ${pinned}`);
    });
  }
});

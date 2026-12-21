// ea9d10c8: runtime-rust-sdlc runs its six capsule stages and tracks at medium effort, and a stage
// that needs more gets a better model rather than xhigh. TABLE is the one statement of the values:
// the shipped preset, the preset installed with either transport, the overlay each run's manifest
// gets, and the DESIGN.md table all match it, and the ten manifests still set neither effort nor
// thinking. Only the mur stub runs, and nothing under presets/ is written.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";

import { parse as parseYaml } from "yaml";

import { applyInferenceOverride } from "../src/manifestOverlay.js";
import { runTransitCli } from "../src/transit/cli.js";
import { loadPreset } from "../src/transit/preset/index.js";
import type { Executor } from "../src/transit/preset/types.js";
import { installMurStub } from "./support/murStub.js";

const PACKAGE = path.resolve(import.meta.dirname, "..", "presets", "transit", "runtime-rust-sdlc");
const PRESET_FILE = path.join(PACKAGE, "preset.yaml");
const TRANSPORTS = ["set1-process", "set2-http"] as const;
const ROLES = ["planner", "builder", "reviewer", "verifier", "shipper"] as const;

interface Row {
  readonly address: string;
  readonly model: string;
  readonly effort: string;
  readonly thinking: string;
}

const TABLE: readonly Row[] = [
  { address: "Plan", model: "claude-opus-5-5", effort: "medium", thinking: "enabled" },
  { address: "Build", model: "claude-sonnet-5-5", effort: "high", thinking: "enabled" },
  { address: "Review.standard", model: "claude-sonnet-5-5", effort: "medium", thinking: "enabled" },
  { address: "Review.careful", model: "claude-opus-5-5", effort: "medium", thinking: "enabled" },
  { address: "Verify", model: "claude-sonnet-5-5", effort: "medium", thinking: "enabled" },
  { address: "Ship.rescue", model: "claude-haiku-5-5", effort: "medium", thinking: "enabled" },
];
const KEYS = ["model", "effort", "thinking"] as const;

type Doc = Record<string, unknown>;

function asDoc(value: unknown): Doc | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Doc) : undefined;
}

/** Every executor of a parsed preset file that names a model, by `<stage>` or `<stage>.<track>`. */
function modelExecutorsOf(presetDoc: unknown): Map<string, Doc> {
  const out = new Map<string, Doc>();
  const add = (address: string, executor: unknown): void => {
    const e = asDoc(executor);
    if (e !== undefined && e.model !== undefined && e.model !== null) out.set(address, e);
  };
  for (const s of (asDoc(presetDoc)?.stages as unknown[] | undefined) ?? []) {
    const stage = asDoc(s);
    if (stage === undefined) continue;
    add(String(stage.name), stage.executor);
    for (const t of (stage.tracks as unknown[] | undefined) ?? []) {
      const track = asDoc(t);
      if (track !== undefined) add(`${String(stage.name)}.${String(track.name)}`, track.executor);
    }
  }
  return out;
}

/** One line per way a parsed preset file differs from TABLE: a missing or extra model-naming executor, or a differing key. */
function tableProblems(presetDoc: unknown): string[] {
  const found = modelExecutorsOf(presetDoc);
  const problems: string[] = [];
  for (const row of TABLE) {
    const e = found.get(row.address);
    if (e === undefined) {
      problems.push(`${row.address}: missing`);
      continue;
    }
    for (const key of KEYS) {
      if (e[key] !== row[key]) problems.push(`${row.address}: ${key} ${String(e[key])}, want ${row[key]}`);
    }
  }
  for (const address of found.keys()) {
    if (!TABLE.some((row) => row.address === address)) problems.push(`${address}: names a model, but is not in the table`);
  }
  return problems;
}

const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-rust-sdlc-effort-")));
const stub = installMurStub({ murVersion: "99.0.0" });
after(() => {
  stub.restore();
  fs.rmSync(TMP, { recursive: true, force: true });
});

// A scratch home with no ~/.murmur/config.yaml, so the user's real config is never read.
const HOME = path.join(TMP, "home");
const rustup = path.join(TMP, "rustup");
const cargo = path.join(TMP, "cargo");
fs.mkdirSync(HOME);
fs.mkdirSync(path.join(rustup, "toolchains"), { recursive: true });
fs.mkdirSync(cargo);

function setsFor(transport: string): Record<string, string> {
  return {
    transport,
    rustup_home: rustup,
    cargo_home: cargo,
    vendor_dir: path.join(TMP, "cache", "vendor"),
    verify_dir: path.join(TMP, "cache", "verify"),
    github_repo: "example/tally",
    allow_merge: "false",
    trunk: "trunk",
    coverage: "false",
    full_suite: "local",
  };
}

async function installRust(project: string, sets: Record<string, string>): Promise<{ code: number; out: string; err: string }> {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let out = "";
  let err = "";
  stdout.on("data", (c) => (out += c));
  stderr.on("data", (c) => (err += c));
  const args = Object.entries(sets).flatMap(([k, v]) => ["--set", `${k}=${v}`]);
  const code = await runTransitCli(["preset", "install", PACKAGE, "--project", project, "--yes", "--no-install", ...args], {
    cwd: TMP,
    stdout,
    stderr,
    interactive: false,
    hostName: "test-host",
    presetInstall: { env: {}, home: HOME },
  });
  return { code, out, err };
}

/** The text of the lines from the one naming `name: <name>` to the next `thinking:` line, with `from` replaced by `to` once. */
function replaceInExecutor(text: string, name: string, from: string, to: string): string {
  const start = text.indexOf(`name: ${name}\n`);
  assert.ok(start >= 0, `no executor named ${name}`);
  const end = text.indexOf("thinking:", start);
  assert.ok(end > start, `no thinking line after ${name}`);
  const block = text.slice(start, end);
  assert.ok(block.includes(from), `${name} has no ${from}`);
  return text.slice(0, start) + block.replace(from, to) + text.slice(end);
}

test("S1: the shipped preset.yaml states exactly the table's values", () => {
  assert.deepEqual(tableProblems(parseYaml(fs.readFileSync(PRESET_FILE, "utf8"))), []);
});

test("S2: installed with either transport, the preset loads with the table's values and each manifest takes them", async () => {
  for (const transport of TRANSPORTS) {
    const project = path.join(TMP, `tally-${transport}`);
    fs.mkdirSync(project);
    execFileSync("git", ["init", "-q", "-b", "trunk", project]);
    const r = await installRust(project, setsFor(transport));
    assert.equal(r.code, 0, `${transport}: ${r.out}\n${r.err}`);

    const { preset } = await loadPreset(path.join(project, ".nexus", "transit", "preset.yaml"));
    const found = new Map<string, Executor>();
    for (const stage of preset.stages) {
      if (stage.work.kind === "single") found.set(stage.name, stage.work.executor);
      if (stage.work.kind === "tracks") for (const track of stage.work.tracks) found.set(track.address, track.executor);
    }
    const named = [...found].filter(([, e]) => e.type === "roster" && e.model !== null);
    assert.deepEqual(
      named.map(([address]) => address).sort(),
      TABLE.map((row) => row.address).sort(),
      `${transport}: the executors that name a model`,
    );

    for (const row of TABLE) {
      const e = found.get(row.address);
      assert.ok(e !== undefined && e.type === "roster", `${transport} ${row.address}: a roster executor`);
      assert.deepEqual({ model: e.model, effort: e.effort, thinking: e.thinking }, { model: row.model, effort: row.effort, thinking: row.thinking }, `${transport} ${row.address}`);
      assert.equal(e.roster.kind, "manifest", `${transport} ${row.address}: a manifest roster`);
      if (e.roster.kind !== "manifest") continue;
      const manifest = e.roster.manifest;
      assert.ok(manifest.split(path.sep).join("/").includes(`/capsules/${transport}/`), `${transport} ${row.address}: ${manifest}`);

      const overlay = applyInferenceOverride(fs.readFileSync(manifest, "utf8"), { model: e.model, effort: e.effort, thinking: e.thinking });
      assert.equal(overlay.refused, undefined, `${transport} ${row.address}: ${overlay.refused}`);
      const inference = asDoc(asDoc(parseYaml(overlay.text))?.inference);
      assert.deepEqual(
        { model: inference?.model, effort: inference?.effort, thinking: inference?.thinking },
        { model: row.model, effort: row.effort, thinking: row.thinking },
        `${transport} ${row.address}: the overlaid manifest`,
      );
    }
  }
});

test("S4: the ten shipped manifests keep claude-sonnet-5-5 and set no effort or thinking", () => {
  for (const transport of TRANSPORTS) {
    for (const role of ROLES) {
      const file = path.join(PACKAGE, "capsules", transport, role, "murmur.yaml");
      const inference = asDoc(asDoc(parseYaml(fs.readFileSync(file, "utf8")))?.inference);
      assert.equal(inference?.model, "claude-sonnet-5-5", file);
      assert.equal("effort" in (inference ?? {}), false, `${file}: inference.effort`);
      assert.equal("thinking" in (inference ?? {}), false, `${file}: inference.thinking`);
    }
  }
});

test("S5: DESIGN.md's section for 0.24.0, the version that set these values, holds the table, 0.9.12 is marked superseded, and preset.yaml names no old value", () => {
  // The table came with 0.24.0 and holds in every later version, so its section keeps that name.
  const version = "0.24.0";
  const design = fs.readFileSync(path.join(PACKAGE, "DESIGN.md"), "utf8");
  const sectionOf = (heading: string): string | undefined => {
    const start = design.indexOf(`\n${heading}\n`);
    if (start < 0) return undefined;
    const next = design.indexOf("\n## ", start + heading.length + 1);
    return design.slice(start, next < 0 ? undefined : next);
  };

  const section = sectionOf(`## ${version}: medium effort, and a better model where a stage needs more`);
  assert.ok(section !== undefined, `DESIGN.md has no section for ${version}`);
  const cells = (line: string): string[] => line.split("|").slice(1, -1).map((c) => c.trim().replaceAll("`", ""));
  const rows = section
    .split("\n")
    .filter((line) => line.startsWith("|"))
    .map(cells);
  const header = rows[0];
  const at = (name: string): number => {
    const i = header.indexOf(name);
    assert.ok(i >= 0, `the table has no ${name} column`);
    return i;
  };
  const body = rows.slice(2).map((r) => ({ address: r[at("Stage or track")], model: r[at("Model")], effort: r[at("Effort")], thinking: r[at("Thinking")] }));
  assert.deepEqual(body, TABLE);

  const old = sectionOf("## 0.9.12: effort and thinking per stage");
  assert.ok(old !== undefined, "DESIGN.md keeps its 0.9.12 section");
  assert.ok(old.includes("Superseded by"), "the 0.9.12 section says it is superseded");

  const preset = fs.readFileSync(PRESET_FILE, "utf8");
  assert.equal(preset.includes("low effort"), false);
  assert.equal(preset.includes("xhigh"), false);
});

test("S8 (planted): tableProblems names each changed value and its address", () => {
  let text = fs.readFileSync(PRESET_FILE, "utf8");
  text = replaceInExecutor(text, "Plan", "model: claude-opus-5-5", "model: claude-sonnet-5-5");
  text = replaceInExecutor(text, "Plan", "effort: medium", "effort: high");
  text = replaceInExecutor(text, "rescue", "effort: medium", "effort: low");
  assert.deepEqual(tableProblems(parseYaml(text)), [
    "Plan: model claude-sonnet-5-5, want claude-opus-5-5",
    "Plan: effort high, want medium",
    "Ship.rescue: effort low, want medium",
  ]);
});

// ea9d10c8, d565e242 (S5): preset-runtime-rust-sdlc runs its six model stages and tracks at medium
// effort, and a stage that needs more gets a better model rather than xhigh. TABLE is the one
// statement of the values. Since 0.27.0 every model stage binds a one member roster: the
// roster.yaml member states the stage's model, effort and thinking, and the capsule's manifest holds
// the role's defaults under inference. Installed with either transport, each roster read with
// readRoster + memberSettings gives the table's values, each marked as coming from the roster; the
// DESIGN.md table matches. Only the mur stub runs, and nothing under presets/ is written.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";

import { parse as parseYaml } from "yaml";

import { runTransitCli } from "../src/transit/cli.js";
import { loadPreset } from "../src/transit/preset/index.js";
import { memberSettings, readRoster, readRosterText } from "../src/transit/preset/rosterMembers.js";
import { fillParamDefaults } from "./support/paramDefaults.js";
import type { Executor } from "../src/transit/preset/types.js";
import { installMurStub } from "./support/murStub.js";

const PACKAGE = path.resolve(import.meta.dirname, "..", "presets", "transit", "preset-runtime-rust-sdlc");
const TRANSPORTS = ["set1-process", "set2-http"] as const;

interface Row {
  readonly address: string;
  readonly roster: string;
  readonly member: string;
  readonly model: string;
  readonly effort: string;
  readonly thinking: string;
}

const TABLE: readonly Row[] = [
  { address: "Plan", roster: "plan", member: "planner", model: "claude-opus-5-6", effort: "medium", thinking: "enabled" },
  { address: "Build", roster: "build", member: "builder", model: "claude-sonnet-5-6", effort: "high", thinking: "enabled" },
  { address: "Review.standard", roster: "review-standard", member: "reviewer", model: "claude-sonnet-5-6", effort: "medium", thinking: "enabled" },
  { address: "Review.careful", roster: "review-careful", member: "reviewer", model: "claude-opus-5-6", effort: "medium", thinking: "enabled" },
  { address: "Verify", roster: "verify", member: "verifier", model: "claude-sonnet-5-6", effort: "medium", thinking: "enabled" },
  { address: "Ship.rescue", roster: "ship-rescue", member: "shipper", model: "claude-haiku-5-5", effort: "medium", thinking: "enabled" },
];

/** Each role's defaults in its manifest's inference block, the same in both sets. */
const DEFAULTS: Readonly<Record<string, { model: string; effort: string; thinking: string }>> = {
  planner: { model: "claude-opus-5-6", effort: "medium", thinking: "enabled" },
  builder: { model: "claude-sonnet-5-6", effort: "high", thinking: "enabled" },
  reviewer: { model: "claude-sonnet-5-6", effort: "medium", thinking: "enabled" },
  verifier: { model: "claude-sonnet-5-6", effort: "medium", thinking: "enabled" },
  shipper: { model: "claude-haiku-5-5", effort: "medium", thinking: "enabled" },
};
const KEYS = ["model", "effort", "thinking"] as const;

type Doc = Record<string, unknown>;

function asDoc(value: unknown): Doc | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Doc) : undefined;
}

/** One line per way the roster texts (by roster folder name) differ from TABLE: a roster that is not one entry member, or a differing key. */
function tableProblems(rosterTexts: ReadonlyMap<string, string>): string[] {
  const problems: string[] = [];
  for (const row of TABLE) {
    const text = rosterTexts.get(row.roster);
    if (text === undefined) {
      problems.push(`${row.address}: no rosters/${row.roster}`);
      continue;
    }
    const members = readRosterText(text, `rosters/${row.roster}/roster.yaml`).members;
    if (members.length !== 1 || !members[0].entry || members[0].name !== row.member) {
      problems.push(`${row.address}: want one entry member ${row.member}`);
      continue;
    }
    for (const key of KEYS) {
      const value = members[0].overrides[key];
      if (value !== row[key]) problems.push(`${row.address}: ${key} ${String(value)}, want ${row[key]}`);
    }
  }
  return problems;
}

function shippedRosters(): Map<string, string> {
  return new Map(TABLE.map((row) => [row.roster, fillParamDefaults(fs.readFileSync(path.join(PACKAGE, "rosters", row.roster, "roster.yaml"), "utf8"), PACKAGE)]));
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

test("S5: the shipped rosters state exactly the table's values, one entry member each", () => {
  assert.deepEqual(tableProblems(shippedRosters()), []);
  const dirs = fs.readdirSync(path.join(PACKAGE, "rosters")).sort();
  assert.deepEqual(dirs, TABLE.map((row) => row.roster).sort(), "one roster folder per model stage or track, and no other");
});

test("S5: installed with either transport, each stage's roster resolves to the table, every setting from the roster", async () => {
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
    assert.deepEqual(
      [...found].filter(([, e]) => e.type === "roster").map(([address]) => address).sort(),
      TABLE.map((row) => row.address).sort(),
      `${transport}: the stages and tracks that bind a roster`,
    );

    for (const row of TABLE) {
      const e = found.get(row.address);
      assert.ok(e !== undefined && e.type === "roster", `${transport} ${row.address}: a roster executor`);
      assert.equal(path.basename(e.roster.dir), row.roster, `${transport} ${row.address}`);
      const { members } = readRoster(e.roster.file);
      assert.equal(members.length, 1, `${transport} ${row.address}: one member`);
      const member = members[0];
      assert.ok(member.form === "source", `${transport} ${row.address}: a source: member`);
      assert.equal(
        path.relative(path.join(project, ".nexus", "transit"), member.folder).split(path.sep).join("/"),
        `capsules/${transport}/${row.member}`,
        `${transport} ${row.address}: the member's folder follows the transport`,
      );
      assert.deepEqual(
        memberSettings(member),
        {
          name: row.member,
          entry: true,
          model: row.model,
          modelFrom: "roster",
          effort: row.effort,
          effortFrom: "roster",
          thinking: row.thinking,
          thinkingFrom: "roster",
        },
        `${transport} ${row.address}`,
      );
    }
  }
});

test("each of the ten manifests holds its role's defaults under inference, and names no system_prompt_file", () => {
  for (const transport of TRANSPORTS) {
    for (const [role, want] of Object.entries(DEFAULTS)) {
      const file = path.join(PACKAGE, "capsules", transport, role, "murmur.yaml");
      const text = fs.readFileSync(file, "utf8");
      const inference = asDoc(asDoc(parseYaml(text))?.inference);
      assert.deepEqual({ model: inference?.model, effort: inference?.effort, thinking: inference?.thinking }, want, file);
      assert.equal(text.includes("system_prompt_file"), false, `${file}: system_prompt_file`);
    }
  }
});

test("DESIGN.md's section for 0.32.2, the version that set these values, holds the table, 0.9.12 is marked superseded, and no roster names an old value", () => {
  // The efforts came with 0.24.0 and the models of this table with 0.32.2; the section of the version that last set them holds it.
  const version = "0.32.2";
  const design = fs.readFileSync(path.resolve(PACKAGE, "..", "..", "..", "docs", "design", "preset-runtime-rust-sdlc-DESIGN.md"), "utf8");
  const sectionOf = (heading: string): string | undefined => {
    const start = design.indexOf(`\n${heading}\n`);
    if (start < 0) return undefined;
    const next = design.indexOf("\n## ", start + heading.length + 1);
    return design.slice(start, next < 0 ? undefined : next);
  };

  const section = sectionOf(`## ${version}: Opus and Sonnet 5.6, and the model and effort as settings`);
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
  assert.deepEqual(body, TABLE.map(({ address, model, effort, thinking }) => ({ address, model, effort, thinking })));

  const old = sectionOf("## 0.9.12: effort and thinking per stage");
  assert.ok(old !== undefined, "DESIGN.md keeps its 0.9.12 section");
  assert.ok(old.includes("Superseded by"), "the 0.9.12 section says it is superseded");

  for (const row of TABLE) {
    const text = fs.readFileSync(path.join(PACKAGE, "rosters", row.roster, "roster.yaml"), "utf8");
    assert.equal(text.includes("xhigh"), false, row.roster);
    assert.equal(/effort:\s*low/.test(text), false, row.roster);
  }
});

test("S5 (planted): tableProblems names each changed value and its address", () => {
  const texts = shippedRosters();
  texts.set("plan", texts.get("plan")!.replace('model: "claude-opus-5-6"', 'model: "claude-sonnet-5-6"').replace('effort: "medium"', 'effort: "high"'));
  texts.set("ship-rescue", texts.get("ship-rescue")!.replace('effort: "medium"', 'effort: "low"'));
  assert.deepEqual(tableProblems(texts), [
    "Plan: model claude-sonnet-5-6, want claude-opus-5-6",
    "Plan: effort high, want medium",
    "Ship.rescue: effort low, want medium",
  ]);
});

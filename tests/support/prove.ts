// Helpers for `nexus transit prove`'s tests: a preset with a proving folder in a temp
// folder of its own, `prove` run in-process with captured output, and a fresh empty
// $TMPDIR per case, so a test can assert the run left nothing behind.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";

import { stringify as stringifyYaml } from "yaml";

import { runTransitCli } from "../../src/transit/cli.js";
import type { TransitCliIo } from "../../src/transit/command.js";
import { AGENT_MANIFEST, sourceRosterYaml, TEMPLATE } from "./transitRun.js";

/** The temp folder as it was when this module loaded: fixtures live here, never under a case's $TMPDIR. */
export const BASE_TMP = os.tmpdir();

const made: string[] = [];

/** Removes every folder the helpers made. Call it in `after`. */
export function removeMade(): void {
  for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
}

/** A new empty folder under BASE_TMP. */
export function freshDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(BASE_TMP, prefix)));
  made.push(dir);
  return dir;
}

/** Points $TMPDIR at a new empty folder and returns it; `restoreTmp` puts it back. */
export function useEmptyTmp(): string {
  const dir = freshDir("nexus-prove-tmp-");
  process.env.TMPDIR = dir;
  return dir;
}

const ORIGINAL_TMPDIR = process.env.TMPDIR;

export function restoreTmp(): void {
  if (ORIGINAL_TMPDIR === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = ORIGINAL_TMPDIR;
}

/** What is in `dir`, recursively, as relative paths. */
export function listAll(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return (fs.readdirSync(dir, { recursive: true }) as string[]).sort();
}

/** A roster executor on the fixture's one member roster `rosters/agent`, whose member is `capsule/agent/`. */
export function capsule(intent = "Do the work."): Record<string, unknown> {
  return { type: "roster", roster: { path: "rosters/agent" }, template: "templates/brief.md", stage_intent: intent };
}

export interface ProveFixtureSpec {
  /** The preset's stages, as YAML objects. */
  stages: Record<string, unknown>[];
  /** More top-level preset keys. */
  top?: Record<string, unknown>;
  /** Canary files by name (without `.toml`). Null: no cards/ folder. */
  cards: Record<string, string> | null;
  fixtures?: Record<string, string>;
  /** Files of proving/project/, by relative path. */
  project?: Record<string, string>;
  /** False: no proving/ folder at all. */
  proving?: boolean;
}

export interface ProveFixture {
  dir: string;
  presetFile: string;
  proving: string;
  /** `proving/cards/<name>.toml`. */
  card(name: string): string;
}

/** A preset (`preset.yaml`, `rosters/agent/roster.yaml`, `capsule/agent/murmur.yaml`, `templates/brief.md`) and its proving folder in a new folder. */
export function makeProveFixture(spec: ProveFixtureSpec): ProveFixture {
  const dir = freshDir("nexus-prove-fixture-");
  fs.mkdirSync(path.join(dir, "capsule", "agent"), { recursive: true });
  fs.writeFileSync(path.join(dir, "capsule", "agent", "murmur.yaml"), AGENT_MANIFEST);
  fs.mkdirSync(path.join(dir, "rosters", "agent"), { recursive: true });
  fs.writeFileSync(path.join(dir, "rosters", "agent", "roster.yaml"), sourceRosterYaml("../../capsule/agent"));
  fs.mkdirSync(path.join(dir, "templates"));
  fs.writeFileSync(path.join(dir, "templates", "brief.md"), TEMPLATE);
  const preset = {
    version: 2,
    name: "Prove fixture",
    mode: "transit",
    workspace_provider: { type: "tmpdir" },
    deliverable_kinds: [{ name: "doc" }],
    card_fields: [{ name: "topic", type: "text" }],
    ...spec.top,
    stages: spec.stages,
  };
  const presetFile = path.join(dir, "preset.yaml");
  fs.writeFileSync(presetFile, stringifyYaml(preset));
  const proving = path.join(dir, "proving");
  if (spec.proving !== false) {
    fs.mkdirSync(proving);
    if (spec.cards !== null) {
      fs.mkdirSync(path.join(proving, "cards"));
      for (const [name, text] of Object.entries(spec.cards)) fs.writeFileSync(path.join(proving, "cards", `${name}.toml`), text);
    }
    if (spec.fixtures !== undefined) {
      fs.mkdirSync(path.join(proving, "fixtures"));
      for (const [name, text] of Object.entries(spec.fixtures)) {
        fs.mkdirSync(path.dirname(path.join(proving, "fixtures", name)), { recursive: true });
        fs.writeFileSync(path.join(proving, "fixtures", name), text);
      }
    }
    if (spec.project !== undefined) {
      for (const [name, text] of Object.entries(spec.project)) {
        const file = path.join(proving, "project", name);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, text);
      }
    }
  }
  return { dir, presetFile, proving, card: (name) => path.join(proving, "cards", `${name}.toml`) };
}

/** The usual four stages: Inbox (a person moves it on), Draft and Review (capsules; Review's rejection returns to Draft), Done. */
export const FOUR_STAGES: Record<string, unknown>[] = [
  { name: "Inbox", executor: null, advance_on: "manual" },
  { name: "Draft", executor: capsule("Draft it."), advance_on: "executor_success", produces: ["doc"] },
  { name: "Review", executor: capsule("Review it."), advance_on: "executor_success", on_outcome: { rejected: { return_to: "Draft" } } },
  { name: "Done", executor: null, advance_on: "manual" },
];

export interface ProveRun {
  code: number;
  out: string;
  err: string;
}

/** `nexus transit prove <argv>` in-process, from `cwd`. */
export async function prove(cwd: string, argv: string[], extra: Partial<TransitCliIo> = {}): Promise<ProveRun> {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let out = "";
  let err = "";
  stdout.on("data", (c) => (out += c));
  stderr.on("data", (c) => (err += c));
  const code = await runTransitCli(["prove", ...argv], { cwd, stdout, stderr, interactive: false, ...extra });
  return { code, out, err };
}

/** The lines of the report section that starts with `head` (up to the next blank line). */
export function section(out: string, head: string): string[] {
  const blocks = out.split("\n\n");
  const block = blocks.find((b) => b.startsWith(head));
  return block === undefined ? [] : block.split("\n");
}

export interface ProvePackageSpec extends ProveFixtureSpec {
  package: { name: string; version?: string; parameters: Record<string, unknown>[] };
  /** Where the package's proving set is: `proving/` in it (default), or `<package folder>.proving/` beside it. */
  kit?: "inside" | "beside";
  /** The preset file's raw text, so it can hold `{{ param.<name> }}` quoted as the renderer needs; default: the fixture's preset. */
  presetText?: string;
}

/** A preset package: what makeProveFixture writes, `preset.yaml` as `presetText` when given, and a `package.yaml`. */
export function makeProvePackage(spec: ProvePackageSpec): ProveFixture {
  const fx = makeProveFixture(spec);
  if (spec.presetText !== undefined) fs.writeFileSync(fx.presetFile, spec.presetText);
  const manifest = {
    format: 1,
    name: spec.package.name,
    version: spec.package.version ?? "0.1.0",
    preset: "preset.yaml",
    parameters: spec.package.parameters,
  };
  fs.writeFileSync(path.join(fx.dir, "package.yaml"), stringifyYaml(manifest));
  if (spec.kit !== "beside") return fx;
  const proving = `${fx.dir}.proving`;
  fs.renameSync(fx.proving, proving);
  made.push(proving);
  return { ...fx, proving, card: (name) => path.join(proving, "cards", `${name}.toml`) };
}

/** Every file under `dir` with its bytes, for a before/after comparison. */
export function snapshot(dir: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const rel of listAll(dir)) {
    const abs = path.join(dir, rel);
    const st = fs.lstatSync(abs);
    out.set(rel, st.isFile() ? `${st.mode.toString(8)} ${fs.readFileSync(abs, "base64")}` : st.isDirectory() ? "dir" : "other");
  }
  return out;
}

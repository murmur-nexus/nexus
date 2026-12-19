import fs from "node:fs";
import path from "node:path";

import { parse as parseToml } from "smol-toml";

import { TOML_PARSE_OPTIONS, tomlSyntaxMessage } from "../cards/cardFile.js";
import type { CardStatus, ReportOutcome } from "../board/index.js";
import { addressOf, parseAddress, REPORT_OUTCOMES, type Preset, type Stage, type Track, providerAt } from "../preset/index.js";
import { ignoredInTestProject } from "./ignored.js";

// A preset's proving folder (`proving/` beside its preset file): a test project,
// canary card files and the fixtures their steers copy. A canary is an ordinary
// card file plus a `[canary]` table saying, per stage, what the stage's run reports
// (a steer), what a person does where the board waits for one (a person step), and,
// for a planted defect or a clean control, which judge address runs its real
// capsule. Everything is checked here, before `nexus transit prove` creates anything.

/** The folder beside a preset file that holds its proving set. */
const PROVING_DIR = "proving";
/** `--deadline` when none is given: the whole run's limit, in seconds. */
export const PROVE_DEFAULT_DEADLINE_SECS = 1800;
/** The most copies `--repeat` makes of each planted and control canary. */
export const PROVE_MAX_REPEAT = 20;

export type CanaryKind = "steered" | "planted" | "control";
const CANARY_KINDS: readonly CanaryKind[] = ["steered", "planted", "control"];

/** The statuses `[canary.expect] status` may name. */
const EXPECT_STATUSES: readonly CardStatus[] = ["idle", "awaiting", "stalled", "complete", "parked"];

/** One file a steer copies: `to` in the workspace, from `from` under `fixtures/`; both may hold `{number}` and `{card_id}`. */
interface SteerWrite {
  to: string;
  from: string;
}

/** One file a steer writes from inline content: `to` in the workspace (may hold `{number}` and `{card_id}`), `content` verbatim. */
interface SteerFile {
  to: string;
  content: string;
}

interface SteerDeliverable {
  kind: string;
  uri: string;
  name: string;
}

/** A stand-in run at one runnable address: what its report (or a script's exit) says. */
export interface Steer {
  at: string;
  outcome: ReportOutcome;
  /** Null: `canary <name>: steered <outcome>`. */
  summary: string | null;
  write: SteerWrite[];
  /** Written after `write`. */
  files: SteerFile[];
  /** A unified diff under `fixtures/` (may hold `{number}` and `{card_id}`), applied with `git apply` after `files`; null with none. */
  patch: string | null;
  /**
   * The commit message (placeholders unfilled) the steer commits its `files` and `patch`
   * paths with, less any git-ignored one; a `write` copy is never committed. Null: nothing is committed.
   */
  commit: string | null;
  deliverables: SteerDeliverable[];
  notesFor: { stage: string; body: string }[];
}

/** What a person does where the board waits for one: exactly one of `move` and `event`. */
interface PersonStep {
  at: string;
  move: string | null;
  event: string | null;
}

/** The card part of a canary file, as the importer will get it (ids minted per copy). */
interface CanaryCard {
  title: string;
  epic: string | null;
  /** The preset's first stage when the file names none. */
  stage: string;
  position: bigint | number | null;
  /** The `[fields]` table as parsed; null when the file has none. */
  fields: Record<string, unknown> | null;
  /** Other canaries, by name. */
  dependsOn: string[];
}

export interface Canary {
  /** The file stem. */
  name: string;
  /** Absolute. */
  file: string;
  kind: CanaryKind;
  about: string | null;
  /** The address that runs its real capsule (planted and control only). */
  judge: string | null;
  defect: string | null;
  caughtBy: ReportOutcome[];
  expect: { stage?: string; status?: CardStatus } | null;
  steers: Steer[];
  persons: PersonStep[];
  card: CanaryCard;
}

export interface ProvingSet {
  /** Absolute `proving/` folder. */
  dir: string;
  /** `proving/project/`, or null when the preset ships none. */
  projectDir: string | null;
  /** `proving/fixtures/`, or null. */
  fixturesDir: string | null;
  /** In name order. */
  canaries: Canary[];
}

type ProvingSetLoad = { ok: true; set: ProvingSet } | { ok: false; problems: string[] };

const TOP_KEYS = new Set(["title", "epic", "stage", "position", "fields", "depends_on", "canary"]);
const CANARY_KEYS = new Set(["kind", "about", "judge", "defect", "caught_by", "expect", "steer", "person"]);
const STEER_KEYS = new Set(["at", "outcome", "summary", "write", "files", "patch", "commit", "deliverables", "notes_for"]);
const PERSON_KEYS = new Set(["at", "move", "event"]);
const EXPECT_KEYS = new Set(["stage", "status"]);
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const PLACEHOLDER = /\{(number|card_id)\}/;

type Table = Record<string, unknown>;

/**
 * A path a committing steer names, to be checked against the test project's ignore
 * rules once every canary file is read: a `files` key (`patch` null) or a path its
 * readable patch adds (`patch` the fixture), as written, placeholders unfilled.
 */
interface IgnoreCandidate {
  /** `[[canary.steer]] <n>`. */
  where: string;
  path: string;
  patch: string | null;
}

function isTable(v: unknown): v is Table {
  return typeof v === "object" && v !== null && !Array.isArray(v) && !(v instanceof Date);
}

/** The preset stage `name`, or undefined. */
function stageNamed(preset: Preset, name: string): Stage | undefined {
  return preset.stages.find((s) => s.name === name);
}

/** What runs at `address`: a single stage's executor or a track's, or why the address is not runnable. */
export function runnableAt(preset: Preset, address: string): { stage: Stage; track: Track | null; kind: "capsule" | "script" } | { problem: string } {
  const { stage: stageName, track: trackName } = parseAddress(address);
  const stage = stageNamed(preset, stageName);
  if (stage === undefined) return { problem: `"${address}" is not an address of the preset: it has no stage "${stageName}"` };
  const { work } = stage;
  if (trackName !== null) {
    if (work.kind !== "tracks") return { problem: `"${address}" is not an address of the preset: "${stageName}" has no tracks` };
    const track = work.tracks.find((t) => t.name === trackName);
    if (track === undefined) return { problem: `"${address}" is not an address of the preset: "${stageName}" has no track "${trackName}"` };
    return { stage, track, kind: track.executor.type === "script" ? "script" : "capsule" };
  }
  if (work.kind === "none") return { problem: `"${address}" runs nothing (its executor is null), so there is nothing to steer` };
  if (work.kind === "tracks") {
    return { problem: `"${address}" has tracks; name one as ${addressOf(stageName, work.tracks[0].name)}` };
  }
  return { stage, track: null, kind: work.executor.type === "script" ? "script" : "capsule" };
}

/** Whether `address` names a stage, or a stage's track, of the preset. */
function isAddress(preset: Preset, address: string): boolean {
  const { stage: stageName, track } = parseAddress(address);
  const stage = stageNamed(preset, stageName);
  if (stage === undefined) return false;
  if (track === null) return true;
  return stage.work.kind === "tracks" && stage.work.tracks.some((t) => t.name === track);
}

/** A relative path with no `..` segment, or why not. */
function relativeProblem(p: string): string | null {
  if (p === "" || path.isAbsolute(p)) return "must be a relative path";
  if (p.split(/[\\/]/).some((seg) => seg === "..")) return "must not hold a .. segment";
  return null;
}

function relPath(cwd: string, p: string): string {
  return path.relative(cwd, p) || ".";
}

/**
 * The proving set beside `presetFile`, every file checked against `preset`; or every
 * problem, each `<path relative to cwd>: <problem>`. Reads only; creates nothing.
 * `shown` maps a path as it is read to the path the person is shown (a run's copy of
 * the preset to its source): it applies to every problem's path, to each `Canary.file`
 * and to `ProvingSet.dir`; `projectDir` and `fixturesDir` stay as read.
 */
export function loadProvingSet(
  presetFile: string,
  preset: Preset,
  cwd: string = process.cwd(),
  shown: (abs: string) => string = (abs) => abs,
): ProvingSetLoad {
  const rel = (from: string, p: string) => relPath(from, shown(p));
  const dir = path.join(path.dirname(path.resolve(presetFile)), PROVING_DIR);
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
    return {
      ok: false,
      problems: [`${rel(cwd, dir)}: no proving folder; a preset proves itself with ${PROVING_DIR}/cards/<canary>.toml beside its preset file`],
    };
  }
  const cardsDir = path.join(dir, "cards");
  const files =
    fs.existsSync(cardsDir) && fs.statSync(cardsDir).isDirectory()
      ? fs
          .readdirSync(cardsDir)
          .filter((n) => n.endsWith(".toml") && !n.startsWith("."))
          .sort()
      : [];
  if (files.length === 0) return { ok: false, problems: [`${rel(cwd, cardsDir)}: holds no canary card files (<canary>.toml)`] };
  const projectDir = path.join(dir, "project");
  const fixturesDir = path.join(dir, "fixtures");
  const hasFixtures = fs.existsSync(fixturesDir) && fs.statSync(fixturesDir).isDirectory();

  const hasProject = fs.existsSync(projectDir) && fs.statSync(projectDir).isDirectory();

  const problems: string[] = [];
  const canaries: Canary[] = [];
  const candidates: { file: string; candidate: IgnoreCandidate }[] = [];
  for (const name of files) {
    const file = path.join(cardsDir, name);
    const stem = name.slice(0, -".toml".length);
    const found: string[] = [];
    const named: IgnoreCandidate[] = [];
    const canary = readCanary(file, stem, preset, hasFixtures ? fixturesDir : null, found, named);
    for (const p of found) problems.push(`${rel(cwd, file)}: ${p}`);
    for (const candidate of named) candidates.push({ file, candidate });
    if (canary !== null && found.length === 0) canaries.push({ ...canary, file: shown(file) });
  }

  // A steer's commit never adds a git-ignored path: one check, over every committing steer's paths.
  if (candidates.length > 0) {
    const ignored = ignoredInTestProject(hasProject ? projectDir : null, [...new Set(candidates.map((c) => c.candidate.path))]);
    if (!Array.isArray(ignored)) problems.push(`${rel(cwd, dir)}: could not read the test project's git ignore rules: ${ignored.problem}`);
    else {
      const hit = new Set(ignored);
      for (const { file, candidate: c } of candidates) {
        if (!hit.has(c.path)) continue;
        problems.push(
          c.patch === null
            ? `${rel(cwd, file)}: ${c.where} files "${c.path}" is git-ignored in the test project; a steer's commit never adds a git-ignored file: drop it from files, or drop commit`
            : `${rel(cwd, file)}: ${c.where} patch "${c.patch}" adds "${c.path}", which is git-ignored in the test project; a steer's commit never adds a git-ignored file: drop it from the patch, or drop commit`,
        );
      }
    }
  }

  // depends_on names, then cycles: only once every file read.
  const byName = new Map(canaries.map((c) => [c.name, c]));
  // c.file is already shown.
  const relShown = (from: string, p: string) => relPath(from, p);
  const allNames = new Set(files.map((n) => n.slice(0, -".toml".length)));
  for (const c of canaries) {
    for (const dep of c.card.dependsOn) {
      if (dep === c.name) problems.push(`${relShown(cwd, c.file)}: depends_on names the canary itself`);
      else if (!allNames.has(dep)) problems.push(`${relShown(cwd, c.file)}: depends_on names "${dep}", which is not a canary in ${rel(cwd, cardsDir)}`);
      else {
        const target = byName.get(dep);
        if (target !== undefined && c.kind === "steered" && target.kind !== "steered") {
          problems.push(`${relShown(cwd, c.file)}: depends_on names "${dep}", a ${target.kind} canary, which runs only with --live; a steered canary depends only on steered ones`);
        }
      }
    }
  }
  const cycle = findCycle(canaries);
  if (cycle !== null) problems.push(`${relShown(cwd, byName.get(cycle[0])!.file)}: depends_on makes a cycle: ${cycle.join(" → ")}`);

  if (problems.length > 0) return { ok: false, problems };
  return {
    ok: true,
    set: {
      dir: shown(dir),
      projectDir: hasProject ? projectDir : null,
      fixturesDir: hasFixtures ? fixturesDir : null,
      canaries,
    },
  };
}

/** A dependency cycle among `canaries`, as names with the first repeated last; null when there is none. */
function findCycle(canaries: readonly Canary[]): string[] | null {
  const deps = new Map(canaries.map((c) => [c.name, c.card.dependsOn.filter((d) => d !== c.name)]));
  const state = new Map<string, "open" | "done">();
  const stack: string[] = [];
  const visit = (name: string): string[] | null => {
    state.set(name, "open");
    stack.push(name);
    for (const dep of deps.get(name) ?? []) {
      if (!deps.has(dep)) continue;
      const s = state.get(dep);
      if (s === "open") return [...stack.slice(stack.indexOf(dep)), dep];
      if (s === undefined) {
        const found = visit(dep);
        if (found !== null) return found;
      }
    }
    stack.pop();
    state.set(name, "done");
    return null;
  };
  for (const c of canaries) {
    if (state.has(c.name)) continue;
    const found = visit(c.name);
    if (found !== null) return found;
  }
  return null;
}

function stringOr(v: unknown): string | null {
  return typeof v === "string" && v.trim() !== "" ? v : null;
}

function readCanary(
  file: string,
  name: string,
  preset: Preset,
  fixturesDir: string | null,
  problems: string[],
  candidates: IgnoreCandidate[],
): Canary | null {
  if (!NAME.test(name)) problems.push(`the canary's name "${name}" (its file stem) must be letters, digits, ".", "_" and "-", starting with a letter or digit`);
  let table: Table;
  try {
    table = parseToml(fs.readFileSync(file, "utf8"), TOML_PARSE_OPTIONS);
  } catch (err) {
    problems.push(tomlSyntaxMessage(err).message);
    return null;
  }
  if ("id" in table) problems.push(`sets "id": nexus transit prove mints a crd_ id for each copy of a canary, so a canary file has none`);
  for (const key of Object.keys(table)) {
    if (key === "id" || TOP_KEYS.has(key)) continue;
    problems.push(CANARY_KEYS.has(key) ? `key "${key}" belongs in the [canary] table` : `unknown key "${key}"`);
  }

  const title = stringOr(table.title);
  if (title === null) problems.push(`needs a "title" that is not blank`);
  if (table.epic !== undefined && stringOr(table.epic) === null) problems.push(`"epic" must be a string that is not blank`);
  let stage = preset.stages[0]?.name ?? "";
  if (table.stage !== undefined) {
    if (typeof table.stage !== "string" || stageNamed(preset, table.stage) === undefined) {
      problems.push(`stage ${JSON.stringify(table.stage)} is not a stage of the preset`);
    } else stage = table.stage;
  }
  if (table.position !== undefined && typeof table.position !== "bigint" && !Number.isInteger(table.position)) {
    problems.push(`"position" must be an integer`);
  }
  if (table.fields !== undefined && !isTable(table.fields)) problems.push(`[fields] must be a table`);
  const dependsOn: string[] = [];
  if (table.depends_on !== undefined) {
    if (!Array.isArray(table.depends_on) || table.depends_on.some((d) => typeof d !== "string")) {
      problems.push(`"depends_on" must be an array of canary names`);
    } else dependsOn.push(...(table.depends_on as string[]));
  }

  const c = table.canary;
  if (!isTable(c)) {
    problems.push(c === undefined ? "has no [canary] table" : "[canary] must be a table");
    return null;
  }
  for (const key of Object.keys(c)) {
    if (CANARY_KEYS.has(key)) continue;
    problems.push(TOP_KEYS.has(key) ? `[canary] key "${key}" belongs at the top level of the card file` : `[canary] has an unknown key "${key}"`);
  }
  const kind = c.kind as CanaryKind;
  if (!CANARY_KINDS.includes(kind)) problems.push(`[canary] kind must be one of ${CANARY_KINDS.map((k) => `"${k}"`).join(", ")}`);
  if (c.about !== undefined && typeof c.about !== "string") problems.push(`[canary] about must be a string`);
  const measured = kind === "planted" || kind === "control";

  let judge: string | null = null;
  if (c.judge !== undefined) {
    if (!measured) problems.push(`[canary] judge is only for a planted or control canary`);
    else if (typeof c.judge !== "string") problems.push(`[canary] judge must be an address`);
    else {
      const at = runnableAt(preset, c.judge);
      if ("problem" in at) problems.push(`[canary] judge: ${at.problem}`);
      else if (at.kind !== "capsule") problems.push(`[canary] judge "${c.judge}" runs a script; a judge is an address that runs a capsule`);
      else judge = c.judge;
    }
  } else if (measured) problems.push(`[canary] a ${kind} canary needs a judge: the capsule address whose verdict it measures`);

  let defect: string | null = null;
  if (c.defect !== undefined) {
    if (kind !== "planted") problems.push(`[canary] defect is only for a planted canary`);
    else if (stringOr(c.defect) === null) problems.push(`[canary] defect must say what was planted`);
    else defect = c.defect as string;
  } else if (kind === "planted") problems.push(`[canary] a planted canary needs a defect saying what was planted`);

  let caughtBy: ReportOutcome[] = ["rejected"];
  if (c.caught_by !== undefined) {
    if (!measured) problems.push(`[canary] caught_by is only for a planted or control canary`);
    else if (!Array.isArray(c.caught_by) || c.caught_by.length === 0 || c.caught_by.some((o) => !REPORT_OUTCOMES.includes(o as ReportOutcome))) {
      problems.push(`[canary] caught_by must be a non-empty array of ${REPORT_OUTCOMES.join(", ")}`);
    } else if (c.caught_by.includes("success")) problems.push(`[canary] caught_by must not hold success: a judge that passes the work caught nothing`);
    else caughtBy = [...new Set(c.caught_by as ReportOutcome[])];
  }

  let expect: Canary["expect"] = null;
  if (c.expect !== undefined) {
    if (!isTable(c.expect)) problems.push(`[canary.expect] must be a table`);
    else {
      expect = {};
      for (const key of Object.keys(c.expect)) if (!EXPECT_KEYS.has(key)) problems.push(`[canary.expect] has an unknown key "${key}"`);
      const { stage: es, status } = c.expect;
      if (es !== undefined) {
        if (typeof es !== "string" || stageNamed(preset, es) === undefined) problems.push(`[canary.expect] stage ${JSON.stringify(es)} is not a stage of the preset`);
        else expect.stage = es;
      }
      if (status !== undefined) {
        if (!EXPECT_STATUSES.includes(status as CardStatus)) problems.push(`[canary.expect] status must be one of ${EXPECT_STATUSES.join(", ")}`);
        else expect.status = status as CardStatus;
      }
    }
  }

  const steers: Steer[] = [];
  const rawSteers = c.steer ?? [];
  if (!Array.isArray(rawSteers)) problems.push(`[[canary.steer]] must be an array of tables`);
  else {
    rawSteers.forEach((raw, i) => {
      const steer = readSteer(raw, i + 1, preset, fixturesDir, judge, problems, candidates);
      if (steer !== null) steers.push(steer);
    });
  }
  const persons: PersonStep[] = [];
  const rawPersons = c.person ?? [];
  if (!Array.isArray(rawPersons)) problems.push(`[[canary.person]] must be an array of tables`);
  else {
    rawPersons.forEach((raw, i) => {
      const step = readPerson(raw, i + 1, preset, problems);
      if (step !== null) persons.push(step);
    });
  }

  return {
    name,
    file,
    kind,
    about: typeof c.about === "string" ? c.about : null,
    judge,
    defect,
    caughtBy,
    expect,
    steers,
    persons,
    card: {
      title: title ?? "",
      epic: stringOr(table.epic),
      stage,
      position: (table.position as bigint | number | undefined) ?? null,
      fields: isTable(table.fields) ? table.fields : null,
      dependsOn,
    },
  };
}

function readSteer(
  raw: unknown,
  n: number,
  preset: Preset,
  fixturesDir: string | null,
  judge: string | null,
  problems: string[],
  candidates: IgnoreCandidate[],
): Steer | null {
  const where = `[[canary.steer]] ${n}`;
  if (!isTable(raw)) {
    problems.push(`${where} must be a table`);
    return null;
  }
  for (const key of Object.keys(raw)) if (!STEER_KEYS.has(key)) problems.push(`${where} has an unknown key "${key}"`);
  if (typeof raw.at !== "string") {
    problems.push(`${where} needs "at", the address it steers`);
    return null;
  }
  const at = runnableAt(preset, raw.at);
  if ("problem" in at) {
    problems.push(`${where}: ${at.problem}`);
    return null;
  }
  if (judge !== null && raw.at === judge) problems.push(`${where}: "${raw.at}" is the canary's judge, which runs its real capsule; it takes no steer`);
  const outcome = raw.outcome as ReportOutcome;
  if (!REPORT_OUTCOMES.includes(outcome)) problems.push(`${where} outcome must be one of ${REPORT_OUTCOMES.join(", ")}`);
  else if (at.kind === "script" && outcome !== "success" && outcome !== "failed") {
    problems.push(`${where}: "${raw.at}" runs a script, whose run ends success or failed, not ${outcome}`);
  }
  if (raw.summary !== undefined && typeof raw.summary !== "string") problems.push(`${where} summary must be a string`);

  const write: SteerWrite[] = [];
  if (raw.write !== undefined) {
    if (!isTable(raw.write)) problems.push(`${where} write must be a table of "<workspace path>" = "<fixtures path>"`);
    else {
      for (const [to, from] of Object.entries(raw.write)) {
        const toProblem = relativeProblem(to);
        if (toProblem !== null) problems.push(`${where} write: the workspace path "${to}" ${toProblem}`);
        if (typeof from !== "string") {
          problems.push(`${where} write "${to}": the fixture must be a path under fixtures/`);
          continue;
        }
        const fromProblem = relativeProblem(from);
        if (fromProblem !== null) problems.push(`${where} write "${to}": the fixture "${from}" ${fromProblem}`);
        else if (!PLACEHOLDER.test(from)) {
          const full = fixturesDir === null ? null : path.join(fixturesDir, from);
          if (full === null || !fs.existsSync(full) || !fs.statSync(full).isFile()) problems.push(`${where} write "${to}": no fixture fixtures/${from}`);
        }
        write.push({ to, from });
      }
    }
  }

  const files: SteerFile[] = [];
  if (raw.files !== undefined) {
    if (!isTable(raw.files)) problems.push(`${where} files must be a table of "<workspace path>" = "<content>"`);
    else {
      for (const [to, content] of Object.entries(raw.files)) {
        const toProblem = relativeProblem(to);
        if (toProblem !== null) problems.push(`${where} files: the workspace path "${to}" ${toProblem}`);
        if (typeof content !== "string") {
          problems.push(`${where} files "${to}": the content must be a string`);
          continue;
        }
        if (write.some((w) => w.to === to)) problems.push(`${where} writes "${to}" twice (write and files)`);
        files.push({ to, content });
      }
    }
  }

  let patch: string | null = null;
  // The paths a patch read at load adds; null when it has a placeholder or could not be read.
  let patchAdds: string[] | null = null;
  if (raw.patch !== undefined) {
    if (typeof raw.patch !== "string") problems.push(`${where} patch must be a path under fixtures/`);
    else {
      const patchProblem = relativeProblem(raw.patch);
      if (patchProblem !== null) problems.push(`${where} patch: the fixture "${raw.patch}" ${patchProblem}`);
      else if (!PLACEHOLDER.test(raw.patch)) {
        const full = fixturesDir === null ? null : path.join(fixturesDir, raw.patch);
        if (full === null || !fs.existsSync(full) || !fs.statSync(full).isFile()) problems.push(`${where} patch: no fixture fixtures/${raw.patch}`);
        else {
          const touched = patchPaths(fs.readFileSync(full, "utf8"));
          if (!Array.isArray(touched)) problems.push(`${where} patch "${raw.patch}" ${touched.problem}; a steer's patch may only add and change files`);
          else patchAdds = touched;
        }
      }
      patch = raw.patch;
    }
  }

  let commit: string | null = null;
  if (raw.commit !== undefined) {
    if (stringOr(raw.commit) === null) problems.push(`${where} commit must be a message that is not blank`);
    else {
      commit = raw.commit as string;
      const executor = at.track?.executor ?? (at.stage.work.kind === "single" ? at.stage.work.executor : null);
      const type = providerAt(at.stage, at.track?.name ?? null).type;
      if (executor?.type === "roster" && executor.roster.kind === "roster") {
        problems.push(`${where} commit: "${raw.at}" runs a mur roster, which has no workspace; a steer commits only in a git-clone workspace`);
      } else if (type !== "git-clone") {
        problems.push(`${where} commit: "${raw.at}" works in a ${type} workspace; a steer commits only in a git-clone workspace`);
      }
      // A files key that is not a table has its own problem already. A write copy is never committed.
      const given = (v: unknown) => (isTable(v) ? Object.keys(v).length > 0 : v !== undefined);
      if (!given(raw.files) && raw.patch === undefined) {
        problems.push(`${where} commit needs something to commit: files or patch (a write copy is never committed)`);
      }
      // Checked against the test project's ignore rules once every canary file is read.
      for (const f of files) if (relativeProblem(f.to) === null) candidates.push({ where, path: f.to, patch: null });
      if (patchAdds !== null && patch !== null) {
        for (const p of patchAdds) if (relativeProblem(p) === null) candidates.push({ where, path: p, patch });
      }
    }
  }

  const kinds = preset.deliverableKinds.map((k) => k.name);
  const deliverables: SteerDeliverable[] = [];
  if (raw.deliverables !== undefined) {
    if (!Array.isArray(raw.deliverables)) problems.push(`${where} deliverables must be an array of { kind, uri, name? }`);
    else {
      raw.deliverables.forEach((d, i) => {
        if (!isTable(d) || typeof d.kind !== "string" || typeof d.uri !== "string" || (d.name !== undefined && typeof d.name !== "string")) {
          problems.push(`${where} deliverables ${i + 1} must be { kind, uri, name? }, each a string`);
          return;
        }
        if (kinds.length > 0 && !kinds.includes(d.kind)) {
          problems.push(`${where} deliverables ${i + 1}: kind "${d.kind}" is not one of the preset's deliverable_kinds (${kinds.join(", ")})`);
        }
        deliverables.push({ kind: d.kind, uri: d.uri, name: (d.name) ?? d.kind });
      });
    }
  }

  const notesFor: { stage: string; body: string }[] = [];
  if (raw.notes_for !== undefined) {
    if (!Array.isArray(raw.notes_for)) problems.push(`${where} notes_for must be an array of { stage, body }`);
    else {
      raw.notes_for.forEach((note, i) => {
        if (!isTable(note) || typeof note.stage !== "string" || typeof note.body !== "string") {
          problems.push(`${where} notes_for ${i + 1} must be { stage, body }, each a string`);
          return;
        }
        if (!isAddress(preset, note.stage)) problems.push(`${where} notes_for ${i + 1}: "${note.stage}" is not a stage of the preset`);
        notesFor.push({ stage: note.stage, body: note.body });
      });
    }
  }
  return {
    at: raw.at,
    outcome,
    summary: typeof raw.summary === "string" ? raw.summary : null,
    write,
    files,
    patch,
    commit,
    deliverables,
    notesFor,
  };
}

function readPerson(raw: unknown, n: number, preset: Preset, problems: string[]): PersonStep | null {
  const where = `[[canary.person]] ${n}`;
  if (!isTable(raw)) {
    problems.push(`${where} must be a table`);
    return null;
  }
  for (const key of Object.keys(raw)) if (!PERSON_KEYS.has(key)) problems.push(`${where} has an unknown key "${key}"`);
  if (typeof raw.at !== "string" || stageNamed(preset, raw.at) === undefined) {
    problems.push(`${where}: at ${JSON.stringify(raw.at ?? null)} is not a stage of the preset`);
    return null;
  }
  const hasMove = raw.move !== undefined;
  const hasEvent = raw.event !== undefined;
  if (hasMove === hasEvent) {
    problems.push(`${where} needs exactly one of "move" and "event"`);
    return null;
  }
  if (hasMove && (typeof raw.move !== "string" || !isAddress(preset, raw.move))) {
    problems.push(`${where}: move ${JSON.stringify(raw.move)} is not an address of the preset`);
    return null;
  }
  if (hasEvent && stringOr(raw.event) === null) {
    problems.push(`${where}: event must name a domain event`);
    return null;
  }
  return { at: raw.at, move: hasMove ? (raw.move as string) : null, event: hasEvent ? (raw.event as string) : null };
}

/**
 * The paths a unified diff (`git diff` or `diff -u`) adds or changes, from its
 * `+++` lines (a `b/` prefix stripped), unique and sorted; or why a steer may not
 * apply it: it deletes, renames or copies a file, or names none.
 */
export function patchPaths(patchText: string): string[] | { problem: string } {
  const paths = new Set<string>();
  for (const line of patchText.split(/\r?\n/)) {
    if (/^(deleted file mode|rename from|rename to|copy from|copy to)\b/.test(line) || /^\+\+\+ \/dev\/null(\s|$)/.test(line)) {
      return { problem: "deletes or renames a file" };
    }
    if (!line.startsWith("+++ ")) continue;
    // `diff -u` puts a tab and a timestamp after the name.
    let name = line.slice(4).split("\t")[0].trimEnd();
    if (name.startsWith('"') && name.endsWith('"')) name = name.slice(1, -1);
    if (name.startsWith("b/")) name = name.slice(2);
    if (name !== "") paths.add(name);
  }
  if (paths.size === 0) return { problem: "names no file" };
  return [...paths].sort();
}

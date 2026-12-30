// The two generated entries of a packed preset: its root `murmur.yaml`, the
// only entry mur reads (`presetArtifactManifest`), and `murmur-summary.json` (`presetSummary`),
// what the preset sets up, read from the archive's files and nothing else. `preset pack` writes
// both; opening an archive (archive.ts) makes both again from the other entries and refuses an
// archive whose packed copies differ. Neither reads a path, the environment, the clock or a
// value: templates stay as written, every value holding `{{` is listed in `templated`, and
// `templated_parameters` names the parameters each of them uses.
//
// The document stays `schema: 1`: a key is only ever added. A merge queue's `purpose` and `concurrency` came in 0.17.0; `queueEarlierText` is the text without them.
// `earlierText` is the text without
// the keys nexus 0.9.0 added (`stages`, `templated_parameters` and a script's `purpose`), which
// is what nexus 0.7 and 0.8 packed, so opening their archives compares with that.
//
// A roster's `roster` object is exactly what mur's roster summary gives for one roster folder
// (`roster_object` in murmur-artifact's roster_summary.rs, murmur 513dfe17): members, `entry`,
// `reads_lead`, `overrides`, `published` or `source` with `capsule`, `requires`, `pins` and
// `permissions`, and `reachability`. A roster whose members' `source:` names a setting is listed
// once per value of that setting, so the setting must declare its values (a select or a boolean).

import path from "node:path";

import { parse } from "yaml";

import { readRosterText, rosterWrittenMembers } from "../preset/rosterMembers.js";
import { parsePresetText } from "../preset/parse.js";
import { PackageError, parsePackageText, PACKAGE_FILE, type PackageParameter, type PresetPackage } from "./manifest.js";
import { parameterPlaceholders } from "./substitute.js";
import type { ParameterValue } from "./values.js";

/** The root entry mur reads. */
export const ARTIFACT_MANIFEST = "murmur.yaml";
/** The summary entry. */
export const SUMMARY_FILE = "murmur-summary.json";
/** The `schema` `presetSummary` writes. */
export const SUMMARY_SCHEMA = 1;
/** A member's lock file, beside its murmur.yaml. */
export const MEMBER_LOCK_FILE = "murmur.lock";

/** Where the package is read as if it lay, for the readers that take an absolute path. Never in the output. */
const ROOT = "/preset";
const PARAM = /\{\{\s*param\.([^{}]*?)\s*\}\}/g;
const DECLARED_CREDENTIAL = /\$\{\{\{\s*credential\.([^{}]*?)\s*\}\}\}/g;
const ENV_READ = /\$\{([^}]*)\}/;

/** A value JSON can hold. */
export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

function isMapping(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** `>=X.Y.Z` as `X.Y.Z`. */
function exact(requirement: string): string {
  return requirement.replace(/^>=/, "");
}

/**
 * The root `murmur.yaml` of `pkg`'s archive: `name`, `version`, `description` when set,
 * `runtime: preset`, and `requires` with the exact version of each `>=X.Y.Z` `package.yaml`
 * declares (the key left out when it declares none). Throws for a package with no version.
 */
export function presetArtifactManifest(pkg: Pick<PresetPackage, "name" | "version" | "description" | "requires">): string {
  if (pkg.version === null) throw new Error(`the package ${pkg.name} has no version`);
  const lines = [`name: ${pkg.name}`, `version: ${pkg.version}`];
  if (pkg.description !== null) lines.push(`description: ${JSON.stringify(pkg.description)}`);
  lines.push("runtime: preset");
  const requires = (["mur", "nexus"] as const).filter((k) => pkg.requires[k] !== null);
  if (requires.length > 0) {
    lines.push("requires:");
    for (const k of requires) lines.push(`  ${k}: ${exact(pkg.requires[k]!)}`);
  }
  return `${lines.join("\n")}\n`;
}

/** `value` with the keys of every mapping sorted, at every depth. */
function sortKeys(value: Json): Json {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value === null || typeof value !== "object") return value;
  const out: { [key: string]: Json } = {};
  for (const key of Object.keys(value).sort()) out[key] = sortKeys(value[key]);
  return out;
}

/** `value` as the summary writes JSON: keys sorted at every depth, two-space indent, one trailing newline. */
export function summaryJson(value: Json): string {
  return `${JSON.stringify(sortKeys(value), null, 2)}\n`;
}

/** The RFC 6901 pointer of `parts`. */
function pointer(parts: readonly (string | number)[]): string {
  return parts.map((p) => `/${String(p).replaceAll("~", "~0").replaceAll("/", "~1")}`).join("");
}

/**
 * The two keys that stand beside a value whose strings may hold templates: `templated`, the
 * sorted pointers, below `value`, of every string holding `{{`, and `templated_parameters`, for
 * each of those pointers the parameters its string names, each once, in order of first use.
 */
type Templated = { templated: string[]; templated_parameters: { [pointer: string]: string[] } };

function templatedOf(value: Json): Templated {
  const found: [string, string[]][] = [];
  const walk = (v: Json, at: (string | number)[]) => {
    if (typeof v === "string") {
      if (v.includes("{{")) found.push([pointer(at), parameterPlaceholders(Buffer.from(v, "utf8"))]);
    } else if (Array.isArray(v)) v.forEach((x, i) => walk(x, [...at, i]));
    else if (v !== null && typeof v === "object") for (const [k, x] of Object.entries(v)) walk(x, [...at, k]);
  };
  walk(value, []);
  return { templated: found.map(([p]) => p).sort(), templated_parameters: Object.fromEntries(found) };
}

/** `value` as JSON: what a YAML value parses to, with anything JSON cannot hold as a string. */
function asJson(value: unknown): Json {
  if (value === null || value === undefined) return null;
  if (typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : String(value);
  if (typeof value === "bigint") return value.toString();
  if (Array.isArray(value)) return value.map(asJson);
  if (value instanceof Date) return value.toISOString();
  if (isMapping(value)) {
    const out: { [key: string]: Json } = {};
    for (const [k, v] of Object.entries(value)) out[k] = asJson(v);
    return out;
  }
  return String(value);
}

/** mur's `normalize_member_source`: `.` and empty segments dropped, `..` taking back one; null when it climbs out, is absolute or is empty. */
export function normalizeArchivePath(p: string): string | null {
  if (p.startsWith("/") || /^[A-Za-z]:/.test(p)) return null;
  const parts: string[] = [];
  for (const part of p.split(/[/\\]/)) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (parts.length === 0) return null;
      parts.pop();
    } else parts.push(part);
  }
  return parts.length === 0 ? null : parts.join("/");
}

function join(folder: string, name: string): string {
  return folder === "" ? name : `${folder}/${name}`;
}

/** What a capsule may do, as its manifest's `capabilities` says it, templates as written; `{}` when it says nothing. */
export function capsulePermissions(manifest: Record<string, unknown>): Json {
  return manifest.capabilities === undefined || manifest.capabilities === null ? {} : asJson(manifest.capabilities);
}

/**
 * What `presetSummary` gives: the document's text, `priorText`, the same document as nexus 0.9.0 to
 * 0.11.0 wrote it (no `question` on a setting), `queueEarlierText`, the document as nexus 0.12.0 to
 * 0.16.0 wrote it (a merge queue without `purpose` and `concurrency`), `earlierText`, the same document as nexus 0.7
 * and 0.8 wrote it, and the `permissions` of every capsule folder it lists, by its manifest's
 * path in the package; or every problem, each naming its file and field.
 */
export type PresetSummary =
  | { ok: true; text: string; queueEarlierText: string; priorText: string; earlierText: string; permissions: ReadonlyMap<string, Json> }
  | { ok: false; problems: string[] };

/** The stage's own `concurrency` as written (a number, `unlimited` or a template), null when it sets none, for the executor at `field`. */
function stageConcurrency(doc: Record<string, unknown>, field: string): Json {
  const at = /^stages\[(\d+)\]/.exec(field);
  const stage = at === null || !Array.isArray(doc.stages) ? undefined : doc.stages[Number(at[1])];
  return isMapping(stage) && (typeof stage.concurrency === "string" || typeof stage.concurrency === "number") ? stage.concurrency : null;
}

class Problems {
  readonly list: string[] = [];
  add(p: string): void {
    if (!this.list.includes(p)) this.list.push(p);
  }
}

/** A file of the package as text, or null with a problem when it is absent. */
function textAt(files: ReadonlyMap<string, Buffer>, rel: string): string | null {
  const bytes = files.get(rel);
  return bytes === undefined ? null : bytes.toString("utf8");
}

const holdsTemplate = (v: unknown): boolean => typeof v === "string" && v.includes("{{");

/**
 * The member object of the private capsule in the package folder `folder` (`capsule`,
 * `requires`, `pins`, `permissions`), as mur's roster summary writes it; null with problems
 * when its files are missing or do not agree. `what` names the member in a missing file's problem.
 */
function privateMember(
  files: ReadonlyMap<string, Buffer>,
  folder: string,
  declaredCredentials: ReadonlySet<string>,
  problems: Problems,
  what: string,
): { [key: string]: Json } | null {
  const manifestRel = join(folder, ARTIFACT_MANIFEST);
  const lockRel = join(folder, MEMBER_LOCK_FILE);
  const manifestText = textAt(files, manifestRel);
  const lockText = textAt(files, lockRel);
  if (manifestText === null) problems.add(`${what}: the package holds no ${manifestRel}; a capsule folder needs its murmur.yaml`);
  if (lockText === null) problems.add(`${what}: the package holds no ${lockRel}; every capsule folder of an artifact ships its murmur.lock, which pins each artifact its murmur.yaml names (run mur install in ${folder} and commit the lock)`);
  if (manifestText === null || lockText === null) return null;

  let manifest: unknown;
  try {
    manifest = parse(manifestText, { logLevel: "error" });
  } catch (err) {
    problems.add(`${manifestRel}: does not parse as YAML: ${(err as Error).message.split("\n")[0]}`);
    return null;
  }
  if (!isMapping(manifest)) {
    problems.add(`${manifestRel}: is not a capsule manifest: its top level is not a mapping`);
    return null;
  }
  let lock: unknown;
  try {
    // Every scalar as written: a sha256 of digits alone stays text.
    lock = parse(lockText, { logLevel: "error", schema: "failsafe" });
  } catch (err) {
    problems.add(`${lockRel}: does not parse as YAML: ${(err as Error).message.split("\n")[0]}`);
    return null;
  }
  const before = problems.list.length;

  // A value mur reads from the environment must be a credential the package declares.
  const walk = (v: unknown, at: (string | number)[]) => {
    if (typeof v === "string") {
      let undeclared: string | null = null;
      const rest = v.replace(DECLARED_CREDENTIAL, (whole, name: string) => {
        if (declaredCredentials.has(name)) return "";
        undeclared ??= name;
        return whole;
      });
      if (undeclared !== null) problems.add(`${manifestRel}: ${pointer(at)}: names the credential ${undeclared}, which package.yaml credentials: does not declare`);
      else {
        const env = ENV_READ.exec(rest);
        if (env !== null) {
          problems.add(
            `${manifestRel}: ${pointer(at)}: \${${env[1]}} is read from the environment of whoever runs the capsule, and no credentials: entry of package.yaml declares it; declare a credential and write \${{{ credential.<name> }}}`,
          );
        }
      }
    } else if (Array.isArray(v)) v.forEach((x, i) => walk(x, [...at, i]));
    else if (isMapping(v)) for (const [k, x] of Object.entries(v)) walk(x, [...at, k]);
  };
  walk(manifest, []);

  for (const key of ["name", "version"] as const) {
    if (holdsTemplate(manifest[key])) problems.add(`${manifestRel}: ${key}: holds a template (${String(manifest[key])}); an artifact's ${key} is written out, never filled at install`);
  }
  const lockEntries = isMapping(lock) && Array.isArray(lock.artifacts) ? lock.artifacts.filter(isMapping) : [];
  const pins: Json[] = [];
  (Array.isArray(manifest.artifacts) ? manifest.artifacts : []).forEach((a: unknown, i) => {
    if (!isMapping(a)) return;
    for (const key of ["name", "version"] as const) {
      if (holdsTemplate(a[key])) problems.add(`${manifestRel}: artifacts[${i}].${key}: holds a template (${String(a[key])}); an artifact's ${key} is written out, never filled at install`);
    }
    if (a.source !== undefined && a.source !== null) return;
    const name = typeof a.name === "string" ? a.name : String(a.name);
    const version = a.version === undefined || a.version === null ? null : String(a.version);
    const locked = lockEntries.find((l) => l.name === name);
    if (locked === undefined) {
      problems.add(`${lockRel}: artifacts: pins no '${name}', which ${manifestRel} artifacts[${i}] names; run mur install in ${folder} and commit the lock`);
      return;
    }
    if (version !== null && locked.resolved_version !== version) {
      problems.add(`${lockRel}: ${name}: resolved_version ${String(locked.resolved_version)} is not the version ${version} that ${manifestRel} artifacts[${i}].version names; run mur install in ${folder} and commit the lock`);
      return;
    }
    const sha = isMapping(locked.sha256) ? locked.sha256.any : undefined;
    pins.push({ name, sha256: typeof sha === "string" ? sha : null, version });
  });
  if (problems.list.length > before) return null;

  const requires: { [key: string]: Json } = {};
  if (isMapping(manifest.requires)) for (const key of ["mur", "nexus"]) if (manifest.requires[key] !== undefined && manifest.requires[key] !== null) requires[key] = String(manifest.requires[key]);
  return {
    capsule: { name: asJson(manifest.name), version: manifest.version === undefined || manifest.version === null ? null : String(manifest.version) },
    requires,
    pins,
    permissions: capsulePermissions(manifest),
  };
}

/** `reachability` as mur's roster summary writes it; null with a problem when it is not one. */
function reachabilityOf(raw: unknown, rel: string, problems: Problems): Json | undefined {
  if (raw === undefined || raw === null) return "none";
  if (raw === "all") return "all";
  if (Array.isArray(raw)) {
    if (raw.length === 0) return "none";
    const rules: Json[] = [];
    for (const [i, r] of raw.entries()) {
      if (!isMapping(r) || typeof r.from !== "string" || !Array.isArray(r.to) || !r.to.every((t) => typeof t === "string")) {
        problems.add(`${rel}: reachability[${i}]: must be a mapping of from (a member name) and to (a list of member names)`);
        return undefined;
      }
      rules.push({ from: r.from, to: [...(r.to as string[])] });
    }
    return rules;
  }
  problems.add(`${rel}: reachability: must be all or a list of rules, got ${JSON.stringify(raw)}`);
  return undefined;
}

/** The values a setting in a `source:` path takes, in order; null when it declares none. */
function valuesOf(p: PackageParameter): ParameterValue[] | null {
  if (p.type === "select") return [...p.options!];
  if (p.type === "boolean") return [false, true];
  return null;
}

function fillSource(source: string, when: ReadonlyMap<string, ParameterValue>): string {
  return source.replace(PARAM, (whole, name: string) => (when.has(name) ? String(when.get(name)) : whole));
}

/** One executor of a preset, and where it is. */
export interface ExecutorAt {
  stage: string | null;
  track: string | null;
  executor: Record<string, unknown>;
  /** `stages[<i>].executor` or `stages[<i>].tracks[<j>].executor`, unique in the preset. */
  field: string;
}

/** Every executor of the preset `doc`, in preset order, with where it is. */
export function executorsOf(doc: Record<string, unknown>): ExecutorAt[] {
  const out: ExecutorAt[] = [];
  (Array.isArray(doc.stages) ? doc.stages : []).forEach((s: unknown, i) => {
    if (!isMapping(s)) return;
    const stage = typeof s.name === "string" ? s.name : null;
    if (isMapping(s.executor)) out.push({ stage, track: null, executor: s.executor, field: `stages[${i}].executor` });
    if (Array.isArray(s.tracks)) {
      s.tracks.forEach((t: unknown, j) => {
        if (isMapping(t) && isMapping(t.executor)) out.push({ stage, track: typeof t.name === "string" ? t.name : null, executor: t.executor, field: `stages[${i}].tracks[${j}].executor` });
      });
    }
  });
  return out;
}

/** What serves an executor, by its `field`: a roster's `path` in `rosters`, or a script's index in `scripts`. */
interface Served {
  roster: string | null;
  script: number | null;
}

/** An executor's kind; null when a setting chooses its `type`. */
function executorKind(executor: unknown): "roster" | "script" | "merge_queue" | null {
  const type = isMapping(executor) ? executor.type : undefined;
  return type === "roster" || type === "script" || type === "merge_queue" ? type : null;
}

/** `stages` of the summary: every stage of the preset `doc`, in order, with what `served` says serves it and its tracks. */
function stagesJson(doc: Record<string, unknown>, served: ReadonlyMap<string, Served>): Json[] {
  const all: unknown[] = Array.isArray(doc.stages) ? doc.stages : [];
  const nameOf = (v: Record<string, unknown>): string | null => (typeof v.name === "string" ? v.name : null);
  const refs = (field: string): { roster: string | null; script: number | null } => ({ roster: null, script: null, ...served.get(field) });
  return all.flatMap((s, i): Json[] => {
    if (!isMapping(s)) return [];
    const tracks = (Array.isArray(s.tracks) ? s.tracks : []).flatMap((t: unknown, j) =>
      isMapping(t) ? [{ name: nameOf(t), kind: executorKind(t.executor), ...refs(`stages[${i}].tracks[${j}].executor`), default: t.name !== undefined && t.name === s.default_track }] : [],
    );
    let kind: string | null;
    if (tracks.length > 0) {
      const chosen = tracks.find((t) => t.default);
      // With no default track, a track whose type a setting chooses leaves the stage undecided too.
      if (chosen !== undefined) kind = chosen.kind;
      else if (tracks.some((t) => t.kind === "roster")) kind = "roster";
      else kind = tracks.some((t) => t.kind === null) ? null : "script";
    } else if (s.executor === null) kind = i === all.length - 1 ? "resting" : "person";
    else kind = executorKind(s.executor);
    return [{ name: nameOf(s), kind, ...refs(`stages[${i}].executor`), tracks }];
  });
}

/** A setting as the summary lists it. `question` is the text the install asks; nexus 0.11.0 and earlier left it out. */
function settingJson(p: PackageParameter, withQuestion: boolean): Json {
  const isPath = p.type === "path";
  return {
    name: p.name,
    type: p.type,
    ...(withQuestion ? { question: p.question } : {}),
    default: p.type === "list" && typeof p.default === "string" ? (p.default === "" ? [] : p.default.split(" ")) : p.default,
    default_from: p.defaultFrom === null ? null : p.defaultFrom.kind === "env" ? `env:${p.defaultFrom.name}` : `git:${p.defaultFrom.what}`,
    options: p.options === null ? null : [...p.options],
    pattern: p.pattern,
    min: p.min,
    max: p.max,
    auto: p.auto,
    system_packages: p.systemPackages,
    exists: isPath ? p.exists : null,
    contains: isPath ? [...p.contains] : null,
    create: isPath ? p.create : null,
    machine: isPath || p.auto !== null,
  };
}

/**
 * `murmur-summary.json` of the archive entries `files` (every entry but `murmur.yaml` and
 * `murmur-summary.json`, by archive name): `schema: 1`, `type: preset`, the package's name,
 * version, description and requires, its settings, credentials and conditional files, its
 * stages in order, each naming the roster or script that serves it, one entry per roster folder
 * the preset binds with a variant per value of the settings its members' `source:` names, the
 * script capsules and the script executors. Refused, every problem naming its file and field,
 * for a package that cannot be one artifact.
 */
export function presetSummary(files: ReadonlyMap<string, Buffer>): PresetSummary {
  const problems = new Problems();
  const packageText = textAt(files, PACKAGE_FILE);
  if (packageText === null) return { ok: false, problems: [`the package holds no ${PACKAGE_FILE}`] };
  let pkg: PresetPackage;
  try {
    pkg = parsePackageText(packageText, PACKAGE_FILE, ROOT);
  } catch (err) {
    if (err instanceof PackageError) return { ok: false, problems: [...err.problems] };
    throw err;
  }
  if (pkg.version === null) return { ok: false, problems: [`${PACKAGE_FILE}: version is required`] };
  const declaredCredentials = new Set(pkg.credentials.map((c) => c.name));
  const parameters = new Map(pkg.parameters.map((p) => [p.name, p]));

  const presetText = textAt(files, pkg.preset);
  if (presetText === null) return { ok: false, problems: [`the preset file ${pkg.preset} is not in the package`] };
  const parsed = parsePresetText(presetText);
  if (!isMapping(parsed.value)) return { ok: false, problems: [`${pkg.preset}: does not read as a preset: ${parsed.problems[0]?.message ?? "it is not a mapping"}`] };
  const presetDir = path.posix.dirname(pkg.preset) === "." ? "" : path.posix.dirname(pkg.preset);

  // The executors: roster folders by path, scripts in order.
  const rosterUses = new Map<string, { stage: string | null; track: string | null }[]>();
  const scripts: Json[] = [];
  const earlierScripts: Json[] = [];
  const mergeQueues: Json[] = [];
  const earlierMergeQueues: Json[] = [];
  const served = new Map<string, Served>();
  for (const { stage, track, executor, field } of executorsOf(parsed.value)) {
    if (executor.type === "script") {
      const earlier: { [key: string]: Json } = {
        stage,
        track,
        apply: asJson(executor.apply),
        reverse: asJson(executor.reverse),
        timeout_secs: asJson(executor.timeout_secs),
      };
      const entry = { ...earlier, purpose: asJson(executor.purpose) };
      served.set(field, { roster: null, script: scripts.length });
      scripts.push({ ...entry, ...templatedOf(entry) });
      earlierScripts.push({ ...earlier, templated: templatedOf(earlier).templated });
      continue;
    }
    if (executor.type === "merge_queue") {
      // Its commands run on the host, so the summary lists them as it lists a script's.
      const entry: { [key: string]: Json } = {
        stage,
        track,
        target: asJson(executor.target),
        precheck: asJson(executor.precheck),
        check: asJson(executor.check),
        timeout_secs: asJson(executor.timeout_secs),
        stack_dependencies: asJson(executor.stack_dependencies),
      };
      earlierMergeQueues.push({ ...entry, ...templatedOf(entry) });
      const full = { ...entry, purpose: asJson(executor.purpose ?? null), concurrency: stageConcurrency(parsed.value, field) };
      mergeQueues.push({ ...full, ...templatedOf(full) });
      continue;
    }
    if (executor.type !== "roster") continue;
    const roster = isMapping(executor.roster) ? executor.roster.path : executor.roster;
    if (typeof roster !== "string") continue;
    if (roster.includes("{{")) {
      problems.add(`${pkg.preset}: ${field}.roster.path: holds a template (${roster}); a preset binds the same roster folders whatever its settings, so the archive lists them`);
      continue;
    }
    const joined = normalizeArchivePath(join(presetDir, roster));
    if (joined === null) {
      problems.add(`${pkg.preset}: ${field}.roster.path: ${roster} lies outside the package`);
      continue;
    }
    const folder = path.posix.basename(joined) === "roster.yaml" ? path.posix.dirname(joined).replace(/^\.$/, "") : joined;
    const uses = rosterUses.get(folder) ?? [];
    uses.push({ stage, track });
    served.set(field, { roster: folder, script: null });
    rosterUses.set(folder, uses);
  }

  const permissions = new Map<string, Json>();
  const rosters: Json[] = [];
  const earlierRosters: Json[] = [];
  for (const folder of [...rosterUses.keys()].sort()) {
    const rel = join(folder, "roster.yaml");
    const text = textAt(files, rel);
    if (text === null) {
      problems.add(`${pkg.preset}: roster ${folder} holds no roster.yaml in the package`);
      continue;
    }
    let read;
    try {
      read = readRosterText(text, path.posix.join(ROOT, rel));
    } catch (err) {
      problems.add((err as Error).message.replaceAll(`${ROOT}/`, ""));
      continue;
    }
    const written = rosterWrittenMembers(text);
    // The settings the members' source paths name, in package.yaml order.
    const named = new Set<string>();
    let failed = false;
    written.forEach((m, i) => {
      for (const key of ["capsule", "version"] as const) {
        if (holdsTemplate(m[key])) {
          problems.add(`${rel}: members[${i}].${key}: holds a template (${String(m[key])}); a member's capsule and version are written out, never filled at install`);
          failed = true;
        }
      }
      if (typeof m.source !== "string") return;
      for (const match of m.source.matchAll(PARAM)) {
        const p = parameters.get(match[1]);
        if (p === undefined) {
          problems.add(`${rel}: members[${i}].source: names the setting ${match[1]}, which package.yaml does not declare`);
          failed = true;
        } else if (valuesOf(p) === null) {
          problems.add(`${rel}: members[${i}].source: ${p.name} is used in a roster source path, so it must declare its values: make it a select`);
          failed = true;
        } else named.add(p.name);
      }
    });
    const rawRoster: unknown = parse(text, { logLevel: "silent" });
    const reachability = reachabilityOf(isMapping(rawRoster) ? rawRoster.reachability : undefined, rel, problems);
    if (failed || reachability === undefined) continue;
    const settings = pkg.parameters.filter((p) => named.has(p.name));
    let variants: Map<string, ParameterValue>[] = [new Map()];
    for (const s of settings) variants = variants.flatMap((v) => valuesOf(s)!.map((value) => new Map([...v, [s.name, value]])));

    const out: ({ when: Json; roster: Json } & Templated)[] = [];
    for (const when of variants) {
      const members: Json[] = [];
      for (const m of read.members) {
        const object: { [key: string]: Json } = { name: m.name, entry: m.entry, reads_lead: m.readsLead };
        const overrides: { [key: string]: Json } = {};
        if (m.overrides.model !== null) overrides.model = m.overrides.model;
        if (m.overrides.effort !== null) overrides.effort = m.overrides.effort;
        if (m.overrides.thinking !== null) overrides.thinking = m.overrides.thinking;
        object.overrides = overrides;
        if (m.form === "installed") {
          object.published = { name: m.capsule, version: m.version };
        } else {
          const source = fillSource(m.source, when);
          const archiveFolder = normalizeArchivePath(join(folder, source));
          if (archiveFolder === null) {
            problems.add(`${rel}: member ${m.name}: source ${m.source} lies outside the package; every file a preset names must be inside the package folder, or it would not travel with it`);
            continue;
          }
          const member = privateMember(files, archiveFolder, declaredCredentials, problems, `${rel}: member ${m.name}${when.size === 0 ? "" : ` (${[...when].map(([k, v]) => `${k}=${String(v)}`).join(", ")})`}`);
          if (member === null) continue;
          permissions.set(join(archiveFolder, ARTIFACT_MANIFEST), member.permissions);
          Object.assign(object, member, { source: archiveFolder });
        }
        members.push(object);
      }
      const roster: Json = { members, reachability: reachability! };
      out.push({ when: Object.fromEntries(when) as { [key: string]: Json }, roster, ...templatedOf(roster) });
    }
    const entry = { path: folder, stages: rosterUses.get(folder)!.map((u) => ({ stage: u.stage, track: u.track })) };
    rosters.push({ ...entry, variants: out });
    earlierRosters.push({ ...entry, variants: out.map(({ when, roster, templated }) => ({ when, roster, templated })) });
  }

  const scriptCapsules: Json[] = [];
  const earlierScriptCapsules: Json[] = [];
  for (const manifest of pkg.scriptCapsules) {
    const folder = path.posix.dirname(manifest) === "." ? "" : path.posix.dirname(manifest);
    if (path.posix.basename(manifest) !== ARTIFACT_MANIFEST) {
      problems.add(`${PACKAGE_FILE}: script_capsules: ${manifest} is not a murmur.yaml; a script capsule is its folder's murmur.yaml, beside its murmur.lock`);
      continue;
    }
    const member = privateMember(files, folder, declaredCredentials, problems, `${PACKAGE_FILE} script_capsules ${manifest}`);
    if (member === null) continue;
    permissions.set(join(folder, ARTIFACT_MANIFEST), member.permissions);
    const object: Json = { source: folder, ...member };
    const names = templatedOf(object);
    scriptCapsules.push({ manifest, member: object, ...names });
    earlierScriptCapsules.push({ manifest, member: object, templated: names.templated });
  }

  if (problems.list.length > 0) return { ok: false, problems: problems.list };
  const shared: { [key: string]: Json } = {
    schema: SUMMARY_SCHEMA,
    type: "preset",
    name: pkg.name,
    version: pkg.version,
    description: pkg.description,
    requires: Object.fromEntries((["mur", "nexus"] as const).filter((k) => pkg.requires[k] !== null).map((k) => [k, exact(pkg.requires[k]!)])),
    settings: pkg.parameters.map((p) => settingJson(p, false)),
    credentials: pkg.credentials.map((c) => ({ name: c.name, default: c.default, description: c.description, when: c.when === null ? null : ({ ...c.when } as { [key: string]: Json }) })),
    conditional_files: pkg.conditionalFiles.map((c) => ({ path: c.path, when: { ...c.when } as { [key: string]: Json } })),
  };
  return {
    ok: true,
    text: summaryJson({ ...shared, settings: pkg.parameters.map((p) => settingJson(p, true)), stages: stagesJson(parsed.value, served), rosters, script_capsules: scriptCapsules, scripts, ...(mergeQueues.length > 0 ? { merge_queues: mergeQueues } : {}) }),
    queueEarlierText: summaryJson({ ...shared, settings: pkg.parameters.map((p) => settingJson(p, true)), stages: stagesJson(parsed.value, served), rosters, script_capsules: scriptCapsules, scripts, ...(earlierMergeQueues.length > 0 ? { merge_queues: earlierMergeQueues } : {}) }),
    priorText: summaryJson({ ...shared, stages: stagesJson(parsed.value, served), rosters, script_capsules: scriptCapsules, scripts }),
    earlierText: summaryJson({ ...shared, rosters: earlierRosters, script_capsules: earlierScriptCapsules, scripts: earlierScripts }),
    permissions,
  };
}

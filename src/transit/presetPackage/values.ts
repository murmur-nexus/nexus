// Each parameter's value, from the first source that yields one: --set, the value an
// earlier install recorded, the answer to the question (at a terminal), default_from,
// then default. Every value is checked against its type; every problem is reported,
// naming the parameter and the source that gave the wrong value.

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { DefaultFrom, PackageParameter } from "./manifest.js";
import { systemPackageProblem } from "./systemPackages.js";

/** The value an integer parameter with `auto:` takes when the host is to size it (auto.ts works it out). */
export const AUTO = "auto";

/**
 * What a parameter falls back to when nothing gives it a value: `auto` for a parameter that
 * declares `auto:`, else its `default` (null when it has none).
 */
export function fallbackValue(p: PackageParameter): ParameterValue | null {
  return p.auto !== null ? AUTO : p.default;
}

/**
 * A value after install: the expanded absolute path for a path, a boolean for a boolean, a
 * safe integer for an integer, a list's items joined by one space ("" for none), else the text.
 */
export type ParameterValue = string | boolean | number;

export type ValueSource =
  | { kind: "set" }
  | { kind: "recorded" }
  | { kind: "answer" }
  | { kind: "default-from"; from: DefaultFrom }
  | { kind: "default" };

export interface ResolvedValue {
  name: string;
  value: ParameterValue;
  source: ValueSource;
  /** For a path with `create: true` whose directory is absent: the directory to make when the files are placed. */
  create: string | null;
}

/** How a source is named in a problem: `--set`, `the recorded value`, `$RUSTUP_HOME`, … */
export function sourceName(s: ValueSource): string {
  switch (s.kind) {
    case "set":
      return "--set";
    case "recorded":
      return "the recorded value";
    case "answer":
      return "the answer";
    case "default":
      return "the default";
    case "default-from":
      return defaultFromName(s.from);
  }
}

/** How a source is shown in the parameters list. */
export function sourceLabel(s: ValueSource): string {
  switch (s.kind) {
    case "set":
      return "--set";
    case "recorded":
      return "recorded";
    case "answer":
      return "answer";
    case "default":
      return "default";
    case "default-from":
      if (s.from.kind === "env") return `$${s.from.name}`;
      return s.from.what === "origin-github-repo" ? "from origin" : s.from.what === "origin-head-branch" ? "from origin HEAD" : "from git user.email";
  }
}

function defaultFromName(from: DefaultFrom): string {
  if (from.kind === "env") return `$${from.name}`;
  if (from.what === "origin-github-repo") return "the origin remote";
  if (from.what === "origin-head-branch") return "origin's HEAD";
  return "git user.email";
}

export type CheckResult = { ok: true; value: ParameterValue; create: string | null } | { ok: false; why: string };

/** `~`, `~/…` against `home`, or an absolute path, normalised; null for a relative one. */
export function expandPath(raw: string, home: string): string | null {
  let p: string;
  if (raw === "~") p = home;
  else if (raw.startsWith("~/")) p = path.join(home, raw.slice(2));
  else if (path.isAbsolute(raw)) p = raw;
  else return null;
  const normal = path.normalize(p);
  return normal.length > 1 ? normal.replace(/\/+$/, "") : normal;
}

function kindOf(p: string): "directory" | "file" | "other" | "absent" {
  try {
    const st = fs.statSync(p);
    return st.isDirectory() ? "directory" : st.isFile() ? "file" : "other";
  } catch {
    return "absent";
  }
}

/** Whether `a` and `b` name the same folder: the same text once normalised, or the same real path. */
export function sameFolder(a: string, b: string): boolean {
  const norm = (p: string) => {
    const n = path.normalize(p);
    return n.length > 1 ? n.replace(/\/+$/, "") : n;
  };
  if (norm(a) === norm(b)) return true;
  try {
    return fs.realpathSync(a) === fs.realpathSync(b);
  } catch {
    return false;
  }
}

/**
 * Whether the absolute path `value`, recorded by an install whose home folder was
 * `recordedHome`, lies in that home (the home itself or under it) while this install's home
 * `home` is another folder. False when the record names no home, or names `/`.
 */
export function recordedUnderOtherHome(value: string, recordedHome: string | null, home: string): boolean {
  if (recordedHome === null) return false;
  const rh = expandPath(recordedHome, home);
  if (rh === null || rh === "/") return false;
  if (sameFolder(rh, home)) return false;
  return value === rh || value.startsWith(`${rh}/`);
}

/**
 * Why the absent folder `abs` cannot be made: its nearest existing ancestor is not a
 * directory, or is not writable and searchable by this process. Null when it can be.
 */
export function cannotMake(abs: string): string | null {
  let at = path.dirname(abs);
  for (;;) {
    let st: fs.Stats | null = null;
    try {
      st = fs.statSync(at);
    } catch {
      st = null;
    }
    if (st !== null) {
      if (!st.isDirectory()) return `${at} is not a directory`;
      try {
        fs.accessSync(at, fs.constants.W_OK | fs.constants.X_OK);
      } catch {
        return `${at} is not writable`;
      }
      return null;
    }
    const up = path.dirname(at);
    if (up === at) return null;
    at = up;
  }
}

/** A whole number written as text: optional surrounding whitespace, `-?(0|[1-9][0-9]*)`, and a safe integer; else null. */
export function parseWholeNumber(raw: string): number | null {
  const t = raw.trim();
  if (!/^-?(?:0|[1-9][0-9]*)$/.test(t)) return null;
  const n = Number(t);
  if (!Number.isSafeInteger(n)) return null;
  return n === 0 ? 0 : n; // "-0" is 0

}

/**
 * Whether `raw` is a right value for `param`. `answering` also takes yes/no/y/n for a
 * boolean. A path is expanded against `home` and its `exists:`/`contains:` checked;
 * with `create: true` an absent directory passes when it can be made (`cannotMake`), and
 * comes back in `create`. With `onDisk: false` a path is only expanded: the disk is never
 * looked at, and `create` is null. A list's items are separated by spaces or commas, the
 * first of repeated ones is kept, and an empty list is right. A `system_packages` list also
 * holds each item to its system's package-name rule.
 */
export function checkValue(param: PackageParameter, raw: ParameterValue, opts: { home: string; answering?: boolean; onDisk?: boolean }): CheckResult {
  switch (param.type) {
    case "boolean": {
      if (typeof raw === "boolean") return { ok: true, value: raw, create: null };
      const t = String(raw).trim().toLowerCase();
      if (t === "true") return { ok: true, value: true, create: null };
      if (t === "false") return { ok: true, value: false, create: null };
      if (opts.answering === true && (t === "yes" || t === "y")) return { ok: true, value: true, create: null };
      if (opts.answering === true && (t === "no" || t === "n")) return { ok: true, value: false, create: null };
      return { ok: false, why: opts.answering === true ? "is not yes or no" : "is not true or false" };
    }
    case "integer": {
      if (param.auto !== null && String(raw).trim() === AUTO) return { ok: true, value: AUTO, create: null };
      const n = typeof raw === "number" ? (Number.isSafeInteger(raw) ? raw : null) : typeof raw === "string" ? parseWholeNumber(raw) : null;
      if (n === null) return { ok: false, why: "is not a whole number" };
      if (param.min !== null && n < param.min) return { ok: false, why: `is below the smallest value ${param.min}` };
      if (param.max !== null && n > param.max) return { ok: false, why: `is above the largest value ${param.max}` };
      return { ok: true, value: n, create: null };
    }
    case "select": {
      const v = String(raw);
      if (param.options!.includes(v)) return { ok: true, value: v, create: null };
      return { ok: false, why: `is not one of the options: ${param.options!.join(", ")}` };
    }
    case "text": {
      const v = String(raw);
      if (v === "") return { ok: false, why: "is empty" };
      if (param.pattern !== null && !new RegExp(`^(?:${param.pattern})$`).test(v)) return { ok: false, why: `does not match the pattern ${param.pattern}` };
      return { ok: true, value: v, create: null };
    }
    case "list": {
      const items = [...new Set(String(raw).split(/[\s,]+/).filter((i) => i !== ""))];
      const whole = param.pattern === null ? null : new RegExp(`^(?:${param.pattern})$`);
      const wrong = whole === null ? undefined : items.find((i) => !whole.test(i));
      if (wrong !== undefined) return { ok: false, why: `holds ${JSON.stringify(wrong)}, which does not match the pattern ${param.pattern}` };
      if (param.systemPackages !== null) {
        const system = param.systemPackages;
        const why = items.map((i) => systemPackageProblem(system, i)).find((w) => w !== null);
        if (why !== undefined && why !== null) return { ok: false, why };
      }
      return { ok: true, value: items.join(" "), create: null };
    }
    case "path": {
      const v = String(raw);
      if (v === "") return { ok: false, why: "is empty" };
      const abs = expandPath(v, opts.home);
      if (abs === null) return { ok: false, why: "is a relative path; give an absolute path, or one starting with ~/" };
      if (opts.onDisk === false) return { ok: true, value: abs, create: null };
      const kind = kindOf(abs);
      if (param.create && kind === "absent") {
        const reason = cannotMake(abs);
        if (reason !== null) return { ok: false, why: `cannot be made: ${reason}` };
        return { ok: true, value: abs, create: abs };
      }
      if (param.create && kind !== "directory") return { ok: false, why: `is not a directory (${abs})` };
      if (param.exists === "directory") {
        if (kind !== "directory") return { ok: false, why: `is not an existing directory (${abs})` };
        const missing = param.contains.filter((name) => !fs.existsSync(path.join(abs, name)));
        if (missing.length > 0) return { ok: false, why: `does not contain ${missing.join(", ")} (${abs})` };
      }
      if (param.exists === "file" && kind !== "file") return { ok: false, why: `is not an existing file (${abs})` };
      return { ok: true, value: abs, create: null };
    }
  }
}

/** The text a value is shown and spliced as. */
export function valueText(v: ParameterValue): string {
  return typeof v === "boolean" ? (v ? "true" : "false") : typeof v === "number" ? String(v) : v;
}

/** The text a value is listed as for a person: `none` for an empty list, else `valueText`. */
export function displayText(v: ParameterValue): string {
  return v === "" ? "none" : valueText(v);
}

function shown(v: ParameterValue): string {
  return typeof v === "string" ? JSON.stringify(v) : valueText(v);
}

/** `git -C <dir> <args>`'s trimmed stdout, or null when git fails or prints nothing. */
function gitOutput(dir: string, args: readonly string[]): string | null {
  try {
    const out = execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 10_000 }).trim();
    return out === "" ? null : out;
  } catch {
    return null;
  }
}

/** `owner/name` of a github.com remote URL (`https://github.com/o/n(.git)` or `git@github.com:o/n(.git)`); else null. */
export function githubRepoOf(url: string): string | null {
  const m = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/.exec(url.trim());
  return m === null ? null : `${m[1]}/${m[2]}`;
}

/** What `from` yields for `projectDir`, or null when it yields nothing. */
export function defaultFromValue(from: DefaultFrom, projectDir: string, env: NodeJS.ProcessEnv): string | null {
  if (from.kind === "env") {
    const v = env[from.name];
    return v === undefined || v === "" ? null : v;
  }
  if (from.what === "origin-github-repo") {
    const url = gitOutput(projectDir, ["remote", "get-url", "origin"]);
    return url === null ? null : githubRepoOf(url);
  }
  if (from.what === "origin-head-branch") {
    const ref = gitOutput(projectDir, ["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"]);
    if (ref === null || !ref.startsWith("refs/remotes/origin/")) return null;
    const branch = ref.slice("refs/remotes/origin/".length);
    return branch === "" ? null : branch;
  }
  return gitOutput(projectDir, ["config", "user.email"]);
}

export interface ResolveOptions {
  /** `--set` values by name, as given. */
  sets: ReadonlyMap<string, string>;
  /** The values an earlier install of the same package recorded; empty for a first install. */
  recorded: Readonly<Record<string, unknown>>;
  /** Whether to ask for a parameter that has neither a --set nor a recorded value. */
  ask: ((prompt: string) => Promise<string | null>) | null;
  /** Where a wrong answer is reported before asking again. */
  out: NodeJS.WritableStream;
  projectDir: string;
  /** The home folder `~` expands against. Default: os.homedir(). */
  home?: string;
  /**
   * The home folder of the install that recorded `recorded`; null or absent when unknown.
   * A recorded path in it is refused when it is not `home` (`recordedUnderOtherHome`).
   */
  recordedHome?: string | null;
  env?: NodeJS.ProcessEnv;
}

export interface Resolution {
  values: ResolvedValue[];
  /** One line per missing or wrong value: `parameter <name>: <why>`. */
  problems: string[];
}

/** One problem line per `--set` name the package does not declare. */
function undeclaredProblems(parameters: readonly PackageParameter[], sets: ReadonlyMap<string, string>): string[] {
  const declared = new Set(parameters.map((p) => p.name));
  const list = parameters.length === 0 ? "it declares none" : `it declares ${parameters.map((p) => p.name).join(", ")}`;
  return [...sets.keys()].filter((name) => !declared.has(name)).map((name) => `parameter ${name}: the package declares no parameter ${name}; ${list}`);
}

/**
 * The problem line of a value `checkValue` refused: `parameter <name>: <value> from <source>
 * <why>`, then for a recorded value how to give another.
 */
function wrongValueProblem(p: PackageParameter, raw: ParameterValue, source: ValueSource, why: string): string {
  const fix = source.kind === "recorded" ? `; give another with --set ${p.name}=<value>` : "";
  return `parameter ${p.name}: ${shown(raw)} from ${sourceName(source)} ${why}${fix}`;
}

/** What `packageValues` makes. */
export interface PackageValues {
  /** Each parameter with a value, in declaration order. */
  values: ResolvedValue[];
  /** The parameters with neither a `--set`, a recorded value nor a `default`. */
  unset: Set<string>;
  /** One line per undeclared `--set` name and per wrong value, worded as `resolveValues` words them. */
  problems: string[];
}

/**
 * The home folder `~` expands against when a package is read for no machine in particular.
 * It names no real folder.
 */
const NO_HOME = "/home/none";

/**
 * Each declared parameter's value from the command line, a project's record and the package
 * alone: its `--set` text, else its value in `recorded`, else its `default`. A recorded
 * `path` is ignored, since it belongs to the machine that recorded it, and so is a recorded
 * name the package does not declare. `default_from` is ignored, nothing is asked, and the
 * disk is never looked at.
 */
export function packageValues(
  parameters: readonly PackageParameter[],
  sets: ReadonlyMap<string, string>,
  recorded: Readonly<Record<string, ParameterValue>> = {},
): PackageValues {
  const out: PackageValues = { values: [], unset: new Set(), problems: undeclaredProblems(parameters, sets) };
  for (const p of parameters) {
    const set = sets.get(p.name);
    const rec = p.type !== "path" && Object.hasOwn(recorded, p.name) ? recorded[p.name] : undefined;
    const raw = set ?? rec ?? fallbackValue(p);
    if (raw === null) {
      out.unset.add(p.name);
      continue;
    }
    const source: ValueSource = { kind: set !== undefined ? "set" : rec !== undefined ? "recorded" : "default" };
    const r = checkValue(p, raw, { home: NO_HOME, onDisk: false });
    if (r.ok) out.values.push({ name: p.name, value: r.value, source, create: null });
    else out.problems.push(wrongValueProblem(p, raw, source, r.why));
  }
  return out;
}

/** How many answers a question gets before a wrong one counts as a wrong value. */
export const ANSWER_TRIES = 3;

/** The hint after an integer's question: its range, as far as `min` and `max` give one. */
function wholeNumberHint(p: PackageParameter): string {
  const auto = p.auto === null ? "" : `, or ${AUTO}`;
  if (p.min !== null && p.max !== null) return ` (a whole number from ${p.min} to ${p.max}${auto})`;
  if (p.min !== null) return ` (a whole number, at least ${p.min}${auto})`;
  if (p.max !== null) return ` (a whole number, at most ${p.max}${auto})`;
  return ` (a whole number${auto})`;
}

function promptFor(p: PackageParameter, fallback: ParameterValue | null): string {
  const choices =
    p.type === "boolean" ? " (yes/no)" : p.type === "select" ? ` (${p.options!.join("/")})` : p.type === "integer" ? wholeNumberHint(p) : p.type === "list" ? " (separated by spaces)" : "";
  const def = fallback === null ? "" : ` [${p.type === "boolean" ? (fallback === true ? "yes" : "no") : p.type === "list" ? displayText(fallback) : valueText(fallback)}]`;
  return `${p.question}${choices}${def} `;
}

/** Each declared parameter's value, in declaration order, with every problem. */
export async function resolveValues(parameters: readonly PackageParameter[], opts: ResolveOptions): Promise<Resolution> {
  const home = opts.home ?? os.homedir();
  const env = opts.env ?? process.env;
  const values: ResolvedValue[] = [];
  const problems = undeclaredProblems(parameters, opts.sets);
  const accept = (p: PackageParameter, raw: ParameterValue, source: ValueSource): boolean => {
    const r = checkValue(p, raw, { home });
    if (r.ok) {
      values.push({ name: p.name, value: r.value, source, create: r.create });
      return true;
    }
    problems.push(wrongValueProblem(p, raw, source, r.why));
    return false;
  };
  for (const p of parameters) {
    const set = opts.sets.get(p.name);
    if (set !== undefined) {
      accept(p, set, { kind: "set" });
      continue;
    }
    if (Object.hasOwn(opts.recorded, p.name)) {
      const rec = opts.recorded[p.name];
      // A recorded path in another install's home folder is refused before its own checks, so
      // the line is the same whether or not that folder exists here.
      const recordedHome = opts.recordedHome ?? null;
      if (p.type === "path" && typeof rec === "string" && recordedHome !== null && recordedUnderOtherHome(expandPath(rec, home) ?? rec, recordedHome, home)) {
        const def = p.default === null ? "" : ` (the package's default: ${valueText(p.default)})`;
        problems.push(
          `parameter ${p.name}: ${JSON.stringify(rec)} from the recorded value is under ${expandPath(recordedHome, home)}, the home folder of the install that recorded it, ` +
            `not this install's home folder ${home}; give another with --set ${p.name}=<value>${def}`,
        );
        continue;
      }
      if (typeof rec === "string" || typeof rec === "boolean" || (typeof rec === "number" && Number.isFinite(rec))) accept(p, rec, { kind: "recorded" });
      else problems.push(`parameter ${p.name}: the recorded value ${JSON.stringify(rec)} is not text, a number or a boolean; give one with --set ${p.name}=<value>`);
      continue;
    }
    // The fallback an empty answer, or no terminal, takes.
    let fallback: { raw: ParameterValue; source: ValueSource } | null = null;
    if (p.defaultFrom !== null) {
      const v = defaultFromValue(p.defaultFrom, opts.projectDir, env);
      if (v !== null) fallback = { raw: v, source: { kind: "default-from", from: p.defaultFrom } };
    }
    const fallen = fallbackValue(p);
    if (fallback === null && fallen !== null) fallback = { raw: fallen, source: { kind: "default" } };
    if (opts.ask !== null) {
      let shownDefault: ParameterValue | null = null;
      if (fallback !== null) {
        const c = checkValue(p, fallback.raw, { home });
        shownDefault = c.ok ? (p.type === "path" ? String(fallback.raw) : c.value) : fallback.raw;
      }
      let answered = false;
      let lastWhy = "";
      let tries = 0;
      while (tries < ANSWER_TRIES) {
        const answer = await opts.ask(promptFor(p, shownDefault));
        if (answer === null) break; // end of input: fall through to the default, as without a terminal
        tries++;
        const text = answer.trim();
        if (text === "") {
          if (fallback === null) {
            lastWhy = "has no default: an answer is needed";
            opts.out.write(`  ${p.name} ${lastWhy}\n`);
            continue;
          }
          answered = true;
          accept(p, fallback.raw, fallback.source);
          break;
        }
        const r = checkValue(p, text, { home, answering: true });
        if (r.ok) {
          values.push({ name: p.name, value: r.value, source: { kind: "answer" }, create: r.create });
          answered = true;
          break;
        }
        lastWhy = `${JSON.stringify(text)} ${r.why}`;
        opts.out.write(`  ${lastWhy}\n`);
      }
      if (answered) continue;
      if (tries >= ANSWER_TRIES) {
        problems.push(`parameter ${p.name}: no right answer in ${ANSWER_TRIES} tries; the last: ${lastWhy}`);
        continue;
      }
    }
    if (fallback !== null) accept(p, fallback.raw, fallback.source);
    else problems.push(`parameter ${p.name}: has no value and no default; give it with --set ${p.name}=<value>`);
  }
  return { values, problems };
}

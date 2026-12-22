// A preset package's `package.yaml`: what the package is called, its version, the preset
// file it installs, the parameters an install asks for, and the credentials its files
// name (by a logical name; each board picks the variable that holds it), the files placed
// only under some parameter values (`conditional_files`), the capsules only its scripts
// run (`script_capsules`), and the lowest mur and nexus it installs with (`requires`,
// compared in requires.ts). The whole file is checked
// before anything else, every problem reported with its field and line. A folder with no
// `package.yaml` is a package with no parameters, named after the folder, with no version.

import fs from "node:fs";
import path from "node:path";

import { isMap, isScalar, isSeq, LineCounter, parseDocument, type Document, type Node } from "yaml";

import { PACKAGE_SYSTEMS, systemPackageProblem, type PackageSystem } from "./systemPackages.js";
import type { ParameterValue } from "./values.js";
import { errorMessage } from "../../util.js";

/** The file that makes a folder a package with a name, a version and parameters. */
export const PACKAGE_FILE = "package.yaml";
/** The preset file a package installs when `package.yaml` names none. */
export const DEFAULT_PRESET_FILE = "preset.yaml";

export const PACKAGE_FORMAT = 1 as const;
export const PARAMETER_TYPES = ["text", "path", "boolean", "select", "integer", "list"] as const;
export type ParameterType = (typeof PARAMETER_TYPES)[number];
/** What an integer parameter's `auto` works out from the host: its CPU share or its memory share. */
export const AUTO_RULES = ["cpu", "memory"] as const;
export type AutoRule = (typeof AUTO_RULES)[number];

/** MAJOR.MINOR.PATCH with no leading zeros, as `min_nexus_version` takes it. */
export const PACKAGE_VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
/** `>=` and MAJOR.MINOR.PATCH with no leading zeros: the only form `requires` takes. */
export const REQUIRED_VERSION = /^>=(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
export const PACKAGE_NAME = /^[a-z0-9][a-z0-9-]*$/;
export const PARAMETER_NAME = /^[a-z][a-z0-9_]*$/;
/** A variable name mur resolves in a manifest's `${VAR}`: the only form a credential's variable may take. */
export const CREDENTIAL_VARIABLE = /^[A-Z_][A-Z0-9_]*$/;

/** Where a parameter's value comes from when nothing gave one: `env:<NAME>` or one of the `git:` sources. */
export type DefaultFrom =
  | { kind: "env"; name: string }
  | { kind: "git"; what: "origin-github-repo" | "origin-head-branch" | "user-email" };

export interface PackageParameter {
  name: string;
  type: ParameterType;
  question: string;
  /** A string for text, path and select; a boolean for boolean; a safe integer for integer; for list its items joined by one space, "" for an empty list; null when there is none. */
  default: string | boolean | number | null;
  defaultFrom: DefaultFrom | null;
  /** path only. */
  exists: "directory" | "file" | null;
  /** path only, with `exists: directory`: names that must be inside it. */
  contains: string[];
  /** path only: make the directory when absent. */
  create: boolean;
  /** text and list only: the whole value must match; for a list, each whole item. */
  pattern: string | null;
  /** select only. */
  options: string[] | null;
  /** integer only: the smallest value allowed; null when there is no bound. */
  min: number | null;
  /** integer only: the largest value allowed; null when there is no bound. */
  max: number | null;
  /** list only: the system whose package names the items are (`system_packages:`); null for any other parameter. */
  systemPackages: PackageSystem | null;
  /**
   * integer only: the parameter takes the value `auto`, which is its value when nothing else
   * gives one, and is worked out from the host by this rule (auto.ts). Its `default` is then
   * the whole number `auto` gives where the host cannot be read. Null when it takes no `auto`.
   */
  auto: AutoRule | null;
}

/** A credential the package's files name as `{{ credential.<name> }}`; the install writes the variable that holds it, never its value. */
export interface PackageCredential {
  /** The logical name, `PARAMETER_NAME`; its own namespace, apart from the parameters. */
  name: string;
  /** The variable used when neither `--credential` nor an earlier install named one; matches `CREDENTIAL_VARIABLE`. */
  default: string;
  /** What the credential must be, for the `mur config set` line; may hold `{{ param.<name> }}`. */
  description: string | null;
  /**
   * The parameter values under which the package reads the credential, as `conditional_files[].when`
   * takes them; null when it is always read. Install and `preset needs` report only the selected
   * credentials; every credential still renders.
   */
  when: Readonly<Record<string, ParameterValue>> | null;
}

/**
 * One `conditional_files` entry: a file or folder of the package placed only when every
 * parameter `when` names resolves to the value given there.
 */
export interface ConditionalFiles {
  /** Inside the package, `/` separators, normalized; a trailing `/` as written is kept for display. */
  path: string;
  /** Parameter name → the value it must resolve to, in the order written; never empty, never a `path` or `list` parameter. */
  when: Record<string, ParameterValue>;
}

/** The lowest versions a package declares, as written (">=0.16.0"); null when it declares none. */
export interface PackageRequires {
  mur: string | null;
  nexus: string | null;
}

export interface PresetPackage {
  /** The package folder, absolute. */
  dir: string;
  name: string;
  /** Null for a folder without `package.yaml`. */
  version: string | null;
  description: string | null;
  /** The preset file, relative to `dir`, with `/` separators. */
  preset: string;
  /** The lowest mur and nexus the package installs with. */
  requires: PackageRequires;
  parameters: PackageParameter[];
  /** The credentials the package's files name, in declaration order; empty when it declares none. */
  credentials: PackageCredential[];
  /** Lines printed under "left to do"; may hold `{{ param.<name> }}`. */
  afterInstall: string[];
  /** The files placed only under some parameter values, in declaration order; empty when it declares none. */
  conditionalFiles: ConditionalFiles[];
  /** The capsule manifests the package's scripts run and no stage names, relative to `dir` with `/` separators, in declaration order; empty when it declares none. */
  scriptCapsules: string[];
  /** Whether the folder has a `package.yaml`. */
  hasManifest: boolean;
}

/** A package that cannot be installed as it stands: every problem, each with its file, field and line where known. */
export class PackageError extends Error {
  readonly problems: readonly string[];
  constructor(problems: readonly string[]) {
    super(problems.join("\n"));
    this.name = "PackageError";
    this.problems = problems;
  }
}

/** yaml's message without its " at line N, column M:" tail and source excerpt; the line is given separately. */
function yamlMessage(message: string): string {
  return message.split("\n")[0].replace(/ at line \d+, column \d+:?$/, "").replace(/:$/, "");
}

const TOP_KEYS = new Set(["format", "name", "version", "description", "preset", "requires", "parameters", "credentials", "after_install", "conditional_files", "script_capsules"]);
const REQUIRES_KEYS = ["mur", "nexus"] as const;
const CONDITIONAL_KEYS = new Set(["path", "when"]);
const CREDENTIAL_KEYS = new Set(["name", "default", "description", "when"]);
const PARAMETER_KEYS = new Set(["name", "type", "question", "default", "default_from", "exists", "contains", "create", "pattern", "options", "min", "max", "system_packages", "auto"]);
const GIT_SOURCES = new Set(["origin-github-repo", "origin-head-branch", "user-email"]);

type Path = (string | number)[];

function fieldName(p: Path): string {
  let out = "";
  for (const part of p) out += typeof part === "number" ? `[${part}]` : out === "" ? part : `.${part}`;
  return out;
}

/** The node at `p`, or of its key when `p` names a mapping key that holds nothing. */
function nodeAt(doc: Document, p: Path): Node | null {
  let node = doc.contents;
  let last: Node | null = node;
  for (const part of p) {
    if (isMap(node)) {
      const pair = node.items.find((i) => (i.key as { value?: unknown } | null)?.value === part);
      if (pair === undefined) return last;
      last = (pair.key as Node | null) ?? last;
      node = (pair.value as Node | null) ?? null;
      if (node !== null) last = node;
    } else if (isSeq(node) && typeof part === "number") {
      node = (node.items[part] as Node | null | undefined) ?? null;
      if (node === null) return last;
      last = node;
    } else {
      return last;
    }
  }
  return last;
}

/** A path inside the package folder: relative, no `..`, not empty; null when it is one, else why not. */
function insidePathProblem(value: string): string | null {
  if (value.trim() === "") return "is empty";
  if (path.isAbsolute(value) || value.startsWith("~")) return "must be a path inside the package folder, not an absolute one";
  const normal = path.posix.normalize(value.replaceAll("\\", "/"));
  if (normal === ".." || normal.startsWith("../")) return "must be a path inside the package folder";
  return null;
}

function compiles(pattern: string): string | null {
  try {
    new RegExp(pattern);
    return null;
  } catch (err) {
    return errorMessage(err);
  }
}

/**
 * The package in `dir` (absolute): its `package.yaml` checked whole, or a package with no
 * parameters named after the folder when there is none. Throws PackageError with every
 * problem found; checks no file the manifest names.
 */
export function readPackage(dir: string): PresetPackage {
  const file = path.join(dir, PACKAGE_FILE);
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return { dir, name: path.basename(dir), version: null, description: null, preset: DEFAULT_PRESET_FILE, requires: { mur: null, nexus: null }, parameters: [], credentials: [], afterInstall: [], conditionalFiles: [], scriptCapsules: [], hasManifest: false };
    }
    throw new PackageError([`${file}: cannot be read: ${errorMessage(err)}`]);
  }
  return parsePackageText(text, file, dir);
}

/** `package.yaml`'s text, checked; `file` names it in problems. Throws PackageError. */
export function parsePackageText(text: string, file: string, dir: string): PresetPackage {
  const lineCounter = new LineCounter();
  const doc = parseDocument(text, { lineCounter, uniqueKeys: true, prettyErrors: true });
  if (doc.errors.length > 0) {
    throw new PackageError(
      doc.errors.map((e) => {
        const at = e.linePos?.[0];
        return `${file}${at === undefined ? "" : ` line ${at.line}`}: does not parse as YAML: ${yamlMessage(e.message)}`;
      }),
    );
  }
  const problems: string[] = [];
  const problem = (p: Path, message: string) => {
    const node = nodeAt(doc, p);
    const line = node?.range == null ? undefined : lineCounter.linePos(node.range[0]).line;
    problems.push(`${file}${line === undefined ? "" : ` line ${line}`}: ${p.length === 0 ? "" : `${fieldName(p)}: `}${message}`);
  };
  /** The source text of the scalar at `p` as written (`4.0`, `400`), or undefined for anything else. */
  const scalarSource = (p: Path): string | undefined => {
    const node = nodeAt(doc, p);
    return isScalar(node) && typeof node.source === "string" ? node.source : undefined;
  };
  const root = doc.toJS({ maxAliasCount: 100 }) as unknown;
  if (root === null || typeof root !== "object" || Array.isArray(root)) {
    throw new PackageError([`${file}: must be a mapping (format, name, version, …)`]);
  }
  const top = root as Record<string, unknown>;
  for (const key of Object.keys(top)) {
    if (!TOP_KEYS.has(key)) problem([key], `unknown key; package.yaml takes ${[...TOP_KEYS].join(", ")}`);
  }

  if (top.format === undefined) problem([], "format is required: format: 1");
  else if (top.format !== PACKAGE_FORMAT) problem(["format"], `must be 1, got ${JSON.stringify(top.format)}`);

  let name = path.basename(dir);
  if (top.name === undefined) problem([], "name is required");
  else if (typeof top.name !== "string" || !PACKAGE_NAME.test(top.name)) {
    problem(["name"], `must be lower-case letters, digits and dashes, starting with a letter or digit, got ${JSON.stringify(top.name)}`);
  } else name = top.name;

  let version: string | null = null;
  if (top.version === undefined) problem([], 'version is required: a quoted MAJOR.MINOR.PATCH, such as version: "0.1.0"');
  else if (typeof top.version !== "string") problem(["version"], `must be a quoted MAJOR.MINOR.PATCH string, such as "0.1.0", got ${JSON.stringify(top.version)}`);
  else if (!PACKAGE_VERSION.test(top.version)) problem(["version"], `must be MAJOR.MINOR.PATCH with no leading zeros and no pre-release, got ${JSON.stringify(top.version)}`);
  else version = top.version;

  let description: string | null = null;
  if (top.description !== undefined) {
    if (typeof top.description !== "string") problem(["description"], "must be a string");
    else description = top.description;
  }

  let preset = DEFAULT_PRESET_FILE;
  if (top.preset !== undefined) {
    if (typeof top.preset !== "string") problem(["preset"], "must be a path inside the package folder");
    else {
      const why = insidePathProblem(top.preset);
      if (why !== null) problem(["preset"], why);
      else preset = path.posix.normalize(top.preset.replaceAll("\\", "/"));
    }
  }

  const requires = readRequires(top.requires, problem);

  const parameters: PackageParameter[] = [];
  if (top.parameters !== undefined && top.parameters !== null) {
    if (!Array.isArray(top.parameters)) problem(["parameters"], "must be a list");
    else {
      const seen = new Set<string>();
      const systems = new Map<PackageSystem, string>();
      top.parameters.forEach((raw, i) => {
        const p = readParameter(raw, ["parameters", i], problem, scalarSource);
        if (p === null) return;
        if (seen.has(p.name)) problem(["parameters", i, "name"], `${p.name} is declared twice`);
        seen.add(p.name);
        if (p.systemPackages !== null) {
          const first = systems.get(p.systemPackages);
          if (first !== undefined) problem(["parameters", i, "system_packages"], `${p.systemPackages} is already given to ${first}; a package has one parameter per system`);
          else systems.set(p.systemPackages, p.name);
        }
        parameters.push(p);
      });
    }
  }

  const conditionalFiles: ConditionalFiles[] = [];
  if (top.conditional_files !== undefined && top.conditional_files !== null) {
    if (!Array.isArray(top.conditional_files)) problem(["conditional_files"], "must be a list of entries (path, when)");
    else
      top.conditional_files.forEach((raw, i) => {
        const c = readConditional(raw, ["conditional_files", i], parameters, problem, scalarSource);
        if (c !== null) conditionalFiles.push(c);
      });
  }

  const credentials: PackageCredential[] = [];
  if (top.credentials !== undefined && top.credentials !== null) {
    if (!Array.isArray(top.credentials)) problem(["credentials"], "must be a list");
    else {
      const seen = new Set<string>();
      top.credentials.forEach((raw, i) => {
        const c = readCredential(raw, ["credentials", i], parameters, problem, scalarSource);
        if (c === null) return;
        if (seen.has(c.name)) problem(["credentials", i, "name"], `${c.name} is declared twice`);
        seen.add(c.name);
        credentials.push(c);
      });
    }
  }

  const afterInstall: string[] = [];
  if (top.after_install !== undefined && top.after_install !== null) {
    if (!Array.isArray(top.after_install)) problem(["after_install"], "must be a list of lines");
    else
      top.after_install.forEach((line, i) => {
        if (typeof line !== "string") problem(["after_install", i], "must be a string");
        else afterInstall.push(line);
      });
  }

  const scriptCapsules: string[] = [];
  if (top.script_capsules !== undefined && top.script_capsules !== null) {
    if (!Array.isArray(top.script_capsules)) problem(["script_capsules"], "must be a list of paths to capsule manifests");
    else
      top.script_capsules.forEach((raw, i) => {
        if (typeof raw !== "string") {
          problem(["script_capsules", i], "must be a path inside the package folder");
          return;
        }
        const why = insidePathProblem(raw);
        if (why !== null) {
          problem(["script_capsules", i], why);
          return;
        }
        const rel = path.posix.normalize(raw.replaceAll("\\", "/"));
        if (scriptCapsules.includes(rel)) problem(["script_capsules", i], `${rel} is listed twice`);
        else scriptCapsules.push(rel);
      });
  }

  if (problems.length > 0) throw new PackageError(problems);
  return { dir, name, version, description, preset, requires, parameters, credentials, afterInstall, conditionalFiles, scriptCapsules, hasManifest: true };
}

function readRequires(raw: unknown, problem: (p: Path, message: string) => void): PackageRequires {
  const requires: PackageRequires = { mur: null, nexus: null };
  if (raw === undefined) return requires;
  const keys = REQUIRES_KEYS.join(", ");
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    problem(["requires"], `must be a mapping (${keys}), such as requires: { mur: ">=1.2.0" }`);
    return requires;
  }
  for (const [key, value] of Object.entries(raw)) {
    const known = REQUIRES_KEYS.find((k) => k === key);
    if (known === undefined) problem(["requires", key], `unknown key; requires takes ${keys}`);
    else if (typeof value !== "string" || !REQUIRED_VERSION.test(value)) {
      problem(["requires", key], `must be ">=" followed by MAJOR.MINOR.PATCH, quoted, such as ">=1.2.0", got ${JSON.stringify(value)}`);
    } else requires[known] = value;
  }
  return requires;
}

function readConditional(
  raw: unknown,
  at: Path,
  parameters: readonly PackageParameter[],
  problem: (p: Path, message: string) => void,
  scalarSource: (p: Path) => string | undefined,
): ConditionalFiles | null {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    problem(at, "must be a mapping (path, when)");
    return null;
  }
  const r = raw as Record<string, unknown>;
  let failed = false;
  const fail = (p: Path, message: string) => {
    failed = true;
    problem(p, message);
  };
  for (const key of Object.keys(r)) {
    if (!CONDITIONAL_KEYS.has(key)) fail([...at, key], `unknown key; a conditional_files entry takes ${[...CONDITIONAL_KEYS].join(", ")}`);
  }
  let filePath = "";
  if (r.path === undefined || r.path === null) fail(at, "path is required: a file or folder inside the package");
  else if (typeof r.path !== "string") fail([...at, "path"], "must be a path inside the package folder");
  else {
    const why = insidePathProblem(r.path);
    if (why !== null) fail([...at, "path"], why);
    else filePath = path.posix.normalize(r.path.replaceAll("\\", "/"));
  }
  let when: Record<string, ParameterValue> = {};
  if (r.when === undefined || r.when === null) fail(at, "when is required: the parameter values under which the files are placed, such as when: { proving: true }");
  else when = readWhen(r.when, [...at, "when"], parameters, fail, scalarSource);
  if (failed) return null;
  return { path: filePath, when };
}

/** A `when:` mapping of parameter name to value, each checked against its parameter; every problem goes to `fail`. */
function readWhen(
  raw: unknown,
  at: Path,
  parameters: readonly PackageParameter[],
  fail: (p: Path, message: string) => void,
  scalarSource: (p: Path) => string | undefined,
): Record<string, ParameterValue> {
  const when: Record<string, ParameterValue> = {};
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    fail(at, "must be a mapping of parameter name to value, such as { proving: true }");
    return when;
  }
  if (Object.keys(raw).length === 0) {
    fail(at, "must name at least one parameter");
    return when;
  }
  for (const [name, value] of Object.entries(raw as Record<string, unknown>)) {
    const p = [...at, name];
    const param = parameters.find((q) => q.name === name);
    if (param === undefined) {
      fail(p, `names no parameter the package declares${parameters.length === 0 ? "" : `; it declares ${parameters.map((q) => q.name).join(", ")}`}`);
      continue;
    }
    const why = whenValueProblem(param, value, scalarSource(p));
    if (why !== null) fail(p, why);
    else when[name] = value as ParameterValue;
  }
  return when;
}

/** Null when `value` suits `param` as a `when` value, else why not. */
function whenValueProblem(param: PackageParameter, value: unknown, source: string | undefined): string | null {
  switch (param.type) {
    case "path":
      return `${param.name} is a path parameter, whose value differs from machine to machine; a condition may not name one`;
    case "list":
      return `${param.name} is a list parameter; a condition may not name one`;
    case "boolean":
      return typeof value === "boolean" ? null : `${param.name} is a boolean parameter: must be true or false, got ${JSON.stringify(value)}`;
    case "integer": {
      const why = wholeNumberProblem(value, source, `${param.name} is an integer parameter: must be a whole number (unquoted)`);
      if (why !== null) return why;
      const n = value as number;
      if (param.min !== null && n < param.min) return `${n} is below ${param.name}'s min ${param.min}`;
      if (param.max !== null && n > param.max) return `${n} is above ${param.name}'s max ${param.max}`;
      return null;
    }
    case "select":
      return typeof value === "string" && param.options!.includes(value)
        ? null
        : `${param.name} is a select parameter: must be one of the options ${param.options!.join(", ")}, got ${JSON.stringify(value)}`;
    case "text":
      if (typeof value !== "string" || value === "") return `${param.name} is a text parameter: must be a non-empty string, got ${JSON.stringify(value)}`;
      if (param.pattern !== null && !new RegExp(`^(?:${param.pattern})$`).test(value)) return `${JSON.stringify(value)} does not match ${param.name}'s pattern ${param.pattern}`;
      return null;
  }
}

function readCredential(
  raw: unknown,
  at: Path,
  parameters: readonly PackageParameter[],
  problem: (p: Path, message: string) => void,
  scalarSource: (p: Path) => string | undefined,
): PackageCredential | null {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    problem(at, "must be a mapping (name, default, description)");
    return null;
  }
  const r = raw as Record<string, unknown>;
  let failed = false;
  const fail = (p: Path, message: string) => {
    failed = true;
    problem(p, message);
  };
  for (const key of Object.keys(r)) {
    if (!CREDENTIAL_KEYS.has(key)) fail([...at, key], `unknown key; a credential takes ${[...CREDENTIAL_KEYS].join(", ")}`);
  }
  if (r.name === undefined) fail(at, "name is required");
  else if (typeof r.name !== "string" || !PARAMETER_NAME.test(r.name)) {
    fail([...at, "name"], `must be lower-case letters, digits and underscores, starting with a letter, got ${JSON.stringify(r.name)}`);
  }
  if (r.default === undefined || r.default === null) fail(at, "default is required: the variable that holds it unless an install names another, such as GITHUB_TOKEN");
  else if (typeof r.default !== "string" || !CREDENTIAL_VARIABLE.test(r.default)) {
    fail([...at, "default"], `must be a variable name mur reads: upper-case letters, digits and underscores, not starting with a digit, got ${JSON.stringify(r.default)}`);
  }
  let description: string | null = null;
  if (r.description !== undefined) {
    if (typeof r.description !== "string" || r.description.trim() === "") fail([...at, "description"], "must be a non-empty string");
    else description = r.description;
  }
  let when: Record<string, ParameterValue> | null = null;
  if (r.when !== undefined && r.when !== null) when = readWhen(r.when, [...at, "when"], parameters, fail, scalarSource);
  if (failed) return null;
  return { name: r.name as string, default: r.default as string, description, when };
}

function readParameter(
  raw: unknown,
  at: Path,
  problem: (p: Path, message: string) => void,
  scalarSource: (p: Path) => string | undefined = () => undefined,
): PackageParameter | null {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    problem(at, "must be a mapping (name, type, question, …)");
    return null;
  }
  const r = raw as Record<string, unknown>;
  const before = { count: 0 };
  const fail = (p: Path, message: string) => {
    before.count++;
    problem(p, message);
  };
  for (const key of Object.keys(r)) {
    if (!PARAMETER_KEYS.has(key)) fail([...at, key], `unknown key; a parameter takes ${[...PARAMETER_KEYS].join(", ")}`);
  }
  const name = typeof r.name === "string" ? r.name : "";
  if (r.name === undefined) fail(at, "name is required");
  else if (typeof r.name !== "string" || !PARAMETER_NAME.test(r.name)) {
    fail([...at, "name"], `must be lower-case letters, digits and underscores, starting with a letter, got ${JSON.stringify(r.name)}`);
  }
  let type: ParameterType = "text";
  if (r.type === undefined) fail(at, `type is required: ${PARAMETER_TYPES.join(", ")}`);
  else if (typeof r.type !== "string" || !(PARAMETER_TYPES as readonly string[]).includes(r.type)) {
    fail([...at, "type"], `must be one of ${PARAMETER_TYPES.join(", ")}, got ${JSON.stringify(r.type)}`);
  } else type = r.type as ParameterType;
  const typeKnown = typeof r.type === "string" && (PARAMETER_TYPES as readonly string[]).includes(r.type);

  let question = "";
  if (r.question === undefined) fail(at, "question is required: what the install asks");
  else if (typeof r.question !== "string" || r.question.trim() === "") fail([...at, "question"], "must be a non-empty string");
  else question = r.question;

  const only = (key: string, types: ParameterType[]) => {
    if (r[key] !== undefined && typeKnown && !types.includes(type)) fail([...at, key], `is only for ${article(types[0])} ${types.join(" or ")} parameter, and this one is ${type}`);
  };
  only("exists", ["path"]);
  only("contains", ["path"]);
  only("create", ["path"]);
  only("pattern", ["text", "list"]);
  only("options", ["select"]);
  only("min", ["integer"]);
  only("max", ["integer"]);
  only("system_packages", ["list"]);
  only("auto", ["integer"]);

  let systemPackages: PackageSystem | null = null;
  if (r.system_packages !== undefined && type === "list") {
    if (typeof r.system_packages !== "string" || !(PACKAGE_SYSTEMS as readonly string[]).includes(r.system_packages)) {
      fail([...at, "system_packages"], `must be one of ${PACKAGE_SYSTEMS.join(", ")}, got ${JSON.stringify(r.system_packages)}`);
    } else systemPackages = r.system_packages as PackageSystem;
  }

  let options: string[] | null = null;
  if (type === "select") {
    if (r.options === undefined) fail(at, "options is required for a select parameter");
    else if (!Array.isArray(r.options) || r.options.length === 0 || !r.options.every((o) => typeof o === "string" && o !== "")) {
      fail([...at, "options"], "must be a non-empty list of non-empty strings");
    } else if (new Set(r.options).size !== r.options.length) fail([...at, "options"], "must not repeat an option");
    else options = [...(r.options as string[])];
  }

  let exists: "directory" | "file" | null = null;
  if (r.exists !== undefined && type === "path") {
    if (r.exists !== "directory" && r.exists !== "file") fail([...at, "exists"], `must be directory or file, got ${JSON.stringify(r.exists)}`);
    else exists = r.exists;
  }
  const contains: string[] = [];
  if (r.contains !== undefined && type === "path") {
    if (!Array.isArray(r.contains) || !r.contains.every((c) => typeof c === "string" && insidePathProblem(c) === null)) {
      fail([...at, "contains"], "must be a list of names inside the folder");
    } else contains.push(...(r.contains as string[]));
    if (r.exists !== "directory") fail([...at, "contains"], "needs exists: directory");
  }
  let create = false;
  if (r.create !== undefined && type === "path") {
    if (typeof r.create !== "boolean") fail([...at, "create"], "must be true or false");
    else create = r.create;
    if (r.create === true && r.exists === "file") fail([...at, "create"], "cannot be true with exists: file: create makes a directory");
  }
  let pattern: string | null = null;
  if (r.pattern !== undefined && (type === "text" || type === "list")) {
    if (typeof r.pattern !== "string" || r.pattern === "") fail([...at, "pattern"], "must be a regular expression");
    else {
      const bad = compiles(r.pattern);
      if (bad !== null) fail([...at, "pattern"], `is not a regular expression: ${bad}`);
      else pattern = r.pattern;
    }
  }

  let min: number | null = null;
  let max: number | null = null;
  if (type === "integer") {
    for (const key of ["min", "max"] as const) {
      const v = r[key];
      if (v === undefined || v === null) continue;
      const why = wholeNumberProblem(v, scalarSource([...at, key]), "must be a whole number");
      if (why !== null) fail([...at, key], why);
      else if (key === "min") min = v as number;
      else max = v as number;
    }
    if (min !== null && max !== null && min > max) fail([...at, "min"], `min ${min} is above max ${max}`);
  }

  let auto: AutoRule | null = null;
  if (r.auto !== undefined && type === "integer" && typeKnown) {
    if (typeof r.auto !== "string" || !(AUTO_RULES as readonly string[]).includes(r.auto)) fail([...at, "auto"], `must be cpu or memory, got ${JSON.stringify(r.auto)}`);
    else auto = r.auto as AutoRule;
    if (r.default === undefined || r.default === null) {
      fail([...at, "auto"], `${name === "" ? "the parameter" : name} takes auto, so it needs a default: the whole number auto gives where the host cannot be read`);
    }
    if (r.default_from !== undefined && r.default_from !== null) {
      fail([...at, "default_from"], `cannot go with auto: when nothing gives ${name === "" ? "the parameter" : name} a value, it is auto`);
    }
  }

  let def: string | boolean | number | null = null;
  if (r.default !== undefined && r.default !== null && typeKnown) {
    if (type === "integer") {
      const why = wholeNumberProblem(r.default, scalarSource([...at, "default"]), "must be a whole number (unquoted)");
      if (why !== null) fail([...at, "default"], r.default === "auto" ? `${why}; to make auto the default, write auto: cpu or auto: memory` : why);
      else {
        const d = r.default as number;
        const label = name === "" ? "the" : `${name}'s`;
        if (min !== null && d < min) fail([...at, "default"], `${label} default ${d} is below min ${min}`);
        else if (max !== null && d > max) fail([...at, "default"], `${label} default ${d} is above max ${max}`);
        else def = d;
      }
    } else if (type === "boolean") {
      if (typeof r.default !== "boolean") fail([...at, "default"], `must be true or false, got ${JSON.stringify(r.default)}`);
      else def = r.default;
    } else if (type === "list") {
      const items: unknown = r.default;
      if (!Array.isArray(items) || !items.every((i) => typeof i === "string" && /^[^\s,]+$/.test(i))) {
        fail([...at, "default"], `must be a list of text items without spaces or commas, such as [], got ${JSON.stringify(items)}`);
      } else {
        const wrong = systemPackages === null ? undefined : (items as string[]).map((i) => systemPackageProblem(systemPackages!, i)).find((why) => why !== null);
        if (wrong !== undefined && wrong !== null) fail([...at, "default"], wrong);
        else def = items.join(" ");
      }
    } else if (typeof r.default !== "string") {
      fail([...at, "default"], `must be a string (quote it), got ${JSON.stringify(r.default)}`);
    } else if (type === "select" && options !== null && !options.includes(r.default)) {
      fail([...at, "default"], `must be one of the options ${options.join(", ")}, got ${JSON.stringify(r.default)}`);
    } else def = r.default;
  }

  let defaultFrom: DefaultFrom | null = null;
  if (r.default_from !== undefined && r.default_from !== null) {
    const v = r.default_from;
    const env = typeof v === "string" ? /^env:([A-Za-z_][A-Za-z0-9_]*)$/.exec(v) : null;
    const git = typeof v === "string" ? /^git:(.+)$/.exec(v) : null;
    if (env !== null) defaultFrom = { kind: "env", name: env[1] };
    else if (git !== null && GIT_SOURCES.has(git[1])) defaultFrom = { kind: "git", what: git[1] as "origin-github-repo" };
    else fail([...at, "default_from"], `must be env:<NAME>, git:origin-github-repo, git:origin-head-branch or git:user-email, got ${JSON.stringify(v)}`);
  }

  if (systemPackages !== null) {
    // The system's name rule is the pattern, and the packages belong to the project, not to one machine.
    if (r.pattern !== undefined) fail([...at, "pattern"], `a system_packages parameter takes no pattern: each item must be ${article(systemPackages)} ${systemPackages} package name`);
    if (r.default_from !== undefined && r.default_from !== null) fail([...at, "default_from"], "a system_packages parameter takes no default_from: the packages belong to the project");
    if (r.default === undefined || r.default === null) fail(at, "default is required for a system_packages parameter; [] is none");
  }

  if (before.count > 0) return null;
  return { name, type, question, default: def, defaultFrom, exists, contains, create, pattern, options, min, max, systemPackages, auto };
}

/** "an" before a word starting with a vowel, else "a". */
function article(word: string): string {
  return /^[aeiou]/i.test(word) ? "an" : "a";
}

/** A YAML 1.2 core-schema integer as written: decimal, `0o` octal or `0x` hex. A float such as `4.0` or `1e3` is not one. */
const YAML_INTEGER = /^[-+]?(?:[0-9]+|0o[0-7]+|0x[0-9a-fA-F]+)$/;

/**
 * Null when `v` is a YAML integer JavaScript holds exactly (a safe integer), else why not:
 * `<notWhole>, got <json>` for anything that is not a whole number (a quoted "400", 4.5,
 * 4.0, true), or the range for a whole number too large to hold exactly. `source` is the
 * scalar as written, when known; a float that happens to be whole is refused by it.
 */
function wholeNumberProblem(v: unknown, source: string | undefined, notWhole: string): string | null {
  const float = source !== undefined && !YAML_INTEGER.test(source);
  if (typeof v !== "number" || !Number.isInteger(v) || float) return `${notWhole}, got ${source !== undefined && typeof v === "number" ? source : JSON.stringify(v)}`;
  if (!Number.isSafeInteger(v)) return `must be a whole number from ${Number.MIN_SAFE_INTEGER} to ${Number.MAX_SAFE_INTEGER}, got ${JSON.stringify(v)}`;
  return null;
}

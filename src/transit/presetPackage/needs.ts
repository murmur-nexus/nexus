// What a preset package needs before an install of it can run: the capsules its preset and
// scripts run, the hosts and programs each may reach, the credentials those read, the harness
// logins their drivers use, the system packages the project names and the mur and nexus versions
// it asks for. Worked out in memory from the package's own files (for a packed preset the
// permissions are the ones in the summary made again from its files), the
// `--set` values, the values and credential variables a project recorded (projectRecord.ts
// reads them) and the package's defaults: nothing is written, started or asked, no machine's
// values, folders or environment are read, and a parameter with no value that decides part
// of the answer is named in `unresolved`, never guessed. `firstInstall` names the parameters with
// no value that works on every machine and project, and why. Anything wrong with the package
// or a value is refused in the words `preset install` uses.

import path from "node:path";

import { parse, stringify } from "yaml";

import { declaredDriver, manifestLogin } from "../../harnessLogins.js";
import { rosterTextMembers } from "../host/install.js";
import { rosterWrittenMembers } from "../preset/rosterMembers.js";
import { formatIssue, manifestArtifactPins, presetFileReferences, presetRosterUses, type PresetIssue } from "../preset/index.js";
import { covers, entryState, leftOutReferenceProblems, withRosterMembers, type NotPlaced } from "./conditional.js";
import { resolveCredentials } from "./credentials.js";
import type { InstallRecord, PackageFile } from "./files.js";
import { CREDENTIAL_VARIABLE, type PackageParameter, type PackageRequires, type PresetPackage } from "./manifest.js";
import { isInside, machineParameters, outsideProblem, packageFileProblems, referenceWhere, renderPackageFiles, sourceOutsideProblem, typedValues } from "./render.js";
import { parameterPlaceholders, textOf, type SubstitutionValue } from "./substitute.js";
import { neededSystemPackages, type NeededSystemPackages } from "./systemPackages.js";
import { packageValues, valueText, type ResolvedValue } from "./values.js";
import { boardShareOf, workOutAutoValues } from "./auto.js";
import { allowedItems, type CapsuleReach, type MemberReach, type PresetReach, type RosterReach, type TemplatedPermission } from "./reach.js";
import { capsulePermissions, type Json } from "./summary.js";
import { errorMessage } from "../../util.js";

/** The `schema` of `PresetNeedsDocument`. A change of the document's shape is a new number. */
export const NEEDS_SCHEMA = 4;

/** The one document `nexus transit preset needs --json` prints. */
export interface PresetNeedsDocument {
  schema: typeof NEEDS_SCHEMA;
  package: { name: string; version: string | null };
  /** In preset order, then `script_capsules`. Each once. */
  capsules: NeededCapsule[];
  /** What the capsules may reach: every member of every roster the preset binds, and the script capsules. */
  reach: PresetReach;
  /** By name. */
  credentials: NeededCredential[];
  /** One per process driver, in capsule order. */
  harnessLogins: NeededLogin[];
  /**
   * The system packages the project names: one entry per `system_packages` parameter whose
   * value holds a package, in `package.yaml` order; empty when none does. nexus installs none
   * of them: whatever prepares the machine does.
   */
  systemPackages: NeededSystemPackages[];
  /** The lowest versions the package declares, as written (">=1.2.0"); null when it names none. */
  requires: PackageRequires;
  /** The parameters with no value that decide something above, or stand in a permission or a `reads_lead`, in `package.yaml` order. */
  unresolved: string[];
  /**
   * The parameters with no value that works everywhere, in `package.yaml` order: a `path` that
   * must exist already, until `--set` gives it, and any other with no `--set`, recorded or
   * default value.
   */
  firstInstall: FirstInstallValue[];
}

export interface FirstInstallValue {
  parameter: string;
  /** One sentence: what the value must be, where an install takes it from and when that fails, and its `--set`. */
  reason: string;
}

/** Exactly one of `manifest` and `installed` is set. */
export interface NeededCapsule {
  /** Relative to the package, with `/` separators. */
  manifest: string | null;
  /** `<scope>/<name>@<version>`. Its manifest is inside the artifact, and is not read. */
  installed: string | null;
  /** Null when the manifest names no driver, names it through a parameter with no value, or is not read. */
  driver: { artifact: string; version: string | null } | null;
}

export interface NeededCredential {
  /** The variable. */
  name: string;
  /** The names under `package.yaml` `credentials:` read from it: the project's recorded variable, else the default. */
  declaredAs: string[];
  /** The listed manifests that read it, in capsule order. */
  manifests: string[];
}

export interface NeededLogin {
  /** The process driver, unversioned; null when the manifest names none, or only through a parameter with no value. */
  driver: string | null;
  /** mur's name for the harness; null for a driver nexus knows no login of. */
  harness: string | null;
  /** The variable a token may stand in for the login; null when the harness takes none. */
  tokenVariable: string | null;
  /** The driver's manifests whose `capabilities.env.allow` does not hold `tokenVariable`; empty when that is null. */
  tokenNotAllowedIn: string[];
}

export type PresetNeeds = { ok: true; document: PresetNeedsDocument } | { ok: false; problems: string[] };

function isMapping(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Every string value in `value`, at any depth, in order; mapping keys are left out. */
function strings(value: unknown, seen: Set<object> = new Set()): string[] {
  if (typeof value === "string") return [value];
  if (typeof value !== "object" || value === null || seen.has(value)) return [];
  seen.add(value);
  return Object.values(value).flatMap((v) => strings(v, seen));
}


/** The names of the parameter placeholders in the string values of `values`. */
function placeholdersIn(...values: unknown[]): string[] {
  return values.flatMap((v) => strings(v)).flatMap((s) => parameterPlaceholders(Buffer.from(s, "utf8")));
}

/** A value of the right type for `p`: it stands in where only a placeholder's place in its file is judged. */
function standIn(p: PackageParameter): SubstitutionValue {
  const value = p.type === "boolean" ? true : p.type === "integer" ? 0 : p.type === "select" ? p.options![0] : p.type === "path" ? "/x" : "x";
  return { value, type: p.type };
}

/** The version of an artifact name written `<name>@<version>`, else null. */
function versionSuffix(name: string): string | null {
  const at = name.indexOf("@");
  return at === -1 || at === name.length - 1 ? null : name.slice(at + 1);
}

/**
 * The variable a `gateway.api_key` is read from, else null: mur resolves `${NAME}` only when
 * it is the whole trimmed value, and in no other field of a manifest.
 */
function keyVariable(apiKey: unknown): string | null {
  const name = typeof apiKey === "string" ? /^\$\{(.*)\}$/.exec(apiKey.trim())?.[1] : undefined;
  return name !== undefined && CREDENTIAL_VARIABLE.test(name) ? name : null;
}

/** What one manifest, rendered and parsed, says about the capsule's driver, login and credentials. */
interface ManifestFacts {
  driver: NeededCapsule["driver"];
  login: { driver: string | null; harness: string | null; tokenVariable: string | null; tokenAllowed: boolean } | null;
  variables: string[];
  /** The placeholders standing in the driver's name or version. */
  driverPlaceholders: string[];
  /** The placeholders standing where any of the above is read, `driverPlaceholders` included. */
  placeholders: string[];
}

function manifestFacts(manifest: Record<string, unknown>): ManifestFacts {
  const placeholders: string[] = [];
  const driverPlaceholders: string[] = [];
  /** `text`, or null when a placeholder stands in it; the placeholder is noted either way. */
  const known = (text: string | null): string | null => {
    const left = placeholdersIn(text);
    driverPlaceholders.push(...left);
    return left.length > 0 ? null : text;
  };

  const inference = isMapping(manifest.inference) ? manifest.inference : {};
  // The readers below scan text line by line, so each is given the parts it reads as plain
  // block YAML: a comment or a flow mapping in the file changes nothing.
  const text = stringify({ inference: { transport: inference.transport, driver: inference.driver }, artifacts: manifest.artifacts }, { lineWidth: 0 });

  const named = declaredDriver(text);
  const artifact = known(named);
  let version: string | null = null;
  if (artifact !== null) {
    const bare = (name: string): string => name.trim().split("@")[0];
    const pin = manifestArtifactPins(text).find((p) => bare(p.name) === artifact);
    const written = isMapping(inference.driver) && typeof inference.driver.artifact === "string" ? inference.driver.artifact.trim() : "";
    version = known(pin?.version ?? versionSuffix(pin?.name.trim() ?? "") ?? versionSuffix(written));
    if (pin === undefined && Array.isArray(manifest.artifacts)) {
      // An entry named by a parameter may be the driver's, and then pins its version.
      for (const a of manifest.artifacts) if (isMapping(a) && a.runtime === "driver") placeholders.push(...placeholdersIn(a.name));
    }
  }

  const env = isMapping(manifest.capabilities) && isMapping(manifest.capabilities.env) ? manifest.capabilities.env : {};
  placeholders.push(...placeholdersIn(inference.transport, env.allow));
  const login = manifestLogin(text);
  const variable = login.kind === "harness" ? (login.login.setupToken?.variable ?? null) : null;

  const variables: string[] = [];
  for (const a of Array.isArray(manifest.artifacts) ? manifest.artifacts : []) {
    if (!isMapping(a) || !isMapping(a.gateway)) continue;
    const variable = keyVariable(a.gateway.api_key);
    if (variable !== null) variables.push(variable);
    else placeholders.push(...placeholdersIn(a.gateway.api_key));
  }
  return {
    driver: artifact === null ? null : { artifact, version },
    login:
      login.kind === "none"
        ? null
        : {
            driver: artifact,
            harness: login.kind === "harness" ? login.login.harnessName : null,
            tokenVariable: variable,
            tokenAllowed: variable !== null && Array.isArray(env.allow) && env.allow.includes(variable),
          },
    variables,
    driverPlaceholders,
    placeholders: [...driverPlaceholders, ...placeholders],
  };
}

/** Where an install takes a value from (`default_from`), and when that gives none. */
function installTakes(p: PackageParameter): { from: string; fails: string } | null {
  const from = p.defaultFrom;
  if (from === null) return null;
  if (from.kind === "env") return { from: `$${from.name}`, fails: "where that is not set" };
  if (from.what === "origin-github-repo") return { from: "the project's github.com origin", fails: "outside a clone" };
  if (from.what === "origin-head-branch") return { from: "the branch the project's origin/HEAD names", fails: "in a project without one" };
  return { from: "git's user.email", fails: "where git has none" };
}

/** Why `p` has no value that works everywhere (`firstInstall`), or null when it has one. `value` is its resolved value, undefined when it has none. */
function firstInstallReason(p: PackageParameter, value: ResolvedValue | undefined): string | null {
  const needsPath = p.type === "path" && p.exists !== null && !p.create;
  if (value !== undefined && (value.source.kind === "set" || !needsPath)) return null;
  const clauses: string[] = [];
  if (needsPath) {
    const holds = p.contains.length === 0 ? "" : ` and holds ${p.contains.map((c) => `${c.replace(/\/+$/, "")}/`).join(", ")}`;
    clauses.push(`it must be a ${p.exists === "directory" ? "folder" : "file"} that exists${holds}`);
  }
  const takes = installTakes(p);
  const set = `--set ${p.name}=<${p.type === "path" ? "path" : "value"}>`;
  if (value !== undefined) {
    const fallback = valueText(p.default!);
    clauses.push(`the default is ${takes === null ? fallback : `${takes.from}, else ${fallback}`}`, `give another with ${set}`);
  } else {
    clauses.push(takes === null ? "it has no default, and an install takes it from nowhere else" : `it has no default: an install takes it from ${takes.from}, so it fails ${takes.fails}`, `give it with ${set}`);
  }
  return clauses.join("; ");
}

/** A member as its roster names it, before its permissions are read. */
type ReachedMember = Omit<MemberReach, keyof CapsuleReach> & {
  /** `reads_lead` as the package's `roster.yaml` writes it. */
  readsLeadWritten: unknown;
};

function byName(a: { name: string }, b: { name: string }): number {
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
}

/**
 * What `pkg` needs with the `--set` values `sets`, else the values `record` holds, else each
 * parameter's `default`, and each credential's recorded variable, else its default.
 * `permissions` is what each capsule of a packed preset may do, by manifest path
 * (`PackageSource`); null reads it from the manifests of a folder. Reads
 * the package's files and nothing else. Refused, with every problem of the first step that
 * finds one, when the package, a value or the preset is wrong as `preset install` judges
 * it, or a capsule manifest the preset or `script_capsules` names cannot be read.
 */
export function presetNeeds(
  pkg: PresetPackage,
  sets: ReadonlyMap<string, string>,
  record: Pick<InstallRecord, "values" | "credentials"> | null = null,
  permissions: ReadonlyMap<string, Json> | null = null,
): PresetNeeds {
  const refused = (problems: readonly string[]): PresetNeeds => ({ ok: false, problems: [...problems] });

  // 1. The files, the values and the credentials' variables.
  const listed = packageFileProblems(pkg);
  if (listed.problems.length > 0) return refused(listed.problems);
  const { values, unset, problems: valueProblems } = packageValues(pkg.parameters, sets, record?.values);
  if (valueProblems.length > 0) return refused(valueProblems);
  const declared = resolveCredentials(pkg.credentials, { flags: new Map(), recorded: record?.credentials ?? {} });
  if (declared.problems.length > 0) return refused(declared.problems);
  const byParameter = new Map(values.map((v) => [v.name, v.value]));

  // 2. Every file rendered, the placeholders of parameters with no value left as written.
  // Where those stand is judged first, in a render that fills them with a stand-in.
  // An `auto` value is worked out for no host: each takes its parameter's `default`, and no host fact is read.
  const typed = typedValues(pkg, values, workOutAutoValues(pkg, values, boardShareOf(""), null));
  const credentials = new Map(declared.credentials.map((c) => [c.name, c.variable]));
  const filled = new Map(typed);
  for (const p of pkg.parameters) if (unset.has(p.name)) filled.set(p.name, standIn(p));
  const judged = renderPackageFiles(listed.files, filled, credentials);
  if (judged.problems.length > 0) return refused(judged.problems);
  const judgedFiles = new Map(judged.files.map((f) => [f.rel, f.bytes.toString("utf8")]));
  const rendered = renderPackageFiles(listed.files, typed, credentials, { leave: unset });
  if (rendered.problems.length > 0) return refused(rendered.problems);
  const files = new Map<string, PackageFile>(rendered.files.map((f) => [f.rel, f]));

  const unresolved = new Set<string>();
  /** Notes the parameters with no value among `names`; true when there is one. */
  const undecided = (names: readonly string[]): boolean => {
    const left = names.filter((n) => unset.has(n));
    for (const n of left) unresolved.add(n);
    return left.length > 0;
  };
  // A path parameter's value belongs to one machine, so one that stands in a name the
  // document prints is refused. `pathsOpen` holds the files with those parameters left as
  // written too: where a value came from is read there, never guessed from its text.
  const paths = new Set(machineParameters(pkg));
  const pathsOpen = new Map(renderPackageFiles(listed.files, typed, credentials, { leave: new Set([...unset, ...paths]) }).files.map((f) => [f.rel, f.bytes.toString("utf8")]));
  const pathProblem = (rel: string, placeholders: readonly string[]): string[] => {
    const held = placeholders.find((n) => paths.has(n));
    return held === undefined ? [] : [`${rel}: parameter ${held} is a path, which belongs to one machine, and may not name a capsule or its driver`];
  };

  // 3. The preset file, and every file it names that has no placeholder left in its path.
  const presetText = files.get(pkg.preset)!.bytes.toString("utf8");
  const presetFile = path.join(pkg.dir, ...pkg.preset.split("/"));
  const where = { file: presetFile, baseDir: path.dirname(presetFile) };
  const broken = (issues: readonly PresetIssue[]): PresetNeeds => refused([...issues.map(formatIssue), `the preset ${pkg.preset} does not load once its parameters are filled in`]);
  const { uses, issues, read } = presetRosterUses(presetText, where);
  if (!read) return broken(issues);
  const relOf = (abs: string): string => path.relative(pkg.dir, abs).split(path.sep).join("/");
  const references = presetFileReferences(presetText, where).filter((r) => placeholdersIn(r.abs).length === 0);
  const outside = references.filter((r) => !isInside(pkg.dir, r.abs));
  if (outside.length > 0) return refused(outside.map((r) => outsideProblem(referenceWhere(r.stage, r.track), r.field, r.abs, pkg.dir, pkg.dir)));
  const leftOut: NotPlaced[] = [];
  for (const entry of pkg.conditionalFiles) {
    const state = entryState(entry, byParameter, unset);
    if (state === "undecided") undecided(Object.keys(entry.when));
    if (state !== "leftOut") continue;
    leftOut.push({ path: entry.path, when: { ...entry.when }, files: listed.files.filter((f) => covers(entry.path, f.rel)).length });
  }
  const named = references.map((r) => ({ stage: r.stage, track: r.track, field: r.field, rel: relOf(r.abs) }));
  const leftOutProblems = leftOutReferenceProblems(withRosterMembers(named, (rel) => files.get(rel)?.bytes.toString("utf8") ?? null), leftOut);
  if (leftOutProblems.length > 0) return refused(leftOutProblems);
  // With a placeholder left in the file, an issue may come from it and go once it has a value.
  if (issues.length > 0 && parameterPlaceholders(files.get(pkg.preset)!.bytes).length === 0) return broken(issues);

  // 4. The executors whose kind or roster a parameter with no value chooses: they give no capsule.
  const preset = parse(presetText, { logLevel: "error" }) as Record<string, unknown>;
  const open = new Set<string>();
  const readExecutor = (holder: unknown, at: readonly (string | number)[]) => {
    const executor = isMapping(holder) ? holder.executor : undefined;
    if (isMapping(executor) && undecided(placeholdersIn(executor.type, executor.roster))) open.add(JSON.stringify(at));
  };
  (Array.isArray(preset.stages) ? preset.stages : []).forEach((stage: unknown, i) => {
    readExecutor(stage, ["stages", i]);
    if (isMapping(stage) && Array.isArray(stage.tracks)) stage.tracks.forEach((t: unknown, j) => readExecutor(t, ["stages", i, "tracks", j]));
  });
  const bound = uses.filter((u) => !open.has(JSON.stringify(u.at)));
  const malformed = bound.filter((u) => u.reference === null);
  if (malformed.length > 0) {
    const isRoster = (field: string): boolean => /^executor\.roster(?:[.[]|$)/.test(field);
    return broken(issues.filter((i) => isRoster(i.field) && malformed.some((u) => (i.stage ?? null) === u.stage && (i.track ?? null) === u.track)));
  }

  // 5. The capsules, each once: the stages' and tracks' in preset order, then the scripts'.
  const problems: string[] = [];
  const capsules: NeededCapsule[] = [];
  const addManifest = (rel: string) => {
    if (!capsules.some((c) => c.manifest === rel)) capsules.push({ manifest: rel, installed: null, driver: null });
  };
  /** `written` is the capsule's entry in the file `rel` with the path parameters left as written. */
  const addInstalled = (rel: string, capsule: string, version: string, written: unknown) => {
    if (undecided(placeholdersIn(capsule, version))) return;
    const installed = `${capsule}@${version}`;
    problems.push(...pathProblem(rel, isMapping(written) ? placeholdersIn(written.capsule, written.version) : []));
    if (!capsules.some((c) => c.installed === installed)) capsules.push({ manifest: null, installed, driver: null });
  };
  // Each roster with where it is bound and its members; step 7 reads their permissions. A stage
  // or track is named as the preset with its path parameters left as written names it.
  const raw = new Map(listed.files.map((f) => [f.rel, f.bytes.toString("utf8")]));
  const openUses = new Map(presetRosterUses(pathsOpen.get(pkg.preset)!, where).uses.map((u) => [JSON.stringify(u.at), u]));
  const rosters = new Map<string, { stages: RosterReach["stages"]; members: ReachedMember[] }>();
  for (const { stage, track, at, reference } of bound) {
    const ref = reference!;
    // A roster is named by its folder or by the roster.yaml in it.
    const named = relOf(ref.abs);
    const rel = path.posix.basename(named) === "roster.yaml" ? named : path.posix.join(named, "roster.yaml");
    const file = files.get(rel);
    if (file === undefined) problems.push(`${referenceWhere(stage, track)}: roster ${rel} is not a file of the package ${pkg.dir}`);
    else {
      // The members' forms are read with a stand-in for each parameter with no value, so the file
      // reads whatever those choose; which member a parameter chooses is read from it as written.
      const rosterFile = path.join(pkg.dir, ...rel.split("/"));
      const members = rosterTextMembers(judgedFiles.get(rel) ?? file.bytes.toString("utf8"), rosterFile);
      if (typeof members === "string") problems.push(`${referenceWhere(stage, track)}: roster ${rel}: ${members.replace(`${rosterFile}: `, "")}`);
      else {
        const recorded = rosters.get(rel);
        const reached: ReachedMember[] = [];
        const use = openUses.get(JSON.stringify(at));
        const binding = { stage: use?.stage ?? null, track: use?.track ?? null };
        if (recorded !== undefined) recorded.stages.push(binding);
        else rosters.set(rel, { stages: [binding], members: reached });
        const open = rosterWrittenMembers(pathsOpen.get(rel)!);
        const rawMembers = rosterWrittenMembers(raw.get(rel)!);
        members.forEach((m, i) => {
          const written = open[i] ?? {};
          // A stand-in for a parameter with no value is not an answer.
          const name = placeholdersIn(written.name).some((n) => unset.has(n)) ? String(written.name) : m.name;
          const readsLead = undecided(placeholdersIn(written.reads_lead)) ? null : m.readsLead;
          const member: ReachedMember = { name, manifest: null, installed: null, readsLead, readsLeadWritten: rawMembers[i]?.reads_lead };
          reached.push(member);
          if (m.form === "installed") {
            if (undecided(placeholdersIn(written.capsule, written.version))) return;
            addInstalled(rel, m.capsule, m.version, written);
            member.installed = `${m.capsule}@${m.version}`;
            return;
          }
          // A `source:` member is a manifest of the package, read as one the preset names.
          if (undecided(placeholdersIn(written.source))) return;
          problems.push(...pathProblem(rel, placeholdersIn(written.source)));
          if (!isInside(pkg.dir, m.manifest)) {
            problems.push(sourceOutsideProblem(rel, m.name, m.source));
            return;
          }
          const manifest = relOf(m.manifest);
          if (!files.has(manifest)) problems.push(`${rel}: member ${m.name}: source ${m.source} holds no murmur.yaml in the package (${manifest})`);
          else addManifest(manifest);
          member.manifest = manifest;
        });
      }
    }
  }
  const scriptCapsules = pkg.scriptCapsules.filter((rel) => !leftOut.some((e) => covers(e.path, rel)));
  for (const rel of scriptCapsules) addManifest(rel);
  if (problems.length > 0) return refused([...new Set(problems)]);

  // 6. What each manifest reads.
  const needed = new Map<string, NeededCredential>();
  const credential = (name: string): NeededCredential => {
    const entry = needed.get(name) ?? { name, declaredAs: [], manifests: [] };
    needed.set(name, entry);
    return entry;
  };
  // A credential is listed when its `when` holds, or when a parameter with no value decides it.
  for (const c of declared.credentials) {
    const when = pkg.credentials.find((d) => d.name === c.name)?.when ?? null;
    const state = when === null ? "placed" : entryState({ when }, byParameter, unset);
    if (state === "undecided") undecided(Object.keys(when!));
    if (state !== "leftOut") credential(c.variable).declaredAs.push(c.name);
  }
  const logins: NeededLogin[] = [];
  for (const capsule of capsules) {
    if (capsule.manifest === null) continue;
    const rel = capsule.manifest;
    let manifest: unknown;
    try {
      const text = textOf(files.get(rel)!.bytes);
      if (text === null) throw new Error("it is not a text file");
      manifest = parse(text, { logLevel: "error" });
    } catch (err) {
      problems.push(`${rel} does not parse as YAML: ${(errorMessage(err)).split("\n")[0].replace(/:$/, "")}`);
      continue;
    }
    if (!isMapping(manifest)) {
      problems.push(`${rel} is not a capsule manifest: its top level is not a mapping`);
      continue;
    }
    const facts = manifestFacts(manifest);
    undecided(facts.placeholders);
    const open: unknown = parse(pathsOpen.get(rel)!, { logLevel: "error" });
    if (isMapping(open)) problems.push(...pathProblem(rel, manifestFacts(open).driverPlaceholders));
    capsule.driver = facts.driver;
    for (const variable of facts.variables) {
      const { manifests } = credential(variable);
      if (!manifests.includes(rel)) manifests.push(rel);
    }
    if (facts.login !== null) {
      const { driver, harness, tokenVariable, tokenAllowed } = facts.login;
      let login = logins.find((l) => l.driver === driver);
      if (login === undefined) logins.push((login = { driver, harness, tokenVariable, tokenNotAllowedIn: [] }));
      if (tokenVariable !== null && !tokenAllowed) login.tokenNotAllowedIn.push(rel);
    }
  }
  if (problems.length > 0) return refused([...new Set(problems)]);

  // 7. What each capsule may reach: its lists as the package writes them, and what the values
  // make of each item that holds a template.
  const templated = (items: readonly unknown[]): TemplatedPermission[] => {
    const values = new Set(items.filter((i): i is string => typeof i === "string" && i.includes("{{")));
    return [...values].map((value) => {
      const settings = parameterPlaceholders(Buffer.from(value, "utf8"));
      undecided(settings);
      // A path belongs to one machine, and the document prints none.
      if (settings.some((n) => unset.has(n) || paths.has(n))) return { value, settings, filled: null };
      // Rendered as the one item of a list, by the renderer that fills the package's files.
      const item: PackageFile = { rel: "item.yaml", bytes: Buffer.from(`${JSON.stringify([value])}\n`, "utf8"), executable: false };
      const filled = parse(renderPackageFiles([item], typed, credentials).files[0].bytes.toString("utf8"), { logLevel: "error" }) as unknown[];
      return { value, settings, filled: filled.map(String) };
    });
  };
  /** The lists of the capsule whose manifest is `rel`; `readsLead` is what a member's roster writes for it. */
  const reachOf = (rel: string, readsLead?: unknown): CapsuleReach => {
    const held = permissions === null ? capsulePermissions(parse(raw.get(rel)!, { logLevel: "error" }) as Record<string, unknown>) : permissions.get(rel);
    if (held === undefined) {
      problems.push(`${rel}: the package's summary lists no such capsule`);
      return { network: null, programs: null, templated: [] };
    }
    const network = allowedItems(held, "network");
    const programs = allowedItems(held, "shell");
    if (network === null) problems.push(`${rel}: capabilities.network.allow must be a list of names`);
    if (programs === null) problems.push(`${rel}: capabilities.shell.allow must be a list of names`);
    return { network, programs, templated: templated([readsLead, ...(network ?? []), ...(programs ?? [])]) };
  };
  const reach: PresetReach = {
    rosters: [...rosters].map(([rel, { stages, members }]) => ({
      path: rel.includes("/") ? path.posix.dirname(rel) : "",
      stages,
      members: members.map(({ readsLeadWritten, ...member }) => ({
        ...member,
        ...(member.manifest === null ? { network: null, programs: null, templated: templated([readsLeadWritten]) } : reachOf(member.manifest, readsLeadWritten)),
      })),
    })),
    scriptCapsules: scriptCapsules.map((manifest) => ({ manifest, ...reachOf(manifest) })),
  };
  if (problems.length > 0) return refused([...new Set(problems)]);

  return {
    ok: true,
    document: {
      schema: NEEDS_SCHEMA,
      package: { name: pkg.name, version: pkg.version },
      capsules,
      reach,
      credentials: [...needed.values()].sort(byName),
      harnessLogins: logins,
      systemPackages: neededSystemPackages(pkg.parameters, byParameter),
      requires: pkg.requires,
      unresolved: pkg.parameters.map((p) => p.name).filter((n) => unresolved.has(n)),
      firstInstall: pkg.parameters.flatMap((p) => {
        const reason = firstInstallReason(p, values.find((v) => v.name === p.name));
        return reason === null ? [] : [{ parameter: p.name, reason }];
      }),
    },
  };
}

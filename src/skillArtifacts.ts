// Skill artifacts a capsule's manifest declares, offered under `/`.
//
// A skill artifact reaches the model through the capsule's runtime: at launch the
// runtime installs each declared skill's SKILL.md, MURMUR.md lists it under
// "Installed Skills", and the model can call it by name. So `/name` hands the
// invocation to that runtime rather than sending the skill's body: no `mur` command
// gives nexus an installed skill's SKILL.md or where it is, and nexus does not
// compute a store path. What is installed comes from `mur list --all` alone.
//
// A skill `mur list` shows installed but the manifest does not declare is listed
// as not reachable, with the `nexus skills add` line that would declare it.

import fs from "node:fs";
import path from "node:path";
import { parse as parseYaml } from "yaml";

import { registerSlashProvider, type SlashEntry, type SlashProvider, type SlashScanContext } from "./components/commandRegistry.js";
import { toolNameOf } from "./artifactNames.js";
import { readLockedVersions } from "./murmurLock.js";
import { readMurList, type MurListRow } from "./murList.js";
import { splitSkillArguments } from "./skillInvocation.js";
import { errorMessage } from "./util.js";

export const SKILL_ARTIFACT_KIND = "skill artifact";
export const SKILL_ARTIFACT_SOURCE = "murmur";
/** After nexus's own skills (100), before Claude Code's (200). */
export const SKILL_ARTIFACT_RANK = 150;

interface DeclaredSkillArtifact {
  name: string;
  version?: string;
  /** murmur's local-source skill: a skill folder or its SKILL.md, relative to the manifest's folder. */
  source?: string;
}

type DeclaredSkillArtifactsResult = { ok: true; artifacts: DeclaredSkillArtifact[] } | { ok: false; error: string };

function text(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (typeof value === "number") return String(value);
  return undefined;
}

/** The `artifacts:` items whose `runtime` is `skill`. */
export function declaredSkillArtifacts(manifestText: string): DeclaredSkillArtifactsResult {
  let doc: unknown;
  try {
    doc = parseYaml(manifestText);
  } catch (err) {
    return { ok: false, error: `does not parse as YAML: ${(errorMessage(err)).split("\n")[0]}` };
  }
  const artifacts = doc !== null && typeof doc === "object" ? (doc as Record<string, unknown>).artifacts : undefined;
  if (artifacts === undefined || artifacts === null) return { ok: true, artifacts: [] };
  if (!Array.isArray(artifacts)) return { ok: false, error: "its artifacts: is not a list" };
  const out: DeclaredSkillArtifact[] = [];
  for (const item of artifacts) {
    if (item === null || typeof item !== "object") continue;
    const fields = item as Record<string, unknown>;
    const name = text(fields.name);
    if (name === undefined || fields.runtime !== "skill") continue;
    const declared: DeclaredSkillArtifact = { name };
    const version = text(fields.version);
    const source = text(fields.source);
    if (version !== undefined) declared.version = version;
    if (source !== undefined) declared.source = source;
    out.push(declared);
  }
  return { ok: true, artifacts: out };
}

interface SkillArtifactInvocation {
  /** The transcript's compact row, `/review-notes banana · murmur`. */
  line: string;
  /** The scoped artifact name, `local/review-notes`. */
  artifact: string;
  /** The name the runtime offers the model, `review-notes`. */
  callName: string;
  /** Undefined for a `source:` item. */
  version?: string;
  argumentText: string;
}

/**
 * The message a skill artifact goes to the capsule as: the runtime is asked to load
 * it, since nexus does not read its SKILL.md. Plain prose, no tags: inside the
 * capsule's untrusted-content fence a system-looking tag reads as a prompt
 * injection (the fence is described in untrustedFence.ts).
 */
export function skillArtifactInvocationMessage(inv: SkillArtifactInvocation): string {
  const where = inv.version === undefined ? "local source" : `version ${inv.version}`;
  const lines = [
    inv.line,
    "",
    `The person invoked the skill artifact "${inv.artifact}" (${where}) in nexus. Load its instructions now: call the skill "${inv.callName}" by name, or read its SKILL.md at the path MURMUR.md lists under Installed Skills. Then carry them out.`,
    `Arguments: ${inv.argumentText === "" ? "none" : inv.argumentText}`,
  ];
  const args = splitSkillArguments(inv.argumentText);
  if (args.length > 0) {
    const each = args.map((arg, i) => `$${i} = ${JSON.stringify(arg)}`).join(", ");
    lines.push(
      `In its instructions, $ARGUMENTS stands for all of the arguments, and $0, $1, … (or $ARGUMENTS[0], $ARGUMENTS[1], …) for each one counted from 0: ${each}.`,
    );
  }
  lines.push(
    `If this capsule has no skill named "${inv.callName}", say so and stop: it was declared after the capsule started, and the capsule must be restarted to offer it.`,
  );
  return lines.join("\n");
}

interface SkillArtifactEntriesInput {
  /** Absolute. */
  manifestPath: string;
  declared: readonly DeclaredSkillArtifact[];
  /** murmur.lock's pins beside the manifest. */
  locked: ReadonlyMap<string, string>;
  /** `mur list --all`'s rows; undefined when it could not be read, and then only `source:` items are offered. */
  listed: readonly MurListRow[] | undefined;
  /** For naming the manifest and for the hint's `cd <dir> && `. */
  cwd: string;
}

function shownPath(file: string, cwd: string): string {
  const rel = path.relative(cwd, file);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel) ? rel : file;
}

/** One entry per declared skill artifact, then one per installed, undeclared name and version. */
export function skillArtifactEntries(input: SkillArtifactEntriesInput): SlashEntry[] {
  const { manifestPath, declared, locked, listed, cwd } = input;
  const manifestDir = path.dirname(manifestPath);
  const manifestShown = shownPath(manifestPath, cwd);
  const base = { kind: SKILL_ARTIFACT_KIND, source: SKILL_ARTIFACT_SOURCE, rank: SKILL_ARTIFACT_RANK } as const;
  const entries: SlashEntry[] = [];

  for (const artifact of declared) {
    const callName = toolNameOf(artifact.name);
    if (artifact.source !== undefined) {
      entries.push({
        ...base,
        name: callName,
        description: `Skill artifact ${artifact.name} (local source)`,
        scope: "project",
        path: path.resolve(manifestDir, artifact.source),
        run: (_args, ctx) => {
          ctx.send({
            text: skillArtifactInvocationMessage({ line: ctx.line, artifact: artifact.name, callName, argumentText: ctx.argumentText }),
          });
        },
      });
      continue;
    }
    if (listed === undefined) continue;
    const version = artifact.version ?? locked.get(artifact.name);
    const installed =
      version !== undefined && listed.some((r) => r.name === artifact.name && r.runtime === "skill" && r.version === version);
    if (!installed) {
      entries.push({
        ...base,
        name: callName,
        description: `Skill artifact ${artifact.name}${version === undefined ? "" : ` ${version}`}`,
        scope: "project",
        path: manifestPath,
        unreachable: {
          reason: `declared in ${manifestShown} but not installed`,
          hint: path.resolve(cwd) === manifestDir ? "mur install" : `cd ${manifestDir} && mur install`,
        },
        run: () => {},
      });
      continue;
    }
    entries.push({
      ...base,
      name: callName,
      description: `Skill artifact ${artifact.name} ${version}`,
      scope: "project",
      path: manifestPath,
      run: (_args, ctx) => {
        ctx.send({
          text: skillArtifactInvocationMessage({ line: ctx.line, artifact: artifact.name, callName, version, argumentText: ctx.argumentText }),
        });
      },
    });
  }

  if (listed === undefined) return entries;
  const declaredNames = new Set(declared.map((a) => a.name));
  // mur refuses two artifacts sharing a tool name (E-CAP-020), so `skills add` refuses one too.
  const holderOf = new Map(declared.map((a) => [toolNameOf(a.name), a.name]));
  const undeclared = new Map<string, { name: string; version: string; inProject: boolean }>();
  for (const row of listed) {
    if (row.runtime !== "skill" || declaredNames.has(row.name)) continue;
    const key = `${row.name}@${row.version}`;
    const seen = undeclared.get(key);
    if (seen) seen.inProject ||= row.store === "project";
    else undeclared.set(key, { name: row.name, version: row.version, inProject: row.store === "project" });
  }
  for (const { name, version, inProject } of undeclared.values()) {
    const holder = holderOf.get(toolNameOf(name));
    const reason = `installed in the ${inProject ? "project" : "global"} store, not declared in ${manifestShown}`;
    entries.push({
      ...base,
      name: toolNameOf(name),
      description: `Skill artifact ${name} ${version}`,
      scope: inProject ? "project" : "user",
      unreachable: holder === undefined
        ? { reason, hint: `nexus skills add ${name}@${version}` }
        : {
          reason: `${reason}, where ${holder} already holds the tool name ${toolNameOf(name)}`,
          hint: `nexus skills rm ${holder} && nexus skills add ${name}@${version}`,
        },
      run: () => {},
    });
  }
  return entries;
}

function manifestOf(ctx: Pick<SlashScanContext, "cwd" | "manifestPath">): string | undefined {
  return ctx.manifestPath === undefined ? undefined : path.resolve(ctx.cwd, ctx.manifestPath);
}

function statPart(file: string): string {
  try {
    const st = fs.statSync(file);
    return `${file}|${st.mtimeMs}|${st.size}`;
  } catch {
    return `${file}|-`;
  }
}

export const skillArtifactsProvider: SlashProvider = {
  id: "skill-artifacts",
  list(ctx) {
    const manifestPath = manifestOf(ctx);
    if (manifestPath === undefined) return [];
    let manifestText: string;
    try {
      manifestText = fs.readFileSync(manifestPath, "utf8");
    } catch (err) {
      // No manifest yet (the wizard is about to write it): nothing is declared.
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
      ctx.warn(manifestPath, errorMessage(err));
      return [];
    }
    const declared = declaredSkillArtifacts(manifestText);
    if (!declared.ok) {
      ctx.warn(manifestPath, declared.error);
      return [];
    }
    let locked: ReadonlyMap<string, string> = new Map();
    try {
      locked = readLockedVersions(fs.readFileSync(path.join(path.dirname(manifestPath), "murmur.lock"), "utf8"));
    } catch {
      // No murmur.lock: nothing is pinned.
    }
    const listedResult = readMurList({ cwd: path.dirname(manifestPath), env: ctx.env, all: true });
    if (!listedResult.ok) ctx.warn(manifestPath, listedResult.error);
    return skillArtifactEntries({
      manifestPath,
      declared: declared.artifacts,
      locked,
      listed: listedResult.ok ? listedResult.rows : undefined,
      cwd: ctx.cwd,
    });
  },
  fingerprint(ctx) {
    const manifestPath = manifestOf(ctx);
    if (manifestPath === undefined) return "none";
    return `${statPart(manifestPath)}\n${statPart(path.join(path.dirname(manifestPath), "murmur.lock"))}`;
  },
};

registerSlashProvider(skillArtifactsProvider);

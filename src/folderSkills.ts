// Skills a person already has on this machine, offered under `/`.
//
// The capsule's own tools cannot see `~/.claude/skills` or its like, so nexus finds
// them on the host. This file
// is the only place a harness's folders are named. Each source is one row of
// FOLDER_SKILL_SOURCES; the registry, App and the CLI know none of them.

import fs from "node:fs";
import path from "node:path";
import { parse as parseYaml } from "yaml";

import type { NexusConfig } from "./config.js";
import { registerSlashProvider } from "./components/commandRegistry.js";
import { CAPSULE_FILES_LIMITS } from "./capsuleFiles.js";
import type { PlacedFiles } from "./capsuleFiles.js";
import { expandSkillBody, hasBangLines, skillInvocationMessage } from "./skillInvocation.js";
import type { SlashEntry, SlashProvider, SlashScanContext, SlashScope } from "./components/commandRegistry.js";

/** `folder`: `<dir>/<name>/SKILL.md`. `file`: `<dir>/<name>.md`. */
type SkillForm = "folder" | "file";

interface FolderSkillSource {
  readonly source: string;
  /** Order among sources for a clashing bare name; built-ins are 0. */
  readonly rank: number;
  /** The `/config` setting that switches this source on; none means always read. */
  readonly setting?: keyof NexusConfig;
  /** Relative to each project directory (see projectDirs). */
  readonly project: readonly { readonly dir: string; readonly form: SkillForm }[];
  readonly user: readonly { readonly dir: (home: string, env: NodeJS.ProcessEnv) => string; readonly form: SkillForm }[];
}

const FOLDER_SKILL_SOURCES: readonly FolderSkillSource[] = [
  {
    source: "nexus",
    rank: 100,
    project: [{ dir: ".nexus/skills", form: "folder" }],
    user: [{ dir: (home) => path.join(home, ".nexus", "skills"), form: "folder" }],
  },
  {
    source: "claude",
    rank: 200,
    setting: "claudeSkills",
    project: [
      { dir: ".claude/skills", form: "folder" },
      { dir: ".claude/commands", form: "file" },
    ],
    user: [
      { dir: (home) => path.join(home, ".claude", "skills"), form: "folder" },
      // claude.ai's synced copies live one level down, in a folder with no SKILL.md.
      { dir: (home) => path.join(home, ".claude", "skills", "synced"), form: "folder" },
      { dir: (home) => path.join(home, ".claude", "commands"), form: "file" },
    ],
  },
  {
    source: "agents",
    rank: 300,
    setting: "agentsSkills",
    project: [{ dir: ".agents/skills", form: "folder" }],
    user: [{ dir: (home) => path.join(home, ".agents", "skills"), form: "folder" }],
  },
  {
    source: "codex",
    rank: 400,
    setting: "codexSkills",
    // Codex's project folder is .agents/skills, which the agents row already reads.
    project: [],
    user: [{ dir: (home, env) => path.join(env.CODEX_HOME || path.join(home, ".codex"), "skills"), form: "folder" }],
  },
  {
    source: "pi",
    rank: 500,
    setting: "piSkills",
    project: [
      { dir: ".pi/skills", form: "folder" },
      { dir: ".pi/prompts", form: "file" },
    ],
    user: [
      { dir: (home) => path.join(home, ".pi", "agent", "skills"), form: "folder" },
      { dir: (home) => path.join(home, ".pi", "agent", "prompts"), form: "file" },
    ],
  },
];

interface FolderSkillLocation {
  source: string;
  scope: Exclude<SlashScope, "built-in">;
  dir: string;
  form: SkillForm;
  rank: number;
}

/**
 * The working folder, then each parent up to and including the repo root — the
 * first directory holding a `.git` (a directory, or a worktree's file). Outside
 * any repo, the working folder alone.
 */
export function projectDirs(cwd: string): string[] {
  const start = path.resolve(cwd);
  const dirs: string[] = [];
  let dir = start;
  for (;;) {
    dirs.push(dir);
    if (fs.existsSync(path.join(dir, ".git"))) return dirs;
    const parent = path.dirname(dir);
    if (parent === dir) return [start];
    dir = parent;
  }
}

function realpathOrUndefined(p: string): string | undefined {
  try {
    return fs.realpathSync(p);
  } catch {
    return undefined;
  }
}

function enabled(row: FolderSkillSource, config: NexusConfig): boolean {
  return row.setting === undefined || config[row.setting] === "on";
}

/**
 * Every folder an enabled source reads that exists: project folders nearest first
 * (table order within one directory), then user folders. A folder reached twice
 * (a HOME inside the repo, a symlink) is listed once, as user scope if either is.
 */
export function folderSkillLocations(ctx: Omit<SlashScanContext, "warn">): FolderSkillLocation[] {
  const rows = FOLDER_SKILL_SOURCES.filter((row) => enabled(row, ctx.config));
  const located: { location: FolderSkillLocation; real: string }[] = [];
  const add = (location: FolderSkillLocation): void => {
    const real = realpathOrUndefined(location.dir);
    if (real === undefined) return;
    try {
      if (!fs.statSync(real).isDirectory()) return;
    } catch {
      return;
    }
    const seen = located.findIndex((l) => l.real === real);
    if (seen >= 0) {
      if (location.scope === "user" && located[seen].location.scope !== "user") located.splice(seen, 1);
      else return;
    }
    located.push({ location, real });
  };
  for (const dir of projectDirs(ctx.cwd)) {
    for (const row of rows) {
      for (const loc of row.project) {
        add({ source: row.source, scope: "project", dir: path.join(dir, loc.dir), form: loc.form, rank: row.rank });
      }
    }
  }
  for (const row of rows) {
    for (const loc of row.user) {
      add({ source: row.source, scope: "user", dir: loc.dir(ctx.home, ctx.env), form: loc.form, rank: row.rank });
    }
  }
  return located.map((l) => l.location);
}

interface SkillFile {
  /** The folder or file name, used when the front block names none. */
  fallbackName: string;
  path: string;
}

/**
 * The skill files one location holds, one level deep, symlinks followed. A child
 * folder without a SKILL.md is not a skill and is passed over silently; a link
 * that leads nowhere is reported.
 */
function skillFilesIn(location: FolderSkillLocation, warn: (path: string, message: string) => void): SkillFile[] {
  let names: string[];
  try {
    names = fs.readdirSync(location.dir).sort();
  } catch (err) {
    warn(location.dir, errorMessage(err));
    return [];
  }
  const files: SkillFile[] = [];
  for (const name of names) {
    const child = path.join(location.dir, name);
    if (location.form === "file" && !name.endsWith(".md")) continue;
    const childStat = statFollowing(child, warn);
    if (!childStat) continue;
    if (location.form === "file") {
      if (childStat.isFile()) files.push({ fallbackName: name.slice(0, -".md".length), path: child });
      continue;
    }
    if (!childStat.isDirectory()) continue;
    const skillPath = path.join(child, "SKILL.md");
    if (!lexists(skillPath)) continue;
    const skillStat = statFollowing(skillPath, warn);
    if (skillStat?.isFile()) files.push({ fallbackName: name, path: skillPath });
  }
  return files;
}

function lexists(p: string): boolean {
  try {
    fs.lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

function statFollowing(p: string, warn: (path: string, message: string) => void): fs.Stats | undefined {
  try {
    return fs.statSync(p);
  } catch (err) {
    warn(p, lexists(p) ? "symlink leads nowhere" : errorMessage(err));
    return undefined;
  }
}

function errorMessage(err: unknown): string {
  const code = (err as NodeJS.ErrnoException)?.code;
  if (code === "EACCES" || code === "EPERM") return "cannot be read";
  return err instanceof Error ? err.message : String(err);
}

interface ParsedSkill {
  name: string;
  description: string;
  argumentHint?: string;
  /** False keeps the skill out of `/` (the model may still use it in its harness). */
  userInvocable: boolean;
  /** Everything after the front block, as written. */
  body: string;
}

type ParseSkillResult = { ok: true; skill: ParsedSkill } | { ok: false; reason: string };

const SKILL_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const KNOWN_KEYS = ["name", "description", "argument-hint", "user-invocable"] as const;
const DESCRIPTION_LIMIT = 200;

function unquote(value: string): string {
  const v = value.trim();
  if (v.length >= 2 && ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'")))) {
    return v.slice(1, -1);
  }
  return v;
}

/** The value of a top-level `key: value` line, as written. */
function rawValue(lines: readonly string[], key: string): string | undefined {
  const prefix = `${key}:`;
  const line = lines.find((l) => l.startsWith(prefix));
  return line === undefined ? undefined : unquote(line.slice(prefix.length));
}

function descriptionFromBody(body: string): string {
  const line = body.split(/\r?\n/).find((l) => l.trim() !== "");
  if (line === undefined) return "";
  return line.replace(/^[#\s]+/, "").trim().slice(0, DESCRIPTION_LIMIT);
}

/**
 * Reads a SKILL.md or command file: an optional `---` front block, then the body.
 * Lenient where harnesses are (a hint like `[file] [format]` is not valid YAML, and
 * is kept as written); strict only where a wrong value would put a skill under a
 * name it cannot hold.
 */
export function parseSkillFile(text: string, fallbackName: string): ParseSkillResult {
  const lines = text.split(/\r?\n/);
  let block: string[] | undefined;
  let body = text;
  if (lines[0]?.trimEnd() === "---") {
    const close = lines.findIndex((l, i) => i > 0 && l.trimEnd() === "---");
    if (close < 0) return { ok: false, reason: "front block is not closed" };
    block = lines.slice(1, close);
    body = lines.slice(close + 1).join("\n");
  }

  let data: Record<string, unknown> = {};
  if (block) {
    let parsed: unknown;
    try {
      parsed = parseYaml(block.join("\n"), { logLevel: "error" });
    } catch {
      parsed = Object.fromEntries(
        KNOWN_KEYS.flatMap((key) => {
          const value = rawValue(block, key);
          return value === undefined ? [] : [[key, value]];
        }),
      );
    }
    if (parsed === null || parsed === undefined) parsed = {};
    if (typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, reason: "front block is not a mapping" };
    }
    data = parsed as Record<string, unknown>;
  }

  let name = fallbackName;
  if (data.name !== undefined && data.name !== null) {
    if (typeof data.name !== "string" && typeof data.name !== "number") {
      return { ok: false, reason: "name is not text" };
    }
    name = String(data.name).trim();
  }
  if (!SKILL_NAME.test(name)) return { ok: false, reason: `"${name}" is not a usable skill name` };

  const declared = data.description;
  const description =
    (typeof declared === "string" || typeof declared === "number") && String(declared).trim() !== ""
      ? String(declared).trim()
      : descriptionFromBody(body);

  const invocable = data["user-invocable"];
  let userInvocable = true;
  if (invocable === false || invocable === "false") userInvocable = false;
  else if (invocable !== undefined && invocable !== null && invocable !== true && invocable !== "true") {
    return { ok: false, reason: "user-invocable is neither true nor false" };
  }

  const hint = block ? rawValue(block, "argument-hint") : undefined;
  const skill: ParsedSkill = { name, description, userInvocable, body };
  if (hint) skill.argumentHint = hint;
  return { ok: true, skill };
}

function folderSkillEntry(location: FolderSkillLocation, file: string, skill: ParsedSkill): SlashEntry {
  return {
    name: skill.name,
    description: skill.description,
    ...(skill.argumentHint !== undefined ? { argumentHint: skill.argumentHint } : {}),
    kind: "skill",
    source: location.source,
    scope: location.scope,
    path: file,
    rank: location.rank,
    run: (_args, ctx) => {
      const folder = location.form === "folder" ? path.dirname(file) : undefined;
      const placed = folder === undefined ? undefined : ctx.placeForCapsule(folder, `${location.source}/${skill.name}`);
      const body = expandSkillBody(skill.body, {
        argumentText: ctx.argumentText,
        ...(placed?.kind === "placed" ? { skillDir: placed.dir } : {}),
      });
      const missingFiles = folder !== undefined && placed?.kind !== "placed" && holdsOtherFiles(folder);
      const text = skillInvocationMessage({
        line: ctx.line,
        name: skill.name,
        source: location.source,
        argumentText: ctx.argumentText,
        body,
        folder: placed?.kind === "placed" ? { kind: "placed", dir: placed.dir } : missingFiles ? { kind: "unavailable" } : { kind: "none" },
      });
      const notes: string[] = [];
      if (missingFiles) notes.push(missingFilesNote(placed!));
      if (hasBangLines(body)) notes.push(BANG_LINES_NOTE);
      ctx.send({ text, notes });
    },
  };
}

const NOT_LAUNCHED_HERE_NOTE =
  "The skill's other files were not available to the capsule (nexus did not launch it on this machine), so only its instructions were sent.";

const BANG_LINES_NOTE = 'nexus does not run the skill\'s lines starting with "!"; they were sent as written.';

function missingFilesNote(placed: PlacedFiles): string {
  if (placed.kind === "too-large") {
    const mb = (placed.bytes / (1024 * 1024)).toFixed(1);
    return `The skill's folder is too large to copy (${placed.files} files, ${mb} MB; the limit is ${CAPSULE_FILES_LIMITS.files} files and ${CAPSULE_FILES_LIMITS.bytes / (1024 * 1024)} MB), so its other files were not available to the capsule.`;
  }
  if (placed.kind === "failed") {
    return `The skill's folder could not be copied (${placed.reason}), so its other files were not available to the capsule.`;
  }
  return NOT_LAUNCHED_HERE_NOTE;
}

/** True when a skill folder holds anything besides its SKILL.md (and a .git, never sent). */
function holdsOtherFiles(folder: string): boolean {
  try {
    return fs.readdirSync(folder).some((name) => name !== "SKILL.md" && name !== ".git");
  } catch {
    return false;
  }
}

export const folderSkillsProvider: SlashProvider = {
  id: "folder-skills",
  list(ctx) {
    const entries: SlashEntry[] = [];
    for (const location of folderSkillLocations(ctx)) {
      for (const file of skillFilesIn(location, ctx.warn)) {
        let text: string;
        try {
          text = fs.readFileSync(file.path, "utf8");
        } catch (err) {
          ctx.warn(file.path, errorMessage(err));
          continue;
        }
        const parsed = parseSkillFile(text, file.fallbackName);
        if (!parsed.ok) {
          ctx.warn(file.path, parsed.reason);
          continue;
        }
        if (!parsed.skill.userInvocable) continue;
        entries.push(folderSkillEntry(location, file.path, parsed.skill));
      }
    }
    return entries;
  },
  fingerprint(ctx) {
    const parts: string[] = [];
    const quiet = (): void => {};
    for (const location of folderSkillLocations(ctx)) {
      parts.push(`${location.source}|${location.scope}|${location.dir}|${mtimeOf(location.dir)}`);
      for (const file of skillFilesIn(location, quiet)) parts.push(`${file.path}|${mtimeOf(file.path)}`);
    }
    return parts.join("\n");
  },
};

function mtimeOf(p: string): string {
  try {
    return String(fs.statSync(p).mtimeMs);
  } catch {
    return "missing";
  }
}

registerSlashProvider(folderSkillsProvider);

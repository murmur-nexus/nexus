// The targets a host knows: `targets.yaml` beside the machine file. Without the file the
// only target is `local`, with every default. A `local` target builds boards under its
// `boards_dir`; a `command` target is a route to another host's own `local` target,
// reached by spawning its `command` argv (never through a shell) with a fixed tail.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { parse as parseYaml } from "yaml";

import { machineFilePath } from "../board/capacity.js";
import { isRecord } from "../../util.js";

const TARGETS_FILE = "targets.yaml";
const TARGET_NAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
/** How long a command target's child may run, by default. */
const DEFAULT_TARGET_TIMEOUT_SECS = 900;

export interface LocalTarget {
  name: string;
  type: "local";
  /** Where boards are built, `<boardsDir>/<board>`; absolute. */
  boardsDir: string;
  /** The preset library; null for the library `preset install` uses. */
  presets: string | null;
  /** The registry scopes a board here may need; null for no ceiling. */
  scopes: string[] | null;
  /** Readiness runs `mur doctor --json --programs`. */
  programs: boolean;
  /** Passed to the daemon as `--max-capsules`; null passes nothing. */
  maxCapsules: string | null;
}

export interface CommandTarget {
  name: string;
  type: "command";
  /** The argv spawned, before the fixed tail `transit target <verb> local --request -`. */
  command: string[];
  /** Literal values added to the child's environment. */
  env: Record<string, string>;
  timeoutSecs: number;
}

export type TargetSpec = LocalTarget | CommandTarget;

interface TargetsConfig {
  file: string;
  /** By name, `local` always among them. */
  targets: Map<string, TargetSpec>;
}

export class TargetConfigError extends Error {
  constructor(
    readonly code: "bad-target-config" | "unknown-target",
    message: string,
  ) {
    super(message);
  }
}

/** `targets.yaml` beside the machine file: `$NEXUS_TRANSIT_MACHINE_FILE`'s folder, else `~/.nexus/transit/`. */
export function targetsFilePath(env: NodeJS.ProcessEnv = process.env, machineFile?: string): string {
  return path.join(path.dirname(machineFile ?? machineFilePath(env)), TARGETS_FILE);
}

/** The implicit `local` target for the targets file `file`. */
function defaultLocalTarget(file: string): LocalTarget {
  return { name: "local", type: "local", boardsDir: path.join(path.dirname(file), "boards"), presets: null, scopes: null, programs: false, maxCapsules: null };
}

const LOCAL_KEYS = ["type", "boards_dir", "presets", "scopes", "programs", "max_capsules"];
const COMMAND_KEYS = ["type", "command", "env", "timeout_secs"];

/** Every target in `file`; a missing file gives `local` alone. Throws TargetConfigError (`bad-target-config`) naming the file and the key. */
export function readTargets(file: string, home: string = os.homedir()): TargetsConfig {
  const targets = new Map<string, TargetSpec>();
  let text: string | null;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw new TargetConfigError("bad-target-config", `${file}: could not be read: ${(err as Error).message}`);
    text = null;
  }
  if (text !== null) {
    const bad = (key: string, why: string): never => {
      throw new TargetConfigError("bad-target-config", `${file}: ${key}: ${why}`);
    };
    let doc: unknown;
    try {
      doc = parseYaml(text);
    } catch (err) {
      throw new TargetConfigError("bad-target-config", `${file}: does not parse as YAML: ${(err as Error).message.split("\n")[0]}`);
    }
    if (doc !== null && doc !== undefined) {
      if (!isRecord(doc)) bad("(top level)", "must be a mapping with the key targets");
      const top = doc as Record<string, unknown>;
      for (const key of Object.keys(top)) if (key !== "targets") bad(key, "unknown key; the only top-level key is targets");
      const list = top.targets;
      if (list !== null && list !== undefined) {
        if (!isRecord(list)) bad("targets", "must map each target's name to its settings");
        for (const [name, raw] of Object.entries(list as Record<string, unknown>)) {
          const at = `targets.${name}`;
          if (!TARGET_NAME_PATTERN.test(name)) bad(at, `the name must match ${TARGET_NAME_PATTERN.source}`);
          if (!isRecord(raw)) bad(at, "must be a mapping with a type");
          const t = raw as Record<string, unknown>;
          const dir = path.dirname(file);
          const pathOf = (key: string): string | null => {
            const v = t[key];
            if (v === undefined || v === null) return null;
            if (typeof v !== "string" || v.trim() === "") return bad(`${at}.${key}`, "must be a path");
            if (v === "~") return home;
            if (v.startsWith("~/")) return path.join(home, v.slice(2));
            return path.resolve(dir, v);
          };
          if (t.type === "local") {
            for (const key of Object.keys(t)) if (!LOCAL_KEYS.includes(key)) bad(`${at}.${key}`, `unknown key; a local target takes ${LOCAL_KEYS.join(", ")}`);
            const target = defaultLocalTarget(file);
            target.name = name;
            target.boardsDir = pathOf("boards_dir") ?? target.boardsDir;
            target.presets = pathOf("presets");
            if (t.scopes !== undefined && t.scopes !== null) {
              if (!Array.isArray(t.scopes) || t.scopes.some((s) => typeof s !== "string" || s.trim() === "")) bad(`${at}.scopes`, "must be a list of scope names");
              target.scopes = [...new Set((t.scopes as string[]).map((s) => s.trim()))].sort();
            }
            if (t.programs !== undefined && t.programs !== null) {
              if (typeof t.programs !== "boolean") bad(`${at}.programs`, "must be true or false");
              target.programs = t.programs as boolean;
            }
            if (t.max_capsules !== undefined && t.max_capsules !== null) {
              if (typeof t.max_capsules !== "string" && typeof t.max_capsules !== "number") bad(`${at}.max_capsules`, "must be auto or a number");
              target.maxCapsules = String(t.max_capsules);
            }
            targets.set(name, target);
          } else if (t.type === "command") {
            if (name === "local") bad(at, "local is this host's own target; give a command target another name");
            for (const key of Object.keys(t)) if (!COMMAND_KEYS.includes(key)) bad(`${at}.${key}`, `unknown key; a command target takes ${COMMAND_KEYS.join(", ")}`);
            if (!Array.isArray(t.command) || t.command.length === 0 || t.command.some((w) => typeof w !== "string" || w === "")) {
              bad(`${at}.command`, "must be a non-empty list of strings (an argv; it is never run through a shell)");
            }
            const env: Record<string, string> = {};
            if (t.env !== undefined && t.env !== null) {
              if (!isRecord(t.env)) bad(`${at}.env`, "must map names to literal string values");
              for (const [k, v] of Object.entries(t.env as Record<string, unknown>)) {
                if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) bad(`${at}.env.${k}`, "is not an environment variable name");
                if (typeof v !== "string") bad(`${at}.env.${k}`, "must be a literal string value");
                env[k] = v as string;
              }
            }
            let timeoutSecs = DEFAULT_TARGET_TIMEOUT_SECS;
            if (t.timeout_secs !== undefined && t.timeout_secs !== null) {
              if (typeof t.timeout_secs !== "number" || !Number.isSafeInteger(t.timeout_secs) || t.timeout_secs < 1) bad(`${at}.timeout_secs`, "must be a positive whole number of seconds");
              timeoutSecs = t.timeout_secs as number;
            }
            targets.set(name, { name, type: "command", command: [...(t.command as string[])], env, timeoutSecs });
          } else {
            bad(`${at}.type`, `must be local or command, got ${JSON.stringify(t.type ?? null)}`);
          }
        }
      }
    }
  }
  if (!targets.has("local")) targets.set("local", defaultLocalTarget(file));
  return { file, targets };
}

/** The target `name`, or TargetConfigError (`unknown-target`) listing the names there are. */
export function resolveTarget(config: TargetsConfig, name: string): TargetSpec {
  const t = config.targets.get(name);
  if (t !== undefined) return t;
  const names = [...config.targets.keys()].sort();
  throw new TargetConfigError("unknown-target", `no target ${JSON.stringify(name)} in ${config.file}; the targets are ${names.join(", ")}`);
}

import { parse as parseYaml } from "yaml";

import { DEFAULT_ARTIFACTS } from "./artifactNames.js";
import { readInferenceTransport } from "./inferenceTransport.js";
import { MODEL_TABLE } from "./modelTable.js";

// The harness logins Transit knows, one per process driver: the names and commands its
// messages use. Whether a harness is installed and logged in is `mur doctor`'s answer
// (src/transit/readiness/logins.ts reads it), never anything looked up here. A capsule's
// login is the one of the driver it declares.

/** A long-lived token that logs a harness in without a login store. */
export interface SetupToken {
  /** The command that prints the token. */
  readonly command: string;
  /** The variable the harness reads it from. */
  readonly variable: string;
}

export interface HarnessLogin {
  /** The driver artifact, unversioned. */
  readonly driverArtifact: string;
  /** `Claude Code`, `Codex`. */
  readonly label: string;
  /** The executable the driver runs. */
  readonly harnessBinary: string;
  /** mur doctor's `subject` for this harness when it reports it logged out. */
  readonly harnessName: string;
  /** The command that logs the harness in. */
  readonly loginCommand: string;
  /** The harness's other way in; null when it has none. */
  readonly setupToken: SetupToken | null;
}

const CLAUDE_CODE = MODEL_TABLE["claude-subscription"];
if (CLAUDE_CODE.transport !== "process") throw new Error("MODEL_TABLE claude-subscription is not a process entry");

export const HARNESS_LOGINS: readonly HarnessLogin[] = [
  {
    driverArtifact: CLAUDE_CODE.driverArtifact,
    label: CLAUDE_CODE.label,
    harnessBinary: CLAUDE_CODE.harnessBinary,
    harnessName: "claude-code",
    loginCommand: CLAUDE_CODE.loginCommand,
    setupToken: { command: "claude setup-token", variable: "CLAUDE_CODE_OAUTH_TOKEN" },
  },
  {
    driverArtifact: DEFAULT_ARTIFACTS.driverCodexCli,
    label: "Codex",
    harnessBinary: "codex",
    harnessName: "codex",
    loginCommand: "codex login",
    setupToken: null,
  },
];

/** `name` without an `@<version>` suffix. */
function unversioned(name: string): string {
  const at = name.indexOf("@");
  return at === -1 ? name : name.slice(0, at);
}

/** The login of `driverArtifact` (an `@version` suffix ignored), or null when Transit knows none. */
export function harnessLoginFor(driverArtifact: string): HarnessLogin | null {
  const name = unversioned(driverArtifact.trim());
  return HARNESS_LOGINS.find((l) => l.driverArtifact === name) ?? null;
}

function isMapping(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The driver a manifest declares, unversioned: `inference.driver.artifact` when it is a
 * string, else the `name` of the one `artifacts:` entry with `runtime: driver`; null when
 * neither names exactly one, or the text does not parse.
 */
export function declaredDriver(manifestText: string): string | null {
  let parsed: unknown;
  try {
    parsed = parseYaml(manifestText);
  } catch {
    return null;
  }
  if (!isMapping(parsed)) return null;
  const inference = parsed.inference;
  const driver = isMapping(inference) ? inference.driver : undefined;
  const artifact = isMapping(driver) ? driver.artifact : undefined;
  if (typeof artifact === "string" && artifact.trim() !== "") return unversioned(artifact.trim());
  if (!Array.isArray(parsed.artifacts)) return null;
  const drivers = parsed.artifacts.filter((a): a is Record<string, unknown> => isMapping(a) && a.runtime === "driver" && typeof a.name === "string");
  if (drivers.length !== 1) return null;
  const name = (drivers[0].name as string).trim();
  return name === "" ? null : unversioned(name);
}

export type ManifestLogin =
  /** Not process transport: no harness login is involved. */
  | { kind: "none" }
  | { kind: "harness"; driver: string; login: HarnessLogin }
  /** Process transport, and no login Transit knows; `driver` is null when the manifest names none. */
  | { kind: "unknown"; driver: string | null };

/** Which harness login a manifest's capsule needs. */
export function manifestLogin(manifestText: string): ManifestLogin {
  if (readInferenceTransport(manifestText) !== "process") return { kind: "none" };
  const driver = declaredDriver(manifestText);
  const login = driver === null ? null : harnessLoginFor(driver);
  if (driver !== null && login !== null) return { kind: "harness", driver, login };
  return { kind: "unknown", driver };
}

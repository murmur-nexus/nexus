// Single source of truth for every manifest field that varies with the wizard's
// choice. Under `transport: http` the linked fields (inference.model,
// inference.thinking, gateway.endpoint, gateway.api_key, driver.artifact,
// compaction.model) are read from one entry here — never derived by independent
// conditionals. Under `transport: process` the entry carries the driver and the
// harness binary instead, and the model, gateway and compaction fields are
// absent rather than defaulted: the harness picks the model, holds the
// conversation, and reaches its provider with its own login.
//
// capabilities.network is deliberately not among them. `gateway.endpoint` is the
// network grant for the driver's own calls, so naming that host in
// capabilities.network.allow grants nothing inference needs — only every tool,
// shell subprocess and the driver direct, unkeyed reach to it, which mur reports
// as W-SEC-025.

import { DEFAULT_ARTIFACTS } from "./artifactNames.js";

export type ModelChoice = "anthropic" | "openai" | "claude-subscription";

/**
 * How the capsule reaches a model, as the wizard asks it.
 *
 * - `api` calls a provider API with a key read from the developer's environment.
 * - `subscription` drives a harness CLI the developer is already logged into,
 *   billing the work to that login. Murmur counts no tokens on this path; a
 *   session shows instead, on a line above the input, how much of each
 *   subscription rate limit window the harness reports as used and when each
 *   resets.
 */
export type AuthPath = "api" | "subscription";

interface CommonEntry {
  readonly label: string;
  readonly driverArtifact:
    | typeof DEFAULT_ARTIFACTS.driverAnthropic
    | typeof DEFAULT_ARTIFACTS.driverOpenai
    | typeof DEFAULT_ARTIFACTS.driverClaudeCode;
  /**
   * Written as `inference.thinking`. It must be a value the entry's driver declares for the
   * entry's model (tests/inferenceSettings.test.ts checks it against a snapshot of the drivers).
   * Unset, the manifest names no `thinking` and the driver or harness keeps its own default.
   */
  readonly thinking?: "enabled" | "disabled";
}

export interface HttpModelEntry extends CommonEntry {
  readonly transport: "http";
  readonly model: string;
  /** The upstream the driver entry's `gateway:` block names. */
  readonly endpoint: string;
  /** The environment variable `gateway.api_key` interpolates, and the one a preflight looks for. */
  readonly apiKeyVar: string;
  readonly compactionModel: string;
}

export interface ProcessModelEntry extends CommonEntry {
  readonly transport: "process";
  /** The executable the driver's describe() names, looked up on PATH at launch. */
  readonly harnessBinary: string;
  /**
   * The command that logs that harness in, named in the error when it is not,
   * and in the transcript when a turn fails for want of a login.
   */
  readonly loginCommand: string;
  /**
   * The text this harness puts in a failed turn when it has no login, matched
   * case-insensitively against the turn's failure reason.
   */
  readonly notLoggedInText: string;
  /**
   * What the process driver's describe() declares the harness needs beyond the
   * capsule's own grants: host directories (`harness-needs.paths`) and hosts
   * (`harness-needs.hosts`). A manifest that allows neither is refused at launch with
   * `E-CAP-021`, so the generated manifest grants exactly these.
   */
  readonly harnessNeeds: {
    readonly paths: readonly { readonly path: string; readonly access: "read" | "read-write" }[];
    readonly hosts: readonly string[];
  };
}

export type ModelTableEntry = HttpModelEntry | ProcessModelEntry;

export const MODEL_TABLE: Readonly<Record<ModelChoice, ModelTableEntry>> = {
  anthropic: {
    transport: "http",
    label: "Anthropic",
    model: "claude-sonnet-5",
    endpoint: "https://api.anthropic.com",
    apiKeyVar: "ANTHROPIC_API_KEY",
    driverArtifact: DEFAULT_ARTIFACTS.driverAnthropic,
    thinking: "enabled",
    compactionModel: "claude-sonnet-5",
  },
  openai: {
    transport: "http",
    label: "OpenAI",
    model: "gpt-5.6-luna",
    endpoint: "https://api.openai.com/v1",
    apiKeyVar: "OPENAI_API_KEY",
    driverArtifact: DEFAULT_ARTIFACTS.driverOpenai,
    thinking: "enabled",
    compactionModel: "gpt-5.6-luna",
  },
  "claude-subscription": {
    transport: "process",
    label: "Claude Code",
    driverArtifact: DEFAULT_ARTIFACTS.driverClaudeCode,
    harnessBinary: "claude",
    loginCommand: "claude auth login",
    notLoggedInText: "Not logged in",
    harnessNeeds: { paths: [{ path: "~/.claude", access: "read-write" }], hosts: ["api.anthropic.com"] },
  },
};

/** The choices the wizard offers once the developer has picked the API path. */
export const API_MODEL_CHOICES: readonly ModelChoice[] = ["anthropic", "openai"];

/** The one subscription harness nexus can drive today. */
export const SUBSCRIPTION_MODEL_CHOICE: ModelChoice = "claude-subscription";

/** The manifest interpolation for an entry's key: what `gateway.api_key` is written as. */
export function apiKeyReference(entry: HttpModelEntry): string {
  return `\${${entry.apiKeyVar}}`;
}

// The non-interactive (non-TTY) default path never prompts, so it needs one
// fixed choice from the table above. It stays the API path: a subscription run
// is billed to a person's login, which is not something to pick for a scripted
// run that nobody is watching.
export const DEFAULT_MODEL_CHOICE: ModelChoice = "anthropic";

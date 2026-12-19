import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { ModelTableEntry } from "./modelTable.js";

// What nexus can know about a credential before a capsule is launched.
//
// An API capsule with no key launches and refuses its first task, and a subscription
// capsule with no harness on PATH refuses its launch. Neither reads to a developer as
// "the key is not exported" or "install the harness first", which is what these checks
// say instead. Whether an installed harness is logged in is not knowable here: the
// capsule's driver answers that, through `mur doctor`, and no driver is installed yet.
//
// Every check is a filesystem or environment read. Nothing here spawns a process
// or reaches the network: a wizard phase is not the place to spend a second, and a
// probe that costs tokens is not a probe.

export type PreflightResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: string; readonly hint: string };

const OK: PreflightResult = { ok: true };

/**
 * The first executable named `binary` on PATH, or undefined.
 *
 * The same resolution the runtime does at staging — it looks the harness up on the
 * PATH it was handed — so a binary this cannot find is one the launch would refuse.
 */
export function findOnPath(binary: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (binary.includes("/")) return isExecutable(binary) ? binary : undefined;
  const entries = (env.PATH ?? "").split(path.delimiter).filter((dir) => dir !== "");
  for (const dir of entries) {
    const candidate = path.join(dir, binary);
    if (isExecutable(candidate)) return candidate;
  }
  return undefined;
}

function isExecutable(candidate: string): boolean {
  try {
    if (!fs.statSync(candidate).isFile()) return false;
    fs.accessSync(candidate, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Whether the developer's environment holds the key this entry's manifest names. */
export function checkApiKey(entry: ModelTableEntry, env: NodeJS.ProcessEnv = process.env): PreflightResult {
  if (entry.transport !== "http") return OK;
  const value = env[entry.apiKeyVar]?.trim();
  if (value) return OK;
  return {
    ok: false,
    reason: `${entry.apiKeyVar} is not set in this environment.`,
    hint: `Export it, then press Enter to check again:  export ${entry.apiKeyVar}=...`,
  };
}

interface SubscriptionCheckOptions {
  readonly env?: NodeJS.ProcessEnv;
}

/**
 * Whether the harness this capsule would drive is installed.
 *
 * Its login is not checked: the wizard asks before any driver is installed, so there is
 * nothing to ask yet, and a logged-out harness is reported at the first turn, with the
 * command that logs it in (harnessLogin.ts).
 */
export function checkSubscription(entry: ModelTableEntry, opts: SubscriptionCheckOptions = {}): PreflightResult {
  if (entry.transport !== "process") return OK;

  const binary = findOnPath(entry.harnessBinary, opts.env ?? process.env);
  if (!binary) {
    return {
      ok: false,
      reason: `\`${entry.harnessBinary}\` is not on PATH, so there is no harness to drive.`,
      hint: `Install ${entry.label}, then press Enter to check again.`,
    };
  }
  return OK;
}

/** Whichever of the two checks this entry's transport calls for. */
export function checkEntry(entry: ModelTableEntry, opts: SubscriptionCheckOptions = {}): PreflightResult {
  return entry.transport === "process" ? checkSubscription(entry, opts) : checkApiKey(entry, opts.env);
}

export interface GithubTokenCheckOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly home?: string;
}

const GITHUB_TOKEN_REASON = "GITHUB_TOKEN is not set; this capsule's tool-github needs it to launch.";

const GITHUB_TOKEN_HINT =
  "Create a fine-grained token for this repo (Contents and Pull requests: read and write)\n" +
  "at https://github.com/settings/personal-access-tokens/new, or use `gh auth token`\n" +
  "(after `gh auth login`); that one is rotated by gh and can stop working later.\n" +
  "Set it outside Nexus, then press Enter to check again:\n" +
  "  mur config set -g credentials.GITHUB_TOKEN <token>";

/**
 * The value of `credentials.<key>` in `~/.murmur/config.yaml`, or undefined.
 *
 * A minimal line-scan for one nested key under `credentials:` — no YAML library, and
 * this is the only place nexus reads that file at all.
 */
function readCredentialFromConfig(home: string, key: string): string | undefined {
  let text: string;
  try {
    text = fs.readFileSync(path.join(home, ".murmur", "config.yaml"), "utf8");
  } catch {
    return undefined;
  }
  const lines = text.split("\n");
  const credentialsLine = lines.findIndex((line) => /^credentials:\s*$/.test(line));
  if (credentialsLine === -1) return undefined;
  const keyRe = new RegExp(`^ {2}${key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}:\\s*(.*)$`);
  for (let i = credentialsLine + 1; i < lines.length; i++) {
    const line = lines[i];
    if (line.trim() === "") continue;
    if (!/^\s/.test(line)) break; // dedented past the credentials: block
    const match = keyRe.exec(line);
    if (match) return match[1].trim().replace(/^"(.*)"$/, "$1").replace(/^'(.*)'$/, "$1");
  }
  return undefined;
}

interface CredentialCheckOptions extends GithubTokenCheckOptions {
  /** The failure's reason; default names the credential and both places it was looked for. */
  readonly reason?: string;
  /** The failure's hint; default the `mur config set` line for it. */
  readonly hint?: string;
}

/**
 * Whether credential `name` resolves, from `credentials.<name>` in `~/.murmur/config.yaml`
 * or, failing that, the environment — murmur's own resolution order
 * (docs/content/reference/config.md). A blank entry counts as absent, so the environment
 * variable still applies. Never returns the value itself, only whether it is there.
 */
export function checkCredential(name: string, opts: CredentialCheckOptions = {}): PreflightResult {
  const home = opts.home ?? os.homedir();
  const env = opts.env ?? process.env;
  const fromConfig = readCredentialFromConfig(home, name)?.trim();
  const value = fromConfig || env[name]?.trim();
  if (value) return OK;
  return {
    ok: false,
    reason: opts.reason ?? `${name} is set neither as credentials.${name} in ~/.murmur/config.yaml nor in the environment`,
    hint: opts.hint ?? `Set it outside Nexus:  mur config set -g credentials.${name} <value>`,
  };
}

/**
 * Whether `GITHUB_TOKEN` resolves, from `credentials.GITHUB_TOKEN` in
 * `~/.murmur/config.yaml` or, failing that, the environment — the two places
 * `murmur/tool-github`'s `gateway.api_key: ${GITHUB_TOKEN}` interpolation can be
 * satisfied from. Never returns the token value itself, only whether it is there.
 */
export function checkGithubToken(opts: GithubTokenCheckOptions = {}): PreflightResult {
  return checkCredential("GITHUB_TOKEN", { ...opts, reason: GITHUB_TOKEN_REASON, hint: GITHUB_TOKEN_HINT });
}

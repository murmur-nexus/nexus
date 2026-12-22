import { readFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";

import { manifestLogin, type ManifestLogin } from "../../harnessLogins.js";
import { API_MODEL_CHOICES, MODEL_TABLE } from "../../modelTable.js";
import { checkCredential } from "../../preflight.js";
import { manifestArtifactNames, type PreflightProbe } from "../preset/index.js";
// Not from ../readiness/index.js: it loads the gate, which loads this folder.
import { inDoctorFolder, manifestSubject } from "../readiness/capsules.js";
import { runDoctorJson, type DoctorRun } from "../readiness/doctorJson.js";
import { harnessGuidance, harnessState } from "../readiness/logins.js";
import type { RunnableRoster } from "./select.js";
import { readRoster } from "../preset/rosterMembers.js";
import { errorMessage } from "../../util.js";

// A stage's `preflight` probes (preset spec "Run Integrity"): run after the
// claim and before the workspace, so a run that cannot work is never launched.
// Each probe is tried up to PREFLIGHT_ATTEMPTS times; one that never passes
// stalls the card with its reason. Probes check what is outside the capsule —
// the network, the registry, a credential — and never start one; a harness login is
// `mur doctor`'s to judge.

export const PREFLIGHT_ATTEMPTS = 3;
export const PREFLIGHT_RETRY_MS = 2000;
export const PREFLIGHT_TIMEOUT_MS = 5000;
/** How long the `credentials` probe's `mur doctor --json` may take. */
export const PREFLIGHT_DOCTOR_TIMEOUT_MS = 60_000;
export const PREFLIGHT_NETWORK_TARGET = { host: "github.com", port: 443 } as const;
export const PREFLIGHT_REGISTRY_URL = "https://github.com/murmur-nexus/murmur-artifacts";

/** Why `credentials` passes unchecked on a script stage. */
export const SCRIPT_CREDENTIALS_UNCHECKED = "a script stage binds no manifest; the script runs with the daemon's own environment";

/** `unchecked` passes: the probe could not judge this roster, and says why. */
export type ProbeResult = { ok: true } | { ok: false; reason: string } | { ok: "unchecked"; why: string };

/** `roster` is null on a script stage. */
export type PreflightProbeFn = (probe: PreflightProbe, roster: RunnableRoster | null) => Promise<ProbeResult>;

export interface DefaultProbeOptions {
  env?: NodeJS.ProcessEnv;
  /** Where an http manifest's credential is looked up, in `.murmur/config.yaml`. Default `os.homedir()`. */
  home?: string;
  /** The mur asked about a harness login. Default `mur`, the first on `env`'s PATH. */
  mur?: string;
  /** Bound on each network and registry attempt. Default PREFLIGHT_TIMEOUT_MS. */
  timeoutMs?: number;
  /** Resolves once a TCP connection to host:port is open (and closes it). Default a DNS lookup and `net.connect`. */
  connect?: (host: string, port: number, timeoutMs: number) => Promise<void>;
  fetch?: typeof fetch;
}

function errorCode(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code;
  if (typeof code === "string") return code;
  const cause = (err as { cause?: { code?: unknown } } | null)?.cause;
  if (typeof cause?.code === "string") return cause.code;
  if (err instanceof Error) return err.name === "Error" ? err.message : err.name;
  return String(err);
}

function tcpConnect(host: string, port: number, timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host, port });
    const fail = (err: unknown) => {
      socket.destroy();
      reject(err);
    };
    socket.setTimeout(timeoutMs, () => fail(Object.assign(new Error("timed out"), { code: "ETIMEDOUT" })));
    socket.once("error", fail);
    socket.once("connect", () => {
      socket.end();
      socket.destroy();
      resolve();
    });
  });
}

/**
 * What `mur doctor --json` says about the harness of the process manifest `file`. A finding
 * about anything else never fails it: readiness has already held such a capsule.
 */
async function harnessLogin(file: string, login: Exclude<ManifestLogin, { kind: "none" }>, opts: { mur: string; env: NodeJS.ProcessEnv }): Promise<ProbeResult> {
  let run: DoctorRun;
  try {
    run = await inDoctorFolder(manifestSubject(file), (dir) => runDoctorJson(dir, { mur: opts.mur, timeoutMs: PREFLIGHT_DOCTOR_TIMEOUT_MS, env: opts.env }));
  } catch (err) {
    run = { kind: "no-report", reason: `the folder mur doctor --json checks could not be made: ${errorMessage(err)}` };
  }
  if (run.kind === "no-report") return { ok: "unchecked", why: `${file}: the harness login is not checked: ${run.reason}` };
  const state = harnessState(run.report.findings);
  switch (state.kind) {
    case "not-installed":
    case "logged-out":
      return { ok: false, reason: login.kind === "harness" ? harnessGuidance(login.driver, login.login, state).message : `${login.driver ?? file}: ${state.finding.message}` };
    case "not-checked":
      return { ok: "unchecked", why: `${file}: ${state.finding.message}` };
    case "silent":
      if (login.kind === "harness") return { ok: true };
      return login.driver === null
        ? { ok: "unchecked", why: `${file} names no driver, so no login is checked` }
        : { ok: "unchecked", why: `${file} declares ${login.driver}, a driver whose login transit does not know` };
  }
}

/**
 * The probes as built: network to PREFLIGHT_NETWORK_TARGET, registry at PREFLIGHT_REGISTRY_URL,
 * credentials from the manifest's driver. On a process manifest `credentials` asks
 * `mur doctor --json` whether the driver's harness is installed and logged in, and fails only
 * on what it says of that harness (harnessLogin). On an http manifest it checks the API key of
 * the first driver in API_MODEL_CHOICES the manifest lists.
 */
export function defaultProbes(opts: DefaultProbeOptions = {}): PreflightProbeFn {
  const timeoutMs = opts.timeoutMs ?? PREFLIGHT_TIMEOUT_MS;
  const connect = opts.connect ?? tcpConnect;
  const doFetch = opts.fetch ?? fetch;
  const env = opts.env ?? process.env;
  const home = opts.home ?? os.homedir();
  const mur = opts.mur ?? "mur";

  /** The credential `manifest`'s driver needs: its harness login on process transport, else the API key of its http driver. */
  const manifestCredentials = async (manifest: string): Promise<ProbeResult> => {
    let text: string;
    try {
      text = await readFile(manifest, "utf8");
    } catch (err) {
      return { ok: "unchecked", why: `the manifest ${manifest} could not be read (${errorCode(err)})` };
    }
    const login = manifestLogin(text);
    if (login.kind !== "none") return harnessLogin(manifest, login, { mur, env });
    const names = manifestArtifactNames(text);
    const choice = API_MODEL_CHOICES.find((c) => {
      const entry = MODEL_TABLE[c];
      return entry.transport === "http" && names.includes(entry.driverArtifact);
    });
    const entry = choice === undefined ? undefined : MODEL_TABLE[choice];
    if (entry === undefined || entry.transport !== "http") {
      return { ok: "unchecked", why: `${manifest} declares no driver whose credential transit knows` };
    }
    const result = checkCredential(entry.apiKeyVar, { env, home });
    return result.ok ? { ok: true } : { ok: false, reason: result.reason };
  };

  return async (probe, roster) => {
    switch (probe) {
      case "network": {
        const { host, port } = PREFLIGHT_NETWORK_TARGET;
        try {
          await connect(host, port, timeoutMs);
          return { ok: true };
        } catch (err) {
          return { ok: false, reason: `no network: ${host}:${port} could not be reached (${errorCode(err)})` };
        }
      }
      case "registry": {
        const url = PREFLIGHT_REGISTRY_URL;
        try {
          const res = await doFetch(url, { method: "GET", signal: AbortSignal.timeout(timeoutMs) });
          await res.body?.cancel().catch(() => undefined);
          if (res.status < 500) return { ok: true };
          return { ok: false, reason: `registry unreachable: ${url} answered ${res.status}` };
        } catch (err) {
          return { ok: false, reason: `registry unreachable: ${url} did not answer: ${errorCode(err)}` };
        }
      }
      case "credentials": {
        if (roster === null) return { ok: "unchecked", why: SCRIPT_CREDENTIALS_UNCHECKED };
        if (roster.kind === "installed") {
          return { ok: "unchecked", why: `${roster.capsule}@${roster.version} is an installed capsule, and transit reads a credential from a manifest file only` };
        }
        if (roster.kind === "roster") return rosterCredentials(roster.file, manifestCredentials);
        return manifestCredentials(roster.manifest);
      }
    }
  };
}

/**
 * `credentials` for a mur roster: each `source:` member's manifest is probed as a single
 * capsule's is. The first failure fails it; else it passes if any member was checked, and is
 * unchecked otherwise, naming each member it could not judge (an installed member's manifest
 * is inside its artifact).
 */
export async function rosterCredentials(rosterFile: string, probeManifest: (manifest: string) => Promise<ProbeResult>): Promise<ProbeResult> {
  let read;
  try {
    read = readRoster(rosterFile);
  } catch (err) {
    return { ok: "unchecked", why: errorMessage(err) };
  }
  const whys: string[] = [];
  let checked = false;
  for (const member of read.members) {
    if (member.form === "installed") {
      whys.push(`member ${member.name} is the installed capsule ${member.capsule}@${member.version}, and transit reads a credential from a manifest file only`);
      continue;
    }
    const result = await probeManifest(member.manifest);
    if (result.ok === false) return { ok: false, reason: `member ${member.name}: ${result.reason}` };
    if (result.ok === true) checked = true;
    else whys.push(`member ${member.name}: ${result.why}`);
  }
  return checked ? { ok: true } : { ok: "unchecked", why: whys.join("; ") };
}

/** One probe's last result, after up to PREFLIGHT_ATTEMPTS tries. */
export interface ProbeOutcome {
  probe: PreflightProbe;
  result: ProbeResult;
  attempts: number;
}

/** Final results by `preflightKey`, kept for one tick. */
export type PreflightCache = Map<string, Promise<ProbeOutcome>>;

export type PreflightOutcome =
  | { ok: true; unchecked: { probe: PreflightProbe; why: string }[] }
  | { ok: false; probe: PreflightProbe; attempts: number; reason: string };

/** A probe's result depends on the probe alone, except `credentials`, which depends on the roster too. */
function preflightKey(probe: PreflightProbe, roster: RunnableRoster | null): string {
  if (probe !== "credentials") return probe;
  if (roster === null) return "credentials\n";
  switch (roster.kind) {
    case "manifest":
      return `credentials\n${roster.manifest}`;
    case "installed":
      return `credentials\n${roster.capsule}@${roster.version}`;
    case "roster":
      try {
        const members = readRoster(roster.file).members.map((m) => (m.form === "source" ? m.manifest : `${m.capsule}@${m.version}`));
        return `credentials\n${members.join("\n")}`;
      } catch {
        return `credentials\n${roster.dir}`;
      }
  }
}

async function attempt(probe: PreflightProbe, roster: RunnableRoster | null, fn: PreflightProbeFn, sleep: (ms: number) => Promise<void>): Promise<ProbeOutcome> {
  // A script stage binds no manifest, so there is no credential to read: unchecked, without asking the probe.
  if (probe === "credentials" && roster === null) return { probe, result: { ok: "unchecked", why: SCRIPT_CREDENTIALS_UNCHECKED }, attempts: 1 };
  let result: ProbeResult = { ok: false, reason: "not tried" };
  for (let n = 1; n <= PREFLIGHT_ATTEMPTS; n++) {
    if (n > 1) await sleep(PREFLIGHT_RETRY_MS);
    try {
      result = await fn(probe, roster);
    } catch (err) {
      result = { ok: false, reason: errorMessage(err) };
    }
    if (result.ok !== false) return { probe, result, attempts: n };
  }
  return { probe, result, attempts: PREFLIGHT_ATTEMPTS };
}

/** Runs `probes` in order, each from `cache` when this tick already ran it; stops at the first that never passed. */
export async function runPreflight(input: {
  probes: readonly PreflightProbe[];
  /** Null on a script stage. */
  roster: RunnableRoster | null;
  probe: PreflightProbeFn;
  sleep: (ms: number) => Promise<void>;
  cache: PreflightCache;
}): Promise<PreflightOutcome> {
  const unchecked: { probe: PreflightProbe; why: string }[] = [];
  for (const probe of input.probes) {
    const key = preflightKey(probe, input.roster);
    let outcome = input.cache.get(key);
    if (outcome === undefined) {
      outcome = attempt(probe, input.roster, input.probe, input.sleep);
      input.cache.set(key, outcome);
    }
    const { result, attempts } = await outcome;
    if (result.ok === false) return { ok: false, probe, attempts, reason: result.reason };
    if (result.ok === "unchecked") unchecked.push({ probe, why: result.why });
  }
  return { ok: true, unchecked };
}

/** The stall reason of a probe that never passed. */
export function preflightStallReason(outcome: Extract<PreflightOutcome, { ok: false }>): string {
  return `preflight ${outcome.probe} failed after ${outcome.attempts} attempts: ${outcome.reason}`;
}

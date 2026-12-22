// What `mur doctor`'s findings say about the harness a process manifest's driver runs,
// and Transit's own findings added after them: what to do about a harness mur reports
// missing or logged out, or that nothing checked the login of a driver Transit does not
// know. Nexus checks no login itself, and its findings carry the `nexus-login` codes, so
// nobody takes them for mur's.

import { readFileSync } from "node:fs";
import path from "node:path";

import { manifestLogin, type HarnessLogin } from "../../harnessLogins.js";
import { readRoster } from "../preset/rosterMembers.js";
import { shownPath, type BoundCapsule } from "./capsules.js";
import type { DoctorFinding } from "./doctorJson.js";

/** An error: mur reports the harness the capsule's driver runs not installed or not logged in. */
export const NEXUS_LOGIN_MISSING = "nexus-login";
/** A warning: a process driver whose login Transit does not know and mur said nothing about. */
export const NEXUS_LOGIN_UNCHECKED = "nexus-login-unchecked";
/** The `block` of both. */
export const LOGIN_BLOCK = "login";

/** `F` is the finding as the caller has it: mur doctor's, or one the board recorded. */
export type HarnessState<F = DoctorFinding> =
  | { kind: "not-installed"; finding: F }
  | { kind: "logged-out"; finding: F }
  | { kind: "not-checked"; finding: F }
  | { kind: "silent" };
export type HarnessProblem = Extract<HarnessState, { kind: "not-installed" | "logged-out" }>;

/** mur doctor's codes about a harness, the one that decides first. */
const HARNESS_CODES = [
  ["E-RUN-006", "not-installed"],
  ["E-RUN-064", "logged-out"],
  ["W-RUN-013", "not-checked"],
] as const;

/**
 * What mur's findings say about the capsule's one harness. Read by code alone: a capsule
 * has one process driver, and `inference.command` can make a finding's subject any binary.
 */
export function harnessState<F extends Pick<DoctorFinding, "code">>(findings: readonly F[]): HarnessState<F> {
  for (const [code, kind] of HARNESS_CODES) {
    const finding = findings.find((f) => f.code === code);
    if (finding !== undefined) return { kind, finding };
  }
  return { kind: "silent" };
}

/** Nexus's words for a problem with a harness it knows. `driver` is as the manifest declares it. */
export function harnessGuidance(driver: string, login: HarnessLogin, problem: HarnessProblem): { message: string; fix: string } {
  const who = `${login.label} (${driver})`;
  if (problem.kind === "not-installed") {
    return {
      message: `${who}: \`${problem.finding.subject ?? login.harnessBinary}\` is not installed, so there is no harness to drive`,
      fix: `install ${login.label} so \`${login.harnessBinary}\` is on PATH, then run \`${login.loginCommand}\``,
    };
  }
  const token = login.setupToken;
  const orToken =
    token === null
      ? ""
      : `, or run \`${token.command}\`, export the token it prints as ${token.variable} where transit runs, and list the name ${token.variable} in the manifest's capabilities.env.allow`;
  return {
    message: `${who}: not logged in as the user transit runs as; run \`${login.loginCommand}\`${orToken}`,
    // A bare command: `target provision` hands it over as the one to run.
    fix: login.loginCommand,
  };
}

/**
 * Transit's own login findings for one bound capsule, given mur's: for a manifest, its
 * driver's; for a mur roster, each `source:` member's, each message prefixed
 * `member <name> (<manifest>): `. [] for an installed capsule and for a manifest or roster
 * that cannot be read (mur's doctor reports it). `projectDir` shortens a member's manifest path.
 */
export function loginFindings(capsule: BoundCapsule, findings: readonly DoctorFinding[], projectDir?: string): DoctorFinding[] {
  if (capsule.path === null) return [];
  if (capsule.kind === "manifest") return manifestLoginFindings(capsule.path, findings);
  if (capsule.kind !== "roster") return [];
  let read;
  try {
    read = readRoster(path.join(capsule.path, "roster.yaml"));
  } catch {
    return [];
  }
  return read.members.flatMap((m) => {
    if (m.form !== "source") return [];
    const shown = projectDir === undefined ? m.manifest : shownPath(m.manifest, projectDir);
    return manifestLoginFindings(m.manifest, findings).map((f) => ({ ...f, message: `member ${m.name} (${shown}): ${f.message}` }));
  });
}

function manifestLoginFindings(manifest: string, findings: readonly DoctorFinding[]): DoctorFinding[] {
  let text: string;
  try {
    text = readFileSync(manifest, "utf8");
  } catch {
    // mur's doctor reports a manifest it cannot read.
    return [];
  }
  const login = manifestLogin(text);
  if (login.kind === "none") return [];
  const state = harnessState(findings);
  if (login.kind === "unknown") {
    if (state.kind !== "silent") return [];
    const { driver } = login;
    return [
      {
        severity: "warning",
        code: NEXUS_LOGIN_UNCHECKED,
        block: LOGIN_BLOCK,
        subject: driver,
        message: driver === null ? "the manifest names no driver, so no login is checked" : `transit knows no login for ${driver}, so it is not checked`,
        fix: driver === null ? "name the driver in inference.driver.artifact" : `check that the harness ${driver} drives is logged in as the user transit runs as`,
      },
    ];
  }
  if (state.kind === "silent" || state.kind === "not-checked") return [];
  return [
    {
      severity: "error",
      code: NEXUS_LOGIN_MISSING,
      block: LOGIN_BLOCK,
      subject: login.login.harnessName,
      ...harnessGuidance(login.driver, login.login, state),
    },
  ];
}

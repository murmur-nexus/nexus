import { execFile } from "node:child_process";

import { checkMurCommands, MurBinaryNotFoundError } from "murmur-sdk-ts";
import { murCannotListLines } from "./murCannotList.js";
import { parseMurDiagnostics } from "./murDiagnostics.js";
import { errorMessage } from "./util.js";

// ── Stopping a whole team, through `mur stop <frm_id>` ──────────────────────
//
// Ending a team is murmur's own logic — its launcher, its members' lifelines, members
// started by hand and the grace each is given — so nexus runs `mur stop` rather than
// re-implementing it, and reports what mur said in its own words around mur's lines.

export interface FormationStopReport {
  /** True only when `mur stop` exited 0. */
  readonly stopped: boolean;
  readonly lines: readonly string[];
  /** True only when `mur stop` exited non-zero with E-RUN-022: no member of the team is running. */
  readonly notRunning?: boolean;
}

type MurStopOutcome =
  | { kind: "ran"; code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }
  | { kind: "cannot-run"; error: unknown }; // MurBinaryNotFoundError

// CSI and OSC sequences, and the two-byte escapes: nothing mur prints is drawn as it came.
const ESCAPES = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g;

function cleanLines(text: string): string[] {
  return text
    .replace(ESCAPES, "")
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line.trim() !== "");
}

/** What the screen shows for one `mur stop <formationId>`. Pure. */
export function formationStopReport(formationId: string, outcome: MurStopOutcome): FormationStopReport {
  if (outcome.kind === "cannot-run") {
    const rerun = `nexus --formation ${formationId}`;
    const why = murCannotListLines(outcome.error, rerun) ?? [
      `The mur on $PATH could not be run: ${errorMessage(outcome.error)}`.replace(
        ESCAPES,
        "",
      ),
    ];
    return {
      stopped: false,
      lines: [`Nexus cannot stop team ${formationId}: it stops a team with mur stop, and cannot use the mur on $PATH.`, ...why],
    };
  }

  const said = cleanLines(outcome.stdout).map((line) => `  ${line}`);
  if (outcome.code === 0) {
    return { stopped: true, lines: [`mur stop ended team ${formationId}. It said:`, ...said] };
  }

  const how =
    outcome.signal !== null
      ? `killed by ${outcome.signal}`
      : outcome.code === null
        ? "no exit status"
        : `exit ${outcome.code}`;
  const stderr = outcome.stderr.replace(ESCAPES, "");
  const parsed = parseMurDiagnostics(stderr);
  const diagnostics = parsed.flatMap((d) => [
    `  ${d.code}: ${d.message}`,
    ...(d.hint === undefined ? [] : [`  hint: ${d.hint}`]),
  ]);
  const firstStderr = cleanLines(stderr)[0];
  const errors = diagnostics.length > 0 ? diagnostics : firstStderr === undefined ? [] : [`  ${firstStderr.trim()}`];
  return {
    stopped: false,
    lines: [`mur stop could not end team ${formationId} (${how}). It said:`, ...said, ...errors],
    ...(outcome.code !== null && parsed.some((d) => d.code === "E-RUN-022") ? { notRunning: true } : {}),
  };
}

function runMurStop(binary: string, formationId: string): Promise<MurStopOutcome> {
  return new Promise((resolve) => {
    try {
      // No timeout: a stop cut off half-way would leave the team half-ended.
      execFile(binary, ["stop", formationId], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
        if (err === null) {
          resolve({ kind: "ran", code: 0, signal: null, stdout, stderr });
          return;
        }
        const code = (err as NodeJS.ErrnoException).code;
        if (code === "ENOENT" || code === "EACCES") {
          resolve({ kind: "cannot-run", error: new MurBinaryNotFoundError(binary) });
          return;
        }
        resolve({
          kind: "ran",
          code: typeof err.code === "number" ? err.code : null,
          signal: (err.signal) ?? null,
          stdout: stdout ?? "",
          stderr: stderr ?? "",
        });
      });
    } catch (error) {
      resolve({ kind: "cannot-run", error });
    }
  });
}

/**
 * Runs exactly `<mur> stop <formationId>`, where `<mur>` is `murBinary` or the first
 * `mur` on $PATH, and reports what it said. Never rejects, and never times the stop out:
 * the members its launcher started wind down within some 40 seconds, and a member
 * started by hand is stopped on its own after that, which can take longer.
 *
 * No command is looked up first: `mur stop` prints text for people, so `mur version
 * --json` lists no key for it. The team was listed by `mur ps --json`, which the SDK
 * checked, and a `mur` that cannot stop a team says so itself.
 */
export async function stopFormation(formationId: string, opts: { murBinary?: string } = {}): Promise<FormationStopReport> {
  let binary: string;
  try {
    binary = checkMurCommands([], opts.murBinary);
  } catch (error) {
    return formationStopReport(formationId, { kind: "cannot-run", error });
  }
  return formationStopReport(formationId, await runMurStop(binary, formationId));
}

// The question, the notice and the stopping line are pure words the member list draws.
export { nothingToStopNotice, stopConfirmLine, stoppingLine } from "./formationView.js";

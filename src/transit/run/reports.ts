import {
  CapsuleReportError,
  MurBinaryNotFoundError,
  MurCommandNotServedError,
  readCapsuleReport,
  resolveReportStore,
  type CapsuleReport,
  type CapsuleReportErrorReason,
} from "murmur-sdk-ts";

import { murCannotListLines } from "../../murCannotList.js";
import { rosterEntryMember } from "./launcher.js";
import type { RunnableRoster } from "./select.js";
import { errorMessage } from "../../util.js";

// Where a run's task report is, and what it says (ADR 0015). The report is the
// capsule's own: tool-report files it under the store mur names for the capsule,
// keyed by the session id transit launched. That capsule is the manifest, the
// installed capsule, or for a mur roster the member marked `entry: true`: a
// `source:` lead by its own manifest, an installed lead scoped to the roster's
// directory, which mur takes as the formation's project directory. Transit reads a report by the launched session id
// only and never takes a session id from a report file.

/**
 * A report store directory, or why the run's report cannot be found. `murRefusal`, when the
 * SDK would not ask the mur at all (no mur, or one that does not serve
 * `mur run --explain-scope --json` at the schema the SDK reads), is nexus's one-line account
 * of that mur: the first line of murCannotListLines.
 */
export type ReportLocation = { stateDir: string } | { problem: string; murRefusal?: string };

export type ReportRead =
  | { state: "concluded" | "progress-only" | "never-reported"; report: CapsuleReport }
  | { state: "no-store"; problem: string; murRefusal?: string }
  | { state: "refused"; reason: CapsuleReportErrorReason | "error"; message: string; path: string | null };

export interface RunReportReader {
  /**
   * Where the run's report store is: the one mur names for the manifest, the installed
   * capsule, or a mur roster's entry member. `projectDir` is the run's workspace, the same
   * `--workdir` its launch gets; only an installed capsule's lookup uses it, and a mur roster's
   * lookup uses the roster's directory instead. Never rejects.
   */
  locate(roster: RunnableRoster, projectDir: string | null): Promise<ReportLocation>;
  /** What session `sessionId` filed at `location`. Never rejects. */
  read(location: ReportLocation, sessionId: string): Promise<ReportRead>;
}

function message(err: unknown): string {
  return errorMessage(err);
}

/** The RunReportReader over murmur-sdk-ts: `mur run --explain-scope --json` to locate, one file read to read. */
export function sdkReportReader(opts: { murBinary?: string } = {}): RunReportReader {
  return {
    async locate(roster, projectDir) {
      const murBinary = opts.murBinary === undefined ? {} : { murBinary: opts.murBinary };
      try {
        if (roster.kind === "roster") {
          const entry = rosterEntryMember(roster.file);
          const store =
            entry.form === "source"
              ? await resolveReportStore(entry.manifest, murBinary)
              : await resolveReportStore({ name: entry.capsule, version: entry.version }, { projectDir: roster.dir, ...murBinary });
          return { stateDir: store.stateDir };
        }
        const store =
          roster.kind === "installed"
            ? await resolveReportStore(
                { name: roster.capsule, version: roster.version },
                { ...(projectDir === null ? {} : { projectDir }), ...murBinary },
              )
            : await resolveReportStore(roster.manifest, murBinary);
        return { stateDir: store.stateDir };
      } catch (err) {
        if (err instanceof MurCommandNotServedError || err instanceof MurBinaryNotFoundError) {
          const murRefusal = murCannotListLines(err, "nexus transit daemon")?.[0];
          if (murRefusal !== undefined) return { problem: message(err), murRefusal };
        }
        return { problem: message(err) };
      }
    },
    async read(location, sessionId) {
      if ("problem" in location) {
        return location.murRefusal === undefined
          ? { state: "no-store", problem: location.problem }
          : { state: "no-store", problem: location.problem, murRefusal: location.murRefusal };
      }
      try {
        const report = await readCapsuleReport({ stateDir: location.stateDir }, sessionId);
        return { state: report.state, report };
      } catch (err) {
        if (err instanceof CapsuleReportError) return { state: "refused", reason: err.reason, message: err.message, path: err.path };
        return { state: "refused", reason: "error", message: message(err), path: null };
      }
    },
  };
}

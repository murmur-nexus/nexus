// Task report files on disk for the tick engine's tests, read back through the
// SDK's own reader: a temp report store, and a RunReportReader that locates
// every run's report there without running mur.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { sdkReportReader, type RunReportReader } from "../../src/transit/run/index.js";

/** The fields of a tool-report v1 file, as tool-report writes them. Any left out are filled in by `reportFile`. */
export interface ReportFileFields {
  report_version?: number;
  capsule?: string;
  session_id?: string;
  concluded?: boolean;
  outcome?: "success" | "rejected" | "blocked" | "failed" | null;
  summary?: string | null;
  deliverables?: { name: string; kind: string; uri: string }[];
  notes_for?: { stage: string; body: string }[];
  reported_at?: string | null;
  revision?: number;
  superseded?: object[];
  superseded_count?: number;
  progress?: { at: string; note: string }[];
  progress_count?: number;
}

/**
 * A valid v1 report body. With an `outcome` it is concluded (revision 1, reported now unless
 * given); without one it holds progress only. `session_id` is left out when `sessionId` is
 * null, for the stub mur to fill in with the run's own.
 */
export function reportFile(sessionId: string | null, fields: ReportFileFields = {}): Record<string, unknown> {
  const concluded = fields.concluded ?? (fields.outcome !== undefined && fields.outcome !== null);
  const progress = fields.progress ?? [];
  const body: Record<string, unknown> = {
    report_version: 1,
    capsule: "local/stub-agent",
    ...(sessionId === null ? {} : { session_id: sessionId }),
    concluded,
    outcome: concluded ? fields.outcome : null,
    summary: concluded ? (fields.summary ?? "") : null,
    deliverables: [],
    notes_for: [],
    reported_at: concluded ? new Date().toISOString() : null,
    revision: concluded ? 1 : 0,
    superseded: [],
    superseded_count: 0,
    progress,
    progress_count: progress.length,
  };
  for (const [key, value] of Object.entries(fields)) if (value !== undefined && key !== "concluded") body[key] = value;
  return body;
}

export interface ReportStoreFixture {
  /** The store directory; reports go in `<stateDir>/reports/<sessionId>.json`. */
  stateDir: string;
  /** Locates every roster's store at `stateDir`; reads through `sdkReportReader().read`. */
  reader: RunReportReader;
  /** Writes a valid v1 report for `sessionId` from `fields`. */
  write(sessionId: string, fields: ReportFileFields): string;
  /** Writes `text` verbatim as `sessionId`'s report file. */
  writeRaw(sessionId: string, text: string): string;
}

export function makeReportStore(): ReportStoreFixture {
  const stateDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-transit-reports-")));
  const sdk = sdkReportReader();
  const writeRaw = (sessionId: string, text: string): string => {
    const file = path.join(stateDir, "reports", `${sessionId}.json`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
    return file;
  };
  return {
    stateDir,
    reader: {
      locate: async () => ({ stateDir }),
      read: (location, sessionId) => sdk.read(location, sessionId),
    },
    write: (sessionId, fields) => writeRaw(sessionId, JSON.stringify(reportFile(sessionId, fields), null, 2)),
    writeRaw,
  };
}

/** No run has a report store: every run is judged by its exit code, as before reports were read. */
export const NO_REPORT_STORE: RunReportReader = {
  locate: async () => ({ problem: "no report store in this test" }),
  read: (location, sessionId) => sdkReportReader().read(location, sessionId),
};

/** Every preflight probe passes at once. */
export const PASSING_PREFLIGHT = async () => ({ ok: true }) as const;

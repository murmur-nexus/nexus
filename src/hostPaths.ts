import { execFile } from "node:child_process";
import path from "node:path";

import { checkMurCommands } from "murmur-sdk-ts";

import { sanitizeWireText } from "./handoffs.js";
import { errorMessage, isRecord } from "./util.js";

// ── The host folders murmur's global config lends a launch ─────────────────────
//
// An operator lends contained capsules host folders in murmur's own global config,
// `host_paths:` in `~/.murmur/config.yaml`, and only there. Nexus never adds, removes
// or widens one: it asks `mur run --explain-scope --json` which ones a launch gets and
// shows them. Murmur expands each `~/…` entry against the HOME nexus runs under, which
// is the real one.
//
// The command is run directly rather than through murmur-sdk-ts's commands-map check,
// so the schema that map gives it is not checked here: only the one documented key,
// `host_paths`, is read, and a report without it lends nothing. The binary is still
// resolved through the SDK.

/** One element of the `host_paths` array `mur run --explain-scope --json` prints. */
export interface ReportedHostPath {
  /** The directory the entry resolved to. */
  readonly path: string;
  /** The entry's `path` as the operator wrote it: `~/…`, `~`, or absolute. */
  readonly declared: string;
  readonly access: "read" | "read-write";
  /** How murmur makes it reachable: `landlock`, `bind` or `none`. */
  readonly mechanism: string;
  /** The credential locations it reaches, joined with `, `, or null. */
  readonly credentialLocation: string | null;
}

export type HostPathReport =
  | { readonly kind: "reported"; readonly paths: readonly ReportedHostPath[] }
  | { readonly kind: "unavailable"; readonly reason: string };

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value !== "";
}

/**
 * The host paths in a parsed explain-scope report. A report without the key comes from
 * a `mur` that has no host paths, and lends nothing.
 */
export function parseHostPaths(scope: unknown): HostPathReport {
  if (!isRecord(scope)) return { kind: "unavailable", reason: "mur's scope report is not a JSON object" };
  if (!("host_paths" in scope)) return { kind: "reported", paths: [] };
  const rows = scope.host_paths;
  if (!Array.isArray(rows)) return { kind: "unavailable", reason: "host_paths in mur's scope report is not a list" };
  const paths: ReportedHostPath[] = [];
  for (const [index, row] of rows.entries()) {
    const bad = (what: string): HostPathReport => ({
      kind: "unavailable",
      reason: `host_paths[${index}] in mur's scope report ${what}`,
    });
    if (!isRecord(row)) return bad("is not an object");
    if (!isNonEmptyString(row.path)) return bad("has no path");
    if (!isNonEmptyString(row.declared)) return bad("has no declared path");
    if (row.access !== "read" && row.access !== "read-write") return bad("has an access other than read or read-write");
    if (typeof row.mechanism !== "string") return bad("has no mechanism");
    if (row.credential_location !== null && typeof row.credential_location !== "string") {
      return bad("has a credential_location that is neither text nor null");
    }
    paths.push({
      path: row.path,
      declared: row.declared,
      access: row.access,
      mechanism: row.mechanism,
      credentialLocation: row.credential_location,
    });
  }
  return { kind: "reported", paths };
}

interface ReadHostPathsOptions {
  /** The manifest the launch will get; resolved against `cwd` to an absolute path for `--manifest=`. */
  manifestPath: string;
  /** Passed as `--workdir=` only when set, as the launch passes it. */
  workdir?: string;
  /** Default `process.cwd()`, the folder the launch runs `mur` from. */
  cwd?: string;
  /** Default `process.env`. */
  env?: NodeJS.ProcessEnv;
  /** Default: `mur` on `$PATH`, resolved by murmur-sdk-ts. */
  murBinary?: string;
  /** Default 30 s. */
  timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 30_000;
const COMMAND = "mur run --explain-scope --json";

/** Asks `mur` which host paths a launch of `manifestPath` gets. Never rejects. */
export async function readReportedHostPaths(opts: ReadHostPathsOptions): Promise<HostPathReport> {
  let binary: string;
  try {
    binary = checkMurCommands([], opts.murBinary);
  } catch (err) {
    return { kind: "unavailable", reason: sanitizeWireText(errorMessage(err)) };
  }
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const cwd = opts.cwd ?? process.cwd();
  const args = [
    "run",
    "--explain-scope",
    "--json",
    // A relative manifest names one in the folder mur runs from, as it would for mur.
    `--manifest=${path.resolve(cwd, opts.manifestPath)}`,
    ...(opts.workdir ? [`--workdir=${opts.workdir}`] : []),
  ];
  return new Promise<HostPathReport>((resolve) => {
    try {
      execFile(
        binary,
        args,
        {
          encoding: "utf8",
          maxBuffer: 16 * 1024 * 1024,
          cwd,
          env: opts.env ?? process.env,
          timeout: timeoutMs,
        },
        (err, stdout, stderr) => {
          const said = sanitizeWireText(stderr ?? "");
          if (err) {
            const failure = err as NodeJS.ErrnoException & { killed?: boolean; code?: unknown; signal?: unknown };
            const how = failure.killed
              ? `timed out after ${Math.round(timeoutMs / 1000)} s`
              : typeof failure.code === "number"
                ? `exited ${failure.code}`
                : typeof failure.signal === "string"
                  ? `was stopped by ${failure.signal}`
                  : `could not run: ${failure.message}`;
            resolve({ kind: "unavailable", reason: `${COMMAND} ${how}${said ? `: ${said}` : ""}` });
            return;
          }
          let parsed: unknown;
          try {
            parsed = JSON.parse(stdout);
          } catch {
            resolve({ kind: "unavailable", reason: `${COMMAND} printed something other than one JSON object` });
            return;
          }
          resolve(parseHostPaths(parsed));
        },
      );
    } catch (err) {
      resolve({ kind: "unavailable", reason: `${COMMAND} could not run: ${errorMessage(err)}` });
    }
  });
}

// Control characters out of a path before it is drawn; the path itself is never changed.
function printable(text: string): string {
  return text.replace(/[\x00-\x1f\x7f-\x9f]/g, "");
}

/** The header's host-paths line, in murmur's order and with murmur's resolved paths; undefined for none. */
export function formatHostPathsLine(paths: readonly ReportedHostPath[]): string | undefined {
  if (paths.length === 0) return undefined;
  return `host paths: ${paths.map((p) => `${printable(p.path)} (${p.access})`).join(", ")}`;
}

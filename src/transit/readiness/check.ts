// Readiness: `mur doctor --json` once for each capsule the preset binds, from the
// folder that capsule runs from, on this host. Doctor's verdict is final, its findings
// are kept verbatim and first, and every address that runs the capsule carries them.
// Transit adds its own login findings after them (logins.ts), which never change the
// verdict: what to do about a harness doctor reports missing or logged out, and a
// warning for a driver whose login Transit does not know and doctor said nothing about.
// Those carry the `nexus-login` codes, so nobody mistakes them for mur's. A doctor that
// gives no document leaves its capsule unchecked, held like a refused one. Only a mur
// that cannot run capsule stages at all (checkPresetMur) is a verdict on every stage,
// and then there is no login finding.

import type { Preset } from "../preset/index.js";
import { checkPresetMur, type MurCheck } from "../run/murCheck.js";
import { boundCapsules, inDoctorFolder, type BoundCapsule } from "./capsules.js";
import { runDoctorJson, type DoctorCgroupHost, type DoctorFinding, type DoctorProgram, type DoctorRun } from "./doctorJson.js";
import { loginFindings } from "./logins.js";
import { errorMessage } from "../../util.js";

/** How long one `mur doctor --json` may take. */
export const READINESS_DOCTOR_TIMEOUT_MS = 60_000;
/** How many `mur doctor --json` run at once. */
export const READINESS_CONCURRENCY = 4;

export type ReadinessVerdict = "ready" | "refused" | "unchecked";

export interface CapsuleReadiness {
  capsule: BoundCapsule;
  verdict: ReadinessVerdict;
  /** Doctor's errors, in its order, then Transit's login errors; empty when ready. */
  errors: DoctorFinding[];
  /** Doctor's warnings, in its order, then Transit's login warnings. */
  warnings: DoctorFinding[];
  /** Why doctor gave no document, for unchecked; else null. */
  reason: string | null;
  /** The document's `cgroup_host`; null when unchecked or absent. */
  cgroupHost?: DoctorCgroupHost | null;
  /** The document's `programs.probed`; null when unchecked, or not asked for with `programs`. */
  programs?: DoctorProgram[] | null;
}

/** One stage or track's verdict: its capsule's. */
export interface AddressReadiness {
  address: string;
  stage: string;
  track: string | null;
  capsule: BoundCapsule;
  verdict: ReadinessVerdict;
  errors: DoctorFinding[];
  warnings: DoctorFinding[];
  reason: string | null;
}

export type ReadinessReport =
  /** The mur cannot run capsule stages at all; `lines` is the whole refusal. */
  | { kind: "mur-refused"; lines: string[] }
  | {
      kind: "checked";
      host: string;
      /** Null when the preset binds no capsule (no mur was run). */
      mur: string | null;
      murVersion: string | null;
      capsules: CapsuleReadiness[];
      /** In preset order. */
      addresses: AddressReadiness[];
    };

export interface ReadinessCheckOptions {
  projectDir: string;
  /** The command the user ran, for a refusal's words. */
  rerun: string;
  /** The host name the verdicts are recorded under. */
  host: string;
  deps?: {
    murCheck?: (preset: Preset) => Promise<MurCheck>;
    /** `mur doctor --json` in `dir` (with `--programs` when `programs`). Default `runDoctorJson(dir, { mur, timeoutMs, programs })`. */
    doctor?: (dir: string, mur: string, opts: { programs: boolean }) => Promise<DoctorRun>;
  };
  /** Default READINESS_DOCTOR_TIMEOUT_MS. */
  timeoutMs?: number;
  /** Default READINESS_CONCURRENCY. */
  concurrency?: number;
  /** Run `mur doctor --json --programs`, so each report carries `programs`. Default false. */
  programs?: boolean;
}

function message(err: unknown): string {
  return errorMessage(err);
}

/** Each of `items` through `fn`, at most `limit` at once; results in input order. */
async function pooled<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(Math.max(1, limit), items.length) }, worker));
  return out;
}

function verdictOf(capsule: BoundCapsule, run: DoctorRun): CapsuleReadiness {
  if (run.kind === "no-report") return { capsule, verdict: "unchecked", errors: [], warnings: [], reason: run.reason, cgroupHost: null, programs: null };
  const errors = run.report.findings.filter((f) => f.severity === "error");
  const warnings = run.report.findings.filter((f) => f.severity === "warning");
  return {
    capsule,
    verdict: run.report.verdict,
    errors: run.report.verdict === "refused" ? errors : [],
    warnings,
    reason: null,
    cgroupHost: run.report.cgroupHost ?? null,
    programs: run.report.programs ?? null,
  };
}

/** `result` with Transit's login findings added after doctor's; the verdict stays doctor's. */
function withLogins(result: CapsuleReadiness, projectDir: string): CapsuleReadiness {
  const found = loginFindings(result.capsule, [...result.errors, ...result.warnings], projectDir);
  if (found.length === 0) return result;
  return {
    ...result,
    errors: [...result.errors, ...found.filter((f) => f.severity === "error")],
    warnings: [...result.warnings, ...found.filter((f) => f.severity === "warning")],
  };
}

/** Readiness of every capsule `preset` binds, on this host. Rejects only on an error that is not a verdict. */
export async function checkReadiness(preset: Preset, opts: ReadinessCheckOptions): Promise<ReadinessReport> {
  const murCheck = opts.deps?.murCheck ?? ((p: Preset) => checkPresetMur(p, { rerun: opts.rerun }));
  const mur = await murCheck(preset);
  if (!mur.ok) return { kind: "mur-refused", lines: mur.lines };
  const capsules = boundCapsules(preset, opts.projectDir);
  if (capsules.length === 0 || mur.mur === null) {
    return { kind: "checked", host: opts.host, mur: null, murVersion: null, capsules: [], addresses: [] };
  }
  const binary = mur.mur;
  const timeoutMs = opts.timeoutMs ?? READINESS_DOCTOR_TIMEOUT_MS;
  const programs = opts.programs === true;
  const doctor = opts.deps?.doctor ?? ((dir: string, m: string) => runDoctorJson(dir, { mur: m, timeoutMs, programs }));
  const results = await pooled(capsules, opts.concurrency ?? READINESS_CONCURRENCY, async (capsule) => {
    let run: DoctorRun;
    try {
      run = await inDoctorFolder(capsule, (dir) => doctor(dir, binary, { programs }));
    } catch (err) {
      run = { kind: "no-report", reason: `the folder mur doctor --json checks could not be made: ${message(err)}` };
    }
    return withLogins(verdictOf(capsule, run), opts.projectDir);
  });
  const addresses: AddressReadiness[] = [];
  for (const result of results) {
    for (const at of result.capsule.addresses) {
      addresses.push({ ...at, capsule: result.capsule, verdict: result.verdict, errors: result.errors, warnings: result.warnings, reason: result.reason });
    }
  }
  // Preset order: the order the stages and tracks are written in.
  const order = new Map<string, number>();
  for (const stage of preset.stages) {
    if (stage.work.kind === "single") order.set(stage.name, order.size);
    else if (stage.work.kind === "tracks") for (const track of stage.work.tracks) order.set(track.address, order.size);
  }
  addresses.sort((a, b) => (order.get(a.address) ?? 0) - (order.get(b.address) ?? 0));
  return { kind: "checked", host: opts.host, mur: binary, murVersion: mur.murVersion, capsules: results, addresses };
}

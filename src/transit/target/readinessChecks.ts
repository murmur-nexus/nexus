// Readiness as `target provision` reports it: what `mur doctor --json` found for each
// capsule the preset binds, verbatim, Transit's own login findings after them (the
// `nexus-login` codes), plus the two host keys a newer mur adds. Every failed check
// becomes a hand-over item whose command is its fix, so a logged-out harness gives two:
// mur's, and Transit's with the login command. A failed check never fails the board.

import type { ReadinessReport } from "../readiness/index.js";
import type { DoctorFinding } from "../readiness/index.js";
import type { HandOverItem, TargetCheck, TargetReadiness } from "./document.js";

/** Mur prints `""` for a fix it does not have, which is no command. */
function fixOrNull(fix: string | null): string | null {
  return fix === null || fix.trim() === "" ? null : fix;
}

function check(capsule: string, f: DoctorFinding): TargetCheck {
  return { capsule, code: f.code, block: f.block, subject: f.subject, message: f.message, fix: fixOrNull(f.fix) };
}

/** A failed check with no fix: a capsule (or the host, `capsule` null) that could not be checked. */
export function readinessCheckFor(capsule: string | null, code: string, message: string): TargetCheck {
  return { capsule, code, block: null, subject: null, message, fix: null };
}

/** The readiness part of a provision document, and one `readiness` hand-over item per failed check. */
export function targetReadiness(report: ReadinessReport, opts: { host: string }): { readiness: TargetReadiness; handOver: HandOverItem[] } {
  const failed: TargetCheck[] = [];
  const warnings: TargetCheck[] = [];
  let cgroup: TargetReadiness["cgroup"] = null;
  if (report.kind === "mur-refused") {
    failed.push({ capsule: null, code: "mur", block: null, subject: null, message: report.lines.join(" "), fix: null });
  } else {
    for (const c of report.capsules) {
      const label = c.capsule.label;
      if (c.verdict === "unchecked") {
        failed.push({ capsule: label, code: "unchecked", block: null, subject: null, message: c.reason ?? "mur doctor --json gave no document", fix: null });
        continue;
      }
      for (const f of c.errors) failed.push(check(label, f));
      for (const f of c.warnings) warnings.push(check(label, f));
      if (cgroup === null && c.cgroupHost != null) cgroup = { ...c.cgroupHost };
      for (const p of c.programs ?? []) {
        if (!p.inShellAllow || p.status === "runs") continue;
        const message = p.reason ?? `${p.program} is ${p.status}`;
        failed.push({ capsule: label, code: "program", block: "programs", subject: p.program, message, fix: fixOrNull(p.grant) });
      }
    }
    // The host's cgroups are one fact, whichever capsule's document carried it.
    if (cgroup !== null && !cgroup.ready) {
      failed.push({
        capsule: null,
        code: "cgroup_host",
        block: "cgroup",
        subject: null,
        message: cgroup.cause ?? "this host cannot give capsule runs their own cgroups",
        fix: fixOrNull(cgroup.fix),
      });
    }
  }
  const handOver: HandOverItem[] = [];
  const seen = new Set<string>();
  for (const f of failed) {
    const key = `${f.code}\0${f.subject ?? ""}\0${f.fix ?? f.message}`;
    if (seen.has(key)) continue;
    seen.add(key);
    handOver.push({
      kind: "readiness",
      code: f.code,
      subject: f.subject,
      why: f.capsule === null ? f.message : `${f.capsule}: ${f.message}`,
      command: f.fix,
      runOn: opts.host,
    });
  }
  return {
    readiness: { checked: report.kind === "checked", verdict: failed.length === 0 ? "ready" : "refused", failed, warnings, cgroup },
    handOver,
  };
}

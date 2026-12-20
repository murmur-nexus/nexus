// Which capsule installs a repeat `target provision` or a `target set` runs again, and running them. An install
// is unfinished when its own command did not finish the last time provision ran it (the
// record's `unfinishedInstalls`); what `mur doctor` says never chooses a retry, its findings
// being handed over as readiness items already.

import { installPlan } from "../host/install.js";
import { pinCapsuleArtifacts, type PresetInstallArtifact, type PresetInstallInput } from "../presetPackage/command.js";
import type { BoundCapsule } from "../readiness/index.js";
import type { RetriedStep } from "./document.js";
import type { TargetRecord } from "./record.js";

/** A capsule whose install did not finish: `failed` (its command exited non-zero) or `to-do` (no install command can run for it). */
export interface UnfinishedInstall {
  /** The capsule's `BoundCapsule.key`. */
  key: string;
  label: string;
  status: "failed" | "to-do";
}

/** What `retryInstalls` did. */
export interface InstallRetry {
  /** Each install run again, with its result; not one pinned for the first time. */
  retried: RetriedStep[];
  /** One artifact per unfinished capsule, `to-do` ones included, for the hand-over items. */
  artifacts: PresetInstallArtifact[];
  /** What is still unfinished afterwards. */
  unfinished: UnfinishedInstall[];
  changes: string[];
}

/** The install command words of an artifact, without the bracketed note (`mur install --frozen`, …). */
function installWords(what: string): string {
  return what.split(" (")[0];
}

/**
 * The record's unfinished installs among `capsules` (the installed preset's), in `capsules`
 * order, one per key. A record written before `unfinishedInstalls` was kept gives them from
 * `lastProvision.handOver`: an `install` item whose subject is a capsule's label is `failed`
 * when it has a command, `to-do` when it has none.
 */
export function unfinishedInstallsOf(record: TargetRecord, capsules: readonly BoundCapsule[]): UnfinishedInstall[] {
  const out: UnfinishedInstall[] = [];
  if (record.unfinishedInstalls !== undefined) {
    for (const c of capsules) {
      const entry = record.unfinishedInstalls.find((u) => u.key === c.key);
      if (entry !== undefined) out.push({ key: c.key, label: c.label, status: entry.status });
    }
    return out;
  }
  const items = record.lastProvision?.handOver ?? [];
  for (const c of capsules) {
    const item = items.find((i) => i.kind === "install" && i.subject === c.label);
    if (item !== undefined) out.push({ key: c.key, label: c.label, status: item.command === null ? "to-do" : "failed" });
  }
  return out;
}

/**
 * Runs the install of each `failed` entry of `unfinished` again, in `capsules` order, through
 * `run`; a `to-do` entry runs nothing. A capsule whose plan became one no command can run is
 * kept as `to-do`, unretried. A capsule whose key is in `fresh` is pinned for the first time
 * after a change of the preset: its change line does not say `on retry`, and it is not in `retried`.
 */
export async function retryInstalls(
  capsules: readonly BoundCapsule[],
  unfinished: readonly UnfinishedInstall[],
  run: PresetInstallInput["run"],
  fresh: ReadonlySet<string> = new Set(),
): Promise<InstallRetry> {
  const out: InstallRetry = { retried: [], artifacts: [], unfinished: [], changes: [] };
  for (const capsule of capsules) {
    const entry = unfinished.find((u) => u.key === capsule.key);
    if (entry === undefined) continue;
    const a = entry.status === "to-do" ? toDoArtifact(capsule) : await pinCapsuleArtifacts(capsule, run);
    out.artifacts.push(a);
    if (a.status === "to-do") {
      out.unfinished.push({ key: capsule.key, label: capsule.label, status: "to-do" });
      continue;
    }
    const what = installWords(a.what);
    const first = fresh.has(capsule.key);
    if (a.status === "done") {
      if (!first) out.retried.push({ step: "install", subject: capsule.label, what, result: "done", detail: null });
      out.changes.push(`pinned the artifacts of ${capsule.label} (${what})${first ? "" : " on retry"}`);
    } else {
      if (!first) out.retried.push({ step: "install", subject: capsule.label, what, result: "failed", detail: a.detail });
      out.unfinished.push({ key: capsule.key, label: capsule.label, status: "failed" });
    }
  }
  return out;
}

/** The `to-do` artifact of a capsule no install command could run for, built without running anything. */
function toDoArtifact(capsule: BoundCapsule): PresetInstallArtifact {
  const plan = installPlan(capsule);
  const what = typeof plan === "string" ? plan : plan.what;
  const detail = typeof plan === "string" ? plan : "no install command could run for it when provision last ran";
  return { key: capsule.key, label: capsule.label, what, status: "to-do", detail, command: null, cwd: null, codes: [], refusedScopes: [], errorLine: null, exit: null };
}

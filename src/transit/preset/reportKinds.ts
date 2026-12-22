// Whether each capsule a preset binds to a stage that `produces` deliverables can file
// those kinds: its manifest's tool-report either accepts every kind, or lists the kinds it
// accepts and refuses any other at report time (`undeclared_kind`). `nexus transit preset
// install` runs it on the installed preset; preset load, doctor and the daemon do not.
// It reads manifest files and nothing else.

import fs from "node:fs";
import path from "node:path";

import { manifestReportKinds, type ManifestReportKinds } from "./manifest.js";
import { readRoster } from "./rosterMembers.js";
import type { Executor, Preset } from "./types.js";

/** A stage, or one track of it, that produces a kind. */
export interface KindAddress {
  stage: string;
  track: string | null;
}

/** A kind a manifest's capsule cannot file, with every stage and track that binds it and produces the kind. */
export interface ReportKindGap {
  /** The manifest file, absolute. */
  manifest: string;
  kind: string;
  addresses: KindAddress[];
  why: { kind: "no-report-tool" } | { kind: "listed"; kinds: string[] } | { kind: "invalid" };
}

/** A capsule bound by name, or a roster whose lead is installed, whose tool-report transit does not read. */
export interface ReportKindUnchecked {
  form: "installed" | "roster";
  /** `<name>@<version>`, or the roster folder, absolute. */
  capsule: string;
  addresses: KindAddress[];
}

export interface ReportKindCheck {
  gaps: ReportKindGap[];
  unchecked: ReportKindUnchecked[];
}

/**
 * Every produced kind a bound manifest's tool-report cannot file, merged by (manifest,
 * kind), in the order of each gap's first address and then the stage's `produces`; and
 * every capsule bound by name or roster, merged by capsule. A manifest whose tool-report is
 * open, or that does not read (preset load and readiness report that), gives nothing.
 * Script executors and stages that produce nothing are skipped.
 */
export function checkReportKinds(preset: Preset): ReportKindCheck {
  const read = new Map<string, ManifestReportKinds>();
  const kindsOf = (manifest: string): ManifestReportKinds => {
    let k = read.get(manifest);
    if (k === undefined) {
      let text: string | null;
      try {
        text = fs.readFileSync(manifest, "utf8");
      } catch {
        text = null;
      }
      k = text === null ? { kind: "unreadable" } : manifestReportKinds(text);
      read.set(manifest, k);
    }
    return k;
  };
  const gaps = new Map<string, ReportKindGap>();
  const unchecked = new Map<string, ReportKindUnchecked>();
  const visit = (stage: Preset["stages"][number], track: string | null, executor: Executor) => {
    if (executor.type !== "roster") return;
    const at: KindAddress = { stage: stage.name, track };
    const roster = executor.roster;
    // A roster's report is its lead's: a `source:` lead's manifest is read; an installed lead
    // (its manifest is inside the artifact) or an unreadable roster is listed as unchecked.
    let lead: string | null = null;
    let installed: string | null = null;
    try {
      const entry = readRoster(roster.file).entry;
      if (entry.form === "source") lead = entry.manifest;
      else installed = `${entry.capsule}@${entry.version}`;
    } catch {
      // Unreadable: listed as unchecked below.
    }
    if (lead === null) {
      const form = installed === null ? "roster" : "installed";
      const capsule = installed ?? path.resolve(roster.dir);
      const key = `${form}\0${capsule}`;
      const entry = unchecked.get(key) ?? { form, capsule, addresses: [] };
      entry.addresses.push(at);
      unchecked.set(key, entry);
      return;
    }
    const manifest = path.resolve(lead);
    const accepts = kindsOf(manifest);
    if (accepts.kind === "open" || accepts.kind === "unreadable") return;
    for (const kind of stage.produces) {
      if (accepts.kind === "listed" && accepts.kinds.includes(kind)) continue;
      const key = `${manifest}\0${kind}`;
      const gap = gaps.get(key) ?? { manifest, kind, addresses: [], why: accepts.kind === "listed" ? { kind: "listed", kinds: [...accepts.kinds] } : { kind: accepts.kind } };
      gap.addresses.push(at);
      gaps.set(key, gap);
    }
  };
  for (const stage of preset.stages) {
    if (stage.produces.length === 0) continue;
    if (stage.work.kind === "single") visit(stage, null, stage.work.executor);
    else if (stage.work.kind === "tracks") for (const t of stage.work.tracks) visit(stage, t.name, t.executor);
  }
  return { gaps: [...gaps.values()], unchecked: [...unchecked.values()] };
}

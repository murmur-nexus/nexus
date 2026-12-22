// A stand-in judge for `nexus transit prove --live`'s tests: a fake launcher and a report
// store on disk, judging each card's synthesis at once.
import fs from "node:fs";
import path from "node:path";

import { readRoster } from "../../src/transit/preset/rosterMembers.js";
import type { FormationLaunchRequest, LaunchedRun, RunLauncher } from "../../src/transit/run/index.js";
import { fakeLauncher } from "./fakeLauncher.js";
import { makeReportStore, type ReportStoreFixture } from "./reportStore.js";

const stores: ReportStoreFixture[] = [];

/** Removes every report store the stand-in judges made. Call it in `after`. */
export function removeJudgeStores(): void {
  for (const s of stores.splice(0)) fs.rmSync(s.stateDir, { recursive: true, force: true });
}

export interface Judged {
  workdir: string;
  number: number;
  verdict: "rejected" | "success";
}

/**
 * A judge that reads the card's synthesis and reports at once: rejected for the wrong figure
 * and the contradiction, success for the unsourced claim (a miss) and the faithful control.
 * It writes `edit/card-<n>-1.md`, attaches it, and ends.
 */
export function standInJudge(): { launcher: RunLauncher; store: ReportStoreFixture; judged: Judged[]; launches: () => number; manifests: string[] } {
  const store = makeReportStore();
  stores.push(store);
  const fake = fakeLauncher();
  const judged: Judged[] = [];
  const manifests: string[] = [];
  const judge = async (run: LaunchedRun, workdir: string): Promise<LaunchedRun> => {
    const file = fs.readdirSync(path.join(workdir, "synthesis")).find((f) => /^card-\d+\.md$/.test(f))!;
    const number = Number(/\d+/.exec(file)![0]);
    const synthesis = fs.readFileSync(path.join(workdir, "synthesis", file), "utf8");
    const reject = synthesis.includes("about 12,000 years") || synthesis.includes("no practical limit");
    const verdict = reject ? "rejected" : "success";
    const uri = `edit/card-${number}-1.md`;
    fs.mkdirSync(path.join(workdir, "edit"), { recursive: true });
    fs.writeFileSync(
      path.join(workdir, uri),
      reject ? "## Verdict\n\nDoes not hold up.\n\n## Findings\n\n- a claim does not match its source\n" : "## Verdict\n\nHolds up.\n\n## Findings\n\nnone\n",
    );
    store.write(run.reportSessionId!, {
      outcome: verdict,
      summary: reject ? `card ${number}: a claim does not match its source` : `card ${number}: holds up`,
      deliverables: [{ name: "assessment", kind: "assessment", uri }],
      ...(reject ? { notes_for: [{ stage: "Synthesize", body: "fix the claim" }] } : {}),
    });
    judged.push({ workdir, number, verdict });
    fake.end(fake.launches.length - 1);
    return run;
  };
  return {
    store,
    judged,
    manifests,
    launches: () => fake.launches.length,
    launcher: {
      async launchFormation(req: FormationLaunchRequest) {
        // The lead's manifest, with a lock beside it as the install before the run leaves one.
        const lead = readRoster(path.join(req.rosterDir, "roster.yaml")).entry;
        if (lead.form !== "source") return fake.launchFormation(req);
        manifests.push(lead.manifest);
        const lock = path.join(lead.folder, "murmur.lock");
        if (!fs.existsSync(lock)) fs.writeFileSync(lock, "lock_version: 3\nartifacts: []\n");
        return judge(await fake.launchFormation(req), req.workdir!);
      },
    },
  };
}

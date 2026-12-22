import fs from "node:fs";
import path from "node:path";

import { detectMissingArtifacts } from "../../artifactSetup.js";
import { readLockedVersions } from "../../murmurLock.js";
import { lastLine, manifestInstall, rosterMembers } from "../host/install.js";
import { manifestArtifactPins, type Preset } from "../preset/index.js";
import { isInside, type PresetInstallRunResult } from "../presetPackage/index.js";
import { boundCapsules, type BoundCapsule } from "../readiness/index.js";
import type { Canary } from "./canary.js";

// `prove --live` on a preset package: the artifact install `preset install` runs, run in
// the folder of each `source:` member of each live judge's roster, in the run's copy, before
// the first canary, so the member finds its artifacts in its own project store. The package
// folder is only read. An install that cannot run refuses the whole run, naming every artifact
// the copy lacks and the `mur install -g` line a person can run for each. An installed
// (`capsule:`) member installs with `mur install -g`, into the person's global store, which a
// proving run never writes: it is left as it is.

const PREFIX = "nexus transit prove";

/** The capsules a live judge starts: those bound at the `judge` of some planted or control canary, in `boundCapsules` order, each once. */
export function liveCapsules(preset: Preset, canaries: readonly Canary[]): BoundCapsule[] {
  const judges = new Set<string>();
  for (const c of canaries) if (c.kind !== "steered" && c.judge !== null) judges.add(c.judge);
  if (judges.size === 0) return [];
  return boundCapsules(preset, preset.baseDir).filter((c) => c.addresses.some((a) => judges.has(a.address)));
}

function lockedBeside(manifest: string): ReadonlyMap<string, string> {
  try {
    return readLockedVersions(fs.readFileSync(path.join(path.dirname(manifest), "murmur.lock"), "utf8"));
  } catch {
    return new Map();
  }
}

/**
 * The artifacts a member lacks, as `name@version` (bare `name` when nothing pins one):
 * mur's own E-RUN-008 / E-RUN-003 list when `installOutput` holds one; else every
 * `artifacts:` entry of its manifest, its version from the murmur.lock beside the manifest
 * when that pins the name, else the manifest's own. `locked` is that lock as read before
 * the install ran (a failed install may leave a partial lock).
 */
function artifactsMissing(manifest: string, installOutput: string | null, locked: ReadonlyMap<string, string>): string[] {
  if (installOutput !== null) {
    const said = detectMissingArtifacts(installOutput);
    if (said !== null) return said;
  }
  let text: string;
  try {
    text = fs.readFileSync(manifest, "utf8");
  } catch {
    return [];
  }
  return manifestArtifactPins(text).map((p) => {
    const version = locked.get(p.name) ?? p.version;
    return version === null ? p.name : `${p.name}@${version}`;
  });
}

type LiveInstallResult = { kind: "done"; done: string[] } | { kind: "refused"; lines: string[] } | { kind: "interrupted" };

/**
 * Runs the artifact install of each `source:` member of each roster in `capsules`, in its
 * folder of the run's copy, in order, each folder once; every member is tried even after one
 * fails, so one refusal names them all. `done` holds each installed member folder, relative
 * to `sourceDir`. A refusal's
 * lines leave out the closing "nothing ran" line. A SIGINT or SIGTERM while it runs is only
 * recorded (mur, in the same process group, takes the terminal's own), and ends it after
 * the command in flight.
 */
export async function installLiveArtifacts(input: {
  capsules: readonly BoundCapsule[];
  copyDir: string;
  sourceDir: string;
  shown: (abs: string) => string;
  run: (argv: string[], cwd?: string) => Promise<PresetInstallRunResult>;
  note: (line: string) => void;
}): Promise<LiveInstallResult> {
  const rel = (abs: string): string => path.relative(input.sourceDir, input.shown(abs)).split(path.sep).join("/");
  let interrupted = false;
  const onSignal = (): void => {
    interrupted = true;
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  try {
    const lines: string[] = [];
    const done: string[] = [];
    const folders = new Set<string>();
    for (const capsule of input.capsules) {
      const members = rosterMembers(capsule.dir);
      if (typeof members === "string") {
        lines.push(`${PREFIX}: ${rel(path.join(capsule.dir, "roster.yaml"))}: ${members}`);
        continue;
      }
      for (const member of members) {
        if (member.form !== "source" || folders.has(member.folder)) continue;
        folders.add(member.folder);
        const manifest = rel(member.manifest);
        const locked = lockedBeside(member.manifest);
        let failure: string | null = null;
        let output: string | null = null;
        if (!isInside(input.copyDir, member.folder)) {
          failure = `${PREFIX}: ${manifest}: its folder lies outside the run's copy, and prove installs only inside the copy`;
        } else {
          const folder = rel(member.folder);
          for (const cmd of manifestInstall(member.folder).commands) {
            const what = cmd.argv.join(" ");
            const r = await input.run([...cmd.argv], cmd.cwd);
            if (interrupted) return { kind: "interrupted" };
            if (r.exit === 0) {
              input.note(`prove: ${what} in the run's copy of ${folder}: done`);
              continue;
            }
            const detail = lastLine(r.stderr) ?? lastLine(r.stdout) ?? (r.exit === null ? "it did not start" : `exit ${r.exit}`);
            failure = `${PREFIX}: ${what} in the run's copy of ${folder} failed: ${detail}`;
            output = `${r.stderr}\n${r.stdout}`;
            break;
          }
          if (failure === null) done.push(folder);
        }
        if (failure === null) continue;
        lines.push(failure);
        const refs = artifactsMissing(member.manifest, output, locked);
        if (refs.length > 0) {
          lines.push(`${PREFIX}: ${manifest} is missing ${refs.join(", ")}`);
          lines.push(`${PREFIX}: install them where every project finds them, then run this prove again:`);
          for (const ref of refs) lines.push(`  mur install -g ${ref}`);
        }
      }
    }
    return lines.length > 0 ? { kind: "refused", lines } : { kind: "done", done };
  } finally {
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
  }
}

// The versions a preset package needs (`requires` in package.yaml) against the ones here:
// the running nexus and the `mur` on $PATH. `preset install` and `target provision` ask
// before they write, make or clone anything. A suffix such as `-dev` is shown but not
// compared, so a development build of a release meets a package that needs that release.
// This is an install-time check, apart from a preset's `min_nexus_version`, which a
// running board's commands compare under pre-release rules. A package whose preset binds a
// mur roster must ask for the mur release whose `mur run --roster` takes `--workdir` and
// `--context` (rosterMurRequirement).

import { execFile } from "node:child_process";
import path from "node:path";

import { presetRosterUses } from "../preset/index.js";
import { ROSTER_LEAD_FOLDER_MUR } from "../run/murCheck.js";
import type { PresetPackage } from "./manifest.js";
import { compareVersions } from "./version.js";

/** How long `mur --version` may take. */
const MUR_VERSION_TIMEOUT_MS = 5_000;

export type FoundVersion =
  /** `text` as printed, with its suffix; `number` is its MAJOR.MINOR.PATCH alone. */
  | { kind: "version"; text: string; number: string }
  /** No program was found. */
  | { kind: "missing" }
  /** It did not say a version. */
  | { kind: "unreadable" };

const VERSION_WORD = /(?:^|\s)(((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))(?:[-+][0-9A-Za-z.+-]+)?)(?=\s|$)/;

/** The first MAJOR.MINOR.PATCH, with or without a suffix, that is a word of its own on `text`'s first line. */
export function parseFoundVersion(text: string): FoundVersion {
  const m = VERSION_WORD.exec(text.split(/\r?\n/, 1)[0]);
  return m === null ? { kind: "unreadable" } : { kind: "version", text: m[1], number: m[2] };
}

/** What `mur --version` says, from the `mur` first on $PATH. Never throws. */
export function readMurVersion(timeoutMs: number = MUR_VERSION_TIMEOUT_MS): Promise<FoundVersion> {
  return new Promise((resolve) => {
    // No cwd: a working folder that does not exist fails with ENOENT too, and would read as no mur.
    try {
      execFile("mur", ["--version"], { encoding: "utf8", timeout: timeoutMs, killSignal: "SIGKILL" }, (err, stdout) => {
        if (err === null) resolve(parseFoundVersion(stdout));
        else resolve({ kind: err.code === "ENOENT" ? "missing" : "unreadable" });
      });
    } catch {
      // Node throws some spawn errors (a program that cannot be executed) instead of reporting them.
      resolve({ kind: "unreadable" });
    }
  });
}

/**
 * One sentence for each version `pkg` needs and this machine does not have, mur first; `[]`
 * when all are met. `mur` is started only when the package declares one.
 */
export async function requirementProblems(
  pkg: Pick<PresetPackage, "name" | "version" | "requires">,
  found: { nexusVersion: string; murVersion?: () => Promise<FoundVersion> },
): Promise<string[]> {
  const title = pkg.version === null ? pkg.name : `${pkg.name} ${pkg.version}`;
  const { mur, nexus } = pkg.requires;
  const problems: string[] = [];
  if (mur !== null) {
    const here = await (found.murVersion ?? readMurVersion)();
    const unmet = unmetText(mur, here, "the one on $PATH");
    if (unmet !== null) problems.push(`${title} needs mur ${unmet}.`);
  }
  if (nexus !== null) {
    const unmet = unmetText(nexus, parseFoundVersion(found.nexusVersion), "this one");
    if (unmet !== null) problems.push(`${title} needs nexus ${unmet}.`);
  }
  return problems;
}

/** Null when `here` meets `declared` (">=1.2.0"), else the rest of the sentence after the program's name. */
function unmetText(declared: string, here: FoundVersion, which: string): string | null {
  const need = declared.slice(">=".length);
  if (here.kind === "missing") return `${need} or later and no mur was found on $PATH`;
  if (here.kind === "unreadable") return `${need} or later and the version of ${which} could not be read`;
  return compareVersions(here.number, need) < 0 ? `${need} or later and this one is ${here.text}` : null;
}

/**
 * The problem of a package whose preset (the text `presetText`) binds a `roster: { path }` and
 * whose `requires.mur` does not ask for the mur release whose `mur run --roster` gives the lead
 * the card's work folder and conversation (ROSTER_LEAD_FOLDER_MUR); `[]` otherwise. Names the
 * first stage or track that binds one.
 */
export function rosterMurRequirement(pkg: Pick<PresetPackage, "dir" | "preset" | "requires">, presetText: string): string[] {
  const presetFile = path.join(pkg.dir, ...pkg.preset.split("/"));
  const { uses } = presetRosterUses(presetText, { file: presetFile, baseDir: path.dirname(presetFile) });
  const team = uses.find((u) => u.reference?.form === "path");
  if (team === undefined) return [];
  const mur = pkg.requires.mur;
  if (mur !== null && compareVersions(mur.slice(">=".length), ROSTER_LEAD_FOLDER_MUR) >= 0) return [];
  const at = `stage ${JSON.stringify(team.stage ?? "")}${team.track === null ? "" : `, track ${JSON.stringify(team.track)}`}`;
  return [
    `${pkg.preset}: ${at} binds a roster, whose lead takes its work folder and conversation from mur run --roster --workdir/--context; ` +
      `set requires: { mur: ">=${ROSTER_LEAD_FOLDER_MUR}" } in package.yaml (mur ${ROSTER_LEAD_FOLDER_MUR} is the first release that has them)`,
  ];
}

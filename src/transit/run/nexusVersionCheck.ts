// A board's `min_nexus_version` against the running nexus, for the drivers only: `tick`,
// `run` and `daemon` refuse a board that needs a newer nexus, and a daemon stops when an
// edited preset asks for one. The read commands never call this, so an older nexus can
// still show the board. Kept apart from the mur check (murCheck.ts) and readiness (../readiness/).

import { compareVersions, installCommand, parseVersion } from "../../nexusVersion.js";
import type { Preset } from "../preset/index.js";

/** The minimum `preset` needs when `running` is older than it; null otherwise, and for an unparseable running version. */
function unmet(preset: Pick<Preset, "minNexusVersion">, running: string): string | null {
  const min = preset.minNexusVersion;
  if (min === null || parseVersion(min) === null || parseVersion(running) === null) return null;
  return compareVersions(running, min) >= 0 ? null : min;
}

/** The line a driver refuses with when this nexus is older than the preset's minimum; null when it may run. */
export function nexusVersionRefusal(preset: Pick<Preset, "minNexusVersion" | "file">, running: string, command: string): string | null {
  const min = unmet(preset, running);
  if (min === null) return null;
  return (
    `nexus transit ${command}: this board needs nexus ${min} or later (min_nexus_version in ${preset.file}); ` +
    `this is nexus ${running}. Install it with: ${installCommand(min)}. Nothing was dispatched.`
  );
}

/** The line a daemon stops with when an edited preset needs a newer nexus; null when it may take the preset up. */
export function nexusVersionReloadRefusal(preset: Pick<Preset, "minNexusVersion">, running: string, file: string): string | null {
  const min = unmet(preset, running);
  if (min === null) return null;
  return (
    `nexus transit daemon: the edited preset ${file} needs nexus ${min} or later (min_nexus_version); ` +
    `this is nexus ${running}. Install it with: ${installCommand(min)}, then start the daemon again. ` +
    "The daemon stops once its runs in flight end; nothing new is dispatched."
  );
}

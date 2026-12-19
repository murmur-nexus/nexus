import path from "node:path";

import { detectGitHubRateLimit } from "./githubRateLimit.js";
import { parseMurDiagnostics } from "./murDiagnostics.js";

// `mur run`'s two refusals for a manifest whose declared artifacts aren't installed:
//   error[E-RUN-008]: missing artifacts: murmur/tool-read@0.1.0, murmur/hook-compact@0.8.0
//     hint: run `mur install` to install all manifest dependencies
// when there is no murmur.lock at all, and
//   error[E-RUN-003]: murmur.lock missing artifact entry for 'murmur/tool-read'
// when the lock exists but does not pin an entry the manifest declares. Both are
// fixed by `mur install`. Any other E-RUN-003 — an unsupported lock_version, say —
// is a lock `mur install` will not repair, and is not reported as missing artifacts.
const MISSING_ENTRY_RE = /^murmur\.lock missing artifact entry for '([^']+)'/;
const MISSING_ARTIFACTS_RE = /^missing artifacts: (.+)/;

/**
 * Extracts the artifact list from a launch-failure reason string, relying entirely
 * on `mur`'s own E-RUN-008 / E-RUN-003 determination rather than recomputing which
 * artifacts are missing. Returns null when the reason contains neither.
 */
export function detectMissingArtifacts(reason: string): string[] | null {
  for (const d of parseMurDiagnostics(reason)) {
    if (d.code === "E-RUN-008") {
      const match = MISSING_ARTIFACTS_RE.exec(d.message);
      if (!match) continue;
      const artifacts = match[1]
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      if (artifacts.length > 0) return artifacts;
    } else if (d.code === "E-RUN-003") {
      const match = MISSING_ENTRY_RE.exec(d.message);
      if (match) return [match[1]];
    }
  }
  return null;
}

// The directory `mur install` needs to run in for a given manifest: `mur install`
// (no arguments) finds the project by the murmur.yaml at or above its own cwd, and
// reads project config from that cwd only — there is no --manifest flag on this
// subcommand. Shared by buildInstallInstruction (the displayed text) and
// installRunner's actual spawn cwd, so the two can never diverge.
export function resolveInstallCwd(manifestPath: string, cwd: string): string {
  return path.dirname(path.resolve(cwd, manifestPath));
}

// The command that installs a manifest's declared artifacts, as installRunner's
// runInstall spawns it — so what's displayed and what's spawned can never diverge.
export function buildInstallInstruction(manifestPath: string, cwd: string): string {
  const manifestDir = resolveInstallCwd(manifestPath, cwd);
  const command = "mur install";
  return manifestDir === path.resolve(cwd) ? command : `cd ${manifestDir} && ${command}`;
}

// Whether `mur install` failed because the artifact source did not answer at all:
//   error[E-REG-006]: could not look up murmur/tool-github: github:murmur-nexus/murmur-artifacts did not answer — request failed: io: Connection refused
// GitHub's rate limit arrives inside the same E-REG-006, and is not this: the source
// answered, and a token is the fix rather than the network (githubRateLimit.ts).
export function registryUnreachable(output: string): boolean {
  return parseMurDiagnostics(output).some((d) => d.code === "E-REG-006") && !detectGitHubRateLimit(output);
}

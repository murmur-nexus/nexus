// nexus's own version, compared with a preset's `min_nexus_version`. Nothing here
// compares a `mur` version: the SDK looks each mur command up instead.

interface Version {
  major: number;
  minor: number;
  patch: number;
  /** The text after `-`, or null for a release. */
  prerelease: string | null;
}

const VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

/** `MAJOR.MINOR.PATCH` with no leading zeros and an optional `-prerelease`; null otherwise. */
export function parseVersion(text: string): Version | null {
  const m = VERSION.exec(text);
  if (m === null) return null;
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), prerelease: m[4] ?? null };
}

function comparePrerelease(a: string, b: string): number {
  const pa = a.split(".");
  const pb = b.split(".");
  for (let i = 0; i < Math.min(pa.length, pb.length); i++) {
    const na = /^\d+$/.test(pa[i]);
    const nb = /^\d+$/.test(pb[i]);
    if (na && nb) {
      const d = Number(pa[i]) - Number(pb[i]);
      if (d !== 0) return Math.sign(d);
    } else if (na !== nb) {
      // Numeric identifiers sort before alphanumeric ones.
      return na ? -1 : 1;
    } else if (pa[i] !== pb[i]) {
      return pa[i] < pb[i] ? -1 : 1;
    }
  }
  return Math.sign(pa.length - pb.length);
}

/**
 * Semver precedence of two versions: negative when `a` is older, 0 when equal, positive
 * when newer. A pre-release sorts before the same release. Throws on a version
 * parseVersion refuses.
 */
export function compareVersions(a: string, b: string): number {
  const va = parseVersion(a);
  const vb = parseVersion(b);
  if (va === null) throw new Error(`not a version: ${JSON.stringify(a)}`);
  if (vb === null) throw new Error(`not a version: ${JSON.stringify(b)}`);
  for (const key of ["major", "minor", "patch"] as const) {
    if (va[key] !== vb[key]) return Math.sign(va[key] - vb[key]);
  }
  if (va.prerelease === vb.prerelease) return 0;
  if (va.prerelease === null) return 1;
  if (vb.prerelease === null) return -1;
  return comparePrerelease(va.prerelease, vb.prerelease);
}

/** The npm package nexus ships as. */
export const NEXUS_PACKAGE = "@murmur-nexus/nexus-cli";

/** The command that installs nexus `version`. */
export function installCommand(version: string): string {
  return `npm install -g ${NEXUS_PACKAGE}@${version}`;
}

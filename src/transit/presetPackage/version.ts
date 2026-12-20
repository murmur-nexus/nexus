// A package's name with its version, and how versions compare: as MAJOR.MINOR.PATCH numbers.

import { PACKAGE_VERSION } from "./manifest.js";

/** `<name> <version>`, or the name alone for a package with no version. */
export function packageTitle(name: string, version: string | null): string {
  return version === null ? name : `${name} ${version}`;
}

/** Negative when `a` is older than `b`, zero when equal, positive when newer. Both must match PACKAGE_VERSION. */
export function compareVersions(a: string, b: string): number {
  const pa = PACKAGE_VERSION.exec(a);
  const pb = PACKAGE_VERSION.exec(b);
  if (pa === null || pb === null) throw new Error(`not a MAJOR.MINOR.PATCH version: ${pa === null ? a : b}`);
  for (let i = 1; i <= 3; i++) {
    const d = Number(pa[i]) - Number(pb[i]);
    if (d !== 0) return d;
  }
  return 0;
}

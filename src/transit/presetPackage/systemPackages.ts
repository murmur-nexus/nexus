// The system packages a project needs on the machine that builds it: a `list` parameter
// marked `system_packages: <system>` in `package.yaml` holds them. nexus holds every item to
// the system's package-name rule, whatever gave the value, installs none of them and runs
// nothing as root; `preset needs` reports them to whatever prepares the machine. Another
// system is one more entry in `PACKAGE_SYSTEMS` and `SYSTEM_PACKAGE_NAMES`.

import type { PackageParameter } from "./manifest.js";
import type { ParameterValue } from "./values.js";

/** The package managers a `system_packages` parameter may name. */
export const PACKAGE_SYSTEMS = ["apt"] as const;
export type PackageSystem = (typeof PACKAGE_SYSTEMS)[number];

/** Each system's package-name rule: the pattern every item must match, and the rule in words. */
export const SYSTEM_PACKAGE_NAMES: Record<PackageSystem, { pattern: RegExp; rule: string }> = {
  // Debian policy's package name: no spaces, options, paths, versions, URLs or upper case.
  apt: { pattern: /^[a-z0-9][a-z0-9+.-]+$/, rule: "lower-case letters, digits, +, - and ., starting with a letter or digit, at least two characters" },
};

/** Null when `item` is a package name of `system`, else `holds "<item>", which is not an <system> package name (<rule>)`. */
export function systemPackageProblem(system: PackageSystem, item: string): string | null {
  const { pattern, rule } = SYSTEM_PACKAGE_NAMES[system];
  if (pattern.test(item)) return null;
  return `holds ${JSON.stringify(item)}, which is not ${/^[aeiou]/i.test(system) ? "an" : "a"} ${system} package name (${rule})`;
}

/** One `system_packages` parameter whose value holds at least one package. */
export interface NeededSystemPackages {
  system: PackageSystem;
  parameter: string;
  /** In the order the value gives them. */
  packages: string[];
}

/** One entry per parameter with `systemPackages` set whose value holds at least one item, in `parameters` order. */
export function neededSystemPackages(parameters: readonly PackageParameter[], values: ReadonlyMap<string, ParameterValue>): NeededSystemPackages[] {
  const needed: NeededSystemPackages[] = [];
  for (const p of parameters) {
    if (p.systemPackages === null) continue;
    const value = values.get(p.name);
    const packages = typeof value === "string" ? value.split(" ").filter((i) => i !== "") : [];
    if (packages.length > 0) needed.push({ system: p.systemPackages, parameter: p.name, packages });
  }
  return needed;
}

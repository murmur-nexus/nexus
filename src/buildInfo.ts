// The build info: the nexus version, which `nexus --version` prints, and the commit it was
// built from and the murmur-sdk-ts bundled into it, which `--json` adds. `npm run build` and
// the release script embed it through tsup's `define` (tsup.config.ts), so a built nexus runs
// no git; from source under tsx it is read from the checkout.

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

interface SdkBuildInfo {
  name: "@murmur-nexus/murmur-sdk-ts";
  version: string;
  /** The full commit of the SDK checkout bundled in; null when it was not a git checkout. */
  commit: string | null;
  /** True when that checkout had uncommitted changes. */
  dirty: boolean;
}

export interface BuildInfo {
  name: "@murmur-nexus/nexus-cli";
  version: string;
  /** The full commit nexus was built from; null when it was not built from a git checkout. */
  commit: string | null;
  /** True when the tree had uncommitted changes. */
  dirty: boolean;
  sdk: SdkBuildInfo;
}

declare const __NEXUS_BUILD_INFO__: BuildInfo | undefined;

const COMMIT = /^[0-9a-f]{40}$/;

function packageVersion(dir: string): string {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")) as { version?: unknown };
    return typeof pkg.version === "string" ? pkg.version : "unknown";
  } catch {
    return "unknown";
  }
}

function git(dir: string, args: string[]): string | null {
  try {
    return execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    return null;
  }
}

function checkout(dir: string): { version: string; commit: string | null; dirty: boolean } {
  const version = packageVersion(dir);
  const head = git(dir, ["rev-parse", "HEAD"])?.trim() ?? "";
  if (!COMMIT.test(head)) return { version, commit: null, dirty: false };
  const status = git(dir, ["status", "--porcelain"]);
  return { version, commit: head, dirty: status !== null && status.trim() !== "" };
}

function realDir(dir: string): string {
  try {
    return fs.realpathSync(dir);
  } catch {
    return dir;
  }
}

/**
 * Each directory's package.json version, git HEAD and whether its tree is dirty. The SDK
 * directory is a symlink, so it is resolved first. Never throws and prints nothing: outside
 * a git checkout, or with no git, `commit` is null and `dirty` false.
 */
export function readBuildInfo(dirs: { nexusDir: string; sdkDir: string }): BuildInfo {
  const nexus = checkout(dirs.nexusDir);
  const sdk = checkout(realDir(path.resolve(dirs.nexusDir, dirs.sdkDir)));
  return {
    name: "@murmur-nexus/nexus-cli",
    version: nexus.version,
    commit: nexus.commit,
    dirty: nexus.dirty,
    sdk: { name: "@murmur-nexus/murmur-sdk-ts", version: sdk.version, commit: sdk.commit, dirty: sdk.dirty },
  };
}

let memo: BuildInfo | null = null;

/** The embedded build info, or under tsx from source the checkout's. Memoized. */
export function buildInfo(): BuildInfo {
  if (memo !== null) return memo;
  if (typeof __NEXUS_BUILD_INFO__ !== "undefined") {
    memo = __NEXUS_BUILD_INFO__;
  } else {
    const nexusDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
    memo = readBuildInfo({ nexusDir, sdkDir: path.join(nexusDir, "node_modules", "murmur-sdk-ts") });
  }
  return memo;
}

/** `nexus --version --json`: the build info on one line, keys in the interface's order. */
export function versionJson(info: BuildInfo): string {
  return JSON.stringify({
    name: info.name,
    version: info.version,
    commit: info.commit,
    dirty: info.dirty,
    sdk: { name: info.sdk.name, version: info.sdk.version, commit: info.sdk.commit, dirty: info.sdk.dirty },
  });
}

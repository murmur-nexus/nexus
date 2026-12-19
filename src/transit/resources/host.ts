import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { errorMessage } from "../../util.js";

// What the host can carry, read fresh at each admission: available and total
// memory and the vCPU count. CPU pressure is never read: the CPU rule is a soft
// budget on expected cores, not a measurement.

/** Names a JSON file whose host facts replace the host's own (tests set it per file). */
export const HOST_FACTS_ENV = "NEXUS_TRANSIT_HOST_FACTS";

/** Why available memory is unknown when /proc/meminfo has no `MemAvailable`. */
export const NO_MEMAVAILABLE_REASON = "no MemAvailable in /proc/meminfo (Transit reads available memory only on Linux)";

export interface HostFacts {
  /** Null exactly when `memoryUnknown` says why; the memory rule is then off. */
  memAvailableBytes: number | null;
  memoryUnknown: string | null;
  memTotalBytes: number;
  vcpus: number;
  /** `measured` from the host, or `{ file }` from $NEXUS_TRANSIT_HOST_FACTS. */
  source: "measured" | { file: string };
}

export interface HostProbe {
  read(): HostFacts;
}

function meminfoBytes(text: string, key: string): number | null {
  const match = new RegExp(`^${key}:\\s+(\\d+)\\s*kB`, "m").exec(text);
  return match === null ? null : Number(match[1]) * 1024;
}

function readFactsFile(file: string): HostFacts {
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (err) {
    throw new Error(`${HOST_FACTS_ENV} file ${file} could not be read: ${errorMessage(err)}`);
  }
  const obj = typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : {};
  const count = (key: string, min: number): number => {
    const value = obj[key];
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min) {
      throw new Error(`${HOST_FACTS_ENV} file ${file} needs ${key}: an integer of at least ${min}, got ${JSON.stringify(value)}`);
    }
    return value;
  };
  const unknown = obj.memAvailableBytes === null;
  return {
    memAvailableBytes: unknown ? null : count("memAvailableBytes", 0),
    memoryUnknown: unknown ? `${HOST_FACTS_ENV} ${file} gives no memAvailableBytes` : null,
    memTotalBytes: count("memTotalBytes", 0),
    vcpus: count("vcpus", 1),
    source: { file },
  };
}

/**
 * The host's facts: `MemAvailable` and `MemTotal` from /proc/meminfo, and
 * `os.availableParallelism()` vCPUs. Without a `MemAvailable` line available
 * memory is unknown, never guessed: macOS's free-page count leaves out what the
 * system can reclaim and would hold every run. The total then comes from
 * `os.totalmem()`. When `$NEXUS_TRANSIT_HOST_FACTS` names a file, its JSON
 * `{ memAvailableBytes, memTotalBytes, vcpus }` instead (`memAvailableBytes`
 * may be null), and nothing else is read; a malformed file throws, naming it.
 */
export function defaultHostProbe(env: NodeJS.ProcessEnv = process.env, opts: { meminfoFile?: string } = {}): HostProbe {
  const file = env[HOST_FACTS_ENV];
  if (file !== undefined && file !== "") {
    const resolved = path.resolve(file);
    return { read: () => readFactsFile(resolved) };
  }
  return {
    read() {
      let available: number | null = null;
      let total: number | null = null;
      try {
        const text = fs.readFileSync(opts.meminfoFile ?? "/proc/meminfo", "utf8");
        available = meminfoBytes(text, "MemAvailable");
        total = meminfoBytes(text, "MemTotal");
      } catch {
        // Not Linux, or no /proc: available memory is unknown.
      }
      return {
        memAvailableBytes: available,
        memoryUnknown: available === null ? NO_MEMAVAILABLE_REASON : null,
        memTotalBytes: total ?? os.totalmem(),
        vcpus: os.availableParallelism(),
        source: "measured",
      };
    },
  };
}

/** The `0::<path>` line of a /proc/<pid>/cgroup file; null when there is none. */
export function cgroupV2Path(text: string): string | null {
  for (const line of text.split("\n")) {
    if (line.startsWith("0::")) return line.slice(3).trim();
  }
  return null;
}

/** The cgroup2 mount point, from `<procRoot>/self/mountinfo`; `/sys/fs/cgroup` when none is listed. */
export function cgroupMountPoint(procRoot = "/proc"): string {
  try {
    for (const line of fs.readFileSync(path.join(procRoot, "self", "mountinfo"), "utf8").split("\n")) {
      // `<id> <parent> <dev> <root> <mount point> <options> [optional…] - <fstype> <source> <super options>`
      const sep = line.indexOf(" - ");
      if (sep < 0) continue;
      const fstype = line.slice(sep + 3).split(" ")[0];
      if (fstype !== "cgroup2") continue;
      const mountPoint = line.slice(0, sep).split(" ")[4];
      if (mountPoint !== undefined) return mountPoint.replace(/\\([0-7]{3})/g, (_, o: string) => String.fromCharCode(parseInt(o, 8)));
    }
  } catch {
    // Fall through.
  }
  return "/sys/fs/cgroup";
}

export type Measurement = { available: true } | { available: false; reason: string };

/**
 * Whether runs on this host can be measured: a cgroup v2 hierarchy (a `0::`
 * line in /proc/self/cgroup) whose cgroups have `memory.peak` (Linux 5.19 or
 * later), checked on nexus's own cgroup.
 */
export function probeMeasurement(opts: { procRoot?: string; cgroupRoot?: string } = {}): Measurement {
  const procRoot = opts.procRoot ?? "/proc";
  let text: string;
  try {
    text = fs.readFileSync(path.join(procRoot, "self", "cgroup"), "utf8");
  } catch {
    return { available: false, reason: "no cgroup v2 hierarchy" };
  }
  const own = cgroupV2Path(text);
  if (own === null) return { available: false, reason: "no cgroup v2 hierarchy" };
  const root = opts.cgroupRoot ?? cgroupMountPoint(procRoot);
  if (!fs.existsSync(path.join(root, own, "memory.peak"))) {
    return { available: false, reason: "this kernel has no memory.peak (Linux 5.19 or later)" };
  }
  return { available: true };
}

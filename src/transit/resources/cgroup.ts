import fs from "node:fs";
import path from "node:path";

import { cgroupMountPoint, cgroupV2Path } from "./host.js";

// Measuring one run from the cgroups its processes sit in. mur reports no
// cgroup path, so the path is derived, never guessed: each process's cgroup is
// the kernel's own answer in /proc/<pid>/cgroup, and the run's unit is the
// highest cgroup above it whose whole subtree holds only processes of the run's
// own process tree and whose counters hold nothing but that subtree's. The
// hierarchy root is never a unit, and nothing here writes.
//
// One directory name is read: a cgroup named `murmur-<pid>-<n>.scope` for a pid
// of the run's own tree is the transient scope mur moved itself into, and is
// the run's unit, counted whole. mur keeps its own helpers in that scope's
// `murmur-supervisor` leaf, and some are not in the mur process tree: the
// session's network-namespace holder (`mur-pidns-init`, pid 1 of the session's
// PID namespace) is forked by a creator child of mur that then exits, so it is
// reparented away from mur while it stays in the scope. A scope named for any
// other pid is another run's and is never counted; a run's scope holding one is
// unmeasured. Everywhere else no name is assumed.
//
// The mur that launched the run may sit outside those scopes, in a cgroup it
// shares with processes that are not the run's: `mur run --roster` stays in its
// launcher's cgroup, and each capsule is a child mur in a scope of its own. The
// run is then measured from its scopes alone, and the sample says what of the
// run it left out. It is still refused when it has no scope, or when a shared
// cgroup is, is inside, or holds a scope named for a pid outside the run. Its
// scopes go away before the launching mur ends, so a caller that has measured
// it from them asks with `fromScopes`, and none left then reads as gone.
//
// The second condition matters when a run is alone under a long-lived parent
// (systemd's app.slice, say): the parent's subtree then holds only the run's
// processes, but its cpu.stat and memory.peak carry every cgroup that was ever
// beneath it. In cgroup v2 a parent's usage_usec is exactly its own processes'
// plus its live children's plus its removed children's, so a parent with no
// processes of its own whose usage exceeds its live children's has history,
// and is not climbed into.

export type CgroupSample =
  /** Every root pid has exited, or the run's cgroups went away while being read. */
  | { gone: true }
  | { gone?: false; measured: false; reason: string }
  | {
      gone?: false;
      measured: true;
      /** Summed over the units. */
      memoryCurrentBytes: number;
      memoryPeakBytes: number;
      cpuUsec: number;
      /** The units measured, as paths below the hierarchy root (`/user.slice/…`); sorted, none inside another. */
      units: string[];
      /** The units counted whole as the run's own Murmur scope (`murmur-<pid>-<n>.scope` for a pid of the run's tree); sorted, `[]` when none. */
      wholeScopes: string[];
      /**
       * Each unit's `oom_kill` count from its `memory.events`: how many processes the kernel
       * killed for reaching the unit's memory limit since the cgroup was made. A unit whose
       * file or line is absent is left out, and the key is absent when every unit is.
       */
      oomKills?: Readonly<Record<string, number>>;
      /** The run's processes outside its own Murmur scopes, which the figures do not count; absent when none was left out. */
      leftOut?: { processes: number; memoryBytes: number | null };
    };

export interface CgroupReader {
  /**
   * One reading of the run whose process tree starts at `rootPids`. `fromScopes`: the run was
   * measured from its scopes alone before, so with none left its capsules have ended.
   */
  sample(rootPids: readonly number[], opts?: { fromScopes?: boolean }): CgroupSample;
}

export interface CgroupReaderOptions {
  /** Default `/proc`. */
  procRoot?: string;
  /** The cgroup2 mount point; default read from `<procRoot>/self/mountinfo`, else `/sys/fs/cgroup`. */
  cgroupRoot?: string;
}

/** The ppid in a /proc/<pid>/stat line; the command name may hold spaces and parentheses. */
function ppidOf(stat: string): number | null {
  const close = stat.lastIndexOf(")");
  if (close < 0) return null;
  const fields = stat.slice(close + 2).split(" ");
  const ppid = Number(fields[1]);
  return Number.isSafeInteger(ppid) ? ppid : null;
}

function readText(file: string): string | null {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

function readNumber(file: string): number | null {
  const text = readText(file);
  if (text === null) return null;
  const n = Number(text.trim());
  return Number.isFinite(n) ? n : null;
}

/** The `oom_kill` line of a `memory.events` file; null when there is none. */
function oomKillsIn(events: string | null): number | null {
  const match = events === null ? null : /^oom_kill\s+(\d+)/m.exec(events);
  return match === null ? null : Number(match[1]);
}

/** The `VmRSS` line of a /proc/<pid>/status file, in bytes; null when there is none. */
function residentBytes(status: string | null): number | null {
  const match = status === null ? null : /^VmRSS:\s+(\d+)\s+kB/m.exec(status);
  return match === null ? null : Number(match[1]) * 1024;
}

function usageUsec(cpuStat: string | null): number {
  const match = cpuStat === null ? null : /^usage_usec\s+(\d+)/m.exec(cpuStat);
  return match === null ? 0 : Number(match[1]);
}

/** The parent of a cgroup path below the root; `/` for a top-level one. */
function parentOf(cgroup: string): string {
  const parent = path.posix.dirname(cgroup);
  return parent === "." ? "/" : parent;
}

/** How far a parent's usage_usec may exceed its children's before it counts as history: read races, and the moment mur spent in its scope before stepping into a leaf. */
const HISTORY_SLACK_USEC = 200_000;
const HISTORY_SLACK_FRACTION = 0.02;

function isInside(inner: string, outer: string): boolean {
  return inner.startsWith(outer.endsWith("/") ? outer : `${outer}/`);
}

const MURMUR_SCOPE = /^murmur-(\d+)-(\d+)\.scope$/;

/** The pid a Murmur transient scope is named for (`murmur-<pid>-<n>.scope`); null for any other directory name. */
export function murmurScopePid(name: string): number | null {
  const match = MURMUR_SCOPE.exec(name);
  if (match === null) return null;
  const pid = Number(match[1]);
  return Number.isSafeInteger(pid) && pid > 0 ? pid : null;
}

/** The longest command a refusal quotes; a longer one is cut to one character less and `…`. */
const COMMAND_MAX = 120;

/** What process `pid` runs, for a refusal: its cmdline, else its comm, else `exited`. */
function commandOf(procRoot: string, pid: number): string {
  let command = (readText(path.join(procRoot, String(pid), "cmdline")) ?? "").replace(/\0/g, " ").trim();
  if (command === "") command = (readText(path.join(procRoot, String(pid), "comm")) ?? "").trim();
  if (command === "") return "exited";
  return command.length > COMMAND_MAX ? `${command.slice(0, COMMAND_MAX - 1)}…` : command;
}

export function cgroupReader(opts: CgroupReaderOptions = {}): CgroupReader {
  const procRoot = opts.procRoot ?? "/proc";
  let root: string | undefined = opts.cgroupRoot;
  const cgroupRoot = (): string => (root ??= cgroupMountPoint(procRoot));

  /** Every process's parent, from one scan of <procRoot>. */
  const ppids = (): Map<number, number> => {
    const map = new Map<number, number>();
    let names: string[];
    try {
      names = fs.readdirSync(procRoot);
    } catch {
      return map;
    }
    for (const name of names) {
      if (!/^\d+$/.test(name)) continue;
      const stat = readText(path.join(procRoot, name, "stat"));
      const ppid = stat === null ? null : ppidOf(stat);
      if (ppid !== null) map.set(Number(name), ppid);
    }
    return map;
  };

  return {
    sample(rootPids, sampleOpts = {}) {
      const parents = ppids();
      const alive = rootPids.filter((pid) => parents.has(pid));
      if (alive.length === 0) return { gone: true };
      const children = new Map<number, number[]>();
      for (const [pid, ppid] of parents) {
        const list = children.get(ppid);
        if (list === undefined) children.set(ppid, [pid]);
        else list.push(pid);
      }
      const tree = new Set<number>();
      const queue = [...alive];
      while (queue.length > 0) {
        const pid = queue.pop()!;
        if (tree.has(pid)) continue;
        tree.add(pid);
        queue.push(...(children.get(pid) ?? []));
      }

      const base = cgroupRoot();
      const dirOf = (cgroup: string): string => path.join(base, cgroup);
      const subgroups = (cgroup: string): string[] => {
        try {
          return fs
            .readdirSync(dirOf(cgroup), { withFileTypes: true })
            .filter((e) => e.isDirectory())
            .map((e) => path.posix.join(cgroup, e.name));
        } catch {
          return [];
        }
      };
      // A pid in the subtree of `cgroup` that is not in the tree, or null when there is none.
      const foreign = new Map<string, number | null>();
      const foreignIn = (cgroup: string): number | null => {
        const known = foreign.get(cgroup);
        if (known !== undefined) return known;
        let found: number | null = null;
        const procs = readText(path.join(dirOf(cgroup), "cgroup.procs")) ?? "";
        for (const text of procs.split("\n")) {
          const pid = Number(text.trim());
          if (text.trim() !== "" && !tree.has(pid)) {
            found = pid;
            break;
          }
        }
        if (found === null) {
          for (const child of subgroups(cgroup)) {
            found = foreignIn(child);
            if (found !== null) break;
          }
        }
        foreign.set(cgroup, found);
        return found;
      };

      const usageIn = (cgroup: string): number => usageUsec(readText(path.join(dirOf(cgroup), "cpu.stat")));
      // Whether `cgroup`'s counters hold more than its live children's: removed cgroups, or processes of its own.
      const history = new Map<string, boolean>();
      const hasHistory = (cgroup: string): boolean => {
        const known = history.get(cgroup);
        if (known !== undefined) return known;
        // Children first: whatever runs meanwhile only makes the parent's figure larger, which the slack covers.
        const sum = subgroups(cgroup).reduce((total, child) => total + usageIn(child), 0);
        const found = usageIn(cgroup) > sum + Math.max(HISTORY_SLACK_USEC, sum * HISTORY_SLACK_FRACTION);
        history.set(cgroup, found);
        return found;
      };

      // The nearest cgroup at or above `cgroup`, below the root, named as the scope of a pid of the tree.
      const ownScopeOf = (cgroup: string): string | null => {
        for (let at = cgroup; at !== "/"; at = parentOf(at)) {
          const pid = murmurScopePid(path.posix.basename(at));
          if (pid !== null && tree.has(pid)) return at;
        }
        return null;
      };
      // Whether `cgroup` is, or is inside, a scope named for a pid outside the tree.
      const inOtherScope = (cgroup: string): boolean => {
        for (let at = cgroup; at !== "/"; at = parentOf(at)) {
          const pid = murmurScopePid(path.posix.basename(at));
          if (pid !== null && !tree.has(pid)) return true;
        }
        return false;
      };
      // A cgroup in the subtree of `cgroup` named as the scope of a pid outside the tree, with that pid.
      const otherScopeIn = (cgroup: string): { scope: string; pid: number } | null => {
        for (const child of subgroups(cgroup)) {
          const pid = murmurScopePid(path.posix.basename(child));
          if (pid !== null && !tree.has(pid)) return { scope: child, pid };
          const nested = otherScopeIn(child);
          if (nested !== null) return nested;
        }
        return null;
      };

      let units = new Set<string>();
      const scopes = new Set<string>();
      // Why the run cannot be measured whole: the first reason met.
      let refusal: string | null = null;
      // The run's pids outside its scopes, and the cgroups they share with other processes, each with its refusal.
      const outside: number[] = [];
      const shared = new Map<string, string>();
      for (const pid of [...tree].sort((a, b) => a - b)) {
        const text = readText(path.join(procRoot, String(pid), "cgroup"));
        // Exited since the scan.
        if (text === null) continue;
        const own = cgroupV2Path(text);
        if (own === null) return { measured: false, reason: "no cgroup v2 hierarchy" };
        if (own === "/") {
          refusal ??= `pid ${pid} of this run is in the root cgroup`;
          outside.push(pid);
          continue;
        }
        if (!fs.existsSync(dirOf(own))) continue;
        const scope = ownScopeOf(own);
        if (scope !== null) {
          if (!scopes.has(scope)) {
            const other = otherScopeIn(scope);
            if (other !== null) {
              return { measured: false, reason: `cgroup ${scope} holds ${other.scope}, the scope of pid ${other.pid}, which is not part of this run` };
            }
            scopes.add(scope);
          }
          units.add(scope);
          continue;
        }
        outside.push(pid);
        const stranger = foreignIn(own);
        if (stranger !== null) {
          if (!shared.has(own)) {
            shared.set(own, `cgroup ${own} also holds pid ${stranger} (${commandOf(procRoot, stranger)}), which is not part of this run`);
          }
          refusal ??= shared.get(own)!;
          continue;
        }
        let unit = own;
        for (let parent = parentOf(unit); parent !== "/" && foreignIn(parent) === null && !hasHistory(parent); parent = parentOf(parent)) {
          unit = parent;
        }
        units.add(unit);
      }
      let leftOut: { processes: number; memoryBytes: number | null } | null = null;
      if (refusal !== null) {
        if (scopes.size === 0) return sampleOpts.fromScopes === true ? { gone: true } : { measured: false, reason: refusal };
        for (const [cgroup, reason] of shared) {
          if (inOtherScope(cgroup)) return { measured: false, reason };
          const other = otherScopeIn(cgroup);
          if (other !== null) {
            return { measured: false, reason: `cgroup ${cgroup} holds ${other.scope}, the scope of pid ${other.pid}, which is not part of this run` };
          }
        }
        units = scopes;
        const resident = outside.map((pid) => residentBytes(readText(path.join(procRoot, String(pid), "status")))).filter((b) => b !== null);
        leftOut = { processes: outside.length, memoryBytes: resident.length === 0 ? null : resident.reduce((sum, b) => sum + b, 0) };
      }
      if (units.size === 0) return { gone: true };
      const maximal = [...units].filter((u) => ![...units].some((other) => other !== u && isInside(u, other))).sort();

      let memoryCurrentBytes = 0;
      let memoryPeakBytes = 0;
      let cpuUsec = 0;
      const oomKills: Record<string, number> = {};
      for (const unit of maximal) {
        const dir = dirOf(unit);
        const peak = readNumber(path.join(dir, "memory.peak"));
        const current = readNumber(path.join(dir, "memory.current"));
        if (!fs.existsSync(dir)) return { gone: true };
        if (peak === null) return { measured: false, reason: `cgroup ${unit} has no memory.peak` };
        if (current === null) return { measured: false, reason: `cgroup ${unit} has no memory.current` };
        memoryPeakBytes += peak;
        memoryCurrentBytes += current;
        cpuUsec += usageUsec(readText(path.join(dir, "cpu.stat")));
        const kills = oomKillsIn(readText(path.join(dir, "memory.events")));
        if (kills !== null) oomKills[unit] = kills;
      }
      const wholeScopes = maximal.filter((unit) => scopes.has(unit));
      return {
        measured: true,
        memoryCurrentBytes,
        memoryPeakBytes,
        cpuUsec,
        units: maximal,
        wholeScopes,
        ...(Object.keys(oomKills).length === 0 ? {} : { oomKills }),
        ...(leftOut === null ? {} : { leftOut }),
      };
    },
  };
}

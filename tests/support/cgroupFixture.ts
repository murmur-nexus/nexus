// A fixture /proc and cgroup2 tree written into a temporary directory, for the tests that
// measure a run with the real cgroupReader and no real cgroup.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface Proc {
  pid: number;
  ppid: number;
  /** `0::<path>`, or the whole file when `raw`. */
  cgroup: string;
  raw?: boolean;
  comm?: string;
  /** Written NUL-separated to `<proc>/<pid>/cmdline` when given. */
  cmdline?: string[];
  /** Written to `<proc>/<pid>/comm` when given (`comm` above only names the process in `stat`). */
  commFile?: string;
  /** Written to `<proc>/<pid>/status` as its `VmRSS:` line when given. */
  rssKb?: number;
}

export interface Group {
  path: string;
  current?: number;
  peak?: number | null;
  usageUsec?: number;
  /** Written to `memory.events` with its `oom_kill` line when given; a string is the whole file. */
  events?: number | string;
}

export function fixture(procs: Proc[], groups: Group[]): { procRoot: string; cgroupRoot: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-cgroup-"));
  const procRoot = path.join(root, "proc");
  const cgroupRoot = path.join(root, "cgroup");
  fs.mkdirSync(procRoot, { recursive: true });
  fs.mkdirSync(cgroupRoot, { recursive: true });
  for (const g of groups) {
    const dir = path.join(cgroupRoot, g.path);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "memory.current"), `${g.current ?? 0}\n`);
    if (g.peak !== null) fs.writeFileSync(path.join(dir, "memory.peak"), `${g.peak ?? g.current ?? 0}\n`);
    fs.writeFileSync(path.join(dir, "cpu.stat"), `usage_usec ${g.usageUsec ?? 0}\nuser_usec 0\nsystem_usec 0\n`);
    if (g.events !== undefined) {
      const text = typeof g.events === "string" ? g.events : `low 0\nhigh 0\nmax 3\noom 1\noom_kill ${g.events}\noom_group_kill 0\n`;
      fs.writeFileSync(path.join(dir, "memory.events"), text);
    }
  }
  const members = new Map<string, number[]>();
  for (const p of procs) {
    const dir = path.join(procRoot, String(p.pid));
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "stat"), `${p.pid} (${p.comm ?? "proc"}) S ${p.ppid} ${p.pid} ${p.pid} 0 -1 4194560\n`);
    fs.writeFileSync(path.join(dir, "cgroup"), p.raw ? p.cgroup : `0::${p.cgroup}\n`);
    if (p.cmdline !== undefined) fs.writeFileSync(path.join(dir, "cmdline"), p.cmdline.map((arg) => `${arg}\0`).join(""));
    if (p.commFile !== undefined) fs.writeFileSync(path.join(dir, "comm"), `${p.commFile}\n`);
    if (p.rssKb !== undefined) fs.writeFileSync(path.join(dir, "status"), `Name:\t${p.comm ?? "proc"}\nVmRSS:\t  ${p.rssKb} kB\n`);
    if (!p.raw) members.set(p.cgroup, [...(members.get(p.cgroup) ?? []), p.pid]);
  }
  for (const g of groups) {
    const pids = members.get(g.path) ?? [];
    fs.writeFileSync(path.join(cgroupRoot, g.path, "cgroup.procs"), pids.map((p) => `${p}\n`).join(""));
  }
  return { procRoot, cgroupRoot };
}

export const APP = "/user.slice/user-1000.slice/user@1000.service/app.slice";

/** The host around a run: init, the nexus driver that launched it, and a stranger in a sibling scope. */
export function host(): { procs: Proc[]; groups: Group[] } {
  return {
    procs: [
      { pid: 1, ppid: 0, cgroup: "/init.scope" },
      { pid: 10, ppid: 1, cgroup: `${APP}/nexus.scope`, comm: "node" },
      { pid: 50, ppid: 1, cgroup: `${APP}/other.scope`, comm: "editor" },
    ],
    groups: [
      { path: "/init.scope" },
      { path: "/user.slice" },
      { path: "/user.slice/user-1000.slice" },
      { path: "/user.slice/user-1000.slice/user@1000.service" },
      { path: APP },
      { path: `${APP}/nexus.scope` },
      { path: `${APP}/other.scope`, current: 7e9 },
    ],
  };
}

/** A run in its own Murmur scope: `mur` (child of the driver), its harness and shell, and a helper reparented to init. */
export function ownScopeRun(murPid: number, extra: Partial<Group> = {}): { procs: Proc[]; groups: Group[]; scope: string } {
  const scope = `${APP}/murmur-${murPid}-0.scope`;
  return {
    scope,
    procs: [
      { pid: murPid, ppid: 10, cgroup: `${scope}/murmur-supervisor`, comm: "mur", cmdline: ["mur", "run", "--json"] },
      { pid: murPid + 1, ppid: murPid, cgroup: `${scope}/murmur-supervisor`, comm: "claude" },
      { pid: murPid + 2, ppid: murPid + 1, cgroup: `${scope}/murmur-ses_x-${murPid}-0`, comm: "sh" },
      // The session's namespace holder: forked by a creator child of mur that exited, so its parent is init.
      { pid: murPid + 18, ppid: 1, cgroup: `${scope}/murmur-supervisor`, comm: "mur-pidns-init", cmdline: ["mur", "run", "--json"] },
    ],
    groups: [
      { path: scope, current: 1_500_000_000, peak: 1_800_000_000, usageUsec: 5_000_000, ...extra },
      { path: `${scope}/murmur-supervisor`, current: 1_400_000_000, peak: 1_700_000_000, usageUsec: 4_000_000 },
      { path: `${scope}/murmur-ses_x-${murPid}-0`, current: 100_000_000, peak: 200_000_000, usageUsec: 1_000_000 },
    ],
  };
}

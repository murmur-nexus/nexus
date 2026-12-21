// Measuring a run from its cgroups, on fixture /proc and cgroup2 trees written
// into a temporary directory. The run's unit is the highest cgroup whose whole
// subtree holds only processes of its own process tree; the one name read is a
// Murmur transient scope named for a pid of the run's tree, counted whole.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { cgroupReader, cgroupMountPoint, murmurScopePid, probeMeasurement } from "../src/transit/resources/index.js";

interface Proc {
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
}

interface Group {
  path: string;
  current?: number;
  peak?: number | null;
  usageUsec?: number;
  /** Written to `memory.events` with its `oom_kill` line when given; a string is the whole file. */
  events?: number | string;
}

function fixture(procs: Proc[], groups: Group[]): { procRoot: string; cgroupRoot: string } {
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
    if (!p.raw) members.set(p.cgroup, [...(members.get(p.cgroup) ?? []), p.pid]);
  }
  for (const g of groups) {
    const pids = members.get(g.path) ?? [];
    fs.writeFileSync(path.join(cgroupRoot, g.path, "cgroup.procs"), pids.map((p) => `${p}\n`).join(""));
  }
  return { procRoot, cgroupRoot };
}

const APP = "/user.slice/user-1000.slice/user@1000.service/app.slice";

/** The host around a run: init, the nexus driver that launched it, and a stranger in a sibling scope. */
function host(): { procs: Proc[]; groups: Group[] } {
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

test("a capsule's runtime and harness in the supervisor leaf and its shell in the session scope measure as the whole transient scope", () => {
  const h = host();
  const scope = `${APP}/murmur-100-0.scope`;
  const f = fixture(
    [
      ...h.procs,
      { pid: 100, ppid: 10, cgroup: `${scope}/murmur-supervisor`, comm: "mur" },
      { pid: 101, ppid: 100, cgroup: `${scope}/murmur-supervisor`, comm: "claude (harness)" },
      { pid: 102, ppid: 101, cgroup: `${scope}/murmur-ses_x-100-0`, comm: "sh" },
    ],
    [
      ...h.groups,
      { path: scope, current: 1_500_000_000, peak: 1_800_000_000, usageUsec: 5_000_000 },
      { path: `${scope}/murmur-supervisor`, current: 1_400_000_000, peak: 1_700_000_000, usageUsec: 4_000_000 },
      { path: `${scope}/murmur-ses_x-100-0`, current: 100_000_000, peak: 200_000_000, usageUsec: 1_000_000 },
    ],
  );
  const sample = cgroupReader(f).sample([100]);
  assert.deepEqual(sample, {
    measured: true,
    memoryCurrentBytes: 1_500_000_000,
    memoryPeakBytes: 1_800_000_000,
    cpuUsec: 5_000_000,
    units: [scope],
    wholeScopes: [scope],
  });
});

test("a run alone under a long-lived parent stops below it: the parent's counters carry cgroups no longer there", () => {
  const scope = `${APP}/murmur-100-0.scope`;
  const user = "/user.slice/user-1000.slice/user@1000.service";
  const f = fixture(
    [
      { pid: 1, ppid: 0, cgroup: "/init.scope" },
      // The driver sits in a login session, outside the user manager.
      { pid: 10, ppid: 1, cgroup: "/user.slice/user-1000.slice/session-3.scope", comm: "node" },
      { pid: 100, ppid: 10, cgroup: `${scope}/murmur-supervisor`, comm: "mur" },
      { pid: 102, ppid: 100, cgroup: `${scope}/murmur-ses_x-100-0`, comm: "sh" },
    ],
    [
      { path: "/init.scope" },
      { path: "/user.slice" },
      { path: "/user.slice/user-1000.slice" },
      { path: "/user.slice/user-1000.slice/session-3.scope" },
      // Every earlier run's usage and peak, folded in as their scopes were removed.
      { path: user, current: 2e9, peak: 9e9, usageUsec: 70_000_000 },
      { path: APP, current: 2e9, peak: 9e9, usageUsec: 63_000_000 },
      { path: `${APP}/dbus.socket` },
      { path: scope, current: 1e9, peak: 1.2e9, usageUsec: 5_050_000 },
      { path: `${scope}/murmur-supervisor`, current: 9e8, peak: 1e9, usageUsec: 4_000_000 },
      { path: `${scope}/murmur-ses_x-100-0`, current: 1e8, peak: 2e8, usageUsec: 1_000_000 },
    ],
  );
  const sample = cgroupReader(f).sample([100]);
  assert.ok(sample.gone !== true && sample.measured, JSON.stringify(sample));
  assert.deepEqual(sample.units, [scope], "the run's own scope is its unit; app.slice above it is never climbed into");
  assert.deepEqual(sample.wholeScopes, [scope]);
  assert.equal(sample.memoryPeakBytes, 1.2e9);
});

test("a leaf shared with a process outside the run is not measured, and the reason names that pid and its command", () => {
  const h = host();
  const shared = `${APP}/shared.scope`;
  const f = fixture(
    [...h.procs, { pid: 100, ppid: 10, cgroup: shared }, { pid: 51, ppid: 1, cgroup: shared, cmdline: ["editor", "--wait", "notes.txt"] }],
    [...h.groups, { path: shared, current: 3e9 }],
  );
  assert.deepEqual(cgroupReader(f).sample([100]), {
    measured: false,
    reason: `cgroup ${shared} also holds pid 51 (editor --wait notes.txt), which is not part of this run`,
  });
});

test("the foreign pid's command falls back to its comm, then to `exited`, and a long one is cut", () => {
  const h = host();
  const shared = `${APP}/shared.scope`;
  const reasonWith = (stranger: Partial<Proc>): string => {
    const f = fixture(
      [...h.procs, { pid: 100, ppid: 10, cgroup: shared }, { pid: 51, ppid: 1, cgroup: shared, ...stranger }],
      [...h.groups, { path: shared, current: 3e9 }],
    );
    const sample = cgroupReader(f).sample([100]);
    assert.ok(sample.gone !== true && !sample.measured, JSON.stringify(sample));
    return sample.reason;
  };
  // A kernel thread or zombie has an empty cmdline.
  assert.equal(reasonWith({ cmdline: [], commFile: "kworker/u8:2" }), `cgroup ${shared} also holds pid 51 (kworker/u8:2), which is not part of this run`);
  assert.equal(reasonWith({ commFile: "sleep" }), `cgroup ${shared} also holds pid 51 (sleep), which is not part of this run`);
  assert.equal(reasonWith({}), `cgroup ${shared} also holds pid 51 (exited), which is not part of this run`);
  const long = ["node", `/opt/${"x".repeat(200)}/server.js`];
  const command = long.join(" ");
  assert.equal(
    reasonWith({ cmdline: long }),
    `cgroup ${shared} also holds pid 51 (${command.slice(0, 119)}…), which is not part of this run`,
  );
  assert.equal(command.slice(0, 119).length + 1, 120);
});

test("a run whose processes sit in two separate exclusive cgroups is the sum of both", () => {
  const h = host();
  const f = fixture(
    [
      ...h.procs,
      { pid: 100, ppid: 10, cgroup: `${APP}/a.scope/x` },
      { pid: 200, ppid: 100, cgroup: `${APP}/b.scope` },
    ],
    [
      ...h.groups,
      { path: `${APP}/a.scope`, current: 1e9, peak: 2e9, usageUsec: 3_000_000 },
      { path: `${APP}/a.scope/x`, current: 1e9, peak: 2e9, usageUsec: 3_000_000 },
      { path: `${APP}/b.scope`, current: 5e8, peak: 6e8, usageUsec: 1_000_000 },
    ],
  );
  assert.deepEqual(cgroupReader(f).sample([100]), {
    measured: true,
    memoryCurrentBytes: 1.5e9,
    memoryPeakBytes: 2.6e9,
    cpuUsec: 4_000_000,
    units: [`${APP}/a.scope`, `${APP}/b.scope`],
    wholeScopes: [],
  });
});

test("names mean nothing: any exclusive subtree is a unit, and the root never is", () => {
  const f = fixture(
    [
      { pid: 1, ppid: 0, cgroup: "/q" },
      { pid: 100, ppid: 1, cgroup: "/whatever/deep/leaf" },
      { pid: 101, ppid: 100, cgroup: "/whatever/other" },
    ],
    [
      { path: "/q" },
      { path: "/whatever", current: 9e8, peak: 9e8, usageUsec: 7 },
      { path: "/whatever/deep" },
      { path: "/whatever/deep/leaf" },
      { path: "/whatever/other" },
    ],
  );
  const sample = cgroupReader(f).sample([100]);
  assert.ok(sample.gone !== true && sample.measured, JSON.stringify(sample));
  assert.deepEqual(sample.units, ["/whatever"]);
  assert.deepEqual(sample.wholeScopes, []);
});

test("without a 0:: line the run is not measured: no cgroup v2 hierarchy", () => {
  const f = fixture([{ pid: 100, ppid: 1, cgroup: "1:name=systemd:/foo\n", raw: true }], []);
  assert.deepEqual(cgroupReader(f).sample([100]), { measured: false, reason: "no cgroup v2 hierarchy" });
});

test("a unit without memory.peak is not measured, and says so", () => {
  const h = host();
  const scope = `${APP}/old-kernel.scope`;
  const f = fixture([...h.procs, { pid: 100, ppid: 10, cgroup: scope }], [...h.groups, { path: scope, current: 1e9, peak: null }]);
  assert.deepEqual(cgroupReader(f).sample([100]), { measured: false, reason: `cgroup ${scope} has no memory.peak` });
});

test("a root pid that is gone is gone", () => {
  const h = host();
  const f = fixture(h.procs, h.groups);
  assert.deepEqual(cgroupReader(f).sample([4242]), { gone: true });
});

test("the reader never writes", () => {
  const h = host();
  const scope = `${APP}/murmur-100-0.scope`;
  const f = fixture([...h.procs, { pid: 100, ppid: 10, cgroup: scope }], [...h.groups, { path: scope, current: 1 }]);
  const snapshot = (dir: string): string[] =>
    fs.readdirSync(dir, { recursive: true, withFileTypes: true }).map((e) => {
      const file = path.join(e.parentPath, e.name);
      return e.isFile() ? `${file}:${fs.readFileSync(file, "utf8")}` : file;
    }).sort();
  const before = [...snapshot(f.procRoot), ...snapshot(f.cgroupRoot)];
  cgroupReader(f).sample([100]);
  assert.deepEqual([...snapshot(f.procRoot), ...snapshot(f.cgroupRoot)], before);
});

test("the cgroup2 mount point comes from mountinfo, else /sys/fs/cgroup; probeMeasurement says what is missing", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-mountinfo-"));
  fs.mkdirSync(path.join(root, "self"));
  fs.writeFileSync(
    path.join(root, "self", "mountinfo"),
    "22 1 0:21 / /proc rw,nosuid - proc proc rw\n35 24 0:30 / /mnt/cg\\040two rw,nosuid shared:9 - cgroup2 cgroup2 rw,nsdelegate\n",
  );
  assert.equal(cgroupMountPoint(root), "/mnt/cg two");
  assert.equal(cgroupMountPoint(path.join(root, "nowhere")), "/sys/fs/cgroup");

  fs.writeFileSync(path.join(root, "self", "cgroup"), "1:name=systemd:/x\n");
  assert.deepEqual(probeMeasurement({ procRoot: root, cgroupRoot: root }), { available: false, reason: "no cgroup v2 hierarchy" });
  fs.writeFileSync(path.join(root, "self", "cgroup"), "0::/me\n");
  fs.mkdirSync(path.join(root, "cg", "me"), { recursive: true });
  assert.deepEqual(probeMeasurement({ procRoot: root, cgroupRoot: path.join(root, "cg") }), {
    available: false,
    reason: "this kernel has no memory.peak (Linux 5.19 or later)",
  });
  fs.writeFileSync(path.join(root, "cg", "me", "memory.peak"), "0\n");
  assert.deepEqual(probeMeasurement({ procRoot: root, cgroupRoot: path.join(root, "cg") }), { available: true });
});

test("murmurScopePid reads the pid a Murmur transient scope is named for, and nothing else", () => {
  const cases: [string, number | null][] = [
    ["murmur-12-0.scope", 12],
    ["murmur-224924-3.scope", 224924],
    ["murmur-12-p", null],
    ["murmur-x-0.scope", null],
    ["murmur--0.scope", null],
    ["murmur-0-0.scope", null],
    ["murmur-supervisor", null],
    ["murmur-ses_x-12-0", null],
    ["murmur-12-0.scope/", null],
    ["murmur-99999999999999999999-0.scope", null],
  ];
  for (const [name, pid] of cases) assert.equal(murmurScopePid(name), pid, name);
});

/** A run in its own Murmur scope: `mur` (child of the driver), its harness and shell, and a helper reparented to init. */
function ownScopeRun(murPid: number, extra: Partial<Group> = {}): { procs: Proc[]; groups: Group[]; scope: string } {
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

test("own scope with a helper: a supervisor-leaf pid outside mur's tree does not stop the run's own scope being counted whole", () => {
  const h = host();
  const run = ownScopeRun(100);
  const f = fixture([...h.procs, ...run.procs], [...h.groups, ...run.groups]);
  assert.deepEqual(cgroupReader(f).sample([100]), {
    measured: true,
    memoryCurrentBytes: 1_500_000_000,
    memoryPeakBytes: 1_800_000_000,
    cpuUsec: 5_000_000,
    units: [run.scope],
    wholeScopes: [run.scope],
  });
});

test("missing cgroup: a run whose own cgroup directory does not exist is gone, not an error", () => {
  const h = host();
  const f = fixture(
    [...h.procs, { pid: 100, ppid: 10, cgroup: `${APP}/murmur-100-0.scope/murmur-supervisor`, comm: "mur" }],
    h.groups,
  );
  assert.deepEqual(cgroupReader(f).sample([100]), { gone: true });
});

test("single pid: alone in a plain scope it is measured with no whole scope; alone in its own Murmur scope it is counted whole", () => {
  const h = host();
  const solo = `${APP}/solo.scope`;
  const plain = fixture([...h.procs, { pid: 100, ppid: 10, cgroup: solo }], [...h.groups, { path: solo, current: 4e8, peak: 5e8, usageUsec: 9 }]);
  assert.deepEqual(cgroupReader(plain).sample([100]), {
    measured: true,
    memoryCurrentBytes: 4e8,
    memoryPeakBytes: 5e8,
    cpuUsec: 9,
    units: [solo],
    wholeScopes: [],
  });

  const scope = `${APP}/murmur-100-0.scope`;
  const own = fixture(
    [...h.procs, { pid: 100, ppid: 10, cgroup: `${scope}/murmur-supervisor` }],
    [...h.groups, { path: scope, current: 3e8, peak: 6e8, usageUsec: 11 }, { path: `${scope}/murmur-supervisor`, current: 3e8, peak: 6e8, usageUsec: 11 }],
  );
  assert.deepEqual(cgroupReader(own).sample([100]), {
    measured: true,
    memoryCurrentBytes: 3e8,
    memoryPeakBytes: 6e8,
    cpuUsec: 11,
    units: [scope],
    wholeScopes: [scope],
  });
});

test("two runs side by side: each counts only its own scope, and a pid in the other run's scope is never counted", () => {
  const h = host();
  const a = ownScopeRun(100);
  const b = ownScopeRun(200, { current: 2e8, peak: 3e8, usageUsec: 700_000 });
  const f = fixture([...h.procs, ...a.procs, ...b.procs], [...h.groups, ...a.groups, ...b.groups]);
  const reader = cgroupReader(f);
  assert.deepEqual(reader.sample([100]), {
    measured: true,
    memoryCurrentBytes: 1_500_000_000,
    memoryPeakBytes: 1_800_000_000,
    cpuUsec: 5_000_000,
    units: [a.scope],
    wholeScopes: [a.scope],
  });
  assert.deepEqual(reader.sample([200]), {
    measured: true,
    memoryCurrentBytes: 2e8,
    memoryPeakBytes: 3e8,
    cpuUsec: 700_000,
    units: [b.scope],
    wholeScopes: [b.scope],
  });
});

test("a run whose own child sits in another run's scope is not measured, and the reason names a pid of that run with its command", () => {
  const h = host();
  const a = ownScopeRun(100);
  const b = ownScopeRun(200);
  const f = fixture(
    [...h.procs, ...a.procs, ...b.procs, { pid: 105, ppid: 100, cgroup: `${b.scope}/murmur-supervisor`, comm: "stray" }],
    [...h.groups, ...a.groups, ...b.groups],
  );
  const sample = cgroupReader(f).sample([100]);
  assert.ok(sample.gone !== true && !sample.measured, JSON.stringify(sample));
  assert.equal(sample.reason, `cgroup ${b.scope}/murmur-supervisor also holds pid 200 (mur run --json), which is not part of this run`);
});

test("another run's scope nested inside a run's own scope makes the run unmeasured", () => {
  const h = host();
  const a = ownScopeRun(100);
  const nested = `${a.scope}/murmur-300-0.scope`;
  const f = fixture(
    [...h.procs, ...a.procs, { pid: 301, ppid: 1, cgroup: nested, comm: "mur" }],
    [...h.groups, ...a.groups, { path: nested, current: 5e8 }],
  );
  assert.deepEqual(cgroupReader(f).sample([100]), {
    measured: false,
    reason: `cgroup ${a.scope} holds ${nested}, the scope of pid 300, which is not part of this run`,
  });
});

test("a scope named for a pid outside the run is never counted whole: the foreign-pid rule applies", () => {
  const h = host();
  const scope = `${APP}/murmur-999-0.scope`;
  const f = fixture(
    [...h.procs, { pid: 100, ppid: 10, cgroup: scope }, { pid: 77, ppid: 1, cgroup: scope, cmdline: ["sleep", "600"] }],
    [...h.groups, { path: scope, current: 1e9 }],
  );
  assert.deepEqual(cgroupReader(f).sample([100]), {
    measured: false,
    reason: `cgroup ${scope} also holds pid 77 (sleep 600), which is not part of this run`,
  });
});

// f3316fa8: a run killed at its memory limit. Each unit's memory.events oom_kill is read; a
// unit with no file, or no oom_kill line, is left out, and with none the key is absent.
test("oomKills: each unit's memory.events oom_kill, and a unit without the file or line left out", () => {
  const h = host();
  const run = ownScopeRun(100, { events: 2 });
  const f = fixture([...h.procs, ...run.procs], [...h.groups, ...run.groups]);
  const sample = cgroupReader(f).sample([100]);
  assert.ok(sample.gone !== true && sample.measured, JSON.stringify(sample));
  assert.deepEqual(sample.oomKills, { [run.scope]: 2 });

  // Two units: one counts, one has a memory.events with no oom_kill line, so it is left out.
  const a = `${APP}/a.scope`;
  const b = `${APP}/b.scope`;
  const two = fixture(
    [...h.procs, { pid: 200, ppid: 10, cgroup: a }, { pid: 201, ppid: 200, cgroup: b }],
    [...h.groups, { path: a, events: 1 }, { path: b, events: "low 0\nhigh 0\n" }],
  );
  const both = cgroupReader(two).sample([200]);
  assert.ok(both.gone !== true && both.measured, JSON.stringify(both));
  assert.deepEqual(both.units, [a, b]);
  assert.deepEqual(both.oomKills, { [a]: 1 });

  // No unit has the file: the key is absent, as on a planted sample.
  const none = fixture([...h.procs, ...ownScopeRun(300).procs], [...h.groups, ...ownScopeRun(300).groups]);
  const plain = cgroupReader(none).sample([300]);
  assert.ok(plain.gone !== true && plain.measured);
  assert.equal("oomKills" in plain, false);
});

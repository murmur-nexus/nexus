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
import { APP, fixture, host, ownScopeRun, type Group, type Proc } from "./support/cgroupFixture.js";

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

/** The unit of the board's daemon. */
const SERVICE = `${APP}/nexus-transit-b.service`;
const DAEMON_REFUSAL = `cgroup ${SERVICE} also holds pid 10 (node nexus transit daemon), which is not part of this run`;

/**
 * The daemon (pid 10) and, in its group, the `mur run --roster` it launched (pid 90, 45_056_000
 * bytes resident). `under` makes a run of ownScopeRun a member of pid 90's.
 */
function daemonHost(launcher: Partial<Proc> = {}): { procs: Proc[]; groups: Group[]; under(run: { procs: Proc[] }): Proc[] } {
  const h = host();
  return {
    procs: [
      ...h.procs.filter((p) => p.pid !== 10),
      { pid: 10, ppid: 1, cgroup: SERVICE, comm: "node", cmdline: ["node", "nexus", "transit", "daemon"], rssKb: 900_000 },
      { pid: 90, ppid: 10, cgroup: SERVICE, comm: "mur", rssKb: 44_000, ...launcher },
    ],
    groups: [...h.groups, { path: SERVICE, current: 6e9, peak: 8e9, usageUsec: 90_000_000 }],
    under: (run) => run.procs.map((p) => (p.ppid === 10 ? { ...p, ppid: 90 } : p)),
  };
}

const LEFT_OUT = { processes: 1, memoryBytes: 45_056_000 };

test("the launching mur in the daemon's group: the run is measured from its capsule's scope alone, and says what it left out", () => {
  const d = daemonHost();
  const run = ownScopeRun(100, { events: 1 });
  const f = fixture([...d.procs, ...d.under(run)], [...d.groups, ...run.groups]);
  const expected = {
    measured: true,
    memoryCurrentBytes: 1_500_000_000,
    memoryPeakBytes: 1_800_000_000,
    cpuUsec: 5_000_000,
    units: [run.scope],
    wholeScopes: [run.scope],
    oomKills: { [run.scope]: 1 },
    leftOut: LEFT_OUT,
  };
  assert.deepEqual(cgroupReader(f).sample([90]), expected);
  assert.deepEqual(cgroupReader(f).sample([90], { fromScopes: true }), expected, "fromScopes changes nothing while a scope is left");
});

test("the launching mur in the daemon's group, the capsule's scope below that group: measured the same", () => {
  const d = daemonHost();
  const run = ownScopeRun(100);
  const below = (cgroup: string): string => cgroup.replace(APP, SERVICE);
  const f = fixture(
    [...d.procs, ...d.under(run).map((p) => ({ ...p, cgroup: below(p.cgroup) }))],
    [...d.groups, ...run.groups.map((g) => ({ ...g, path: below(g.path) }))],
  );
  assert.deepEqual(cgroupReader(f).sample([90]), {
    measured: true,
    memoryCurrentBytes: 1_500_000_000,
    memoryPeakBytes: 1_800_000_000,
    cpuUsec: 5_000_000,
    units: [below(run.scope)],
    wholeScopes: [below(run.scope)],
    leftOut: LEFT_OUT,
  });
});

test("the launching mur in the daemon's group, two members in two scopes: the sum of both", () => {
  const d = daemonHost();
  const a = ownScopeRun(100);
  const b = ownScopeRun(200, { current: 2e8, peak: 3e8, usageUsec: 700_000 });
  const f = fixture([...d.procs, ...d.under(a), ...d.under(b)], [...d.groups, ...a.groups, ...b.groups]);
  assert.deepEqual(cgroupReader(f).sample([90]), {
    measured: true,
    memoryCurrentBytes: 1_700_000_000,
    memoryPeakBytes: 2_100_000_000,
    cpuUsec: 5_700_000,
    units: [a.scope, b.scope],
    wholeScopes: [a.scope, b.scope],
    leftOut: LEFT_OUT,
  });
});

test("the launching mur in the root group: measured from its capsule's scope, and refused without one", () => {
  const d = daemonHost({ cgroup: "/" });
  const run = ownScopeRun(100);
  const f = fixture([...d.procs, ...d.under(run)], [...d.groups, ...run.groups]);
  assert.deepEqual(cgroupReader(f).sample([90]), {
    measured: true,
    memoryCurrentBytes: 1_500_000_000,
    memoryPeakBytes: 1_800_000_000,
    cpuUsec: 5_000_000,
    units: [run.scope],
    wholeScopes: [run.scope],
    leftOut: LEFT_OUT,
  });
  assert.deepEqual(cgroupReader(fixture(d.procs, d.groups)).sample([90]), { measured: false, reason: "pid 90 of this run is in the root cgroup" });
});

test("a run in the daemon's group with no scope is refused; one measured from its scopes before is gone", () => {
  const d = daemonHost();
  const reader = cgroupReader(fixture(d.procs, d.groups));
  assert.deepEqual(reader.sample([90]), { measured: false, reason: DAEMON_REFUSAL });
  assert.deepEqual(reader.sample([90], { fromScopes: false }), { measured: false, reason: DAEMON_REFUSAL });
  assert.deepEqual(reader.sample([90], { fromScopes: true }), { gone: true });
});

test("leftOut.memoryBytes is null when no process left out has a status file, and sums those that do", () => {
  const run = ownScopeRun(100);
  const leftOutWith = (launcher: Partial<Proc>, more: Proc[] = []): unknown => {
    const d = daemonHost(launcher);
    const sample = cgroupReader(fixture([...d.procs, ...d.under(run), ...more], [...d.groups, ...run.groups])).sample([90]);
    assert.ok(sample.gone !== true && sample.measured, JSON.stringify(sample));
    return sample.leftOut;
  };
  assert.deepEqual(leftOutWith({ rssKb: undefined }), { processes: 1, memoryBytes: null });
  assert.deepEqual(
    leftOutWith({}, [
      { pid: 91, ppid: 90, cgroup: SERVICE, rssKb: 1_000 },
      { pid: 92, ppid: 90, cgroup: SERVICE },
    ]),
    { processes: 3, memoryBytes: 45_000 * 1024 },
  );
});

test("two runs launched by one daemon: each is measured from its own scope alone", () => {
  const d = daemonHost();
  const a = ownScopeRun(100);
  const b = ownScopeRun(200, { current: 2e8, peak: 3e8, usageUsec: 700_000 });
  const second: Proc = { pid: 95, ppid: 10, cgroup: SERVICE, comm: "mur", rssKb: 10_000 };
  const f = fixture(
    [...d.procs, second, ...d.under(a), ...b.procs.map((p) => (p.ppid === 10 ? { ...p, ppid: 95 } : p))],
    [...d.groups, ...a.groups, ...b.groups],
  );
  const reader = cgroupReader(f);
  assert.deepEqual(reader.sample([90]), {
    measured: true,
    memoryCurrentBytes: 1_500_000_000,
    memoryPeakBytes: 1_800_000_000,
    cpuUsec: 5_000_000,
    units: [a.scope],
    wholeScopes: [a.scope],
    leftOut: LEFT_OUT,
  });
  assert.deepEqual(reader.sample([95]), {
    measured: true,
    memoryCurrentBytes: 2e8,
    memoryPeakBytes: 3e8,
    cpuUsec: 700_000,
    units: [b.scope],
    wholeScopes: [b.scope],
    leftOut: { processes: 1, memoryBytes: 10_240_000 },
  });
});

test("a run with a scope is still refused when the group it shares holds another run's scope", () => {
  const d = daemonHost();
  const run = ownScopeRun(100);
  const other = `${SERVICE}/murmur-300-0.scope`;
  const f = fixture(
    [...d.procs, ...d.under(run), { pid: 300, ppid: 1, cgroup: other, comm: "mur" }],
    [...d.groups, ...run.groups, { path: other, current: 5e8 }],
  );
  assert.deepEqual(cgroupReader(f).sample([90]), {
    measured: false,
    reason: `cgroup ${SERVICE} holds ${other}, the scope of pid 300, which is not part of this run`,
  });
});

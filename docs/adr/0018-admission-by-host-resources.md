# ADR 0018 — Admission by What the Host Can Carry

**Status:** Accepted
**Date:** 2026-11-05 (amended 2026-11-06: the idle-host rule, `expected_memory`, memory off Linux)
**Amended:** 2026-12-20 (card 5a1073bf): a run's cores peak is recorded beside its CPU time, and is not used for admission (decision 5c).
**Amends:** ADR 0016 (concurrency is counted in capsules). Card ad46b943.

## Context

ADR 0016 counts capsules, and lets a project (`max_concurrent_capsules`) and a driver
(`--max-capsules`) put a ceiling on the count. A count is a guess about memory and cores made once,
by a person, for every capsule alike. A load test on a 4 vCPU, 15 GiB host with no swap showed what
happens when the guess is wrong: a busy board started capsules up to its count and ran the host out
of memory. One capsule's run peaks at a few hundred megabytes, another's at several gigabytes, and
the same stage's runs peak alike from run to run. The limit that protects the machine has to read
the machine, and has to learn what each stage's runs take.

## Decision

1. **Counts stay, as ceilings.** Stage `concurrency`, project `max_concurrent_capsules` and machine
   `--max-capsules` are checked first, exactly as before. `auto` (and absent) means no count
   ceiling. A number is a ceiling on top of the host rules.

2. **Memory is a hard rule.** Before a run is claimed, Transit reads the host's `MemAvailable`. From
   it, it takes the reserve (`capacity.memory_reserve`, default 1 GiB) and what every running
   Transit capsule on the machine may still grow to: each one's expected peak less the
   `memory.current` its sampler last read (all of it when not measured yet). What is left must
   cover this run's expected peak, or the card waits (`capacity: memory: …`). A **measured**
   expectation is always a hard rule. Two cases pass the rule without that fit:

   - **The idle-host rule.** An expectation that is not measured yet (it comes from the capsule's
     caps or the stage's `expected_memory`) is admitted when no Transit capsule run holds a live
     lease anywhere on the machine and available memory is above the reserve. Measuring is the only
     way a stage learns, and the caps are an upper bound most runs never reach: without this, a run
     whose caps exceed the host's free memory would wait forever and its stage would never be
     measured. On a 9 GB host a 2-member roster at mur's defaults (8.6 GB) never started. The run's
     own `cgroup_memory_bytes` bounds each capsule that declares one. The machine lock (6) makes
     this one run at a time machine-wide: a second driver sees the first's lease running. A wait on
     an unmeasured expectation with something running says so: `released when memory frees, or
     once no capsule runs on this machine`.
   - **Available memory is unknown.** The rule reads Linux's `/proc/meminfo` `MemAvailable`. Without
     it, memory is not checked, at admission or at claim, and `nexus transit capacity` prints
     `memory  not checked: <reason>`. Off Linux there is no figure to use: macOS's free-page count
     (what `os.freemem()` reports) leaves out inactive and purgeable pages the system reclaims, is
     usually far below what can be used, and would hold every run. A reclaimable figure such as
     `vm_stat`'s is left for a later change, when a macOS host can test it. CPU, spacing and the
     count ceilings still apply.

3. **CPU is a soft rule.** The expected cores of the runs on the machine, plus this run's, must stay
   at or below vCPUs × `capacity.cpu_factor` (default 1.25). A run with no other capsule running is
   always admitted, so a stage whose runs need more cores than the host has still runs, one at a
   time. Host CPU pressure is never read: a soft budget on expected cores is predictable, and
   pressure lags the runs that cause it.

4. **Heavy starts are spread.** Two runs of one stage do not start within `start_spacing_secs` of
   each other. Without the setting, the spacing is learned: the 90th percentile of the stage's
   measured ramp times (start to the first sample at 90% of the run's peak), once three are known.

5. **Profiles live in the board.** When a capsule run ends, the driver records in the content file
   (`run_profiles`, content migration 9) its peak memory, CPU seconds and ramp, keyed by stage
   address and capsule (`manifest:<sha256>`, `installed:<capsule>@<version>`,
   `roster:<sha256>`). Until three runs are measured, a run's expected peak is the stage's
   `expected_memory` when it is set, and otherwise its capsule's declared caps
   (`capabilities.resources`, else mur's defaults: 4 GiB and 1 core); after that it is the 90th
   percentile of the newest twenty. Profiles outlive the card they name. A run Transit stopped by
   hand is not recorded.

5a. **`expected_memory` is the person's control.** A stage's `expected_memory` (a size, beside
   `start_spacing_secs`) states what one run of the stage needs at its peak: the whole run's
   figure, a team's included. It replaces the caps' memory until three runs are measured (cores stay
   the caps'). It is how a person states the need of a team, an installed capsule, or a stage whose
   runs cannot be measured (see below), so that such runs share the host instead of each waiting
   for an idle machine.

5b. **Installed capsules and rosters expect mur's defaults.** A roster lists its members as
   installed coordinates (`capsule: local/demo-lead`, `version: 0.1.0`); the roster directory holds
   only `roster.yaml`. An installed capsule's manifest exists only inside its `.mur.zip` in mur's
   artifact store, and nothing exposes it: `mur list` is a table with no `--json` and no path, no mur
   command prints an installed artifact's manifest or store path, and `mur doctor`'s `Memory bound`
   block covers only the project's own manifest. nexus does not compute mur store paths (card
   0411b7b0 settled that for skills). So an installed capsule expects 4 GiB and 1 core, and a roster
   4 GiB and 1 core per declared member; `nexus transit capacity` gives the reason in the profile's
   note. The idle-host rule and `expected_memory` keep this from stranding a team.

5c. **The cores peak is recorded for limits, not for admission** (2026-12-20). Beside the CPU time, a
   profile row holds the run's largest use between two samples (`peak_cores_milli`, content schema
   v15, in thousandths of a core). `nexus transit capacity` suggests a memory and a CPU limit from
   the largest peaks, from one measured run on, and writes nothing. Admission keeps the average:
   cores are a soft budget that runs share over their life, while a CPU limit is felt at the
   busiest moment, so a limit taken from the average would slow it. A reading needs two measured
   samples of the same cgroups at least a second apart, because a cgroup's counter says nothing
   about another's. A run without one has no cores peak, and no CPU limit is suggested from it.

5d. **Caps a package sizes from the host** (2026-12-21). A package parameter with `auto: cpu` or
   `auto: memory` is worked out at install on the machine that installs. On `auto: cpu` the manifest
   declares no `cgroup_cpu_percent`, so its caps count 1 core, as for any manifest that declares
   none; on `auto: memory` its `cgroup_memory_bytes` is the host's total memory less
   `capacity.memory_reserve`, divided by `max_concurrent_capsules`. Admission reads these caps as it
   reads any other: nothing here changes. `runtime-rust-sdlc` 0.23.0 puts every stage on `auto`.

5e. **An `auto` memory limit the kernel reaches is raised and learned** (2026-12-21, card f3316fa8).
   When the kernel kills a process at a capsule's `auto: memory` limit (cgroup `memory.events`
   `oom_kill`, or a trace line whose `resource_limit` is `cgroup_memory_bytes`), the board raises the
   limit to the larger of twice it and 1.5 times the run's peak, rounded up to 512 MiB and capped at
   the host's total memory less `capacity.memory_reserve`, and runs the card again in the same visit,
   at most twice. The raised limit is kept in `.nexus/transit/learned-limits.json`, a file of the
   machine, and later runs start at it through a copy of the manifest beside the installed one.
   It is kept outside the manifest because the installed manifest is the package's, which `preset
   verify` compares and an install rewrites; and outside the profile key because a run profile is
   keyed by the manifest's content, and a learned limit that changed the key would start the stage
   over with no measured run each time it is raised. Admission counts the learned bytes in place of
   the manifest's caps. A limit given with `--set`, or an edited manifest, is never raised.

6. **The claim-time check is under the machine lock.** The expected demand is written on the lease
   (lease migration 5). The machine budget, under the machine file's write lock it already takes for
   `--max-capsules`, reads the host and every registered lease file's running demand and refuses
   `memory` or `cpu` before the board's claim. Two drivers cannot both take the last room. Without a
   machine file (it failed to open; the driver warned), a driver's own board is the running set and
   only admission, not the claim, checks.

7. **Nothing is taken back.** Admission decides what starts. Nothing running is stopped, paused or
   signalled because of memory, CPU or spacing.

## How a run is measured

mur reports no cgroup path. `CgroupScopeReport` carries a status, an errno and a reason only; a
`delegated` scope "carries no path because the path differs between processes", and neither
`mur ps --json`, a run's JSON nor its trace names one. So nexus derives the cgroup from what the
kernel says, and reads a directory name in one case only (the run's own Murmur scope, below):

- The run's process tree is the launched mur runtime's pid and all its descendants, from one scan
  of `/proc/*/stat`.
- Each process's cgroup is the `0::` line of its `/proc/<pid>/cgroup`.
- If that cgroup, or the nearest cgroup above it, is named `murmur-<pid>-<n>.scope` for a pid of
  the run's own tree, it is the transient scope mur moved itself into, and that whole scope is the
  process's unit: no foreign-pid check inside it, no climb above it, no history check on it. The
  profile row records the run as counted whole (`whole_scope`, content schema v14) and
  `nexus transit capacity` says so. mur keeps its own helpers in that scope's `murmur-supervisor`
  leaf outside the `mur` process tree: on this machine a contained run's leaf held
  `mur-pidns-init`, the session's network-namespace holder and pid 1 of the session's PID
  namespace. A creator child of mur forks it and then exits, so the holder's parent is pid 1 and
  it is not mur's descendant. Its cmdline is mur's own (it was forked, not exec'd). Before this
  rule such runs were refused (round 10 of the rust-sdlc proof measured 1 run of 12). A
  scope named for any other pid is another run's and is never counted: a run's scope holding one
  (`murmur-<q>-<n>.scope`, `q` outside the tree) makes the run unmeasured. Under an adopted
  delegated parent murmur names the scope `murmur-<pid>-p`; that form is not read and keeps the
  rule below.
- From there it walks up to the highest cgroup whose whole subtree (every `cgroup.procs` beneath it)
  holds only processes of that tree, stopping below the hierarchy root. A process whose own cgroup
  already holds a foreign pid makes the run unmeasured, with that reason; its stage keeps its caps.
  The reason names the foreign process's command (its cmdline, else its comm, else `exited`) as well
  as its pid.
- It never climbs into a parent whose counters hold history. A run alone under a long-lived parent
  (systemd's `app.slice`) passes the subtree test, but that parent's `cpu.stat` and `memory.peak`
  carry every cgroup ever beneath it: on the load-test host, with one Design run live, `app.slice`
  read 63 s of CPU and a 687 MB peak, and the first build recorded Design runs at 4.7 cores. In
  cgroup v2 a parent's `usage_usec` is exactly its own processes' plus its live children's plus its
  removed children's, so a parent is climbed into only when its `usage_usec` is no more than its
  live children's sum, plus a slack (200 ms or 2%) for read races and the moment mur spends in its
  new scope before stepping into a leaf. cgroupfs directory times cannot stand in for this: kernfs
  reports no birth time, and its change times move.
- The run is the sum of the distinct maximal units' `memory.current`, `memory.peak` and
  `cpu.stat usage_usec`, sampled every 5 s while it runs (the session's cgroups are removed when it
  ends). The profile keeps the largest peak and the largest (cumulative) CPU reading, so a sample
  that saw a smaller unit than an earlier one never lowers either.
- A run is measured only when its samples agree. Unmeasured samples before the first measured one
  are ignored (the runtime still finding its own cgroup). An unmeasured sample after a measured one
  makes the whole run unmeasured, with that sample's reason. On the load-test host, a Work run's
  shell started a CPU ballast that daemonizes: its parent became pid 1, so it sits in the run's
  session scope without being in the run's process tree. Every sample after it was unmeasured,
  while the early ones had measured the runtime's leaf alone (~35 MB); counting the run as measured
  recorded Work at a 0.0 GB peak and let eight Work runs start at once.

Without a cgroup v2 hierarchy, or without `memory.peak` (Linux before 5.19), runs are unmeasured and
expected peaks stay at the caps; `nexus transit capacity` says so.

### The harness finding

Read in murmur `crates/capsule-runtime`: each session's native subprocess tree gets a scope
`<base>/murmur-<session>-<pid>-<serial>`. When the systemd user bus allows it, the runtime first
moves itself into a transient scope `murmur-<pid>-<serial>.scope` and steps into its
`murmur-supervisor` leaf; that scope is the base. A `transport: process` harness is spawned with a
plain `Command::new` and never joins the session scope: it stays in the runtime's leaf. The session
scope's `memory.peak` therefore misses the harness, which is most of a real card's memory, and
`cgroup_memory_bytes` does not bound it. Only the transient scope holds the whole run. The
derivation first landed on that scope by construction, without knowing its name, until the
namespace holder in `murmur-supervisor` turned out to sit outside the `mur` process tree on every
contained run; the scope is now recognised by its name instead.

### Proposed murmur change

On the running-registry entry `mur ps --json` prints, a `cgroup` field: the absolute path of the
cgroup that holds the session's whole footprint (runtime, harness and session scope) while that
cgroup holds nothing else, and null otherwise. With it, nexus would read the path instead of
deriving it. It would also measure the runs the derivation cannot: a process that leaves the
runtime's process tree (a daemonized child, reparented to pid 1 because the runtime is not a
child subreaper) still sits in the runtime's scope, which mur knows is the run's. It would also
replace the `murmur-<pid>-<n>.scope` name rule above. This ADR does not wait for that change.

A second change would let nexus read installed capsules' and roster members' caps: `mur doctor
--json`, in a roster directory or for an installed coordinate, reporting each capsule's resolved
`cgroup_memory_bytes` and `cgroup_cpu_percent`. This ADR does not build against it either.

## Consequences

- A busy board on a small host runs fewer capsules at once and none of them runs the host out of
  memory; a large host runs as many as its memory and cores carry.
- Until a stage's runs are measured, its capsules are admitted at their caps (or `expected_memory`),
  which on a small host may be cautious (4 GiB each by mur's default). A run whose caps do not fit
  still starts on an idle machine, so every stage eventually gets measured, unless its runs cannot
  be measured at all; `expected_memory` is the answer there.
- Off Linux, memory is not checked; CPU, spacing and the count ceilings are the limits.
- `nexus transit capacity` and a `waiting on capacity` section in `status` show the host, what runs
  hold, each stage's profile and every card waiting on capacity.
- Tests pin the host through `$NEXUS_TRANSIT_HOST_FACTS`, which `scripts/run-tests.mjs` sets per
  file, so no test depends on the machine running it.

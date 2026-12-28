# Transit boards

Transit moves cards of work through a series of stages and runs a capsule at each stage that has
work to do.

| Term | What it is |
|---|---|
| Board | A project folder with a preset at `.nexus/transit/preset.yaml` |
| Preset | The board's shape: its stages in order, the fields a card carries, the files stages may attach |
| Stage | One step. It runs a team of capsules named in a roster folder (one capsule is a team of one), or a shell script, or runs nothing and waits for a person |
| Card | One piece of work: a title and the fields the preset declares. It sits in one stage at a time |
| Briefing | The task a stage's capsule receives, filled in from the stage's template with the card's details |
| Deliverable | A file a stage attached to the card, for later stages and for you to read |
| Workspace | The folder a card's runs work in, kept for the card's whole life: a temporary folder or a git clone |

## What runs the board

| Command | Does |
|---|---|
| `nexus transit tick` | One pass over the board, then waits for the runs it started |
| `nexus transit run` | Passes until nothing is running and nothing is left to do |
| `nexus transit daemon` | Passes until you stop it, and reloads the preset when its file changes |

Only one of them works a board at a time. Each pass admits the cards that may move, launches each
stage's capsule in the card's workspace, and routes each finished run by its
[report](runs-and-reports.md).

A capsule running on the same host can subscribe to the board with `nexus transit subscribe`.
After each pass, the driver sends it a task for each board event it asked for, such as a card
stalling or needing a person. See
[Sending board events to a capsule](../reference/cli.md#sending-board-events-to-a-capsule).

A subscriber registered with `--operator` looks after the board for you. Each card that starts
needing a person is sent to every operator, and you see the same item at the same time in `status`,
`needs` and `notify`. Whoever acts first closes it. See [Operators](../reference/cli.md#operators).

## How many capsules run at once

A pass starts a capsule run only when every limit below lets it. The first limit that does not
holds the card, and the card waits with a `capacity:` reason that names the limit. Waiting cards
show in [`nexus transit status`](../reference/cli.md#looking-at-cards) and
[`nexus transit capacity`](../reference/cli.md#what-capacity-prints).

| Limit | Set by | The card waits while |
|---|---|---|
| Stage | [`concurrency`](../reference/preset.md#stage-keys); 2 on a script stage or a [merge queue](../reference/preset.md#merge-queue) that sets none | that many cards already run in the stage. A capsule or team stage that sets none has no stage limit; `concurrency: unlimited` turns it off on any stage |
| Board | [`max_concurrent_capsules`](../reference/preset.md#top-level-keys) | the board's running capsules would pass it |
| Machine count | [`--max-capsules <n>`](../reference/cli.md#running-the-board) | the capsules running on this machine, on every board, would pass it |
| Memory | [`capacity.memory_reserve`](../reference/preset.md#capacity), default 1 GiB | the host's available memory, less the reserve and what running capsules may still grow to, is less than the run's expected peak. A run whose expected peak is not measured yet always starts when no capsule runs on the machine and memory is above the reserve |
| CPU | [`capacity.cpu_factor`](../reference/preset.md#capacity), default 1.25 | the expected cores of running capsules plus this run's would pass the host's vCPUs × the factor. A run with no other capsule running on the machine always starts |
| Spacing | [`start_spacing_secs`](../reference/preset.md#stage-keys), or learned | another run of the same stage on this board started less than the spacing ago |

The board and machine counts are off unless set, and so is the stage count on a capsule or team
stage. Memory, CPU and spacing always apply to a
capsule or team run. A script stage or a merge queue holds no capsule, so only `concurrency` holds
it: 2 cards at once when the stage sets none, and the wait says
`(concurrency, the default for a script stage)`.

Memory and CPU are counted across every Transit driver on this machine, on any board. A driver
checks them again at the moment it claims the card, so two drivers cannot both take the last room.

Memory is checked only on Linux, where the host reports its available memory (`MemAvailable` in
`/proc/meminfo`). Elsewhere the memory limit is off, and `nexus transit capacity` says why. CPU,
spacing and the counts still apply.

These limits decide only what starts. Nothing running is stopped, paused or killed when memory or
CPU runs short: the next cards wait instead.

### What a run is expected to need

Each stage address (`Stage`, or `Stage.track`) keeps a profile for the roster it runs. A changed
`roster.yaml`, or a changed `murmur.yaml` of a `source:` member, starts a new profile.

| Run | Until three runs are measured | From then on |
|---|---|---|
| The stage sets [`expected_memory`](../reference/preset.md#stage-keys) | that size for the whole run, a team's included, and the capsule's caps for cores | the 90th percentile of the newest 20 measured runs: their peak memory, and the cores each used on average over its run |
| A roster | the sum of its members' caps. A `source:` member's are its manifest's `capabilities.resources.cgroup_memory_bytes` (4 GiB when it declares none) and `cgroup_cpu_percent` ÷ 100 cores (1 when it declares none). An installed member's are 4 GiB and 1 core, mur's defaults: its manifest is not readable outside mur | the same |

An expected peak that is not measured yet is a guess, so it does not hold a run on an idle machine:
when no Transit capsule runs anywhere on the machine and memory is above the reserve, the run starts.
It gets measured, and its stage learns. While other capsules run, such a run waits with `released when memory frees, or once no
capsule runs on this machine`. A measured expected peak is always a hard limit.

Set `expected_memory` on a stage whose runs you know, and on any stage that runs a team or an
installed capsule: its runs then share the host instead of each waiting for an idle machine.

Spacing is `start_spacing_secs` when the stage sets it. Otherwise, once three runs are measured, it
is the 90th percentile of how long each run took to reach 90% of its peak memory. With neither,
the stage has no spacing.

### How a run is measured

While a capsule run is going, the driver reads its memory and CPU from the cgroups that hold the
`mur` process it launched and everything that process started. When the run ends, its peak memory,
CPU time, cores peak and ramp time are written to the board, where the profile reads them.

The driver takes a reading every 5 seconds. That gives two figures for cores:

| Figure | What it is | Used for |
|---|---|---|
| Cores on average | The run's CPU time divided by how long it ran | What the scheduler expects of the next run |
| Cores peak | The largest use between two readings | The CPU limit that [`nexus transit capacity`](../reference/cli.md#suggested-limits) suggests |

A run that ends before its second reading has no cores peak.

When `mur` places the run in a scope of its own, a cgroup named `murmur-<pid>-<n>.scope` after the
`mur` process, the driver counts that whole scope as the run. The scope also holds Murmur's own
helper processes, such as the session's namespace holder `mur-pidns-init`, so the run's figures
include them. `nexus transit capacity` says which runs were counted this way. A scope named after a
process outside the run belongs to another run and is never counted.

The `mur` that launched the run starts each capsule as a `mur` of its own, in a scope of its own, and
stays in the control group of the daemon. The daemon's memory is not the run's, so the driver then
counts the capsules' scopes alone and leaves the launching `mur` out. `nexus transit capacity` says in
how many runs it was left out, and the most memory it held at a reading. A capsule's scope ends a
little before that `mur` does, which does not change what was measured.

A run is recorded as unmeasured, with a reason, when:

- the host has no cgroup v2, or its kernel has no `memory.peak` (Linux before 5.19);
- the run has no scope of its own, and a cgroup it sits in also holds a process that is not part of
  the run. One cause is a command the capsule ran that put itself in the background: it leaves the
  run's process tree but stays in its cgroup. The reason names that process's command, or `exited`
  if it is gone:
  `cgroup <path> also holds pid <n> (<command>), which is not part of this run`;
- a cgroup the run sits in belongs to another run's scope, or holds one, whether or not the run has a
  scope of its own. The reason is the one above, or
  `cgroup <path> holds <other scope>, the scope of pid <n>, which is not part of this run`.

A run that gets no scope of its own stays in the daemon's control group, so it is unmeasured.
`nexus transit target provision` starts the daemon
[in a systemd user unit](../reference/cli.md#whether-the-daemon-outlives-provision) where the host allows
it, and `mur` can then give each run a scope.

An unmeasured run does not count toward the three, so its stage keeps using `expected_memory` or the
capsule's caps.
`nexus transit capacity` prints the last unmeasured reason beside the stage.

`mur` records its own figures at the end of each session: the most the session reached of each of its
limits, such as the size of the work folder, and the limit it had. The board keeps them beside its own,
one entry per member of the roster, also for a run it could not measure. They are only shown, under
[`limits reached`](../reference/cli.md#limits-reached) in `nexus transit capacity`: the scheduler expects
nothing from them, and they change no limit.

### When a run reaches its memory limit

A capsule's memory limit is its manifest's `capabilities.resources.cgroup_memory_bytes`; the board
raises the limit of the roster's lead, when every member of the roster is a `source:` member. When a
command of the lead needs more, the kernel kills it. The board sees the kill in either of two
places:

- the `oom_kill` count in the `memory.events` of the run's cgroups went up while the run ran. The
  board reads it only for a roster of one member, because the count covers every member;
- the lead's `trace.jsonl` has an event whose `resource_limit` is `cgroup_memory_bytes`.

A peer killed at its own limit raises nothing.

What the board does then depends on where the limit came from:

| The limit | What the board does |
|---|---|
| `auto`: the preset package sized it from the host, and nobody set it | Raises it, remembers the new limit for the stage, and runs the stage again when the run failed or would stall. A person does nothing |
| Set with `--set` at install | Leaves it. When the card stalls, the reason names the limit, the peak and the `--set` that raises it |
| Written into the manifest by hand, or not declared (mur's 4 GiB) | Leaves it. When the card stalls, the reason names the manifest line to change |

The new limit is the larger of twice the old one and the run's peak × 1.5, rounded up to 512 MiB.
It is at most the host's total memory less `capacity.memory_reserve`. A limit already at that
ceiling is not raised: the card stalls, and the reason says the project needs a machine with more
memory.

A run that passed, or that routes elsewhere, keeps its route, and the new limit applies from the
next run. A run that failed, or would stall, runs the stage again at the new limit, at the same
stage and visit and in the card's own conversation, as [`nexus transit
retry`](../reference/cli.md#acting-on-a-card) does. The board raises a limit at most twice in one visit
of a stage, counted from the visit's start or the newest `retry`, `rerun` or `restart`. A third
kill stalls the card, in case the stage leaks memory; `retry` allows two more raises.

The board keeps what it learned in [`learned-limits.json`](../reference/cli.md#memory-limits-the-board-learns),
by stage address and capsule name. A raised run launches a copy of the roster under the system
temp folder, so nothing in the project is written. Every later run of that stage starts at the learned limit, on any
host that has the file. Each raise writes a `memory-raised` event and a `raised` line to the
driver's output; neither needs a person.

### When a run reaches its size ceiling

A capsule's size ceiling is its manifest's `capabilities.resources.workdir_max_bytes`. The card's work
folder and the run's own home and temporary folders count together. mur stops a run that grows past the
ceiling, with `E-RUN-013`, and the card stalls.

The board then measures the folders directly in the card's work folder, for at most 10 seconds. The
stall reason names the ceiling, the three largest folders with their sizes, and what to do:

| What the board found | What the reason says to do |
|---|---|
| The largest folder is build output, such as cargo's `target/` | Remove it, with the `rm -r` command to run, then `nexus transit retry <n>` |
| The largest folder is anything else | Look in it and remove what is not needed, then `nexus transit retry <n>` |
| The work folder holds under half the ceiling | Run `nexus transit retry <n>`: the next run starts with new home and temporary folders. Raise `workdir_max_bytes` in the stage's capsule manifest if it stops there again |

The board never raises this ceiling, and removes nothing because of it. On a stage with
[`remove_build_output`](../reference/preset.md#removing-a-stages-build-output-remove_build_output) and a
`tmpdir` workspace, build output goes when any run ends: a `target/` the reason names is already gone, so
run only the `retry`. A folder that an earlier stage left in the work folder counts for every later stage
that works there.

## Where things are kept

Everything Transit keeps for a board lives under `<project>/.nexus/transit/`. The board's process is
committed with the project; the board's state, the card files and each machine's own install stay
out of git. [Set up Transit in a repository](../how-to/set-up-transit-in-a-repository.md#what-is-committed)
has the table of what is committed and the lines to add to the project's `.gitignore`.

### What another host gets

A board lives on one host. A card's clone made on another host from the project's git remote
carries only what git carries. [`nexus transit board backup` and
`restore`](../reference/cli.md#backing-up-and-moving-a-board) move the board itself:

| What | Through git alone | With `board backup` and `restore` |
|---|---|---|
| The board's cards, history, deliverable records and log | No: they stay in the board on the host that runs it | Yes |
| Script stages' logs and deliverable files | No | Yes |
| The preset, templates, capsules and scripts | Yes | Yes: restore writes the ones the project lacks |
| Card files | Only when committed; [Set up Transit in a repository](../how-to/set-up-transit-in-a-repository.md#what-is-committed) keeps them out of git | Yes: restore writes the ones the project lacks |
| Commits on a card's `git-clone` branch | Only with [`push: stage`](../reference/preset.md#keeping-each-cards-work-on-origin), once pushed: a new clone starts from them | Yes, pushed or not |
| Attached files nothing committed | No: they stay in the old host's clone. Set [`commit_deliverables`](../reference/preset.md#committing-a-stages-deliverables) to have nexus commit them | Yes, unless the clone's `.gitignore` ignores them |
| Uncommitted files a card entered a stage with | No, so a `rerun` on the new host that would put them back refuses | Yes, with the clone |
| Work done in a chat with a card's capsule after its last run | No, until the next run ends and pushes | Yes, once the chat has ended |
| A `tmpdir` workspace, or a `git-worktree` branch | No: both live on the old host only | No: backup refuses until the card is finished or archived |
| Subscribers and operator capsules | No: set them up again on the new home | No: set them up again on the new home |
| Capsule sessions and traces | No | No |
| Memory limits the board learned (`learned-limits.json`) | No: install excludes it from git | Yes |
| Credentials | No: each host pushes and fetches with its own git credentials | No |

## See also

- [Get started with Transit](../how-to/get-started-transit.md)
- [Transit preset](../reference/preset.md) and [Card files](../reference/card-files.md)

# preset-runtime-rust-sdlc 0.34.4

A Transit board that takes one change to a Rust command line project from request to code on the trunk. It
spends most of its effort checking that the result is real: it runs the program built from main and
from the change, and looks for the difference the card asked for.

## Stages

| Stage | What happens |
|---|---|
| Intake | A person approves the card by moving it to Plan |
| Plan | A capsule writes what must be true when the change is done, and tests for what must stay true |
| Route | A script merges the trunk into the branch and picks how carefully to review |
| Sync | A script merges the trunk into the branch again, right before Build. It pushes nothing |
| Build | A capsule writes the code |
| Review | A capsule reviews the diff |
| Host | A person runs the checks no capsule can |
| Guard | A script checks that no working test broke |
| Verify | A capsule checks the result against the plan, without seeing the diff |
| Ship | A merge queue tests the card on the trunk plus the cards ahead of it, and pushes that commit to the trunk |
| Observe | A script checks the trunk and proposes follow-up cards |

Plan splits a request that is too big. It writes `Split: yes` in its plan and one brief per child under
`.transit/split/`, and a split needs no contract. Route then creates the child cards in Intake, where a
person approves each one. A plan that says `Split: yes` and leaves no brief stops the card at Plan.

Plan, Build, Review and Verify each bind a team of one, a roster folder under `rosters/`:

| Stage or track | Roster | Model | Effort |
|---|---|---|---|
| Plan | `rosters/plan` | `claude-opus-5-6` | `medium` |
| Build | `rosters/build` | `claude-sonnet-5-6` | `high` |
| Review.standard | `rosters/review-standard` | `claude-sonnet-5-6` | `medium` |
| Review.careful | `rosters/review-careful` | `claude-opus-5-6` | `medium` |
| Verify | `rosters/verify` | `claude-sonnet-5-6` | `medium` |

Each roster's one member runs the capsule `capsules/<transport>/<role>/`, with thinking enabled. The
member's `model`, `effort` and `thinking` in `roster.yaml` are what the stage runs with; the capsule's
`murmur.yaml` holds the role's defaults under `inference`, and its instructions are the
`instructions.md` beside it.

What must be true is the card's contract. It stays on the board: in the card's clone, and after the
merge in `.nexus/transit-run/contracts/`, where the next cards' Plan reads it. No commit the board
pushes holds one, so a project may ignore `contracts/` or use a folder of that name for itself.

## Criteria the capsules cannot run

A criterion about what a program or test does passes only when something ran it. Verify runs most of
them. When one needs a program no capsule has, such as `node` or `npm`, Plan gives it the kind `host`:
a person runs it at Host and records the output, and Verify judges that record. The board reads no CI,
so Route sends a criterion of the kind `ci` back to Plan.

## Tests of new behavior

A project's rules can ask for a committed test of each new behavior, such as "A command line behavior
needs a test in `tests/cli.rs`". Plan reads the files `rules_files` names, those that exist. When a
rule there asks for such a test, a card reaches Review with it on its branch:

- Plan writes a test for each `new` criterion the rule covers, sees it fail on the trunk, commits it
  and lists it in `plan.md` under `## New by tests`.
- Route checks the list and seals the files. A listed test no commit holds, or a criterion with no
  line, sends the card back to Plan.
- Build makes the test pass and cannot change it. A test the rule wants inside `src/` is Build's to
  write.

| Setting | Default | What it is |
|---|---|---|
| `rules_files` | `AGENTS.md CONTRIBUTING.md` | The files that hold the project's rules for contributors, separated by spaces |

A project whose rules ask for no such test sees no change.

## Throughput

Cards that declare the same files take turns from Sync until Ship. Once the card ahead waits in Ship's
queue, the next one depends on it, builds on it and queues behind it. A card that depends on another
builds on what the other last pushed, without waiting for it to land.

| Setting | Default | What it is |
|---|---|---|
| `max_capsules` | 3 (1 to 64) | How many capsules run at once. Build, Review and Verify may each use all of them |
| `queue_order` | `longest_chain` | Which waiting card goes first. Both values take the card furthest along; `longest_chain` then takes the one with the longest line of cards depending on it |
| `max_resets` | 5 (1 to 20) | How many times a card may be sent back because a card it depends on moved back, counted over its whole life. The next time, it waits for a person |

`--set queue_order=furthest` gives back the order by stage, position and number alone, which pays no
attention to the cards waiting behind a card.

A larger `max_capsules` costs memory. With the memory settings on `auto`, each capsule gets the host's
memory less `capacity.memory_reserve`, divided by `max_capsules`, and a card of a Rust workspace can use
about 20 GB. `nexus transit capacity --project <project>` shows what each stage used at its peak.

Scripts merge and never rebase: a commit another card may hold keeps its hash. Sync, Route and Guard
merge the trunk, and Build's merge also takes what each dependency last pushed.

| A conflict with the trunk | What happens |
|---|---|
| Found by Sync | The merge is left in progress, and Build finishes it. A `proof-gap` card skips Build, so Sync drops the merge and the card goes back to Plan |
| Found by Guard | The merge is left in progress and the card goes back to Build |
| Found by Route | Route drops the merge and goes on without the trunk's new commits |
| Tests both sides added at one place in a Rust test file under `tests/` | Both are kept, and the merge goes on |
| Any other, in a file only Plan writes, found by Sync or Route | The card goes back to Plan |
| Any other, in a file only Plan writes, found by Guard | The card stalls at Guard |

Limits:

- A card whose dependency's commits can no longer land is built again at most `max_resets` times, then
  waits for a person. Rebuilds and resets are counted apart, each against `max_resets`.
- The queue allows 4 rejections of one card. Keep `max_resets` at 4 or more, or a card behind it can
  stop while the card ahead still has a try left.
- A card that stops with `this is reset 6 and max_resets is 5` was sent back because a card it depends
  on changed again and again. Look at that card first.
- `max_visits` still applies (Plan 5, Build 6, Verify 6). Resets and the queue's rejections both count
  toward it, so it can stop a card before `max_resets` does, above all with `max_resets` above 5.
- The queue runs the whole suite for each candidate: `queue_depth` cards cost that many builds at once.
- A card sent back to Plan takes the cards behind it back to Plan.
- A rebuilt card stalls at Guard when a dependency or the trunk changed the same sealed test file.
  `nexus transit restart <n> Plan` clears it.
- A `proof-gap` card should not depend on a card that has not landed.
- When Sync or Route sends a card to Plan for a conflict and the new plan edits the same lines, the
  conflict comes back. After three times from Sync, the card waits for a person.
- Only added lines are joined. A test file both cards created, a line both changed, or a file that holds a
  line of 40 `=` (the join could not tell it from its own marker) still sends the
  card back to Plan or stalls it at Guard.
- A join is by lines: two helpers of one name in one file do not compile, and Build reports `blocked`.

## Publishing straight to main

Ship is a merge queue. There is no pull request: a card that passes is on the trunk.

| Step | What happens |
|---|---|
| Precheck | The card's HEAD must be the commit Guard recorded and the one the first line of Verify's report names, `Commit: <sha>` |
| Candidate | The card is merged, with `--no-ff`, onto the trunk plus the cards ahead of it in the queue |
| Check | The whole test suite runs on the candidate, offline: `cargo nextest run` and the doc tests when `cargo-nextest` is installed, else `cargo test`; with test classes, both classes and the doc tests. Format and lint are not run again |
| Landing | Nexus pushes the commit the check ran on to the trunk. When the trunk moved meanwhile, the card is tested again |

| A card that | Goes |
|---|---|
| Fails the precheck or a test, or conflicts with the trunk or a card ahead | Back to Build, at most 4 times. The card's note holds the end of the output, or the files that conflict |
| Passes, and origin refuses the push | Nowhere: it stops at Ship with origin's words |

- **A trunk that requires a pull request cannot use this preset.** The board pushes to the trunk.
  Nothing but the check of Ship stands between a card and the trunk: no review on the host and no CI
  gate. CI still runs on the trunk after the push.
- **`queue_depth` cards build and test at once** (4 by default). Each takes a build slot of its own,
  `target-land-<n>` and `vendor-land-<n>` in `~/.cache/rsdlc`, so CPU, memory and disk grow with it.
  `land_timeout_secs` (3600) is how long one check may run.
- **The merge commit the queue makes carries no sign-off.** With `signoff=true` the card's own commits
  are signed off.
- **`transit/<card id>` branches are pushed** after each stage and stay on origin.
- **Two cards that add a changelog entry at the same place conflict at Ship** when the second lands, and
  it goes back to Build to merge both. A committed `.gitattributes` with `CHANGELOG.md merge=union` lets
  the queue keep both.

### The token

For an `https` origin the board gives git a credential helper, `scripts/git-credential.sh`, in the
environment of `board.sh start` and `board.sh preflight`. No git config is written. The helper answers
for the host of origin's URL only, with the token of the credential `github` (the variable
`GITHUB_TOKEN`, or the one `--credential` named):

1. the variable in the environment of `board.sh start`;
2. else `credentials.<name>` in `~/.murmur/config.yaml`, on one line, plain or quoted.

mur itself reads these the other way round. The token needs Contents write on the repository. A command
you run yourself, outside `board.sh`, uses your own git login. For an `ssh` origin or a path the helper
is not asked, and your own setup is used.

### The preflight

`board.sh start` reads the trunk from origin and makes a dry-run push. A failure is a `MISSING` line
with the host and the variable. A dry run shows write access and creates nothing; it does not show the
trunk's branch rules. A rule that requires a pull request therefore shows at the first landing, which
stops at Ship.

## What you need

- `mur` from murmur v0.18.0 or later, and nexus 0.14.0 or later
- rustup with `rustfmt` and `clippy`, `git` 2.36 or later, `jq`, `flock` and a C compiler
- The system libraries the project links, such as `libseccomp-dev`. Name them in `apt_packages`
  ("System packages")
- A Claude Code login, or an Anthropic API key
- A token with Contents write for the `origin` repository

The project has an `origin` whose trunk accepts direct pushes, a committed `Cargo.lock` and an
`AGENTS.md`.

## Before the first install

One setting has no value that works everywhere. An install fails, and writes nothing, when it finds
no right value for it:

| Setting | What it must be | Its default, and when that fails | Give it with |
|---|---|---|---|
| `rustup_home` | rustup's folder, which must exist and hold `toolchains/` | `$RUSTUP_HOME`, else `~/.rustup`. It fails on a machine where rustup is not installed, or is installed elsewhere | `--set rustup_home=<path>` |

`nexus transit preset needs <this folder> --json` gives the same list under `firstInstall`.

## Install and start

```sh
nexus transit preset install <this folder> --project <project>
bash <project>/.nexus/transit/scripts/board.sh start daemon
```

The install asks for each setting and lists what is left to do, the token's permission included. `board.sh start` names anything missing before it starts. It also starts each program the
tests need inside the Build, Review and Verify capsules, and compiles the trunk's tests offline. The
first compile can take as long as a full build; later ones compile only what changed.

## Running an operator

The operator is a capsule that is offered each card that stops and needs a person. It repairs what it
can, or asks one question. The card is in your list at the same time.

Run these on the host, in this order:

1. `bash .nexus/transit/scripts/board.sh operator setup` writes the capsule. It runs
   `nexus transit operator init`.
2. `nexus transit serve --port 4588 --project <project>` serves the board tool.
3. `mur config set -g credentials.NEXUS_TRANSIT_TOOL_KEY "$(cat ~/.nexus/transit/tool.key)"` gives mur
   the key.
4. `mur install`, in `.nexus/transit/operators/operator`.
5. `mkdir -p <project>-clones`, then `mur run --workdir <project>-clones`, in the same folder. It
   prints an address, the door.
6. `nexus transit subscribe <door> --name operator --operator --events escalation --project <project>`
   offers the cards to the capsule.

Subscribe again after every restart, because the door's port changes.

`board.sh operator start` does every step after `setup`, and `board.sh operator stop` ends it.
`RSDLC_OPERATOR_PORT` picks another port than 4588; give it to `setup` and `start` alike.

| The grant | Holds |
|---|---|
| Allows | Read the board, retry, rerun, park, resolve, send a card back (`restart`, `mv`), link cards (`dep`) and write in the log |
| Protects | It can move no card into, or forward past, Intake, Route, Review, Host, Verify or Ship |
| Leaves out | It cannot create a card |

The rules and the grant are under `operator:` in `.nexus/transit/preset.yaml`. After you change it, run
`setup` again and restart the operator. init keeps a file you edited and writes `<file>.new` beside it.
It refuses, and writes nothing, when an edited `murmur.yaml` holds another grant.

The model is your choice. `setup` names none, so Claude Code uses its default. The measured runs used
Sonnet 5.6 at medium effort: add `model: claude-sonnet-5-6` and `effort: medium` under `inference:` in
the operator's `murmur.yaml`. init then keeps that file.

## Size a new project

Each capsule has a memory limit, and may have a CPU limit. A run that needs more memory than its limit
is killed, and one held to a CPU limit gets slower when it needs more.

The defaults fit the host. Every CPU and memory setting is `auto`:

| Setting | On `auto` |
|---|---|
| `<stage>_cpu_percent` | No CPU limit: the kernel shares the cores among the capsules running |
| `<stage>_memory_bytes` | The host's total memory less `capacity.memory_reserve`, divided by `max_capsules`, rounded down to 512 MiB |

Each machine works `auto` out when it installs, so the capsule manifests are files of each machine.
On a 32 vCPU host with 128 GiB, each capsule may use 42 GiB. Where the host gives no memory figure,
a memory setting on `auto` is 2 GiB. Each capsule runs cargo with as many jobs as the smaller of
Build's and Review's CPU in cores; on `auto`, the host's vCPUs divided by `max_capsules`.

Set a number when:

- the host is shared with other work, and the board should use less of it;
- you know what a stage needs. Murmur uses these for Build, Review and Verify:

```sh
nexus transit preset install <this folder> --project <project> \
  --set build_cpu_percent=600 --set build_memory_bytes=10737418240 \
  --set review_cpu_percent=600 --set review_memory_bytes=10737418240 \
  --set verify_cpu_percent=600 --set verify_memory_bytes=10737418240
```

The board never changes a number you give: every later install keeps it. `--set <name>=auto` gives
the setting back to the host.

A new project needs nothing more. When the kernel kills a run at a memory limit on `auto`, the board
raises that stage's limit, runs the card again, and keeps the new limit for the next run in
`.nexus/transit/learned-limits.json`, which install keeps out of git. A limit you give with `--set` is never
raised: the card stalls with the `--set` that gives the stage more. `nexus transit capacity` lists
what the board learned under `learned limits`; delete the file, or an entry, to undo it.

To measure a project, run one card through the board, then `nexus transit capacity --project
<project>`. Under `suggested limits` it shows what each stage used at its peak, and suggests a limit
for each. A suggestion for a setting on `auto` is for information only. For a number, it names the
`--set` that applies it, and the command on its `apply` line applies them all; commit what changed.

The stage then starts again with no measured run, because the capsule's manifest changed. Until 3 runs
are measured, the scheduler expects the new CPU limit, and the memory that `expected_memory` in
`preset.yaml` gives the stage.

| To | Do it after |
|---|---|
| Raise a limit | One run |
| Lower a limit | Several cards of different sizes |

A memory peak includes cached files, so a build can reach a small limit without needing more.

`capacity` does not size Route, which is a script. `route_timeout_secs` is 3600 by default, enough
for a cold build of a large workspace; give a larger number with `--set route_timeout_secs=<seconds>`
when Route needs more.

### The size ceiling

mur stops a run when the card's work folder and the run's own home and temporary folders together
grow past `workdir_max_bytes` of its capsule manifest:

| Capsule | `workdir_max_bytes` |
|---|---|
| planner, builder | 107374182400 (100 GiB) |
| reviewer | 107374182400 (100 GiB) |
| verifier | 161061273600 (150 GiB) |

The ceilings the preset ships, `workdir_max_bytes` and `cgroup_pids_max` (the most processes and threads a
run may have at once), are generous starting values, set high on purpose. They do not say what a card needs.
`nexus transit capacity --project <project>` is how to lower them. Under `limits reached` it shows, for each
stage, what its runs reached, the limit they had and a suggested one. It changes nothing itself: write the
number you choose in the capsule's `murmur.yaml`.

- The figures come from `mur`, and need a `mur` that records them. With an older one a stage reads
  `not recorded`.
- Lower a ceiling only after several cards of different sizes. One small card says little about a large one.
- A change to the manifest starts the count again: the stage reads `no run yet` until its next run ends.
- Route tells `mur build-cache add` the builder's and the planner's `workdir_max_bytes`. When you change it,
  set `RSDLC_WORKDIR_MAX_BYTES` to the same number in the environment of `board.sh start`.

When a run is stopped there, the card stalls. The reason names the ceiling and the largest folders in the
card's work folder. nexus removes nothing itself. To go on:

1. Remove the folder the reason names. When it is build output, the reason has the `rm -r` command.
2. Run `nexus transit retry <n>`.

A `target/` that an earlier stage left in the clone counts too.

## Extra programs

`extra_programs` lets the Build, Review and Verify capsules run more programs, by name. Plan does not
get them.

| To | Do |
|---|---|
| Allow programs | Install again with `--set extra_programs=python3,cmake` |
| Allow a script, such as one that starts with `#!/usr/bin/python3` | Name its interpreter too: `--set extra_programs=<script>,python3` |
| Allow none | Install again with `--set extra_programs=` |
| Run `cargo-nextest` | Nothing: Plan, Build, Review and Verify may run it already |
| Allow a name such as `g++` or `python3.12` | Not possible: a name holds only letters, digits, `_` and `-` |
| Allow `npm` | Not possible: make a criterion that needs it `host` ("Criteria the capsules cannot run") |

`extra_programs` allows a program by its name and nothing else. `npm` needs more: `node`, read access
to Node's install folder, `/etc/ssl` and `/usr/bin` (`interpreter_runtime` in the manifests), and a
package registry in `network.allow`. The board gives none of these, so `board.sh start` refuses `npm`
and any other program that needs more than its name.

`board.sh start` checks most programs with `<program> --version`. When that fails on this machine too,
as it does for `openssl` and `tmux`, the program cannot be checked: the start prints a `note` and goes
on.

## System packages

`apt_packages` names the Debian or Ubuntu packages this machine must have for the project to compile,
such as a library the project links: `libseccomp-dev`. It is recorded in the project, like every
setting.

| To | Do |
|---|---|
| Name packages | Install again with `--set apt_packages=libseccomp-dev,zlib1g-dev` |
| Name none | Install again with `--set apt_packages=` |
| See what a project names | `nexus transit preset needs preset-runtime-rust-sdlc --project <project> --json`, or `--repo <url>`, under `systemPackages` |

Each item must be an apt package name: lower-case letters, digits, `+`, `-` and `.`, starting with a
letter or digit, at least two characters. The install refuses anything else, such as `-y`, `foo;rm`,
`http://x` or `libfoo=1.0`, and writes nothing.

nexus installs none of these packages and needs no root. A person, or the program that prepares the
machine, reads them from `preset needs` and installs them. When the tests of the trunk do not compile,
`board.sh preflight` and `board.sh start` add the packages that `dpkg-query` says this machine does not
have to the `MISSING` line. On a machine without `dpkg-query` they add nothing.

## Build output

A cargo build can take many gigabytes. On a large workspace the board builds without debug info, and
everywhere it removes what nothing reuses.

A workspace is large when its `Cargo.lock` holds more than 300 packages. For the cargo that Plan and Build
start themselves, `board.sh start` decides this once, from the `Cargo.lock` in the project's checkout at
that moment. When the workspace is large, it exports `CARGO_PROFILE_DEV_DEBUG=0` and
`CARGO_PROFILE_TEST_DEBUG=0`, and the manifests of the builder and the planner let their commands receive
the two. For a smaller workspace it sets neither. Route and the other scripts make the same test in the
card's clone. Start the board again when the project grows past the limit.

Two variables in the environment of `board.sh start` change this:

| Variable | Default | What it does |
|---|---|---|
| `RSDLC_DEBUGINFO` | `0` | The debug info level a large workspace builds with, a number: `0`, `1` or `2` |
| `RSDLC_SEED_MIN_PACKAGES` | `300` | A workspace with more packages than this is large. It also decides whether Route fills mur's build cache |

Removed:

- **Verify's target folders**, when its run ends in any way. This covers the capsule's `/tmp` and home
  folder, which `mur` keeps with the session's records, and the card's folder under `<verify_dir>/work/`.
  `verification.md`, the trace and the logs stay.
- **The regression comparison's folder**, `~/.cache/rsdlc/regress-<key>`, when Guard is done with
  it or is stopped. Each comparison therefore compiles from nothing.
- **Old build folders** in `~/.cache/rsdlc`, the landing check's slots included, by Observe, once they
  are more than 7 days old.

Kept, because a later run uses it:

- **The vendored crates** in `vendor_dir`: the capsules build offline from them.
- **The landing check's slots**, `target-land-<n>` and `vendor-land-<n>` in `~/.cache/rsdlc`: the next
  check takes a free one.
- **mur's build cache**: for a large workspace, the board fills it so that a capsule does not start from
  nothing.
- **`target-<key>`** in `~/.cache/rsdlc`, one for each card's clone: Route and the gate on the host share
  it. Observe removes it once it is more than 7 days old.
- **Observe's clone and target folder**, `clone-observe-<hash>` and `target-observe-<hash>`: one pair for
  each board, used by every Observe.
- **The bundle** in `<verify_dir>/bundles/<card>`: the sources and programs Verify gets, with no target
  folder. A retry of Verify needs it.

## More

- Every setting, with its default: `package.yaml`
- Model, effort and thinking per stage: `rosters/<stage>/roster.yaml`; the defaults: each capsule's `murmur.yaml`
- Everything specific to Rust, to adapt the board to another language: `scripts/stack.sh`

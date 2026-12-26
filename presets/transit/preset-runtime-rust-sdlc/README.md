# preset-runtime-rust-sdlc 0.32.0

A Transit board that takes one change to a Rust command line project from request to merged code. It
spends most of its effort checking that the result is real: it runs the program built from main and
from the change, and looks for the difference the card asked for.

## Stages

| Stage | What happens |
|---|---|
| Intake | A person approves the card by moving it to Plan |
| Plan | A capsule writes what must be true when the change is done, and tests for what must stay true |
| Route | A script rebases the branch and picks how carefully to review |
| Build | A capsule writes the code |
| Review | A capsule reviews the diff |
| Host | A person runs the checks no capsule can |
| Guard | A script checks that no working test broke |
| Verify | A capsule checks the result against the plan, without seeing the diff |
| Ship | A script opens the pull request, and merges it if you allow that |
| Observe | A script checks the merged code and proposes follow-up cards |

Plan splits a request that is too big. It writes `Split: yes` in its plan and one brief per child under
`.transit/split/`, and a split needs no contract. Route then creates the child cards in Intake, where a
person approves each one. A plan that says `Split: yes` and leaves no brief stops the card at Plan.

Plan, Build, Review, Verify and Ship's rescue each bind a team of one, a roster folder under `rosters/`:

| Stage or track | Roster | Model | Effort |
|---|---|---|---|
| Plan | `rosters/plan` | `claude-opus-5-5` | `medium` |
| Build | `rosters/build` | `claude-sonnet-5-5` | `high` |
| Review.standard | `rosters/review-standard` | `claude-sonnet-5-5` | `medium` |
| Review.careful | `rosters/review-careful` | `claude-opus-5-5` | `medium` |
| Verify | `rosters/verify` | `claude-sonnet-5-5` | `medium` |
| Ship.rescue | `rosters/ship-rescue` | `claude-haiku-5-5` | `medium` |

Each roster's one member runs the capsule `capsules/<transport>/<role>/`, with thinking enabled. The
member's `model`, `effort` and `thinking` in `roster.yaml` are what the stage runs with; the capsule's
`murmur.yaml` holds the role's defaults under `inference`, and its instructions are the
`instructions.md` beside it.

What must be true is the card's contract. It stays on the board: in the card's clone, and after the
merge in `.nexus/transit-run/contracts/`, where the next cards' Plan reads it. No commit the board
pushes holds one, so a project may ignore `contracts/` or use a folder of that name for itself.

## Criteria the capsules cannot run

A criterion about what a program or test does passes only when something ran it. Verify runs most of
them. When one needs a program no capsule has, such as `node` or `npm`, Plan gives it one of these
kinds:

| Kind | Who runs it | What the card waits for |
|---|---|---|
| `ci` | The pull request's CI. The criterion names the check and a line its log prints: ``ci: check `test` shows `llms.txt has no HTML comments` `` | Ship merges, and the card leaves Ship, only when that check succeeded on the pull request's head commit and its log shows the line. A check that failed is handled as in "When CI fails". A check that did not run, was skipped, or ran without the line stops the card for a person, also when a person merged the pull request first |
| `host` | A person, at Host | Verify judges the output they recorded |

Route sends a `ci` criterion back to Plan when its check is not written that way, or when no file
under `.github/workflows/` names the check. Verify gives a `ci` criterion the outcome `CI` and does
not stand in for it with a search of the source. The pull request lists both kinds under
`### Not run by the capsules`, or says the capsules ran every criterion.

## When CI fails

Ship reads the logs of every failed GitHub Actions job on the pull request's head commit, and decides
from the tests, crates and files that failed. It does this for the check a `ci` criterion names, and
with `full_suite=ci` for every check.

| The failure | What the card does |
|---|---|
| Related: the change can have caused one of the failing items | Goes back to Build with the log in `.transit/ci-failure.log`. The pull request stays open for the fix |
| Unrelated: the change cannot have caused any of them | Ship reruns the failed jobs once. If the failure is still unrelated, the card waits at Ship for the owner |
| No sign of the code in any log, such as a runner that stopped | Ship reruns the failed jobs once, then the card waits for a person |
| Ship cannot tell | Goes back to Build, as for a related failure |
| Related, a fourth time | Stays at Ship for a person: a card gets three fixes |
| The check a `ci` criterion names failed | The same as above. The criterion stays unproven until that check succeeds |

A failing item is unrelated when one of these holds:

- **It is in a crate the change does not reach.** The change reaches the crates of the files in
  `.transit/touch.txt` and in the card's diff, and every workspace crate that depends on them, dev and
  build dependencies included. A file outside every crate reaches the crates whose code names it.
- **It also fails on the trunk commit the pull request is based on.** When the same check failed there
  and its log names no failing item, that counts too.

Ship cannot tell when:

- the card has no touch list;
- a log cannot be read, names no failing item, or is cut so that one may be missing;
- the change touches a file that is part of every build, such as `Cargo.lock` or a workflow;
- `cargo metadata` fails.

In each of these but an unreadable log, a failure on the trunk commit still makes the item unrelated.

Ship gets the end of each log, at most 5000 lines and 64 KiB. What it does with a log whose start was
cut off depends on what the log still shows:

| The cut log shows | Ship |
|---|---|
| Failing tests, and as many as the test runner counts at the end | Judges them, as in a whole log |
| Fewer failing tests than the test runner counts | Cannot tell |
| A crate that does not compile, or a file that is not formatted | Cannot tell: nothing counts these, so another may be missing |
| No sign of the code, while another job's log has one | Cannot tell |

While a card waits for the owner, nothing merges by itself, also with `allow_merge=true`. Its log has
one line with the failing check and test, why they look unrelated, and the owner's choices. After
three checks, about six minutes, `nexus transit needs` lists the card too.

| The owner | The card |
|---|---|
| Reruns the failed jobs on GitHub | Goes on with the new result, as with any other. When CI passes, `.transit/ci-failure.log` is removed |
| Merges the pull request | Finishes. When a `ci` criterion was not proven, the card's log says so: the card finishes without that proof |
| Sends it back: `nexus transit mv <n> Build` | Goes to Build with the failing log. This closes the pull request, and the next Ship opens another. It does not count as one of the three fixes |

Ship knows only the Cargo dependencies between crates. When a test starts another crate's program or reads
its files, such as a fixture, with no Cargo dependency on that crate, Ship can call a failure unrelated
that the change caused. Name such a pair in the project's `.config/rsdlc-cross-tests`, one line for each,
with tabs between the fields:

| Field | Example |
|---|---|
| Pattern of the changed paths, an extended regular expression | `^crates/cli/tests/fixtures/` |
| Package whose tests use them | `runtime` |
| Integration test of that package, which the board also runs when a matching file changes | `guest` |
| Module in that test, or nothing for the whole test | `fixtures` |

## What you need

- `mur` from murmur v0.18.0 or later, and nexus 0.11.0 or later
- rustup with `rustfmt` and `clippy`, `git`, `jq` and a C compiler
- The system libraries the project links, such as `libseccomp-dev`. Name them in `apt_packages`
  ("System packages")
- A Claude Code login, or an Anthropic API key
- A GitHub token for the project's repository

The project is a GitHub repository with a committed `Cargo.lock` and an `AGENTS.md`.

## Before the first install

Two settings have no value that works everywhere. An install fails, and writes nothing, when it finds
no right value for one of them:

| Setting | What it must be | Its default, and when that fails | Give it with |
|---|---|---|---|
| `github_repo` | The GitHub repository Ship pushes to, as `owner/name` | The project's `origin` on github.com. It fails when the project is not a clone, or its `origin` is elsewhere | `--set github_repo=<owner/name>` |
| `rustup_home` | rustup's folder, which must exist and hold `toolchains/` | `$RUSTUP_HOME`, else `~/.rustup`. It fails on a machine where rustup is not installed, or is installed elsewhere | `--set rustup_home=<path>` |

`nexus transit preset needs <this folder> --json` gives the same list under `firstInstall`.

The board does not merge. Ship opens the pull request and waits until you merge it. To let the board
merge a verified pull request itself, install with `--set allow_merge=true`. A later install keeps the
value the project has. To turn merging off again, set `allow_merge` to `false` the same way.

## Install and start

```sh
nexus transit preset install <this folder> --project <project>
bash <project>/.nexus/transit/scripts/board.sh start daemon
```

The install asks for each setting and lists what is left to do, the GitHub token's permissions
included. `board.sh start` names anything missing before it starts. It also starts each program the
tests need inside the Build, Review and Verify capsules, and compiles the trunk's tests offline. The
first compile can take as long as a full build; later ones compile only what changed.

## Size a new project

Each capsule has a memory limit, and may have a CPU limit. A run that needs more memory than its limit
is killed, and one held to a CPU limit gets slower when it needs more.

The defaults fit the host. Every CPU and memory setting is `auto`:

| Setting | On `auto` |
|---|---|
| `<stage>_cpu_percent` | No CPU limit: the kernel shares the cores among the capsules running |
| `<stage>_memory_bytes` | The host's total memory less `capacity.memory_reserve`, divided by `max_concurrent_capsules`, rounded down to 512 MiB |

Each machine works `auto` out when it installs, so the capsule manifests are files of each machine.
On a 32 vCPU host with 128 GiB, each capsule may use 42 GiB. Where the host gives no memory figure,
a memory setting on `auto` is 2 GiB. Each capsule runs cargo with as many jobs as the smaller of
Build's and Review's CPU in cores; on `auto`, the host's vCPUs divided by `max_concurrent_capsules`.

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

`extra_programs` lets the Build, Review and Verify capsules run more programs, by name. Plan and Ship
do not get them.

| To | Do |
|---|---|
| Allow programs | Install again with `--set extra_programs=python3,cmake` |
| Allow a script, such as one that starts with `#!/usr/bin/python3` | Name its interpreter too: `--set extra_programs=<script>,python3` |
| Allow none | Install again with `--set extra_programs=` |
| Run `cargo-nextest` | Nothing: Plan, Build, Review and Verify may run it already |
| Allow a name such as `g++` or `python3.12` | Not possible: a name holds only letters, digits, `_` and `-` |
| Allow `npm` | Not possible: run the tests that need it in the pull request's CI ("Criteria the capsules cannot run") |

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
- **The regression comparison's folder**, `~/.cache/rsdlc/regress-<key>`, when Guard or Ship is done with
  it or is stopped. Each comparison therefore compiles from nothing.
- **Old build folders** in `~/.cache/rsdlc`, by Observe, once they are more than 7 days old.

Kept, because a later run uses it:

- **The vendored crates** in `vendor_dir`: the capsules build offline from them.
- **mur's build cache**: for a large workspace, the board fills it so that a capsule does not start from
  nothing.
- **`target-<key>`** in `~/.cache/rsdlc`, one for each card's clone: Route, the gate on the host and Ship
  share it. Observe removes it once it is more than 7 days old.
- **Observe's clone and target folder**, `clone-observe-<hash>` and `target-observe-<hash>`: one pair for
  each board, used by every Observe.
- **The bundle** in `<verify_dir>/bundles/<card>`: the sources and programs Verify gets, with no target
  folder. A retry of Verify needs it.

## More

- Every setting, with its default: `package.yaml`
- Model, effort and thinking per stage: `rosters/<stage>/roster.yaml`; the defaults: each capsule's `murmur.yaml`
- Everything specific to Rust, to adapt the board to another language: `scripts/stack.sh`
- Design and decisions: `DESIGN.md`

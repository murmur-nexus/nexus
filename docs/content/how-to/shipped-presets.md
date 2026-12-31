# How to put a shipped preset on a board

The nexus repository holds two complete presets in `presets/transit/`. Each is a preset package:
its folder holds `package.yaml`, the preset file, a roster folder under `rosters/` for each model
stage, the capsule manifests the rosters name and the briefing templates. Each model stage runs a
team of one: its `roster.yaml` has one member, the stage's capsule.

| Preset | Stages | A card carries |
|---|---|---|
| `research` | Requests, Gather, Synthesize, Edit, Approve, Publish, Done. Ends with a published document | `question` |
| `preset-runtime-rust-sdlc` | Intake, Plan, Route, Sync, Build, Review, Host, Guard, Verify, Ship, Observe, Done. Takes a change to a Rust command line project to code on its trunk | `request`, `kind` and `commit_type` |

preset-runtime-rust-sdlc's `README.md`, in its folder, says what each stage does.

The presets are not part of the npm package. Get them from the repository:

```bash
git clone https://github.com/murmur-nexus/nexus.git
```

In the commands below, `<presets>` is the `presets/transit` folder of that clone.

---

## Step 1 — install what the capsules run

The presets pin different drivers, and each driver needs its own `mur`:

| Preset | Driver its capsules pin | `mur` it needs |
|---|---|---|
| `research` | `murmur/driver-claude-code` 0.11.0 | murmur v0.18.0 or later, and nexus 0.9.0 or later; the install [refuses a lower one](../reference/preset.md#the-versions-a-package-needs) and writes nothing |
| `preset-runtime-rust-sdlc` | `murmur/driver-claude-code` 0.16.0 (`transport: set1-process`) or `murmur/driver-anthropic` 0.26.0 (`transport: set2-http`) | murmur v0.18.0 or later, and nexus 0.14.0 or later, refused the same way |

Research's capsules run Claude Code on your login. Install, once per machine,
the exact versions its capsule manifests pin:

```bash
mur install -g murmur/driver-claude-code@0.11.0
mur install -g murmur/tool-read@0.5.0
mur install -g murmur/tool-write@0.5.0
mur install -g murmur/tool-edit@0.5.0
mur install -g murmur/tool-find@0.5.0
mur install -g murmur/tool-report@0.9.0
```

research's capsule folders hold no `murmur.lock`. The install runs `mur install` in each one, which
writes it; with `--no-install`, run `mur install` in each capsule folder before a live run.

preset-runtime-rust-sdlc's install puts its pinned versions into each capsule's folder, so it needs none
of these. Each of its model stages runs at its own model, effort and thinking, set on the member in
the stage's `rosters/<stage>/roster.yaml`; each capsule's `murmur.yaml` holds its role's defaults
under `inference`.

--8<-- "includes/mur-pull-info.md"

## Step 2 — install the preset into the project

[`nexus transit preset install`](../reference/cli.md#installing-a-preset) copies the whole preset
folder into `<project>/.nexus/transit/`, runs `mur install` in each capsule's folder and ends with
the readiness report:

```bash
nexus transit preset install <presets>/research --project <project>
```

preset-runtime-rust-sdlc declares parameters: which manifest set runs the capsules (`transport`), which
sets are installed (`install_set1_process` and `install_set2_http`, both by default), each
capsule's CPU and memory, the rustup, cargo, vendor and verify folders, how many cards the merge queue
tests at once (`queue_depth`) and how long one test may run (`land_timeout_secs`), how many capsules run
at once (`max_capsules`), which waiting card goes first (`queue_order`), how often a card may be sent back
for its dependencies (`max_resets`), the trunk branch, the
changelog files (`changelog_files`), the files that hold the project's rules (`rules_files`), coverage,
and the extra programs the project's tests run (`extra_programs`). At a
terminal the install asks for each one, showing the default; `--set` gives one, and `--yes` takes
every default. The trunk defaults to the head branch of the project's `origin`:

```bash
nexus transit preset install <presets>/preset-runtime-rust-sdlc --project <project>
```

One setting has no value that works everywhere:

| Setting | Give it when |
|---|---|
| `rustup_home` | rustup's folder is neither `$RUSTUP_HOME` nor `~/.rustup`: `--set rustup_home=<path>` |

### How a card lands

Ship is a [merge queue](../reference/preset.md#merge-queue). The board opens no pull request. It
merges the card onto the trunk plus the cards ahead of it, runs the project's whole test suite on that
commit, offline, and pushes the commit that passed to the trunk.

| Setting | Default | What it is |
|---|---|---|
| `queue_depth` | 4 (1 to 32) | How many cards are tested at once. Each one builds and tests at the same time as the others |
| `land_timeout_secs` | 3600 (300 to 14400) | How long one card's test may run, a cold build included |

A card that fails, or conflicts, goes back to Build. When
the trunk fails the same test, the card waits in Ship [until the trunk
moves](../reference/preset.md#merge-queue-trunk). Two cards that add a changelog entry at the same
place conflict when the second one lands; a committed `.gitattributes` with `CHANGELOG.md merge=union`
keeps both entries. The trunk must accept direct pushes: a project
whose trunk requires a pull request cannot use this preset.

### How cards run side by side

Route and Sync are scripts that merge the trunk into the card's branch; neither rebases. A card builds
on what the cards it depends on last pushed, without waiting for them to land. Cards that declare the
same files take turns from Sync until Ship, and each builds on the one ahead of it.

| Setting | Default | What it is |
|---|---|---|
| `max_capsules` | 3 (1 to 64) | How many capsules run at once. With memory on `auto`, a larger number gives each one a smaller limit |
| `queue_order` | `longest_chain` (or `furthest`) | [Which waiting card goes first](../reference/preset.md#which-waiting-card-goes-first-queue_order) |
| `max_resets` | 5 (1 to 20) | How many times a card may be sent back because a card it depends on moved back, before it waits for a person. It also limits, counted apart, how often a card is built again when a dependency's commits can no longer land |

The preset's `README.md`, under "Throughput", lists what this costs and where it stops.

### The operator

An [operator capsule](run-an-operator-capsule.md) can repair the cards that stop on this board. The
preset states its grant and its rules in the [`operator:`](../reference/preset.md#operator) block of
`preset.yaml`. From the project:

```bash
bash .nexus/transit/scripts/board.sh operator setup   # write the capsule
bash .nexus/transit/scripts/board.sh operator start   # serve the board tool, run and subscribe it
bash .nexus/transit/scripts/board.sh operator stop
```

| The operator | What |
|---|---|
| Can | Read the board, `retry`, `rerun`, `park`, `resolve`, `restart`, `mv`, `dep` and `log add` |
| Cannot | Move a card into, or forward past, Intake, Route, Review, Host, Verify or Ship, or create a card |

The preset's `README.md`, under "Running an operator", gives the same steps by hand and says how to
pick the model.

### Pack the preset

To install it on a machine without the clone, [pack it](../reference/cli.md#packing-a-preset) into
one file, store that with `mur install -g`, and install from the store:

```bash
nexus transit preset pack <presets>/preset-runtime-rust-sdlc --out <dir>
mur install -g <dir>/preset-runtime-rust-sdlc-0.34.4.mur.zip
nexus transit preset install local/preset-runtime-rust-sdlc@0.34.4 --project <project>
```

`research` cannot be packed: its name does not start with `preset-`, and its capsule folders hold no
`murmur.lock`.

### Which manifest set runs

Both manifest sets are installed, so switching the set that runs changes only the five rosters'
`source:` lines, `scripts/board.conf` and `.preset-install.json`, and checks only the new set's login
or key. `transport` takes `set1-process` or `set2-http`; any other value is refused, naming both:

| Set | `transport` | Needs |
|---|---|---|
| `capsules/set1-process/` | `set1-process` (the default) | The `claude` CLI, logged in (`claude auth login`) or with a [setup token](../reference/cli.md#claude-code-with-a-setup-token) in `CLAUDE_CODE_OAUTH_TOKEN` |
| `capsules/set2-http/` | `set2-http` | An Anthropic API key in mur's credentials: the `anthropic` credential, `ANTHROPIC_API_KEY` unless `--credential anthropic=<VARIABLE>` names another |

```bash
nexus transit preset install <presets>/preset-runtime-rust-sdlc --project <project> --set transport=set2-http
```

The install reports and checks the `anthropic` credential only with `transport: set2-http`.

Each capsule's CPU and memory are [`auto`](../reference/preset.md#sizing-a-limit-from-the-host-auto)
by default, sized from the host on each machine at install:

| Setting | On `auto` |
|---|---|
| CPU (`<stage>_cpu_percent`) | No CPU limit: the kernel shares the cores among the capsules running |
| Memory (`<stage>_memory_bytes`) | The host's total memory less 1 GiB, divided by `max_capsules` (3 by default), rounded down to 512 MiB |

Give a number with `--set` when the host is shared with other work, or a stage is known to need more,
such as `--set build_memory_bytes=10737418240`. The board never changes a number you give, and
`--set <name>=auto` gives the setting back to the host.

After one card has run, [`nexus transit capacity`](../reference/cli.md#suggested-limits) suggests each
capsule's CPU and memory from what it used. For a setting on `auto` the suggestion is for information
only; for a number, it names the `--set` that applies it.

Each capsule also has a size ceiling, `workdir_max_bytes` in its manifest: 100 GiB for the planner, the
builder and the reviewer, and 150 GiB for the verifier. These are starting values, set high on purpose:
lower them from the peaks that [`limits reached`](../reference/cli.md#limits-reached) in
`nexus transit capacity` shows, after several cards of different sizes. A card stopped there stalls, and
the reason names the [largest folders and what to do](../concepts/transit.md#when-a-run-reaches-its-size-ceiling).

On a workspace with more than 300 packages in `Cargo.lock`, cargo builds without debug info in the
Plan and Build capsules, which keeps the work folder small. `board.sh start` reads the `Cargo.lock` of the
project's checkout, and sets the two variables these capsules receive, `CARGO_PROFILE_DEV_DEBUG` and
`CARGO_PROFILE_TEST_DEBUG`. To change this, set one of these when you start the board:

| Variable | Default | What it does |
|---|---|---|
| `RSDLC_DEBUGINFO` | `0` | The debug info level a large workspace builds with, a number: `0`, `1` or `2` |
| `RSDLC_SEED_MIN_PACKAGES` | `300` | A workspace with more packages than this is large |

```bash
RSDLC_DEBUGINFO=1 bash .nexus/transit/scripts/board.sh start
```

The install makes the cargo, vendor and verify folders when they are absent. The rustup folder must
exist and hold `toolchains/`.

`transport` must name an installed set; leaving out the set it names is refused before anything is
written.

### Changelog files

Several cards can add an entry to the same changelog at once. They do not wait for each other, and a
merge in the card's clone keeps every card's entry. `changelog_files` names the files this holds for, separated by
spaces:

| `changelog_files` | Files |
|---|---|
| `CHANGELOG.md` (the default) | Every `CHANGELOG.md`, in any folder |
| `CHANGES.md docs/NEWS.md` | Every `CHANGES.md`, and the one file `docs/NEWS.md` |
| `none` | No file: cards that list the same changelog wait for each other |

```bash
nexus transit preset install <presets>/preset-runtime-rust-sdlc --project <project> --set "changelog_files=CHANGES.md docs/NEWS.md"
```

When two cards edit the same changelog line, that is a conflict as in any other file. The merges in the
card's clone keep both wordings, and Build then checks its card's entry.

### Tests of new behavior

`rules_files` names the files that hold the project's rules for contributors, separated by spaces. The
default is `AGENTS.md CONTRIBUTING.md`, and a file that does not exist is skipped. When a rule there asks
for a committed test of a new behavior, Plan commits one that fails on the trunk, and Build makes it
pass without changing it. A project whose rules ask for no such test sees no change.

| Where the test is | Who writes it |
|---|---|
| Under `tests/` or `crates/<member>/tests/` | Plan. Build cannot change it |
| Inside `src/` | Build |

Two cards can add tests at the same place in one of the Rust test files Plan writes. The board keeps
both. Any other conflict in a test file Plan committed sends the card back to Plan, or stalls it at
Guard.

```bash
nexus transit preset install <presets>/preset-runtime-rust-sdlc --project <project> --set "rules_files=AGENTS.md docs/TESTING.md"
```

### Extra programs

When the project's tests run other programs, such as Python scripts, name them. The Build, Review and
Verify capsules may then run them. `cargo-nextest` needs no entry:

```bash
nexus transit preset install <presets>/preset-runtime-rust-sdlc --project <project> --set extra_programs=python3,cmake
```

When a program is a script, name its interpreter too, such as `python3` for a Python script.

`--set extra_programs=` empties the list. These cannot be extra programs:

| Program | Why |
|---|---|
| `npm`, `node` | They need more than their name allowed. A person runs a test that needs them: see [Tests the capsules cannot run](#tests-the-capsules-cannot-run) |
| `g++`, `python3.12` | A name holds only letters, digits, `_` and `-` |

### System packages

When the project links a system library, such as `libseccomp-dev`, name the Debian or Ubuntu
packages it needs:

```bash
nexus transit preset install <presets>/preset-runtime-rust-sdlc --project <project> --set apt_packages=libseccomp-dev
```

Separate packages with commas, and `--set apt_packages=` empties the list. Each must be an apt
package name, so `-y`, `foo;rm` or `libfoo=1.0` is refused. Nexus installs none of them and needs
no root: install them on the machine yourself, or let the program that prepares the machine read
them under `systemPackages` from
[`nexus transit preset needs`](../reference/cli.md#what-a-preset-package-needs):

```bash
nexus transit preset needs preset-runtime-rust-sdlc --project <project> --json
```

### Tests the capsules cannot run

When a card's outcome needs a program no capsule has, such as a `node` test, Plan gives the criterion
the kind `host`. A person runs it when the card waits at Host, writes the output to
`.transit/host-result.md`, and Verify judges that record. The board reads no CI.

### The token and the checks

The install's `credentials` section shows whether `GITHUB_TOKEN`, the variable that holds the token for
`origin`, is set. Its `left to do`
list names the command that starts the daemon and, when the token is not set, the `mur config set`
command that stores it. Install it again with `--set <name>=<value>` to change one value; the others are
kept, and so is any file you edited.

| A fine grained GitHub token needs | When |
|---|---|
| Contents read and write on the repository | Always |
| Workflows read and write on the repository | A card changes a file under `.github/workflows/`. GitHub refuses that push without it, and the preflight's dry run does not show it |

For an `https` origin, `board.sh` gives git that token, for origin's host only: from the environment,
else from mur's config file. A command you run yourself uses your own git login, and so does an `ssh`
origin. Check the board before you start it:

```bash
bash .nexus/transit/scripts/board.sh preflight
```

It checks:

- the programs on this machine
- that git can read the trunk from `origin`, and that `origin` accepts a dry-run push. A dry run shows
  write access, not branch rules
- that `cargo`, `cargo-nextest` for a project with test classes, and each program in
  `extra_programs` start inside the Build, Review and Verify capsules
- that the trunk's tests compile offline, from the vendored dependencies. The first compile can take
  as long as a full build; later ones compile only what changed
- when they do not compile, which packages of `apt_packages` this machine lacks, as `dpkg-query`
  says. The `MISSING` line then ends with
  `; apt_packages names packages this machine does not have: <a>, <b>`. Without `dpkg-query`
  nothing is added

Most programs are checked with `<program> --version`. When that fails on this machine too, as it does
for `openssl`, the program cannot be checked: the check prints a `note` and goes on.

It prints a `MISSING` line for each thing the board lacks, and a last line that names them all:

```
preflight: nothing was started. Missing: <first>; <second>
```

`board.sh start` runs the same check and refuses to start until everything is fixed. The check creates
nothing on `origin`.

The board's commits are unsigned, also when your git config signs them. A trunk whose rules require
signed commits refuses the push, and the card stops at Ship.

The board names its work after the card. A check on commit subjects in the project's CI has to accept
these forms:

| Commit | Subject | Example |
|---|---|---|
| Build's | `<commit type>(<last 8 characters of the card ID>): <card title>` | `feat(8a29a045): Print the version` |
| Plan's | `plan(<last 8 characters of the card ID>): <card title>` | `plan(8a29a045): Print the version` |
| The merge queue's | `Merge card #<number>: <card title>` | `Merge card #7: Print the version` |

The commit type is the card's `commit_type`, or `chore` when it is empty.

A second board on another owner's repository needs its own token. Give that board its own variable
with `--credential`; later installs of that board keep it:

```bash
nexus transit preset install <presets>/preset-runtime-rust-sdlc --project <other-project> --credential github=GITHUB_TOKEN_<OWNER>
mur config set -g credentials.GITHUB_TOKEN_<OWNER> <a token for that owner's repository>
```

The install's readiness report lists each capsule stage as `ready` or `refused`, with `mur doctor`'s
findings under it, including a missing [harness login](../reference/cli.md#harness-logins), and the
install exits 0 only when every capsule is ready. Run `nexus transit doctor` for the same report
later. These warnings can appear and need no action:

| Warning | Why it appears |
|---|---|
| `W-REG-003` | The machine still has older versions of these artifacts installed. Doctor lists them; the capsule runs the versions it pins |
| Warnings about the host, such as `W-SEC-013` or `W-SEC-028` | They come from the machine's own settings and file modes under `~/.murmur`, not from the capsule |

Research ships canary cards in `.nexus/transit/proving/`. Run them on a throwaway board before
real work; it needs no login and leaves nothing behind:

```bash
nexus transit prove <project>/.nexus/transit
```

Each canary reads `met`, and the report lists what the canaries exercised. Add `--live` to have
Edit's real capsule judge three syntheses with a planted defect and one clean one; its catch rate
is under `judges`. See [Proving a preset](../reference/cli.md#proving-a-preset).

### A project that installed `runtime-rust-sdlc`

`runtime-rust-sdlc` is the package's earlier name. Installing `preset-runtime-rust-sdlc` over it is
refused, and nothing is written:

```
nexus transit preset install: runtime-rust-sdlc 0.26.0 is installed in <project>/.nexus/transit, and preset-runtime-rust-sdlc is another package; to install preset-runtime-rust-sdlc anyway, remove <project>/.nexus/transit/.preset-install.json first
nothing was written
```

Stop the board and let the cards in flight stop. Then, on every machine that installed it:

1. Print the values the board was installed with, and keep them:

    ```bash
    jq .values .nexus/transit/.preset-install.json .nexus/transit/.preset-install.local.json
    ```

2. Remove the old package's files and its two install records. Files you changed go with them;
   git still has them:

    ```bash
    cd .nexus/transit
    jq -r '.files | keys[]' .preset-install.json .preset-install.local.json | xargs -d '\n' rm -f --
    rm -f .preset-install.json .preset-install.local.json
    cd ../..
    ```

3. Install the new package, with `--set` for each value from step 1 that is not the default
   (`transport` and the toolchain folders at least), and `--credential` if you gave
   one before:

    ```bash
    nexus transit preset install preset-runtime-rust-sdlc --project . --set transport=<set>
    ```

4. Commit `.nexus/transit/`. The board's cards and state, `learned-limits.json` included, are kept.

Removing only `.preset-install.json` is not enough: the install keeps every file that differs from
the new package and writes a `.new` copy beside it, so the old stages would keep running.

## Step 3 — add a card

Write a card file into `.nexus/transit/cards/` (see [Card files](../reference/card-files.md)). A
research card:

```toml
id = "crd_019a5c3e8f0c7d4e8f6a7b8c9d0e1f2a"
title = "WAL mode in SQLite"

[fields]
question = "What does SQLite's WAL mode change, and when is it the wrong choice?"
```

Import it:

```bash
nexus transit import
```

The import opens the board and writes `.nexus/transit/.gitignore`, which keeps the board's state
out of git. Card files stay out of git too: see
[What is committed](set-up-transit-in-a-repository.md#what-is-committed).

## Step 4 — commit the board's process

Add the [ignore lines](set-up-transit-in-a-repository.md#ignore-lines) for your project to its
`.gitignore`, then commit the board's process: the preset, its capsules, templates and scripts, and
both `.gitignore` files. Card files and board state stay out of git:

```bash
git add .gitignore .nexus/transit
git commit -m "transit: board process"
git push
```

preset-runtime-rust-sdlc's rustup, cargo, vendor and verify folders belong to the machine that installed
it, so the capsule manifests and `scripts/machine.conf` that name them stay out of the commit: the
install lists them in `.git/info/exclude`. Anyone who clones the project runs the install once, and
`git status` stays clean:

```bash
nexus transit preset install <presets>/preset-runtime-rust-sdlc --project <clone>
```

See [Values that belong to one machine](../reference/cli.md#values-that-belong-to-one-machine).

To run preset-runtime-rust-sdlc's board on a Linux host and reach it from another device, see
[Set up Transit in a repository](set-up-transit-in-a-repository.md).

## Step 5 — run the board

Move the card out of the first stage and run the board:

```bash
nexus transit mv 1 Gather
nexus transit daemon
```

Approve runs nothing: when the card reaches it, read the synthesis with
`nexus transit deliverables 1`, then publish with `nexus transit mv 1 Publish`.

---

## Summary

| Step | How |
|---|---|
| Install | The driver, the four file tools and `tool-report` |
| Install the preset | `nexus transit preset install <presets>/<name> --project <project>` |
| Cards | `id`, `title` and the preset's fields, in `.nexus/transit/cards/`, then `nexus transit import` |
| Commit | `.nexus/transit/`. For preset-runtime-rust-sdlc, each other clone runs `preset install` once |
| Run | `mv` out of the first stage, `daemon` |
| Your part | Moving cards out of the first stage, approving research |

# How to set up Transit in a repository

This guide sets up a Transit board for a repository that already exists and already has its own CI.
One Linux host runs the board. A Mac laptop is the second device: you work there in your own clone
and reach the board over ssh. The board's preset is the shipped `preset-runtime-rust-sdlc` (see
[Put a shipped preset on a board](shipped-presets.md)). The guide answers four questions:

| Question | Answer |
|---|---|
| What is committed? | The board's process: the preset and the files `preset install` places that are the same on every machine. See [What is committed](#what-is-committed) and [Ignore lines](#ignore-lines) |
| What stays on the board's machine? | The board's cards and their state, the card files, and each machine's own install |
| Which machine can run the board? | One Linux host. See [Where the board runs](#where-the-board-runs) |
| How do you work from a second device? | Through the host, never in your own clone. See [Step 4](#work-from-a-second-device) |

The terms used below (board, stage, card, preset) are explained in
[Transit boards](../concepts/transit.md).

Your ids, paths and host names will differ from the output shown.

---

## Where the board runs { #where-the-board-runs }

A board lives on one host at a time: its cards, history, deliverables and log stay in that host's
board (see [What another host gets](../concepts/transit.md#what-another-host-gets)). Two clones that
each run a daemon are two boards, and their cards never meet.

preset-runtime-rust-sdlc's board runs only on Linux, so the Mac cannot run it. These parts of the package
need Linux:

| Part | Where | What it needs |
|---|---|---|
| `systemd-run --user --scope -p Delegate=yes` | `scripts/stack.sh` | A systemd user manager with linger on, delegating `cpu io memory pids` to user scopes |
| `/proc/loadavg` | `scripts/stack.sh` | Linux's `/proc` |
| `setsid` | `scripts/board.sh` | util-linux |
| `date -d`, `sed -i` without a suffix | `scripts/observe.sh`, `board.sh`, `route.sh`, `ship.sh` | GNU coreutils and GNU sed |
| `interpreter_runtime` grants under `/usr/lib/x86_64-linux-gnu` | The planner, builder, reviewer and verifier capsule manifests | An x86-64 Debian or Ubuntu library layout |

## What is committed { #what-is-committed }

Transit keeps a board under `<project>/.nexus/transit/`, and preset-runtime-rust-sdlc keeps its run data
beside it in `<project>/.nexus/transit-run/`. The board's process is committed with the project.
The board's state, the card files and each machine's own install stay out of git.

| Path | What it is | In git |
|---|---|---|
| `preset.yaml`, `templates/`, `capsules/`, `scripts/`, `README.md`, `CHANGELOG.md`, `DESIGN.md`, `VERSION` | The board's process, as `preset install` placed it. Paths in the preset resolve against its own folder | Commit |
| Every `murmur.lock`, for each installed set | The artifact pins of each capsule | Commit |
| `capsules/github/` | The capsule the board's scripts use to reach GitHub: `murmur.yaml`, `murmur.lock` and `capsule.wasm`. It names your repository and holds no token | Commit |
| `.gitignore` | Shipped with the package: lists the board's state and the files nexus writes at run time | Commit |
| `.preset-install.json` | What [`preset install`](../reference/cli.md#installing-a-preset) placed and the project's values, the same on every machine | Commit |
| `.preset-install.local.json`, `scripts/machine.conf` and every capsule `murmur.yaml` of each installed set | This machine's own install: the [values of `path` parameters](../reference/cli.md#values-that-belong-to-one-machine) (the rustup, cargo, vendor and verify folders), the CPU and memory limits [on `auto`](../reference/preset.md#sizing-a-limit-from-the-host-auto), worked out from this host, and the files that hold them. Each clone that runs `preset install` writes its own | Listed in `.git/info/exclude` by `preset install` |
| `proving/` | The canary kit | Not placed unless you give `--set proving=true` |
| `cards/` | Card files for `nexus transit import` | Ignored by the project's `.gitignore` ([Ignore lines](#ignore-lines)) |
| `board/` | The board's state: cards, reports, deliverables, events, log and subscribers. Read it through `nexus transit`, never by hand | Ignored by `.nexus/transit/.gitignore` |
| `scripts/crd_*/`, `murmur.nexus-launch.yaml`, `murmur.nexus-chat.yaml`, `*.nexus-model-*.yaml` | Script stages' logs, and the manifests a nexus before 0.6.0 wrote beside a capsule's own when it launched or resumed it, with a preset's model or a memory limit the board learned. The ignore lines stay, so such files left in a project stay out of git | Ignored by `.nexus/transit/.gitignore` |
| `learned-limits.json` | The [memory limits the board learned](../reference/cli.md#memory-limits-the-board-learns) after the kernel killed a run at its `auto` limit. It holds no host fact: copy it into another clone to start that clone's runs at the same limits | Listed in `.git/info/exclude` by `preset install` |
| `<project>/.nexus/transit-run/` | preset-runtime-rust-sdlc's run data on the board's host: seals, evidence, and each merged card's contract (what had to be true) as `contracts/<card number>.md`. The board never commits that file | Ignored by the project's `.gitignore` |

A preset that ships no `.gitignore` gets one from the first `nexus transit` command that opens the
board, listing `board/`, `scripts/crd_*/` and the manifests nexus writes. Transit writes it only when
nothing is at that path and never changes it: edit it freely, or empty it to have git see
everything. Deleting it brings it back on the next command. Another preset's own files follow the
same split: its process files are committed with `preset.yaml`, and documents a stage commits for
card `<n>` in `docs/card-<n>/` arrive through the card's pull request.

Cards are created on the host with `nexus transit add`, so no card file is needed. Card files are
not committed for a second reason: with card files committed, `nexus transit import --watch`
archives a card whose file disappears, whether you deleted it or a `git checkout` or `git pull`
removed it.

## Ignore lines { #ignore-lines }

Add the lines for your project's starting point to the project's own `.gitignore`, at the
repository root.

A project whose `.gitignore` names neither `.nexus/` nor `murmur.yaml` adds these lines:

```
/.nexus/transit/cards/
/.nexus/transit-run/
```

A project whose `.gitignore` has a `.nexus/` line replaces that line with these:

```
/.nexus/*
!/.nexus/transit/
/.nexus/transit/cards/
```

A project whose `.gitignore` has a `murmur.yaml` line anchors it to the repository root, so it no
longer hides `capsules/github/murmur.yaml`, and adds the other two lines:

```
/murmur.yaml
/.nexus/transit/cards/
/.nexus/transit-run/
```

A project with both a `.nexus/` and a `murmur.yaml` line makes both changes.

Never add a `!` line that matches a file under `.nexus/transit/`, such as
`!/.nexus/transit/**/murmur.yaml`. A rule in a `.gitignore` file takes precedence over
`.git/info/exclude`, so the negation brings back the machine files that `preset install` keeps out of
git, and `git status` lists them as untracked.

To see which line keeps a file out of git:

```bash
git check-ignore -v .nexus/transit/capsules/set1-process/builder/murmur.yaml .nexus/transit/cards/crd_0123456789abcdef0123456789abcdef.toml
```

```
.git/info/exclude:8:/.nexus/transit/capsules/set1-process/builder/murmur.yaml	.nexus/transit/capsules/set1-process/builder/murmur.yaml
.gitignore:2:/.nexus/transit/cards/	.nexus/transit/cards/crd_0123456789abcdef0123456789abcdef.toml
```

## Step 1 — commit the board's process

Do this once, in your own clone of the project, on any machine with rustup, nexus newer than 0.3.0 and
`mur` from murmur v0.16.0 or later. With a lower `mur` or nexus the install
[writes nothing](../reference/preset.md#the-versions-a-package-needs). This step places the process
and commits it. It does not run the board.

Add the [ignore lines](#ignore-lines) for your starting point to `.gitignore`. Then install the
preset. `<presets>` is the `presets/transit` folder of a clone of
`https://github.com/murmur-nexus/nexus`, because the npm package holds no presets:

```bash
nexus transit preset install <presets>/preset-runtime-rust-sdlc --project . --no-install
```

The install asks for each value it cannot find. `github_repo` comes from a github.com `origin`;
give it with `--set github_repo=<owner>/<name>` otherwise. `--no-install` skips the capsules'
artifacts: this clone never runs the board, and the board's host installs them in
[Step 2](#provision-the-board-on-the-linux-host).

```
nexus transit preset install: preset-runtime-rust-sdlc 0.27.0 into /home/you/src/app/.nexus/transit (first install)
parameters
  transport             set1-process                              default
  install_set1_process  true                                      default
  install_set2_http     true                                      default
  …
  rustup_home           /home/you/.rustup                         default · this machine
  cargo_home            /home/you/.cargo                          default · this machine
  vendor_dir            /home/you/.cache/rsdlc/vendor             default · this machine
  verify_dir            /home/you/.cache/rsdlc/verify             default · this machine
  …
files
  …
  not placed proving/ (156 files): placed only when proving is true
git
  excluded  /.nexus/transit/.preset-install.local.json
  excluded  /.nexus/transit/capsules/set1-process/builder/murmur.yaml
  …
  excluded  /.nexus/transit/**/*.nexus-model-*.yaml
  excluded  /.nexus/transit/learned-limits.json
artifacts
  skipped (--no-install): install the listed capsule artifacts with mur install before running the board
readiness
  …
  0 ready, 6 refused, 0 unchecked of 6 capsule stages and tracks on laptop
left to do
  …
```

The install exits 1 here: readiness refuses each capsule because its artifacts are not installed on
this machine (`E-RUN-008`). That is expected for a clone that never runs the board. The `left to do`
lines are for the board's host; do not run `board.sh start` in this clone.

Check what git sees:

```bash
git status --porcelain --untracked-files=all
```

```
 M .gitignore
?? .nexus/transit/.gitignore
?? .nexus/transit/.preset-install.json
?? .nexus/transit/CHANGELOG.md
?? .nexus/transit/DESIGN.md
?? .nexus/transit/README.md
?? .nexus/transit/VERSION
?? .nexus/transit/capsules/github/capsule.wasm
?? .nexus/transit/capsules/github/murmur.lock
?? .nexus/transit/capsules/github/murmur.yaml
?? .nexus/transit/capsules/operator-rules.md
?? .nexus/transit/capsules/set1-process/builder/instructions.md
?? .nexus/transit/capsules/set1-process/builder/murmur.lock
…
?? .nexus/transit/capsules/set1-process/verifier/murmur.lock
?? .nexus/transit/capsules/set2-http/builder/instructions.md
?? .nexus/transit/capsules/set2-http/builder/murmur.lock
…
?? .nexus/transit/capsules/set2-http/verifier/murmur.lock
?? .nexus/transit/preset.yaml
?? .nexus/transit/rosters/build/roster.yaml
…
?? .nexus/transit/rosters/verify/roster.yaml
?? .nexus/transit/scripts/board.conf
…
?? .nexus/transit/templates/verify-briefing.md
```

That is the `.gitignore` change and 43 files under `.nexus/transit/`, including the artifact pins of
both capsule manifest sets, `capsules/set1-process/` and `capsules/set2-http/`. Nothing under
`board/` or `cards/`, no `.preset-install.local.json`, no `scripts/machine.conf`, no capsule
`murmur.yaml` of either set and no `proving/`. None of the 43 holds a path or a limit of this
machine.

Commit and push, or open a pull request when the trunk takes changes only through one:

```bash
git add .gitignore .nexus/transit
git commit -m "transit: board process"
git push
```

The package's README lists what the project itself must provide: an `AGENTS.md` and a committed
`Cargo.lock`. See [Put a shipped preset on a board](shipped-presets.md).

## Step 2 — provision the board on the Linux host { #provision-the-board-on-the-linux-host }

The Linux host needs:

| What | Why |
|---|---|
| `nexus` newer than 0.3.0, and `mur` from murmur v0.16.0 or later, on the `PATH` | They run the board and its capsules. With a lower one, `provision` refuses and makes nothing |
| On Ubuntu 23.10 or later, mur's `mur-sealed` AppArmor profile, loaded as root: see [Install mur](https://docs.murmur.nexus/getting-started/install/) | AppArmor there stops `mur` from making the sandbox of the stages' capsules, and each one is refused with `E-CAP-005` |
| The `claude` CLI, with a login or a [setup token](../reference/cli.md#claude-code-with-a-setup-token) | The capsules run on it. Log in with `claude auth login`, or export `CLAUDE_CODE_OAUTH_TOKEN` in the shell that runs `provision` |
| rustup, with a toolchain | The board builds and tests the project with it. The cargo folder is made when it is absent |
| For a private repository, a git credential that can read it | `provision` clones the project, and Transit fetches the trunk for each card, with the host's own git. A public repository needs none |
| A GitHub token in mur's credentials | The board pushes, opens, checks and merges pull requests with it. `preset install` prints the permissions it needs |

The host does not need `gh`. `provision` finds a preset by name in the folder that `presets` names in
`~/.nexus/transit/targets.yaml`. Clone the nexus repository on the host and point it there:

```yaml
targets:
  local:
    type: local
    presets: ~/nexus/presets/transit
```

Then:

```bash
nexus transit target provision local --board app --preset preset-runtime-rust-sdlc --repo https://github.com/acme/app.git
```

[`target provision`](../reference/cli.md#running-a-board-on-a-named-target) clones the project into
the board's folder, `~/.nexus/transit/boards/app/`, and installs the preset there without asking,
reusing the project values in the committed `.preset-install.json`. Before it starts the daemon it
compiles the project's tests once, so the first run can take as long as a full build. It prints one
JSON document:

| Key | Value |
|---|---|
| `boardId` | The board's id, such as `brd_01a27847a64273f5b705a72af1305f23` |
| `project` | The board's folder, such as `/home/you/.nexus/transit/boards/app`. Every board command on the host takes it as `--project` |
| `changes` | `cloned https://github.com/acme/app.git into /home/you/.nexus/transit/boards/app`, `installed preset-runtime-rust-sdlc 0.27.0 into …/.nexus/transit`, a `pinned the artifacts of roster …` line for each roster whose members' artifacts installed, `created the board brd_…` |
| `parameters` | Every project value `recorded`, with its `value`, from the committed record. The four folders take this host's own values, which are not shown. A limit recorded as `auto` shows `auto`, and is worked out on this host |
| `state` | `ready`, or `needs-person` with the items under `handOver` |

Each `handOver` item is this host's own setup, with the `command` that does it:

| `kind` | `code` | What to do on the host |
|---|---|---|
| `install` | `E-REG-006` | GitHub rate-limited mur's anonymous look-up in the artifact registry. Run `export GITHUB_TOKEN=<token>` with any valid GitHub token in the shell that runs `provision`, and provision again. The look-up does not use the token in mur's credentials |
| `credential` | | Store the token in mur's config with the `mur config set -g credentials.GITHUB_TOKEN …` line given, which names the permissions it needs |
| `readiness` | `E-RUN-064` and `nexus-login` | Two items for one problem: log the `claude` CLI in as this user with `claude auth login`, or export `CLAUDE_CODE_OAUTH_TOKEN` in the shell that runs `provision` |
| `readiness` | `E-CAP-005` | The host stops `mur` from making the capsules' sandbox. On Ubuntu, load mur's `mur-sealed` AppArmor profile as root with the commands in the item's `why` |
| `readiness` | `E-RUN-008`, `E-CAP-014`, or another code | An artifact missing, `GITHUB_TOKEN` not set, or another `mur doctor` finding: run the `command` given |
| `daemon` | `start-command` | `board.sh start` stopped before the daemon, for example `board.sh start: no active rust toolchain; set RUSTUP_TOOLCHAIN`. It needs a rustup toolchain, a GitHub token with every permission the board uses, the project's [extra programs](shipped-presets.md#extra-programs) and a trunk whose tests compile. The item's `why` says what stopped it: when its checks fail, everything that is missing is listed after `Missing:`. `.nexus/transit/board/daemon.log` holds the result of each check |

Then run the same `provision` again. A second run lists the installs it ran again under `retried`
and starts the daemon once `board.sh start` gets through, printing `"daemon": {"running": true, …}`.
Run it again after each fix; it changes nothing that is already done.

Check the board's folder:

```bash
git -C ~/.nexus/transit/boards/app status --porcelain --untracked-files=all
nexus transit preset verify --project ~/.nexus/transit/boards/app
```

`git status` prints nothing, and verify ends with `matches: 64 files as installed` and exits 0. Do
not edit or commit in this folder: change the process in your own clone, as in Step 1.

Provision installs the preset-runtime-rust-sdlc version that the host's nexus ships. Run the same nexus
version on the host as in the clone that made the commit. When the versions differ, the install
upgrades the board's folder, and `git status` there lists the files it changed, such as
` M .nexus/transit/VERSION`; upgrade in your own clone and commit instead.

To take the board down:

```bash
nexus transit target teardown local --board app
```

Teardown stops the daemon and archives every card. The folder stays on disk, and the id `app`
cannot be provisioned again.

## Step 3 — add cards on the host

A card is created on the board with `nexus transit add`, never as a file:

```bash
nexus transit add "Print the version" --field request="app --version prints the crate version" --field kind=feature --field commit_type=feat --project ~/.nexus/transit/boards/app
```

```
created   card 1  crd_01a2784882ac7064bc6dffccef0d6120
fields: checked against the card_fields of /home/you/.nexus/transit/boards/app/.nexus/transit/preset.yaml
```

The card starts in `Intake`. The [Put a shipped preset on a board](shipped-presets.md) guide lists
the fields preset-runtime-rust-sdlc's cards take.

## Step 4 — work from a second device { #work-from-a-second-device }

The Mac keeps its own clone for its own work. It never runs a board command in that clone:

| In the Mac's clone | What happens |
|---|---|
| `nexus transit status --project .` | `no board in …`: the board lives on the host |
| `nexus transit add … --project .` | Refused: `this machine has no value for verify_dir; run nexus transit preset install preset-runtime-rust-sdlc --project …` |
| `preset install`, then `add` | A second, separate board in that clone, which the host's daemon never sees |

Name the host instead. Create a `~/.nexus/transit/targets.yaml` file on the Mac:

```yaml
targets:
  build-box:
    type: command
    command: [ssh, -T, -o, BatchMode=yes, build-box, nexus]
```

The command runs without a login shell, so `nexus` and the `node` it runs on must be on the `PATH`
of a non-interactive ssh command on the host. Otherwise give `nexus`'s full path as the last word of
`command`. The [Targets](../reference/cli.md#targets) reference lists the other keys.

Read the board:

```bash
nexus transit target status build-box --board app
```

The document carries `"route": "command"`, the host's `boardId` and `project`, and one entry per
stage:

```
"route": "command",
"boardId": "brd_01a27847a64273f5b705a72af1305f23",
"project": "/home/you/.nexus/transit/boards/app",
…
"stages": [{"stage": "Intake", "cards": 1, "idle": 1, "running": 0, "awaiting": 0, "stalled": 0}, …]
```

Move a card, retry one, or change one of the preset's settings from the Mac. Each change is recorded
on the board under your name on the Mac:

```bash
nexus transit target mv build-box 1 Plan --board app
nexus transit target retry build-box 1 --board app --dry-run
nexus transit target set build-box --board app --set <name>=<value>
```

| Command | What it does |
|---|---|
| [`target mv`, `target retry`](../reference/cli.md#moving-and-retrying-a-card-on-a-target) | The board's own `mv` and `retry`. `--dry-run` prints the plan and changes nothing; one that removes work needs `--yes` |
| [`target set`](../reference/cli.md#changing-a-setting) | Changes a setting in place. The cards and their history stay, and a running daemon is not stopped |

The nexus on the host must have these verbs too. An older one answers with an error naming the verbs
it has.

Run any other board command over ssh, with `--project` set to the `project` that status printed.
ssh passes the remote command through the host's shell, so quote it as a whole:

```bash
ssh build-box 'nexus transit status --project /home/you/.nexus/transit/boards/app'
ssh build-box 'nexus transit add "Print the version" --field request="app --version prints the crate version" --field kind=feature --field commit_type=feat --project /home/you/.nexus/transit/boards/app'
ssh build-box 'nexus transit needs --project /home/you/.nexus/transit/boards/app'
```

The Mac's clone stays clean: `git status` there lists nothing, and it has no `.nexus/transit/board/`.
To talk to the board's operator capsule from the Mac, see
[Run an operator capsule](run-an-operator-capsule.md#step-6-attach-from-another-machine).

## Step 5 — tell CI what to skip { #what-ci-should-skip }

The board pushes branches of its own to the project's GitHub repository:

| Branch | Pushed by | When |
|---|---|---|
| `transit/<card id>` | Ship (`scripts/lib.sh`) | Once per card, then a pull request into the trunk |
| `rsdlc-preflight-<n>-<n>` and `rsdlc-preflight-<n>-<n>-wf` | `board.sh start` (`scripts/preflight.sh`) | Created and deleted on every start, to check the token can push |

CI needs to run on pull requests and on pushes to the trunk only. A card's code is tested in its
pull request. Name only the trunk under `push`:

```yaml
on:
  pull_request:
  push:
    branches: [main]
```

A project that runs CI on pushes to other branches too lists the board's branches under
`branches-ignore` (`'transit/**'` and `'rsdlc-preflight-**'`) instead. GitHub does not take
`branches` and `branches-ignore` for the same event.

CI can also skip a change that touches only `.nexus/`, such as a pull request that upgrades the
board's process. How to do that depends on whether its check is required:

| The check | How to skip | What it costs |
|---|---|---|
| Not required | `paths-ignore: ['.nexus/**']` under `pull_request` and `push` | Nothing |
| Required by a branch rule | Skip inside the job, as below | A runner starts for each such pull request |

Under a required check, never use `paths-ignore`: GitHub leaves the checks of a workflow skipped by
a path filter in a "Pending" state, and a pull request that requires them is blocked from merging
(GitHub's [Handling skipped but required checks](https://docs.github.com/en/pull-requests/collaborating-with-pull-requests/collaborating-on-repositories-with-code-quality-features/troubleshooting-required-status-checks#handling-skipped-but-required-checks)).
Instead, the job starts every time, decides from the changed files, and skips its own steps. It then
reports success:

```yaml
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0
      - id: changed
        run: |
          base=$(jq -r '.pull_request.base.sha // .before' "$GITHUB_EVENT_PATH")
          git diff --name-only "$base" HEAD > changed.txt
          if grep -qv '^\.nexus/' changed.txt; then echo code=true >> "$GITHUB_OUTPUT"; fi
      - if: steps.changed.outputs.code == 'true'
        run: cargo test --locked
```

When `git diff` cannot read the base, the `changed` step fails and so does the check: nothing is
skipped by mistake. The pull request that first commits the process also changes `.gitignore`, so
its tests run.

---

## Summary

| Feature / setting | How it works |
|---|---|
| What is committed | `.gitignore` and the files `preset install` places under `.nexus/transit/` that are the same on every machine, `.preset-install.json` included |
| Machine files | `.preset-install.local.json`, `scripts/machine.conf` and the capsule manifests that name this machine's folders or hold its CPU and memory limits, kept out through `.git/info/exclude` |
| Not committed | `board/` (cards and their state), `cards/` (card files) and `.nexus/transit-run/`, through the [ignore lines](#ignore-lines). Never a `!` line under `.nexus/transit/` |
| Where the board runs | One Linux host, in `~/.nexus/transit/boards/<id>/`, made by `nexus transit target provision local --board <id> --preset preset-runtime-rust-sdlc --repo <url>` |
| Host setup | mur's AppArmor profile on Ubuntu, a Claude Code login or a setup token, a GitHub token in mur's credentials, and for a private repository a git credential that can read it. Each `handOver` item names a command to run on the host; then run the same `provision` again |
| Cards | `nexus transit add … --project <board folder>` on the host, or over ssh |
| Second device | Its own clone for its own work. `targets.yaml` names the host as a `command` target; `nexus transit target status <host> --board <id>` reads the board, `target mv`, `target retry` and `target set` steer it, and `ssh <host> 'nexus transit <command> --project <folder>'` runs the rest |
| CI | Runs on pull requests and trunk pushes, so it skips `transit/<card id>` and `rsdlc-preflight-…`. Skip `.nexus/`-only changes with `paths-ignore` when the check is not required, and inside the job when it is |

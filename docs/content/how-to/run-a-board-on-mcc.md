# How to run a board on MCC

MCC, the Murmur Capsule Cloud, runs a [Transit](../concepts/transit.md) board for you on a box it
starts, so your own machine does not have to stay on. One command, `mcc board send`, starts the box,
sends your credentials to it and puts a preset's board on it, cloned from your GitHub repository.
You add cards over SSH, follow the board from your machine, and bring the board and its records
home when it is done. This article runs the shipped `preset-runtime-rust-sdlc` preset, which takes a change
to a Rust command line project to a pull request that you merge.

??? definition "What is an MCC box?"
    An **MCC box** is a machine that MCC starts for one run, with mur, nexus, Claude Code, git and
    Rust already installed. It lets only SSH in, holds only the credentials you send it, and stops
    itself at the end of its lifetime.

    - **Lifetime:** at most 24 hours for a board. The box also stops 30 minutes after it loses contact with MCC.
    - **Idle:** a box with no running card at the end of a paid hour is released, and its disk is deleted, unless you choose `hold` or `keep`. Step 4 sets `hold`.
    - **Size:** small, medium or large, set by the number of capsules the preset runs. 1 capsule is small, 2 or 3 medium, 4 to 6 large. `preset-runtime-rust-sdlc` runs 6 capsules, so its box is large.

---

## Step 1 — install mcc and log in

`mcc` runs on your machine next to nexus. It needs these programs there:

| Program | Why |
|---|---|
| nexus 0.11.0 or later | The preset needs it. mcc asks nexus what the preset needs, and follows the board through it. See [Install](../getting-started/install.md) |
| `mur` | Keeps the credentials mcc sends, in its config |
| `ssh` | Reaches the box |
| `cargo` | Builds `mcc` |

Install `mcc` from its repository:

```bash
cargo install --locked --git https://github.com/murmur-nexus/mcc.git mcc
```

mcc refuses a nexus whose [`preset needs`](../reference/cli.md#what-a-preset-package-needs) prints a
`schema` it does not read. This nexus prints `4`. When mcc refuses it, run the same command again
to update mcc.

Log in with the account token MCC gave you. `mcc login` asks for it at a hidden prompt, checks it
with MCC and keeps it in `~/.mcc/config.toml`, readable only by you. It never takes the token from
the command line:

```bash
mcc login
```

Check the login. `mcc box ls` lists your boxes, and lists none yet:

```bash
mcc box ls
```

## Step 2 — store the credentials

The board needs two credentials on the box. mcc reads each one by name, first from your mur config
and then from your environment. It sends them to the box only after you say yes, and never prints a
value:

| Name | What it is for | Where it comes from |
|---|---|---|
| `CLAUDE_CODE_OAUTH_TOKEN` | Claude Code's login on the box. The box holds no browser login | `claude setup-token`, run where you can sign in. See [Claude Code with a setup token](../reference/cli.md#claude-code-with-a-setup-token) |
| `GITHUB_TOKEN` | The board's GitHub token. The box clones the repository with it, the board pushes, opens and merges pull requests with it, and mur on the box looks up artifacts with it | A fine grained GitHub token on your repository with Contents, Pull requests, Actions and Workflows read and write, and Commit statuses read |

Store both in your mur config:

```bash
mur config set -g credentials.CLAUDE_CODE_OAUTH_TOKEN <setup token>
mur config set -g credentials.GITHUB_TOKEN <github token>
```

mcc never takes a token from `gh`. When you keep the token for this board under another name, such
as `MY_BOARD_TOKEN`, leave `GITHUB_TOKEN` as it is and pass `--credential GITHUB_TOKEN=MY_BOARD_TOKEN`
in step 4. mcc reads `MY_BOARD_TOKEN` on your machine, and the box gets it as `GITHUB_TOKEN`.

mcc checks only that the token is set and looks like one. [Step 3](#check-the-github-token) asks
GitHub whether it works, before you pay for a box.

## Step 3 — get the preset and check the repository

The presets are not part of the npm package. Get them from the nexus repository:

```bash
git clone https://github.com/murmur-nexus/nexus.git
```

In the commands below, `<presets>` is the `presets/transit` folder of that clone.

The board works on a GitHub repository, public or private, that holds a Rust command line program
and has:

- a committed `Cargo.lock`
- an `AGENTS.md`

`<presets>/preset-runtime-rust-sdlc/proving/project/` is a small project that has both. The preset's
`README.md` says what each stage does.

### Check the GitHub token

A token that has expired or lacks a permission shows up only on the box, after you have paid for it.
Check it on your own machine first, with the check the preset ships. Clone the repository into a
new folder, install the preset there and run the check:

```bash
git clone https://github.com/<owner>/<repo>.git token-check
nexus transit preset install <presets>/preset-runtime-rust-sdlc --project token-check --yes \
  --set github_repo=<owner>/<repo>
bash token-check/.nexus/transit/scripts/board.sh preflight
```

If you keep the token under another name, add `--credential github=MY_BOARD_TOKEN` to the install.

The check needs `mur`, `jq`, `flock`, `timeout` and an active rustup toolchain on your machine.
Without them it does not get to the token. It asks GitHub with the token in your mur config and
never prints it. A token GitHub refuses gives this line:

```console
MISSING  the GitHub token in mur's credentials is not valid: pr_list: GitHub answered HTTP 401: Bad credentials (upstream_unauthorized)
```

| Line | What to do |
|---|---|
| `MISSING` about the token | Fix the token before you send the board. When it lacks a permission, the line names it |
| `MISSING` about the project's tests | Fix the project before you send the board. The box compiles the same tests before its daemon starts |
| `MISSING` about a program, the capsules or this host's git | Nothing, for the box. It reports on your own machine, and the box brings its own programs, capsules and git |
| `note` | Something the check could not tell, such as Commit statuses on a repository with no pull request |

The token comes first. After it, the check compiles the project's tests, which can take as long as a
full build.

To see that the token can push, the check creates branches named `rsdlc-preflight-…` in the
repository and deletes them. The install can report capsules as `refused`, for example when Claude
Code is not logged in on your machine; the token check works all the same. See
[Install the preset into the project](shipped-presets.md#step-2-install-the-preset-into-the-project)
for both commands. When you are done, delete the `token-check` folder and the check's build,
`~/.cache/rsdlc/*preflight*`.

## Step 4 — send the board

Send the preset with a board id of your choice, the repository to clone, and the repository the
board pushes to:

```bash
mcc board send <presets>/preset-runtime-rust-sdlc --board demo \
  --repo https://github.com/<owner>/<repo> \
  --set github_repo=<owner>/<repo>
```

Run it yourself, in a terminal. mcc asks one question before it creates the box. It reads the answer
from the terminal and has no flag that gives it, so a script or an agent cannot answer it. Without a
terminal, mcc stops with `MCC-BOARD-NO-TTY` and creates nothing.

| Flag | What it sets |
|---|---|
| `--board <id>` | The board's name: lowercase letters, digits and `-`. The box's SSH alias is `board-<id>` |
| `--repo <url>` | The repository the box clones. On a `https://github.com/` URL, git on the box reads it with `GITHUB_TOKEN`, so a private repository works too |
| `--set <name>=<value>` | One of the preset's parameters, as in [`preset install`](../reference/cli.md#installing-a-preset). A parameter you leave out takes the value committed in the repository's `.nexus/transit/.preset-install.json`, or its default when the repository holds none. Add `--set allow_merge=true` to let the board merge its pull requests |
| `--credential <NAME>=<LOCAL>` | Sends the credential `LOCAL` from your machine as `NAME` on the box |

mcc asks your nexus what the preset needs, with
[`nexus transit preset needs`](../reference/cli.md#what-a-preset-package-needs), and prints a plan.
Nothing exists yet:

```console
Plan for board demo:
  Preset       preset-runtime-rust-sdlc@0.32.0, 6 capsules
  Needs        mur >=0.18.0 and nexus >=0.11.0 on the box
  Box          large in <region>
  Lifetime     24 hours. The box stops itself then.
  Credentials  GITHUB_TOKEN, CLAUDE_CODE_OAUTH_TOKEN
  Registry     mur on the box looks up artifacts with GITHUB_TOKEN, from your mur config
  Git          git on the box reads github.com with GITHUB_TOKEN
  nexus        target mcc-<box id> is added to ~/.nexus/transit/targets.yaml
Create the large box, send GITHUB_TOKEN, CLAUDE_CODE_OAUTH_TOKEN to it and add its nexus target? Their values are never shown. [y/N]
```

mcc picks the credentials from your `--set` values and the preset's defaults. It does not read what
the repository recorded, though the board on the box does. When the repository recorded
`transport=set2-http`, pass `--set transport=set2-http` too, so that the plan lists
`ANTHROPIC_API_KEY`. Without it the box does not get the key, and the capsules are refused. To see
which credentials the board will need, run
[`preset needs` with `--repo`](../reference/cli.md#what-the-project-recorded).

A credential that is set nowhere stops the command here, before any box exists. Answer `y`. mcc
creates the box, sends the credentials and puts the board on it:

```console
Box bx-2f40a925 created. It stops itself at 2026-12-20T10:46:49Z. Waiting for SSH, up to 5 minutes. If you stop mcc now, the box keeps running: run mcc box release board-demo to end it.
Credentials for board-demo (box bx-2f40a925):
  1 [x] GITHUB_TOKEN             set locally
  2 [x] CLAUDE_CODE_OAUTH_TOKEN  set locally
Sent 2 credentials to board-demo (box bx-2f40a925): GITHUB_TOKEN CLAUDE_CODE_OAUTH_TOKEN
Note: a board already running on board-demo keeps its old CLAUDE_CODE_OAUTH_TOKEN until its daemon restarts.
Board demo runs on box board-demo (bx-2f40a925), nexus target mcc-bx-2f40a925. It stops itself at 2026-12-20T10:46:49Z. Follow it with: nexus transit target status mcc-bx-2f40a925 --board demo
```

The box compiles the project's tests once before the daemon starts, so this can take as long as a full
build.

The board now runs on the box, with its daemon started. When the box's systemd user manager outlives a
logout, the daemon runs in a systemd unit of its own, `nexus-transit-<board id>`, and the board measures
the memory each capsule uses. Otherwise the send prints a `no-own-unit` item: the board works, but its
runs are not measured and no memory limits are learned. To fix it:

1. Run `ssh board-demo loginctl enable-linger`.
2. When no card is running, stop the daemon: `ssh board-demo kill <pid>`, with the pid the item names.
3. Run provision again from your machine, with the `--repo` and `--set` values you sent the board with:
   `nexus transit target provision mcc-<box id> --board demo --preset preset-runtime-rust-sdlc --repo <repository>`.

See [Whether the daemon outlives provision](../reference/cli.md#whether-the-daemon-outlives-provision)
for the other reasons the item can give.

mcc also set up two things on your machine:

- `ssh board-demo` reaches the box. mcc keeps the alias in `~/.mcc/ssh_config` and adds
  `Include ~/.mcc/ssh_config` at the top of `~/.ssh/config`.
- `~/.nexus/transit/targets.yaml` names the box as the target `mcc-<box id>`. See
  [Running a board on a named target](../reference/cli.md#running-a-board-on-a-named-target). If
  you already had this file, it must use the block form, `targets:` with each target indented under
  it. mcc refuses `targets: {}`.

Tell MCC to hold the box when it is idle:

```bash
mcc box hold board-demo
```

Without this, MCC releases the box at the end of a paid hour in which no card is running, also when
a card waits for you, and the board is deleted with it. With it, MCC stops the box and keeps its disk
for up to 7 days. A held box is still billed, at a lower price per day.

| Command | What happens to an idle box at the end of its paid hour |
|---|---|
| `mcc box hold <alias>` | It stops and keeps its disk, for 7 days or the `--days <n>` you give. `mcc box resume <alias>` starts it again and sets the choice back to release, so run `hold` again after it |
| `mcc box keep <alias>` | It keeps running until its lifetime ends, and every hour is billed |
| `mcc box release <alias>` | Ends the box at once and deletes its disk. This cannot be undone |

### Send a packed preset

`mcc board send` also takes a preset packed into one file with
[`nexus transit preset pack`](../reference/cli.md#packing-a-preset). It needs nexus 0.7.0 or later on
your machine. A preset packed by nexus 0.9.0 or later also needs nexus 0.9.0 or later on the box:

| Preset | What mcc sends |
|---|---|
| `<package folder>` | The folder |
| `<folder>/<name>-<version>.mur.zip` | That file's preset |
| `<scope>/<name>@<version>` | The packed preset `mur install -g` stored on your machine. A file you stored has the scope `local` |

### Put a second board on the box

A box you already have can run another board from a packed preset. Pack the preset, copy the file to the
box, store it there with mur, and provision the board from your machine:

```bash
mkdir -p dist
nexus transit preset pack <package folder> --out dist
scp dist/<name>-<version>.mur.zip board-demo:
ssh board-demo mur install -g ./<name>-<version>.mur.zip
nexus transit target provision mcc-<box id> --board <second id> --preset local/<name>@<version> \
  --repo https://github.com/<owner>/<repo>
```

- Keep the `./` before the file name: mur reads a name without a folder as an artifact's name, and
  refuses it.
- Add `--set` for each of the preset's parameters, as with `mcc board send`.
- The box needs mur 0.18.0 or later to store a preset, and a nexus that takes a stored one. A nexus that
  does not answers `bad-request`. See
  [Where a target finds a preset](../reference/cli.md#where-a-target-finds-a-preset).

`mcc board home` brings home only the board `mcc board send` made. Releasing the box, which
`mcc board home` does at its end, deletes every board on it, so copy what you need from the second
board first.

## Step 5 — add a card and approve it

The board's folder on the box is `~/.nexus/transit/boards/<id>`. Open a shell on the box and add a
card there with nexus, as on your own machine:

```bash
ssh board-demo
cd ~/.nexus/transit/boards/demo
nexus transit add "tally --bytes prints only the byte count" \
  --field request="Add a --bytes option. With --bytes, tally prints only the number of bytes for each input, one per line." \
  --field kind=feature --field commit_type=feat --project .
```

The card carries three [fields](../reference/card-files.md):

| Field | What it holds |
|---|---|
| `request` | The change in words: what a person should see the program do |
| `kind` | `feature` or `fix` for a new request |
| `commit_type` | The commit type of the change, such as `feat` or `fix` |

A new card waits in Intake for you. Approve it from your own machine by moving it to Plan.
`mcc board send` named the box `mcc-<box id>` in `~/.nexus/transit/targets.yaml`:

```bash
nexus transit target mv mcc-<box id> 1 Plan --board demo
```

The nexus on the box must have [`target mv`](../reference/cli.md#moving-and-retrying-a-card-on-a-target)
too. An older one answers with an error naming the verbs it has; in that case run
`nexus transit mv 1 Plan --project .` in the board's folder on the box.

From there the card runs on its own: Plan, Route, Build, Review, Guard, Verify, Ship and Observe.
Ship opens the pull request, and merges it only when the board was installed with `allow_merge=true`.
Otherwise the card waits at Ship until you merge the pull request. A small change takes a few minutes.

## Step 6 — follow the board

From your own machine:

```bash
mcc board status demo --cards
```

It prints the board's status from nexus, then one line per card with its stage.

When a card stops for a person, such as at Host, where a person runs the checks no capsule can, find
out what it waits for on the box. [`needs`](../reference/cli.md#what-needs-you) prints the command
that moves each card on:

```bash
ssh board-demo
nexus transit needs --project ~/.nexus/transit/boards/demo
```

Run a `mv` or a `retry` it names from your own machine:

| On the box | From your machine |
|---|---|
| `nexus transit mv 1 Plan` | `nexus transit target mv mcc-<box id> 1 Plan --board demo` |
| `nexus transit retry 1` | `nexus transit target retry mcc-<box id> 1 --board demo` |

A `retry` or `mv` that removes work needs `--yes`. `--dry-run` shows first what it would remove.

To move or retry a card on the box instead, run the command in the board's folder there:

```bash
ssh board-demo
cd ~/.nexus/transit/boards/demo
nexus transit retry 1 --project .
```

| Command | What it does |
|---|---|
| `nexus transit mv <card> <stage> --project .` | Moves the card to that stage |
| `nexus transit retry <card> --project .` | Continues a stopped card where its run ended, or runs the stage again when there is no conversation to continue. Add `--dry-run` to see what it would drop first |

[Acting on a card](../reference/cli.md#acting-on-a-card) lists the other commands.

### See what the runs reached of their limits

The preset's limits on the work folder and on processes are generous starting values. After a few cards,
see how much of them the runs used:

```bash
ssh board-demo
nexus transit capacity --project ~/.nexus/transit/boards/demo
```

Read the section `limits reached`. It has one block per stage:

```console
  Plan  recorded in 2 of 2 runs
    workdir_max_bytes  2 runs: average 210 MB, largest 315 MB, limit 100 GiB, suggested 512 MiB
```

| Text | What it tells you |
|---|---|
| `average`, `largest` | What the stage's runs reached |
| `limit` | The limit they had |
| `suggested` | The largest peak × 1.5, rounded up. Lower a limit to it only after several cards of different sizes |
| `not recorded` | The `mur` on the box does not record the figures, or could not measure them |

The command changes nothing. Add `--json` for the same figures as one document. [Limits
reached](../reference/cli.md#limits-reached) explains every line.

## Step 7 — bring the board home

When the cards are done, bring the board home:

```bash
mcc board home demo
```

mcc waits up to 60 minutes for running cards to end; `--drain` stops them instead. It then stops
the board, copies it into `./mcc-home/demo/`, checks every file against a list made on the box, and
only then releases the box and removes its target from `~/.nexus/transit/targets.yaml`:

```console
Board demo is home in ./mcc-home/demo: 726 files, 52725069 bytes, checked by size and hash.
Box bx-2f40a925 is released.
Removed the alias board-demo, its key and its host key from ~/.mcc.
Box bx-2f40a925 is released and nexus target mcc-bx-2f40a925 is removed.
```

| Folder or file | What it holds |
|---|---|
| `board/` | The board folder. The board's own records are under `board/.nexus/transit/`, and the plan, build, review and check documents of each card that reached Guard under `board/.nexus/transit-run/evidence/<card number>/` |
| `traces/` | mur's records folder: each session's [trace](../concepts/runs-and-reports.md), with the `logs/`, `out/` and `tmp/` the session left |
| `conversations/` | Under `harness/`, each run's Claude Code session. mur's own conversation records are beside it when there are any |
| `workspaces/<card id>/` | The workspace of each card that still has one, without `.git` and `target/`. A finished card has none |
| `MANIFEST`, `SKIPPED` | What was copied, and what was not and why |

The figures of [what the runs reached of their limits](#see-what-the-runs-reached-of-their-limits) come
home in `board/`. The same command shows them there, with a nexus on your machine at least as new as the
one on the box:

```bash
nexus transit capacity --project ./mcc-home/demo/board
```

The board removes a card's workspace once its change is merged, as
[`release_workspace`](../reference/preset.md#giving-a-finished-cards-workspace-back) sets. When every
card is finished, the copy has no `workspaces/` folder, and `SKIPPED` does not mention it.

A copy that fails keeps the box, and mcc prints the command to try again. A box that stopped at the
end of its lifetime still holds the board: `mcc board home` asks first, then starts it again for at
least 2 hours to copy it.

To end a board without its results, run `mcc box release board-demo`; that leaves the target
`mcc-<box id>` in `~/.nexus/transit/targets.yaml`, so remove it there by hand.

---

## Summary

| Feature / setting | How it works |
|---|---|
| Install | `cargo install --locked --git https://github.com/murmur-nexus/mcc.git mcc`, then `mcc login` with your account token |
| Credentials | `CLAUDE_CODE_OAUTH_TOKEN` and `GITHUB_TOKEN` in your mur config. mcc sends them by name after your yes and never prints a value |
| Another token name | `--credential GITHUB_TOKEN=<LOCAL>` sends `LOCAL` as `GITHUB_TOKEN` |
| Check the token | `board.sh preflight` in a clone with the preset installed asks GitHub whether the token works, before you pay for a box |
| Send | `mcc board send <presets>/preset-runtime-rust-sdlc --board <id> --repo <url> --set github_repo=<owner>/<repo>` prints a plan and asks one yes, on a terminal |
| Second board | `scp` the packed preset to the box, `mur install -g ./<file>` there, then `nexus transit target provision mcc-<box id> --board <second id> --preset local/<name>@<version>` from your machine. `mcc board home` does not bring it home |
| Box | Sized by the preset's capsules. small, medium or large. `preset-runtime-rust-sdlc` takes a large box |
| Lifetime | At most 24 hours, then the box stops itself. It also stops 30 minutes after it loses contact with MCC |
| Idle box | Released with its disk at the end of a paid hour, unless you ran `mcc box hold board-<id>` or `mcc box keep board-<id>` |
| Add a card | `ssh board-<id>`, then `nexus transit add … --project .` in `~/.nexus/transit/boards/<id>` |
| Approve or retry a card | `nexus transit target mv mcc-<box id> <card> Plan --board <id>` and `nexus transit target retry mcc-<box id> <card> --board <id>`, from your machine. On the box, `nexus transit mv <card> Plan --project .` and `nexus transit retry <card> --project .` in `~/.nexus/transit/boards/<id>` |
| Follow | `mcc board status <id> --cards`, and `nexus transit needs` on the box |
| What the runs reached of their limits | `nexus transit capacity --project ~/.nexus/transit/boards/<id>` on the box, or `--project ./mcc-home/<id>/board` once it is home; see `limits reached` |
| Bring home | `mcc board home <id>` copies the board into `./mcc-home/<id>/`, checks it and releases the box. Finished cards have no workspace in the copy |

# Transit preset

A board's preset is a YAML file at `<project>/.nexus/transit/preset.yaml`. Every `nexus transit`
command reads it from there unless given `--preset <file>`. Paths inside it resolve against the
preset file's own folder, or are absolute.

This page lists the keys and describes each in full.

## Top-level keys

| Key | What it sets |
|---|---|
| `version` | The preset format version: `2` |
| `name`, `description` | The board's name and what it is for |
| `mode` | `transit` |
| `workspace_provider` | Where each card works, and `budget`: how many workspaces may exist at once. A workspace counts until it is removed, including an archived card's (see [`archive`](cli.md#what-archive-does-to-the-cards-workspace)). A stage may override it |
| `max_concurrent_capsules` | At most this many capsules running at once on the board, a team counting as its members. `auto` or absent: no count ceiling, so memory and CPU alone decide (see [How many capsules run at once](../concepts/transit.md#how-many-capsules-run-at-once)) |
| `capacity` | What the memory and CPU limits hold back on this host; see [`capacity`](#capacity) |
| `card_fields` | The fields a card may carry: `name`, `type`, `label` |
| `deliverable_kinds` | The kinds of file stages may attach: `name`, `label` |
| `uncommitted_deliverables` | Deliverable kinds nothing commits on purpose, each with a one-line reason: no load warning for them; see [Leaving a kind uncommitted on purpose](#leaving-a-kind-uncommitted-on-purpose-uncommitted_deliverables) |
| `effect` | The measures a card may name to check the effect it expects, and adds the `effect_claim`, `effect_expected` and `effect_measure` card fields; see [Measuring a card's effect](#measuring-a-cards-effect-effect-and-measure_effect) |
| `domain_events` | `needs_human`: outside events, sent with `nexus transit event`, that stop a card for a person |
| `notify` | A shell command run on the host when a card starts needing a person; see [`notify`](#notify) |
| `operator` | What an operator capsule may do on this board, written into its files by `nexus transit operator init`; see [`operator`](#operator) |
| `min_nexus_version` | The oldest nexus whose `tick`, `run`, `daemon` and `prove` run this board; see [`min_nexus_version`](#min_nexus_version) |
| `mur_version` | The mur release the preset was written for; checked for form only, nothing installs it; see [`mur_version`](#mur_version) |
| `touch_lock` | The stages where a card's declared paths hold back other cards that change the same paths; see [Holding back cards that change the same files](#holding-back-cards-that-change-the-same-files) |
| `queue_order` | Which of the cards that finished their stage and wait to enter the next one goes first: `furthest` (default) or `longest_chain`; see [Which waiting card goes first](#which-waiting-card-goes-first-queue_order) |
| `on_dropped_dependency` | What happens to a card holding a dependency's commits that can no longer land: `stall` (default) or `rebuild`; see [When a dependency's commits can no longer land](#when-a-dependencys-commits-can-no-longer-land-on_dropped_dependency) |
| `parent_reset` | Sends a card back when a card it depends on moves back; see [Resetting a card when its dependency moves back](#resetting-a-card-when-its-dependency-moves-back-parent_reset) |
| `commit_identity` | The author and co-author line of every commit the board causes, or `false`; see [`commit_identity`](#commit_identity) |
| `board_files` | Files in the preset's folder copied into each card's `git-clone` workspace before every run, and never committed; see [Copying the board's files into each clone](#copying-the-boards-files-into-each-clone-board_files) |
| `start_command` | The board's own start, a shell command run in the board's folder, such as `bash .nexus/transit/scripts/board.sh start`. [`target provision`](cli.md#starting-the-daemon-the-boards-own-way) runs it and starts the daemon with the environment it builds |
| `host_check` | A read-only shell check of the host that `target provision` runs before it starts the daemon; see [`host_check`](#host_check) |
| `stages` | The stages, in order |

## `capacity`

```yaml
capacity:
  memory_reserve: 1GiB
  cpu_factor: 1.25
```

| Key | What it sets | Default |
|---|---|---|
| `memory_reserve` | Memory a run may never take: a card waits unless the host's available memory, less this and what running capsules may still grow to, covers the run's expected peak. A run whose expected peak is not measured yet also starts when no capsule runs on the machine and available memory is above this. A size such as `512MiB`, `2GB` or `1.5GiB` (B, KB, MB, GB, TB, KiB, MiB, GiB, TiB), or a number of bytes | `1GiB` |
| `cpu_factor` | How far the expected cores of running capsules may go past the host's vCPU count: a card waits while they, plus its own run's, would pass vCPUs × this. A number above 0 | `1.25` |

Each driver reads its own board's preset, and checks every run on the machine against it. Memory
is checked only where the host reports its available memory (Linux); elsewhere `memory_reserve` has
no effect.

## `notify`

Names a shell command that `nexus transit tick`, `run` and `daemon` run
when a card starts needing a person, so a board left under `daemon` says so when a card
stalls. Paste one of these mappings into `preset.yaml` at the top level.

On a desktop, a notification per card. `notify-send` needs a desktop session: run the daemon
from a terminal inside it. This one also tells about cards waiting on a person (at a manual
stage, or awaiting an event):

```yaml
notify:
  command: 'notify-send "Transit: card $number" "$reason"'
  on: [needs_human, waiting]
```

In Slack, a message per card to a channel's
[incoming webhook](https://api.slack.com/messaging/webhooks). The daemon's environment must
carry `SLACK_WEBHOOK_URL`; Node builds the JSON body, so any title or reason is escaped, and
`curl -f` exits non-zero on an HTTP error, which the driver prints as a `warning`:

```yaml
notify:
  command: |
    node -e '
      const e = process.env;
      const text = `Transit card ${e.number} "${e.title}" needs you at ${e.stage}:\n${e.reason}`;
      process.stdout.write(JSON.stringify({ text }));
    ' | curl -fsS -X POST -H "Content-Type: application/json" --data-binary @- "$SLACK_WEBHOOK_URL"
```

The command runs on the host with the daemon's own environment and credentials, in the
project directory, for at most 30 seconds. It reads the card from the variables `card_id`,
`number`, `title`, `stage`, `reason` (what `nexus transit status` prints for it), `board`
and `state`. It runs once per card each time the card enters a state, a restarted daemon
included; a failed command is printed as a `warning` and not retried. `on` lists the states:
`needs_human` (the default), `waiting`, and `done` (a run, not a person, finished the card).

## `operator`

States what an [operator capsule](../how-to/run-an-operator-capsule.md) may do on this board.
Only `nexus transit operator init` reads it: init writes the grant into the operator's
`murmur.yaml`, `instructions.md` and `README.md`, and the board tool enforces it from there. Every
key is optional.

```yaml
operator:
  verbs: [read, retry, rerun, park, resolve, restart, add, dep, log add]
  protect: [Review]
  guidance: |
    Every card lands. Never skip a check or weaken a test.
    After you change code, restart the card at Build.
```

| Key | What it sets | Default |
|---|---|---|
| `verbs` | The [board tool verbs](cli.md#the-board-tool) the operator holds: verb names, or the groups `read`, `act` and `author`. A non-empty list | `read, retry, rerun, park, resolve, log add` |
| `protect` | Stages of this preset added to the protected ones. The operator never moves a card into, forward out of or past a protected stage | none |
| `guidance` | The board's own rules for its operator, as plain text of at most 8000 characters. Init writes it into the operator's `instructions.md` under "Rules for this board", before the operator's shell section | none |

Every stage a person gates (`advance_on: manual` or `external_confirmation`, except the last
stage) is always protected; `protect` can only add to them.

A value the board tool would refuse, a key not listed, or a `protect` entry that is not a stage of
this preset fails the preset, so `doctor`, `tick` and the other commands report it. A preset that sets `guidance` needs nexus 0.14.0 or later: an older nexus refuses the key.

An edited block takes effect when you run `nexus transit operator init` again and restart the
capsule. With the block, init refuses a `murmur.yaml` you edited to hold a different grant; see
[Writing an operator capsule](cli.md#writing-an-operator-capsule).

## `min_nexus_version`

The oldest nexus that may drive the board, as a quoted `MAJOR.MINOR.PATCH` with no pre-release
part. Absent, any nexus drives it.

```yaml
min_nexus_version: "0.3.0"
```

| Command | On an older nexus |
|---|---|
| `tick`, `run`, `daemon`, `prove` | Exit 1 after loading the preset, before any `mur` runs or the board opens: `nexus transit <command>: this board needs nexus <min> or later (min_nexus_version in <preset>); this is nexus <running>. Install it with: npm install -g @murmur-nexus/nexus-cli@<min>. Nothing was dispatched.` |
| A running `daemon` taking up an edited preset | Prints `nexus transit daemon: the edited preset <file> needs nexus <min> or later (min_nexus_version); this is nexus <running>. Install it with: npm install -g @murmur-nexus/nexus-cli@<min>, then start the daemon again. The daemon stops once its runs in flight end; nothing new is dispatched.` on stderr, dispatches nothing new, lets runs in flight end and be judged, releases the board and exits 1. The preset in force is kept, and no `preset reloaded` line is printed. An edit whose `mur` check also fails pauses the board first, and the daemon stops when that check passes |
| `status`, `show`, `log`, `history` and the other read commands | Work as usual: they never compare the version, so a person on an older nexus can still see the board |

A pre-release nexus is older than its release: `1.0.0-rc.1` does not meet `"1.0.0"`.

A value written unquoted, such as `0.2` or `1`, reads as a number and is refused: write it as a
quoted string. A nexus from before this field refuses a preset that sets it as an unknown key,
without naming the version it needs.

## `mur_version`

The mur release the board runs on, as a quoted `MAJOR.MINOR.PATCH` with no pre-release part.
Absent, any mur is accepted.

```yaml
mur_version: "0.11.0"
```

It is checked for its form (MAJOR.MINOR.PATCH) and recorded; no command installs or compares it.
Whether a mur can run a capsule is what `nexus transit doctor` says.

## `host_check`

A shell line that reads the host and says whether a board can do its work there: build
dependencies, delegated cgroup controllers, tools in a folder the manifests grant. Absent or `null`,
the board has none.

```yaml
host_check:
  command: "pkg-config --exists libseccomp || { echo 'apt-get install libseccomp-dev'; exit 1; }"
  timeout_secs: 60
```

| Key | What it sets | Default |
|---|---|---|
| `command` | The check, a non-blank shell line run with `/bin/sh -c` in the board's folder. Exit 0 passes; any other exit fails, and what it prints is shown to the person | Required |
| `timeout_secs` | How long the check may run, a whole number from 1 to 600. Past it, the check fails and every process it started is ended | `120` |

A bare string, a missing or blank `command`, a `timeout_secs` outside 1–600, and any other key are
refused when the preset loads.

Only [`nexus transit target provision`](cli.md#checking-the-host-host_check) runs it, after the
install steps and before it starts the daemon. Until the check passes, provision starts no daemon,
so no card runs on a host that cannot do the work. `tick`, `run`, `daemon`, `status` and
`teardown` never run it.

The check must only look at the host. It may not install anything, change files, or start anything
meant to outlive it. Nexus enforces what it can:

- its input is `/dev/null`;
- it runs in a process group of its own, which is ended when the shell exits and at `timeout_secs`
  (SIGTERM, then SIGKILL 5 s later);
- nexus keeps nothing of it but its output log and its result.

A process that calls `setsid` to leave the group is out of nexus's reach.

## `commit_identity`

The author and the `Co-authored-by` line of every commit the board causes. Absent, the board
uses the defaults:

| `commit_identity` | Author and committer | Co-author line |
|---|---|---|
| absent, or `{}` | The project checkout's `user.name` and `user.email`, as `git config` reads them in the project folder (your global config counts). When either is unset: `Nexus by Murmur <332479982+nexus-by-murmur@users.noreply.github.com>` | `Co-authored-by: Nexus by Murmur <332479982+nexus-by-murmur@users.noreply.github.com>` |
| `{ author: "Name <email>" }` | That person | The default |
| `{ co_author: "Name <email>" }` | The default | That person |
| `{ co_author: false }` | The default, or `author` | None |
| `false` | Not set by Transit: each commit keeps the author whoever made it gave it | None |

```yaml
commit_identity:
  author: "Board Bot <bot@example.com>"
  co_author: "Helper <helper@example.com>"
```

The default co-author address is the GitHub no-reply email of the `nexus-by-murmur` account, so
GitHub lists that account as a co-author without it being a member of the repository.

A person is written `Name <email>`. The name is at most 100 characters, the email at most 254 with
one `@` and no spaces, and neither may hold `<`, `>`, a quote, a backtick or a backslash. Any other
value is refused when the preset loads, and so is an empty `commit_identity:` (leave the key out
for the defaults, or write `false`).

The identity is read again at the start of every tick, so an edited preset or a changed
`user.name` counts from the next tick.

### Where the identity is applied

| What makes the commit | Author and committer | Co-author line |
|---|---|---|
| A capsule's `git commit` in a `git-clone` workspace | The clone's `user.name` and `user.email`, which Transit sets to the author before every run | Asked for by [`{{ '{{commit_identity}}' }}`](#briefing-placeholders) |
| A script's `git commit`, `git rebase` or `git merge` | `GIT_AUTHOR_*` and `GIT_COMMITTER_*` in its environment | Not added by git |
| nexus's [`commit_deliverables`](#committing-a-stages-deliverables) commit | The author | Added |
| A merge made by a script, such as `gh pr merge` | The GitHub token's owner | Whatever the script writes: put `$TRANSIT_CO_AUTHOR` in the merge message |
| A merge made by `murmur/tool-github` | The GitHub token's owner | The manifest's `merge_trailer` |
| Opening the pull request | The GitHub token's owner | — |
| A `git-worktree` workspace | Your checkout's own git config | Asked for by `{{ '{{commit_identity}}' }}`; nothing is rewritten |

Then, in a `git-clone` workspace, **after every run** (capsule or script, whatever its outcome,
except a run ended by `nexus transit stop`) and before a retried push, Transit rewrites every commit
on the card's branch that origin does not hold yet and does not carry the author as author and
committer, or the co-author line.
This comes before the [`push: stage`](#keeping-each-cards-work-on-origin) push, so what is pushed
already carries the identity.

| Rule | What happens |
|---|---|
| What is never rewritten | A commit the clone started from, one any remote-tracking branch holds, or one already on origin's copy of the card's branch, whoever pushed it there. Transit reads origin's branch with your own git just before rewriting |
| What changes | The author and committer, and the co-author line joins the message's last block of `Key: value` lines. A `Co-authored-by` line already there stays |
| What stays | Each commit's files and its author and committer dates, so the same commits always rewrite to the same hashes. The working tree, the index and untracked files are not touched |
| What is lost | A commit's signature and any header other than its files, parents, author, committer and message |
| When origin cannot be read | Nothing is rewritten. The tick prints a `warning` line, once while the same reason repeats. The run's outcome and push are unchanged |

A board that tells its stages apart by commit author, or compares commit hashes made inside a run
with the branch afterwards, sets `commit_identity: false`.

### Script variables

Every `apply`, `reverse` and `confirm_check` command gets these variables. No card field can
replace them.

| Variable | Value |
|---|---|
| `GIT_AUTHOR_NAME`, `GIT_COMMITTER_NAME` | The author's name |
| `GIT_AUTHOR_EMAIL`, `GIT_COMMITTER_EMAIL` | The author's email |
| `TRANSIT_CO_AUTHOR` | The co-author line, such as `Co-authored-by: Nexus by Murmur <…>`. Unset with `co_author: false` |

With `commit_identity: false` none of them is set by Transit: the `GIT_*` variables are whatever
your own environment holds, and `TRANSIT_CO_AUTHOR` is never set.

A squash merge that keeps the co-author:

```sh
gh pr merge "transit/${card_id}" --squash --body "$(printf 'Merged by the board\n\n%s' "$TRANSIT_CO_AUTHOR")"
```

### What the board prints

The tick line, and the events `nexus transit logs <card>` lists:

```text
rewrote    card 1  Build  2 commits on transit/crd_… with the board's commit identity (3548b1519c0f → 4982f5def1a9)
warning    stage Build  card 1's commits were left as made: the card branch on https://github.com/o/r.git could not be read: …
commits-rewritten  Build · rewrote 2 commits on transit/crd_… as Ada Lovelace <ada@example.com> (3548b1519c0f → 4982f5def1a9)  by dmn_…
commits-not-rewritten  Build · 1 commit on transit/crd_… left as made: …  by dmn_…
```

A `commits-not-rewritten` event is written once while the same reason repeats.

### The `murmur/tool-github` merge trailer

GitHub makes the merge commit for a merge through `murmur/tool-github`, so only that entry's
`merge_trailer` can add the co-author line to it. A preset loads with a warning, field
`commit_identity`, for each capsule manifest whose `murmur/tool-github` entry has
`allow_merge: true` and a `merge_trailer` that:

| `merge_trailer` | Board co-author | Warning |
|---|---|---|
| Unset | Set | `… merges pull requests through murmur/tool-github with no merge_trailer, so its merge commits carry no Co-authored-by line; set merge_trailer: "<line>" on that entry` |
| A different line | Set | `… adds merge_trailer "<theirs>" when it merges through murmur/tool-github, not the board's co-author line "<line>" (commit_identity); set merge_trailer: "<line>" on that entry` |
| Set | None | `… still adds merge_trailer "<theirs>" when it merges through murmur/tool-github, though commit_identity sets no co-author` |

Transit never edits the manifest.

## Workspace providers

| `type` | Each card gets |
|---|---|
| `tmpdir` | A temporary folder |
| `git-clone` | A shallow clone of the project's repository, on its own branch, beside the project |
| `git-worktree` | A git worktree of the project's repository |
| `none` | Nothing. The stage works without files |

### Starting each clone from origin

A `git-clone` workspace starts each new clone from `start_point` (default `HEAD`) as the project's
checkout has it. On a board whose pull requests merge on GitHub, nothing updates that checkout, so
set `fetch: true`. Each new clone then starts from origin's branch as it is when the clone is made:

```yaml
workspace_provider: { type: git-clone, config: { depth: 1, fetch: true } }
```

| `start_point` with `fetch: true` | The clone starts from |
|---|---|
| `HEAD` (the default) | The branch origin's `HEAD` names |
| `<b>`, `origin/<b>`, `refs/heads/<b>`, `refs/remotes/origin/<b>` | Origin's branch `<b>`, which the checkout need not have |

A commit id, a revision such as `main~1`, a tag or any other `refs/…` name is refused.

- **Where it fetches from.** The `origin` config key, else the checkout's `origin` remote. A preset
  with `fetch: true` and neither is refused.
- **Whose git.** Your own git, config and credentials on the host, never inside a capsule. Your
  credential helper (`gh auth git-credential`, `store`, `osxkeychain`, `libsecret`),
  `url.<base>.insteadOf`, `http.*` settings and `core.sshCommand` all apply: if a plain
  `git fetch <origin>` works in a terminal without a prompt, nexus can fetch too. nexus never
  prompts for a credential. This holds for every fetch of `start_point`: a new clone,
  [`rerun --from-main`](cli.md#starting-a-stage-over-from-the-current-start-point), `restart`,
  [`rebase_on_start`](#starting-each-run-on-the-current-start-point-rebase_on_start) and the
  merge check when a workspace is given back. For a private GitHub repository, run
  `gh auth setup-git` once.
- **The fetch relay.** A fetch of `start_point` for a clone that already exists goes through a bare
  repository nexus keeps beside the clones, `<base>/.nexus-transit/fetch.git`: your git fetches
  origin's branch into it, then the clone fetches from it. It holds every commit of `start_point`
  ever fetched, with no depth limit, so it takes about as much disk as a full clone of that
  branch, and nexus never prunes it. It is never a workspace and never counts against a `budget`.
- **The checkout.** It is never changed: no branch, remote-tracking ref or working-tree file moves.
- **A failed fetch.** When the fetch fails, or does not finish within 5 minutes, no clone is made
  and the card waits at its stage. The next tick tries again. The tick line and
  `nexus transit show <card>` name [the cause](#when-origin-refuses-a-fetch) when git's words show
  one, then quote git:

    ```text
    waiting    card 3  Build  start point "HEAD" could not be fetched from https://github.com/o/r.git: no access: origin says there is no such repository, which is also what GitHub answers a credential that cannot see a private repository; check the URL and that the credential has access to it; git said: fatal: repository 'https://github.com/o/r.git/' not found; the next tick tries again
    ```

    `nexus transit logs <card>` holds one `workspace-fetch-failed` event for each run of the same
    failure.

- **The base in `show`.** The workspace line ends with the commit the clone started from and where
  it came from:

    ```text
    workspace /work/proj-clones/crd_… · present · base aaa00ba67b01 from HEAD fetched from https://github.com/o/r.git
    ```

- **A clone deleted from disk** is made again at the same commit, fetched again when the checkout
  lacks it. When origin no longer has that commit, the card stalls, naming it.
- **A kept branch wins.** A card coming back after `release_workspace: { keep_branch: source }`
  starts from its kept branch, and nothing is fetched. With [`push: stage`](#keeping-each-cards-work-on-origin),
  the card's branch on origin comes before both.

#### When origin refuses a fetch

Every refused fetch from origin names its cause before git's own words: a new clone's fetch,
[`rerun --from-main`](cli.md#starting-a-stage-over-from-the-current-start-point), `retry --from-main`,
`restart`, `rebase_on_start` and the merge check when a workspace is given back. The message reads
`…: <cause>: <what to do>; git said: <git's words>`.

| Cause | git said | What to do |
|---|---|---|
| `no credentials` | `could not read Username`, `terminal prompts disabled` | Set up a credential helper so that a plain `git fetch` of origin works in a terminal without a prompt; for GitHub, `gh auth setup-git` |
| `credential refused` | `Authentication failed`, `Invalid username or password`, HTTP 401 | Renew the credential in your credential helper |
| `wrong scope` | HTTP 403, `Permission to … denied` | Give the token read access to the repository's contents: Contents read for a fine-grained GitHub token, the `repo` scope for a classic one |
| `no access` | `Repository not found`, HTTP 404 | Check the URL and that the credential can see the repository. GitHub answers a private repository the credential cannot see as not found |

Any other failure, such as a network error, a missing path or the 5-minute limit, quotes git alone.
A user name or password in a URL, and a GitHub token (`ghp_…`, `gho_…`, `ghu_…`, `ghs_…`, `ghr_…`,
`github_pat_…`) anywhere in git's words, print as `***`.

#### A new clone for every run: `fetch: every_run`

`fetch: true` fetches `start_point` once, when the clone is made, and the clone is kept for the
card's later runs. A stage that checks what main holds now, rather than building on the card's own
commits, needs a new clone before every run instead. Set `fetch: every_run` on that stage's own
`workspace_provider`, with a `base` of its own:

```yaml
  - name: Observe
    workspace_provider:
      type: git-clone
      budget: 2
      config:
        base: "<parent>/<repo-name>-observe"
        depth: 50
        start_point: main
        fetch: every_run
```

| `fetch` | When `start_point` is fetched from origin | Between runs |
|---|---|---|
| `false` (default) | Never: the clone starts from the checkout | The clone is kept |
| `true` | When the clone is made | The clone is kept |
| `every_run` | Before every run of the stage | The clone is replaced |

- **Every run.** A first run, a later visit, a retry, a rerun and a re-dispatch after a crash each
  get a new clone of origin's `start_point`, so a rerun or retry needs no `--from-main`. Nothing the
  previous run left survives: no changed, untracked or ignored file and no local commit.
- **A failed fetch** keeps the previous clone as it was, and the card waits as above. No run starts
  in the previous clone.
- **A base of its own.** A preset is refused when an every-run provider has the same `repo` and
  `base` as a git-clone provider that keeps its clone, because the two would share each card's
  clone. When two `base` values written differently point at the same folder, the card stalls at
  its next run instead, naming the stage that made the clone.
- **Switching an existing stage.** A stage moved from `fetch: true` to `every_run` takes over the
  clones it already made, with no cleanup. A stage moved back from `every_run` stalls its cards on
  their clones, so delete those clones from its `base` folder, or give it a new `base`, when you
  switch back.
- **Refused combinations.**

    | Combination | Refused |
    |---|---|
    | `every_run` with `push: stage` | When the card first runs at the stage: it stalls, naming both keys |
    | `every_run` on the tracks of a `fan_out` stage, which run at once in the card's one clone | When the preset loads |

- **The log.** `nexus transit logs <card>` ends each new clone's `workspace-entered` line with
  `· new clone of main for this run`, and with `, replacing <commit>` after it when the new clone
  replaced one, naming the commit the replaced clone started from.

#### Starting each run on the current start point: `rebase_on_start`

`fetch: true` reads `start_point` once, when the clone is made. A card that waits a day in an
earlier stage then builds on the main of a day ago. Set `rebase_on_start: true` on a stage, and
before every run of that stage nexus reads `start_point`'s tip again and moves the card's clone
onto it. The card's own commits and uncommitted changes are kept and replayed on top:

```yaml
workspace_provider: { type: git-clone, config: { depth: 50, fetch: true, start_point: main } }
stages:
  - name: Plan
    rebase_on_start: true
    executor: { type: roster, roster: { path: rosters/plan }, template: plan.md }
    advance_on: executor_success
  - name: Build
    rebase_on_start: true
    executor: { type: roster, roster: { path: rosters/build }, template: build.md }
    advance_on: executor_success
  - name: Prove
    executor: { type: script, apply: "cargo test" }
    advance_on: executor_success
```

Prove has no `rebase_on_start`: it judges the commit Build made, and a rebase there would change
that commit after it was built.

- **Where the tip comes from.** With `fetch: true`, origin's `start_point` branch, read with your
  own git when the run is dispatched. Without `fetch`, the checkout's `start_point` as it is then.
- **Every run.** A first run, a later visit, a retry, a rerun and a re-dispatch after a crash each
  rebase first. A clone made by this very dispatch already starts at the tip and is left alone.
- **The stage's entry point.** The rebase comes before the stage records where the card entered,
  so a rerun of the stage resets to the rebased commit.
- **Later stages.** The stages after an opted-in stage work on the new base too, because the
  card's commits now sit on it.

| Outcome | When | What changes |
|---|---|---|
| `current` | The clone is on the tip already, and its base is the tip | Nothing. No event |
| `adopted` | HEAD already holds the tip (a person rebased or reset by hand) | The clone's recorded base and its `origin/<trunk>` (below) |
| `moved` | The card has no commits of its own | The clone moves to the tip. Uncommitted changes are carried. `origin/<trunk>` (below) follows |
| `rebased` | The card has commits of its own | They are replayed on the tip, oldest first. Uncommitted changes are carried. `origin/<trunk>` (below) follows |
| A conflict | A commit, or the uncommitted changes, does not apply on the tip | Nothing: the clone is left exactly as it was. The card stalls |
| A refusal | HEAD is not on the card's branch, a rebase, merge, cherry-pick or revert is under way, the clone's git config is refused, or `start_point` was rewritten under the card's commits | Nothing. The card stalls |

- **Uncommitted changes.** Changed and untracked files come back uncommitted and untracked, with
  the same bytes. A file that was staged comes back unstaged.
- **Ignored files** are left alone, except an ignored file at a path the new tip tracks, which git
  replaces, as it always does.
- **Merge commits** in the card's own work are linearised: their commits are replayed in a line,
  and the merge commit itself is dropped, as `git rebase` does by default.
- **A commit already on the tip,** or one that becomes empty there, is dropped.
- **The commits.** Each replayed commit keeps its author, date and message. The committer is the
  clone's `user.name` and `user.email`, else `nexus transit <transit@nexus.invalid>`. No hook in
  the clone runs.
- **`push: stage`.** The card's next push replaces its branch on origin with the rebased one, as
  long as origin's branch is still what the board last pushed, and the `pushed` line says
  `(forced)`.
- **A failed fetch** launches nothing, and the card waits as above. The next tick tries again.

**`origin/<trunk>` follows.** After an `adopted`, `moved` or `rebased` outcome, the clone's
remote-tracking branch for `start_point`, `origin/<trunk>`, points at the tip the card now sits
on. This happens before the run starts, so `git diff origin/<trunk>...HEAD` and
`git log origin/<trunk>..HEAD` in a stage's script or capsule show only the card's own work, not
the trunk commits merged since the clone was made. A conflict or a refusal leaves it where it was.

| `start_point` | Moved in the clone |
|---|---|
| A branch: `main`, `origin/main`, `refs/heads/main` or `refs/remotes/origin/main` | `origin/main` |
| `HEAD` or `origin/HEAD`, with `fetch: true` | The branch origin's HEAD names; `origin/HEAD` still points at it |
| `HEAD`, without `fetch` | The branch checked out in the checkout |
| A tag, a commit id or a revision expression, without `fetch` | Nothing |

A conflict stalls the card with a reason that says how to go on:

```text
stalled    card 2  Build  the card's work does not rebase onto start point "main" at cba5abc5e2fc (https://github.com/o/r.git): commit 17f1bb475015 "plan 2" conflicts in conflict.txt; the clone is as it was. Rebase it by hand in /work/proj-clones/crd_… (git rebase refs/remotes/nexus-transit/start-point) and run nexus transit retry 2, or send it back with nexus transit restart 2 Build
```

When only the uncommitted changes conflict, it reads `its uncommitted changes conflict in …`. At
most five paths are named, then `and N more`. After a rebase by hand, `retry` finds HEAD on the tip
and records it as the base (`adopted`). A refusal stalls with
`the card's clone could not be rebased onto start point "main": <why>`.

The tick line and `nexus transit logs <card>`:

```text
rebased    card 1  Build  onto main 8b1f0a2c3d4e (was 2c9e7d1a0b3f), 2 commit(s) of its own replayed
workspace-rebased  Build · rebased onto main 8b1f0a2c3d4e (was 2c9e7d1a0b3f) from https://github.com/o/r.git; 2 commit(s) replayed; 1 uncommitted path(s) carried  by dmn_…
workspace-rebase-conflict  Build · does not rebase onto main cba5abc5e2fc: commit 17f1bb475015 "plan 2" conflicts in conflict.txt  by dmn_…
```

An `adopted` rebase's tick line ends `, already on it`, and its log line reads
`already on main <commit>; base recorded (was <commit>)`.

The preset is refused when it loads where `rebase_on_start` cannot work:

| Where | Refusal |
|---|---|
| A stage where nothing runs | `rebase_on_start is only for a stage that runs something` |
| A run that works in another kind of workspace | `rebase_on_start rebases a run's git-clone workspace onto start_point, and this stage works in a tmpdir workspace` (or `this stage's track "<t>"`) |
| A `fan_out` stage | `rebase_on_start rebases the card's one clone before a run, and a fan_out stage runs all its tracks at once in it` |
| A git-clone with `fetch: every_run` | `fetch: every_run already starts every run from a new clone of start_point, so rebase_on_start has nothing to do; drop one` |

`rebase_on_start` is a stage key. On a track it is refused as an unknown key.

How it relates to the other ways a clone meets `start_point`:

| Setting or command | What it does to the clone | The card's work |
|---|---|---|
| `fetch: true` | Decides where a new clone starts | Kept |
| `fetch: every_run` | Replaces the clone before every run, for a stage with no work of its own | Lost |
| `rebase_on_start: true` | Keeps the clone and moves it onto the current start point before every run of the stage | Kept, replayed on top |
| [`rerun --from-main`](cli.md#starting-a-stage-over-from-the-current-start-point), [`restart`](cli.md#sending-a-card-back-to-start-over-from-the-current-start-point) | A person's one-off reset to the current start point | Dropped |

### Keeping each card's work on origin

A card's commits otherwise live only in its clone on this host. Set `push: stage` and the card's
branch (`transit/<card id>`, the provider's `branch_prefix` followed by the card id) is pushed to
origin after every run, so a clone made again, on this host or another, starts from the last
stage's work:

```yaml
workspace_provider: { type: git-clone, config: { push: stage } }
```

`stage` is the only value. The push goes to the `origin` config key, else the checkout's `origin`
remote; a preset with `push: stage` and neither is refused. `push` does not need `fetch`.

| When | What happens |
|---|---|
| A run of a stage or track ends, whatever its outcome | The card's branch is pushed with your own git, config and credentials on the host, never inside a capsule and never under the clone's own git config or hooks. A run ended by `nexus transit stop` pushes nothing |
| The push fails, or does not finish within 5 minutes | The run's result is applied as usual. The card then waits: it starts no further stage, a `release_workspace` stage does not remove its clone, and every tick tries the push again. Once a push succeeds the card goes on in the same tick |
| A clone is made where none is: deleted from disk, or on a host that never had it | It starts from the card's branch on origin. Only when origin has no such branch does it start from `start_point` (or `fetch`, or a kept branch) |
| origin cannot be reached to look the branch up | No clone is made and the card waits, as for a [failed fetch](#starting-each-clone-from-origin) |
| `rerun` or a backward `mv` rewrote the branch | The next push replaces origin's branch, but only if origin's branch is still at the commit this board last pushed |
| `nexus transit restart <card> <stage>` | The next clone starts from `start_point`, not from origin's branch. The card's next push replaces that branch |

The tick prints each push, and a failure as a `waiting` line until a push succeeds.
`nexus transit show <card>` prints the same `waiting` line ahead of any other wait:

```text
pushed     card 3  Build  transit/crd_… at 0123456789ab to https://github.com/o/r.git
pushed     card 3  Build  transit/crd_… at 0123456789ab to https://github.com/o/r.git (forced over 89abcdef0123)
pushed     card 3  Build  transit/crd_… at 0123456789ab to https://github.com/o/r.git (already there)
waiting    card 3  Build  card branch "transit/crd_…" could not be pushed to https://github.com/o/r.git: fatal: unable to access …; the next tick tries again
```

`(forced over …)` marks a push that replaced the branch after a `rerun`, backward `mv` or `restart`.
A clone made from origin's branch names it on its workspace line in `show`:

```text
workspace /work/proj-clones/crd_… · present · base 0123456789ab from refs/heads/transit/crd_… fetched from https://github.com/o/r.git
```

`nexus transit logs <card>` holds a `workspace-pushed` event for each push, one
`workspace-push-failed` for each run of the same failure, and a `workspace-restored` event for each
clone made from origin. A user name or password in a URL, and a GitHub token, print as `***`.

- **Someone else moved the branch.** When origin's branch is not where this board last pushed it,
  nothing is overwritten. The card waits with
  `card branch "transit/crd_…" on <url> is not where this board last pushed it (…), and … does not build on it; push or delete that branch there yourself`.
  Delete the branch on origin and the next tick pushes the card's branch there again.
- **A clone not on this host is not rewound.** A `rerun` or backward `mv` resets a clone that is on
  this host. When the clone is not here, the clone made next starts at the branch's tip on origin.
  Uncommitted files the card entered a stage with stay in the old host's clone, so a rerun on
  another host that would put them back refuses.
- **A shallow clone** (`depth`) pushes only when origin already holds the commits it was cut from.
  Pair `depth` with `fetch: true`.
- **Uncommitted files stay behind.** Only commits travel. Set
  [`commit_deliverables`](#committing-a-stages-deliverables) on a stage whose capsule or script
  does not commit what it attaches.

Of the shipped presets, `preset-runtime-rust-sdlc` sets `push: stage`.

### Committing a stage's deliverables

A file a run attaches in a `git-clone` workspace stays uncommitted unless the stage's capsule or
script commits it. Set `commit_deliverables: true` on the stage to have nexus commit it:

```yaml
  - name: Design
    produces: [spec]
    commit_deliverables: true
```

After each run (not one ended by `nexus transit stop`), nexus commits every file the run attached
inside the clone, and nothing else, on the card's branch with the message
`transit: <address> deliverables for card <n>`, where `<address>` is the stage, or `Stage.track` for a track. With `push: stage`, that commit is pushed with the
rest. URLs and files outside the clone are left out, and a run that changed none of its files makes
no commit. The commit is made as the board's [`commit_identity`](#commit_identity), with its
co-author line. With `commit_identity: false` it uses the clone's `user.name` and `user.email`,
else `nexus transit <transit@nexus.invalid>`. When nexus cannot commit, for example because the clone's
`HEAD` is not on the card's branch, the tick prints a `warning` line and the run's outcome stands.

`commit_deliverables: true` is refused on a stage with `executor: null`, and on a stage whose
workspace, or any of whose tracks' workspace, is not `git-clone`.

A stage that lists `produces` and works in a `git-clone` workspace without `commit_deliverables`
loads with a warning, which `tick`, `run`, `daemon`, `capacity` and `event` print on stderr:

```text
warning: preset.yaml:40: stage "Design", produces: nothing in the preset commits these deliverables (spec): unless the stage's capsule or script commits each file, it stays in this host's clone and does not travel with the card's branch; set commit_deliverables: true to have nexus commit them after each run
```

A stage with tracks gets one warning for each `git-clone` track. A stage whose capsule commits its
own files can leave the warning. `nexus transit deliverables` and `show` mark every attached file
that is not committed.

#### Leaving a kind uncommitted on purpose: `uncommitted_deliverables`

When a kind is meant to stay out of git, for example because the stages keep it in a git-ignored
folder of the clone, list it under the top-level `uncommitted_deliverables` with one line saying
why:

```yaml
deliverable_kinds:
  - { name: spec }
  - { name: notes }
uncommitted_deliverables:
  - { kind: spec, reason: "kept in the git-ignored .transit/ folder on purpose" }
```

A listed kind is left out of the warning above on every command that loads the preset:

| The stage produces | Warning |
|---|---|
| Only listed kinds | None |
| Listed and unlisted kinds | The same warning, naming only the unlisted kinds |
| Only unlisted kinds | The same warning as without the key |

The list commits nothing: a `commit_deliverables: true` stage still commits a listed kind it
produces. [`nexus transit doctor`](cli.md#nexus-transit-doctor) shows the list once, first on
stdout:

```text
deliverable kinds left uncommitted on purpose:
  spec  kept in the git-ignored .transit/ folder on purpose
```

The preset is refused when it loads with a bad entry, naming the entry, such as
`uncommitted_deliverables[1].kind`:

| Where | Message |
|---|---|
| The value is not a list | `must be a list; got …` |
| An entry is not a mapping | `an uncommitted deliverable is a mapping { kind, reason }; got …` |
| An entry has a key other than `kind` and `reason` | `unknown key "x" (allowed: kind, reason)` |
| `kind` is missing or not in `deliverable_kinds` | `"k" is not a declared deliverable kind (deliverable_kinds: …)`, or `(none are declared)` |
| A kind listed twice | `deliverable kind "k" is marked uncommitted twice`, on the second entry |
| `reason` is missing or blank | `an uncommitted deliverable needs a reason: one line saying why nothing commits it` |
| `reason` has a line break or is over 200 characters | `reason is one line of at most 200 characters; got more than one line`, or `got <n> characters` |

### Copying the board's files into each clone: `board_files`

A check script that lives beside the preset, and that each card's capsule or script runs from its
own clone, can be listed under `board_files`. Before every run in a `git-clone` workspace, nexus
copies the board's current version of each listed file into the card's clone. An edit made on the
board while a card is in flight then reaches that card at its next stage start:

```yaml
board_files:
  - from: scripts/stack.sh     # in the preset's folder
    to: .transit/stack.sh      # in the card's clone
  - from: scripts/lib.sh
    to: .transit/lib.sh
```

| Key | What it names |
|---|---|
| `from` | A file in the preset's folder, relative to it. It must stay inside that folder once symbolic links are followed, and must be a file when the preset loads |
| `to` | Where the copy goes in the card's clone: a relative path whose parts use only letters, digits and `. _ - + @ = ,`. It may not be under `.git`, and no two entries may share a `to` or sit one inside the other |

- **When.** Before every run of a stage or track in a `git-clone` workspace: a first run, a later
  visit, a retry and a rerun alike. The copy comes after
  [`rebase_on_start`](#starting-each-run-on-the-current-start-point-rebase_on_start) and before
  anything runs. `tmpdir` and `git-worktree` workspaces get no copy, and their runs go ahead.
- **What is written.** A file that is missing from the clone, or differs in content or permissions,
  is written with the board's content and permissions. An identical file is left as it is. Nothing
  else in the clone is touched, and a file you drop from the list stays in the clone.
- **Never committed.** Each `to` is added to the clone's `.git/info/exclude`, so `git add -A` and
  `git commit -a` leave it out. It never reaches the card's branch or its pull request, and it does
  not keep a clone at [teardown](#giving-a-finished-cards-workspace-back). A capsule that forces it
  in with `git add -f` commits it, and the next stage start stalls as below.
- **Editing the list.** A change to a listed file's content needs nothing more. A change to the
  `board_files` list itself is read with the preset: by the next `tick` or `run`, and by a running
  `daemon` when it reloads the edited preset file.

When at least one file was created or updated, the tick prints a `refreshed` line and
`nexus transit logs <card>` a `board-files-refreshed` line. A tick that changed nothing prints
neither:

```text
refreshed  card 1  Build  1 board file(s): .transit/check.sh
board-files-refreshed  Build · refreshed 1 board file(s) in /work/proj-clones/crd_…: .transit/check.sh (updated)  by dmn_…
```

Each file is marked `created` or `updated`. The tick line names at most five files, and the log line
at most 20, then `, and N more`.

Before anything is written, nexus checks every listed file. When a check fails, nothing is copied,
nothing runs and the card stalls with
`the board's files could not be refreshed in the card's clone: <why>; nothing ran. Fix it, then run nexus transit retry <n>`:

| Why | What to do |
|---|---|
| `<to> is tracked in the card's clone, …` | The card's branch holds a file at that path. Run `git rm --cached <to>` in the clone and commit, or drop the entry from `board_files` |
| `<to> in <clone> passes through the symbolic link <part>` (or `ends at a symbolic link`, `has <part>, which is not a folder`, `is not a regular file`) | Replace the link or file at that path in the clone with a real folder or file, or choose another `to` |
| `<source> (board_files from "<from>") is missing` (or `is not a regular file`, `could not be read: …`) | Put the file back on the board, or drop the entry |
| `workspace <clone> has git config nexus will not run git under: <keys>; …`, or a populated submodule | Remove the named keys from the clone's `.git/config`, or the submodule's checkout, as the message says |

The preset is refused when it loads with a malformed entry:

| Problem | Refusal |
|---|---|
| `board_files` is not a list | `board_files must be a list of { from, to } entries; got …` |
| An entry is not a mapping, or has a key other than `from` and `to` | `each board_files entry must be a mapping { from: <file in the board's folder>, to: <path in the card's clone> }; got …`, or `unknown key "<key>" (allowed: from, to)` |
| `from` is empty, absolute or starts with `~` | `from must name a file in the board's folder <folder>; got …`, or `from is relative to the board's folder <folder>; got "<from>"` |
| `from` leads outside the preset's folder | `from must stay inside the board's folder <folder>; "<from>" is <path>` |
| `from` is not a file there | `from "<from>" is not a file in the board's folder: <path> is missing` (or `is not a regular file`) |
| `to` uses another character, is absolute, or has an empty, `.` or `..` part | `to must be a relative path in the card's clone made of letters, digits and . _ - + @ = , between slashes; got …` |
| `to` is under `.git` | `to may not point into .git; got "<to>"` |
| Two entries share a `to`, or one sits inside the other | `to "<to>" is listed twice`, or `to "<a>" is a folder of "<a/b>"; a board file cannot be both` |

## Stage keys

| Key | What it sets |
|---|---|
| `name` | The stage's name, unique in the preset |
| `executor` | What runs: `null` for nothing, `type: roster` for a capsule or team, `type: script` for a shell script, `type: merge_queue` to [land cards in order](#merge-queue) |
| `advance_on` | When the card leaves: `executor_success`, `manual` or `external_confirmation` |
| `concurrency` | How many cards run in this stage at once: a positive integer, or `unlimited` for no limit. A script stage (a script executor, or tracks that are all scripts) or a [merge queue](#merge-queue) that sets none, or `null`, runs at most 2; any other stage that sets none has no limit. Not on a stage with `executor: null` |
| `start_spacing_secs` | Two runs of this stage start at least this many seconds apart. `0`: no spacing. Absent: learned from the stage's measured runs once three exist |
| `expected_memory` | What one run of this stage is expected to use at its peak, for the whole run (a team's members together), until three runs are measured; it replaces the capsule's caps. A size such as `6GiB`, `512MiB` or `2GB`, or a number of bytes, above 0. Set it for a stage that runs an installed capsule, or a team with installed members (whose caps count mur's 4 GiB default per capsule; a `source:` member counts its own `murmur.yaml` limits), or whose runs cannot be measured. No effect on a script stage |
| `stage_slots`, `epic_slots` | How many cards may sit in this stage, and how many of one epic in this stage or any later one. A card that depends on the card asking, directly or through other cards, is not counted against it |
| `deps_must_reach_terminal` | `true`: a card may enter this stage before its dependencies finish, and waits here, idle, until each has reached a terminal stage or is archived. `false` (the default): a card enters, and runs, only once each dependency has moved past this stage. See [Waiting for dependencies](#waiting-for-dependencies) |
| `requires` | Deliverable kinds a card must hold to enter or be run. A deliverable whose file has been deleted does not count: `mv` refuses and the card waits, naming the missing path and the stage that made it, as `nexus transit show` prints |
| `requires_fields` | Card fields that must have a value to enter |
| `produces` | Deliverable kinds the stage attaches |
| `require_report` | Fail a run that files no report |
| `post_conditions` | Checks on the attached files after a `success` report, such as required sections. An entry naming only a `deliverable_kind` fails when that file does not exist. `unless` lets files in the workspace stand in for the kind; see [Post-conditions with an exception](#post-conditions-with-an-exception-unless) |
| `on_outcome` | Where each outcome sends the card: one of `{ to: <address> }`, `{ return_to: <address> }`, `{ to_chosen: { by, allowed } }` or `{ stall: true }`, with an optional `max_rounds` on an exit that sends it back. An address is `Stage` or `Stage.track`. A script stage takes only `rejected: { return_to: <address> }`. See [Exits](#exits), [Sending a card back from a script stage](#sending-a-card-back-from-a-script-stage) and [Capping a judge's loop](#capping-a-judges-loop) |
| `max_visits` | How often a card may enter this stage by an automatic move before it stops for a person, whatever sends it there. See [Capping a judge's loop](#capping-a-judges-loop) |
| `mode`, `tracks`, `join` | Several executors in one stage: `branch` picks one track, `fan_out` runs all, and the next stage joins them with `join: all` or `any` |
| `confirmed_by`, `confirm_check`, `confirmation_timeout` | For `external_confirmation`: the event that moves the card on, a command that checks for it, and how long to wait. `confirm_check.on_failure` sets what is offered when the check gives up and asks a person; see [Unblock commands](#unblock-commands) |
| `unblock` | The commands offered first for a card at this stage that waits on a person, and the built-in suggestions never offered there. Not allowed on a track. See [Unblock commands](#unblock-commands) |
| `reverse_unattended` | `true`: this stage's `reverse` script may run when a card is moved back past it by `mv` or `restart`, without a person at a terminal. `false` (the default): such a move is refused without a terminal, `--yes` or not, and names the command to run at one. A stage with no `reverse` script is never locked |
| `release_workspace` | Remove the workspace of each card in the stage, freeing its disk and its place in the `budget`. On a stage with `executor: null`; or on a script stage with a `workspace_provider` of its own, where it removes the card's workspaces under every other provider and keeps the one the stage works in. `true`, or `{ keep_branch: source }` for a board that never pushes. See [Giving a finished card's workspace back](#giving-a-finished-cards-workspace-back) |
| `commit_deliverables` | `true`: after each run, nexus commits the files the run attached in the card's `git-clone` workspace. Default `false`. See [Committing a stage's deliverables](#committing-a-stages-deliverables) |
| `rebase_on_start` | `true`: before every run of this stage, the card's `git-clone` workspace is moved onto the current tip of its `start_point`, its own commits and uncommitted changes replayed on top. Default `false`. Not on a stage where nothing runs, a `fan_out` stage, or a workspace with `fetch: every_run`. See [Starting each run on the current start point](#starting-each-run-on-the-current-start-point-rebase_on_start) |
| `merge_dependencies` | `true`: before every run of this stage, the card's `git-clone` workspace takes the pushed branch of each unmerged dependency, then `start_point`. Default `false`. See [Building on an unmerged dependency](#building-on-an-unmerged-dependency-merge_dependencies) |
| `remove_build_output` | `true`: when a run of this stage ends, with any result, nexus removes the cargo target folders it left, before the card moves on. Default `false`. Not on a stage where nothing runs, or a `fan_out` stage. Not allowed on a track. See [Removing a stage's build output](#removing-a-stages-build-output-remove_build_output) |
| `touches_from` | A deliverable kind this stage produces: after a successful run, the file of that kind becomes the card's declared paths. See [Declaring paths from a run](#declaring-paths-from-a-run) |
| `skip_if` | A rule over the card's fields and the deliverable kinds it holds (`fields`, `has`, `lacks`), plus the next stage's track a skipped card enters (`track`): when it holds, the stage does not run for the card, which moves on to the next stage as a success would. Only on a stage that runs something, with `advance_on: executor_success`, and not the last stage. Not allowed on a track. See [Skipping a stage](#skipping-a-stage-skip_if) |
| `measure_effect` | `true`: after a successful run of this stage, the card's effect measure runs and its result is recorded. Exactly one stage sets it when the preset has `effect:`. Not on a stage where nothing runs, or a `fan_out` stage. Default `false`. See [Measuring a card's effect](#measuring-a-cards-effect-effect-and-measure_effect) |

## Post-conditions with an exception: `unless` { #post-conditions-with-an-exception-unless }

An entry of `post_conditions` can take `unless`: when another deliverable of the run says so in one
line, the entry asks for files in the card's workspace in place of its own kind. Here Plan attaches a
contract, except when its plan splits the request into child briefs:

```yaml
post_conditions:
  - { deliverable_kind: plan, non_empty: true }
  - { deliverable_kind: contract, non_empty: true, unless: { deliverable_kind: plan, line: "Split: yes", needs_files: .transit/split/*.md } }
```

All three keys are required:

| Key | What it sets |
|---|---|
| `deliverable_kind` | The kind to read: another kind the stage `produces`. The last one the run attached counts |
| `line` | The text one line of that file starts with, from its first column. Case does not matter, and anything may follow. A space in it matches any number of spaces, or none, but never a tab. Lines inside fenced code count |
| `needs_files` | A path in the card's workspace, relative to it. `*` in its last part stands for any characters of a name, never for a leading dot. One matching file must have content |

| The run | The entry |
|---|---|
| No line matches, or no such deliverable can be read | Is checked as if it had no `unless` |
| A line matches, and a file with content matches `needs_files` | Holds. Its own `deliverable_kind` is not looked at |
| A line matches, and no such file does | Fails, also when its own kind was attached: `deliverable "plan" (plan) says "Split: yes", but no file with content matches .transit/split/*.md`. In a stage without a workspace the text ends `but the stage runs without a workspace to hold .transit/split/*.md` |

A malformed `unless` stops the preset from loading, and the message names the key, such as
`post_conditions[1].unless.line`:

| Problem | Refusal |
|---|---|
| `unless` is not a mapping | `unless is a mapping { deliverable_kind, line, needs_files }; got …` |
| It has another key | `unknown key "<key>" (allowed: deliverable_kind, line, needs_files)` |
| `deliverable_kind` is missing or not text | `unless needs deliverable_kind; got …` |
| `deliverable_kind` is not in the stage's `produces` | `unless on kind "<kind>", which this stage does not list in produces` |
| `deliverable_kind` is the entry's own | `unless names another kind than the post-condition's own "<kind>"` |
| `line` is missing, is empty, has a line break, or has white space at either end | `unless needs line, the text one line starts with, with no space around it; got …` |
| `needs_files` is missing or empty | `unless needs needs_files, a path in the card's workspace; got …` |
| `needs_files` is absolute, starts with `~`, or has an empty, `.` or `..` part | `needs_files is a path inside the card's workspace, relative to it; got "<path>"` |
| `needs_files` has `*` before its last part | `needs_files takes * in its last part only; got "<path>"` |

A preset that uses the key needs nexus 0.11.0 or later: an older nexus refuses it as an unknown key.
Set `requires: { nexus: ">=0.11.0" }` in [`package.yaml`](#the-versions-a-package-needs).

## Exits

Each entry under `on_outcome` (`success`, `rejected`, `blocked` or `failed`) takes exactly one form:

| Form | Sends the card to |
|---|---|
| `to: <address>` | That stage or track |
| `return_to: <address>` | An earlier stage or track. A bare branch stage means its `default_track` |
| `return_to: <branch stage>, keep_track: true` | That branch stage, on the track the card last ran there |
| `to_chosen: { by: <kind>, allowed: [<address>, …] }` | The address the run's deliverable of kind `by` names on its `Track:` line |
| `stall: true` | Nowhere: the card stops for a person |

An outcome with no entry stops the card for a person, except `success`, which follows `advance_on`.
A `to:` or `return_to:` that sends the card back or to its own stage can also take `max_rounds`; see
[Capping a judge's loop](#capping-a-judges-loop).

### Letting a run choose the next track

With `to_chosen`, the stage's own run decides where the card goes next, from a list the preset
allows. Here a Triage capsule sends common work to `Build.standard` and edge-heavy work to
`Build.frontier`:

```yaml
deliverable_kinds:
  - { name: plan, label: Plan }

stages:
  - name: Triage
    executor:
      type: roster
      roster: { path: rosters/triage }
      template: templates/brief.md
      stage_intent: >
        Write plan.md ending with one line `Track: Build.standard` for common work or
        `Track: Build.frontier` for work with many edge cases, attach it as kind plan,
        and report success.
    advance_on: executor_success
    produces: [plan]
    on_outcome:
      success:
        to_chosen: { by: plan, allowed: [Build.standard, Build.frontier] }

  - name: Build
    mode: branch
    default_track: standard
    advance_on: executor_success
    tracks:
      - name: standard
        executor: { type: roster, roster: { path: rosters/builder }, template: templates/brief.md }
      - name: frontier
        executor: { type: roster, roster: { path: rosters/careful-builder }, template: templates/brief.md }

  - name: Review
    executor: { type: roster, roster: { path: rosters/reviewer }, template: templates/brief.md }
    advance_on: executor_success
    on_outcome:
      rejected: { return_to: Build, keep_track: true }   # back to the track that built it

  - name: Done
    executor: null
    advance_on: manual
```

| Key | Sets |
|---|---|
| `by` | The deliverable kind whose file holds the choice. It must be in the stage's `produces` |
| `allowed` | Two or more addresses the file may name, each place once. They may point forward, back or at this stage |

Each track can set its own [`model`](#choosing-the-model-for-a-stage-or-track), so the choice can
pick the model as well.

The run must attach exactly one deliverable of kind `by`, holding exactly one `Track:` line:

```markdown
# Plan

The change touches one config file and has no edge cases worth a careful pass.

Track: Build.standard
```

- The value must equal an `allowed` entry exactly as the preset writes it, case included.
  `Track: Build` does not choose `Build.standard`, even when `standard` is the `default_track`.
- The key may be in any case (`track:`, `TRACK:`), indented up to three spaces. A `track:` key in
  YAML front matter counts.
- One pair of backticks around the value is ignored: `` Track: `Build.standard` `` reads
  `Build.standard`.
- Lines inside fenced code blocks, lines indented four spaces or more, `**Track:**`, `- Track:` and
  `Tracks:` are not read.

The card then moves as `to:` that address would: the same `max_visits` count, the same capacity
checks before it enters a stage ahead, and the same superseding of later stages' deliverables when
it goes back. A card that has to wait for room goes to the chosen place once there is room; the file
is not read again.

The card stops in its stage for a person, with a reason starting `to_chosen:`, when the run attached
no deliverable of kind `by` or more than one, the file cannot be read, it has no `Track:` line or
more than one, or the value is empty or not in `allowed`. It never falls back to the first allowed
address or to `default_track`:

```text
to_chosen: the success exit of "Triage" reads its address from plan deliverable "plan" (plan.md), which chose "Build", not an allowed address; allowed: Build.standard, Build.frontier. The run's result: Planned the change.
```

Fix the file and run `nexus transit mv <card> <address>`, or `nexus transit rerun <card>` to run the
stage again.

`nexus transit show <card>` prints which deliverable chose while the card is in the chosen stage,
and the tick and the card's log name it on the move:

```text
chosen   Build.standard by plan "plan.md" · from Triage · 2026-11-07 06:47 UTC
routed     card 1  Triage  to Build.standard (to_chosen, forward) · chosen by plan "plan.md"
```

The preset is refused when `by` is not a kind the stage produces, `allowed` lists fewer than two
places or one place twice (`Build` and `Build.standard` are one place when `standard` is the
`default_track`), an entry is not a stage or track, or `to_chosen` sits on a `fan_out` stage's own
`on_outcome`.

### Returning on the same track

`return_to: Build, keep_track: true` sends the card back to the branch stage `Build` on the track of
its latest run there. A Review that rejects a card built on `frontier` sends it back to `frontier`.

| The card | Lands on |
|---|---|
| Ran a track in that stage the preset still has | That track |
| Never ran a track there, or the preset no longer has it | `default_track` |
| Neither, and the stage has no `default_track` | Nowhere: it stops in its stage for a person, with a reason starting `keep_track:` |

Without `keep_track`, `return_to: Build` lands on `default_track` and `return_to: Build.standard` on
`standard`. `keep_track` is refused with any form other than `return_to`, with a `Stage.track`
address, on a stage that is not a branch stage, and as `keep_track: false` (leave it out instead).

### Sending a card back from a script stage

A script stage can send a card back to an earlier stage when its check refuses the work. Give the
stage a `rejected` exit with `return_to`, and have its `apply` exit 99:

```yaml
stages:
  - name: Build
    executor: { type: roster, roster: { path: rosters/builder }, template: templates/build.md }
    advance_on: executor_success
    max_visits: 4

  - name: Verify
    executor:
      type: script
      apply: |
        if git diff --name-only main | grep -q '^tests/lasting/'; then
          echo "tests/lasting: a lasting test was changed" >&2
          exit 99
        fi
        cargo test
      reverse: "true"
    advance_on: executor_success
    on_outcome:
      rejected: { return_to: Build, max_rounds: 3 }

  - name: Done
    executor: null
    advance_on: manual
```

| The `apply` script ends with | The card |
|---|---|
| Exit 0 | Follows `advance_on` |
| Exit 99 | Goes back to the `return_to` stage, carrying the end of the script's output as a note |
| Any other exit, a signal, running past `timeout_secs`, or `nexus transit stop` | Stalls at the script stage for a person |

On a script stage with no `rejected` exit, exit 99 stalls the card like any other failing exit.

The note is the end of the script's output file (stdout and stderr as written, the file
`nexus transit logs <card> --output` prints):

| Part | Rule |
|---|---|
| Size | The last 20 lines, at most 2,000 characters in all, read from the last 64 KiB of the file |
| Cleaning | Trailing blank lines are dropped; colour codes and other control characters are removed |
| Cut | When earlier output was left out, the first line is `(earlier output left out; all of it is in <output file>)` |
| No output | `the apply script of "Verify" refused the card (exit 99) and wrote no output` |

Build's next briefing shows it in [`{{ '{{notes}}' }}`](#how-notes-renders) as
`- from Verify: <note>`. Verify's next success removes it.

The tick names the refusal and the move:

```text
ended      card 1  Verify  scr_1857266_a67bfb42 exit 99: tests/lasting: a lasting test was changed  script; refused
routed     card 1  Verify  to Build (return_to, back)
```

Until Build moves the card on, `nexus transit status` lists it under
[`sent back by a script`](cli.md#cards-sent-back-by-a-script) with the note, and the refusal's
`card-reported` line in `nexus transit logs <card>` ends with `note <the note>`.

`max_rounds` on the exit and `max_visits` on the target stage cap the loop as they do for any
judge ([Capping a judge's loop](#capping-a-judges-loop)): at the cap, the card stalls at the script
stage with a reason starting `max_rounds:` or `max_visits:`. `keep_track: true` works as on any
`return_to`.

The preset is refused when a script stage's `on_outcome` has anything else:

| Written | Refused with |
|---|---|
| `success`, `failed` or `blocked` | `a script stage routes only rejected, its refusal (exit 99); its success follows advance_on and any other end stalls the card` |
| `rejected` with `to:`, `to_chosen` or `stall: true` | `a script's refusal sends the card back: write rejected: { return_to: <earlier stage> }` |
| `on_outcome` on a script track, or on a stage with one | `a script executor files no task report` |

### Naming the stage to restart at

A script that fails because the card needs an earlier stage done again can name that stage. It
writes the line `nexus transit restart <card> <stage>` as its first line on stderr, and exits with
anything but 0 or 99:

```yaml
  - name: Verify
    executor:
      type: script
      apply: |
        if ! git rebase main; then
          git rebase --abort
          echo "the branch does not rebase onto main: nexus transit restart $number Plan" >&2
          exit 1
        fi
        cargo test
      reverse: "true"
    advance_on: executor_success
```

The card stalls at Verify, and the needs list offers that line first:

```console
$ nexus transit needs
needs you
card 1  Verify  stalled  since 2026-12-08 20:49 UTC  Add retries
    the apply script of "Verify" failed (exit 1): the branch does not rebase onto main: nexus transit restart 1 Plan; its output is in …
    $ nexus transit restart 1 Plan
      drops the commits the start point's tip lacks and the deliverables of Plan and every stage after it; Plan starts over from that tip
    $ nexus transit retry 1
      reruns Verify's script: drops this visit's commits and deliverables at Verify; a script keeps no conversation. Preview: nexus transit retry 1 --dry-run
    …
```

| Part | Rule |
|---|---|
| Where | The first non-blank stderr line, which becomes the stall's reason |
| `<card>` | The card's number (`$number`) or id (`$card_id`). A line naming another card is skipped |
| `<stage>` | A stage, or `<stage>.<track>`. Quotes around it and a trailing `.`, `,`, `;`, `:`, `!`, `?` or `)` are dropped; words after it are ignored |
| When the stage qualifies | Listed first, before `retry`, in `needs`, `status` and `show` |
| When it does not | Left out, with `not offered: nexus transit restart <n> <stage>: <why>` |

The stage qualifies when the [needs list would offer a `restart` there](cli.md#what-needs-you) on
its own. The list offers the other qualifying stages too, after the forward `mv`. A stage's
`unblock` can hide all of these lines with `hide: [restart]`.

## Skipping a stage: `skip_if`

A stage with nothing to do for a card can be skipped for it. `skip_if` states when:

```yaml
card_fields:
  - { name: change, type: select, options: [code, proofs, docs] }
deliverable_kinds:
  - { name: proof-plan }
  - { name: code-plan }
stages:
  - name: Build
    executor: { type: roster, roster: { path: rosters/builder }, template: templates/build.md }
    advance_on: executor_success
    requires: [code-plan]
    skip_if:
      fields: { change: [proofs, docs] }   # the field's value is one of these
      has: [proof-plan]                    # the card holds a deliverable of each kind
      lacks: [code-plan]                   # the card holds no deliverable of any of these kinds
```

| Key | Holds when |
|---|---|
| `fields` | Each named card field's value is exactly one of the values listed. A single value needs no list; a number is compared as its text. A field with no value matches nothing |
| `has` | The card holds a current deliverable of each kind listed |
| `lacks` | The card holds no current deliverable of any kind listed |

Every condition written must hold. A deliverable that was superseded, or whose file has been
deleted, does not count, as for `requires`. The rule may also name `track`, the next stage's track
a skipped card enters; see [Choosing the next stage's track](#choosing-the-next-stages-track).

When the board is about to run a card at the stage and the rule holds, nothing runs there for it:
no workspace, no capsule, no script. The card moves on to the next stage (on a branch stage, the rule's
`track`, else its `default_track`) through that stage's usual checks, and the tick prints:

```
bypassed   card 7  Build  skip_if: change is "proofs"; to Test
```

`nexus transit logs 7` shows the move with the rule:

```
card-advanced  Build → Test · skip_if change is "proofs"
```

When the next stage cannot take the card yet (its `requires` are missing, a slot is full, and so
on), the line ends `waits to enter Test` and a `waiting` line with the reason follows. The card
waits `complete` in Build, and the board moves it, onto the same track, as soon as the next stage can take it. The `quiet` line at the end of
`nexus transit run` counts the skips (`1 bypassed`).

### Choosing the next stage's track

When Build runs, its result can pick the next stage's track, for example a `to_chosen` exit reading
the report's `Track:` line. A skipped Build has no result, so the card enters the next stage's
`default_track`, unless the rule names another with `track`:

```yaml
stages:
  - name: Build
    executor: { type: roster, roster: { path: rosters/builder }, template: templates/build.md }
    advance_on: executor_success
    skip_if:
      fields: { kind: proof-gap }
      track: careful            # a skipped card enters Prove on its careful track
  - name: Prove
    mode: branch
    default_track: standard
    tracks:
      - { name: standard, executor: { … } }
      - { name: careful,  executor: { … } }
```

The rule text names the track, so the tick and log lines do too:

```
bypassed   card 7  Build  skip_if: kind is "proof-gap"; enters track "careful"; to Prove.careful
card-advanced  Build → Prove.careful · skip_if kind is "proof-gap"; enters track "careful"
```

| Rule | Track the skipped card enters |
|---|---|
| With `track` | The named track. The next stage must be a `branch` stage with a track by that name |
| Without `track` | The next stage's `default_track` |

`track` is used only when the card is skipped. A card whose Build runs is routed by Build's result
as usual, and Build's own `on_outcome` exits do not limit the rule's track. `track` alone is not a
rule: the rule still needs `fields`, `has` or `lacks`.

### What a skip waives

| What | For a card the rule holds for |
|---|---|
| The skipped stage's `requires` and `requires_fields` | Waived, both when the card moves in and when the board is about to run it |
| The skipped stage's `post_conditions` | Never checked: nothing runs |
| The [touch lock](#cards-that-skip-stages-of-the-lock) | Starts at the first stage of the lock the card does not skip |
| Every other check on the skipped stage, such as dependencies and slots | Applies |
| The next stage's `requires`, `requires_fields` and `post_conditions` | Apply |
| Moving the card back past the skipped stage | Runs no `reverse` there: the stage made nothing |
| `restart` or `mv` back to before the stage | The rule is checked again when the card arrives |

A skip is the board's own move and shows in the log as `card-advanced`.

### When the preset is refused

The preset is refused when it loads where `skip_if` cannot work:

| Where | Message |
|---|---|
| A field not in `card_fields` | `"x" is not a declared card field (card_fields: …)` |
| A field every card has, such as `title` | `"x" is a universal field every card has; skip_if names a card_fields entry` |
| A value that is not among a `select` field's options | `"x" is not an option of select field "f" (options: …)` |
| A blank value, or an empty list | `a skip_if field value must not be blank; field "x"`, or `a skip_if field takes a value or a non-empty list of values (strings or numbers); got a list` |
| A kind not in `deliverable_kinds` | `"k" is not a declared deliverable kind (deliverable_kinds: …)` |
| The same kind under `has` and `lacks` | `"k" is under both has and lacks, so the rule never holds` |
| No `fields`, `has` or `lacks` | `skip_if needs at least one condition (fields, has or lacks); an empty rule would skip every card` |
| A `track` that is not a non-blank string | `skip_if.track names a track of the next stage; got …` |
| A `track` when the next stage has no tracks | `skip_if.track "careful" names a track of the next stage, and the next stage "Test" has no tracks` |
| A `track` when the next stage is `fan_out` | `skip_if.track "careful" names one track to enter, and the next stage "Prove" is fan_out: a card there runs every track` |
| A `track` the next stage does not have | `skip_if.track "careful" is not a track of the next stage "Prove" (tracks: "standard", "rush")` |
| A stage where nothing runs | `skip_if is only for a stage that runs something; nothing runs at this stage, so there is nothing to skip` |
| A `manual` or `external_confirmation` stage | `skip_if moves the card on as a successful run would, so it is only for advance_on: executor_success; …` |
| The last stage | `skip_if is on the last stage, so a skipped card would have nowhere to go` |

`skip_if` is a stage key. On a track it is refused as an unknown key.

## Measuring a card's effect: `effect` and `measure_effect`

A card can state the effect it should have once it ships, such as "launches are faster", and the
board checks it after the merge. The preset lists the measures a card may use in `effect:`, and
marks the stage that runs them with `measure_effect: true`:

```yaml
effect:
  measures:
    launch-time: 'bash scripts/launch-time.sh "$effect_expected"'
    error-rate: 'bash scripts/error-rate.sh --below "$effect_expected"'
  timeout_secs: 120
  unblock:
    commands: ["nexus transit log add 'looked at the effect of card {{ '{{ card.number }}' }}' --card {{ '{{ card.number }}' }}"]
stages:
  # … the stages up to and including the merge …
  - name: Observe
    executor: { type: script, apply: "true", reverse: "true" }
    advance_on: executor_success
    measure_effect: true
  - { name: Done, executor: null }
```

| `effect` key | What it sets | Default |
|---|---|---|
| `measures` | Measure names, each mapped to a shell line run by `/bin/sh -c`. A name is lowercase letters, digits, `_` and `-`, starts with a letter, and is at most 64 characters. Required, at least one | — |
| `timeout_secs` | How long one measure may run before it counts as not measurable. A positive integer | `300` |
| `unblock` | `commands` listed first on the needs item of a missed or unmeasurable effect, as in [Unblock commands](#unblock-commands). `hide` may name only `resolve`, and needs a command beside it | none |

### The card's effect

With an `effect:` block, the preset's card fields gain three, after the ones `card_fields` declares:

| Field | Type | What it holds |
|---|---|---|
| `effect_claim` | `text` | What should change |
| `effect_expected` | `text` | The value or range expected |
| `effect_measure` | `select`, options the measure names in written order | Which measure checks it |

Set them like any other field: in a card file's `[fields]` (see
[Card files](card-files.md#stating-an-expected-effect)), with `nexus transit add --field` or with
`edit --field`. A measure name the preset does not list is refused there. A card that sets none of
the three has no effect, and nothing is measured for it.

### When the measure runs

After a run of the `measure_effect` stage succeeds on a card that states an effect, the board runs
the card's measure on the host, once, in the run's workspace (or the project folder when the stage
has no workspace). Its environment holds:

- every card field by name, so `$effect_claim`, `$effect_expected` and `$effect_measure`;
- `$card_id`, `$number`, `$title`, `$stage`, `$epic` and `$workspace`, plus `$track` on a branch
  track;
- the [script variables](#script-variables).

A run that fails, or whose `post_conditions` fail, measures nothing.

While the measure runs, the card still shows its run at the stage, and other cards go on as usual.
The card's result, its move and the effect record are written together once the measure ends, so
`timeout_secs` is also the longest that write can wait. A one-shot `nexus transit tick` waits for
the measure before it exits.

| The measure | Result |
|---|---|
| Exits 0 | **met** |
| Exits 1 | **missed** |
| Exits 2 or more, is killed by a signal, runs past `timeout_secs`, or does not start | **not measurable** |
| Never runs, because the card sets only some of the three fields or names a measure the preset no longer lists | **not measurable** |

The first non-blank line the measure prints on stdout is recorded as the measured value, cut to
500 characters.

The result never changes where the card goes: it advances, completes or waits exactly as the
stage's own result decides. A missed or unmeasurable effect is listed by `nexus transit needs` as
an [`effect` item](cli.md#what-needs-you), with the `effect.unblock` commands and then
`nexus transit resolve <n>`. Like any open needs-a-person item, it holds the card's next run until a
person resolves it.

### What the board records

| Where | What it shows |
|---|---|
| The tick | `measured   card 2  Observe  effect missed — measured 912 ms (expected below 900 ms, measure launch-time)` |
| `nexus transit logs <card>` and `log` | An `effect-met`, `effect-missed` or `effect-not-measurable` line that starts `Observe · launch-time · expected below 900 ms · measured 912 ms · exit 1`, followed by the reason for the last two, which are marked `(needs a person)` |
| `nexus transit history <card>` | `effect met`, `effect missed` or `effect not measurable` after the move: `card 2 advanced Observe→Done, effect missed` |
| `nexus transit deliverables <card>` | An `effect` deliverable from the measuring stage. `--show effect` prints its record |
| The stage's report | `extra.effect`, the same values as the record |

The record is a short Markdown file:

```console
$ nexus transit deliverables 2 --show effect
# Effect of card 2: Faster launch

- Claim: launch is faster
- Expected: below 900 ms
- Measure: launch-time
- Command: bash scripts/launch-time.sh "$effect_expected"
- Measured: 912 ms
- Result: missed
- Exit: 1
- Stage: Observe, visit 1, fence 1
- Measured at: 2026-12-05 22:08:54 UTC
```

A not measurable record adds a `Why:` line, such as `exit 2: no timeline found` or
`timed out after 120s`.

### Refusals

The preset is refused when it loads where the effect cannot work:

| Where | Message |
|---|---|
| `measures` missing or empty | `effect needs measures: a non-empty mapping of measure name to shell line; got …` |
| A bad measure name | `a measure name is lowercase letters, digits, _ and -, starting with a letter, at most 64 characters; got "…"` |
| A blank measure | `measure "x" needs a shell line (a non-blank string), run by /bin/sh -c; got …` |
| `card_fields` declares an `effect_*` field | `"effect_claim" is the effect's own field; drop it from card_fields` |
| `deliverable_kinds` declares `effect` | `"effect" is the kind of the effect record nexus writes; drop it from deliverable_kinds` |
| No stage sets `measure_effect` | `no stage has measure_effect: true, so no card's effect is ever measured` |
| A second stage sets it | `measure_effect is already set on stage "Observe"; a card's effect is measured at one stage only` |
| `measure_effect` with no `effect:` block | `measure_effect runs a card's measure from the preset's effect: block, and this preset has none` |
| On a stage where nothing runs | `measure_effect measures a card's effect after a successful run of this stage, and nothing runs in this stage` |
| On a `fan_out` stage | `measure_effect is not for a fan_out stage: its tracks' results are joined, and no one run's success measures the card's effect` |
| `effect.unblock.hide` names anything but `resolve` | `the needs item of an effect offers only resolve among the built-in suggestions, so hide may name only resolve; got "…"` |

Without an `effect:` block, `effect_claim`, `effect_expected` and `effect_measure` are ordinary
names a preset may declare in `card_fields`.

## Waiting for dependencies

A card's `depends_on` cards gate where it can go. Each stage picks one of two tests:

| `deps_must_reach_terminal` | Moving the card into the stage | Running it there |
|---|---|---|
| `false` (default) | Refused until each dependency has moved past this stage, for `mv` too | Waits until each dependency has moved past this stage |
| `true` | Dependencies are not checked: `mv`, a run's exit and a card waiting to enter all move it in | Waits, idle, until each dependency has reached a terminal stage or is archived |

A terminal stage is one where neither it nor any later stage runs anything, such as `Done`.

Setting it on a stage lets a card that was split into child cards wait for them in place. Here Plan
sends the parent straight on to Observe, where it sits until every child is done:

```yaml
stages:
  - name: Plan
    executor: { type: roster, roster: { path: rosters/plan }, template: templates/brief.md }
    advance_on: executor_success
  - name: Observe
    executor: { type: roster, roster: { path: rosters/observe }, template: templates/brief.md }
    advance_on: executor_success
    deps_must_reach_terminal: true
  - name: Done
    executor: null
```

While it waits, `nexus transit status` lists the card under `waiting on dependencies`, naming each
dependency still open and its stage:

```text
waiting on dependencies
#1 "Split the importer" (Observe): dependencies: 2 of 3 dependencies have not reached a terminal stage (deps_must_reach_terminal); held by #3 "Parse headers" (Build), #4 "Stream rows" (Plan); released when each reaches a terminal stage or is archived
```

The first `tick`, `run` or `daemon` pass after the last dependency finishes starts the card's run.
`nexus transit show` and `why` print the same wait.

A card waiting in a stage never takes up the `stage_slots` or `epic_slots` room its own
dependencies need, so with `epic_slots: 1` a dependency can still enter the stage its dependent is
waiting in.

[`parent_reset`](#resetting-a-card-when-its-dependency-moves-back-parent_reset) sets what happens
when a dependency moves back after the card has run.

## Resetting a card when its dependency moves back: `parent_reset`

```yaml
parent_reset:
  max_resets: 3
```

| Key | Sets |
|---|---|
| `max_resets` | How many times one card may be sent back before it stalls, counted over the card's whole life. A positive integer; default `3` |

`parent_reset: {}` turns it on with the default. A reset also counts towards the
[`max_visits`](#capping-a-judges-loop) of the stage the card goes back to.

Without `parent_reset`, a dependency moving back changes nothing for the cards that depend on it.

With it, the board records before each run which move of each dependency the run relies on. The
work of a stage, and of every stage after it, is stale once a dependency moves back out of what
that stage waited for:

| The stage | Its work is stale once a dependency |
|---|---|
| Sets `deps_must_reach_terminal` | Leaves its terminal stage |
| Any other | Is no longer past this stage |

A dependency that moved back and forward again counts too, even when no daemon was running. No
result of a run is applied, and no card is moved on by the board, while its work is stale.

The next pass sends the card back to the earliest stale stage, where it waits until each dependency
passes again. The deliverables produced from that stage on are superseded, and the card's runs are
stopped. The cards that depend on this one are judged the same way in the same pass. What becomes
of the card depends on where it was:

| The card | What happens |
|---|---|
| Is running, idle, waiting or complete in a stage | It goes back, and runs again once each dependency passes |
| Is `stalled`, `parked` or `blocked` | It goes back and keeps that status |
| Has had `max_resets` resets already | It goes back and stalls, with a reason that names the limit. A `parked` card stays parked |
| Has reached a terminal stage, or finished the last one | It is not moved. It needs a person, and is raised once |

Each of the card's `git-clone` workspaces is rebased onto `start_point` before its first run after
the reset, as [`rebase_on_start`](#starting-each-run-on-the-current-start-point-rebase_on_start)
does, whether or not the stage sets that key. A card has more than one when a stage or track sets a
`workspace_provider` with a `base` of its own. A run without a workspace leaves this to the next run
that has one. When the rebase conflicts:

| The stage | What happens |
|---|---|
| Runs a script, or sets `rebase_on_start` | The card stalls with the workspace as it was, and the reason names the commit and the files. Rebase it by hand and run `nexus transit retry <card>` |
| Runs a model, without `rebase_on_start` | The run starts on the workspace as it was, with a note to merge `start_point` and resolve the named files |

Before the shipping stage, a `git-clone` card on a board with [`merge_dependencies`](#building-on-an-unmerged-dependency-merge_dependencies) merges instead, as that section describes.

A reset runs no `reverse` script, and takes back nothing already merged or published. A run is
stopped by the pass that sees the move, so a script that merges can still do so before that pass.

The tick line, and the lines in `nexus transit logs <card>`:

```text
parent-reset card 2  Ship  card 1 moved back after card 2 built on it, so its work from "Plan" on is stale; it goes back to "Plan"
parent-pinned  Build · visit 2 · 1 parent · at 0123456789ab
card-parent-reset  Ship → Plan · card 1 moved back · reset 1 of 3 · superseded 2 deliverables  by dmn_…
card-parent-reset  finished in Done, not moved · card 1 moved back  by dmn_…
```

`parent-pinned` comes before each run of a card with dependencies. It ends with the last commit each
dependency pushed, on a board that [pushes](#keeping-each-cards-work-on-origin).

## Building on an unmerged dependency: `merge_dependencies`

A card that depends on another can start on the other's code before it merges:

```yaml
touch_lock:
  from: Build
  pass_dependencies: true    # optional: share paths with a direct dependency
stages:
  - name: Build
    merge_dependencies: true
    # ...
  - name: Review
    # ...
  - name: Merge
    deps_must_reach_terminal: true
    # ...
  - name: Done
    executor: null
```

Before each run of such a stage, for each card in `depends_on`:

1. The commit that card last pushed is merged into this card's clone, unless `start_point` already
   holds its changes or that card is archived.
2. `start_point` is merged in. A card that has taken a dependency's commits is brought up to date by
   merging from then on, also where [`rebase_on_start`](#starting-each-run-on-the-current-start-point-rebase_on_start)
   or a reset would rebase it.

Under [`parent_reset`](#resetting-a-card-when-its-dependency-moves-back-parent_reset), the first run
after a reset does the same, so the card picks up the dependency's fix. A dependency's commits are
taken one level deep: its branch already holds what it built on.

The run's `{{ '{{workspace}}' }}` text names each commit the card builds on, with
`git diff <commit>...HEAD`. That diff also shows what was merged from `start_point` since.

### When a merge conflicts

What merges cleanly is merged first. For what is left:

| The stage | What happens |
|---|---|
| Runs a model | The run starts with one merge in progress in the workspace. A note names the commit and the files, and asks the agent to edit them, `git add` them and run `git commit --no-edit` |
| Runs a script | The card stalls and the conflicting merge is not started; what merged cleanly before it stays. The reason names the commit and the files. Merge it by hand and run `nexus transit retry <card>` |

nexus starts the merge because a capsule may not be able to run `git merge`. The run's success counts
only when the merge is committed; otherwise the run has failed. When more than one commit conflicts,
the stage runs once for each.

`git diff origin/<trunk>...HEAD` never shows what other cards landed. Once a dependency's commits are
on the branch, that diff includes them until the dependency lands.

nexus does not check the committed files for conflict markers that were left in. A merge that would
overwrite uncommitted changes stalls the card and leaves them as they are.

### When the card may ship

The shipping stage is the first stage with `deps_must_reach_terminal: true`, or a `merge_queue` with
[`stack_dependencies`](#stacking), after a merging stage.
Put every stage that lands code at or after it: earlier stages are not checked.

While the card's branch holds a dependency's commit that `start_point` does not have:

- the card cannot move past the shipping stage or to a finished stage, by `mv` either;
- a run of the shipping stage or a later one stalls the card for a person.

A commit stops counting when `start_point` holds its changes (a merge or a squash merge), or when the
card's branch no longer holds it. So a dependency always merges first, and the code of one that was
archived, removed from `depends_on` or rewritten does not ship with this card. To go on without that
code, take its commits off the branch and run `nexus transit retry <card>`.

After a squash merge, a later change to the same lines on `start_point` hides that the commit landed,
and the card stalls although its dependency merged. Clear it the same way: take the dependency's
commits off the branch, keeping the card's own, and retry.

### Log lines

The lines in `nexus transit logs <card>`:

```text
dependency-merged  Build · card 1 · at 0123456789ab  by dmn_…
dependency-conflict  Build · start point · at 0123456789ab · in src/lib.rs  by dmn_…
dependency-released  landed · commit 0123456789ab  by dmn_…
dependency-rebuild  Merge → Build · without 0123456789ab · rebuild 1 of 3  by dmn_…
dependency-rebuilt  Build · was 0123456789ab · now ba9876543210  by dmn_…
```

`dependency-released` ends in `landed` when `start_point` has the commit's changes, or `gone` when the
card's branch no longer holds them.

### When the preset is refused

- No later stage sets `deps_must_reach_terminal` or is a `merge_queue` with
  [`stack_dependencies`](#stacking), or a merging stage comes after the shipping stage.
- The merging stages do not share one `git-clone` with `push: stage`, without `fetch: every_run`.
- The shipping stage runs nothing, or it or a later stage uses another `git-clone`.
- The shipping stage has `skip_if`, unless it is a `merge_queue` with
  [`stack_dependencies`](#stacking).
- A merging stage is `fan_out` or runs nothing.
- `on_dropped_dependency: rebuild` is set and no stage sets `merge_dependencies`.

### When a dependency's commits can no longer land: `on_dropped_dependency`

```yaml
on_dropped_dependency: rebuild   # default: stall
```

With `stall`, such a card waits for a person at the shipping stage. With `rebuild`, it is started over
with no person. A commit the card holds, and `start_point` does not have, is dropped when:

- its card was removed from `depends_on` or deleted;
- the branch that card last pushed no longer has it, as after it was sent back far enough to start
  again from `start_point`;
- [`touch_lock.stack`](#stacking) added that card to `depends_on`, and it was archived.

The pass that sees this:

1. sends the card back to the first merging stage (a card in an earlier stage stays there), stops its
   runs and supersedes what it produced from there on;
2. before the next run, resets the card's branch and clone to `start_point`. Commits and uncommitted
   changes are discarded, untracked files stay, and the old tip is kept in the clone as
   `refs/remotes/nexus-transit/discarded/<commit>`, named in the `dependency-rebuilt` event;
3. builds again, merging what each dependency has pushed now.

A card is rebuilt at most `parent_reset.max_resets` times (3 without `parent_reset`), then stalls.
Stalled, parked and blocked cards are left as they are until retried.

Any other dependency that is archived and still in `depends_on` is cancelled, not dropped: the card is not
rebuilt, and stalls at the shipping stage.

The check follows git history. Code copied out of a commit by hand, or squashed into the card's own
commits, is not seen.

## Holding back cards that change the same files

Two cards that change the same file on separate branches conflict when the second one merges. A
card can declare the paths it expects to change, and `touch_lock` makes a card with an overlapping
declaration wait until the first card is out of the way:

```yaml
touch_lock:
  from: Build     # the first stage where a declaration holds a lock
  until: Done     # optional: the lock ends when the card reaches this stage
stages:
  - name: Plan
    # ...
  - name: Build
    # ...
  - name: Review
    executor: null
    advance_on: manual
  - name: Done
    executor: null
```

| Key | Value |
|---|---|
| `from` | Required. The first stage of the lock |
| `until` | Optional. A later stage: the lock covers every stage from `from` up to, not including, this one. Absent: the lock runs to the last stage |
| `pass_dependencies` | Optional. `true`: a card is not held back by the paths of a card it names in `depends_on`. Every other holder still holds it back, and it holds its own paths against other cards. Default `false` |
| `stack` | Optional. `true`: a card that starts while an overlapping card is in the merge queue at `until` builds on it and queues behind it. Default `false` |

With `stack`, `until` names a `merge_queue` stage with [`stack_dependencies`](#stacking). A card that
starts a run in the lock, at or before the last `merge_dependencies` stage, gets a dependency on each
overlapping card that is idle in that queue (a `touch-stacked` event), except one
[held because the target fails its own check](#merge-queue-trunk). From then on it is an ordinary
dependency: the card merges that card's pushed branch, queues behind it, and follows it when it is
sent back. Under `on_dropped_dependency: rebuild`, a card stacked on a card that is then archived
unfinished is built again without that card's commits.

Set a card's paths with [`nexus transit touches`](cli.md#declaring-the-files-a-card-changes), or
let a run declare them with [`touches_from`](#declaring-paths-from-a-run). A path names a file or a
directory from the repository root, and a directory covers everything beneath it: `src` overlaps
`src/cli.rs`, and `src/cli.rs` overlaps `src/cli.rs`. Paths are compared case-sensitively. Globs
are refused.

### Who waits for whom

A card holds the lock while it declares paths, is not archived, and sits in a stage from `from` up
to `until`, or, for a card that [skips](#skipping-a-stage-skip_if) the first stages of the lock,
from the first stage it does not skip (see [Cards that skip stages of the
lock](#cards-that-skip-stages-of-the-lock)). With `until`, that includes a stage where nothing runs, such as a manual `Review` where
a finished branch waits to merge. Without `until`, a card stops holding the lock once it reaches a
stage where neither it nor any later stage runs anything, or finishes the last stage.

A card with a declaration may not enter a stage of the lock, or start a run in one, while a card
holding the lock in that stage or a later one declares an overlapping path. Instead it waits:

- the next `tick`, `run` or `daemon` pass prints a `waiting` line naming rule `touch-lock`;
- `nexus transit mv` refuses the move with the same wait;
- `nexus transit status` lists the card under `waiting on locks`, and `show` and `why` print the
  same wait.

```text
waiting on locks
#2 "two" (Plan, to enter Build): touch-lock: the card's paths overlap 1 card holding the touch lock (Build to Done): "src/a.rs"; held by #1 "one" (Review); released when each reaches Done or a terminal stage, is archived, or moves back before Build
```

Cards whose paths do not overlap run side by side, and a card with no declaration never waits on
the lock and never holds it. A card is never held back by:

| Card | Why it does not count |
|---|---|
| A card behind it, in an earlier stage of the lock | The card further along goes first |
| An idle card queued behind it in the same stage, which has not started | The card that has [waited longest for the lock](#which-waiting-card-gets-a-freed-lock) starts first, then the one ahead in the stage |
| A card that depends on it, directly or through other cards | A dependent must not hold the paths its own dependency needs, so the lock cannot deadlock with `depends_on` |

### Which waiting card gets a freed lock

When several cards wait for the same paths, one pass lets one of them in and the others keep waiting.
The card that has waited longest for the lock goes first, whatever its position or the line of cards
behind it. A card whose run ends in the pass that frees the lock queues behind the
cards already waiting. The others say whom they wait for:

```text
touch-lock: the card's paths overlap 1 card that has waited longer for the touch lock (Build to Done): "src/a.rs"; held by #2 "two" (Plan); released when each has had the lock, or stops waiting for it
```

| Case | What happens |
|---|---|
| When a wait starts | When the lock is first the reason a card cannot go on. The card's log has a `card-waiting` or a `touch-waiting` entry from that moment, so the wait survives a restart of the driver |
| When a wait ends | When the card moves or starts a run, or a person moves, retries, reruns, parks or archives it |
| The card that waited longest cannot go yet, because another card holds one of its other paths, or a dependency, a slot or something [that needs you](cli.md#what-needs-you) holds it | It keeps its place in the line, and the next card that can go does |
| The card that waited longest is idle and its capsule is [not ready](cli.md#nexus-transit-doctor) on this host | Newer idle cards in its stage whose paths overlap wait too, until the capsule is ready or the card moves |
| One card depends on the other, directly or through other cards | Neither waits for the other's turn |
| `nexus transit mv` | Ignores the line. A card that holds the lock still refuses the move |

### Which waiting card goes first (`queue_order`)

`queue_order`, at the top level of the preset, orders the cards that finished their stage and wait to
enter the next one. Among cards that wait for the same touch lock, the [longest
wait](#which-waiting-card-gets-a-freed-lock) goes before it:

```yaml
queue_order: longest_chain
```

| Value | Goes first |
|---|---|
| `furthest` (default) | The card furthest along, then by position and number |
| `longest_chain` | The card furthest along, then the one with the longest line of unfinished cards depending on it, then by position and number |

The line is counted by its length: a card with three cards in a row behind it goes before a card with
five cards that each depend on it directly.

Idle cards waiting to start a run in the stage they are in do not follow `longest_chain`: they start
by longest wait for the touch lock, then position, then number.

### Cards that skip stages of the lock

A card skips a stage when the stage's [`skip_if`](#skipping-a-stage-skip_if) holds for the card's
fields and deliverables as they are now. The lock starts at the first stage of the lock the card
does not skip:

| The card skips | It |
|---|---|
| No stage of the lock | Waits and holds from `from`, as above |
| The first stage or stages | Enters the skipped stages without waiting, waits to enter the first stage it does not skip, and holds the lock from there |
| Every stage of the lock | Never holds the lock and never waits on it |

A skipped stage after that first one does not release the lock. A stage where nothing runs cannot
carry `skip_if`, so it is never skipped: a card that skips `Build` before a manual `Review` takes the
lock at `Review`.

### When the lock is released

| The holding card | Releases the lock |
|---|---|
| Reaches `until`, or a stage after it | yes |
| Without `until`: reaches a stage where neither it nor any later stage runs anything, or finishes the last stage | yes |
| Is archived | yes |
| Is moved back to a stage before `from` | yes |
| Is moved back to a stage it skips, before the first stage of the lock it does not skip | yes, until a pass moves it on into the first stage it does not skip, usually the next one |
| Stalls, or is parked waiting for a person | no: the waiting card names it, and it is in `nexus transit needs` |

The first pass after the release lets the next waiting card in.

To let a card through by hand, clear or narrow the holder's or the waiting card's declaration with
`nexus transit touches`. A declaration set while a card is already inside the lock takes effect at
that card's next move or run: a card already inside is never moved out, so two overlapping cards
can sit inside together, and `touches` prints a note naming the others. From then on, the one behind
waits before moving into the other's stage or a later one.

The lock is checked when a driver decides a move. Two drivers on different hosts deciding
overlapping cards at the same moment can both let theirs in.

### Declaring paths from a run

A stage's `touches_from` names a deliverable kind the stage produces. After a successful run, the
last file of that kind the run attached becomes the card's declaration, replacing the old one, and
the card's next move is decided with it. The file lists one path per line; blank lines and lines
starting with `#` are skipped:

```text
# files this card will change
src/parser.rs
src/lexer/
```

```yaml
deliverable_kinds:
  - name: touch-list
stages:
  - name: Plan
    executor: { type: roster, roster: { path: rosters/plan }, template: templates/plan.md }
    advance_on: executor_success
    produces: [touch-list]
    touches_from: touch-list
```

| The run | What happens |
|---|---|
| Succeeds and attaches a valid list | The list becomes the card's declaration |
| Succeeds and attaches no file of the kind | The declaration is unchanged, and the pass prints a `warning` |
| Attaches a file that is missing, outside the card's workspace, or not a valid list | The run fails, with a summary starting `touches_from:` that names the file, the line and what is wrong |
| Does not succeed | The file is not read |

`touches_from` is a stage key, not a track key. It must name a kind listed in `deliverable_kinds`
and in the stage's `produces`, on a stage that runs something.

## Giving a finished card's workspace back

Each `tick`, `run` or `daemon` pass removes the workspace of every card sitting in a stage that sets
`release_workspace` (at a script stage, only the workspaces it does not work in; see below). A `git-clone` workspace whose work would be lost is kept instead, and the card
needs a person. Pick the setting by whether the board pushes its work:

| Setting | Fits | A `git-clone` with commits nobody pushed |
|---|---|---|
| `release_workspace: true` | A board that pushes each card's branch, such as with [`push: stage`](#keeping-each-cards-work-on-origin) | Is removed when [`start_point` already holds the work](#work-already-merged-into-start_point); otherwise kept, and the card needs a person. A clone whose `push: stage` push is still failing is not removed until a push succeeds |
| `release_workspace: { keep_branch: source }` | A board that commits in the clone and never pushes | Is removed after its branch is fetched into the project's checkout as `transit/<card id>` (the provider's `branch_prefix` followed by the card id) |

A script stage that works in a workspace provider of its own can set `release_workspace` too, such
as an Observe stage with `workspace_provider: { type: tmpdir }` on a `git-clone` board:

| | At a stage with `executor: null` | At a script stage with a provider of its own |
|---|---|---|
| Removed | The card's workspace under every provider of the preset | The card's workspaces under every other provider; never the one the stage works in |
| When | Each pass, after promotion | Each pass, after promotion and before dispatch, so the card gives its clone back before it runs there |
| A card there, waiting or running | Holds no place in any provider's `budget` | Holds no place in the other providers' `budget` |
| A kept workspace | The card needs a person | The card needs a person, and does not run at the stage until `nexus transit resolve` |
| Required deliverables whose files went with the clone | Refused when the card enters the next stage that requires them | Count as held when the card is dispatched at the stage; still refused when it enters |

The preset is refused when the stage runs a capsule or a team, or when it works in every provider
the preset uses.

What keeps a `git-clone` workspace, and what goes with it:

| In the clone | At teardown |
|---|---|
| A changed tracked file | Keeps it |
| An untracked file `.gitignore` does not ignore | Keeps it, unless it matches [`ignore_untracked`](#untracked-files-that-never-keep-a-clone) |
| An ignored file, such as `target/` | Goes with the clone |
| A commit a remote-tracking ref (`refs/remotes/…`) or the clone's base holds | Goes with the clone |
| A commit `start_point` already holds, however it was merged | Goes with the clone |
| Any other commit, on a branch, tag, note or detached `HEAD`, and any stash | Keeps it |

### Work already merged into `start_point`

A card whose pull request was squash merged, rebase merged or merged with a merge commit has its
work on `start_point`, but its own commits are on no remote ref. Before keeping a clone for such
commits, the pass reads the tip of `start_point` and counts the card's branch as merged when merging
it into that tip would change nothing. It still counts after main has moved on, so the board needs
no step that marks the branch as pushed.

| `fetch` | Where `start_point`'s tip is read |
|---|---|
| `true` or `every_run` | Origin, with your own git, within 5 minutes |
| `false` (default) | The project's checkout, as it is now |

The `released` line names each merged branch and the commit of `start_point` it was found in:

```text
released   card 1  Done  workspace /work/clones/crd_… removed; transit/crd_… (2 commit(s)) already in main at 5b88dfd67619
```

`nexus transit logs <card>` shows `merged transit/crd_… (2) in 5b88dfd67619` on the
`workspace-released` line. A clone whose commits a remote-tracking ref or the base already reaches
is removed without reading `start_point`.

The clone is kept, and the card needs a person, when:

- the branch holds work `start_point` lacks;
- `start_point` later changed the same lines the card changed, so the merge conflicts;
- the clone is shallow (`depth`) and lacks the commit the branch and `start_point` share;
- git is older than 2.38;
- `start_point` cannot be read. The `kept` message then ends
  `; <start_point> could not be read from <origin or checkout> to look for a merge: <cause>: <what to do>; git said: <git's words>`,
  with the [cause](#when-origin-refuses-a-fetch) left out when git's words show none.

### Untracked files that never keep a clone

A build that leaves untracked files, such as coverage data, in the clone keeps it at teardown. List
them with `ignore_untracked`, as gitignore patterns matched from the clone's top folder:

```yaml
workspace_provider:
  type: git-clone
  config:
    ignore_untracked: ["*.profraw", "coverage/"]
```

Untracked files matching a pattern go with the clone, as ignored files do. A changed tracked file
still keeps the clone, whether it matches or not. The `released` line ends
`; <n> ignored untracked path(s) went with it`.

A preset is refused when `ignore_untracked` is not a list of strings, or lists an empty pattern, a
pattern starting with `!`, or one holding a line break.

### Parking a card gives its clone back

A parked card holds its `git-clone` workspace's place in the `budget` no longer. Each `tick`, `run`
or `daemon` pass, before it starts any card, moves the clone of every parked card into a store
beside the clones, `<base>/.nexus-transit/shelf.git`, and removes the clone. A card waiting on the
budget can start in the same pass.

```text
shelved    card 1  Build  workspace /work/clones/crd_… shelved in /work/clones/.nexus-transit/shelf.git (2 uncommitted path(s) kept)
```

| Card | Shelved |
|---|---|
| Parked with `nexus transit park <card>` or the board tool's `park` | Yes, at the next pass |
| Stalled, not parked | No: park it to free its place |
| Parked in a `release_workspace` stage | No: its clone is removed as any other card's there |

- **What is kept.** Every branch, tag and remote ref of the clone, where `HEAD` was, and every
  uncommitted change, staged or not, and untracked file. Ignored files and `ignore_untracked`
  matches are not kept.
- **Getting it back.** `nexus transit retry <card>` sets the card idle and leaves its work in the
  store. The next pass makes the clone again at the same path, as it was, and the card runs as
  `retry` runs it. `nexus transit logs <card>` shows `workspace-shelved`, then `workspace-unshelved`.
- **While it is shelved.** `nexus transit show <card>` prints
  `workspace <path> · shelved <time> in <store>`. Other commands:

    | Command | On a shelved workspace |
    |---|---|
    | `rerun`, `delete` | Makes the clone again, then resets or removes it as usual |
    | A backward `mv` | The same, unless a stage it reverses has a `reverse` script: then it refuses |
    | `archive` | Leaves the work in the store; it holds no `budget` place |
    | `shell`, `restart`, `retry --from-main`, `rerun --from-main` | Refuses |

    A refusal reads
    `card <n>'s workspace <path> is shelved while the card is parked; nexus transit retry <n> restores it when the card next runs`.
    `rerun <card>` also makes the clone again, after which the refused command works.
- **When it is not shelved.** A clone holding a stash or a merge in progress stays where it is, and
  the card needs a person: apply or drop the stash, or finish or abort the merge, then run
  `nexus transit resolve <card>`; the next pass shelves it.
- **`fetch: every_run`.** The clone is removed and nothing is kept, as its next run gets a new
  clone anyway.
- **`git-worktree` and `tmpdir`** workspaces stay where they are while the card is parked.

### Keeping the branch in the checkout: `keep_branch`

With `keep_branch: source`:

- The `released` line of `tick`, `run` and `daemon`, and `nexus transit show <card>`, name the
  branch, its commit and the checkout:

    ```text
    released   card 1  Done  workspace /work/clones/crd_… removed; work kept on refs/heads/transit/crd_… at 05bc284aaeb8 in /work/proj
    workspace released 2026-11-05 19:01 UTC · was /work/clones/crd_… · work kept on refs/heads/transit/crd_… at 05bc284aaeb8 in /work/proj
    ```

- Moving the card back to a stage that runs starts its new clone from that branch, so the earlier
  work is there. Finishing again moves the branch forward.
- After `nexus transit restart <card> <stage>`, the next clone starts from `start_point` again. The branch
  stays in the checkout.
- The clone is kept, and the card needs a person, when it has uncommitted changes, holds commits on
  a ref other than the card's branch (a tag, another branch, the stash), or git refuses the fetch.
  Git refuses when `transit/<card id>` is checked out in the project, or holds commits the card's
  branch lacks. `nexus transit show <card>` quotes git's words; fix the cause, then run
  `nexus transit resolve <card>`.
- A card already kept for unpushed commits is released at the next pass after you add the setting
  and run `nexus transit resolve <card>`.
- The preset is refused when no stage or track uses a `git-clone` workspace provider.

## Removing a stage's build output: `remove_build_output`

A capsule that compiles a Rust project can leave gigabytes of cargo output behind. With
`remove_build_output: true`, nexus removes it when the run ends, whatever the result, and the card
moves on once it is gone. Other cards do not wait for it.

A folder counts as a cargo target folder when it holds `CACHEDIR.TAG`, `.rustc_info.json` or
`.cargo-lock`.

| Where | Target folders there |
|---|---|
| The `/tmp` and home folder of each of the run's capsule sessions, which `mur` keeps with the session's records | Removed |
| The work folder, `/tmp` and home folder of each capsule those sessions delegated to | Removed |
| The card's workspace, when it is a `tmpdir` | Removed, unless the run lost its hold on the card, for example through `nexus transit stop` |
| The card's workspace, when it is a `git-clone` | Stay |
| The host's own `/tmp`, on a host where `mur` gives a session no `/tmp` of its own, such as macOS | Stay. Have the capsule build under `$TMPDIR`, which is the session's own folder there |
| The host's own `/tmp` and your home folder, which a capsule that runs unconfined uses | Stay. Have the capsule build in a `tmpdir` workspace |

The trace, the logs, every other file and the files a run attached stay, also when an attached file
is inside a target folder. What cannot be removed is a `warning` line and changes no result.

## Capping a judge's loop

A judge stage sends work back with an `on_outcome` exit. Two settings stop a card that keeps going
round:

| Setting | Written on | Counts | Stall reason starts |
|---|---|---|---|
| `max_rounds` | One exit: `rejected: { return_to: Build, max_rounds: 3 }` | The times this exit sent the card back since a person last moved it back | `max_rounds:` |
| `max_visits` | A stage: `max_visits: 6` | Every automatic entry into the stage, whichever judge sent the card there | `max_visits:` |

Use `max_rounds` to give each judge its own number of tries. Two judges that both send work back to
Build each get their own count:

```yaml
stages:
  - name: Build
    max_visits: 10            # a guard against a runaway loop
  - name: Review
    on_outcome:
      rejected: { return_to: Build, max_rounds: 3 }
  - name: Verify
    on_outcome:
      rejected: { return_to: Build, max_rounds: 2 }
```

The card stalls in Review on Review's fourth rejection, or in Verify on Verify's third, whichever
comes first. With only `max_visits: 6` on Build, all six visits go to whichever judge rejects first.

How `max_rounds` counts:

- Each time the exit sends the card back is one round. When the exit would send it back once more
  after `max_rounds` rounds, the card stays at the judge and needs a person. The card is checked
  against `max_rounds` before the target stage's `max_visits`.
- `nexus transit mv` or `restart` that puts the card on the exit's target stage or an earlier one
  starts the count again. A move to a later stage keeps it.
- `retry`, `rerun` and `resume` keep the count.
- On a branch stage, an exit a track writes for itself has its own count. A track that uses the
  stage's exit shares the stage's count.
- Moves a board recorded before it was opened by a nexus that knows `max_rounds` count as no round.

`nexus transit show <card>` prints the rounds of every capped exit on the board, right under the
`stage` line:

```text
rounds   Review rejected: 2 of 3 · Verify rejected: 0 of 2
```

A card that hit its cap is listed by `nexus transit status` with its reason:

```text
max_rounds: the rejected exit of "Review" has sent the card to "Build" 3 times on this trip; its max_rounds is 3. The run's result: …
```

In `nexus transit logs <card>` and `nexus transit log`, the stall is a `card-stalled` line that
names the cap, such as `rounds 3 of 3 for Review rejected, to Build`, and ends `(needs a person)`.

`max_rounds` takes a positive integer, or null for no cap. The preset does not load when
`max_rounds` is on a `stall: true` exit, on `success`, on a `to:` that sends the card forward, or on
a `to_chosen` exit, because none of those sends the card back to one known stage. With
`keep_track: true` beside it, the count is the target stage's, whatever track the card returns on.

## Unblock commands

`nexus transit needs`, `status` and the board tool's `needs` verb list each card that waits
on a person with the commands that move it on, and `show` and `resolve` name the same moves for a
[resolved card that stays stalled](cli.md#a-resolved-card-that-stays-stalled). A stage's `unblock`
puts the board's own commands at the top of those lists and removes built-in suggestions that are
unsafe on this board.
`confirm_check.on_failure` does the same for the one item a failing `confirm_check` raises, and
[`effect.unblock`](#measuring-a-cards-effect-effect-and-measure_effect) for the item a missed or
unmeasurable effect raises:

```yaml
stages:
  - name: Ship
    advance_on: external_confirmation
    confirmed_by: pr-merged
    unblock:                      # every item for a card waiting at Ship
      commands: ["bash .nexus/transit/scripts/board.sh replan {{ '{{ card.number }}' }}"]
      hide: [mv]
    confirm_check:
      command: "bash .nexus/transit/scripts/ship.sh check"
      on_failure:                 # only the item this check raised
        commands: ["bash .nexus/transit/scripts/ship.sh status {{ '{{ card.id }}' }}"]
        hide: [event]
  - name: Host
    executor: null
    advance_on: manual
    unblock:
      commands: ["nexus transit deliverables {{ '{{ card.number }}' }} --kind handover"]
```

| Key | What it sets |
|---|---|
| `commands` | Shell lines listed before the built-in ones, in the order written. Each is one line. `{{ '{{ card.number }}' }}` is replaced by the card's number and `{{ '{{ card.id }}' }}` by its `crd_` id; no other placeholder is allowed |
| `hide` | Built-in suggestions never offered at this stage, by name (table below) |

| Name in `hide` | The suggestion it removes |
|---|---|
| `event` | `nexus transit event <confirmed_by> --card <n>`, and the "record the event by hand" part of a failing check's reason. In a stage `unblock`, only on an `external_confirmation` stage |
| `mv` | Every forward `nexus transit mv <n> <stage>`, in the list and in the waiting line `status --json`, `why` and notify print |
| `retry` | `nexus transit retry <n>` on a stalled card |
| `park` | `nexus transit park <n>` on a stalled card |
| `resolve` | `nexus transit resolve <n>` |
| `restart` | Every `nexus transit restart <n> <stage>` on a stalled card, and the `not offered` line for a stage the stall's reason names ([Naming the stage to restart at](#naming-the-stage-to-restart-at)) |

With the preset above, a card whose merge check keeps failing is listed like this:

```console
$ nexus transit needs
needs you
card 4  Ship  confirm  since 2026-11-21 19:43 UTC  Add retries
    confirm_check for "pr-merged" has failed 3 times in a row on card 4 in Ship (last: exit 2: pull request conflicts with main); the card still waits, and the check runs every 5m. Fix the check, or run: bash .nexus/transit/scripts/ship.sh status crd_01a1…; or run: bash .nexus/transit/scripts/board.sh replan 4
    $ bash .nexus/transit/scripts/ship.sh status crd_01a1…
    $ bash .nexus/transit/scripts/board.sh replan 4
```

- **Order:** the item a failing check raised lists `on_failure`'s commands, then the stage's, and
  leaves out what either block hides. Every other item at the stage gets the stage's `unblock`
  alone. Then come the built-in suggestions that are not hidden. A line already listed is not
  listed again.
- **The check's reason:** after the third failure in a row, the reason the check writes, which an
  operator capsule is sent, ends with `Fix the check, or run: <command>` for each command, then
  `record the event by hand: …` unless `event` is hidden. The list rewrites that ending from the
  preset it reads, so a hidden command never shows up from an older reason.
- **Never empty:** a block that hides something needs commands. A stage `unblock` needs its own; an
  `on_failure` may rely on the stage's.
- **Typing still works:** hiding removes the suggestion only. `nexus transit event` and `mv` still
  run when a person types them.

A block that breaks a rule stops the preset from loading, and the message names the field, such as
`stage "Ship", confirm_check.on_failure.hide[0]: must be one of event, mv, retry, park, resolve,
restart; got "merge"`.

## Executors

| `type` | Keys |
|---|---|
| `roster` | `roster`: `{ path: <roster folder> }`, the folder holding `roster.yaml`, or that file (a [team](#a-team-stage)). `template`: the briefing template, required. `stage_intent`: text for `{{ '{{stage_intent}}' }}`. `timeout_secs`. The model, effort and thinking are set in `roster.yaml`; see [Choosing the model, effort and thinking for a stage or track](#choosing-the-model-for-a-stage-or-track) |
| `script` | `apply` and `reverse`: shell scripts run on the host in the card's workspace. `timeout_secs`. `purpose`: [what the script does](#what-a-script-is-for), in one line. `apply` exiting 0 is a success; exiting 99 sends the card back on a stage that [routes its refusal](#sending-a-card-back-from-a-script-stage); any other end stalls the card |
| `merge_queue` | `target`, `check`, `precheck`, `timeout_secs`: see [Landing through a merge queue](#merge-queue) |

A script, and a merge queue's `precheck` and `check`, run outside any capsule with your environment
and credentials, so a preset is trusted like any code in the repository. A merge queue's `check`
also runs the card's own code.

### What a script is for: `purpose` { #what-a-script-is-for }

```yaml
executor:
  type: script
  purpose: Publishes the approved synthesis as one Markdown file
  apply: bash scripts/publish.sh
  reverse: bash scripts/unpublish.sh
```

`purpose` is one line of text, at most 120 characters. A person who reads about the preset sees it
beside the script, in [`murmur-summary.json`](#murmur-summaryjson).

| Command | A script without a valid `purpose` |
|---|---|
| [`preset pack`](cli.md#packing-a-preset) | Refuses the package |
| [`preset verify`](cli.md#verifying-an-installed-preset) | Lists the script and exits 1. Refuses it in a `--package`, with exit 3 |
| `preset install`, `tick`, `run`, `daemon`, `prove` | Accept it. Only a `purpose` that is not text stops the preset from loading |

A preset that uses the key needs nexus 0.9.0 or later: an older nexus refuses it as an unknown key.
Set `requires: { nexus: ">=0.9.0" }` in [`package.yaml`](#the-versions-a-package-needs).

### Landing through a merge queue: `merge_queue` { #merge-queue }

A `merge_queue` stage lands each card's branch on a branch of origin. Cards are tested at once,
each on the target plus every card ahead of it, and land in queue order. nexus does this with plain
git against the workspace's origin.

```yaml
- name: Land
  executor:
    type: merge_queue
    target: main
    precheck: test -z "$(git status --porcelain)"
    check: make test
    timeout_secs: 1800
  concurrency: 4
  advance_on: executor_success
  on_outcome:
    rejected: { return_to: Build }
```

| Key | Value |
|---|---|
| `target` | The branch of origin that cards land on. Required |
| `check` | A shell command, run in a fresh checkout of the candidate. Exit 0 lets the card land. Required |
| `precheck` | A shell command, run first in the card's own workspace. Any other exit than 0 sends the card back |
| `timeout_secs` | How long `precheck` and `check` may take together; `300` when unset |
| `stack_dependencies` | `true`: a card may queue behind a card it depends on that is still queued. See [Queueing behind a dependency](#stacking). Default `false` |
| `purpose` | One line, at most 120 characters, that says what the queue does. Not required. `preset pack` lists it in the summary, and refuses one that is not a single line of text |

The stage's [`concurrency`](#stage-keys) is the queue's depth, the number of cards tested at once;
`2` when unset. The stage needs a `git-clone` [workspace](#workspace-providers) without
`fetch: every_run`, and takes none of `rebase_on_start`, `commit_deliverables`, `produces`,
`post_conditions`, `touches_from`, `release_workspace`, `remove_build_output`, `measure_effect` or
`require_report`, and no `to_chosen` exit. A track cannot be a merge queue. git 2.38 or later is required.
With git 2.41 or later a merge follows the `.gitattributes` of the commit it merges onto, such as
`merge=union`. A custom merge driver must be defined in your own or the system's git config.

**The candidate** is a `--no-ff` merge of the card's branch, as committed, onto the candidate of the
card ahead, or onto the target's tip for the first card. Its message is `Merge card #<number>:
<title>`. The checkout is a new one, without untracked or ignored files; `check` finds the card's
workspace in `$workspace`, and has the [script variables](#script-variables) and:

| Variable | Value |
|---|---|
| `TRANSIT_CANDIDATE` | The commit checked out, which is what lands |
| `TRANSIT_BASE_COMMIT` | What the card was merged onto |
| `TRANSIT_TARGET_COMMIT` | The target's tip when the candidate was built |

**Order.** Cards join by the time they entered the stage, then by number. A card with a dependency
joins only once that one has landed, unless the stage sets [`stack_dependencies`](#stacking).
Admission rules such as `touch_lock`, `requires` and
`deps_must_reach_terminal` apply as at any stage. Results are applied from the head of the queue
only: a card that has passed, or failed, waits until every card ahead has landed or left.

**Landing** pushes the tested commit to `target`, only if `target` is still the commit it was built
on. When someone else has moved `target`, the queue is built and tested again. A push that fails
for any other reason, such as a branch protection rule or an origin that cannot be reached, takes
`on_outcome.failed`, else stalls the card.

**Leaving the queue.** Every card behind one that leaves is tested again without it.

| What happens | The card |
|---|---|
| `precheck` exits non-zero, or `check` does and passes on the target alone | Takes `on_outcome.rejected`; its last output is a note for that stage. Stalls without that exit |
| `check` fails or times out, and also on the target alone | Stays in the queue, [held](#merge-queue-trunk) |
| Its branch does not merge into the target | The same. The target's tip is in its clone as `refs/remotes/nexus-transit/queue-target`, and the note says to merge it |
| It merges into the target but not with the cards ahead | Waits at the tail, is not tested, and no card passes it, until they have landed or left |
| It runs past `timeout_secs`, in `precheck`, or in a `check` that passes on the target alone | Takes `on_outcome.failed`, else stalls |
| Its branch holds nothing the target lacks, and the queue did not put it there | Takes `on_outcome.failed`, else stalls |
| A person moves, stops or parks it before its own push has started | Stays where the person put it |

Moving a card back later does not take its commit off the target.

#### When the target fails its own check { #merge-queue-trunk }

When a card's `check` fails, or its run times out after reaching `check`, nexus runs `check` once
more on the commit the card was merged onto, alone, to tell whose failure it is. That run has a
fresh checkout of the commit, the card's [script variables](#script-variables) and `$workspace`, and
`timeout_secs` of its own. `TRANSIT_CANDIDATE`, `TRANSIT_BASE_COMMIT` and `TRANSIT_TARGET_COMMIT`
all name that commit. `precheck` is not run.

| On that commit | What happens |
|---|---|
| `check` passes | The failure is the card's own, as in the table above |
| `check` fails or times out | The card is held |
| The run cannot be started, or a signal other than its time-out kills it | The failure counts as the card's; no result is kept. A run that cannot be started is a `warning` of the tick |

A held card keeps its place and its branch. It gets no transition, note or needs-a-person item, so
`max_rounds` does not count it. `status` and `why` say
`held: <target> at <commit> fails its own check, so the queue is held until <target> moves`.

- **One check per commit.** The result is kept on the board for that commit and that `check` and
  `timeout_secs`, also for the next driver. A commit the queue tested and landed counts as passed.
- **It goes on by itself.** While a card is held, a running driver asks origin every 15 seconds
  where the target is, and at once after it lands a card. When the target has moved, the held cards
  are tested again, in queue order. An origin that cannot be reached leaves the hold.
- **Keep a `daemon` running** to have held cards land with no further command. `run` ends once
  only held cards are left, and `tick` makes one pass; after the target moves, start either again.
- **A fix can land.** Every card that is not held is still tested. One that passes lands, which moves
  the target.
- **Asking again.** For a target that failed because of the machine, such as a full disk,
  `nexus transit retry <card>` or `rerun` tests the held card again, and the target's commit again
  if it fails.
- **Changing the queue.** A new `check` or `timeout_secs` ends the holds and drops the kept results.

Limits:

- A card that depends on a held card waits with it, because its branch holds that card's commits. If
  the dependent card is the fix, take the dependency away with
  `nexus transit dep rm <card> --on <held card>`, or fix the target directly.
  [`touch_lock.stack`](#stacking) adds no dependency on a card that is already held.
- "The same check" means the same command, not the same failing test. A card that breaks something
  else while the target fails is held too, and is sent back once the target passes.
- A held card is still in its stage, so it counts for `stage_slots` and a workspace budget.
- The first failure on an untested target commit takes up to `timeout_secs` longer, and a driver
  that is stopping waits for it.

`preset pack` lists each `merge_queue` stage in the summary's `merge_queues`, with its `target`, `precheck`,
`check`, `timeout_secs`, `stack_dependencies`, `purpose` and the stage's `concurrency` (`null` for one that is not
written), because those commands run on the host. `purpose` and `concurrency` are listed from nexus 0.17.0; an
archive packed by 0.14.0 to 0.16.0 has neither and still opens. A preset that uses the
stage needs nexus 0.13.0 or later: an older nexus refuses the executor type. A preset packed with a `merge_queue`
stage needs nexus 0.14.0 or later to pack and to open.

A card sent back with a conflict is not rebased by any stage's
[`rebase_on_start`](#starting-each-clone-from-origin) until it is in the queue again: the run it
returns to merges the target itself. On a stage with `merge_dependencies` that runs a model, nexus
merges `start_point` into the card's clone before the run, and a conflicting merge is left for the
run to finish. The conflict is there when `start_point` has what `target` has: set
[`fetch: true`](#starting-each-clone-from-origin) and make `start_point` name the `target` branch. To stop a card going round for ever, set `max_rounds` on the
`rejected` exit.

**A driver that stops** waits for the checks in flight and lands what passes. One that is killed
leaves the target as it was; the next driver ends the old checks, and the cards are tested again.
A card whose lease expired while no driver ran is stalled for a person. Run one driver for a queue.

`nexus transit status` lists each queue with every card's position and why it has not landed, and
`why <card>` says the same for one. `log` and `logs` show `merge-queue` events: `entered`, `tested`,
`waiting`, `landed`, `left`, `requeued`, `checking-trunk`, `trunk-checked` and `held`. Each check of a
card is a script run, so `logs --output` prints its output. The output of the target's check is in
the file the `checking-trunk` event names.

### Queueing behind a dependency: `stack_dependencies` { #stacking }

With `stack_dependencies: true`, a card enters the stage while a card it depends on is still in it,
and joins the queue behind that card. Both are checked at once, the dependent one on the other's
candidate, and it lands only after its dependency.

A preset that uses `stack_dependencies` or `touch_lock.stack` needs nexus 0.13.0 or later: an older
nexus refuses the key.

```yaml
parent_reset:
  max_resets: 5
touch_lock:                  # optional: also stack cards that declare the same files
  from: Build
  until: Land
  pass_dependencies: true
  stack: true
stages:
  - name: Build
    merge_dependencies: true
    # ...
  - name: Land
    executor:
      type: merge_queue
      target: main
      check: make test
      stack_dependencies: true
    concurrency: 4
    on_outcome:
      rejected: { return_to: Build, max_rounds: 4 }
    # ...
```

The preset needs a stage with
[`merge_dependencies: true`](#building-on-an-unmerged-dependency-merge_dependencies) before the
queue, [`parent_reset`](#resetting-a-card-when-its-dependency-moves-back-parent_reset), and no
`deps_must_reach_terminal` after that stage, the queue's included.

| What happens to the card ahead | The card that depends on it |
|---|---|
| It lands | Lands next, as the commit that was checked, if its own check passed |
| It is rejected or moved back | Leaves the queue. `parent_reset` sends it back to be brought up to date with the fix, and so on down the chain. That counts as one of its `max_resets`, not as a round of its own |
| It is stopped, parked or needs a person | Leaves the queue and waits at the stage. It holds no place and does not count as running |

Before you turn it on:

- Each card that leaves sends every card behind it through the check again, so a queue with many
  rejections runs more checks. `concurrency` is how many run at once: set it to what your CI takes.
- One rejected card uses a reset of every card stacked on it. Keep `max_resets` at or above the
  `max_rounds` of the queue's `rejected` exit, or a stacked card stalls while the card ahead of it
  still has rounds left.
- A card that has taken a dependency's commits, and that the queue's `skip_if` skips, cannot move
  past the queue while that dependency has not landed.
- A card is planned before the code it builds on exists. Tell the planning stage that this is
  expected, and tell the planning, building and reviewing stages that the card's own request decides
  the names of commands, their arguments and their output. Otherwise a plan makes up a substitute for
  what it does not find. For example, in each `stage_intent`:

```text
The card's request decides command names, arguments and output, exactly as written.
Code from the cards it depends on may not be there yet. That is expected.
Never plan or build a substitute because something is missing.
```

### A team stage { #a-team-stage }

Every model stage binds a roster folder. `roster: { path: <folder> }` runs the team that folder's
`roster.yaml` declares, with `mur run --roster`: in any workspace provider, with the card's
conversation, and with its verdict from the report of its lead, the member marked `entry: true`.

A single capsule is a team of one, a `roster.yaml` with one member:

```yaml
# rosters/agent/roster.yaml
roster_version: 1
members:
  - name: agent
    source: ../../capsules/agent      # the capsule's folder, relative to this one
    entry: true
```

An installed capsule is a member with `capsule:` and `version:` in place of `source:`. The forms
that named a capsule on the executor are refused, each with the roster to write instead:

| In `preset.yaml` | Refused with |
|---|---|
| `roster: { manifest: <murmur.yaml> }` | `roster: { manifest: … } is removed: every model stage binds a roster folder. Write a roster.yaml with one member, source: <that manifest's folder "<folder>", relative to the roster folder> and entry: true, and bind it by roster: { path: <roster folder> }` |
| `roster: { capsule: <name>, version: <version> }` | `roster: { capsule, version } is removed: every model stage binds a roster folder. Write a roster.yaml with one member that names capsule: <scope>/<name> and version: <exact version>, with entry: true, and bind it by roster: { path: <roster folder> }; a preset cannot use a published roster yet` |
| `executor.model`, `executor.effort` or `executor.thinking`, on any executor | `executor.<key> is removed: the capsule's manifest holds the default (inference.<key>), and a member overrides it in roster.yaml (members[].<key>)` |

A team of several members:

```yaml
# rosters/build/roster.yaml
roster_version: 1
members:
  - name: lead
    source: ../../capsules/build      # a folder holding murmur.yaml and murmur.lock
    entry: true
    model: opus
    effort: high
  - name: reviewer
    capsule: local/reviewer           # an installed capsule
    version: "0.2.0"
```

| Member key | What it sets |
|---|---|
| `name` | The member's name: a lowercase letter, then up to 31 lowercase letters, digits and `-` |
| `source` | A folder holding `murmur.yaml` and `murmur.lock`, relative to the folder holding `roster.yaml`. Not with `capsule` |
| `capsule`, `version` | An installed capsule and its exact version. Not with `source` |
| `entry: true` | The lead, on exactly one member |
| `model`, `effort`, `thinking` | What the member runs with, each in place of its manifest's `inference:` value. A key the member leaves out keeps its manifest's value |
| `reads_lead` | Whether the member reads the lead's conversation |

| | A team stage |
|---|---|
| The lead | Works in the card's workspace (`--workdir`) under the card's conversation (`--context`). Without a workspace, it works in the roster's folder |
| The other members | Each works in its own folder under `~/.murmur/formations/` and starts fresh each run |
| `executor.model`, `effort`, `thinking` | Refused: set them on the member in `roster.yaml` |
| [`nexus transit retry`](cli.md) | Continues the lead's conversation when its manifest is `lifecycle.conversation: threaded` |
| `nexus transit resume` | Refused: `mur run --roster` takes no `--resume` |
| A [learned memory limit](cli.md#memory-limits-the-board-learns) | Applies to the lead's manifest, when every member is a `source:` member. Only a kill of the lead raises its limit: a peer killed at its own limit raises nothing. The run launches a copy of the roster under the system temp folder; nothing in the project is written. A roster with an installed member gets no raise |
| `nexus transit logs` | `formation-start` and `capsule-starting` show each member's model, effort and thinking, and where each came from: `roster`, `manifest`, or `model set by its capsule` |
| Login, preflight `credentials`, `commit_identity` warnings, provisioning | Read each `source:` member's `murmur.yaml` |
| Report kinds | Read from the lead's `murmur.yaml` when the lead is a `source:` member |
| The board's content hash | Covers `roster.yaml` and every file in each `source:` folder, less `.murmur/`, `workdir/` and `.git/` |
| The `mur` it runs | 0.18.0 or later: the start of `run`, `tick` and `daemon` refuses a `mur` whose `mur run --roster` takes no `--workdir` or `--context`. A package that binds a team states it in [`requires`](#the-versions-a-package-needs) |

A `roster.yaml` that nexus cannot read stops the preset from loading, with one problem that names
the file, the member and what is wrong, such as `rosters/build/roster.yaml: member lead: source
"../../capsules/build" holds no murmur.yaml`. A missing `murmur.lock` is left to `mur`, which
refuses the run.

### Choosing the model, effort and thinking for a stage or track { #choosing-the-model-for-a-stage-or-track }

A capsule's `murmur.yaml` holds its defaults under `inference:`. A roster member sets what that
member runs with at this stage, key by key, in place of them:

| Member key | Replaces | Value |
|---|---|---|
| `model` | `inference.model` | A model id |
| `effort` | `inference.effort` | One word the driver declares for the model, such as `low` or `high` |
| `thinking` | `inference.thinking` | `enabled` or `disabled` |

One capsule can then serve stages and tracks that need different models, or the same model at a
different effort: give each its own roster folder naming the same `source:`.

```yaml
# rosters/careful/roster.yaml
roster_version: 1
members:
  - name: agent
    source: ../../capsules/agent
    entry: true
    model: opus
    effort: high
    thinking: enabled
```

```yaml
stages:
  - name: Prove
    mode: branch
    default_track: standard
    advance_on: executor_success
    tracks:
      - name: standard
        executor: { type: roster, roster: { path: rosters/agent }, template: templates/brief.md }
      - name: careful
        executor: { type: roster, roster: { path: rosters/careful }, template: templates/brief.md }
```

`Prove.standard` runs the manifest's own settings and `Prove.careful` runs `opus` at `effort: high`
with thinking enabled. When a stage before Prove picks the track with
[`to_chosen`](#letting-a-run-choose-the-next-track), it picks the model along with it.

A key a member leaves out keeps the manifest's value. Which effort and thinking values a model takes
is up to its driver, and is checked when the run starts. `mur` refuses a value the driver does not
declare for the model before any request is sent, and the card stalls with `mur`'s line, for
example:

```text
the run did not start: error[E-RUN-070]: inference.effort is 'turbo', which driver murmur/driver-claude-code@0.15.0 does not take for model 'sonnet'; it takes: low, medium, high, xhigh, max
```

A model the driver does not serve fails that run. nexus writes neither the manifest nor the roster.

Each run records the model, effort and thinking of every member, and where each came from,
`roster` or `manifest`. A run records its lead's too:

| Field | Value |
|---|---|
| `model`, `effort`, `thinking` | The lead's value; null when neither the roster nor the manifest set it |
| `modelFrom`, `effortFrom`, `thinkingFrom` | `roster` or `manifest`, or `preset` on a run a nexus before 0.6.0 started; null when the value is |

`nexus transit show --json` reports the six fields on each run. `nexus transit logs` shows each
member's settings on the `capsule-starting` and `formation-start` lines, and `logs --json` prints
them in those events' `memberSettings`.

## Briefing placeholders

| Placeholder | Filled with |
|---|---|
| `{{ '{{card}}' }}` | The card's number, title and fields |
| `{{ '{{stage_intent}}' }}` | The stage's `stage_intent` |
| `{{ '{{notes}}' }}` | Notes a later stage sent back, then the card's log notes (see below) |
| `{{ '{{deliverables}}' }}` | The files earlier stages attached; `{{ '{{deliverables.<kind>}}' }}` for one kind |
| `{{ '{{workspace}}' }}` | The card's workspace |
| `{{ '{{commit_identity}}' }}` | How to commit on the card's branch: the author and the co-author line (see [`commit_identity`](#commit_identity)) |

`{{ '{{commit_identity}}' }}` renders one of these:

| Board | Text |
|---|---|
| `git-clone` workspace | ``Commits on this card's branch are made as `Ada Lovelace <ada@example.com>`. The clone's git config already names that author, so commit with a plain `git commit`, without `--author`, `-c user.name` or `-c user.email`.`` |
| Any other workspace | ``Commits on this card's branch are made as `Ada Lovelace <ada@example.com>`: commit with `git -c user.name='Ada Lovelace' -c user.email='ada@example.com' commit`, without `--author`.`` |
| With a co-author, either of the above, then | ``End every commit message with the line `Co-authored-by: Nexus by Murmur <…>` as its own last paragraph: pass it as the last `-m` (not `--trailer`, which fails in a capsule).`` |
| `commit_identity: false` | `This board sets no commit identity: commit as the workspace's git config says.` |

### How `{{ '{{notes}}' }}` renders

A card with no log notes gets `none`, or one line per note a later stage sent back to this stage:

```text
- from Review: tests are missing
```

A card with log notes gets the same text, a blank line, then a labelled block of its log notes:

```text
- from Review: tests are missing

Log notes on this card (nexus transit log add), newest last:
(3 older log notes left out; nexus transit log --card 7 lists every one)
- 2026-11-15 09:30:00 UTC, robin via nexus transit log add: Decision: keep the v1 schema
- 2026-11-15 10:00:05 UTC, capsule ops-1 session ses_abc via nexus transit log add: Asked the person;
  the answer is in the decision above
```

| Part | Rule |
|---|---|
| Source | Every note written with `nexus transit log add "<text>" --card <card>`, by a person or by a capsule through the board tool. Notes with no card, and other cards' notes, never appear |
| Stages | Log notes appear at every stage the card runs at, whatever stage it was at when the note was written |
| Order | Newest last, in the order the notes were written |
| Cap | The latest 20. When there are more, the line under the label says how many were left out (`1 older log note left out` for one) and names `nexus transit log --card <number>`, which lists them all |
| Each note | `- <YYYY-MM-DD HH:MM:SS> UTC, <actor>: <text>`. A note with no recorded actor reads `actor not recorded` |
| Line breaks | Each further line of a note's text is indented two spaces |

The briefing is composed when a run starts, so a note written while a run is in flight reaches the
card's next run (the next stage, a retry or a rerun), not the one already running. A placeholder
inside a note's text is kept as written.

## Preset packages

A preset package is a folder that [`nexus transit preset install`](cli.md#installing-a-preset)
puts into a project. It holds the preset file, everything the preset names (capsule manifests,
templates, scripts), and an optional `package.yaml` that declares the package's version,
parameters and credentials. A folder with no `package.yaml` installs as a package named after the
folder, with no version, no parameters and no credentials. What a project commits of an installed
package, and what stays on each machine, is in
[Set up Transit in a repository](../how-to/set-up-transit-in-a-repository.md#what-is-committed).

```yaml
format: 1
name: my-board
version: "1.0.0"
description: "What the board does"
parameters:
  - name: rustup_home
    type: path
    question: "Where is rustup's folder (RUSTUP_HOME)?"
    default: ~/.rustup
    default_from: env:RUSTUP_HOME
    exists: directory
    contains: [toolchains]
  - name: github_repo
    type: text
    pattern: '^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$'
    question: "Which GitHub repository does the board push to (owner/name)?"
    default_from: git:origin-github-repo
  - name: allow_merge
    type: boolean
    question: "May the board merge a pull request itself?"
    default: false
credentials:
  - name: github
    default: GITHUB_TOKEN
    description: "{{ 'a token with Contents and Pull requests read/write on {{ param.github_repo }}' }}"
after_install:
  - "{{ 'gh auth login   # for the gh calls on {{ param.github_repo }}' }}"
```

| Key | Rule |
|---|---|
| `format` | Required, `1` |
| `name` | Required: lowercase letters, digits and `-`. A library package's folder name must match it |
| `version` | Required: a quoted `MAJOR.MINOR.PATCH`, such as `"0.2.0"`. Installing a newer version keeps the values already given |
| `description` | Optional |
| `preset` | The preset file, relative to the folder. Default `preset.yaml`. Another name is placed under that name, and the drivers then need `--preset .nexus/transit/<file>` |
| `requires` | Optional: the lowest `mur` and nexus the package installs with; see [The versions a package needs](#the-versions-a-package-needs) |
| `parameters` | Optional list; each entry below. Names are unique |
| `credentials` | Optional list; each entry under [Credentials](#credentials). Names are unique |
| `after_install` | Optional list of lines printed under `left to do`, with placeholders filled in |
| `conditional_files` | Optional list of files and folders placed only under some parameter values; see [Files placed only for some values](#files-placed-only-for-some-values) |
| `script_capsules` | Optional list of capsule manifests the package's scripts run and no stage names; see [Capsules only a script runs](#capsules-only-a-script-runs) |

An unknown key, a key that belongs to another type, or any other mistake refuses the whole package,
naming the field and its line, and nothing is written.

### Parameters

| Key | Applies to | Rule |
|---|---|---|
| `name` | all | Required: starts with a lowercase letter, then lowercase letters, digits and `_` |
| `type` | all | Required (see the next table) |
| `question` | all | Required: what is asked at a terminal |
| `default` | all | `true`/`false` for a boolean, one of `options` for a select, a whole number, unquoted, inside `min`…`max` for an integer, a YAML list of text items without spaces or commas for a list (`[]` for none), text otherwise (quote a number). For a parameter with `auto`, the number `auto` gives where the host cannot be read |
| `default_from` | all | Tried before `default`: `env:<NAME>`, `git:origin-github-repo` (`owner/name` of a github.com `origin`), `git:origin-head-branch` (the branch `origin/HEAD` names) or `git:user-email` |
| `pattern` | text, list | A regular expression the whole value must match; in a list, each whole item |
| `options` | select | Required: the values allowed |
| `exists` | path | `directory` or `file`: the path must exist as one |
| `contains` | path with `exists: directory` | Names that must exist inside the directory |
| `create` | path | `true`: an absent directory is accepted and made at install when its nearest existing parent is a writable folder; otherwise it is refused with `cannot be made: <parent> is not a directory` or `is not writable`. Not with `exists: file` |
| `min` | integer | The smallest value allowed: a whole number, unquoted |
| `max` | integer | The largest value allowed: a whole number, unquoted, not below `min` |
| `system_packages` | list | The package manager the items are package names for: `apt`. Each item must be an apt package name (lower-case letters, digits, `+`, `-` and `.`, starting with a letter or digit, at least two characters), whatever gave the value. Not with `pattern` or `default_from`; `default` is required (`[]` for none). One parameter per system |
| `auto` | integer | `cpu` or `memory`: the parameter takes the value `auto`, worked out from the host, and `auto` is its value when nothing else gives one. See [Sizing a limit from the host](#sizing-a-limit-from-the-host-auto) |

| Type | Accepts | Written as |
|---|---|---|
| `text` | Any non-empty text | As given |
| `path` | `~`, `~/…` or an absolute path; a relative path is refused | The absolute path, `~` expanded. A [machine value](cli.md#values-that-belong-to-one-machine): left as its placeholder in the preset file, and the other files using it are [kept out of git](../how-to/set-up-transit-in-a-repository.md#what-is-committed) |
| `boolean` | `true` or `false`; at a terminal also `yes`, `no`, `y`, `n` | `true` or `false` |
| `select` | One of `options` | As given |
| `integer` | A whole number such as `600` or `-3`, inside `min`…`max`; not `+600`, `0600`, `6.5` or `6e2`. Also `auto`, for a parameter that declares `auto` | The number; a YAML value that is only its placeholder becomes a YAML integer |
| `list` | Items separated by spaces or commas, or nothing for an empty list. Of repeated items the first is kept | The items, in a YAML list written as `[ … ]` (see [Placeholders](#placeholders)); anywhere else, text with one space between the items |

[Where each value comes from](cli.md#where-each-value-comes-from) lists the order `--set`, the
recorded value, an answer, `default_from` and `default` are tried in.

A `system_packages` parameter names the system packages the project needs on the machine that
builds it, such as `libseccomp-dev`. An install refuses `-y`, `foo;rm`, `http://x` or
`libfoo=1.0` in it. Nexus installs none of these packages:
[`preset needs`](cli.md#what-a-preset-package-needs) reports them under `systemPackages`, for the
program that prepares the machine. A package that uses the key needs nexus 0.5.0 or later; an
older nexus refuses it as an unknown key, so give it `requires: { nexus: ">=0.5.0" }`.

### Sizing a limit from the host: `auto`

An integer parameter with `auto: cpu` or `auto: memory` sizes a capsule limit from the host it is
installed on. It takes the value `auto`, from `--set <name>=auto`, an answer or the record, and
`auto` is its value when none of those gives one. A whole number given instead is used as written, and
the board never changes it.

```yaml
parameters:
  - name: build_cpu_percent
    type: integer
    auto: cpu
    question: "CPU for the Build capsule (100 = one core)?"
    default: 400
    min: 50
    max: 6400
  - name: build_memory_bytes
    type: integer
    auto: memory
    question: "Memory limit of the Build capsule in bytes?"
    default: 2147483648
    min: 536870912
```

| `auto` | A YAML key whose whole value is the placeholder | Everywhere else the placeholder stands |
|---|---|---|
| `cpu` | Left out of the installed file, with its line: the manifest declares no `cgroup_cpu_percent`, and `mur` puts no CPU cap on the capsule | The host's CPU share: vCPUs × 100 ÷ `max_concurrent_capsules`, rounded down |
| `memory` | The host's memory share: (total memory − `capacity.memory_reserve`) ÷ `max_concurrent_capsules`, rounded down to 512 MiB | The same number |

- `max_concurrent_capsules` counts as 1 when the preset leaves it out or sets `auto`, and
  `capacity.memory_reserve` is 1 GiB when it is left out.
- A share is never below `min`. `max` bounds a number a person gives, not `auto`.
- Where the host gives no memory figure (no `/proc/meminfo`), `auto: memory` is the parameter's
  `default`.
- An `auto` value is a [machine value](cli.md#values-that-belong-to-one-machine): each machine works
  it out when it installs, and every file that uses the parameter is a machine file.
- The preset file may not use an `auto` parameter.
- When the kernel kills a capsule's command at an `auto: memory` limit, the board raises the limit
  and keeps the new one for that stage in
  [`learned-limits.json`](cli.md#memory-limits-the-board-learns). A number given with `--set` is
  never raised.

An `auto: cpu` placeholder that stands alone may stand only as the whole value of a key in a block
mapping, on that key's own line, which holds nothing else but a comment:

```yaml
capabilities:
  resources:
    cgroup_memory_bytes: "{{ '{{ param.build_memory_bytes }}' }}"   # installed as cgroup_memory_bytes: 45097156608
    cgroup_cpu_percent: "{{ '{{ param.build_cpu_percent }}' }}"     # on auto, this line is left out
```

The package is refused, naming the field and its line, for each of these:

| Mistake | Refusal |
|---|---|
| `auto` on another type | `parameters[<i>].auto: is only for an integer parameter, and this one is <type>` |
| A value other than `cpu` or `memory` | `parameters[<i>].auto: must be cpu or memory, got <value>` |
| No `default` | `parameters[<i>].auto: <name> takes auto, so it needs a default: the whole number auto gives where the host cannot be read` |
| `default_from` with `auto` | `parameters[<i>].default_from: cannot go with auto: when nothing gives <name> a value, it is auto` |
| `default: auto` | `parameters[<i>].default: must be a whole number (unquoted), got "auto"; to make auto the default, write auto: cpu or auto: memory` |
| The preset file uses the parameter | `<preset> line <n>: {{ '{{ param.<name> }}' }} takes auto, whose value belongs to one machine; the preset file may not use it` |
| An `auto: cpu` placeholder alone in a flow mapping, a list item, or on a line it shares with something else | `<file> line <n>: {{ '{{ param.<name> }}' }} is auto: cpu, which leaves its key out; it may stand only as the whole value of a key in a block mapping, on that key's own line` |

A package that uses `auto` needs nexus 0.5.0 or later: an older nexus refuses it as having an unknown
key.

### Credentials

A credential is a secret the board's capsules need, such as a GitHub token, declared by a name of
its own. The package's files write `{{ '{{ credential.<name> }}' }}` where the variable that holds it
belongs, and each board picks that variable at install with `--credential <name>=<VARIABLE>`, so two
boards on one machine can read two tokens. The install writes the variable's name, never its value.
[Which variable each credential is read from](cli.md#which-variable-each-credential-is-read-from)
gives the order.

| Key | Rule |
|---|---|
| `name` | Required: starts with a lowercase letter, then lowercase letters, digits and `_`. A credential may share a parameter's name |
| `default` | Required: the variable read when no install names another. Upper-case letters, digits and `_`, not starting with a digit, such as `GITHUB_TOKEN` |
| `description` | Optional: what the credential must be. It may hold `{{ '{{ param.<name> }}' }}`, and stands in the `mur config set` command the install prints when the variable is not set (`<value>` without it) |
| `when` | Optional: a mapping of parameter name to value, as a [`conditional_files`](#files-placed-only-for-some-values) `when` takes it. The credential is needed only when every parameter named has that value |

A credential with a `when` that does not hold is still written into every file that names it, but
`preset install` does not report it, check it or list it under `left to do`, and
[`preset needs`](cli.md#what-a-preset-package-needs) leaves it out. `preset-runtime-rust-sdlc` needs
its Anthropic key only for the HTTP set:

```yaml
credentials:
  - name: anthropic
    default: ANTHROPIC_API_KEY
    description: "an Anthropic API key, read by the set2-http capsules (murmur/driver-anthropic)"
    when: { transport: set2-http }
```

A package that uses `when` on a credential needs a nexus that reads it; an older nexus refuses the
package as having an unknown key.

A capsule manifest's gateway reads the credential through mur's own `${…}` reference:

```yaml
gateway:
  endpoint: https://api.github.com
  api_key: ${{ '{{{ credential.github }}}' }}   # installed as api_key: ${GITHUB_TOKEN}
```

### Placeholders

`{{ '{{ param.<name> }}' }}` in any file of the package is replaced by the parameter's value, and
`{{ '{{ credential.<name> }}' }}` by the name of the variable the board reads the credential from.
Every other double-brace placeholder, such as a briefing template's `{{ '{{card}}' }}`, is left
alone. A placeholder naming a parameter or credential the package does not declare refuses the
package, naming the file and line.

| Where the placeholder stands | What happens |
|---|---|
| A value in a `.yaml` or `.yml` file, plain or quoted | The value is rewritten as a correctly quoted YAML scalar, so any character is safe and the rest of the file is unchanged. A value that is exactly one boolean or integer placeholder becomes a YAML boolean or a plain YAML integer, so a manifest field that takes a number, such as `cgroup_cpu_percent`, gets one. Text around the placeholder, as in `"{{ '{{ param.cpu_percent }}' }}%"`, keeps the value a string |
| An item of a YAML list written as `[ … ]`, when the item is exactly one `list` placeholder | The parameter's items take its place. An item the list already holds is left out, and an empty parameter leaves nothing behind. One such placeholder is allowed in each list; a second one, or one in a list written with dashes, refuses the package, naming the file and the line |
| A YAML comment or block scalar, or any other text file (scripts, Markdown, `.conf`) | The value is inserted as text. A value holding a quote (`'` or `"`), a backslash, `$`, a backtick or a line break is refused there, naming the parameter, the file and the line. It is never escaped |
| A YAML mapping key, anchor or tag | Refuses the package |

A credential placeholder follows the same rules, but is always written as text, never as a YAML
boolean, and is never refused as text: a variable name holds none of those characters.

A YAML file must parse before its placeholders are filled. A value that is only a placeholder
starts with `{`, which YAML reads as a mapping, so quote it:

```yaml
dirs: ["{{ '{{ param.rustup_home }}' }}"]
allow_merge: "{{ '{{ param.allow_merge }}' }}"   # installed as allow_merge: false
cgroup_cpu_percent: "{{ '{{ param.cpu_percent }}' }}"   # installed as cgroup_cpu_percent: 600
allow: [bash, "{{ '{{ param.programs }}' }}"]   # installed as allow: [bash, python3, cmake]
```

### Files placed only for some values

`conditional_files` lists files and folders of the package that `preset install` places only when
some parameters have given values. A file no entry covers is always placed. `preset-runtime-rust-sdlc`
uses it to let a project leave out one of its two capsule manifest sets:

```yaml
conditional_files:
  - path: capsules/set1-process/
    when: { install_set1_process: true }
  - path: capsules/set2-http/
    when: { install_set2_http: true }
```

| Key | Rule |
|---|---|
| `path` | Required: a file or folder inside the package. A folder covers every file under it; a trailing `/` is optional |
| `when` | Required: a mapping of parameter name to value, at least one. The entry's files are placed only when every parameter named has exactly that value |

A `when` value must suit its parameter:

| Parameter type | Value |
|---|---|
| `boolean` | `true` or `false`, unquoted |
| `select` | One of its `options` |
| `integer` | A whole number, unquoted, inside its `min`…`max` |
| `text` | Non-empty text matching its `pattern`, when it has one |
| `path` | Refused: a path differs from machine to machine |
| `list` | Refused |

The package is refused, and nothing is written, when an entry names a parameter the package does
not declare, gives a value its type refuses, covers no file of the package, covers the preset file,
or covers a file another entry covers too.

An install is refused, and nothing is written, when the preset file, once its parameters are filled
in, names a roster folder, a `source:` member's `murmur.yaml` or a briefing template that an entry
leaves out under the values given. The line names the first such file, the entry's condition and the `--set` flags that
place it:

```
nexus transit preset install: the preset names capsules/set2-http/planner/murmur.yaml (stage "Plan", roster) and 4 more files under capsules/set2-http/, which package.yaml places only when install_set2_http is true; to place them give --set install_set2_http=true, or change the value that makes the preset name them
nothing was written
```

For `preset-runtime-rust-sdlc` this is a `transport` naming a set that `install_set1_process` or
`install_set2_http` leaves out. Fix it by placing the set, or by giving a `transport` that names an
installed set.

What uses the choice:

| Command | Files |
|---|---|
| `preset install` | Places only the chosen files and prints `not placed <path> (<n> files): placed only when <condition>` for each entry left out. A reinstall whose values leave out a file the last install placed deletes it when it is unchanged; see [Files you changed are kept](cli.md#files-you-changed-are-kept) |
| `preset verify --package` | Compares only the files placed under the board's values (with `--set` applied) |
| `nexus transit prove` on the package folder | Every file, whatever the values |

A package that uses `conditional_files` needs a nexus that reads it; an older nexus refuses the
package as having an unknown key.

A project that commits its board commits only the files placed: see
[What is committed](../how-to/set-up-transit-in-a-repository.md#what-is-committed).

### Capsules only a script runs

A script can run a capsule that no stage or track names. `script_capsules` lists the manifests of
such capsules, so that [`preset needs`](cli.md#what-a-preset-package-needs) counts them with the
preset's own:

```yaml
script_capsules: [capsules/github/murmur.yaml]
```

Each entry is the path of a manifest inside the package. The package is refused when an entry is
not a file of the package, or when a path is listed twice. `preset install` and `preset verify` do
nothing else with the list: such a capsule's artifacts are not installed, and `doctor` does not
check it. A package that uses `script_capsules` needs a nexus that reads it; an older nexus refuses
the package as having an unknown key.

### The versions a package needs

`requires` names the lowest `mur` and the lowest nexus the package installs with:

```yaml
requires:
  mur: ">=0.16.0"
  nexus: ">=0.3.0"
```

| Key | Compared with |
|---|---|
| `mur` | What `mur --version` prints, for the `mur` first on `$PATH` |
| `nexus` | The nexus that runs the command, as `nexus --version` prints it |

Both keys are optional. The only form is `>=` followed by `MAJOR.MINOR.PATCH`. Quote the value,
because YAML does not accept an unquoted `>=0.16.0`. Any other value refuses the package and names
the field and its line.

A suffix such as `-dev` is ignored, so `0.16.0-dev` meets `">=0.16.0"`. A `mur` that is not on
`$PATH`, and a version that cannot be read, refuse the install too. Without `mur` under `requires`,
no version of `mur` is read.

| Command | With a lower version |
|---|---|
| [`preset install`](cli.md#installing-a-preset) | Writes nothing and exits 1, with one sentence for each version that is too low |
| [`target provision`](cli.md#what-provision-does) | Makes no board folder, clones nothing, starts no daemon and exits 1 with the error code `preset`. A repeat provision of a board checks too, when the target's library or [mur store](cli.md#where-a-target-finds-a-preset) still holds the package at the board's version |
| [`preset needs`](cli.md#what-a-preset-package-needs) | Compares no version. It prints the declared ones under `requires`, and refuses a `requires` in the wrong form |
| `preset verify` | Compares no version. It only refuses a `requires` in the wrong form |
| `tick`, `run`, `daemon`, `prove`, `doctor` | Compare no version in `requires` |

```
nexus transit preset install: my-board 1.0.0 needs mur 0.16.0 or later and this one is 0.15.0.
nothing was written
```

Every model stage binds a [team](#a-team-stage), so a package with one must set `mur: ">=0.18.0"` or later:
0.18.0 is the first `mur` whose `mur run --roster` gives the lead the card's workspace and
conversation. `preset install` refuses one that does not:

```
nexus transit preset install: preset.yaml: stage "Build" binds a roster, whose lead takes its work folder and conversation from mur run --roster --workdir/--context; set requires: { mur: ">=0.18.0" } in package.yaml (mur 0.18.0 is the first release that has them)
nothing was written
```

`requires` belongs to an install, and stands in `package.yaml`.
[`min_nexus_version`](#min_nexus_version) and [`mur_version`](#mur_version) belong to a running
board, and stand in the preset file. `min_nexus_version` is compared each time a driver starts, and
it counts a pre-release nexus as older than its release.

A package that uses `requires` needs a nexus that reads it. An older nexus refuses the package as
having an unknown key.

### Files a package may not hold

These paths belong to the board itself, and a package holding one is refused: `board/`, `docs/`,
`operators/`, `scripts/crd_*/`, `.preset-install.json`, `.preset-install.local.json` and
`.operator-init.json`. A symlink is
refused too. `.git/` and `.murmur/` folders are skipped. A file executable in the package is
executable once installed.

## Packed presets

[`nexus transit preset pack`](cli.md#packing-a-preset) makes one file of a package,
`<name>-<version>.mur.zip`, that `mur install` stores and
[`preset install`](cli.md#installing-a-packed-preset) installs. It holds:

| Entry | What it is |
|---|---|
| `murmur.yaml` | Made from `package.yaml`: `name`, `version`, `description`, `runtime: preset` and `requires`, each version written out. It is the only entry `mur` reads |
| `murmur-summary.json` | What the package sets up and needs, read from its files alone; below |
| `package.yaml` and every other file | The package as it is, templates unfilled |

```yaml
name: preset-runtime-rust-sdlc
version: 0.34.4
description: "A Transit board that takes a unit of work on a Rust command line project from intake to code on the trunk, and spends most of its effort proving the work is true."
runtime: preset
requires:
  mur: 0.18.0
  nexus: 0.14.0
```

The same package always gives the same bytes: the entries are sorted by name and dated 1980-01-01,
and a file is `644`, or `755` when it is executable. The package must have a `version` and a
name that starts with `preset-`, and may not hold a `murmur.yaml` or `murmur-summary.json` of its
own. Every capsule folder a roster or [`script_capsules`](#capsules-only-a-script-runs) names ships
its `murmur.lock`, pinning each artifact its `murmur.yaml` names, and the members are installed
with `mur install --frozen`.

### `murmur-summary.json`

The summary is a JSON object with its keys sorted, `schema: 1`:

| Key | What it holds |
|---|---|
| `schema`, `type` | `1`, and `"preset"` |
| `name`, `version`, `description` | From `package.yaml` |
| `requires` | `mur` and `nexus`, each version written out, or `null` |
| `settings` | Every parameter with every key, `null` where unset. `question` is the text the install asks. `machine` is `true` for a `path` or one with `auto`: its value differs from machine to machine. An archive packed by nexus 0.11.0 or earlier has no `question`, and still opens |
| `credentials` | Every credential: `name`, `default`, `description` and `when` |
| `conditional_files` | Each entry: `path` and `when` |
| `stages` | Each stage, in the order of the preset file: `name`, `kind`, `roster`, `script` and `tracks`; below |
| `rosters` | Each roster folder a stage or track binds: `path`, `stages` (each `stage` and `track` that binds it, `track` `null` for a stage) and `variants` |
| `script_capsules` | Each entry: `manifest`, its `member` (`source`, `capsule`, `requires`, `pins`, `permissions`), `templated` and `templated_parameters` |
| `scripts` | Each script executor: `stage`, `track`, `purpose`, `apply`, `reverse`, `timeout_secs`, `templated` and `templated_parameters` |
| `merge_queues` | Only for a preset with a `merge_queue` stage, each one: `stage`, `track`, `target`, `precheck`, `check`, `timeout_secs`, `stack_dependencies`, `templated` and `templated_parameters` |

Every key but `stages`, `templated_parameters` and `purpose` is the same in a summary packed by nexus
0.7 or 0.8. Those three are new keys, so `schema` stays `1`, and a reader that ignores unknown keys
still reads the file.

Each entry of `stages`:

| Key | What it holds |
|---|---|
| `name` | The stage's name |
| `kind` | What serves the stage, from the table below |
| `roster` | The `path` of the entry of `rosters` that serves it, else `null` |
| `script` | The position in `scripts`, counted from 0, of the script that serves it, else `null` |
| `tracks` | One entry per track, in order: `name`, `kind`, `roster`, `script`, and `default`, `true` for the stage's `default_track`. `[]` for a stage without tracks. A stage with tracks has `roster` and `script` `null` |

| `kind` | The stage |
|---|---|
| `roster` | Runs a roster. Also a stage whose `default_track` runs one, or that has no `default_track` and any track that runs one |
| `script` | Runs a script. Also a stage whose `default_track` runs one, or that has no `default_track` and only tracks that run scripts |
| `person` | Has `executor: null` and is not the last stage: a card waits there until a person moves it |
| `resting` | Has `executor: null` and is the last stage: a card has nowhere to go |
| `null` | Takes its `executor.type` from a setting. Also a stage with no `default_track` and no track that runs a roster, when a track takes its type from a setting |

```json
"stages": [
  { "kind": "person", "name": "Intake", "roster": null, "script": null, "tracks": [] },
  { "kind": "roster", "name": "Plan", "roster": "rosters/plan", "script": null, "tracks": [] },
  { "kind": "script", "name": "Route", "roster": null, "script": 0, "tracks": [] },
  "…"
]
```

A roster has one variant for each combination of the values of the settings its members' `source`
paths name, so such a setting must be a `select` or a `boolean`. A variant's `roster` is the roster
as mur summarizes it: its `reachability`, and each member's `name`, `entry`, `reads_lead`,
`overrides`, `source` and its `capsule`, `requires`, `pins` and `permissions`, read from its folder's
`murmur.yaml` and `murmur.lock`.

Templates stay unfilled, and `templated` lists the JSON pointers of every value that holds one.
`templated_parameters` has the same pointers as keys, each with the names of the parameters that value
uses, or `[]` for a template that names none:

```json
{
  "path": "rosters/build",
  "stages": [{ "stage": "Build", "track": null }],
  "variants": [
    {
      "roster": { "members": [ { "name": "builder", "entry": true, "capsule": { "name": "rsdlc-builder", "version": "0.1.0" }, "…": "…" } ] },
      "templated": [
        "/members/0/permissions/resources/cgroup_cpu_percent",
        "/members/0/permissions/resources/cgroup_memory_bytes",
        "…"
      ],
      "templated_parameters": {
        "/members/0/permissions/resources/cgroup_cpu_percent": ["build_cpu_percent"],
        "/members/0/permissions/resources/cgroup_memory_bytes": ["build_memory_bytes"],
        "…": ["…"]
      },
      "when": { "transport": "set1-process" }
    },
    { "…": "…", "when": { "transport": "set2-http" } }
  ]
}
```

`preset install` makes `murmur.yaml` and the summary again from the archive's other files, and
refuses an archive whose entries differ. An archive packed by nexus 0.7 or 0.8, whose summary has no
`stages`, still opens.

## Proving a preset

A preset proves itself with a proving set: canary cards, with a test project and fixtures.
[`nexus transit prove`](cli.md#proving-a-preset) runs it on a throwaway board and lists every
stage, outcome, loop, cap and gate the canaries exercised and every one they did not. The set is
in one of two places:

| Where the proving set is | Which presets may use it |
|---|---|
| `proving/` beside the preset file | Any preset, a package included |
| `<package folder>.proving/` beside the package folder | A preset package |

A package with a set in both places, or in neither, is refused. A set beside the package is not
part of it: `preset pack` does not pack it, `preset install` does not install it, and `prove` fills
no parameter into it.

The research preset has `presets/transit/research/proving/`, inside the package, and
`preset install` copies it with the rest of the package. `preset-runtime-rust-sdlc` has
`presets/transit/preset-runtime-rust-sdlc.proving/`, beside the package, so an installed board of it
holds no canaries: prove its package folder.

A package proves on its own folder before it is installed: give its parameters with `--set`, as in
`nexus transit prove ./my-preset --set board_name=demo`. See
[Proving a preset package](cli.md#proving-a-preset-package).

```
proving/ or <package folder>.proving/
  README.md     optional, for people
  project/      optional: the test project, copied whole except a top-level .git
  cards/        required: one canary per <name>.toml; the file name is the canary's name
  fixtures/     optional: the files and patches steers copy into workspaces
```

The test project becomes a git repository on `main` with a scratch origin, both in the temporary
folder, and every workspace provider points there.

### Canary files

A canary is a [card file](card-files.md) (`title`, `epic`, `stage`, `position`, `[fields]`) plus a
`[canary]` table. It differs from a card file in three ways:

| Key | In a canary |
|---|---|
| `id` | Refused: each copy gets a fresh id |
| `depends_on` | Names other canaries by name |
| `stage` | Optional. Absent, the card starts in the preset's first stage |

```toml
title = "Planted: a figure that does not match its source"
stage = "Requests"

[fields]
question = "What limits the accuracy of radiocarbon dating?"

[canary]
kind = "planted"
judge = "Edit"
defect = "The synthesis says IntCal20 reaches back about 12,000 years and cites source 2, which says about 55,000 years."

[[canary.person]]
at = "Requests"
move = "Gather"

[[canary.steer]]
at = "Gather"
outcome = "success"
write = { "gather/card-{number}.md" = "sources-good.md" }
deliverables = [{ kind = "source-set", uri = "gather/card-{number}.md" }]

[[canary.steer]]
at = "Synthesize"
outcome = "success"
write = { "synthesis/card-{number}.md" = "synthesis-wrong-figure.md" }
deliverables = [{ kind = "synthesis", uri = "synthesis/card-{number}.md" }]
```

| `kind` | What it is | Runs |
|---|---|---|
| `steered` | A path through the board, every run's result written in advance | Always |
| `planted` | Work with a known defect that its `judge` should catch | Only with `--live` |
| `control` | Clean work that its `judge` should pass | Only with `--live` |

| `[canary]` key | Rule |
|---|---|
| `kind` | Required: `steered`, `planted` or `control` |
| `about` | Optional: one line, shown in the report and the evidence file |
| `judge` | Required for `planted` and `control`, refused for `steered`. The stage or `Stage.track` whose real capsule judges the work. It must run a capsule, not a script |
| `defect` | Required for `planted`, refused otherwise: what was planted |
| `caught_by` | `planted` and `control` only: the judge outcomes that count as catching the defect. Default `["rejected"]`; `success` is refused |
| `[canary.expect]` | Optional `stage` and `status` (`idle`, `awaiting`, `stalled`, `complete` or `parked`): where the card must end for the canary to be met |
| `[[canary.steer]]` | One per run the canary writes in advance (below) |
| `[[canary.person]]` | One per step a person takes (below) |

### Steers

A steer is the result of one run at one address. No capsule runs: its files are written into the
workspace, committed when it has `commit`, and its report is recorded. A script stage that no steer
names runs its real script.

| Key | Rule |
|---|---|
| `at` | A stage or `Stage.track` that runs a capsule or a script |
| `outcome` | `success`, `rejected`, `blocked` or `failed`. A script stage takes only `success` or `failed` |
| `summary` | Optional: the report's summary |
| `write` | Optional `{ "<workspace path>" = "<file under fixtures/>" }`. Both paths are relative, with no `..` |
| `files` | Optional `{ "<workspace path>" = "<content>" }`: files written with that content, after `write`. The path is relative, with no `..`, and not also in `write` |
| `patch` | Optional `"<file under fixtures/>"`: a unified diff applied with `git apply` in the workspace, after `files`. It may add and change files; one that deletes, renames or copies a file is refused |
| `commit` | Optional commit message: commits the paths the steer's `files` and `patch` name on the card's branch, never a `write` copy and never a git-ignored path. Needs `files` or `patch`, and an address that works in a `git-clone` workspace ([below](#committing-a-steers-files)) |
| `deliverables` | Optional `[{ kind, uri, name }]`, `name` optional. `kind` must be one of the preset's `deliverable_kinds` when it declares any |
| `notes_for` | Optional `[{ stage, body }]`: a note for that stage's next briefing, as a capsule's report sends one |

`{number}` and `{card_id}` in a `write` or `files` path, a `patch` path, a `commit` message or a
`uri` become the card's number and id.

The first run at an address uses the first steer written for it, the second run the second, and
so on; past the last, the last repeats. A run at an address with no steer ends with no report, and
the canary is unmet.

#### Committing a steer's files

Without `commit`, a steer's files change only the workspace's working tree. A stage that reads
committed code, such as a script running `git show HEAD:<file>`, does not see them. With `commit`,
its `files` and `patch` paths are committed on the card's branch before the steered run ends, so the next stage finds
the commit in its clone, and a planted or clean canary can be tested against that stage.

What the commit takes:

| The steer wrote it with | Committed |
|---|---|
| `files` | Yes, unless git ignores the path |
| `patch` | Yes, each file the patch adds or changes, unless git ignores the path |
| `write` | Never. The copy stays in the working tree, for the stage to read |

A path is git-ignored when the workspace's `.gitignore` files or its `.git/info/exclude` match it,
whether or not the file is tracked. In a proving run the `.gitignore` files are those of
the proving set's `project/`, and the canary files are checked against them plus `.nexus/`. Your own global
git ignore file plays no part.

```toml
[[canary.steer]]
at = "Build"
outcome = "success"
commit = "Change the value for {number}"
files = { "src/value.txt" = "planted\n" }
```

A steer's commit is made like a real run's:

- The author and committer are the preset's [`commit_identity`](#commit_identity), with its
  co-author trailer.
- The message is the steer's own. Nothing in the commit says a steer made it.
- The stage's `post_conditions` and [`commit_deliverables`](#committing-a-stages-deliverables) apply after the run as they do after a
  real one, so a steered commit cannot pass a gate a real run would fail.
- When the steer's files already match the branch, nothing is committed and the run goes on.

Every path a committing steer wrote and did not commit is listed under its canary in the `prove`
report, once per canary, sorted by path. It never makes a canary unmet:

```text
canaries
  met      planted  card 1  ended Check stalled
           left out: .transit/plan.md (git-ignored)
           left out: notes/extra.md (copied by write, not named in files or patch)
```

`report.json` and `--json` carry the same list as each canary's `leftOut`:
`[{ "path": ".transit/plan.md", "reason": "git-ignored" }]`, with `reason` `git-ignored` or
`write`, and `[]` when nothing was left out.

`nexus transit logs` on a kept proving board (`prove --keep`) shows each steer's commit, and what
that steer left out:

```text
steer-committed  Build · canary planted: committed 44cae2154a51 "Change the value for 1" (1 file: src/value.txt); left out 2 files: .transit/plan.md, notes/extra.md  by dmn_…
steer-committed  Build · canary same: nothing new to commit (1 file already as written)  by dmn_…
```

When the commit cannot be made:

| Case | What happens |
|---|---|
| The address works in a `tmpdir`, `git-worktree` or other non-`git-clone` workspace | Refused when the canary files are checked: `[[canary.steer]] <n> commit: "<address>" works in a <type> workspace; a steer commits only in a git-clone workspace` |
| The steer has `commit` but no `files` or `patch` (only `write`, or nothing) | Refused when the canary files are checked: `[[canary.steer]] <n> commit needs something to commit: files or patch (a write copy is never committed)` |
| A `files` path is git-ignored in the proving set's `project/` | Refused when the canary files are checked, one line per path: `[[canary.steer]] <n> files "<path>" is git-ignored in the test project; a steer's commit never adds a git-ignored file: drop it from files, or drop commit` |
| The `patch` adds a git-ignored path, and its name has no `{number}` or `{card_id}` | Refused when the canary files are checked: `[[canary.steer]] <n> patch "<file>" adds "<path>", which is git-ignored in the test project; a steer's commit never adds a git-ignored file: drop it from the patch, or drop commit`. A patch named with a placeholder is read only at run time; its ignored paths are left out of the commit and listed as `left out:` |
| The workspace refuses the commit, for example the clone's HEAD left the card's branch | The card stalls with `the run did not start: steer commit refused: <reason>` (`the apply script did not start: …` at a script stage). Nothing is committed |
| The `patch` does not apply, with or without `commit` | The card stalls with a reason ending `patch fixtures/<file> does not apply in <workspace>: <git's error>` |

### Person steps

A person step is what a person does where the board waits for one. It runs the real command on the
throwaway board.

| Key | Rule |
|---|---|
| `at` | The stage the card must be at |
| `move` | An address: runs `nexus transit mv <card> <address> --yes` |
| `event` | A `domain_events` name: runs `nexus transit event <name> --card <card>` |

Give exactly one of `move` and `event`. A card's steps apply in file order, each once, when the
card is at `at`, not running, and idle, stalled, complete or awaiting.

Every canary file is checked before anything is created. Each problem prints as
`<file>: <problem>`, and the command exits 1.

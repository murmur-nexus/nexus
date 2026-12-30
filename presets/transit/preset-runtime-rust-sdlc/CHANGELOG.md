# Changelog

## 0.34.5

- **Ship has a `purpose`,** one line that says what the merge queue does. The packed summary lists it beside the queue's depth (`concurrency`, set by `queue_depth`).
- **`requires.nexus` is `">=0.17.0"`** (was `>=0.14.0`): an older nexus refuses the key `purpose` on a merge queue.
- **Upgrading:**
  - Install nexus 0.17.0 or later, install again with `nexus transit preset install preset-runtime-rust-sdlc --project .`, and commit the changed files.
  - A `preset.yaml` changed by hand is kept, and the new one is written beside it as `preset.yaml.new`.

## 0.34.4

- **The scripts and `preset.yaml` carry fewer comments.** What is left is what a maintainer must know before changing them, and comments that stopped in the middle of a sentence are whole again. No script or manifest changed in behavior.
- **Upgrading:**
  - Install again with `nexus transit preset install preset-runtime-rust-sdlc --project .`, and commit the changed files.
  - A `preset.yaml` changed by hand is kept, and the new one is written beside it as `preset.yaml.new`.

## 0.34.3

- **The package holds only what a board needs.** The archive and an install no longer carry the proving kit (canary cards, fixtures and the self test of the manifest sets): 57 files instead of 214.
- **The setting `proving` is gone,** and `--set proving=true` is refused.
- **The canaries run from a clone of the nexus repository.** `nexus transit prove` on the package folder finds the kit beside it, in `presets/transit/preset-runtime-rust-sdlc.proving/`.
- **Upgrading:**
  - Install again with `nexus transit preset install preset-runtime-rust-sdlc --project .`, and commit the changed files.
  - Drop `--set proving=…` from your commands.
  - A board installed with `--set proving=true` keeps its files, so delete `.nexus/transit/proving/`, or `nexus transit preset verify` lists them as `extra`.

## 0.34.2

- **A new setting, `max_resets`** (5, 1 to 20): how many times a card may be sent back because a card it depends on moved back, before it waits for a person. It was fixed at 3. The same number limits how often a card is built again when that card's commits can no longer land; rebuilds are counted apart.
- **5 comes from one proving round.** Its 12 cards had 17 resets. Three went past the limit of 3, on two cards: one at its 4th reset, the other at its 4th and 5th. Each time the board stopped and asked for a person, the operator capsule sent the card on with nothing wrong in the card itself, and both cards finished.
- **A card stopped by a reset past the limit** was sent back because a card it depends on changed again and again. Look at that card first.
- **Upgrading:**
  - Install again with `nexus transit preset install preset-runtime-rust-sdlc --project .`, and commit the changed files.
  - `--set max_resets=3` keeps the old limit.
  - A `preset.yaml` changed by hand is kept, and the new one is written beside it as `preset.yaml.new`.

## 0.34.1

- **A new behavior gets its committed test before Review.** When the project's rules ask for one, Plan writes a test for each `new` criterion, sees it fail on the trunk, commits it and lists it in `plan.md` under `## New by tests`. Build makes it pass and cannot change it. A test inside `src/` is Build's. A project whose rules ask for no such test sees no change.
- **Route checks the list.** A `new` criterion with no line, a listed test no commit holds, or a test under `tests/` left to Build sends the card back to Plan.
- **Tests two cards added at one place are joined.** Sync, Route, Guard and Build (`bash .transit/lib.sh merge-tests`) keep both in a Rust test file under `tests/`, and the seal accepts that merge.
- **A new setting, `rules_files`** (`AGENTS.md CONTRIBUTING.md`), names the files that hold the project's rules.
- **Upgrading:**
  - A card past Route goes on as it is.
  - Install again with `nexus transit preset install preset-runtime-rust-sdlc --project .`, and commit the changed files.

## 0.34.0

- **A card builds on the unmerged work of its dependencies.** Plan no longer waits for a dependency to be Done, and Build starts from what each dependency last pushed. A card whose dependency's commits can no longer land is built again (`on_dropped_dependency: rebuild`), and Plan's tests are put back on it.
- **Cards that share files stack.** The touch lock runs from Sync until Ship (was from Build until Observe), with `pass_dependencies` and `stack`.
- **A new stage, Sync,** merges the trunk into the branch before Build and leaves a conflict for Build. Route and Guard merge too: no script of the board rebases.
- **Two new settings:** `max_capsules` (3, 1 to 64), how many capsules run at once, and `queue_order` (`longest_chain`, or `furthest`), which waiting card goes first. `git` must be 2.36 or later.
- **Changed defaults:** Build runs up to 3 cards at once (was 2), Review and Verify up to 3 (was 1). Verify's `max_visits` is 6 (was 3).
- **Review's exit changed.** A rejection goes back to Build, at most 3 times. A contract at fault is `blocked`: the card waits for a person, who restarts it at Plan.
- **Upgrading:**
  - A card already past Route has no sealed tree: `nexus transit restart <n> Plan` it, or let it finish before you upgrade.
  - Install again with `nexus transit preset install preset-runtime-rust-sdlc --project .`, and commit the changed files.

## 0.33.1

- **The operator's grant and rules are in `preset.yaml`,** under `operator:`, and `nexus transit operator init` writes them into the operator capsule. `board.sh operator setup` only runs that command. `capsules/operator-rules.md` is gone. The grant holds `mv` and no longer `add`.
- **Upgrading:**
  - Install again with `nexus transit preset install preset-runtime-rust-sdlc --project .`, and commit the changed files.
  - An operator written by an older `board.sh operator setup` keeps its old rules, because that script changed `instructions.md` after init wrote it. Move `.nexus/transit/operators/operator/instructions.md` away, run `board.sh operator setup`, and restart the operator. The project's old `.nexus/transit/capsules/operator-rules.md` can be deleted.

## 0.33.0

- **Ship is a merge queue and opens no pull request.** The card is merged, with `--no-ff`, onto the trunk plus the cards ahead of it, the whole test suite runs on that commit offline, and Nexus pushes the commit that passed to the trunk. A card that fails, or conflicts, goes back to Build, at most 4 times. Ship runs no model: its rescue capsule, the `shipper` manifests, the script capsule `capsules/github`, `ship.sh` and `github.sh` are gone, and the board calls no GitHub API.
- **Ship starts with a precheck.** Guard records the commit it passed in the file `commit` of its bundle, and Verify's report gained the `Commit:` line as its first line. A card lands only when its HEAD is both.
- **Build merges where it rebased before:** `merge_dependencies` is set, a merge in progress is resolved and committed, and Guard keeps a merge commit by merging the trunk in. `parent_reset` allows 3 resets, and each stage pushes `transit/<card id>` to origin.
- **Two new settings:** `queue_depth` (4, 1 to 32), how many cards the queue tests at once, and `land_timeout_secs` (3600, 300 to 14400), how long one check may run.
- **Eight settings are gone:** `github_repo`, `allow_merge`, `release_note`, `full_suite`, `ship_cpu_percent`, `ship_memory_bytes`, `ship_model` and `ship_effort`.
- **The contract kind `ci` is gone.** The board reads no CI: a criterion that needs a program no capsule has is `host`, and Route sends a `ci` criterion back to Plan.
- **git gets the token from `scripts/git-credential.sh`,** for origin's host only, from the environment or else mur's config file. `board.sh preflight` checks with a dry-run push, which shows write access and not branch rules.
- **The changelog rule, and `signoff`:** signing moved to Guard. The merge commit the queue makes carries no sign-off.
- **`requires.nexus` is `">=0.14.0"`** (was `>=0.12.0`).
- **Upgrading:**
  - Finish or close every open pull request of the board before you upgrade: a card on a `Ship` track has no such track any more.
  - Take `--set github_repo`, `allow_merge`, `release_note`, `full_suite`, `ship_cpu_percent`, `ship_memory_bytes`, `ship_model` and `ship_effort` out of your scripts.
  - The token now needs Contents write only.
  - The trunk must accept direct pushes. A project whose trunk requires a pull request cannot use this preset.
  - Then install nexus 0.14.0 or later, install again with `nexus transit preset install preset-runtime-rust-sdlc --project .`, and commit the changed files.

## 0.32.3

- **`requires.nexus` is `">=0.12.0"`** (was `>=0.11.0`). Two things came with nexus 0.12.0: a roster may hold one setting as its `model`, `effort` or `thinking`, which the model and effort settings of 0.32.2 use, and the packed summary lists the `question` of each setting. An older nexus refuses the roster, and refuses the archive as not matching its files.
- **Upgrading:** install nexus 0.12.0 or later, install again with `nexus transit preset install preset-runtime-rust-sdlc --project .`, and commit the changed files. No script, setting or roster changed.

## 0.32.2

- **The package carries less than it runs.** `DESIGN.md` is no longer in the package: it moved to the maintainers' folder in the Nexus repository (`docs/design/`), so it is not installed on a board. The scripts lost 147 comment lines that only explained why a line is there; each script keeps its header and a one line description above each function. No script, manifest or roster changed in behavior.
- **Opus and Sonnet are 5.6.** Plan and careful Review run `claude-opus-5-6`; Build, standard Review and Verify run `claude-sonnet-5-6`. Ship rescue stays on `claude-haiku-5-5`. The efforts and thinking did not change. The manifests of both sets carry the same defaults. No board has run these models yet.
- **The model and the effort of each stage are settings.** `plan_model`, `plan_effort`, and the same pair for `build`, `review`, `review_careful`, `verify` and `ship`: twelve settings whose defaults are the values the rosters held (Plan and careful Review `claude-opus-5-6`, Build, Review and Verify `claude-sonnet-5-6`, Ship rescue `claude-haiku-5-5`; effort `high` for Build, `medium` elsewhere). The rosters read them. Thinking stays `enabled`. A value the driver does not take is refused when the board checks its readiness (`E-ROS-009`). The provider is not a setting: the driver, the credential and the network still follow `transport`.
- **Upgrading:** install again with `nexus transit preset install preset-runtime-rust-sdlc --project .` and commit the changed files. A project's old `.nexus/transit/DESIGN.md` can be deleted. Nothing else needs a decision.

## 0.32.0

- **A request that Plan splits goes on to Route without a person.** The planner is told to write no contract for a split, but Plan's post-conditions asked for one, so every split stalled at Plan. Now a plan with the line `Split: yes` needs at least one child brief with content under `.transit/split/`, and no contract. Route then creates the child cards as before.
- **A split without a brief stalls at Plan,** also when a contract was attached, and the reason names `.transit/split/*.md`. Until now a card with a contract and no brief went on to Route, whose script could not run. A plan without the line still needs its contract.
- **Two canaries,** `plan-splits` and `plan-split-no-briefs`, prove both.
- **`requires.nexus` is `">=0.11.0"`** (was `>=0.9.0`): an older nexus refuses the key `unless`.
- **Upgrading:** install again with nexus 0.11.0 or later, `nexus transit preset install preset-runtime-rust-sdlc --project .`, and commit the changed files: `preset.yaml`, `.preset-install.json`, README.md, DESIGN.md, this file and VERSION. No script and no manifest changes. Stop the board and start it with the new nexus: a daemon still running the older one refuses the new `preset.yaml`. A card already stalled at Plan for this reason then goes on with `nexus transit retry <n>`.

## 0.31.1

- **README.md says how to lower the ceilings.** `workdir_max_bytes` and `cgroup_pids_max` are generous starting values. "The size ceiling" says how to read what each stage reached of them under `limits reached` in `nexus transit capacity`, and when to lower one.
- **Upgrading:** only README.md changed: no ceiling, script, manifest or setting did, so nothing needs to be installed again.

## 0.31.0

- **On a large workspace, the cargo that Plan and Build start themselves builds without debug info.** When the project's `Cargo.lock` holds more than 300 packages, `board.sh` exports `CARGO_PROFILE_DEV_DEBUG=0` and `CARGO_PROFILE_TEST_DEBUG=0`, and `capabilities.shell.baseline_env` of the builder and the planner names both, in both sets. Until now Plan's cargo wrote full debug info into the clone, and Build's size ceiling counted it. `RSDLC_DEBUGINFO` and `RSDLC_SEED_MIN_PACKAGES`, set in the environment of `board.sh start`, now change this for the capsules as they did for the host stages. README.md, "Build output", says more.
- **The builder and the planner may use 100 GiB** (`workdir_max_bytes` 107374182400, was 40 GiB). Route gives `mur build-cache add` the same number. The reviewer (100 GiB) and the verifier (150 GiB) are unchanged. These are starting values, set high on purpose, to be lowered from measured peaks. README.md, "The size ceiling", says what to do when a card is stopped there.
- **Upgrading:** install again on every machine with `nexus transit preset install preset-runtime-rust-sdlc --project .`, because the capsule manifests are files of each machine. Then stop the board and start it with `bash .nexus/transit/scripts/board.sh start`: the daemon must hold the two variables before a capsule can receive them. Commit the changed files: `scripts/board.sh`, `scripts/stack.sh`, the version comment in `preset.yaml`, `.preset-install.json`, README.md, DESIGN.md, this file and VERSION. The stall reason that names the largest folders needs a nexus that has it; an older one gives mur's error line alone.

## 0.30.0

- **The board does not merge unless you turn that on.** `allow_merge` is `false` by default (was `true`): Ship opens the pull request, waits for CI, and leaves the merge to you. Install with `--set allow_merge=true` to let the board merge a verified pull request itself.
- **Each script says what it does.** Route, Guard, Ship's `script` track and Observe have a `purpose`, one line that `murmur-summary.json` carries, so a page about the preset can show it. No script changes.
- **README.md has a section "Before the first install".** It names the two settings with no value that works everywhere, `github_repo` and `rustup_home`, what each must be and when its default fails. `nexus transit preset needs … --json` lists them under `firstInstall`.
- **`requires.nexus` is `">=0.9.0"`** (was `>=0.7.0`): an older nexus refuses the key `purpose`.
- **Upgrading:** a project that recorded `allow_merge` keeps its value, also when that value was only the old default. So a board installed before 0.30.0 goes on merging until you turn that off. See what yours holds with `jq .values.allow_merge .nexus/transit/.preset-install.json`. Turn merging off with `--set allow_merge=false`, and on with `--set allow_merge=true`. Install again with nexus 0.9.0 or later, `nexus transit preset install preset-runtime-rust-sdlc --project .`, and commit the changed files: `preset.yaml` (the purposes and the version comment), `.preset-install.json`, README.md, DESIGN.md, this file and VERSION. If you change `allow_merge`, `scripts/board.conf` and `capsules/github/murmur.yaml` change too. No script and no other manifest changes.

## 0.29.0

- **A CI failure the card's change cannot have caused waits at Ship for the owner.** Until now every log that showed a failing test sent the card back to Build. Ship reads which tests, crates or files failed from the logs of every failed job, in every failed run of the commit. An item is unrelated when it is in a crate the change does not reach (the touch list, the diff, and every workspace crate that depends on them), or when it also fails on the trunk commit the pull request is based on. When every item is unrelated, Ship reruns the failed jobs once, and then leaves the card at Ship with one line in its log. One related item, or one Ship cannot place, sends the card to Build as before, at most three times. So does a log whose start was cut off, when a failure may be in the part that is gone.
- **The owner reruns, merges or sends back.** A rerun on GitHub is read as any result. A merge finishes the card, also when the check of a `ci` criterion had failed; the card's log then says the criterion was not proven. `nexus transit mv <n> Build` takes the failing log along in `.transit/ci-failure.log` and uses none of the three fixes; it closes the pull request, and the next Ship opens another. Nothing merges by itself while the card waits, also with `allow_merge=true`. Ship removes the log when the failure is over, so a later send-back does not hand it to Build.
- **Route removes `.transit/ci-failure.log`,** so a card restarted at Plan does not hand Build an old failure.
- **Upgrading:** install again with `nexus transit preset install preset-runtime-rust-sdlc --project .` and commit the changed files: `scripts/lib.sh`, `scripts/stack.sh`, `scripts/ship.sh`, `scripts/route.sh`, the version comment in `preset.yaml`, `.preset-install.json`, README.md, DESIGN.md, this file and VERSION. No manifest changes, so no machine needs its capsule folders refreshed for this.

## 0.28.0

- **The package packs as one artifact.** `nexus transit preset pack presets/transit/preset-runtime-rust-sdlc` writes `preset-runtime-rust-sdlc-0.28.0.mur.zip`; `mur install -g` stores it, and `nexus transit preset install local/preset-runtime-rust-sdlc@0.28.0 …` installs it as the folder installs.
- **The Anthropic API key is a declared credential, `anthropic`** (default `ANTHROPIC_API_KEY`), selected when `transport` is `set2-http`. The five set2-http manifests read it as `${{{ credential.anthropic }}}`, so `--credential anthropic=<VARIABLE>` picks another variable. With the default every installed file has the same bytes as 0.27.0's. With `transport=set2-http` the install lists the credential, checks it and prints its `mur config set` line under "left to do"; with `set1-process` it does not.
- **`requires.nexus` is `">=0.7.0"`** (was `>=0.6.0`): an older nexus does not read `credentials[].when`.
- **Upgrading:** install again with nexus 0.7.0 or later, `nexus transit preset install preset-runtime-rust-sdlc --project .`, and commit the changed files: `.preset-install.json` (it records the `anthropic` credential's variable), the version comment in `preset.yaml`, README.md, this file and VERSION. No installed manifest changes with the default variable, so no machine needs its capsule folders refreshed for this.

## 0.27.0

- **The package is renamed `preset-runtime-rust-sdlc`** (was `runtime-rust-sdlc`). Install it with `nexus transit preset install preset-runtime-rust-sdlc …`. A project that installed `runtime-rust-sdlc` is refused until it moves, as under **Upgrading**.
- **Every model stage binds a roster folder.** Plan, Build, Review.standard, Review.careful, Verify and Ship.rescue each bind a one member roster under `rosters/` (`plan`, `build`, `review-standard`, `review-careful`, `verify`, `ship-rescue`). The member's `source:` is `../../capsules/<transport>/<role>`, so `transport` now changes the six `roster.yaml` files and no longer `preset.yaml`.
- **A stage's model, effort and thinking moved from `preset.yaml` to its roster.** Each member sets `model`, `effort` and `thinking: enabled`, with the values of 0.24.0, unchanged. Each manifest's `inference` holds its role's defaults: planner `claude-opus-5-5`, builder `claude-sonnet-5-5` at `high`, reviewer and verifier `claude-sonnet-5-5`, shipper `claude-haiku-5-5`, all at `medium` effort but the builder, with thinking enabled. Change a stage's settings in its `roster.yaml`.
- **The instructions sit in each capsule folder,** as `capsules/<set>/<role>/instructions.md`, the same text in both sets. `capsules/instructions/` and the manifests' `system_prompt_file` are gone. `proving/check-manifests.sh` checks that the two sets hold the same instructions.
- **`transport` is a choice of `set1-process` or `set2-http`.** Any other value is refused, naming both.
- **`nexus transit resume` does not reopen a stage.** Every stage runs as a team, and `mur run --roster` takes no `--resume`; `nexus transit retry <n>` continues the lead's conversation.
- **`requires` is `mur: ">=0.18.0"` and `nexus: ">=0.6.0"`** (was `>=0.16.0` and `>=0.5.0`). nexus refuses a package whose stages bind rosters with an older `mur`.
- **Upgrading:** install refuses the new name over the old one (`runtime-rust-sdlc 0.26.0 is installed in …, and preset-runtime-rust-sdlc is another package`). Stop the board and let the cards in flight stop, then move it on every machine:
  1. In the project, print the values the board was installed with, and keep them: `jq .values .nexus/transit/.preset-install.json .nexus/transit/.preset-install.local.json`.
  2. Remove the old package's files and its two install records. Files you changed go with them; git still has them:

     ```sh
     cd .nexus/transit
     jq -r '.files | keys[]' .preset-install.json .preset-install.local.json | xargs -d '\n' rm -f --
     rm -f .preset-install.json .preset-install.local.json
     cd ../..
     ```

  3. Install the new package, giving with `--set` each value of step 1 that is not the default (`transport`, `github_repo` and the toolchain folders at least), and `--credential` if you gave one before: `nexus transit preset install preset-runtime-rust-sdlc --project . --set transport=<set> --set github_repo=<owner/repo> …`.
  4. Commit `.nexus/transit/`: the six rosters, the ten `instructions.md` files and `.preset-install.json` are new, and `capsules/instructions/` is gone. The board's state, `learned-limits.json` included, is not touched.

## 0.26.0

- **New criterion kind: `ci`.** When a behaviour needs a program no capsule has, such as `node` or `npm`, Plan writes it as kind `ci`, naming the GitHub Actions check that runs it and a line its log prints only when the test ran: ``ci: check `test` shows `llms.txt has no HTML comments` ``. When no workflow runs it on pull requests, it is kind `host`. Plan no longer replaces such a criterion with a search of the source.
- **Route refuses a `ci` criterion it cannot hold to account:** one whose cell does not have that shape, or whose check no file under `.github/workflows/` names. The card goes back to Plan with the reason.
- **Verify does not run a `ci` criterion or stand in for it.** Its outcome is `CI`. Verify rejects with `Track: Plan` any criterion about behaviour that only a read or a search of source observes, and any `ci` criterion it could have run itself. A success needs every criterion PASS, NOTE or CI, and at least one PASS or CI.
- **Ship waits for the named check, whatever `full_suite` is.** The pull request merges, and the card leaves Ship, only when that check succeeded on the head commit and its log shows the line. A new head (a CI fix, a rebase) is proved again. A failed check goes back to Build with its log. A check that never ran, was skipped, or ran without the line stops the card for a person, and so does a pull request a person merged before the check held. Ship's notes name the checks it waits for and what proved each criterion; with `allow_merge=false` the owner note says which checks to wait for. A contract with no `ci` row ships as before.
- **The pull request body has a section `### Not run by the capsules`,** listing every `ci` and `host` criterion and what proves it, or saying that the capsules ran every criterion.
- **The proving kit has four more cards** (`verify-ci-criterion`, `verify-rejects-source-search`, `control-ci-criterion`, `planted-source-search`), their fixtures, and a workflow in the proving project: 156 files.
- **Upgrading:** install again with `nexus transit preset install runtime-rust-sdlc …` and commit the changed files: `scripts/lib.sh`, `scripts/route.sh`, `scripts/ship.sh`, `capsules/instructions/planner.md`, `verifier.md`, `builder.md` and `reviewer.md`, `preset.yaml`, `.preset-install.json`, README.md, DESIGN.md, this file and VERSION. No manifest changes, so no machine needs its capsule folders refreshed for this.

## 0.25.0

- **README.md, "Size a new project", says a new project needs nothing more.** When the kernel kills a run at a memory limit on `auto`, nexus raises the limit, runs the card again, and keeps the new limit in `.nexus/transit/learned-limits.json`, which install keeps out of git. A number given with `--set` is never raised. No setting, stage or manifest changes.
- **Upgrading:** install again with `nexus transit preset install runtime-rust-sdlc …` and commit the changed files: README.md, this file, VERSION, the version comment in `preset.yaml` and `.preset-install.json`.

## 0.24.0

- **Medium is the normal effort, and a stage that needs more gets a better model.** Plan runs `claude-opus-5-5` at `medium` (was `claude-sonnet-5-5` at `high`). Build runs at `high` (was `medium`). Review.standard and Verify run at `medium` (were `high`). Review.careful runs at `medium` (was `xhigh`), so it differs from Review.standard by its model only. Ship.rescue runs at `medium` (was `low`). Thinking stays `enabled` on all six, and the manifests do not change. DESIGN.md, "0.24.0: medium effort, and a better model where a stage needs more", has the table and the reasons.
- **Upgrading:** install again with `nexus transit preset install runtime-rust-sdlc …` and commit the changed files: the stage settings and version comment in `preset.yaml`, `.preset-install.json`, README.md, DESIGN.md, this file and VERSION. No manifest changes, so no machine needs its capsule folders refreshed for this. A run already started keeps the settings it started with; `nexus transit retry` and `rerun` start on the new ones.

## 0.23.0

- **The capsules are sized from the host when nobody sets a limit.** Every stage's CPU and memory setting (`plan|build|review|verify|ship_cpu_percent` and `_memory_bytes`) is `auto` by default. On `auto` a capsule manifest declares no `cgroup_cpu_percent`, so the kernel shares the cores among the running capsules, and `cgroup_memory_bytes` is the host's total memory less `capacity.memory_reserve`, divided by `max_concurrent_capsules`, rounded down to 512 MiB. Each machine works the numbers out when it installs. Where the host gives no memory figure, a memory setting on `auto` is 2 GiB. A number given with `--set` is kept as before, and `--set <name>=auto` goes back.
- **`RSDLC_CAPSULE_JOBS` moved from `scripts/board.conf` to `scripts/machine.conf`.** It is still the smaller of Build's and Review's CPU in cores, at least 1; on `auto` that is the host's vCPUs divided by `max_concurrent_capsules`.
- **Route may run for an hour by default.** `route_timeout_secs` is 3600 (was 900), so a cold build of a large workspace finishes.
- **`nexus transit capacity` shows a setting on `auto` as `auto, from the host`,** and its suggestion as information only, with no `--set`.
- **`requires.nexus` stays `>=0.5.0`:** nexus 0.5.0 is the first that knows `auto`.
- **Upgrading:** an existing board keeps the numbers its record holds, Route's 900 included, until `--set <name>=auto`. Install again with `nexus transit preset install runtime-rust-sdlc …` on every machine, because the capsule manifests are files of each machine. When install lists a file git already tracks that became a machine file (the shipper manifests, once their settings are `auto`), run the `git rm --cached` line it prints under "left to do", and commit.

## 0.22.0

- **New setting: `apt_packages`,** the Debian or Ubuntu packages this machine must have for the project to compile, such as `libseccomp-dev`. The default is none. Each item must be an apt package name, so `-y`, `foo;rm`, `http://x` or `libfoo=1.0` is refused. README.md, "System packages", says more.
- **nexus installs none of them.** `nexus transit preset needs runtime-rust-sdlc --project <project> --json` (or `--repo <url>`) lists them under `systemPackages`, for whoever prepares the machine.
- **Preflight names the missing ones.** When the tests of the trunk do not compile, `board.sh preflight` and `board.sh start` end the `MISSING` line with `; apt_packages names packages this machine does not have: <a>, <b>`, for the packages `dpkg-query` says this machine lacks. Without `dpkg-query` nothing is added.
- **`requires.nexus` is `>=0.5.0`** (was `>=0.2.0`): an older nexus refuses the package, because it does not know `system_packages`.
- **Upgrading:** install again with `nexus transit preset install runtime-rust-sdlc …`, adding `--set apt_packages=<packages>` if the project needs some, and commit the changed files: `scripts/board.conf`, `scripts/preflight.sh`, the version comment in `preset.yaml`, `.preset-install.json`, README.md, this file and VERSION.

## 0.21.0

- **The stages no longer warn `W-RUN-002` on Claude Code 2.1.347 and 2.1.353.** The `set1-process` manifests pin `murmur/driver-claude-code` 0.16.0 (was 0.15.0), which is tested against both. The locks follow.
- **Upgrading:** install again with `nexus transit preset install runtime-rust-sdlc …` on every machine, because the manifests are files of each machine, and commit the changed files.

## 0.20.0

- **Cards that add a changelog entry run Build at the same time.** Route takes changelog files out of a card's declared files, so they hold no card back. Before, Route added `CHANGELOG.md` to every card, and a project with a changelog had one card at a time from Build to the merge. Every other file two cards share still makes the second one wait.
- **A rebase keeps both entries.** When trunk and the card both only added lines to a changelog, the file holds trunk's entries and then the card's, each under the heading it was written under. This holds in Route, in Guard, in Ship's check and in the rebase Nexus runs before Build. The second card to merge is rebased and proved again first, as for any file trunk changed under it.
- **Other conflicts go where they went.** A conflict in another file, or in a changelog line that one side edited or removed, stops Route, Guard and Ship's check as before. Only the rebase before Build cannot tell the two apart in a changelog: it keeps both sides' lines, and Build is told to check its entry.
- **New setting: `changelog_files`,** the files that count as changelogs, separated by spaces. The default is `CHANGELOG.md`. A name is that file in any folder, and a path such as `docs/NEWS.md` is that one file. `--set changelog_files=none` names no file: changelogs then lock and conflict as every other file does.
- **Plan leaves the files of `changelog_files` off its list,** and Build checks that its card's entry stands once, in its final wording, under the right heading.
- **Upgrading:** install again with `nexus transit preset install runtime-rust-sdlc …` and commit the changed files: `scripts/board.conf`, `scripts/lib.sh`, `scripts/route.sh`, `scripts/guard.sh`, `scripts/ship.sh`, `capsules/instructions/planner.md`, `capsules/instructions/builder.md`, the version comment in `preset.yaml`, `.preset-install.json`, README.md, DESIGN.md, this file and VERSION. A card already past Route keeps the files it declared, the changelog included, until `nexus transit touches <card> <paths without the changelog>` replaces them.

## 0.19.0

- **A retry soon after a stall continues the conversation.** The planner, builder, reviewer, verifier and shipper manifests of both sets now set `lifecycle.conversation: threaded`, so `mur` keeps what a stopped run said and did, and `nexus transit retry <n>` goes on from there. Before, `mur` kept nothing and every retry ran the stage from the start. `nexus transit resume <n>` now works on these stages too.
- **A card that comes back to a stage also continues that stage's conversation.** Build sees its earlier rounds when Review sends a card back. That visit uses more input tokens, because the earlier turns are sent again.
- **Review and Verify do not count earlier evidence.** Review starts over when the commit is another one than it reviewed, and Verify copies its folder again and runs every check on the new copy.
- **Upgrading:** install again with `nexus transit preset install runtime-rust-sdlc …` on every machine, because the planner, builder, reviewer and verifier manifests are files of each machine, and commit the changed files. A card that stalled before the upgrade is rerun once, because its run kept no conversation.

## 0.18.0

- **Verify leaves no build output behind.** Its cargo target folders are removed when its run ends: passed, rejected, failed, blocked or stopped at its deadline. They were in the session's `tmp/` folder under `mur`'s records and in the card's work folder, and nothing ever removed them. `verification.md`, the trace and the logs stay, and a retry works as before. Verify sets the new stage key `remove_build_output` for this.
- **The regression comparison removes its folder.** `~/.cache/rsdlc/regress-<key>` goes when Guard ends, and when Ship's re-check ends, also when either is stopped. Guard and Ship's re-check now compile the comparison from nothing each time, so they take longer than when an earlier build was there.
- **Observe also removes `regress-*` folders more than 7 days old,** which older versions left in `~/.cache/rsdlc`.
- **README.md, "Build output", lists what is removed and what is kept.**
- **Upgrading:** install again with `nexus transit preset install runtime-rust-sdlc …` and commit the changed files. Nexus 0.3.0 and older refuse the preset, because they do not know `remove_build_output`. Build output that earlier runs left in `mur`'s records is not removed; you can delete those `tmp/` folders by hand.

## 0.17.1

- **README.md says how to size a new project.** "Size a new project" goes from one measured card to the limits `nexus transit capacity` suggests, and gives the limits Murmur uses for a large workspace. No default changes.
- **Upgrading:** install again with `nexus transit preset install runtime-rust-sdlc …` and commit the changed files. Only the version comment in `preset.yaml`, README.md, this file and VERSION change on the board. The `suggested limits` section needs a nexus newer than 0.3.0.

## 0.17.0

- **Pull request titles name no card.** A title is `<commit type>: <card title>`. Before, it was `<commit type>(#<card number>): <card title>`, and GitHub linked the number to an issue that had nothing to do with the card.
- **Commit subjects name the card's ID.** A subject is `<commit type>(<last 8 characters of the card ID>): <card title>`, for example `feat(8a29a045): …`, and `plan(8a29a045): …` for Plan's commits. The first characters of an ID are a timestamp, so cards made close together share them.
- **No `#<number>` in a pull request's body or its merge message.** Ship takes each one apart: `fixes #12` becomes `fixes # 12`, so a merge closes no issue. This also holds for code and output quoted in the body. The verification report on the board keeps its text.
- **Still there:** GitHub ends a squash commit's subject with the pull request's own number, and a `#12` in a card's title stays in the pull request's title and the commit subjects.
- **Plan is told that Verify can run `cargo-nextest`.** The verifier manifests allow it since 0.15.0, and the list in `planner.md` did not name it.
- **Upgrading:** install again with `nexus transit preset install runtime-rust-sdlc …` and commit the changed files. A script of yours that finds the board's commits or pull requests by `(#<card number>)` must look for the new form, or for the card's branch, `transit/<card id>`. Commits already made keep their subject, and an open pull request keeps its title.

## 0.16.0

- **A card's contract stays on the board and never reaches the remote.** Plan writes it to `.transit/contract.md`, which git ignores, and attaches it as `contract`. Before, Plan committed it as `contracts/<slug>.md`, which failed in a project whose `.gitignore` lists `contracts/`. Route and Guard look through every commit the board would push. A contract table under `contracts/`, or the card's contract under any other name, sends the card back, even when a later commit deletes it. A project's own files under `contracts/` pass, as long as they hold no criteria rows (`| C1 | …`).
- **Build cannot change the contract unnoticed.** Route puts its sha256 in the card's seal. Guard sends the card back to Build when the contract was edited or deleted, and Ship checks the same seal again after a rebase. Verify gets it as `criteria/contract.md`.
- **Route returns a card without a contract to Plan.** The same goes for a contract with no criteria rows. A split card needs none.
- **Plan commits tests for what must stay true.** Each `keep` criterion that must hold after the card needs a test that would fail if it broke. Plan names that test, writes it when there is none, or says why no test can hold it, under `## Kept by tests` in `plan.md`. Review checks the list.
- **The contracts of merged cards are kept for later cards.** Observe files each one as `.nexus/transit-run/contracts/<card number>.md` and copies them to a folder for this board under `<verify_dir>/contracts/`, which only the planner manifests may read. Plan runs `bash .transit/lib.sh contracts` to copy them to `.transit/earlier/`.
- **Plan is told what Verify can run.** `planner.md` has a new section, "What Verify can run": the built programs of trunk and of the result, both source trees without git history, `cargo` offline with the vendored dependencies, the list of programs, and the `extra_programs` this board names, which Plan itself does not get. It names what is missing: `git`, `diff`, `node`, `npm`, `gh`, `curl`, `mur`, a registry and a network. Plan runs every `keep` criterion on trunk, in a plain copy, before it writes it. Verify itself gets no new program, grant or file.
- **A `keep` criterion that fails the same way on trunk and on the result no longer blocks the card.** Verify gives it the outcome `NOTE` and says why in a `**Noted:**` line under the criteria table, and both open the pull request. One that passes on trunk and fails on the result is still rejected, a `new` criterion must still differ between the two, and at least one criterion must be PASS.
- **A criterion nobody can observe goes back to Plan,** not to a person. Verify reports `blocked` only when a person must provide something, such as a missing host record.
- **With `full_suite=ci`, Plan writes no criterion that runs the whole test suite.** CI owns the suite, and the card waits for CI before it merges.
- **Four proving cards are new:** `verify-keep-noted` and `verify-keep-regressed` (steered), `control-verify-keep-noted` and `planted-verify-keep-regressed` (a real Verify capsule, with `--live`).
- **Upgrading:** finish the cards in flight first, or restart them with `nexus transit restart <n> Plan`: a card planned by an older version has no `.transit/contract.md`. Install again with `nexus transit preset install runtime-rust-sdlc …` on every machine, because the planner manifests are files of each machine, and commit the changed files. Start the board with `board.sh start`, which makes the new folder. The project's old `contracts/` files stay until you delete them, and Plan no longer reads them.

## 0.15.0

- **A project can name the extra programs its tests run.** `--set extra_programs=python3,cmake` allows them in the Build, Review and Verify capsules of both manifest sets; `--set extra_programs=` clears the list. A name holds only letters, digits, `_` and `-`. README.md, "Extra programs", says which programs cannot be allowed this way, such as `npm`.
- **`cargo-nextest` is allowed in Plan, Build, Review and Verify,** without being named.
- **`board.sh start` and `board.sh preflight` check two more things before any card runs.** Each program is started inside the Build, Review and Verify capsules with `mur doctor --programs`, and the trunk's tests are compiled once, offline, from the vendored dependencies, in a clone under `~/.cache/rsdlc`. They are vendored in `~/.cache/rsdlc/vendor-preflight`, apart from `vendor_dir`, which the running cards compile from. When a program cannot run or the tests do not compile, nothing is started and the last line names every reason. A program whose probe, such as `openssl --version`, fails on this machine too is a `note`, not a reason to stop. The compile may take as long as `route_timeout_secs`.
- **`board.sh preflight` needs an active Rust toolchain,** as `board.sh start` does: it now runs with the same settings.
- **`cargo-nextest` missing on this machine is a `MISSING` line for a project with test classes.** For any other project it is no longer mentioned.
- **The project needs no `tests/common/` folder.** No stage uses it, so README.md and the install no longer ask for it.
- **Upgrading:** install again with `nexus transit preset install runtime-rust-sdlc …` on every machine, because the planner, builder, reviewer and verifier manifests are files of each machine, and commit the changed files. Nexus 0.3.0 and older refuse the package, because they do not know the parameter type `list`. The first start compiles the tests and can take as long as a full build.

## 0.14.1

- **`board.sh start` and `board.sh preflight` end with everything that is missing, in one line.** When something is missing, the last line is now `preflight: nothing was started. Missing: <first>; <second>`, on stderr. It replaces `preflight: something is missing (listed above); nothing was started` on stdout. The `ok`, `note` and `MISSING` lines before it, `preflight: all present` and the exit codes are the same.
- **`nexus transit target provision` says why the board did not start.** It quotes the last line a start command writes to stderr, so the `start-command` item in `handOver` now names what is missing. Before, it said only `exited 1`.
- **Upgrading:** install again with `nexus transit preset install runtime-rust-sdlc …` and commit the changed files. Only `scripts/preflight.sh`, the version comment in `preset.yaml`, README.md, this file and VERSION change on the board.

## 0.14.0

- **The package declares the `mur` and the nexus it needs.** `requires` in `package.yaml` names `mur` 0.16.0 and nexus 0.2.0. `nexus transit preset install` and `nexus transit target provision` read both versions first. When one is lower, they name it in one sentence, write nothing and exit 1. A suffix such as `-dev` is ignored.
- **Upgrading:** install again with `nexus transit preset install runtime-rust-sdlc …`. Coming from 0.13.0, only the version comment in `preset.yaml`, README.md, this file and VERSION change on the board. A nexus older than 0.2.0 does not know `requires` and refuses the package with an unknown key error for it, so upgrade nexus first.

## 0.13.0

- **The process capsules and the operator accept a setup token.** The five `set1-process` manifests, and the operator's, now let `CLAUDE_CODE_OAUTH_TOKEN` (a token from `claude setup-token`) through, so a machine with no Claude Code login can run the board. Set it in the environment of every `nexus transit` command that checks or runs capsules, of `board.sh start` and of `board.sh operator start`; README.md, "Signing in to Claude Code", lists them. With a normal login nothing changes, except that `mur` prints the warning `W-SEC-024` for each of these capsules, whether the variable is set or not: while it is set, the capsule's tools can read it.
- **The install makes `cargo_home` when it is absent,** as it does `vendor_dir` and `verify_dir`. Before, a machine without `~/.cargo` was refused.
- **Upgrading:** install again with `nexus transit preset install runtime-rust-sdlc …` and commit the changed files. The planner, builder, reviewer and verifier manifests are files of each machine, so every machine installs again. For the operator, use a nexus that has this change, run `board.sh operator setup` again, then stop and start it. The lock files did not change.

## 0.12.0

- **The board reaches GitHub without `gh` on the host.** Ship, its check, its reverse, Observe and preflight run `murmur/tool-github` 0.18.0 in the new script capsule `capsules/github/` (no model, no tokens), with the GitHub token in mur's credentials. `gh`, its login and a git login for GitHub are no longer used by any script.
- **A refused or failed GitHub call says why.** The reason GitHub or mur gave is in the check's message, the card's log or the stage's error. A reverse that cannot close the pull request or delete its branch leaves the card where it is, and the next one tries again. Route and Guard stop when the trunk cannot be fetched instead of going on with the one they had.
- **A CI result GitHub would not give is no longer taken as passed.** With `full_suite: ci`, when the commit statuses, the check runs or the Actions runs cannot be read, the check stops with the reason and merges nothing. Check runs a fine-grained token may not read, and those after the first 30, are judged by the commit's Actions runs, so a commit status that passes no longer hides a failing run. Still invisible: a check run from another app than GitHub Actions in those two cases, and a commit status after the first 100.
- **`board.sh preflight` names each permission the token lacks,** checks that this host's git can fetch the trunk for Transit, and removes every branch it makes, also when it is interrupted.
- **Commits are pushed unsigned,** also when the host's git config signs. A repository that requires signed commits on the branch needs a person for the merge.
- **GitHub writes the squash commit's subject:** the pull request's title, or the single commit's subject, as the repository's "Default commit message" setting says.
- **Upgrading:** install again with `nexus transit preset install runtime-rust-sdlc …`. Give the token in mur's credentials Contents, Pull requests, Actions and Workflows read and write and Commit statuses read; `board.sh start` checks each one and starts nothing while one is missing. Commit the new files: `capsules/github/` and `scripts/github.sh`. Then run `bash .nexus/transit/scripts/board.sh preflight`. It needs a `mur` from murmur v0.16.0 or later. A private repository also needs a read-only git credential on the host, for Nexus's own fetch of the trunk.

## 0.11.0

- **Both manifest sets are installed; `transport` only picks the one that runs.** The new boolean parameters `install_set1_process` and `install_set2_http` (both default `true`) decide which of `capsules/set1-process/` and `capsules/set2-http/` are placed (`conditional_files` now keys on them, not on `transport`). Switching with `--set transport=<set>` adds and removes no file, so a project that commits `.nexus/transit/` sees only modified files in `git status`. `preset install` and `nexus transit doctor` pin and check only the active set's capsules: the other set's Claude login, `ANTHROPIC_API_KEY` or harness is never needed.
- **Leaving a set out.** `--set install_set1_process=false` or `--set install_set2_http=false` keeps one set off the board; on a reinstall it removes that set's unchanged files and keeps (and reports as `left`) one you changed. A `transport` naming a set that is not installed is refused before anything is written, with a line naming `install_<set>` and the `--set` that places it.
- **Upgrading:** install again with `nexus transit preset install runtime-rust-sdlc …`. Your `transport` is kept and both sets are placed, so the other set's 10 files appear: commit its five `murmur.lock` files and its shipper manifest; its planner, builder, reviewer and verifier manifests are machine files (listed in `.git/info/exclude`). Give `--set install_<set>=false` to keep only one set. The refusal that names the setting needs a Nexus whose `preset install` checks the files the preset names against `conditional_files`; an older Nexus still refuses such an install, with a load error that names no setting.

## 0.10.2

- **Docs only: `.nexus/` no longer belongs in `.gitignore`.** README.md said the project's `.gitignore` should list `.nexus/`, which kept the board's process out of git. It now says `.nexus/transit/` is committed except its card files and the board's state, and points to Nexus's "Set up Transit in a repository" page for the exact lines, which also ignore `.nexus/transit-run/`. Only README.md, this file, VERSION and the version comment in `preset.yaml` change. A board on 0.10.1 runs as before; installing again refreshes those files.

## 0.10.1

- **A committed board holds no machine's folders or user name.** The four folder parameters (`rustup_home`, `cargo_home`, `vendor_dir`, `verify_dir`) are path parameters, which Nexus now keeps per machine. The capsule manifests that grant them (planner, builder, reviewer and verifier of the set `transport` names) and the new `scripts/machine.conf` are machine files: `preset install` writes them on each machine and lists them in the repository's `.git/info/exclude`. `preset.yaml` stays tracked with its `verify_dir` placeholder as written; Transit fills it in when it reads the preset.
- **`scripts/board.conf` no longer holds the folders:** `RSDLC_RUSTUP_HOME`, `RSDLC_CARGO_HOME`, `RSDLC_VENDOR_DIR` and `RSDLC_VERIFY_DIR` moved to `scripts/machine.conf`, which `board.conf` sources and `board_files` copies to `.transit/machine.conf` in each card's clone. Without it, sourcing `board.conf` prints one line naming `preset install` and fails.
- **`.gitignore` lists `*.nexus-model-*.yaml`,** the model copies Nexus writes beside a capsule manifest. DESIGN.md's G5 row names the parameter in words.
- **Needs a Nexus whose `preset install` writes `.preset-install.local.json`.** A clone runs `nexus transit preset install runtime-rust-sdlc --project <dir>` once.
- **Upgrading:** install again. Your values are kept; the install refreshes `preset.yaml` and `board.conf`, writes `machine.conf`, and prints a `git rm --cached` line for the manifests git already tracks. Run it once and commit.

## 0.10.0

- **The board holds only what it runs.** The install places the manifest set `transport` names and leaves the other set out; `proving/` (139 files of canary cards and fixtures) is placed only with the new `proving` parameter set to `true` (default `false`). The install prints a `not placed` line for each. A project that commits `.nexus/transit/` gets `matches` from `nexus transit preset verify` on a clone with no reinstall. `nexus transit prove` on the package folder still runs every canary with both sets; `--set proving=true` puts the kit on the board for `nexus transit prove .nexus/transit`.
- **Switching `transport` removes the other set.** Reinstalling with `--set transport=set2-http` (or back) deletes the old set's manifests that are exactly as the last install wrote them and places the new set; a manifest you changed stays on disk and is reported as `left`.
- **It needs a nexus that reads `conditional_files` in `package.yaml`.** An older nexus refuses the package as having an unknown key and writes nothing.
- **Upgrading:** install again with `nexus transit preset install runtime-rust-sdlc …`. An upgrade from 0.9.x removes the unchanged `proving/` files and the other set's manifests (`removed` rows), and keeps any you changed (`left` rows, still on disk, no longer recorded). Give `--set proving=true` to keep the kit on the board.

## 0.9.13

- **A pull request on a repository that requires up-to-date branches is rebased and re-proved when the trunk moved in other files, instead of waiting for the owner.** GitHub reports such a pull request as `BEHIND`; `ship.sh check` now rebases it, re-proves it and pushes it, and merges it after that. Before, GitHub refused the merge, the board posted "WAITING FOR THE OWNER" and the card stalled on the third refusal. A repository without the rule is unaffected.
- **A CI failure the code caused goes back to Build again with a current `gh`.** A `gh` that has `--allow-escape-sequences` prints nothing for a job log holding colour codes, which a cargo test log on GitHub does, unless given that flag. The board read an empty log, took the failure for a runner problem, reran it once and then stopped for a person. It now passes the flag, falls back for an older `gh`, and strips the codes.
- Proved live on a GitHub repository that requires a DCO check, a `release-note` check and up-to-date branches, and allows only squash merges. One card's pull request failed CI on the code, went back to Build, and merged after trunk moved under it in another file: it was rebased, re-proved and merged by squash, with every commit signed off and both checks passing.

## 0.9.12

- **Each capsule stage states its effort and thinking in `preset.yaml`:** Plan, Review.standard and Verify run at `high`, Review.careful at `xhigh`, Build at `medium` and Ship.rescue at `low`. Thinking is `enabled` on all six, the only value both manifest sets' drivers take for these models. README.md, "Model, effort and thinking per stage", has the table and the reasons.
- **The driver pins move to the first releases that declare these values:** `murmur/driver-claude-code` 0.15.0 in `set1-process` (was 0.13.0) and `murmur/driver-anthropic` 0.26.0 in `set2-http` (was 0.22.0). The locks follow.
- **It needs a `mur` whose `mur version --json` lists `murmur:driver` 0.7.0 or later.** An older `mur` refuses the capsules.
- **Upgrading:** install again with `nexus transit preset install … --set …`; its `mur install --frozen` needs that `mur`. An installed board that keeps 0.9.11 keeps running on the old drivers.

## 0.9.11

- **A guard test command that runs no test sends the card back to Plan.** Route lists what each `test (guard)` command selects on trunk. A filter naming a module as a test binary used to pass every stage.
- **The pull request opens with the results as a table:** criterion, trunk, this change and outcome, with commands and output folded away. The separate criteria table is gone.

## 0.9.10

- **Two settings for projects that check pull requests,** both off by default: `signoff` adds `Signed-off-by` for each commit's author before a push; `release_note` adds a `release-note` block to the pull request body.

## 0.9.9

- **Comments trimmed** in `preset.yaml`, the scripts, the capsule manifests, `board.conf` and `.gitignore`: history and background are gone, one short note stays where the code cannot say it. No behaviour changed.

## 0.9.8

- **Two stages have new names:** Seal is now **Route** and Prove is now **Review** (tracks `Review.standard` and `Review.careful`). With them: `scripts/seal.sh` is `route.sh`, the capsule `prover` is `reviewer`, `gate.sh prove` is `gate.sh review`, and the parameters `seal_timeout_secs`, `prove_cpu_percent` and `prove_memory_bytes` are `route_timeout_secs`, `review_cpu_percent` and `review_memory_bytes`. "Sealed" still means a contract locked by hash, and `nexus transit prove` keeps its name. Older entries below use the old names.
- **Upgrading:** finish or remove any card in Seal or Prove first, and give the three renamed parameters again with `--set`: values recorded under the old names are not carried over.

## 0.9.7

- **The two manifest sets have new names:** `claude-code` is now `set1-process` and `http` is now `set2-http`, both as folders under `capsules/` and as values of `transport`. The manifests themselves are unchanged. An install that recorded an old value is refused until `--set transport=set1-process` or `--set transport=set2-http` is given.

## 0.9.6

From round 16.

- **A pull request Ship itself closed no longer blocks the rescue.** A card moved back from Ship leaves a closed pull request on its branch. If the host then could not push, Ship's check found that one, reported it as closed without merging, and never called the rescue capsule. The check now skips a closed pull request that carries the reverse's comment. One that a person closed still stops the card.

## 0.9.5

From round 16.

- **Moving a card back from Ship leaves its clone alone.** Ship's reverse closed the pull request with `gh pr close --delete-branch`, which also deletes the local branch and checks out the default branch. A card moved back to Guard then rebased `main` and stalled on a conflict that was not its own. `restart` hid it, since it resets the clone. The branch is now deleted on GitHub only.

## 0.9.4

From round 15's open items, for round 16.

- **Guard and Verify try the situations next to the card's own.** A change passed all six of its criteria, merged, and failed three tests when `HOME` is under `/tmp`, where trunk passed. When the card's own comparison is clean, Guard now runs the touched tests again once per variation in `scripts/variations.sh` (`HOME` under `/tmp`, the checkout under `/tmp`, `umask 0002`, no `CARGO_TARGET_DIR`), one at a time, on trunk and on the result. A test that passes on trunk and fails on the result sends the card back, naming the variation. Verify gets the file and runs its own checks under each. A repository edits the file for its own list. It costs test runs: up to five comparisons where there was one.
- **What no capsule can observe is a `host` criterion.** A namespace, a live capsule session, another process's `/proc`, another machine or platform: Plan writes `host`, with who runs it, never `new`. A card with such a criterion marked `new` could only end in a refusal.
- **The gate asks for a new test's row** in `.config/test-classes.tsv` and prints the command that adds it. Three of three runs that added tests came back from review for this alone.
- **The seeded build cache holds no workspace crate.** Cargo judges a path crate by file times, so a capsule could run the binary of the clone the seed was built from. Seal now drops their fingerprints before the import: each capsule compiles them from its own files, and the dependencies are still reused.
- **A merge conflict at Guard goes back to Build** with the markers committed and the files named, where it stalled the card. A conflict in a contract or another sealed file, or a deleted file, still stalls. Guard and the gate refuse a change that still holds a marker.
- **Every card declares `CHANGELOG.md`**, so `touch_lock` holds a second card until the first is merged. Plan lists it and Seal adds it when Plan did not. On a project with a changelog, one board now merges one card at a time.
- **Seal picks the reviewer from the list of files**, not the number of criteria: careful for a Cargo file, more than three files besides documentation, two or more crates, or a `host` or `perf` criterion.
- **Preflight checks what the push needs**: Contents, Pull requests and Workflows write, naming the missing one. The Contents and Workflows checks each create a branch named `rsdlc-preflight-…` and delete it.

## 0.9.3

From round 15.

- **The rescue capsule can no longer merge.** It pushed, opened and merged a pull request one second after CI had started on it: its instructions told it to merge, and only the script track waited for CI. Its tool now has `allow_merge: false` on every board; `ship.sh check` merges once CI has passed, as on the normal path. A host that cannot merge at all leaves the pull request for a person.

## 0.9.2

From round 15.

- **A host result reaches Verify.** A person ran a card's `host` criteria at Host and moved it on; Verify, which sees none of the card, could not tell and blocked, as every card with such a criterion would. The person now writes what the commands printed to `.transit/host-result.md` (first line `Commit: <sha>`); Guard gives it to Verify only when it names the reviewed commit; Verify holds the output to the pass condition and still blocks when there is no record or it does not show real output.

## 0.9.1

From round 15.

- **Plan writes no criterion about the diff.** A contract said only one row of one file may change; CI then asked for a changelog line, and Build could satisfy neither. Verify has no diff to check such a criterion with and spent its run rebuilding one. A limit the request puts on the change now goes in `plan.md` as a `Scope:` line, and the reviewer, who reads the diff, checks it.
- **A refused push says why.** Ship's note now carries git's own message; before, a token without the Workflows permission looked like any other push failure. README names that permission.

## 0.9.0

A different graph, to be tested in round 15: Seal stops being a judge, and the outcome is checked by running it.

```
Intake → Plan → Seal → Build → Prove → (Host) → Guard → Verify → Ship → Observe → Done
                 │                │                │        │
                 │                ├─→ Build/Plan   │        └─→ Build/Plan (rejected), stall (cannot tell)
                 └─→ Plan         │                └─→ Build
                 (no clean rebase)
```

- **Seal is a router.** It rebases, handles a split, picks the reviewer (it may raise Plan's choice to careful for more than three files, a Cargo change or more than four criteria; it never lowers it) and hashes the contract. Its only refusal is a branch that does not rebase, back to Plan (`max_rounds: 3`). Removed from Seal: the red check, the ownership check, format and lint gates, `Ran here`, `Contradicted tests`.
- **Plan writes outcome criteria**, not proofs: `| id | kind | criterion | how to observe | pass when |`. It writes no tests.
- **Prove reviews the diff**: a weakened or removed test, a contract changed outside Plan, scope, lint. It does not judge the criteria.
- **Guard (new, a script)** refuses a changed contract (or other hashed file) and a test that passes on main and fails with the change, in the situation the card names, else in an ordinary checkout. Both go back to Build (`max_rounds: 2`). `verify.sh` and `mutate.sh` are gone.
- **Verify is an agent capsule** in a folder of its own. Guard hands it the source of main and of the result without history, the programs built from both, and the contract. It writes its own check for each criterion, runs it on both and records the output. It has no `git` or `diff`, and its briefing carries no diff, build record or review. Limit: it can read both source trees, so this is not true blindness.
- **No work folders under `/tmp`** for Verify (`verify_dir`). New parameters `verify_dir`, `verify_cpu_percent`, `verify_memory_bytes`. The reviewer's disk ceiling is 100 GiB, the verifier's 150 GiB.
- **Pull request body** now also lists changed lines of existing tests under `tests/`, and carries Verify's report.
- **What no longer happens mechanically:** a weakened existing test is not refused by a script unless Seal hashed it; the reviewer is asked to find it. A change that does nothing passes Guard; Verify is asked to find it.
- **Canaries:** 27 offline, rewritten for the graph. The two rebase cases are `setup/test-seal-rebase.sh` in the test repository, because a canary cannot move trunk.

## 0.8.5

Round 13 merged one regression and spent most of its Seal returns on one rule.

- **Regression comparison at Verify (`scripts/regress.sh`).** When Plan writes `situation()` in `.transit/checks.sh`, Verify runs the existing tests of every touched and claimed file inside it, on trunk and on the result, and sends the card back to Build when a test that passed on trunk fails. Replayed offline on round 13: card 10's merge is refused, card 7's passes. It does nothing when Plan names no situation. See DESIGN 9k.
- **Plan may add rows to `.config/test-classes.tsv`.** A changed or removed row is still refused (6 of round 13's 8 Seal returns were this file).
- **Seal's cap is 3 returns** (`max_rounds: 3`).
- **planner.md**: the whole list of what Plan may write; when to write `situation()`; a claim has one result, never either of two.
- Verify's time limit is 3600 s (the comparison builds two trees).
- **Canaries** new: `seal-classrow-added`, `seal-classrow-changed`, `seal-classrow-removed`, `seal-third-return-passes`, `verify-refuses-regression`; `seal-refusal-cap` now needs four refusals.

## 0.8.4

Round 13's question: if refusals go back by configuration, do cards finish without a person?

- **Seal's refusals return the card to Plan, Verify's to Build (P6).** `on_outcome.rejected` with `max_rounds: 2` on both. `refuse`/`fail` exit 99; `broke` (exit 1) is for script failures that stall. See DESIGN 9j.
- **planner.md** says what to do with a Seal note.
- **Canaries.** New: `seal-returns-to-plan`, `seal-refusal-cap`, `seal-script-fails`, `verify-returns-to-build`. Six existing refusal canaries now end at the stage the card returns to (Plan or Build), because the steers run out there.
- Not measured: whether Plan fixes a real refusal note on a real card. Round 13.

## 0.8.3

One change, found by round 12 on 0.8.2.

- **The planner has 120 turns, not 60 (F2).** Round 12 card 8 (report-file modes on Murmur) ended at Plan with `E-RUN-040 max_turns_reached` after 15 minutes and no report. Since 0.8.2 Plan runs each `keep` proof it writes, which on Murmur's slow tests uses turns. `max_turns: 120` in both planner manifests. `proving/check-manifests.sh` now fails a planner manifest below 120 (shown to fail on 60). Not shown: that 120 is enough, or that the run-your-proofs step was the cause; the board's next Plan runs show whether the limit is reached again.

## 0.8.2

Round 11 ran 0.8.1 on five real cards and one planted card; two cards were stopped by the board itself, and `preset verify` showed extra files after the run. Each change below answers one finding.

- **Seal's ownership check counts only Plan's commits on a re-Seal (P1).** The first Seal is as strict as before. When the card comes back to Plan after Build or Prove, the second Seal judges only the commits whose subject starts `plan(#N):` or `Plan:`, and refuses a contract or proof changed in any other commit (`A contract or proof changed in a commit that is not Plan's`). Until 0.8.1 the code Build had committed counted as Plan's and the card stalled. Residual: a Build commit that starts `plan(#N):` is treated as Plan's, and its code is refused; a Plan commit with a different subject that only changes code passes the ownership check (it changes no protected file, and Verify's seal check and the red check still judge the card). Canaries `committed-prove-to-plan` (accepted) and `committed-prove-to-plan-src` (Plan's code refused).
- **A `keep` proof must be shown to run in Plan's capsule (P3).** Plan writes `## Ran here` in `plan.md`, one `- <function>: PASS` line for each `keep` proof; Seal refuses a `keep` proof without one unless it is `ns_`, `host_` or `perf_`. The planner is told to run each in its own shell and to name `ns_` any that the environment prevents. The host cannot find out whether a proof runs in a capsule by running it on the host, so the rule rests on Plan's own run; a line that says PASS without a run is not caught here (Build's and Prove's first run catch it).
- **Run data lives outside the installed folder (P5).** Seals, evidence and the CI counters are written to `.nexus/transit-run/` (a sibling of `.nexus/transit/`) so `nexus transit preset verify` after a run compares only what was installed. Boards started on 0.8.1 keep their old `.nexus/transit/seals/`; a card sealed there must be re-sealed.
- **The pull request lists only changed lines inside test code (P4).** `## Existing unit tests changed` takes a test region to be an item under `#[cfg(test)]` (a `mod tests`, a helper fn) or a `tests.rs` file, found by counting braces on trunk's version of the file. Until 0.8.1 everything after the first `#[cfg(test)]` counted, which listed removed non-test methods. Braces inside strings and comments are counted too, so a region can end early or late on an unusual file; the list is for a reviewer, not a gate.
- **A `contract-change` card lists the tests it contradicts (P2).** The planner greps the old value in `tests/`, `crates/*/tests/`, the unit tests in `src/` and `contracts/`, writes `## Contradicted tests` in `plan.md`, and updates each hit; Seal refuses a `contract-change` plan with no such section. Seal checks that the section exists and is not empty; it cannot check that the grep found everything.
- The Plan commit subject must start `plan(#N):` (the planner's Finish step says why).

## 0.8.1

Round 10 merged a card (4) that had no effect: the claims covered a case easier than the one reported, a proof skipped itself in the capsule and counted as a pass, a check passed against a program that prints nothing, and Prove could only send a card back to Build. All of the round 10 fixes below (listed under 0.8.0, where they were found) are in this version. New:

- **A vacuous check is refused at Seal.** A `check::` proof that would also pass against a program that prints nothing (a stub `cargo` and stub binaries) is `BAD ... vacuous`. A check that only reads files is not run against the stub (reported UNUSED, not refused). `stack_check_silent` in `stack.sh`.
- **A proof that prints `[SKIP …]` counts as not run** (`NONE`), under nextest and under cargo test (`--no-capture`), so a proof that skips itself in the capsule cannot be the one that kept a claim.
- **Prove chooses where a rejection goes.** The verdict ends with `Track: Build` (the change is at fault) or `Track: Plan` (the claim, check or proof is at fault); `on_outcome.rejected` is a `to_chosen` exit with `allowed: [Build, Plan]`. Nexus does not take `max_rounds` with `to_chosen`, so the loop cap is now stage `max_visits`: Build 6 (first visit, two Prove returns, three CI fixes), Plan 5. `blocked` is for a person only.
- **`plan.md` has `## Other paths`** (other code that does the same thing, and the claim that covers each, or why none) and **`verdict.md` has `## Request`** (the request sentence by sentence, where the change covers it). Both are checked as sections. The canary fixtures carry them.
- **A host observation is a host proof.** The planner is told that what only the host can see is an `ns_` proof run at Seal and Verify, or the card says what a person must run.
- **Credential preflight.** New `scripts/preflight.sh`, run first by `board.sh start` (alone: `board.sh preflight`). It names, all at once, what is missing: `gh` login, read access over git, Actions read, Actions write (tested with a run that does not exist: 404 allowed, 403 refused, nothing changes), Commit statuses read. The daemon is not started while anything is missing. (Nexus's stage `preflight: [credentials]` checks only the model driver's credential, so it is not used.)
- **PR body lists changed existing unit tests** (`## Existing unit tests changed`), so an owner sees a test that a card edited inside `src/`. Not refused.
- **Merge: trunk moved, files disjoint.** A card is re-proved on the new trunk only when trunk changed a file the card also changed; a trunk that moved elsewhere no longer forces a re-push (and a new CI run). Trade-off: a merge of two disjoint changes is not re-proved together; CI on the pull request still runs the whole suite on the card's own head.
- Ship's note after a rebase says the check merges the pull request when CI has passed, when the board merges.
- New canary `prove-rejects-to-plan`; `prove-loop-capped` now measures the cap through Build's `max_visits`.

## 0.8.0

Applies Murmur's `TEST-PIPELINE-PRINCIPLES.md`: cards added tests nobody needed and ran the whole suite many times. Also makes the board work with Murmur's merged test binaries.

- **A claim is no longer a new test.** A proof may be `check::<name>`, a one-time shell check that is sealed and not committed (the default), a case added to an existing test, or a new test with a `guards:` line naming the regression.
- **Findings no longer become tests by default.** Prove rejects with the command; it audits every test a card adds.
- **Earlier tests cannot be weakened** at all, not only the old `e2e_*` files (round 9 merged a card that rewrote an existing test). Adding lines is allowed.
- **New parameter `full_suite`** (`local`, default; `ci`): with `ci`, local stages run only the tests the diff affects, Ship merges only on green checks and returns a code failure to Build at most three times.
- **Coverage is off by default**, and Observe proposes missing-test cards only with the new `propose_proof_gaps`.
- **Merged test binaries** (`autotests = false`) are understood: where a proof runs, that a new file is compiled, and that it is in a class. 0.7.2 could not have run a new test file in such a crate.
- `plan.md` and `verdict.md` need a `## Tests` section.

Fixed while running real cards in round 10 (applied by hand to that run; all in 0.8.1):

- With a fine-grained token, CI state comes from the Actions runs (the check query fails or is empty). The token needs Actions read and write and Commit statuses read.
- Failing CI logs are fetched per job (gh 2.45 leaves out matrix jobs).
- A `guards:` line may name the test file by path, not only by stem.
- A one-time check's output is kept in `check-<name>.log`; the mutation copy has a `target/` folder; on the host a check finds the built program when cargo builds elsewhere.
- After a rebase on start, the clone's `origin/<trunk>` follows, so another card's merged files are no longer counted as this card's.
- The mutation build folder has a `CACHEDIR.TAG`.
- A proof runs under `cargo nextest` when the project has nextest classes and `cargo-nextest` is installed. Under plain `cargo test` a test guarded by `NEXTEST_EXECUTION_MODE=process-per-test` (Murmur's pattern for tests that change the process) skips, returns early and passes without the change, so Seal refused a correct proof twice. Still open: a skipped test counts as a pass.
- Planner: a change that needs an existing test line changed is reported `blocked` at Plan; checks run under `set -eo pipefail` and must assert something present.
- Planner and Prove: the claims must cover the case the request reports, shown on the real program, and a stand-in value in a test must be one the real program produces. A round 10 card passed every gate and was merged with no effect.

## 0.7.2

One fault found on Murmur: each of the three cards that reached Verify on 0.7.1 was refused, because its new test file had no test class.

- **A new test file gets its class from whoever writes it.** In a project with `scripts/test-classes.py`, Plan and Prove add a `binary_id(...)` line to `.config/nextest.toml`. Plan may only add lines there. Seal, and the capsule and host gates, refuse or fail a new `crates/<crate>/tests/*.rs` that no line names, without needing `python3`.
- Known: Build can edit `.config/nextest.toml`, as before, and could deselect a test; the check does not catch a term in the wrong class or in both; two cards that add lines next to each other can conflict at merge.

## 0.7.1

Two faults found by running five Murmur cards at once on 0.7.0.

- **A capsule no longer runs another card's compiled workspace crates.** Seal replaces the shared build cache entry for the lockfile, and a clone checked out before that build took the other clone's binaries as up to date: tests failed with `Permission denied` on the other clone's paths, and could have tested the other card's code. The capsule gate now touches the clone's tracked files once per seeded session. A model's own `cargo` commands before its first gate run are not covered.
- **The capsule gate no longer starts one job per host core.** It sets cargo's build jobs and the test threads to the smaller of the Build and Prove CPU limits (`RSDLC_CAPSULE_JOBS`). On 32 cores with a 6 core limit, Murmur's gate ran out of memory compiling. Commands a model runs outside `gate.sh` are not covered.
- Known: the `-mut` build folders carry no `CACHEDIR.TAG`, so `cargo clean` refuses them.

## 0.7.0

Changes found by running round 8 (after 0.6.0 was installed), and round 9's preparation. README and DESIGN cover 0.6.0 and 0.7.0.

### Round 9

- **Build and Prove cannot report success over a failed gate.** `gate.sh` ends a passing run with a `## Passed` heading; both stages attach its output as the new deliverable kind `gate-result` (`.transit/gate.md`) and a post-condition requires the heading. It checks the file the model attaches: a model could write it, and it goes stale if code changes after the last gate run. Verify is still the check that counts. Shown with steered runs only (`build-gate-failed`, `prove-gate-failed`).
- **The two manifest sets are checked for drift:** `proving/check-manifests.sh` compares `claude-code` and `http` per role against `proving/manifest-differences/<role>.txt`. Run it with `nexus transit prove`.
- **Proving cards:** every successful Build and Prove steer attaches a passing gate result; two new cards expect a stall on a failed one.
- **Planted defects no longer announce themselves:** the code comments that described each defect are neutral, and the build record does not name a flag. New `planted-tworuns-*`: a defect that only a second run of the program shows.

### Round 8, after 0.6.0

- **Trunk fetches move `origin/<trunk>`** (`rs_fetch_trunk`). A card's clone can track only the project's checked-out branch, so with `trunk` on another branch the ref stayed where the clone was made: Verify and Ship did not see trunk move and merged without proving again.
- **A merged pull request counts only if it is this card's** (`rs_merged_pr`): into the trunk, with a head this clone has had checked out or one that holds its HEAD. Ship and its confirm check took any merged pull request with the branch name, so a card added again with the same id published nothing and advanced.
- **Observe tests the trunk.** It cloned origin's default branch, so a board whose `trunk` is another branch observed code without the card and could file a false fix card.
- **Observe's clone** is under `~/.cache/rsdlc`, linked as `$workspace/main`. In the workspace it was under `/tmp`, where Murmur's unit tests that grant a path under the checkout fail.
- **Seal's refusal** shows the compiler's error lines and the end of its output (it kept the first 8 lines, which hid the error).
- **Large workspaces** (more than `RSDLC_SEED_MIN_PACKAGES`, 300, packages in `Cargo.lock`) build with `debug = 0`, in the clone's `.cargo/config.toml` and as environment in the host stages, so a fresh clone such as Observe's gets it too. `RSDLC_DEBUGINFO` overrides. Murmur's test build passed 110 GB without it.
- **`CACHEDIR.TAG`** is written into the board's build folders, so `cargo clean` accepts them.
- **Failing test names** are read from nextest's retry form (`TRY n FAIL`) too.
- **Performance lock times** are appended to `<RSDLC_PERF_LOCK>.times` (`ask`, `got`, `quiet`, `done`).

## 0.6.0

Round 8.

- **Two transports:** `--set transport=claude-code|http` picks `capsules/<transport>/<role>/murmur.yaml`; instructions are shared in `capsules/instructions/`. The test kit's rewrite script is removed.
- **Numbers as parameters (Nexus #260):** `<stage>_cpu_percent`, `<stage>_memory_bytes` for plan, build, prove and ship, and `seal_timeout_secs`.
- **Shell names:** `uname`, `mkfifo`, `id`, `chmod` allowed for planner, builder and prover (a list cannot be a parameter). Models are named by full id.
- **Verify names failing tests** in its log and its stall reason.
- **Proof-gap cards** list only the test files they will add in `touch.txt`.
- **Proving cards:** `planted-combo-*`, `planted-manyfiles-*`, `planted-order-*`, defects that only a combination of runs shows.

## 0.5.0

Round 7: the board adopts the Nexus changes of 6 Dec (#251 to #258, Nexus commit 66f7c37) and the first Round 7 measurements.

- **Proving cards, breaking (Nexus #255):** a steer's `commit` now commits only what its `files` (inline content) and `patch` name, and never a `write` copy. All 14 committing canaries carried `write = { path = fixture }` and are rewritten to `patch = "<fixture>.diff"`; `setup/gen-steer-patches.sh` (in the test kit) builds the 12 patch fixtures (`plan-*.diff`, `build-*.diff`) from the old fixtures. All 19 steered canaries are `met` again.
- **Known uncommitted kinds (#251):** `uncommitted_deliverables` lists the 11 deliverable kinds the board keeps in the git-ignored `.transit/` folder. The 8 `commit_deliverables` warnings that printed on every command are gone; `doctor` lists the kinds once.
- **Daemon environment (#258):** `start_command: bash .nexus/transit/scripts/board.sh start`. `nexus transit target provision <target> --board <id> --preset runtime-rust-sdlc@0.5.0 --repo <url>` clones the project, installs the package, pins the artifacts and starts a daemon that holds `RUSTUP_HOME`, `CARGO_HOME` and `RUSTUP_TOOLCHAIN`, with no hand edit. README shows the command.
- **Skip names its track (#256):** the Build `skip_if` for `kind: proof-gap` now says `track: standard`, so a change of `default_track` cannot move those cards.
- **CPU request (Round 7, A6/C1):** Build and Prove ask for 400 % of a core (was 600 %), from the cgroup measurements of six logq cards (Build peak 3.9 cores, Prove average 3.6, peak 6.0 for 10 s, memory at most 1.4 GiB). It stays a plain number in the two manifests, not a package parameter: Nexus writes every parameter into a YAML file as a quoted string, and `mur` refuses a quoted string for `cgroup_cpu_percent`. A project the size of Murmur sets 600 in both manifests.
- **Touch lock (#253):** the measured result is that a proof gap card, whose Build is skipped, takes the lock at Prove, so the planner instruction keeps the empty `touch.txt` rule (with the reason updated); it is not removed.
- **New planted defects (C2):** `planted-multifile-*` (a hollow same-commit proof and a wrong answer for two files), `planted-quadratic-*` (a quadratic pass over a large input), `planted-hostile-*` (a panic on invalid UTF-8), each on the standard and the careful track.

## 0.4.0

Round 6: the board adopts the Nexus 0.1.0 (#241-#250) and Murmur 0.14.0 changes that landed after Round 5, and drops the workaround each replaced.

- **`board_files`** (Nexus #245): the check scripts (`lib`, `stack`, `gate`, `mutate`, `board.conf`, `seal`, `verify`, `ship`) are copied into every
  card's clone as `.transit/*` before every stage run, so a board update reaches a card already in flight. Seal's hand copy is gone.
  Seal, Verify and Ship's script track now run `.transit/<script>.sh` from the clone with `RSDLC_BOARD` set (the board folder, which
  `lib.sh` `rs_board` honours). The `confirm_check`s and Ship's reverse still run the installed `scripts/`, which a package self test
  (`nexus transit prove <package>`) never has: that is why this was needed.
- **`skip_if`** (#246): Build is skipped for a card with `kind: proof-gap`. Prove no longer requires `build-record`.
- **Script stage defaults** (#244): Seal and Verify drop their `concurrency: 2` (the default); Observe sets `release_workspace: true` and
  keeps `concurrency: 1`.
- **Credentials** (#247): `package.yaml` declares the credential `github` (default `GITHUB_TOKEN`); the shipper's gateway reads
  `${{ credential.github }}`. `preset install --credential github=<VARIABLE>` picks another variable per board. The `mur config set` line in
  `after_install` is gone: the install prints it only when the variable is not set.
- **Artifacts** (murmur-artifacts 0.49.0, renamed from default-artifacts): `driver-claude-code` 0.13.0, `tool-read`, `tool-find`, `tool-write`,
  `tool-edit` 0.6.0, `tool-report` 0.10.0, `tool-github` 0.12.0 (one credential per repository owner via `owners`; not used here, one token
  covers one owner). The four capsule `murmur.lock` files are regenerated with `mur install` in an installed board.
- **mur 0.14.0** (#476, #479): `lifecycle.shell_grace_secs: 45` is removed (a process capsule moves a command to the background after 45 s
  itself); `shell_stall_secs: 600` and `shell_stall_stop_secs: 1800` record and then stop a command that makes no progress (Round 5's
  two hour `nextest` hang). The capsules' instructions say `wait_secs: 45`, the most `background-command` takes.
- **Proving**: 6 canaries moved their steered contract/handover files into the git-ignored `.transit/` (Observe's `release_workspace` keeps a
  clone with uncommitted files); new canaries run the real Seal and Verify scripts on committed steers (Nexus #241):
  `committed-clean` (passes), `committed-weakened-proof` (builder rewrote the sealed proof), `committed-edits-lasting` (builder edited an earlier
  card's proof), `committed-hollow` (builder committed nothing real, the judge said success), and `skip-build-proof-gap` (`skip_if`).
  `verify.sh` falls back to the deliverable's `uri` inside the workspace when `deliverables --json` names a clone path that does not exist
  (a `prove` board keeps its clones in `clones/`, not `<project>-clones/`).

## 0.3.0

Round 5: the board adopts what Nexus now does, and drops the workaround it replaced.

- Overlap hold: `touch_lock` (Build to Observe) and `touches_from` (Plan attaches a `touch-list`) replace Seal's hold, its
  release rebase and the `overlap_hold` parameter. `rebase_on_start` on Build replaces the release rebase.
- Identity: Nexus's default `commit_identity` replaces the `git_email` parameter, the `-c user.name/-c user.email` flags in
  every script and instruction, and Prove's author check (the seal hash and the host's path checks carry that boundary).
  Squash merges take `$TRANSIT_CO_AUTHOR`; the shipper's `merge_trailer` is Nexus's default co-author line.
- Recovery: `nexus transit restart <card> Plan` replaces `board.sh replan`; Ship's reverse (`ship.sh reverse`) closes the PR.
- Unblock: `unblock:` on Seal, Ship and Host puts the board's own commands first and hides `event` and `mv` where they
  would falsely confirm a gate. `board.sh notify` and `NEEDS.md` are gone: `nexus transit needs` says the same.
- Operator: the preset's `operator:` block (verbs include `restart`, `add`, `dep`) replaces the `sed` edits in `board.sh operator setup`.
- Spend: `nexus transit cost` replaces `board.sh spend`.
- Model per stage: `model:` on the executors (Plan and Build sonnet, Prove.standard sonnet, Prove.careful opus,
  Ship.rescue haiku). Prove is now a branch stage; Plan writes `Track: Prove.standard|careful` in plan.md, Seal may raise it
  (perf or host claim, an `ns_` proof, more than four claims, more than three files, a Cargo change) and never lowers it,
  Build re-attaches plan.md so Nexus reads the line (`to_chosen`), and Verify's seal hash refuses a changed plan.md.
- Package: `proving/` (canary cards for `nexus transit prove`). The round evidence and seed cards live outside the package.

Found by Round 5's runs and fixed:

- The planner's and builder's report tools list the new deliverable kinds (`touch-list`, `plan`).
- Plan runs the real program before asserting on output (three cards blocked on proofs the program could never satisfy).
- Prove's `Track:` line stands alone; long gate runs go to the background (a capsule tool call ends near 60 s). The shipper
  uses `body_file`, `pr_edit` and `pr_view` (tool-github 0.11.0) and keeps a re-signed HEAD whose tree is the verified one.
- Merge queues: the co-author line goes into the body and the PR is queued without a strategy (the repo needs "Allow auto-merge").
- A PR GitHub keeps BLOCKED after its checks finished raises a person with GitHub's reason; a running check is a quiet wait.
- Signed commits: the host signs the branch at push when the owner's git config signs (`commit.gpgsign`).
- Ship re-run after a merge no longer opens a duplicate PR; the check prefers the merged PR.
- Seal, Verify and Observe have `concurrency` and `expected_memory` (a script stage counts against no capsule limit).
- Proof-only cards skip the lasting perf proofs (they stalled BUSY on a board that is never quiet).
- Observe keeps one build folder per board, skips a card a later Observe already covered, and no longer frees the clone (Nexus does).
- Murmur scale: `stack.sh` runs the project's nextest classes (`class-capsule` in capsules, `class-isolation` on the host);
  capsules may read `/usr/include` (C dependencies); Seal seeds `mur build-cache` from its host build and lint of the clone;
  `workdir_max_bytes` is 40 GiB so a 16 GB seed fits (a reflink on btrfs and XFS).
- The workspace budget is 14 (the canaries and the soak needed more than 8).

## 0.2.0

A preset package, installed by Nexus: `nexus transit preset install runtime-rust-sdlc --project <project>`.

- `package.yaml` declares the values that differ per project, each with a question and a default: `rustup_home`,
  `cargo_home`, `vendor_dir`, `github_repo`, `git_email`, `allow_merge`, `trunk`, `coverage` and `overlap_hold`.
  The install asks for them (or takes `--set`, or the defaults), refuses a wrong one before writing anything, writes
  each into the manifests, instructions, `preset.yaml` and `scripts/board.conf`, pins the capsules' artifacts and
  prints the readiness report. Installing a newer version keeps the values already given.
- Removed: `board.sh install` and `board.sh configure`, the host tags in the manifests they rewrote, and the e-mail
  token the instructions carried. `board.sh start`, `operator`, `replan`, `spend` and `notify` stay.
- `RSDLC_MERGE`, `RSDLC_COVERAGE` and `RSDLC_HOLD` in `board.conf` come from the booleans `allow_merge`, `coverage`
  and `overlap_hold`. `board.conf` also carries the toolchain folders, the vendor folder (Seal vendors into it) and
  the trunk (`board.sh start` exports it as `RSDLC_TRUNK`).
- `.gitignore` also lists the board's own state (`/board/`, `/scripts/crd_*/`, nexus's launch manifests), because a
  placed `.gitignore` keeps nexus from writing its own.
- The round evidence (`test/`) and the tally fixture's seed cards (`cards/`) stay with the owner and are not in the package.

## 0.1.0

First version. Ten stages (Intake, Plan, Seal, Build, Prove, Host, Verify, Ship, Observe, Done), four capsules
(planner, builder, prover, shipper), three zero-token host script stages (Seal, Verify, Observe). Round 1 of testing
had nine stages and a script for Ship; see the round 2 notes below.

Found and fixed while testing it for real (details in test/REPORT.md):

- Host scripts shared one Cargo target dir, so two clones overwrote each other's binary under test. The dir is keyed by clone path.
- Build could not format a protected proof file, so an unformatted proof deadlocked a card. Plan and Prove must run the formatter; Seal checks Plan's files.
- The scripts copied into a capsule's clone assumed a branch called `main`. Seal now writes `.transit/env.sh`.
- `--force-with-lease` refused every rebased push from a single-branch clone. A helper leases on what origin holds.
- A change whose rebase push failed was never retried. The check compares the clone with origin, not only with trunk.
- `Ship` reverse needs no terminal: it only deletes a pushed branch.
- A pipe character inside a claim shifted the contract table's columns. Cells are now read from both ends, and Plan is told to avoid the character.
- Perf proofs ran only at Ship, so a miss stalled there instead of looping to Build. The capsule gate now runs them once as advice.

### Round 2 (GitHub, `murmur/tool-github`)

Ship changed from a script to a capsule that opens the pull request through `murmur/tool-github`; a new Verify script stage holds the host re-verification; the local-origin mode was removed.

- Squash merges left unpushed commits in the card's clone, which made Nexus keep the clone. Observe now frees it.
- The proof lock covered regress files that earlier cards left on trunk, and a model mistyped the hash. A script writes the lock, scoped to the card's own files.
- Perf proofs on a busy host failed for the wrong reason. They now wait for a quiet host, run best of three, and report BUSY rather than FAIL.
- Moving a conflicted card back raced the daemon. `replan.sh` parks first and hands Nexus the GitHub credential helper.
- The fallback capsule would have pushed a stale commit. The check names the exact commit in the log note and the capsule checks it out.
- `tool-github`'s `pr_view` needs a token scope the board does not otherwise need. The shipper does not call it.
- The handover text pointed at Ship; it now points at Verify.
- Commits carry one configurable identity (`scripts/identity.conf`), so GitHub shows the account and avatar instead of `plan@transit`. The PR body is written by Verify: no title, a `transit: <card id>` footer.
- A card that changes only a golden file or proofs has nothing for Build: its claims are `keep`. Seal's refusal says so and Plan is told.
- Merging moved into the Ship capsule through `tool-github` (`allow_merge: true`, squash, `merge_trailer`); set `allow_merge: false` for owner merges.
- The PR body is built by Verify: a Claims table from the contract and the run (a model had omitted the header row, and a capsule abbreviated a body), no title line, footer `transit/<card id>`. Verify also opens the PR (`gh pr create --body-file`); the capsule is the backup.

### Round 4 (a harder project, the operator, the coverage ratchet)

Tested on `logq`, a library crate plus a root package with real dependencies and several source files, and probed on a clone of the Murmur workspace.

- Ship is a branch stage: a script track by default (push, open the PR from the exact body, merge, 0 tokens) and the capsule as the `rescue` track the check moves a card to when the host's route to GitHub fails twice. Rescue runs on `haiku`.
- New: the operator capsule (`board.sh operator`), the overlap hold (Plan lists the files it expects to touch), the end to end coverage ratchet, offline vendoring for capsules, `ns_` proofs skipped in capsules and run on the host, workspace layouts (`crates/*/tests/`), `board.conf` (merge, identity, coverage, hold).
- Scripts: 19 files to 10. One `board.sh` replaces install, configure, start, operator, replan, spend and notify; the two check scripts live in `seal.sh` and `ship.sh`; the lock helper lives in `lib.sh`.
- Fixed: the hold released several cards at once (a race) and a released card kept its old base; the stale-plan check was a refusal and is now a note plus the checks that already exist; a merge could land on a trunk that moved; Observe believed one failed run; a refused merge never raised a person; `*.profraw` blocked the teardown of five clones; the capsule's coverage step skipped silently and Prove could skip it, so it is now inside `gate.sh prove` and measured without the `ns_` proofs against a capsule floor; Ship's reverse needed a terminal, which broke `replan`.
- Found by the operator, adopted: the `.profraw` teardown block, the curl preflight (as a Plan rule), coverage inside Prove, the `replan.sh` text mismatch.

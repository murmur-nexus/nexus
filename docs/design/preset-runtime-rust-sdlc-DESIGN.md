# preset-runtime-rust-sdlc: the board design (0.9.0; the sections below carry the version they were written for. Section 9l replaces the graph in sections 3 and 5)

Written with the transit-turn-into-preset skill. The first version is judged by the evidence in test/REPORT.md (kept by the board's owner, not shipped in the package), not by this text. 0.2.0 is the same board as a preset package: `nexus transit preset install` fills in its per-project values (package.yaml). 0.27.0 renamed the package `preset-runtime-rust-sdlc` (it was `runtime-rust-sdlc`).

## 1. Impact

A person approves a card and later reviews proof, not code. Every card is judged against a contract of claims, each with a proof and a threshold, written by a stage that never builds. Roughly 70 percent of the effort goes to proving: the board reports tokens per stage so the share is measured (`scripts/board.sh spend`). Proofs are end to end tests that run the real program, they outlive the card, and every correction leaves a lasting check where one is possible.

Source of the idea: the "slop into gold" talk (trust first from deterministic checks, then runtime verification, last prose review). The earlier MAP board scored about 7 out of 10: right process, too much design writing, invisible gates, stale files, thin verification. Section 2 says what this board does about each.

## 2. Principles and where they live

| # | Principle | How the board meets it | Evidence |
|---|---|---|---|
| 1 | Contract before code | Plan writes `.transit/contract.md`, which no commit holds (section 0.16.0): a table of claims, each with kind, proof and threshold. `rs_lint` refuses a row with no threshold or a proof that does not exist | report: every card |
| 2 | The builder never grades itself | Plan owns the contract and the e2e proofs; Review owns `tests/regress_*`; Build owns neither. Route stores a hash of Plan's files on the host, outside any clone; Verify re-checks it; Review checks commit authors | report: guard rows |
| 3 | Verification gets the majority | Four of the ten stages are zero-token host scripts that only verify or prepare (Route, Verify, Observe; Host is a person). Plan spends its effort on proofs, not design. The measured share is in the report | report: spend |
| 4 | What must keep holding outlives the card | The tests a card needs are merged with the change, with one for each lasting `keep` criterion; the contract and one-time checks are not (section 0.16.0). The whole suite runs on the host or in CI (`full_suite`). Weakening an earlier test is refused at Route and Verify unless the card is `contract-change` | `setup/test-affected.sh` |
| 5 | Corrections are checked, not hoarded | A finding is a rejection with its command. Review writes `tests/regress_<slug>.rs` only for a defect that could come back unnoticed. Observe turns a failing main into a card (and a missing proof only with `propose_proof_gaps`) | report: reject loop, Observe |
| 6 | Proof must be able to fail | `mutate.sh` runs the proofs twice: at Route on main plus the new proofs (red: every `new` proof must fail), and at Review and Verify with the card's code put back as on main (every `new` proof must fail without it, every `keep` proof must pass) | report: mutation rows |
| 7 | Loops are capped | See section 5 | report: cap card |
| 8 | Gates are visible | See section 6 | report: needs output |
| 9 | Honest handover | A `host` claim is never failed. Review writes the exact command and routes the card to Host, where it waits with the handover attached | report: handover card |
| 10 | Smallest footprint | Ten stages, five of them resting places or scripts; four capsules, three of them sharing one set of grants | section 3 |

## 3. Stages, and why each exists

A stage exists only where work truly changes hands. The skill's boundary reasons are numbered 1 to 7 (authority, independence, gate, loop target, undoable side effect, workspace, capacity).

| Stage | Executor | Boundary | What it does |
|---|---|---|---|
| Intake | person | gate (3) | A person approves a card by moving it to Plan |
| Plan | capsule `planner` | independence (2), loop target (4) | The contract, and a test for each lasting `keep` criterion that has none (section 0.16.0). Splits or asks. Light design only: at most 10 lines |
| Route | script, confirm_check (`route.sh check`) | authority (1): trusted host code; gate (3): a split parent waits, a card is HELD behind another that expects to touch the same files | Merge the trunk in (rebase, before 0.34.0); lint the contract; red check; vendor the dependencies for the capsules; note when trunk changed files Plan read; create the children of a split; refuse a missing contract or one in a commit; seal the contract, the plan and Plan's tests; keep Plan's touch list on the host. The check holds the card while another running card expects to touch the same files and, when the hold ends, rebases it onto the trunk that now has that card. 0 tokens |
| Build | capsule `builder` | authority (1): the only stage that writes code and cannot touch proofs; loop target (4) | Smallest change that makes the proofs pass; records what it ran |
| Review | capsule `reviewer` | independence (2) | One step that reads the change and runs the contract. Deterministic checks first, then the real program on inputs the proofs miss, then the diff |
| Host | person | gate (3) | Resting place for a card with a handed-over proof. Holds the command |
| Verify | script | authority (1): the owner's rights, and no GitHub token anywhere near it | Rebase on trunk, seal and lasting proofs intact, full host gate, remove-the-code check, evidence; then push the branch and open the PR from an exact body file it writes (Claims table from the contract and this run's results, Review's findings, a `transit/<card id>` footer). The trust root: a capsule's report is never the last word. 0 tokens |
| Ship | branch stage: script track (default), capsule track `rescue`; script confirm_check (`ship.sh check`) | authority (1) and a gate (3): who merges is `RSDLC_MERGE` in board.conf | **Script track:** push the branch, open the PR from the exact body file Verify wrote, merge it (squash, with the `Co-authored-by` trailer) when `RSDLC_MERGE=auto`, only on top of the trunk the commit was verified against. 0 tokens. **Rescue track (capsule, `haiku` at medium effort, `murmur/tool-github`):** publishes the branch and the PR when the script track failed twice; since 0.9.3 it cannot merge. The check keeps a waiting PR on trunk, retries a refused merge and raises a person when the refusal persists. Both tracks reach GitHub through `murmur/tool-github` (section 0.12.0). Reverse: closes the PR and deletes the branch |
| Observe | script | different workspace (6) | A fresh clone of trunk, every lasting proof (once more if the gate died without naming a failing step), the coverage floor raised, cards for what it finds, the merged card's clone freed. 0 tokens |
| Done | none | resting | Releases the clone |

**Not stages, and why.** Design: the brief says it is not a standing part of the board; Plan carries at most ten lines of approach. Review: reading the diff and running the contract are one step in Review. Verify and Review as separate stages would hand the same diff back and forth. Guard (a separate integrity stage): folded into Route (seal) and Ship (check), where the host already runs. A host script for opening the PR: GitHub access goes through `murmur/tool-github`, the supported path, so a capsule opens it and no credential lives in a script. The script remains the default for checking and keeping the PR current, because that is deterministic and polled every two minutes.

**The operator** is a fifth capsule, standing and not a stage: its grant and its rules are in the preset's `operator:` block, and `nexus transit operator init` (subscription driver) writes them into the capsule; `scripts/board.sh operator setup` runs that command. It is woken when a card needs a person.

**Capsules.** `shipper` has a different authority (the GitHub tool, no cargo) and its own manifest. `planner`, `builder`, `reviewer` share one grant set (the Rust toolchain recipe) and differ in instructions, in what each may file with the report tool, and in model and effort, set per stage in `preset.yaml`. They are three because independence needs three separate contexts and three rule sets. Merge them into one manifest if you do not need that; the stage intents already say what each stage does.

## 4. The card

A card is one unit of work a person can describe in words: `request` (what a person should see the program do), `kind` (feature, fix, child, proof-gap, contract-change, revert), `parent` (where it came from), `commit_type`. Authored only; results are deliverables.

Deliverable kinds: `plan`, `contract`, `split`, `seal`, `build-record`, `verdict`, `handover`, `proof-lock`, `change`, `observation`. Evidence documents live in `.transit/` in each clone (git ignores it), at most 40 lines each, and Guard copies them, the contract included, to `.nexus/transit-run/evidence/<n>/`. Observe keeps a merged card's contract in `.nexus/transit-run/contracts/<n>.md`.

## 5. Loops and caps

| Loop | Judge | Cap | At the cap |
|---|---|---|---|
| Review sends the card back to Build | Review (capsule, independent of Build) | `max_rounds: 2` on the `rejected` exit; `max_visits: 4` on Build as a runaway guard | the card stalls at Review with the last finding; a person decides |
| A request is unclear, or a proof is wrong | Plan, Build or Review reports `blocked` | none: one decision | stalls with the exact question |
| Route refuses a contract | Route (host script) | a person moves the card back to Plan; `max_visits: 4` on Plan | stalls with the refusal, which is also in the card's log and reaches Plan's next briefing |
| A rebase after trunk moves | Ship's confirm_check re-runs gate and mutation | every third failed check raises a person | `needs` lists it |
| A GitHub call of the host script fails | the Ship check, then the shipper capsule | two failures in a row call the capsule back; `max_visits: 3` on Ship; a third failure raises a person | `needs` lists it |
| Inside a capsule: write, run the gate, fix | the capsule | its `max_turns` | the capsule reports what it has |

A rejected card carries one note per finding to Build. A card that comes back must answer each in `Findings answered`.

## 6. Gates are visible

| Gate | Where a person sees why |
|---|---|
| Intake | `nexus transit ls`: the card is in Intake |
| Stalled by a capsule (blocked, cap, Route refusal) | `nexus transit needs`: kind, reason in the capsule's own words, the commands to unblock |
| Awaiting the owner's merge | `needs` lists it as `confirm`, naming the event and how often it is checked; the card's log holds `WAITING FOR THE OWNER` with the branch and the command |
| Host | `needs` lists it (manual); the handover deliverable holds the command |
| A split parent | `needs` lists it as `confirm`; the log says which children it waits for |
| Capacity (memory) | `nexus transit status`: `waiting on capacity` with the numbers |
| Everything | `notify.command` rewrites `.nexus/transit/NEEDS.md` whenever a card starts needing a person |

## 7. Stale files

Work rests on current main at three points. Clones start from origin's trunk on every card (`fetch: true`). Route merges main in before sealing. Before 0.33.0, Ship rebased before it re-verified, and its confirm_check rebased and re-proved every two minutes while the change waited. Before 0.34.0, `Plan` waited (`deps_must_reach_terminal`) for the card it depends on to merge. Evidence is kept short and out of git, so it cannot go stale in the repo. The only long-lived files in the repo are the tests, which run on every card. The contracts of merged cards are kept on the board (section 0.16.0).

## 8. Decisions taken where the brief was silent

1. **Plan writes the proofs, not Review.** The brief says the builder never grades itself and one owner writes the proof folder. Writing proofs before code (red first) makes them an unbiased contract, and lets Route check they can fail before any build tokens are spent. Review adds only `tests/regress_*`, a separate folder with its own single owner.
2. **Two verification layers, one trust root.** Review runs the checks inside a capsule for fast feedback; Verify re-runs them on the host and is the authority, before any capsule with a token acts. A capsule's report is never the last word.
3. **Route, Verify and Observe are scripts.** They are deterministic, need the owner's rights, and must not be steerable by a model. This is the cheapest place for the integrity rules.
4. **A split parent is not built.** It waits at Route and moves itself to Done when its children are Done. Children land in Intake, so a person approves each. A plan that splits the request needs one brief per child under `.transit/split/` and no contract: Plan's post-conditions ask for the briefs instead, and Route creates the children from them.
5. **Two rounds, not three.** MAP used three review rounds and two proving rounds. With one combined judge, two is the cap.
6. **The trunk is a setting.** The package parameter `trunk` fills in `start_point` in `preset.yaml` and `RSDLC_TRUNK_BRANCH` in `board.conf`; `board.sh start` exports it as `RSDLC_TRUNK`. The test project uses `trunk`, which also proves nothing assumes `main`.
7. **Verification share counts Plan and Review.** Plan writes the proofs. `board.sh` prints the share for any stage list, so a stricter reading is one environment variable away.
8. **Who merges is a setting.** The package parameter `allow_merge`, written into `board.conf`'s `RSDLC_MERGE` (since 0.9.3 the shipper manifest's `allow_merge` is always false): `true` makes the board merge a verified PR itself; `false` (the default since 0.30.0) leaves it to the owner. The squash commit's author is the token's owner; a `Co-authored-by` trailer credits the board's GitHub account.
9. **GitHub only.** The board's deployed mode is GitHub: a PR opened through `tool-github` and merged by the owner. A local-origin mode existed in the first test round and was removed: two modes meant two Ship designs, and only the GitHub one is the one that will be used.
10. **Script default, capsule backup.** The host script keeps a waiting PR current and sees the merge. When it fails twice (network, push, a refused call), the card is handed back to the shipper capsule. Since 0.12.0 both use the same tool and the same token, so the capsule adds a model that reads GitHub's refusal and a fresh start, not a second route: a token without a permission fails in both, and the third failure raises a person. A conflict is not that kind of failure and goes to a person.
11. **The merged card's clone is freed by Observe.** A squash merge leaves the card's commits in the clone with no ref anywhere holding them, which makes Nexus keep the clone and its budget place. Observe, which runs only after the merge is confirmed, detaches the clone onto trunk and drops the branch.

## 9. Gaps in Transit and Murmur, and the workarounds

| # | Gap | Effect | Workaround |
|---|---|---|---|
| G1 | A capsule cannot create a card: the board tool relay (`murmur/tool-transit-board-relay`) is not installed here | Plan cannot add children, Observe cannot propose | Plan writes child briefs to `.transit/split/`; Route (a host script) calls `nexus transit add`. Observe is a script and does the same |
| G2 | A script stage cannot route (no `on_outcome`) and cannot move its own card; detaching a `mv` from the script did not work | A split parent cannot go to Done by itself | Route is `external_confirmation`; its `confirm_check` runs on the driver and moves the parent to Done with `nexus transit mv` once the children are Done |
| G3 | `confirm_check` knows `workspace` but not the project directory | A script cannot find the board folder from there | Derive it from `$workspace`: `<parent>/<repo>-clones/<card>` becomes `<parent>/<repo>`. `RSDLC_PROJECT` overrides it |
| G4 | A contained capsule cannot run cargo: HOME is redirected, the toolchain is invisible, `cc` cannot exec `collect2`, `unshare -U` is refused | Build and Review cannot compile or test | A grant recipe in the manifests (`scripts/stack.sh` holds the rest of the Rust recipe). Host paths are package parameters (`rustup_home`, `cargo_home`, `vendor_dir`) filled in at install; the daemon is started with the toolchain variables. OS-isolation proofs (`ns_`) run on the host at Ship |
| G5 | Host paths cannot be templated in a manifest | The manifests name the rustup folder in the installer's home by its absolute path | Closed in 0.2.0: the manifests name the parameter `rustup_home` and the others, filled in by `nexus transit preset install`. Since 0.10.1 those manifests are machine files (see README.md, "Machine files") |
| G6 | A capsule writes only inside its clone | No shared Cargo target dir for capsules; a cold clone builds every dependency | For capsules: few dependencies, or vendor them. Host scripts keep one target dir per clone in `~/.cache/rsdlc`. The regression comparison has a folder of its own there, removed when the script that made it ends (section 0.18.0). A single shared dir is unsafe: the binary under test lives in it, and two clones overwrote each other's binary (found in testing, see report). Sharing compiled dependencies across clones safely needs a build cache such as `sccache`, which Transit cannot provision |
| G7 | No network for a capsule except the model | A card cannot add a crate | Add dependencies by hand before the card starts |
| G8 | A script stage's confirm_check and apply see env but no card-field typing for long text; `nexus transit add --field` needs fields declared | Minor | Fields are declared in `card_fields` |
| G9 | `nexus transit load` warns "produces: nothing in the preset commits these deliverables" for every stage whose files stay in the clone | Four warnings on every tick | Deliberate: evidence must not reach main. No key silences it |
| G10 | A clone with uncommitted files is kept at Done and holds a workspace-budget place | A smoke test filled the budget | All evidence lives in git-excluded `.transit/`; capsules commit their work |
| G11 | A tool call in this capsule is cut off near 60 seconds | Long waits need polling | Test runs poll the daemon log in short steps |
| G12 | The command guard in this session refuses `git push` to `main` or `master` | A merge cannot be automated in a test on a branch of that name | The test project's trunk is `trunk`, which the board supports as a setting. The owner's merge is run by a script the owner would run (`merge-local.sh`) |
| G13 | `needs` shows the commands Transit knows (`retry`, `mv`, `park`, `clear`), not the board's own fix | A person reads the log note for the right one | Each refusal note ends with the exact command |
| G14 | A routed `return_to` carries notes, but a person's `mv` back to Plan carries only the log notes | A refusal's reason must be in the log to reach Plan | Every script refusal writes its full text to the card's log with `nexus transit log add` |
| G15 | `rerun --from-main` refuses to drop commits the trunk lacks, and a backward `mv` over Ship runs its reverse | Re-planning a change that fell behind main takes two commands | `mv <n> Plan` then `rerun <n> --from-main`; Ship's reverse is `reverse_unattended: true` because it only deletes a recreatable branch |

## 9b. Round 2 on GitHub: gaps and what testing found

| # | Gap or finding | Effect | Workaround |
|---|---|---|---|
| G16 | A squash merge leaves the card's commits in its clone with no ref holding them | Nexus keeps the clone at Done ("unpushed commits") and the workspace budget leaks one place per card | Observe, which runs only after GitHub confirmed the merge, detaches the clone onto trunk and drops the card's branch |
| G17 | Nexus fetches over HTTPS without the user's global git config, so `rerun --from-main` cannot read a private GitHub repo | The documented recovery failed with "could not read Username" | The credential helper goes in through git's own env vars (`GIT_CONFIG_COUNT` and friends); `scripts/replan.sh` does it |
| G18 | A roster stage has no reverse | Moving a card back past Ship leaves its pull request open | `board.sh replan` closes the PR first. The Ship check calls a closed PR a failure |
| G19 | `nexus transit needs` offers fixed commands: for a failed `confirm_check` it says "record the event by hand", which would falsely confirm a merge | A person reading only `needs` could do the wrong thing | Every board refusal writes the right command into the card's log, and `NEEDS.md` prints the latest notes under the list |
| G20 | GitHub refuses a push of a commit carrying the owner's private email (GH007) | The first push of the test project failed | Owner commits use the GitHub no-reply address. Capsule commits use `plan@transit` and similar, which GitHub accepts |
| G21 | A token's gateway entry is read by the manifest as `${GITHUB_TOKEN}`, the name `tool-github` documents | None, but capsule env cannot use that name (E-CAP-016); the gateway can | Use the name the tool documents |
| G24 | `tool-github`'s `pr_view` returns 403 "Resource not accessible by personal access token" for a token with Contents and Pull requests read/write: it also reads checks and reviews | A capsule cannot read a PR's head | The shipper never calls it: it re-pushes HEAD with force, which is a no-op when GitHub already holds the commit. Add Checks and Commit statuses read to the token if you want `pr_view` |
| G26 | A model asked to copy a 25 line Markdown body into `pr_create` abbreviated it (card 22), and the tool cannot read a body back (`pr_view` has no body, and 403s for this token) | A PR body, and the squash message made from it, can be wrong | The host opens the PR with `gh pr create --body-file`; the capsule only merges, and is the backup if the host failed. Review's own Claims table was also unreliable (a missing header row rendered as plain text), so Verify builds the table from the contract and the run's results |
| G25 | `tool-github` has no commit identity of its own: it pushes the local commits byte for byte, so authorship is whatever the commits say; the PR opener is the token's owner. `pr_footer` is one static string per tool entry, so it cannot carry a card id | Commits showed `plan@transit` (no account, no avatar); PRs showed the owner | Commit email is configurable (`identity.conf`). The PR body, with the card-id footer, is written by Verify and passed verbatim. For a bot as PR author, bind that account's token |
| G27 | A preset cannot take per-project values (toolchain paths, the pinned repo, the commit email) and has no installable form: it is a folder to copy | The board shipped `board.sh install` and `board.sh configure`, its own inventions | Closed in 0.2.0: a preset package (a plain folder with `package.yaml`) and `nexus transit preset install` |
| G28 | No Transit or Nexus setting for a commit identity or a mandatory `Co-authored-by` | Credit for Nexus is a convention in instruction files plus `tool-github`'s `merge_trailer` | Proposal P2 in test/REPORT.md: a Transit default, overridable by the preset |
| G22 | A model that copies a hash into a deliverable can drop a character (a 63 character lock was filed) | Verify refused a correct card | `lock.sh` writes the lock into a file and the deliverable is the file. A model never types a hash |
| G23 | A proof lock over every `tests/regress_*.rs` includes files that merged cards left on trunk | Verify refused cards whose clone held earlier cards' regress files | The lock covers only the regress files this card added or changed against trunk |

Found while testing round 2, all fixed: a post-condition that demanded a `Split` heading rejected a good plan (now Request and Claims only; a missing Split line means no split); the handover text told a person to move the card to Ship, which the Ship stage would refuse (now Verify); the workspace budget of 6 filled with stalled cards, as designed (default 8; a person resolves stalled cards).

## 9c. Round 4: harder project, operator, coverage ratchet

| # | Gap or finding | Effect | What the board does |
|---|---|---|---|
| G29 | Every card in a small project edits the same two files (`src/cli.rs`, `src/main.rs`) | File-level overlap holds serialise the whole backlog | Accepted: serial is safe. A finer hold needs hunk-level knowledge, or Transit-level path locks (proposal P3) |
| G30 | A clone is created when a card enters its first stage, not when it is dispatched | A card that waited (dependency, hold) plans and builds on old code, and the capsule cannot fetch | Route rebases and re-checks, notes the stale files, and re-plans only if the rebase conflicts or a proof stops failing; a hold ends with a rebase onto the new trunk. Since 0.34.0 Route and Sync merge the trunk instead |
| G31 | Transit tears down a clone only when git sees nothing untracked; coverage runs left `*.profraw` in the clone root | Five cards stalled at Done, each needing a person (found by the operator) | Route git-excludes `*.profraw`; the coverage run deletes strays |
| G32 | A contained capsule cannot run `curl` (a snap wrapper) or create namespaces | A proof needing them cannot pass in a capsule | Plan tries any external program in its own shell and names such a proof `ns_`; the host runs it at Verify |
| G33 | Coverage measured in a capsule leaves out the `ns_` proofs | A host floor would reject cards a capsule can do nothing about | Two floors: full (Verify) and capsule (Review); Observe raises both |
| G34 | A model skips an optional instruction | Review did not run the coverage step | The step is part of the one command Review must run (`gate.sh review`) |
| G35 | The merge can be textually clean and still leave a trunk that does not build (found by Observe) | Green PRs, red main | The board merges only on top of the trunk the commit was verified against; Observe retries a gate that died before believing it; GitHub's "require branch up to date" is the real fix and needs a status check. Since 0.9.13 the board honours that rule: when GitHub reports the pull request `BEHIND`, `ship.sh check` rebases, re-proves and pushes it before merging |
| G36 | Murmur lays tests out as `crates/<member>/tests/`, not `tests/` | The preset's path rules did not fit | `stack.sh` handles both; checked on a clone of Murmur: lint, proof lookup in `crates/murmur-cli/tests/`, red check |

## 9d. Round 5: what the platform closed, what it did not, and what the board changed

Version 0.3.0. Evidence and verdicts: `runtime-rust-sdlc-proof/test/REPORT.md`.

| Gap | Round 5 state |
|---|---|
| G9 (`produces` warnings for files that stay in the clone) | Still there, now five to eight lines on every command. The files are git-ignored scratch on purpose. Nexus has no way to say "attached, never committed" |
| G13, G19 (`needs` offers commands that falsely confirm a gate) | Closed by `unblock:` (hide `event` and `mv` on Route and Ship, put `restart` first). Seen on a real raised card |
| G14, G15, G17, G18 (re-plan a card after trunk moved: two commands, private-repo fetch, PR left open) | Closed by `nexus transit restart <card> Plan`, the private-repo fetch fix and Ship's `reverse` (it closes the PR). `board.sh replan` is gone |
| G16, G31 (squash merge leaves unpushed commits and `.profraw`: a clone is kept at Done) | The platform now releases the clone at Done (seen: `workspace-released`) |
| G27, G28 (no install form, no commit identity or co-author) | Closed by preset packages and the default `commit_identity`. `board.sh install`, `configure`, `board.conf` identity and the e-mail parameter are gone |
| G29, G30 (file-level hold, a clone made when the card enters, not when it starts) | `touch_lock` and `touches_from` replace Route's hold; `rebase_on_start` replaces its release rebase (dropped in 0.34.0, where Sync merges the trunk). Seen on real cards: the lock held two of three overlapping cards and released when the first was sent back |
| G24, G25, G26 (tool-github: `pr_view` 403, no identity, an abbreviated body) | `body_file` and `pr_edit` in 0.11.0 close G26; the pin is 0.11.0 and the rescue instructions use them |
| Review's judge model | New: `model:` per executor and a branch stage. `Review.careful` runs opus; Plan chooses, Route may raise, Nexus routes (`to_chosen`), and Verify's seal hash covers plan.md so the builder cannot pick its judge |

Found in the board and fixed in 0.3.0 (the number is the order they were found):

1. A capsule's report tool refuses a deliverable kind its manifest does not list: the new kinds `touch-list` and `plan` had to be added to the planner's and the builder's manifests.
2. Route's red check cannot tell a proof that fails because the program lacks the feature from one that can never pass (it asserts output the program never prints). Two ordinary cards blocked at Build on that. Plan now runs the real program first.
3. `to_chosen` needs the routing line alone on its own line; Review wrote it inside a sentence. The reviewer instruction says so, and a long gate command is started in the background because a capsule tool call ends near 60 seconds.
4. A merge queue refuses `gh pr merge --squash`. The board edits the body (co-author line), then queues the PR without a strategy. The repo needs "Allow auto-merge" on.
5. A PR GitHub keeps BLOCKED after its checks finished (unsigned commit, a required review) waited forever. Ship now raises a person after two such checks, with GitHub's reason. A merge refused only because a check is still running no longer counts as a refusal.
6. Transit's identity rewrite drops signatures, and the rescue capsule was told to reset to the pre-signing commit. The host signs the branch before it pushes (when the owner's git config signs), and the rescue keeps a HEAD whose tree equals the verified commit's.

7. Script stages had no concurrency limit; Route, Verify and Observe now have one (load 60 to 100 without).
8. Proof-only cards skip the lasting perf proofs: a board running cards side by side is never quiet, so they stalled BUSY.
9. Observe keeps one build folder per board and skips a card that a later Observe already covered; it no longer frees the clone.
10. Ship re-run after a merge opened a duplicate PR; Ship now finds the merged one first, and the check prefers it.
11. Murmur: capsules read `/usr/include` (C dependencies), keep long commands alive (`lifecycle.shell_grace_secs`, then
    `background-command`), start from a build cache Route seeds from its own host build and lint of the clone (large workspaces
    only: on logq a seeded target made spawned proofs fail with EACCES), and allow a 40 GiB work folder for the 16 GB seed.
12. Murmur: `stack.sh` runs the project's nextest classes (capsule class in capsules, isolation class on the host in a delegated
    scope) and the project's own test-class check on the host.

Open, for Nexus, Transit and Murmur: see the Round 5 report, "What the platform still lacks".

## 9e. Rounds 6 and 7: what the platform closed, what it did not

Versions 0.4.0 (Round 6, Nexus #241 to #250, mur 0.14.0) and 0.5.0 (Round 7, Nexus #251 to #258). Evidence: `runtime-rust-sdlc-proof/test/REPORT-round6.md` and `REPORT-round7.md`.

| Gap | State after Round 7 |
|---|---|
| G9 (`produces` warnings for files that stay in the clone) | Closed by `uncommitted_deliverables` (#251): the preset lists the 11 kinds with a reason; `doctor` lists them once; an unlisted kind still warns |
| Daemon without the toolchain environment | Closed by `start_command` and `nexus transit target provision` (#258): the daemon holds `RUSTUP_HOME`, `CARGO_HOME`, `RUSTUP_TOOLCHAIN`; a second `provision` changes nothing |
| A steer's `commit` committed any written file | Changed (#255): only `files` and `patch` are committed, never a `write` copy and never a git-ignored path (refused at load). Every proving card that committed a fixture now carries it as a `patch` |
| `prove --live` needed an installed board | Closed (#252): it installs into the run's copy, refuses before any canary with the exact `mur install -g` commands |
| A skipped Build chose the next track by default | The rule can name it (#256); the package states `track: standard` |
| Touch lock vs a skipped stage | Not closed for us (#253): a proof gap card takes the lock at Review, the first stage it does not skip; the planner still writes an empty `touch.txt` for it |
| A package parameter cannot fill a number | Open, for Nexus: placeholders in YAML are quoted strings, `mur` refuses a quoted `cgroup_cpu_percent`. The CPU figure (400 for Build and Review) is a plain number in the manifests |
| CPU per project | Lowered from 600 to 400 (logq: Build peak 3.9 cores, Review average 3.6); did not shorten the six card batch at `max_capsules` 2 (35m24s, 30m03s, 29m25s) |

## 9f. Rounds 8 and 9

Versions 0.6.0 (Round 8, Nexus `0e3ed13`, mur 0.15.0-dev) and 0.7.0. Evidence: `runtime-rust-sdlc-proof/test/REPORT-round8.md`.

| Subject | State |
|---|---|
| One package, two transports | Both manifest sets are installed by default and `transport` picks the one that runs; instructions are shared. Installed and active are separate choices: `install_set1_process`/`install_set2_http` (`conditional_files`) decide which sets are on the board, so switching `transport` adds and removes no file, and only the active set is pinned, doctored and login-checked. A `transport` naming a set left out is refused by `preset install` before anything is written. Two copies of each manifest can drift, so `check-manifests.sh`, in `preset-runtime-rust-sdlc.proving/` beside the package, compares them against the recorded differences |
| A package parameter cannot fill a number (open in 9e) | Closed by Nexus #260; CPU, memory and the Route deadline are parameters. Since 0.23.0 (nexus 0.5.0) the CPU and memory settings default to `auto`, worked out on each machine at install: no CPU cap, and memory as the host's total less `capacity.memory_reserve`, divided by `max_concurrent_capsules`. The Route deadline defaults to 3600 seconds |
| A capsule reports success although its gate failed (seen on the Murmur card) | `gate-result` deliverable with a required `Passed` heading. It is the weakest form that a post-condition allows: it asks for a line, cannot forbid one, and reads a file the model attaches. A check Nexus runs itself would be stronger |
| A Verify refusal does not return to Build by itself | Open. In round 8 a person put the findings into the card and moved it |
| A clone of a project whose trunk is not the default branch | Tracks one branch only: `rs_fetch_trunk` fetches the trunk with an explicit refspec |
| Branch names repeat when a card id is reused | `rs_merged_pr` accepts a merged pull request only into the trunk with a head this clone produced |
| `ready` does not check what the host needs to build the project | Open, for Nexus: a preset-named host check. The test kit has the script such a check would run |
| Observe skips the timing proofs | Left as is, for the owner to decide |

## 9g. 0.8.0: fewer tests, less often

The principles come from Murmur's own pipeline. Where they live and why:

| Principle | Where | Enforced by |
|---|---|---|
| Full suite only in CI | `full_suite: ci`; Ship waits for the checks | script |
| CI failures the change can have caused go to a fix stage | `rs_ci_failed` moves the card to Build, three attempts. One the change cannot have caused, or with no sign of the code, gets one re-run and then the owner (0.29.0) | script |
| Affected tests, one definition, from the diff | `stack_affected`, `.config/rsdlc-cross-tests` | script |
| A scenario is not a test | `check::` proofs | script accepts it; Plan's instructions make it the default |
| A new test fails without the change | the red check and `mutate.sh`; no `keep` claim adds a test | script; unit tests by Review's audit |
| It names the regression | `guards:` lines | script checks the line exists, Review whether it is true |
| One test per behaviour, and the other authoring rules | planner and reviewer instructions | model judgement only |
| Record tests added and removed | pull request body, verdict | script |

Choices: the checks are sealed and run on the host with the owner's rights, as tests already do. The default of `full_suite` stays `local`, because a project without CI would otherwise merge untested. Telling a code failure from a runner failure is a pattern over the log, and errs towards a person.

A move from Ship back to Build runs Ship's `reverse`, which normally closes the pull request; the CI path marks its move so the pull request stays and receives the fix.

Open: that move from inside Ship's check has only run against a stand-in for `nexus`. No guard on how long the affected set takes for a large change.

## 9a. What testing found in the first design

Each is fixed in 0.1.0, and each is evidence the board was tested for real, not read.

1. Host scripts shared one Cargo target dir across clones; the binary under test was overwritten by another clone's build, and Ship's gate failed on code that was correct. Fixed: a target dir per clone.
2. Plan's and Review's files are protected from Build, so an unformatted proof could not be fixed by anyone but its owner. A card deadlocked at Build. Fixed: both stages run the formatter, and Route refuses Plan's unformatted files before any build tokens are spent.
3. The scripts copied into a clone assumed the branch `main`; Review reported it. Fixed: Route writes `.transit/env.sh`.
4. `git push --force-with-lease` with no expected value refuses every rebased push from a single-branch clone, and the clone then looked up to date. Fixed: a lease on what origin holds, and a check that compares the clone with origin.
5. A flaky shared test helper (my own fixture's) was caught by Review by repeating the proofs; only Plan may change it, so Review reported `blocked` and the card went back to Plan with a log note.
6. Two cards built on the same trunk conflicted when the first merged. Ship's check noticed and raised a note; the recovery is a re-plan on the new trunk.

## 10. Add back when

- A separate design stage: when a card class needs three competing designs (MAP's Design). Add it as a `fan_out` before Plan.
- Mutation testing of the code (not just the proofs): when proofs pass without catching real bugs. `cargo-mutants` fits `stack.sh`.
- A frontier-model retry: when the second Build round keeps failing. Add a `branch` stage with two Build tracks.
- Auto-merge: when the owner trusts the evidence. Ship can merge standard cards.

## 9h. 0.8.1: a card that merges must have an effect

Round 10 card 4 merged and did nothing. Each defect had a hole the board left open, and each fix closes one:

| Hole | Fix | Where |
|---|---|---|
| The claims covered an easier case than the one reported | `## Request` (sentence by sentence) in the verdict, `## Other paths` in the plan; Review may send the card to Plan | reviewer.md, planner.md, preset.yaml `to_chosen` |
| A check passed against a program that prints nothing | the check is run against stubs at Route; a pass is `vacuous` | `stack_check_silent`, mutate.sh |
| A proof skipped itself in the capsule and counted as green | `[SKIP …]` makes a pass `NONE` | `stack_proof` |
| Review could only blame the code | `Track: Build` or `Track: Plan` on rejection | preset.yaml |
| A token without Actions access showed up as a CI check that said nothing | `preflight.sh` before the daemon starts | board.sh |
| A trunk move in unrelated files forced a re-push and a new 15 minute CI run | re-prove only when the files overlap | `rs_trunk_overlap` |

Trade-offs, stated plainly. (1) With `to_chosen` Nexus allows no `max_rounds`, so the loop is bounded by the stage `max_visits` (Build 6, Plan 5) and not by a count of Review rejections; a card that bounces between Review and Plan stops at Plan's 5. (2) Two cards that change different files are no longer re-proved together at merge; the pull request's CI runs the whole suite on the card's own head, and a semantic clash between disjoint files is not seen until Observe or the next card. (3) The vacuous probe cannot judge a check that reads only files; it reports UNUSED and does not refuse. (4) No `reproduce` field on the card was added: a host-run `ns_` proof already fails on trunk and passes after the change, and round 10's gap was a planner that claimed a weaker case, which `## Request` and `## Other paths` address. Revisit if round 11 shows a card whose reported case no proof can run.

## 9i. 0.8.2: what round 11 found in 0.8.1

| Finding | Fix | Where |
|---|---|---|
| P1: after Review sent a card to Plan, Route counted Build's code commit as Plan's and stalled | a re-Route judges only `plan(<id>):` / `Plan:` commits, and names a protected file changed by any other commit | `rs_plan_stray`, `rs_outside_plan_protected`, route.sh |
| P2: a contract-change card left an existing test that asserted the old behaviour | `## Contradicted tests`, required at Route for that kind | planner.md, route.sh |
| P3: a `keep` proof that cannot run in a capsule was not named `ns_` | `## Ran here` with a PASS line per `keep` proof, checked at Route | `rs_unran_keeps`, planner.md |
| P4: the pull request listed removed non-test code as changed tests | test regions by brace matching | `rs_test_regions` |
| P5: `evidence/` and `seals/` made `preset verify` report 29 extra files | run data in `.nexus/transit-run/` | `rs_data` |

Why a subject and not a recorded head for P1. Nexus gives a script no record of which stage made which commit, and the steered canary harness cannot record a second Route confirmation, so a head recorded at the first Route could not be exercised by a canary. The subject rule can. Its price is stated in the CHANGELOG: it trusts a label that Plan's instructions require, and the label is kept honest only by the protected-file guard (a non-Plan commit cannot change a contract or proof), Verify's seal check and the red check. A Plan commit with another subject that changes only code is not caught at Route.

Why P3 rests on Plan's word. The host runs Route and Verify outside a capsule, so it cannot reproduce the capsule's limits. The check makes Plan do the run in the capsule it is in and say so; a false PASS line is the open gap, and the first Build or Review run catches it, as before.

Not done, a candidate for the next version: P6, a Route refusal returns the card to Plan with the refusal as a note (today the card stalls at Route and a person moves it).

## 9j. 0.8.4: a refusal goes back to the stage that can fix it (P6, by configuration)

Round 11 (one card) and round 12 (three cards) each ended with Route refusing a plan and the card stalling at Route for a person. Nexus already routes a script's exit 99 through `rejected: { return_to, max_rounds }` (docs `preset.md`, "Script stages": exit 99 returns the card to an earlier stage carrying the end of the output as a note). Nothing new was added to Nexus; the preset now uses it.

- Route's `rejected` exit returns to Plan with `max_rounds: 2`; Verify's returns to Build with `max_rounds: 2`.
- `refuse` (Route) and `fail` (Verify) exit 99 and print the reason on the first line, the full text after it. `broke` exits 1 for the script's own failure (cannot prepare the vendor folder, cannot add a child card, rebase conflict, host too busy, coverage not measured): no stage can fix those by rewriting, so the card stalls.
- planner.md tells Plan what to do with a returned Route note: fix exactly what it names, commit `plan(<id>):`.

Trade-offs. Two returns is a guess: round 12 shows Plan's output varies run to run, so one return may be too few and three wastes money on a plan that cannot pass; round 13 measures it. A refusal that is a real contradiction now costs up to two more Plan runs before a person sees it; the cap reason starts `max_rounds:`. Verify's rebase conflict stays a stall because it is not Build's mistake.

## 9k. 0.8.5: a test that passed on trunk must still pass where the card points

Round 13, card 10: the request allowed the tests to pass or to say why not, Plan wrote a proof that accepted either, and the merged change made five passing tests fail in a checkout under `/tmp`. The gate and CI never run there.

`regress.sh` runs at Verify after the remove-the-code check. The tests it runs are chosen by the diff and the claims (unit tests of touched modules, touched test files, claimed test files), not by Plan's thresholds. Both sides run with plain `cargo test` in a fresh copy of the tree with `--target-dir`, so a test sees no build folder the situation does not have. The copies and both target folders are in one folder per clone, removed when `regress.sh`, or the Guard that started it, ends (section 0.18.0). A test that fails only on the result is run again before it counts. A refusal exits 99 and returns the card to Build.

What it depends on, and so where it is weak: the **situation comes from Plan**, as `situation()` in `checks.sh`. Nothing else in a contract records an environment in a form a script can reuse, and a card field would be new machinery. If Plan does not write the function, nothing is compared and the log says so. Route does not require it: a required function that is usually `"$@"` would be one more format to flake on. It also compares only the files the change or a claim touches; a regression in another module is CI's to find.

Also in 0.8.5: Plan may add lines to the files `STACK_APPEND_RE` names (the test class list). The project's CI wants a new test listed there, so refusing the addition set the repository's rule against the board's.

## 9l. 0.9.0: Route stops judging; the outcome is run

By round 14 most returns and stalls came from Route's rules about the form of Plan's work, not from defects. Route was judging a plan before there was anything to run. 0.9.0 moves the judgement after Build, to a stage that runs the result.

```
            ┌──────── no clean rebase (3) ────┐
            ▼                                 │
Intake ─▶ Plan ─────────────────────▶ Route (script: rebase, split, track, hash)
            ▲                                 │
            │                                 ▼
            │              ┌──────────▶ Build (capsule)
            │              │                  │
            │              │                  ▼
            ├─── contract ──┼─── code ─────── Review (capsule: reviews the diff) ─▶ Host (person)
            │              │                  │                                 │
            │              │                  ▼                                 │
            │              ├─── refused (2) ─ Guard (script: hash, tests) ◀─────────┘
            │              │                  │
            │              │                  ▼
            └─── criterion ─┴─── failed ───── Verify (capsule: runs main and result) ── needs a person ─▶ stall
                                              │
                                              ▼
                                      Ship ─▶ Observe ─▶ Done
```

Who catches what Route used to:

| Route until 0.8.5 | Since 0.9.0 |
|---|---|
| A proof that cannot fail (red check) | Verify writes its own check and needs main and result to differ |
| A weakened or removed existing test | Review; Guard only when the test now fails |
| Plan changed code it does not own | Review |
| Format and lint | Build's gate, Review's gate, CI |
| `Ran here` (a keep proof run in the capsule) | nothing: Plan writes no proofs |
| `Contradicted tests` on a contract change | Review and CI |
| A contract changed after sealing | Guard's hash |

Decisions:

- **Guard runs the comparison on every card**, not only when Plan names a situation, because no other script now stands between Build and a merge except CI.
- **Verify gets a folder, not the clone.** Guard writes plain copies of both trees (no history), the programs and the contract. The capsule has no `git` or `diff` and a briefing without notes or earlier deliverables. It can still read both trees and compare them, and its grant covers every card's bundle. Real blindness would need Murmur to grant one card's folder only.
- **Verify's loop is capped by `max_visits: 3`**: Nexus takes no `max_rounds` on a `to_chosen` exit. A CI return also uses a visit.
- **Two checks are now a model's judgement where a script refused before** (a weakened test that still passes; a change with no effect). Round 15 plants both and says whether they are caught.

## 0.9.4: what round 15 left open

The graph and its edges are unchanged. No new stage, outcome edge, card field or Nexus capability.

| Gap | Where it is closed | The other way, and why not |
|---|---|---|
| A check that runs only the named situation passes a change that breaks its neighbour | Guard repeats the comparison per variation (`variations.sh`); Verify repeats its own checks | Asking Plan to name more situations: it cannot know which ones a change that does not exist yet will break |
| A capsule runs another clone's binary from the seeded build cache, before any script of the board runs in it | Route drops the workspace crates' fingerprints before `mur build-cache add` | A hook that touches the sources in the capsule: Murmur's hooks are components, and no manifest setting runs a command before a capsule's first one |
| A merge conflict at Guard stalls the card | Guard commits the rebase with its markers and refuses to Build, on the exit it has | `return_to: Route`: a script stage has one return, so every Guard refusal would pass Route again, which hashes the files as they then are, a tampered contract included |
| Two cards write the same changelog | The changelog is in no card's declared paths, and a rebase keeps both entries (0.20.0, below) | `CHANGELOG.md` in every card's declared paths, so `touch_lock` orders them: one card at a time from Build to the merge |

Cost of the fourth: the second of two cards that run side by side is rebased and proved once more before it merges.

## 0.9.12: effort and thinking per stage

Superseded by 0.24.0: medium effort, and a better model where a stage needs more. Kept as the record of the first values.

The rule: a stage or track that names a `model` in `preset.yaml` also states `effort` and `thinking`. Such a stage takes neither from its manifest, and the manifests set neither, so the value a stage runs at is always the one written beside its model.

| Stage or track | Model | Effort | Thinking | Why |
|---|---|---|---|---|
| Plan | `claude-sonnet-5-5` | `high` | `enabled` | It writes the contract and the proofs every later stage is judged by |
| Build | `claude-sonnet-5-5` | `medium` | `enabled` | It works inside a contract it cannot edit and a gate it must pass, and Review, Guard and Verify check it |
| Review.standard | `claude-sonnet-5-5` | `high` | `enabled` | A review stage |
| Review.careful | `claude-opus-5-5` | `xhigh` | `enabled` | The track exists to catch what the standard review misses |
| Verify | `claude-sonnet-5-5` | `high` | `enabled` | It judges the outcome without seeing the diff |
| Ship.rescue | `claude-haiku-5-5` | `low` | `enabled` | A mechanical step: push, open a pull request, attach its URL |

The reasoning: mechanical work gets low effort. Build gets medium because what it may do is fenced: the contract is sealed, the gate must pass, and three later stages check the result. Planning and judging get high, and the careful review track, whose only reason to exist is to catch what the standard one misses, gets xhigh.

The thinking constraint: `murmur/driver-claude-code` 0.15.0 lists none of the three model ids, so its top-level `inference_settings` decides, and it declares `thinking: [enabled]` only. `murmur/driver-anthropic` 0.26.0 lists all three, and takes `enabled` for each. One `preset.yaml` serves both manifest sets, so `enabled` is the only value both take. The drivers were moved to these releases, the first to declare the values; they need a `mur` that serves `murmur:driver` 0.7.0.

What a later round should measure:

- Tokens per stage from `nexus transit cost`, against the same cards on 0.9.11.
- Whether Build at medium needs more rounds: returns from Review, Guard or Verify per card, against 0.9.11.

## 0.9.13: pull requests on a repository that requires up-to-date branches

`ship.sh check` rebases a waiting pull request when the trunk changed a file the card also changes (`rs_trunk_overlap`). A trunk move in other files was left alone, because a rebase there only costs a CI run. A repository whose branch protection requires branches to be up to date refuses that merge: GitHub reports the pull request's `mergeStateStatus` as `BEHIND`. Before 0.9.13 Ship counted the refusal as an owner problem, posted "WAITING FOR THE OWNER" and stalled the card on the third refusal, and nothing rebased the pull request.

| Function in `scripts/lib.sh` | What it does |
|---|---|
| `rs_pr_behind <pr>` | True when GitHub reports the pull request `BEHIND`; false otherwise, also when `gh` fails |
| `rs_rebase_wanted <pr>` | True when `rs_trunk_overlap` or `rs_pr_behind` |
| `rs_merge_pr <pr>` | Refuses with `trunk moved and <trunk> requires an up-to-date branch: …` before `gh pr merge` when the branch is not on the trunk and the pull request is `BEHIND` |
| `rs_release_note_block` | The `release-note` block Guard appends to the body; moved out of `guard.sh` unchanged |
| `rs_job_log <job id>` | A failed job's log with its colour codes removed, for `rs_ci_log` |

`ship_check` asks `rs_rebase_wanted` instead of `rs_trunk_overlap`, so a `BEHIND` pull request takes the existing path: rebase, re-prove with the seal check, `gate.sh host` and `regress.sh`, push through `rs_push_branch`, which signs off the rebased commits again. The refusal text starts with `trunk moved`, so it is never counted as an owner problem. A repository without the rule never reports `BEHIND`, so it still costs no rebase.

The board does not use `gh pr update-branch`: a server-side update skips the re-proof and drops GPG signatures.

The live proof found a second gap. `rs_ci_log` read each failed job's log with `gh api …/logs`. A `gh` that has `--allow-escape-sequences` refuses to print a body holding terminal escape sequences without that flag, and a cargo test log on GitHub holds colour codes. The log came back empty, nothing matched `STACK_CI_CODE_FAILURE`, and Ship reran the job once and then stopped for a person instead of sending the card back to Build. `rs_job_log` now passes the flag, falls back to the plain call for an older `gh`, and strips the escape sequences before the match.

## 0.12.0: the scripts reach GitHub without `gh`

Until 0.11.0 the host scripts called `gh` and `git push`, so every host needed `gh`, its login and a git credential, beside the token the shipper capsule already had. A board on a second machine failed at Ship until someone logged in there, and the two logins could hold different permissions. The scripts now make the calls the shipper makes, through `murmur/tool-github` in a capsule of their own, with the one token in mur's credentials. This replaces every `gh` and host push the sections above describe.

| Decision | Why |
|---|---|
| A script capsule (`murmur/capsule-tool-calls`), not a model | The calls are known. A run costs no tokens and about three seconds |
| Its own manifest, `capsules/github/`, with `allow_merge` from the parameter | The scripts merge, close and delete; the shipper's manifests still may not merge. A model never gets those grants |
| Commits travel through a bare repository in a work folder | The capsule writes loose objects and refs where it works; in the clone that would change what Review and Guard check |
| A push names the commit the branch must hold (`expected_remote_sha`), a merge the head it was verified at (`expected_head_sha`) | Either is refused by GitHub when somebody else moved the branch in between |
| Commits are pushed unsigned | The tool refuses a `gpgsig` header. `lib.sh` turns `commit.gpgsign` off for its git commands, and `rs_sign_branch` makes a signed commit again |
| Nexus's own fetch stays on the host's git | It is Nexus that fetches the trunk when a card starts. On a private repository the host needs a read-only credential for it, which preflight checks |

| Function | What it does |
|---|---|
| `rs_gh`, `rs_gh_ask` (`scripts/github.sh`) | Run a list of tool calls and print the result; on a failure one line with GitHub's or mur's words, exit 1 |
| `rs_fetch_trunk`, `rs_push_branch`, `rs_merged_pr` (`scripts/lib.sh`) | Move commits through the work folder. `rs_fetch_trunk` uses plain git when origin is on this machine, as in the proving canaries |
| `rs_pr_load`, `rs_pr_need`, `rs_pr_forget` | One `pr_view` is six requests, so a check reads a pull request once and shares the copy until the board changes it |
| `rs_ci_load`, `rs_ci_state` | Check runs and commit statuses, with the Actions runs when there are none, when the token may not read check runs, or at 30 check runs or more. `unknown` when the statuses cannot be read, the check runs fail for any other reason, or the Actions runs cannot all be read. Not seen: a check run from another app than GitHub Actions when check runs are refused or after the first 30, and a status after the first 100 |
| `rs_merge_pr` | The refusals of 0.9.13 in the same order, then `pr_merge`, then `pr_enqueue` when GitHub names its merge queue |

Three things changed with the route. GitHub writes the subject of the squash commit, because the tool takes a message and no subject. A reverse that fails now stops the move and shows the reason, where it used to leave the pull request open in silence; the next reverse still deletes a branch whose pull request is closed already. Route and Guard stop when the trunk cannot be fetched, where they used to go on with the trunk they had.

## 0.16.0: a check Verify cannot make does not stall a card

A contract held a `keep` criterion that ran the whole test suite. 14 of its tests start `git`, which the Verify capsule does not have, so it failed on trunk and on the result alike, and the rule "a keep criterion passes only when main and result both meet it" blocked a correct change. Other contracts asked for `node` and `npm`. Plan knew only that Verify has no diff and no `git`, and its own capsule has both, so a check that worked for Plan could still fail there.

| Text | What it now says |
|---|---|
| `planner.md` | What Verify has and lacks, program by program. Run each `keep` criterion on trunk first, in a plain copy without history. With `full_suite=ci`, no criterion runs the whole suite |
| `verifier.md` | A `keep` criterion that fails the same way on both sides is `NOTE`, does not block, and gets a `**Noted:**` line. Never for a `new` criterion or for a check that did not run, and never when no criterion is PASS |
| Both, and Verify's `stage_intent` | A criterion nobody can observe is rejected with `Track: Plan`. `blocked` is for what a person must provide |

Verify gets no new program, grant or file: `git` and `diff` would invite it to compare the two trees, which it must not do. The program list in `planner.md` repeats the verifier manifests, and a test compares the two.

Known limit: a `keep` criterion that fails on trunk can hide a second break behind the first failure. That is why the note is in the pull request, where a person sees which criterion showed nothing about the change.

## 0.16.0: contracts stay on the board

Until 0.15.0 Plan committed the contract as `contracts/<slug>.md`, so every pull request carried one file about the board's own process. A project whose `.gitignore` lists `contracts/` could not run a card: Plan's commit failed and Route, Guard and Verify found no criteria. Now the contract is a file of the board, and the tests are what the project keeps.

| Decision | Why |
|---|---|
| One fixed path, `.transit/contract.md` (`RS_CONTRACT` in `scripts/lib.sh`) | A clone holds one card, so a name per card only has to be searched for. Git ignores `.transit/` in every clone |
| The seal is a line in the card's manifest, beside those of `plan.md` and Plan's tests | `rs_verify_seal` already checks each line at Guard, and in Ship after a rebase. An edited and a deleted contract are refused with no new code |
| Route and Guard look for contracts commit by commit (`rs_committed_contracts`) | The whole branch is pushed, so a contract that a later commit deletes is still on the remote. Merge commits are read against all their parents, so the trunk's own files do not count |
| Under `contracts/` only a file with criteria rows counts; elsewhere only the card's own contract | A project may use a folder of that name for something else |
| A missing contract returns the card to Plan instead of stalling it | Plan can fix it without a person |
| Observe keeps only the contracts of merged cards | A contract of a card that was dropped says nothing about the trunk |
| Plan reads them from `<verify_dir>/contracts/<board>/` through a read grant, with `lib.sh contracts` | No script runs in a clone before Plan, so nothing can put them there for it. `board.sh start` makes the folder. No other capsule has the grant: Verify must judge by this card's contract alone |
| Plan commits a test for each lasting `keep` criterion, or says why it cannot (`## Kept by tests` in `plan.md`) | The contract is not merged, so only a test still holds the behaviour when the card is done. Review checks the list |

Known limits:

- The pull request text and the squash message still show Verify's criteria table.
- A Plan capsule can read the kept contracts of every board that shares its `verify_dir`.
- A clone that is rebuilt loses `.transit/`, and the contract with it, so its card restarts at Plan.

## 0.17.0: commits name the card ID, pull requests name no card

A card's number starts at 1 on every board, and GitHub reads `#1` as issue 1 of the repository. So nothing the board writes to GitHub holds `#<card number>`.

| What | Form | Written by |
|---|---|---|
| Pull request title | `<commit type>: <card title>` | ship.sh; the shipper capsule when the host's calls fail |
| Commit subject | `<commit type>(<last 8 characters of the card ID>): <card title>` | Build |
| Plan's commit subject | `plan(<last 8 characters of the card ID>): <card title>` | Plan |
| Body and merge message | no `#<number>` | `rs_unlink_numbers` (lib.sh), run by ship.sh before anything is sent |

The last 8 characters, because an ID starts with a timestamp. A briefing gives a capsule the card's number and not its ID, so Plan and Build read the ID from their branch, `transit/<card id>`. A card's pull request is found by that branch, never by its title.

Known limits. A capsule may still write another subject: no script rewrites or refuses it. GitHub ends a squash commit's subject with the pull request's own number. A `#12` in a card's title stays in the title and the subjects.

## 0.18.0: no build output left behind

A Verify capsule builds in folders such as `/tmp/tgt-main`. Its `/tmp` is the `tmp/` folder of its session's records on the host, and nothing removed that. The regression comparison kept three target folders per clone for ever. Together they filled a disk.

| Decision | Why |
|---|---|
| Nexus removes Verify's build output, through the stage key `remove_build_output` | Only Nexus knows where a session's records are and when the run has ended, also after a deadline or a restart. A capsule that is stopped cleans nothing |
| A folder counts as build output when it holds `CACHEDIR.TAG`, `.rustc_info.json` or `.cargo-lock` | Cargo writes `CACHEDIR.TAG` only into a target folder it made itself, so one marker is not enough |
| `rs_regress_own` in `scripts/lib.sh` has the script that starts first remove the comparison's folder | Guard builds the programs for Verify in the same target folders after `regress.sh` is done. In Ship, `regress.sh` starts first and cleans up itself |
| After a stop, the folder is renamed and a job in a process group of its own removes it | Nexus kills the script's group 5 seconds after the stop, and a large folder takes longer than that |
| What is reused stays: the README lists it | Removing it would make each card compile every dependency again |

Known limits:

- When a child of the script ignores SIGTERM for 5 seconds, the script is killed before it can clean up. The next comparison of that clone removes the folder, or Observe does after 7 days.
- A card stopped with `nexus transit stop`, or moved while Verify runs, keeps the target folders of its work folder until Verify runs again, because another run may be using them. Those of its session go.

## 0.19.0: a stage keeps its conversation

The manifests did not set `lifecycle.conversation`, and Murmur's default is `stateless`. On `transport: process` `mur` then saves no conversation, so a retry a minute after a stall had nothing to continue.

| Decision | Why |
|---|---|
| All five capsules of both sets are `threaded` | A stalled run has read the code and tried things. A retry that continues it does not pay for that twice. `nexus transit resume` needed the setting too, until 0.27.0 ran every stage as a team, which resume does not reopen |
| Review stays independent of Build | Nexus gives each card its own conversation at each stage, so Review never sees Build's. The tracks `standard` and `careful` have separate conversations as well |
| Review compares commits, and Verify copies and runs everything again | A card that comes back to a stage continues that stage's conversation, and what a judge saw of an earlier commit says nothing about this one |

Known limits:

- A later visit sends the earlier turns again, so it uses more input tokens than a first one.
- A run killed with SIGKILL, or one that failed before any output, leaves no conversation. Its retry runs the stage from the start and says so.
- On `set1-process`, Claude Code holds the conversation and `mur` only its session id. When Claude Code has lost it, the run fails with `E-RUN-036`, and so does every later retry and rerun. Delete the `harness-session.json` the error names, then `nexus transit retry <n>`, which runs the stage from the start.

## 0.20.0: a changelog holds no card back

Every card adds to the changelog, so a lock on it made the board run one card at a time. Two added entries are no conflict a person has to judge: both stay. `changelog_files` (`RSDLC_CHANGELOG_FILES` in `scripts/board.conf`) names the files this holds for.

| Decision | Why |
|---|---|
| The scripts join a changelog themselves: `rs_rebase` merges the two whole changes before the rebase, and `rs_changelog_keep` puts that text in the last commit after it | Git's `union` driver alone mixes two version sections that share lines, and keeps both wordings of an entry the card reworded in a later commit |
| `union` is set in the clone's `.git/info/attributes`, and only Nexus's rebase before Build relies on it | No script of the board runs in that rebase. Nexus refuses a clone with a merge driver in its git config, and the project's own `.gitattributes` is not the board's to change |
| During a script's rebase only the files whose two changes can be joined have `union` | A changelog line one side edited or removed then conflicts as in any other file. So does a changelog the card renamed, or one that is not text |
| GitHub never merges two changelogs | `rs_trunk_overlap` is true when both changed the file, so the check rebases and proves first, and the joined text is in the commit that is proved |
| Deeper headings go before shallower ones, trunk's before the card's | An entry then stays under the heading it was written under, also when one side added a version section and the other an entry to the section above it |

Known limits:

- The second card to merge is proved once more: the seal, the gate and the regression comparison.
- A merge without a conflict is left as git makes it. When trunk renames the heading a card added its entry under, the entry is in the renamed section.
- When trunk and the card each add several of the same new headings, the headings after the first stand twice, each with its own side's entries.
- The rebase before Build keeps both sides of every changelog conflict: two version sections may be mixed, a removed line may come back, and a line both sides edited stands in both wordings. `builder.md` tells Build to check its own entry.
- A clone Nexus makes again has no attributes until the next script stage, so a changelog conflict before Build stalls that card.

## 0.24.0: medium effort, and a better model where a stage needs more

| Stage or track | Model | Effort | Thinking | Was | Why |
|---|---|---|---|---|---|
| Plan | `claude-opus-5-5` | `medium` | `enabled` | `claude-sonnet-5-5`, `high` | It writes the contract and the proofs every later stage is judged by: it needs more, so it gets the better model |
| Build | `claude-sonnet-5-5` | `high` | `enabled` | `claude-sonnet-5-5`, `medium` | It writes the code: the one stage a step above the normal effort, on the same model |
| Review.standard | `claude-sonnet-5-5` | `medium` | `enabled` | `claude-sonnet-5-5`, `high` | A review stage, at the normal effort |
| Review.careful | `claude-opus-5-5` | `medium` | `enabled` | `claude-opus-5-5`, `xhigh` | It catches what the standard review misses through its model, at the same effort |
| Verify | `claude-sonnet-5-5` | `medium` | `enabled` | `claude-sonnet-5-5`, `high` | It judges the outcome without seeing the diff, at the normal effort |
| Ship.rescue | `claude-haiku-5-5` | `medium` | `enabled` | `claude-haiku-5-5`, `low` | A mechanical step on the smallest model, at the normal effort |

The reasoning: medium is the board's normal effort. Where a stage needs more, it gets a better model rather than `xhigh`. Plan and Review.careful run `claude-opus-5-5`. Build is the one stage above medium, at `high`, on the same model as before. Review.careful now differs from Review.standard by its model only. Thinking stays `enabled` on all six, for the reason section 0.9.12 gives: it is the only value both manifest sets' drivers take for these models. The manifests still set neither effort nor thinking, so the values a stage runs at are the ones in this table. Since 0.27.0 the values are in each stage's `roster.yaml`, and the manifests hold them as defaults; the table holds.

What a later round should measure:

- Tokens per stage with `nexus transit cost --by stage,track,model`, against the same cards on 0.23.0.
- Returns to Plan and to Build per card, against 0.23.0.

## 0.26.0: no criterion passes without running what it claims

A card asked for a `node` test. Verify has no `node`, so Plan wrote the criterion as `grep -c '<!--' tests/llms.test.mjs` prints `1`. The grep differed between main and the result, Verify passed it, and nothing had run the test. 0.16.0 had told Plan to leave such a check to CI and say so in `plan.md`, but nothing held the card to that: the merge did not wait for the check unless `full_suite` was `ci`, and then for every check at once, with nothing tying a check to a criterion.

| Decision | Why |
|---|---|
| `ci` is a kind of criterion, with its own cell: ``ci: check `<name>` shows `<text>` `` | A sentence in `plan.md` is read by nobody who acts on it. A row in the contract is read by Route, Verify, Ship and the pull request body, and a script can parse the cell |
| The check must also print a line, not only succeed | A check can succeed without running the test: a glob that matches nothing, a filter that selects nothing, a skipped step. A line the runner prints only for that test shows it ran. The name in a pass line also shows it passed |
| Route refuses a check no file under `.github/workflows/` names | Plan can name a check that does not exist; Ship would then wait for nothing. Route can find that before Build starts. Only the name before ` (` is looked for, because a matrix job's name carries its values |
| Ship proves each `ci` row on the head commit, and keeps the proof in `.nexus/transit-run/seals/<card>.ci.proven` | The merge needs the proof for the commit it merges, and a rebase or a CI fix makes a new one. The marker keeps the check from reading the log again every two minutes |
| It is done whatever `full_suite` is | `full_suite=local` says who runs the whole suite, not who runs a test only CI can |
| A pull request a person merged before the proof still stops at Ship | The board cannot undo a merge, but it can refuse to call the card done. A failure then goes to a person, not to Build: there is no open pull request to fix |
| Verify gives the outcome `CI` and does not stand in | A search of the source shows what is written, not what runs. A Verify that passes it gives the merge a proof it does not have |
| Verify rejects a source search for behaviour with `Track: Plan` | It is the criterion that is wrong, not the code |

This reverses 0.16.0's "Do not make it `host` for that reason". Then, a check Verify could not make was left to CI in a note, and `host` was kept for what no capsule can observe. Now a check that needs a program no capsule has is `ci` when CI runs it, and `host` when nothing does, because a person running it is better than nobody.

Known limits:

- A check is found by its job's name. Two workflows with jobs of the same name are one check to the board; the newest run's job is the one read.
- The line is looked for in the last 5000 lines of the job's log.
- The proof reads GitHub Actions only. A check another CI service reports, as a commit status, cannot prove a `ci` criterion.

## 0.27.0: every model stage is a team of one

nexus 0.6.0 removed the single capsule stage: a model stage binds a roster folder, and `mur run --roster` runs it. The board's six model stages and tracks each bind a roster of one member.

| Decision | Why |
|---|---|
| One roster per stage or track: `plan`, `build`, `review-standard`, `review-careful`, `verify`, `ship-rescue` | The two reviews share the reviewer capsule but not its model. One folder per address keeps each address's settings in one file, as `preset.yaml` did |
| The member's `source:` is `../../capsules/<transport>/<role>`, with the `transport` parameter in its path | The transport chooses the manifest set, as it did in `preset.yaml`. Install fills it in, so the installed rosters name one set |
| `model`, `effort` and `thinking` on the member, and the same values as defaults in the manifest's `inference` | `roster.yaml` is where a project tunes a stage; the manifest's defaults are what the capsule runs with outside this board. The values are the 0.24.0 table |
| `instructions.md` in each capsule folder, the same in both sets | mur reads a capsule's instructions from its folder, so `system_prompt_file` and the shared `capsules/instructions/` go. `preset-runtime-rust-sdlc.proving/check-manifests.sh` fails when the sets' texts differ |
| `transport` is a `select` | Only two values were ever valid; a select names them when one is wrong |
| The package is renamed `preset-runtime-rust-sdlc` | The library's package names say what a folder is. nexus records the package name in `.preset-install.json` and refuses another package over it, so the CHANGELOG gives the steps to move |

Known limits:

- `nexus transit resume` no longer reopens a stage: `mur run --roster` takes no `--resume`. `nexus transit retry` continues the lead's conversation, as before.
- A raised memory limit runs from a launch copy of the roster under the system temp folder, which links each member's files. A manifest that names a file outside its own folder by a relative path would not find it there; none of this board's does.

## 0.29.0: a failure the change did not cause waits for the owner

Any log that showed a failing test sent the card to Build, also when the change could not affect that test: a card that adds one test file to `murmur-cli` cannot break `capsule-runtime`, which does not depend on it. Build then had nothing to fix, a fix attempt was used, and the owner, who could rerun the job or merge, was not asked.

| Decision | Why |
|---|---|
| Ship judges by failing item, from the logs of all failed jobs of all failed runs | The first failed run can hide a second one the change did break. The judgement holds only when every failing item is known |
| Reach is by crate: the touch list, the diff, and every workspace package that depends on them, from `cargo metadata` | Cargo states these dependencies, so a script can decide with no model. The touch list counts beside the diff because it says what the card meant to change |
| A changed line of `.config/nextest.toml` or `.config/test-classes.tsv` reaches only the packages it names | Every card that adds a test adds a line there. Counting them as part of every build would make every such card related to everything |
| Files that are part of every build, such as `Cargo.lock`, make the reach unknown | They can break any crate |
| The trunk commit's own CI is asked only for items the reach did not settle | It costs calls and log downloads, and most unrelated failures are settled without it |
| Any doubt is related | A needless round in Build costs money. A related failure called unrelated asks the owner to merge a broken change |
| One rerun first, sharing `<card>.ci.rerun` with the runner failures | Most such failures are flaky tests, and a pass needs nobody |
| Then the owner, and the check exits 2 | nexus already keeps the card at Ship and lists it in `needs` after three failed checks. No setting or field of `preset.yaml` is needed |
| `seals/<card>.ci.owner` holds the commit, the failed job ids and the reason | The check comes back every two minutes. GitHub gives a rerun new job ids, so the same ids mean the owner has this failure already: no line, no log read |
| A cut log that shows a compile error or a format difference is in doubt, and so is a cut log with no sign of the code beside a job that has one | cargo-nextest and cargo test count their failures, so a missing one shows. Nothing counts the others. Sending every cut log to Build would leave the rule without use in a large workspace, whose logs are nearly all cut |
| `.transit/ci-failure.log` of a waiting failure goes with its marker: when CI passes, a rebase pushes a new head, the failure turns out related, or Ship runs again. A merge removes the log only | A later send-back would hand Build a failure that is over. The marker stays after a merge, so a check that runs twice finishes the card twice |
| A merge while the card waits finishes it, and the log says the criterion was not proven | The owner knew of the failure and chose. This narrows 0.26.0's rule, which still holds for a merge of a pull request that was not waiting for the owner. `<card>.ci.proven` stays unwritten |
| A send-back is an ordinary `mv`, which closes the pull request | `reverse` is not told where the card goes, and only the CI path marks its own move. The next Ship opens another |

Known limits:

- A test that starts another crate's program, or reads its files, with no Cargo dependency on it is not seen unless `.config/rsdlc-cross-tests` says so. Murmur has such tests: `capsule-runtime` loads fixtures from `crates/murmur-cli/tests/fixtures/`, so a change to one of them alone does not reach `capsule-runtime`.
- The judgement is per crate. An unrelated test in a crate the change reaches goes to Build, unless it fails on the trunk commit too.
- A merge of another commit than the one that waited is judged on its own CI.
- A failed check on the trunk commit whose log names no failing item, or cannot be read, stands for every failure of the check of that name.
- In a job that runs several commands, a failure of an earlier command that was cut off with the log's start is not seen when the last test run's counts add up.
- The rule reads what cargo, cargo-nextest and rustfmt print. A failure another program prints beside a named test in the same job is not seen as an item of its own.

## 0.30.0: merging is the owner's choice

A board that merges writes to the trunk of somebody's project. Until 0.30.0 a first install turned that on without saying so.

| Decision | Why |
|---|---|
| `allow_merge` is `false` by default | Merging is the one thing the board does that a person cannot take back by closing a pull request. Whoever wants it says so once, with `--set allow_merge=true` |
| A recorded value is kept, also one that was only the old default | An install records defaults and answers alike, so it cannot tell them apart. Turning merging off on a running board would leave its verified pull requests open with nobody told. The changelog says how to see and change the value |
| Each script stage and track has a `purpose` | A reader of the preset's page sees what a capsule may reach, but of a script only its shell text. One line says what it is for |

## 0.31.0: Plan and Build build without debug info

The first card that needed the whole test binary of a 382 package workspace was stopped twice in Build, at 42967855504 and 43060742208 bytes, past the ceiling of 40 GiB. The records of its three runs show where the size came from:

| Run | Where cargo built | Profile cargo printed |
|---|---|---|
| Plan | `target/` in the clone | `dev` and `test`, `[unoptimized + debuginfo]` |
| Build, both attempts | The session's own home, where `mur` had put a 5.4 GB build cache and set `CARGO_TARGET_DIR` | `dev` and `test`, `[unoptimized]` |

Route writes `.cargo/config.toml` with `debug = 0` into the clone of a large workspace, which is after Plan and before Build. So Build's cargo already built without debug info, and Plan's did not. Plan's `target/` stayed in the clone, where 31 GB was measured, and Build's ceiling counts it together with the session's home. The host's own `target/` of the same workspace is 4.8 GB without debug info.

| Decision | Why |
|---|---|
| The planner gets the two variables, not only the builder | Plan's cargo wrote the debug info that filled the clone. The variables on the builder alone would not have prevented the stall |
| The builder gets them too | They also reach a cargo that runs outside the clone's folder, or in a clone without `.cargo/config.toml` |
| `board.sh` exports them to the daemon | A capsule's command receives only what the daemon holds and the manifest names |
| Only `capabilities.shell.baseline_env` grows | It is the list for the commands a capsule runs. `capabilities.env.allow` feeds the `claude` process of set1-process and the WASM components, and neither runs cargo |
| `stack_large` and `stack_debuginfo` in `scripts/stack.sh` serve the host stages and `board.sh` | One definition of a large workspace and one switch, so the capsules and the host cannot differ |
| The builder's and the planner's `workdir_max_bytes` is 100 GiB (was 40 GiB) | A starting value, set high on purpose, so that a card is not stopped while the real peaks are measured. It is to be lowered from them |
| The stall names the largest folders, and nexus removes none | Only a person knows whether a folder in the clone is still needed |

Known limits:

- `board.sh start` reads the project's checkout, once. A card that takes the workspace past 300 packages, or a checkout behind the trunk, is seen at the next start.
- No card has run with this change yet, so the new peak in a capsule is not measured.

## 0.32.2: Opus and Sonnet 5.6, and the model and effort as settings

| Stage or track | Model | Effort | Thinking | Was | Why |
|---|---|---|---|---|---|
| Plan | `claude-opus-5-6` | `medium` | `enabled` | `claude-opus-5-5` | The same role, on the newer Opus |
| Build | `claude-sonnet-5-6` | `high` | `enabled` | `claude-sonnet-5-5` | The same role, on the newer Sonnet |
| Review.standard | `claude-sonnet-5-6` | `medium` | `enabled` | `claude-sonnet-5-5` | The same role, on the newer Sonnet |
| Review.careful | `claude-opus-5-6` | `medium` | `enabled` | `claude-opus-5-5` | The same role, on the newer Opus |
| Verify | `claude-sonnet-5-6` | `medium` | `enabled` | `claude-sonnet-5-5` | The same role, on the newer Sonnet |
| Ship.rescue | `claude-haiku-5-5` | `medium` | `enabled` | `claude-haiku-5-5` | A mechanical step; Haiku has no 5.6 |

The effort values did not change, so the 0.24.0 reasoning holds. The table is also the default of twelve settings, `<stage>_model` and `<stage>_effort`, that the rosters read; a project changes one at install. The provider is not a setting: the driver, the credential and the network follow `transport`. No board has run these models yet, so this table is a claim about the settings, not about the proof.

## 0.33.0: each card lands on the trunk through a merge queue

A pull request waited for a person, or for GitHub and its CI, and Ship carried a long script and a rescue capsule to read what GitHub said. Nexus has a merge queue (`executor.type: merge_queue`), which tests the commit that would land and pushes that commit. The board now uses it and talks to origin with git only.

| Decision | Why |
|---|---|
| Ship is a `merge_queue` stage on the trunk, with no model | What lands is the commit the check ran on. A queue also tests each card together with the cards ahead of it |
| The precheck compares the HEAD with Guard's `commit` file and the first line of Verify's report | Guard and Verify proved one commit. A commit added later was proved by neither. Both records are outside the clone's branch, and Guard's is outside Verify's workspace |
| The check is the whole suite, offline | No CI stands behind it, so it cannot test only what the diff reaches |
| The check takes a build slot, `land-<n>`, under a lock, and touches the checkout's files | Candidates run side by side, and a slot's build folder holds another candidate's build. Cargo rebuilds by modification time |
| The check drops the board's git login and unsets the token's variable | It runs the project's tests, which have no business with either |
| Guard signs off the branch, with `git commit-tree` | Signing before Verify keeps the commit that was verified the commit that lands. A rebase would drop a merge Build resolved |
| Guard merges the trunk in when the branch holds a merge | The same reason: a rebase would drop the resolution |
| git's login is a credential helper in the board's environment, for origin's host only | The daemon's fetches and the queue's push need it, and no git config and no URL holds the token |
| The environment comes before mur's config file | The person who starts the board can give it another token without editing a file. This is the reverse of mur's own order |
| The preflight makes a dry-run push | It shows write access without creating a branch. It does not show branch rules, and the preflight says so |
| No setting keeps the pull request | Two ways to land would need two sets of proofs and of documents. A project whose trunk requires a pull request cannot use the preset |
| Plan still waits for a dependency to be Done | `stack_dependencies` and `merge_dependencies` are set, and stacking has no effect until that hold goes |

Known limits:

- A dry run does not show a rule that requires a pull request. The first landing then stops at Ship.
- The merge commit the queue makes carries no sign-off.
- The queue reads no `.git/info/attributes`, so two changelog entries at the same place conflict unless the project's committed `.gitattributes` says `merge=union`.
- No card has landed on a real GitHub repository through this stage yet.

## 0.34.0: a card builds on the unmerged work of its dependencies

A card that depended on another waited for it to land before it was planned. It now plans at once and builds on what the other last pushed, and the queue lands them in order. This replaces the 0.33.0 rows on Guard and on the wait for a dependency.

| Decision | Why |
|---|---|
| Guard signs off the branch, with `git commit-tree`; with `signoff=true` a `prepare-commit-msg` hook also signs commits as they are made | Signing before Verify keeps the commit that was verified the commit that lands. A commit a dependency or origin holds is never rewritten |
| Guard merges a trunk that moved | A rebase would drop a merge Build resolved, and rewrite commits another card may hold |
| Plan does not wait for a dependency to be Done | It plans against the other card's request. Build starts from the other's pushed branch, so a chain of cards moves before its first one lands |
| The touch lock runs from Sync to Ship, and stacks | Cards on the same files take turns while one is being written. Once it waits in the queue, the next builds on it instead of waiting for it to land |
| No script rebases | A commit another card holds must keep its hash, or that card holds commits that can no longer land. A merge also keeps a resolved conflict resolved |
| Sync is a script stage of its own | It brings the trunk in right before Build, after the card may have waited for the lock. It is the lock's first stage, so a plan never waits for one |
| Build does not set `rebase_on_start` | It refuses a merge in progress, which Sync and Guard leave for Build, and it replays conflicts that were already resolved |
| The seal is judged from the card's own commits, `git log --remerge-diff` without the trunk and the dependencies | A sealed file that the trunk or a dependency changed is not this card's change. A change the card hides in a merge commit is. `--remerge-diff` needs git 2.36 |
| Route keeps Plan's changes to sealed files as a patch, taken against those files as the trunk and the dependencies have them | A rebuild starts from the trunk without them. The gate applies the patch, so Build does not rewrite Plan's tests. A dependency's lines in the patch would stop it from applying after that dependency was rewritten |
| A contract at fault at Review is `blocked` | Going back to Plan takes every card stacked behind back to Plan, so a person decides |
| `max_capsules` sets every stage's limit | One number to size against the host's memory |
| `queue_order` is `longest_chain` | Among cards equally far along, the one that the most work waits behind goes first |

Known limits:

- Throughput and memory use are not measured on a real Rust project.
- The limits of stacking are in the preset's `README.md`, under "Throughput".

## 0.34.1: a new behavior gets a committed test before Review

A project's rules could ask for a committed test of a new behavior, which Review enforced and no stage could write: Plan was told to write none, Build may not change a test file Plan committed, and Verify commits nothing.

| Decision | Why |
|---|---|
| Plan commits the test, and it fails on the trunk by design | Build cannot add it: the file a rule names is often sealed already. Regression comparison looks only at tests that pass on the trunk, so a failing one passes it, and Guard and Ship test it once Build has made it pass |
| Only a project whose rules ask for it gets one, read from `rules_files` | A board for a project without the rule must not change |
| Route checks `## New by tests` and does not run the tests | A missing line or an uncommitted test is a defect Route can name before Build. That the test fails for the right reason is Plan's to see and Review's to check |
| A script joins two additions at one place in a Rust test file under `tests/` | Cards that follow one rule add to one file. Joining added lines loses nothing; any other conflict is left alone. A file that holds a line like a conflict marker (40 `=`) is not joined, because the join would drop it |
| No merge driver and no `merge=union` for test files | Both can mix the bodies of two tests. `rs_join_tests` takes a file only when `git merge-file --diff3` shows an empty base in every conflict |
| The seal accepts a later change of a sealed file only when it is a merge whose result is exactly that join | A sealed test stays unchangeable by the card, also inside a merge commit |
| A merge is committed by the script only when it joined something and nothing is left | A resolution someone else left uncommitted was not reviewed |

Known limits:

- No live planner has run these instructions.
- A join is by lines: it does not see two helpers of one name.

## 0.34.2: the reset limit is a setting

| Decision | Why |
|---|---|
| `max_resets` is a setting (1 to 20), with 5 as its default | It was fixed at 3. In one proving round, three resets on two cards went past 3 with nothing wrong in those cards |
| One number limits resets and rebuilds, counted apart | `parent_reset` has one key, `max_resets` |

Known limit: a card that moves back resets every card that depends on it, also one built on files it does not touch.

## 0.34.3: the proving kit is outside the package

The canary cards, fixtures, test project and `check-manifests.sh` are in `presets/transit/preset-runtime-rust-sdlc.proving/`, beside the package. A board needs none of them.

| Decision | Why |
|---|---|
| A folder beside the package, not one inside it | `preset pack` and `preset install` need no exclusion rule |
| It is named `<package folder>.proving/` | `nexus transit prove` finds it from the package folder |
| It holds no `package.yaml` or `preset.yaml` | It is taken for no preset |
| It is not part of the package | A canary can change without a new version |

## 0.34.3: what a comment in the scripts is for

A comment in `scripts/*.sh` or `preset.yaml` stays only when a maintainer could break the board without it: a contract (input, output, exit codes), a warning, or a directive a tool reads. It is at most two lines. Reasons are in this document.

| Decision | Why |
|---|---|
| `transitPresets.rustSdlc.scriptComments.test.ts` compares 0.34.3 with 0.34.2 through bash's `declare -f` | bash drops the comments and keeps what is in a string or a here-document, where a `#` line is code |
| `rs_sealed_commit` looks for the sealed tree | Nexus and the scripts make commits again, which changes their IDs and leaves their trees |
| `.config/test-classes.tsv` and the `main.rs` files of the tests always have git's `union` driver | Two cards may each add a line there |
| A `proof-gap` card skips Build | It only adds proofs for behavior the trunk already has |
| `on_dropped_dependency` is `rebuild` | A card that holds commits of a dependency that can no longer land is made again from the trunk |

| Script | Who runs it |
|---|---|
| `board.sh` | The owner. It runs `preflight.sh`, which runs `trunk-tests.sh` |
| `route.sh`, `sync.sh`, `guard.sh`, `land-precheck.sh`, `land-check.sh`, `observe.sh` | Nexus, as stages and checks |
| `gate.sh`, `regress.sh`, `measure-effect.sh` | The stages, and the measure of a card's effect |
| `git-credential.sh` | git, for the board's token |
| `lib.sh`, `stack.sh`, `variations.sh` | Nobody: the others source them |

## 11. Validation

See test/REPORT.md, kept by the board's owner: every path, with the commands and the output.

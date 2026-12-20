# runtime-rust-sdlc 0.16.0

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

What must be true is the card's contract. It stays on the board: in the card's clone, and after the
merge in `.nexus/transit-run/contracts/`, where the next cards' Plan reads it. No commit the board
pushes holds one, so a project may ignore `contracts/` or use a folder of that name for itself.

## What you need

- `mur` from murmur v0.16.0 or later, and a nexus newer than 0.3.0
- rustup with `rustfmt` and `clippy`, `git`, `jq` and a C compiler
- A Claude Code login, or an Anthropic API key
- A GitHub token for the project's repository

The project is a GitHub repository with a committed `Cargo.lock` and an `AGENTS.md`.

## Install and start

```sh
nexus transit preset install <this folder> --project <project>
bash <project>/.nexus/transit/scripts/board.sh start daemon
```

The install asks for each setting and lists what is left to do, the GitHub token's permissions
included. `board.sh start` names anything missing before it starts. It also starts each program the
tests need inside the Build, Review and Verify capsules, and compiles the trunk's tests offline. The
first compile can take as long as a full build; later ones compile only what changed.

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
| Allow `npm` | Not possible: run the tests that need it in the pull request's CI |

`extra_programs` allows a program by its name and nothing else. `npm` needs more: `node`, read access
to Node's install folder, `/etc/ssl` and `/usr/bin` (`interpreter_runtime` in the manifests), and a
package registry in `network.allow`. The board gives none of these, so `board.sh start` refuses `npm`
and any other program that needs more than its name.

`board.sh start` checks most programs with `<program> --version`. When that fails on this machine too,
as it does for `openssl` and `tmux`, the program cannot be checked: the start prints a `note` and goes
on.

## More

- Every setting, with its default: `package.yaml`
- Model, effort and thinking per stage: `preset.yaml`
- Everything specific to Rust, to adapt the board to another language: `scripts/stack.sh`
- Design and decisions: `DESIGN.md`

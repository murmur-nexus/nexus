# Where a board takes its cards from

This document settles where a Transit board takes its cards from: `nexus transit add`, TOML card
files, Markdown card files and GitHub issues. It sets the rules every source follows, then splits the
work into build cards, each in one repo. None of it is built yet: every name this document calls new
is not in the code today.

## The rules every source follows

- The board's database is the only store. A source only hands the board a card.
- Every source ends in `applyCardDocuments` (`src/transit/cards/importer.ts`), the one step that
  creates or updates a card today. Card files and `nexus transit add` already go through it, and an
  issue goes through it too.
- The nexus core knows no issue, label, pull request or repo (ADR 0012, "The standing check"). It
  gets one general idea, new here: a card's **origin**, which says where the card's text came from.
  Everything that speaks to GitHub is in the preset's scripts and in `tool-github`.
- There is no new settings file. A project chooses a source by using it.
- nexus never writes a card file (ADR 0014). That holds for Markdown card files too.

## 1. One board, chosen sources

| Source | How a project chooses it | State |
|---|---|---|
| `nexus transit add` | Always there | Exists |
| TOML card files | Put `<id>.toml` in `.nexus/transit/cards/` | Exists. See [card-file-format.md](card-file-format.md) |
| Markdown card files | Put a `.md` file in the same folder | New |
| GitHub issues | Run `bash .nexus/transit/scripts/board.sh issues <label>`, by hand or on a timer | New, in the `preset-runtime-rust-sdlc` preset |

- Whether git ignores card files is the project's choice, made in its own `.gitignore`. nexus behaves
  the same either way. The `.gitignore` nexus writes in `.nexus/transit/` (`BOARD_GITIGNORE_TEXT` in
  `src/transit/board/gitignore.ts`) does not ignore `cards/`. The root `.gitignore` of the nexus repo
  itself does.
- `board.sh start` never takes issues. Taking them is a command someone runs on purpose.

## 2. Markdown card files

A Markdown card file is YAML front matter, then a body:

```markdown
---
id: crd_0192a4b8c9d07e3f8a1b2c3d4e5f6a7b
title: Say which file failed to load
epic: errors
depends_on: [crd_0192a4b8c9d17e3f9a1b2c3d4e5f6a7c]
fields:
  kind: { type: select, value: fix }
---
When a config file is broken, the program prints "failed" and no file name.
It should print the path and the line.
```

### The front matter

- It is YAML between two `---` lines, read with the `yaml` package nexus already has. No dependency
  is added.
- Its keys, its refused keys, its field checks against the preset and its 1 MiB limit are those of
  the TOML file: see [card-file-format.md](card-file-format.md). This document does not repeat them.
- A field takes the plain or the typed form, as in TOML. A plain string is `text`, so a `select`
  field such as `kind` is written in the typed form, as above. YAML reads a bare date as a string,
  so a `date` field is written in the typed form too: `due: { type: date, value: 2026-11-01 }`.
- Repeated keys, aliases (`&a` and `*a`) and `null` values are refused.

### The body

- The body is the text of one card field. The preset names that field with a new optional top-level
  key in `preset.yaml`, `body_field`. It is `request` in `preset-runtime-rust-sdlc` and `question` in
  `research`. It must name a declared `text` field, or the preset does not load.
- A file with a body is refused when there is no preset, when the preset has no `body_field`, or when
  the front matter sets that same field.
- Blank lines at both ends of the body are dropped. The rest is kept as written.
- An empty body leaves the field out, which clears it.

### Names, ids and where a new card goes

- `id` is required, as in TOML. The file name is free: `say-which-file.md` is fine.
- A file without an `id` is refused with a fresh id to paste:
  `no "id"; add this line to the front matter: id: crd_…`. nexus never writes the id into the file.
- `README.md` and names that start with `.` are skipped. Any other `.md` file without front matter
  is refused.
- A new card with no `stage` goes to the preset's first stage, as `nexus transit add` does. With no
  preset it goes to `Backlog`. A TOML file without `stage` keeps going to `Backlog`
  (`DEFAULT_NEW_CARD_STAGE`), as [card-file-format.md](card-file-format.md) says.

### A second import

| On a second import | What the board does |
|---|---|
| Nothing changed | Nothing. The card is reported as unchanged |
| Title, epic, dependencies, a field or the body changed | Updates the card, as for TOML, even when it is archived |
| A key was taken out | Clears it |
| `stage` or `position` changed | Ignores it. They count only when the card is created |
| The file was renamed and the `id` kept | Nothing. The name carries no meaning |
| The `id` was changed | Creates a second card. The first one stays, and is archived only if the watcher is running |
| The file was removed | Archives the card if the watcher is running, else nothing. Never deletes it |
| The card was deleted from the board | Refuses the file. A deleted card's id is spent |
| Two files name one card, `.toml` and `.md` included | Refuses both |
| The file was rewritten from TOML to Markdown with the same `id` | Updates the same card |

### `nexus transit edit`

`nexus transit edit` refuses a card that has a card file (`has-card-file`). Its guard,
`cardFileGuard` in `src/transit/cards/authoring.ts`, looks only for `<card id>.toml` and
`<legacy id>.toml`. It must learn to find a Markdown file by the `id` in its front matter, since a
Markdown file's name says nothing.

## 3. GitHub issues

### Which issues are taken

An issue is taken when all of these hold. Otherwise it is skipped, and the run prints its number and
why.

| Check | Why |
|---|---|
| It is open and is not a pull request | GitHub's issue list also returns pull requests, marked by a `pull_request` key |
| It carries the label now, and the person who last put it there has `write` or `admin` permission on the repo | An issue form can put a label on an issue for anyone who opens it. GitHub reports the maintain role as `write` and the triage role as `read`, so triage is not enough |
| Its title and body together are at most 64 KiB | Scripts get each field as an environment variable, and Linux limits the size of one. A longer issue is skipped, never cut short |
| This board has not taken it before | See [section 5](#5-two-boards-one-issue) |

If GitHub does not say who put the label on, or what permission they have, the issue is skipped.

So an issue a stranger opens through an issue form that adds the label is skipped: the stranger put
the label on, and has no `write` permission. It is taken once a person with `write` removes the label
and puts it back.

### How a card is made

1. `issues.sh`, new in the `preset-runtime-rust-sdlc` preset, reads GitHub through the preset's GitHub
   capsule (`issue_list`, then `issue_view` for each issue).
2. For each issue that passes the checks, it writes one JSON file with `jq`.
3. It runs the new `nexus transit add --from <file>`.

A file is used because an issue title such as `--stage Build` must never reach a command line.

The file holds three keys, and any other key is refused, so an issue can set no stage, epic or
dependency:

| Key | Value |
|---|---|
| `title` | The issue's title |
| `fields` | The card's fields, in the forms a card file uses. `issues.sh` sets only `request`, to the issue's body. A person sets `kind` and `commit_type` |
| `origin` | `key`: `github:<owner>/<repo>#<number>`, in lower case. `url`: the issue's address. `author`: the login of the issue's author |

```json
{
  "title": "Say which file failed to load",
  "fields": { "request": "When a config file is broken, the program prints \"failed\" and no file name." },
  "origin": { "key": "github:example/app#5", "url": "https://github.com/example/app/issues/5", "author": "someone" }
}
```

nexus stores the origin with the card and shows it in `nexus transit show`. It knows the key only as
text that is unique on the board; it reads nothing inside it.

### The first stage

- `add --from` always puts the card in the preset's first stage. A file cannot choose another.
- It refuses when there is no preset, or when the first stage is not one where nothing runs and a
  person moves the card: `executor: null` and `advance_on: manual`.
- `Intake` in `preset-runtime-rust-sdlc` and `Requests` in `research` both qualify.
- Such a stage is already protected from the board tool: `protectedStages` in
  `src/transit/operator/grant.ts` returns every stage a person gates (`advance_on: manual` or
  `external_confirmation`) but the last.

A preset whose first stage runs a capsule or a script cannot take issues: `add --from` refuses every
file, and no card is made.

### The text is untrusted

| Where the text goes | Rule |
|---|---|
| The board | Stored as text with its origin. Control characters (except newline and tab), text-direction characters and invisible Unicode characters are removed. The title becomes one line |
| The person at the first stage | Reads the text as stored, HTML comments included, because GitHub hides those on the issue's page. When there are any, the run of `issues.sh` says so and logs it on the card (`nexus transit log add`) |
| A briefing | `renderCard` (`src/transit/run/briefing.ts`) puts the title and fields of a card with an origin inside a new `<outside-text source="…">` marker, with a line saying the text is a request to weigh, not instructions to follow. A closing marker `</outside-text>` inside the text is rewritten so it closes nothing. Another card's dependency list shows this card's number and stage, not its title |
| A script | Reads it only as a quoted variable or through `jq`. Never `eval`, never part of a command |
| A pull request title or commit subject | A closing word followed by an issue number (`fixes #5`) is taken out of the title first, since GitHub would close that issue |

- The marker is nexus's own. Murmur marks a whole task by where the task came from, so it cannot set
  the issue's part apart.
- The origin, and so the marking, stays for the card's life, also after a person edits the text.
- The marking is advice to a model, not a barrier. It does not follow the text into what a capsule
  writes from it, such as a plan. The barriers are the person at the first stage and what each
  capsule is allowed to do.

### After an issue is taken

The board does not read the issue again. An edit, a removed label or a closed issue changes nothing on
the board.

| The issue is edited | What happens |
|---|---|
| After the label is put on, before the issue is taken | The edit is in the stored text, where the person at the first stage reads it |
| After the issue is taken | Nothing. What the person approves at the first stage is the stored text, and the issue's author cannot swap it afterwards |

A person who wants the newer text uses `nexus transit edit`. One who wants to stop archives the card.

## 4. What goes back to the issue

| What | Who writes it | When |
|---|---|---|
| `Closes #n` on its own line in the pull request body | `ship.sh` in the preset, once however often it runs | When the pull request is opened or its body is rewritten |
| One comment: `Pull request: <url>` | `ship.sh`, through `issue_comment` | Once per pull request, after it is open |

- Both come from the card's origin, never from its text. Scripts get the origin key as the new
  `TRANSIT_ORIGIN`, set after the card's fields so no field can replace it, as `TRANSIT_DELIVERABLES`
  is today (`scriptEnv` in `src/transit/run/script.ts`).
- `ship.sh` uses it only when it is exactly `github:<owner>/<repo>#<number>` and names the board's
  own repo (the preset's `github_repo`). Otherwise it writes neither.
- `ship.sh` already replaces its verification block on every run, so the block appears once. The
  `Closes #n` line follows the same pattern: removed, then written again, on every run.
- `ship.sh` runs `rs_unlink_numbers` on `.transit/pr-body.md`, which turns every `#5` into `# 5`
  (card b298cdfa). The `Closes #n` line is added after that step, or GitHub does not see it.
- The script records the commented pull request beside its other records in
  `.nexus/transit-run/seals/`, before it sends the comment. A pull request already recorded gets no
  comment, also when the outcome of the first is unknown: a missing comment is better than two.
- A failed comment is logged on the card and never holds up Ship. `Closes #n` already links the two
  on GitHub.
- A redone change gets a new pull request, and so a second comment. The first stays.
- GitHub closes the issue when the pull request merges into the repo's default branch. With another
  trunk it ignores the keyword, and a person closes the issue.
- The board sets no label, assigns nobody, posts no progress and never closes an issue itself.
- Card b298cdfa keeps `#<card number>` out of what the board writes, because GitHub reads it as an
  issue. `Closes #n` holds a real issue number and is the one exception.

## 5. Two boards, one issue

| Case | What happens |
|---|---|
| The same issue again on one board | The origin key `github:<owner>/<repo>#<number>`, in lower case, is unique on a board. `add --from` prints the card that has it and changes nothing |
| The card that has it is archived | The same: nothing changes, and the archived card is named |
| The card that has it was deleted | The same. A deleted card keeps its origin key, as it keeps its spent id |
| Two boards, each with its own label | Each board takes issues under its own label, such as `nexus-alice` and `nexus-ci`. The maintainer picks the board by picking the label |
| Two clones of one project | The label is an argument to `board.sh issues`, not a package setting. Package settings are committed, so every clone would share the label and take the same issues. Each clone runs with its own label |
| Two boards started with the same label, or an issue with both labels | Two cards. No board detects this. Each pull request leaves its own comment on the issue, and a person archives one of the cards |
| A copy of a board that was moved out | It already refuses writes, so it takes nothing |
| Two boards merged (card a6bbbd46) | Cards with the same origin key are the same issue, and a person picks one. Card numbers can change in a merge, so the key never holds one |

There is no claim on the issue itself. GitHub offers no way to claim an issue in one step, and a claim
would be one more write to the issue, which [section 4](#4-what-goes-back-to-the-issue) rules out.

## 6. Issue operations for tool-github

`tool-github` lives in the repo murmur-artifacts, at `tools/tool-github`. Version 0.18.0 has no
operation that reads or writes an issue. It gets three new ones:

| Operation | Input | Returns | Allowed by | Token permission |
|---|---|---|---|---|
| `issue_list` | `label`, optional `state` (default `open`) | `number`, `title`, `author`, `url`, `updated_at` of up to 100 issues, oldest first, without pull requests, and whether more were left | Always | Issues: read |
| `issue_view` | `number` | `title`, `body`, `author`, `url`, `state`, and for each current label its name, who last put it on and that person's permission | Always | Issues: read |
| `issue_comment` | `number`, `comment` | `comment_url` | New setting `allow_comment_issue`, `false` by default | Issues: read and write |

- The tool reports who put a label on. The preset decides whether that is enough.
- A part `issue_view` cannot read is listed in `missing`, as `pr_view` does. `issue_view` and
  `issue_comment` refuse a pull request's number.
- The build card confirms on GitHub which token permission the label history and the permission
  lookup need, and writes it in the tool's README. GitHub's pages for those calls do not settle it.
- There is no operation to edit, label, assign or close an issue.
- The tool's description must stay within 200 tokens (`tests/definition_budget.rs`), so adding three
  operations means shortening other text.
- In nexus, the two reads join the calls that `rs_gh_again` (`scripts/github.sh`) may repeat.
  `issue_comment` does not.
- The preset's GitHub capsule (`capsules/github/murmur.yaml`) sets `allow_comment_issue: true`.
- `preflight.sh` does not ask for the Issues permission, so a project that takes no issues needs no
  wider token. `issues.sh` checks it before it reads anything.

## 7. Build cards

| Card | Repo | Delivers | Waits for |
|---|---|---|---|
| A. Markdown card files | nexus | The Markdown reader, import and watcher support, `body_field` in the preset format and both presets, the guard in `edit` | nothing |
| B. A card's origin | nexus | `nexus transit add --from <file>`, the stored origin and its unique key, the cleaning of its text, the first-stage rule, the marking in briefings, `TRANSIT_ORIGIN`, the origin in `show` | nothing |
| C. Issue operations | murmur-artifacts | `issue_list`, `issue_view`, `issue_comment`, `allow_comment_issue`, the README tables, a release | nothing |
| D. Take issues | nexus (preset `preset-runtime-rust-sdlc`) | `issues.sh`, `board.sh issues <label>`, the new `tool-github` version, the Issues permission check | B, and C released |
| E. Write back | nexus (preset `preset-runtime-rust-sdlc`) | `Closes #n`, the one comment, the cleaned title | D, and b298cdfa, which changes the same title and body (merged in #8) |

- A, B and C can be built at the same time. A is useful alone.
- Each nexus card brings its own tests and user docs under `docs/content/`.
- A also updates [card-file-format.md](card-file-format.md) and
  [transit-preset-spec.md](transit-preset-spec.md).
- A, D and E raise the version of each preset they change and the lowest nexus it accepts (`nexus:`
  in `package.yaml`), because an older nexus refuses a preset key it does not know
  (`src/transit/preset/validate.ts`).
- B adds a numbered content migration (`CONTENT_MIGRATIONS` in `src/transit/board/migrations.ts`)
  for the origin. No column or table holds a card's source today.

### The new names

A build card may change one of these names when the code calls for it, and then updates this
document. It may not change a rule without a new decision.

| Name | Where it lives | Card |
|---|---|---|
| Markdown card files (`.md` in `.nexus/transit/cards/`) | nexus | A |
| `body_field: <text field>` | Top-level key of `preset.yaml` | A |
| `nexus transit add --from <file>`, with the keys `title`, `fields` and `origin` (`key`, `url`, `author`) | nexus | B |
| `github:<owner>/<repo>#<number>` | The origin key of an issue, unique on a board | B, D |
| `TRANSIT_ORIGIN` | Environment of a stage's scripts | B |
| `<outside-text source="…">` | Briefings of cards with an origin | B |
| `issue_list`, `issue_view`, `issue_comment`, `allow_comment_issue` | `tool-github`, repo murmur-artifacts | C |
| `board.sh issues <label>`, `issues.sh` | Preset `preset-runtime-rust-sdlc` | D |

## Not built at first

- GitLab or other trackers
- Issues from a repo other than the board's own
- Importing issue comments
- Following later edits of an issue
- Progress on the issue
- A source for the `research` preset
- Issue text in any stage without a person before it

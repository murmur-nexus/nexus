# Transit card file format

A card file is how a person, a script or an agent authors a Transit card: one card per file, in TOML.
A card file is input to the board, never its storage (ADR 0014). The board keeps everything a stage
produces, and it never writes a card file back.

## Where files go

| Path | What reads it |
|---|---|
| `<project>/.nexus/transit/cards/<id>.toml` | `nexus transit import` with no paths, and `nexus transit import --watch` |
| Any other `*.toml` file or folder | `nexus transit import <path>...` |
| `<project>/.nexus/transit/preset.yaml`, or the file named by `--preset <file>` | Both, to check each file's `[fields]` (see [Checked against the preset](#checked-against-the-preset)) |

- The file name is the card's `id` followed by `.toml`, exactly. A file whose name does not match its `id`
  is refused, and the message names the file name it needs.
- A file is UTF-8 TOML 1.0 and at most 1 MiB.
- A folder contributes the files directly inside it whose name ends in `.toml` and does not start with
  `.`. Subfolders are not read.

## An example

```toml
id = "crd_0192a4b8c9d07e3f8a1b2c3d4e5f6a7b"
title = "Seed the board"
epic = "transit-4a"
depends_on = ["crd_0192a4b8c9d17e3f9a1b2c3d4e5f6a7c", "3f2b1c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d"]
stage = "Design"

[fields]
estimate = 3
source_doc = { type = "file", value = "docs/archive/transit/phase-4a-transit-cli-core.md" }
```

## Top-level keys

| Key | Kind | Value | When the import creates the card | When the card already exists |
|---|---|---|---|---|
| `id` | identity, required | A `crd_` id or an old card's UUID (see "Ids") | The card gets this id | The card is found by it |
| `title` | authored, required | A string that is not blank | Set | Set when it differs |
| `epic` | authored | A string that is not blank | Set | Set when it differs. Leaving it out clears it |
| `depends_on` | authored | An array of ids, no duplicates, not the card's own | Edges added | Edges added and removed to match. Leaving it out removes every edge |
| `[fields]` | authored | A table of custom fields (see below) | Each field set | Fields set, changed and removed to match. Leaving it out removes every field |
| `stage` | placement | A string that is not blank | The card's stage. Default `"Backlog"` (`DEFAULT_NEW_CARD_STAGE`) | Never applied; a note says so when it differs |
| `position` | placement | An integer | The card's position in its stage. Default: after the stage's last card | Never applied; a note says so when it differs |
| a refused key | board state or produced | anything | The whole file is refused | The whole file is refused |
| any other key | unknown | any TOML value or table | Kept on the board as written | Replaced to match. Leaving them out removes them |

The authored keys are the ones a card file owns: every import brings the card to what the file says.
The placement keys only place a new card. After that the board owns where a card is, because stages and
people move cards. A file that is re-imported after its card has moved leaves the card where it is.

`AUTHORED_CARD_FILE_KEYS`, `PLACEMENT_CARD_FILE_KEYS` and `REFUSED_CARD_FILE_KEYS` in
`src/transit/cards/cardModel.ts` are the lists the importer uses.

### Refused keys

A file that sets any of these keys is refused whole: nothing in it is applied, not even its title.

| Keys | Why |
|---|---|
| `card_id`, `board_id`, `number`, `status`, `running`, `created_at`, `updated_at`, `archived_at`, `legacy_id` | Board state, written by the board |
| `deliverables`, `reports`, `stage_notes`, `transitions`, `events`, `leases`, `produced_by` | Produced by stages through their task report |
| `phase_statuses`, `stall_reason`, `branch_name`, `worktree_path`, `pr_url`, `merge_seq`, `agent_sessions` | The old Transit app's run state |
| `phase` | The old Transit app's stage key. Use `stage` |

`REFUSED_CARD_FILE_KEYS` holds this list with each reason. Only top-level keys are checked: inside an
unknown table every key is kept.

### Unknown keys

A key the importer does not know is kept on the board (it is not written back to a file: no command writes card files from the board). What does not survive is comments, the order of keys
inside a table (keys are sorted), and formatting.

## `[fields]`

Each entry is a custom field. Its name is lowercase letters, digits and `_`, starts with a letter, and
is at most 64 characters. A field may not take the name of a universal card field: `card_id`, `number`,
`title`, `status`, `stage`, `position`, `epic`, `created_at` or `depends_on` (`RESERVED_FIELD_NAMES`).

A field is written in one of two forms.

**Plain**, when the type follows from the value:

| Value | Field type |
|---|---|
| A string: `note = "hello"` | `text` |
| An integer or a float: `estimate = 3`, `ratio = 0.5` | `number` |
| A date: `due = 2026-11-01` | `date` |

**Typed**, as a table with `type` and, optionally, `value`:

| `type` | `value` |
|---|---|
| `text`, `select` | A string |
| `file` | A string that is not blank: a path |
| `url` | An absolute URL string |
| `number` | An integer or a float |
| `date` | A date, `2026-11-01`, or the string `"2026-11-01"` |

```toml
[fields]
spec = { type = "url", value = "https://example.com/spec" }
size = { type = "select", value = "L" }
review = { type = "date" }        # no value yet
```

A typed field with no `value` has no value. Anything else is refused: a boolean, an array, a date-time
or a time of day, `nan` or `inf`, a URL that is not absolute, a date that does not exist, or a typed
table with any key besides `type` and `value`. TOML's own parser rolls an impossible date written as a
bare date (`2026-02-30`) over to the next valid one; write dates that exist.

## Checked against the preset

When the project has a preset, at `<project>/.nexus/transit/preset.yaml` or named with
`--preset <file>`, `nexus transit import` and `nexus transit import --watch` check every file's
`[fields]` against the preset's `card_fields`. A file is refused whole, with one line naming the
field, for the first of these it hits, fields taken in name order:

| Refusal | Example |
|---|---|
| A field the preset does not declare | `field "owner" is not declared in the preset's card_fields (declared: source_doc, commit_type); declare it there, or remove it from the file` |
| A field whose type is not the declared type | `field "commit_type" is declared as type "select" in the preset's card_fields, but the file gives it type "text"; write commit_type = { type = "select", value = … }` |
| A `select` value that is not one of the declared options | `field "commit_type" is "feature", which is not one of its options in the preset's card_fields: feat, fix, chore, docs, refactor, test, perf` |

A preset with no `card_fields` declares none, so with it every `[fields]` entry is refused.

A preset with an `effect:` block also declares `effect_claim` (`text`), `effect_expected` (`text`) and
`effect_measure` (`select`, options the measure names), so a file sets the measure as
`effect_measure = { type = "select", value = "<name>" }`. See "Expected effect" in the
[preset spec](transit-preset-spec.md#expected-effect-effect-and-measure_effect-as-built-e7ecae34).

A field's type is the one the file gives it, as described in [`[fields]`](#fields): the plain form's
type follows from the value, and the typed form states it. The preset never changes how a file is
read. A plain string is always `text`, so a field the preset declares as `select`, `url` or `file` is
written in the typed form, with the declared type:

```toml
[fields]
commit_type = { type = "select", value = "feat" }
source_doc = { type = "file", value = "docs/slice.md" }
```

What is not checked:

- **An empty field.** A typed field with no `value` passes, a `select` too.
- **A declared field the file leaves out.** Requiring a field before a stage is the stage's business,
  through its `requires_fields`, not import's.

With no preset, nothing is checked, and import prints one line saying so before its summary:

```
fields: not checked; no preset at /p/.nexus/transit/preset.yaml (name one with --preset)
```

With a preset, the line names it: `fields: checked against the card_fields of /p/.nexus/transit/preset.yaml`.

A preset that does not load stops the import before the board is opened: import prints each of the
preset's problems and `nexus transit import: the preset <file> did not load; nothing was imported`, and
exits 1. So does a `--preset` file that does not exist. Import reads only the preset's own structure:
it reads no template, roster or manifest the preset names, and never runs `mur`.

`--watch` reads the preset once, when it starts. Restart it after editing the preset.

## Ids

| Form | Example | What the import does |
|---|---|---|
| A `crd_` id: `crd_` followed by a UUID v7 in simple form (32 lowercase hex digits, the 13th being `7`, the 17th one of `8`, `9`, `a`, `b`) | `crd_0192a4b8c9d07e3f8a1b2c3d4e5f6a7b` | Creates the card with this id, or finds the card that has it |
| An old card's UUID, lowercase and hyphenated | `3f2b1c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d` | Creates a card with a new `crd_` id and keeps the UUID as its legacy id, or finds the card whose legacy id it is |

A UUID in capitals, or a `crd_` id that is not a v7, is refused. `depends_on` takes either form, and
a dependency may be a card on the board or a card declared by another file in the same import. A
batch is resolved as a whole, so a card may depend on a card whose file comes later. A dependency
that is in neither place refuses the file and names the missing id, and a file that depends on a
refused file is refused too. A file whose `depends_on` adds an edge that would close a cycle is
refused (`dependency-cycle`), naming the shortest cycle: `card <n>` for a card on the board, the
declared id for a card new in the batch. Only the edges a file adds are checked; a cycle already on
the board blocks no file that adds no edge to it.

`nexus transit add` writes the `crd_` id. A legacy id stays on the board, so re-importing
the original UUID file still finds its card.

## Writing files safely

The watcher (`nexus transit import --watch`) must never read half a file. Two rules make that hold:

- **Write, then rename.** Write the card to a temporary name that starts with `.` or does not end in
  `.toml`, for example `.crd_….toml.part` or `crd_….toml.tmp`, then rename it to `<id>.toml`. The
  watcher never reads a dot-file or a name not ending in `.toml`, so it sees only whole files.
- **The settle wait.** The watcher reads a file only after it has been left alone for half a second
  (its settle interval), so a file being written in place is read only once the writer stops.

A batch of interdependent cards can be written one file at a time in any order. A file whose
dependency has not arrived yet waits five seconds for it before it is reported refused.

## What a refusal looks like

A refused file is reported as one line with its absolute path and the reason, and nothing from it is
applied:

```
refused   /p/.nexus/transit/cards/crd_….toml: "status" is board state, written by the board and never by a file; a card file sets title, epic, depends_on and [fields], and stage and position place a new card
refused   /p/.nexus/transit/cards/crd_….toml: not valid TOML at line 2, column 9: unfinished string
refused   /p/.nexus/transit/cards/not-its-id.toml: the file declares id "crd_…", so it must be named "crd_….toml", not "not-its-id.toml"
refused   /p/.nexus/transit/cards/crd_….toml: depends on crd_…, which is neither in this batch nor on the board
refused   /p/.nexus/transit/cards/crd_….toml: "depends_on" would close a cycle: card 1 → card 2 → card 1; a card cannot wait on itself
refused   /p/.nexus/transit/cards/crd_….toml: field "commit_type" is "feature", which is not one of its options in the preset's card_fields: feat, fix, chore, docs, refactor, test, perf
```

`nexus transit import` exits 1 when any file is refused. The other files in the batch are still
imported. The watcher reports a refused file once, and again only after the file changes.

## One way

- The board never writes to the card folder. A card that moves stage, gets a status or gains
  deliverables keeps its file as it was.
- Removing a file while the watcher runs archives its card. The card is not deleted, and its file
  coming back does not restore it. A file removed while no watcher runs archives nothing.
- Editing a file updates the card's authored keys, even when the card is archived.
- The board never writes a card file back: `nexus transit add` and `edit` change the board, and a file you wrote stays as you wrote it.

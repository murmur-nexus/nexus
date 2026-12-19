# Card files

A card file is one card in a TOML file, for a person, a script or an agent to add or change a card
on a board. `nexus transit import` reads the files in `<project>/.nexus/transit/cards/`, or the
paths it is given. The board never writes a card file back. To create or change a card without a
file, use [`nexus transit add`, `edit` and `dep`](cli.md#creating-and-changing-cards-by-command),
which check their values exactly as an import checks a file. The
[card file format](https://github.com/murmur-nexus/nexus/blob/main/docs/transit/card-file-format.md) describes every rule in full.

```toml
id = "crd_019a5c3e8f0a7b2c9d4e5f6a7b8c9d0e"
title = "A poem about a lighthouse"
epic = "poems"
stage = "Draft"

[fields]
brief = "Three lines about a lighthouse keeper at night."
```

## Keys

| Key | Required | What it sets |
|---|---|---|
| `id` | yes | The card's id: `crd_` and a UUID v7 as 32 lowercase hex digits. The file must be named `<id>.toml` |
| `title` | yes | The card's title |
| `epic` | no | A group of cards, used by a stage's `epic_slots` |
| `depends_on` | no | Ids of cards this one waits for |
| `[fields]` | no | Values for the preset's `card_fields`, checked against them on import |
| `stage` | no | The stage a new card starts in. Default `Backlog` |
| `position` | no | Where a new card is placed in its stage |

Importing a file again brings the card's title, epic, dependencies and fields to what the file says.
`stage` and `position` only place a new card: once a card exists, the board decides where it is.
The paths a card declares it will change are not read from its file: set them with
[`nexus transit touches`](cli.md#declaring-the-files-a-card-changes). An import keeps them.

A file that sets board state, such as `number`, `status` or `deliverables`, is refused whole.

## Stating an expected effect

When the preset has an [`effect:` block](preset.md#measuring-a-cards-effect-effect-and-measure_effect),
a card can state the effect it expects in three fields. `effect_measure` is a `select`, so it is
written in the typed form, and its value is one of the measure names the preset lists:

```toml
[fields]
effect_claim = "launch is faster"
effect_expected = "below 900 ms"
effect_measure = { type = "select", value = "launch-time" }
```

Set all three, or none. A card that sets only some of them is measured as not measurable.

## Dependencies

Each id in `depends_on` must be a card on the board or a card declared by another file in the same
import. A file whose `depends_on` would close a cycle is refused, naming the cycle:

```
refused   /p/.nexus/transit/cards/crd_….toml: "depends_on" would close a cycle: card 1 → card 2 → card 1; a card cannot wait on itself
```

A card in the same import that is not on the board yet is named by its id. A file that depends on a
refused file is refused too. Only the edges a file adds are checked, so a file that leaves its
existing dependencies as they are imports even when they already form a cycle.

## Writing files for the watcher

`nexus transit import --watch` imports each file written to the cards folder. Write a file under a
name that starts with `.` or does not end in `.toml`, then rename it to `<id>.toml`, so the
watcher never reads half a file.

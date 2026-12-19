# Teams

A **team** is what nexus calls a Murmur [formation](https://docs.murmur.nexus/concepts/formations/):
several capsules on one machine working on one task, launched with `mur run --roster`. One member,
the **lead**, receives the team's task and hands parts of it to the others.

| Murmur says | nexus shows |
|---|---|
| formation, `frm_…` | team, with its `frm_` id |
| member, by roster name | the member's name, such as `worker` |
| entry member | `(lead)` after its name |
| live / unreachable / gone | running / not answering / ended |

## Where teams appear

| Command | Shows |
|---|---|
| `nexus --resume` | A Teams section above this folder's sessions. Enter opens a team's members |
| `nexus --formation <frm_id>` | One team's member list directly |

Each member's row says what it is doing, read from its own door: `working`, `waiting for input`,
`idle`, `not answering` or `ended`.

## Watching is not steering

Watching a member shows its work and sends nothing. Steering sends it a message, and nexus asks
first, because the message reaches the member in the middle of its team's work. Leaving a watch
never cancels the member's task or stops the member.

## See also

- [Watch and steer a team](../how-to/watch-team.md)
- [Launch a formation](https://docs.murmur.nexus/how-to/launch-formation/) in the Murmur docs

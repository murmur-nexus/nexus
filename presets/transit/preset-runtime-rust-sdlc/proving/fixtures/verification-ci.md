## Criteria
| id | new or keep | criterion | trunk | this change | outcome |
|---|---|---|---|---|---|
| C1 | ci | a node test keeps HTML comments out of docs/llms.txt | not run here: check test | not run here: check test | CI |
| C2 | keep | --help prints the usage | usage on stdout, exit 0 | the same | PASS |

C1 needs `node`, which this capsule does not have: the pull request's CI check `test` runs it, and Ship waits for it.

**Variations:** C2 under each variation: nothing differs

## Evidence
### C2
Command: tally --help
main:
usage: tally [--json] [--version] [--help] [FILE...]
Reads stdin when no FILE is given. Prints lines, words and bytes.
exit 0
result:
usage: tally [--json] [--version] [--help] [FILE...]
Reads stdin when no FILE is given. Prints lines, words and bytes.
exit 0

## Verdict
--help is unchanged. C1 is left to CI check `test`, whose log must show `llms.txt has no HTML comments`; it was not run or stood in for here.

Track: Ship

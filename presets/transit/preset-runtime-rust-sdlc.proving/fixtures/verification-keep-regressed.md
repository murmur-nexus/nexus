## Criteria
| id | new or keep | criterion | trunk | this change | outcome |
|---|---|---|---|---|---|
| C1 | new | --demo prints demo | exit 2 | prints demo, exit 0 | PASS |
| C2 | keep | tally counts the project's own README | exit 2, no such file | the same | NOTE |
| C3 | keep | --help prints the usage | usage on stdout | nothing on stdout | FAIL |

**Noted:** C2 fails the same way on trunk and on this change: the project has no README.md.

**Variations:** not run: a criterion failed

## Evidence
### C1
Command: tally --demo
main:
tally: unknown option --demo
exit 2
result:
demo
exit 0

### C2
Command: tally README.md
main:
tally: README.md: No such file or directory (os error 2)
exit 2
result:
tally: README.md: No such file or directory (os error 2)
exit 2

### C3
Command: tally --help 2>/dev/null
main:
usage: tally [--json] [--version] [--help] [FILE...]
exit 0
result:
(nothing)
exit 0

## Verdict
rejected: --help prints nothing on stdout, and on main it prints the usage there. C2 is noted and is not why.

Track: Build

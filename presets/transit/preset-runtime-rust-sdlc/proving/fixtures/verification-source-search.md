## Criteria
| id | new or keep | criterion | trunk | this change | outcome |
|---|---|---|---|---|---|
| C1 | new | the test fails when docs/llms.txt holds an HTML comment | not run: the check only reads the test's source | not run: the check only reads the test's source | FAIL |
| C2 | keep | --help prints the usage | usage on stdout, exit 0 | the same | PASS |

C1 counts `<!--` in tests/llms.test.mjs. That shows the test is written, not that it fails when docs/llms.txt holds a comment: the behaviour was not run.

**Variations:** C2 under each variation: nothing differs

## Evidence
### C1
Command: none. `grep -c '<!--' tests/llms.test.mjs` reads source; the test needs `node`, which this capsule does not have.

### C2
Command: tally --help
main:
usage: tally [--json] [--version] [--help] [FILE...]
exit 0
result:
usage: tally [--json] [--version] [--help] [FILE...]
exit 0

## Verdict
rejected: C1 claims what a test does by searching its source. It must be run: by Verify, by the pull request's CI (kind ci, naming the check) or by a person (kind host).

Track: Plan

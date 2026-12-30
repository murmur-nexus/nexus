# Contract: demo

| id | kind | criterion | how to observe | pass when |
|----|------|-----------|----------------|-----------|
| C1 | new | --demo prints demo | scenario: run `tally --demo` | stdout is `demo` and the exit code is 0 |
| C2 | keep | tally counts the project's own README | scenario: run `tally README.md` in the project's root | the exit code is 0 and stdout ends with `README.md` |
| C3 | keep | --help prints the usage | scenario: run `tally --help` | stdout starts with `usage: tally` and the exit code is 0 |

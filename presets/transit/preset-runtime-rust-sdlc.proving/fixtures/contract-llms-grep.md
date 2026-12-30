# Contract: llms.txt

| id | kind | criterion | how to observe | pass when |
|----|------|-----------|----------------|-----------|
| C1 | new | the test fails when docs/llms.txt holds an HTML comment | scenario: run `grep -c '<!--' tests/llms.test.mjs` | it prints `1` |
| C2 | keep | --help prints the usage | scenario: run `tally --help` | stdout starts with `usage: tally` and the exit code is 0 |

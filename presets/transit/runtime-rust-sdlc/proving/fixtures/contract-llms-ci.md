# Contract: llms.txt

| id | kind | criterion | how to observe | pass when |
|----|------|-----------|----------------|-----------|
| C1 | ci | a node test keeps HTML comments out of docs/llms.txt | ci: check `test` shows `llms.txt has no HTML comments` | the check succeeds and its log shows that line |
| C2 | keep | --help prints the usage | scenario: run `tally --help` | stdout starts with `usage: tally` and the exit code is 0 |

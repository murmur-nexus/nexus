# Contract: max-line

## Request
Add --max-line to the tally tool: print the length in bytes of the longest line of the input.

## Claims

| id | kind | claim | proof | threshold |
|----|------|-------|-------|-----------|
| C1 | new | --max-line prints the length in bytes of the longest line | e2e_maxline::prints_longest_line_length | stdout 4 |
| C2 | new | empty input prints 0 | e2e_maxline::prints_zero_for_empty_input | stdout 0 |

## Split
Split: no

Track: Review.standard

# Contract: demo

## Request
Add --demo to the tally tool.

## Claims

| id | kind | claim | proof | threshold |
|----|------|-------|-------|-----------|
| C1 | new | --demo prints demo | e2e_demo::prints_demo | stdout demo |

## Tests
- e2e_demo::prints_demo guards: --demo stops printing demo; no other test passes the flag

## Split
Split: no

Track: Review.standard

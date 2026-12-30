# Plan
## Request
Add --demo to the tally tool.
## Claims
C1 --demo prints demo.
## Other paths
none: the tool has one place that prints.
## New by tests
Rule: AGENTS.md: "A command line behavior needs a test in `tests/e2e_baseline.rs`."
- C1: tests/e2e_baseline.rs::demo_prints_demo (fails on trunk)
## Split
Split: no

Track: Review.standard

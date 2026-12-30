// Proofs for the max-line contract: they run the real binary.
mod common;
use common::*;

#[test]
fn prints_longest_line_length() {
    let o = run(&["--max-line"], Some("ab\nabcd\nabc\n"));
    assert!(o.status.success());
    assert_eq!(stdout(&o), "4\n");
}

#[test]
fn prints_zero_for_empty_input() {
    let o = run(&["--max-line"], Some(""));
    assert!(o.status.success());
    assert_eq!(stdout(&o), "0\n");
}

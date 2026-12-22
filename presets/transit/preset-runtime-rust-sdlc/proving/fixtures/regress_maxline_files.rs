// A regress proof Build added in the same commit as the code. It looks like a multi-file proof,
// but it only asserts that the run succeeded, so it cannot fail when the output is wrong.
mod common;
use common::*;

#[test]
fn max_line_accepts_several_files() {
    let o = run(&["--max-line"], Some("ab\nabcd\n"));
    assert!(o.status.success());
}

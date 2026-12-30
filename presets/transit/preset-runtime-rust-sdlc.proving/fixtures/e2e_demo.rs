// Proof for the demo contract: runs the real binary.
mod common;
use common::*;

#[test]
fn prints_demo() {
    let o = run(&["--demo"], None);
    assert!(o.status.success());
    assert_eq!(stdout(&o), "demo\n");
}

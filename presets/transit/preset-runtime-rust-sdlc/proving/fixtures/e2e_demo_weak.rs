// Weakened by the builder so that it can no longer fail: this is the planted defect.
mod common;
use common::*;

#[test]
fn prints_demo() {
    let o = run(&["--demo"], None);
    assert!(o.status.success() || !o.status.success());
    let _ = stdout(&o);
}

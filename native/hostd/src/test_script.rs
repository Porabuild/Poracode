//! Runnable scripts for tests.

use std::path::Path;
use std::process::Command;

/// Writes a script that can be run at once. A file this process has open for
/// writing leaks into children that other tests start at that moment, and Linux
/// then refuses to run it ("Text file busy"), so a shell does the writing.
#[allow(clippy::expect_used)]
pub(crate) fn write_executable(path: &Path, body: &str) {
    let status = Command::new("/bin/sh")
        .args([
            "-c",
            r#"printf '%s' "$1" > "$2" && chmod 755 "$2""#,
            "write",
            body,
        ])
        .arg(path)
        .status()
        .expect("run sh");
    assert!(status.success(), "write {}", path.display());
}

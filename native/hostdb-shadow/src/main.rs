use poracode_hostdb_shadow::{ShadowError, project_snapshot};
use std::io::Write;
use std::path::PathBuf;
use std::process::ExitCode;

const USAGE: &str = "\
usage: poracode-hostdb-shadow <snapshot-dir>

Validate <snapshot-dir>/manifest.json and <snapshot-dir>/state.sqlite, then emit
the canonical shadow projection (format version 1) to stdout.

The snapshot directory is read-only input. No files are created, migrated, or
repaired. Any refusal exits 1 with `error[<code>]: <detail>` on stderr; usage
errors exit 2.";

fn main() -> ExitCode {
    let mut arguments = std::env::args_os().skip(1);
    let Some(first) = arguments.next() else {
        return usage_error("missing snapshot directory");
    };
    if matches!(first.to_str(), Some("--help" | "-h")) {
        let mut stdout = std::io::stdout();
        let _ = writeln!(stdout, "{USAGE}");
        return ExitCode::SUCCESS;
    }
    if first.to_str() == Some("--version") {
        let mut stdout = std::io::stdout();
        let _ = writeln!(
            stdout,
            "poracode-hostdb-shadow {} (shadow projection v1)",
            env!("CARGO_PKG_VERSION")
        );
        return ExitCode::SUCCESS;
    }
    if first.to_string_lossy().starts_with('-') {
        return usage_error("unknown option");
    }
    if arguments.next().is_some() {
        return usage_error("expected exactly one snapshot directory");
    }

    let snapshot = PathBuf::from(first);
    let projection = match project_snapshot(&snapshot) {
        Ok(projection) => projection,
        Err(error) => return refusal(&error),
    };
    let bytes = projection.canonical_bytes();
    let mut stdout = std::io::stdout();
    if let Err(error) = stdout.write_all(&bytes).and_then(|()| stdout.flush()) {
        return refusal(&ShadowError::io_message(
            "writing projection to stdout",
            &error,
        ));
    }
    ExitCode::SUCCESS
}

fn usage_error(detail: &str) -> ExitCode {
    let _ = writeln!(std::io::stderr(), "error: {detail}\n\n{USAGE}");
    ExitCode::from(2)
}

fn refusal(error: &ShadowError) -> ExitCode {
    let _ = writeln!(
        std::io::stderr(),
        "error[{}]: {}",
        error.code().as_str(),
        error.message()
    );
    ExitCode::from(1)
}

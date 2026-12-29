// UPSTREAM(blood/windows-resource-export): copy the package resource before
// Blood drops the link stage. The bootstrap IR export describes blood0.exe.
//
// A Windows build retains the complete executable. Without the Windows SDK,
// link only this resource as a data-only PE DLL, never a runnable program.
#[path = "../../../../native/crates/poracode-winres/src/lib.rs"]
mod reference;

use std::env;
use std::ffi::OsStr;
use std::fs;
use std::io;
use std::path::Path;
use std::process::{Command, ExitCode};

fn main() -> io::Result<ExitCode> {
    let args: Vec<_> = env::args_os().skip(1).collect();
    if args.first().is_some_and(|s| s == "--reference") {
        reference::embed("Poracode Test Helper")?;
        return Ok(ExitCode::SUCCESS);
    }
    let mut command = Command::new(env!("W3B_CC"));
    command.args(&args);
    for pair in args.windows(2) {
        if pair[0] != "-o" {
            continue;
        }
        let output = Path::new(&pair[1]);
        if output.file_name() != Some(OsStr::new("poracode-test-helper.exe")) {
            continue;
        }
        let Some(stage) = output.parent() else {
            continue;
        };
        let resource = stage.join("blood-embed.res");
        if !resource.is_file() {
            continue;
        }
        let package = stage
            .parent()
            .ok_or_else(|| io::Error::other("missing package directory"))?;
        fs::copy(&resource, package.join("compiled.res"))?;
        if !cfg!(windows) {
            command = Command::new(env!("W3B_LLD"));
            command.args([
                "-flavor",
                "link",
                "/machine:x64",
                "/dll",
                "/noentry",
                "/manifest:no",
            ]);
            command
                .arg(format!("/out:{}", output.display()))
                .arg(&resource);
        }
        break;
    }
    let status = command.status()?;
    Ok(if status.success() {
        ExitCode::SUCCESS
    } else {
        ExitCode::FAILURE
    })
}

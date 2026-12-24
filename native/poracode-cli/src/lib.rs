//! Unified Poracode CLI foundation: `poracode-cli`.
//!
//! The crate parses the CLI surface, reports the host-root owner lease and
//! platform service manager, snapshots host state, probes installed Rust
//! helpers, and delegates `serve`/`relay` to the helper binaries it ships
//! beside. It is the Phase 7 replacement path for the standalone Node CLI
//! entrypoint.

pub mod args;
pub mod backup;
pub mod delegate;
pub mod doctor;
pub mod hello;
pub mod logs;
#[cfg(all(unix, any(target_os = "macos", test)))]
mod macos_service;
pub mod resolve;
pub mod server_cli;
pub mod server_config;
pub mod service;
#[cfg(not(windows))]
mod service_files;
#[cfg(target_os = "macos")]
use macos_service as service_native;
#[cfg(not(target_os = "macos"))]
#[cfg_attr(windows, path = "windows_service.rs")]
mod service_native;
pub mod standalone;
pub mod status;
pub mod up_reachability;

use args::Command;

/// Parse `args` and execute one command, returning the process exit code.
pub fn run(args: Vec<String>) -> i32 {
    match args::parse(args.clone()) {
        Ok(Command::Hello) => {
            println!("{}", hello::hello_line());
            0
        }
        Ok(Command::Version(options)) => {
            if options.json {
                match serde_json::to_string_pretty(&hello::version_json()) {
                    Ok(text) => println!("{text}"),
                    Err(error) => {
                        eprintln!("poracode-cli: could not serialize version: {error}");
                        return 1;
                    }
                }
            } else if let Some(version) = resolve::release_version() {
                println!("{version}");
            } else {
                println!("{} {}", hello::HELPER_NAME, hello::HELPER_VERSION);
            }
            0
        }
        Ok(Command::Help) => {
            print!("{}", args::usage());
            0
        }
        Ok(Command::Status(options)) => status::run(&options),
        Ok(Command::ServiceStatus(options)) => service::run(&options),
        Ok(Command::ServiceUninstall(options)) => service::uninstall(&options),
        Ok(Command::Backup(options)) => backup::run(&options),
        Ok(Command::Doctor(options)) => doctor::run(&options),
        Ok(Command::Logs(options)) => logs::run(&options),
        Ok(Command::Serve(options)) => delegate::run_serve(&options),
        Ok(Command::Relay(options)) => delegate::run_relay(&options),
        Ok(Command::Pair(options)) => standalone::run_pair(&options),
        Ok(Command::Stop(options)) => standalone::run_stop(&options),
        Ok(Command::Up(options)) => standalone::run_up(&options),
        Ok(Command::Update(options)) => standalone::run_update(&options),
        Ok(Command::Uninstall(options)) => standalone::run_uninstall(&options),
        Ok(Command::Upgrade(options)) => standalone::run_upgrade(&options),
        Err(error) => server_cli::run(&args).unwrap_or_else(|| {
            eprintln!("poracode-cli: {error}");
            eprint!("{}", args::usage());
            2
        }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn usage_error_exits_two_with_the_usage_text() {
        assert_eq!(run(vec!["--not-a-command".to_owned()]), 2);
    }

    #[test]
    fn help_and_version_exit_zero() {
        assert_eq!(run(vec!["--help".to_owned()]), 0);
        assert_eq!(run(vec!["--version".to_owned()]), 0);
    }
}

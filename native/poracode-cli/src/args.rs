//! Command-line parsing for `poracode-cli`.
//!
//! A hand-written parser keeps the crate dependency-free and gives tests one
//! stable contract for every subcommand.

use std::path::PathBuf;

use crate::hello::{HELPER_NAME, HELPER_VERSION};

/// Parsed top-level command.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Command {
    /// Print the `--hello` handshake.
    Hello,
    /// Print the binary version, optionally as JSON.
    Version(VersionOptions),
    /// Print usage.
    Help,
    /// Inspect the host-root owner lease.
    Status(StatusOptions),
    /// Report the platform service manager and owner state.
    ServiceStatus(ServiceStatusOptions),
    /// Snapshot host state artifacts.
    Backup(BackupOptions),
    /// Probe installed Rust helpers.
    Doctor(DoctorOptions),
    /// Tail the host log under the owned root.
    Logs(LogsOptions),
    /// Delegate to `poracode-hostd --serve`.
    Serve(ServeOptions),
    /// Delegate to `poracode-relay --serve`.
    Relay(RelayOptions),
}

/// Options for `version`.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct VersionOptions {
    /// Emit one JSON document.
    pub json: bool,
}

/// Default trailing-line count for `logs`.
pub const DEFAULT_LOG_LINES: usize = 100;

/// Options for `logs`.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct LogsOptions {
    /// Explicit host root; `None` resolves the profile default at run time.
    pub root: Option<PathBuf>,
    /// Number of trailing lines to print.
    pub lines: usize,
}

/// Options for `status`.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct StatusOptions {
    /// Explicit host root; `None` resolves the profile default at run time.
    pub root: Option<PathBuf>,
    /// Emit one JSON document.
    pub json: bool,
}

/// Options for `service status`.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ServiceStatusOptions {
    /// Explicit host root; `None` resolves the profile default at run time.
    pub root: Option<PathBuf>,
    /// Emit one JSON document.
    pub json: bool,
}

/// Options for `backup`.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct BackupOptions {
    /// Explicit host root; `None` resolves the profile default at run time.
    pub root: Option<PathBuf>,
    /// Fresh destination directory for the copied artifacts.
    pub out: PathBuf,
    /// Emit one JSON document.
    pub json: bool,
    /// Copy even when a live host owner holds the root.
    pub allow_live: bool,
}

/// Options for `doctor`.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct DoctorOptions {
    /// Host root reported in the diagnostics.
    pub root: Option<PathBuf>,
    /// Explicit resources directory instead of the discovered layouts.
    pub resources: Option<PathBuf>,
    /// Emit one JSON document.
    pub json: bool,
}

/// Options for `serve`.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ServeOptions {
    /// Explicit host root; `None` resolves the profile default at run time.
    pub root: Option<PathBuf>,
    /// Bind address forwarded to `poracode-hostd`.
    pub host: Option<String>,
    /// Bind port forwarded to `poracode-hostd`.
    pub port: Option<u16>,
    /// Enable the framed IPC listener.
    pub framed_ipc: bool,
    /// Arguments after `--`, forwarded unchanged.
    pub passthrough: Vec<String>,
}

/// Options for `relay`.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RelayOptions {
    /// Bind address forwarded to `poracode-relay`.
    pub host: Option<String>,
    /// Bind port forwarded to `poracode-relay`.
    pub port: Option<u16>,
    /// Arguments after `--`, forwarded unchanged.
    pub passthrough: Vec<String>,
}

/// Usage text shared by `--help` and usage errors.
pub fn usage() -> String {
    format!(
        "\
{HELPER_NAME} {HELPER_VERSION}
Portable Poracode host CLI.

Usage:
  {HELPER_NAME} --hello
  {HELPER_NAME} --version
  {HELPER_NAME} --help
  {HELPER_NAME} version [--json]
  {HELPER_NAME} logs [--root <dir>] [--lines <n>]
  {HELPER_NAME} status [--root <dir>] [--json]
  {HELPER_NAME} service status [--root <dir>] [--json]
  {HELPER_NAME} backup [--root <dir>] --out <dir> [--json] [--allow-live]
  {HELPER_NAME} doctor [--root <dir>] [--resources <dir>] [--json]
  {HELPER_NAME} serve [--root <dir>] [--host <ip>] [--port <port>] [--framed-ipc] [-- <hostd args>]
  {HELPER_NAME} relay [--host <ip>] [--port <port>] [-- <relay args>]

Environment:
  PORACODE_BASE_DIR        Profile namespace owned as <dir>.host-v1.
  PORACODE_HOSTD_BIN       Explicit poracode-hostd binary.
  PORACODE_RELAY_BIN       Explicit poracode-relay binary.
  PORACODE_<HELPER>_BIN    Explicit binary for each helper doctor probes.
"
    )
}

struct Parser {
    items: std::vec::IntoIter<String>,
}

impl Parser {
    fn new(items: Vec<String>) -> Self {
        Self {
            items: items.into_iter(),
        }
    }

    fn next(&mut self) -> Option<String> {
        self.items.next()
    }

    fn remaining(&mut self) -> Vec<String> {
        self.items.by_ref().collect()
    }

    fn value(&mut self, inline: Option<&str>, flag: &str) -> Result<String, String> {
        if let Some(value) = inline {
            if value.is_empty() {
                return Err(format!("{flag} requires a value"));
            }
            return Ok(value.to_owned());
        }
        let value = self
            .next()
            .ok_or_else(|| format!("{flag} requires a value"))?;
        if value.is_empty() || value.starts_with("--") {
            return Err(format!("{flag} requires a value"));
        }
        Ok(value)
    }
}

fn split_flag(argument: &str) -> (&str, Option<&str>) {
    match argument.split_once('=') {
        Some((name, value)) => (name, Some(value)),
        None => (argument, None),
    }
}

fn parse_port(value: String) -> Result<u16, String> {
    value
        .parse()
        .map_err(|_| format!("--port must be a port number, got {value}"))
}

/// Parse one command line (without the program name).
pub fn parse(args: Vec<String>) -> Result<Command, String> {
    let mut parser = Parser::new(args);
    let Some(first) = parser.next() else {
        return Err("missing command".to_owned());
    };
    match first.as_str() {
        "--hello" => Ok(Command::Hello),
        "--version" => Ok(Command::Version(VersionOptions { json: false })),
        "--help" => Ok(Command::Help),
        "version" => parse_version(parser),
        "logs" => parse_logs(parser),
        "status" => parse_status(parser),
        "service" => parse_service(parser),
        "backup" => parse_backup(parser),
        "doctor" => parse_doctor(parser),
        "serve" => parse_serve(parser),
        "relay" => parse_relay(parser),
        other => Err(format!("unknown command: {other}")),
    }
}

fn parse_version(mut parser: Parser) -> Result<Command, String> {
    let mut options = VersionOptions { json: false };
    while let Some(argument) = parser.next() {
        let (name, inline) = split_flag(&argument);
        match name {
            "--json" if inline.is_none() => options.json = true,
            _ => return Err(format!("unknown version argument: {argument}")),
        }
    }
    Ok(Command::Version(options))
}

fn parse_logs(mut parser: Parser) -> Result<Command, String> {
    let mut options = LogsOptions {
        root: None,
        lines: DEFAULT_LOG_LINES,
    };
    while let Some(argument) = parser.next() {
        let (name, inline) = split_flag(&argument);
        match name {
            "--root" => {
                options.root = Some(PathBuf::from(parser.value(inline, "--root")?));
            }
            "--lines" => options.lines = parse_line_count(parser.value(inline, "--lines")?)?,
            _ => return Err(format!("unknown logs argument: {argument}")),
        }
    }
    Ok(Command::Logs(options))
}

fn parse_line_count(value: String) -> Result<usize, String> {
    match value.parse::<usize>() {
        Ok(lines) if lines > 0 => Ok(lines),
        _ => Err(format!(
            "--lines must be a positive line count, got {value}"
        )),
    }
}

fn parse_status(mut parser: Parser) -> Result<Command, String> {
    let mut options = StatusOptions {
        root: None,
        json: false,
    };
    while let Some(argument) = parser.next() {
        let (name, inline) = split_flag(&argument);
        match name {
            "--root" => {
                options.root = Some(PathBuf::from(parser.value(inline, "--root")?));
            }
            "--json" if inline.is_none() => options.json = true,
            _ => return Err(format!("unknown status argument: {argument}")),
        }
    }
    Ok(Command::Status(options))
}

fn parse_service(mut parser: Parser) -> Result<Command, String> {
    let subcommand = parser
        .next()
        .ok_or_else(|| "service requires a subcommand: status".to_owned())?;
    match subcommand.as_str() {
        "status" => parse_service_status(parser),
        other => Err(format!("unknown service command: {other}")),
    }
}

fn parse_service_status(mut parser: Parser) -> Result<Command, String> {
    let mut options = ServiceStatusOptions {
        root: None,
        json: false,
    };
    while let Some(argument) = parser.next() {
        let (name, inline) = split_flag(&argument);
        match name {
            "--root" => {
                options.root = Some(PathBuf::from(parser.value(inline, "--root")?));
            }
            "--json" if inline.is_none() => options.json = true,
            _ => return Err(format!("unknown service status argument: {argument}")),
        }
    }
    Ok(Command::ServiceStatus(options))
}

fn parse_backup(mut parser: Parser) -> Result<Command, String> {
    let mut root = None;
    let mut out = None;
    let mut json = false;
    let mut allow_live = false;
    while let Some(argument) = parser.next() {
        let (name, inline) = split_flag(&argument);
        match name {
            "--root" => root = Some(PathBuf::from(parser.value(inline, "--root")?)),
            "--out" => out = Some(PathBuf::from(parser.value(inline, "--out")?)),
            "--json" if inline.is_none() => json = true,
            "--allow-live" if inline.is_none() => allow_live = true,
            _ => return Err(format!("unknown backup argument: {argument}")),
        }
    }
    let Some(out) = out else {
        return Err("backup requires --out <dir>".to_owned());
    };
    Ok(Command::Backup(BackupOptions {
        root,
        out,
        json,
        allow_live,
    }))
}

fn parse_doctor(mut parser: Parser) -> Result<Command, String> {
    let mut options = DoctorOptions {
        root: None,
        resources: None,
        json: false,
    };
    while let Some(argument) = parser.next() {
        let (name, inline) = split_flag(&argument);
        match name {
            "--root" => {
                options.root = Some(PathBuf::from(parser.value(inline, "--root")?));
            }
            "--resources" => {
                options.resources = Some(PathBuf::from(parser.value(inline, "--resources")?));
            }
            "--json" if inline.is_none() => options.json = true,
            _ => return Err(format!("unknown doctor argument: {argument}")),
        }
    }
    Ok(Command::Doctor(options))
}

fn parse_serve(mut parser: Parser) -> Result<Command, String> {
    let mut options = ServeOptions {
        root: None,
        host: None,
        port: None,
        framed_ipc: false,
        passthrough: Vec::new(),
    };
    while let Some(argument) = parser.next() {
        if argument == "--" {
            options.passthrough = parser.remaining();
            break;
        }
        let (name, inline) = split_flag(&argument);
        match name {
            "--root" => {
                options.root = Some(PathBuf::from(parser.value(inline, "--root")?));
            }
            "--host" => options.host = Some(parser.value(inline, "--host")?),
            "--port" => options.port = Some(parse_port(parser.value(inline, "--port")?)?),
            "--framed-ipc" if inline.is_none() => options.framed_ipc = true,
            _ => return Err(format!("unknown serve argument: {argument}")),
        }
    }
    Ok(Command::Serve(options))
}

fn parse_relay(mut parser: Parser) -> Result<Command, String> {
    let mut options = RelayOptions {
        host: None,
        port: None,
        passthrough: Vec::new(),
    };
    while let Some(argument) = parser.next() {
        if argument == "--" {
            options.passthrough = parser.remaining();
            break;
        }
        let (name, inline) = split_flag(&argument);
        match name {
            "--host" => options.host = Some(parser.value(inline, "--host")?),
            "--port" => options.port = Some(parse_port(parser.value(inline, "--port")?)?),
            _ => return Err(format!("unknown relay argument: {argument}")),
        }
    }
    Ok(Command::Relay(options))
}

#[cfg(test)]
mod tests {
    #![allow(clippy::panic)]

    use super::*;

    fn parse_ok(args: &[&str]) -> Command {
        parse(args.iter().map(|value| (*value).to_owned()).collect())
            .unwrap_or_else(|error| panic!("expected a parsed command, got {error}"))
    }

    fn parse_err(args: &[&str]) -> String {
        parse(args.iter().map(|value| (*value).to_owned()).collect())
            .err()
            .unwrap_or_else(|| panic!("expected a parse error"))
    }

    #[test]
    fn top_level_flags_parse_exactly() {
        assert_eq!(parse_ok(&["--hello"]), Command::Hello);
        assert_eq!(
            parse_ok(&["--version"]),
            Command::Version(VersionOptions { json: false })
        );
        assert_eq!(parse_ok(&["--help"]), Command::Help);
        assert_eq!(parse_err(&[]), "missing command");
        assert_eq!(parse_err(&["--unknown"]), "unknown command: --unknown");
    }

    #[test]
    fn version_supports_json_output() {
        assert_eq!(
            parse_ok(&["version"]),
            Command::Version(VersionOptions { json: false })
        );
        assert_eq!(
            parse_ok(&["version", "--json"]),
            Command::Version(VersionOptions { json: true })
        );
        assert_eq!(
            parse_err(&["version", "--json=1"]),
            "unknown version argument: --json=1"
        );
        assert_eq!(
            parse_err(&["version", "--bogus"]),
            "unknown version argument: --bogus"
        );
    }

    #[test]
    fn logs_defaults_and_parses_root_and_lines() {
        assert_eq!(
            parse_ok(&["logs"]),
            Command::Logs(LogsOptions {
                root: None,
                lines: DEFAULT_LOG_LINES,
            })
        );
        assert_eq!(
            parse_ok(&["logs", "--root", "/tmp/root", "--lines", "25"]),
            Command::Logs(LogsOptions {
                root: Some(PathBuf::from("/tmp/root")),
                lines: 25,
            })
        );
        assert_eq!(
            parse_ok(&["logs", "--lines=7"]),
            Command::Logs(LogsOptions {
                root: None,
                lines: 7,
            })
        );
        assert_eq!(
            parse_err(&["logs", "--lines", "0"]),
            "--lines must be a positive line count, got 0"
        );
        assert_eq!(
            parse_err(&["logs", "--lines", "many"]),
            "--lines must be a positive line count, got many"
        );
        assert_eq!(parse_err(&["logs", "--lines"]), "--lines requires a value");
        assert_eq!(
            parse_err(&["logs", "--bogus"]),
            "unknown logs argument: --bogus"
        );
    }

    #[test]
    fn status_defaults_to_no_explicit_root() {
        assert_eq!(
            parse_ok(&["status"]),
            Command::Status(StatusOptions {
                root: None,
                json: false,
            })
        );
        assert_eq!(
            parse_ok(&["status", "--root", "/tmp/root", "--json"]),
            Command::Status(StatusOptions {
                root: Some(PathBuf::from("/tmp/root")),
                json: true,
            })
        );
        assert_eq!(
            parse_ok(&["status", "--root=/tmp/root"]),
            Command::Status(StatusOptions {
                root: Some(PathBuf::from("/tmp/root")),
                json: false,
            })
        );
        assert_eq!(parse_err(&["status", "--root"]), "--root requires a value");
        assert_eq!(
            parse_err(&["status", "--bogus"]),
            "unknown status argument: --bogus"
        );
    }

    #[test]
    fn service_status_parses_root_and_json() {
        assert_eq!(
            parse_ok(&["service", "status"]),
            Command::ServiceStatus(ServiceStatusOptions {
                root: None,
                json: false,
            })
        );
        assert_eq!(
            parse_ok(&["service", "status", "--root", "/tmp/root", "--json"]),
            Command::ServiceStatus(ServiceStatusOptions {
                root: Some(PathBuf::from("/tmp/root")),
                json: true,
            })
        );
        assert_eq!(
            parse_err(&["service"]),
            "service requires a subcommand: status"
        );
        assert_eq!(
            parse_err(&["service", "start"]),
            "unknown service command: start"
        );
        assert_eq!(
            parse_err(&["service", "status", "--bogus"]),
            "unknown service status argument: --bogus"
        );
    }

    #[test]
    fn backup_requires_out_and_parses_optional_root_and_json() {
        assert_eq!(
            parse_ok(&["backup", "--out", "/tmp/backup"]),
            Command::Backup(BackupOptions {
                root: None,
                out: PathBuf::from("/tmp/backup"),
                json: false,
                allow_live: false,
            })
        );
        assert_eq!(
            parse_ok(&[
                "backup",
                "--root=/tmp/root",
                "--out=/tmp/backup",
                "--json",
                "--allow-live",
            ]),
            Command::Backup(BackupOptions {
                root: Some(PathBuf::from("/tmp/root")),
                out: PathBuf::from("/tmp/backup"),
                json: true,
                allow_live: true,
            })
        );
        assert_eq!(
            parse_err(&["backup", "--json"]),
            "backup requires --out <dir>"
        );
        assert_eq!(parse_err(&["backup", "--out"]), "--out requires a value");
        assert_eq!(
            parse_err(&["backup", "--out", "/tmp/backup", "--bogus"]),
            "unknown backup argument: --bogus"
        );
        assert_eq!(
            parse_err(&["backup", "--out", "/tmp/backup", "--allow-live=1"]),
            "unknown backup argument: --allow-live=1"
        );
    }

    #[test]
    fn doctor_parses_resources_and_root() {
        assert_eq!(
            parse_ok(&[
                "doctor",
                "--root",
                "/tmp/root",
                "--resources",
                "/tmp/resources",
                "--json",
            ]),
            Command::Doctor(DoctorOptions {
                root: Some(PathBuf::from("/tmp/root")),
                resources: Some(PathBuf::from("/tmp/resources")),
                json: true,
            })
        );
    }

    #[test]
    fn serve_forwards_arguments_after_the_separator() {
        assert_eq!(
            parse_ok(&[
                "serve",
                "--root",
                "/tmp/root",
                "--host",
                "0.0.0.0",
                "--port",
                "8080",
                "--framed-ipc",
                "--",
                "--shutdown-drain-ms",
                "5",
            ]),
            Command::Serve(ServeOptions {
                root: Some(PathBuf::from("/tmp/root")),
                host: Some("0.0.0.0".to_owned()),
                port: Some(8080),
                framed_ipc: true,
                passthrough: vec!["--shutdown-drain-ms".to_owned(), "5".to_owned()],
            })
        );
    }

    #[test]
    fn relay_forwards_arguments_after_the_separator() {
        assert_eq!(
            parse_ok(&[
                "relay",
                "--host=127.0.0.1",
                "--port",
                "4567",
                "--",
                "--public-base-url",
                "http://example.test",
            ]),
            Command::Relay(RelayOptions {
                host: Some("127.0.0.1".to_owned()),
                port: Some(4567),
                passthrough: vec![
                    "--public-base-url".to_owned(),
                    "http://example.test".to_owned(),
                ],
            })
        );
    }

    #[test]
    fn invalid_ports_and_flags_fail_closed() {
        assert_eq!(
            parse_err(&["serve", "--port", "not-a-port"]),
            "--port must be a port number, got not-a-port"
        );
        assert_eq!(parse_err(&["relay", "--port"]), "--port requires a value");
        assert_eq!(
            parse_err(&["serve", "--framed-ipc=1"]),
            "unknown serve argument: --framed-ipc=1"
        );
    }
}

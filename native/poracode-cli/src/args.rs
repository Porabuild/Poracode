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
    /// Remove an owned native service after its host stops.
    ServiceUninstall(ServiceStatusOptions),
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
    /// Mint a one-time pairing URL from the running host.
    Pair(PairOptions),
    /// Gracefully stop the running host over host control.
    Stop(StopOptions),
    /// Configure remote access settings for the host.
    Up(UpOptions),
    /// Install a published release over an installer-made install.
    Update(UpdateOptions),
    /// Remove an installer-managed prefix and command links.
    Uninstall(UninstallOptions),
    /// Stage a verified standalone tarball and switch `current`.
    Upgrade(UpgradeOptions),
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
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct LogsOptions {
    /// Explicit host root; `None` resolves the profile default at run time.
    pub root: Option<PathBuf>,
    /// Number of trailing lines to print.
    pub lines: usize,
    /// Keep printing lines as they are written.
    pub follow: bool,
    /// Print one JSON record per line.
    pub json: bool,
    /// Read this file instead of the profile's log.
    pub log_file: Option<PathBuf>,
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
    /// `service status` only: the install prefix whose registered service to
    /// report. Excludes `root`.
    pub prefix: Option<PathBuf>,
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
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct ServeOptions {
    /// Explicit host root; `None` resolves the profile default at run time.
    pub root: Option<PathBuf>,
    /// Bind address forwarded to `poracode-hostd`.
    pub host: Option<String>,
    /// Bind port forwarded to `poracode-hostd`.
    pub port: Option<u16>,
    /// Open the web app URL in the default browser once ready.
    pub open: bool,
    /// Server configuration file; `None` reads the profile's own.
    pub config: Option<PathBuf>,
    /// Comma-separated proxy addresses whose forwarding headers name the visitor.
    pub trusted_proxies: Option<String>,
    /// Optional profile namespace forwarded to `--profile-namespace`.
    pub profile_namespace: Option<String>,
    /// Optional host mode (`desktop`, `helper`, `cli`) forwarded to `--host-mode`.
    pub host_mode: Option<String>,
    /// Optional build version string forwarded to `--build-version`.
    pub build_version: Option<String>,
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

/// Options for `pair`.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct PairOptions {
    /// Explicit host root; `None` resolves the profile default at run time.
    pub root: Option<PathBuf>,
    /// Emit one JSON document.
    pub json: bool,
    /// Optional pairing scope (`operator` | `viewer`).
    pub scope: Option<String>,
}

/// Options for `stop`.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct StopOptions {
    /// Explicit host root; `None` resolves the profile default at run time.
    pub root: Option<PathBuf>,
    /// Stop only if this process is the owner or the `serve` that started it.
    pub if_pid: Option<u32>,
}

/// Options for `up`.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct UpOptions {
    /// Explicit host root; `None` resolves the profile default at run time.
    pub root: Option<PathBuf>,
    /// Named bind mode (`loopback` | `tailnet` | `lan`).
    pub bind_mode: Option<String>,
    /// Explicit bind host.
    pub host: Option<String>,
    /// Explicit bind port.
    pub port: Option<u16>,
    /// Relay URL or host.
    pub relay_host: Option<String>,
    /// Skip background service changes.
    pub no_service: bool,
    /// Skip pairing output.
    pub no_pair: bool,
}

/// Options for `update`.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct UpdateOptions {
    /// Target version; `None` takes the newest of the channel.
    pub version: Option<String>,
    /// Release channel (`stable` | `nightly`); `None` keeps the installed one.
    pub channel: Option<String>,
    /// Explicit install prefix.
    pub prefix: Option<PathBuf>,
    /// Emit one JSON document.
    pub json: bool,
}

/// Options for `uninstall`.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct UninstallOptions {
    /// Explicit install prefix.
    pub prefix: Option<PathBuf>,
    /// Explicit command bin directory.
    pub bin_dir: Option<PathBuf>,
    /// Skip interactive confirmation.
    pub yes: bool,
    /// Emit one JSON document.
    pub json: bool,
}

/// Options for `upgrade`.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct UpgradeOptions {
    /// Tarball path to stage, or an optional path when resuming.
    pub from: Option<PathBuf>,
    /// Resume an interrupted upgrade.
    pub resume: bool,
    /// Remove an interrupted upgrade journal.
    pub abandon_journal: bool,
    /// Confirm recovery when required.
    pub confirm: bool,
    /// Target install prefix.
    pub prefix: Option<PathBuf>,
    /// Emit one JSON document.
    pub json: bool,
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
  {HELPER_NAME} logs [--root <dir>] [--lines <n>] [--follow] [--json] [--log-file <path>]
  {HELPER_NAME} status [--root <dir>] [--json]
  {HELPER_NAME} service status [--root <dir> | --prefix <dir>] [--json]
  {HELPER_NAME} backup [--root <dir>] --out <dir> [--json] [--allow-live]
  {HELPER_NAME} doctor [--root <dir>] [--resources <dir>] [--json]
  {HELPER_NAME} serve [--root <dir>] [--open|--no-open] [--config <path>] [--host <ip>] [--port <port>]
             [--trusted-proxies <list>] [--framed-ipc] [-- <hostd args>]
  {HELPER_NAME} relay [--host <ip>] [--port <port>] [-- <relay args>]
  {HELPER_NAME} pair [--root <dir>] [--json]
  {HELPER_NAME} stop [--root <dir>] [--if-pid <pid>]
  {HELPER_NAME} up [--local-only|--tailnet|--lan|--bind-mode <mode>] [--no-service] [--root <dir>] [--host <ip>] [--port <port>] [--relay-host <url>]
  {HELPER_NAME} update [<version>] [--channel stable|nightly] [--prefix <dir>] [--json]
  {HELPER_NAME} uninstall [--yes] [--json] [--bin-dir <dir>] [--prefix <dir>]
  {HELPER_NAME} upgrade (--from <tarball> | --resume [--from <tarball>] [--confirm] | --abandon-journal --confirm) [--prefix <dir>] [--json]

Commands run by the bundled server CLI. They need Node.js:
  {HELPER_NAME}                        Open the terminal UI.
  {HELPER_NAME} -p <prompt> | run ...  Run one task.
  {HELPER_NAME} auth | clients | mcp | plugins | projects | providers | sessions ...
  {HELPER_NAME} configure | init-tls | pairings ...

Environment:
  PORACODE_BASE_DIR        Profile namespace owned as <dir>.host-v1.
  PORACODE_HOSTD_BIN       Explicit poracode-hostd binary.
  PORACODE_RELAY_BIN       Explicit poracode-relay binary.
  PORACODE_HELPER_BACKEND  Override the saved helper backend (rust or blood).
  PORACODE_<HELPER>_BIN    Explicit binary for each helper doctor probes.
  PORACODE_NODE_PATH       Node.js executable for the server CLI commands.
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
    let headless = std::env::var("PORACODE_HEADLESS_SERVER")
        .ok()
        .is_some_and(|value| value.trim() == "1");
    parse_with_headless(args, headless)
}

/// Parse one command line with an explicit `PORACODE_HEADLESS_SERVER` flag.
pub fn parse_with_headless(args: Vec<String>, headless: bool) -> Result<Command, String> {
    let mut parser = Parser::new(args);
    let Some(first) = parser.next() else {
        if headless {
            return Ok(Command::Serve(ServeOptions::default()));
        }
        return Err("missing command".to_owned());
    };
    match first.as_str() {
        "--hello" => Ok(Command::Hello),
        "--version" => Ok(Command::Version(VersionOptions { json: false })),
        "--help" | "-h" | "help" => Ok(Command::Help),
        "version" => parse_version(parser),
        "logs" => parse_logs(parser),
        "status" => parse_status(parser),
        "service" => parse_service(parser),
        "backup" => parse_backup(parser),
        "doctor" => parse_doctor(parser),
        "serve" => parse_serve(parser),
        "relay" => parse_relay(parser),
        "pair" => parse_pair(parser),
        "stop" => parse_stop(parser),
        "up" => parse_up(parser),
        "update" => parse_update(parser),
        "uninstall" => parse_uninstall(parser),
        "upgrade" => parse_upgrade(parser),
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
        lines: DEFAULT_LOG_LINES,
        ..LogsOptions::default()
    };
    while let Some(argument) = parser.next() {
        let (name, inline) = split_flag(&argument);
        match name {
            "--follow" if inline.is_none() => options.follow = true,
            "--json" if inline.is_none() => options.json = true,
            "--log-file" => {
                options.log_file = Some(PathBuf::from(parser.value(inline, "--log-file")?));
            }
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
        "uninstall" => parse_service_status(parser).and_then(|command| match command {
            Command::ServiceStatus(options) if options.prefix.is_none() => {
                Ok(Command::ServiceUninstall(options))
            }
            _ => Err("unknown service status argument: --prefix".to_owned()),
        }),
        other => Err(format!("unknown service command: {other}")),
    }
}

fn parse_service_status(mut parser: Parser) -> Result<Command, String> {
    let mut options = ServiceStatusOptions {
        root: None,
        prefix: None,
        json: false,
    };
    while let Some(argument) = parser.next() {
        let (name, inline) = split_flag(&argument);
        match name {
            "--root" => {
                options.root = Some(PathBuf::from(parser.value(inline, "--root")?));
            }
            "--prefix" => {
                options.prefix = Some(PathBuf::from(parser.value(inline, "--prefix")?));
            }
            "--json" if inline.is_none() => options.json = true,
            _ => return Err(format!("unknown service status argument: {argument}")),
        }
    }
    if options.root.is_some() && options.prefix.is_some() {
        return Err("service status takes --root or --prefix, not both".to_owned());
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
    let mut options = ServeOptions::default();
    let mut open = None;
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
            "--open" | "--no-open" if inline.is_none() => {
                if open.replace(name == "--open").is_some() {
                    return Err("pass --open or --no-open once".to_owned());
                }
                options.open = name == "--open";
            }
            "--config" => {
                options.config = Some(PathBuf::from(parser.value(inline, "--config")?));
            }
            "--trusted-proxies" => {
                options.trusted_proxies = Some(parser.value(inline, "--trusted-proxies")?);
            }
            "--profile-namespace" => {
                options.profile_namespace = Some(parser.value(inline, "--profile-namespace")?);
            }
            "--host-mode" => options.host_mode = Some(parser.value(inline, "--host-mode")?),
            "--build-version" => {
                options.build_version = Some(parser.value(inline, "--build-version")?);
            }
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

fn parse_pair(mut parser: Parser) -> Result<Command, String> {
    let mut options = PairOptions::default();
    while let Some(argument) = parser.next() {
        let (name, inline) = split_flag(&argument);
        match name {
            "--root" => options.root = Some(PathBuf::from(parser.value(inline, "--root")?)),
            "--json" if inline.is_none() => options.json = true,
            "--scope" => {
                let scope = parser.value(inline, "--scope")?;
                if scope != "viewer" && scope != "operator" {
                    return Err(format!("--scope must be viewer or operator, got {scope}"));
                }
                options.scope = Some(scope);
            }
            _ => return Err(format!("unknown pair argument: {argument}")),
        }
    }
    Ok(Command::Pair(options))
}

fn parse_stop(mut parser: Parser) -> Result<Command, String> {
    let mut options = StopOptions::default();
    while let Some(argument) = parser.next() {
        let (name, inline) = split_flag(&argument);
        match name {
            "--root" => options.root = Some(PathBuf::from(parser.value(inline, "--root")?)),
            "--if-pid" => {
                let value = parser.value(inline, "--if-pid")?;
                options.if_pid = Some(
                    value
                        .parse()
                        .ok()
                        .filter(|pid| *pid > 0)
                        .ok_or_else(|| format!("--if-pid must be a process id, got {value}"))?,
                );
            }
            _ => return Err(format!("unknown stop argument: {argument}")),
        }
    }
    Ok(Command::Stop(options))
}

fn set_up_bind_mode(slot: &mut Option<String>, mode: &str) -> Result<(), String> {
    if let Some(existing) = slot.as_deref()
        && existing != mode
    {
        return Err("choose one bind mode for up".to_owned());
    }
    *slot = Some(mode.to_owned());
    Ok(())
}

fn parse_up(mut parser: Parser) -> Result<Command, String> {
    let mut options = UpOptions::default();
    while let Some(argument) = parser.next() {
        let (name, inline) = split_flag(&argument);
        match name {
            "--local-only" if inline.is_none() => {
                set_up_bind_mode(&mut options.bind_mode, "loopback")?;
            }
            "--tailnet" if inline.is_none() => {
                set_up_bind_mode(&mut options.bind_mode, "tailnet")?;
            }
            "--lan" if inline.is_none() => set_up_bind_mode(&mut options.bind_mode, "lan")?,
            "--bind-mode" => {
                let raw = parser.value(inline, "--bind-mode")?;
                let normalized = match raw.as_str() {
                    "loopback" | "local-only" | "local" => "loopback",
                    "tailnet" => "tailnet",
                    "lan" => "lan",
                    _ => {
                        return Err(format!(
                            "--bind-mode must be loopback, tailnet, or lan, got {raw}"
                        ));
                    }
                };
                set_up_bind_mode(&mut options.bind_mode, normalized)?;
            }
            "--no-service" if inline.is_none() => options.no_service = true,
            "--no-pair" if inline.is_none() => options.no_pair = true,
            "--root" => options.root = Some(PathBuf::from(parser.value(inline, "--root")?)),
            "--host" => options.host = Some(parser.value(inline, "--host")?),
            "--port" => options.port = Some(parse_port(parser.value(inline, "--port")?)?),
            "--relay-host" | "--relay-url" => {
                let value = parser.value(inline, name)?;
                let valid = url::Url::parse(&value).is_ok_and(|url| {
                    matches!(url.scheme(), "wss" | "https") && url.host_str().is_some()
                });
                if !valid {
                    return Err("--relay-url must be a wss:// or https:// URL.".to_owned());
                }
                options.relay_host = Some(value);
            }
            "--prefix" => {
                let _ = parser.value(inline, "--prefix")?;
            }
            _ => return Err(format!("unknown up argument: {argument}")),
        }
    }
    Ok(Command::Up(options))
}

fn parse_update(mut parser: Parser) -> Result<Command, String> {
    let mut options = UpdateOptions::default();
    while let Some(argument) = parser.next() {
        let (name, inline) = split_flag(&argument);
        match name {
            "--json" if inline.is_none() => options.json = true,
            "--channel" => {
                let channel = parser.value(inline, "--channel")?;
                if channel != "stable" && channel != "nightly" {
                    return Err(format!(
                        "--channel must be stable or nightly, got {channel}"
                    ));
                }
                options.channel = Some(channel);
            }
            "--prefix" => options.prefix = Some(PathBuf::from(parser.value(inline, "--prefix")?)),
            _ if !argument.starts_with('-') && options.version.is_none() => {
                options.version = Some(argument);
            }
            _ => return Err(format!("unknown update argument: {argument}")),
        }
    }
    if options.version.is_some() && options.channel.is_some() {
        return Err("pass a version or --channel, not both".to_owned());
    }
    Ok(Command::Update(options))
}

fn parse_uninstall(mut parser: Parser) -> Result<Command, String> {
    let mut options = UninstallOptions::default();
    while let Some(argument) = parser.next() {
        let (name, inline) = split_flag(&argument);
        match name {
            "--yes" if inline.is_none() => options.yes = true,
            "--json" if inline.is_none() => options.json = true,
            "--bin-dir" => {
                options.bin_dir = Some(PathBuf::from(parser.value(inline, "--bin-dir")?));
            }
            "--prefix" => options.prefix = Some(PathBuf::from(parser.value(inline, "--prefix")?)),
            _ => return Err(format!("unknown uninstall argument: {argument}")),
        }
    }
    Ok(Command::Uninstall(options))
}

fn parse_upgrade(mut parser: Parser) -> Result<Command, String> {
    let mut from = None;
    let mut prefix = None;
    let mut json = false;
    let mut resume = false;
    let mut abandon_journal = false;
    let mut confirm = false;
    while let Some(argument) = parser.next() {
        let (name, inline) = split_flag(&argument);
        match name {
            "--from" => from = Some(PathBuf::from(parser.value(inline, "--from")?)),
            "--prefix" => prefix = Some(PathBuf::from(parser.value(inline, "--prefix")?)),
            "--json" if inline.is_none() => json = true,
            "--resume" if inline.is_none() => resume = true,
            "--abandon-journal" if inline.is_none() => abandon_journal = true,
            "--confirm" if inline.is_none() => confirm = true,
            _ => return Err(format!("unknown upgrade argument: {argument}")),
        }
    }
    if resume && abandon_journal
        || abandon_journal && (!confirm || from.is_some())
        || !resume && !abandon_journal && confirm
    {
        return Err("invalid upgrade recovery options".to_owned());
    }
    if !resume && !abandon_journal && from.is_none() {
        return Err("upgrade requires --from <tarball>".to_owned());
    }
    Ok(Command::Upgrade(UpgradeOptions {
        from,
        resume,
        abandon_journal,
        confirm,
        prefix,
        json,
    }))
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
    fn upgrade_recovery_options() {
        assert_eq!(
            parse_ok(&[
                "upgrade",
                "--resume",
                "--from",
                "/tmp/a.tar.gz",
                "--prefix",
                "/tmp/p",
                "--json",
            ]),
            Command::Upgrade(UpgradeOptions {
                from: Some(PathBuf::from("/tmp/a.tar.gz")),
                resume: true,
                abandon_journal: false,
                confirm: false,
                prefix: Some(PathBuf::from("/tmp/p")),
                json: true,
            })
        );
        assert_eq!(
            parse_ok(&["upgrade", "--resume", "--confirm"]),
            Command::Upgrade(UpgradeOptions {
                from: None,
                resume: true,
                abandon_journal: false,
                confirm: true,
                prefix: None,
                json: false,
            })
        );
        assert_eq!(
            parse_ok(&["upgrade", "--abandon-journal", "--confirm"]),
            Command::Upgrade(UpgradeOptions {
                from: None,
                resume: false,
                abandon_journal: true,
                confirm: true,
                prefix: None,
                json: false,
            })
        );
        for args in [
            vec!["upgrade", "--abandon-journal"],
            vec!["upgrade", "--resume", "--abandon-journal", "--confirm"],
            vec!["upgrade", "--from", "/tmp/a.tar.gz", "--confirm"],
            vec![
                "upgrade",
                "--abandon-journal",
                "--confirm",
                "--from",
                "/tmp/a.tar.gz",
            ],
            vec!["upgrade", "--resume=1"],
        ] {
            let _ = parse_err(&args);
        }
    }

    #[test]
    fn up_relay_requires_secure_url() {
        let _ = parse_ok(&["up", "--relay-url", "wss://relay.example/host"]);
        let _ = parse_ok(&["up", "--relay-url", "https://relay.example"]);
        assert!(
            parse_err(&["up", "--relay-url", "http://relay.example"])
                .contains("wss:// or https://")
        );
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
                lines: DEFAULT_LOG_LINES,
                ..LogsOptions::default()
            })
        );
        assert_eq!(
            parse_ok(&["logs", "--root", "/tmp/root", "--lines", "25"]),
            Command::Logs(LogsOptions {
                root: Some(PathBuf::from("/tmp/root")),
                lines: 25,
                ..LogsOptions::default()
            })
        );
        assert_eq!(
            parse_ok(&["logs", "--lines=7"]),
            Command::Logs(LogsOptions {
                lines: 7,
                ..LogsOptions::default()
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
                prefix: None,
                json: false,
            })
        );
        assert_eq!(
            parse_ok(&["service", "status", "--root", "/tmp/root", "--json"]),
            Command::ServiceStatus(ServiceStatusOptions {
                root: Some(PathBuf::from("/tmp/root")),
                prefix: None,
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
        assert_eq!(
            parse_ok(&["service", "status", "--prefix", "/tmp/prefix"]),
            Command::ServiceStatus(ServiceStatusOptions {
                root: None,
                prefix: Some(PathBuf::from("/tmp/prefix")),
                json: false,
            })
        );
        assert_eq!(
            parse_err(&["service", "status", "--root", "/a", "--prefix", "/b"]),
            "service status takes --root or --prefix, not both"
        );
        assert_eq!(
            parse_err(&["service", "uninstall", "--prefix", "/b"]),
            "unknown service status argument: --prefix"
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
                ..ServeOptions::default()
            })
        );
    }

    #[test]
    fn serve_takes_the_server_config_and_web_app_options() {
        assert_eq!(
            parse_ok(&[
                "serve",
                "--config=/etc/poracode.json",
                "--trusted-proxies",
                "10.0.0.1,10.1.0.0/16",
                "--no-open",
            ]),
            Command::Serve(ServeOptions {
                config: Some(PathBuf::from("/etc/poracode.json")),
                trusted_proxies: Some("10.0.0.1,10.1.0.0/16".to_owned()),
                ..ServeOptions::default()
            })
        );
        parse_err(&["serve", "--open", "--no-open"]);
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

    #[test]
    fn headless_empty_args_parse_as_serve_and_standalone_commands_parse() {
        assert_eq!(
            parse_with_headless(Vec::new(), true),
            Ok(Command::Serve(ServeOptions::default()))
        );
        assert_eq!(
            parse_with_headless(Vec::new(), false),
            Err("missing command".to_owned())
        );
        assert_eq!(
            parse_ok(&["pair", "--root", "/tmp/root", "--json"]),
            Command::Pair(PairOptions {
                root: Some(PathBuf::from("/tmp/root")),
                json: true,
                scope: None,
            })
        );
        assert_eq!(
            parse_ok(&["stop", "--root=/tmp/root"]),
            Command::Stop(StopOptions {
                root: Some(PathBuf::from("/tmp/root")),
                if_pid: None,
            })
        );
        assert_eq!(
            parse_ok(&["stop", "--if-pid", "4242"]),
            Command::Stop(StopOptions {
                root: None,
                if_pid: Some(4242),
            })
        );
        assert!(parse_err(&["stop", "--if-pid", "0"]).contains("process id"));
        assert_eq!(
            parse_ok(&["up", "--local-only", "--no-service", "--port", "49200"]),
            Command::Up(UpOptions {
                root: None,
                bind_mode: Some("loopback".to_owned()),
                host: None,
                port: Some(49200),
                relay_host: None,
                no_service: true,
                no_pair: false,
            })
        );
        assert_eq!(
            parse_ok(&["update", "2.0.0-nightly.1", "--json"]),
            Command::Update(UpdateOptions {
                version: Some("2.0.0-nightly.1".to_owned()),
                channel: None,
                prefix: None,
                json: true,
            })
        );
        assert_eq!(
            parse_ok(&["uninstall", "--yes", "--json", "--bin-dir", "/tmp/bin"]),
            Command::Uninstall(UninstallOptions {
                prefix: None,
                bin_dir: Some(PathBuf::from("/tmp/bin")),
                yes: true,
                json: true,
            })
        );
        assert_eq!(
            parse_ok(&[
                "upgrade",
                "--from",
                "/tmp/poracode.tar.gz",
                "--prefix",
                "/tmp/prefix",
                "--json"
            ]),
            Command::Upgrade(UpgradeOptions {
                from: Some(PathBuf::from("/tmp/poracode.tar.gz")),
                resume: false,
                abandon_journal: false,
                confirm: false,
                prefix: Some(PathBuf::from("/tmp/prefix")),
                json: true,
            })
        );
        assert_eq!(
            parse_err(&["upgrade", "--json"]),
            "upgrade requires --from <tarball>"
        );
        assert_eq!(
            parse_ok(&[
                "serve",
                "--open",
                "--profile-namespace",
                "staging",
                "--host-mode",
                "cli",
                "--build-version",
                "2.1.0",
            ]),
            Command::Serve(ServeOptions {
                open: true,
                profile_namespace: Some("staging".to_owned()),
                host_mode: Some("cli".to_owned()),
                build_version: Some("2.1.0".to_owned()),
                ..ServeOptions::default()
            })
        );
        assert_eq!(
            parse_ok(&["pair", "--scope", "viewer", "--json"]),
            Command::Pair(PairOptions {
                root: None,
                json: true,
                scope: Some("viewer".to_owned()),
            })
        );
    }
}

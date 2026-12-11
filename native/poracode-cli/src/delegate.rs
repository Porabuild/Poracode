//! Delegate `serve` and `relay` to their installed Rust helpers.
//!
//! Both subcommands resolve the helper exactly like the runtime does
//! (`PORACODE_HOSTD_BIN` / `PORACODE_RELAY_BIN`, then sibling `resources`
//! trees), spawn it with inherited stdio, and exit with the child's status so
//! supervisors and service managers observe one process.

use std::ffi::OsString;
use std::path::Path;
use std::process::{Command, ExitStatus};

use crate::args::{RelayOptions, ServeOptions};
use crate::doctor::{HELPERS, HelperSpec};
use crate::resolve::{resolve_helper, resources_roots};
use crate::status::default_host_root;

fn spec_for(name: &str) -> Option<&'static HelperSpec> {
    HELPERS.iter().find(|spec| spec.name == name)
}

/// Build the `poracode-hostd` argument list.
pub fn serve_arguments(options: &ServeOptions, root: &Path) -> Vec<OsString> {
    let mut arguments: Vec<OsString> = vec![
        "--serve".into(),
        "--root".into(),
        root.as_os_str().to_os_string(),
    ];
    if let Some(host) = &options.host {
        arguments.push("--host".into());
        arguments.push(host.as_str().into());
    }
    if let Some(port) = options.port {
        arguments.push("--port".into());
        arguments.push(port.to_string().into());
    }
    if options.framed_ipc {
        arguments.push("--framed-ipc".into());
    }
    arguments.extend(options.passthrough.iter().map(OsString::from));
    arguments
}

/// Build the `poracode-relay` argument list.
pub fn relay_arguments(options: &RelayOptions) -> Vec<OsString> {
    let mut arguments: Vec<OsString> = vec!["--serve".into()];
    if let Some(host) = &options.host {
        arguments.push("--host".into());
        arguments.push(host.as_str().into());
    }
    if let Some(port) = options.port {
        arguments.push("--port".into());
        arguments.push(port.to_string().into());
    }
    arguments.extend(options.passthrough.iter().map(OsString::from));
    arguments
}

fn delegate(spec: &HelperSpec, arguments: &[OsString], noun: &str) -> i32 {
    let roots = resources_roots(None);
    let Some(binary) = resolve_helper(spec, &roots) else {
        eprintln!(
            "poracode-cli: {noun} binary was not found; set {} or stage resources/{}/<target>/{}",
            spec.env, spec.resource, spec.name
        );
        return 1;
    };
    match Command::new(&binary).args(arguments).status() {
        Ok(status) => exit_code(status),
        Err(error) => {
            eprintln!(
                "poracode-cli: could not run {} at {}: {error}",
                spec.name,
                binary.display()
            );
            1
        }
    }
}

fn exit_code(status: ExitStatus) -> i32 {
    if let Some(code) = status.code() {
        return code;
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::ExitStatusExt;
        if let Some(signal) = status.signal() {
            return 128 + signal;
        }
    }
    1
}

/// Resolve and run `poracode-hostd --serve ...`.
pub fn run_serve(options: &ServeOptions) -> i32 {
    let root = options.root.clone().unwrap_or_else(default_host_root);
    let arguments = serve_arguments(options, &root);
    match spec_for("poracode-hostd") {
        Some(spec) => delegate(spec, &arguments, "hostd"),
        None => {
            eprintln!("poracode-cli: hostd helper specification is missing");
            1
        }
    }
}

/// Resolve and run `poracode-relay --serve ...`.
pub fn run_relay(options: &RelayOptions) -> i32 {
    let arguments = relay_arguments(options);
    match spec_for("poracode-relay") {
        Some(spec) => delegate(spec, &arguments, "relay"),
        None => {
            eprintln!("poracode-cli: relay helper specification is missing");
            1
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    #[test]
    fn serve_arguments_forward_root_bind_flags_and_passthrough() {
        let options = ServeOptions {
            root: Some(PathBuf::from("/ignored")),
            host: Some("0.0.0.0".to_owned()),
            port: Some(8080),
            framed_ipc: true,
            passthrough: vec!["--shutdown-drain-ms".to_owned(), "5".to_owned()],
        };
        let arguments = serve_arguments(&options, Path::new("/root"));
        let rendered: Vec<String> = arguments
            .iter()
            .map(|argument| argument.to_string_lossy().into_owned())
            .collect();
        assert_eq!(
            rendered,
            vec![
                "--serve",
                "--root",
                "/root",
                "--host",
                "0.0.0.0",
                "--port",
                "8080",
                "--framed-ipc",
                "--shutdown-drain-ms",
                "5",
            ]
        );
    }

    #[test]
    fn relay_arguments_omit_absent_bind_flags() {
        let options = RelayOptions {
            host: None,
            port: None,
            passthrough: Vec::new(),
        };
        assert_eq!(relay_arguments(&options), vec![OsString::from("--serve")]);
    }
}

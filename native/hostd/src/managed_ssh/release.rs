//! The published standalone server, installed on an SSH machine.
//!
//! Every release publishes one self-contained server per operating system and
//! processor. The remote machine names the one it needs and downloads it
//! itself. A machine without internet access receives it from this host over
//! SSH instead. Both paths accept only the bytes named by the release's
//! `SHA256SUMS`, which this host reads over its own HTTPS connection.

use super::{
    Cancellation, bundle, command_result, command_result_with_input, posix_quote_remote_argument,
    ssh_base_args,
};
use serde_json::Value;
use sha2::{Digest as _, Sha256};
use std::{fmt::Write as _, fs, path::Path};

const RELEASE_BASE_URL: &str = "https://github.com/Porabuild/Poracode/releases/download";
/// Mirror for release files, shared with the installers and `poracode update`.
const RELEASE_BASE_URL_ENV: &str = "PORACODE_RELEASE_BASE_URL";
const TARGETS: [&str; 4] = ["linux-x64", "linux-arm64", "darwin-x64", "darwin-arm64"];
const MAX_CHECKSUMS_BYTES: u64 = 256 * 1024;
const MAX_PACKAGE_BYTES: u64 = 1024 * 1024 * 1024;
const MAX_SCRIPT_BYTES: usize = 512 * 1024;
const COMMAND_TIMEOUT_MS: u64 = 60_000;
/// A package is about 100 MB, and the machine's connection may be slow.
const TRANSFER_TIMEOUT_MS: u64 = 1_800_000;

/// The published server that matches this app.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct Release {
    version: String,
    base_url: String,
}

/// Remote scripts one installation runs.
pub(super) struct Scripts<'a> {
    pub(super) probe: &'a str,
    pub(super) prepare: &'a str,
    pub(super) release: &'a str,
    pub(super) install: &'a str,
}

/// Why an installation failed.
#[derive(Debug, PartialEq, Eq)]
pub(super) enum InstallError {
    /// Written for the user. Holds nothing the remote machine printed.
    Explained(String),
    /// Whatever the SSH command reported.
    Failed(String),
}

impl From<String> for InstallError {
    fn from(message: String) -> Self {
        Self::Failed(message)
    }
}

/// The remote machine, reached through OpenSSH.
pub(super) trait Remote {
    fn run(&self, script: &str, arguments: &[&str], timeout_ms: u64) -> Result<String, String>;
    fn upload(&self, file: &Path, destination: &str) -> Result<(), String>;
}

/// Downloads `url` into a file, checking its SHA-256 when one is given.
pub(super) type Fetch<'a> = dyn Fn(&str, &Path, Option<&str>, u64) -> Result<(), String> + 'a;

impl Release {
    pub(super) fn new(version: &str) -> Result<Self, String> {
        let base_url = std::env::var(RELEASE_BASE_URL_ENV)
            .ok()
            .map(|value| value.trim().trim_end_matches('/').to_owned())
            .filter(|value| !value.is_empty())
            .unwrap_or_else(|| RELEASE_BASE_URL.to_owned());
        Self::with_base_url(version, base_url)
    }

    fn with_base_url(version: &str, base_url: String) -> Result<Self, String> {
        if !valid_version(version) {
            return Err("Invalid Poracode release version.".into());
        }
        if !base_url.starts_with("https://") {
            return Err(format!("{RELEASE_BASE_URL_ENV} must be an https address."));
        }
        Ok(Self {
            version: version.to_owned(),
            base_url,
        })
    }

    pub(super) fn version(&self) -> &str {
        &self.version
    }

    /// Identity of this release on every remote machine. It depends on the
    /// version alone, so an environment can pin it before its machine is known.
    pub(super) fn runtime_hash(&self) -> String {
        let digest = Sha256::digest(format!("poracode-ssh-release-v1\0{}", self.version));
        digest.iter().fold(String::new(), |mut hex, byte| {
            let _ = write!(hex, "{byte:02x}");
            hex
        })
    }

    fn package(&self, target: &str) -> String {
        format!("poracode-{}-{target}.tar.gz", self.version)
    }

    fn url(&self, file: &str) -> String {
        format!("{}/v{}/{file}", self.base_url, self.version)
    }

    /// Make this release ready on the remote machine. Returns whether it had to
    /// be installed.
    pub(super) fn install(
        &self,
        remote: &dyn Remote,
        fetch: &Fetch<'_>,
        scripts: &Scripts<'_>,
        upload_id: &str,
        lock_wait_ms: u64,
        cancellation: &Cancellation<'_>,
    ) -> Result<bool, InstallError> {
        if [
            scripts.probe,
            scripts.prepare,
            scripts.release,
            scripts.install,
        ]
        .iter()
        .any(|script| script.len() > MAX_SCRIPT_BYTES)
        {
            return Err(InstallError::Failed(
                "SSH runtime install script exceeds its byte limit.".into(),
            ));
        }
        let hash = self.runtime_hash();
        let probe = remote.run(scripts.probe, &[&hash], COMMAND_TIMEOUT_MS)?;
        if last_line(&probe) == "ready" {
            return Ok(false);
        }
        let answer = remote.run(scripts.release, &["target"], COMMAND_TIMEOUT_MS)?;
        let target = package_target(last_line(&answer))?;
        cancellation.check()?;

        let scratch = tempfile::tempdir().map_err(|error| error.to_string())?;
        let package = self.package(target);
        let expected = self.expected_checksum(&package, scratch.path(), fetch)?;
        cancellation.check()?;

        remote.run(scripts.prepare, &[], COMMAND_TIMEOUT_MS)?;
        let archive_name = format!("{hash}-{upload_id}.tar.gz");
        let fetched = remote.run(
            scripts.release,
            &["fetch", &self.url(&package), &expected, &archive_name],
            TRANSFER_TIMEOUT_MS,
        )?;
        cancellation.check()?;
        if last_line(&fetched) != "fetched" {
            let local = scratch.path().join(&package);
            fetch(
                &self.url(&package),
                &local,
                Some(&expected),
                MAX_PACKAGE_BYTES,
            )
            .map_err(|reason| {
                InstallError::Explained(format!(
                    "Neither the SSH machine nor this computer could download Poracode {} ({reason}).",
                    self.version
                ))
            })?;
            cancellation.check()?;
            let verified = bundle::verified_upload_copy(&local, &expected, cancellation)?;
            fs::remove_file(&local).map_err(|error| error.to_string())?;
            remote.upload(
                verified.path(),
                &format!(".poracode/ssh/uploads/{archive_name}"),
            )?;
        }
        remote.run(
            scripts.install,
            &[&hash, &archive_name, &lock_wait_ms.to_string()],
            TRANSFER_TIMEOUT_MS,
        )?;
        Ok(true)
    }

    fn expected_checksum(
        &self,
        package: &str,
        scratch: &Path,
        fetch: &Fetch<'_>,
    ) -> Result<String, InstallError> {
        let path = scratch.join("SHA256SUMS");
        fetch(&self.url("SHA256SUMS"), &path, None, MAX_CHECKSUMS_BYTES).map_err(|reason| {
            InstallError::Explained(if reason == "http-error:404" {
                format!(
                    "Poracode {} has no published server for SSH machines.",
                    self.version
                )
            } else {
                format!(
                    "Could not read the Poracode {} release from this computer ({reason}). Check its internet connection.",
                    self.version
                )
            })
        })?;
        let sums = String::from_utf8(bundle::read_bounded(&path, MAX_CHECKSUMS_BYTES)?)
            .map_err(|_| "The Poracode release checksums are not readable.".to_owned())?;
        checksum_for(&sums, package).ok_or_else(|| {
            InstallError::Explained(format!(
                "Poracode {} has no published package {package}.",
                self.version
            ))
        })
    }
}

fn package_target(answer: &str) -> Result<&'static str, InstallError> {
    if let Some(target) = TARGETS.into_iter().find(|target| *target == answer) {
        return Ok(target);
    }
    Err(InstallError::Explained(
        match answer {
            "unsupported-system" => "Poracode can run over SSH on Linux and macOS only.",
            "unsupported-processor" => {
                "Poracode has no package for the processor in this SSH machine."
            }
            "unsupported-musl" => {
                "Poracode needs a glibc-based Linux. This SSH machine uses musl, as Alpine does."
            }
            "unsupported-tar" => "Install tar on the SSH machine, then connect again.",
            _ => "The SSH machine did not report which Poracode package it needs.",
        }
        .into(),
    ))
}

fn valid_version(version: &str) -> bool {
    let (core, pre) = version
        .split_once('-')
        .map_or((version, None), |(core, pre)| (core, Some(pre)));
    version.len() <= 64
        && core.split('.').count() == 3
        && core
            .split('.')
            .all(|part| !part.is_empty() && part.bytes().all(|byte| byte.is_ascii_digit()))
        && pre.is_none_or(|pre| {
            !pre.is_empty()
                && pre
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'-'))
        })
}

/// The checksum of `name` in `sha256sum` output.
fn checksum_for(sums: &str, name: &str) -> Option<String> {
    sums.lines().find_map(|line| {
        let (checksum, file) = line.trim_end().split_once(char::is_whitespace)?;
        let file = file.trim_start();
        (file.strip_prefix('*').unwrap_or(file) == name
            && checksum.len() == 64
            && checksum.bytes().all(|byte| byte.is_ascii_hexdigit()))
        .then(|| checksum.to_ascii_lowercase())
    })
}

/// A login banner can precede the script's own answer.
fn last_line(output: &str) -> &str {
    output.trim().lines().next_back().unwrap_or("").trim()
}

/// OpenSSH access to the machine named by `params`.
pub(super) struct SshRemote<'a> {
    pub(super) params: &'a Value,
    pub(super) cancellation: &'a Cancellation<'a>,
}

impl SshRemote<'_> {
    fn program(&self, key: &str, windows: &'static str, unix: &'static str) -> &str {
        self.params[key]
            .as_str()
            .filter(|value| !value.is_empty())
            .unwrap_or(if cfg!(windows) { windows } else { unix })
    }

    fn target(&self) -> Result<&str, String> {
        self.params["target"]
            .as_str()
            .ok_or_else(|| "Missing SSH target.".to_owned())
    }
}

impl Remote for SshRemote<'_> {
    fn run(&self, script: &str, arguments: &[&str], timeout_ms: u64) -> Result<String, String> {
        let mut args = ssh_base_args(self.params, false)?;
        args.extend([
            self.target()?.to_owned(),
            "sh".into(),
            "-s".into(),
            "--".into(),
        ]);
        for argument in arguments {
            args.push(posix_quote_remote_argument(argument)?);
        }
        command_result_with_input(
            self.program("sshCommand", "ssh.exe", "ssh"),
            &args,
            timeout_ms,
            Some(script.to_owned()),
            self.cancellation,
        )
    }

    fn upload(&self, file: &Path, destination: &str) -> Result<(), String> {
        let mut args = ssh_base_args(self.params, true)?;
        args.push(file.to_string_lossy().into_owned());
        args.push(format!("{}:{destination}", self.target()?));
        command_result(
            self.program("scpCommand", "scp.exe", "scp"),
            &args,
            TRANSFER_TIMEOUT_MS,
            self.cancellation,
        )
        .map(|_| ())
    }
}

#[cfg(test)]
#[path = "release/tests.rs"]
mod tests;

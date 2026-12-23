#![allow(clippy::unwrap_used, clippy::panic)]

use super::*;
use std::{cell::RefCell, sync::atomic::AtomicBool};

const SCRIPTS: Scripts<'static> = Scripts {
    probe: "probe",
    prepare: "prepare",
    release: "release",
    install: "install",
};
const PACKAGE: &[u8] = b"published server package";

fn sha256(bytes: &[u8]) -> String {
    Sha256::digest(bytes)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

fn release() -> Release {
    Release::with_base_url("2.1.0-nightly.202612230100", RELEASE_BASE_URL.into()).unwrap()
}

/// Answers like the remote scripts and records what this host asked for.
struct FakeRemote {
    ready: bool,
    target: &'static str,
    can_download: bool,
    calls: RefCell<Vec<String>>,
    uploaded: RefCell<Option<(Vec<u8>, String)>>,
}

impl FakeRemote {
    fn new(target: &'static str, can_download: bool) -> Self {
        Self {
            ready: false,
            target,
            can_download,
            calls: RefCell::default(),
            uploaded: RefCell::default(),
        }
    }
}

impl Remote for FakeRemote {
    fn run(&self, script: &str, arguments: &[&str], _: u64) -> Result<String, String> {
        self.calls
            .borrow_mut()
            .push(format!("{script} {}", arguments.join(" ")).trim().into());
        Ok(match (script, arguments.first().copied()) {
            ("probe", _) if self.ready => "ready\n".into(),
            ("probe", _) => "install\n".into(),
            ("release", Some("target")) => format!("Welcome to the machine\n{}\n", self.target),
            ("release", Some("fetch")) if self.can_download => "fetched\n".into(),
            ("release", Some("fetch")) => "unavailable\n".into(),
            _ => "ready\n".into(),
        })
    }

    fn upload(&self, file: &Path, destination: &str) -> Result<(), String> {
        let bytes = fs::read(file).map_err(|error| error.to_string())?;
        *self.uploaded.borrow_mut() = Some((bytes, destination.into()));
        Ok(())
    }
}

/// Serves one release that published `package`.
fn published(package: &str) -> impl Fn(&str, &Path, Option<&str>, u64) -> Result<(), String> {
    let sums = format!(
        "{}  install.sh\n{}  {package}\n",
        "0".repeat(64),
        sha256(PACKAGE)
    );
    let package_url = format!("{RELEASE_BASE_URL}/v{}/{package}", release().version());
    move |url, destination, expected, _| {
        let bytes = if url.ends_with("/SHA256SUMS") {
            sums.as_bytes()
        } else if url == package_url {
            assert_eq!(expected, Some(sha256(PACKAGE).as_str()));
            PACKAGE
        } else {
            return Err("http-error:404".into());
        };
        fs::write(destination, bytes).map_err(|error| error.to_string())
    }
}

fn explained(result: Result<bool, InstallError>) -> String {
    match result {
        Err(InstallError::Explained(message)) => message,
        other => panic!("expected an explained failure, got {other:?}"),
    }
}

fn install(remote: &FakeRemote, fetch: &Fetch<'_>) -> Result<bool, InstallError> {
    let flag = AtomicBool::new(false);
    release().install(
        remote,
        fetch,
        &SCRIPTS,
        "upload-1",
        540_000,
        &Cancellation::with_flag(&flag),
    )
}

#[test]
fn the_machine_downloads_the_package_for_its_own_system() {
    for target in TARGETS {
        let package = release().package(target);
        let remote = FakeRemote::new(target, true);
        assert_eq!(install(&remote, &published(&package)), Ok(true));

        let hash = release().runtime_hash();
        assert_eq!(
            *remote.calls.borrow(),
            [
                format!("probe {hash}"),
                "release target".into(),
                "prepare".into(),
                format!(
                    "release fetch {RELEASE_BASE_URL}/v2.1.0-nightly.202612230100/{package} {} {hash}-upload-1.tar.gz",
                    sha256(PACKAGE)
                ),
                format!("install {hash} {hash}-upload-1.tar.gz 540000"),
            ]
        );
        assert!(remote.uploaded.borrow().is_none());
    }
}

#[test]
fn a_machine_without_internet_receives_the_package_over_ssh() {
    let package = release().package("linux-arm64");
    let remote = FakeRemote::new("linux-arm64", false);
    assert_eq!(install(&remote, &published(&package)), Ok(true));

    let hash = release().runtime_hash();
    let (bytes, destination) = remote.uploaded.take().unwrap();
    assert_eq!(bytes, PACKAGE);
    assert_eq!(
        destination,
        format!(".poracode/ssh/uploads/{hash}-upload-1.tar.gz")
    );
    assert_eq!(
        remote.calls.borrow().last().unwrap(),
        &format!("install {hash} {hash}-upload-1.tar.gz 540000")
    );
}

#[test]
fn an_installed_release_needs_no_network() {
    let mut remote = FakeRemote::new("linux-x64", true);
    remote.ready = true;
    let offline = |_: &str, _: &Path, _: Option<&str>, _: u64| panic!("no download expected");
    assert_eq!(install(&remote, &offline), Ok(false));
    assert_eq!(remote.calls.borrow().len(), 1);
}

#[test]
fn a_package_with_other_bytes_is_never_sent() {
    let package = release().package("linux-x64");
    let serve = published(&package);
    let tampered = |url: &str, destination: &Path, expected: Option<&str>, limit: u64| {
        serve(url, destination, expected, limit)?;
        if url.ends_with(".tar.gz") {
            fs::write(destination, b"other bytes").map_err(|error| error.to_string())?;
        }
        Ok(())
    };
    let remote = FakeRemote::new("linux-x64", false);
    assert!(matches!(
        install(&remote, &tampered),
        Err(InstallError::Failed(message)) if message.contains("integrity")
    ));
    assert!(remote.uploaded.borrow().is_none());
    assert!(
        !remote
            .calls
            .borrow()
            .iter()
            .any(|call| call.starts_with("install"))
    );
}

#[test]
fn failures_name_their_cause() {
    let remote = FakeRemote::new("linux-x64", true);
    let missing = |_: &str, _: &Path, _: Option<&str>, _: u64| Err("http-error:404".to_owned());
    assert!(explained(install(&remote, &missing)).contains("no published server"));
    let offline = |_: &str, _: &Path, _: Option<&str>, _: u64| Err("download-failed".to_owned());
    assert!(explained(install(&remote, &offline)).contains("internet connection"));
    let other = published("poracode-2.1.0-nightly.202612230100-win32-x64.zip");
    assert!(explained(install(&remote, &other)).contains("no published package"));
}

#[test]
fn a_machine_without_a_package_is_told_why() {
    let offline = |_: &str, _: &Path, _: Option<&str>, _: u64| panic!("no download expected");
    for (answer, reason) in [
        ("unsupported-system", "Linux and macOS only"),
        ("unsupported-processor", "processor"),
        ("unsupported-musl", "glibc"),
        ("unsupported-tar", "Install tar"),
        // Any other answer never reaches a download address or the user.
        ("../../evil", "did not report"),
    ] {
        let remote = FakeRemote::new(answer, true);
        let message = explained(install(&remote, &offline));
        assert!(message.contains(reason), "{answer}: {message}");
        assert!(!message.contains("evil"));
        assert_eq!(remote.calls.borrow().len(), 2);
    }
}

#[test]
fn only_release_versions_and_https_mirrors_are_accepted() {
    for version in ["2.0.0", "2.0.0-nightly.202612221026"] {
        assert!(Release::with_base_url(version, RELEASE_BASE_URL.into()).is_ok());
    }
    for version in [
        "",
        "2.0",
        "2.0.0-",
        "v2.0.0",
        "2.0.0/../x",
        "2.0.0-a b",
        "2.0.x",
    ] {
        assert!(
            Release::with_base_url(version, RELEASE_BASE_URL.into()).is_err(),
            "{version}"
        );
    }
    assert!(Release::with_base_url("2.0.0", "http://mirror.example".into()).is_err());
}

#[test]
fn each_version_has_its_own_stable_identity() {
    let older = Release::with_base_url("2.0.0", RELEASE_BASE_URL.into()).unwrap();
    let mirrored = Release::with_base_url("2.0.0", "https://mirror.example".into()).unwrap();
    assert_eq!(older.runtime_hash(), mirrored.runtime_hash());
    assert_ne!(older.runtime_hash(), release().runtime_hash());
    // Remote machines keep installed releases under this name.
    assert_eq!(
        older.runtime_hash(),
        sha256(b"poracode-ssh-release-v1\x002.0.0")
    );
}

#[test]
fn checksums_accept_text_and_binary_lines() {
    let sum = "A".repeat(64);
    let sums = format!("{sum}  one.tar.gz\r\n{sum} *two.tar.gz\nshort  three.tar.gz\n");
    assert_eq!(checksum_for(&sums, "one.tar.gz"), Some("a".repeat(64)));
    assert_eq!(checksum_for(&sums, "two.tar.gz"), Some("a".repeat(64)));
    assert_eq!(checksum_for(&sums, "three.tar.gz"), None);
    assert_eq!(checksum_for(&sums, "tar.gz"), None);
}

//! `poracode update` for installs made by the one-line installers: a prefix
//! holding `releases/<id>` with `current` pointing at the active one.
//!
//! The archive is checked against the release's published `SHA256SUMS` before
//! anything is extracted. A running server or a registered service takes the
//! `upgrade` path, with its drain, backup and recovery. Otherwise the release is
//! installed beside the old one and `current` moves; nothing is started.
//!
//! `poracode up` from npx or a package manager uses the same steps to put its
//! release into the shared prefix, as a service cannot launch from a cache.

use std::cmp::Ordering;
use std::ffi::OsString;
use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::{fs, io};

use serde_json::{Value, json};

use super::{
    NativeCandidate, PrefixLock, abs_path, background_command, check_archive, current_release,
    entrypoint_digest, extract_archive, non_empty_env, perform_upgrade, qualify_staged_launcher,
    refuse_pending_migration, registration_present, resolve_hostd, strip_windows_verbatim_prefix,
    swap_current_link, upgrade_profile,
};
use crate::args::{UpdateOptions, UpgradeOptions};
use crate::resolve::{binary_file_name, release_root, release_version, target_ids};
use crate::status::{OwnerState, inspect};

const REPOSITORY: &str = "Porabuild/Poracode";
const MARKER: &str = "standalone.json";
const MAX_TEXT_BYTES: u64 = 64 * 1024 * 1024;
const MAX_ARCHIVE_BYTES: u64 = 1024 * 1024 * 1024;

struct Download<'a> {
    url: &'a str,
    /// Ask for JSON, which the release page answers with the release itself.
    json: bool,
    to: &'a Path,
    sha256: Option<&'a str>,
    max_bytes: u64,
}

/// What reaches outside the prefix, so a test never does.
struct Outside<'a> {
    /// Downloads a file, or gives the reason code of the helper.
    fetch: &'a dyn Fn(&Download<'_>) -> Result<(), String>,
    /// Runs the staged host's handshake and returns the release's version.
    probe: &'a dyn Fn(&Path) -> Result<String, String>,
    /// Whether a server or a registered service uses the prefix.
    in_use: &'a dyn Fn(&Path) -> Result<bool, String>,
    /// Replaces the running release of a prefix with an archive.
    upgrade: &'a dyn Fn(UpgradeOptions) -> Result<Value, String>,
}

struct Install {
    prefix: PathBuf,
    current: PathBuf,
    version: String,
    target: String,
}

pub(super) fn run(options: &UpdateOptions) -> Value {
    let outside = Outside {
        fetch: &download,
        probe: &|release| NativeCandidate::inspect(release, None).map(|found| found.version),
        in_use: &in_use,
        upgrade: &|options| perform_upgrade(&options),
    };
    update(options, &outside)
        .unwrap_or_else(|detail| json!({ "ok": false, "outcome": "failed", "detail": detail }))
}

fn update(options: &UpdateOptions, outside: &Outside<'_>) -> Result<Value, String> {
    let install = installed(options.prefix.as_deref())?;
    refuse_pending_migration(&install.prefix)?;
    let work = WorkDir::create(&install.prefix)?;
    let nightly = match options.channel.as_deref() {
        Some(channel) => channel == "nightly",
        None => is_nightly(&install.version),
    };
    let version = match options.version.as_deref() {
        Some(version) => explicit_version(version)?,
        None => latest(nightly, &work.0, outside)?,
    };
    if is_nightly(&version) != is_nightly(&install.version) {
        return Err("Stable and nightly use separate profiles. Install the other channel in a separate prefix instead of switching this installation.".into());
    }
    let answer = |outcome: &str, detail: String| {
        json!({
            "ok": true, "outcome": outcome, "version": version, "previous": install.version,
            "prefix": install.prefix, "detail": detail,
        })
    };
    if version == install.version {
        return Ok(answer(
            "current",
            format!("Poracode {version} is already current."),
        ));
    }
    if !options.json {
        eprintln!("Downloading Poracode {version} for {}...", install.target);
    }
    let archive = download_archive(&version, &install.target, &work.0, outside)?;
    if (outside.in_use)(&install.prefix)? {
        (outside.upgrade)(UpgradeOptions {
            from: Some(archive),
            prefix: Some(install.prefix.clone()),
            ..UpgradeOptions::default()
        })?;
        return Ok(answer(
            "upgraded",
            format!(
                "Updated Poracode {} to {version} and restarted the server.",
                install.version
            ),
        ));
    }
    let removed = place(
        &install.prefix,
        Some(&install.current),
        &archive,
        (&version, &install.target),
        outside,
    )?;
    let removed = match removed {
        0 => String::new(),
        count => format!(" Removed {count} older release(s)."),
    };
    Ok(answer(
        "installed",
        format!(
            "Updated Poracode {} to {version}. The previous release is kept.{removed}",
            install.version
        ),
    ))
}

/// A folder in the prefix that is gone when the update ends.
struct WorkDir(PathBuf);

impl WorkDir {
    fn create(prefix: &Path) -> Result<Self, String> {
        let path = prefix.join(format!(".update-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&path)
            .map_err(|error| format!("could not create {}: {error}", path.display()))?;
        Ok(Self(path))
    }
}

impl Drop for WorkDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

/// The version and target a self-contained release declares.
fn marker(release: &Path) -> Option<(String, String)> {
    let marker: Value = serde_json::from_slice(&fs::read(release.join(MARKER)).ok()?).ok()?;
    if marker["kind"] != "poracode-standalone-runtime" {
        return None;
    }
    let version = marker["version"].as_str().filter(|text| is_version(text))?;
    let target = marker["target"].as_str().unwrap_or_default();
    Some((version.to_owned(), target.to_owned()))
}

fn installed(explicit: Option<&Path>) -> Result<Install, String> {
    let prefix = match explicit {
        Some(prefix) => abs_path(prefix),
        None => release_root()
            .filter(|release| marker(release).is_some())
            .and_then(|release| {
                let releases = release.parent()?;
                let prefix = releases.parent()?;
                (releases.file_name()? == "releases" && prefix.join("current").exists())
                    .then(|| prefix.to_owned())
            })
            .ok_or("This poracode was not installed by the one-line installer. Update it with what installed it (the desktop app's updater, Homebrew, Scoop, the AUR, or npx poracode@latest), or pass --prefix for a one-line-installer prefix.")?,
    };
    let prefix = fs::canonicalize(&prefix)
        .map(strip_windows_verbatim_prefix)
        .map_err(|error| format!("Cannot resolve {}: {error}", prefix.display()))?;
    let current = current_release(&prefix)?.ok_or_else(|| {
        format!(
            "{} has no current release link; it is not an installed prefix.",
            prefix.display()
        )
    })?;
    let (version, target) = marker(&current).ok_or_else(|| {
        format!(
            "{} is not a self-contained release; upgrade it with poracode upgrade --from <tarball>.",
            current.display()
        )
    })?;
    Ok(Install {
        prefix,
        current,
        version,
        target,
    })
}

/// `1.2.3`, with an optional pre-release suffix.
fn is_version(text: &str) -> bool {
    let (core, suffix) = match text.split_once('-') {
        Some((core, suffix)) => (core, Some(suffix)),
        None => (text, None),
    };
    let numbers: Vec<&str> = core.split('.').collect();
    numbers.len() == 3
        && numbers.iter().all(|part| is_number(part))
        && suffix.is_none_or(|suffix| {
            !suffix.is_empty()
                && suffix
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'-'))
        })
}

fn is_number(text: &str) -> bool {
    !text.is_empty() && text.bytes().all(|byte| byte.is_ascii_digit())
}

fn is_nightly(version: &str) -> bool {
    is_version(version)
        && version
            .split_once("-nightly.")
            .is_some_and(|(_, build)| is_number(build))
}

fn explicit_version(text: &str) -> Result<String, String> {
    let version = text.trim();
    let version = version.strip_prefix('v').unwrap_or(version);
    is_version(version)
        .then(|| version.to_owned())
        .ok_or_else(|| format!("Invalid version \"{text}\"."))
}

/// The newest published version of a channel.
fn latest(nightly: bool, work: &Path, outside: &Outside<'_>) -> Result<String, String> {
    // The release page is not rate-limited like the API, but names only the
    // newest stable release.
    let url = if nightly {
        format!("https://api.github.com/repos/{REPOSITORY}/releases?per_page=100")
    } else {
        format!("https://github.com/{REPOSITORY}/releases/latest")
    };
    let path = work.join("releases.json");
    (outside.fetch)(&Download {
        url: &url,
        json: true,
        to: &path,
        sha256: None,
        max_bytes: MAX_TEXT_BYTES,
    })
    .map_err(|code| format!("Could not look up the latest release ({code}); pass a version."))?;
    let found: Value = fs::read(&path)
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .ok_or("GitHub returned an unexpected response; pass a version.")?;
    let version = |release: &Value| {
        let version = release["tag_name"].as_str()?.strip_prefix('v')?;
        let wanted = if nightly {
            is_nightly(version)
        } else {
            is_version(version) && !version.contains('-')
        };
        wanted.then(|| version.to_owned())
    };
    if nightly {
        found
            .as_array()
            .and_then(|all| all.iter().find_map(version))
    } else {
        version(&found)
    }
    .ok_or_else(|| {
        let channel = if nightly { "nightly" } else { "stable" };
        format!("No {channel} release was found; pass a version.")
    })
}

/// The digest `SHA256SUMS` lists for `name` (`<sha256>  [*]<name>` lines).
fn published_digest(sums: &str, name: &str) -> Option<String> {
    sums.lines().find_map(|line| {
        let (digest, file) = line.trim().split_once(char::is_whitespace)?;
        let file = file.trim_start();
        (file.strip_prefix('*').unwrap_or(file) == name
            && digest.len() == 64
            && digest.bytes().all(|byte| byte.is_ascii_hexdigit()))
        .then(|| digest.to_ascii_lowercase())
    })
}

fn download_archive(
    version: &str,
    target: &str,
    work: &Path,
    outside: &Outside<'_>,
) -> Result<PathBuf, String> {
    let extension = if target.starts_with("win32-") {
        "zip"
    } else {
        "tar.gz"
    };
    let name = format!("poracode-{version}-{target}.{extension}");
    let base = non_empty_env("PORACODE_RELEASE_BASE_URL")
        .unwrap_or_else(|| format!("https://github.com/{REPOSITORY}/releases/download"));
    let release = format!("{}/v{version}", base.trim_end_matches('/'));
    let sums = work.join("SHA256SUMS");
    let failed = |url: &str, code: &str| match code {
        "invalid-url" => format!("Could not download {url}: a public https address is needed."),
        _ => format!("Could not download {url} ({code})."),
    };
    let url = format!("{release}/SHA256SUMS");
    (outside.fetch)(&Download {
        url: &url,
        json: false,
        to: &sums,
        sha256: None,
        max_bytes: MAX_TEXT_BYTES,
    })
    .map_err(|code| match code.as_str() {
        "http-error:404" => format!(
            "Release {version} publishes no SHA256SUMS; it does not exist or predates the self-contained CLI."
        ),
        code => failed(&url, code),
    })?;
    let sums = fs::read_to_string(&sums).map_err(|_| "SHA256SUMS is not readable.")?;
    let digest = published_digest(&sums, &name)
        .ok_or_else(|| format!("Release {version} has no self-contained archive for {target}."))?;
    let archive = work.join(&name);
    let url = format!("{release}/{name}");
    (outside.fetch)(&Download {
        url: &url,
        json: false,
        to: &archive,
        sha256: Some(&digest),
        max_bytes: MAX_ARCHIVE_BYTES,
    })
    .map_err(|code| match code.as_str() {
        "sha256-mismatch" => format!("Checksum mismatch for {name}; nothing was changed."),
        code => failed(&url, code),
    })?;
    Ok(archive)
}

/// Whether a server owns the profile or a service launches this prefix. An
/// uncertain owner counts, as `upgrade` then refuses and says why.
fn in_use(prefix: &Path) -> Result<bool, String> {
    let root = upgrade_profile(prefix)?;
    for marker in [
        prefix.join(".native-service-profile-v1.json"),
        prefix.join("service-registration.json"),
        root.join(".native-service-v1.json"),
    ] {
        if registration_present(&marker)? {
            return Ok(true);
        }
    }
    let status = inspect(&root);
    Ok(status.error.is_some() || status.owner != OwnerState::Stopped)
}

/// Installs an archive of a version and target beside the active release and
/// makes it the active one. Returns how many older releases were removed.
fn place(
    prefix: &Path,
    active: Option<&Path>,
    archive: &Path,
    (version, target): (&str, &str),
    outside: &Outside<'_>,
) -> Result<usize, String> {
    let lock = PrefixLock::acquire(prefix, &format!("update-{version}"))?;
    refuse_pending_migration(prefix)?;
    if current_release(prefix)?.as_deref() != active {
        return Err("The current release changed during the download; try again.".into());
    }
    check_archive(archive)?;
    let releases = prefix.join("releases");
    fs::create_dir_all(&releases)
        .map_err(|error| format!("could not create {}: {error}", releases.display()))?;
    let release = releases.join(version);
    if active == Some(release.as_path()) {
        return Err("The active release is stored under the requested version.".into());
    }
    if registration_present(&release)? {
        retire(&release)
            .map_err(|error| format!("could not replace {}: {error}", release.display()))?;
    }
    fs::create_dir(&release)
        .map_err(|error| format!("could not create {}: {error}", release.display()))?;
    let staged = extract_archive(archive, &release).and_then(|()| {
        qualify_staged_launcher(&release)?;
        let declared = marker(&release).ok_or("The archive is not a self-contained release.")?;
        if declared != (version.to_owned(), target.to_owned())
            || (outside.probe)(&release)? != version
        {
            return Err(format!(
                "The archive is not Poracode {version} for {target}."
            ));
        }
        lock.check()?;
        swap_current_link(prefix, &prefix.join("current"), version, &release)
    });
    if let Err(error) = staged {
        let _ = retire(&release);
        return Err(format!("{error} The installed release is unchanged."));
    }
    let keep: Vec<&Path> = [Some(release.as_path()), active]
        .into_iter()
        .flatten()
        .collect();
    Ok(prune(prefix, &keep))
}

/// Runs this command line from the shared prefix when this CLI cannot carry a
/// service itself, first installing its release there. `None` when it can.
pub(super) fn run_shared(confirm: &dyn Fn() -> bool) -> Result<Option<i32>, String> {
    let Some(release) = release_root() else {
        return Ok(None);
    };
    if release
        .parent()
        .is_some_and(|dir| dir.ends_with("releases"))
    {
        return Ok(None);
    }
    let (version, target) = marker(&release)
        .or_else(|| Some((release_version()?, String::new())))
        .filter(|(version, _)| is_version(version))
        .ok_or("The running release has no valid version.")?;
    let target = if target.is_empty() {
        target_ids().pop().unwrap_or_default()
    } else {
        target
    };
    let outside = Outside {
        fetch: &download,
        probe: &|release| NativeCandidate::inspect(release, None).map(|found| found.version),
        in_use: &in_use,
        upgrade: &|options| perform_upgrade(&options),
    };
    let release = share(&shared_prefix()?, (&version, &target), confirm, &outside)?;
    let launcher = release.join("bin").join(binary_file_name("poracode"));
    let status = std::process::Command::new(&launcher)
        .args(std::env::args_os().skip(1).collect::<Vec<OsString>>())
        // It names the release that started this command, not the installed one.
        .env_remove("PORACODE_APP_VERSION")
        .status()
        .map_err(|error| format!("cannot run {}: {error}", launcher.display()))?;
    Ok(Some(status.code().unwrap_or(1)))
}

/// Mirrors `defaultCliInstallPrefix` in `packages/poracode-cli`.
fn shared_prefix() -> Result<PathBuf, String> {
    if let Some(path) = non_empty_env("PORACODE_INSTALL_DIR") {
        return Ok(abs_path(Path::new(&path)));
    }
    let home = home().ok_or("The home directory is unavailable; set PORACODE_INSTALL_DIR.")?;
    let storage = if cfg!(windows) {
        non_empty_env("LOCALAPPDATA")
            .map_or_else(|| home.join("AppData").join("Local"), PathBuf::from)
            .join("Poracode")
    } else {
        home.join(".local").join("share").join("poracode")
    };
    Ok(storage.join("server"))
}

/// The active release of the shared prefix, at least as new as `version`.
fn share(
    prefix: &Path,
    (version, target): (&str, &str),
    confirm: &dyn Fn() -> bool,
    outside: &Outside<'_>,
) -> Result<PathBuf, String> {
    super::ensure_private_dir(prefix)?;
    let prefix = fs::canonicalize(prefix)
        .map(strip_windows_verbatim_prefix)
        .map_err(|error| format!("Cannot resolve {}: {error}", prefix.display()))?;
    let Some(current) = current_release(&prefix)? else {
        let foreign = fs::read_dir(&prefix)
            .map_err(|error| error.to_string())?
            .flatten()
            .any(|entry| entry.file_name() != "releases")
            || fs::read_dir(prefix.join("releases")).is_ok_and(|mut dir| dir.next().is_some());
        if foreign {
            return Err(format!(
                "{} is not empty and has no active release; it was not changed.",
                prefix.display()
            ));
        }
        eprintln!("Installing Poracode {version} in {}...", prefix.display());
        let work = WorkDir::create(&prefix)?;
        let archive = match local_archive()? {
            Some(archive) => archive,
            None => download_archive(version, target, &work.0, outside)?,
        };
        place(&prefix, None, &archive, (version, target), outside)?;
        return current_release(&prefix)?.ok_or_else(|| "The install did not finish.".to_owned());
    };
    let (installed, _) = marker(&current)
        .ok_or_else(|| format!("{} is not a self-contained release.", current.display()))?;
    if is_nightly(version) != is_nightly(&installed) {
        return Err("Stable and nightly use separate profiles and prefixes; the installed release was not changed.".into());
    }
    match compare_versions(version, &installed) {
        Ordering::Equal => return Ok(current),
        Ordering::Less => {
            eprintln!("Keeping the newer installed Poracode {installed}.");
            return Ok(current);
        }
        Ordering::Greater => {}
    }
    if (outside.in_use)(&prefix)? && !confirm() {
        return Err("Nothing was changed; the background service keeps running.".into());
    }
    let options = UpdateOptions {
        version: Some(version.to_owned()),
        prefix: Some(prefix.clone()),
        ..UpdateOptions::default()
    };
    let updated = update(&options, outside)?;
    eprintln!("{}", updated["detail"].as_str().unwrap_or_default());
    current_release(&prefix)?.ok_or_else(|| "The update did not finish.".to_owned())
}

/// The archive that `PORACODE_SERVER_TARBALL` names, checked against the digest
/// that must come with it.
fn local_archive() -> Result<Option<PathBuf>, String> {
    let (path, digest) = (
        non_empty_env("PORACODE_SERVER_TARBALL"),
        non_empty_env("PORACODE_SERVER_TARBALL_SHA256"),
    );
    match (path, digest) {
        (None, None) => Ok(None),
        (Some(path), Some(digest)) => {
            let path = abs_path(Path::new(&path));
            if entrypoint_digest(&path)? != digest {
                return Err("Checksum mismatch for the local server archive.".into());
            }
            Ok(Some(path))
        }
        _ => Err(
            "PORACODE_SERVER_TARBALL and PORACODE_SERVER_TARBALL_SHA256 must be set together."
                .into(),
        ),
    }
}

/// Orders two valid versions as semver does.
fn compare_versions(a: &str, b: &str) -> Ordering {
    let number = |text: &str| {
        (
            text.trim_start_matches('0').len(),
            text.trim_start_matches('0').to_owned(),
        )
    };
    let part = |a: &str, b: &str| match (is_number(a), is_number(b)) {
        (true, true) => number(a).cmp(&number(b)),
        (true, false) => Ordering::Less,
        (false, true) => Ordering::Greater,
        (false, false) => a.cmp(b),
    };
    let parts = |a: &str, b: &str| {
        let (mut a, mut b) = (a.split('.'), b.split('.'));
        loop {
            match (a.next(), b.next()) {
                (None, None) => return Ordering::Equal,
                (None, Some(_)) => return Ordering::Less,
                (Some(_), None) => return Ordering::Greater,
                (Some(a), Some(b)) => match part(a, b) {
                    Ordering::Equal => {}
                    order => return order,
                },
            }
        }
    };
    let split = |text: &str| match text.split_once('-') {
        Some((core, suffix)) => (core.to_owned(), Some(suffix.to_owned())),
        None => (text.to_owned(), None),
    };
    let ((core_a, pre_a), (core_b, pre_b)) = (split(a), split(b));
    parts(&core_a, &core_b).then_with(|| match (pre_a, pre_b) {
        (None, None) => Ordering::Equal,
        (None, Some(_)) => Ordering::Greater,
        (Some(_), None) => Ordering::Less,
        (Some(a), Some(b)) => parts(&a, &b),
    })
}

/// Moves a release out of the way before deleting it. The move fails for one
/// that is running on Windows, which then stays whole.
fn retire(release: &Path) -> io::Result<()> {
    let aside = release.with_file_name(format!(".retired-{}", uuid::Uuid::new_v4()));
    fs::rename(release, &aside)?;
    let _ = fs::remove_dir_all(aside);
    Ok(())
}

/// Removes the self-contained releases other than `keep`, with their terminal
/// UI downloads. Anything else in the folder is left alone.
fn prune(prefix: &Path, keep: &[&Path]) -> usize {
    let Ok(entries) = fs::read_dir(prefix.join("releases")) else {
        return 0;
    };
    let kept: Vec<String> = keep
        .iter()
        .filter_map(|release| marker(release))
        .map(|(version, _)| version)
        .collect();
    let mut removed = 0;
    for entry in entries.flatten() {
        let path = entry.path();
        if !entry.file_type().is_ok_and(|kind| kind.is_dir()) || keep.contains(&path.as_path()) {
            continue;
        }
        if entry.file_name().to_string_lossy().starts_with('.') {
            continue;
        }
        let Some((version, _)) = marker(&path) else {
            continue;
        };
        if retire(&path).is_ok() {
            removed += 1;
            if !kept.contains(&version)
                && let Some(cache) = tui_cache()
            {
                let _ = fs::remove_dir_all(cache.join(version));
            }
        }
    }
    removed
}

fn home() -> Option<PathBuf> {
    non_empty_env(if cfg!(windows) { "USERPROFILE" } else { "HOME" }).map(PathBuf::from)
}

/// Mirrors `resolveTuiCacheRoot` in `src/server/cliTuiDownload.ts`.
fn tui_cache() -> Option<PathBuf> {
    if let Some(path) = non_empty_env("PORACODE_TUI_CACHE_DIR") {
        return Some(abs_path(Path::new(&path)));
    }
    let cache = if cfg!(windows) {
        non_empty_env("LOCALAPPDATA")
            .map(PathBuf::from)
            .or_else(|| Some(home()?.join("AppData").join("Local")))?
    } else if cfg!(target_os = "macos") {
        home()?.join("Library").join("Caches")
    } else {
        non_empty_env("XDG_CACHE_HOME")
            .map(PathBuf::from)
            .or_else(|| Some(home()?.join(".cache")))?
    };
    Some(cache.join("poracode").join("tui"))
}

/// Downloads through this release's host, which has the HTTPS client.
fn download(download: &Download<'_>) -> Result<(), String> {
    let temp = download
        .to
        .with_file_name(format!(".poracode-download-{}.tmp", uuid::Uuid::new_v4()));
    let request = json!({
        "url": download.url, "json": download.json, "destPath": download.to, "tempPath": temp,
        "sha256": download.sha256, "maxBytes": download.max_bytes,
    });
    let mut child = background_command(resolve_hostd()?)
        .arg("--runtime-download-stdio")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|error| format!("cannot start the downloader: {error}"))?;
    if let Some(mut stdin) = child.stdin.take() {
        // A helper that ended early says why in its output.
        let _ = stdin.write_all(request.to_string().as_bytes());
    }
    let output = child
        .wait_with_output()
        .map_err(|error| error.to_string())?;
    let last: Value = String::from_utf8_lossy(&output.stdout)
        .lines()
        .last()
        .and_then(|line| serde_json::from_str(line).ok())
        .unwrap_or_default();
    match last["kind"].as_str() {
        Some("done") if output.status.success() => Ok(()),
        _ => {
            let code = last["code"].as_str().unwrap_or("download-failed");
            Err(match last["status"].as_u64() {
                Some(status) => format!("{code}:{status}"),
                None => code.to_owned(),
            })
        }
    }
}

#[cfg(test)]
mod tests;

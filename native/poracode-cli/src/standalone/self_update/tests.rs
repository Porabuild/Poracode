#![allow(clippy::expect_used, clippy::panic, clippy::unwrap_used)]

use std::cell::RefCell;
use std::collections::HashMap;

use sha2::{Digest as _, Sha256};

use super::*;

const TARGET: &str = if cfg!(windows) {
    "win32-x64"
} else {
    "linux-x64"
};

/// A self-contained release with a launcher, as the archives hold.
fn write_release(directory: &Path, version: &str) {
    fs::create_dir_all(directory.join("bin")).unwrap();
    let marker = json!({
        "formatVersion": 2, "kind": "poracode-standalone-runtime",
        "version": version, "target": TARGET,
    });
    fs::write(directory.join(MARKER), marker.to_string()).unwrap();
    let launcher = directory.join("bin").join(if cfg!(windows) {
        "poracode.cmd"
    } else {
        "poracode"
    });
    fs::write(&launcher, version).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&launcher, fs::Permissions::from_mode(0o755)).unwrap();
    }
}

fn install(directory: &Path, versions: &[&str]) -> PathBuf {
    let prefix = directory.join("prefix");
    for version in versions {
        write_release(&prefix.join("releases").join(version), version);
    }
    let prefix = strip_windows_verbatim_prefix(fs::canonicalize(prefix).unwrap());
    let active = versions.last().unwrap();
    let release = prefix.join("releases").join(active);
    swap_current_link(&prefix, &prefix.join("current"), active, &release).unwrap();
    prefix
}

/// The published files by address; anything else answers 404.
#[derive(Default)]
struct Published {
    files: HashMap<String, Vec<u8>>,
    asked: RefCell<Vec<(String, bool)>>,
}

impl Published {
    fn release(directory: &Path, version: &str) -> Self {
        let source = directory.join(format!("source-{version}"));
        write_release(&source, version);
        let extension = if cfg!(windows) { "zip" } else { "tar.gz" };
        let archive = directory.join(format!("{version}.{extension}"));
        let packed = background_command(super::super::resolve_tar_program())
            .arg("-acf")
            .arg(&archive)
            .arg("-C")
            .arg(&source)
            .arg(".")
            .output()
            .unwrap();
        assert!(packed.status.success(), "{packed:?}");
        let bytes = fs::read(archive).unwrap();
        let digest: String = Sha256::digest(&bytes)
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect();
        let name = format!("poracode-{version}-{TARGET}.{extension}");
        let base = format!("https://github.com/{REPOSITORY}/releases/download/v{version}");
        let files = HashMap::from([
            (
                format!("{base}/SHA256SUMS"),
                format!("{digest}  {name}\n").into_bytes(),
            ),
            (format!("{base}/{name}"), bytes),
        ]);
        Self {
            files,
            ..Self::default()
        }
    }

    fn fetch(&self, download: &Download<'_>) -> Result<(), String> {
        self.asked
            .borrow_mut()
            .push((download.url.to_owned(), download.json));
        let bytes = self.files.get(download.url).ok_or("http-error:404")?;
        let digest: String = Sha256::digest(bytes)
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect();
        if download.sha256.is_some_and(|expected| expected != digest) {
            return Err("sha256-mismatch".to_owned());
        }
        fs::write(download.to, bytes).map_err(|error| error.to_string())
    }
}

fn update_with(
    prefix: &Path,
    version: Option<&str>,
    published: &Published,
) -> Result<Value, String> {
    let unused = |_: UpgradeOptions| unreachable!("nothing is running");
    update_running(prefix, version, published, false, &unused)
}

fn update_running(
    prefix: &Path,
    version: Option<&str>,
    published: &Published,
    running: bool,
    upgrade: &dyn Fn(UpgradeOptions) -> Result<Value, String>,
) -> Result<Value, String> {
    let options = UpdateOptions {
        version: version.map(str::to_owned),
        prefix: Some(prefix.to_owned()),
        json: true,
        ..UpdateOptions::default()
    };
    let outside = Outside {
        fetch: &|download| published.fetch(download),
        probe: &|release| {
            let found = marker(release).ok_or("no marker")?;
            Ok(found.0)
        },
        in_use: &|_| Ok(running),
        upgrade,
    };
    update(&options, &outside)
}

fn releases(prefix: &Path) -> Vec<String> {
    let mut names: Vec<String> = fs::read_dir(prefix.join("releases"))
        .unwrap()
        .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
    names.sort();
    names
}

fn active(prefix: &Path) -> String {
    marker(&current_release(prefix).unwrap().unwrap())
        .unwrap()
        .0
}

#[test]
fn a_newer_nightly_is_found_checked_and_made_active() {
    let dir = tempfile::tempdir().unwrap();
    let old = ["2.0.0-nightly.1", "2.0.0-nightly.2", "2.0.0-nightly.3"];
    let prefix = install(dir.path(), &old);
    // Not a release, so not this command's to remove.
    fs::create_dir(prefix.join("releases/notes")).unwrap();
    let mut published = Published::release(dir.path(), "2.0.0-nightly.4");
    let list = format!("https://api.github.com/repos/{REPOSITORY}/releases?per_page=100");
    let tags = json!([
        { "tag_name": "v1.8.2" }, { "tag_name": "v2.0.0-nightly.4" },
        { "tag_name": "v2.0.0-nightly.3" },
    ]);
    published
        .files
        .insert(list.clone(), tags.to_string().into_bytes());

    let result = update_with(&prefix, None, &published).unwrap();
    assert_eq!(result["outcome"], "installed", "{result}");
    assert_eq!(result["version"], "2.0.0-nightly.4");
    assert_eq!(result["previous"], "2.0.0-nightly.3");
    assert_eq!(active(&prefix), "2.0.0-nightly.4");
    assert_eq!(
        releases(&prefix),
        ["2.0.0-nightly.3", "2.0.0-nightly.4", "notes"],
        "the previous release stays and older ones go"
    );
    assert_eq!(published.asked.borrow()[0], (list, true));
    let left: Vec<_> = fs::read_dir(&prefix)
        .unwrap()
        .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
        .filter(|name| name.starts_with('.') || name == "upgrade.lock")
        .collect();
    assert!(left.is_empty(), "{left:?}");

    let again = update_with(&prefix, None, &published).unwrap();
    assert_eq!(again["outcome"], "current", "{again}");
}

#[test]
fn a_running_server_is_replaced_through_the_upgrade_path() {
    let dir = tempfile::tempdir().unwrap();
    let prefix = install(dir.path(), &["2.0.0", "2.0.1"]);
    let published = Published::release(dir.path(), "2.0.2");
    let upgraded = RefCell::new(None);
    let upgrade = |options: UpgradeOptions| {
        assert!(
            options
                .from
                .as_ref()
                .is_some_and(|archive| archive.is_file())
        );
        *upgraded.borrow_mut() = options.prefix;
        Ok(json!({ "ok": true }))
    };
    let result = update_running(&prefix, Some("2.0.2"), &published, true, &upgrade).unwrap();
    assert_eq!(result["outcome"], "upgraded", "{result}");
    assert_eq!(upgraded.borrow().as_deref(), Some(prefix.as_path()));
    // A registered service may still launch an earlier release.
    assert_eq!(releases(&prefix), ["2.0.0", "2.0.1"]);

    let refuse = |_: UpgradeOptions| Err("the owner is uncertain".to_owned());
    let error = update_running(&prefix, Some("2.0.2"), &published, true, &refuse).unwrap_err();
    assert_eq!(error, "the owner is uncertain");
}

#[test]
fn a_bad_archive_leaves_the_install_as_it_was() {
    let dir = tempfile::tempdir().unwrap();
    let prefix = install(dir.path(), &["2.0.0"]);
    let mut published = Published::release(dir.path(), "2.0.1");
    let unchanged = |published: &Published, version: &str, reason: &str| {
        let error = update_with(&prefix, Some(version), published).unwrap_err();
        assert!(error.contains(reason), "{error}");
        assert_eq!(active(&prefix), "2.0.0");
        assert_eq!(releases(&prefix), ["2.0.0"]);
    };
    unchanged(&published, "2.0.9", "publishes no SHA256SUMS");
    unchanged(&published, "2.0.0-nightly.9", "separate profiles");
    unchanged(&published, "../../2.0.1", "Invalid version");

    // The right name and digest, but another release inside.
    let base = format!("https://github.com/{REPOSITORY}/releases/download");
    let relabelled: HashMap<_, _> = published
        .files
        .iter()
        .map(|(url, bytes)| {
            let bytes = if url.ends_with("SHA256SUMS") {
                String::from_utf8_lossy(bytes)
                    .replace("2.0.1", "2.0.2")
                    .into_bytes()
            } else {
                bytes.clone()
            };
            (url.replace("2.0.1", "2.0.2"), bytes)
        })
        .collect();
    published.files.extend(relabelled);
    unchanged(&published, "2.0.2", "is not Poracode 2.0.2");

    let archive = published
        .files
        .iter_mut()
        .find(|(url, _)| url.starts_with(&format!("{base}/v2.0.1/poracode-")))
        .unwrap();
    archive.1.push(0);
    unchanged(&published, "v2.0.1", "Checksum mismatch");
}

#[test]
fn up_from_a_cache_shares_one_install_and_never_downgrades_it() {
    let dir = tempfile::tempdir().unwrap();
    let prefix = dir.path().join("shared").join("server");
    let share_as = |version: &str, published: &Published, running: bool| {
        share(
            &prefix,
            (version, TARGET),
            &|| false,
            &Outside {
                fetch: &|download| published.fetch(download),
                probe: &|release| Ok(marker(release).ok_or("no marker")?.0),
                in_use: &|_| Ok(running),
                upgrade: &|_| unreachable!("the restart was declined"),
            },
        )
        .map(|release| marker(&release).unwrap().0)
    };
    let first = Published::release(dir.path(), "2.0.1");
    assert_eq!(share_as("2.0.1", &first, false).unwrap(), "2.0.1");
    let nothing = Published::default();
    assert_eq!(share_as("2.0.1", &nothing, false).unwrap(), "2.0.1");
    assert_eq!(share_as("2.0.0", &nothing, true).unwrap(), "2.0.1");
    assert!(share_as("2.0.2-nightly.1", &nothing, false).is_err());

    let second = Published::release(dir.path(), "2.0.10");
    let declined = share_as("2.0.10", &second, true).unwrap_err();
    assert!(declined.contains("Nothing was changed"), "{declined}");
    assert_eq!(share_as("2.0.10", &second, false).unwrap(), "2.0.10");
    assert_eq!(releases(&prefix), ["2.0.1", "2.0.10"]);
}

#[test]
fn a_folder_with_other_files_is_not_taken_over() {
    let dir = tempfile::tempdir().unwrap();
    fs::write(dir.path().join("notes.txt"), "mine").unwrap();
    let published = Published::release(&dir.path().join("elsewhere"), "2.0.1");
    let error = share(
        dir.path(),
        ("2.0.1", TARGET),
        &|| true,
        &Outside {
            fetch: &|download| published.fetch(download),
            probe: &|_| Ok("2.0.1".to_owned()),
            in_use: &|_| Ok(false),
            upgrade: &|_| unreachable!("nothing is running"),
        },
    )
    .unwrap_err();
    assert!(error.contains("is not empty"), "{error}");
    assert!(!dir.path().join("current").exists());
}

#[test]
fn newer_versions_sort_after_older_ones() {
    let ordered = [
        "1.9.9",
        "2.0.0-nightly.9",
        "2.0.0-nightly.10",
        "2.0.0-rc.1",
        "2.0.0",
        "2.0.2",
        "2.0.10",
    ];
    for (index, version) in ordered.iter().enumerate() {
        assert_eq!(compare_versions(version, version), Ordering::Equal);
        for later in &ordered[index + 1..] {
            assert_eq!(
                compare_versions(version, later),
                Ordering::Less,
                "{version} {later}"
            );
            assert_eq!(compare_versions(later, version), Ordering::Greater);
        }
    }
}

#[test]
fn an_install_made_another_way_is_not_touched() {
    let dir = tempfile::tempdir().unwrap();
    let published = Published::default();
    fs::create_dir(dir.path().join("empty")).unwrap();
    let error = update_with(&dir.path().join("empty"), None, &published).unwrap_err();
    assert!(error.contains("not an installed prefix"), "{error}");

    let prefix = install(dir.path(), &["2.0.0"]);
    fs::remove_file(prefix.join("current").join(MARKER)).unwrap();
    let error = update_with(&prefix, None, &published).unwrap_err();
    assert!(error.contains("not a self-contained release"), "{error}");
    assert!(published.asked.borrow().is_empty());
}

#[test]
fn a_stable_install_follows_the_latest_plain_release() {
    let dir = tempfile::tempdir().unwrap();
    let latest_of = |answer: &str| {
        let url = format!("https://github.com/{REPOSITORY}/releases/latest");
        let published = Published {
            files: HashMap::from([(url, answer.as_bytes().to_vec())]),
            ..Published::default()
        };
        latest(
            false,
            dir.path(),
            &Outside {
                fetch: &|download| published.fetch(download),
                probe: &|_| unreachable!("nothing is staged"),
                in_use: &|_| Ok(false),
                upgrade: &|_| unreachable!("nothing is staged"),
            },
        )
    };
    assert_eq!(latest_of(r#"{"tag_name":"v2.1.0"}"#).unwrap(), "2.1.0");
    for answer in [r#"{"tag_name":"v2.1.0-nightly.3"}"#, "{}", "<html>"] {
        assert!(latest_of(answer).unwrap_err().contains("pass a version"));
    }
}

#[test]
fn versions_name_one_channel() {
    for version in ["2.0.0", "2.0.0-nightly.202612221026", "2.0.0-rc.1"] {
        assert!(is_version(version), "{version}");
    }
    for version in [
        "2.0",
        "2.0.0-",
        "2.0.0/..",
        "a.b.c",
        "",
        "2.0.0.1",
        "2.0.0-a/b",
    ] {
        assert!(!is_version(version), "{version}");
    }
    assert!(is_nightly("2.0.0-nightly.7"));
    assert!(!is_nightly("2.0.0") && !is_nightly("2.0.0-nightly.x") && !is_nightly("2.0.0-rc.1"));
}

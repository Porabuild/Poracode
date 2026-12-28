//! Mutation fixtures for Linux (including WSL) and macOS. Symlinks need no privilege here, so the link matrix
//! is the full one: contained, escaping, and racing fixtures all execute.
#![cfg(any(target_os = "linux", target_os = "macos"))]
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use std::fs;
use std::io::Write as _;
use std::os::unix::fs::symlink;
use std::path::{Path, PathBuf};

use poracode_paths::{ContainedRoot, ContainmentError, LinkPolicy};

struct Fixture {
    root: PathBuf,
}

impl Fixture {
    fn new(name: &str) -> Fixture {
        let root = std::env::temp_dir().join(format!(
            "poracode-paths-mut-{name}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        fs::create_dir_all(&root).unwrap();
        Fixture { root }
    }

    fn path(&self, rel: &str) -> PathBuf {
        self.root.join(rel)
    }

    fn mkdir(&self, rel: &str) {
        fs::create_dir_all(self.path(rel)).unwrap();
    }

    fn write(&self, rel: &str, content: &str) {
        fs::write(self.path(rel), content).unwrap();
    }

    fn link(&self, target: &str, link: &str) {
        symlink(target, self.path(link)).unwrap();
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.root);
    }
}

fn open(fx: &Fixture) -> ContainedRoot {
    ContainedRoot::open(&fx.root).unwrap()
}

fn is_escape(err: &ContainmentError) -> bool {
    matches!(
        err,
        ContainmentError::Refused(poracode_paths::Refusal::NotRelative)
            | ContainmentError::Refused(poracode_paths::Refusal::EscapesRoot)
    )
}

// ---- create_file_new ----

#[test]
fn create_file_new_creates_and_writes() {
    let fx = Fixture::new("create-basic");
    let root = open(&fx);
    let mut file = root.create_file_new(Path::new("new.txt")).unwrap();
    file.write_all(b"hello").unwrap();
    drop(file);
    assert_eq!(fs::read_to_string(fx.path("new.txt")).unwrap(), "hello");
}

#[test]
fn create_file_new_refuses_existing_file() {
    let fx = Fixture::new("create-exists");
    fx.write("dup.txt", "here");
    let root = open(&fx);
    let err = root.create_file_new(Path::new("dup.txt")).unwrap_err();
    assert!(
        matches!(&err, ContainmentError::Io(e) if e.raw_os_error() == Some(17)),
        "expected EEXIST, got {err:?}"
    );
    assert_eq!(fs::read_to_string(fx.path("dup.txt")).unwrap(), "here");
}

#[test]
fn create_file_new_refuses_existing_symlink() {
    let fx = Fixture::new("create-link");
    fx.write("real.txt", "x");
    fx.link("real.txt", "link.txt");
    let root = open(&fx);
    let err = root.create_file_new(Path::new("link.txt")).unwrap_err();
    assert!(
        matches!(&err, ContainmentError::Io(e) if e.raw_os_error() == Some(17)),
        "expected EEXIST, got {err:?}"
    );
}

#[test]
fn create_file_new_rejects_symlinked_parent() {
    let fx = Fixture::new("create-parent-link");
    fx.mkdir("real");
    fx.link("real", "parent-link");
    let root = open(&fx);
    let err = root
        .create_file_new(Path::new("parent-link/child.txt"))
        .unwrap_err();
    assert!(
        matches!(err, ContainmentError::Refused(_)),
        "expected refusal, got {err:?}"
    );
}

// ---- open_file_write ----

#[test]
fn open_file_write_does_not_truncate_at_open() {
    let fx = Fixture::new("write-notrunc");
    fx.write("data.txt", "preserved");
    let root = open(&fx);
    // The handle must open without truncation: the mtime-fence design
    // depends on contents surviving a fence failure.
    let file = root.open_file_write(Path::new("data.txt")).unwrap();
    assert_eq!(
        fs::read_to_string(fx.path("data.txt")).unwrap(),
        "preserved"
    );
    file.set_len(0).unwrap();
    assert_eq!(fs::read_to_string(fx.path("data.txt")).unwrap(), "");
}

#[test]
fn open_file_write_rejects_symlink() {
    let fx = Fixture::new("write-link");
    fx.write("real.txt", "x");
    fx.link("real.txt", "link.txt");
    let root = open(&fx);
    let err = root.open_file_write(Path::new("link.txt")).unwrap_err();
    assert!(matches!(err, ContainmentError::Refused(_)), "got {err:?}");
}

// ---- create_dir ----

#[test]
fn create_dir_single_and_recursive() {
    let fx = Fixture::new("mkdir");
    let root = open(&fx);
    // Non-recursive fails with a missing parent.
    assert!(root.create_dir(Path::new("a/b"), false).is_err());
    root.create_dir(Path::new("a"), false).unwrap();
    root.create_dir(Path::new("a/b"), false).unwrap();
    // Recursive creates the whole chain and tolerates existing finals.
    root.create_dir(Path::new("x/y/z"), true).unwrap();
    root.create_dir(Path::new("x/y/z"), true).unwrap();
    assert!(fx.path("x/y/z").is_dir());
}

#[test]
fn create_dir_rejects_symlinked_intermediate() {
    let fx = Fixture::new("mkdir-link");
    fx.mkdir("real");
    fx.link("real", "ln");
    let root = open(&fx);
    let err = root.create_dir(Path::new("ln/child"), true).unwrap_err();
    assert!(matches!(err, ContainmentError::Refused(_)), "got {err:?}");
}

// ---- remove_file ----

#[test]
fn remove_file_unlinks_symlink_not_target() {
    let fx = Fixture::new("rm-link");
    fx.write("real.txt", "target");
    fx.link("real.txt", "link.txt");
    let root = open(&fx);
    root.remove_file(Path::new("link.txt")).unwrap();
    assert!(!fx.path("link.txt").exists());
    assert_eq!(fs::read_to_string(fx.path("real.txt")).unwrap(), "target");
}

#[test]
fn remove_file_refuses_directory() {
    let fx = Fixture::new("rm-dir-as-file");
    fx.mkdir("dir");
    let root = open(&fx);
    assert!(root.remove_file(Path::new("dir")).is_err());
}

// ---- remove_dir / remove_dir_all ----

#[test]
fn remove_dir_requires_empty() {
    let fx = Fixture::new("rmdir");
    fx.mkdir("empty");
    let root = open(&fx);
    root.remove_dir(Path::new("empty")).unwrap();
    fx.mkdir("full");
    fx.write("full/child.txt", "x");
    assert!(root.remove_dir(Path::new("full")).is_err());
}

#[test]
fn remove_dir_all_never_follows_escaping_symlinks() {
    let fx = Fixture::new("rmtree-escape");
    // An outside target that must survive recursive deletion.
    let outside = Fixture::new("rmtree-outside");
    outside.write("precious.txt", "must survive");
    fx.mkdir("tree");
    fx.write("tree/file.txt", "x");
    fx.mkdir("tree/sub");
    fx.write("tree/sub/nested.txt", "y");
    symlink(outside.root.to_str().unwrap(), fx.path("tree/escape-link")).unwrap();
    // Also a link cycle inside the tree.
    symlink("../tree", fx.path("tree/sub/cycle")).unwrap();
    let root = open(&fx);
    root.remove_dir_all(Path::new("tree")).unwrap();
    assert!(!fx.path("tree").exists());
    assert_eq!(
        fs::read_to_string(outside.path("precious.txt")).unwrap(),
        "must survive"
    );
}

#[test]
fn remove_dir_all_refuses_symlink_target() {
    let fx = Fixture::new("rmtree-link");
    fx.mkdir("real");
    fx.link("real", "tree-link");
    let root = open(&fx);
    assert!(root.remove_dir_all(Path::new("tree-link")).is_err());
    assert!(fx.path("real").is_dir());
}

#[test]
fn a_nul_byte_never_names_the_root() {
    let fx = Fixture::new("nul");
    fx.mkdir("folder");
    fx.write("folder/file.txt", "kept");
    let root = open(&fx);
    let folder = Path::new("folder");
    for name in ["\0", "x\0", "folder/\0", "folder\0/file.txt"] {
        let name = Path::new(name);
        let results = [
            ("remove_dir_all", root.remove_dir_all(name)),
            ("remove_dir", root.remove_dir(name)),
            ("remove_file", root.remove_file(name)),
            ("create_dir", root.create_dir(name, true)),
            ("create_file_new", root.create_file_new(name).map(drop)),
            ("open_file", root.open_file(name).map(drop)),
            ("open_file_write", root.open_file_write(name).map(drop)),
            (
                "open_file_follow_contained",
                root.open_file_follow_contained(name).map(drop),
            ),
            (
                "open_dir",
                root.open_dir(name, LinkPolicy::Reject).map(drop),
            ),
            (
                "open_dir following links",
                root.open_dir(name, LinkPolicy::FollowContained).map(drop),
            ),
            ("stat_no_follow", root.stat_no_follow(name).map(drop)),
            ("rename from", root.rename(name, Path::new("moved"))),
            ("rename to", root.rename(folder, name)),
            (
                "move_no_replace",
                root.move_no_replace(name, Path::new("moved")),
            ),
        ];
        for (operation, result) in results {
            assert!(
                matches!(
                    result,
                    Err(ContainmentError::Refused(
                        poracode_paths::Refusal::InvalidComponent
                    ))
                ),
                "{operation} {name:?}: {result:?}"
            );
        }
        assert_eq!(
            fs::read_to_string(fx.path("folder/file.txt")).unwrap(),
            "kept"
        );
    }
}

// ---- rename ----

#[test]
fn rename_within_and_across_directories() {
    let fx = Fixture::new("rename");
    fx.mkdir("src");
    fx.mkdir("dst");
    fx.write("src/file.txt", "content");
    let root = open(&fx);
    root.rename(Path::new("src/file.txt"), Path::new("src/renamed.txt"))
        .unwrap();
    assert!(!fx.path("src/file.txt").exists());
    root.rename(Path::new("src/renamed.txt"), Path::new("dst/moved.txt"))
        .unwrap();
    assert_eq!(
        fs::read_to_string(fx.path("dst/moved.txt")).unwrap(),
        "content"
    );
}

#[test]
fn rename_replaces_existing_file() {
    let fx = Fixture::new("rename-replace");
    fx.write("a.txt", "new");
    fx.write("b.txt", "old");
    let root = open(&fx);
    root.rename(Path::new("a.txt"), Path::new("b.txt")).unwrap();
    assert_eq!(fs::read_to_string(fx.path("b.txt")).unwrap(), "new");
}

#[test]
fn rename_refuses_symlink_source() {
    let fx = Fixture::new("rename-link");
    fx.write("real.txt", "x");
    fx.link("real.txt", "link.txt");
    let root = open(&fx);
    assert!(
        root.rename(Path::new("link.txt"), Path::new("moved.txt"))
            .is_err()
    );
    assert!(
        fs::symlink_metadata(fx.path("link.txt"))
            .unwrap()
            .is_symlink()
    );
}

// ---- escape refusal across every mutation ----

#[test]
fn mutations_refuse_escaping_paths() {
    let fx = Fixture::new("mut-escape");
    fx.write("file.txt", "x");
    let root = open(&fx);
    assert!(is_escape(
        &root.create_file_new(Path::new("../evil.txt")).unwrap_err()
    ));
    assert!(is_escape(
        &root.create_dir(Path::new("../evil"), true).unwrap_err()
    ));
    assert!(is_escape(
        &root.remove_file(Path::new("../file.txt")).unwrap_err()
    ));
    assert!(is_escape(
        &root
            .rename(Path::new("file.txt"), Path::new("../evil.txt"))
            .unwrap_err()
    ));
    assert!(is_escape(
        &root
            .rename(Path::new("../file.txt"), Path::new("evil.txt"))
            .unwrap_err()
    ));
}

// ---- the adversarial fixture: racing renames during recursive deletion ----

#[test]
fn remove_dir_all_under_rename_storm_stays_contained() {
    let outside = Fixture::new("storm-outside");
    outside.write("sentinel.txt", "must survive");
    for round in 0..40 {
        let fx = Fixture::new(&format!("storm-{round}"));
        fx.mkdir("tree/a");
        fx.mkdir("tree/b");
        fx.write("tree/a/file.txt", "x");
        fx.write("tree/b/file.txt", "y");
        symlink(outside.root.to_str().unwrap(), fx.path("tree/b/escape")).unwrap();
        let root_path = fx.root.clone();
        let stop = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let stop2 = stop.clone();
        // Swap a/b names back and forth underneath the deletion.
        let churn = std::thread::spawn(move || {
            let root = root_path;
            while !stop2.load(std::sync::atomic::Ordering::Relaxed) {
                let _ = fs::rename(root.join("tree/a"), root.join("tree/tmp-a"));
                let _ = fs::rename(root.join("tree/b"), root.join("tree/a"));
                let _ = fs::rename(root.join("tree/tmp-a"), root.join("tree/b"));
            }
        });
        let root = ContainedRoot::open(&fx.root).unwrap();
        let result = root.remove_dir_all(Path::new("tree"));
        stop.store(true, std::sync::atomic::Ordering::Relaxed);
        churn.join().unwrap();
        // The deletion either completes or fails honestly — but the
        // sentinel outside the root must never be touched, and nothing may
        // ever have been deleted outside the tree.
        drop(result);
        assert_eq!(
            fs::read_to_string(outside.path("sentinel.txt")).unwrap(),
            "must survive",
            "round {round}: deletion escaped the root"
        );
    }
}

// ---- traversal still works alongside mutations ----

#[test]
fn traversal_unaffected_by_mutation_support() {
    let fx = Fixture::new("traverse");
    fx.mkdir("sub");
    fx.write("sub/file.txt", "x");
    let root = open(&fx);
    let dir = root.open_dir(Path::new("sub"), LinkPolicy::Reject).unwrap();
    assert_eq!(dir.entries().unwrap().len(), 1);
    let mut content = String::new();
    use std::io::Read as _;
    root.open_file(Path::new("sub/file.txt"))
        .unwrap()
        .read_to_string(&mut content)
        .unwrap();
    assert_eq!(content, "x");
}

#[test]
fn contained_walk_follows_links_only_under_the_authorized_root() {
    let fx = Fixture::new("links");
    let outside = Fixture::new("outside");
    fx.mkdir("sub");
    fx.write("inside", "local");
    outside.write("secret", "outside");
    fx.link("../inside", "sub/relative");
    symlink(fx.path("sub/relative"), fx.path("absolute")).unwrap();
    symlink(outside.path("secret"), fx.path("escape")).unwrap();
    fx.link("loop", "loop");
    let root = open(&fx);
    let link = Path::new("absolute");
    assert!(root.stat_no_follow(link).unwrap().is_symlink());
    assert!(root.open_file(link).is_err());
    let file = root.open_file_follow_contained(link).unwrap();
    assert_eq!(std::io::read_to_string(file).unwrap(), "local");
    for path in ["escape", "loop"] {
        assert!(root.open_file_follow_contained(Path::new(path)).is_err());
    }
}

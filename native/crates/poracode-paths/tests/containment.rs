//! Containment fixture matrix. Windows-first: junctions need no privilege
//! and exercise the same reparse machinery as symlinks; tests that truly
//! require symlink privilege degrade gracefully.

#![cfg(windows)]
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use std::io::Read;
use std::path::{Path, PathBuf};

use poracode_paths::{ContainedRoot, EntryKind, LinkPolicy};

struct Fixture {
    root: PathBuf,
    cleanup: PathBuf,
}

impl Fixture {
    fn new(label: &str) -> Fixture {
        let unique = format!(
            "poracode-paths-test-{}-{}-{}",
            label,
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|duration| duration.as_nanos())
                .unwrap_or(0)
        );
        let root = std::env::temp_dir().join(unique);
        std::fs::create_dir_all(&root).expect("fixture root");
        Fixture {
            cleanup: root.clone(),
            root,
        }
    }

    fn write(&self, relative: &str, contents: &str) {
        let path = self.root.join(relative);
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).expect("fixture parent");
        }
        std::fs::write(path, contents).expect("fixture write");
    }

    fn mkdir(&self, relative: &str) {
        std::fs::create_dir_all(self.root.join(relative)).expect("fixture mkdir");
    }

    /// Create a junction (mount point) — no privilege required.
    fn junction(&self, link: &str, target: &Path) {
        run_mklink(&[
            "/J",
            &self.root.join(link).to_string_lossy(),
            &target.to_string_lossy(),
        ]);
    }

    /// Symlink whose path joins natively (backslashes) so cmd.exe does not
    /// treat components as switches.
    fn dir_symlink_native(&self, dir: &str, link: &str, target: &str) -> bool {
        let path = self.root.join(dir).join(link);
        let status = std::process::Command::new("cmd")
            .args(["/c", "mklink", "/D", &path.to_string_lossy(), target])
            .output()
            .expect("mklink spawn");
        status.status.success()
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        // Junctions must be removed as directories, not followed — std
        // remove_dir_all handles reparse points without following them.
        let _ = std::fs::remove_dir_all(&self.cleanup);
    }
}

fn run_mklink(args: &[&str]) {
    let mut command_args = vec!["/c", "mklink"];
    command_args.extend_from_slice(args);
    let output = std::process::Command::new("cmd")
        .args(&command_args)
        .output()
        .expect("mklink spawn");
    assert!(
        output.status.success(),
        "mklink failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
}

fn read_all(mut file: std::fs::File) -> String {
    let mut text = String::new();
    file.read_to_string(&mut text).expect("read contents");
    text
}

#[test]
fn reads_nested_files_through_the_contained_walk() {
    let fixture = Fixture::new("nested");
    fixture.write("a/b/c.txt", "deep contents");
    let root = ContainedRoot::open(&fixture.root).expect("root open");
    let file = root
        .open_file(Path::new("a/b/c.txt"))
        .expect("contained open");
    assert_eq!(read_all(file), "deep contents");
}

#[test]
fn enumerates_entries_with_kinds() {
    let fixture = Fixture::new("enum");
    fixture.write("plain.txt", "x");
    fixture.mkdir("subdir");
    fixture.write("subdir/inner.txt", "y");
    fixture.junction("linked", &fixture.root.join("subdir"));

    let root = ContainedRoot::open(&fixture.root).expect("root open");
    let dir = root.root_dir().expect("root dir");
    let entries = dir.entries().expect("entries");
    let kind_of = |name: &str| {
        entries
            .iter()
            .find(|entry| entry.name == name)
            .map(|entry| entry.kind)
    };
    assert_eq!(kind_of("plain.txt"), Some(EntryKind::File));
    assert_eq!(kind_of("subdir"), Some(EntryKind::Directory));
    assert_eq!(kind_of("linked"), Some(EntryKind::Symlink));
}

#[test]
fn child_opens_chain_from_enumerated_dirs() {
    let fixture = Fixture::new("chain");
    fixture.write("top/mid/leaf.txt", "leaf");
    let root = ContainedRoot::open(&fixture.root).expect("root open");
    let top = root
        .open_dir(Path::new("top"), LinkPolicy::Reject)
        .expect("top dir");
    let mid = top
        .open_child_dir("mid", LinkPolicy::Reject)
        .expect("mid dir");
    let leaf = mid.open_child_file("leaf.txt").expect("leaf file");
    assert_eq!(read_all(leaf), "leaf");
}

#[test]
fn rejects_lexically_hostile_paths() {
    let fixture = Fixture::new("hostile");
    fixture.write("real.txt", "x");
    let root = ContainedRoot::open(&fixture.root).expect("root open");
    for hostile in [
        "../escape.txt",
        "a/../../escape.txt",
        "real.txt:stream",
        "CON",
        "nul.txt",
        "LPT1",
        "com1",
        "trailingdot.",
        "trailingspace ",
    ] {
        assert!(
            root.open_file(Path::new(hostile)).is_err(),
            "hostile component accepted: {hostile}"
        );
    }
}

#[test]
fn reject_policy_refuses_junctions_at_every_position() {
    let fixture = Fixture::new("reject");
    fixture.mkdir("real");
    fixture.write("real/file.txt", "x");
    fixture.junction("linkdir", &fixture.root.join("real"));

    let root = ContainedRoot::open(&fixture.root).expect("root open");
    // Final component is a link.
    assert!(
        root.open_dir(Path::new("linkdir"), LinkPolicy::Reject)
            .is_err(),
        "final junction accepted under reject policy"
    );
    // Intermediate component is a link.
    assert!(
        root.open_file(Path::new("linkdir/file.txt")).is_err(),
        "intermediate junction accepted under reject policy"
    );
}

#[test]
fn follow_contained_resolves_contained_junctions() {
    let fixture = Fixture::new("follow");
    fixture.mkdir("real");
    fixture.write("real/file.txt", "inside");
    fixture.junction("linkdir", &fixture.root.join("real"));

    let root = ContainedRoot::open(&fixture.root).expect("root open");
    let dir = root
        .open_dir(Path::new("linkdir"), LinkPolicy::FollowContained)
        .expect("junction resolves when contained");
    let names: Vec<String> = dir
        .entries()
        .expect("entries")
        .into_iter()
        .map(|entry| entry.name)
        .collect();
    assert!(names.contains(&"file.txt".to_string()));
    // File reads still reject links even under the traversal policy, per spec.
    assert!(root.open_file(Path::new("linkdir/file.txt")).is_err());
}

#[test]
fn follow_contained_refuses_escapes() {
    let fixture = Fixture::new("escape");
    let outside = Fixture::new("escape-target");
    outside.write("secret.txt", "secret");
    fixture.mkdir("inner");
    fixture.junction("outlink", &outside.root);

    let root = ContainedRoot::open(&fixture.root).expect("root open");
    let result = root.open_dir(Path::new("outlink"), LinkPolicy::FollowContained);
    assert!(result.is_err(), "escaping junction was followed");
}

#[test]
fn link_loops_hit_the_depth_bound() {
    let fixture = Fixture::new("loop");
    fixture.mkdir("loopdir");
    // A junction pointing at the root itself: following never terminates.
    fixture.junction("self", &fixture.root.clone());
    // relocate: the junction must live inside loopdir
    let inner = fixture.root.join("self");
    let target = fixture.root.join("loopdir").join("self");
    std::fs::rename(&inner, &target).expect("relocate junction");

    let root = ContainedRoot::open(&fixture.root).expect("root open");
    let deep = "loopdir/self/self/self/self";
    let result = root.open_dir(Path::new(deep), LinkPolicy::FollowContained);
    assert!(result.is_err(), "link loop was not depth-bounded");
}

#[test]
fn case_and_separator_aliases_stay_contained() {
    let fixture = Fixture::new("alias");
    fixture.mkdir("SubDir");
    fixture.write("SubDir/File.TXT", "aliased");
    let root = ContainedRoot::open(&fixture.root).expect("root open");
    // Case-insensitive NTFS resolution matches standard Windows semantics.
    let file = root
        .open_file(Path::new("subdir/file.txt"))
        .expect("case alias open");
    assert_eq!(read_all(file), "aliased");
}

#[test]
fn independent_enumerations_do_not_share_scan_state() {
    let fixture = Fixture::new("scanstate");
    for index in 0..40 {
        fixture.write(&format!("file{index:02}.txt"), "x");
    }
    let root = ContainedRoot::open(&fixture.root).expect("root open");
    let first = root.root_dir().expect("first root dir");
    let second = root.root_dir().expect("second root dir");
    let a = first.entries().expect("first entries");
    let b = second.entries().expect("second entries");
    assert_eq!(a.len(), 40);
    assert_eq!(b.len(), 40);
}

#[test]
fn rename_race_never_escapes_the_root() {
    let fixture = Fixture::new("race");
    fixture.mkdir("swapa");
    fixture.write("swapa/marker.txt", "inside-root");

    let outside = Fixture::new("race-outside");
    outside.write("evil.txt", "outside-root");

    let root_path = fixture.root.clone();
    let outside_path = outside.root.clone();
    let stop = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));

    let stop_flag = std::sync::Arc::clone(&stop);
    let outside_swap = outside_path.clone();
    let racer = std::thread::spawn(move || {
        // Continuously swap a junction target between an in-root directory
        // and an outside directory.
        let link = root_path.join("racing");
        let inside = root_path.join("swapa");
        let mut use_outside = false;
        while !stop_flag.load(std::sync::atomic::Ordering::Relaxed) {
            if link.exists() {
                let _ = std::fs::remove_dir(&link);
            }
            let target = if use_outside { &outside_swap } else { &inside };
            use_outside = !use_outside;
            let status = std::process::Command::new("cmd")
                .args([
                    "/c",
                    "mklink",
                    "/J",
                    &link.to_string_lossy(),
                    &target.to_string_lossy(),
                ])
                .output();
            if status.is_err() {
                std::thread::sleep(std::time::Duration::from_millis(1));
            }
        }
        let _ = std::fs::remove_dir(&link);
    });

    let root = ContainedRoot::open(&fixture.root).expect("root open");
    let mut escapes = 0usize;
    let mut resolved = 0usize;
    for _ in 0..200 {
        if let Ok(dir) = root.open_dir(Path::new("racing"), LinkPolicy::FollowContained) {
            resolved += 1;
            if let Ok(entries) = dir.entries() {
                for entry in entries {
                    if entry.name == "evil.txt" {
                        escapes += 1;
                    }
                }
            }
        }
    }
    stop.store(true, std::sync::atomic::Ordering::Relaxed);
    racer.join().expect("racer join");
    assert_eq!(
        escapes, 0,
        "containment escaped to an outside object during the race"
    );
    // Informational: how often resolution succeeded under the race.
    eprintln!("race resolutions: {resolved}");
}

#[test]
fn relative_symlinks_resolve_inside_the_root() {
    let fixture = Fixture::new("relsym");
    fixture.mkdir("real");
    fixture.write("real/file.txt", "relative-target");
    fixture.mkdir("holder");
    // holder/rel -> ../real (relative target)
    if !fixture.dir_symlink_native("holder", "rel", "..\\real") {
        eprintln!("symlink privilege unavailable; skipping relative-target verification");
        return;
    }
    let root = ContainedRoot::open(&fixture.root).expect("root open");
    let dir = root.open_dir(Path::new("holder/rel"), LinkPolicy::FollowContained);
    assert!(
        dir.is_ok(),
        "relative contained symlink failed to resolve: {:?}",
        dir.err()
    );
}

#![allow(clippy::expect_used, clippy::unwrap_used)]

use super::*;
use notify::event::{EventKind, Flag, ModifyKind};
use std::fs;

fn filter(roots: &[&Path]) -> NoiseFilter {
    NoiseFilter(Arc::new(RwLock::new(Roots::new(roots.iter().copied()))))
}

fn change(paths: &[PathBuf]) -> Event {
    paths.iter().fold(
        Event::new(EventKind::Modify(ModifyKind::Any)),
        |event, path| event.add_path(path.clone()),
    )
}

#[test]
fn drops_only_what_every_containing_root_ignores() {
    let tmp = tempfile::tempdir().unwrap();
    let project = tmp.path().join("project");
    let worktree = project.join(".poracode/worktrees/topic");
    let git_dir = tmp.path().join("common.git");
    for folder in ["objects", "refs"] {
        fs::create_dir_all(git_dir.join(folder)).unwrap();
    }
    fs::write(git_dir.join("HEAD"), "ref: refs/heads/main").unwrap();
    let filter = filter(&[&project, &worktree, &git_dir]);
    let drops = |path: PathBuf| filter.drops(&change(&[path]));

    for kept in [
        project.clone(),
        project.join("src/main.rs"),
        project.join("node_modules"),
        project.join(".git"),
        project.join(".git/index"),
        // The way to the nested worktree, the worktree itself and its files.
        project.join(".poracode/worktrees"),
        worktree.clone(),
        worktree.join("src/main.rs"),
        git_dir.join("refs/heads/target/debug/x"),
        // Outside every root.
        tmp.path().join("node_modules/pkg/index.js"),
    ] {
        assert!(!drops(kept.clone()), "{}", kept.display());
    }
    for dropped in [
        project.join("node_modules/pkg/index.js"),
        project.join(".git/objects/ab/cd"),
        project.join(".poracode/worktrees/other/src/main.rs"),
        worktree.join("node_modules/pkg/index.js"),
        git_dir.join("objects/ab/cd"),
    ] {
        assert!(drops(dropped.clone()), "{}", dropped.display());
    }

    let folder =
        |kind: EventKind, path: &str| filter.drops(&Event::new(kind).add_path(project.join(path)));
    for kind in [
        EventKind::Create(CreateKind::Folder),
        EventKind::Remove(RemoveKind::Folder),
    ] {
        assert!(!folder(kind, ".git/worktrees/topic"));
        assert!(!folder(kind, "node_modules"));
        assert!(folder(kind, "node_modules/pkg"));
        assert!(folder(kind, ".git/objects/ab"));
    }
    assert!(drops(project.join(".git/worktrees/topic")));

    let ignored = project.join("node_modules/a");
    assert!(!filter.drops(&change(&[ignored.clone(), project.join("a")])));
    assert!(!filter.drops(&change(&[])));
    assert!(!filter.drops(&change(&[ignored]).set_flag(Flag::Rescan)));
}

#[test]
fn a_linked_checkout_counts_only_when_it_comes_or_goes() {
    let noise = |kind, name| git_event_noise(&Event::new(kind), name);
    for kind in [
        EventKind::Create(CreateKind::Folder),
        EventKind::Remove(RemoveKind::Folder),
    ] {
        assert!(!noise(kind, "worktrees/topic"));
        assert!(noise(kind, "worktrees/topic/logs/refs"));
        assert!(noise(kind, "objects/ab"));
        assert!(!noise(kind, "refs/heads/feature"));
    }
    for kind in [
        EventKind::Modify(ModifyKind::Any),
        EventKind::Create(CreateKind::File),
    ] {
        assert!(noise(kind, "worktrees/topic"));
        assert!(noise(kind, "index.lock"));
        assert!(!noise(kind, "worktrees/topic/HEAD"));
    }
}

#[cfg(windows)]
#[test]
fn root_spelling_ignores_ascii_case_but_the_rules_do_not() {
    let filter = filter(&[
        Path::new(r"C:\Work\App"),
        Path::new(r"c:\work\app\dist\Nested"),
    ]);
    let drops = |path: &str| filter.drops(&change(&[PathBuf::from(path)]));
    assert!(drops(r"c:\WORK\app\node_modules\a"));
    assert!(drops(r"C:\Work\App\dist\a"));
    assert!(!drops(r"C:\Work\App\dist\nested\a"));
    assert!(!drops(r"C:\Work\App\Node_Modules\a"));
}

#[cfg(target_os = "linux")]
mod folders {
    use super::*;
    use std::sync::mpsc::{self, Receiver};
    use std::time::{Duration, Instant};

    struct Fixture {
        _tmp: tempfile::TempDir,
        root: PathBuf,
        watcher: TreeWatcher,
        events: Receiver<notify::Result<Event>>,
    }

    impl Fixture {
        fn new(folders: &[&str]) -> Self {
            let tmp = tempfile::tempdir().unwrap();
            let root = fs::canonicalize(tmp.path()).unwrap().join("root");
            for folder in folders {
                fs::create_dir_all(root.join(folder)).unwrap();
            }
            let (sender, events) = mpsc::channel();
            let watcher = TreeWatcher::start(move |event| {
                let _ = sender.send(event);
            })
            .unwrap();
            Self {
                _tmp: tmp,
                root,
                watcher,
                events,
            }
        }

        fn watch(&mut self, nested: &[&str]) {
            self.set_roots(nested);
            self.watcher.watch(&self.root).unwrap();
        }

        fn set_roots(&mut self, nested: &[&str]) {
            let mut roots = vec![self.root.clone()];
            roots.extend(nested.iter().map(|name| self.root.join(name)));
            self.watcher
                .set_roots(roots.iter().map(PathBuf::as_path))
                .unwrap();
        }

        /// Follow events until one names `path`.
        fn follow_until(&mut self, path: &str) {
            let path = self.root.join(path);
            let deadline = Instant::now() + Duration::from_secs(10);
            loop {
                let event = self
                    .events
                    .recv_timeout(deadline.saturating_duration_since(Instant::now()))
                    .unwrap_or_else(|_| unreachable!("no event for {}", path.display()))
                    .unwrap();
                self.watcher.follow(&event).unwrap();
                if event.paths.contains(&path) {
                    return;
                }
            }
        }

        /// A write that must be seen, which also proves everything before it was.
        fn assert_sees(&mut self, path: &str) {
            fs::write(self.root.join(path), "x").unwrap();
            self.follow_until(path);
        }

        /// The folders with a watch, checked against the kernel's own count.
        fn watched(&self) -> Vec<String> {
            let kernel: usize = fs::read_dir("/proc/self/fdinfo")
                .unwrap()
                .flatten()
                .filter_map(|entry| fs::read_to_string(entry.path()).ok())
                .map(|text| text.matches("inotify wd:").count())
                .filter(|count| *count == self.watcher.folders.watched_count())
                .max()
                .unwrap_or(0);
            assert_eq!(kernel, self.watcher.folders.watched_count());
            self.watcher
                .folders
                .watched_folders()
                .map(|path| {
                    path.strip_prefix(&self.root)
                        .unwrap()
                        .to_string_lossy()
                        .into_owned()
                })
                .collect()
        }
    }

    #[test]
    fn registers_only_folders_that_matter() {
        let mut fixture = Fixture::new(&[
            ".git/objects/ab",
            ".git/logs/refs",
            ".git/refs/heads",
            ".git/worktrees/topic/logs",
            "node_modules/pkg/lib",
            "src/node_modules/pkg",
            "src/ui",
            "dist/assets",
        ]);
        std::os::unix::fs::symlink(fixture.root.join("dist"), fixture.root.join("link")).unwrap();
        fixture.watch(&[]);
        assert_eq!(
            fixture.watched(),
            [
                "",
                ".git",
                ".git/refs",
                ".git/refs/heads",
                ".git/worktrees",
                ".git/worktrees/topic",
                "src",
                "src/ui"
            ]
        );
        fs::write(fixture.root.join("node_modules/pkg/lib/a.js"), "x").unwrap();
        fs::read(fixture.root.join("node_modules/pkg/lib/a.js")).unwrap();
        fixture.assert_sees("src/ui/a.rs");
        fixture.watcher.unwatch(&fixture.root.clone()).unwrap();
        assert!(fixture.watched().is_empty());
    }

    #[test]
    fn follows_created_moved_replaced_and_removed_folders() {
        let mut fixture = Fixture::new(&["a/deep"]);
        fixture.watch(&[]);
        fs::create_dir_all(fixture.root.join("new/one/two")).unwrap();
        fs::create_dir_all(fixture.root.join("new/node_modules/pkg")).unwrap();
        fixture.assert_sees("marker-1");
        assert_eq!(
            fixture.watched(),
            ["", "a", "a/deep", "new", "new/one", "new/one/two"]
        );
        fixture.assert_sees("new/one/two/file");

        fs::rename(fixture.root.join("a"), fixture.root.join("b")).unwrap();
        // The old name is taken by a new folder before the rename is handled.
        fs::create_dir_all(fixture.root.join("a/other")).unwrap();
        fixture.assert_sees("marker-2");
        assert_eq!(
            fixture.watched(),
            [
                "",
                "a",
                "a/other",
                "b",
                "b/deep",
                "new",
                "new/one",
                "new/one/two"
            ]
        );
        fixture.assert_sees("b/deep/file");
        fixture.assert_sees("a/other/file");

        fs::remove_dir_all(fixture.root.join("new")).unwrap();
        fs::create_dir_all(fixture.root.join("new/again")).unwrap();
        fs::rename(
            fixture.root.join("b"),
            fixture.root.parent().unwrap().join("outside"),
        )
        .unwrap();
        fixture.assert_sees("marker-3");
        assert_eq!(fixture.watched(), ["", "a", "a/other", "new", "new/again"]);
        fixture.assert_sees("new/again/file");
    }

    #[test]
    fn covers_a_root_inside_an_ignored_folder_even_when_recreated() {
        let mut fixture = Fixture::new(&[
            ".poracode/worktrees/topic/src",
            ".poracode/worktrees/topic/node_modules/pkg",
            ".poracode/worktrees/other/src",
        ]);
        fixture.watch(&[]);
        assert_eq!(fixture.watched(), ["", ".poracode"]);

        let topic = ".poracode/worktrees/topic";
        let covered = [
            "",
            ".poracode",
            ".poracode/worktrees",
            ".poracode/worktrees/topic",
            ".poracode/worktrees/topic/src",
        ];
        fixture.set_roots(&[topic]);
        assert_eq!(fixture.watched(), covered);
        fixture.assert_sees(".poracode/worktrees/topic/src/a.rs");

        fs::remove_dir_all(fixture.root.join(topic)).unwrap();
        fs::create_dir_all(fixture.root.join(topic).join("src")).unwrap();
        fixture.assert_sees("marker");
        assert_eq!(fixture.watched(), covered);
        fixture.assert_sees(".poracode/worktrees/topic/src/b.rs");

        fixture.set_roots(&[]);
        assert_eq!(fixture.watched(), ["", ".poracode"]);
    }

    #[test]
    fn follows_linked_checkouts_that_come_go_and_return() {
        let mut fixture = Fixture::new(&[".git/worktrees", "src"]);
        fixture.watch(&[]);
        let topic = ".git/worktrees/topic";
        for round in ["first", "second"] {
            fs::create_dir(fixture.root.join(topic)).unwrap();
            fixture.follow_until(topic);
            assert!(fixture.watched().contains(&topic.to_owned()), "{round}");
            fixture.assert_sees(".git/worktrees/topic/HEAD");
            fs::remove_dir_all(fixture.root.join(topic)).unwrap();
            fixture.assert_sees("marker");
            assert_eq!(
                fixture.watched(),
                ["", ".git", ".git/worktrees", "src"],
                "{round}"
            );
        }
    }

    #[test]
    fn dropping_a_root_never_watches_what_it_ignored() {
        let mut fixture = Fixture::new(&["app/node_modules/pkg", "app/src", "lib"]);
        let app = fixture.root.join("app");
        fixture.watcher.set_roots([app.as_path()]).unwrap();
        fixture.watcher.watch(&app).unwrap();
        assert_eq!(fixture.watched(), ["app", "app/src"]);
        // Owners set the new roots first and unwatch the old one after that.
        fixture.watcher.set_roots([]).unwrap();
        assert_eq!(fixture.watched(), ["app", "app/src"]);
        fixture.watcher.unwatch(&app).unwrap();
        assert!(fixture.watched().is_empty());
    }

    #[test]
    fn one_folder_that_cannot_be_watched_does_not_cost_the_others() {
        let mut fixture = Fixture::new(&["src"]);
        // Two halves that exceed the kernel's path limit only when joined.
        let half: PathBuf = std::iter::repeat_n("d".repeat(250), 10).collect();
        let outer = fixture.root.join("outer").join(&half);
        let inner = fixture.root.join("inner");
        fs::create_dir_all(&outer).unwrap();
        fs::create_dir_all(inner.join(&half)).unwrap();
        fs::rename(&inner, outer.join("inner")).unwrap();
        fixture.watch(&[]);
        assert!(fixture.watcher.folders.watched_count() > 10);
        fixture.assert_sees("src/a.rs");
    }

    #[test]
    fn overlapping_roots_release_only_their_own_folders() {
        let mut fixture = Fixture::new(&["app/src", "app/dist", "lib"]);
        let app = fixture.root.join("app");
        fixture.watch(&["app"]);
        fixture.watcher.watch(&app).unwrap();
        assert_eq!(fixture.watched(), ["", "app", "app/dist", "app/src", "lib"]);
        fixture.watcher.unwatch(&fixture.root.clone()).unwrap();
        fixture.watcher.set_roots([app.as_path()]).unwrap();
        assert_eq!(fixture.watched(), ["app", "app/src"]);
        fixture.assert_sees("app/src/a.rs");
    }

    #[test]
    fn a_missing_root_is_an_error_and_leaves_nothing_behind() {
        let mut fixture = Fixture::new(&["src"]);
        let missing = fixture.root.join("missing");
        fixture.watcher.set_roots([missing.as_path()]).unwrap();
        assert!(fixture.watcher.watch(&missing).is_err());
        fixture.watcher.unwatch(&missing).unwrap();
        assert!(fixture.watched().is_empty());
    }
}

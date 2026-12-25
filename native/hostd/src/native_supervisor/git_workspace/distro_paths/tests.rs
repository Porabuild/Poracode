#![allow(clippy::unwrap_used)]

use std::collections::BTreeMap;
use std::sync::atomic::{AtomicBool, Ordering};

use tempfile::TempDir;

use super::*;

/// A distribution kept in a temporary folder. A link is an entry this host is
/// told it may not follow (a placeholder file, or nothing for a project
/// folder), so the tests hold on every system.
#[derive(Default)]
struct State {
    base: PathBuf,
    links: Mutex<BTreeMap<String, String>>,
    /// The mode, root and path of every launch.
    launches: Mutex<Vec<[String; 3]>>,
    stopped: AtomicBool,
    canned: Mutex<Option<Vec<u8>>>,
}

#[derive(Clone)]
struct Fake(Arc<State>);

impl Fake {
    /// `readlink -f` over the fake links.
    fn real(&self, path: &str) -> Option<String> {
        let links = self.0.links.lock().unwrap();
        let mut parts: std::collections::VecDeque<String> =
            path.split('/').map(str::to_owned).collect();
        let (mut real, mut hops) = (String::new(), 0);
        while let Some(part) = parts.pop_front() {
            if part.is_empty() || part == "." {
                continue;
            }
            let next = format!("{real}/{part}");
            if let Some(target) = links.get(&next) {
                hops += 1;
                if hops > 8 {
                    return None;
                }
                real.clear();
                for part in target.split('/').rev() {
                    parts.push_front(part.to_owned());
                }
            } else {
                real = next;
            }
        }
        self.disk(&real).exists().then_some(real)
    }

    fn disk(&self, linux: &str) -> PathBuf {
        self.0.base.join(linux.trim_start_matches('/'))
    }

    fn put(&self, path: &str, out: &mut Vec<u8>) -> Option<String> {
        let real = self.real(path);
        let kind = match &real {
            Some(real) if self.disk(real).is_dir() => "d",
            Some(_) => "f",
            None => "n",
        };
        for field in [kind, real.as_deref().unwrap_or_default()] {
            out.extend_from_slice(field.as_bytes());
            out.push(0);
        }
        real.filter(|_| kind == "d")
    }

    fn launches(&self) -> usize {
        std::mem::take(&mut *self.0.launches.lock().unwrap()).len()
    }
}

impl DistroHost for Fake {
    fn run(&self, _: &str, args: &[&str]) -> Result<Vec<u8>, String> {
        let [mode, root, relative] = [args[0], args[1], args[2]].map(str::to_owned);
        self.0
            .launches
            .lock()
            .unwrap()
            .push([mode.clone(), root.clone(), relative.clone()]);
        if self.0.stopped.load(Ordering::SeqCst) {
            return Err("Failed to resolve paths in WSL distribution Ubuntu: stopped".to_owned());
        }
        if let Some(canned) = self.0.canned.lock().unwrap().clone() {
            return Ok(canned);
        }
        let mut out = Vec::new();
        self.put(&root, &mut out);
        let directory = self.put(&format!("{root}/{relative}"), &mut out);
        if mode == "list"
            && let Some(directory) = directory
        {
            let names: Vec<(String, String)> = self
                .0
                .links
                .lock()
                .unwrap()
                .keys()
                .filter_map(|link| {
                    let (parent, name) = link.rsplit_once('/')?;
                    (parent == directory).then(|| (name.to_owned(), link.clone()))
                })
                .collect();
            for (name, link) in names {
                out.extend_from_slice(name.as_bytes());
                out.push(0);
                self.put(&link, &mut out);
            }
        }
        Ok(out)
    }

    fn host_path(&self, _: &str, linux_path: &str) -> PathBuf {
        self.disk(linux_path)
    }

    fn is_link(&self, path: &Path, _: &fs::Metadata) -> bool {
        let Ok(inner) = path.strip_prefix(&self.0.base) else {
            return false;
        };
        let linux: String = inner
            .components()
            .map(|part| format!("/{}", part.as_os_str().to_string_lossy()))
            .collect();
        self.0.links.lock().unwrap().contains_key(&linux)
    }
}

const PROJECT: &str = "/data/real/app";
const NAMED: &str = "sp ace ü/nötes.txt";

struct Fixture {
    _tmp: TempDir,
    distro: Fake,
    service: GitWorkspaceService,
}

impl Fixture {
    fn new() -> Self {
        let tmp = tempfile::tempdir().unwrap();
        let distro = Fake(Arc::new(State {
            base: fs::canonicalize(tmp.path()).unwrap(),
            ..State::default()
        }));
        for (file, content) in [
            ("/data/real/app/a.txt", "alpha\n"),
            ("/data/real/app/sub/deep.txt", "deep\n"),
            ("/data/real/app/sp ace ü/nötes.txt", "notes\n"),
            ("/data/real/app-sibling/secret.txt", "secret\n"),
            ("/outside/secret.txt", "secret\n"),
        ] {
            let path = distro.disk(file);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, content).unwrap();
        }
        // Linked project folders: nothing on the host, as Windows sees them.
        for (link, target) in [
            ("/home/me/linked", PROJECT),
            ("/home/me/parent", "/data/real"),
        ] {
            distro.link_on_host(link, target, false);
        }
        for (name, target) in [
            ("indir", "/data/real/app/sub"),
            ("alias.txt", "/data/real/app/a.txt"),
            ("escape", "/outside"),
            ("sibling", "/data/real/app-sibling"),
            ("leak.txt", "/outside/secret.txt"),
            ("broken", "/data/real/app/nothing"),
        ] {
            distro.link_on_host(&format!("{PROJECT}/{name}"), target, true);
        }
        let mut service = GitWorkspaceService::new(
            tmp.path().join("host-data"),
            Arc::new(EventBus::new()),
            |_| Ok(()),
        );
        service.distro = Box::new(distro.clone());
        Self {
            _tmp: tmp,
            distro,
            service,
        }
    }

    fn location(&self, linux: &str) -> Value {
        json!({ "kind": "wsl", "distro": "Ubuntu", "linuxPath": linux,
            "uncPath": self.distro.disk(linux) })
    }

    fn call(&self, method: &str, project: &str, mut payload: Value) -> Result<Value, String> {
        payload["projectLocation"] = self.location(project);
        self.service.dispatch(method, &payload)
    }

    fn list(&self, project: &str, directory: &str) -> Result<Vec<(String, String)>, String> {
        let listed = self.call(
            "listProjectTree",
            project,
            json!({ "directoryPath": directory }),
        )?;
        Ok(listed["entries"]
            .as_array()
            .unwrap()
            .iter()
            .map(|entry| {
                let kind = entry["type"].as_str().unwrap().to_owned();
                (entry["name"].as_str().unwrap().to_owned(), kind)
            })
            .collect())
    }

    fn read(&self, project: &str, path: &str) -> Result<String, String> {
        let read = self.call("readProjectFile", project, json!({ "path": path }))?;
        Ok(read["content"].as_str().unwrap().to_owned())
    }

    fn write(&self, method: &str, project: &str, path: &str) -> Result<Value, String> {
        let modified = fs::metadata(self.distro.disk(&format!("{PROJECT}/a.txt")))
            .map(|meta| metadata_mtime_ms(&meta))
            .unwrap();
        self.call(
            method,
            project,
            json!({ "path": path, "absolutePath": path, "content": "changed\n",
                "baseModifiedAtMs": modified }),
        )
    }

    fn text(&self, linux: &str) -> String {
        fs::read_to_string(self.distro.disk(linux)).unwrap()
    }
}

impl Fake {
    fn link_on_host(&self, link: &str, target: &str, placeholder: bool) {
        self.0
            .links
            .lock()
            .unwrap()
            .insert(link.to_owned(), target.to_owned());
        if placeholder {
            fs::write(self.disk(link), b"").unwrap();
        }
    }
}

fn entry(name: &str, kind: &str) -> (String, String) {
    (name.to_owned(), kind.to_owned())
}

fn expected_root_listing() -> Vec<(String, String)> {
    let mut expected: Vec<_> = ["indir", "sp ace ü", "sub"]
        .map(|name| entry(name, "directory"))
        .into();
    expected.extend(
        [
            "a.txt",
            "alias.txt",
            "broken",
            "escape",
            "leak.txt",
            "sibling",
        ]
        .map(|name| entry(name, "file")),
    );
    expected
}

#[test]
fn a_linked_project_folder_lists_reads_and_writes_through_the_distro() {
    for project in ["/home/me/linked", "/home/me/parent/app"] {
        let fixture = Fixture::new();
        assert_eq!(fixture.list(project, "").unwrap(), expected_root_listing());
        assert_eq!(fixture.distro.launches(), 1, "one launch covers the links");

        assert_eq!(fixture.read(project, NAMED).unwrap(), "notes\n");
        assert_eq!(fixture.distro.launches(), 1);

        assert_eq!(
            fixture.list(project, "sub").unwrap(),
            [entry("deep.txt", "file")]
        );
        assert_eq!(fixture.distro.launches(), 1);

        fixture.write("writeProjectFile", project, "a.txt").unwrap();
        assert_eq!(fixture.text("/data/real/app/a.txt"), "changed\n");
        assert_eq!(fixture.distro.launches(), 1);
    }
}

#[test]
fn links_inside_a_project_open_their_real_path() {
    let fixture = Fixture::new();
    let listed = fixture.call("listProjectTree", PROJECT, json!({ "directoryPath": "" }));
    let listed = listed.unwrap();
    let indir = listed["entries"]
        .as_array()
        .unwrap()
        .iter()
        .find(|entry| entry["name"] == "indir")
        .unwrap();
    assert_eq!(
        (&indir["type"], &indir["hasChildren"]),
        (&json!("directory"), &json!(true))
    );
    assert_eq!(fixture.distro.launches(), 1, "six links, one launch");

    assert_eq!(
        fixture.list(PROJECT, "indir").unwrap(),
        [entry("deep.txt", "file")]
    );
    assert_eq!(fixture.distro.launches(), 1);
    assert_eq!(fixture.read(PROJECT, "indir/deep.txt").unwrap(), "deep\n");
    assert_eq!(fixture.read(PROJECT, "alias.txt").unwrap(), "alpha\n");
    assert_eq!(fixture.distro.launches(), 2);

    // Paths without a link never ask the distribution.
    assert_eq!(fixture.read(PROJECT, "a.txt").unwrap(), "alpha\n");
    assert_eq!(fixture.read(PROJECT, "sub/deep.txt").unwrap(), "deep\n");
    assert_eq!(fixture.list(PROJECT, "sub").unwrap().len(), 1);
    assert!(fixture.read(PROJECT, "sub/nothing.txt").is_err());
    fixture
        .call(
            "createProjectEntry",
            PROJECT,
            json!({ "path": "sub/new.txt", "type": "file" }),
        )
        .unwrap();
    assert_eq!(fixture.distro.launches(), 0);

    // A write through an inward link changes the file it names.
    fixture
        .write("writeProjectFile", PROJECT, "alias.txt")
        .unwrap();
    assert_eq!(fixture.text("/data/real/app/a.txt"), "changed\n");
}

#[test]
fn nothing_outside_the_project_opens_through_a_link() {
    for project in [PROJECT, "/home/me/linked"] {
        let fixture = Fixture::new();
        for path in ["leak.txt", "escape/secret.txt", "sibling/secret.txt"] {
            assert_eq!(
                fixture.read(project, path).unwrap_err(),
                "Path escapes the project root.",
                "{path}"
            );
            assert!(fixture.write("writeProjectFile", project, path).is_err());
        }
        assert!(fixture.list(project, "escape").is_err());
        assert!(fixture.read(project, "broken").is_err());
        assert_eq!(fixture.text("/outside/secret.txt"), "secret\n");
        assert_eq!(
            fixture.text("/data/real/app-sibling/secret.txt"),
            "secret\n"
        );
    }
}

#[test]
fn mutations_work_in_a_linked_project_and_never_through_a_link() {
    let fixture = Fixture::new();
    let project = "/home/me/linked";
    let call = |method: &str, payload: Value| fixture.call(method, project, payload);
    call(
        "createProjectEntry",
        json!({ "path": "made/new.txt", "type": "file" }),
    )
    .unwrap();
    assert_eq!(fixture.distro.launches(), 1);
    call(
        "renameProjectEntry",
        json!({ "path": "made/new.txt", "nextName": "next.txt" }),
    )
    .unwrap();
    assert_eq!(fixture.distro.launches(), 1);
    call(
        "moveProjectEntry",
        json!({ "path": "made/next.txt", "nextParentPath": "sub" }),
    )
    .unwrap();
    assert!(fixture.distro.disk("/data/real/app/sub/next.txt").is_file());
    call("deleteProjectEntry", json!({ "path": "sub/next.txt" })).unwrap();
    assert!(!fixture.distro.disk("/data/real/app/sub/next.txt").exists());

    for (method, payload) in [
        (
            "createProjectEntry",
            json!({ "path": "indir/new.txt", "type": "file" }),
        ),
        (
            "renameProjectEntry",
            json!({ "path": "alias.txt", "nextName": "b.txt" }),
        ),
        (
            "moveProjectEntry",
            json!({ "path": "a.txt", "nextParentPath": "escape" }),
        ),
        ("deleteProjectEntry", json!({ "path": "escape/secret.txt" })),
        ("deleteProjectEntry", json!({ "path": "indir" })),
    ] {
        assert_eq!(
            call(method, payload).unwrap_err(),
            "Symbolic links are not allowed for project mutations.",
            "{method}"
        );
    }
    assert_eq!(fixture.text("/outside/secret.txt"), "secret\n");
    assert_eq!(fixture.text("/data/real/app/sub/deep.txt"), "deep\n");
}

#[test]
fn absolute_reads_follow_links_no_further_than_their_folder() {
    let fixture = Fixture::new();
    let read =
        |method: &str, path: &str| fixture.call(method, PROJECT, json!({ "absolutePath": path }));
    for method in ["readAbsoluteFile", "readExternalFile"] {
        for path in ["/home/me/linked/a.txt", "/home/me/parent/app/a.txt"] {
            assert_eq!(read(method, path).unwrap()["content"], "alpha\n", "{path}");
        }
        assert_eq!(
            read(method, "/home/me/linked/nothing.txt").unwrap()["status"],
            "missing"
        );
        assert!(read(method, "/data/real/app/leak.txt").is_err());
    }
    assert_eq!(
        read("readAbsoluteFile", "indir/deep.txt").unwrap()["content"],
        "deep\n"
    );
    fixture
        .write("writeExternalFile", PROJECT, "/home/me/parent/app/a.txt")
        .unwrap();
    assert_eq!(fixture.text("/data/real/app/a.txt"), "changed\n");
}

#[test]
fn a_distro_that_cannot_answer_is_an_error() {
    let fixture = Fixture::new();
    fixture.distro.0.stopped.store(true, Ordering::SeqCst);
    let project = "/home/me/linked";
    let stopped = |result: Result<Value, String>| {
        assert!(result.unwrap_err().ends_with("stopped"));
    };
    stopped(fixture.call("listProjectTree", project, json!({ "directoryPath": "" })));
    stopped(fixture.call("listProjectTree", PROJECT, json!({ "directoryPath": "" })));
    stopped(fixture.call("readProjectFile", project, json!({ "path": "a.txt" })));
    stopped(fixture.call("deleteProjectEntry", project, json!({ "path": "a.txt" })));
    for method in ["readAbsoluteFile", "readExternalFile"] {
        let path = json!({ "absolutePath": "/home/me/linked/a.txt" });
        stopped(fixture.call(method, PROJECT, path));
    }
    assert_eq!(fixture.text("/data/real/app/a.txt"), "alpha\n");
}

#[test]
fn answers_that_would_open_something_else_are_refused() {
    let fixture = Fixture::new();
    let answer = |fields: &[&str]| {
        let bytes = fields.iter().flat_map(|field| [field.as_bytes(), b"\0"]);
        *fixture.distro.0.canned.lock().unwrap() = Some(bytes.flatten().copied().collect());
        fixture.read("/home/me/linked", "a.txt")
    };
    assert_eq!(
        answer(&["d", PROJECT, "f", "/data/real/app/a.txt"]).unwrap(),
        "alpha\n"
    );
    for target in [
        "/data/real/app-sibling/secret.txt",
        "/outside/secret.txt",
        "/data/real/app/sub/../../../../outside/secret.txt",
        r"/data/real/app/..\..\..\outside\secret.txt",
        "/data/real/app/a.txt:stream",
        // Not what the host finds: still a link, so not a real path.
        "/data/real/app/alias.txt",
    ] {
        assert!(answer(&["d", PROJECT, "f", target]).is_err(), "{target}");
    }
    for root in ["/data/real/app.", "data/real/app", r"/data\real/app"] {
        assert!(
            answer(&["d", root, "f", "/data/real/app/a.txt"]).is_err(),
            "{root}"
        );
    }
    assert!(answer(&["d", PROJECT]).is_err());
    assert!(answer(&[]).is_err());
}

#[test]
fn a_linked_project_counts_untracked_lines_with_one_launch() {
    let fixture = Fixture::new();
    let location: ProjectLocation =
        serde_json::from_value(fixture.location("/home/me/linked")).unwrap();
    let root = fixture.service.contained_root(&location).ok();
    let count = |path: &str| {
        fixture
            .service
            .read_untracked_insertions(&location, root.as_ref(), path)
    };
    assert_eq!(count("a.txt"), 1);
    assert_eq!(count("sub/deep.txt"), 1);
    assert_eq!(count("alias.txt"), 0);
    assert_eq!(count("leak.txt"), 0);
    assert_eq!(fixture.distro.launches(), 1);
}

/// The script itself, run by this system's shell on real links.
#[cfg(unix)]
mod shell {
    use std::os::unix::fs::symlink;

    use super::*;

    struct Shell(Arc<std::sync::atomic::AtomicUsize>);

    impl DistroHost for Shell {
        fn run(&self, _: &str, args: &[&str]) -> Result<Vec<u8>, String> {
            self.0.fetch_add(1, Ordering::SeqCst);
            let output = Command::new("/bin/sh")
                .args(["-c", DISTRO_PATHS_SCRIPT, "poracode-paths"])
                .args(args)
                .output()
                .map_err(|err| err.to_string())?;
            output
                .status
                .success()
                .then_some(output.stdout)
                .ok_or_else(|| String::from_utf8_lossy(&output.stderr).into_owned())
        }

        fn host_path(&self, _: &str, linux_path: &str) -> PathBuf {
            PathBuf::from(linux_path)
        }

        fn is_link(&self, _: &Path, meta: &fs::Metadata) -> bool {
            meta.file_type().is_symlink()
        }
    }

    #[test]
    fn the_distro_script_resolves_real_links() {
        let tmp = tempfile::tempdir().unwrap();
        let base = fs::canonicalize(tmp.path()).unwrap();
        let project = base.join("real app ü");
        let outside = base.join("outside");
        fs::create_dir_all(project.join("sub dir")).unwrap();
        fs::create_dir_all(&outside).unwrap();
        fs::write(project.join("sub dir/nötes.txt"), "notes\n").unwrap();
        fs::write(outside.join("secret.txt"), "secret\n").unwrap();
        for (name, target) in [
            (".hidden link", "sub dir"),
            ("..dots", "sub dir"),
            ("in dir", "sub dir"),
            ("new\nline", "sub dir"),
            ("escape", "../outside"),
            ("broken", "nothing"),
            ("loop", "loop"),
        ] {
            symlink(target, project.join(name)).unwrap();
        }
        symlink(&project, base.join("linked")).unwrap();

        let launches = Arc::default();
        let mut service =
            GitWorkspaceService::new(base.join("data"), Arc::new(EventBus::new()), |_| Ok(()));
        service.distro = Box::new(Shell(Arc::clone(&launches)));
        // The share path is absent, as a linked folder is for Windows.
        let location = json!({ "kind": "wsl", "distro": "Ubuntu",
            "linuxPath": base.join("linked"), "uncPath": base.join("unreachable") });
        let call = |method: &str, mut payload: Value| {
            payload["projectLocation"] = location.clone();
            service.dispatch(method, &payload)
        };

        let listed = call("listProjectTree", json!({ "directoryPath": "" })).unwrap();
        let kinds: BTreeMap<&str, &str> = listed["entries"]
            .as_array()
            .unwrap()
            .iter()
            .map(|entry| {
                let text = |field: &str| entry[field].as_str().unwrap_or_default();
                (text("name"), text("type"))
            })
            .collect();
        for name in ["sub dir", ".hidden link", "..dots", "in dir", "new\nline"] {
            assert_eq!(kinds[name], "directory", "{name:?}");
        }
        for name in ["escape", "broken", "loop"] {
            assert_eq!(kinds[name], "file", "{name}");
        }
        assert_eq!(launches.load(Ordering::SeqCst), 1);

        let read = call("readProjectFile", json!({ "path": "in dir/nötes.txt" })).unwrap();
        assert_eq!(read["content"], "notes\n");
        let escape = call("readProjectFile", json!({ "path": "escape/secret.txt" }));
        assert_eq!(escape.unwrap_err(), "Path escapes the project root.");
        for path in ["broken", "loop", "nothing"] {
            let read = call("readProjectFile", json!({ "path": path }));
            assert!(read.unwrap_err().contains("No such file"), "{path}");
        }
    }
}

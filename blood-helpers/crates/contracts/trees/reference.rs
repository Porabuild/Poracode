use notify::{
    Event, EventKind,
    event::{CreateKind, ModifyKind, RemoveKind},
};
use poracode_paths::{
    ContainedRoot, ContainmentError, EntryKind, LinkPolicy, is_normal_relative_path,
    watch::{git_noise, ignored_tree, project_noise},
};
use poracode_watch::{TreeWatcher, git_event_noise};
use serde_json::{Value, json};
use std::fs;
use std::io::{self, Read, Write};
use std::path::Path;
use std::sync::mpsc;
use std::time::{Duration, Instant};

pub fn run(input: &Value) -> Value {
    match input["op"].as_str() {
        Some("fs") => filesystem(input).unwrap_or_else(|e| json!({"setup":e.to_string()})),
        Some("live") => json!(live().unwrap_or(false)),
        _ => {
            let name = input["path"].as_str().unwrap_or_default();
            let kinds = [
                EventKind::Create(CreateKind::Folder),
                EventKind::Remove(RemoveKind::Folder),
                EventKind::Create(CreateKind::File),
                EventKind::Modify(ModifyKind::Any),
            ];
            json!([
                is_normal_relative_path(Path::new(name)),
                ignored_tree(name),
                project_noise(name),
                git_noise(name),
                kinds.map(|kind| git_event_noise(&Event::new(kind), name))
            ])
        }
    }
}

fn filesystem(input: &Value) -> io::Result<Value> {
    let tmp = tempfile::tempdir()?;
    let base = tmp.path().join("root");
    fs::create_dir_all(base.join("sub/deep"))?;
    fs::write(base.join("sub/file"), "hello")?;
    fs::write(base.join("shadow"), "old")?;
    fs::write(tmp.path().join("sentinel"), "outside")?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::symlink;
        symlink("../sub/file", base.join("sub/relative"))?;
        symlink(base.join("sub/relative"), base.join("absolute"))?;
        symlink("sub", base.join("link"))?;
        symlink("../sentinel", base.join("escape"))?;
        symlink("loop", base.join("loop"))?;
    }
    let root = ContainedRoot::open(&base)?;
    let mut replies = Vec::new();
    for step in input["steps"].as_array().into_iter().flatten() {
        let reply = match operation(&root, step) {
            Ok(value) => value,
            Err(ContainmentError::Refused(reason)) => json!(reason.to_string()),
            Err(ContainmentError::Io(e)) => {
                if cfg!(windows) {
                    json!("io")
                } else {
                    json!({"io": e.raw_os_error()})
                }
            }
        };
        replies.push(reply);
    }
    replies.push(json!(fs::read_to_string(tmp.path().join("sentinel"))?));
    Ok(Value::Array(replies))
}

fn operation(root: &ContainedRoot, step: &Value) -> Result<Value, ContainmentError> {
    let path = Path::new(step["path"].as_str().unwrap_or_default());
    let to = Path::new(step["to"].as_str().unwrap_or_default());
    let follow = step["follow"].as_bool().unwrap_or(false);
    let bytes = step["data"].as_str().unwrap_or_default().as_bytes();
    match step["cmd"].as_str() {
        Some("read") => {
            let file = if follow {
                root.open_file_follow_contained(path)?
            } else {
                root.open_file(path)?
            };
            let mut answer = String::new();
            file.take(4096).read_to_string(&mut answer)?;
            return Ok(json!(answer));
        }
        #[cfg(unix)]
        Some("raw") => {
            use std::ffi::OsStr;
            use std::os::unix::ffi::OsStrExt;
            let name = serde_json::from_value::<Vec<u8>>(step["raw"].clone()).unwrap_or_default();
            root.open_file(Path::new(OsStr::from_bytes(&name)))?;
        }
        Some("list") => {
            let policy = if follow {
                LinkPolicy::FollowContained
            } else {
                LinkPolicy::Reject
            };
            let dir = if path.as_os_str().is_empty() {
                root.root_dir()?
            } else {
                root.open_dir(path, policy)?
            };
            let mut names = Vec::new();
            for entry in dir.entries()? {
                let kind = match entry.kind {
                    EntryKind::File => "file",
                    EntryKind::Directory => "dir",
                    EntryKind::Symlink => "link",
                    EntryKind::Other => "other",
                };
                names.push(format!("{kind}/{}", entry.name));
            }
            names.sort();
            return Ok(json!(names));
        }
        Some("stat") => {
            let info = root.stat_no_follow(path)?;
            return Ok(json!([info.is_file(), info.is_dir(), info.is_symlink()]));
        }
        Some("write") => {
            let mut file = root.open_file_write(path)?;
            let previous = file.metadata()?.len();
            file.write_all(bytes)?;
            file.set_len(bytes.len() as u64)?;
            return Ok(json!(previous));
        }
        Some("new") => root.create_file_new(path)?.write_all(bytes)?,
        Some("mkdir") => root.create_dir(path, step["recursive"].as_bool().unwrap_or(false))?,
        Some("unlink") => root.remove_file(path)?,
        Some("rmdir") => root.remove_dir(path)?,
        Some("tree") => root.remove_dir_all(path)?,
        Some("rename") => root.rename(path, to)?,
        #[cfg(unix)]
        Some("move") => root.move_no_replace(path, to)?,
        _ => return Ok(Value::Null),
    }
    Ok(json!(true))
}

// Compare observable paths through a write barrier, without depending on
// platform-specific event grouping, timing or transient editor files.
fn live() -> Result<bool, Box<dyn std::error::Error>> {
    let tmp = tempfile::tempdir()?;
    let root = fs::canonicalize(tmp.path())?;
    fs::create_dir_all(root.join("node_modules/pkg"))?;
    fs::create_dir_all(root.join("src"))?;
    let (send, receive) = mpsc::sync_channel(64);
    let mut watcher = TreeWatcher::start(move |item| {
        let _ = send.try_send(item);
    })?;
    watcher.set_roots([root.as_path()])?;
    watcher.watch(&root)?;
    let marker = root.join("src/marker");
    fs::write(root.join("node_modules/pkg/file"), b"noise")?;
    fs::write(&marker, b"visible")?;
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        let event = receive.recv_timeout(deadline.saturating_duration_since(Instant::now()))??;
        if event.need_rescan() {
            return Ok(false);
        }
        watcher.follow(&event)?;
        if event
            .paths
            .iter()
            .any(|p| p.starts_with(root.join("node_modules/pkg")))
        {
            return Ok(false);
        }
        if event.paths.contains(&marker) {
            watcher.unwatch(&root)?;
            return Ok(true);
        }
    }
}

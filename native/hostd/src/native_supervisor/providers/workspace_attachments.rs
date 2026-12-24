//! Some agents read only inside their working folder, so a file the user
//! attached from elsewhere is copied into the project before they get it.

use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use serde_json::Value;

const FOLDER: &str = ".poracode";
const SUBFOLDER: &str = "attachments";

/// The message with every attachment from outside `project` copied into it and
/// its mentions renamed. An attachment that cannot be copied stays as it was.
/// Only attachments move: a file mention never reaches outside the project.
pub(crate) fn localize(
    prompt: &str,
    segments: Option<&Value>,
    project: &Path,
) -> (String, Option<Value>) {
    let mut segments = segments.cloned();
    let mut renamed = Vec::new();
    let root = fs::canonicalize(project);
    for segment in segments
        .as_mut()
        .and_then(Value::as_array_mut)
        .into_iter()
        .flatten()
    {
        let Ok(root) = &root else { break };
        if segment["kind"] != "attachment" {
            continue;
        }
        let Some(source) = segment["path"].as_str().map(str::to_owned) else {
            continue;
        };
        if !Path::new(&source).is_absolute()
            || fs::canonicalize(&source).is_ok_and(|path| path.starts_with(root))
        {
            continue;
        }
        match copy_into(project, root, Path::new(&source)) {
            Ok(copy) => {
                let copy = copy.to_string_lossy().into_owned();
                renamed.push((format!("@{source}"), format!("@{copy}")));
                segment["path"] = Value::String(copy);
            }
            Err(error) => eprintln!("[attachments] could not copy into the project: {error}"),
        }
    }
    // Longest first, so a path that starts another one does not split it.
    renamed.sort_by_key(|(source, _)| std::cmp::Reverse(source.len()));
    let mut prompt = prompt.to_owned();
    for (source, copy) in renamed {
        prompt = prompt.replace(&source, &copy);
    }
    (prompt, segments)
}

fn copy_into(project: &Path, root: &Path, source: &Path) -> io::Result<PathBuf> {
    let name = source
        .file_name()
        .ok_or_else(|| io::Error::other("the attachment has no file name"))?;
    let mut input = fs::File::open(source)?;
    if !input.metadata()?.is_file() {
        return Err(io::Error::other("the attachment is not a file"));
    }
    // One folder per source keeps equal names apart.
    let key = crate::auth::sha256_hex(&source.to_string_lossy());
    let folder = own_folder(&project.join(FOLDER))?;
    // Keeps the copies out of `git status`.
    match fs::File::create_new(folder.join(".gitignore")) {
        Ok(mut file) => io::Write::write_all(&mut file, b"*\n")?,
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
        Err(error) => return Err(error),
    }
    let attachments = own_folder(&folder.join(SUBFOLDER))?;
    let attachments = own_folder(&attachments.join(key.get(..12).unwrap_or(&key)))?;
    if !fs::canonicalize(&attachments)?.starts_with(root) {
        return Err(io::Error::other("the folder leaves the project"));
    }
    let copy = attachments.join(name);
    // Replaced, never written through: the old entry may be a link.
    match fs::remove_file(&copy) {
        Err(error) if error.kind() != io::ErrorKind::NotFound => return Err(error),
        _ => {}
    }
    io::copy(&mut input, &mut fs::File::create_new(&copy)?)?;
    Ok(copy)
}

/// A folder of the project itself. The repository or the agent could have put a
/// link there, which would take the copy somewhere else.
fn own_folder(path: &Path) -> io::Result<PathBuf> {
    match fs::create_dir(path) {
        Err(error) if error.kind() != io::ErrorKind::AlreadyExists => return Err(error),
        _ => {}
    }
    if !fs::symlink_metadata(path)?.is_dir() {
        return Err(io::Error::other("the folder is a link or a file"));
    }
    Ok(path.to_owned())
}

#[cfg(test)]
#[allow(clippy::expect_used)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn only_outside_attachments_are_copied_and_renamed() {
        let project = tempfile::tempdir().expect("project");
        let outside = tempfile::tempdir().expect("outside");
        let shot = outside.path().join("shot.png");
        fs::write(&shot, b"image").expect("attachment");
        let inside = project.path().join("notes.txt");
        fs::write(&inside, b"notes").expect("project file");
        let (shot, inside) = (shot.to_string_lossy(), inside.to_string_lossy());
        let segments = json!([
            {"kind": "attachment", "path": shot},
            {"kind": "attachment", "path": inside},
            {"kind": "file", "path": shot},
        ]);
        let prompt = format!("look at @{shot} and @{inside}");

        let (renamed, copied) = localize(&prompt, Some(&segments), project.path());
        let copied = copied.expect("segments");
        let copy = PathBuf::from(copied[0]["path"].as_str().expect("path"));
        assert!(copy.starts_with(project.path().join(".poracode/attachments")));
        assert_eq!(fs::read(&copy).expect("copy"), b"image");
        assert_eq!(copied[1], segments[1]);
        assert_eq!(copied[2], segments[2]);
        assert_eq!(
            renamed,
            format!("look at @{} and @{inside}", copy.to_string_lossy())
        );
        assert_eq!(
            fs::read(project.path().join(".poracode/.gitignore")).expect("ignore"),
            b"*\n"
        );
        // Sent again, the copy is refreshed.
        fs::write(shot.as_ref(), b"newer").expect("changed");
        localize(&prompt, Some(&segments), project.path());
        assert_eq!(fs::read(&copy).expect("copy"), b"newer");
    }

    #[test]
    fn a_link_in_the_project_is_not_copied_through() {
        let project = tempfile::tempdir().expect("project");
        let outside = tempfile::tempdir().expect("outside");
        let elsewhere = tempfile::tempdir().expect("elsewhere");
        let shot = outside.path().join("shot.png");
        fs::write(&shot, b"image").expect("attachment");
        let link = project.path().join(".poracode");
        #[cfg(unix)]
        std::os::unix::fs::symlink(elsewhere.path(), &link).expect("link");
        #[cfg(windows)]
        {
            // A junction needs no privilege, unlike a symlink.
            let made = std::process::Command::new("cmd")
                .args(["/C", "mklink", "/J"])
                .arg(&link)
                .arg(elsewhere.path())
                .output()
                .expect("mklink");
            assert!(made.status.success());
        }
        let segments = json!([{"kind": "attachment", "path": shot.to_string_lossy()}]);

        let (_, kept) = localize("x", Some(&segments), project.path());
        assert_eq!(kept, Some(segments));
        assert_eq!(fs::read_dir(elsewhere.path()).expect("target").count(), 0);
    }
}

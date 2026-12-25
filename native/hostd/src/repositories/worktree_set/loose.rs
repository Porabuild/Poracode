//! The files of a plain project folder next to its repositories, and what may be
//! deleted of their copies.

use super::*;

/// Larger data belongs in a repository.
pub(super) const MAX_LOOSE_FILE: u64 = 10 * 1024 * 1024;
const MAX_LOOSE_TOTAL: u64 = 50 * 1024 * 1024;
const MAX_LOOSE_FILES: usize = 1_000;

/// The files next to the repositories of a plain folder, such as a shared
/// README or build file.
pub(super) fn read_loose(location: &ProjectLocation) -> Result<Loose, String> {
    let root = std::path::PathBuf::from(location.fs_path());
    let mut files: Vec<(String, u64)> = Vec::new();
    for entry in std::fs::read_dir(&root).map_err(|error| error.to_string())? {
        let entry = entry.map_err(|error| error.to_string())?;
        // A link could lead anywhere, so it is not copied.
        if !entry.file_type().is_ok_and(|kind| kind.is_file()) {
            continue;
        }
        let Ok(name) = entry.file_name().into_string() else {
            continue;
        };
        if name != ".DS_Store" {
            files.push((
                name,
                entry.metadata().map_err(|error| error.to_string())?.len(),
            ));
        }
    }
    files.sort();
    let mut left = MAX_LOOSE_TOTAL;
    let mut loose = Loose::new();
    for (name, size) in files {
        if size > MAX_LOOSE_FILE || size > left || loose.len() >= MAX_LOOSE_FILES {
            eprintln!("[repositories] a loose file is too large to copy into a thread folder");
            continue;
        }
        left -= size;
        let hash = hash_file(&root.join(&name)).map_err(|error| error.to_string())?;
        loose.insert(name, json!(hash));
    }
    Ok(loose)
}

pub(super) fn copy_loose(
    from: &ProjectLocation,
    to: &ProjectLocation,
    files: &Loose,
) -> Result<(), String> {
    let (from, to) = (from.fs_path(), to.fs_path());
    for (name, hash) in files {
        let target = Path::new(&to).join(name);
        if std::fs::symlink_metadata(&target).is_ok() {
            return Err(format!("{name} exists already"));
        }
        std::fs::copy(Path::new(&from).join(name), &target)
            .map_err(|error| format!("{name} cannot be copied: {error}"))?;
        if hash_file(&target).map_err(|error| error.to_string())? != *hash {
            return Err(format!("{name} changed while it was copied"));
        }
    }
    Ok(())
}

pub(super) fn hash_file(path: &Path) -> std::io::Result<String> {
    let bytes = std::fs::read(path)?;
    Ok(Sha256::digest(bytes)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect())
}

/// Files in a plain thread folder that are not unchanged copies. Folders that
/// hold a checkout are checked on their own.
pub(super) fn loose_at_risk(rows: &[Row]) -> Result<Vec<String>, String> {
    if rows
        .iter()
        .any(|row| row.repository_id == ROOT_REPOSITORY_ID)
    {
        return Ok(Vec::new());
    }
    let Some(first) = rows.first() else {
        return Ok(Vec::new());
    };
    let place = row_location(first)
        .ok_or("The stored folder is not usable.")?
        .with_worktree_path(&first.worktree_path);
    refuse_link(Path::new(&place.fs_path()))?;
    let copied = copied_files(rows);
    let inside = paths_inside(&place, rows.iter().map(|row| &row.checkout_path));
    let mut found = Vec::new();
    collect_unknown(
        &std::path::PathBuf::from(place.fs_path()),
        "",
        &inside,
        &copied,
        &mut found,
    )
    .map_err(|error| error.to_string())?;
    Ok(found)
}

/// Reads only the folders that lead to a checkout. Any other folder counts as
/// one entry.
fn collect_unknown(
    root: &Path,
    relative: &str,
    checkouts: &[String],
    copied: &Loose,
    found: &mut Vec<String>,
) -> std::io::Result<()> {
    let entries = match std::fs::read_dir(root.join(relative)) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error),
    };
    for entry in entries {
        let entry = entry?;
        let name = entry.file_name().to_string_lossy().into_owned();
        let path = if relative.is_empty() {
            name.clone()
        } else {
            format!("{relative}/{name}")
        };
        let folder = entry.file_type()?.is_dir();
        if name == ".DS_Store" || checkouts.contains(&path) {
            continue;
        }
        let leads = format!("{path}/");
        if folder
            && checkouts
                .iter()
                .any(|checkout| checkout.starts_with(&leads))
        {
            collect_unknown(root, &path, checkouts, copied, found)?;
            continue;
        }
        let unchanged = match copied.get(&path) {
            // A link in place of the copy is a change, wherever it leads.
            Some(hash) if entry.file_type()?.is_file() => *hash == hash_file(&entry.path())?,
            _ => false,
        };
        if !unchanged {
            found.push(path);
        }
    }
    Ok(())
}

/// A link put in place of a folder leads to files that are not the thread's.
pub(super) fn refuse_link(path: &Path) -> Result<(), String> {
    if std::fs::symlink_metadata(path).is_ok_and(|meta| meta.is_symlink()) {
        return Err(format!("{} is a link now.", path.display()));
    }
    Ok(())
}

fn copied_files(rows: &[Row]) -> Loose {
    rows.iter()
        .find_map(|row| row.copied_files.as_ref()?.as_object().cloned())
        .unwrap_or_default()
}

/// Deletes the copies and the then empty folders. A file that Poracode did not
/// put there keeps the folder alive.
pub(super) fn remove_plain_folder(
    place: &ProjectLocation,
    rows: &[Row],
    changed_copies: bool,
) -> Result<(), String> {
    let root = std::path::PathBuf::from(place.fs_path());
    refuse_link(&root)?;
    for (name, hash) in copied_files(rows) {
        let path = root.join(&name);
        let kept = match std::fs::symlink_metadata(&path) {
            Ok(meta) if meta.is_file() && !changed_copies => {
                hash_file(&path).map_err(|error| error.to_string())? != hash
            }
            Ok(meta) => meta.is_dir() || !changed_copies,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
            Err(error) => return Err(error.to_string()),
        };
        if !kept {
            std::fs::remove_file(&path).map_err(|error| error.to_string())?;
        }
    }
    let mut folders: Vec<String> = Vec::new();
    for path in paths_inside(place, rows.iter().map(|row| &row.checkout_path)) {
        let mut path = path.as_str();
        folders.push(path.to_owned());
        while let Some((parent, _)) = path.rsplit_once('/') {
            folders.push(parent.to_owned());
            path = parent;
        }
    }
    folders.sort_by_key(|path| std::cmp::Reverse(path.matches('/').count()));
    folders.dedup();
    folders.push(String::new());
    for folder in folders {
        let path = root.join(folder);
        if refuse_link(&path).is_err() {
            continue;
        }
        let _ = std::fs::remove_file(path.join(".DS_Store"));
        // Only ever deletes an empty folder.
        let _ = std::fs::remove_dir(path);
    }
    if root.exists() {
        eprintln!(
            "[repositories] the thread folder {} was kept because it holds other files",
            root.display()
        );
    }
    Ok(())
}

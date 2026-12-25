//! Removes the attachment folders deleted chats leave behind. A folder is
//! first renamed into a trash area while the database connection is held, so
//! no chat can gain or lose ownership in between, and deleted afterwards on
//! its own thread.

use std::collections::HashSet;
use std::fs;
use std::path::{Component, Path, PathBuf};

use rusqlite::Connection;
use serde_json::Value;
use unicode_normalization::UnicodeNormalization as _;

use super::EmbeddedDb;
use crate::managed_upload::thread_dir_name;

/// Longer than any upload folder name, so no writer can collide with it.
const TRASH_DIR: &str = ".reclaim-trash-v1";
/// Uploads made before their chat existed; stored messages keep their paths.
const STAGING_PREFIXES: [&str; 4] = ["draft-", "remote-", "handoff-", "picker-"];

impl EmbeddedDb {
    /// Own the attachment folders under `root`: reclaim what deleted chats
    /// left there, now and after every later deletion. Call before serving,
    /// while nothing can be writing an attachment for a chat not yet stored.
    pub fn manage_attachments(&self, root: PathBuf) {
        let conn = self.lock();
        if let Err(error) = conn.execute_batch(
            "CREATE TEMP TABLE IF NOT EXISTS deleted_threads(id TEXT NOT NULL);
             CREATE TEMP TRIGGER IF NOT EXISTS note_deleted_thread AFTER DELETE ON main.threads
             BEGIN INSERT INTO deleted_threads VALUES (OLD.id); END;",
        ) {
            eprintln!("poracode-hostd: deleted chats will keep their attachments: {error}");
            return;
        }
        if self.attachments.set(root.clone()).is_err() {
            return;
        }
        let mut trash = entries(&root.join(TRASH_DIR));
        let folders = entries(&root)
            .into_iter()
            .filter(|path| path.is_dir() && !path.is_symlink())
            .filter_map(|path| path.file_name()?.to_str().map(str::to_owned));
        trash.extend(detach(&conn, &root, folders));
        remove_in_background(trash);
    }

    /// Reclaim the folders of chats deleted since the last call.
    pub(super) fn reclaim_deleted_attachments(&self, conn: &Connection) {
        let Some(root) = self.attachments.get() else {
            return;
        };
        let deleted =
            strings(conn, "SELECT DISTINCT id FROM temp.deleted_threads").and_then(|ids| {
                conn.execute("DELETE FROM temp.deleted_threads", [])?;
                Ok(ids)
            });
        match deleted {
            Ok(ids) => {
                let folders = ids.iter().flat_map(|id| owned_names(id));
                remove_in_background(detach(conn, root, folders));
            }
            Err(error) => {
                eprintln!("poracode-hostd: could not list deleted chats: {error}");
            }
        }
    }
}

/// The folder uploads use, and the one earlier transfer imports used.
fn owned_names(thread_id: &str) -> [String; 2] {
    let imported = thread_id
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_') {
                c
            } else {
                '_'
            }
        })
        .take(120)
        .collect();
    [thread_dir_name(thread_id), imported]
}

/// Names that can denote the same folder on a case or normalization
/// insensitive volume, or once Windows drops trailing dots and spaces.
fn alias(name: &str) -> String {
    name.trim_end_matches(['.', ' '])
        .nfc()
        .collect::<String>()
        .to_uppercase()
        .to_lowercase()
}

fn strings(conn: &Connection, sql: &str) -> rusqlite::Result<Vec<String>> {
    conn.prepare(sql)?
        .query_map([], |row| row.get(0))?
        .collect()
}

/// Folders still owned: every stored chat's, and those a fork's messages still
/// point into (earlier forks shared their source's files).
fn kept(conn: &Connection, root: &Path) -> rusqlite::Result<HashSet<String>> {
    let mut kept: HashSet<String> = strings(conn, "SELECT id FROM threads")?
        .iter()
        .flat_map(|id| owned_names(id))
        .map(|name| alias(&name))
        .collect();
    let real_root = fs::canonicalize(root).ok();
    let messages = strings(
        conn,
        "SELECT i.payload FROM threads t JOIN thread_runtime_items i ON i.thread_id = t.id
         WHERE t.forked_from IS NOT NULL AND i.type = 'user_message' AND i.payload IS NOT NULL",
    )?;
    for message in messages {
        let Ok(payload) = serde_json::from_str::<Value>(&message) else {
            continue;
        };
        for block in payload["content"].as_array().into_iter().flatten() {
            let Some(path) = block["path"].as_str().map(Path::new) else {
                continue;
            };
            let below = path.strip_prefix(root).ok().or_else(|| {
                real_root
                    .as_deref()
                    .and_then(|real| path.strip_prefix(real).ok())
            });
            if let Some(Component::Normal(folder)) = below.and_then(|rest| rest.components().next())
            {
                kept.insert(alias(&folder.to_string_lossy()));
            }
        }
    }
    Ok(kept)
}

/// Move the named folders no stored chat could own into the trash.
fn detach(
    conn: &Connection,
    root: &Path,
    folders: impl IntoIterator<Item = String>,
) -> Vec<PathBuf> {
    let candidates: Vec<String> = folders
        .into_iter()
        .filter(|name| {
            // An empty or dot name would target the root itself.
            !name.trim_end_matches(['.', ' ']).is_empty()
                && !name.starts_with('.')
                && !name.contains(['/', '\\', '\0'])
                && !STAGING_PREFIXES
                    .iter()
                    .any(|prefix| name.starts_with(prefix))
                && fs::symlink_metadata(root.join(name)).is_ok_and(|meta| meta.is_dir())
        })
        .collect();
    if candidates.is_empty() {
        return Vec::new();
    }
    let kept = match kept(conn, root) {
        Ok(kept) => kept,
        Err(error) => {
            eprintln!("poracode-hostd: could not check attachment owners: {error}");
            return Vec::new();
        }
    };
    let trash = root.join(TRASH_DIR);
    if let Err(error) = fs::create_dir_all(&trash) {
        eprintln!("poracode-hostd: could not reclaim attachments: {error}");
        return Vec::new();
    }
    if !fs::symlink_metadata(&trash).is_ok_and(|meta| meta.is_dir()) {
        return Vec::new();
    }
    candidates
        .into_iter()
        .filter(|name| !kept.contains(&alias(name)))
        .filter_map(|name| {
            let target = trash.join(format!("{name}.{}", uuid::Uuid::new_v4()));
            match fs::rename(root.join(&name), &target) {
                Ok(()) => Some(target),
                // Left in place; the next start tries again.
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
                Err(error) => {
                    eprintln!("poracode-hostd: could not reclaim attachments: {error}");
                    None
                }
            }
        })
        .collect()
}

fn entries(dir: &Path) -> Vec<PathBuf> {
    // Never follow a link out of the storage root.
    if !fs::symlink_metadata(dir).is_ok_and(|meta| meta.is_dir()) {
        return Vec::new();
    }
    fs::read_dir(dir)
        .into_iter()
        .flatten()
        .filter_map(|entry| Some(entry.ok()?.path()))
        .collect()
}

/// Whatever is not removed is swept by the next start.
fn remove_in_background(trash: Vec<PathBuf>) {
    if trash.is_empty() {
        return;
    }
    let spawned = std::thread::Builder::new()
        .name("attachment-reclaim".to_owned())
        .spawn(move || {
            for path in trash {
                if let Err(error) = fs::remove_dir_all(&path) {
                    eprintln!("poracode-hostd: could not remove old attachments: {error}");
                }
            }
        });
    if let Err(error) = spawned {
        eprintln!("poracode-hostd: could not remove old attachments: {error}");
    }
}

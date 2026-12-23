//! Edits of a CLI's JSON settings. Everything this host did not write keeps its
//! text and its place, and a file it cannot read is not touched.

use std::fmt;
use std::io::{ErrorKind, Write};
use std::path::Path;

use regex::Regex;
use serde::de::{Deserialize, Deserializer, MapAccess, Visitor};
use serde_json::Value;
use serde_json::value::RawValue;

use super::{HookLines, UserHooks};

const BOM: char = '\u{feff}';

/// An object with its members in file order, each still as written.
struct Members(Vec<(String, Box<RawValue>)>);

impl<'de> Deserialize<'de> for Members {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct Ordered;
        impl<'de> Visitor<'de> for Ordered {
            type Value = Members;

            fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
                formatter.write_str("an object")
            }

            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Members, A::Error> {
                let mut members = Vec::new();
                while let Some(member) = map.next_entry()? {
                    members.push(member);
                }
                Ok(Members(members))
            }
        }
        deserializer.deserialize_map(Ordered)
    }
}

impl Members {
    fn parse(text: &str, what: &str) -> Result<Self, String> {
        serde_json::from_str(text)
            .map_err(|error| format!("{what} is not a JSON object ({error})."))
    }

    fn get(&self, key: &str) -> Option<&str> {
        self.0
            .iter()
            .rev()
            .find(|(name, _)| name == key)
            .map(|(_, value)| value.get())
    }

    fn set(&mut self, key: &str, value: String) -> Result<(), String> {
        let value = RawValue::from_string(value).map_err(|error| error.to_string())?;
        match self.0.iter_mut().rev().find(|(name, _)| name == key) {
            Some(member) => member.1 = value,
            None => self.0.push((key.to_owned(), value)),
        }
        Ok(())
    }

    fn remove(&mut self, key: &str) {
        self.0.retain(|(name, _)| name != key);
    }

    /// The object as written at nesting `depth`.
    fn render(&self, depth: usize) -> String {
        let members = self
            .0
            .iter()
            .map(|(key, value)| format!("{}: {}", Value::from(key.as_str()), value.get()));
        render_block(('{', '}'), members, depth)
    }
}

fn render_block(
    (open, close): (char, char),
    items: impl Iterator<Item = String>,
    depth: usize,
) -> String {
    let inner = "  ".repeat(depth + 1);
    let body = items
        .map(|item| format!("{inner}{item}"))
        .collect::<Vec<_>>()
        .join(",\n");
    if body.is_empty() {
        return format!("{open}{close}");
    }
    format!("{open}\n{body}\n{}{close}", "  ".repeat(depth))
}

fn render_list(items: &[String], depth: usize) -> String {
    render_block(('[', ']'), items.iter().cloned(), depth)
}

fn render_value(value: &Value, depth: usize) -> Result<String, String> {
    let text = serde_json::to_string_pretty(value).map_err(|error| error.to_string())?;
    Ok(text.replace('\n', &format!("\n{}", "  ".repeat(depth))))
}

fn list(text: &str, what: &str) -> Result<Vec<Box<RawValue>>, String> {
    serde_json::from_str(text).map_err(|_| format!("{what} is not a list."))
}

/// Matches a command that runs a forwarder this host, or an earlier version of
/// it, staged for `kind`.
fn managed(kind: &str) -> Result<Regex, String> {
    let kind = regex::escape(kind);
    Regex::new(&format!(
        r"agent-plugins[/\\]+{kind}[/\\]+(?:forward\.mjs|(?:poracode|lightcode)-hook)"
    ))
    .map_err(|error| error.to_string())
}

fn runs_forwarder(value: &Value, managed: &Regex) -> bool {
    value
        .as_object()
        .into_iter()
        .flatten()
        .any(|(_, field)| field.as_str().is_some_and(|text| managed.is_match(text)))
}

/// `entry` without this host's commands: `None` when nothing else was in it,
/// else its text, unchanged when it held none of them.
fn without_managed(entry: &str, managed: &Regex, depth: usize) -> Result<Option<String>, String> {
    let value: Value = serde_json::from_str(entry).map_err(|error| error.to_string())?;
    let Some(nested) = value["hooks"].as_array() else {
        return Ok((!runs_forwarder(&value, managed)).then(|| entry.to_owned()));
    };
    if !nested.iter().any(|hook| runs_forwarder(hook, managed)) {
        return Ok(Some(entry.to_owned()));
    }
    let mut members = Members::parse(entry, "A hook entry")?;
    let mut kept = Vec::new();
    for hook in list(members.get("hooks").unwrap_or("[]"), "A hook entry")? {
        let value: Value = serde_json::from_str(hook.get()).map_err(|error| error.to_string())?;
        if !runs_forwarder(&value, managed) {
            kept.push(hook.get().to_owned());
        }
    }
    if kept.is_empty() {
        return Ok(None);
    }
    members.set("hooks", render_list(&kept, depth + 1))?;
    Ok(Some(members.render(depth)))
}

/// The entries of one event without this host's commands, and whether any
/// were removed.
fn pruned(text: &str, event: &str, managed: &Regex) -> Result<(Vec<String>, bool), String> {
    let mut kept = Vec::new();
    let mut removed = false;
    for entry in list(text, &format!("hooks.{event}"))? {
        match without_managed(entry.get(), managed, 3)? {
            Some(next) => {
                removed |= next != entry.get();
                kept.push(next);
            }
            None => removed = true,
        }
    }
    Ok((kept, removed))
}

fn root(text: Option<&str>) -> Result<Members, String> {
    let text = text.unwrap_or_default().trim_start_matches(BOM);
    if text.trim().is_empty() {
        return Ok(Members(Vec::new()));
    }
    Members::parse(text, "The file")
}

fn hooks_of(root: &Members) -> Result<Members, String> {
    root.get("hooks").map_or(Ok(Members(Vec::new())), |text| {
        Members::parse(text, "hooks")
    })
}

fn finish(root: &Members, original: Option<&str>) -> String {
    let bom = if original.is_some_and(|text| text.starts_with(BOM)) {
        "\u{feff}"
    } else {
        ""
    };
    format!("{bom}{}\n", root.render(0))
}

/// The file with one current entry of this host under every event.
pub(super) fn add(
    current: Option<&str>,
    hooks: &UserHooks,
    lines: &HookLines,
    kind: &str,
) -> Result<String, String> {
    let managed = managed(kind)?;
    let mut root = root(current)?;
    for (key, value) in hooks.required {
        if root.get(key).is_none() {
            root.set(key, value.to_string())?;
        }
    }
    let mut events = hooks_of(&root)?;
    for event in hooks.events {
        let (mut entries, _) = pruned(events.get(event).unwrap_or("[]"), event, &managed)?;
        entries.push(render_value(&(hooks.entry)(lines, event), 3)?);
        events.set(event, render_list(&entries, 2))?;
    }
    root.set("hooks", events.render(1))?;
    Ok(finish(&root, current))
}

/// Whether every event runs a forwarder of this host.
pub(super) fn installed(text: &str, hooks: &UserHooks, kind: &str) -> bool {
    let check = || -> Result<bool, String> {
        let managed = managed(kind)?;
        let events = hooks_of(&root(Some(text))?)?;
        for event in hooks.events {
            let (_, found) = pruned(events.get(event).unwrap_or("[]"), event, &managed)?;
            if !found {
                return Ok(false);
            }
        }
        Ok(true)
    };
    check().unwrap_or(false)
}

enum Removal {
    Nothing,
    Delete,
    Write(String),
}

fn removal(current: &str, hooks: &UserHooks, kind: &str) -> Result<Removal, String> {
    let managed = managed(kind)?;
    let mut root = root(Some(current))?;
    let mut events = hooks_of(&root)?;
    let names: Vec<String> = events.0.iter().map(|(name, _)| name.clone()).collect();
    let mut changed = false;
    for event in names {
        // A list this host never wrote to is none of its business.
        let Ok((entries, removed)) = pruned(events.get(&event).unwrap_or("[]"), &event, &managed)
        else {
            continue;
        };
        if !removed {
            continue;
        }
        changed = true;
        if entries.is_empty() {
            events.remove(&event);
        } else {
            events.set(&event, render_list(&entries, 2))?;
        }
    }
    if !changed {
        return Ok(Removal::Nothing);
    }
    if events.0.is_empty() {
        root.remove("hooks");
    } else {
        root.set("hooks", events.render(1))?;
    }
    let only_required = root
        .0
        .iter()
        .all(|(key, _)| hooks.required.iter().any(|(name, _)| name == key));
    Ok(if hooks.own_file && only_required {
        Removal::Delete
    } else {
        Removal::Write(finish(&root, Some(current)))
    })
}

/// The file's text, `None` when there is no file.
pub(super) fn read(path: &Path) -> Result<Option<String>, String> {
    match std::fs::read_to_string(path) {
        Ok(text) => Ok(Some(text)),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(None),
        Err(error) => Err(format!("{} could not be read: {error}", path.display())),
    }
}

/// Removes this host's hooks from the file at `path`, if it has any.
pub(super) fn clear(path: &Path, hooks: &UserHooks, kind: &str) -> Result<(), String> {
    let Some(current) = read(path)? else {
        return Ok(());
    };
    let removal = removal(&current, hooks, kind)
        .map_err(|error| format!("{} was not changed: {error}", path.display()))?;
    match removal {
        Removal::Nothing => Ok(()),
        Removal::Delete => std::fs::remove_file(path)
            .map_err(|error| format!("{} could not be removed: {error}", path.display())),
        Removal::Write(next) => write(path, &next),
    }
}

/// Replaces the file in one step, keeping its permissions. A link is written
/// through, so it stays a link.
pub(super) fn write(path: &Path, text: &str) -> Result<(), String> {
    let replace = || -> std::io::Result<()> {
        let target = match std::fs::symlink_metadata(path) {
            Ok(metadata) if metadata.is_symlink() => std::fs::canonicalize(path)?,
            _ => path.to_path_buf(),
        };
        let parent = target.parent().unwrap_or(&target);
        std::fs::create_dir_all(parent)?;
        let mut file = tempfile::NamedTempFile::new_in(parent)?;
        file.write_all(text.as_bytes())?;
        file.as_file().sync_all()?;
        match std::fs::metadata(&target) {
            Ok(metadata) => std::fs::set_permissions(file.path(), metadata.permissions())?,
            Err(error) if error.kind() == ErrorKind::NotFound => {}
            Err(error) => return Err(error),
        }
        file.persist(&target).map_err(|error| error.error)?;
        Ok(())
    };
    replace().map_err(|error| format!("{} could not be written: {error}", path.display()))
}

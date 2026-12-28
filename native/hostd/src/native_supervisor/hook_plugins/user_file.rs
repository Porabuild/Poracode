//! Edits of a CLI's JSON settings. Everything this host did not write keeps its
//! text and its place, and a file it cannot read is not touched.

use std::fmt;
use std::io::{ErrorKind, Write};
use std::path::Path;

use regex::Regex;
use serde::de::{Deserialize, Deserializer, MapAccess, Visitor};
use serde_json::Value;
use serde_json::value::RawValue;

use super::{HookFile, HookLines, UserHooks};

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
                let mut members: Vec<(String, Box<RawValue>)> = Vec::new();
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

/// The file name a forwarder was staged under, by this host or an earlier one.
fn is_forwarder_name(script: &str) -> bool {
    let name = script.rsplit(['/', '\\']).next().unwrap_or(script);
    let (stem, extension) = name.split_once('.').unwrap_or((name, ""));
    match stem {
        "forward" => extension == "mjs",
        "poracode-hook" | "lightcode-hook" => {
            matches!(extension, "" | "exe" | "cmd" | "ps1" | "sh")
        }
        _ => false,
    }
}

struct Word<'a> {
    text: &'a str,
    quoted: bool,
}

/// A command split into bare and whole quoted words; `None` for anything a
/// shell would read otherwise.
fn words(command: &str) -> Option<Vec<Word<'_>>> {
    let mut words = Vec::new();
    let mut rest = command.trim();
    while let Some(first) = rest.chars().next() {
        let quoted = matches!(first, '\'' | '"');
        let (text, after) = if quoted {
            rest[1..].split_once(first)?
        } else {
            let end = rest.find(char::is_whitespace).unwrap_or(rest.len());
            let (text, after) = rest.split_at(end);
            if text.contains(['\'', '"']) {
                return None;
            }
            (text, after)
        };
        // A quote glued to more text is one longer word to a shell.
        if !after.is_empty() && !after.starts_with(char::is_whitespace) {
            return None;
        }
        words.push(Word { text, quoted });
        rest = after.trim_start();
    }
    Some(words)
}

/// A program's name without its folder or `.exe`, in lowercase.
fn program(word: &Word<'_>) -> String {
    let name = word.text.rsplit(['/', '\\']).next().unwrap_or(word.text);
    let name = name.to_ascii_lowercase();
    name.strip_suffix(".exe").map(str::to_owned).unwrap_or(name)
}

/// The words after the launcher the app may put before a script.
fn after_launcher<'a, 'b>(words: &'a [Word<'b>]) -> &'a [Word<'b>] {
    const CMD: [&str; 5] = ["cmd.exe", "/d", "/s", "/c", "call"];
    const POWERSHELL: [&str; 4] = ["-noprofile", "-executionpolicy", "bypass", "-file"];
    let spelled = |words: &[Word<'_>], expected: &[&str]| {
        words.len() > expected.len()
            && words
                .iter()
                .zip(expected)
                .all(|(word, expected)| !word.quoted && word.text.eq_ignore_ascii_case(expected))
    };
    let skip = match words {
        _ if spelled(words, &["&"]) => 1,
        _ if spelled(words, &CMD) => CMD.len(),
        [shell, rest @ ..]
            if matches!(program(shell).as_str(), "pwsh" | "powershell")
                && spelled(rest, &POWERSHELL) =>
        {
            1 + POWERSHELL.len()
        }
        [node, script, ..] if program(node) == "node" && script.text.ends_with("forward.mjs") => 1,
        _ => 0,
    };
    &words[skip..]
}

/// The forwarder a command runs, when the whole command is one the app writes:
/// a launcher it knows, the script and at most the event name. A command with
/// anything else in it is the user's.
fn forwarder_path<'a>(command: &'a str, managed: &Regex) -> Option<&'a str> {
    let words = words(command)?;
    let (script, event) = after_launcher(&words).split_first()?;
    let plain = |word: &Word<'_>| {
        !word.quoted
            && word
                .text
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.'))
    };
    (event.len() <= 1
        && event.iter().all(plain)
        && managed.is_match(script.text)
        && is_forwarder_name(script.text))
    .then_some(script.text)
}

/// Only a definite "not found" on a volume that is there counts: an
/// unreachable or unreadable path may still hold the script.
fn is_gone(script: &str) -> bool {
    let missing = |path: &Path| {
        path.is_absolute()
            && path.ancestors().last().is_some_and(Path::exists)
            && matches!(std::fs::metadata(path), Err(error) if error.kind() == ErrorKind::NotFound)
    };
    // A command written as a JSON string literal doubles its backslashes.
    missing(Path::new(script)) && missing(Path::new(&script.replace(r"\\", r"\")))
}

/// Whether `hook` has at least one command field and every one satisfies `predicate`.
fn all_hook_commands(hook: &Value, mut predicate: impl FnMut(&str) -> bool) -> bool {
    let mut commands = ["command", "bash", "powershell"]
        .into_iter()
        .filter_map(|key| hook[key].as_str())
        .peekable();
    commands.peek().is_some() && commands.all(&mut predicate)
}

/// Whether every command of `hook` runs a forwarder that is no longer there.
fn forwarder_is_gone(hook: &Value, managed: &Regex) -> bool {
    all_hook_commands(hook, |command| {
        forwarder_path(command, managed).is_some_and(is_gone)
    })
}

/// Whether `script` is an absolute path to a retired pre-rebrand Lightcode
/// plugin script (`.../plugins/lightcode/scripts/on-*.mjs`). Unlike
/// `agent-plugins/` forwarders, no current channel writes or refreshes these
/// scripts, so leftover entries are cleared even when the old `.mjs` files
/// remain on disk.
fn is_retired_lightcode_script(script: &str) -> bool {
    if !Path::new(script).is_absolute() {
        return false;
    }
    let mut parts = script
        .split(['/', '\\'])
        .filter(|segment| !segment.is_empty())
        .rev();
    let (Some(file), Some("scripts"), Some("lightcode"), Some("plugins")) =
        (parts.next(), parts.next(), parts.next(), parts.next())
    else {
        return false;
    };
    file.strip_prefix("on-")
        .and_then(|rest| rest.strip_suffix(".mjs"))
        .is_some_and(|stem| {
            !stem.is_empty()
                && stem
                    .chars()
                    .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
        })
}

/// Whether `command` runs only a retired Lightcode plugin script via `node`.
fn is_retired_lightcode_command(command: &str) -> bool {
    matches!(
        words(command).as_deref(),
        Some([node, script]) if program(node) == "node" && is_retired_lightcode_script(script.text)
    )
}

/// Whether every command of `hook` runs a retired Lightcode plugin script.
fn is_retired_lightcode_hook(hook: &Value) -> bool {
    all_hook_commands(hook, is_retired_lightcode_command)
}

/// Picks the hooks an edit takes out.
type Unwanted<'a> = &'a dyn Fn(&Value) -> bool;

/// `entry` without the unwanted hooks: `None` when nothing else was in it,
/// else its text, unchanged when it held none of them.
fn without(entry: &str, unwanted: Unwanted<'_>, depth: usize) -> Result<Option<String>, String> {
    let value: Value = serde_json::from_str(entry).map_err(|error| error.to_string())?;
    let Some(nested) = value["hooks"].as_array() else {
        return Ok((!unwanted(&value)).then(|| entry.to_owned()));
    };
    if !nested.iter().any(unwanted) {
        return Ok(Some(entry.to_owned()));
    }
    let mut members = Members::parse(entry, "A hook entry")?;
    let mut kept = Vec::new();
    for hook in list(members.get("hooks").unwrap_or("[]"), "A hook entry")? {
        let value: Value = serde_json::from_str(hook.get()).map_err(|error| error.to_string())?;
        if !unwanted(&value) {
            kept.push(hook.get().to_owned());
        }
    }
    if kept.is_empty() {
        return Ok(None);
    }
    members.set("hooks", render_list(&kept, depth + 1))?;
    Ok(Some(members.render(depth)))
}

/// The entries of one event without the unwanted hooks, and whether any were
/// removed.
fn pruned(text: &str, event: &str, unwanted: Unwanted<'_>) -> Result<(Vec<String>, bool), String> {
    let mut kept = Vec::new();
    let mut removed = false;
    for entry in list(text, &format!("hooks.{event}"))? {
        match without(entry.get(), unwanted, 3)? {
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
    let ours = |hook: &Value| runs_forwarder(hook, &managed);
    let mut root = root(current)?;
    for (key, value) in hooks.file.required {
        if root.get(key).is_none() {
            root.set(key, value.to_string())?;
        }
    }
    let mut events = hooks_of(&root)?;
    for event in hooks.events {
        let (mut entries, _) = pruned(events.get(event).unwrap_or("[]"), event, &ours)?;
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
        let ours = |hook: &Value| runs_forwarder(hook, &managed);
        let events = hooks_of(&root(Some(text))?)?;
        for event in hooks.events {
            let (_, found) = pruned(events.get(event).unwrap_or("[]"), event, &ours)?;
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

fn removal(current: &str, file: &HookFile, unwanted: Unwanted<'_>) -> Result<Removal, String> {
    let mut root = root(Some(current))?;
    let mut events = hooks_of(&root)?;
    let names: Vec<String> = events.0.iter().map(|(name, _)| name.clone()).collect();
    let mut changed = false;
    for event in names {
        // A list this host never wrote to is none of its business.
        let Ok((entries, removed)) = pruned(events.get(&event).unwrap_or("[]"), &event, unwanted)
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
    let emptied = events.0.is_empty();
    if emptied && !file.keep_empty_hooks {
        root.remove("hooks");
    } else {
        root.set("hooks", events.render(1))?;
    }
    let nothing_else = root.0.iter().all(|(key, _)| {
        (emptied && key == "hooks") || file.required.iter().any(|(name, _)| name == key)
    });
    Ok(if file.own_file && nothing_else {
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

/// Takes the unwanted hooks out of the file at `path`; `true` when it changed.
fn take_out(path: &Path, file: &HookFile, unwanted: Unwanted<'_>) -> Result<bool, String> {
    let Some(current) = read(path)? else {
        return Ok(false);
    };
    let removal = removal(&current, file, unwanted)
        .map_err(|error| format!("{} was not changed: {error}", path.display()))?;
    match removal {
        Removal::Nothing => return Ok(false),
        Removal::Delete => std::fs::remove_file(path)
            .map_err(|error| format!("{} could not be removed: {error}", path.display()))?,
        Removal::Write(next) => write(path, &next)?,
    }
    Ok(true)
}

/// Removes this host's hooks from the file at `path`, if it has any.
pub(super) fn clear(path: &Path, file: &HookFile, kind: &str) -> Result<(), String> {
    let managed = managed(kind)?;
    take_out(path, file, &|hook| {
        runs_forwarder(hook, &managed) || is_retired_lightcode_hook(hook)
    })
    .map(|_| ())
}

/// Removes the app's hooks whose forwarder no longer exists, as well as retired
/// Lightcode plugin script entries, and no others.
pub(super) fn repair(path: &Path, file: &HookFile, kind: &str) -> Result<bool, String> {
    let managed = managed(kind)?;
    take_out(path, file, &|hook| {
        forwarder_is_gone(hook, &managed) || is_retired_lightcode_hook(hook)
    })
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

use super::{Projection, check_text};
use serde_json::{Value, json};
use std::sync::LazyLock;
mod files;
mod powershell;

pub(super) fn heading(payload: &Value) -> Projection {
    let command = actions(&payload["actions"]).unwrap_or_else(|| {
        let raw = payload["command"]
            .as_str()
            .filter(|s| !s.is_empty())
            .or_else(|| payload["args"]["command"].as_str())
            .unwrap_or_default();
        let cmd = extract(raw);
        interpret(&cmd)
    });
    let title = &command["title"];
    for field in [
        &title["text"],
        &title["query"],
        &title["scope"],
        &command["path"]["path"],
    ] {
        if let Some(s) = field.as_str() {
            check_text(s, 4096)?;
        }
    }
    if let Some(lines) = title["lines"].as_str() {
        check_text(lines, 512)?;
    }
    let failed =
        payload["status"] == "error" || payload["exitCode"].as_f64().is_some_and(|x| x != 0.);
    let mut header = json!({"command":command,"failed":failed});
    if payload["durationMs"].as_f64().is_some_and(|x| x >= 0.) {
        header["durationMs"] = payload["durationMs"].clone();
    }
    Ok(json!({"header":header}))
}

fn basename(s: &str) -> &str {
    s.rsplit(['/', '\\']).next().unwrap_or(s)
}
fn scope(s: &str) -> &str {
    if pattern!(r"^(?:[a-zA-Z]:[\\/]|/|\\\\|~)").is_match(s) {
        basename(s)
    } else {
        s
    }
}
fn truncate(s: &str, max: usize) -> String {
    if s.encode_utf16().count() <= max {
        return s.to_owned();
    }
    let mut available = max - 1;
    let mut out: String = s
        .chars()
        .take_while(|c| {
            if available < c.len_utf16() {
                return false;
            }
            available -= c.len_utf16();
            true
        })
        .collect();
    out.push('…');
    out
}
fn label(kind: &str, key: &str, text: &str) -> Value {
    json!({"kind":kind,"title":{"kind":"label","label":key,"text":text}})
}
fn view(text: &str, path: Option<&str>, lines: Option<&str>, file: Option<bool>) -> Value {
    let mut v = json!({"kind":"view","title":{"kind":"view","text":text}});
    if let Some(path) = path {
        v["path"] = json!({"path":path});
    }
    if let Some(file) = file {
        v["path"]["filePath"] = json!(file);
    }
    if let Some(lines) = lines {
        v["title"]["lines"] = json!(lines);
    }
    v
}
fn search(query: &str, path: Option<&str>, extra: usize) -> Value {
    let mut v = json!({"kind":"search","title":{"kind":"search","query":query}});
    if let Some(path) = path {
        v["title"]["scope"] = json!(scope(path));
    }
    if extra > 0 {
        v["title"]["additionalPatterns"] = json!(extra);
    }
    v
}

fn read_label(a: &Value) -> Option<&str> {
    a["name"]
        .as_str()
        .or_else(|| a["path"].as_str().map(basename))
        .filter(|s| !s.is_empty())
}
fn actions(value: &Value) -> Option<Value> {
    let list = value.as_array()?;
    let first = list.first()?;
    if list.iter().any(|a| {
        !matches!(a["kind"].as_str(), Some("read" | "list" | "search"))
            || ["name", "path", "query"]
                .iter()
                .any(|k| a.get(k).is_some_and(|v| !v.is_string()))
    }) {
        return None;
    }
    if list.len() > 1 && list.iter().all(|a| a["kind"] == "read") {
        let names = list
            .iter()
            .filter_map(read_label)
            .collect::<Vec<_>>()
            .join(", ");
        let text = truncate(&names.split_whitespace().collect::<Vec<_>>().join(" "), 120);
        return (!text.is_empty()).then(|| view(&text, None, None, None));
    }
    let path = first["path"].as_str().filter(|s| !s.is_empty());
    let mut intent = match first["kind"].as_str()? {
        "read" => view(
            read_label(first)?,
            path,
            None,
            path.map(|s| !s.contains('$')),
        ),
        "list" => label("list", "list", first["path"].as_str().unwrap_or(".")),
        _ => match first["query"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            Some(query) => search(query, path, 0),
            None => label("search", "search", scope(path?)),
        },
    };
    if list.len() > 1 {
        intent.as_object_mut()?.remove("path");
        if list.iter().any(|a| a["kind"] == "search") {
            intent["kind"] = json!("search");
        }
        intent["additionalActions"] = json!(list.len() - 1);
    }
    Some(intent)
}

fn extract(raw: &str) -> String {
    let command = raw.trim().replace("\r\n", "\n");
    if command.is_empty() {
        return "(command)".into();
    }
    let mut s = command.as_str();
    for _ in 0..4 {
        let stripped =
            pattern!(r#"(?i)^cd\s+(?:"[^"]*"|'[^']*'|[^&;]+?)\s*(?:&&|;)\s*"#).replace(s, "");
        if stripped.len() == s.len() {
            break;
        }
        s = &s[s.len() - stripped.len()..];
    }
    let unwrapped = if let Some(m) = pattern!(r"(?i)-command\s+'((?:''|[^'])*)'").captures(s) {
        if s[m.get(0).map_or(s.len(), |part| part.end())..].starts_with(['\'', '"']) {
            files::words(s)
                .windows(2)
                .find(|pair| pair[0].eq_ignore_ascii_case("-command"))
                .map_or_else(|| m[1].replace("''", "'"), |pair| pair[1].clone())
        } else {
            m[1].replace("''", "'")
        }
    } else if let Some(m) = pattern!(r#"(?i)-command\s+"((?:\\.|[^"\\])*)""#).captures(s) {
        pattern!(r#"\\([$`"\\])"#)
            .replace_all(&m[1], "$1")
            .into_owned()
    } else if let Some(m) = pattern!(r"(?i)(?:^|[\s;])-[a-z]*c\s+'((?:\\.|[^'])*)'").captures(s) {
        m[1].replace("\\'", "'")
    } else if let Some(m) = pattern!(r#"(?i)(?:^|[\s;])-[a-z]*c\s+"((?:\\.|[^"\\])*)""#).captures(s)
    {
        m[1].replace("\\\"", "\"")
    } else {
        let tail = pattern!(r"\s+&&\s+").split(s).last().unwrap_or(s);
        if pattern!(r#"(?i)^"[^"]+\.(exe|bat|cmd)""#).is_match(tail) {
            s
        } else {
            tail
        }
        .to_owned()
    };
    unwrapped.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn interpret(cmd: &str) -> Value {
    if let Some(intent) = powershell::read(cmd) {
        return intent;
    }
    if let Some(m) = pattern!(r"(?i)^type\s+(.+)$").captures(cmd) {
        let path = m[1].trim_matches(['\'', '"']);
        return view(basename(path), Some(path), None, Some(true));
    }
    if let Some(file) = files::interpret(cmd) {
        return file;
    }
    if let Some(m) = pattern!(r"(?i)^(pnpm|npm|yarn)\s+(.+)$").captures(cmd) {
        let pm = m[1].to_ascii_lowercase();
        let rest = &m[2];
        let mut words = rest.split_whitespace();
        let first = words.next().unwrap_or_default().to_ascii_lowercase();
        if first == "run"
            && let Some(script) = words.next()
        {
            let script = script.replace(['\'', '"', ','], "");
            let text = format!("{pm} run {script}");
            return if matches!(
                script.as_str(),
                "lint" | "typecheck" | "typecheck:compat" | "test" | "fmt" | "format" | "fmt:check"
            ) {
                label("check", "check", &text)
            } else {
                label("command", "run", &text)
            };
        }
        let sub = rest
            .split_whitespace()
            .find(|w| !w.starts_with('-'))
            .unwrap_or_default()
            .to_ascii_lowercase();
        let text = format!("{pm} {sub}");
        if matches!(first.as_str(), "--version" | "-v") {
            return label("package", "package-manager", &format!("{pm} {first}"));
        }
        match sub.as_str() {
            "add" | "install" => return label("install", "install-packages", &text),
            "list" | "ls" => return label("list", "list-packages", &text),
            "version" => return label("package", "package-manager", &text),
            "config" => {
                return label(
                    "package",
                    "package-config",
                    &words
                        .find(|w| !w.starts_with('-'))
                        .map_or(pm.clone(), |action| format!("{pm} config {action}")),
                );
            }
            "exec" if pm != "yarn" && first == "exec" && rest.len() > 5 => {
                if pattern!(r"(?i)^oxfmt\b").is_match(&rest[5..]) {
                    return json!({"kind":"command","title":{"kind":"label","label":"format-files"}});
                }
                return label("command", "run", &truncate(&rest[5..], 72));
            }
            _ => {}
        }
    }
    if pattern!(r"(?i)^git\s").is_match(cmd) {
        return label("git", "git", &truncate(cmd, 72));
    }
    label("command", "run", &truncate(cmd, 120))
}

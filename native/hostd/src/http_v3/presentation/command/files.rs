use super::{basename, label, powershell, search, view};
use serde_json::Value;
use std::sync::LazyLock;

pub(super) fn words(s: &str) -> Vec<String> {
    let mut parts = Vec::new();
    let mut quote = None;
    let mut word = String::new();
    let mut chars = s.chars();
    while let Some(c) = chars.next() {
        if c == '\\' && quote != Some('\'') {
            if let Some(next) = chars.next() {
                word.push(next);
            }
        } else if quote == Some(c) {
            quote = None;
        } else if quote.is_some() {
            word.push(c);
        } else if matches!(c, '\'' | '"') {
            quote = Some(c);
        } else if c.is_whitespace() || c == '|' || c == ';' {
            if !word.is_empty() {
                parts.push(std::mem::take(&mut word));
            }
            if c == ';' {
                break;
            }
            if c == '|' {
                parts.push("|".into());
            }
        } else {
            word.push(c);
        }
    }
    if !word.is_empty() {
        parts.push(word);
    }
    parts
}

fn exe(words: &[String]) -> String {
    words
        .first()
        .map(|s| basename(s).to_ascii_lowercase())
        .unwrap_or_default()
}

pub(super) fn interpret(cmd: &str) -> Option<Value> {
    let tokens = words(cmd);
    let mut pipes = tokens.split(|s| s == "|").filter(|p| !p.is_empty());
    let first = pipes.next()?;
    let executable = exe(first);
    let args = &first[1..];
    match executable.as_str() {
        "sed" | "gsed" => sed(args, None),
        "head" | "ghead" if pipes.next().is_none() => head(args, None),
        "cat" | "nl" => {
            let mut args = args.iter();
            let path = loop {
                let w = args.next()?;
                if w == "--" {
                    break args.next()?;
                }
                if executable=="nl" && pattern!(r"^(-[bdfhilnsvw]|--(body-numbering|section-delimiter|footer-numbering|header-numbering|line-increment|join-blank-lines|number-format|number-separator|starting-line-number|number-width))$").is_match(w) {args.next();continue;}
                if !w.starts_with('-') && !pattern!(r"^\d*>").is_match(w) {
                    break w;
                }
            };
            let mut stages = pipes.peekable();
            let mut direct = true;
            while let Some(stage) = stages.next() {
                match exe(stage).as_str() {
                    "sed" | "gsed" => return sed(&stage[1..], Some(path)),
                    "head" | "ghead" if direct && stages.peek().is_none() => {
                        return head(&stage[1..], Some(path));
                    }
                    _ => direct = false,
                }
            }
            None
        }
        "ls" | "dir" if !args.is_empty() => Some(label(
            "list",
            "list",
            args.iter()
                .find(|s| !s.starts_with('-'))
                .map_or(".", String::as_str),
        )),
        "find" | "gfind" => {
            let mut paths = Vec::new();
            let mut query = None;
            let mut args = args.iter();
            while let Some(w) = args.next() {
                match w.as_str() {
                    "-name" | "-iname" | "-path" | "-regex" => query = args.next(),
                    "-maxdepth" | "-mindepth" | "-type" | "-perm" | "-mtime" | "-size" => {
                        args.next();
                    }
                    "(" | ")" => {}
                    _ if !w.starts_with(['-', '!']) => paths.push(w.as_str()),
                    _ => {}
                }
            }
            if paths.is_empty() {
                return None;
            }
            Some(query.map_or_else(
                || label("search", "search", &paths.join(" ")),
                |q| search(q, None, 0),
            ))
        }
        "rg" | "ripgrep" | "grep" | "egrep" | "fgrep" | "ggrep" | "rgrep" => {
            grep(args, matches!(executable.as_str(), "rg" | "ripgrep"), cmd)
        }
        _ => None,
    }
}

fn sed(args: &[String], piped: Option<&str>) -> Option<Value> {
    let mut operands = args.iter().filter(|w| !w.starts_with('-'));
    let range = pattern!(r"^([0-9]+)(?:,([0-9]+))?p$").captures(operands.next()?.trim())?;
    let path = piped.or_else(|| operands.next().map(String::as_str))?;
    let lines = range.get(2).map_or_else(
        || range[1].to_owned(),
        |end| format!("{}-{}", &range[1], end.as_str()),
    );
    Some(view(path, Some(path), Some(&lines), None))
}

fn head(args: &[String], piped: Option<&str>) -> Option<Value> {
    let mut args = args.iter();
    let mut count = 10u64;
    let mut path = piped;
    while let Some(w) = args.next() {
        if w == "--" {
            path = path.or_else(|| args.next().map(String::as_str));
            break;
        }
        if matches!(w.as_str(), "-n" | "--lines") {
            count = args.next()?.parse().ok()?;
        } else if let Some(m) = pattern!(r"^(?:-n?|--lines=)([0-9]+)$").captures(w) {
            count = m[1].parse().ok()?;
        } else if w.starts_with("-c") || w == "--bytes" || w.starts_with("--bytes=") {
            return None;
        } else if !w.starts_with('-') && !pattern!(r"^\d*>").is_match(w) {
            path.get_or_insert(w);
        }
    }
    let path = path?;
    if count == 0 {
        return None;
    }
    let lines = if count == 1 {
        "1".to_owned()
    } else {
        format!("1-{count}")
    };
    Some(view(path, Some(path), Some(&lines), None))
}

fn grep(args: &[String], ripgrep: bool, cmd: &str) -> Option<Value> {
    let mut patterns = Vec::new();
    let mut paths = Vec::new();
    let mut args = args.iter().map(String::as_str);
    while let Some(w) = args.next() {
        match w {
            "--" => {
                if patterns.is_empty() {
                    patterns.push(args.next()?);
                } else {
                    paths.extend(args);
                }
                break;
            }
            "-e" | "--regexp" | "-f" | "--file" => patterns.push(args.next()?),
            _ if w.starts_with("--regexp=") || w.starts_with("--file=") => {
                patterns.push(w.split_once('=')?.1)
            }
            "-A" | "-B" | "-C" | "-m" | "-d" | "--context" | "--after-context"
            | "--before-context" | "--max-count" | "--color" => {
                args.next();
            }
            _ if ripgrep
                && matches!(
                    w,
                    "-j" | "-M"
                        | "-t"
                        | "-T"
                        | "-g"
                        | "-E"
                        | "-r"
                        | "--threads"
                        | "--max-columns"
                        | "--type"
                        | "--type-not"
                        | "--glob"
                        | "--iglob"
                        | "--encoding"
                        | "--max-depth"
                        | "--max-filesize"
                        | "--sort"
                        | "--sortr"
                        | "--colors"
                        | "--context-separator"
                        | "--field-match-separator"
                        | "--path-separator"
                        | "--replace"
                        | "--pre"
                        | "--pre-glob"
                        | "--type-add"
                        | "--ignore-file"
                        | "--engine"
                ) =>
            {
                args.next();
            }
            _ if !ripgrep
                && matches!(
                    w,
                    "-D" | "--include"
                        | "--exclude"
                        | "--exclude-dir"
                        | "--label"
                        | "--directories"
                        | "--devices"
                ) =>
            {
                args.next();
            }
            _ if w.starts_with('-') => {}
            _ if patterns.is_empty() => patterns.push(w),
            _ => paths.push(w),
        }
    }
    let query = *patterns.first()?;
    if let [path] = paths.as_slice()
        && query.trim_start_matches('\'') == "^"
    {
        return Some(powershell::file(path, powershell::window(cmd)));
    }
    let scope = match paths.as_slice() {
        [p] if *p != "." => Some(*p),
        _ => None,
    };
    Some(search(query, scope, patterns.len() - 1))
}

//! Recognizes the shell commands and forge tool calls that change a source
//! host. Some source hosts have no CLI, so `git push` is their only signal.

use std::collections::{HashMap, VecDeque};

use serde_json::Value;

/// Shells wrapping shells beyond this depth are not looked into.
const MAX_WRAPPER_DEPTH: usize = 8;

/// One forge-changing operation.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct Activity {
    pub(super) action: &'static str,
    /// The head branch the command named (`--head`, `-s`, ...).
    pub(super) branch: Option<String>,
}

fn activity(action: &'static str, branch: Option<&str>) -> Activity {
    Activity {
        action,
        branch: branch
            .filter(|branch| !branch.is_empty())
            .map(str::to_owned),
    }
}

/// Every forge-changing operation in an agent's shell command.
pub(super) fn classify_command(command: &str) -> Vec<Activity> {
    classify_script(command, 0)
}

fn classify_script(command: &str, depth: usize) -> Vec<Activity> {
    tokenize(command)
        .iter()
        .flat_map(|words| classify_statement(words, depth))
        .collect()
}

struct Heredoc {
    delimiter: Vec<char>,
    strip_tabs: bool,
}

/// The delimiter word after `<<`, and where it ends.
fn read_heredoc(chars: &[char], start: usize) -> Option<(Heredoc, usize)> {
    let mut at = start;
    let strip_tabs = chars.get(at) == Some(&'-');
    at += usize::from(strip_tabs);
    while matches!(chars.get(at), Some(' ' | '\t')) {
        at += 1;
    }
    let mut delimiter = Vec::new();
    if let Some(&quote @ ('\'' | '"')) = chars.get(at) {
        at += 1;
        while let Some(&c) = chars.get(at).filter(|c| **c != quote) {
            delimiter.push(c);
            at += 1;
        }
        chars.get(at)?;
        at += 1;
    } else {
        while let Some(&c) = chars.get(at) {
            match c {
                ' ' | '\t' | '\n' | '\r' | '&' | '|' | ';' | '<' | '>' => break,
                '\\' => {
                    delimiter.extend(chars.get(at + 1));
                    at += if chars.get(at + 1).is_some() { 2 } else { 1 };
                }
                '\'' | '"' => {
                    at += 1;
                    while let Some(&inner) = chars.get(at).filter(|inner| **inner != c) {
                        delimiter.push(inner);
                        at += 1;
                    }
                    at += usize::from(chars.get(at) == Some(&c));
                }
                _ => {
                    delimiter.push(c);
                    at += 1;
                }
            }
        }
    }
    (!delimiter.is_empty()).then_some((
        Heredoc {
            delimiter,
            strip_tabs,
        },
        at,
    ))
}

/// Where the command resumes after the bodies that follow the line ending at
/// `newline`.
fn skip_heredoc_bodies(chars: &[char], newline: usize, pending: &mut VecDeque<Heredoc>) -> usize {
    let mut cursor = newline + 1;
    while let Some(heredoc) = pending.front() {
        let rest = chars.get(cursor..).unwrap_or_default();
        let end = rest.iter().position(|c| *c == '\n');
        let mut line = &rest[..end.unwrap_or(rest.len())];
        if let [head @ .., '\r'] = line {
            line = head;
        }
        if heredoc.strip_tabs {
            while let ['\t', tail @ ..] = line {
                line = tail;
            }
        }
        let closed = line == heredoc.delimiter.as_slice();
        let Some(end) = end else {
            pending.clear();
            return chars.len();
        };
        cursor += end + 1;
        if closed {
            pending.pop_front();
        }
    }
    cursor
}

/// An arithmetic expansion, whose operators must not split the command.
fn read_arithmetic(chars: &[char], start: usize, word: &mut String) -> usize {
    let mut at = start;
    if chars.get(at) == Some(&'$') {
        word.push('$');
        at += 1;
    }
    word.push_str("((");
    at += 2;
    let mut depth = 0usize;
    while let Some(&c) = chars.get(at) {
        match c {
            '(' => depth += 1,
            ')' if depth == 0 && chars.get(at + 1) == Some(&')') => {
                word.push_str("))");
                return at + 2;
            }
            ')' => depth = depth.saturating_sub(1),
            _ => {}
        }
        word.push(c);
        at += 1;
    }
    at
}

#[derive(Default)]
struct Words {
    statements: Vec<Vec<String>>,
    words: Vec<String>,
    word: String,
    started: bool,
}

impl Words {
    fn push(&mut self, c: char) {
        self.word.push(c);
        self.started = true;
    }

    fn end_word(&mut self) {
        if std::mem::take(&mut self.started) {
            self.words.push(std::mem::take(&mut self.word));
        }
    }

    fn end_statement(&mut self) {
        self.end_word();
        if !self.words.is_empty() {
            self.statements.push(std::mem::take(&mut self.words));
        }
    }
}

/// Split a command into statements, then each statement into unquoted words.
fn tokenize(command: &str) -> Vec<Vec<String>> {
    let chars: Vec<char> = command.chars().collect();
    let mut out = Words::default();
    let mut heredocs = VecDeque::new();
    let mut quote = None;
    let mut at = 0;
    while let Some(&c) = chars.get(at) {
        let next = chars.get(at + 1).copied();
        let mut end = at + 1;
        match (quote, c) {
            (Some('\''), '\'') | (Some('"'), '"') => quote = None,
            (Some('"'), '\\') if matches!(next, Some('"' | '\\')) => {
                out.word.extend(next);
                end += 1;
            }
            (Some(_), _) => out.word.push(c),
            (None, '$') if next == Some('(') && chars.get(at + 2) == Some(&'(') => {
                end = read_arithmetic(&chars, at, &mut out.word);
                out.started = true;
            }
            (None, '(') if next == Some('(') && !out.started => {
                end = read_arithmetic(&chars, at, &mut out.word);
                out.started = true;
            }
            (None, '#') if !out.started => {
                let Some(newline) = chars[at..].iter().position(|c| *c == '\n') else {
                    break;
                };
                end = at + newline;
            }
            (None, '<') if next == Some('<') && chars.get(at + 2) == Some(&'<') => {
                out.word.push_str("<<<");
                out.started = true;
                end = at + 3;
            }
            (None, '<') if next == Some('<') => {
                if let Some((heredoc, after)) = read_heredoc(&chars, at + 2) {
                    heredocs.push_back(heredoc);
                    end = after;
                } else {
                    out.push(c);
                }
            }
            (None, '\\') => match next {
                Some('\n') => end += 1,
                Some('\r') if chars.get(at + 2) == Some(&'\n') => end += 2,
                Some(
                    escaped @ (' ' | '\t' | '\'' | '"' | '\\' | '&' | '|' | ';' | '$' | '`' | '('
                    | ')' | '<' | '>'),
                ) => {
                    out.push(escaped);
                    end += 1;
                }
                // A Windows path separator.
                _ => out.push(c),
            },
            (None, '\'' | '"') => {
                quote = Some(c);
                out.started = true;
            }
            (None, '&' | '|') => {
                out.end_statement();
                end += usize::from(next == Some(c));
            }
            (None, ';') => out.end_statement(),
            (None, '\n') => {
                out.end_statement();
                end = skip_heredoc_bodies(&chars, at, &mut heredocs);
            }
            (None, '\r') => {
                out.end_statement();
                if next == Some('\n') {
                    end = skip_heredoc_bodies(&chars, at + 1, &mut heredocs);
                }
            }
            (None, ' ' | '\t') => out.end_word(),
            (None, _) => out.push(c),
        }
        at = end;
    }
    out.end_statement();
    out.statements
}

fn is_env_assignment(word: &str) -> bool {
    word.split_once('=').is_some_and(|(name, _)| {
        name.starts_with(|c: char| c.is_ascii_alphabetic() || c == '_')
            && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
    })
}

/// Drop env assignments and wrapper commands in front of the real executable.
fn strip_command_prefix(mut words: &[String]) -> &[String] {
    while let [word, rest @ ..] = words {
        if word == "env" {
            words = rest;
            while let [next, rest @ ..] = words
                && (is_env_assignment(next) || next.starts_with('-'))
            {
                words = rest;
            }
        } else if is_env_assignment(word)
            || matches!(
                word.as_str(),
                "command" | "time" | "sudo" | "nohup" | "exec"
            )
        {
            words = rest;
        } else {
            break;
        }
    }
    words
}

fn executable_name(word: &str) -> String {
    let base = word.rsplit(['\\', '/']).next().unwrap_or_default();
    let base = base.to_lowercase();
    [".exe", ".cmd", ".bat"]
        .iter()
        .find_map(|suffix| base.strip_suffix(suffix))
        .unwrap_or(&base)
        .to_owned()
}

/// The script a shell was asked to run; `None` when `executable` is no shell.
fn wrapped_script(executable: &str, args: &[String]) -> Option<Option<String>> {
    let after = |is_flag: &dyn Fn(&str) -> bool| {
        let at = args.iter().position(|arg| is_flag(arg))?;
        args.get(at + 1).cloned()
    };
    Some(match executable {
        "bash" | "sh" | "zsh" | "dash" | "ksh" | "fish" => after(&|arg| {
            arg.strip_prefix('-').is_some_and(|flags| {
                flags.ends_with('c') && flags.chars().all(|c| c.is_ascii_alphabetic())
            })
        }),
        "pwsh" | "powershell" => {
            after(&|arg| arg.eq_ignore_ascii_case("-c") || arg.eq_ignore_ascii_case("-command"))
        }
        "cmd" => args
            .iter()
            .position(|arg| arg.eq_ignore_ascii_case("/c") || arg.eq_ignore_ascii_case("/k"))
            .map(|at| args[at + 1..].join(" ")),
        _ => return None,
    })
}

fn classify_statement(words: &[String], depth: usize) -> Vec<Activity> {
    let [executable, args @ ..] = strip_command_prefix(words) else {
        return Vec::new();
    };
    let executable = executable_name(executable);
    if let Some(script) = wrapped_script(&executable, args) {
        return script
            .filter(|_| depth < MAX_WRAPPER_DEPTH)
            .map_or_else(Vec::new, |script| classify_script(&script, depth + 1));
    }
    let args: Vec<&str> = args.iter().map(String::as_str).collect();
    if args
        .iter()
        .any(|arg| matches!(*arg, "--help" | "-h" | "--dry-run"))
    {
        return Vec::new();
    }
    let found = match executable.as_str() {
        "git" => classify_git(&args),
        "gh" => classify_gh(&args),
        "glab" => classify_glab(&args),
        "tea" => classify_tea(&args),
        "fj" => classify_fj(&args),
        "berg" => classify_berg(&args),
        "az" => classify_az(&args),
        _ => None,
    };
    found.into_iter().collect()
}

/// Positionals and flag values, skipping the values of value-taking flags.
fn scan_args<'a>(
    args: &[&'a str],
    value_flags: &[&str],
) -> (Vec<&'a str>, HashMap<&'a str, &'a str>) {
    let mut positionals = Vec::new();
    let mut values = HashMap::new();
    let mut args = args.iter().copied();
    while let Some(word) = args.next() {
        if word.starts_with("--")
            && let Some((flag, value)) = word.split_once('=')
            && flag.len() > 2
        {
            values.insert(flag, value);
        } else if value_flags.contains(&word) {
            if let Some(value) = args.next() {
                values.insert(word, value);
            }
        } else if !word.starts_with('-') {
            positionals.push(word);
        }
    }
    (positionals, values)
}

fn flag_value<'a>(values: &HashMap<&str, &'a str>, names: &[&str]) -> Option<&'a str> {
    names.iter().find_map(|name| values.get(name).copied())
}

/// A flag's value, as `--flag value` or `--flag=value`.
fn find_flag_value<'a>(args: &[&'a str], names: &[&str]) -> Option<&'a str> {
    for (at, word) in args.iter().enumerate() {
        for name in names {
            if word == name {
                return args.get(at + 1).copied();
            }
            if let Some(value) = word
                .strip_prefix(name)
                .and_then(|rest| rest.strip_prefix('='))
            {
                return Some(value);
            }
        }
    }
    None
}

/// Head values may be `<owner>:<branch>`.
fn strip_owner(branch: &str) -> &str {
    branch.rsplit(':').next().unwrap_or(branch)
}

/// A bare positional that names a pull request, never a branch.
fn is_pr_reference(word: &str) -> bool {
    let number = word.strip_prefix(['#', '!']).unwrap_or(word);
    word.contains("://") || (!number.is_empty() && number.bytes().all(|b| b.is_ascii_digit()))
}

/// Drop `gh`'s and `glab`'s global `-R`/`--repo`, wherever it is.
fn strip_repo_flag<'a>(args: &[&'a str]) -> Vec<&'a str> {
    let mut kept = Vec::new();
    let mut args = args.iter().copied();
    while let Some(word) = args.next() {
        if word == "-R" || word == "--repo" {
            args.next();
        } else if !word.starts_with("--repo=") {
            kept.push(word);
        }
    }
    kept
}

fn classify_git(args: &[&str]) -> Option<Activity> {
    let mut at = 0;
    while let Some(&word) = args.get(at) {
        if matches!(
            word,
            "-C" | "-c" | "--git-dir" | "--work-tree" | "--namespace"
        ) {
            at += 2;
        } else if matches!(
            word,
            "--no-pager" | "-P" | "--bare" | "--no-replace-objects"
        ) || (word.starts_with("--") && word.contains('='))
        {
            at += 1;
        } else {
            break;
        }
    }
    let [command, rest @ ..] = args.get(at..)? else {
        return None;
    };
    (*command == "push" && !rest.contains(&"-n")).then(|| activity("push", None))
}

const GH_VALUE_FLAGS: &[&str] = &[
    "-t",
    "--title",
    "-b",
    "--body",
    "-F",
    "--body-file",
    "-B",
    "--base",
    "-H",
    "--head",
    "-a",
    "--assignee",
    "-l",
    "--label",
    "-m",
    "--milestone",
    "-p",
    "--project",
    "-r",
    "--reviewer",
    "-T",
    "--template",
    "--subject",
    "--match-head-commit",
    "-A",
    "--author-email",
    "--add-label",
    "--remove-label",
    "--add-reviewer",
    "--remove-reviewer",
    "--add-assignee",
    "--remove-assignee",
    "--add-project",
    "--remove-project",
];

fn classify_gh(args: &[&str]) -> Option<Activity> {
    let args = strip_repo_flag(args);
    let ["pr", subcommand, rest @ ..] = args.as_slice() else {
        return None;
    };
    let action = match *subcommand {
        "create" => "create",
        "merge" if rest.contains(&"--auto") => "auto-merge",
        "merge" if rest.contains(&"--disable-auto") => "update",
        "merge" => "merge",
        "close" => "close",
        "reopen" => "reopen",
        "ready" if rest.contains(&"--undo") => "draft",
        "ready" => "ready",
        "edit" | "update-branch" | "lock" | "unlock" => "update",
        "review" => "review",
        "comment" => "comment",
        _ => return None,
    };
    let (positionals, values) = scan_args(rest, GH_VALUE_FLAGS);
    let branch = if action == "create" {
        flag_value(&values, &["--head", "-H"]).map(strip_owner)
    } else {
        positionals.into_iter().find(|word| !is_pr_reference(word))
    };
    Some(activity(action, branch))
}

const GLAB_VALUE_FLAGS: &[&str] = &[
    "-t",
    "--title",
    "-d",
    "--description",
    "-s",
    "--source-branch",
    "-b",
    "--target-branch",
    "-a",
    "--assignee",
    "-l",
    "--label",
    "-m",
    "--milestone",
    "--reviewer",
    "--squash-message",
    "--message",
    "--unlabel",
];

fn classify_glab(args: &[&str]) -> Option<Activity> {
    let args = strip_repo_flag(args);
    let ["mr", subcommand, rest @ ..] = args.as_slice() else {
        return None;
    };
    let action = match *subcommand {
        "create" | "new" => "create",
        "merge" | "accept" => "merge",
        "close" => "close",
        "reopen" => "reopen",
        "update" if rest.contains(&"--draft") => "draft",
        "update" if rest.contains(&"--ready") => "ready",
        "update" | "rebase" => "update",
        "approve" | "revoke" | "unapprove" => "review",
        "note" | "comment" => "comment",
        _ => return None,
    };
    let (positionals, values) = scan_args(rest, GLAB_VALUE_FLAGS);
    let branch = if action == "create" {
        flag_value(&values, &["-s", "--source-branch"])
    } else {
        positionals.into_iter().find(|word| !is_pr_reference(word))
    };
    Some(activity(action, branch))
}

const TEA_VALUE_FLAGS: &[&str] = &[
    "--repo",
    "-r",
    "--login",
    "-l",
    "--remote",
    "-R",
    "--title",
    "-t",
    "--description",
    "-d",
    "--head",
    "--base",
    "-b",
    "--assignees",
    "-a",
    "--labels",
    "-L",
    "--milestone",
    "-m",
    "--style",
    "-s",
    "--message",
    "-T",
];

fn classify_tea(args: &[&str]) -> Option<Activity> {
    let ["pulls" | "pull" | "pr", subcommand, rest @ ..] = args else {
        return None;
    };
    let action = match *subcommand {
        "create" | "c" => "create",
        "merge" | "m" => "merge",
        "close" => "close",
        "reopen" | "open" => "reopen",
        "edit" | "e" => "update",
        "approve" | "lgtm" | "a" | "reject" | "review" => "review",
        _ => return None,
    };
    let (_, values) = scan_args(rest, TEA_VALUE_FLAGS);
    let branch = (action == "create")
        .then(|| flag_value(&values, &["--head"]))
        .flatten();
    Some(activity(action, branch))
}

fn classify_fj(args: &[&str]) -> Option<Activity> {
    let ["pr", subcommand, ..] = args else {
        return None;
    };
    let action = match *subcommand {
        "create" => "create",
        "merge" => "merge",
        "close" => "close",
        "edit" => "update",
        "comment" => "comment",
        _ => return None,
    };
    Some(activity(action, None))
}

fn classify_berg(args: &[&str]) -> Option<Activity> {
    let ["pull" | "pulls", subcommand, ..] = args else {
        return None;
    };
    let action = match *subcommand {
        "create" => "create",
        "edit" => "update",
        "comment" => "comment",
        _ => return None,
    };
    Some(activity(action, None))
}

fn classify_az(args: &[&str]) -> Option<Activity> {
    let ["repos", "pr", subcommand, rest @ ..] = args else {
        return None;
    };
    Some(match *subcommand {
        "create" => activity("create", find_flag_value(rest, &["-s", "--source-branch"])),
        "update" => {
            let value = |flag| find_flag_value(rest, &[flag]);
            let action = match (value("--status"), value("--draft")) {
                (Some("completed"), _) => "merge",
                (Some("abandoned"), _) => "close",
                (Some("active"), _) => "reopen",
                (_, Some("true")) => "draft",
                (_, Some("false")) => "ready",
                _ if value("--auto-complete") == Some("true") => "auto-merge",
                _ => "update",
            };
            activity(action, None)
        }
        "set-vote" => activity("review", None),
        "reviewer" | "work-item" if matches!(rest.first(), Some(&("add" | "remove"))) => {
            activity("update", None)
        }
        _ => return None,
    })
}

/// A forge tool call, by its tool name (the last segment) and arguments.
pub(super) fn classify_tool_call(name: &str, args: &Value) -> Option<Activity> {
    let name = name.to_lowercase();
    let segment = name.rsplit(['.', '/', ':']).next()?.rsplit("__").next()?;
    let action = match segment {
        "create_pull_request" | "create_merge_request" => "create",
        "merge_pull_request" | "merge_merge_request" | "accept_merge_request" => "merge",
        "update_pull_request" | "update_merge_request" | "update_pull_request_branch" => "update",
        "create_pull_request_review"
        | "submit_pending_pull_request_review"
        | "pull_request_review_write"
        | "approve_merge_request" => "review",
        _ => return None,
    };
    let branch = (action == "create")
        .then(|| {
            ["head", "source_branch", "sourceBranch"]
                .iter()
                .find_map(|key| args[*key].as_str().filter(|value| !value.is_empty()))
        })
        .flatten()
        .map(strip_owner);
    Some(activity(action, branch))
}

#[cfg(test)]
mod tests;

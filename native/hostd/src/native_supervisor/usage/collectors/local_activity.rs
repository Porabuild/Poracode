//! Measured activity in the default CLI's retained journals. These are host
//! totals across recorded sessions, never a billing period or remaining quota.

use std::collections::HashSet;
use std::fs;
use std::io::{BufRead, BufReader, Read};
use std::path::Path;

use super::CollectorContext;
use serde_json::{Value, json};

const MAX_LINE: u64 = 4 * 1024 * 1024;
const MAX_BYTES: u64 = 128 * 1024 * 1024;
const MAX_ENTRIES: usize = 30_000;

#[derive(Clone, Copy)]
enum Journal {
    Gemini,
    Qwen,
    Qoder,
    Kimi,
}

pub(in crate::native_supervisor::usage) fn read(ctx: &CollectorContext) -> Option<Value> {
    if ctx.isolated_home {
        return None;
    }
    let (source, root, overrides): (_, _, &[&str]) = match ctx.provider_id.as_str() {
        "gemini" => (
            Journal::Gemini,
            ".gemini",
            &["GEMINI_CLI_HOME", "GEMINI_HOME"],
        ),
        "qwen" => (Journal::Qwen, ".qwen", &["QWEN_HOME", "QWEN_CODE_HOME"]),
        "qoder" => (Journal::Qoder, ".qoder", &["QODER_HOME"]),
        "kimi" => (
            Journal::Kimi,
            ".kimi-code",
            &["KIMI_CODE_HOME", "KIMI_HOME"],
        ),
        _ => return None,
    };
    if overrides.iter().any(|key| ctx.env_var(key).is_some()) {
        return None;
    }
    source.scan(&ctx.home_dir()?.join(root))
}

#[derive(Default)]
struct Totals {
    ids: HashSet<String>,
    tokens: u64,
    credits: f64,
    records: usize,
    bytes: u64,
    entries: usize,
}

impl Journal {
    fn scan(self, root: &Path) -> Option<Value> {
        let pattern: &[&str] = match self {
            Self::Gemini => &["tmp", "*", "chats", "*.jsonl"],
            Self::Qwen => &["usage", "token-usage-*.jsonl"],
            Self::Qoder => &["projects", "*", "*.jsonl"],
            Self::Kimi => &["sessions", "*", "session_*", "agents", "*", "wire.jsonl"],
        };
        if !fs::symlink_metadata(root).ok()?.is_dir() {
            return None;
        }
        let mut totals = Totals::default();
        self.visit(root, pattern, &mut totals)?;
        if totals.records == 0 {
            return None;
        }
        Some(match self {
            Self::Qoder => json!({"creditsUsed":totals.credits}),
            _ => json!({"tokens":totals.tokens}),
        })
    }

    fn visit(self, dir: &Path, pattern: &[&str], totals: &mut Totals) -> Option<()> {
        let (name, rest) = pattern.split_first()?;
        for entry in fs::read_dir(dir).ok()? {
            totals.entries += 1;
            if totals.entries > MAX_ENTRIES {
                return None;
            }
            let entry = entry.ok()?;
            let filename = entry.file_name();
            let filename = filename.to_string_lossy();
            let matches = match name.split_once('*') {
                Some((prefix, suffix)) => {
                    filename.starts_with(prefix) && filename.ends_with(suffix)
                }
                None => filename == *name,
            };
            if !matches {
                continue;
            }
            let kind = entry.file_type().ok()?;
            if rest.is_empty() && kind.is_file() {
                self.read_file(&entry.path(), totals)?;
            } else if !rest.is_empty() && kind.is_dir() {
                self.visit(&entry.path(), rest, totals)?;
            }
        }
        Some(())
    }

    fn read_file(self, path: &Path, totals: &mut Totals) -> Option<()> {
        let mut options = fs::OpenOptions::new();
        options.read(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
        }
        let file = options.open(path).ok()?;
        let meta = file.metadata().ok()?;
        totals.bytes = totals.bytes.checked_add(meta.len())?;
        if !meta.is_file() || totals.bytes > MAX_BYTES {
            return None;
        }
        let mut reader = BufReader::new(file.take(meta.len()));
        let mut line = String::new();
        let needle = match self {
            Self::Kimi => r#""usage.record""#,
            Self::Gemini => r#""tokens""#,
            Self::Qwen => r#""totalTokens""#,
            Self::Qoder => r#""credits""#,
        };
        loop {
            line.clear();
            let n = (&mut reader).take(MAX_LINE + 1).read_line(&mut line).ok()?;
            if n == 0 {
                break;
            }
            if n as u64 > MAX_LINE {
                return None;
            }
            if !line.contains(needle) {
                continue;
            }
            let row: Value = serde_json::from_str(&line).ok()?;
            self.add(&row, totals)?;
        }
        Some(())
    }

    fn add(self, row: &Value, totals: &mut Totals) -> Option<()> {
        let (id, tokens) = match self {
            Self::Gemini if row["type"] == "gemini" && row["tokens"]["total"].is_u64() => {
                (Some(row["id"].as_str()?), row["tokens"]["total"].as_u64()?)
            }
            Self::Qwen if row["totalTokens"].is_u64() => {
                (Some(row["id"].as_str()?), row["totalTokens"].as_u64()?)
            }
            Self::Qoder if row["type"] == "assistant" => {
                let usage = &row["message"]["usage"];
                let Some(credits) = usage["credits"].as_f64() else {
                    return Some(());
                };
                if credits < 0.0 {
                    return None;
                }
                let id = usage["request_id"].as_str()?.trim();
                if id.is_empty() {
                    return None;
                }
                if totals.ids.insert(id.to_owned()) {
                    totals.credits += credits;
                    if !totals.credits.is_finite() {
                        return None;
                    }
                    totals.records += 1;
                }
                return Some(());
            }
            Self::Kimi if row["type"] == "usage.record" && row["usageScope"] == "turn" => {
                let usage = &row["usage"];
                let count = [
                    "inputOther",
                    "inputCacheRead",
                    "inputCacheCreation",
                    "output",
                ]
                .into_iter()
                .try_fold(0u64, |sum, key| sum.checked_add(usage[key].as_u64()?))?;
                (None, count)
            }
            _ => return Some(()),
        };
        if let Some(id) = id {
            if id.is_empty() {
                return None;
            }
            if !totals.ids.insert(id.to_owned()) {
                return Some(());
            }
        }
        totals.tokens = totals.tokens.checked_add(tokens)?;
        totals.records += 1;
        Some(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn records_are_deduplicated_and_session_rollups_excluded()
    -> Result<(), Box<dyn std::error::Error>> {
        for (source, row, expected) in [
            (
                Journal::Gemini,
                json!({"type":"gemini","id":"a","tokens":{"total":8}}),
                8,
            ),
            (Journal::Qwen, json!({"id":"a","totalTokens":8}), 8),
            (
                Journal::Qoder,
                json!({"type":"assistant","message":{"usage":{"request_id":"a","credits":2.5}}}),
                0,
            ),
        ] {
            let mut totals = Totals::default();
            for _ in 0..2 {
                source.add(&row, &mut totals).ok_or("invalid record")?;
            }
            assert_eq!(totals.records, 1);
            assert_eq!(totals.tokens, expected);
            if expected == 0 {
                assert_eq!(totals.credits, 2.5);
            }
        }
        let mut totals = Totals::default();
        for scope in ["turn", "session"] {
            Journal::Kimi.add(&json!({"type":"usage.record","usageScope":scope,"usage":{"inputOther":1,"inputCacheRead":2,"inputCacheCreation":3,"output":4}}),&mut totals).ok_or("invalid turn")?;
        }
        assert_eq!(totals.tokens, 10);
        Ok(())
    }

    #[cfg(unix)]
    #[test]
    fn skips_symlinks_and_never_publishes_an_over_budget_subtotal()
    -> Result<(), Box<dyn std::error::Error>> {
        let root = tempfile::tempdir()?;
        let dir = root.path().join("usage");
        fs::create_dir(&dir)?;
        fs::write(root.path().join("outside"), r#"{"id":"a","totalTokens":1}"#)?;
        std::os::unix::fs::symlink(root.path().join("outside"), dir.join("token-usage-a.jsonl"))?;
        assert!(Journal::Qwen.scan(root.path()).is_none());
        fs::write(
            dir.join("token-usage-b.jsonl"),
            r#"{"id":"b","totalTokens":3}"#,
        )?;
        assert_eq!(Journal::Qwen.scan(root.path()), Some(json!({"tokens":3})));
        fs::File::create(dir.join("token-usage-c.jsonl"))?.set_len(MAX_BYTES)?;
        assert!(Journal::Qwen.scan(root.path()).is_none());
        Ok(())
    }
}

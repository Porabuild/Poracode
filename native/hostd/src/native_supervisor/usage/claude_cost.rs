use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::Duration;

use crate::auth::sha256_hex;
use serde_json::{Value, json};

use super::collectors::CollectorContext;
use crate::native_supervisor::binary_exec::run_command_with_input;

const WINDOW_MS: u64 = 30 * 24 * 60 * 60 * 1000;

fn project_roots(ctx: &CollectorContext) -> Vec<PathBuf> {
    let configs = if let Some(dir) = ctx.env_var("CLAUDE_CONFIG_DIR") {
        vec![PathBuf::from(dir)]
    } else if ctx.isolated_home {
        return Vec::new();
    } else if let Some(home) = ctx.home_dir() {
        vec![home.join(".claude"), home.join(".config").join("claude")]
    } else {
        return Vec::new();
    };
    configs
        .into_iter()
        .map(|dir| dir.join("projects"))
        .filter(|dir| dir.is_absolute() && dir.is_dir())
        .collect()
}

fn scanner_binary() -> Option<PathBuf> {
    if std::env::var_os("PORACODE_DISABLE_USAGE_SCANNER").is_some_and(|v| v == "1") {
        return None;
    }
    let name = if cfg!(windows) {
        "poracode-usage-scanner.exe"
    } else {
        "poracode-usage-scanner"
    };
    if let Some(path) = std::env::var_os("PORACODE_USAGE_SCANNER_BIN") {
        let path = PathBuf::from(path);
        return (path.is_absolute() && path.is_file()).then_some(path);
    }
    let exe = std::env::current_exe().ok()?;
    let parent = exe.parent()?;
    let target = match (std::env::consts::OS, std::env::consts::ARCH) {
        ("windows", "x86_64") => "win32-x64",
        ("windows", "aarch64") => "win32-arm64",
        ("linux", "x86_64") => "linux-x64",
        ("linux", "aarch64") => "linux-arm64",
        ("macos", _) => "darwin-universal",
        _ => return None,
    };
    if let Some(root) = std::env::var_os("PORACODE_WSL_HELPERS_DIR") {
        let root = PathBuf::from(root);
        if root.is_absolute() {
            let path = root.join("usage-scanner").join(target).join(name);
            if path.is_file() {
                return Some(path);
            }
        }
    }
    if parent.file_name()? != target {
        return None;
    }
    let path = crate::packaged_assets::helpers_dir(Some(&exe), None)?
        .join("usage-scanner")
        .join(target)
        .join(name);
    path.is_file().then_some(path)
}

fn estimate(response: &Value) -> Option<(Value, Value)> {
    let models = response.get("perModel")?.as_object()?;
    if models.is_empty() {
        return None;
    }
    let mut totals = [0u64; 4];
    let mut amount = 0.0;
    for (model, counts) in models {
        let id = model.to_ascii_lowercase();
        // Match the longest key, as in packages/agents-usage/src/pricing.ts.
        let rates = [
            ("claude-opus", [15.0, 75.0, 1.5, 18.75]),
            ("claude-sonnet", [3.0, 15.0, 0.3, 3.75]),
            ("claude-haiku", [0.8, 4.0, 0.08, 1.0]),
            ("opus", [15.0, 75.0, 1.5, 18.75]),
            ("sonnet", [3.0, 15.0, 0.3, 3.75]),
            ("haiku", [0.8, 4.0, 0.08, 1.0]),
            ("gpt-5", [1.25, 10.0, 0.125, 0.0]),
            ("gpt-4.1", [2.0, 8.0, 0.5, 0.0]),
        ]
        .into_iter()
        .rev()
        .filter(|(key, _)| id.contains(key))
        .max_by_key(|(key, _)| key.len())
        .map_or([0.0; 4], |(_, rates)| rates);
        for (i, key) in ["input", "output", "cacheRead", "cacheWrite"]
            .iter()
            .enumerate()
        {
            let count = counts.get(key).and_then(Value::as_u64).unwrap_or(0);
            totals[i] = totals[i].saturating_add(count);
            amount += count as f64 / 1_000_000.0 * rates[i];
        }
    }
    let total = totals.iter().fold(0u64, |sum, n| sum.saturating_add(*n));
    Some((
        json!({"currency":"USD","amount":(amount * 100.0).round() / 100.0,"period":"30d","estimated":true}),
        json!({"total":total,"input":totals[0],"output":totals[1],"cacheRead":totals[2],"cacheWrite":totals[3],"period":"30d"}),
    ))
}

fn scan_request(roots: &[PathBuf], now_ms: u64, base_dir: &Path) -> Option<Vec<u8>> {
    let root_strings: Vec<_> = roots.iter().map(|p| p.to_str()).collect::<Option<_>>()?;
    let key = sha256_hex(&serde_json::to_string(&root_strings).ok()?);
    let cache_dir = base_dir.join("cache").join("claude-cost");
    std::fs::create_dir_all(&cache_dir).ok()?;
    let cache = cache_dir.join(format!("{key}.json"));
    serde_json::to_vec(&json!({
        "roots":root_strings, "sinceMs":now_ms.saturating_sub(WINDOW_MS), "nowMs":now_ms,
        "cachePath":cache, "fieldSpec":{
            "timestampField":"timestamp", "dedupKeyFields":["message.id","requestId"],
            "modelField":"message.model", "usageField":"message.usage",
            "recordType":{"field":"type","value":"assistant"},
            "tokenFields":{"input":"message.usage.input_tokens","output":"message.usage.output_tokens",
                "cacheRead":"message.usage.cache_read_input_tokens","cacheWrite":"message.usage.cache_creation_input_tokens"}
        }
    })).ok()
}

pub(super) fn enrich(
    snapshot: &mut Value,
    ctx: &CollectorContext,
    base_dir: &Path,
    cancel: &tokio::sync::Notify,
) {
    let roots = project_roots(ctx);
    if roots.is_empty() {
        return;
    }
    let Some(binary) = scanner_binary() else {
        return;
    };
    let Some(request) = scan_request(&roots, ctx.now_ms, base_dir) else {
        return;
    };
    let mut cmd = Command::new(binary);
    cmd.arg("--scan");
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(crate::native_supervisor::binary_exec::CREATE_NO_WINDOW);
    }
    let Ok(output) = run_command_with_input(cmd, Duration::from_secs(60), &request, cancel) else {
        return;
    };
    if !output.status.success() {
        return;
    }
    let Ok(response) = serde_json::from_slice::<Value>(&output.stdout) else {
        return;
    };
    if let Some((cost, tokens)) = estimate(&response)
        && let Some(obj) = snapshot.as_object_mut()
    {
        obj.insert("cost".into(), cost);
        obj.insert("tokens".into(), tokens);
    }
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used)]
mod tests {
    use super::*;

    #[test]
    fn prices_models_and_sums_tokens() {
        let (cost, tokens) = estimate(&json!({"perModel":{
            "claude-opus":{"input":1000000,"output":1000000},
            "claude-sonnet":{"cacheRead":1000000,"cacheWrite":1000000},
            "unknown":{"input":5}
        }}))
        .unwrap();
        assert_eq!(cost["amount"], 94.05);
        assert_eq!(tokens["total"], 4_000_005);
        assert!(estimate(&json!({"perModel":{}})).is_none());
        let (cost, _) =
            estimate(&json!({"perModel":{"opus-claude-sonnet":{"input":1000000}}})).unwrap();
        assert_eq!(cost["amount"], 3.0);
    }

    #[test]
    fn cache_paths_are_scoped_to_roots() {
        let dir = tempfile::tempdir().unwrap();
        let request = |root: &Path| -> Value {
            serde_json::from_slice(
                &scan_request(&[root.to_path_buf()], WINDOW_MS, dir.path()).unwrap(),
            )
            .unwrap()
        };
        let a = request(&dir.path().join("a"));
        let b = request(&dir.path().join("b"));
        assert_ne!(a["cachePath"], b["cachePath"]);
        assert_eq!(a["cachePath"], request(&dir.path().join("a"))["cachePath"]);
        assert!(!Path::new(a["cachePath"].as_str().unwrap()).ends_with("a.json"));
    }

    #[test]
    #[ignore = "requires staged scanner"]
    fn staged_scanner_reads_synthetic_claude_log() {
        assert!(scanner_binary().is_some());
        let dir = tempfile::tempdir().unwrap();
        let roots = dir.path().join("projects");
        std::fs::create_dir_all(&roots).unwrap();
        std::fs::write(roots.join("sample.jsonl"), b"{\"type\":\"assistant\",\"message\":{\"id\":\"m1\",\"model\":\"claude-sonnet\",\"usage\":{\"input_tokens\":1000000}}}\n").unwrap();
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis() as u64;
        let ctx = CollectorContext {
            provider_id: "claude".into(),
            secrets: std::sync::Arc::new(super::super::secrets::UsageSecretStore::new(
                dir.path().to_path_buf(),
            )),
            http: ureq::Agent::config_builder().build().into(),
            env_overrides: [(
                "CLAUDE_CONFIG_DIR".into(),
                dir.path().to_str().unwrap().into(),
            )]
            .into_iter()
            .collect(),
            now_ms: now,
            isolated_home: true,
            home: Some(dir.path().to_path_buf()),
            wsl: None,
            renewed_generation: std::sync::Mutex::new(None),
        };
        let mut snapshot = json!({"status":"ok"});
        enrich(&mut snapshot, &ctx, dir.path(), &tokio::sync::Notify::new());
        assert_eq!(snapshot["cost"]["amount"], 3.0);
        assert_eq!(snapshot["tokens"]["input"], 1_000_000);
    }
}

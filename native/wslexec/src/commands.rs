//! Linux-only implementation of the bounded WSL bridge process commands.

#[cfg(target_os = "linux")]
mod env;
#[cfg(target_os = "linux")]
mod process;

#[cfg(target_os = "linux")]
use serde_json::{Map, Value, json};
#[cfg(target_os = "linux")]
use std::sync::atomic::{AtomicBool, Ordering};

const MAX_GIT_COMMANDS: usize = 256;
#[cfg(target_os = "linux")]
const MAX_BATCH_RAW_OUTPUT_BYTES: usize = 100 * 1024 * 1024;
#[cfg(target_os = "linux")]
const MAX_BATCH_WORKERS: usize = 4;

#[cfg(target_os = "linux")]
#[derive(Debug, Clone)]
struct CommandSpec {
    binary: String,
    cwd: String,
    args: Vec<String>,
    env: Map<String, Value>,
    login_env: bool,
    timeout_ms: u64,
    input: Option<String>,
    max_output_bytes: usize,
}

/// Execute a WSL bridge command. The returned value is the route's inner `data`
/// payload; malformed requests return a validation error instead.
#[cfg(target_os = "linux")]
pub fn execute(op: &str, body: Value, cancelled: &AtomicBool) -> Result<Value, String> {
    if cancelled.load(Ordering::Acquire) {
        return Err("WSL command cancelled".into());
    }
    match op {
        "/v1/forge/environment" => Ok(json!(env::forge_environment(cancelled))),
        "/v1/git/exec" => {
            let command = parse_process_command(&body, "git", false)?;
            Ok(process::run(command, cancelled).to_json())
        }
        "/v1/process/exec" => {
            let command = parse_generic_command(&body, true)?;
            Ok(process::run(command, cancelled).to_json())
        }
        "/v1/gh/version" => {
            let mut command_body = Map::new();
            if let Some(object) = body.as_object() {
                for key in ["cwd", "loginEnv", "timeoutMs"] {
                    if let Some(value) = object.get(key) {
                        command_body.insert(key.into(), value.clone());
                    }
                }
            }
            command_body.insert("args".into(), json!(["--version"]));
            Ok(process::run(
                parse_process_command(&Value::Object(command_body), "gh", false)?,
                cancelled,
            )
            .to_json())
        }
        "/v1/git/batch" => {
            let commands = parse_batch(&body, "git", true)?;
            let results = run_batch(commands, cancelled);
            Ok(Value::Object(Map::from_iter([(
                "results".into(),
                Value::Array(results),
            )])))
        }
        "/v1/process/batch" => {
            let commands = parse_batch(&body, "", false)?;
            let results = run_batch(commands, cancelled);
            Ok(Value::Object(Map::from_iter([(
                "results".into(),
                Value::Array(results),
            )])))
        }
        _ => Err(format!("unsupported WSL command operation: {op}")),
    }
}

#[cfg(target_os = "linux")]
fn parse_batch(body: &Value, default_binary: &str, git: bool) -> Result<Vec<CommandSpec>, String> {
    let object = body
        .as_object()
        .ok_or_else(|| "body object required".to_owned())?;
    let commands = object
        .get("commands")
        .and_then(Value::as_array)
        .ok_or_else(|| "commands must be an array".to_owned())?;
    if commands.len() > MAX_GIT_COMMANDS {
        return Err(if git {
            "too many git commands".into()
        } else {
            "too many commands".into()
        });
    }
    commands
        .iter()
        .map(|raw| {
            let mut command = raw
                .as_object()
                .cloned()
                .ok_or_else(|| "body object required".to_owned())?;
            if command.get("timeoutMs").is_none_or(Value::is_null)
                && let Some(timeout) = object.get("timeoutMs")
            {
                command.insert("timeoutMs".into(), timeout.clone());
            }
            let body = Value::Object(command);
            if git {
                parse_process_command(&body, default_binary, false)
            } else {
                parse_generic_command(&body, false)
            }
        })
        .collect()
}

#[cfg(target_os = "linux")]
fn run_batch(commands: Vec<CommandSpec>, cancelled: &AtomicBool) -> Vec<Value> {
    let count = commands.len();
    if count == 0 {
        return Vec::new();
    }
    let budget = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(
        MAX_BATCH_RAW_OUTPUT_BYTES,
    ));
    let next = std::sync::atomic::AtomicUsize::new(0);
    let (sender, receiver) = std::sync::mpsc::channel::<(usize, Value)>();
    std::thread::scope(|scope| {
        let commands = &commands;
        let next = &next;
        for _ in 0..count.min(MAX_BATCH_WORKERS) {
            let sender = sender.clone();
            let budget = budget.clone();
            scope.spawn(move || {
                loop {
                    let index = next.fetch_add(1, Ordering::Relaxed);
                    let Some(command) = commands.get(index) else {
                        break;
                    };
                    let result =
                        process::run_limited((*command).clone(), cancelled, Some(budget.clone()));
                    if sender.send((index, result.to_json())).is_err() {
                        break;
                    }
                }
            });
        }
        drop(sender);
        let mut results = vec![None; count];
        for (index, result) in receiver {
            if let Some(slot) = results.get_mut(index) {
                *slot = Some(result);
            }
        }
        results
            .into_iter()
            .map(|result| {
                result.unwrap_or_else(|| {
                    json!({
                        "ok": false,
                        "stdout": "",
                        "stderr": "",
                        "exitCode": 1,
                        "error": "WSL command worker failed",
                    })
                })
            })
            .collect()
    })
}

#[cfg(target_os = "linux")]
fn parse_generic_command(body: &Value, allow_output_override: bool) -> Result<CommandSpec, String> {
    let binary = body
        .get("command")
        .and_then(Value::as_str)
        .filter(|cmd| !cmd.is_empty())
        .ok_or_else(|| "command must be a string".to_owned())?
        .to_owned();
    parse_process_command(body, &binary, allow_output_override)
}

#[cfg(target_os = "linux")]
fn parse_process_command(
    body: &Value,
    binary: &str,
    allow_output_override: bool,
) -> Result<CommandSpec, String> {
    let object = body
        .as_object()
        .ok_or_else(|| "body object required".to_owned())?;
    let cwd = object
        .get("cwd")
        .and_then(Value::as_str)
        .filter(|cwd| std::path::Path::new(cwd).is_absolute())
        .ok_or_else(|| "cwd must be absolute".to_owned())?;
    let args = object
        .get("args")
        .and_then(Value::as_array)
        .ok_or_else(|| "args must be a string array".to_owned())?
        .iter()
        .map(|arg| {
            arg.as_str()
                .map(str::to_owned)
                .ok_or_else(|| "args must be a string array".to_owned())
        })
        .collect::<Result<Vec<_>, _>>()?;
    let login_env = match object.get("loginEnv") {
        None => false,
        Some(Value::Bool(value)) => *value,
        Some(_) => return Err("loginEnv must be a boolean".into()),
    };
    let env = match object.get("env") {
        None => Map::new(),
        Some(Value::Object(env)) => env.clone(),
        Some(_) => return Err("env must be an object".into()),
    };
    for (key, value) in &env {
        if !value.is_string() {
            return Err("env values must be strings".into());
        }
        if key.is_empty() || key.contains('=') || key.contains('\0') {
            return Err("env contains an invalid variable name".into());
        }
        if value.as_str().is_some_and(|value| value.contains('\0')) {
            return Err("env contains an invalid variable value".into());
        }
    }
    let input = match object.get("input") {
        None => None,
        Some(Value::String(input)) => {
            Some(input.clone())
        }
        Some(_) => return Err("input must be a string".into()),
    };
    let timeout_ms = normalize_timeout(object.get("timeoutMs"));
    let forge_http_helper = is_forge_http_helper(binary, &args);
    let max_input_bytes = match object.get("maxInputBytes") {
        None => process::MAX_INPUT_BYTES,
        Some(_) if !allow_output_override || !forge_http_helper => {
            return Err("maxInputBytes is only supported for the native forge HTTP helper".into());
        }
        Some(value) => value
            .as_u64()
            .and_then(|bytes| usize::try_from(bytes).ok())
            .filter(|bytes| (1..=process::MAX_FORGE_HTTP_INPUT_BYTES).contains(bytes))
            .ok_or_else(|| "maxInputBytes is out of range".to_owned())?,
    };
    let max_output_bytes = match object.get("maxOutputBytes") {
        None => process::MAX_OUTPUT_BYTES,
        Some(_) if !allow_output_override || !forge_http_helper => {
            return Err("maxOutputBytes is only supported for the native forge HTTP helper".into());
        }
        Some(value) => {
            value
                .as_u64()
                .and_then(|bytes| usize::try_from(bytes).ok())
                .filter(|bytes| (1..=process::MAX_FORGE_HTTP_OUTPUT_BYTES).contains(bytes))
                .ok_or_else(|| "maxOutputBytes is out of range".to_owned())?
        }
    };
    if input
        .as_ref()
        .is_some_and(|input| input.len() > max_input_bytes)
    {
        return Err("input too large".into());
    }
    Ok(CommandSpec {
        binary: binary.into(),
        cwd: cwd.into(),
        args,
        env,
        login_env,
        timeout_ms,
        input,
        max_output_bytes,
    })
}

fn is_forge_http_helper(binary: &str, args: &[String]) -> bool {
    std::path::Path::new(binary).is_absolute()
        && binary.ends_with("/.poracode/forge-http/poracode-forge-http")
        && args.len() == 1
        && args[0] == "--forge-http-stdio"
}

#[cfg(target_os = "linux")]
fn normalize_timeout(value: Option<&Value>) -> u64 {
    let Some(timeout) = value.and_then(Value::as_f64) else {
        return 15_000;
    };
    if !timeout.is_finite() || timeout <= 0.0 {
        return 15_000;
    }
    (timeout.floor() as u64).clamp(1_000, 600_000)
}

#[cfg(all(test, target_os = "linux"))]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicBool;

    #[test]
    fn rejects_invalid_process_request_fields() {
        let cancelled = AtomicBool::new(false);
        assert!(matches!(
            execute("/v1/process/exec", json!({}), &cancelled),
            Err(error) if error.contains("command must be a string")
        ));
        assert!(matches!(
            execute("/v1/process/exec", json!({"command":"printf","args":[]}), &cancelled),
            Err(error) if error.contains("cwd must be absolute")
        ));
        assert!(matches!(
            execute(
                "/v1/process/exec",
                json!({"cwd":"/tmp","command":"printf","args":[1]}),
                &cancelled,
            ),
            Err(error) if error.contains("args must be a string array")
        ));
        assert!(matches!(execute(
            "/v1/git/exec",
            json!({"cwd":"/tmp","args":["x"],"input":"x".repeat(process::MAX_INPUT_BYTES + 1)}),
            &cancelled,
        ), Err(error) if error.contains("input too large")));
    }

    #[test]
    fn gh_version_uses_fixed_argument_and_requires_absolute_cwd() {
        let cancelled = AtomicBool::new(false);
        assert!(matches!(
            execute("/v1/gh/version", json!({}), &cancelled),
            Err(error) if error.contains("cwd must be absolute")
        ));
        let command = parse_process_command(&json!({"cwd":"/tmp","args":[],"timeoutMs":1}), "gh", false);
        assert!(command.is_ok());
        if let Ok(command) = command {
            assert_eq!(command.timeout_ms, 1_000);
        }
    }

    #[test]
    fn larger_output_limit_is_opt_in_and_only_available_for_standalone_process_exec() {
        let default = parse_generic_command(&json!({"command":"cat","cwd":"/tmp","args":[]}), false);
        assert!(matches!(default, Ok(spec) if spec.max_output_bytes == process::MAX_OUTPUT_BYTES));

        let larger = parse_generic_command(
            &json!({"command":"/home/user/.poracode/forge-http/poracode-forge-http","cwd":"/tmp","args":["--forge-http-stdio"],"maxInputBytes":process::MAX_FORGE_HTTP_INPUT_BYTES,"maxOutputBytes":process::MAX_FORGE_HTTP_OUTPUT_BYTES,"input":"request"}),
            true,
        );
        assert!(matches!(larger, Ok(spec) if spec.max_output_bytes == process::MAX_FORGE_HTTP_OUTPUT_BYTES));

        let too_large = parse_generic_command(
            &json!({"command":"/home/user/.poracode/forge-http/poracode-forge-http","cwd":"/tmp","args":["--forge-http-stdio"],"maxInputBytes":process::MAX_FORGE_HTTP_INPUT_BYTES,"maxOutputBytes":process::MAX_FORGE_HTTP_OUTPUT_BYTES + 1,"input":"request"}),
            true,
        );
        assert!(matches!(too_large, Err(error) if error.contains("maxOutputBytes")));

        let batch = json!({"commands":[{"command":"cat","cwd":"/tmp","args":[],"maxOutputBytes":process::MAX_FORGE_HTTP_OUTPUT_BYTES}]});
        assert!(parse_batch(&batch, "", false).is_err());
    }

    #[test]
    fn batch_uses_each_requested_binary_and_validates_before_launch() -> Result<(), String> {
        let mut batch = json!({"commands":[{"command":"echo","args":[],"cwd":"/tmp"},{"command":"cat","args":[],"cwd":"/tmp"}]});
        let commands = parse_batch(&batch, "", false)?;
        assert_eq!(commands[1].binary, "cat");
        batch["commands"][1]["command"] = Value::Null;
        assert!(parse_batch(&batch, "", false).is_err());
        Ok(())
    }

    #[test]
    fn batch_inherits_timeout_and_enforces_command_bound() {
        let batch = json!({"timeoutMs": 4_000, "commands": [{"cwd":"/tmp","args":["a"]}]});
        let parsed = parse_batch(&batch, "git", true);
        assert!(parsed.is_ok());
        if let Ok(parsed) = parsed {
            assert_eq!(parsed[0].timeout_ms, 4_000);
        }
        let too_many =
            json!({"commands": vec![json!({"cwd":"/tmp","args":[]}); MAX_GIT_COMMANDS + 1]});
        assert!(matches!(
            parse_batch(&too_many, "git", true),
            Err(error) if error.contains("too many git commands")
        ));
    }

    #[test]
    fn cancellation_is_checked_before_command_validation() {
        let cancelled = AtomicBool::new(true);
        assert!(matches!(
            execute("/v1/process/exec", Value::Null, &cancelled),
            Err(error) if error == "WSL command cancelled"
        ));
    }
}

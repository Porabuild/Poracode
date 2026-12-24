//! DeepSeek model routes. Harness owns the settings and credential stores that
//! its launches read, so a one-shot plugin edits them through Harness itself.

use std::process::Command;
use std::time::Duration;

use serde_json::{Value, json};

use crate::native_supervisor::agent_cli::AgentTarget;
use crate::native_supervisor::binary_exec::run_command_with_input;

const RESULT_PREFIX: &str = "PORACODE_MODEL_PROVIDERS_V1=";

/// Run one list, save or remove. `request` is the validated operation; a key in
/// it travels over stdin only, never argv, environment or staged files.
pub(super) fn manage(target: &AgentTarget, request: &Value) -> Result<Value, String> {
    match target {
        AgentTarget::Native => run(
            |patch| {
                target.command(
                    "dsh",
                    &["--profile", "acp", "--patch", patch],
                    &Default::default(),
                )
            },
            request,
        ),
        AgentTarget::Wsl(_) => run_in_distro(
            |args| target.command("sh", args, &Default::default()),
            request,
        ),
    }
}

fn plugins() -> String {
    json!([
        { "id": "acp", "disabled": true },
        { "id": "acp-app-startup", "disabled": true },
        { "insert": [{ "id": "poracode-model-providers", "name": "./bridge.mjs" }] },
    ])
    .to_string()
}

fn run(
    command: impl FnOnce(&str) -> Result<Command, String>,
    request: &Value,
) -> Result<Value, String> {
    let staged = tempfile::tempdir().map_err(|error| error.to_string())?;
    let patch = staged.path().join("providers.json");
    std::fs::write(staged.path().join("bridge.mjs"), BRIDGE)
        .and_then(|()| std::fs::write(&patch, plugins()))
        .map_err(|error| format!("Cannot stage the DeepSeek plugin: {error}"))?;
    Ok(answer(command(&patch.to_string_lossy())?, request))
}

/// Stages the plugin inside the distribution, where `dsh` runs, and removes it
/// afterwards, all in one launch. Neither file holds anything secret.
const DISTRO_RUN: &str = r#"set -e
umask 077
d=$(mktemp -d)
trap 'rm -rf "$d"' EXIT
printf %s "$1" > "$d/bridge.mjs"
printf %s "$2" > "$d/providers.json"
dsh --profile acp --patch "$d/providers.json""#;

/// `command` is given the arguments of the distribution's `sh`.
fn run_in_distro(
    command: impl FnOnce(&[&str]) -> Result<Command, String>,
    request: &Value,
) -> Result<Value, String> {
    let command = command(&["-c", DISTRO_RUN, "sh", BRIDGE, &plugins()])?;
    Ok(answer(command, request))
}

fn answer(command: Command, request: &Value) -> Value {
    let output = run_command_with_input(
        command,
        Duration::from_secs(60),
        request.to_string().as_bytes(),
        &tokio::sync::Notify::new(),
    );
    // Harness diagnostics can quote user configuration, so none of them are
    // returned.
    let rejected = json!({ "ok": false, "reason": "rejected" });
    output
        .ok()
        .and_then(|output| {
            String::from_utf8_lossy(&output.stdout)
                .lines()
                .find_map(|line| line.strip_prefix(RESULT_PREFIX))
                .and_then(|result| serde_json::from_str(result).ok())
        })
        .unwrap_or(rejected)
}

/// Protocol 1 is staged with its caller on every call; neither side keeps it.
const BRIDGE: &str = r#"import { createHash } from "node:crypto";
export const name = "poracode-model-providers";
export const inject = ["settings", "credentials", "llm"];
const ns = "llm-pi-ai";
const refFor = (id, config) => config.apiKeyEnv || id.toUpperCase().replace(/[^A-Z0-9]+/g, "_") + "_API_KEY";
export function apply(ctx) {
  // Returning first allows Loader to settle before inspecting or editing forms.
  void ctx.root.loader.await().then(async () => {
    let result;
    try {
      let input = "";
      for await (const chunk of process.stdin) input += chunk;
      const request = JSON.parse(input);
      const describe = () => ctx.settings.describe({ redactSecrets: true }).find((entry) => entry.ns === ns);
      const fingerprint = (form) => createHash("sha256").update(JSON.stringify([form.value, form.base, form.user])).digest("hex");
      let form = describe();
      if (!form) throw new Error("unavailable");
      const directory = ctx.llm.listConfigurableProviders().filter((entry) => entry.settingsNs === ns);
      if (request.action !== "list") {
        if (request.revision !== fingerprint(form)) {
          result = { ok: false, reason: "conflict" };
        } else {
          const id = request.action === "save" ? request.provider.id : request.providerId;
          const current = form.value.providers?.[id];
          if (request.action === "save" && request.create === Boolean(current)) throw new Error("route changed");
          const catalogEntry = directory.find((entry) => entry.provider === id && !entry.declared);
          const custom = !catalogEntry;
          if (request.action === "save" && request.create && custom && !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(id)) throw new Error("invalid route id");
          let ops;
          if (request.action === "remove") {
            if (!current || form.base.providers?.[id]) throw new Error("inherited");
            ops = [{ op: "unset", path: ["providers", id] }];
          } else {
            const provider = request.provider;
            if (custom && (!provider.baseURL || !provider.modelIds.length)) throw new Error("incomplete");
            const fields = {
              displayName: provider.name,
              baseURL: provider.baseURL,
              ...(custom ? { api: provider.protocol } : {}),
              ...(request.apiKey ? { apiKeyEnv: refFor(id, current || {}) } : {}),
            };
            ops = Object.entries(fields).flatMap(([key, value]) => value
              ? [{ op: "set", path: ["providers", id, key], value }]
              : current && Object.hasOwn(current, key) ? [{ op: "unset", path: ["providers", id, key] }] : []);
            if (provider.modelIds.length) ops.push({
              op: "set", path: ["providers", id, "models"],
              value: provider.modelIds.map((model) => current?.models?.find((entry) => entry.id === model) || { id: model }),
            });
            else if (current?.models) ops.push({ op: "unset", path: ["providers", id, "models"] });
            if (!current && !ops.length) ops.push({ op: "set", path: ["providers", id], value: {} });
          }
          try {
            await ctx.settings.mutate(ns, ops, form.revision);
          } catch (error) {
            result = { ok: false, reason: error?.name === "SettingsConflictError" ? "conflict" : "rejected" };
          }
          // The native form commits before the write-only credential, just as
          // Harness's own Models page does. Retrying preserves the saved route.
          if (!result && request.action === "save" && request.apiKey) {
            try { await ctx.credentials.set(refFor(id, current || {}), request.apiKey); }
            catch { result = { ok: false, reason: "credential" }; }
          }
        }
      }
      if (!result) {
        form = describe();
        const providers = await Promise.all(Object.entries(form.value.providers || {}).map(async ([id, config]) => {
          const entry = directory.find((item) => item.provider === id);
          const credential = await ctx.credentials.describe(refFor(id, config));
          return {
            id, name: config.displayName || entry?.displayName || id,
            baseURL: config.baseURL || "", protocol: config.api || "openai-completions",
            modelIds: (config.models || []).map((model) => model.id),
            custom: !entry || entry.declared, removable: !form.base.providers?.[id],
            credentialConfigured: credential.configured,
          };
        }));
        result = { ok: true, revision: fingerprint(form), providers,
          catalog: directory.filter((entry) => !entry.declared).map((entry) => ({
            id: entry.provider, name: entry.displayName || entry.provider, baseURL: entry.defaultBaseURL || "",
          })),
        };
      }
    } catch { result = { ok: false, reason: "rejected" }; }
    process.stdout.write("\nPORACODE_MODEL_PROVIDERS_V1=" + JSON.stringify(result) + "\n", () => process.exit(0));
  }).catch(() => process.exit(1));
}
"#;

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::print_stdout)]

    use std::io::Read as _;

    use super::*;

    const FAKE: &str = "PORACODE_TEST_FAKE_HARNESS";

    /// Stands in for `dsh`: this test binary, answering with what it was sent.
    #[test]
    fn fake_harness() {
        if std::env::var_os(FAKE).is_none() {
            return;
        }
        let mut input = String::new();
        std::io::stdin().read_to_string(&mut input).unwrap();
        println!("\n{RESULT_PREFIX}{input}");
    }

    fn fake_command(answer: bool) -> Command {
        let mut command = Command::new(std::env::current_exe().unwrap());
        let filter = concat!(module_path!(), "::fake_harness")
            .split_once("::")
            .unwrap()
            .1;
        command.args(["--exact", filter, "--nocapture"]);
        if answer {
            command.env(FAKE, "1");
        }
        command
    }

    #[test]
    fn the_request_and_its_key_travel_over_stdin_only() {
        let request = json!({ "action": "save", "apiKey": "fixture-secret" });
        let mut staged = None;
        let result = run(
            |patch| {
                let patch = std::path::PathBuf::from(patch);
                let directory = patch.parent().unwrap();
                for file in ["providers.json", "bridge.mjs"] {
                    let text = std::fs::read_to_string(directory.join(file)).unwrap();
                    assert!(!text.contains("fixture-secret"));
                }
                staged = Some(directory.to_owned());
                Ok(fake_command(true))
            },
            &request,
        );
        assert_eq!(result.unwrap(), request);
        assert!(!staged.unwrap().exists());
    }

    #[test]
    fn inside_a_distribution_the_key_still_travels_over_stdin_only() {
        let request = json!({ "action": "save", "apiKey": "fixture-secret" });
        let result = run_in_distro(
            |args| {
                assert_eq!(args[..2], ["-c", DISTRO_RUN]);
                assert_eq!(args[3], BRIDGE);
                assert!(args.iter().all(|arg| !arg.contains("fixture-secret")));
                Ok(fake_command(true))
            },
            &request,
        );
        assert_eq!(result.unwrap(), request);
    }

    #[cfg(unix)]
    #[test]
    fn the_distribution_script_stages_both_files_and_removes_them() {
        use std::os::unix::fs::PermissionsExt as _;

        let bin = tempfile::tempdir().unwrap();
        let dsh = bin.path().join("dsh");
        // Answers with where the plugin was staged and what stdin held.
        std::fs::write(
            &dsh,
            format!(
                "#!/bin/sh\ntest -f \"$4\" && test -f \"${{4%/*}}/bridge.mjs\" || exit 1\n\
                 printf '{RESULT_PREFIX}[\"%s\",%s]\\n' \"$4\" \"$(cat)\"\n"
            ),
        )
        .unwrap();
        std::fs::set_permissions(&dsh, std::fs::Permissions::from_mode(0o700)).unwrap();
        let path = format!(
            "{}:{}",
            bin.path().display(),
            std::env::var("PATH").unwrap()
        );
        let request = json!({ "action": "list" });
        let result = run_in_distro(
            |args| {
                let mut command = Command::new("/bin/sh");
                command.args(args).env("PATH", &path);
                Ok(command)
            },
            &request,
        )
        .unwrap();
        assert_eq!(result[1], request);
        assert!(!std::path::Path::new(result[0].as_str().unwrap()).exists());
    }

    #[test]
    fn a_harness_without_a_result_line_is_a_rejection() {
        let result = run(|_| Ok(fake_command(false)), &json!({ "action": "list" }));
        assert_eq!(
            result.unwrap(),
            json!({ "ok": false, "reason": "rejected" })
        );
    }
}

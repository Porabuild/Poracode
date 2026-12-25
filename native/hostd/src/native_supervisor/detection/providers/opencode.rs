//! OpenCode detection, managed `@opencode/cli` binary resolution, V2 HTTP
//! catalog probing (`opencode serve`), catalog availability filtering, and
//! sub-provider / variant / context-window extraction.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::thread;
use std::time::{Duration, Instant};

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use serde_json::{Map, Value, json};

use crate::native_supervisor::detection::binary::{
    InteractiveProbe, build_probe_command, parse_semver_triplet, read_binary_version_bounded,
    resolve_binary_with_search, run_command_with_timeout, spawn_interactive_probe, user_home_dir,
};
use crate::native_supervisor::detection::capabilities::{
    ProbedCapabilities, ProviderStatusOverlay, build_context_size_capabilities, capitalize_segment,
    make_model_option, sort_efforts_canonical,
};
use crate::native_supervisor::detection::providers::{InstalledExecutable, ManagedInstall};
use crate::native_supervisor::providers::opencode_commands::slash_commands;

pub(crate) mod legacy;

const OPENCODE_PREFERRED_DEFAULT_EFFORT: &str = "max";
const OPENCODE_MIN_VERSION: (u32, u32, u32) = (2, 4, 1);
/// The app's shared `provider.versionUnsupported` message.
const UNSUPPORTED_VERSION: &str =
    "The installed provider version is unsupported. Update it in provider settings.";

/// Where the host's installer puts the CLI, under the user's home. The package
/// names its binary `opencode.exe` on every platform.
const MANAGED_BINARY: &str = ".opencode2/node_modules/@opencode/cli/bin/opencode.exe";

pub(crate) const INSTALL: ManagedInstall = ManagedInstall {
    resolve: install,
    wsl_home: &[MANAGED_BINARY],
};

/// A stable release of the protocol major the host speaks.
fn supported_version(version: &str) -> bool {
    version.split('.').count() == 3
        && version.bytes().all(|c| c.is_ascii_digit() || c == b'.')
        && parse_semver_triplet(version)
            .is_some_and(|v| v.0 == OPENCODE_MIN_VERSION.0 && v >= OPENCODE_MIN_VERSION)
}

fn install(custom_dirs: Option<&[PathBuf]>) -> Option<InstalledExecutable> {
    let (path, version) = resolve_opencode_binary(custom_dirs)?;
    let refusal = version
        .as_deref()
        .filter(|version| !supported_version(version))
        .map(|_| UNSUPPORTED_VERSION);
    Some(InstalledExecutable { path, refusal })
}

fn managed_opencode_binary(home: &Path) -> Option<PathBuf> {
    let candidate = MANAGED_BINARY
        .split('/')
        .fold(home.to_path_buf(), |path, part| path.join(part));
    if candidate.is_file() {
        return Some(candidate);
    }
    let previous = candidate.with_file_name("opencode");
    (!cfg!(windows) && previous.is_file()).then_some(previous)
}

/// The executable `path` stands for. OpenCode 2.0 left `opencode2` behind as a
/// stub that prints a rename notice and exits; the real executable sits beside
/// it or inside its package.
fn usable_binary(path: PathBuf) -> Option<PathBuf> {
    let target = fs::canonicalize(&path).unwrap_or_else(|_| path.clone());
    if is_opencode_1_package_path(&path) || is_opencode_1_package_path(&target) {
        return None;
    }
    let is_stub = target
        .file_name()
        .and_then(|name| name.to_str())
        .is_some_and(|name| {
            ["opencode2.cjs", "opencode2.cmd", "opencode2.ps1"]
                .iter()
                .any(|stub| name.eq_ignore_ascii_case(stub))
        });
    if !is_stub {
        return Some(path);
    }
    let directory = path.parent()?;
    let beside = directory.join("opencode.exe");
    if beside.is_file() {
        return Some(beside);
    }
    // A link names the stub inside its package, a Windows shim sits beside it.
    [directory, target.parent()?].iter().find_map(|root| {
        let packaged = root.join("node_modules/@opencode/cli/bin/opencode.exe");
        let sibling = root.join("opencode.exe");
        [sibling, packaged].into_iter().find(|path| path.is_file())
    })
}

fn is_opencode_1_package_path(path: &Path) -> bool {
    let norm = path.to_string_lossy().replace('\\', "/");
    norm.contains("/opencode-ai/") && !norm.contains("/@opencode/")
}

fn is_loopback_base_url(url_str: &str) -> bool {
    let Ok(parsed) = url::Url::parse(url_str) else {
        return false;
    };
    if !matches!(parsed.scheme(), "http" | "https") {
        return false;
    }
    matches!(
        parsed.host_str(),
        Some("127.0.0.1" | "localhost" | "[::1]" | "::1")
    )
}

pub fn resolve_opencode_binary(
    custom_dirs: Option<&[PathBuf]>,
) -> Option<(PathBuf, Option<String>)> {
    let managed = user_home_dir()
        .filter(|_| custom_dirs.is_none())
        .and_then(|home| managed_opencode_binary(&home));
    let candidates = [
        managed,
        resolve_binary_with_search("opencode", custom_dirs),
        resolve_binary_with_search("opencode2", custom_dirs),
    ]
    .into_iter()
    .flatten()
    .filter_map(usable_binary);

    let empty_env = BTreeMap::new();
    let mut fallback: Option<(PathBuf, Option<String>)> = None;
    for candidate in candidates {
        let ver = read_binary_version_bounded(
            &candidate,
            &["--version"],
            &empty_env,
            Duration::from_secs(5),
        );
        if ver.as_deref().is_some_and(supported_version) {
            return Some((candidate, ver));
        }
        if fallback.is_none() {
            fallback = Some((candidate, ver));
        }
    }
    fallback
}

fn has_configured_auth(val: &Value) -> bool {
    let settings = &val["settings"];
    for key in ["apiKey", "authToken", "accessToken"] {
        if settings[key].as_str().is_some_and(|s| !s.trim().is_empty()) {
            return true;
        }
    }
    if let Some(headers) = settings["headers"].as_object() {
        for (k, v) in headers {
            let kl = k.to_ascii_lowercase();
            if (kl == "authorization" || kl.ends_with("api-key"))
                && v.as_str().is_some_and(|s| !s.trim().is_empty())
            {
                return true;
            }
        }
    }
    false
}

/// The built-in Ollama provider on a loopback endpoint.
fn is_loopback_ollama_provider(provider: &Value) -> bool {
    if provider["id"] != "ollama"
        || provider["package"] != "@opencode/ai/providers/openai-compatible"
    {
        return false;
    }
    let base_url = provider["settings"]["baseURL"]
        .as_str()
        .or_else(|| provider["settings"]["baseUrl"].as_str())
        .map(str::trim)
        .filter(|url| !url.is_empty())
        .unwrap_or("http://127.0.0.1:11434");
    url::Url::parse(base_url).is_ok_and(|url| {
        matches!(url.scheme(), "http" | "https")
            && match url.host() {
                Some(url::Host::Domain(host)) => host == "localhost",
                Some(url::Host::Ipv4(host)) => host.is_loopback(),
                Some(url::Host::Ipv6(host)) => host.is_loopback(),
                None => false,
            }
    })
}

/// A model Ollama runs on its own servers, which needs an account.
fn is_cloud_tag(model: &str) -> bool {
    let model = model.to_ascii_lowercase();
    model == "cloud" || model.ends_with(":cloud") || model.ends_with("-cloud")
}

/// A sign-in command a terminal runs as typed, spaces in the path included.
fn auth_login_command(path: &str) -> String {
    if cfg!(windows) {
        format!("& '{}' auth login", path.replace('\'', "''"))
    } else {
        format!("'{}' auth login", path.replace('\'', "'\\''"))
    }
}

pub fn available_opencode_catalog(
    models_raw: &[Value],
    providers_raw: &[Value],
    integrations_raw: &[Value],
    default_model_raw: Option<&Value>,
    agents_raw: &[Value],
) -> (ProbedCapabilities, Option<String>, Option<Value>) {
    let integrations_by_id: HashMap<&str, &Value> = integrations_raw
        .iter()
        .filter_map(|i| Some((i["id"].as_str()?, i)))
        .collect();

    let mut enabled_provider_ids = HashSet::new();
    let mut auth_provider_ids = HashSet::new();
    let mut provider_names: HashMap<String, String> = HashMap::new();
    let mut credential_free_ollama = false;

    for p in providers_raw {
        let Some(pid) = p["id"].as_str().filter(|s| !s.is_empty()) else {
            continue;
        };
        if p["activation"].as_str() == Some("disabled") {
            continue;
        }
        enabled_provider_ids.insert(pid.to_owned());
        let name = p["name"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(pid);
        provider_names.insert(pid.to_owned(), name.to_owned());

        let integration_id = p["integrationID"]
            .as_str()
            .or_else(|| p["integrationId"].as_str());
        let pkg = p["package"].as_str().unwrap_or("");
        let is_cloud_implicit = pkg.starts_with("@opencode/ai/providers/amazon-bedrock")
            || pkg.starts_with("@opencode/ai/providers/google-vertex");
        let is_connected = match integration_id {
            None => true,
            Some(iid) => integrations_by_id.get(iid).is_none_or(|integ| {
                integ["connections"]
                    .as_array()
                    .is_some_and(|c| !c.is_empty())
            }),
        };
        if is_connected || is_cloud_implicit || has_configured_auth(p) {
            auth_provider_ids.insert(pid.to_owned());
        }
        if is_loopback_ollama_provider(p) {
            credential_free_ollama = true;
        }
    }

    let mut available_models: Vec<(String, String, Vec<String>, Option<u64>)> = Vec::new();
    let mut available_provider_ids = auth_provider_ids.clone();
    let mut has_ollama_model = false;

    for m in models_raw {
        if m["enabled"].as_bool() == Some(false) {
            continue;
        }
        let Some(pid) = m["providerID"]
            .as_str()
            .or_else(|| m["providerId"].as_str())
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        let Some(mid) = m["id"].as_str().filter(|s| !s.is_empty()) else {
            continue;
        };
        if !enabled_provider_ids.contains(pid) {
            continue;
        }
        let variants: Vec<String> = m["variants"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|v| v["id"].as_str().map(str::to_owned))
            .collect();
        let variant_auth = m["variants"]
            .as_array()
            .is_some_and(|arr| arr.iter().any(has_configured_auth));
        if !(auth_provider_ids.contains(pid) || has_configured_auth(m) || variant_auth) {
            continue;
        }
        available_provider_ids.insert(pid.to_owned());
        if pid == "ollama" && !is_cloud_tag(mid) && !m["modelID"].as_str().is_some_and(is_cloud_tag)
        {
            has_ollama_model = true;
        }
        let full_id = format!("{pid}/{mid}");
        let label = m["name"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(&full_id)
            .to_owned();
        let ctx = m["limit"]["context"].as_u64().filter(|&c| c > 0);
        available_models.push((full_id, label, variants, ctx));
    }

    available_models.sort_by(|a, b| {
        a.1.to_lowercase()
            .cmp(&b.1.to_lowercase())
            .then(a.1.cmp(&b.1))
    });

    let mut models_out = Vec::with_capacity(available_models.len());
    let mut model_efforts = Map::new();
    let mut model_tokens = BTreeMap::new();
    let mut model_variants_by_id: HashMap<String, Vec<String>> = HashMap::new();

    for (full_id, label, variants, ctx) in available_models {
        models_out.push(make_model_option(&full_id, &label, None, None));
        model_efforts.insert(full_id.clone(), json!(variants));
        model_variants_by_id.insert(full_id.clone(), variants);
        if let Some(c) = ctx {
            model_tokens.insert(full_id, c);
        }
    }

    let sub_providers: Vec<Value> = providers_raw
        .iter()
        .filter_map(|p| {
            let pid = p["id"].as_str()?;
            if !available_provider_ids.contains(pid) {
                return None;
            }
            let pname = provider_names.get(pid).map(String::as_str).unwrap_or(pid);
            Some(json!({ "id": pid, "label": pname }))
        })
        .collect();

    let default_model_id = default_model_raw.and_then(|d| {
        let pid = d["providerID"]
            .as_str()
            .or_else(|| d["providerId"].as_str())?;
        let mid = d["id"].as_str()?;
        Some(format!("{pid}/{mid}"))
    });
    let default_efforts = default_model_id
        .as_deref()
        .and_then(|id| model_variants_by_id.get(id))
        .map(|v| sort_efforts_canonical(v))
        .unwrap_or_default();
    let default_effort = if default_efforts
        .iter()
        .any(|e| e == OPENCODE_PREFERRED_DEFAULT_EFFORT)
    {
        Some(OPENCODE_PREFERRED_DEFAULT_EFFORT.to_owned())
    } else {
        default_efforts.first().cloned()
    };

    let has_plan = agents_raw.iter().any(|a| {
        a["id"].as_str() == Some("plan")
            && a["hidden"].as_bool() != Some(true)
            && a["mode"].as_str() != Some("subagent")
    });
    let modes = if has_plan || agents_raw.is_empty() {
        vec!["agent".to_owned(), "plan".to_owned()]
    } else {
        vec!["agent".to_owned()]
    };

    let (context_sizes, model_context_sizes) = match build_context_size_capabilities(&model_tokens)
    {
        Some((cs, mcs)) => (Some(cs), Some(mcs)),
        None => (None, None),
    };

    // An environment key signs a provider in without being an account.
    let signed_in = integrations_raw.iter().any(|integration| {
        integration["connections"]
            .as_array()
            .is_some_and(|connections| !connections.is_empty())
    });
    let authenticated = signed_in || (credential_free_ollama && has_ollama_model);
    let auth_state = if !integrations_raw.is_empty() {
        Some(if authenticated {
            "authenticated".to_owned()
        } else {
            "missing".to_owned()
        })
    } else {
        None
    };
    let provider_metadata = accounts_metadata(integrations_raw, &[]);

    let caps = ProbedCapabilities {
        models: models_out,
        sub_providers: (!sub_providers.is_empty()).then_some(sub_providers),
        efforts: (!default_efforts.is_empty()).then_some(default_efforts),
        default_effort,
        model_efforts: (!model_efforts.is_empty()).then_some(model_efforts),
        context_sizes,
        model_context_sizes,
        modes: Some(modes),
        ..ProbedCapabilities::default()
    };
    (caps, auth_state, provider_metadata)
}

/// The V2 HTTP API of a running `opencode serve`.
pub(crate) struct OpenCodeApi {
    base: String,
    authorization: String,
    location: String,
    /// The directory `location` names, as the server sees it.
    directory: String,
    agent: ureq::Agent,
}

impl OpenCodeApi {
    /// `base` must be a loopback address: the password travels with every call.
    pub(crate) fn new(base: &str, password: &str) -> Option<Self> {
        if !is_loopback_base_url(base) {
            return None;
        }
        // The directory is named to the server, which may run in a distribution.
        let home = match crate::native_supervisor::detection::probe_scope::current() {
            Some(distro) => distro
                .env
                .get("HOME")
                .cloned()
                .unwrap_or_else(|| "/".to_owned()),
            None => user_home_dir()
                .unwrap_or_else(|| PathBuf::from("."))
                .to_string_lossy()
                .into_owned(),
        };
        Some(Self {
            base: base.to_owned(),
            authorization: format!("Basic {}", STANDARD.encode(format!("opencode:{password}"))),
            location: form_urlencoded::Serializer::new(String::new())
                .append_pair("location[directory]", &home)
                .finish(),
            directory: home,
            agent: ureq::Agent::config_builder()
                .proxy(None)
                .http_status_as_error(false)
                .max_redirects(0)
                .timeout_global(Some(Duration::from_secs(10)))
                .build()
                .into(),
        })
    }

    pub(crate) fn get(&self, path: &str) -> Result<Value, String> {
        self.read(&format!("{}{path}?{}", self.base, self.location))
    }

    /// [`Self::get`] with parameters of the request's own.
    pub(crate) fn get_query(&self, path: &str, query: &[(&str, String)]) -> Result<Value, String> {
        self.read(&format!(
            "{}{path}?{}&{}",
            self.base,
            self.location,
            form_urlencoded::Serializer::new(String::new())
                .extend_pairs(query)
                .finish()
        ))
    }

    /// [`Self::get_query`] for another directory than the server's.
    pub(crate) fn get_in(
        &self,
        directory: &str,
        path: &str,
        query: &[(&str, String)],
    ) -> Result<Value, String> {
        self.read(&format!(
            "{}{path}?{}",
            self.base,
            form_urlencoded::Serializer::new(String::new())
                .append_pair("location[directory]", directory)
                .extend_pairs(query)
                .finish()
        ))
    }

    /// A `POST` without a body.
    pub(crate) fn post_empty(&self, path: &str) -> Result<(), String> {
        let response = self
            .agent
            .post(format!("{}{path}", self.base))
            .header("Authorization", &self.authorization)
            .send_empty()
            .map_err(|_| "OpenCode did not answer.".to_owned())?;
        match response.status().as_u16() {
            200 | 204 => Ok(()),
            status => Err(format!("OpenCode answered with status {status}.")),
        }
    }

    fn read(&self, url: &str) -> Result<Value, String> {
        let response = self
            .agent
            .get(url)
            .header("Authorization", &self.authorization)
            .header("Accept", "application/json")
            .call()
            .map_err(|_| "OpenCode did not answer.".to_owned())?;
        let status = response.status().as_u16();
        if status != 200 {
            return Err(format!("OpenCode answered with status {status}."));
        }
        let mut raw = Vec::new();
        response
            .into_body()
            .as_reader()
            .take(8 * 1024 * 1024)
            .read_to_end(&mut raw)
            .map_err(|_| "OpenCode did not answer.".to_owned())?;
        serde_json::from_slice(&raw).map_err(|_| "OpenCode sent an unreadable answer.".to_owned())
    }

    /// Ask the server to do something. The answer is `null` for 204.
    pub(crate) fn post(&self, path: &str, body: &Value) -> Result<Value, String> {
        let url = format!("{}{path}?{}", self.base, self.location);
        let response = self
            .agent
            .post(&url)
            .header("Authorization", &self.authorization)
            .header("Content-Type", "application/json")
            .send(body.to_string().as_str())
            .map_err(|_| "OpenCode did not answer.".to_owned())?;
        match response.status().as_u16() {
            204 => Ok(Value::Null),
            200 => {
                let mut raw = Vec::new();
                response
                    .into_body()
                    .as_reader()
                    .take(8 * 1024 * 1024)
                    .read_to_end(&mut raw)
                    .map_err(|_| "OpenCode did not answer.".to_owned())?;
                serde_json::from_slice(&raw)
                    .map_err(|_| "OpenCode sent an unreadable answer.".to_owned())
            }
            status => Err(format!("OpenCode answered with status {status}.")),
        }
    }

    pub(crate) fn delete(&self, path: &str) -> Result<(), String> {
        let response = self
            .agent
            .delete(format!("{}{path}", self.base))
            .header("Authorization", &self.authorization)
            .call()
            .map_err(|_| "OpenCode did not answer.".to_owned())?;
        match response.status().as_u16() {
            200 | 204 => Ok(()),
            status => Err(format!("OpenCode answered with status {status}.")),
        }
    }

    /// Models and integrations come from plugins, which load after the server
    /// starts listening.
    pub(crate) fn await_activation(&self) {
        let deadline = Instant::now() + Duration::from_secs(15);
        while !self
            .get("/api/plugin")
            .is_ok_and(|plugins| plugins["data"].as_array().is_some_and(|a| !a.is_empty()))
            && Instant::now() < deadline
        {
            thread::sleep(Duration::from_millis(200));
        }
    }
}

/// An `opencode serve` of this host's own, stopped when dropped.
pub(crate) struct OpenCodeServer {
    pub(crate) api: OpenCodeApi,
    _process: InteractiveProbe<String>,
}

pub(crate) fn start_opencode_server(
    bin: &Path,
    env: &BTreeMap<String, String>,
) -> Option<OpenCodeServer> {
    let mut cmd = build_probe_command(
        bin,
        &["serve", "--hostname=127.0.0.1", "--port=0", "--print-logs"],
        env,
        user_home_dir().as_deref(),
    );
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());

    let probe =
        spawn_interactive_probe(cmd, "opencode-probe-stdout", |line| Some(line.to_owned()))?;
    let rx = &probe.rx;

    let deadline = Instant::now() + Duration::from_secs(15);
    let mut base_url: Option<String> = None;
    let mut password: Option<String> = None;

    while base_url.is_none() || password.is_none() {
        let rem = deadline.saturating_duration_since(Instant::now());
        if rem.is_zero() {
            break;
        }
        let Ok(line) = rx.recv_timeout(rem) else {
            break;
        };
        if let Some(pos) = line.find("server listening") {
            let rest = &line[pos..];
            if let Some(url_start) = rest.find("http://").or_else(|| rest.find("https://")) {
                let url = rest[url_start..]
                    .split_whitespace()
                    .next()
                    .unwrap_or("")
                    .trim_end_matches('/')
                    .to_owned();
                if !url.is_empty() {
                    base_url = Some(url);
                }
            }
        }
        if let Some(pos) = line.find("server password ") {
            let pw = &line[pos + "server password ".len()..];
            let pw_trimmed = pw.split_whitespace().next().unwrap_or("").trim();
            if !pw_trimmed.is_empty() {
                password = Some(pw_trimmed.to_owned());
            }
        }
    }

    let (Some(base), Some(pw)) = (base_url, password) else {
        return None;
    };
    Some(OpenCodeServer {
        api: OpenCodeApi::new(&base, &pw)?,
        _process: probe,
    })
}

fn spawn_opencode_v2_probe(
    bin: &Path,
    env: &BTreeMap<String, String>,
) -> Option<(ProbedCapabilities, Option<String>, Option<Value>)> {
    let server = start_opencode_server(bin, env)?;
    server.api.await_activation();
    // Before the integrations are read, so they count the earlier keys.
    let earlier = legacy::sync(bin, env, &server.api);
    let get_json = |path: &str| server.api.get(path).ok();

    let models_val = get_json("/api/model");
    let providers_val = get_json("/api/provider");
    let integrations_val = get_json("/api/integration");
    let default_model_val = get_json("/api/model/default");
    let agents_val = get_json("/api/agent");
    let commands_val = get_json("/api/command");
    let skills_val = get_json("/api/skill");
    let commands_listed = commands_val.is_some() || skills_val.is_some() || agents_val.is_some();
    let commands = slash_commands(
        commands_val.as_ref(),
        skills_val.as_ref(),
        agents_val.as_ref(),
        &server.api.directory,
    );

    drop(server);

    let models_raw = models_val
        .as_ref()
        .and_then(|v| v["data"].as_array().or_else(|| v.as_array()))
        .cloned()
        .unwrap_or_default();
    let providers_raw = providers_val
        .as_ref()
        .and_then(|v| v["data"].as_array().or_else(|| v.as_array()))
        .cloned()
        .unwrap_or_default();
    if models_raw.is_empty() && providers_raw.is_empty() {
        return None;
    }
    let integrations_raw = integrations_val
        .as_ref()
        .and_then(|v| v["data"].as_array().or_else(|| v.as_array()))
        .cloned()
        .unwrap_or_default();
    let agents_raw = agents_val
        .as_ref()
        .and_then(|v| v["data"].as_array().or_else(|| v.as_array()))
        .cloned()
        .unwrap_or_default();
    let default_model_unwrapped = default_model_val
        .as_ref()
        .and_then(|v| v.get("data").or(Some(v)));

    let (mut capabilities, auth_state, _) = available_opencode_catalog(
        &models_raw,
        &providers_raw,
        &integrations_raw,
        default_model_unwrapped,
        &agents_raw,
    );
    capabilities.slash_commands = commands_listed.then_some(commands);
    let metadata = accounts_metadata(&integrations_raw, &earlier);
    Some((capabilities, auth_state, metadata))
}

/// The accounts Settings can sign out: one row per stored credential, since a
/// provider can hold several and each is removed by its own id, then the grants
/// only an earlier database holds. Environment keys are not stored credentials.
pub(crate) fn account_rows(
    integrations: &[Value],
    earlier: &[legacy::EarlierAccount],
) -> Vec<Value> {
    let text = |value: &Value| value.as_str().unwrap_or_default().trim().to_owned();
    let mut rows = Vec::new();
    for integration in integrations {
        let name = text(&integration["name"]);
        let label = if name.is_empty() {
            text(&integration["id"])
        } else {
            name.clone()
        };
        for connection in integration["connections"].as_array().into_iter().flatten() {
            let Some(id) = connection["id"].as_str() else {
                continue;
            };
            if connection["type"] != "credential" {
                continue;
            }
            let mut row = json!({"id": id, "label": label});
            let detail = text(&connection["label"]);
            if !detail.is_empty() && detail != name {
                row["detail"] = Value::from(detail);
            }
            rows.push(row);
        }
    }
    for account in earlier {
        if rows.iter().any(|row| row["id"] == account.id.as_str()) {
            continue;
        }
        let name = integrations
            .iter()
            .find(|integration| integration["id"] == account.integration.as_str())
            .map(|integration| text(&integration["name"]))
            .filter(|name| !name.is_empty())
            .unwrap_or_else(|| account.integration.clone());
        let label = match account.label.trim() {
            "" => name,
            label => format!("{name} \u{b7} {label}"),
        };
        rows.push(json!({"id": account.id, "label": label,
            "detail": "Previous sessions; sign in again for new threads."}));
    }
    rows
}

fn accounts_metadata(integrations: &[Value], earlier: &[legacy::EarlierAccount]) -> Option<Value> {
    let rows = account_rows(integrations, earlier);
    (!rows.is_empty()).then(|| json!({ "connectedProviders": rows }))
}

fn humanize_opencode_segment(s: &str) -> String {
    s.split(['-', '_'])
        .filter(|p| !p.is_empty())
        .map(capitalize_segment)
        .collect::<Vec<_>>()
        .join(" ")
}

fn probe_opencode_models_cli_humanized(
    bin: &Path,
    env: &BTreeMap<String, String>,
) -> Option<ProbedCapabilities> {
    let out = run_command_with_timeout(bin, &["models"], env, None, Duration::from_secs(5));
    if !out.ok {
        return None;
    }
    let mut models = Vec::new();
    let mut seen_sub = HashSet::new();
    let mut sub_providers = Vec::new();
    for line in out.stdout.lines() {
        let id = line.trim();
        let Some((prov, model_part)) = id.split_once('/') else {
            continue;
        };
        if prov.is_empty() || model_part.is_empty() {
            continue;
        }
        let label = humanize_opencode_segment(model_part);
        models.push(make_model_option(id, &label, None, None));
        if seen_sub.insert(prov.to_owned()) {
            sub_providers.push(json!({
                "id": prov,
                "label": humanize_opencode_segment(prov),
            }));
        }
    }
    if models.is_empty() {
        return None;
    }
    models.sort_by(|a, b| {
        let la = a["label"].as_str().unwrap_or("");
        let lb = b["label"].as_str().unwrap_or("");
        la.to_lowercase().cmp(&lb.to_lowercase())
    });
    Some(ProbedCapabilities {
        models,
        sub_providers: (!sub_providers.is_empty()).then_some(sub_providers),
        ..ProbedCapabilities::default()
    })
}

fn read_opencode_legacy_auth_connected() -> Option<Value> {
    let home = user_home_dir()?;
    let path = home.join(".local/share/opencode/auth.json");
    let text = fs::read_to_string(path).ok()?;
    let obj = serde_json::from_str::<Value>(&text)
        .ok()?
        .as_object()?
        .clone();
    let connected: Vec<Value> = obj
        .keys()
        .map(|k| json!({ "id": k, "label": humanize_opencode_segment(k) }))
        .collect();
    (!connected.is_empty()).then(|| json!({ "connectedProviders": connected }))
}

pub fn probe_opencode(
    bin: Option<&Path>,
    version: Option<&str>,
    instance_env: Option<&BTreeMap<String, String>>,
) -> ProviderStatusOverlay {
    let env = instance_env.cloned().unwrap_or_default();
    let mut caps = ProbedCapabilities {
        models: vec![make_model_option(
            "anthropic/claude-sonnet-4-5",
            "Claude Sonnet 4.5",
            None,
            None,
        )],
        modes: Some(vec!["agent".to_owned(), "plan".to_owned()]),
        approval_policies: Some(vec![
            json!({ "id": "default", "label": "Default" }),
            json!({ "id": "yolo", "label": "Trusted" }),
        ]),
        default_approval_policy: Some("yolo".to_owned()),
        bypass_permissions: Some(json!({ "approvalPolicy": "yolo" })),
        supports_text_only_one_shot: Some(true),
        reports_skill_catalog: Some(true),
        utility_rank: Some(71),
        presentation_mode: Some("gui".to_owned()),
        presentation_modes: Some(vec!["terminal".to_owned(), "gui".to_owned()]),
        mcp_scope: Some(json!({ "terminal": "launch", "gui": "always" })),
        crossagent_mcp_routing: Some("provider-session".to_owned()),
        ..ProbedCapabilities::default()
    };

    let mut auth_state = None;
    let mut provider_metadata = None;
    let usable = bin.and_then(|path| usable_binary(path.to_owned()));
    let effective_bin = usable.as_deref();

    let can_probe_v2 = version.is_none_or(supported_version);

    if let Some(exe) = effective_bin {
        if can_probe_v2
            && let Some((v2_caps, v2_auth, v2_meta)) = spawn_opencode_v2_probe(exe, &env)
        {
            if !v2_caps.models.is_empty() {
                caps.models = v2_caps.models;
            }
            if v2_caps.sub_providers.is_some() {
                caps.sub_providers = v2_caps.sub_providers;
            }
            if v2_caps.efforts.is_some() {
                caps.efforts = v2_caps.efforts;
            }
            if v2_caps.default_effort.is_some() {
                caps.default_effort = v2_caps.default_effort;
            }
            if v2_caps.model_efforts.is_some() {
                caps.model_efforts = v2_caps.model_efforts;
            }
            if v2_caps.context_sizes.is_some() {
                caps.context_sizes = v2_caps.context_sizes;
            }
            if v2_caps.model_context_sizes.is_some() {
                caps.model_context_sizes = v2_caps.model_context_sizes;
            }
            if v2_caps.modes.is_some() {
                caps.modes = v2_caps.modes;
            }
            caps.slash_commands = v2_caps.slash_commands;
            auth_state = v2_auth;
            provider_metadata = v2_meta;
        } else if let Some(cli_caps) = probe_opencode_models_cli_humanized(exe, &env) {
            caps.models = cli_caps.models;
            caps.sub_providers = cli_caps.sub_providers;
        }
    }

    if provider_metadata.is_none() {
        provider_metadata = read_opencode_legacy_auth_connected();
    }

    let login_cmd = effective_bin
        .map(|p| auth_login_command(&p.display().to_string()))
        .or_else(|| Some("opencode auth login".to_owned()));

    ProviderStatusOverlay {
        auth_state,
        login_command: login_cmd,
        provider_metadata,
        update: Some(json!({
            "latestVersionUrls": ["https://registry.npmjs.org/@opencode%2Fcli/latest"],
        })),
        capabilities: caps,
        ..ProviderStatusOverlay::default()
    }
}

/// The private provider a local profile registers, so upstream model ids that
/// contain slashes reach the endpoint unchanged.
pub(crate) const LOCAL_PROVIDER_ID: &str = "poracode-profile";

/// A profile pointed at a local model offers that model alone and needs no
/// account. Nothing of the base agent's catalog or identity belongs to it.
pub(super) fn apply_local_profile(status: &mut Value, config: &Value, label: &str) {
    let model = config["model"].as_str().map(str::trim);
    let Some(model) = model.filter(|model| !model.is_empty() && config["connection"] == "local")
    else {
        return;
    };
    let Some(status) = status.as_object_mut() else {
        return;
    };
    status.insert("authState".into(), json!("authenticated"));
    for key in [
        "providerMetadata",
        "loginCommand",
        "loginCommandDisplay",
        "authMethods",
        "authLogoutSupported",
    ] {
        status.remove(key);
    }
    let Some(capabilities) = status
        .get_mut("capabilities")
        .and_then(Value::as_object_mut)
    else {
        return;
    };
    for key in [
        "defaultEffort",
        "defaultHiddenModels",
        "modelDefaultEfforts",
        "modelSubProvider",
        "modelFamilies",
        "contextSizes",
        "modelContextSizes",
        "defaultContextSize",
        "fastModels",
        "thinkingModels",
        "slashCommands",
    ] {
        capabilities.remove(key);
    }
    let route = format!("{LOCAL_PROVIDER_ID}/{model}");
    capabilities.insert("models".into(), json!([{"id": route, "label": model}]));
    capabilities.insert("efforts".into(), json!([]));
    capabilities.insert("modelEfforts".into(), json!({}));
    capabilities.insert(
        "subProviders".into(),
        json!([{"id": LOCAL_PROVIDER_ID, "label": label}]),
    );
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used)]
mod tests {
    use super::*;

    /// The status of the profile `config` after a probe of the base account.
    fn profile_status(config: Value) -> Value {
        use super::super::{apply_profile_capabilities, parse_configured_agent_instances};
        let settings = json!({"agentInstances":{"work":{
            "driver":"opencode", "displayName":"Work", "config":config}}});
        let instance = parse_configured_agent_instances(&settings).remove(0);
        let mut status = json!({"authState":"unauthenticated", "loginCommand":"opencode auth login",
            "capabilities":{"models":[{"id":"openai/gpt","label":"GPT"}], "defaultEffort":"high",
                "efforts":["high"], "slashCommands":[{"name":"base"}]}});
        apply_profile_capabilities(&mut status, &instance);
        status
    }

    #[test]
    fn only_a_local_ollama_model_needs_no_account() {
        let provider = |id: &str, url: &str| {
            json!({"id":id, "package":"@opencode/ai/providers/openai-compatible",
                "settings":{"baseURL":url}})
        };
        assert!(is_loopback_ollama_provider(&provider("ollama", "")));
        assert!(is_loopback_ollama_provider(&provider(
            "ollama",
            "http://[::1]:11434/v1"
        )));
        assert!(!is_loopback_ollama_provider(&provider(
            "ollama",
            "https://ollama.example.test/v1"
        )));
        assert!(!is_loopback_ollama_provider(&provider("my-ollama", "")));
        assert!(is_cloud_tag("gpt-oss:120b-cloud") && is_cloud_tag("qwen3:cloud"));
        assert!(!is_cloud_tag("gpt-oss:20b"));
    }

    #[test]
    fn the_login_command_keeps_a_spaced_path_whole() {
        let command = auth_login_command("C:/Users/Some One/it's/opencode.cmd");
        if cfg!(windows) {
            assert_eq!(
                command,
                "& 'C:/Users/Some One/it''s/opencode.cmd' auth login"
            );
        } else {
            assert_eq!(
                command,
                "'C:/Users/Some One/it'\\''s/opencode.cmd' auth login"
            );
        }
    }

    #[test]
    fn a_local_profile_offers_only_its_model_and_needs_no_account() {
        let status = profile_status(json!({"connection":"local",
            "endpoint":"http://127.0.0.1:11434/v1", "model":"openai/gpt-oss:20b"}));
        assert_eq!(status["authState"], "authenticated");
        assert!(status.get("loginCommand").is_none());
        let capabilities = &status["capabilities"];
        assert_eq!(
            capabilities["models"],
            json!([{"id":"poracode-profile/openai/gpt-oss:20b", "label":"openai/gpt-oss:20b"}])
        );
        assert_eq!(capabilities["efforts"], json!([]));
        assert!(capabilities.get("defaultEffort").is_none());
        assert!(capabilities.get("slashCommands").is_none());
        assert_eq!(capabilities["subProviders"][0]["id"], "poracode-profile");
    }

    #[test]
    fn an_account_profile_keeps_the_base_catalog() {
        let status = profile_status(json!({"connection":"agent"}));
        assert_eq!(status["authState"], "unauthenticated");
        assert_eq!(status["capabilities"]["models"][0]["id"], "openai/gpt");
    }

    #[test]
    fn only_stable_supported_protocol_versions_are_preferred() {
        assert!(supported_version("2.4.1"));
        assert!(supported_version("2.6.7"));
        for other in ["2.0.28", "2.6.7-beta.1", "3.0.0", "2.6.7.1"] {
            assert!(!supported_version(other));
        }
    }

    #[test]
    fn migration_notice_is_never_used_as_a_runtime() {
        let dir = tempfile::tempdir().unwrap();
        let stub = dir.path().join("opencode2.cmd");
        fs::write(&stub, "migration notice").unwrap();
        assert!(usable_binary(stub.clone()).is_none());
        let bin = dir.path().join("node_modules/@opencode/cli/bin");
        fs::create_dir_all(&bin).unwrap();
        let cli = bin.join("opencode.exe");
        fs::write(&cli, []).unwrap();
        let found = |path: PathBuf| usable_binary(path).map(|p| fs::canonicalize(p).unwrap());
        let cli = fs::canonicalize(cli).unwrap();
        assert_eq!(found(stub), Some(cli.clone()));
        let alias = bin.join("opencode2.cjs");
        fs::write(&alias, []).unwrap();
        assert_eq!(found(alias), Some(cli));
    }

    #[test]
    fn filters_and_labels_opencode_v2_catalog() {
        let providers = vec![
            json!({ "id": "google-ai-plan", "name": "Google AI Plan", "integrationID": "google" }),
            json!({ "id": "disabled-prov", "name": "Disabled", "activation": "disabled" }),
        ];
        let integrations = vec![json!({
            "id": "google",
            "name": "Google",
            "connections": [{ "id": "conn-1" }],
        })];
        let models = vec![
            json!({
                "id": "gemini-4-hydrogen",
                "providerID": "google-ai-plan",
                "name": "Gemini 4 Hydrogen",
                "enabled": true,
                "limit": { "context": 1_048_576 },
                "variants": [{ "id": "low" }, { "id": "high" }, { "id": "max" }],
            }),
            json!({
                "id": "hidden-model",
                "providerID": "disabled-prov",
                "name": "Hidden",
                "enabled": true,
            }),
        ];
        let def = json!({ "providerID": "google-ai-plan", "id": "gemini-4-hydrogen" });
        let agents = vec![json!({ "id": "plan", "mode": "primary", "hidden": false })];

        let (caps, auth, _meta) =
            available_opencode_catalog(&models, &providers, &integrations, Some(&def), &agents);
        assert_eq!(auth.as_deref(), Some("authenticated"));
        assert_eq!(
            caps.models,
            vec![json!({ "id": "google-ai-plan/gemini-4-hydrogen", "label": "Gemini 4 Hydrogen" })]
        );
        assert_eq!(
            caps.sub_providers,
            Some(vec![
                json!({ "id": "google-ai-plan", "label": "Google AI Plan" })
            ])
        );
        assert_eq!(caps.default_effort.as_deref(), Some("max"));
        assert_eq!(
            caps.context_sizes,
            Some(vec![json!({ "id": "1M", "label": "1M" })])
        );
    }

    #[test]
    fn validates_loopback_v2_urls_and_skips_v1_package_paths() {
        assert!(is_loopback_base_url("http://127.0.0.1:4096"));
        assert!(is_loopback_base_url("http://localhost:4096"));
        assert!(is_loopback_base_url("http://[::1]:4096"));
        assert!(!is_loopback_base_url("http://example.com:4096"));
        assert!(!is_loopback_base_url("file:///tmp/x"));

        assert!(is_opencode_1_package_path(Path::new(
            "/usr/local/lib/node_modules/opencode-ai/bin/opencode"
        )));
        assert!(!is_opencode_1_package_path(Path::new(
            "/home/u/.opencode2/node_modules/@opencode/cli/bin/opencode"
        )));

        let agents = vec![json!({ "id": "build", "mode": "primary", "hidden": false })];
        let (caps, _, _) = available_opencode_catalog(&[], &[], &[], None, &agents);
        assert_eq!(caps.modes, Some(vec!["agent".to_owned()]));
    }

    /// A CLI that answers `--version`, where one is needed.
    fn fake_cli(path: &Path, version: &str) {
        #[cfg(windows)]
        fs::write(path, format!("@echo off\r\necho {version}\r\n")).expect("fake CLI");
        #[cfg(unix)]
        crate::test_script::write_executable(path, &format!("#!/bin/sh\necho {version}\n"));
    }

    const SHIM: &str = if cfg!(windows) { ".cmd" } else { "" };

    #[test]
    fn the_managed_install_has_the_packages_binary_name_everywhere() {
        let home = tempfile::tempdir().expect("home");
        let bin = home
            .path()
            .join(".opencode2/node_modules/@opencode/cli/bin");
        fs::create_dir_all(&bin).expect("package");
        fs::write(bin.join("opencode.exe"), "binary").expect("binary");
        assert_eq!(
            managed_opencode_binary(home.path()),
            Some(
                home.path()
                    .join(".opencode2")
                    .join("node_modules")
                    .join("@opencode")
                    .join("cli")
                    .join("bin")
                    .join("opencode.exe")
            )
        );
    }

    #[test]
    fn the_rename_stub_resolves_to_the_packaged_executable() {
        let dir = tempfile::tempdir().expect("dir");
        let bin = dir.path().join("node_modules/@opencode/cli/bin");
        fs::create_dir_all(&bin).expect("package");
        fs::write(bin.join("opencode.exe"), "binary").expect("binary");
        #[cfg(windows)]
        fs::write(dir.path().join("opencode2.cmd"), "@exit /b 1\r\n").expect("stub");
        #[cfg(unix)]
        {
            let stub = dir.path().join("opencode2.cjs");
            crate::test_script::write_executable(&stub, "#!/bin/sh\nexit 1\n");
            std::os::unix::fs::symlink(&stub, dir.path().join("opencode2")).expect("alias");
        }
        let (found, _) =
            resolve_opencode_binary(Some(&[dir.path().to_path_buf()])).expect("resolved");
        assert_eq!(
            found,
            dir.path()
                .join("node_modules/@opencode/cli/bin/opencode.exe")
        );
    }

    #[test]
    fn an_old_cli_is_reported_but_never_launched() {
        let old = tempfile::tempdir().expect("old");
        fake_cli(&old.path().join(format!("opencode{SHIM}")), "1.14.30");
        let found = (INSTALL.resolve)(Some(&[old.path().to_path_buf()])).expect("detected");
        assert_eq!(found.refusal, Some(UNSUPPORTED_VERSION));

        // Not `opencode2.cmd`, which is the rename stub's name.
        let newer = format!("opencode2{}", if cfg!(windows) { ".bat" } else { "" });
        fake_cli(&old.path().join(&newer), "2.6.7");
        let found = (INSTALL.resolve)(Some(&[old.path().to_path_buf()])).expect("detected");
        assert_eq!(found.path, old.path().join(newer));
        assert_eq!(found.refusal, None);
    }
}

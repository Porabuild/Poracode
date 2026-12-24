//! Strict request handler for operations the supervised runtime delegates to
//! the native host. This wire accepts only the public, bounded operation set;
//! it deliberately has no generic host operation dispatch.
use poracode_supervisor::workflow_dag::{WorkflowStageSpec, validate_workflow_definition};
use serde::Deserialize;
use serde_json::{Value, json, value::RawValue};
use std::io;
use uuid::{Uuid, Variant};

const REQUEST_KIND: &str = "supervisor-native-host-request";
const REPLY_KIND: &str = "supervisor-native-host-reply";
const VERSION: u64 = 1;
const MAX_REQUEST_BYTES: usize = 16 * 1024 * 1024;
const MAX_ERROR_BYTES: usize = 8 * 1024;
const MAX_STRING_UNITS: usize = 32_768;

/// Parse and execute one supervisor-native request.
///
/// Invalid wire messages are transport errors (InvalidData). A valid
/// request whose operation fails receives an ordinary error reply.
#[cfg(test)]
fn execute(bytes: &[u8]) -> io::Result<Value> {
    let (_tx, closed) = tokio::sync::watch::channel(());
    execute_in_generation(bytes, closed)
}

pub(super) fn execute_in_generation(
    bytes: &[u8],
    closed: tokio::sync::watch::Receiver<()>,
) -> io::Result<Value> {
    if bytes.len() > MAX_REQUEST_BYTES {
        return Err(invalid_data("supervisor request exceeds size limit"));
    }
    let request: Request = object(bytes)?;
    if request.kind != REQUEST_KIND || request.version != VERSION || !valid_uuid(&request.id) {
        return Err(invalid_data("invalid supervisor request envelope"));
    }
    let result = if super::admission::is_open(&closed) {
        dispatch(request.operation, request.payload.get().as_bytes(), closed)?
    } else {
        Err("supervisor generation is no longer active".to_owned())
    };
    Ok(match result {
        Ok(data) => json!({
            "kind": REPLY_KIND,
            "version": VERSION,
            "id": request.id,
            "ok": true,
            "data": data,
        }),
        Err(error) => json!({
            "kind": REPLY_KIND,
            "version": VERSION,
            "id": request.id,
            "ok": false,
            "error": bounded_error(&error),
        }),
    })
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Request<'a> {
    kind: String,
    version: u64,
    id: String,
    operation: &'a str,
    #[serde(borrow)]
    payload: &'a RawValue,
}

// Derived struct visitors also accept positional arrays. Only accept JSON
// objects here, so every field is named and duplicate keys are rejected.
fn object<'a, T: Deserialize<'a>>(bytes: &'a [u8]) -> io::Result<T> {
    if bytes.iter().find(|b| !b.is_ascii_whitespace()) != Some(&b'{') {
        return Err(invalid_data("expected supervisor request object"));
    }
    serde_json::from_slice(bytes).map_err(|_| invalid_data("invalid supervisor request fields"))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Empty {}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct HookBody {
    body: String,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct LinkPreview {
    url: String,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
#[serde(untagged, rename_all_fields = "camelCase")]
enum PluginArtwork {
    Remote {
        url: String,
    },
    File {
        root: String,
        path: String,
        #[serde(default = "artwork_limit")]
        max_bytes: usize,
    },
}
fn artwork_limit() -> usize {
    256 * 1024
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PackageDigest {
    root: String,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PiSessions {
    root: String,
    cwd: String,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct AcpRead {
    path: String,
    // Required, nullable fields. Missing fields must never expand a range.
    #[serde(deserialize_with = "Deserialize::deserialize")]
    line: Option<u64>,
    #[serde(deserialize_with = "Deserialize::deserialize")]
    limit: Option<u64>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Probe {
    distro: String,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Scan {
    root: String,
    offset: u64,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Read {
    root: String,
    folder_name: String,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Workflow<'a> {
    #[serde(borrow)]
    stages: Vec<&'a RawValue>,
    retry_modes: Vec<String>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Stage {
    id: String,
    depends_on: Vec<String>,
    write_scope: Vec<String>,
}

fn valid_uuid(value: &str) -> bool {
    let Ok(id) = Uuid::parse_str(value) else {
        return false;
    };
    id.to_string().eq_ignore_ascii_case(value)
        && id.get_variant() == Variant::RFC4122
        && (1..=8).contains(&id.get_version_num())
}

fn check(valid: bool) -> io::Result<()> {
    if valid {
        Ok(())
    } else {
        Err(invalid_data("invalid supervisor request payload"))
    }
}

fn nonempty(value: &str, limit: usize) -> bool {
    !value.is_empty() && value.encode_utf16().count() <= limit
}

fn dispatch(
    op: &str,
    bytes: &[u8],
    closed: tokio::sync::watch::Receiver<()>,
) -> io::Result<Result<Value, String>> {
    Ok(match op {
        "wsl.listDistros" => {
            let _: Empty = object(bytes)?;
            Ok(super::wsl::list_distros())
        }
        "wsl.probeHostAccess" => {
            let Probe { distro } = object(bytes)?;
            check(nonempty(&distro, 256))?;
            if super::wsl::is_safe_distro_name(&distro) {
                Ok(super::wsl::probe_host_access(&distro))
            } else {
                Err("invalid WSL distro name".into())
            }
        }
        "windows.listAvailableShells" => {
            let _: Empty = object(bytes)?;
            Ok(super::shells::list_with_versions())
        }
        "hook.accept" => {
            let HookBody { body } = object(bytes)?;
            check(body.encode_utf16().count() <= 64 * 1024)?;
            super::hook::accept(&json!({"body":body}))
        }
        "plugins.packageDigest" => {
            let PackageDigest { root } = object(bytes)?;
            check(nonempty(&root, MAX_STRING_UNITS))?;
            super::package_digest::digest_request(&root)
        }
        "plugins.artwork" => {
            use base64::Engine as _;
            let data = match object::<PluginArtwork>(bytes)? {
                PluginArtwork::Remote { url } => {
                    check(nonempty(&url, MAX_STRING_UNITS))?;
                    super::artwork::fetch_public_artwork(&url, closed)
                }
                PluginArtwork::File {
                    root,
                    path,
                    max_bytes,
                } => {
                    check(
                        nonempty(&root, MAX_STRING_UNITS)
                            && nonempty(&path, MAX_STRING_UNITS)
                            && (1..=10 * 1024 * 1024).contains(&max_bytes),
                    )?;
                    super::artwork::read_contained_artwork(
                        std::path::Path::new(&root),
                        &path,
                        max_bytes,
                    )
                }
            };
            data.map(|bytes| json!({"bytesBase64":base64::engine::general_purpose::STANDARD.encode(bytes)}))
        }
        "links.preview" => {
            let LinkPreview { url } = object(bytes)?;
            check(nonempty(&url, MAX_STRING_UNITS))?;
            super::link_preview::fetch(&url, closed)
        }
        "pi.listSessions" => {
            let PiSessions { root, cwd } = object(bytes)?;
            check(nonempty(&root, MAX_STRING_UNITS) && nonempty(&cwd, MAX_STRING_UNITS))?;
            super::pi::list_sessions(&root, &cwd)
        }
        "acp.readTextFile" => {
            let AcpRead { path, line, limit } = object(bytes)?;
            const MAX_SAFE_INTEGER: u64 = (1 << 53) - 1;
            check(
                nonempty(&path, MAX_STRING_UNITS)
                    && line.is_none_or(|n| (1..=MAX_SAFE_INTEGER).contains(&n))
                    && limit.is_none_or(|n| n <= MAX_SAFE_INTEGER),
            )?;
            super::acp_read::read(&path, line, limit)
        }
        "skills.scanRootPage" => {
            let Scan { root, offset } = object(bytes)?;
            check(nonempty(&root, MAX_STRING_UNITS) && offset <= 1_000_000)?;
            super::skills::scan_root_page(&json!({"root":root,"offset":offset}))
        }
        "skills.readSkillFile" => {
            let Read { root, folder_name } = object(bytes)?;
            check(nonempty(&root, MAX_STRING_UNITS) && nonempty(&folder_name, 255))?;
            super::skills::read_skill_file(&json!({"root":root,"folderName":folder_name}))
        }
        "workflow.validate" => {
            let Workflow {
                stages,
                retry_modes,
            } = object(bytes)?;
            check(
                stages.len() <= 128
                    && retry_modes.len() <= 128
                    && retry_modes
                        .iter()
                        .all(|mode| matches!(mode.as_str(), "startup" | "any-failure")),
            )?;
            let mut specs = Vec::with_capacity(stages.len());
            for raw in stages {
                let Stage {
                    id,
                    depends_on,
                    write_scope,
                } = object(raw.get().as_bytes())?;
                check(
                    depends_on.len() <= 128
                        && write_scope.len() <= 64
                        && std::iter::once(&id)
                            .chain(&depends_on)
                            .chain(&write_scope)
                            .all(|s| s.encode_utf16().count() <= MAX_STRING_UNITS),
                )?;
                specs.push(WorkflowStageSpec {
                    id,
                    depends_on,
                    write_scope,
                });
            }
            validate_workflow_definition(specs, &retry_modes).map(|_| json!({"valid":true}))
        }
        _ => return Err(invalid_data("unsupported supervisor operation")),
    })
}

fn bounded_error(message: &str) -> String {
    let mut output = String::with_capacity(message.len().min(MAX_ERROR_BYTES));
    for character in message.chars() {
        if output.len() + character.len_utf8() > MAX_ERROR_BYTES {
            break;
        }
        output.push(character);
    }
    output
}

fn invalid_data(message: impl Into<String>) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, message.into())
}

#[cfg(test)]
mod tests;

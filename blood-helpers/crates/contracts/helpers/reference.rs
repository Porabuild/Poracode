use poracode_forge_http::proxy_for;
use poracode_hello::{Hello, backend, launch};
use serde_json::{Value, json};
use std::io;
use std::path::Path;
use url::Url;

fn names(result: io::Result<std::process::Output>) -> Value {
    match result {
        Ok(output) => json!({
            "ok": output.status.success(),
            "stdout": String::from_utf8_lossy(&output.stdout)
        }),
        Err(error) => json!(match error.kind() {
            io::ErrorKind::NotFound => "missing",
            io::ErrorKind::InvalidData => "large",
            io::ErrorKind::TimedOut => "timeout",
            _ => "invalid",
        }),
    }
}

pub fn run(input: &Value) -> Value {
    let path = Path::new(input["path"].as_str().unwrap_or_default());
    match input["op"].as_str() {
        Some("launch") => json!({
            "resources": launch::resources_dir(path),
            "blood": launch::blood_path(path),
            "hostOnly": launch::host_only(input["name"].as_str().unwrap_or_default()),
            "known": backend::known_slot(input["slot"].as_str().unwrap_or_default())
        }),
        Some("resolve") => {
            let root = input["path"].as_str().map(Into::into);
            let mut plan = backend::Selection::resolve(
                root,
                input["requested"] == true,
                (input["forced"] == true).then_some("credentials"),
            );
            if input["inventory"] == true {
                plan.record_rust_identities();
            }
            if input["fallback"] == true {
                plan.fallback("initialization", Some("relay"));
            }
            json!({"status":plan.status(), "paths":plan.paths()})
        }
        Some("probe") => names(poracode_hello::probe(
            path,
            input["max"].as_u64().unwrap_or(65536),
        )),
        Some("saved") => json!(backend::saved_blood(path)),
        Some("protocol") => json!(
            Hello {
                helper_version: "0.1.0",
                protocol_version: input["version"].as_u64().unwrap_or_default() as u32,
            }
            .supports_protocol(input["expected"].as_u64().unwrap_or_default() as u32)
        ),
        Some("proxy") => {
            let Ok(url) = Url::parse(input["url"].as_str().unwrap_or_default()) else {
                return json!("invalid");
            };
            match proxy_for(&url, input["proxyUrl"].as_str(), input["noProxy"].as_str()) {
                Ok(None) => json!("direct"),
                Ok(Some(_)) => json!("configured"),
                Err(_) => json!("invalid"),
            }
        }
        _ => Value::Null,
    }
}

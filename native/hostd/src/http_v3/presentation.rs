//! Advisory display reads. Only the advertised inputs participate in cache identity.
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::sync::LazyLock;

macro_rules! pattern {
    ($expression:literal) => {{
        static PATTERN: LazyLock<regex::Regex> =
            LazyLock::new(|| regex::Regex::new($expression).expect("static display pattern"));
        &*PATTERN
    }};
}

mod command;
mod workflow_body;
mod providers {
    pub(super) mod claude;
}
use providers::claude as adapter;

/// An MCP server id without what its provider puts in front of the name.
pub(crate) fn mcp_server_name(server: &str) -> &str {
    adapter::server_label(server)
}

// This protocol fixture is also consumed by the native clients. Verify it
// against the live TypeScript producer in remoteProtocolParity.test.ts.
pub(super) static CATALOG: LazyLock<Value> = LazyLock::new(|| {
    serde_json::from_str(include_str!(
        "../../../../protocol/remote/v3/fixtures/client-tool-presentation-catalog.json"
    ))
    .unwrap_or_default()
});

static PROJECTIONS: LazyLock<Vec<&Value>> = LazyLock::new(|| {
    let mut projections = Vec::new();
    for item in CATALOG["itemTypes"].as_array().into_iter().flatten() {
        for key in [
            "headerProjection",
            "workflowProjection",
            "workflowViewProjection",
            "bodyProjection",
        ] {
            if let Some(projection) = item["presentation"].get(key) {
                projections.push(projection);
            }
        }
    }
    projections
});

type Projection = Result<Value, &'static str>;

pub(super) fn project(version: u64, item: &Value, source: &Value) -> Value {
    let mut entry = match project_content(version, source, &item["inputDigest"]) {
        Ok(mut entry) => {
            entry["status"] = json!("ready");
            entry["inputDigest"] = item["inputDigest"].clone();
            entry
        }
        Err(reason) => {
            json!({"status":"unavailable","reason":source["reason"].as_str().unwrap_or(reason)})
        }
    };
    entry["itemId"] = item["itemId"].clone();
    entry
}

fn project_content(version: u64, source: &Value, expected: &Value) -> Projection {
    if source["status"] != "ready" || (version >= 3 && source["type"] == "mcp_tool_call") {
        return Err("unsupported");
    }
    let payload = &source["payload"];
    if version == 5
        && (source["state"] != "completed"
            || payload["status"] == "running"
            || !adapter::is_workflow(payload)
            || (!payload["serverId"].is_null() && payload["serverId"] != ""))
    {
        return Err("unsupported");
    }
    let projection = PROJECTIONS
        .iter()
        .find(|p| p["version"] == version)
        .ok_or("unsupported")?;
    let mut input = vec![
        json!(format!("runtime-item-header-v{version}")),
        source["type"].clone(),
        source["state"].clone(),
    ];
    for field in projection["inputs"].as_array().ok_or("unsupported")? {
        let mut value = payload;
        for key in field["path"].as_array().ok_or("unsupported")? {
            value = &value[key.as_str().ok_or("unsupported")?];
        }
        input.push(json!([field["root"], field["path"], value]));
    }
    let mut encoded = Encoding {
        hash: Sha256::new(),
        bytes: 0,
        nodes: 0,
    };
    encoded.visit(&Value::Array(input), 0)?;
    let digest: String = encoded
        .hash
        .finalize()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    if expected != &digest {
        return Err("changed");
    }
    if version == 1 {
        return command::heading(payload);
    }
    let name = payload["name"].as_str().ok_or("unsupported")?;
    let mcp = pattern!(r"^mcp__(.+?)__(.+)$")
        .captures(name)
        .or_else(|| pattern!(r"^(.+?)-mcp-server-(.+)$").captures(name));
    let identity = mcp.as_ref().map(|m| (&m[1], &m[2])).or_else(|| {
        payload["serverId"]
            .as_str()
            .filter(|s| !s.is_empty())
            .map(|server| (server, name))
    });
    if version == 2 {
        let (server, tool) = identity.ok_or("unsupported")?;
        let title = format!(
            "{}: {tool}",
            adapter::server_label(server).replace('_', " ")
        );
        check_text(&title, 4096)?;
        return Ok(
            json!({"header":{"tool":{"kind":"mcp","title":title},"failed":payload["status"]=="error"}}),
        );
    }
    if identity.is_some() {
        return Err("unsupported");
    }
    if version == 5 {
        return workflow_body::body(&payload["result"]);
    }
    adapter::workflow(payload, version)
}

fn check_text(text: &str, limit: usize) -> Result<(), &'static str> {
    if text.encode_utf16().count() > limit {
        Err("too_large")
    } else {
        Ok(())
    }
}

// Mirrors src/shared/presentationInput.ts, including UTF-16 key ordering and
// big-endian IEEE-754 numbers. Stream the encoding into the digest.
struct Encoding {
    hash: Sha256,
    bytes: usize,
    nodes: usize,
}

impl Encoding {
    fn append(&mut self, text: &str) -> Result<(), &'static str> {
        self.bytes += text.len();
        if self.bytes > 4 * 1024 * 1024 {
            return Err("too_large");
        }
        self.hash.update(text);
        Ok(())
    }

    fn string(&mut self, text: &str) -> Result<(), &'static str> {
        self.append(&format!("s{}:", text.len()))?;
        self.append(text)
    }

    fn visit(&mut self, value: &Value, depth: usize) -> Result<(), &'static str> {
        self.nodes += 1;
        if depth > 64 || self.nodes > 16384 {
            return Err("too_large");
        }
        match value {
            Value::Null => self.append("n"),
            Value::Bool(b) => self.append(if *b { "b1" } else { "b0" }),
            Value::Number(n) => {
                let x = n.as_f64().ok_or("too_large")?;
                self.append(&format!("d{:016x}", if x == 0. { 0 } else { x.to_bits() }))
            }
            Value::String(s) => self.string(s),
            Value::Array(values) => {
                self.append(&format!("a{}[", values.len()))?;
                for v in values {
                    self.visit(v, depth + 1)?;
                }
                self.append("]")
            }
            Value::Object(object) => {
                if self.nodes + object.len() > 16384 {
                    return Err("too_large");
                }
                let mut fields: Vec<_> = object.iter().collect();
                fields.sort_unstable_by(|a, b| a.0.encode_utf16().cmp(b.0.encode_utf16()));
                self.append(&format!("o{}{{", fields.len()))?;
                for (key, v) in fields {
                    self.string(key)?;
                    self.visit(v, depth + 1)?;
                }
                self.append("}")
            }
        }
    }
}

//! Local tool and extension admission is tied to the actual bound listener.
//! No renderer-supplied port or claimed authentication state is authoritative.
use super::super::managed_routes::authority_host;
use aws_lc_rs::{constant_time::verify_slices_are_equal, hmac};
use serde_json::{Value, json};
use std::{
    collections::VecDeque,
    net::IpAddr,
    time::{Duration, Instant},
};

pub(super) struct Ingress {
    token: String,
    port: u16,
    chrome: Option<Chrome>,
}
struct Chrome {
    extension_ids: Vec<String>,
    sidebar: bool,
    mints: VecDeque<Instant>,
}
fn hex(bytes: &[u8]) -> String {
    use std::fmt::Write;
    let mut s = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        let _ = write!(&mut s, "{b:02x}");
    }
    s
}
fn field<'a>(value: &'a Value, name: &str) -> &'a str {
    value[name].as_str().unwrap_or_default()
}
impl Ingress {
    pub(super) fn open(value: &Value, port: u16) -> Result<Option<Self>, String> {
        let chrome = match value["kind"].as_str() {
            Some("chrome") => Some(Chrome {
                extension_ids: serde_json::from_value(value["extensionIds"].clone())
                    .map_err(|_| "Invalid extension IDs")?,
                sidebar: value["sidebar"] == true,
                mints: VecDeque::new(),
            }),
            Some("mcp") => None,
            None if value.is_null() => return Ok(None),
            _ => return Err("Invalid listener service".into()),
        };
        let mut secret = [0u8; 32];
        getrandom::fill(&mut secret).map_err(|_| "Failed to generate listener token")?;
        let token = hex(if chrome.is_some() {
            &secret[..24]
        } else {
            &secret
        });
        Ok(Some(Self {
            token,
            port,
            chrome,
        }))
    }
    pub(super) fn token(&self) -> &str {
        &self.token
    }
    fn matches(&self, candidate: &str) -> bool {
        verify_slices_are_equal(self.token.as_bytes(), candidate.as_bytes()).is_ok()
    }
    pub(super) fn admit(&mut self, request: &Value) -> Result<Value, String> {
        match field(request, "action") {
            "mcp" if self.chrome.is_none() => Ok(self.mcp(request)),
            "upgrade" | "hello" if self.chrome.is_some() => self.chrome(request),
            "mint" => {
                let chrome = self
                    .chrome
                    .as_mut()
                    .filter(|c| c.sidebar)
                    .ok_or("Sidebar unavailable")?;
                let now = Instant::now();
                while chrome
                    .mints
                    .front()
                    .is_some_and(|at| now.duration_since(*at) >= Duration::from_secs(60))
                {
                    chrome.mints.pop_front();
                }
                if chrome.mints.len() >= 12 {
                    return Ok(json!(false));
                }
                chrome.mints.push_back(now);
                Ok(json!(true))
            }
            _ => Err("Invalid listener admission request".into()),
        }
    }

    fn mcp(&self, req: &Value) -> Value {
        let host = field(req, "host");
        let valid = authority_host(host).is_some_and(|(name, port)| {
            port.is_none_or(|p| p == self.port)
                && (name.eq_ignore_ascii_case("localhost") || name.parse::<IpAddr>().is_ok())
        });
        if !valid {
            return json!({"status":403,"error":"forbidden host"});
        }
        let method = field(req, "method");
        if method == "OPTIONS" {
            let origin = field(req, "origin");
            let allowed = origin
                .split_once("://")
                .and_then(|(scheme, authority)| {
                    if !matches!(scheme, "http" | "https") {
                        return None;
                    }
                    authority_host(authority)
                })
                .is_some_and(|(name, _)| {
                    name.eq_ignore_ascii_case("localhost") || matches!(name, "127.0.0.1" | "::1")
                });
            return json!({"status":204,"cors":allowed.then_some(origin)});
        }
        let bearer = field(req, "authorization")
            .strip_prefix("Bearer ")
            .unwrap_or_default()
            .trim();
        if !self.matches(bearer) && !self.matches(field(req, "token")) {
            return json!({"status":401,"error":"unauthorized"});
        }
        if !matches!(field(req, "path"), "/mcp" | "/mcp/") {
            return json!({"status":404,"error":"not found"});
        }
        match method {
            "GET" => json!({"status":405,"allow":"POST"}),
            "POST" => json!({"status":200}),
            _ => json!({"status":405,"error":"method not allowed"}),
        }
    }

    fn chrome(&self, req: &Value) -> Result<Value, String> {
        let chrome = self.chrome.as_ref().ok_or("Chrome listener unavailable")?;
        let pinned = field(req, "origin")
            .strip_prefix("chrome-extension://")
            .is_some_and(|id| {
                id.len() == 32
                    && id.bytes().all(|b| (b'a'..=b'p').contains(&b))
                    && chrome.extension_ids.iter().any(|entry| entry == id)
            });
        let manual = self.matches(field(req, "token"));
        if field(req, "action") == "upgrade" {
            return Ok(json!(manual || pinned));
        }
        if !manual && !pinned {
            return Err("Untrusted extension origin".into());
        }
        let nonce = field(req, "nonce");
        let key = hmac::Key::new(hmac::HMAC_SHA256, self.token.as_bytes());
        let mac = |domain: &str, suffix: &str| {
            hex(hmac::sign(
                &key,
                format!(
                    "poracode-chrome-bridge/{domain}-proof/v1\n{}\n{nonce}{suffix}",
                    self.port
                )
                .as_bytes(),
            )
            .as_ref())
        };
        let proven = nonce.len() == 64
            && nonce
                .bytes()
                .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
            && verify_slices_are_equal(
                mac("client", "").as_bytes(),
                field(req, "clientProof").as_bytes(),
            )
            .is_ok();
        let negotiated = chrome.sidebar && pinned && req["version"] == 2;
        let version = if negotiated { json!(2) } else { Value::Null };
        let mut ack = json!({"type":"helloAck","authenticated":manual||proven,"sidebarBootstrapVersion":version});
        if proven {
            ack["serverProof"] = json!(mac("server", &format!("\n{version}\ntrue")));
        }
        Ok(ack)
    }
}

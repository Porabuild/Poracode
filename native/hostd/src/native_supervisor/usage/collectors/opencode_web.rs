//! The opencode.ai browser session: the Zen balance and, when the API key path
//! has none, the Go subscription windows, read from the console's own pages.

use std::sync::LazyLock;

use regex::Regex;
use serde_json::{Value, json};

use super::{clamp_percent, http_request};

pub(super) const BASE_URL: &str = "https://opencode.ai";
const WORKSPACES_FN: &str = "def39973159c7f0483d8793a822b8dbb10d067e12c65455fcb4608459ba0234f";
const SUBSCRIPTION_FN: &str = "7abeebee372f304e050aaaf92be863f4a86490e382f8c79db68fd94040d691b4";
const USER_AGENT: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36";

pub(super) struct Session {
    pub(super) balance: Option<f64>,
    pub(super) go_windows: Vec<Value>,
}

/// Only the sign-in cookies leave the app.
fn auth_cookie(raw: &str) -> Option<String> {
    let kept: Vec<&str> = raw
        .split(';')
        .map(str::trim)
        .filter(|part| {
            part.split_once('=')
                .is_some_and(|(name, _)| matches!(name, "auth" | "__Host-auth"))
        })
        .collect();
    (!kept.is_empty()).then(|| kept.join("; "))
}

/// The live session behind `cookie`, or `None` when it is not signed in.
pub(super) fn session(
    http: &ureq::Agent,
    base: &str,
    cookie: &str,
    now_ms: u64,
) -> Option<Session> {
    let web = Web {
        http,
        base,
        cookie: auth_cookie(cookie)?,
    };
    let workspace = web.workspace()?;
    let url = format!("{base}/workspace/{workspace}");
    let (home, go, subscription) = std::thread::scope(|scope| {
        let home = scope.spawn(|| web.page(&url));
        let go = scope.spawn(|| web.page(&format!("{url}/go")));
        let subscription = web.subscription(&workspace);
        (
            home.join().ok().flatten(),
            go.join().ok().flatten(),
            subscription,
        )
    });
    let balance = home
        .as_deref()
        .and_then(zen_balance)
        .or_else(|| go.as_deref().and_then(zen_balance));
    let mut windows = subscription.map_or_else(Vec::new, |text| go_windows(&text, now_ms));
    if windows.is_empty() {
        windows = go.map_or_else(Vec::new, |text| go_windows(&text, now_ms));
    }
    Some(Session {
        balance,
        go_windows: windows,
    })
}

struct Web<'a> {
    http: &'a ureq::Agent,
    base: &'a str,
    cookie: String,
}

impl Web<'_> {
    /// One SolidStart server function call that answered as a signed-in user.
    fn call(&self, function: &str, url: &str, body: Option<&str>) -> Option<String> {
        let instance = format!("server-fn:{}", uuid::Uuid::new_v4());
        let mut headers = vec![
            ("Cookie", self.cookie.as_str()),
            ("X-Server-Id", function),
            ("X-Server-Instance", instance.as_str()),
            ("User-Agent", USER_AGENT),
            ("Origin", BASE_URL),
            ("Referer", BASE_URL),
            (
                "Accept",
                "text/javascript, application/json;q=0.9, */*;q=0.8",
            ),
        ];
        let method = if body.is_some() {
            headers.push(("Content-Type", "application/json"));
            "POST"
        } else {
            "GET"
        };
        let reply = http_request(self.http, method, url, &headers, body).ok()?;
        (reply.status == 200 && !looks_signed_out(&reply.body)).then_some(reply.body)
    }

    fn workspace(&self) -> Option<String> {
        let server = format!("{}/_server", self.base);
        let query = format!("{server}?id={WORKSPACES_FN}");
        [(query.as_str(), None), (server.as_str(), Some("[]"))]
            .into_iter()
            .find_map(|(url, body)| workspace_id(&self.call(WORKSPACES_FN, url, body)?))
    }

    fn page(&self, url: &str) -> Option<String> {
        let headers = [
            ("Cookie", self.cookie.as_str()),
            ("User-Agent", USER_AGENT),
            (
                "Accept",
                "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
            ),
        ];
        let reply = http_request(self.http, "GET", url, &headers, None).ok()?;
        (reply.status == 200).then_some(reply.body)
    }

    /// The server function has accepted its argument in several encodings.
    fn subscription(&self, workspace: &str) -> Option<String> {
        let server = format!("{}/_server", self.base);
        let input: String =
            url::form_urlencoded::byte_serialize(json!(workspace).to_string().as_bytes()).collect();
        let query = format!("{server}?id={SUBSCRIPTION_FN}&input={input}");
        let flat = json!([workspace]).to_string();
        let nested = json!([[workspace]]).to_string();
        [
            (server.as_str(), Some(flat.as_str())),
            (server.as_str(), Some(nested.as_str())),
            (query.as_str(), None),
        ]
        .into_iter()
        .find_map(|(url, body)| {
            let text = self.call(SUBSCRIPTION_FN, url, body)?;
            let lower = text.to_ascii_lowercase();
            (lower.contains("rollingusage") && lower.contains("usagepercent")).then_some(text)
        })
    }
}

fn looks_signed_out(text: &str) -> bool {
    let lower = text.to_lowercase();
    [
        "login",
        "sign in",
        "auth/authorize",
        "not associated with an account",
        "actor of type \"public\"",
    ]
    .iter()
    .any(|marker| lower.contains(marker))
}

fn pattern(source: &str) -> Option<Regex> {
    Regex::new(source).ok()
}

/// The first workspace id, which goes into a URL path.
fn workspace_id(text: &str) -> Option<String> {
    static KEYED: LazyLock<Option<Regex>> = LazyLock::new(|| pattern(r#"id\s*:\s*"([^"]+)""#));
    fn walk(value: &Value) -> Option<&str> {
        match value {
            Value::String(text) => text.starts_with("wrk_").then_some(text),
            Value::Array(items) => items.iter().find_map(walk),
            Value::Object(map) => map.values().find_map(walk),
            _ => None,
        }
    }
    let id = KEYED
        .as_ref()?
        .captures_iter(text)
        .filter_map(|found| Some(found.get(1)?.as_str().to_owned()))
        .find(|id| id.starts_with("wrk_"))
        .or_else(|| walk(&serde_json::from_str(text).ok()?).map(str::to_owned))?;
    id.chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-'))
        .then_some(id)
}

/// A number inside a window object, plain or in a hydration assignment.
fn window_number(text: &str, key: &str, field: &str) -> Option<f64> {
    let number = r"([0-9]+(?:\.[0-9]+)?)";
    let object = pattern(&format!(
        r"(?i){key}\s*:\s*(?:\$R\[[^\]]+\]\s*=\s*)?\{{([^}}]*)\}}"
    ))?;
    let inside = pattern(&format!(r#"(?i){field}["']?\s*:\s*{number}"#))?;
    let loose = pattern(&format!(r#"(?i){key}[^}}]*?{field}["']?\s*:\s*{number}"#))?;
    let found = object
        .captures(text)
        .and_then(|block| inside.captures(block.get(1)?.as_str()))
        .or_else(|| loose.captures(text))?;
    found.get(1)?.as_str().parse().ok()
}

/// Both core windows, or none: a stray match must not invent a partial set.
fn go_windows(text: &str, now_ms: u64) -> Vec<Value> {
    let mut windows = Vec::new();
    let mut core = 0;
    for (key, id, label) in [
        ("rollingUsage", "session-5h", "Rolling"),
        ("weeklyUsage", "weekly", "Weekly"),
        ("monthlyUsage", "monthly", "Monthly"),
    ] {
        let Some(percent) = window_number(text, key, "usagePercent") else {
            continue;
        };
        core += usize::from(id != "monthly");
        let mut window = json!({
            "id": id, "label": label, "usedPercent": clamp_percent(percent), "unit": "percent"
        });
        if let Some(reset) = window_number(text, key, "resetInSec") {
            window["resetsAt"] = json!(now_ms.saturating_add((reset * 1000.0) as u64));
        }
        windows.push(window);
    }
    if core == 2 { windows } else { Vec::new() }
}

fn is_balance_key(key: &str) -> bool {
    let plain: String = key
        .to_ascii_lowercase()
        .chars()
        .filter(char::is_ascii_alphanumeric)
        .collect();
    [
        "zenbalance",
        "zencurrentbalance",
        "currentbalance",
        "currentbalanceusd",
        "balanceusd",
        "usdbalance",
    ]
    .contains(&plain.as_str())
}

fn amount(text: &str) -> Option<f64> {
    text.trim()
        .replace(',', "")
        .parse::<f64>()
        .ok()
        .filter(|n| n.is_finite())
}

fn keyed_balance(value: &Value) -> Option<f64> {
    match value {
        Value::Array(items) => items.iter().find_map(keyed_balance),
        Value::Object(map) => map.iter().find_map(|(key, item)| {
            is_balance_key(key)
                .then(|| item.as_f64().or_else(|| item.as_str().and_then(amount)))
                .flatten()
                .or_else(|| keyed_balance(item))
        }),
        _ => None,
    }
}

/// The console's own billing record counts in hundred-millionths of a dollar.
fn billing_balance(text: &str) -> Option<f64> {
    static BALANCE: LazyLock<Option<Regex>> =
        LazyLock::new(|| pattern(r#"(?i)balance["']?\s*:\s*([0-9]{4,})"#));
    static SIBLING: LazyLock<Option<Regex>> = LazyLock::new(|| {
        pattern("(?i)reloadAmount|monthlyUsage|monthlyLimit|customerID|paymentMethod")
    });
    BALANCE.as_ref()?.captures_iter(text).find_map(|found| {
        let at = found.get(0)?.start();
        // Not `currentBalance` or `balanceUsd`, which are dollars already.
        if text[..at].ends_with(|c: char| c.is_ascii_alphabetic()) {
            return None;
        }
        let mut from = at.saturating_sub(200);
        while !text.is_char_boundary(from) {
            from -= 1;
        }
        let mut to = (at + 200).min(text.len());
        while !text.is_char_boundary(to) {
            to += 1;
        }
        if !SIBLING.as_ref()?.is_match(&text[from..to]) {
            return None;
        }
        let usd = found.get(1)?.as_str().parse::<f64>().ok()? / 100_000_000.0;
        (0.0..1_000_000.0)
            .contains(&usd)
            .then(|| (usd * 100.0).round() / 100.0)
    })
}

fn zen_balance(text: &str) -> Option<f64> {
    static EMBEDDED: LazyLock<Option<Regex>> = LazyLock::new(|| {
        pattern(
            r#"["']?([A-Za-z][A-Za-z0-9_]{2,40})["']?\s*:\s*"?\$?\s*([0-9][0-9,]*(?:\.[0-9]+)?)"?"#,
        )
    });
    static LABELLED: LazyLock<Option<Regex>> = LazyLock::new(|| {
        pattern(
            r"(?i)(?:current\s+balance|zen\s+balance|現在の残高)[^$]{0,80}\$\s*([0-9][0-9,]*(?:\.[0-9]+)?)",
        )
    });
    static NEARBY: LazyLock<Option<Regex>> = LazyLock::new(|| {
        pattern(r"(?i)(?:balance|残高)[\s\S]{0,120}?\$\s*([0-9][0-9,]*(?:\.[0-9]+)?)")
    });
    serde_json::from_str::<Value>(text)
        .ok()
        .and_then(|body| keyed_balance(&body))
        .or_else(|| billing_balance(text))
        .or_else(|| {
            EMBEDDED.as_ref()?.captures_iter(text).find_map(|found| {
                is_balance_key(found.get(1)?.as_str())
                    .then(|| amount(found.get(2)?.as_str()))
                    .flatten()
            })
        })
        .or_else(|| {
            let found = LABELLED
                .as_ref()?
                .captures(text)
                .or_else(|| NEARBY.as_ref()?.captures(text))?;
            amount(found.get(1)?.as_str())
        })
}

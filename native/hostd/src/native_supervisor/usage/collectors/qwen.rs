//! Alibaba Coding Plan and Token Plan quota for Qwen Code.
//!
//! The captured console session comes first, then an API key. The session
//! cookie and the key are only ever sent to Alibaba's own console hosts (or the
//! HTTPS quota address the user configured), never across a redirect.

use std::io::Read;
use std::path::PathBuf;

use serde_json::{Map, Value, json};

use super::{CollectorContext, clamp_percent, json_f64, simple_snapshot, to_epoch_ms};

const MAX_BODY_BYTES: u64 = 2 * 1024 * 1024;
const MAX_EMBEDDED_DEPTH: usize = 32;
const BROWSER_USER_AGENT: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36";
const QUOTA_ACTION: &str = "zeldaEasy.broadscope-bailian.codingPlan.queryCodingPlanInstanceInfoV2";
const PLAN_SUBSCRIPTION_ACTION: &str =
    "zeldaHttp.apikeyMgr./tokenplan/personal/api/v2/subscription";
const PLAN_USAGE_ACTION: &str = "zeldaHttp.apikeyMgr./tokenplan/personal/api/v2/usage";
const API_KEY_ENV: [&str; 5] = [
    "ALIBABA_CODING_PLAN_API_KEY",
    "BAILIAN_CODING_PLAN_API_KEY",
    "BAILIAN_TOKEN_PLAN_API_KEY",
    "ALIBABA_QWEN_API_KEY",
    "DASHSCOPE_API_KEY",
];

#[derive(Clone)]
pub(super) struct Region {
    base: String,
    rpc: String,
    rpc_action: &'static str,
    domain: &'static str,
    site: &'static str,
    id: &'static str,
    commodity: &'static str,
    plan_commodity: &'static str,
    dashboard: &'static str,
    referer: &'static str,
}

impl Region {
    fn intl() -> Self {
        Self {
            base: "https://modelstudio.console.alibabacloud.com".to_owned(),
            rpc: "https://bailian-singapore-cs.alibabacloud.com".to_owned(),
            rpc_action: "IntlBroadScopeAspnGateway",
            domain: "modelstudio.console.alibabacloud.com",
            site: "MODELSTUDIO_ALBABACLOUD",
            id: "ap-southeast-1",
            commodity: "sfm_codingplan_public_intl",
            plan_commodity: "sfm_tokenplansolo_public_intl",
            dashboard: "/ap-southeast-1/?tab=plan#/efm/subscription/token-plan/personal",
            referer: "/ap-southeast-1/?tab=plan",
        }
    }

    fn cn() -> Self {
        Self {
            base: "https://bailian.console.aliyun.com".to_owned(),
            rpc: "https://bailian-cs.console.aliyun.com".to_owned(),
            rpc_action: "BroadScopeAspnGateway",
            domain: "bailian.console.aliyun.com",
            site: "BAILIAN_ALIYUN",
            id: "cn-beijing",
            commodity: "sfm_codingplan_public_cn",
            plan_commodity: "sfm_tokenplansolo_public_cn",
            dashboard: "/cn-beijing/?tab=model#/efm/coding_plan",
            referer: "/cn-beijing/?tab=model",
        }
    }

    fn quota_url(&self) -> String {
        format!(
            "{}/data/api.json?action={QUOTA_ACTION}&product=broadscope-bailian&api=queryCodingPlanInstanceInfoV2&currentRegionId={}",
            self.base, self.id
        )
    }
}

struct Reply {
    status: u16,
    set_cookies: Vec<String>,
    body: String,
}

/// One request that never follows a redirect. A body makes it a POST.
fn send(
    ctx: &CollectorContext,
    url: &str,
    headers: &[(&str, &str)],
    body: Option<&str>,
) -> Option<Reply> {
    let response = if let Some(body) = body {
        let mut request = ctx.http.post(url).config().max_redirects(0).build();
        for (name, value) in headers {
            request = request.header(*name, *value);
        }
        request.send(body)
    } else {
        let mut request = ctx.http.get(url).config().max_redirects(0).build();
        for (name, value) in headers {
            request = request.header(*name, *value);
        }
        request.call()
    }
    .ok()?;
    let status = response.status().as_u16();
    let set_cookies = response
        .headers()
        .get_all("set-cookie")
        .iter()
        .filter_map(|value| value.to_str().ok().map(str::to_owned))
        .collect();
    let mut raw = Vec::new();
    response
        .into_body()
        .as_reader()
        .take(MAX_BODY_BYTES)
        .read_to_end(&mut raw)
        .ok()?;
    Some(Reply {
        status,
        set_cookies,
        body: String::from_utf8_lossy(&raw).into_owned(),
    })
}

/// The console rotates its session ticket on every request, so the captured
/// header goes stale unless the rotations are kept.
struct CookieJar {
    cookies: Vec<(String, String)>,
    rotated: bool,
}

impl CookieJar {
    fn new(header: &str) -> Self {
        let cookies = header
            .split(';')
            .filter_map(|part| part.trim().split_once('='))
            .map(|(name, value)| (name.trim().to_owned(), value.trim().to_owned()))
            .filter(|(name, _)| !name.is_empty())
            .collect();
        Self {
            cookies,
            rotated: false,
        }
    }

    fn header(&self) -> String {
        self.cookies
            .iter()
            .map(|(name, value)| format!("{name}={value}"))
            .collect::<Vec<_>>()
            .join("; ")
    }

    fn get(&self, name: &str) -> Option<&str> {
        self.cookies
            .iter()
            .find(|(known, _)| known == name)
            .map(|(_, value)| value.as_str())
            .filter(|value| !value.is_empty())
    }

    fn absorb(&mut self, reply: Option<&Reply>) {
        for line in reply.map_or(&[][..], |reply| reply.set_cookies.as_slice()) {
            let mut parts = line.split(';');
            let Some((name, value)) = parts.next().and_then(|pair| pair.split_once('=')) else {
                continue;
            };
            let (name, value) = (name.trim(), value.trim());
            if name.is_empty() {
                continue;
            }
            let expired = parts.any(|attribute| {
                attribute.split_once('=').is_some_and(|(key, age)| {
                    key.trim().eq_ignore_ascii_case("max-age")
                        && age.trim().parse::<i64>().is_ok_and(|age| age <= 0)
                })
            });
            let at = self.cookies.iter().position(|(known, _)| known == name);
            match at {
                Some(at) if value.is_empty() || expired => {
                    self.cookies.remove(at);
                }
                None if value.is_empty() || expired => continue,
                Some(at) if self.cookies[at].1 == value => continue,
                Some(at) => value.clone_into(&mut self.cookies[at].1),
                None => self.cookies.push((name.to_owned(), value.to_owned())),
            }
            self.rotated = true;
        }
    }
}

/// Console answers nest JSON inside strings.
fn expand(value: Value, depth: usize) -> Value {
    if depth >= MAX_EMBEDDED_DEPTH {
        return value;
    }
    match value {
        Value::String(text) => {
            let trimmed = text.trim();
            if (trimmed.starts_with('{') || trimmed.starts_with('['))
                && let Ok(inner) = serde_json::from_str(trimmed)
            {
                return expand(inner, depth + 1);
            }
            Value::String(text)
        }
        Value::Array(items) => Value::Array(
            items
                .into_iter()
                .map(|item| expand(item, depth + 1))
                .collect(),
        ),
        Value::Object(fields) => Value::Object(
            fields
                .into_iter()
                .map(|(key, nested)| (key, expand(nested, depth + 1)))
                .collect(),
        ),
        other => other,
    }
}

/// The first object, outermost first, that has one of `keys`.
fn object_with<'a>(value: &'a Value, keys: &[&str]) -> Option<&'a Map<String, Value>> {
    match value {
        Value::Array(items) => items.iter().find_map(|item| object_with(item, keys)),
        Value::Object(fields) => {
            if keys.iter().any(|key| fields.contains_key(*key)) {
                return Some(fields);
            }
            fields.values().find_map(|nested| object_with(nested, keys))
        }
        _ => None,
    }
}

fn array_of<'a>(value: &'a Value, keys: &[&str]) -> Option<&'a Vec<Value>> {
    match value {
        Value::Array(items) => items.iter().find_map(|item| array_of(item, keys)),
        Value::Object(fields) => keys
            .iter()
            .find_map(|key| fields.get(*key).and_then(Value::as_array))
            .or_else(|| fields.values().find_map(|nested| array_of(nested, keys))),
        _ => None,
    }
}

fn text(value: &Value) -> Option<&str> {
    value
        .as_str()
        .map(str::trim)
        .filter(|text| !text.is_empty())
}

fn first_text<'a>(value: &'a Value, keys: &[&str]) -> Option<&'a str> {
    match value {
        Value::Array(items) => items.iter().find_map(|item| first_text(item, keys)),
        Value::Object(fields) => keys
            .iter()
            .find_map(|key| fields.get(*key).and_then(text))
            .or_else(|| fields.values().find_map(|nested| first_text(nested, keys))),
        _ => None,
    }
}

fn plan_name(value: &Value) -> Option<String> {
    const NAMES: [&str; 6] = [
        "planName",
        "plan_name",
        "instanceName",
        "instance_name",
        "packageName",
        "package_name",
    ];
    if let Some(name) = first_text(value, &NAMES) {
        return Some(name.to_owned());
    }
    // The Token Plan calls the tier `specCode`, the Coding Plan `instanceType`.
    let tier = first_text(
        value,
        &["specCode", "spec_code", "instanceType", "instance_type"],
    )?;
    match tier.to_ascii_lowercase().as_str() {
        "lite" => Some("Lite".to_owned()),
        "standard" => Some("Standard".to_owned()),
        "pro" => Some("Pro".to_owned()),
        "max" => Some("Max".to_owned()),
        _ => None,
    }
}

fn first_of<'a>(value: &'a Value, keys: &[&str]) -> &'a Value {
    keys.iter()
        .map(|key| &value[*key])
        .find(|found| !found.is_null())
        .unwrap_or(&Value::Null)
}

fn active_score(instance: &Value, now_ms: u64) -> i8 {
    let status = text(first_of(instance, &["status", "instanceStatus"]))
        .map(str::to_ascii_uppercase)
        .unwrap_or_default();
    match status.as_str() {
        "VALID" | "ACTIVE" => return 3,
        "EXPIRED" | "INVALID" | "INACTIVE" | "DISABLED" | "TERMINATED" | "STOPPED" => return -1,
        _ => {}
    }
    if let Some(active) = first_of(instance, &["isActive", "active"]).as_bool() {
        return if active { 3 } else { -1 };
    }
    let expiry = to_epoch_ms(first_of(
        instance,
        &["endTime", "periodEndTime", "expireTime", "expirationTime"],
    ));
    i8::from(expiry.is_some_and(|expiry| expiry > now_ms))
}

/// The quota block of a Coding Plan answer.
fn coding_quota(value: &Value) -> Option<&Map<String, Value>> {
    const CONTAINERS: [&str; 2] = ["codingPlanQuotaInfo", "coding_plan_quota_info"];
    const FIELDS: [&str; 8] = [
        "codingPlanQuotaInfo",
        "coding_plan_quota_info",
        "per5HourUsedQuota",
        "per5HourTotalQuota",
        "perWeekUsedQuota",
        "perWeekTotalQuota",
        "perBillMonthUsedQuota",
        "perBillMonthTotalQuota",
    ];
    let Some(container) = object_with(value, &CONTAINERS) else {
        return object_with(value, &FIELDS);
    };
    match CONTAINERS.iter().find_map(|key| container.get(*key)) {
        Some(Value::Object(quota)) => Some(quota),
        _ => container
            .values()
            .find_map(|nested| object_with(nested, &FIELDS)),
    }
}

fn number(quota: &Map<String, Value>, keys: &[&str]) -> Option<f64> {
    keys.iter()
        .find_map(|key| quota.get(*key).and_then(json_f64))
}

fn resets_at(quota: &Map<String, Value>, keys: &[&str]) -> Option<u64> {
    keys.iter()
        .find_map(|key| quota.get(*key).and_then(to_epoch_ms))
}

fn window(id: &str, label: &str, percent: f64, reset: Option<u64>) -> Value {
    let mut window = json!({"id":id, "label":label, "usedPercent":clamp_percent(percent)});
    if let Some(reset) = reset {
        window["resetsAt"] = json!(reset);
    }
    window
}

fn count_window(
    id: &str,
    label: &str,
    quota: &Map<String, Value>,
    used: &[&str],
    total: &[&str],
    reset: &[&str],
) -> Option<Value> {
    let limit = number(quota, total).filter(|limit| *limit > 0.0)?;
    let used = number(quota, used).unwrap_or(0.0).max(0.0);
    let mut window = window(id, label, used / limit * 100.0, resets_at(quota, reset));
    window["used"] = json!(used);
    window["limit"] = json!(limit);
    window["unit"] = json!("requests");
    Some(window)
}

fn snapshot(
    ctx: &CollectorContext,
    status: &str,
    windows: Vec<Value>,
    plan: Option<String>,
) -> Value {
    let mut snapshot = simple_snapshot(&ctx.provider_id, status, ctx.now_ms, None, None);
    snapshot["windows"] = Value::Array(windows);
    if let Some(plan) = plan {
        snapshot["plan"] = json!(plan);
    }
    snapshot
}

fn failure(ctx: &CollectorContext, status: &str, error: &str) -> Value {
    simple_snapshot(&ctx.provider_id, status, ctx.now_ms, Some(error), None)
}

/// The failure an answer carries in its body, if it is one.
fn body_failure(ctx: &CollectorContext, body: &Value) -> Option<Value> {
    let found = object_with(
        body,
        &["statusCode", "status_code", "code", "message", "msg"],
    )?;
    let raw = ["statusCode", "status_code", "code"]
        .iter()
        .find_map(|key| found.get(*key).filter(|value| !value.is_null()));
    let code = raw.and_then(json_f64);
    let code_text = ["code", "status", "statusCode"]
        .iter()
        .find_map(|key| found.get(*key).filter(|value| !value.is_null()))
        .and_then(text)
        .unwrap_or_default();
    let found = Value::Object(found.clone());
    let message =
        first_text(&found, &["statusMessage", "status_msg", "message", "msg"]).unwrap_or_default();
    let combined = format!("{code_text} {message}").to_ascii_lowercase();
    let says = |words: &[&str]| words.iter().any(|word| combined.contains(word));
    if matches!(code, Some(401.0 | 403.0))
        || says(&[
            "apikey",
            "api key",
            "api-key",
            "api_key",
            "unauthorized",
            "unauthorised",
            "invalid token",
            "invalidtoken",
            "invalid_token",
            "forbidden",
        ])
    {
        return Some(failure(ctx, "auth-missing", "API key rejected"));
    }
    if says(&[
        "needlogin",
        "need login",
        "need_login",
        "login",
        "log in",
        "consolesession",
        "console session",
    ]) {
        return Some(failure(
            ctx,
            "auth-missing",
            "Token Plan quota requires an Alibaba console session",
        ));
    }
    let code = code.filter(|code| *code != 0.0 && *code != 200.0)?;
    let error = if message.is_empty() {
        format!("status code {code}")
    } else {
        crate::host_admin::redact_diagnostic_line(message)
    };
    Some(failure(ctx, "error", &error))
}

fn parse(ctx: &CollectorContext, payload: Value) -> Value {
    let body = expand(payload, 0);
    if let Some(failed) = body_failure(ctx, &body) {
        return failed;
    }
    let instances = array_of(
        &body,
        &["codingPlanInstanceInfos", "coding_plan_instance_infos"],
    );
    // The first of the most active ones.
    let instance = instances.and_then(|list| {
        list.iter()
            .filter(|entry| entry.is_object())
            .rev()
            .max_by_key(|entry| active_score(entry, ctx.now_ms))
    });
    let plan = instance.and_then(plan_name).or_else(|| plan_name(&body));
    if let Some(quota) = object_with(&body, &["per5HourPercentage", "per1WeekPercentage"]) {
        // Named percentages, sent as ratios: 0.03 is 3%.
        let windows: Vec<Value> = [
            ("session-5h", "Session (5h)", "per5Hour"),
            ("weekly", "Weekly", "per1Week"),
        ]
        .into_iter()
        .filter_map(|(id, label, field)| {
            let ratio = number(quota, &[&format!("{field}Percentage")])?;
            let reset = resets_at(quota, &[&format!("{field}ResetTime")]);
            Some(window(id, label, ratio * 100.0, reset))
        })
        .collect();
        if !windows.is_empty() {
            return snapshot(ctx, "ok", windows, plan);
        }
    }
    let active =
        instance.is_some_and(|entry| active_score(entry, ctx.now_ms) > 0) && plan.is_some();
    let Some(quota) = instance
        .and_then(coding_quota)
        .or_else(|| coding_quota(&body))
    else {
        return if active {
            snapshot(ctx, "ok", Vec::new(), plan)
        } else {
            failure(ctx, "error", "Missing Token Plan quota data")
        };
    };
    let windows: Vec<Value> = [
        count_window(
            "session-5h",
            "Session (5h)",
            quota,
            &["per5HourUsedQuota", "perFiveHourUsedQuota"],
            &["per5HourTotalQuota", "perFiveHourTotalQuota"],
            &[
                "per5HourQuotaNextRefreshTime",
                "perFiveHourQuotaNextRefreshTime",
            ],
        ),
        count_window(
            "weekly",
            "Weekly",
            quota,
            &["perWeekUsedQuota"],
            &["perWeekTotalQuota"],
            &["perWeekQuotaNextRefreshTime"],
        ),
        count_window(
            "monthly",
            "Monthly",
            quota,
            &["perBillMonthUsedQuota", "perMonthUsedQuota"],
            &["perBillMonthTotalQuota", "perMonthTotalQuota"],
            &[
                "perBillMonthQuotaNextRefreshTime",
                "perMonthQuotaNextRefreshTime",
            ],
        ),
    ]
    .into_iter()
    .flatten()
    .collect();
    if windows.is_empty() && !active {
        return failure(ctx, "error", "No Token Plan quota windows found");
    }
    snapshot(ctx, "ok", windows, plan)
}

/// What one quota answer says. `session` tells which credential was refused.
fn answer(ctx: &CollectorContext, reply: Option<&Reply>, session: bool) -> Value {
    let Some(reply) = reply else {
        return failure(ctx, "error", "Token Plan quota request failed");
    };
    match reply.status {
        401 | 403 => {
            let what = if session {
                "Alibaba console session"
            } else {
                "API key"
            };
            failure(
                ctx,
                "auth-missing",
                &format!("{what} rejected ({})", reply.status),
            )
        }
        429 => snapshot(ctx, "rate-limited", Vec::new(), None),
        200..=299 if reply.body.trim().is_empty() => {
            failure(ctx, "error", "Empty Token Plan quota response")
        }
        200..=299 => match serde_json::from_str(reply.body.trim()) {
            Ok(body) => parse(ctx, body),
            Err(_) => failure(ctx, "error", "Invalid Token Plan quota response"),
        },
        status => failure(ctx, "error", &format!("HTTP {status}")),
    }
}

fn settled(snapshot: &Value) -> bool {
    matches!(snapshot["status"].as_str(), Some("ok" | "rate-limited"))
}

/// The `secToken` the dashboard embeds, the user info names or a cookie holds.
fn console_token(ctx: &CollectorContext, jar: &mut CookieJar, region: &Region) -> Option<String> {
    let cookie = jar.header();
    let page = send(
        ctx,
        &format!("{}{}", region.base, region.dashboard),
        &[
            ("Cookie", &cookie),
            (
                "Accept",
                "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
            ),
            ("User-Agent", BROWSER_USER_AGENT),
        ],
        None,
    );
    jar.absorb(page.as_ref());
    if let Some(found) = page
        .filter(|page| page.status == 200)
        .and_then(|page| token_in_page(&page.body))
    {
        return Some(found);
    }
    let cookie = jar.header();
    let referer = format!("{}/", region.base);
    let info = send(
        ctx,
        &format!("{}/tool/user/info.json", region.base),
        &[
            ("Cookie", &cookie),
            ("Accept", "application/json, text/plain, */*"),
            ("Referer", &referer),
            ("User-Agent", BROWSER_USER_AGENT),
        ],
        None,
    );
    jar.absorb(info.as_ref());
    info.filter(|info| info.status == 200)
        .and_then(|info| serde_json::from_str(&info.body).ok())
        .and_then(|body| {
            first_text(&expand(body, 0), &["secToken", "sec_token"]).map(str::to_owned)
        })
        .or_else(|| jar.get("sec_token").map(str::to_owned))
}

fn token_in_page(html: &str) -> Option<String> {
    let pattern = regex::Regex::new(
        r#"(?:SEC_TOKEN|secToken|sec_token|["']SEC_TOKEN["']|["']sec_token["'])\s*:\s*["']([^"']+)["']"#,
    )
    .ok()?;
    let found = pattern.captures(html)?[1].trim().to_owned();
    (!found.is_empty()).then_some(found)
}

fn console_body(region: &Region, token: &str, anonymous_id: Option<&str>, api: &str) -> String {
    let mut cornerstone = json!({
        "feTraceId": uuid::Uuid::new_v4().to_string(),
        "feURL": format!("{}{}", region.base, region.dashboard),
        "protocol": "V2",
        "console": "ONE_CONSOLE",
        "productCode": "p_efm",
        "domain": region.domain,
        "consoleSite": region.site,
        "userNickName": "",
        "userPrincipalName": "",
        "xsp_lang": "en-US",
    });
    if let Some(id) = anonymous_id {
        cornerstone["X-Anonymous-Id"] = json!(id);
    }
    let mut data = json!({ "cornerstoneParam": cornerstone });
    if api == QUOTA_ACTION {
        data["queryCodingPlanInstanceInfoRequest"] =
            json!({"commodityCode": region.commodity, "onlyLatestOne": true});
    } else if api == PLAN_SUBSCRIPTION_ACTION {
        data["queryInstanceInfoRequest"] = json!({"commodityCode": region.plan_commodity});
    }
    let params = json!({"Api": api, "V": "1.0", "Data": data}).to_string();
    url::form_urlencoded::Serializer::new(String::new())
        .append_pair("params", &params)
        .append_pair("region", region.id)
        .append_pair("sec_token", token)
        .finish()
}

fn console_call(
    ctx: &CollectorContext,
    jar: &CookieJar,
    region: &Region,
    token: &str,
    api: &str,
) -> Option<Reply> {
    let url = format!(
        "{}/data/api.json?action={}&product=sfm_bailian&api={QUOTA_ACTION}&_v=undefined",
        region.rpc, region.rpc_action
    );
    let cookie = jar.header();
    let referer = format!("{}{}", region.base, region.referer);
    let mut headers = vec![
        ("Cookie", cookie.as_str()),
        ("Accept", "*/*"),
        ("Content-Type", "application/x-www-form-urlencoded"),
        ("Origin", region.base.as_str()),
        ("Referer", referer.as_str()),
        ("X-Requested-With", "XMLHttpRequest"),
        ("User-Agent", BROWSER_USER_AGENT),
    ];
    if let Some(csrf) = jar.get("login_aliyunid_csrf").or_else(|| jar.get("csrf")) {
        headers.push(("x-xsrf-token", csrf));
        headers.push(("x-csrf-token", csrf));
    }
    let body = console_body(region, token, jar.get("cna"), api);
    send(ctx, &url, &headers, Some(&body))
}

/// The quota as the console shows it to the captured session.
fn by_session(ctx: &CollectorContext, cookie: &str, region: &Region) -> Value {
    let mut jar = CookieJar::new(cookie);
    let token = console_token(ctx, &mut jar, region);
    let mut result = failure(ctx, "auth-missing", "Alibaba console session expired");
    if let Some(token) = &token {
        let (usage, subscription) = std::thread::scope(|scope| {
            let subscription =
                scope.spawn(|| console_call(ctx, &jar, region, token, PLAN_SUBSCRIPTION_ACTION));
            let usage = console_call(ctx, &jar, region, token, PLAN_USAGE_ACTION);
            (usage, subscription.join().ok().flatten())
        });
        jar.absorb(usage.as_ref());
        jar.absorb(subscription.as_ref());
        result = answer(ctx, usage.as_ref(), true);
        if settled(&result) && result["plan"].is_null() {
            let plan = subscription
                .filter(|reply| (200..300).contains(&reply.status))
                .and_then(|reply| serde_json::from_str(&reply.body).ok())
                .and_then(|body| plan_name(&expand(body, 0)));
            if let Some(plan) = plan {
                result["plan"] = json!(plan);
            }
        }
        if !settled(&result) {
            let reply = console_call(ctx, &jar, region, token, QUOTA_ACTION);
            jar.absorb(reply.as_ref());
            result = answer(ctx, reply.as_ref(), true);
        }
    }
    // Only a session that worked: a refused one's rotations are a sign-out.
    // And only over the cookie that was read, not one signed in since.
    if settled(&result) && jar.rotated && ctx.secret("cookie").as_deref() == Some(cookie) {
        ctx.set_secret("cookie", &jar.header());
    }
    result
}

/// A Coding Plan key with the endpoint it belongs to, when that is known.
struct ApiKey {
    key: String,
    region: Option<bool>,
    quota_url: Option<String>,
}

fn cleaned(raw: &str) -> Option<String> {
    let value = raw.trim();
    let value = ['"', '\'']
        .iter()
        .find_map(|quote| value.strip_prefix(*quote)?.strip_suffix(*quote))
        .unwrap_or(value)
        .trim();
    (!value.is_empty()).then(|| value.to_owned())
}

/// Whether a region name or endpoint is the China mainland one.
fn china(value: &str) -> Option<bool> {
    let value = cleaned(value)?.to_ascii_lowercase();
    match value.as_str() {
        "intl" | "international" | "ap-southeast-1" | "singapore" => return Some(false),
        "cn" | "china" | "cn-beijing" | "beijing" => return Some(true),
        _ => {}
    }
    if value.contains("coding-intl")
        || value.contains("alibabacloud.com")
        || value.contains("token-plan.ap-southeast-1.maas.aliyuncs.com")
    {
        return Some(false);
    }
    (value.contains("coding.dashscope") || value.contains("aliyun.com")).then_some(true)
}

/// Only an HTTPS address without credentials of its own may receive the key.
pub(super) fn quota_override(raw: &str) -> Option<String> {
    let url = url::Url::parse(&cleaned(raw)?).ok()?;
    (url.scheme() == "https" && url.username().is_empty() && url.password().is_none())
        .then(|| url.to_string())
}

/// The key and endpoint Qwen Code's own settings name.
fn key_in_settings(settings: &Value) -> Option<ApiKey> {
    let env = &settings["env"];
    let key = API_KEY_ENV
        .iter()
        .find_map(|name| env[*name].as_str().and_then(cleaned))?;
    let openai = &settings["modelProviders"]["openai"];
    let entries = openai
        .as_array()
        .or_else(|| openai["models"].as_array())
        .map_or(&[][..], Vec::as_slice);
    let base = |entry: &Value| entry["baseUrl"].as_str().and_then(cleaned);
    let selected = settings["model"]["name"].as_str();
    let endpoint = base(&settings["model"])
        .or_else(|| {
            entries
                .iter()
                .find(|entry| selected.is_some() && entry["id"].as_str() == selected)
                .and_then(base)
        })
        .or_else(|| entries.iter().find_map(base));
    Some(ApiKey {
        key,
        region: endpoint.as_deref().and_then(china),
        quota_url: None,
    })
}

/// The key the user's Qwen Code already uses: the environment, then its
/// settings file.
fn configured_key(ctx: &CollectorContext) -> Option<ApiKey> {
    if let Some(key) = API_KEY_ENV
        .iter()
        .find_map(|name| ctx.env_var(name).as_deref().and_then(cleaned))
    {
        return Some(ApiKey {
            key,
            region: ctx
                .env_var("ALIBABA_CODING_PLAN_REGION")
                .as_deref()
                .and_then(china),
            quota_url: ctx
                .env_var("ALIBABA_CODING_PLAN_QUOTA_URL")
                .as_deref()
                .and_then(quota_override),
        });
    }
    if ctx.isolated_home {
        return None;
    }
    let folder = ctx
        .env_var("QWEN_HOME")
        .map(PathBuf::from)
        .or_else(|| Some(ctx.home_dir()?.join(".qwen")))?;
    let raw = std::fs::read(folder.join("settings.json")).ok()?;
    key_in_settings(&serde_json::from_slice(&raw).ok()?)
}

fn by_key(ctx: &CollectorContext, api: &ApiKey, regions: &[Region; 2]) -> Value {
    let [intl, cn] = regions;
    let tried: &[Region] = match api.region {
        Some(false) => std::slice::from_ref(intl),
        Some(true) => std::slice::from_ref(cn),
        None => regions,
    };
    let bearer = format!("Bearer {}", api.key);
    let mut last = failure(ctx, "error", "Token Plan quota request failed");
    for region in tried {
        let url = api.quota_url.clone().unwrap_or_else(|| region.quota_url());
        let referer = format!("{}{}", region.base, region.dashboard);
        let body = json!({"queryCodingPlanInstanceInfoRequest":
            {"commodityCode": region.commodity}})
        .to_string();
        let reply = send(
            ctx,
            &url,
            &[
                ("Authorization", &bearer),
                ("x-api-key", &api.key),
                ("X-DashScope-API-Key", &api.key),
                ("Content-Type", "application/json"),
                ("Accept", "application/json"),
                ("Origin", &region.base),
                ("Referer", &referer),
            ],
            Some(&body),
        );
        last = answer(ctx, reply.as_ref(), false);
        if settled(&last) || api.quota_url.is_some() {
            break;
        }
    }
    last
}

/// The session first, then a key. `other` answers for an account billed
/// elsewhere, and is asked only when no session or pasted key says otherwise.
pub(super) fn collect(
    ctx: &CollectorContext,
    regions: &[Region; 2],
    other: impl FnOnce() -> Option<Value>,
) -> Value {
    let present = |key: &str| {
        ctx.secret(key)
            .map(|value| value.trim().to_owned())
            .filter(|value| !value.is_empty())
    };
    let pasted = present("apiKey");
    let mut session = None;
    if let Some(cookie) = present("cookie") {
        // The console sign-in captures the international site's cookies, which
        // must never reach the mainland one.
        let result = by_session(ctx, &cookie, &regions[0]);
        if settled(&result) {
            return result;
        }
        session = Some(result);
    } else if pasted.is_none()
        && let Some(balance) = other()
    {
        return balance;
    }
    let api = pasted
        .map(|key| ApiKey {
            key,
            region: None,
            quota_url: None,
        })
        .or_else(|| configured_key(ctx));
    match api {
        Some(api) => by_key(ctx, &api, regions),
        None => session.unwrap_or_else(|| {
            simple_snapshot(&ctx.provider_id, "auth-missing", ctx.now_ms, None, None)
        }),
    }
}

pub(super) fn official_regions() -> [Region; 2] {
    [Region::intl(), Region::cn()]
}

#[cfg(test)]
#[allow(clippy::expect_used)]
mod tests {
    use super::super::test_server::{context, server};
    use super::*;

    const NOW: u64 = 1_000_000;

    fn local(base: &str) -> [Region; 2] {
        official_regions().map(|mut region| {
            base.clone_into(&mut region.base);
            base.clone_into(&mut region.rpc);
            region
        })
    }

    fn quota_body() -> &'static str {
        r#"{"data":{"codingPlanInstanceInfos":[{"planName":"Alibaba Coding Plan Pro","status":"VALID"}],
            "codingPlanQuotaInfo":{"per5HourUsedQuota":250,"per5HourTotalQuota":1000,
            "perWeekUsedQuota":800,"perWeekTotalQuota":5000,
            "perBillMonthUsedQuota":1200,"perBillMonthTotalQuota":20000}},"status_code":0}"#
    }

    #[test]
    fn plan_answers_become_quota_windows() {
        let dir = tempfile::tempdir().expect("fixture");
        let ctx = context("qwen", dir.path());
        let parsed = parse(&ctx, serde_json::from_str(quota_body()).expect("body"));
        assert_eq!(parsed["plan"], "Alibaba Coding Plan Pro");
        let percents: Vec<_> = parsed["windows"]
            .as_array()
            .expect("windows")
            .iter()
            .map(|window| window["usedPercent"].as_f64())
            .collect();
        assert_eq!(percents, [Some(25.0), Some(16.0), Some(6.0)]);
        // The Token Plan sends ratios inside a string.
        let inner = json!({"code":0, "data":{"per5HourPercentage":0.03,
            "per5HourResetTime": NOW + 3_600_000, "per1WeekPercentage":0.01}, "success":true});
        let parsed = parse(
            &ctx,
            json!({"data":{"DataV2":{"data":inner.to_string()}}, "httpStatusCode":200}),
        );
        assert_eq!(parsed["windows"][0]["usedPercent"], 3.0);
        assert_eq!(parsed["windows"][1]["usedPercent"], 1.0);
        // The most active plan is the one reported.
        let parsed = parse(
            &ctx,
            json!({"data":{"codingPlanInstanceInfos":[
                {"planName":"Expired", "status":"EXPIRED"},
                {"planName":"Active Pro", "status":"VALID"}]}, "statusCode":200}),
        );
        assert_eq!(
            (&parsed["status"], &parsed["plan"]),
            (&json!("ok"), &json!("Active Pro"))
        );
        let parsed = parse(&ctx, json!({"code":401, "message":"nope"}));
        assert_eq!(parsed["status"], "auth-missing");
    }

    #[test]
    fn a_console_session_is_read_and_its_rotation_kept() {
        let dir = tempfile::tempdir().expect("fixture");
        let ctx = context("qwen", dir.path());
        ctx.set_secret("cookie", "login_ticket=old; csrf=c1");
        let (base, seen) = server(|request| {
            if request.starts_with("GET /ap-southeast-1/") {
                (200, "<script>SEC_TOKEN: \"sec-1\"</script>")
            } else if request.contains("usage") {
                (
                    200,
                    r#"{"data":{"per5HourPercentage":0.5},"httpStatusCode":200}"#,
                )
            } else {
                (
                    200,
                    r#"{"data":{"specCode":"standard"},"httpStatusCode":200}"#,
                )
            }
        });
        let result = collect(&ctx, &local(&base), || None);
        assert_eq!(result["status"], "ok", "{result}");
        assert_eq!(result["plan"], "Standard");
        assert_eq!(result["windows"][0]["usedPercent"], 50.0);
        let seen = seen.lock().expect("requests");
        assert_eq!(seen.len(), 3);
        assert!(seen[1].contains("sec_token=sec-1"), "the token is sent");

        let mut jar = CookieJar::new("a=1; b=2");
        jar.absorb(Some(&Reply {
            status: 200,
            set_cookies: vec![
                "a=3; Path=/".to_owned(),
                "b=x; Max-Age=0".to_owned(),
                "c=4".to_owned(),
            ],
            body: String::new(),
        }));
        assert_eq!((jar.header().as_str(), jar.rotated), ("a=3; c=4", true));
    }

    #[test]
    fn the_key_qwen_code_uses_is_tried_on_its_own_region() {
        let dir = tempfile::tempdir().expect("fixture");
        let ctx = context("qwen", dir.path());
        std::fs::create_dir_all(dir.path().join(".qwen")).expect("folder");
        std::fs::write(
            dir.path().join(".qwen/settings.json"),
            json!({"env":{"DASHSCOPE_API_KEY":"test-key"},
                "model":{"name":"m"},
                "modelProviders":{"openai":[{"id":"m",
                    "baseUrl":"https://coding.dashscope.aliyuncs.com/v1"}]}})
            .to_string(),
        )
        .expect("settings");
        let (base, seen) = server(|_| (200, quota_body()));
        let result = collect(&ctx, &local(&base), || None);
        assert_eq!(result["status"], "ok", "{result}");
        let seen = seen.lock().expect("requests");
        assert_eq!(seen.len(), 1);
        assert!(
            seen[0].contains("currentRegionId=cn-beijing"),
            "{}",
            seen[0]
        );
    }

    #[test]
    fn a_key_is_never_sent_to_a_plain_or_credentialed_address() {
        assert_eq!(quota_override("http://example.test/quota"), None);
        assert_eq!(quota_override("https://user:pw@example.test/quota"), None);
        assert!(quota_override("\"https://example.test/quota\"").is_some());
    }

    #[test]
    fn nothing_is_requested_without_a_sign_in() {
        let dir = tempfile::tempdir().expect("fixture");
        let ctx = context("qwen", dir.path());
        let (base, seen) = server(|_| (200, "{}"));
        let result = collect(&ctx, &local(&base), || None);
        assert_eq!(result["status"], "auth-missing");
        assert!(seen.lock().expect("requests").is_empty());
    }
}

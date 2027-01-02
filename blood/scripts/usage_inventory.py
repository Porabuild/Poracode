"""Package the pending usage rows and declarative usage-login catalog for the bundled owner."""
import json
from pathlib import Path
import re
import subprocess


def _build_login_catalog(repo: Path, descriptors: list[dict]) -> list[dict]:
    """Emit a data-driven usage-login catalog so Blood code stays 100% provider-agnostic."""
    by_id = {d["id"]: d for d in descriptors}
    specs: dict[str, dict] = {
        "gemini": {
            "kind": "balance",
            "loginUrl": "https://aistudio.google.com/billing",
            "secretKey": "aiStudioPrepay",
            "reloadMinutes": 30,
            "retentionMs": 86_400_000,
            "passiveDelayMs": 1_500,
            "urlRule": {
                "origin": "https://aistudio.google.com",
                "pathSuffix": "/billing",
                "userPrefix": "/u/",
                "accountParam": "billing",
                "accountFormat": "hex-6-6-6",
            },
            "frameRule": {
                "frameName": "payments-widget-containerIframe",
                "origin": "https://payments.google.com",
                "pathPrefix": "/payments/",
                "pathSuffix": "/embedded_landing_page",
            },
        },
        "copilot": {
            "kind": "github-device",
            "host": "github.com",
            "clientId": "Iv1.b507a08c87ecfe98",
            "scope": "read:user",
            "secretKey": "token",
        },
        "factory": {
            "kind": "local-storage",
            "loginUrl": "https://app.factory.ai/",
            "requiredKey": "workos:refresh-token",
            "store": [
                {"storageKey": "workos:refresh-token", "secretKey": "refresh-token"},
                {"storageKey": "workos:access-token", "secretKey": "access-token"},
            ],
        },
        "grok": {
            "kind": "cookie",
            "loginUrl": "https://grok.com/",
            "cookieUrl": "https://grok.com/",
            "authCookieMatcher": {"mode": "exact_ci", "tokens": ["sso", "sso-rw"]},
        },
        "opencode": {
            "kind": "cookie",
            "loginUrl": "https://opencode.ai/auth",
            "cookieUrl": "https://opencode.ai/",
            "authCookieMatcher": {"mode": "exact_ci", "tokens": ["auth", "__Host-auth"]},
            "sessionProbe": {
                "kind": "http_server_fn",
                "cookieFilterNames": ["auth", "__Host-auth"],
                "endpoint": "https://opencode.ai/_server",
                "serverId": "def39973159c7f0483d8793a822b8dbb10d067e12c65455fcb4608459ba0234f",
                "origin": "https://opencode.ai",
                "referer": "https://opencode.ai",
                "signedOutMarkers": [
                    "login",
                    "sign in",
                    "auth/authorize",
                    "not associated with an account",
                    'actor of type "public"',
                ],
                "idPrefix": "wrk_",
                "timeoutMs": 5_000,
            },
        },
        "qwen": {
            "kind": "cookie",
            "loginUrl": "https://modelstudio.console.alibabacloud.com/ap-southeast-1/?tab=plan#/efm/subscription/token-plan/personal",
            "cookieUrl": "https://modelstudio.console.alibabacloud.com/",
            "authCookieMatcher": {
                "mode": "exact_ci",
                "tokens": [
                    "login_aliyunid_ticket",
                    "login_aliyunid_pk",
                    "login_current_pk",
                    "login_aliyunid",
                ],
            },
            "sessionProbe": {
                "kind": "cookie_set",
                "requiredAll": ["login_aliyunid_ticket"],
                "requiredAny": ["login_aliyunid_pk", "login_current_pk", "login_aliyunid"],
            },
        },
        "muse": {
            "kind": "cookie",
            "loginUrl": "https://dev.meta.ai/usage",
            "cookieUrl": "https://dev.meta.ai/",
            "authCookieMatcher": {"mode": "exact_ci", "tokens": ["llm_sess"]},
            "validateTabUrl": {
                "origin": "https://dev.meta.ai",
                "requiredQueryParam": "team_id",
            },
            "captureUrlParams": [{"param": "team_id", "secretKey": "teamId"}],
        },
        "qoder": {
            "kind": "cookie",
            "loginUrl": "https://qoder.com/",
            "cookieUrl": "https://qoder.com/",
            "authCookieMatcher": {
                "mode": "contains_ci",
                "tokens": ["qoder", "session", "token", "auth"],
            },
            "sessionProbe": {
                "kind": "http_status_2xx",
                "endpoint": "https://qoder.com/api/v2/me/usages/big_model_credits",
                "origin": "https://qoder.com",
                "retryableStatuses": [429],
                "retryableMinStatus": 500,
                "timeoutMs": 15_000,
            },
        },
    }
    for desc in descriptors:
        if desc.get("needsLogin") and desc.get("mechanism") == "api-key":
            specs[desc["id"]] = {"kind": "api-key"}
    for pid in specs:
        if pid not in by_id:
            raise ValueError(f"Usage login config has no provider descriptor: {pid}")
    rows = []
    for pid, spec in specs.items():
        desc = by_id[pid]
        rows.append({
            "id": pid,
            "label": desc.get("label", pid),
            "apiKeyFallback": bool(desc.get("apiKeyFallback", False)),
            **spec,
        })
    return rows


def stage(repo: Path, destination: Path) -> None:
    table = repo / "native/hostd/src/native_supervisor/usage/collectors/mod.rs"
    text = table.read_text(encoding="utf-8").split("pub const BUILTIN_COLLECTORS:", 1)[1]
    declared = text.split("\n];", 1)[0]
    ids = re.findall(r'^\s*id:\s*"([\w.-]+)",', declared, re.MULTILINE)
    if not ids or len(ids) != len(set(ids)) or declared.count("CollectorSpec {") != len(ids):
        raise ValueError("Check the native supervisor collector declarations")
    program = """
        import {allUsageProviderDescriptors} from './packages/agents-usage/src/providers.ts';
        console.log(JSON.stringify(allUsageProviderDescriptors().map(({id,label,needsLogin,mechanism,apiKeyFallback})=>({
            id,label,needsLogin:Boolean(needsLogin),mechanism:mechanism??'',apiKeyFallback:Boolean(apiKeyFallback)
        }))));
    """
    descriptors = json.loads(subprocess.check_output(
        ["node", "--input-type=module", "-e", program], cwd=repo, text=True))
    labels = {d["id"]: d["label"] for d in descriptors}
    rows = [{"id": key, "label": labels.get(key, key)} for key in ids]
    (destination / "usage-catalog.json").write_text(json.dumps(rows, separators=(",", ":")), encoding="utf-8")
    login_rows = _build_login_catalog(repo, descriptors)
    (destination / "usage-login-catalog.json").write_text(
        json.dumps(login_rows, separators=(",", ":")), encoding="utf-8")

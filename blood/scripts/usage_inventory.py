"""Package the pending usage rows and dynamically extracted usage-login catalog for the bundled owner."""
import json
from pathlib import Path
import re
import subprocess


_EXTRACT_LOGIN_CATALOG_JS = r"""
import { readFileSync } from "node:fs";
import { buildSync } from "esbuild";

const repo = process.cwd();
const built = buildSync({
  stdin: {
    contents: `
      export { PROVIDER_CONFIGS, USAGE_PROVIDER_BY_ID } from "./src/main/usageLogin/providerLoginConfigs.ts";
    `,
    resolveDir: repo,
    loader: "ts",
  },
  absWorkingDir: repo,
  platform: "node",
  format: "esm",
  target: "node26",
  bundle: true,
  write: false,
  alias: { "@": repo + "/src" },
});
const { PROVIDER_CONFIGS, USAGE_PROVIDER_BY_ID } = await import(
  "data:text/javascript;base64," +
    Buffer.from(built.outputFiles[0].contents).toString("base64")
);

const read = (rel) => readFileSync(`${repo}/${rel}`, "utf8");
const loginConfigsSrc = read("src/main/usageLogin/providerLoginConfigs.ts");
const visibleBalanceSrc = read("src/main/usageLogin/visibleBalance.ts");
const balanceSrc = read("src/main/usageLogin/aiStudioBalance.ts");
const openCodeWebSrc = read("packages/agents-usage/src/openCodeWeb.ts");
const qoderCollectorSrc = read("packages/agents-usage/src/collectors/qoder.ts");

function parseBalanceTiming() {
  const reloadMatch = visibleBalanceSrc.match(/const\s+SESSION_RELOAD_MINUTES\s*=\s*(\d+)/);
  const retentionMatch = visibleBalanceSrc.match(/Date\.now\(\)\s*\+\s*([\d_]+)/);
  const passiveMatch = visibleBalanceSrc.match(/check\(false\)[\s\S]*?,\s*(\d+)\s*\)/);
  return {
    reloadMinutes: reloadMatch ? Number(reloadMatch[1]) : 30,
    retentionMs: retentionMatch ? Number(retentionMatch[1].replaceAll("_", "")) : 86_400_000,
    passiveDelayMs: passiveMatch ? Number(passiveMatch[1]) : 1_500,
  };
}

function parseBalanceRules() {
  const outerOrigin = balanceSrc.match(/url\.origin\s*!==\s*"([^"]+)"/)?.[1] ?? "";
  const outerPath = balanceSrc.match(/\/(\^\\\/\(\?:[^)]+\)\?[^$]+\$)\/\.test\(url\.pathname\)/)?.[1] ?? "";
  const outerParts = outerPath.match(/^\^\\\/\(\?:([A-Za-z0-9_-]+)\\\/\\d\+\\\/\)\?([A-Za-z0-9_-]+)\\\/\?\$$/);
  const acctRegex = balanceSrc.match(/!\/(\^[^/]+\$)\/i\.test\(url\.searchParams\.get\("([^"]+)"\)/);
  const frameName = balanceSrc.match(/frame\.name\s*===\s*"([^"]+)"/)?.[1] ?? "";
  const frameOrigin = balanceSrc.match(/url\.origin\s*===\s*"([^"]+)"/)?.[1] ?? "";
  const framePath = balanceSrc.match(/\/(\^\\\/[A-Za-z0-9_-]+\\\/\(\?:[^)]+\)\?[^$]+\$)\/\.test\(url\.pathname\)/)?.[1] ?? "";
  const frameParts = framePath.match(/^\^\\\/([A-Za-z0-9_-]+)\\\/\(\?:([A-Za-z0-9_-]+)\\\/\\d\+\\\/\)\?([A-Za-z0-9_-]+)\\\/\?\$$/);
  const suffixMatch = balanceSrc.match(/\\s\+([^$]+)\$\/i\.exec/);
  if (!outerParts || !frameParts) {
    throw new Error("Failed to extract balance URL/frame rules from aiStudioBalance.ts");
  }
  return {
    urlRule: {
      origin: outerOrigin,
      pathSuffix: `/${outerParts[2]}`,
      userPrefix: `/${outerParts[1]}/`,
      accountParam: acctRegex?.[2] ?? "",
      accountPattern: acctRegex?.[1] ?? "",
    },
    frameRule: {
      frameName,
      origin: frameOrigin,
      pathPrefix: `/${frameParts[1]}/`,
      userSegment: `${frameParts[2]}/`,
      pathSuffix: `/${frameParts[3]}`,
    },
    secondaryCreditSuffix: suffixMatch ? suffixMatch[1].trim() : "",
  };
}

function parseTabUrlRule(id, fn) {
  if (typeof fn !== "function") return undefined;
  const src = fn.toString();
  const param = src.match(/searchParams\.get\("([^"]+)"\)/)?.[1];
  const originLiteral = src.match(/origin\s*===\s*"([^"]+)"/)?.[1];
  let origin = originLiteral;
  if (!origin) {
    const varName = src.match(/origin\s*===\s*([A-Za-z0-9_$]+)/)?.[1];
    if (varName) {
      origin = loginConfigsSrc.match(new RegExp(`const\\s+${varName}\\s*=\\s*"([^"]+)"`))?.[1];
    }
  }
  if (!origin || !param) {
    throw new Error(`Failed to extract validateTabUrl rule for usage login provider: ${id}`);
  }
  return { origin, requiredQueryParam: param };
}

function parseSessionProbe(id, fn) {
  if (typeof fn !== "function") return undefined;
  const src = fn.toString();
  if (src.includes("isAlibabaConsoleSessionCandidate")) {
    const fnBody = loginConfigsSrc.match(/function\s+isAlibabaConsoleSessionCandidate[\s\S]*?\n\}/)?.[0] ?? "";
    const names = [...fnBody.matchAll(/names\.has\("([^"]+)"\)/g)].map((m) => m[1]);
    const requiredAll = names.slice(0, 1);
    const requiredAny = names.slice(1);
    if (requiredAll.length === 0 || requiredAny.length === 0) {
      throw new Error(`Failed to extract cookie_set session probe for usage login provider: ${id}`);
    }
    return {
      kind: "cookie_set",
      requiredAll,
      requiredAny,
    };
  }
  if (src.includes("isOpenCodeSessionLive")) {
    const serverId = openCodeWebSrc.match(/OPENCODE_WORKSPACES_SERVER_ID\s*=\s*"([^"]+)"/)?.[1] ?? "";
    const cookieSet = openCodeWebSrc.match(/OPENCODE_AUTH_COOKIE_NAMES\s*=\s*new Set\(\[([^\]]+)\]\)/)?.[1] ?? "";
    const cookieFilterNames = [...cookieSet.matchAll(/"([^"]+)"/g)].map((m) => m[1]);
    const endpoint = openCodeWebSrc.match(/https:\/\/[^"'\s]+\/_server/)?.[0] ?? "";
    const origin = endpoint ? new URL(endpoint).origin : "";
    const signedOutFn = openCodeWebSrc.match(/export function looksSignedOut[\s\S]*?\n\}/)?.[0] ?? "";
    const signedOutMarkers = [...signedOutFn.matchAll(/lower\.includes\((['"`])(.+?)\1\)/g)].map((m) => m[2]);
    const idPrefix = openCodeWebSrc.match(/startsWith\("([^"]+)"\)/)?.[1] ?? "";
    const timeoutMs = Number(openCodeWebSrc.match(/timeoutMs:\s*([\d_]+)/)?.[1]?.replaceAll("_", "") ?? "0");
    if (
      !serverId ||
      cookieFilterNames.length === 0 ||
      !endpoint ||
      !origin ||
      signedOutMarkers.length === 0 ||
      !idPrefix ||
      !(timeoutMs > 0)
    ) {
      throw new Error(`Failed to extract http_server_fn session probe for usage login provider: ${id}`);
    }
    return {
      kind: "http_server_fn",
      cookieFilterNames,
      endpoint,
      serverId,
      origin,
      referer: origin,
      signedOutMarkers,
      idPrefix,
      timeoutMs,
    };
  }
  if (src.includes("isQoderSessionLive")) {
    const endpoint = qoderCollectorSrc.match(/QODER_USAGES_ENDPOINT\s*=\s*"([^"]+)"/)?.[1] ?? "";
    const origin = endpoint ? new URL(endpoint).origin : "";
    const timeoutMs = Number(qoderCollectorSrc.match(/timeoutMs:\s*([\d_]+)/)?.[1]?.replaceAll("_", "") ?? "0");
    if (!endpoint || !origin || !(timeoutMs > 0)) {
      throw new Error(`Failed to extract http_status_2xx session probe for usage login provider: ${id}`);
    }
    return {
      kind: "http_status_2xx",
      endpoint,
      origin,
      retryableStatuses: [429],
      retryableMinStatus: 500,
      timeoutMs,
    };
  }
  throw new Error(`Unsupported validateSession probe for usage login provider: ${id}`);
}

const balanceTiming = parseBalanceTiming();
const balanceRules = parseBalanceRules();

const rows = [];
for (const [id, cfg] of Object.entries(PROVIDER_CONFIGS)) {
  const desc = USAGE_PROVIDER_BY_ID.get(id);
  if (!desc) throw new Error(`Usage login config has no provider descriptor: ${id}`);
  const row = {
    id,
    label: desc.label ?? id,
    apiKeyFallback: Boolean(desc.apiKeyFallback),
    kind: cfg.kind,
  };
  if (cfg.kind === "balance") {
    Object.assign(row, {
      loginUrl: cfg.loginUrl,
      secretKey: cfg.secretKey,
      ...balanceTiming,
      ...balanceRules,
    });
  } else if (cfg.kind === "github-device") {
    Object.assign(row, {
      host: cfg.host,
      clientId: cfg.clientId,
      scope: cfg.scope,
      secretKey: "token",
    });
  } else if (cfg.kind === "local-storage") {
    Object.assign(row, {
      loginUrl: cfg.loginUrl,
      requiredKey: cfg.requiredKey,
      store: Object.entries(cfg.store).map(([storageKey, secretKey]) => ({
        storageKey,
        secretKey,
      })),
    });
  } else if (cfg.kind === "cookie") {
    row.loginUrl = cfg.loginUrl;
    row.cookieUrl = cfg.cookieUrl;
    row.authCookieMatcher = {
      mode: cfg.authCookiePattern.ignoreCase ? "regex_ci" : "regex",
      pattern: cfg.authCookiePattern.source,
      tokens: [],
    };
    const tabUrlRule = parseTabUrlRule(id, cfg.validateTabUrl);
    if (tabUrlRule) row.validateTabUrl = tabUrlRule;
    if (cfg.captureUrlParams) row.captureUrlParams = cfg.captureUrlParams;
    const probe = parseSessionProbe(id, cfg.validateSession);
    if (probe) row.sessionProbe = probe;
  }
  rows.push(row);
}

const descriptors = [...USAGE_PROVIDER_BY_ID.values()].map(({ id, label }) => ({ id, label }));
console.log(JSON.stringify({ descriptors, loginRows: rows }));
"""


def stage(repo: Path, destination: Path) -> None:
    table = repo / "native/hostd/src/native_supervisor/usage/collectors/mod.rs"
    text = table.read_text(encoding="utf-8").split("pub const BUILTIN_COLLECTORS:", 1)[1]
    declared = text.split("\n];", 1)[0]
    ids = re.findall(r'^\s*id:\s*"([\w.-]+)",', declared, re.MULTILINE)
    if not ids or len(ids) != len(set(ids)) or declared.count("CollectorSpec {") != len(ids):
        raise ValueError("Check the native supervisor collector declarations")
    payload = json.loads(subprocess.check_output(
        ["node", "--input-type=module", "-e", _EXTRACT_LOGIN_CATALOG_JS], cwd=repo, text=True))
    labels = {d["id"]: d["label"] for d in payload["descriptors"]}
    rows = [{"id": key, "label": labels.get(key, key)} for key in ids]
    (destination / "usage-catalog.json").write_text(
        json.dumps(rows, separators=(",", ":")), encoding="utf-8")
    (destination / "usage-login-catalog.json").write_text(
        json.dumps(payload["loginRows"], separators=(",", ":")), encoding="utf-8")


if __name__ == "__main__":
    import sys
    import tempfile

    repo_root = Path(__file__).resolve().parents[2]
    with tempfile.TemporaryDirectory() as tmp_dir:
        out = Path(tmp_dir)
        stage(repo_root, out)
        catalog = json.loads((out / "usage-catalog.json").read_text(encoding="utf-8"))
        login_catalog = json.loads((out / "usage-login-catalog.json").read_text(encoding="utf-8"))
        if not catalog or not login_catalog:
            raise SystemExit("Empty usage catalog or usage-login catalog")
        if "--check" in sys.argv:
            print(f"usage_inventory OK: {len(catalog)} collectors, {len(login_catalog)} login configs")

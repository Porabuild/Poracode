import type { IncomingMessage } from "node:http";
import { describe, expect, it } from "vitest";
import {
  bundledWebClientAssetPath,
  bundledWebClientCacheControl,
  bundledWebClientContentType,
  bundledWebClientDocumentPath,
  hasUnsafeWindowsPathSegment,
  isLegacyClientPath,
  isSpaNavigationRequest,
} from "./bundledWebClient.testFixtures";

function navigationRequest(method: string, accept?: string): IncomingMessage {
  return { method, headers: accept === undefined ? {} : { accept } } as IncomingMessage;
}

describe("bundled web client asset registry", () => {
  it("maps the canonical entry to the bundled document", () => {
    expect(bundledWebClientDocumentPath("/")).toBe("index.html");
    expect(bundledWebClientDocumentPath("/index.html")).toBe("index.html");
    expect(bundledWebClientDocumentPath("/thread/abc")).toBeNull();
  });

  it('bundledWebClientAssetPath maps "/manifest.webmanifest"', () => {
    expect(bundledWebClientAssetPath("/manifest.webmanifest")).toBe("manifest.webmanifest");
  });

  it('bundledWebClientAssetPath maps "/service-worker.js"', () => {
    expect(bundledWebClientAssetPath("/service-worker.js")).toBe("service-worker.js");
  });

  it('bundledWebClientAssetPath maps "/app-icon.svg"', () => {
    expect(bundledWebClientAssetPath("/app-icon.svg")).toBe("app-icon.svg");
  });

  it('bundledWebClientAssetPath maps "/app-icon-nightly.svg"', () => {
    expect(bundledWebClientAssetPath("/app-icon-nightly.svg")).toBe("app-icon-nightly.svg");
  });

  it('bundledWebClientAssetPath maps "/notification.mp3"', () => {
    expect(bundledWebClientAssetPath("/notification.mp3")).toBe("notification.mp3");
  });

  it('bundledWebClientAssetPath maps "/robots.txt"', () => {
    expect(bundledWebClientAssetPath("/robots.txt")).toBe("robots.txt");
  });

  it('bundledWebClientAssetPath maps "/assets/index-abc123.js"', () => {
    expect(bundledWebClientAssetPath("/assets/index-abc123.js")).toBe("assets/index-abc123.js");
  });

  it('bundledWebClientAssetPath maps "/icons/icon-512.png"', () => {
    expect(bundledWebClientAssetPath("/icons/icon-512.png")).toBe("icons/icon-512.png");
  });

  it('bundledWebClientAssetPath maps "/poracode-ssh-runtime/manifest.json"', () => {
    expect(bundledWebClientAssetPath("/poracode-ssh-runtime/manifest.json")).toBe(
      "poracode-ssh-runtime/manifest.json",
    );
  });

  it('bundledWebClientAssetPath maps "/poracode-ssh-runtime/runtime.bin"', () => {
    expect(bundledWebClientAssetPath("/poracode-ssh-runtime/runtime.bin")).toBe(
      "poracode-ssh-runtime/runtime.bin",
    );
  });

  it("refuses NTFS alternate data streams and trailing dot/space segments", () => {
    for (const path of [
      "/assets/index-abc123.js::$DATA",
      "/assets/index-abc123.js:stream",
      "/assets/index-abc123.js.",
      "/assets/index-abc123.js ",
      "/assets./index-abc123.js",
      "/icons /icon-512.png",
      "/robots.txt.",
      "/robots.txt:$DATA",
      "/manifest.webmanifest ",
      "/poracode-ssh-runtime/runtime.bin:x",
      "/poracode-ssh-runtime/runtime.bin.",
    ]) {
      expect(bundledWebClientAssetPath(path)).toBeNull();
    }
    expect(hasUnsafeWindowsPathSegment("assets/a.js")).toBe(false);
    expect(hasUnsafeWindowsPathSegment("assets/a.js.")).toBe(true);
  });

  it('bundledWebClientAssetPath maps "/"', () => {
    expect(bundledWebClientAssetPath("/")).toBeNull();
  });

  it('bundledWebClientAssetPath maps "/index.html"', () => {
    expect(bundledWebClientAssetPath("/index.html")).toBeNull();
  });

  it('bundledWebClientAssetPath maps "/assets"', () => {
    expect(bundledWebClientAssetPath("/assets")).toBeNull();
  });

  it('bundledWebClientAssetPath maps "/assets/"', () => {
    expect(bundledWebClientAssetPath("/assets/")).toBeNull();
  });

  it('bundledWebClientAssetPath maps "/icons/"', () => {
    expect(bundledWebClientAssetPath("/icons/")).toBeNull();
  });

  it('bundledWebClientAssetPath maps "/poracode-ssh-runtime/"', () => {
    expect(bundledWebClientAssetPath("/poracode-ssh-runtime/")).toBeNull();
  });

  it('bundledWebClientAssetPath maps "/poracode-ssh-runtime/other.bin"', () => {
    expect(bundledWebClientAssetPath("/poracode-ssh-runtime/other.bin")).toBeNull();
  });

  it('bundledWebClientAssetPath maps "/poracode-ssh-runtime/../secrets.json"', () => {
    expect(bundledWebClientAssetPath("/poracode-ssh-runtime/../secrets.json")).toBeNull();
  });

  it('bundledWebClientAssetPath maps "/package.json"', () => {
    expect(bundledWebClientAssetPath("/package.json")).toBeNull();
  });

  it('bundledWebClientAssetPath maps "/.well-known/assetlinks.json"', () => {
    expect(bundledWebClientAssetPath("/.well-known/assetlinks.json")).toBeNull();
  });

  it('bundledWebClientAssetPath maps "/api/icons/icon-192.png"', () => {
    expect(bundledWebClientAssetPath("/api/icons/icon-192.png")).toBeNull();
  });

  it('bundledWebClientAssetPath maps "/assets\\\\secrets.json"', () => {
    expect(bundledWebClientAssetPath("/assets\\secrets.json")).toBeNull();
  });

  it('bundledWebClientAssetPath maps "/assets/secret\\u0000.js"', () => {
    expect(bundledWebClientAssetPath("/assets/secret\0.js")).toBeNull();
  });

  it('bundledWebClientContentType maps "assets/index.js"', () => {
    expect(bundledWebClientContentType("assets/index.js")).toBe(
      "application/javascript; charset=utf-8",
    );
  });

  it('bundledWebClientContentType maps "manifest.webmanifest"', () => {
    expect(bundledWebClientContentType("manifest.webmanifest")).toBe(
      "application/manifest+json; charset=utf-8",
    );
  });

  it('bundledWebClientContentType maps "notification.mp3"', () => {
    expect(bundledWebClientContentType("notification.mp3")).toBe("audio/mpeg");
  });

  it('bundledWebClientContentType maps "robots.txt"', () => {
    expect(bundledWebClientContentType("robots.txt")).toBe("text/plain; charset=utf-8");
  });

  it('bundledWebClientContentType maps "poracode-ssh-runtime/runtime.bin"', () => {
    expect(bundledWebClientContentType("poracode-ssh-runtime/runtime.bin")).toBe(
      "application/octet-stream",
    );
  });

  it('bundledWebClientContentType maps "poracode-ssh-runtime/manifest.json"', () => {
    expect(bundledWebClientContentType("poracode-ssh-runtime/manifest.json")).toBe(
      "application/json; charset=utf-8",
    );
  });

  it('bundledWebClientContentType maps "icons/icon-512.png"', () => {
    expect(bundledWebClientContentType("icons/icon-512.png")).toBe("image/png");
  });

  it('bundledWebClientContentType maps "unknown.weird"', () => {
    expect(bundledWebClientContentType("unknown.weird")).toBe("application/octet-stream");
  });

  it('bundledWebClientCacheControl maps "assets/index.js"', () => {
    expect(bundledWebClientCacheControl("assets/index.js")).toBe(
      "public, max-age=31536000, immutable",
    );
  });

  it('bundledWebClientCacheControl maps "icons/icon-512.png"', () => {
    expect(bundledWebClientCacheControl("icons/icon-512.png")).toBe("public, max-age=604800");
  });

  it('bundledWebClientCacheControl maps "service-worker.js"', () => {
    expect(bundledWebClientCacheControl("service-worker.js")).toBe(
      "no-cache, no-store, must-revalidate",
    );
  });

  it('bundledWebClientCacheControl maps "index.html"', () => {
    expect(bundledWebClientCacheControl("index.html")).toBe("no-cache");
  });

  it('bundledWebClientCacheControl maps "manifest.webmanifest"', () => {
    expect(bundledWebClientCacheControl("manifest.webmanifest")).toBe("no-cache");
  });

  it('bundledWebClientCacheControl maps "poracode-ssh-runtime/runtime.bin"', () => {
    expect(bundledWebClientCacheControl("poracode-ssh-runtime/runtime.bin")).toBe("no-cache");
  });

  it("identifies retired app entries", () => {
    expect(isLegacyClientPath("/desktop/projects/example")).toBe(true);
    expect(isLegacyClientPath("/app/threads/example")).toBe(true);
    expect(isLegacyClientPath("/pair")).toBe(true);
    expect(isLegacyClientPath("/mobile.html")).toBe(true);
    expect(isLegacyClientPath("/")).toBe(false);
  });
});

describe("SPA deep-link refresh classification", () => {
  it("accepts only HTML navigations outside the reserved and static namespaces", () => {
    expect(
      isSpaNavigationRequest(navigationRequest("GET", "text/html,*/*;q=0.8"), "/thread/abc"),
    ).toBe(true);
    expect(isSpaNavigationRequest(navigationRequest("GET", "text/html"), "/thread/")).toBe(true);
    expect(isSpaNavigationRequest(navigationRequest("HEAD", "text/html"), "/thread/abc")).toBe(
      true,
    );
  });

  it("never answers API/auth traffic, static paths, files or non-navigations", () => {
    expect(isSpaNavigationRequest(navigationRequest("GET", "text/html"), "/api")).toBe(false);
    expect(isSpaNavigationRequest(navigationRequest("GET", "text/html"), "/api/snapshot")).toBe(
      false,
    );
    expect(isSpaNavigationRequest(navigationRequest("GET", "text/html"), "/oauth/token")).toBe(
      false,
    );
    expect(
      isSpaNavigationRequest(
        navigationRequest("GET", "text/html"),
        "/.well-known/poracode/environment",
      ),
    ).toBe(false);
    expect(isSpaNavigationRequest(navigationRequest("GET", "text/html"), "/forward/abc")).toBe(
      false,
    );
    expect(isSpaNavigationRequest(navigationRequest("GET", "text/html"), "/ws")).toBe(false);
    expect(
      isSpaNavigationRequest(navigationRequest("GET", "text/html"), "/assets/missing.js"),
    ).toBe(false);
    expect(
      isSpaNavigationRequest(navigationRequest("GET", "text/html"), "/manifest.webmanifest"),
    ).toBe(false);
    expect(isSpaNavigationRequest(navigationRequest("GET", "text/html"), "/desktop")).toBe(false);
    expect(isSpaNavigationRequest(navigationRequest("GET", "text/html"), "/thread/a.b")).toBe(
      false,
    );
    expect(isSpaNavigationRequest(navigationRequest("GET", "text/html"), "/secrets.json")).toBe(
      false,
    );
    expect(
      isSpaNavigationRequest(navigationRequest("GET", "application/json"), "/thread/abc"),
    ).toBe(false);
    expect(isSpaNavigationRequest(navigationRequest("GET"), "/thread/abc")).toBe(false);
    expect(isSpaNavigationRequest(navigationRequest("POST", "text/html"), "/thread/abc")).toBe(
      false,
    );
    expect(isSpaNavigationRequest(navigationRequest("OPTIONS", "text/html"), "/thread/abc")).toBe(
      false,
    );
  });
});

import { describe, expect, it } from "vitest";
import {
  builtClientHtmlFile,
  isBuiltClientAssetPath,
  isLegacyClientPath,
} from "./staticClientApp.testFixtures";

describe("built canonical client", () => {
  it("serves only the canonical root entry", () => {
    expect(builtClientHtmlFile("/")).toBe("index.html");
    expect(builtClientHtmlFile("/index.html")).toBe("index.html");
    expect(builtClientHtmlFile("/desktop")).toBeNull();
    expect(builtClientHtmlFile("/app/threads/example")).toBeNull();
    expect(builtClientHtmlFile("/mobile.html")).toBeNull();
    expect(builtClientHtmlFile("/assets/client.js")).toBeNull();
  });

  it('isLegacyClientPath maps "/desktop"', () => {
    expect(isLegacyClientPath("/desktop")).toBe(true);
  });

  it('isLegacyClientPath maps "/desktop/projects/example"', () => {
    expect(isLegacyClientPath("/desktop/projects/example")).toBe(true);
  });

  it('isLegacyClientPath maps "/app"', () => {
    expect(isLegacyClientPath("/app")).toBe(true);
  });

  it('isLegacyClientPath maps "/app/threads/example"', () => {
    expect(isLegacyClientPath("/app/threads/example")).toBe(true);
  });

  it('isLegacyClientPath maps "/pair"', () => {
    expect(isLegacyClientPath("/pair")).toBe(true);
  });

  it('isLegacyClientPath maps "/mobile.html"', () => {
    expect(isLegacyClientPath("/mobile.html")).toBe(true);
  });

  it('isLegacyClientPath maps "/"', () => {
    expect(isLegacyClientPath("/")).toBe(false);
  });

  it('isBuiltClientAssetPath maps "/assets/client.js"', () => {
    expect(isBuiltClientAssetPath("/assets/client.js")).toBe(true);
  });

  it('isBuiltClientAssetPath maps "/thread/assets/client.js"', () => {
    expect(isBuiltClientAssetPath("/thread/assets/client.js")).toBe(false);
  });

  it('isBuiltClientAssetPath maps "/thread/icons/icon-192.png"', () => {
    expect(isBuiltClientAssetPath("/thread/icons/icon-192.png")).toBe(false);
  });

  it('isBuiltClientAssetPath maps "/icons/icon-192.png"', () => {
    expect(isBuiltClientAssetPath("/icons/icon-192.png")).toBe(true);
  });

  it('isBuiltClientAssetPath maps "/api/icons/icon-192.png"', () => {
    expect(isBuiltClientAssetPath("/api/icons/icon-192.png")).toBe(false);
  });

  it('isBuiltClientAssetPath maps "/manifest.webmanifest"', () => {
    expect(isBuiltClientAssetPath("/manifest.webmanifest")).toBe(true);
  });

  it('isBuiltClientAssetPath maps "/service-worker.js"', () => {
    expect(isBuiltClientAssetPath("/service-worker.js")).toBe(true);
  });

  it('isBuiltClientAssetPath maps "/app-icon.svg"', () => {
    expect(isBuiltClientAssetPath("/app-icon.svg")).toBe(true);
  });

  it('isBuiltClientAssetPath maps "/app-icon-nightly.svg"', () => {
    expect(isBuiltClientAssetPath("/app-icon-nightly.svg")).toBe(true);
  });

  it('isBuiltClientAssetPath maps "/notification.mp3"', () => {
    expect(isBuiltClientAssetPath("/notification.mp3")).toBe(true);
  });

  it('isBuiltClientAssetPath maps "/robots.txt"', () => {
    expect(isBuiltClientAssetPath("/robots.txt")).toBe(true);
  });

  it('isBuiltClientAssetPath maps "/poracode-ssh-runtime/manifest.json"', () => {
    expect(isBuiltClientAssetPath("/poracode-ssh-runtime/manifest.json")).toBe(true);
  });

  it('isBuiltClientAssetPath maps "/poracode-ssh-runtime/runtime.bin"', () => {
    expect(isBuiltClientAssetPath("/poracode-ssh-runtime/runtime.bin")).toBe(true);
  });

  it('isBuiltClientAssetPath maps "/poracode-ssh-runtime/other.bin"', () => {
    expect(isBuiltClientAssetPath("/poracode-ssh-runtime/other.bin")).toBe(false);
  });

  it('isBuiltClientAssetPath maps "/poracode-ssh-runtime/"', () => {
    expect(isBuiltClientAssetPath("/poracode-ssh-runtime/")).toBe(false);
  });

  it('isBuiltClientAssetPath maps "/assets"', () => {
    expect(isBuiltClientAssetPath("/assets")).toBe(false);
  });

  it('isBuiltClientAssetPath maps "/assets/"', () => {
    expect(isBuiltClientAssetPath("/assets/")).toBe(false);
  });

  it('isBuiltClientAssetPath maps "/icons"', () => {
    expect(isBuiltClientAssetPath("/icons")).toBe(false);
  });

  it('isBuiltClientAssetPath maps "/secrets.json"', () => {
    expect(isBuiltClientAssetPath("/secrets.json")).toBe(false);
  });

  it('isBuiltClientAssetPath maps "/.well-known/assetlinks.json"', () => {
    expect(isBuiltClientAssetPath("/.well-known/assetlinks.json")).toBe(false);
  });

  it('isBuiltClientAssetPath maps "/assets\\\\..\\\\secrets.json"', () => {
    expect(isBuiltClientAssetPath("/assets\\..\\secrets.json")).toBe(false);
  });
});

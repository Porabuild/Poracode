import type { HttpClient } from "@poracode/agents-usage";
import { beforeEach, describe, expect, it, vi } from "vitest";

const nativeClientFactory = vi.hoisted(() =>
  vi.fn<() => import("@poracode/agents-usage").HttpClient>(),
);

vi.mock("./usageHttpClient", () => ({
  createNativeUsageHttpClient: nativeClientFactory,
}));
vi.mock("./usageCredentials", () => ({
  createNativeCredentialStore: () => ({}),
}));

import { createNativeUsageHost } from "./usageHost";

describe("createNativeUsageHost", () => {
  beforeEach(() => nativeClientFactory.mockReset());

  it("wires usage calls through the native HTTP client factory", async () => {
    const request = vi.fn<HttpClient["request"]>().mockResolvedValue({
      status: 200,
      headers: {},
      body: "fixture response",
    });
    const http: HttpClient = { request };
    nativeClientFactory.mockReturnValue(http);

    const host = createNativeUsageHost();
    const response = await host.http.request({ url: "https://usage.invalid/quota" });

    expect(nativeClientFactory).toHaveBeenCalledOnce();
    expect(host.http).toBe(http);
    expect(request).toHaveBeenCalledWith({ url: "https://usage.invalid/quota" });
    expect(response.body).toBe("fixture response");
  });
});

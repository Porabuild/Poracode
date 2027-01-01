import { afterEach, expect, it, vi } from "vitest";
import environment from "../../../../protocol/remote/v3/fixtures/environment.json";
import { mainProcessFetch } from "./mainProcessFetch";
import { defaultClientFactory } from "./transportFactories";

vi.mock("./mainProcessFetch", () => ({ mainProcessFetch: vi.fn<typeof mainProcessFetch>() }));
afterEach(() => vi.resetAllMocks());

it.each(["cli", "desktop", "helper", undefined])(
  "validates the %s host descriptor",
  async (hostMode) => {
    vi.mocked(mainProcessFetch).mockResolvedValue(Response.json({ ...environment, hostMode }));
    const descriptor = await defaultClientFactory("https://example.test").environment();
    expect(descriptor.hostMode).toBe(hostMode === "cli" ? "helper" : hostMode);
    expect(descriptor.desktopId).toBe(environment.desktopId);
  },
);

it.each([
  { hostMode: "unexpected" },
  { hostMode: "cli", desktopId: "" },
  { hostMode: "cli", protocolVersion: 0 },
])("still rejects invalid descriptors %j", async (fields) => {
  vi.mocked(mainProcessFetch).mockResolvedValue(Response.json({ ...environment, ...fields }));
  await expect(defaultClientFactory("https://example.test").environment()).rejects.toThrow(
    /incompatible/,
  );
});

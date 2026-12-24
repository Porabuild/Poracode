import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentVisionService } from "@/main/hostServices/AgentVisionService";

describe("AgentVisionService", () => {
  afterEach(() => vi.useRealTimers());

  it("keeps the time a finished action happened when the turn stops", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    const vision = new AgentVisionService();
    vision.begin("done", "browser", "click").finish();
    vision.begin("busy", "browser", "click");
    vi.setSystemTime(5_000);

    vision.stopAll();

    await expect(vision.read("done", false)).resolves.toMatchObject({ updatedAt: 1_000 });
    await expect(vision.read("busy", false)).resolves.toMatchObject({
      status: "idle",
      updatedAt: 5_000,
    });
  });
});

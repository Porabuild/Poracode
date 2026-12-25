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

  it("keeps the last frame until the next action has one of its own", async () => {
    const image = "data:image/jpeg;base64,b25l";
    const vision = new AgentVisionService();
    vision
      .begin("thread", "browser", "click", {
        target: "https://one.test",
        capture: async () => ({ image }),
      })
      .finish();
    await expect(vision.read("thread")).resolves.toMatchObject({ image });

    const next = vision.begin("thread", "browser", "navigate", { capture: async () => null });
    await expect(vision.read("thread")).resolves.toMatchObject({ status: "running", image });
    next.finish({ target: "https://two.test" });
    await expect(vision.read("thread")).resolves.toMatchObject({
      target: "https://two.test",
      image,
    });

    vision.begin("thread", "chrome", "click");
    expect((await vision.read("thread"))?.image).toBeUndefined();
  });

  it("does not drop the picture when an action starts during a capture", async () => {
    const image = "data:image/jpeg;base64,b25l";
    const slow = Promise.withResolvers<{ image: string } | null>();
    const vision = new AgentVisionService();
    const frames = [Promise.resolve({ image }), slow.promise];
    vision.begin("thread", "browser", "click", { capture: () => frames.shift()! });
    await vision.read("thread");
    await new Promise((resolve) => setTimeout(resolve, 80));
    const reading = vision.read("thread", true, true);
    vision.begin("thread", "browser", "type");
    slow.resolve(null);
    await expect(reading).resolves.toMatchObject({ toolName: "type", image });
  });

  it("reports an unchanged picture once", async () => {
    vi.useFakeTimers();
    let image = "data:image/jpeg;base64,b25l";
    const vision = new AgentVisionService();
    vision.begin("thread", "browser", "click", { capture: async () => ({ image }) });
    const first = await vision.read("thread", true, true);
    vi.advanceTimersByTime(100);
    await expect(vision.read("thread", true, true)).resolves.toBe(first);
    image = "data:image/jpeg;base64,dHdv";
    vi.advanceTimersByTime(100);
    await expect(vision.read("thread", true, true)).resolves.toMatchObject({ image });
  });

  it("does not carry a frame past the idle expiry", async () => {
    vi.useFakeTimers();
    const vision = new AgentVisionService();
    vision
      .begin("thread", "browser", "click", {
        capture: async () => ({ image: "data:image/jpeg;base64,b25l" }),
      })
      .finish();
    await vision.read("thread");
    vi.advanceTimersByTime(5 * 60_000 + 1);
    vision.begin("thread", "browser", "type");
    expect((await vision.read("thread"))?.image).toBeUndefined();
  });
});

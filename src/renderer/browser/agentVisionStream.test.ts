// @vitest-environment node

import { afterEach, describe, expect, it, vi } from "vitest";
import type { RemoteWebSocketClientMessage } from "@/shared/remote";
import type { AgentVision } from "@/shared/agentVision";
import {
  AGENT_VISION_GRACE_MS,
  handleAgentVisionServerMessage,
  setAgentVisionSocketSender,
  subscribeAgentVisionStream,
} from "./agentVisionStream";

describe("Agent Vision stream subscriptions", () => {
  afterEach(() => vi.useRealTimers());

  it("keeps managed and paired owners distinct for the same thread", () => {
    const managed = vi.fn<(message: RemoteWebSocketClientMessage) => boolean>(() => true);
    const paired = vi.fn<(message: RemoteWebSocketClientMessage) => boolean>(() => true);
    const listener = vi.fn<(vision: AgentVision | null) => void>();
    setAgentVisionSocketSender(undefined, managed);
    setAgentVisionSocketSender("undefined", paired);
    const stop = subscribeAgentVisionStream(undefined, "thread", listener);
    expect(paired).not.toHaveBeenCalled();
    const watch = managed.mock.calls[0]![0];
    if (watch.type !== "agent-vision-watch") throw new Error("Expected watch");
    const frame = { type: "agent-vision-frame" as const, watchId: watch.watchId, vision: null };
    handleAgentVisionServerMessage("undefined", frame);
    expect(listener).not.toHaveBeenCalled();
    handleAgentVisionServerMessage(undefined, frame);
    expect(listener).toHaveBeenCalledOnce();
    stop();
    setAgentVisionSocketSender(undefined, null);
    setAgentVisionSocketSender("undefined", null);
  });

  it("rides out a short connection loss and clears the view after a long one", () => {
    vi.useFakeTimers();
    const send = () => true;
    const listener = vi.fn<(vision: AgentVision | null) => void>();
    setAgentVisionSocketSender("host", send);
    const stop = subscribeAgentVisionStream("host", "thread", listener);
    setAgentVisionSocketSender("host", null);
    vi.advanceTimersByTime(AGENT_VISION_GRACE_MS - 1);
    setAgentVisionSocketSender("host", () => true);
    vi.advanceTimersByTime(AGENT_VISION_GRACE_MS * 2);
    expect(listener).not.toHaveBeenCalled();
    setAgentVisionSocketSender("host", null);
    vi.advanceTimersByTime(AGENT_VISION_GRACE_MS);
    expect(listener).toHaveBeenCalledExactlyOnceWith(null);
    stop();
  });

  it("shares a watch between panel and popout, fences owners, and restores it on reconnect", () => {
    const first = vi.fn<(message: RemoteWebSocketClientMessage) => boolean>(() => true);
    const next = vi.fn<(message: RemoteWebSocketClientMessage) => boolean>(() => true);
    const panel = vi.fn<(vision: AgentVision | null) => void>();
    const popout = vi.fn<(vision: AgentVision | null) => void>();
    setAgentVisionSocketSender("host", first);
    const stopPanel = subscribeAgentVisionStream("host", "thread", panel);
    const stopPopout = subscribeAgentVisionStream("host", "thread", popout);
    expect(first).toHaveBeenCalledTimes(1);
    const watch = first.mock.calls[0]![0];
    if (watch.type !== "agent-vision-watch") throw new Error("Expected watch");
    const frame = { type: "agent-vision-frame" as const, watchId: watch.watchId, vision: null };
    handleAgentVisionServerMessage("another-host", frame);
    expect(panel).not.toHaveBeenCalled();
    handleAgentVisionServerMessage("host", frame);
    expect(panel).toHaveBeenCalledWith(null);
    expect(popout).toHaveBeenCalledWith(null);
    stopPanel();
    expect(first).toHaveBeenCalledTimes(1);
    setAgentVisionSocketSender("host", null);
    expect(popout).toHaveBeenCalledTimes(1);
    setAgentVisionSocketSender("host", next);
    expect(next).toHaveBeenCalledWith(watch);
    stopPopout();
    expect(next).toHaveBeenLastCalledWith({ type: "agent-vision-unwatch", watchId: watch.watchId });
    setAgentVisionSocketSender("host", null);
  });

  it("clears the view on time while reconnects keep failing", () => {
    vi.useFakeTimers();
    const listener = vi.fn<(vision: AgentVision | null) => void>();
    setAgentVisionSocketSender("host", () => true);
    const stop = subscribeAgentVisionStream("host", "thread", listener);
    setAgentVisionSocketSender("host", null);
    vi.advanceTimersByTime(AGENT_VISION_GRACE_MS / 2);
    setAgentVisionSocketSender("host", null);
    vi.advanceTimersByTime(AGENT_VISION_GRACE_MS / 2);
    expect(listener).toHaveBeenCalledExactlyOnceWith(null);
    stop();
  });
});

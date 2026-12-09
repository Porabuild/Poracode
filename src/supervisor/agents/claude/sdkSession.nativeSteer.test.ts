import { expect, it, vi } from "vitest";
import type { Query, SDKMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { encodePortableCrossHostThreadReference } from "@/shared/contracts/appCrossHostThreadRead";
import type { SessionRuntime } from "../../runtime/sessionTypes";
import {
  SteerCoordinator,
  type SteerCoordinatorContext,
} from "../../runtime/threadSession/steerCoordinator";
import { StructuredTurnQueue } from "../../runtime/threadSession/structuredTurnQueue";
import {
  createNativeSteerSession,
  nativeSteerConfig as config,
} from "./sdkSessionNativeSteerTestHarness";
import {
  assistantMessage,
  createClaudeTestQuery,
  flushSdkMessages,
  resultMessage,
} from "./sdkSessionTestHarness";

const sdk = vi.hoisted(() => ({
  query: vi.fn<(input: { prompt: AsyncIterable<SDKUserMessage>; options: unknown }) => Query>(),
}));
vi.mock("@anthropic-ai/claude-agent-sdk", () => ({ query: sdk.query }));
vi.mock("../binaryResolver", () => ({ resolveAgentBinaryPath: () => "/test-bin/claude" }));
const createSession = () => createNativeSteerSession(sdk.query);

import * as prompts from "./sdkPrompt";

async function createGrantFixture() {
  const h = await createSession();
  const grant = vi.fn<NonNullable<SteerCoordinatorContext["grantCrossHostThreadReads"]>>(
    async () => {},
  );
  const activate = vi.fn<NonNullable<SteerCoordinatorContext["activateCrossHostThreadReads"]>>();
  const revoke = vi.fn<NonNullable<SteerCoordinatorContext["revokeCrossHostThreadReads"]>>(
    async () => {},
  );
  const runtime = {
    instanceId: "instance-1",
    threadId: "native-steer",
    agentKind: "claude",
    adapter: {},
    projectLocation: { kind: "posix", path: process.cwd() },
    config,
    status: "working",
    attention: "working",
    presentationMode: "gui",
    structuredSession: h.session,
  } as unknown as SessionRuntime;
  const sessions = new Map([[runtime.threadId, runtime]]);
  const coordinator = new SteerCoordinator({
    sessions,
    emit: () => {},
    grantCrossHostThreadReads: grant,
    activateCrossHostThreadReads: activate,
    revokeCrossHostThreadReads: revoke,
    interruptStructuredTurn: async () => {},
    startStructuredTurn: () => undefined,
    restartStructuredTurn: async () => {},
    requiresConfigRestart: () => false,
    emitOptimisticUserMessage: () => "optimistic",
    failStructuredSession: () => {},
    resolveSkillTurnInjection: async () => undefined,
  });
  const queue = new StructuredTurnQueue({
    sessions,
    emit: () => {},
    emitTurnContinuation: () => {},
    outputPipeline: { updateState: () => {} },
    beginFailureEpisode: () => {},
    failStructuredSession: () => {},
    grantCrossHostThreadReads: grant,
    activateCrossHostThreadReads: activate,
    revokeCrossHostThreadReads: revoke,
  });
  const reference = encodePortableCrossHostThreadReference({
    sourceHostId: "source-host",
    sourceThreadId: "source",
    grantId: "5704a46b-a965-44fe-983e-e00a0d2288b0",
  });
  const turn = {
    prompt: "redirect",
    config,
    trustedUserPrompt: true as const,
    displaySegments: [{ kind: "thread" as const, threadId: reference, title: "Source" }],
  };
  const failure = () =>
    ({
      ...resultMessage(h.id),
      subtype: "error_during_execution",
      is_error: true,
      errors: ["upstream failure"],
    }) as SDKMessage;
  return { h, runtime, grant, activate, revoke, coordinator, queue, turn, failure };
}

it("rejects an unechoed direct grant after SDK failure but keeps an echoed grant", async () => {
  const f = await createGrantFixture();
  f.h.output.write(resultMessage(f.h.id));
  await flushSdkMessages();
  await f.queue.start(f.runtime, f.turn);
  const rejected = [...f.runtime.pendingPromptAdmissions!][0]!.promise;
  const unechoed = (await f.h.inputs.next()).value!;
  f.h.output.write(f.failure());
  await flushSdkMessages();
  expect(await rejected).toBe(false);
  expect(f.revoke).toHaveBeenCalledExactlyOnceWith(f.runtime.threadId, f.grant.mock.calls[0]![3]);

  await f.queue.start(f.runtime, f.turn);
  const accepted = [...f.runtime.pendingPromptAdmissions!][0]!.promise;
  const echoed = (await f.h.inputs.next()).value!;
  expect(unechoed.uuid).toBeDefined();
  expect(echoed.uuid).not.toBe(unechoed.uuid);
  await f.h.echo(unechoed);
  f.h.output.write({ ...echoed, agent_id: "subagent" } as SDKMessage);
  f.h.output.write(assistantMessage(f.h.id, "uncorrelated"));
  f.h.output.write({
    ...assistantMessage(f.h.id, "stale-reply"),
    user_message_uuid: unechoed.uuid,
  } as SDKMessage);
  await flushSdkMessages();
  expect(f.activate).not.toHaveBeenCalled();
  await f.h.echo(echoed);
  expect(await accepted).toBe(true);
  f.h.output.write(f.failure());
  await flushSdkMessages();
  expect(f.activate).toHaveBeenCalledExactlyOnceWith(f.runtime.threadId, f.grant.mock.calls[1]![3]);
  expect(f.revoke).toHaveBeenCalledOnce();
});

it.each(["assistant", "stream", "result"] as const)(
  "admits a direct grant from a correlated %s response",
  async (kind) => {
    const f = await createGrantFixture();
    f.h.output.write(resultMessage(f.h.id));
    await flushSdkMessages();
    await f.queue.start(f.runtime, f.turn);
    const receipt = [...f.runtime.pendingPromptAdmissions!][0]!.promise;
    const submitted = (await f.h.inputs.next()).value!;
    const response =
      kind === "assistant"
        ? { ...assistantMessage(f.h.id, "correlated"), user_message_uuid: submitted.uuid }
        : kind === "stream"
          ? {
              type: "stream_event",
              event: { type: "message_start", message: { id: "correlated" } },
              session_id: f.h.id,
              parent_tool_use_id: null,
              user_message_uuids: [submitted.uuid],
            }
          : { ...resultMessage(f.h.id), user_message_uuid: submitted.uuid };
    f.h.output.write(response as SDKMessage);
    await flushSdkMessages();
    expect(await receipt).toBe(true);
    expect(f.activate).toHaveBeenCalledExactlyOnceWith(
      f.runtime.threadId,
      f.grant.mock.calls[0]![3],
    );
    expect(f.revoke).not.toHaveBeenCalled();
  },
);

it("rejects an uncorrelated completed direct turn and permits a later send", async () => {
  const f = await createGrantFixture();
  f.h.output.write(resultMessage(f.h.id));
  await flushSdkMessages();
  await f.queue.start(f.runtime, f.turn);
  const first = [...f.runtime.pendingPromptAdmissions!][0]!.promise;
  const submitted = (await f.h.inputs.next()).value!;
  const legacy = { ...submitted };
  delete legacy.uuid;
  await f.h.echo(legacy);
  f.h.output.write(assistantMessage(f.h.id, "uncorrelated answer"));
  f.h.output.write(resultMessage(f.h.id));
  await flushSdkMessages();
  expect(await first).toBe(false);
  expect(f.revoke).toHaveBeenCalledExactlyOnceWith(f.runtime.threadId, f.grant.mock.calls[0]![3]);
  expect(f.activate).not.toHaveBeenCalled();

  await f.queue.start(f.runtime, f.turn);
  const second = [...f.runtime.pendingPromptAdmissions!][0]!.promise;
  await f.h.echo((await f.h.inputs.next()).value!);
  expect(await second).toBe(true);
  expect(f.activate).toHaveBeenCalledExactlyOnceWith(f.runtime.threadId, f.grant.mock.calls[1]![3]);
  expect(f.revoke).toHaveBeenCalledOnce();
});

it.each(["no replay", "different replay", "identical replay"] as const)(
  "rejects ambiguous steer grants on an uncorrelated result with %s",
  async (kind) => {
    const f = await createGrantFixture();
    const first = f.coordinator.steerStructuredTurn(f.runtime, f.turn)!;
    const firstResult = first.catch((error: unknown) => error);
    const submitted = (await f.h.inputs.next()).value!;
    const second = f.coordinator.steerStructuredTurn(f.runtime, {
      ...f.turn,
      prompt: kind === "identical replay" ? f.turn.prompt : "another steer",
    })!;
    const secondResult = second.catch((error: unknown) => error);
    await f.h.inputs.next();
    if (kind !== "no replay") {
      const legacy = { ...submitted };
      delete legacy.uuid;
      await f.h.echo(legacy);
    }
    f.h.output.write(assistantMessage(f.h.id, "uncorrelated answer"));
    f.h.output.write(resultMessage(f.h.id));
    await flushSdkMessages();
    expect(await firstResult).toEqual(expect.any(Error));
    expect(await secondResult).toEqual(expect.any(Error));
    expect(f.revoke.mock.calls).toEqual([
      [f.runtime.threadId, f.grant.mock.calls[0]![3]],
      [f.runtime.threadId, f.grant.mock.calls[1]![3]],
    ]);
    expect(f.activate).not.toHaveBeenCalled();
    await f.queue.start(f.runtime, f.turn);
    const later = [...f.runtime.pendingPromptAdmissions!][0]!.promise;
    await f.h.echo((await f.h.inputs.next()).value!);
    expect(await later).toBe(true);
    expect(f.activate).toHaveBeenCalledExactlyOnceWith(
      f.runtime.threadId,
      f.grant.mock.calls[2]![3],
    );
  },
);

it.each(["end", "error"] as const)(
  "settles direct and unacknowledged steers when the SDK stream %s occurs",
  async (kind) => {
    const f = await createGrantFixture();
    f.h.output.write(resultMessage(f.h.id));
    await flushSdkMessages();
    await f.queue.start(f.runtime, f.turn);
    const direct = [...f.runtime.pendingPromptAdmissions!][0]!.promise;
    await f.h.inputs.next();

    const admitted = f.coordinator.steerStructuredTurn(f.runtime, f.turn)!;
    const acceptedMessage = (await f.h.inputs.next()).value!;
    await f.h.echo(acceptedMessage);
    await admitted;
    expect(f.activate).toHaveBeenCalledExactlyOnceWith(
      f.runtime.threadId,
      f.grant.mock.calls[1]![3],
    );

    const native = f.coordinator.steerStructuredTurn(f.runtime, f.turn)!;
    const nativeResult = native.catch((error: unknown) => error);
    await f.h.inputs.next();
    const buffered = f.coordinator.steerStructuredTurn(f.runtime, {
      ...f.turn,
      prompt: "/compact",
    })!;
    const bufferedResult = buffered.catch((error: unknown) => error);
    await vi.waitFor(() => expect(f.grant).toHaveBeenCalledTimes(4));
    await flushSdkMessages();
    if (kind === "end") f.h.output.end();
    else f.h.output.destroy(new Error("stream failed"));
    await flushSdkMessages();
    expect(await direct).toBe(false);
    expect(await nativeResult).toEqual(expect.any(Error));
    expect(await bufferedResult).toEqual(expect.any(Error));
    expect(f.revoke).toHaveBeenCalledTimes(3);
    expect(f.revoke.mock.calls).toEqual(
      expect.arrayContaining([
        [f.runtime.threadId, f.grant.mock.calls[0]![3]],
        [f.runtime.threadId, f.grant.mock.calls[2]![3]],
        [f.runtime.threadId, f.grant.mock.calls[3]![3]],
      ]),
    );
    expect(f.activate).toHaveBeenCalledOnce();
    expect(f.runtime.pendingPromptAdmissions?.size).toBe(0);
  },
);

it.each(["end", "error"] as const)(
  "rejects later direct and native submissions after SDK stream %s",
  async (kind) => {
    const f = await createGrantFixture();
    if (kind === "end") f.h.output.end();
    else f.h.output.destroy(new Error("stream failed"));
    await flushSdkMessages();
    await expect(f.queue.start(f.runtime, f.turn)).rejects.toThrow("Claude SDK stream has ended.");
    const steer = f.coordinator.steerStructuredTurn(f.runtime, f.turn)!;
    await expect(steer).rejects.toThrow("Claude SDK stream has ended.");
    expect(f.revoke.mock.calls).toEqual([
      [f.runtime.threadId, f.grant.mock.calls[0]![3]],
      [f.runtime.threadId, f.grant.mock.calls[1]![3]],
    ]);
    expect(f.activate).not.toHaveBeenCalled();
    expect(f.runtime.pendingPromptAdmissions?.size).toBe(0);
  },
);

it.each(["stop", "dispose"] as const)(
  "rejects discarded native and buffered steers on %s",
  async (kind) => {
    const f = await createGrantFixture();
    const native = f.coordinator.steerStructuredTurn(f.runtime, f.turn)!;
    const nativeResult = native.catch((error: unknown) => error);
    await f.h.inputs.next();
    const buffered = f.coordinator.steerStructuredTurn(f.runtime, {
      ...f.turn,
      prompt: "/compact",
    })!;
    const bufferedResult = buffered.catch((error: unknown) => error);
    await vi.waitFor(() => expect(f.grant).toHaveBeenCalledTimes(2));
    await flushSdkMessages();
    if (kind === "stop") await f.h.session.interruptTurn();
    else await f.h.session.dispose();
    expect(await nativeResult).toEqual(expect.any(Error));
    expect(await bufferedResult).toEqual(expect.any(Error));
    expect(f.revoke.mock.calls).toEqual([
      [f.runtime.threadId, f.grant.mock.calls[0]![3]],
      [f.runtime.threadId, f.grant.mock.calls[1]![3]],
    ]);
    expect(f.activate).not.toHaveBeenCalled();
  },
);

it.each(["success", "interrupted"] as const)(
  "settles a native steer only on a correlated %s result",
  async (kind) => {
    const f = await createGrantFixture();
    const native = f.coordinator.steerStructuredTurn(f.runtime, f.turn)!;
    const outcome = native.catch((error: unknown) => error);
    const submitted = (await f.h.inputs.next()).value!;
    f.h.output.write({
      ...resultMessage(f.h.id),
      user_message_uuid: submitted.uuid,
      ...(kind === "interrupted"
        ? { subtype: "error_during_execution", is_error: true, errors: ["aborted"] }
        : {}),
    } as SDKMessage);
    await flushSdkMessages();
    const result = await outcome;
    expect(result instanceof Error).toBe(kind === "interrupted");
    expect(f.activate.mock.calls).toEqual(
      kind === "success" ? [[f.runtime.threadId, f.grant.mock.calls[0]![3]]] : [],
    );
    expect(f.revoke.mock.calls).toEqual(
      kind === "interrupted" ? [[f.runtime.threadId, f.grant.mock.calls[0]![3]]] : [],
    );
  },
);

it("rejects only the UUID named by an interrupted result on an open stream", async () => {
  const f = await createGrantFixture();
  const first = f.coordinator.steerStructuredTurn(f.runtime, f.turn)!;
  const firstResult = first.catch((error: unknown) => error);
  const submitted = (await f.h.inputs.next()).value!;
  const second = f.coordinator.steerStructuredTurn(f.runtime, {
    ...f.turn,
    prompt: "another steer",
  })!;
  const secondMessage = (await f.h.inputs.next()).value!;
  const buffered = f.coordinator.steerStructuredTurn(f.runtime, {
    ...f.turn,
    prompt: "/compact",
  })!;
  await vi.waitFor(() => expect(f.grant).toHaveBeenCalledTimes(3));
  f.h.output.write({
    ...resultMessage(f.h.id),
    subtype: "error_during_execution",
    is_error: true,
    errors: ["aborted"],
    user_message_uuid: submitted.uuid,
  } as SDKMessage);
  await flushSdkMessages();
  expect(await firstResult).toEqual(expect.any(Error));
  expect(f.revoke).toHaveBeenCalledExactlyOnceWith(f.runtime.threadId, f.grant.mock.calls[0]![3]);
  expect(f.activate).not.toHaveBeenCalled();

  await f.h.echo(secondMessage);
  await second;
  f.h.output.write({
    ...resultMessage(f.h.id),
    user_message_uuid: secondMessage.uuid,
  } as SDKMessage);
  const bufferedMessage = (await f.h.inputs.next()).value!;
  await f.h.echo(bufferedMessage);
  await buffered;
  expect(f.activate.mock.calls).toEqual([
    [f.runtime.threadId, f.grant.mock.calls[1]![3]],
    [f.runtime.threadId, f.grant.mock.calls[2]![3]],
  ]);
  expect(f.revoke).toHaveBeenCalledOnce();
});

it("retains buffered steers when the only native steer is interrupted", async () => {
  const f = await createGrantFixture();
  const native = f.coordinator.steerStructuredTurn(f.runtime, f.turn)!;
  const nativeResult = native.catch((error: unknown) => error);
  const submitted = (await f.h.inputs.next()).value!;
  const buffered = f.coordinator.steerStructuredTurn(f.runtime, {
    ...f.turn,
    prompt: "/compact",
  })!;
  await vi.waitFor(() => expect(f.grant).toHaveBeenCalledTimes(2));
  f.h.output.write({
    ...resultMessage(f.h.id),
    subtype: "error_during_execution",
    is_error: true,
    errors: ["aborted"],
    user_message_uuid: submitted.uuid,
  } as SDKMessage);
  expect(await nativeResult).toEqual(expect.any(Error));
  const bufferedMessage = (await f.h.inputs.next()).value!;
  await f.h.echo(bufferedMessage);
  await buffered;
  expect(f.revoke).toHaveBeenCalledExactlyOnceWith(f.runtime.threadId, f.grant.mock.calls[0]![3]);
  expect(f.activate).toHaveBeenCalledExactlyOnceWith(f.runtime.threadId, f.grant.mock.calls[1]![3]);
});

it("rejects all queued steer grants when native steer preparation fails", async () => {
  const f = await createGrantFixture();
  const build = Promise.withResolvers<SDKUserMessage>();
  const builder = vi.spyOn(prompts, "buildSdkUserMessage").mockReturnValueOnce(build.promise);
  const native = f.coordinator.steerStructuredTurn(f.runtime, f.turn)!;
  const nativeResult = native.catch((error: unknown) => error);
  await vi.waitFor(() => expect(builder).toHaveBeenCalledOnce());
  const buffered = f.coordinator.steerStructuredTurn(f.runtime, {
    ...f.turn,
    prompt: "/compact",
  })!;
  const bufferedResult = buffered.catch((error: unknown) => error);
  await vi.waitFor(() => expect(f.grant).toHaveBeenCalledTimes(2));
  await flushSdkMessages();
  build.reject(new Error("preparation failed"));
  expect(await nativeResult).toEqual(expect.any(Error));
  expect(await bufferedResult).toEqual(expect.any(Error));
  expect(f.revoke.mock.calls).toEqual([
    [f.runtime.threadId, f.grant.mock.calls[0]![3]],
    [f.runtime.threadId, f.grant.mock.calls[1]![3]],
  ]);
  expect(f.activate).not.toHaveBeenCalled();
});

it("keeps transferred native and goal steers through a goal interrupt", async () => {
  const h = await createSession();
  const nativeSubmitted = vi.fn<() => void>();
  const goalSubmitted = vi.fn<() => void>();
  const nativeRejected = vi.fn<(error: Error) => void>();
  const goalRejected = vi.fn<(error: Error) => void>();
  await h.session.steerTurn("native", config, undefined, {
    onPromptSubmitted: nativeSubmitted,
    onPromptRejected: nativeRejected,
  });
  await h.inputs.next();
  await h.session.steerTurn("/goal finish the task", config, undefined, {
    onPromptSubmitted: goalSubmitted,
    onPromptRejected: goalRejected,
  });
  expect(nativeRejected).not.toHaveBeenCalled();
  expect(goalRejected).not.toHaveBeenCalled();
  h.output.write({
    ...resultMessage(h.id),
    subtype: "error_during_execution",
    is_error: true,
    errors: ["aborted"],
  } as SDKMessage);
  const native = (await h.inputs.next()).value!;
  await h.echo(native);
  h.output.write(resultMessage(h.id));
  const goal = (await h.inputs.next()).value!;
  await h.echo(goal);
  expect(nativeSubmitted).toHaveBeenCalledOnce();
  expect(goalSubmitted).toHaveBeenCalledOnce();
  expect(nativeRejected).not.toHaveBeenCalled();
  expect(goalRejected).not.toHaveBeenCalled();
});

it("rejects a direct grant if SDK failure interrupts prompt preparation", async () => {
  const f = await createGrantFixture();
  f.h.output.write(resultMessage(f.h.id));
  await flushSdkMessages();
  const build = Promise.withResolvers<SDKUserMessage>();
  const builder = vi.spyOn(prompts, "buildSdkUserMessage").mockReturnValueOnce(build.promise);
  const submission = f.queue.start(f.runtime, f.turn)!;
  await vi.waitFor(() => expect(builder).toHaveBeenCalledOnce());
  const receipt = [...f.runtime.pendingPromptAdmissions!][0]!.promise;
  f.h.output.write(f.failure());
  await flushSdkMessages();
  expect(await receipt).toBe(false);
  build.resolve({
    type: "user",
    parent_tool_use_id: null,
    message: { role: "user", content: "must not run" },
  });
  await submission;
  expect(f.revoke).toHaveBeenCalledExactlyOnceWith(f.runtime.threadId, f.grant.mock.calls[0]![3]);
  expect(f.activate).not.toHaveBeenCalled();
});

it.each(["buffered", "native"] as const)(
  "rejects a shifted buffered steer and discarded %s steer when deferred start fails",
  async (kind) => {
    const f = await createGrantFixture();
    const first = f.coordinator.steerStructuredTurn(f.runtime, { ...f.turn, prompt: "/compact" })!;
    const firstResult = first.catch((error: unknown) => error);
    await flushSdkMessages();
    const build = Promise.withResolvers<SDKUserMessage>();
    const builder = vi.spyOn(prompts, "buildSdkUserMessage").mockReturnValueOnce(build.promise);
    f.h.output.write(resultMessage(f.h.id));
    await vi.waitFor(() => expect(builder).toHaveBeenCalledOnce());
    const second = f.coordinator.steerStructuredTurn(f.runtime, {
      ...f.turn,
      prompt: kind === "buffered" ? "/clear" : "native follow-up",
    })!;
    const secondResult = second.catch((error: unknown) => error);
    await vi.waitFor(() => expect(f.grant).toHaveBeenCalledTimes(2));
    await flushSdkMessages();
    build.reject(new Error("deferred input failed"));
    expect(await firstResult).toEqual(expect.any(Error));
    expect(await secondResult).toEqual(expect.any(Error));
    expect(f.revoke.mock.calls).toEqual([
      [f.runtime.threadId, f.grant.mock.calls[0]![3]],
      [f.runtime.threadId, f.grant.mock.calls[1]![3]],
    ]);
    expect(f.activate).not.toHaveBeenCalled();
    expect(f.runtime.pendingPromptAdmissions?.size).toBe(0);
  },
);

it("admits a native steer only on its correlated main-thread SDK echo", async () => {
  const h = await createSession();
  const submitted = vi.fn<() => void>();
  await h.session.steerTurn("redirect", config, undefined, { onPromptSubmitted: submitted });
  const message = (await h.inputs.next()).value!;
  expect(submitted).not.toHaveBeenCalled();
  await h.echo({ ...message, parent_tool_use_id: "child" });
  expect(submitted).not.toHaveBeenCalled();
  await h.echo(message);
  await h.echo(message);
  expect(submitted).toHaveBeenCalledOnce();
});

it("does not admit an SDK echo received after Stop", async () => {
  const h = await createSession();
  const submitted = vi.fn<() => void>();
  await h.session.steerTurn("redirect", config, undefined, { onPromptSubmitted: submitted });
  const message = (await h.inputs.next()).value!;
  await h.session.interruptTurn();
  await h.echo(message);
  expect(submitted).not.toHaveBeenCalled();
});

it("revokes a discarded grant steer after SDK failure and admits a later input", async () => {
  const h = await createSession();
  const grant = vi.fn<NonNullable<SteerCoordinatorContext["grantCrossHostThreadReads"]>>(
    async () => {},
  );
  const activate = vi.fn<NonNullable<SteerCoordinatorContext["activateCrossHostThreadReads"]>>();
  const revoke = vi.fn<NonNullable<SteerCoordinatorContext["revokeCrossHostThreadReads"]>>(
    async () => {},
  );
  const runtime = {
    instanceId: "instance-1",
    threadId: "native-steer",
    agentKind: "claude",
    adapter: {},
    projectLocation: { kind: "posix", path: process.cwd() },
    config,
    status: "working",
    attention: "working",
    presentationMode: "gui",
    structuredSession: h.session,
  } as unknown as SessionRuntime;
  const coordinator = new SteerCoordinator({
    sessions: new Map([[runtime.threadId, runtime]]),
    emit: () => {},
    grantCrossHostThreadReads: grant,
    activateCrossHostThreadReads: activate,
    revokeCrossHostThreadReads: revoke,
    interruptStructuredTurn: async () => {},
    startStructuredTurn: () => undefined,
    restartStructuredTurn: async () => {},
    requiresConfigRestart: () => false,
    emitOptimisticUserMessage: () => "optimistic",
    failStructuredSession: () => {},
    resolveSkillTurnInjection: async () => undefined,
  });
  const reference = encodePortableCrossHostThreadReference({
    sourceHostId: "source-host",
    sourceThreadId: "source",
    grantId: "5704a46b-a965-44fe-983e-e00a0d2288b0",
  });
  const turn = {
    prompt: "redirect",
    config,
    trustedUserPrompt: true as const,
    displaySegments: [{ kind: "thread" as const, threadId: reference, title: "Source" }],
  };
  const failure = () =>
    ({
      ...resultMessage(h.id),
      subtype: "error_during_execution",
      is_error: true,
      errors: ["upstream failure"],
    }) as SDKMessage;

  const admitted = coordinator.steerStructuredTurn(runtime, turn)!;
  const acceptedMessage = (await h.inputs.next()).value!;
  expect(activate).not.toHaveBeenCalled();
  await h.echo(acceptedMessage);
  await admitted;
  h.output.write(failure());
  await flushSdkMessages();
  expect(activate).toHaveBeenCalledExactlyOnceWith(runtime.threadId, grant.mock.calls[0]![3]);
  expect(revoke).not.toHaveBeenCalled();

  await h.session.startTurn("next base turn", config);
  await h.inputs.next();
  const discarded = coordinator.steerStructuredTurn(runtime, turn)!;
  const rejection = discarded.catch((error: unknown) => error);
  const discardedMessage = (await h.inputs.next()).value!;
  h.output.write(failure());
  await flushSdkMessages();
  expect(await rejection).toEqual(new Error("Claude failed before the steer was accepted."));
  expect(revoke).toHaveBeenCalledExactlyOnceWith(runtime.threadId, grant.mock.calls[1]![3]);
  expect(runtime.pendingPromptAdmissions?.size).toBe(0);
  await h.echo(discardedMessage);
  expect(activate).toHaveBeenCalledTimes(1);
  expect(revoke).toHaveBeenCalledTimes(1);

  const retry = coordinator.steerStructuredTurn(runtime, turn)!;
  const retryMessage = (await h.inputs.next()).value!;
  await h.echo(retryMessage);
  await retry;
  expect(activate.mock.calls).toEqual([
    [runtime.threadId, grant.mock.calls[0]![3]],
    [runtime.threadId, grant.mock.calls[2]![3]],
  ]);
  expect(revoke).toHaveBeenCalledOnce();
});

it("delivers immediately and keeps one turn with intact live Bash output", async () => {
  const h = await createSession();
  h.output.write({
    type: "assistant",
    uuid: "bash",
    session_id: h.id,
    parent_tool_use_id: null,
    message: {
      id: "bash",
      role: "assistant",
      content: [
        { type: "tool_use", id: "tool", name: "Bash", input: { command: "sleep 3; echo done" } },
      ],
    },
  } as unknown as SDKMessage);
  await flushSdkMessages();
  await h.session.steerTurn("skip the remaining commands", config, undefined, {
    userMessageItemId: "steer-row",
  });
  const message = (await h.inputs.next()).value!;
  expect(message).toMatchObject({
    priority: "now",
    uuid: expect.any(String),
    message: { content: "skip the remaining commands" },
  });
  expect(h.interrupt).not.toHaveBeenCalled();
  expect(h.backgroundTasks).toHaveBeenCalledWith("tool");
  h.output.write({
    type: "user",
    session_id: h.id,
    parent_tool_use_id: null,
    message: {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: "tool", content: "done" }],
    },
  } as unknown as SDKMessage);
  await h.echo(message);
  h.output.write(assistantMessage(h.id, "steered response"));
  h.output.write(resultMessage(h.id));
  await flushSdkMessages();
  expect(h.events.filter((e) => e.type === "turn.started")).toHaveLength(1);
  expect(h.events.filter((e) => e.type === "turn.completed")).toHaveLength(1);
  expect(h.events).toContainEqual(
    expect.objectContaining({
      type: "content.delta",
      itemId: "tool",
      stream: "command_output",
      delta: "done",
    }),
  );
  expect(
    h.events.filter((e) => e.type === "item.started" && e.itemId === "steer-row"),
  ).toHaveLength(1);
  expect(h.updates.at(-1)?.status).toBe("idle");
});

it("holds working across the first result until a queued steer is replayed and answered", async () => {
  const h = await createSession();
  await h.session.steerTurn("second", config);
  const message = (await h.inputs.next()).value!;
  h.output.write(resultMessage(h.id));
  h.output.write({
    type: "system",
    subtype: "session_state_changed",
    state: "idle",
    session_id: h.id,
  } as unknown as SDKMessage);
  await flushSdkMessages();
  expect(h.updates.at(-1)?.status).toBe("working");
  await h.echo(message);
  h.output.write(assistantMessage(h.id, "second reply"));
  h.output.write(resultMessage(h.id));
  await flushSdkMessages();
  expect(h.events.filter((e) => e.type === "turn.started")).toHaveLength(1);
  expect(h.events.filter((e) => e.type === "turn.completed")).toHaveLength(1);
  expect(h.updates.filter((u) => u.status === "idle")).toHaveLength(1);
});

it("accounts for multiple steers coalesced into one subsequent SDK turn", async () => {
  const h = await createSession();
  await Promise.all([h.session.steerTurn("second", config), h.session.steerTurn("third", config)]);
  const second = (await h.inputs.next()).value!;
  const third = (await h.inputs.next()).value!;
  expect(second.message.content).toBe("second");
  expect(third.message.content).toBe("third");
  h.output.write(resultMessage(h.id));
  await flushSdkMessages();
  await h.echo(second);
  await h.echo(third);
  h.output.write(assistantMessage(h.id, "combined"));
  h.output.write(resultMessage(h.id));
  await flushSdkMessages();
  expect(h.events.filter((e) => e.type === "turn.started")).toHaveLength(1);
  expect(h.updates.at(-1)?.status).toBe("idle");
});

it("Stop cancels SDK-queued steers and clears input not yet read by the SDK", async () => {
  const h = await createSession();
  await h.session.steerTurn("already delivered", config);
  await h.inputs.next();
  await h.session.steerTurn("not read yet", config);
  await h.session.interruptTurn();
  expect(h.interrupt).toHaveBeenCalledWith({ cancelQueued: true });
  h.output.write(resultMessage(h.id));
  await flushSdkMessages();
  expect(h.updates.at(-1)?.status).toBe("idle");
  await h.session.startTurn("replacement", config);
  expect((await h.inputs.next()).value?.message.content).toBe("replacement");
});

it.each(["/compact", "config"])(
  "keeps %s and later input behind previously delivered steers",
  async (barrier) => {
    const h = await createSession();
    await h.session.steerTurn("native", config);
    const native = (await h.inputs.next()).value!;
    const changed = barrier === "config" ? { ...config, model: "opus" } : config;
    await h.session.steerTurn(barrier, changed);
    await h.session.steerTurn("after barrier", changed);
    h.output.write(resultMessage(h.id));
    await flushSdkMessages();
    expect(h.setModel).not.toHaveBeenCalledWith("opus");
    await h.echo(native);
    h.output.write(resultMessage(h.id));
    expect((await h.inputs.next()).value?.message.content).toBe(barrier);
    h.output.write(resultMessage(h.id));
    expect((await h.inputs.next()).value?.message.content).toBe("after barrier");
    h.output.write(resultMessage(h.id));
    await flushSdkMessages();
    expect(h.updates.at(-1)?.status).toBe("idle");
  },
);

it("cancels queued SDK input on an upstream turn failure", async () => {
  const h = await createSession();
  await h.session.steerTurn("pending", config);
  await h.inputs.next();
  h.output.write({
    ...resultMessage(h.id),
    subtype: "error_during_execution",
    is_error: true,
    errors: ["upstream failure"],
  } as SDKMessage);
  await flushSdkMessages();
  expect(h.interrupt).toHaveBeenCalledWith({ cancelQueued: true });
  expect(h.updates.at(-1)?.status).toBe("error");
});

it.each(["failure", "stop", "stream-close", "stream-error"])(
  "%s invalidates a steer still preparing an attachment",
  async (outcome) => {
    const h = await createSession();
    const build = Promise.withResolvers<SDKUserMessage>();
    vi.spyOn(prompts, "buildSdkUserMessage").mockReturnValueOnce(build.promise);
    const submission = h.session.steerTurn("delayed attachment", config);
    await flushSdkMessages();
    if (outcome === "failure") {
      h.output.write({
        ...resultMessage(h.id),
        subtype: "error_during_execution",
        is_error: true,
        errors: ["upstream failure"],
      } as SDKMessage);
    } else if (outcome === "stop") {
      await h.session.interruptTurn();
      h.output.write(resultMessage(h.id));
    } else if (outcome === "stream-close") {
      h.output.end();
    } else {
      h.output.destroy(new Error("stream failed"));
    }
    await flushSdkMessages();
    build.resolve({
      type: "user",
      parent_tool_use_id: null,
      message: { role: "user", content: "must not run" },
    });
    await submission;
    const delivered = vi.fn<(result: IteratorResult<SDKUserMessage>) => void>();
    void h.inputs.next().then(delivered);
    await flushSdkMessages();
    expect(delivered).not.toHaveBeenCalled();
  },
);

it.each([false, true])(
  "a rejected steer settles error and discards later input (preceding result: %s)",
  async (precedingResult) => {
    const h = await createSession();
    const build = Promise.withResolvers<SDKUserMessage>();
    vi.spyOn(prompts, "buildSdkUserMessage").mockReturnValueOnce(build.promise);
    const submission = h.session.steerTurn("missing attachment", config);
    const rejected = submission.catch((error: unknown) => error);
    const later = h.session.steerTurn("must not run", config);
    await flushSdkMessages();
    if (precedingResult) {
      h.output.write(resultMessage(h.id));
      await flushSdkMessages();
    }
    build.reject(new Error("attachment missing"));
    expect(await rejected).toEqual(new Error("attachment missing"));
    await later;
    expect(h.updates.at(-1)?.status).toBe("error");
    expect(h.updates.some((u) => u.status === "idle")).toBe(false);
    expect(h.interrupt).toHaveBeenCalledWith({ cancelQueued: true });
    if (!precedingResult) {
      h.output.write(resultMessage(h.id));
      await flushSdkMessages();
    }
    expect(h.updates.at(-1)?.status).toBe("error");
    await h.session.startTurn("retry", config);
    expect((await h.inputs.next()).value?.message.content).toBe("retry");
  },
);

it("ignores a retired query closing after rollback has queued replacement input", async () => {
  const h = await createSession();
  vi.spyOn(h.runtime, "close").mockImplementation(() => {});
  h.output.write(assistantMessage(h.id, "first-anchor"));
  h.output.write(resultMessage(h.id));
  await flushSdkMessages();
  await h.session.startTurn("second", config);
  await h.inputs.next();
  h.output.write(assistantMessage(h.id, "second-anchor"));
  h.output.write(resultMessage(h.id));
  await flushSdkMessages();
  const replacement = createClaudeTestQuery();
  sdk.query.mockReturnValue(replacement.runtime);
  await h.session.rollbackThread(1);
  await h.session.startTurn("replacement input", config);
  h.output.end();
  await flushSdkMessages();
  const replacementInputs = sdk.query.mock.calls.at(-1)![0].prompt[Symbol.asyncIterator]();
  expect((await replacementInputs.next()).value?.message.content).toBe("replacement input");
  expect(h.updates.at(-1)?.status).toBe("working");
});

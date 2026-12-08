import { describe, expect, it, vi } from "vitest";
import {
  HOST_RESOURCE_BUSY_CODE,
  HOST_RESOURCE_POLICY_UNAVAILABLE_CODE,
} from "@/shared/hostResourceAdmission";
import {
  THREAD_LAUNCH_FAILED_REFUSAL_CODE,
  THREAD_READ_UNAVAILABLE_REFUSAL_CODE,
  ThreadReadUnavailableRefusalError,
} from "@/shared/threadLaunchRefusal";
import {
  THREAD_SESSION_ABSENCE_REFUSAL_CODE,
  ThreadSessionAbsenceRefusalError,
} from "@/shared/threadSessionRefusal";
import { wrapConfirmedIpcThreadLaunchFailure } from "./runtime/threadSession/unpublishedStartFailure";
import {
  HostResourceBusyError,
  HostResourcePolicyUnavailableError,
} from "./runtime/hostResourceAdmission";
import { handleSupervisorIpcFailure } from "./ipcFailure";
import { GIT_ADMISSION_QUEUE_FULL_CODE, GitProcessAdmissionError } from "./git/gitProcessAdmission";
import {
  GIT_REPOSITORY_BUSY_CODE,
  GitProcessAdmissionRefusalError,
} from "@/shared/gitProcessAdmission";
import { classifySupervisorIpcFailure } from "./diagnostics/sentry";

describe("handleSupervisorIpcFailure", () => {
  it("only sends the retry-safe read refusal for a confirmed start", () => {
    const error = new ThreadReadUnavailableRefusalError();
    expect(
      handleSupervisorIpcFailure(
        wrapConfirmedIpcThreadLaunchFailure(error),
        "startThread",
        "request",
        () => {},
      ),
    ).toMatchObject({ ok: false, errorCode: THREAD_READ_UNAVAILABLE_REFUSAL_CODE });
    expect(
      handleSupervisorIpcFailure(error, "startThread", "request", () => {}),
    ).not.toHaveProperty("errorCode");
  });
  it("preserves the caller rejection while reporting the original failure for classification", () => {
    const error = new Error("Unknown thread session: caller-visible-id");
    const capture = vi.fn<(error: unknown, operation: string) => void>();

    expect(handleSupervisorIpcFailure(error, "writeTerminal", "request-1", capture)).toEqual({
      replyTo: "request-1",
      ok: false,
      error: "Unknown thread session: caller-visible-id",
    });
    expect(capture).toHaveBeenCalledExactlyOnceWith(error, "writeTerminal");
  });

  it("keeps non-Error rejection text unchanged for the caller", () => {
    expect(
      handleSupervisorIpcFailure(
        "rejected",
        "startThread",
        "request-2",
        vi.fn<(error: unknown, operation: string) => void>(),
      ),
    ).toEqual({
      replyTo: "request-2",
      ok: false,
      error: "rejected",
    });
  });

  it("keeps the actionable source-host credential error while suppressing its telemetry", () => {
    const error = new Error(
      "Configure credentials scoped to this exact source host in the project's runtime.",
    );

    expect(classifySupervisorIpcFailure(error, "ghGetPrForBranch")).toMatchObject({
      treatment: "drop",
      errorClass: "source-host-credentials-unconfigured",
    });
    expect(handleSupervisorIpcFailure(error, "ghGetPrForBranch", "request-gh-pr")).toEqual({
      replyTo: "request-gh-pr",
      ok: false,
      error: "Configure credentials scoped to this exact source host in the project's runtime.",
    });
  });

  it("carries the typed busy code and retry hint additively", () => {
    const error = new HostResourceBusyError({
      resourceClass: "agent-session",
      limit: 1,
      active: 1,
      pending: 0,
      retiring: 0,
      retryAfterMs: 1_000,
    });
    expect(handleSupervisorIpcFailure(error, "startThread", "request-3", () => {})).toEqual({
      replyTo: "request-3",
      ok: false,
      error: error.message,
      errorCode: HOST_RESOURCE_BUSY_CODE,
      retryAfterMs: 1_000,
    });
  });

  it("carries the fail-closed policy code without inventing a retry promise", () => {
    const error = new HostResourcePolicyUnavailableError("host-resource-admission-invalid");
    expect(handleSupervisorIpcFailure(error, "startThread", "request-4", () => {})).toEqual({
      replyTo: "request-4",
      ok: false,
      error: error.message,
      errorCode: HOST_RESOURCE_POLICY_UNAVAILABLE_CODE,
    });
  });

  it("carries Git admission pressure across the supervisor reply", () => {
    const error = new GitProcessAdmissionError(
      GIT_ADMISSION_QUEUE_FULL_CODE,
      { gitClass: "short", units: 1, limit: 8, active: 8, queued: 64, retryAfterMs: 500 },
      "Git short admission queue is full.",
    );
    expect(handleSupervisorIpcFailure(error, "getGitStatus", "request-5", () => {})).toEqual({
      replyTo: "request-5",
      ok: false,
      error: error.message,
      errorCode: GIT_ADMISSION_QUEUE_FULL_CODE,
      retryAfterMs: 500,
    });
  });

  it("carries a repository queue refusal without losing its retry hint", () => {
    const error = new GitProcessAdmissionRefusalError("Repository busy", {
      code: GIT_REPOSITORY_BUSY_CODE,
      retryAfterMs: 240_000,
    });
    expect(handleSupervisorIpcFailure(error, "gitAddWorktree", "request-busy", () => {})).toEqual({
      replyTo: "request-busy",
      ok: false,
      error: error.message,
      errorCode: GIT_REPOSITORY_BUSY_CODE,
      retryAfterMs: 240_000,
    });
  });

  it("carries the typed missing-session refusal code without inventing a retry hint", () => {
    const error = new ThreadSessionAbsenceRefusalError("Unknown thread session: caller-visible-id");
    expect(handleSupervisorIpcFailure(error, "sendThreadInput", "request-6", () => {})).toEqual({
      replyTo: "request-6",
      ok: false,
      error: "Unknown thread session: caller-visible-id",
      errorCode: THREAD_SESSION_ABSENCE_REFUSAL_CODE,
    });
  });

  it("keeps a plain unknown-session prose error message-only (the code is the only proof)", () => {
    const error = new Error("backend reported: Unknown thread session: caller-visible-id");
    expect(handleSupervisorIpcFailure(error, "sendThreadInput", "request-7", () => {})).toEqual({
      replyTo: "request-7",
      ok: false,
      error: "backend reported: Unknown thread session: caller-visible-id",
    });
  });

  it("carries the typed launch-failed code only for startThread errors wrapped per-attempt", () => {
    const shared = new Error("Provider session failed during open");
    const capture = vi.fn<(error: unknown, operation: string) => void>();
    expect(
      handleSupervisorIpcFailure(
        wrapConfirmedIpcThreadLaunchFailure(shared),
        "startThread",
        "request-8",
        capture,
      ),
    ).toEqual({
      replyTo: "request-8",
      ok: false,
      error: "Provider session failed during open",
      errorCode: THREAD_LAUNCH_FAILED_REFUSAL_CODE,
    });
    expect(capture).toHaveBeenCalledExactlyOnceWith(shared, "startThread");

    // Reusing the exact same Error object in an unwrapped concurrent attempt
    // keeps it untyped (no shared WeakSet cross-talk).
    expect(handleSupervisorIpcFailure(shared, "startThread", "request-9", () => {})).toEqual({
      replyTo: "request-9",
      ok: false,
      error: "Provider session failed during open",
    });

    const gitBusy = new GitProcessAdmissionError(
      GIT_ADMISSION_QUEUE_FULL_CODE,
      { gitClass: "short", units: 1, limit: 8, active: 8, queued: 64, retryAfterMs: 500 },
      "Git short admission queue is full.",
    );
    expect(
      handleSupervisorIpcFailure(
        wrapConfirmedIpcThreadLaunchFailure(gitBusy),
        "startThread",
        "request-10",
        () => {},
      ),
    ).toEqual({
      replyTo: "request-10",
      ok: false,
      error: gitBusy.message,
      errorCode: GIT_ADMISSION_QUEUE_FULL_CODE,
      retryAfterMs: 500,
    });
  });
});

import type { ServerResponse } from "node:http";
import { describe, expect, it, vi } from "vitest";
import {
  HOST_RESOURCE_BUSY_CODE,
  HOST_RESOURCE_POLICY_UNAVAILABLE_CODE,
  HostResourceAdmissionRefusalError,
} from "@/shared/hostResourceAdmission";
import { RemoteHttpError } from "../auth";
import { writeError } from "./httpResponses";
import {
  GIT_ADMISSION_QUEUE_FULL_CODE,
  GIT_REPOSITORY_BUSY_CODE,
  GitProcessAdmissionRefusalError,
} from "@/shared/gitProcessAdmission";

/**
 * The single HTTP mapping for typed host-resource-admission refusals: both
 * refusal codes become a definite 429, and only `host_resource_busy` carries
 * the `Retry-After` hint. The JSON body stays the canonical remote error shape,
 * so every existing client parses exactly what it did.
 */

class FakeResponse {
  statusCode = 200;
  readonly headers = new Map<string, string>();
  readonly req: { method: string; url: string } | undefined;
  private readonly chunks: string[] = [];

  constructor(request?: { method: string; url: string }) {
    this.req = request;
  }

  setHeader(name: string, value: string): void {
    this.headers.set(name.toLowerCase(), value);
  }

  appendHeader(name: string, value: string): void {
    this.setHeader(name, value);
  }

  end(body?: string | Buffer): void {
    if (body !== undefined) this.chunks.push(body.toString());
  }

  get json(): { error: { code: string; message: string } } {
    return JSON.parse(this.chunks.join("")) as {
      error: { code: string; message: string };
    };
  }
}

function write(error: unknown, request?: { method: string; url: string }) {
  const res = new FakeResponse(request);
  writeError(res as unknown as ServerResponse, error);
  return { status: res.statusCode, headers: res.headers, body: res.json };
}

describe("writeError host-resource-admission mapping", () => {
  it("maps a busy refusal to a definite 429 with the retry hint", () => {
    const result = write(
      new HostResourceAdmissionRefusalError("Host terminal-shell capacity is full.", {
        code: HOST_RESOURCE_BUSY_CODE,
        retryAfterMs: 1_500,
      }),
    );
    expect(result).toEqual({
      status: 429,
      headers: new Map([
        ["retry-after", "2"],
        ["content-type", "application/json; charset=utf-8"],
      ]),
      body: {
        error: {
          code: HOST_RESOURCE_BUSY_CODE,
          message: "Host terminal-shell capacity is full.",
        },
      },
    });
  });

  it("maps an unavailable policy to 429 without promising a retry", () => {
    const result = write(
      new HostResourceAdmissionRefusalError(
        "Host resource admission policy is unavailable; new counted starts are refused.",
        { code: HOST_RESOURCE_POLICY_UNAVAILABLE_CODE },
      ),
    );
    expect(result).toEqual({
      status: 429,
      headers: new Map([["content-type", "application/json; charset=utf-8"]]),
      body: {
        error: {
          code: HOST_RESOURCE_POLICY_UNAVAILABLE_CODE,
          message: "Host resource admission policy is unavailable; new counted starts are refused.",
        },
      },
    });
  });

  it("logs the method, path, and error stack for an unexpected 500", () => {
    const error = new Error("handoff unconfirmed");
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const result = write(error, {
        method: "POST",
        url: "/api/threads/t1/dispatch",
      });
      expect(result.status).toBe(500);
      expect(log).toHaveBeenCalledWith(
        expect.stringContaining(
          `[remote] POST /api/threads/t1/dispatch failed with HTTP 500: ${error.message}`,
        ),
      );
      expect(log.mock.calls[0]?.[0]).toContain(error.stack);
    } finally {
      log.mockRestore();
    }
  });

  it("never maps an unrelated error carrying a code property", () => {
    const result = write(Object.assign(new Error("handoff unconfirmed"), { code: "other_code" }));
    expect(result).toEqual({
      status: 500,
      headers: new Map([["content-type", "application/json; charset=utf-8"]]),
      body: {
        error: { code: "internal_error", message: "Internal server error." },
      },
    });
  });

  it("maps Git admission pressure to a typed retryable 503", () => {
    const result = write(
      new GitProcessAdmissionRefusalError("Git short admission queue is full.", {
        code: GIT_ADMISSION_QUEUE_FULL_CODE,
        retryAfterMs: 1_500,
      }),
    );
    expect(result).toEqual({
      status: 503,
      headers: new Map([
        ["retry-after", "2"],
        ["content-type", "application/json; charset=utf-8"],
      ]),
      body: {
        error: {
          code: GIT_ADMISSION_QUEUE_FULL_CODE,
          message: "Git work is temporarily unavailable. Retry the operation.",
        },
      },
    });
  });

  it("reports a repository queue refusal as a definite retryable 429", () => {
    const result = write(
      new GitProcessAdmissionRefusalError("Repository busy", {
        code: GIT_REPOSITORY_BUSY_CODE,
        retryAfterMs: 240_000,
      }),
    );
    expect(result).toEqual({
      status: 429,
      headers: new Map([
        ["retry-after", "240"],
        ["content-type", "application/json; charset=utf-8"],
      ]),
      body: {
        error: {
          code: GIT_REPOSITORY_BUSY_CODE,
          message: "Git work is temporarily unavailable. Retry the operation.",
        },
      },
    });
  });

  it("answers a hint-free RemoteHttpError with no Retry-After header", () => {
    const result = write(
      new RemoteHttpError(
        "command_outcome_uncertain",
        "Remote command outcome is uncertain and was not repeated.",
        409,
      ),
    );
    expect(result).toEqual({
      status: 409,
      headers: new Map([["content-type", "application/json; charset=utf-8"]]),
      body: {
        error: {
          code: "command_outcome_uncertain",
          message: "Remote command outcome is uncertain and was not repeated.",
        },
      },
    });
  });

  it("answers a RemoteHttpError retry hint as Retry-After seconds", () => {
    const result = write(new RemoteHttpError("principal_busy", "Too much work.", 429, 2_500));
    expect(result).toEqual({
      status: 429,
      headers: new Map([
        ["retry-after", "3"],
        ["content-type", "application/json; charset=utf-8"],
      ]),
      body: { error: { code: "principal_busy", message: "Too much work." } },
    });
  });

  it("ignores a RemoteHttpError retry hint on a non-retryable status", () => {
    const result = write(
      new RemoteHttpError(
        "command_outcome_uncertain",
        "Remote command outcome is uncertain and was not repeated.",
        409,
        2_500,
      ),
    );
    expect(result).toEqual({
      status: 409,
      headers: new Map([["content-type", "application/json; charset=utf-8"]]),
      body: {
        error: {
          code: "command_outcome_uncertain",
          message: "Remote command outcome is uncertain and was not repeated.",
        },
      },
    });
  });
});

import { once } from "node:events";
import { connect } from "node:net";
import { expect, it, vi } from "vitest";
import { BACKEND_HOST_PROTOCOL_VERSION } from "@/shared/backendHostProtocol";
import { bloodFrontendCommandSchema } from "@/shared/bloodFrontend";
import { FramedIpcTransport } from "@/shared/ipc/transport/framedIpcTransport";
import { forwardBloodControl, openBloodControl, type BloodOwner } from "./bloodControl";

const authorityId = "00000000-0000-4000-8000-000000000001";

function owner() {
  return {
    call: vi.fn<() => Promise<unknown[]>>(async () => []),
    callDatabase: vi.fn<() => Promise<unknown[]>>(async () => []),
    callService: vi.fn<(name: string) => Promise<unknown>>(async (name) =>
      name === "settingsTransactionSnapshot"
        ? {
            authorityId,
            revisions: {},
            settings: { themeMode: "dark", privacy: { productAnalytics: true }, secretKey: "x" },
          }
        : { status: "committed" },
    ),
  } as unknown as BloodOwner;
}

function request(operation: string, payload: Record<string, unknown>, id = "1") {
  return { version: BACKEND_HOST_PROTOCOL_VERSION, id, operation, payload };
}

function mutation(subject: Record<string, unknown>, value: unknown) {
  return {
    version: 1,
    authorityId,
    edits: [{ subject, operation: "set", expectedRevision: "missing", value }],
  };
}

it("projects only borrowed settings and never consent", async () => {
  const result = await forwardBloodControl(
    owner(),
    request("call-service", { name: "settingsTransactionSnapshot", payload: {} }),
  );
  expect(result).toEqual({ authorityId, revisions: {}, settings: { themeMode: "dark" } });
});

it("refuses consent writes, lifecycle operations and unlisted services", async () => {
  const host = owner();
  const consent = mutation({ kind: "field", field: "privacy" }, {});
  for (const input of [
    request("call-service", { name: "settingsTransactionMutate", payload: consent }),
    request("call-service", { name: "getManagedLoopbackBootstrap", payload: {} }),
    request("start-supervisor", { extraEnv: {} }),
    request("call-supervisor", { id: "s", type: "startThread", payload: {} }),
    request("call-database", { name: "dbDeleteThread", payload: {} }),
  ]) {
    await expect(forwardBloodControl(host, input)).rejects.toThrow("Unsupported");
  }
  expect(host.callService).not.toHaveBeenCalled();
  expect(host.call).not.toHaveBeenCalled();
});

it("forwards a borrowed settings write and returns only its status", async () => {
  const host = owner();
  const edit = mutation({ kind: "field", field: "themeMode" }, "light");
  await expect(
    forwardBloodControl(
      host,
      request("call-service", { name: "settingsTransactionMutate", payload: edit }),
    ),
  ).resolves.toEqual({ status: "committed" });
});

it("serves one authenticated desktop and rejects a wrong capability", async () => {
  const { grant, close } = await openBloodControl(owner(), () => {});
  try {
    const intruder = new FramedIpcTransport(connect(grant.port, "127.0.0.1"), {
      role: "host",
      token: "0".repeat(64),
    });
    await once(intruder, "close");

    const desktop = new FramedIpcTransport(connect(grant.port, "127.0.0.1"), {
      role: "host",
      token: grant.token,
    });
    await desktop.ready;
    const reply = new Promise<unknown>((resolve) => desktop.onMessage(resolve));
    desktop.send(request("call-database", { name: "dbGetProjects", payload: {} }, "7"));
    await expect(reply).resolves.toMatchObject({ kind: "reply", replyTo: "7", ok: true });
    desktop.close();
  } finally {
    close();
  }
});

it("queues a call that arrives while an earlier one is still running", async () => {
  let release!: () => void;
  const slow = new Promise<void>((resolve) => {
    release = resolve;
  });
  const host = owner();
  vi.mocked(host.callDatabase).mockImplementationOnce(async () => {
    await slow;
    return [] as never;
  });
  const { grant, close } = await openBloodControl(host, () => {});
  try {
    const desktop = new FramedIpcTransport(connect(grant.port, "127.0.0.1"), {
      role: "host",
      token: grant.token,
    });
    await desktop.ready;
    const replies: unknown[] = [];
    desktop.onMessage((message) => replies.push(message));
    desktop.send(request("call-database", { name: "dbGetProjects", payload: {} }, "a"));
    desktop.send(request("call-database", { name: "dbGetProjects", payload: {} }, "b"));
    release();
    await vi.waitFor(() => expect(replies).toHaveLength(2));
    expect(replies).toMatchObject([
      { replyTo: "a", ok: true },
      { replyTo: "b", ok: true },
    ]);
    expect(desktop.isConnected).toBe(true);
    desktop.close();
  } finally {
    close();
  }
});

it("keeps the desktop capability additive to the v1 bootstrap", () => {
  const bootstrap = {
    type: "bootstrap",
    protocolVersion: 1,
    pairingUrl: "http://127.0.0.1:4100/#token=abc",
  };
  expect(bloodFrontendCommandSchema.safeParse(bootstrap).success).toBe(true);
  expect(
    bloodFrontendCommandSchema.safeParse({
      ...bootstrap,
      desktopControl: { version: 1, port: 4101, token: "a".repeat(64) },
    }).success,
  ).toBe(true);
  expect(
    bloodFrontendCommandSchema.safeParse({
      ...bootstrap,
      desktopControl: { version: 2, port: 4101, token: "a".repeat(64) },
    }).success,
  ).toBe(false);
});

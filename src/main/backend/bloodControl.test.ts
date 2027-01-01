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
            revisions: Object.fromEntries(
              [
                ["field", "themeMode"],
                ["field", "privacy"],
                ["field", "secretKey"],
                ["agent-setting", "codex", "OPENAI_API_KEY"],
                ["list-entry", "mcpServers", "private-server"],
                ["entry", "browser", "allowDataAccess"],
                ["entry", "browser", "allowEval"],
              ].map((subject) => [JSON.stringify(subject), "missing"]),
            ),
            settings: {
              themeMode: "dark",
              browser: { allowDataAccess: false, allowEval: true },
              privacy: { productAnalytics: true },
              secretKey: "x",
            },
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
  expect(result).toEqual({
    authorityId,
    revisions: {
      '["field","themeMode"]': "missing",
      '["entry","browser","allowDataAccess"]': "missing",
    },
    settings: { themeMode: "dark", browser: { allowDataAccess: false } },
  });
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

async function desktopPeer(port: number, token: string) {
  const desktop = new FramedIpcTransport(connect(port, "127.0.0.1"), { role: "host", token });
  await desktop.ready;
  const replies: unknown[] = [];
  desktop.onMessage((message) => replies.push(message));
  return { desktop, replies };
}

const projects = (id: string) =>
  request("call-database", { name: "dbGetProjects", payload: {} }, id);

it("answers a later call while an earlier one is still running", async () => {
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
    const { desktop, replies } = await desktopPeer(grant.port, grant.token);
    desktop.send(projects("a"));
    desktop.send(projects("b"));
    await vi.waitFor(() => expect(replies).toMatchObject([{ replyTo: "b", ok: true }]));
    release();
    await vi.waitFor(() => expect(replies).toMatchObject([{ replyTo: "b" }, { replyTo: "a" }]));
    expect(desktop.isConnected).toBe(true);
    desktop.close();
  } finally {
    close();
  }
});

it("names a failed call without leaking its cause", async () => {
  const host = owner();
  vi.mocked(host.callDatabase).mockRejectedValueOnce(new Error("/private/path"));
  const { grant, close } = await openBloodControl(host, () => {});
  try {
    const { desktop, replies } = await desktopPeer(grant.port, grant.token);
    desktop.send(projects("a"));
    await vi.waitFor(() =>
      expect(replies).toEqual([
        {
          version: BACKEND_HOST_PROTOCOL_VERSION,
          kind: "reply",
          replyTo: "a",
          ok: false,
          error: "Desktop operation failed",
        },
      ]),
    );
    desktop.close();
  } finally {
    close();
  }
});

it("keeps an authenticated idle desktop and drops peers that never finish a hello", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const { grant, close } = await openBloodControl(owner(), () => {});
  try {
    const silent = connect(grant.port, "127.0.0.1");
    await once(silent, "data");
    const dropped = once(silent, "close");
    await vi.advanceTimersByTimeAsync(5000);
    await dropped;

    const { desktop, replies } = await desktopPeer(grant.port, grant.token);
    await vi.advanceTimersByTimeAsync(60_000);
    desktop.send(projects("later"));
    await vi.waitFor(() => expect(replies).toMatchObject([{ replyTo: "later", ok: true }]));
    desktop.close();
  } finally {
    close();
    vi.useRealTimers();
  }
});

it("refuses a large frame before the token is checked", async () => {
  const { grant, close } = await openBloodControl(owner(), () => {});
  try {
    const intruder = connect(grant.port, "127.0.0.1");
    await once(intruder, "data");
    const dropped = once(intruder, "close");
    const header = Buffer.alloc(5);
    header.writeUInt32BE(1024 * 1024, 0);
    header[4] = 1;
    intruder.write(header);
    await expect(dropped).resolves.toBeDefined();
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

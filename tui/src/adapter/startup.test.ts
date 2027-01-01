import { expect, test } from "bun:test";
import { RemoteClientError } from "@/shared/remote/clientErrors";
import { TuiReauthRequiredError } from "./connection";
import { connectWithProgress } from "./startup";

test("reports connection progress before a silent host responds and lets the user retry", async () => {
  const log: string[] = [];
  let attempts = 0;
  const result = await connectWithProgress(
    async () => {
      expect(log.at(-1)).toContain("Connecting");
      if (!attempts++) throw new RemoteClientError("offline", 0, "network");
      return "connected";
    },
    async (message) => {
      log.push(message);
      return true;
    },
    (line) => {
      log.push(line);
      return true;
    },
  );
  expect(result).toBe("connected");
  expect(log[1]).toBe("offline");
  expect(attempts).toBe(2);
});

for (const failure of [
  new TuiReauthRequiredError("expired"),
  ...[400, 401, 403].map((status) => new RemoteClientError("rejected", status, "host")),
  new RemoteClientError("cancelled", 0, "cancelled"),
])
  test(`does not retry ${failure.name} ${"status" in failure ? failure.status : failure.message}`, async () => {
    let retries = 0;
    await expect(
      connectWithProgress(
        async () => {
          throw failure;
        },
        async () => {
          retries++;
          return false;
        },
        () => true,
      ),
    ).rejects.toBe(failure);
    expect(retries).toBe(0);
  });

for (const mode of ["retry", "decline", "noninteractive"])
  test(`503 startup handles ${mode}`, async () => {
    const failure = new RemoteClientError("unavailable", 503, "service");
    let attempts = 0,
      retries = 0;
    const pending = connectWithProgress(
      async () => {
        if (!attempts++) throw failure;
        return "ok";
      },
      mode === "noninteractive"
        ? undefined
        : async () => {
            retries++;
            return mode === "retry";
          },
      () => true,
    );
    if (mode === "retry") expect(await pending).toBe("ok");
    else await expect(pending).rejects.toBe(failure);
    expect(attempts).toBe(mode === "retry" ? 2 : 1);
    expect(retries).toBe(mode === "noninteractive" ? 0 : 1);
  });

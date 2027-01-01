import { expect, test } from "bun:test";
import { RemoteClientError } from "@/shared/remote/clientErrors";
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

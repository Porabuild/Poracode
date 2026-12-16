import { once } from "node:events";
import { createServer, type Server } from "node:http";
import { spawn } from "node:child_process";
import { describe, expect, it } from "vitest";
import { tryResolveHostdBinary } from "@/shared/native/hostdBinary";

const hostdBinary = tryResolveHostdBinary();

interface UsageHttpReply {
  readonly status?: number;
  readonly headers?: Record<string, string>;
  readonly bodyBase64?: string;
  readonly setCookies?: string[];
  readonly error?: string;
}

async function listen(server: Server): Promise<number> {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected a TCP listener.");
  return address.port;
}

async function close(server: Server): Promise<void> {
  if (!server.listening) return;
  server.close();
  await once(server, "close");
}

async function requestUsageHttp(request: unknown): Promise<UsageHttpReply> {
  if (!hostdBinary) throw new Error("hostd binary is unavailable");
  const child = spawn(hostdBinary, ["--usage-http-stdio"], {
    stdio: ["pipe", "pipe", "ignore"],
    env: { PATH: process.env.PATH ?? "" },
  });
  const stdout: Buffer[] = [];
  child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
  const exited = once(child, "close");
  const timeout = setTimeout(() => child.kill("SIGKILL"), 10_000);
  try {
    child.stdin.end(JSON.stringify(request));
    const [code, signal] = (await exited) as [number | null, NodeJS.Signals | null];
    if (code !== 0 || signal !== null) throw new Error("usage HTTP helper failed");
    const output = Buffer.concat(stdout).toString("utf8");
    const newline = output.indexOf("\n");
    if (newline < 0 || output.slice(newline + 1).trim() !== "") {
      throw new Error("usage HTTP helper returned invalid JSONL");
    }
    return JSON.parse(output.slice(0, newline)) as UsageHttpReply;
  } finally {
    clearTimeout(timeout);
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
      await exited;
    }
  }
}

describe("native usage HTTP stdio end-to-end", () => {
  it.skipIf(!hostdBinary)(
    "sends bounded binary POSTs and returns status, headers, cookies, and bytes",
    async () => {
      const payload = Buffer.from([0x00, 0xff, 0x10, 0xc3, 0xa9]);
      let receivedRequest:
        | { method: string; url: string; authorization: string | undefined; body: Buffer }
        | undefined;
      const server = createServer((request, response) => {
        const chunks: Buffer[] = [];
        request.on("data", (chunk: Buffer) => chunks.push(chunk));
        request.on("end", () => {
          receivedRequest = {
            method: request.method ?? "",
            url: request.url ?? "",
            authorization: request.headers.authorization,
            body: Buffer.concat(chunks),
          };
          response.writeHead(207, {
            "content-type": "application/octet-stream",
            "set-cookie": ["usage-session=fixture", "usage-region=local"],
            "x-fixture": "synthetic-http",
          });
          response.end(Buffer.from([0xfe, 0x00, 0x81, 0x0a]));
        });
      });

      try {
        const port = await listen(server);
        const reply = await requestUsageHttp({
          url: `http://127.0.0.1:${port}/v1/usage?fixture=1`,
          method: "POST",
          headers: {
            authorization: "Bearer synthetic-fixture",
            "content-type": "application/octet-stream",
          },
          bodyBase64: payload.toString("base64"),
          timeoutMs: 5_000,
        });

        expect(receivedRequest).toEqual({
          method: "POST",
          url: "/v1/usage?fixture=1",
          authorization: "Bearer synthetic-fixture",
          body: payload,
        });
        expect(reply.error).toBeUndefined();
        expect(reply.status).toBe(207);
        expect(reply.headers).toMatchObject({
          "content-type": "application/octet-stream",
          "x-fixture": "synthetic-http",
        });
        expect(reply.setCookies).toEqual(["usage-session=fixture", "usage-region=local"]);
        expect(Buffer.from(reply.bodyBase64 ?? "", "base64")).toEqual(
          Buffer.from([0xfe, 0x00, 0x81, 0x0a]),
        );
      } finally {
        await close(server);
      }
    },
  );

  it.skipIf(!hostdBinary)(
    "follows same-origin redirects while refusing a different local origin",
    async () => {
      let destinationHits = 0;
      const destination = createServer((_request, response) => {
        destinationHits += 1;
        response.end("destination");
      });
      const source = createServer((request, response) => {
        if (request.url === "/same-origin") {
          response.writeHead(302, { location: "/final" }).end();
          return;
        }
        if (request.url === "/cross-origin") {
          response.writeHead(302, { location: `http://127.0.0.1:${destinationPort}/final` }).end();
          return;
        }
        response.end("same-origin");
      });
      let destinationPort = 0;

      try {
        destinationPort = await listen(destination);
        const sourcePort = await listen(source);
        const sameOrigin = await requestUsageHttp({
          url: `http://127.0.0.1:${sourcePort}/same-origin`,
        });
        expect(sameOrigin.status).toBe(200);
        expect(Buffer.from(sameOrigin.bodyBase64 ?? "", "base64").toString("utf8")).toBe(
          "same-origin",
        );

        const crossOrigin = await requestUsageHttp({
          url: `http://127.0.0.1:${sourcePort}/cross-origin`,
        });
        expect(crossOrigin).toEqual({ error: "cross-origin-redirect-disallowed" });
        expect(destinationHits).toBe(0);
      } finally {
        await Promise.all([close(source), close(destination)]);
      }
    },
  );
});

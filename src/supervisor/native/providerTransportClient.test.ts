import { once } from "node:events";
import type { Readable } from "node:stream";
import { describe, expect, it } from "vitest";
import { tryResolveHostdBinary } from "@/shared/host/hostd/HostdClient";
import { startProviderTransport } from "@/shared/native/providerTransportClient";
import { PI_TRANSPORT } from "@/supervisor/agents/pi/rpcClient";

const hostdAvailable = Boolean(tryResolveHostdBinary());

async function collect(stream: Readable): Promise<string> {
  let output = "";
  for await (const chunk of stream) output += String(chunk);
  return output;
}

describe("native provider transport", () => {
  it.skipIf(!hostdAvailable)(
    "preserves UTF-8 structured messages and provider stderr",
    async () => {
      const { child, ready } = await startProviderTransport(PI_TRANSPORT, {
        command: process.execPath,
        args: [
          "-e",
          "process.stdin.setEncoding('utf8');process.stdin.on('data',x=>process.stdout.write(x));process.stdin.on('end',()=>process.stderr.write('provider finished\\n'));",
        ],
      });
      const stdout = child.messages.toArray();
      const stderr = collect(child.stderr);
      await ready;
      const input = Array.from({ length: 20 }, (_, index) => ({
        type: "agent_end",
        index,
        text: "🌴🙂e\u0301".repeat(6_000),
      }));
      const exited = once(child, "exit");
      for (const message of input) {
        await new Promise<void>((resolve, reject) => {
          child.requestMessages.write(message, (error) => (error ? reject(error) : resolve()));
        });
      }
      child.requestMessages.end();
      const [output, errors] = await Promise.all([stdout, stderr]);
      const [code, signal] = await exited;
      expect(output).toEqual(input.map((raw) => ({ classification: "agent_end", raw })));
      expect(errors).toBe("provider finished\n");
      expect(code).toBe(0);
      expect(signal).toBeNull();
      expect(child.pid).toBeGreaterThan(0);
      expect(child.providerPid).toBeGreaterThan(0);
    },
  );

  it.skipIf(!hostdAvailable)(
    "bounds output while readers are paused, then resumes without loss",
    async () => {
      const { child, ready } = await startProviderTransport(PI_TRANSPORT, {
        command: process.execPath,
        args: [
          "-e",
          "let i=0;function write(){while(i<96){if(!process.stdout.write(JSON.stringify({type:'agent_end',i,text:'x'.repeat(32768)})+'\\n'))return i++,process.stdout.once('drain',write);i++}process.exitCode=0}write();",
        ],
      });
      await ready;
      const exited = once(child, "exit");
      // Leave the readable unconsumed long enough to trigger PassThrough backpressure.
      await new Promise((resolve) => setTimeout(resolve, 100));
      const output = await child.messages.toArray();
      const [code] = await exited;
      expect(code).toBe(0);
      expect(output).toHaveLength(96);
      for (const [i, frame] of output.entries())
        expect(frame).toEqual({
          classification: "agent_end",
          raw: { type: "agent_end", i, text: "x".repeat(32768) },
        });
    },
  );

  it.skipIf(!hostdAvailable)(
    "reports native startup failure and cleans up exactly once",
    async () => {
      const { child, ready } = await startProviderTransport(PI_TRANSPORT, {
        command: "/definitely/missing/provider-executable",
        args: [],
      });
      const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
      let errors = 0;
      let closes = 0;
      child.on("error", () => errors++);
      child.on("close", () => closes++);
      await expect(ready).rejects.toThrow(/\S+/);
      await closed;
      expect(errors).toBeLessThanOrEqual(1);
      expect(closes).toBe(1);
    },
  );

  it.skipIf(!hostdAvailable)(
    "routes termination through hostd and emits exit and close once",
    async () => {
      const { child, ready } = await startProviderTransport(PI_TRANSPORT, {
        command: process.execPath,
        args: ["-e", "setInterval(()=>{},1000)"],
      });
      await ready;
      let exits = 0;
      let closes = 0;
      child.on("exit", () => exits++);
      child.on("close", () => closes++);
      expect(child.kill("SIGTERM")).toBe(true);
      await once(child, "close");
      expect(exits).toBe(1);
      expect(closes).toBe(1);
      expect(child.killed).toBe(true);
    },
  );
});

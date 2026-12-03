import { closeSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const mode = process.env.FIXTURE_MODE ?? "echo";
const protocolVersion = Number(process.env.FIXTURE_PROTOCOL_VERSION ?? 3);

if (process.env.FIXTURE_PID_FILE) {
  writeFileSync(process.env.FIXTURE_PID_FILE, String(process.pid));
}

if (mode === "close-input") closeSync(0);

process.stdout.write(`${JSON.stringify({ type: "ready", protocolVersion })}\n`);

if (mode === "exit") {
  process.exit(0);
}

if (mode === "close-input") {
  setTimeout(() => process.exit(3), 200);
} else if (mode === "stall") {
  setInterval(() => {}, 1_000);
} else {
  const reader = createInterface({ input: process.stdin });
  let stalled = false;
  reader.on("line", (line) => {
    if (stalled) return;
    let envelope;
    try {
      envelope = JSON.parse(line);
    } catch {
      return;
    }
    const request = envelope.request;
    if (
      mode === "stall-exists" &&
      request.op === "exists" &&
      request.path === process.env.FIXTURE_STALL_PATH
    ) {
      // Simulate a blocked worker, including requests queued behind this one.
      stalled = true;
      writeFileSync(process.env.FIXTURE_ENTERED_FILE, "");
      return;
    }

    const result = request.op === "deploy" ? { filesWritten: request.files.length } : { mode };
    process.stdout.write(
      `${JSON.stringify({ type: "result", id: envelope.id, ok: true, result })}\n`,
    );
  });
  reader.on("close", () => process.exit(0));
}

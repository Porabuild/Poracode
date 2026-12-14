// Artifact-v1 private parent/child control. On Windows, process.kill(SIGTERM)
// bypasses JS handlers. Deliver the public CLI's graceful shutdown inside its
// owned child so capture/input resources can finish before the process exits.
function stop() {
  if (!process.emit("SIGTERM")) process.exit(0);
}

// Native hostd owns this child through explicit stdio. Keep the same private
// versioned stop request, and treat stdin EOF as the parent/helper-loss path.
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  input += chunk;
  if (input.length > 4096) {
    input = "";
    return;
  }
  let newline = input.indexOf("\n");
  while (newline >= 0) {
    const line = input.slice(0, newline);
    input = input.slice(newline + 1);
    try {
      const message = JSON.parse(line);
      if (message?.type === "device-hub-stop" && message.version === 1) stop();
    } catch {}
    newline = input.indexOf("\n");
  }
});
process.stdin.once("end", stop);

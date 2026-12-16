/** Per-call caps shared by the forge bridge and native wslexec command client. */
export const WSL_PROCESS_EXEC_MAX_OUTPUT_BYTES = 68 * 1024 * 1024;
export const WSL_PROCESS_EXEC_MAX_INPUT_BYTES = 8 * 1024 * 1024;
/** Worst-case outer JSON escaping of an 8 MiB stdin string plus the request envelope. */
export const WSL_FORGE_PROCESS_REQUEST_FRAME_BYTES = 100 * 1024 * 1024;

export function isLargeForgeProcessRequest(op: string, body: unknown): boolean {
  if (!body || typeof body !== "object" || Array.isArray(body)) return false;
  const request = body as Record<string, unknown>;
  const command = typeof request.command === "string" ? request.command : "";
  const args = request.args;
  return (
    op === "/v1/process/exec" &&
    command.startsWith("/") &&
    command.endsWith("/.poracode/forge-http/poracode-forge-http") &&
    Array.isArray(args) &&
    args.length === 1 &&
    args[0] === "--forge-http-stdio" &&
    request.maxInputBytes === WSL_PROCESS_EXEC_MAX_INPUT_BYTES &&
    request.maxOutputBytes === WSL_PROCESS_EXEC_MAX_OUTPUT_BYTES &&
    typeof request.input === "string" &&
    Buffer.byteLength(request.input, "utf8") <= WSL_PROCESS_EXEC_MAX_INPUT_BYTES
  );
}

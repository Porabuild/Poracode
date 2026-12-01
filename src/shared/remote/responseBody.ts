import { RemoteClientError } from "./clientErrors";

/** Pure Fetch response reader; safe in both browser and host transports. */
export async function readBoundedResponseBody(
  response: Response,
  maxBodyBytes: number,
): Promise<Uint8Array> {
  const declaredLength = response.headers.get("content-length");
  if (declaredLength) {
    const parsedLength = Number(declaredLength);
    if (Number.isFinite(parsedLength) && parsedLength > maxBodyBytes) {
      void response.body?.cancel().catch(() => undefined);
      throw new RemoteClientError("response body too large", response.status, "response_too_large");
    }
  }

  if (!response.body) {
    const body = new Uint8Array(await response.arrayBuffer());
    if (body.byteLength > maxBodyBytes)
      throw new RemoteClientError("response body too large", response.status, "response_too_large");
    return body;
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBodyBytes) {
        await reader.cancel().catch(() => undefined);
        throw new RemoteClientError(
          "response body too large",
          response.status,
          "response_too_large",
        );
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const body = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

export type NativeAcpTextReader = (
  path: string,
  line: number | null,
  limit: number | null,
) => Promise<{ content: string } | { code: string }>;

let nativeReader: NativeAcpTextReader | undefined;

/** Bind the host's bounded native ACP text-file reader before sessions start. */
export function bindNativeAcpTextReader(reader: NativeAcpTextReader): () => void {
  nativeReader = reader;
  return () => {
    if (nativeReader === reader) nativeReader = undefined;
  };
}

function normalizeLine(value: number | null | undefined): number {
  if (value == null) return 1;
  if (Number.isNaN(value)) return 1;
  if (value === Number.POSITIVE_INFINITY) return Number.MAX_SAFE_INTEGER;
  if (value === Number.NEGATIVE_INFINITY) return 1;
  return Math.max(1, Math.min(Number.MAX_SAFE_INTEGER, Math.trunc(value)));
}

function normalizeLimit(value: number | null | undefined): number | null {
  if (value == null) return null;
  if (Number.isNaN(value) || value === Number.NEGATIVE_INFINITY) return 0;
  if (value === Number.POSITIVE_INFINITY) return Number.MAX_SAFE_INTEGER;
  return Math.max(0, Math.min(Number.MAX_SAFE_INTEGER, Math.trunc(value)));
}

function nativeFailure(code: string): Error & { code: string } {
  return Object.assign(new Error(`Native ACP text read failed (${code}).`), { code });
}

/**
 * Read ACP text only through the owner-bound native host. Null/null is the raw
 * read form; all ranged requests use safe integer line/limit values so JSON
 * transport preserves the old JS slicing behavior for NaN and infinities.
 */
export async function readTextFileContent(
  path: string,
  line: number | null | undefined,
  limit: number | null | undefined,
): Promise<string> {
  const reader = nativeReader;
  if (!reader) throw new Error("Native ACP text reader is not bound.");
  const raw = line == null && limit == null;
  const result = await reader(
    path,
    raw ? null : normalizeLine(line),
    raw ? null : normalizeLimit(limit),
  );
  if ("code" in result) throw nativeFailure(result.code);
  return result.content;
}

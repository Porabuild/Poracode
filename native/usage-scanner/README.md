# poracode-usage-scanner

Provider-neutral streaming JSONL usage scanner. The supervisor supplies the
provider field specification, the time window, the roots to scan, and an
optional per-file offset cache path; this binary contains no provider name or
vendor field.

## CLI

- `--hello` prints the helper handshake consumed by
  `scripts/prepare-usage-scanner.mjs` (helper, helperVersion, protocolVersion,
  platform, arch).
- `--scan` reads one JSON request on stdin and writes one JSON response on
  stdout.

### Request

```json
{
  "roots": ["/home/me/.claude/projects"],
  "sinceMs": 1794355200000,
  "nowMs": 1796951100000,
  "cachePath": "/home/me/.poracode/cache/usage-scanner-cache.json",
  "fieldSpec": {
    "timestampField": "timestamp",
    "dedupKeyFields": ["message.id", "requestId"],
    "modelField": "message.model",
    "usageField": "message.usage",
    "recordType": { "field": "type", "value": "assistant" },
    "tokenFields": {
      "input": "message.usage.input_tokens",
      "output": "message.usage.output_tokens",
      "cacheRead": "message.usage.cache_read_input_tokens",
      "cacheWrite": "message.usage.cache_creation_input_tokens"
    }
  }
}
```

### Response

```json
{
  "perModel": {
    "claude-sonnet-4-5": {
      "input": 100,
      "output": 50,
      "cacheRead": 1000,
      "cacheWrite": 0
    }
  },
  "filesScanned": 6,
  "filesCached": 0,
  "filesIgnored": 0,
  "bytesRead": 4096
}
```

The supervisor prices `perModel` at list rates; this binary only aggregates
tokens.

## Behavior

- Files are read line by line with `BufReader`. A whole log is never loaded and
  there is no total-byte cap.
- Dedup is first-wins on the caller-supplied key fields, joined with `:`,
  matching the previous TypeScript aggregator.
- Token counters are sanitized to non-negative integers; negative, fractional,
  non-numeric, or non-finite values count as zero.
- The cache stores `{ path, mtimeMs, size, offset, perModelTokens, seenKeys }`
  plus the timestamp range and a prefix hash. Unchanged files are skipped after
  one `stat`; grown files seek to `offset` and read only appended bytes.
  Shrunk or rewritten files are rescanned from the start.
- Only complete lines are consumed. A trailing fragment without a newline stays
  at the cached offset and is retried on the next scan.

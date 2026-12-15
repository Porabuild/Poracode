# Terminal Cursor Reconciliation Statechart

> Generated directly from `src/shared/remote/contract/terminalCursorMachineSpec.ts` (spec v2). Do not hand-edit; regenerate with `node --disable-warning=ExperimentalWarning --import ./scripts/remote-v3-ts-register.mjs src/shared/remote/contract/renderTerminalCursorStatechart.ts --write`.

## User-Perspective Statechart

```mermaid
stateDiagram-v2
  [*] --> Watching : terminalCursorWatching(watchId)

  state "Watching (Pre-Baseline)" as Watching
  state "Live Tail (Synchronized)" as LiveTail
  state "Needs Resync (Awaiting Baseline)" as NeedsResync

  Watching --> Watching : any / staleWatch -> ignore (stale-watch)
  LiveTail --> LiveTail : any / staleWatch -> ignore (stale-watch)
  NeedsResync --> NeedsResync : any / staleWatch -> ignore (stale-watch)
  Watching --> NeedsResync : any / invalidRange -> resync (invalid-range)
  LiveTail --> NeedsResync : any / invalidRange -> resync (invalid-range)
  NeedsResync --> NeedsResync : any / invalidRange -> resync (invalid-range)
  LiveTail --> LiveTail : baseline / baselineResumeSuffix -> resumeSuffix
  NeedsResync --> LiveTail : baseline / baselineResumeSuffix -> resumeSuffix
  Watching --> LiveTail : baseline / baseline -> replace
  LiveTail --> LiveTail : baseline / baseline -> replace
  NeedsResync --> LiveTail : baseline / baseline -> replace
  Watching --> NeedsResync : output / preBaselineWithoutGeneration -> resync (missing-baseline)
  Watching --> NeedsResync : output / preBaselineOverBudget -> resync (missing-baseline) [clear buffer]
  Watching --> Watching : output / preBaseline -> buffer
  NeedsResync --> NeedsResync : output / pendingResync -> resync (missing-baseline)
  LiveTail --> NeedsResync : output / generationChanged -> resync (generation-changed)
  LiveTail --> LiveTail : output / upToDate -> ignore
  LiveTail --> NeedsResync : output / cursorGap -> resync (cursor-gap)
  LiveTail --> NeedsResync : output / unappendableOverlap -> resync (invalid-utf16-boundary)
  LiveTail --> LiveTail : output / always -> appendSuffix

  note right of Watching
    Pre-baseline buffer bounds:
    max 1024 frames
    max 200,000 UTF-16 units
  end note
  note right of LiveTail
    Display tail bound:
    max 200,000 UTF-16 units
    replace rules: 1, resumeSuffix rules: 1
  end note
```

## Ordered First-Match Rule Table

1. **`stale-watch`** — kind: `any`, guard: `staleWatch`, effect: `ignore`, reason: `stale-watch`
2. **`invalid-range`** — kind: `any`, guard: `invalidRange`, effect: `resync`, reason: `invalid-range`
3. **`baseline-resume-suffix`** — kind: `baseline`, guard: `baselineResumeSuffix`, effect: `resumeSuffix`
4. **`baseline-replace`** — kind: `baseline`, guard: `baseline`, effect: `replace`
5. **`pre-baseline-without-generation`** — kind: `output`, guard: `preBaselineWithoutGeneration`, effect: `resync`, reason: `missing-baseline`
6. **`pre-baseline-over-budget`** — kind: `output`, guard: `preBaselineOverBudget`, effect: `resync`, reason: `missing-baseline`, clears pre-baseline buffer
7. **`pre-baseline-buffer`** — kind: `output`, guard: `preBaseline`, effect: `buffer`
8. **`pending-resync`** — kind: `output`, guard: `pendingResync`, effect: `resync`, reason: `missing-baseline`
9. **`generation-changed`** — kind: `output`, guard: `generationChanged`, effect: `resync`, reason: `generation-changed`
10. **`up-to-date`** — kind: `output`, guard: `upToDate`, effect: `ignore`
11. **`cursor-gap`** — kind: `output`, guard: `cursorGap`, effect: `resync`, reason: `cursor-gap`
12. **`unappendable-overlap`** — kind: `output`, guard: `unappendableOverlap`, effect: `resync`, reason: `invalid-utf16-boundary`
13. **`append-suffix`** — kind: `output`, guard: `always`, effect: `appendSuffix`

## Protocol Bounds

- Cursor units: `utf-16-code-units`
- Max display tail: `200000` UTF-16 units (never splits surrogate pairs)
- Max pre-baseline buffered units: `200000` UTF-16 units
- Max pre-baseline buffered frames: `1024` frames

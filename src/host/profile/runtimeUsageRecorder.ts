import type { StartThreadPayload, Thread, UsageEventInputPayload } from "@/shared/contracts";

const DEFAULT_FLUSH_DEBOUNCE_MS = 2000;
const MAX_BUFFER = 1000;
const DEDUP_CAP = 20_000;

interface Meta {
  provider: string;
  model: string | null;
  mode: string;
  fast: boolean;
  effort: string | null;
}

export interface RuntimeUsageRecorderOptions {
  appendUsageEvents(events: readonly UsageEventInputPayload[]): void;
  readonly flushDebounceMs?: number;
  now?(): number;
  onError?(error: unknown): void;
}

function metaOfLaunch(payload: StartThreadPayload): Meta {
  return {
    provider: payload.agentKind,
    model: payload.config?.model ?? null,
    mode: payload.presentationMode === "gui" ? "chat" : "cli",
    fast: payload.config?.fast === true,
    effort: payload.config?.effort ?? null,
  };
}

function remember(set: Set<string>, id: string): boolean {
  if (set.has(id)) return false;
  if (set.size >= DEDUP_CAP) set.clear();
  set.add(id);
  return true;
}

/** Launches have no transcript event yet. Runtime counters and durations
 * are classified once by the native transcript writer. */
export class RuntimeUsageRecorder {
  private buffer: UsageEventInputPayload[] = [];
  private timer: ReturnType<typeof setTimeout> | null = null;
  private readonly seenStartedThreads = new Set<string>();
  private disposed = false;

  constructor(private readonly options: RuntimeUsageRecorderOptions) {}

  /** Records a new thread start (excluding resumes, imports, and repeated launches). */
  observeThreadLaunch(
    payload: StartThreadPayload,
    existing?: Pick<Thread, "sessionRef"> | null,
  ): void {
    if (this.disposed) return;
    if (payload.sessionRef) return;
    const threadId = payload.threadId;
    if (threadId) {
      if (this.seenStartedThreads.has(threadId)) return;
      if (existing?.sessionRef) return;
      remember(this.seenStartedThreads, threadId);
    }
    const meta = metaOfLaunch(payload);
    this.push({
      ts: this.now(),
      kind: "thread_started",
      provider: meta.provider,
      model: meta.model,
      mode: meta.mode,
      fast: meta.fast,
      effort: meta.effort,
      value: 1,
    });
  }

  flush(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.buffer.length === 0) return;
    const batch = this.buffer;
    this.buffer = [];
    try {
      this.options.appendUsageEvents(batch);
    } catch (error) {
      this.options.onError?.(error);
    }
  }

  dispose(): void {
    this.flush();
    this.disposed = true;
    this.seenStartedThreads.clear();
  }

  private push(event: UsageEventInputPayload): void {
    this.buffer.push(event);
    if (this.buffer.length >= MAX_BUFFER) {
      this.flush();
    } else if (this.timer === null) {
      this.timer = setTimeout(() => {
        this.timer = null;
        this.flush();
      }, this.options.flushDebounceMs ?? DEFAULT_FLUSH_DEBOUNCE_MS);
      this.timer.unref?.();
    }
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }
}

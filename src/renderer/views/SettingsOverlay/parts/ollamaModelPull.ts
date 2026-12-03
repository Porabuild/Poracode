import type { Project } from "@/shared/contracts";
import { stripAnsi } from "@/shared/ansi";
import { readBridge } from "@/renderer/bridge";
import {
  disposeRoutedShellSession,
  startShellWithCurrentSettings,
  writeScriptToShellThenExitOnSuccess,
} from "@/renderer/utils/shellUtils";
import {
  buildOllamaModelPullScript,
  isValidOllamaLibraryTag,
  normalizeOllamaLibraryTag,
} from "./ollamaModelPullText";

export {
  appendOllamaPullOutput,
  buildOllamaModelPullScript,
  isValidOllamaLibraryTag,
  normalizeOllamaLibraryTag,
  OLLAMA_PULL_HOST,
  OLLAMA_TAG_MAX_LENGTH,
  ollamaPullPercent,
} from "./ollamaModelPullText";

export const OLLAMA_PULL_BEGIN_MARKER = "PORACODE_OLLAMA_PULL_BEGIN";

export type OllamaModelPullCompletion =
  | { status: "success" }
  | { status: "failed"; exitCode: number; error?: string };

export interface OllamaModelPullHandle {
  shellId: string;
  cancel: () => Promise<void>;
}

function createBeginMarkerGate(onOutput: (output: string) => void) {
  let sawBegin = false;
  let pending = "";
  return {
    output(raw: string) {
      const plain = stripAnsi(raw);
      if (sawBegin) {
        if (plain) onOutput(plain);
        return;
      }
      pending = `${pending}${plain}`.slice(-8192);
      const index = pending.indexOf(OLLAMA_PULL_BEGIN_MARKER);
      if (index < 0) return;
      sawBegin = true;
      const rest = pending.slice(index + OLLAMA_PULL_BEGIN_MARKER.length).replace(/^[\r\n]+/, "");
      pending = "";
      if (rest) onOutput(rest);
    },
    reset() {
      sawBegin = false;
      pending = "";
    },
  };
}

export function startOllamaModelPull(input: {
  project: Project;
  tag: string;
  remoteServerId?: string;
  onOutput: (output: string) => void;
  onOutputReset?: () => void;
  onComplete: (completion: OllamaModelPullCompletion) => void;
}): OllamaModelPullHandle {
  const tag = normalizeOllamaLibraryTag(input.tag);
  if (!isValidOllamaLibraryTag(tag)) throw new Error("Invalid Ollama model tag.");
  const shellId = `ollama-pull:${crypto.randomUUID()}`;
  const remoteServerId =
    input.remoteServerId ?? input.project.remoteServerId ?? input.project.location.remoteServerId;
  const projectLocation = remoteServerId
    ? { ...input.project.location, remoteServerId }
    : input.project.location;
  const script = buildOllamaModelPullScript(tag, projectLocation.kind);
  const gate = createBeginMarkerGate(input.onOutput);
  let settled = false;
  let cancelRequested = false;
  let startSucceeded = false;
  let detach: () => void = () => undefined;
  let cancelPromise: Promise<void> | undefined;

  const startPromise = startShellWithCurrentSettings({
    shellId,
    projectLocation,
    startInHome: true,
    ...(projectLocation.kind === "windows" ? { windowsShellRuntime: "powershell" as const } : {}),
  }).then(
    () => {
      startSucceeded = true;
    },
    (error: unknown) => {
      finish({
        status: "failed",
        exitCode: -1,
        error: error instanceof Error ? error.message : String(error),
      });
    },
  );

  async function closeOwnedShell(): Promise<void> {
    await startPromise;
    if (!startSucceeded) return;
    disposeRoutedShellSession(shellId);
    await readBridge().closeThread({ threadId: shellId });
  }

  function finish(completion: OllamaModelPullCompletion) {
    if (settled) return;
    settled = true;
    detach();
    input.onComplete(completion);
    void closeOwnedShell().catch(() => undefined);
  }

  detach = writeScriptToShellThenExitOnSuccess(
    shellId,
    script,
    projectLocation.kind,
    () => undefined,
    undefined,
    remoteServerId,
    {
      onOutput: (output) => gate.output(output),
      onReset: () => {
        gate.reset();
        input.onOutputReset?.();
      },
      onCommandCompletion: (exitCode, source) => {
        if (cancelRequested) return;
        if (source === "marker" && exitCode === 0) {
          finish({ status: "success" });
        } else {
          finish({ status: "failed", exitCode });
        }
      },
    },
  );

  return {
    shellId,
    cancel: () => {
      if (settled) return Promise.resolve();
      if (cancelPromise) return cancelPromise;
      cancelRequested = true;
      detach();
      cancelPromise = closeOwnedShell().catch((error: unknown) => {
        cancelPromise = undefined;
        throw error;
      });
      return cancelPromise;
    },
  };
}

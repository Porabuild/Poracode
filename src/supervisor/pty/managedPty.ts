import type { ProjectLocation } from "@/shared/contracts";

/** Local PTY surface shared by every executor-backed terminal. */
export interface IDisposable {
  dispose(): void;
}

export interface IExitEvent {
  /** Normal exit code, or 128+signal when the child died by signal. */
  exitCode: number;
  signal?: number;
}

export type IEvent<T> = (listener: (event: T) => unknown) => IDisposable;

export interface IPtyForkOptions {
  name?: string;
  cols?: number;
  rows?: number;
  cwd?: string;
  env?: { [key: string]: string | undefined };
  encoding?: string | null;
  handleFlowControl?: boolean;
  flowControlPause?: string;
  flowControlResume?: string;
  uid?: number;
  gid?: number;
}

export interface IWindowsPtyForkOptions extends IPtyForkOptions {
  useConpty?: boolean;
  useConptyDll?: boolean;
  conptyInheritCursor?: boolean;
}

export interface IPty {
  readonly pid: number;
  readonly cols: number;
  readonly rows: number;
  readonly process: string;
  handleFlowControl: boolean;
  readonly onData: IEvent<string>;
  readonly onExit: IEvent<IExitEvent>;
  resize(columns: number, rows: number, pixelSize?: { width: number; height: number }): void;
  clear(): void;
  write(data: string | Buffer): void;
  kill(signal?: string): void;
  pause(): void;
  resume(): void;
}

export interface ControlledPtyExecution {
  readonly operationId: string;
  readonly operationSeq: number;
  readonly executionGenerationId: string;
  readonly leaseId: string;
  readonly scopeKey: string;
}

export type TerminalPtyFactory = (
  command: string,
  args: string[],
  options: IWindowsPtyForkOptions,
  location: ProjectLocation,
  controlled: boolean,
  execution?: ControlledPtyExecution,
) => IPty;

export interface ManagedPtyCustody {
  readonly closed: Promise<void>;
  readonly exitConfirmed: boolean;
  readonly executorAdmission?: {
    readonly ready: Promise<void>;
    evidence(): { pid: number; creationTicks: string; jobName: string };
    retirementOutcome?(): "not-admitted" | "not-attempted" | "retired" | undefined;
  };
  close(): Promise<void>;
}

const custody = new WeakMap<IPty, ManagedPtyCustody>();

export function registerManagedPty(pty: IPty, owner: ManagedPtyCustody): void {
  custody.set(pty, owner);
}

export function managedPtyCustody(pty: IPty): ManagedPtyCustody | undefined {
  return custody.get(pty);
}

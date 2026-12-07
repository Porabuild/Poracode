import type { IPty, IWindowsPtyForkOptions } from "node-pty";
import type { ProjectLocation } from "@/shared/contracts";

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

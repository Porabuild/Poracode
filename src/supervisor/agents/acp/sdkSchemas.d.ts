declare module "@agentclientprotocol/sdk/unstable/zod" {
  import type * as acp from "@agentclientprotocol/sdk/unstable";
  import type { ZodType } from "zod";

  export const zRequestPermissionRequest: ZodType<acp.RequestPermissionRequest>;
  export const zWriteTextFileRequest: ZodType<acp.WriteTextFileRequest>;
  export const zReadTextFileRequest: ZodType<acp.ReadTextFileRequest>;
  export const zCreateTerminalRequest: ZodType<acp.CreateTerminalRequest>;
  export const zTerminalOutputRequest: ZodType<acp.TerminalOutputRequest>;
  export const zReleaseTerminalRequest: ZodType<acp.ReleaseTerminalRequest>;
  export const zWaitForTerminalExitRequest: ZodType<acp.WaitForTerminalExitRequest>;
  export const zKillTerminalRequest: ZodType<acp.KillTerminalRequest>;
  export const zCreateElicitationRequest: ZodType<acp.CreateElicitationRequest>;
  export const zSessionNotification: ZodType<acp.SessionNotification>;
  export const zCompleteElicitationNotification: ZodType<acp.CompleteElicitationNotification>;
}

import * as acp from "@agentclientprotocol/sdk/unstable";
import type { AnyMessage, JsonRpcId, Stream } from "@agentclientprotocol/sdk/unstable";
import { dispatchAcpClientNotification, dispatchAcpClientRequest } from "./clientHandlers";

export { DELIVERED_SESSION_UPDATE_KINDS } from "./clientHandlers";

/** The handler surface Poracode implements for an agent (the SDK 1.x Client interface). */
export interface AcpClientHandlers {
  requestPermission(
    params: acp.RequestPermissionRequest,
    signal?: AbortSignal,
  ): acp.MaybePromise<acp.RequestPermissionResponse>;
  sessionUpdate(params: acp.SessionNotification): acp.MaybePromise<void>;
  writeTextFile?(
    params: acp.WriteTextFileRequest,
    signal?: AbortSignal,
  ): acp.MaybePromise<acp.WriteTextFileResponse | void>;
  readTextFile?(
    params: acp.ReadTextFileRequest,
    signal?: AbortSignal,
  ): acp.MaybePromise<acp.ReadTextFileResponse>;
  createTerminal?(
    params: acp.CreateTerminalRequest,
    signal?: AbortSignal,
  ): acp.MaybePromise<acp.CreateTerminalResponse>;
  terminalOutput?(
    params: acp.TerminalOutputRequest,
    signal?: AbortSignal,
  ): acp.MaybePromise<acp.TerminalOutputResponse>;
  releaseTerminal?(
    params: acp.ReleaseTerminalRequest,
    signal?: AbortSignal,
  ): acp.MaybePromise<acp.ReleaseTerminalResponse | void>;
  waitForTerminalExit?(
    params: acp.WaitForTerminalExitRequest,
    signal?: AbortSignal,
  ): acp.MaybePromise<acp.WaitForTerminalExitResponse>;
  killTerminal?(
    params: acp.KillTerminalRequest,
    signal?: AbortSignal,
  ): acp.MaybePromise<acp.KillTerminalResponse | void>;
  createElicitation?(
    params: acp.CreateElicitationRequest,
    signal?: AbortSignal,
  ): acp.MaybePromise<acp.CreateElicitationResponse>;
  completeElicitation?(params: acp.CompleteElicitationNotification): acp.MaybePromise<void>;
  extMethod?(
    method: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
  ): acp.MaybePromise<Record<string, unknown>>;
  extNotification?(method: string, params: Record<string, unknown>): acp.MaybePromise<void>;
}

/** The agent-facing side: calls Poracode makes on a connected agent. */
export interface AcpClientConnection {
  initialize(params: acp.InitializeRequest): Promise<acp.InitializeResponse>;
  newSession(params: acp.NewSessionRequest): Promise<acp.NewSessionResponse>;
  loadSession(params: acp.LoadSessionRequest): Promise<acp.LoadSessionResponse>;
  deleteSession(params: acp.DeleteSessionRequest): Promise<acp.DeleteSessionResponse>;
  resumeSession(params: acp.ResumeSessionRequest): Promise<acp.ResumeSessionResponse>;
  closeSession(params: acp.CloseSessionRequest): Promise<acp.CloseSessionResponse>;
  setSessionMode(params: acp.SetSessionModeRequest): Promise<acp.SetSessionModeResponse>;
  setSessionConfigOption(
    params: acp.SetSessionConfigOptionRequest,
  ): Promise<acp.SetSessionConfigOptionResponse>;
  authenticate(params: acp.AuthenticateRequest): Promise<acp.AuthenticateResponse>;
  logout(params: acp.LogoutRequest): Promise<acp.LogoutResponse>;
  prompt(params: acp.PromptRequest): Promise<acp.PromptResponse>;
  cancel(params: acp.CancelNotification): Promise<void>;
  extMethod(method: string, params: Record<string, unknown>): Promise<Record<string, unknown>>;
  extNotification(method: string, params: Record<string, unknown>): Promise<void>;
  /** 1.x escape hatch: a raw request by wire method name. */
  request<Response = unknown, Params = unknown>(method: string, params?: Params): Promise<Response>;
  readonly signal: AbortSignal;
  readonly closed: Promise<void>;
}

interface JsonRpcNotification {
  readonly jsonrpc: "2.0";
  readonly method: string;
  readonly params?: unknown;
}

interface JsonRpcResponse {
  readonly jsonrpc: "2.0";
  readonly id: JsonRpcId;
  readonly result?: unknown;
  readonly error?: { readonly code: number; readonly message: string; readonly data?: unknown };
}

function observed<T>(promise: Promise<T>): Promise<T> {
  void promise.catch(() => undefined);
  return promise;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isJsonRpcId(value: unknown): value is JsonRpcId {
  return (
    value === null ||
    typeof value === "string" ||
    (typeof value === "number" && Number.isFinite(value))
  );
}

function requestError(error: unknown): acp.RequestError {
  if (error instanceof acp.RequestError) return error;
  const candidate = error as { message?: unknown; name?: unknown } | null;
  const details =
    error instanceof Error
      ? error.message
      : typeof candidate?.message === "string"
        ? candidate.message
        : undefined;
  if (details) {
    try {
      return acp.RequestError.internalError(JSON.parse(details));
    } catch {
      return acp.RequestError.internalError({ details });
    }
  }
  return acp.RequestError.internalError({});
}

function responseError(error: unknown): JsonRpcResponse["error"] {
  const normalized = requestError(error);
  return {
    code: normalized.code,
    message: normalized.message,
    ...(normalized.data === undefined ? {} : { data: normalized.data }),
  };
}

function errorFromResponse(error: NonNullable<JsonRpcResponse["error"]>): acp.RequestError {
  return new acp.RequestError(error.code, error.message, error.data);
}

function emptyObjectResponse<Response>(
  response: Response | void,
): Response | Record<string, never> {
  return (response ?? {}) as Response | Record<string, never>;
}

function nextTask(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

const MAX_PENDING_RESPONSES = 4_096;
const MAX_INCOMING_REQUESTS = 1_024;

/** Connect Poracode's client side to an agent over an ACP message stream. */
export function connectAcpClient(stream: Stream, handlers: AcpClientHandlers): AcpClientConnection {
  let nextRequestId = 0;
  let writeQueue = Promise.resolve();
  let shutdownError: Error | undefined;
  const abortController = new AbortController();
  const pendingResponses = new Map<
    JsonRpcId,
    { method: string; resolve(value: unknown): void; reject(error: unknown): void }
  >();
  const incomingRequests = new Map<JsonRpcId, AbortController>();
  const reader = stream.readable.getReader();
  const closed = new Promise<void>((resolve) => {
    abortController.signal.addEventListener("abort", () => resolve(), { once: true });
  });

  const closedReason = () => shutdownError ?? new Error("ACP connection closed");

  const shutdown = (error?: unknown) => {
    if (abortController.signal.aborted) return;
    shutdownError = error instanceof Error ? error : new Error("ACP connection closed");
    abortController.abort(shutdownError);
    for (const pending of pendingResponses.values()) pending.reject(shutdownError);
    pendingResponses.clear();
    for (const request of incomingRequests.values()) request.abort(shutdownError);
    incomingRequests.clear();
    void reader.cancel(shutdownError).catch(() => undefined);
  };

  const sendMessage = (message: AnyMessage): Promise<void> => {
    if (abortController.signal.aborted) return Promise.reject(closedReason());
    writeQueue = writeQueue
      .then(async () => {
        if (abortController.signal.aborted) throw closedReason();
        const writer = stream.writable.getWriter();
        try {
          await writer.write(message);
        } finally {
          writer.releaseLock();
        }
      })
      .catch((error: unknown) => {
        shutdown(error);
        throw error;
      });
    return writeQueue;
  };

  const sendRequest = <Response = unknown, Params = unknown>(
    method: string,
    params?: Params,
    mapResponse?: (value: unknown) => unknown,
  ): Promise<Response> => {
    if (abortController.signal.aborted) return observed(Promise.reject(closedReason()));
    if (pendingResponses.size >= MAX_PENDING_RESPONSES) {
      return observed(
        Promise.reject(
          acp.RequestError.internalError({
            message: "Too many pending ACP requests",
          }),
        ),
      );
    }
    const id = nextRequestId++;
    const response = new Promise<Response>((resolve, reject) => {
      pendingResponses.set(id, {
        method,
        resolve: (value) => {
          try {
            resolve((mapResponse ? mapResponse(value) : value) as Response);
          } catch (error) {
            reject(error);
          }
        },
        reject,
      });
    });
    void sendMessage({ jsonrpc: "2.0", id, method, params } as AnyMessage).catch(
      (error: unknown) => {
        const pending = pendingResponses.get(id);
        if (!pending) return;
        pendingResponses.delete(id);
        pending.reject(error);
      },
    );
    return observed(response);
  };

  const sendNotification = (method: string, params?: unknown): Promise<void> =>
    sendMessage({ jsonrpc: "2.0", method, params } as JsonRpcNotification as AnyMessage);

  const sendProtocolError = (error: acp.RequestError): void => {
    void sendMessage({
      jsonrpc: "2.0",
      id: null,
      error: responseError(error),
    } as AnyMessage).catch(() => undefined);
  };

  const handleResponse = (message: Record<string, unknown>): void => {
    if (!isJsonRpcId(message.id)) {
      console.error("Invalid ACP response");
      return;
    }
    const pending = pendingResponses.get(message.id);
    if (!pending) {
      console.error("Got response to unknown request");
      return;
    }
    pendingResponses.delete(message.id);
    const hasResult = Object.hasOwn(message, "result");
    const hasError = Object.hasOwn(message, "error");
    if (message.jsonrpc !== "2.0" || hasResult === hasError) {
      pending.reject(acp.RequestError.invalidRequest(message));
    } else if (hasResult) {
      pending.resolve(message.result);
    } else if (
      isRecord(message.error) &&
      typeof message.error.code === "number" &&
      Number.isInteger(message.error.code) &&
      typeof message.error.message === "string"
    ) {
      if (
        message.error.code === -32002 &&
        (pending.method === acp.methods.agent.session.close ||
          pending.method === acp.methods.agent.session.delete)
      ) {
        pending.resolve({});
      } else {
        pending.reject(errorFromResponse(message.error as NonNullable<JsonRpcResponse["error"]>));
      }
    } else {
      pending.reject(acp.RequestError.invalidRequest(message));
    }
  };

  const handleRequest = (message: Record<string, unknown>): void => {
    const id = message.id as JsonRpcId;
    if (incomingRequests.has(id)) {
      void sendMessage({
        jsonrpc: "2.0",
        id,
        error: responseError(acp.RequestError.invalidRequest(undefined, "Duplicate request id")),
      } as AnyMessage).catch(() => undefined);
      return;
    }
    if (incomingRequests.size >= MAX_INCOMING_REQUESTS) {
      void sendMessage({
        jsonrpc: "2.0",
        id,
        error: responseError(
          acp.RequestError.internalError({
            message: "Too many active ACP requests",
          }),
        ),
      } as AnyMessage).catch(() => undefined);
      return;
    }
    const requestController = new AbortController();
    incomingRequests.set(id, requestController);
    void dispatchAcpClientRequest(
      message.method as string,
      message.params,
      handlers,
      requestController.signal,
    )
      .then((result) => sendMessage({ jsonrpc: "2.0", id, result: result ?? null } as AnyMessage))
      .catch((error: unknown) =>
        sendMessage({
          jsonrpc: "2.0",
          id,
          error: responseError(
            requestController.signal.aborted
              ? acp.RequestError.requestCancelled({ requestId: id })
              : error,
          ),
        } as AnyMessage),
      )
      .catch(() => undefined)
      .finally(() => {
        if (incomingRequests.get(id) === requestController) incomingRequests.delete(id);
      });
  };

  const handleNotification = (message: Record<string, unknown>): void => {
    if (message.method === acp.methods.protocol.cancelRequest) {
      const params = message.params;
      if (isRecord(params) && isJsonRpcId(params.requestId)) {
        incomingRequests
          .get(params.requestId)
          ?.abort(acp.RequestError.requestCancelled({ requestId: params.requestId }));
      }
      return;
    }
    void dispatchAcpClientNotification(message.method as string, message.params, handlers).catch(
      (error: unknown) => {
        const normalized = requestError(error);
        console.error("Error handling ACP notification", { code: normalized.code });
      },
    );
  };

  const receiveMessage = (message: unknown): void => {
    if (Array.isArray(message)) {
      sendProtocolError(
        acp.RequestError.invalidRequest(undefined, "JSON-RPC batches are not supported"),
      );
      return;
    }
    if (!isRecord(message)) {
      console.error("Invalid message", { type: message === null ? "null" : typeof message });
      return;
    }
    if (typeof message.method === "string") {
      if (message.jsonrpc !== "2.0") {
        sendProtocolError(acp.RequestError.invalidRequest(message));
      } else if (Object.hasOwn(message, "id")) {
        if (isJsonRpcId(message.id)) handleRequest(message);
        else sendProtocolError(acp.RequestError.invalidRequest(message));
      } else {
        handleNotification(message);
      }
      return;
    }
    if (Object.hasOwn(message, "id")) {
      handleResponse(message);
      return;
    }
    sendProtocolError(acp.RequestError.invalidRequest(message));
  };

  const receive = async () => {
    let error: unknown;
    try {
      while (!abortController.signal.aborted) {
        const next = await reader.read();
        if (abortController.signal.aborted || next.done) break;
        receiveMessage(next.value);
        await nextTask();
      }
    } catch (cause) {
      error = cause;
    } finally {
      reader.releaseLock();
      shutdown(error);
    }
  };
  void receive();

  return {
    initialize: (params) =>
      sendRequest<acp.InitializeResponse>(acp.methods.agent.initialize, params),
    authenticate: (params) =>
      sendRequest<acp.AuthenticateResponse>(acp.methods.agent.authenticate, params, (value) =>
        emptyObjectResponse(value as acp.AuthenticateResponse),
      ),
    logout: (params) =>
      sendRequest<acp.LogoutResponse>(acp.methods.agent.logout, params, (value) =>
        emptyObjectResponse(value as acp.LogoutResponse),
      ),
    newSession: (params) =>
      sendRequest<acp.NewSessionResponse>(acp.methods.agent.session.new, params),
    loadSession: (params) =>
      sendRequest<acp.LoadSessionResponse>(acp.methods.agent.session.load, params, (value) =>
        emptyObjectResponse(value as acp.LoadSessionResponse),
      ),
    resumeSession: (params) =>
      sendRequest<acp.ResumeSessionResponse>(acp.methods.agent.session.resume, params),
    closeSession: (params) =>
      sendRequest<acp.CloseSessionResponse>(acp.methods.agent.session.close, params, (value) =>
        emptyObjectResponse(value as acp.CloseSessionResponse),
      ),
    deleteSession: (params) =>
      sendRequest<acp.DeleteSessionResponse>(acp.methods.agent.session.delete, params, (value) =>
        emptyObjectResponse(value as acp.DeleteSessionResponse),
      ),
    setSessionMode: (params) =>
      sendRequest<acp.SetSessionModeResponse>(acp.methods.agent.session.setMode, params, (value) =>
        emptyObjectResponse(value as acp.SetSessionModeResponse),
      ),
    setSessionConfigOption: (params) =>
      sendRequest<acp.SetSessionConfigOptionResponse>(
        acp.methods.agent.session.setConfigOption,
        params,
      ),
    prompt: (params) => sendRequest<acp.PromptResponse>(acp.methods.agent.session.prompt, params),
    cancel: (params) => sendNotification(acp.methods.agent.session.cancel, params),
    extMethod: (method, params) => sendRequest<Record<string, unknown>>(method, params),
    extNotification: (method, params) => sendNotification(method, params),
    request: <Response, Params>(method: string, params?: Params) =>
      sendRequest<Response, Params>(method, params),
    get closed() {
      return closed;
    },
    get signal() {
      return abortController.signal;
    },
  };
}

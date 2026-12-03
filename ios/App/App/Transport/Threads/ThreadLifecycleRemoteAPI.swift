import Foundation

struct ThreadLifecycleHTTPRequest: Sendable {
  let method: String
  let path: String
  let body: Data
  let headers: [String: String]
  var timeout: TimeInterval? = nil
}

enum ThreadLifecycleRawHTTPError: Error, Equatable, Sendable {
  case http(statusCode: Int, code: String)
  case transport
}

let threadRuntimeSelectionUnsupportedCode = "thread_runtime_selection_unsupported"

protocol ThreadLifecycleRawHTTPExecuting: Sendable {
  func supportsThreadRuntimeSelection() async throws -> Bool
  func executeThreadLifecycleRequest(_ request: ThreadLifecycleHTTPRequest) async throws -> Data
}

enum ThreadLifecycleTransportError: Error, Equatable, Sendable {
  case invalidRequest
  case http(statusCode: Int, code: String)
  case ambiguousOutcome
}

protocol ThreadLifecycleRemoteAPI: Sendable {
  func remoteStartExistingThread(
    _ request: ThreadStartExistingRequest,
    commandID: String
  ) async throws -> String

  func remoteRunThreadCommand(
    threadID: String,
    command: ThreadRemoteCommand,
    commandID: String?
  ) async throws
}

struct GeneratedThreadLifecycleRemoteAPI: ThreadLifecycleRemoteAPI, Sendable {
  private let http: any ThreadLifecycleRawHTTPExecuting

  init(http: any ThreadLifecycleRawHTTPExecuting) {
    self.http = http
  }

  func remoteStartExistingThread(
    _ request: ThreadStartExistingRequest,
    commandID: String
  ) async throws -> String {
    guard !commandID.isEmpty else {
      throw ThreadLifecycleTransportError.invalidRequest
    }
    let prepared = try prepare {
      try GeneratedRemoteV3Contract.threadStartExistingRequest(
        request, commandID: commandID)
    }
    let response = try await dispatch(prepared, timeout: 600)
    do {
      let threadID = try GeneratedRemoteV3Contract.threadStartExistingResponse(response, selectsRuntime: prepared.selectsRuntime)
      guard request.providerSwitch == nil || threadID == request.threadID else {
        throw ThreadLifecycleTransportError.ambiguousOutcome
      }
      return threadID
    } catch is CancellationError {
      throw CancellationError()
    } catch {
      throw ThreadLifecycleTransportError.ambiguousOutcome
    }
  }

  func remoteRunThreadCommand(
    threadID: String,
    command: ThreadRemoteCommand,
    commandID: String?
  ) async throws {
    guard command.permitsCommandID == (commandID != nil), commandID?.isEmpty != true else {
      throw ThreadLifecycleTransportError.invalidRequest
    }
    let prepared = try prepare {
      try GeneratedRemoteV3Contract.threadCommandRequest(
        threadID: threadID,
        command: command,
        commandID: commandID
      )
    }
    let timeout: TimeInterval?
    switch command {
    case .start:
      timeout = 600
    case .archive, .delete, .deleteWorktreeGroup:
      timeout = 300
    default:
      timeout = nil
    }
    let response = try await dispatch(prepared, timeout: timeout)
    do {
      try GeneratedRemoteV3Contract.validateThreadCommandResponse(response, selectsRuntime: prepared.selectsRuntime)
    } catch is CancellationError {
      throw CancellationError()
    } catch {
      throw ThreadLifecycleTransportError.ambiguousOutcome
    }
  }

  private func prepare(
    _ operation: () throws -> ThreadLifecyclePreparedRequest
  ) throws -> ThreadLifecyclePreparedRequest {
    do {
      return try operation()
    } catch is CancellationError {
      throw CancellationError()
    } catch {
      throw ThreadLifecycleTransportError.invalidRequest
    }
  }

  private func dispatch(
    _ prepared: ThreadLifecyclePreparedRequest, timeout: TimeInterval? = nil
  ) async throws -> Data {
    try Task.checkCancellation()
    if prepared.selectsRuntime {
      do {
        guard try await http.supportsThreadRuntimeSelection() else {
          throw ThreadLifecycleTransportError.http(statusCode: 409, code: threadRuntimeSelectionUnsupportedCode)
        }
      } catch is CancellationError {
        throw CancellationError()
      } catch {
        throw ThreadLifecycleTransportError.http(statusCode: 409, code: threadRuntimeSelectionUnsupportedCode)
      }
    }
    do {
      return try await http.executeThreadLifecycleRequest(
        ThreadLifecycleHTTPRequest(
          method: prepared.method,
          path: prepared.path,
          body: prepared.body,
          headers: prepared.headers,
          timeout: timeout
        ))
    } catch is CancellationError {
      throw CancellationError()
    } catch ThreadLifecycleRawHTTPError.transport {
      throw ThreadLifecycleTransportError.ambiguousOutcome
    } catch let ThreadLifecycleRawHTTPError.http(statusCode, code) {
      let failureCode = prepared.selectsRuntime && statusCode == 404 && code != "thread_not_found" && code != "project_not_found"
        ? threadRuntimeSelectionUnsupportedCode : code
      throw ThreadLifecycleTransportError.http(statusCode: statusCode, code: failureCode)
    } catch {
      throw ThreadLifecycleTransportError.ambiguousOutcome
    }
  }
}

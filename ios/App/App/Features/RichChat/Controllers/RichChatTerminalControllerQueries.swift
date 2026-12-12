import Foundation

/// Terminal device-query handling split out of `RichChatTerminalController` to
/// keep that file under the source-size budget. See `TerminalQueryResponder`.
extension RichChatTerminalController {
  /// Routes a cursor frame's payload to the query responder: live `output`
  /// answers device-attribute/status queries, while `baseline` replay only
  /// advances the tracked cursor (mirroring `terminalQuerySuppression`).
  /// A baseline carrying `repliesFromCursor` splits at that absolute cursor
  /// (clamped to the frame): the historical prefix replays silently and the
  /// never-streamed suffix is answered as live output.
  func offerCursorFrameToQueryResponder(_ frame: TerminalCursorFrame) {
    switch frame.kind {
    case .baseline:
      guard let repliesFromCursor = frame.repliesFromCursor else {
        queryResponder.offerBaseline(frame.data)
        return
      }
      let offset = min(
        max(Int(repliesFromCursor - frame.fromCursor), 0), frame.data.utf16.count)
      let scalars = frame.data.unicodeScalars
      let utf16 = frame.data.utf16
      var idx = utf16.index(utf16.startIndex, offsetBy: offset)
      if String.Index(idx, within: scalars) == nil {
        // Offset is inside a surrogate pair: round up past the low surrogate.
        idx = utf16.index(after: idx)
      }
      guard let scalarIdx = String.Index(idx, within: scalars) else {
        queryResponder.offerBaseline(frame.data)
        return
      }
      queryResponder.offerBaseline(String(scalars[..<scalarIdx]))
      queryResponder.offerLive(String(scalars[scalarIdx...]))
    case .output: queryResponder.offerLive(frame.data)
    }
  }

  func resetQueryResponder() {
    queryResponder.reset()
  }

  func scheduleFreshBaseline(
    terminalID: String,
    target: RichChatThreadTarget
  ) {
    let owner = currentRevision
    resyncTask.launch { [weak self] in
      do {
        try await Task.sleep(for: .milliseconds(250))
        try Task.checkCancellation()
      } catch { return }
      guard let self, self.owns(target: target, revision: owner),
        self.state.terminalID == terminalID
      else { return }
      await self.watch(terminalID: terminalID)
    }
  }
}

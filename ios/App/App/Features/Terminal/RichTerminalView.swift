import SwiftUI
import UIKit

@MainActor
final class RichTerminalInputDraftCache {
  static let shared = RichTerminalInputDraftCache()
  private struct Entry {
    var text: String
    var generation: String?
  }
  private var drafts: [String: Entry] = [:]
  private var order: [String] = []
  private let maxEntries = 64

  func draft(for terminalID: String) -> String { drafts[terminalID]?.text ?? "" }

  func generation(for terminalID: String) -> String? { drafts[terminalID]?.generation }

  func set(_ value: String, for terminalID: String, generation: String? = nil) {
    if value.isEmpty {
      drafts.removeValue(forKey: terminalID)
      order.removeAll { $0 == terminalID }
    } else {
      let existingGen = drafts[terminalID]?.generation
      drafts[terminalID] = Entry(text: value, generation: generation ?? existingGen)
      order.removeAll { $0 == terminalID }
      order.append(terminalID)
      while order.count > maxEntries {
        let evicted = order.removeFirst()
        drafts.removeValue(forKey: evicted)
      }
    }
  }

  /// Updates the tracked generation for an active draft and returns `true` when
  /// the draft should be cleared because a new PTY generation replaced an older one.
  func handleGenerationChange(
    for terminalID: String,
    previous: String?,
    current: String?
  ) -> Bool {
    guard let current else { return false }
    if let previous, previous != current {
      set("", for: terminalID)
      return true
    }
    if var entry = drafts[terminalID] {
      if let recorded = entry.generation, recorded != current {
        set("", for: terminalID)
        return true
      }
      entry.generation = current
      drafts[terminalID] = entry
    }
    return false
  }
}

struct RichTerminalView: View {
  let controller: RichChatTerminalController
  let terminalID: String
  let canOperate: Bool
  @Environment(\.poracodeTheme) private var theme
  @Environment(\.colorScheme) private var colorScheme
  @Environment(\.poracodeAccent) private var accent

  private var palette: PoracodeThemeVariant { theme.variant(for: colorScheme) }
  private var terminalBackground: Color { palette.background }

  @State private var input = ""
  @State private var inputFocused = false
  @State private var requestedFocus: Bool? = nil
  @State private var viewportSize: TerminalViewportSize?
  @State private var resizeTask: Task<Void, Never>?
  @State private var showsCloseConfirmation = false
  @AppStorage private var storedTextSize: Int
  @AppStorage(TerminalFontPreference.storageKey) private var storedFontName = TerminalFontPreference.storedName()
  @ScaledMetric(relativeTo: .body) private var dynamicTypeScale: CGFloat = 1
  @State private var outputBounds: CGSize = .zero

  init(
    controller: RichChatTerminalController,
    terminalID: String,
    canOperate: Bool,
    textSizeRole: PoracodeTerminalTextSizeRole = .agent
  ) {
    self.controller = controller
    self.terminalID = terminalID
    self.canOperate = canOperate
    _input = State(initialValue: RichTerminalInputDraftCache.shared.draft(for: terminalID))
    _storedTextSize = AppStorage(
      wrappedValue: textSizeRole.initialValue(),
      textSizeRole.storageKey
    )
  }

  var body: some View {
    let font = TerminalFontPreference.font(named: storedFontName, pointSize: terminalPointSize)
    VStack(spacing: 0) {
      statusBar
      Divider()
      ZStack {
        terminalBackground
        TerminalTextSurface(
          transcript: controller.state.cursor?.transcript ?? "",
          transcriptFromCursor: terminalTranscriptFromCursor,
          columnChanges: controller.state.cursor?.columnChanges ?? [],
          generationBoundaries: controller.state.cursor?.generationBoundaries ?? [],
          accessibilityLabel: TerminalStrings.output,
          font: font,
          onRawKeyInput: { value in
            guard acceptsRawKeyInput else { return }
            sendControl(value)
          }
        )
        if controller.state.cursor?.transcript.isEmpty != false &&
          controller.state.cursor?.generationBoundaries.isEmpty != false
        {
          Text(TerminalStrings.empty)
            .font(Font(font))
            .foregroundStyle(Color.poracodeSecondaryLabel)
            .allowsHitTesting(false)
        }
      }
      .onGeometryChange(for: CGSize.self) { $0.size } action: { size in
        outputBounds = size
        scheduleResize(for: size, font: font)
      }
      Divider()
      inputBar(font: font)
    }
    // Standalone terminal threads live inside RichChatResponsiveLayout/HomeView
    // which ignore the bottom keyboard safe area; always lift when focused.
    .poracodeAvoidKeyboard(isActive: inputFocused)
    .onChange(of: font) { scheduleResize(for: outputBounds, font: font) }
    .onChange(of: controller.state.lifecycle) { _, lifecycle in
      if lifecycle == .watching { scheduleResize(for: outputBounds, font: font, force: true) }
    }
    .onChange(of: input) { _, next in
      RichTerminalInputDraftCache.shared.set(
        next,
        for: terminalID,
        generation: controller.state.cursor?.generation
      )
    }
    .onChange(of: terminalID) { _, nextID in
      input = RichTerminalInputDraftCache.shared.draft(for: nextID)
    }
    .onChange(of: controller.state.cursor?.generation) { previous, current in
      if RichTerminalInputDraftCache.shared.handleGenerationChange(
        for: terminalID,
        previous: previous,
        current: current
      ) {
        input = ""
      }
    }
    .onChange(of: controller.state.streamBoundaryRevision) { _, _ in
      input = ""
      RichTerminalInputDraftCache.shared.set("", for: terminalID)
    }
    .background(terminalBackground.ignoresSafeArea())
    .confirmationDialog(
      TerminalStrings.closeTitle,
      isPresented: $showsCloseConfirmation,
      titleVisibility: .visible
    ) {
      Button(TerminalStrings.close, role: .destructive) {
        Task { await controller.close() }
      }
      Button(TerminalStrings.cancel, role: .cancel) {}
    } message: {
      Text(TerminalStrings.closeMessage)
    }
    .onDisappear {
      resizeTask?.cancel()
      resizeTask = nil
    }
  }

  private var statusBar: some View {
    HStack(spacing: 8) {
      if controller.state.lifecycle == .starting, controller.state.exit == nil {
        ProgressView().controlSize(.small)
      } else {
        Image(systemName: statusSymbol)
          .foregroundStyle(statusColor)
          .accessibilityHidden(true)
      }
      Text(
        TerminalStrings.status(
          controller.state.lifecycle,
          connection: controller.state.connectionState,
          exit: controller.state.exit
        )
      )
      .font(.caption.weight(.medium))
      .lineLimit(1)
      Spacer(minLength: 8)
      if controller.state.exit == nil,
        case .watchFailed(let retryable) = controller.state.lifecycle, retryable
      {
        Button {
          Task { await controller.watch(terminalID: terminalID) }
        } label: {
          Image(systemName: "arrow.clockwise")
            .font(.subheadline)
            .foregroundStyle(.secondary)
            .frame(minWidth: 44, minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .tint(.secondary)
        .accessibilityLabel(TerminalStrings.reconnect)
      }
      Button {
        showsCloseConfirmation = true
      } label: {
        Image(systemName: "xmark.circle")
          .font(.subheadline)
          .foregroundStyle(.secondary)
          .frame(minWidth: 44, minHeight: 44)
          .contentShape(Rectangle())
      }
      .buttonStyle(.plain)
      .tint(.secondary)
      .disabled(!canOperate || controller.state.operation != nil)
      .accessibilityLabel(TerminalStrings.close)
    }
    .padding(.leading, 12)
    .padding(.trailing, 4)
    .foregroundStyle(.primary)
    .background(palette.surface)
  }

  private func inputBar(font: UIFont) -> some View {
    VStack(alignment: .leading, spacing: 6) {
      // "Read-only" names an access problem, so it is claimed only while the
      // transport is live. A lost host connection is an availability problem
      // the status line already reports ("Reconnecting…"), and the operate
      // grant is untouched by it.
      if availability == .readOnly {
        Label(TerminalStrings.readOnly, systemImage: "lock")
          .font(.caption)
          .foregroundStyle(.secondary)
      }
      HStack(alignment: .bottom, spacing: 8) {
        TerminalCommandField(
          text: $input,
          font: font,
          isDisabled: availability != .operable,
          accessibilityLabel: TerminalStrings.input,
          requestedFocus: requestedFocus,
          onFocusChanged: { focused in
            inputFocused = focused
            if requestedFocus == focused { requestedFocus = nil }
          },
          onSubmit: sendCommand
        )
        .overlay(alignment: .topLeading) {
          if input.isEmpty {
            Text(TerminalStrings.inputPlaceholder)
              .font(Font(font))
              .foregroundStyle(palette.fieldPlaceholder)
              .padding(.top, TerminalCommandFieldLayout.verticalInset)
              .allowsHitTesting(false)
          }
        }
        Button(action: sendCommand) {
          Image(systemName: "arrow.up")
            .font(.system(size: 13, weight: .semibold))
            .foregroundStyle(canSend ? Color.primary : Color.poracodeSecondaryLabel)
            .frame(width: 32, height: 32)
            .background(
              canSend ? accent.opacity(0.2) : Color.secondary.opacity(0.12),
              in: Circle()
            )
            .frame(width: 44, height: 44)
            .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(TerminalStrings.send)
        .accessibilityHint(TerminalStrings.sendHint)
        .accessibilityIdentifier("native-e2e.terminal.send")
        .disabled(!canSend)
      }
      TerminalKeyAccessory(
        isEnabled: canOperate && isLive && controller.state.operation == nil,
        send: sendControl,
        isKeyboardVisible: inputFocused,
        onToggleKeyboard: { requestedFocus = !inputFocused }
      )
    }
    .padding(.horizontal, 12)
    .padding(.top, 8)
    .padding(.bottom, 6)
    .background(palette.surface)
  }

  /// Absolute UTF-16 cursor offset where the retained transcript tail begins;
  /// width markers stay valid after the transcript is front-trimmed.
  private var terminalTranscriptFromCursor: Int64 {
    guard let cursor = controller.state.cursor else { return 0 }
    return cursor.toCursor - Int64(cursor.transcript.utf16.count)
  }

  private var canSend: Bool {
    canOperate && isLive && !input.isEmpty && controller.state.operation == nil
  }

  private var terminalPointSize: CGFloat {
    CGFloat(PoracodeTerminalTextSize.resolve(storedTextSize)) * dynamicTypeScale
  }

  /// A host-reported exit ends input even while the socket is still attached.
  private var isLive: Bool {
    controller.state.lifecycle == .watching && controller.state.exit == nil
  }

  /// Access (scope granted) vs availability (host reachable and process live):
  /// only the former is described as read-only; the latter is left to the
  /// status line.
  private var availability: TerminalInputAvailability {
    TerminalInputAvailability.resolve(canOperate: canOperate, isLive: isLive)
  }

  /// Raw hardware-keyboard passthrough rides the same gate as the virtual
  /// key row: scope granted, process live, and no operation in flight.
  private var acceptsRawKeyInput: Bool {
    canOperate && isLive && controller.state.operation == nil
  }

  private var statusSymbol: String {
    if controller.state.exit != nil { return "stop.circle.fill" }
    switch controller.state.lifecycle {
    case .watching: return "checkmark.circle.fill"
    case .watchFailed: return "exclamationmark.triangle.fill"
    case .inactive, .starting: return "circle.dotted"
    }
  }

  private var statusColor: Color {
    if controller.state.exit != nil { return .secondary }
    switch controller.state.lifecycle {
    case .watching: return .green
    case .watchFailed: return .orange
    case .inactive, .starting: return .secondary
    }
  }

  private func sendCommand() {
    guard canSend else { return }
    let value = input + "\n"
    input = ""
    Task { await controller.write(value) }
  }

  private func sendControl(_ value: String) {
    guard canOperate, isLive, controller.state.operation == nil else { return }
    Task { await controller.write(value) }
  }

  private func scheduleResize(for bounds: CGSize, font: UIFont, force: Bool = false) {
    guard let next = TerminalViewportMetrics.size(for: bounds, font: font),
      force || next != viewportSize
    else {
      return
    }
    viewportSize = next
    resizeTask?.cancel()
    resizeTask = Task {
      do {
        if !force { try await Task.sleep(for: .milliseconds(180)) }
        try Task.checkCancellation()
      } catch { return }
      controller.resize(
        RichChatTerminalSize(columns: next.columns, rows: next.rows)
      )
    }
  }
}

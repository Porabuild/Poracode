import SwiftUI

enum ThreadLifecycleDestructivePresentation {
  static func title(_ intent: ThreadLifecycleDestructiveIntent?) -> String {
    switch intent {
    case .archive:
      ThreadLifecycleStrings.archiveConfirmation
    case .delete:
      ThreadLifecycleStrings.deleteConfirmation
    case .deleteWorktreeGroup:
      ThreadLifecycleStrings.deleteWorktreeConfirmation
    case nil:
      ThreadLifecycleStrings.actions
    }
  }

  /// What goes, and for a worktree with several repositories what would be lost.
  static func message(_ intent: ThreadLifecycleDestructiveIntent?) -> String? {
    guard case .deleteWorktreeGroup(_, _, _, let threadIDs, let findings)? = intent else { return nil }
    return [
      ThreadLifecycleStrings.deleteWorktreeMessage(threadCount: threadIDs.count),
      findings.flatMap(RepositoriesStrings.removal),
    ].compactMap { $0 }.joined(separator: "\n\n")
  }

  static func button(_ intent: ThreadLifecycleDestructiveIntent?) -> String {
    switch intent {
    case .archive:
      ThreadLifecycleStrings.archive
    case .delete, .deleteWorktreeGroup:
      ThreadLifecycleStrings.delete
    case nil:
      ThreadLifecycleStrings.cancel
    }
  }
}

private struct ThreadRenameSheetModifier: ViewModifier {
  @Binding var intent: ThreadRenameIntent?
  let submit: () -> Void

  func body(content: Content) -> some View {
    content.sheet(item: $intent) { request in
      NavigationStack {
        Form {
          TextField(
            ThreadLifecycleStrings.renamePrompt,
            text: Binding(
              get: { intent?.title ?? "" },
              set: { intent?.title = $0 }
            )
          )
          .submitLabel(.done)
          .onSubmit(commit)
          .accessibilityIdentifier("native-e2e.thread.rename.title")
        }
        .navigationTitle(ThreadLifecycleStrings.rename)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
          ToolbarItem(placement: .cancellationAction) {
            PoracodeToolbarIconButton(
              title: ThreadLifecycleStrings.cancel,
              systemImage: "xmark",
              color: .primary
            ) { intent = nil }
          }
          ToolbarItem(placement: .confirmationAction) {
            Button(ThreadLifecycleStrings.rename, systemImage: "checkmark", action: commit)
              .disabled(!canRename)
              .accessibilityIdentifier("native-e2e.thread.rename.submit")
          }
        }
      }
      .nativeCommands(identity: "thread-rename:\(request.id)", blocksParentActions: true)
      .poracodeFormSheetSizing()
      .presentationDetents([.fraction(0.7), .large])
    }
  }

  private var canRename: Bool {
    intent?.title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false
  }

  private func commit() {
    if canRename { submit() }
  }
}

private struct ThreadLifecycleDestructiveConfirmationModifier: ViewModifier {
  @Bindable var controller: ThreadLifecycleController
  let confirm: (ThreadLifecycleDestructiveIntent) -> Void

  func body(content: Content) -> some View {
    content.alert(
      ThreadLifecycleDestructivePresentation.title(controller.pendingDestructiveIntent),
      isPresented: Binding(
        get: { controller.pendingDestructiveIntent != nil },
        set: { if !$0 { controller.cancelDestructiveIntent() } }
      )
    ) {
      Button(ThreadLifecycleDestructivePresentation.button(controller.pendingDestructiveIntent), role: .destructive) {
        guard let intent = controller.takePendingDestructiveIntent() else { return }
        confirm(intent)
      }
      Button(ThreadLifecycleStrings.cancel, role: .cancel) {
        controller.cancelDestructiveIntent()
      }
    } message: {
      if let message = ThreadLifecycleDestructivePresentation.message(controller.pendingDestructiveIntent) {
        Text(message)
      }
    }
  }
}

private struct ThreadLifecycleFailureAlertModifier: ViewModifier {
  @Binding var message: String?
  let clear: () -> Void

  func body(content: Content) -> some View {
    content.alert(
      ThreadLifecycleStrings.actionFailed,
      isPresented: Binding(
        get: { message != nil },
        set: { if !$0 { clear() } }
      )
    ) {
      Button(ThreadLifecycleStrings.cancel, role: .cancel, action: clear)
    } message: {
      Text(message ?? "")
    }
  }
}

extension View {
  func threadRenameSheet(
    intent: Binding<ThreadRenameIntent?>,
    submit: @escaping () -> Void
  ) -> some View {
    modifier(ThreadRenameSheetModifier(intent: intent, submit: submit))
  }

  func threadLifecycleDestructiveConfirmation(
    controller: ThreadLifecycleController,
    confirm: @escaping (ThreadLifecycleDestructiveIntent) -> Void
  ) -> some View {
    modifier(
      ThreadLifecycleDestructiveConfirmationModifier(
        controller: controller,
        confirm: confirm
      )
    )
  }

  func threadLifecycleFailureAlert(
    message: Binding<String?>,
    clear: @escaping () -> Void
  ) -> some View {
    modifier(ThreadLifecycleFailureAlertModifier(message: message, clear: clear))
  }
}

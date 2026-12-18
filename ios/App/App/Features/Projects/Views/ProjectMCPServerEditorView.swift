import Observation
import SwiftUI
import UIKit

@Observable
final class MCPServerEditSession<Lease>: Identifiable {
  let id = UUID()
  let lease: Lease
  let server: ProjectMCPServer?
  var draft: ProjectMCPServerDraft

  init(lease: Lease, server: ProjectMCPServer? = nil) {
    self.lease = lease
    self.server = server
    draft = server.map(ProjectMCPServerDraft.init(server:)) ?? .init()
  }
}

struct ProjectMCPServerEditor<Lease>: View {
  @Environment(\.dismiss) private var dismiss
  @Bindable var session: MCPServerEditSession<Lease>
  let existingNames: Set<String>
  let onSave: (ProjectMCPServer) -> Void

  @FocusState private var isTimeoutFocused: Bool
  @State private var validationError: ProjectMCPDraftError?

  var body: some View {
    Form {
      Section {
        TextField(ProjectManagementStrings.name, text: $session.draft.name)
          .accessibilityIdentifier("native-e2e.mcp-editor.name")
          .textInputAutocapitalization(.never)
          .autocorrectionDisabled()
        Toggle(ProjectSettingsStrings.mcpEnabled, isOn: $session.draft.enabled)
          .accessibilityIdentifier("native-e2e.mcp-editor.enabled")
          .poracodeSwitchStyle()
        Picker(ProjectSettingsStrings.mcpTransport, selection: $session.draft.transportKind) {
          ForEach(ProjectMCPTransportKind.allCases) { kind in
            Text(kind.label).tag(kind)
          }
        }
        .accessibilityIdentifier("native-e2e.mcp-editor.transport")
        TextField(ProjectSettingsStrings.mcpTimeout, text: $session.draft.timeoutText)
          .keyboardType(.numberPad)
          .focused($isTimeoutFocused)
      }

      if session.draft.transportKind == .stdio {
        Section {
          TextField(ProjectSettingsStrings.mcpCommand, text: $session.draft.command)
            .font(.body.monospaced())
            .textInputAutocapitalization(.never)
            .autocorrectionDisabled()
          TextField(
            ProjectSettingsStrings.mcpArguments, text: $session.draft.argumentsText, axis: .vertical
          )
          .lineLimit(2...5)
          .font(.body.monospaced())
          .textInputAutocapitalization(.never)
          .autocorrectionDisabled()
          TextField(ProjectSettingsStrings.mcpWorkingDirectory, text: $session.draft.workingDirectory)
            .font(.body.monospaced())
            .textInputAutocapitalization(.never)
            .autocorrectionDisabled()
        }
        Section(ProjectSettingsStrings.mcpEnvironment) {
          multilineEditor(
            text: $session.draft.environmentText,
            label: ProjectSettingsStrings.mcpEnvironment
          )
        }
      } else {
        Section {
          TextField(ProjectSettingsStrings.mcpURL, text: $session.draft.url)
            .accessibilityIdentifier("native-e2e.mcp-editor.url")
            .keyboardType(.URL)
            .textInputAutocapitalization(.never)
            .autocorrectionDisabled()
        }
        Section(ProjectSettingsStrings.mcpHeaders) {
          multilineEditor(text: $session.draft.headersText, label: ProjectSettingsStrings.mcpHeaders)
        }
      }

      Section {
        TextField(
          ProjectSettingsStrings.mcpDescription, text: $session.draft.descriptionText, axis: .vertical
        )
        .lineLimit(2...5)
      }

      if let validationError {
        Section {
          Label(
            ProjectSettingsStrings.mcpError(validationError),
            systemImage: "exclamationmark.triangle"
          )
          .foregroundStyle(.red)
        }
      }
    }
    .poracodeGroupedListTheme()
    .poracodeReadableListMargins(760)
    .scrollDismissesKeyboard(.interactively)
    .navigationTitle(
      session.server == nil ? ProjectSettingsStrings.addMCPServer : ProjectSettingsStrings.editMCPServer
    )
    .navigationBarTitleDisplayMode(.inline)
    .toolbar {
      ToolbarItemGroup(placement: .keyboard) {
        Spacer()
        Button(StateViewStrings.done) {
          isTimeoutFocused = false
          UIApplication.shared.sendAction(
            #selector(UIResponder.resignFirstResponder),
            to: nil,
            from: nil,
            for: nil
          )
        }
      }
      ToolbarItem(placement: .cancellationAction) {
        Button(ProjectManagementStrings.cancel, systemImage: "xmark") { dismiss() }
          .accessibilityIdentifier("native-e2e.mcp-editor.cancel")
      }
      ToolbarItem(placement: .confirmationAction) {
        Button(ProjectManagementStrings.save, systemImage: "checkmark") { save() }
          .accessibilityIdentifier("native-e2e.mcp-editor.save")
      }
    }
    .tint(.primary)
  }

  private func multilineEditor(text: Binding<String>, label: String) -> some View {
    TextEditor(text: text)
      .font(.body.monospaced())
      .frame(minHeight: 88)
      .textInputAutocapitalization(.never)
      .autocorrectionDisabled()
      .accessibilityLabel(label)
  }

  private func save() {
    do {
      let value = try session.draft.server(
        existingNames: existingNames,
        previousName: session.server?.name
      )
      validationError = nil
      onSave(value)
    } catch let error {
      validationError = error
    }
  }
}

extension ProjectMCPTransportKind {
  fileprivate var label: String {
    switch self {
    case .stdio: "stdio"
    case .http: "HTTP"
    case .sse: "SSE"
    }
  }
}

extension ProjectMCPTransport {
  var kindLabel: String {
    switch self {
    case .stdio: "STDIO"
    case .http: "HTTP"
    case .sse: "SSE"
    }
  }

  var summary: String {
    switch self {
    case .stdio(let command, let args, _, let cwd):
      ([command] + args + (cwd.map { ["·", $0] } ?? [])).joined(separator: " ")
    case .http(let url, _), .sse(let url, _):
      url
    }
  }
}

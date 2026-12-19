import SwiftUI

struct HomeWorkspacePicker: View {
  let workspaces: [HomeWorkspace]
  @Binding var selection: String
  var manage: (() -> Void)? = nil

  private var isAllSelected: Bool {
    selection == HomeWorkspacePreferences.allWorkspacesID
  }

  private var activeWorkspace: HomeWorkspace? {
    guard !isAllSelected else { return nil }
    return workspaces.first(where: { $0.id == selection }) ?? workspaces.first
  }

  var body: some View {
    if workspaces.count == 2 {
      Button {
        let next = activeWorkspace?.id == workspaces[0].id ? workspaces[1] : workspaces[0]
        selection = next.id
      } label: {
        pillLabel(
          title: activeWorkspace?.name ?? HomeStrings.unfiled,
          systemImage: activeWorkspace?.systemImage ?? "square.grid.2x2",
          trailingImage: "arrow.left.arrow.right"
        )
      }
      .buttonStyle(.plain)
      .tint(.secondary)
      .accessibilityLabel(HomeStrings.switchWorkspace)
      .accessibilityValue(activeWorkspace?.name ?? HomeStrings.unfiled)
      .accessibilityIdentifier("native-e2e.sidebar.workspaces")
    } else if workspaces.count > 2 {
      Menu {
        Button { selection = HomeWorkspacePreferences.allWorkspacesID } label: {
          Label(HomeStrings.unfiled, systemImage: isAllSelected ? "checkmark" : "square.grid.2x2")
        }
        ForEach(workspaces) { workspace in
          Button { selection = workspace.id } label: {
            Label(
              workspace.name,
              systemImage: workspace.id == activeWorkspace?.id ? "checkmark" : workspace.systemImage
            )
          }
        }
      } label: {
        pillLabel(
          title: activeWorkspace?.name ?? HomeStrings.unfiled,
          systemImage: activeWorkspace?.systemImage ?? "square.grid.2x2",
          trailingImage: "chevron.up.chevron.down"
        )
      }
      .buttonStyle(.plain)
      .tint(.secondary)
      .accessibilityLabel(HomeStrings.switchWorkspace)
      .accessibilityValue(activeWorkspace?.name ?? HomeStrings.unfiled)
      .accessibilityIdentifier("native-e2e.sidebar.workspaces")
    }
  }

  private func pillLabel(title: String, systemImage: String, trailingImage: String) -> some View {
    HStack(spacing: 8) {
      Image(systemName: systemImage).foregroundStyle(.secondary)
      Text(title).font(.footnote.weight(.medium)).lineLimit(1)
      Spacer(minLength: 4)
      Image(systemName: trailingImage)
        .font(.caption2.weight(.semibold))
        .foregroundStyle(.secondary)
    }
    .padding(.horizontal, 12)
    .frame(minHeight: 44)
    .contentShape(Capsule())
    .poracodeGlassBackground(in: Capsule(), interactive: true)
  }
}

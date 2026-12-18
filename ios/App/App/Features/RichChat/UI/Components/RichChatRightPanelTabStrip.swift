import SwiftUI

enum RichChatRightPanelTab: String, CaseIterable, Identifiable, Hashable {
  case info
  case files
  case git
  case terminal
  case browser
  case notes
  case ports
  case sideChat

  var id: String { rawValue }

  var title: String {
    switch self {
    case .info: HomeStrings.threadInfo
    case .files: ProjectWorkspaceStrings.files
    case .git: ProjectWorkspaceStrings.git
    case .terminal: TerminalStrings.title
    case .browser: BrowserMirrorStrings.title
    case .notes: ProjectManagementStrings.notes
    case .ports: PortForwardingStrings.title
    case .sideChat: SideChatStrings.title
    }
  }

  var systemImage: String {
    switch self {
    case .info: "info.circle"
    case .files: "folder"
    case .git: "arrow.triangle.branch"
    case .terminal: "terminal"
    case .browser: "globe"
    case .notes: "note.text"
    case .ports: "network"
    case .sideChat: "bubble.left.and.bubble.right"
    }
  }
}

enum RichChatPanelTabLayout {
  static func split(
    _ tabs: [RichChatRightPanelTab], width: CGFloat, reservesExpand: Bool
  ) -> (inline: [RichChatRightPanelTab], overflow: [RichChatRightPanelTab]) {
    let reservedExpand: CGFloat = reservesExpand ? 52 : 0
    let usableWidth = max(100, width - 24 - 12 - reservedExpand)
    let slotWidth: CGFloat = 44
    let slotSpacing: CGFloat = 2
    let capacity = max(2, Int(floor((usableWidth + slotSpacing) / (slotWidth + slotSpacing))))
    guard tabs.count > capacity else { return (tabs, []) }
    let inlineCapacity = max(2, Int(floor((usableWidth - slotWidth) / (slotWidth + slotSpacing))))
    return (Array(tabs.prefix(inlineCapacity)), Array(tabs.dropFirst(inlineCapacity)))
  }
}

/// Bottom glass switcher bar for the inspector column, split into inline tabs,
/// an overflow menu, and an optional expand button.
struct RichChatRightPanelTabStrip: View {
  let availableTabs: [RichChatRightPanelTab]
  let panelWidth: CGFloat
  @Binding var activeTab: RichChatRightPanelTab
  let expandAction: (() -> Void)?

  @Environment(\.colorScheme) private var colorScheme
  @Namespace private var tabSelectionNamespace

  private var tabSplit: (inline: [RichChatRightPanelTab], overflow: [RichChatRightPanelTab]) {
    RichChatPanelTabLayout.split(
      availableTabs, width: panelWidth, reservesExpand: expandAction != nil
    )
  }

  var body: some View {
    let split = tabSplit
    let overflowIsSelected = split.overflow.contains(activeTab)
    // Keep glass morph spacing smaller than the HStack resting gap (8pt) so
    // the strip and expand circle stay cleanly separated at rest.
    PoracodeGlassGroup(spacing: 4) {
      HStack(spacing: 8) {
        PoracodePanelControlStrip {
          ForEach(split.inline) { tab in
            tabButton(tab)
          }
          if !split.overflow.isEmpty {
            overflowMenu(tabs: split.overflow, isSelected: overflowIsSelected)
          }
        }
        .accessibilityElement(children: .contain)
        .accessibilityLabel(HomeStrings.inspectorPanels)

        if let expandAction {
          PoracodeCircleButton(size: 30, action: expandAction) {
            Image(systemName: "arrow.up.left.and.arrow.down.right")
              .font(.caption.weight(.semibold))
          }
          .accessibilityLabel(HomeStrings.expandPanel)
          .accessibilityIdentifier("native-e2e.inspector.expand")
        }
      }
    }
    .padding(.horizontal, 12)
    .frame(width: panelWidth)
    .padding(.top, 4)
    .padding(.bottom, 8)
  }

  @ViewBuilder
  private func tabButton(_ tab: RichChatRightPanelTab) -> some View {
    let isSelected = activeTab == tab
    Button {
      selectTab(tab)
    } label: {
      Image(systemName: tab.systemImage)
        .font(.subheadline.weight(isSelected ? .semibold : .regular))
        .foregroundStyle(isSelected ? Color.primary : Color.poracodeSecondaryLabel)
        .frame(minWidth: 44, maxWidth: .infinity, minHeight: 44)
        .background {
          if isSelected {
            Capsule()
              .fill(Color.primary.opacity(colorScheme == .dark ? 0.16 : 0.10))
              .matchedGeometryEffect(
                id: "rich-chat-right-panel-tab-selection",
                in: tabSelectionNamespace
              )
          }
        }
        .contentShape(Capsule())
    }
    .buttonStyle(.plain)
    .accessibilityLabel(tab.title)
    .accessibilityIdentifier("native-e2e.inspector.tab.\(tab.rawValue)")
    .accessibilityAddTraits(isSelected ? .isSelected : AccessibilityTraits())
  }

  private func overflowMenu(tabs: [RichChatRightPanelTab], isSelected: Bool) -> some View {
    Menu {
      ForEach(tabs) { tab in
        Button {
          selectTab(tab)
        } label: {
          if activeTab == tab {
            Label(tab.title, systemImage: "checkmark")
          } else {
            Label(tab.title, systemImage: tab.systemImage)
          }
        }
      }
    } label: {
      Image(systemName: isSelected ? activeTab.systemImage : "ellipsis")
        .font(.subheadline.weight(isSelected ? .semibold : .regular))
        .foregroundStyle(isSelected ? Color.primary : Color.poracodeSecondaryLabel)
        .frame(minWidth: 44, maxWidth: .infinity, minHeight: 44)
        .background {
          if isSelected {
            Capsule()
              .fill(Color.primary.opacity(colorScheme == .dark ? 0.16 : 0.10))
              .matchedGeometryEffect(
                id: "rich-chat-right-panel-tab-selection",
                in: tabSelectionNamespace
              )
          }
        }
        .contentShape(Capsule())
    }
    .buttonStyle(.plain)
    .accessibilityLabel(HomeStrings.more)
    .accessibilityValue(isSelected ? activeTab.title : "")
    .accessibilityAddTraits(isSelected ? .isSelected : AccessibilityTraits())
    .accessibilityIdentifier("native-e2e.inspector.tab.more")
  }

  private func selectTab(_ tab: RichChatRightPanelTab) {
    withAnimation(.snappy(duration: 0.22)) {
      activeTab = tab
    }
  }
}

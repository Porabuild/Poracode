import SwiftUI

/// Adaptive host switcher. Secrets never appear in the UI.
struct HostSwitcherView: View {
    @Bindable var session: AppSession
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass
    @State private var pendingRemoval: HostRecord?
    @State private var pendingRename: HostRecord?
    @State private var renameDraft = ""
    @State private var showAddHost = false
    @State private var destination: HostDestination?

    var body: some View {
        Group {
            if isRegularWidth {
                regularLayout
            } else {
                compactLayout
            }
        }
        .navigationTitle(HostStrings.switcherTitle)
        #if os(iOS)
        .navigationBarTitleDisplayMode(.inline)
        #endif
        .sheet(isPresented: $showAddHost) {
            AddHostSheet(session: session)
                .poracodeFormSheetSizing()
        }
        .navigationDestination(item: $destination) { destination in
            HostDestinationView(session: session, destination: destination)
        }
        .confirmationDialog(
            pendingRemoval.map { HostStrings.removeConfirmTitle($0.label) } ?? HostStrings.removeHost,
            isPresented: Binding(
                get: { pendingRemoval != nil },
                set: { if !$0 { pendingRemoval = nil } }
            ),
            titleVisibility: .visible
        ) {
            Button(HostStrings.removeConfirmAction, role: .destructive) {
                if let host = pendingRemoval {
                    Task { await session.removeHost(host.connectionId) }
                }
                pendingRemoval = nil
            }
            Button(HostStrings.cancel, role: .cancel) {
                pendingRemoval = nil
            }
        } message: {
            Text(HostStrings.removeConfirmMessage)
        }
        .alert(
            ThreadLifecycleStrings.rename,
            isPresented: Binding(
                get: { pendingRename != nil },
                set: { if !$0 { pendingRename = nil } }
            )
        ) {
            TextField(HostStrings.renamePrompt, text: $renameDraft)
            Button(ThreadLifecycleStrings.rename) {
                guard let host = pendingRename else { return }
                let label = renameDraft.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !label.isEmpty else { return }
                Task { await session.renameHost(host.connectionId, label: label) }
                pendingRename = nil
            }
            Button(HostStrings.cancel, role: .cancel) {
                pendingRename = nil
            }
        }
    }

    private var isRegularWidth: Bool {
        horizontalSizeClass == .regular
    }

    @ViewBuilder
    private var compactLayout: some View {
        let list = List {
            hostSection(showsEmptyAction: false)
        }
        .poracodeGroupedListTheme()
        .poracodeReadableListMargins(720)
        // A lone bottom-bar item centers on iOS 26; add/create belongs lower trailing.
        // The availability check stays at view level so ToolbarSpacer never reaches
        // the toolbar builder's type on older iOS versions.
        if #available(iOS 26.0, *) {
            list.toolbar {
                ToolbarSpacer(.flexible, placement: .bottomBar)
                addHostToolbarItem
            }
        } else {
            list.toolbar {
                ToolbarItem(placement: .bottomBar) { Spacer() }
                addHostToolbarItem
            }
        }
    }

    private var addHostToolbarItem: some ToolbarContent {
        ToolbarItem(placement: .bottomBar) {
            Button(HostStrings.addHost, systemImage: "plus") {
                showAddHost = true
            }
            .accessibilityLabel(HostStrings.addHostAccessibility)
            .accessibilityIdentifier("native-e2e.connections.add")
        }
    }

    private var regularLayout: some View {
        List {
            hostSection(showsEmptyAction: true)
            addSection
        }
        .poracodeGroupedListTheme()
        .poracodeReadableListMargins(720)
    }

    @ViewBuilder
    private func hostSection(showsEmptyAction: Bool) -> some View {
        if session.hosts.isEmpty {
            EmptyStateView(
                title: HostStrings.emptyTitle,
                systemImage: "desktopcomputer",
                description: HostStrings.emptyDescription,
                actionTitle: showsEmptyAction ? HostStrings.addHost : nil,
                action: showsEmptyAction ? { showAddHost = true } : nil
            )
            .listRowBackground(Color.clear)
        } else {
            Section {
                ForEach(session.hosts) { host in
                    hostRow(host)
                }
            } header: {
                Text(HostStrings.pairedConnections(session.hosts.count))
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .textCase(nil)
            }
        }
    }

    private var addSection: some View {
        Section {
            Button {
                showAddHost = true
            } label: {
                Label(HostStrings.addHost, systemImage: "plus")
                    .foregroundStyle(.primary)
            }
            .tint(.primary)
            .accessibilityLabel(HostStrings.addHostAccessibility)
            .accessibilityIdentifier("native-e2e.connections.add")
        }
    }

    private func hostRow(_ host: HostRecord) -> some View {
        let selected = session.selectedConnectionId == host.connectionId
        let status = HostConnectionStatus(
            session.state.hostSocketStates[host.connectionId]
                ?? (selected ? session.socketState : .idle)
        )
        return HStack(spacing: 0) {
            Button {
                guard !selected else { return }
                Task { await session.switchHost(host.connectionId) }
            } label: {
                hostRowContent(
                    host,
                    selected: selected,
                    status: status
                )
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("native-e2e.connection-row")
            .accessibilityLabel(
                HostStrings.hostAccessibility(
                    label: host.label,
                    selected: selected
                )
            )
            .accessibilityValue(status.label)
            .accessibilityAddTraits(selected ? .isSelected : [])
            .accessibilityHint(selected ? HostStrings.currentHost : HostStrings.switchAction)
        }
        .swipeActions(edge: .trailing, allowsFullSwipe: false) {
            Button(role: .destructive) {
                pendingRemoval = host
            } label: {
                Label(HostStrings.removeHost, systemImage: "trash")
            }
            .accessibilityLabel(HostStrings.removeHost)
        }
        .contextMenu {
            hostRowActions(host, selected: selected)
        }
        .accessibilityActions {
            hostRowActions(host, selected: selected)
        }
    }

    @ViewBuilder
    private func hostRowActions(_ host: HostRecord, selected: Bool) -> some View {
        Button(ProjectManagementStrings.title, systemImage: "folder") {
            destination = HostDestination(
                connectionID: host.connectionId,
                kind: .projects
            )
        }
        Button(SettingsUIStrings.desktopSettingsTitle, systemImage: "desktopcomputer") {
            destination = HostDestination(
                connectionID: host.connectionId,
                kind: .desktopSettings
            )
        }
        if host.hostCapabilities?.offersHostOwnedEnvironments == true {
            Button(EnvironmentStrings.hostRowEnvironments, systemImage: "server.rack") {
                destination = HostDestination(
                    connectionID: host.connectionId,
                    kind: .environments
                )
            }
        }
        Button(ThreadLifecycleStrings.rename, systemImage: "pencil") {
            beginRename(host)
        }
        if !selected {
            Button(HostStrings.switchAction, systemImage: "arrow.left.arrow.right") {
                Task { await session.switchHost(host.connectionId) }
            }
        }
        Button(HostStrings.removeHost, systemImage: "trash", role: .destructive) {
            pendingRemoval = host
        }
    }

    private func beginRename(_ host: HostRecord) {
        renameDraft = host.label
        pendingRename = host
    }

    /// Compact connection row shared with the mobile web / Android surfaces:
    /// icon, name, and a single muted status line (state · endpoint ·
    /// transport) with a leading status dot. Selection is a neutral check.
    private func hostRowContent(
        _ host: HostRecord,
        selected: Bool,
        status: HostConnectionStatus
    ) -> some View {
        HStack(spacing: 12) {
            hostGlyph(selected: selected)
            VStack(alignment: .leading, spacing: 3) {
                Text(host.label)
                    .font(.body.weight(selected ? .semibold : .regular))
                    .foregroundStyle(.primary)
                    .lineLimit(1)
                HStack(spacing: 6) {
                    Circle()
                        .fill(status.color)
                        .frame(width: 6, height: 6)
                        .accessibilityHidden(true)
                    Text(
                        HostStrings.statusLine(
                            state: status.label,
                            endpoint: HostStrings.endpointCaption(host.httpBaseURL),
                            transport: host.isDirectConnection
                                ? EnvironmentStrings.directModeBadge
                                : EnvironmentStrings.environmentModeBadge
                        )
                    )
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
                    .truncationMode(.tail)
                }
            }
            Spacer(minLength: 8)
            if selected {
                Image(systemName: "checkmark")
                    .font(.body.weight(.semibold))
                    .foregroundStyle(.secondary)
                    .accessibilityHidden(true)
            }
        }
        .padding(.vertical, 4)
        .contentShape(Rectangle())
    }

    private func hostGlyph(selected _: Bool) -> some View {
        Image(systemName: "desktopcomputer")
            .font(.title3)
            .foregroundStyle(.secondary)
            .frame(width: 36, height: 36)
            .modifier(HostGlyphBackground())
            .accessibilityHidden(true)
    }
}

enum HostConnectionStatus: Equatable {
    case online
    case connecting
    case offline

    init(_ state: RemoteWebSocketClient.ConnectionState) {
        switch state {
        case .online:
            self = .online
        case .connecting, .reconnecting:
            self = .connecting
        case .idle, .suspended, .failed:
            self = .offline
        }
    }

    var label: String {
        switch self {
        case .online: HostStrings.statusOnline
        case .connecting: HostStrings.statusConnecting
        case .offline: HostStrings.statusOffline
        }
    }

    var color: Color {
        switch self {
        case .online: .green
        case .connecting: .orange
        case .offline: .secondary
        }
    }
}

/// Toolbar control that presents the host switcher. Secrets never appear here.
struct HostSwitcherEntry: View {
    @Environment(\.colorScheme) private var colorScheme
    @Bindable var session: AppSession
    @State private var showSwitcher = false

    var body: some View {
        Button {
            showSwitcher = true
        } label: {
            Label {
                Text(session.profile?.label ?? HostStrings.switcherTitle)
            } icon: {
                Image.poracodeToolbarSymbol("desktopcomputer", colorScheme: colorScheme)
            }
        }
        .accessibilityLabel(HostStrings.switcherAccessibility)
        .accessibilityValue(session.profile?.label ?? HostStrings.switcherTitle)
        .sheet(isPresented: $showSwitcher) {
            PoracodeDismissibleSheet(dismissTitle: HostStrings.cancel, onDismiss: { showSwitcher = false }) {
                HostSwitcherView(session: session)
            }
        }
    }
}

private struct HostGlyphBackground: ViewModifier {
    func body(content: Content) -> some View {
        content
            .background(Color.primary.opacity(0.06), in: Circle())
    }
}

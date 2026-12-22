import Foundation
import SwiftUI

/// Bootstrap, stored-session connect, socket start, and scene-phase recovery.
@MainActor
struct LiveConnectionController {
    unowned let host: AppSession

    private let shellRefreshDebounceNs: UInt64 = 250_000_000

    func bootstrap() async {
        if host.state.bootstrapCompleted { return }
        guard !host.state.isBootstrapping else { return }
        host.state.isBootstrapping = true
        let began = host.state.operationOwner.begin(.bootstrap)
        defer { host.state.isBootstrapping = false }

        host.state.phase = .launching
        // Recovery + import must finish before any UI install or network.
        do {
            try await host.deps.hostCatalog.recover()
            let importOutcome = try await host.deps.hostCatalog.importLegacyIfNeeded()
            if importOutcome == .sourceInconsistent {
                throw HostCatalogError.missingCredential
            }
            let catalog = try await host.deps.hostCatalog.snapshot()
            host.applyCatalogSnapshot(catalog)
            if let selected = catalog.selected {
                // Preserved-pairing upgrade: safely decodable v9 bindings get
                // a verified upgrade (public descriptor + authenticated read
                // before any durable rebind). All other mismatches stay
                // terminal incompatible.
                if selected.protocolVersion != ProtocolConstants.remoteProtocolVersion {
                    guard PreservedPairingUpgrade.isEligibleStoredProtocol(
                        selected.protocolVersion
                    ) else {
                        host.state.profile = selected.asProfile()
                        host.state.bootstrapCompleted = true
                        host.state.phase = .protocolIncompatible
                        host.state.globalError =
                            "Stored host protocol is incompatible. Remove the desktop and pair again."
                        return
                    }
                    await attemptPreservedPairingUpgrade(
                        selected: selected,
                        generation: began.workGeneration,
                        ownerEpoch: began.epoch,
                        operationId: began.operationId
                    )
                    return
                }
                guard let token = try await host.deps.hostCatalog.token(
                    for: selected.connectionId
                ), !token.isEmpty else {
                    throw HostCatalogError.missingCredential
                }
                host.state.profile = selected.asProfile()
                host.state.accessToken = token
                guard host.state.operationOwner.isCurrent(began.epoch),
                      host.state.workGeneration == began.workGeneration
                else { return }
                await connectWithStoredSession(
                    generation: began.workGeneration,
                    ownerEpoch: began.epoch
                )
                guard host.state.operationOwner.isCurrent(began.epoch),
                      host.state.workGeneration == began.workGeneration
                else { return }
                host.state.bootstrapCompleted = true
                return
            }
            // Existing target, including empty, wins over leftover single-host source.
            host.state.bootstrapCompleted = true
            host.state.phase = .needsPairing
            return
        } catch {
            host.state.bootstrapCompleted = true
            host.state.phase = .localStoreInconsistent
            host.state.globalError =
                "Local credentials could not be read. Disconnect and pair again."
            return
        }

    }

    /// Verified upgrade for a safely decodable v9 preserved pairing.
    /// Delegates to the focused `PreservedPairingUpgradeController` (public
    /// descriptor + authenticated read before any durable rebind; ownership
    /// fenced before every mutation). See that file for boundary semantics:
    /// pre-commit failure/cancel/switch never writes — transport/cancel parks
    /// retryable (`bootstrapCompleted` false) for a foreground/relaunch
    /// bootstrap retry; post-commit durable bytes stay upgraded even when the
    /// install is abandoned.
    private func attemptPreservedPairingUpgrade(
        selected: HostRecord,
        generation gen: Int,
        ownerEpoch: Int,
        operationId: UInt64
    ) async {
        await PreservedPairingUpgradeController(host: host).run(
            selected: selected,
            generation: gen,
            ownerEpoch: ownerEpoch,
            operationId: operationId
        )
    }

    func handleScenePhase(_ phase: ScenePhase) {
        switch phase {
        case .background:
            // Synchronous gate close / generation bump before first await.
            host.state.liveLifecycle.noteEnteredBackground(
                sessionExpired: host.state.phase == .sessionExpired,
                resyncPending: host.state.resyncCoordinator.pending
                    || host.state.needsAuthoritativeRefresh
            )
            // Background between gap/resync-required and resync start: abandon gates.
            if host.state.resyncCoordinator.pending && !host.state.resyncCoordinator.inFlight {
                host.state.resyncCoordinator.reset()
                host.state.liveLifecycle.noteResyncRetryBlockedByBackground()
                host.state.needsAuthoritativeRefresh = true
            }
            // Ensure foreground restarts live session even when snapshot/connect was
            // cancelled before decideSocketStart could park pendingLiveStart.
            if host.state.api != nil,
               host.state.phase == .ready || host.state.phase == .connecting {
                _ = host.state.liveLifecycle.decideSocketStart()
            }
            host.sessionPool.noteBackgroundGate()
            host.workflowActivityStore?.pause()
            let cancelled = host.cancelBackgroundSensitiveTasks()
            host.state.pendingPairing = nil
            // Join every cancelled foreground network task, then stop every pooled socket.
            // Strong-capture the AppSession via a host method so unowned controller
            // structs cannot outlive the session and crash on resume.
            host.scheduleBackgroundSuspend(joining: cancelled)
        case .inactive:
            break
        case .active:
            // Drop any pending background teardown; its generation gate is the backstop.
            host.backgroundSuspendTask.cancelCurrent()
            let actions = host.state.liveLifecycle.noteForeground()
            host.workflowActivityStore?.resume()
            // Preserved-upgrade recovery: a precommit offline/cancel parks with
            // !bootstrapCompleted + connecting and no authority. Retry the
            // verified handshake through the existing bootstrap funnel; skip
            // the generic durable reconcile here, which would install the
            // unverified v9 binding without the environment/snapshot proof.
            // A background-stalled probe settling while foregrounded dispatches
            // its own retry after this bootstrap settles (see the upgrade
            // controller), so no poll or hot loop here. The pool gate is
            // released first in the same task so the retry's socket start is
            // not refused by the background gate.
            if !host.state.bootstrapCompleted {
                let gen = host.state.workGeneration
                let startLive = actions.startLiveSession
                Task { @MainActor [host] in
                    await host.sessionPool.handleForeground(
                        startLiveSession: startLive, workGeneration: gen)
                    await host.bootstrap()
                }
                break
            }
            // Non-cancellable durable mutations may have finished while backgrounded.
            Task { @MainActor [host] in
                await SessionDurableReconcile.reconcileLiveWithDurable(host: host)
            }
            let gen = host.state.workGeneration
            host.schedulePoolForegroundResume(
                startLiveSession: actions.startLiveSession,
                generation: gen
            )
            // Resume the bounded catalog from its retained cursors and re-arm
            // the periodic reconciliation pass.
            host.catalog.onForeground()
            if actions.rescheduleUnauthorizedRetry, host.state.phase == .sessionExpired {
                host.scheduleUnauthorizedRetry(generation: gen)
            }
            // Authoritative recovery when background abandoned resync or needs refresh.
            if actions.rescheduleResync
                || host.state.needsAuthoritativeRefresh
                || (
                    host.state.resyncCoordinator.pending
                        && !host.state.resyncCoordinator.inFlight
                        && !host.state.isResyncing
                )
            {
                host.state.needsAuthoritativeRefresh = false
                host.resync.scheduleRetry()
            }
        @unknown default:
            break
        }
    }

    func connectWithStoredSession(generation gen: Int, ownerEpoch: Int) async {
        guard host.state.operationOwner.isCurrent(ownerEpoch),
              host.state.workGeneration == gen
        else { return }
        guard let profile = host.state.profile, let accessToken = host.state.accessToken else {
            host.state.phase = .needsPairing
            return
        }
        let caps = ScopeCapabilities.from(scopes: profile.scopes)
        guard caps.canRead else {
            host.state.phase = .sessionExpired
            host.state.globalError =
                "This token cannot read the remote session. Pair again with session:read."
            return
        }
        if host.state.liveLifecycle.isInBackground {
            // Park — no environment/snapshot/socket while backgrounded.
            host.state.phase = .connecting
            host.state.socketState = .connecting
            TlsCertPinStore.register(
                endpoint: profile.httpBaseURL,
                fingerprint: profile.certFingerprint
            )
            host.state.api = host.deps.makeAPI(profile.httpBaseURL, accessToken)
            _ = host.state.liveLifecycle.decideSocketStart()
            return
        }
        host.state.phase = .connecting
        host.state.socketState = .connecting
        TlsCertPinStore.register(
            endpoint: profile.httpBaseURL,
            fingerprint: profile.certFingerprint
        )
        host.state.api = host.deps.makeAPI(profile.httpBaseURL, accessToken)
        var installToken: UInt64 = 0
        let task = Task { @MainActor in
            defer { host.bootstrapNetworkTask.clearIfCurrent(installToken) }
            do {
                // This handshake drives 401/compatibility phase handling and,
                // when it succeeds, records the host's capability
                // advertisement on the same client the socket and reads use so
                // the first upgrade can declare. A failed read is not an
                // answer: the socket then starts undeclared and the Online
                // descriptor reconciles through the authoritative barrier.
                let descriptor = try await host.state.api?.environment()
                if let descriptor {
                    await host.noteEnvironmentCapabilities(descriptor)
                }
                guard host.state.operationOwner.isCurrent(ownerEpoch),
                      host.state.workGeneration == gen
                else { return }
                // Browser-entry authority is owned by the reconnect funnel
                // (recordSocketState → fresh `.online` epoch), so a handshake
                // captured before the socket is online — or across a
                // backgrounded park that defers the first online — can never
                // retain authority.
                try Task.checkCancellation()
                await connectAndStart(generation: gen, ownerEpoch: ownerEpoch)
                guard host.state.operationOwner.isCurrent(ownerEpoch),
                      host.state.workGeneration == gen
                else { return }
                // Refresh the stored environment advertisement and service flags
                // independently so existing pairings discover newly available features.
                await host.refreshStoredHostCapabilities(
                    generation: gen,
                    ownerEpoch: ownerEpoch,
                    descriptor: descriptor
                )
            } catch is CancellationError {
                return
            } catch let error as RemoteClientError where error.isEnvironmentIdentityChanged {
                // Terminal on both connect paths: the proxied child no longer
                // matches the recorded identity. Never proceed to snapshot or
                // socket, never retry as a generic network error.
                guard host.state.operationOwner.isCurrent(ownerEpoch),
                      host.state.workGeneration == gen
                else { return }
                host.state.phase = .protocolIncompatible
                host.state.socketState = .idle
                host.state.globalError = error.localizedDescription
            } catch let error as RemoteClientError where error.isUnauthorized {
                guard host.state.operationOwner.isCurrent(ownerEpoch),
                      host.state.workGeneration == gen
                else { return }
                await host.handleAuthenticatedFailure(
                    error,
                    message: error.environmentRepairMessage ?? "Session expired. Pair again.",
                    generation: gen
                )
            } catch let error as RemoteClientError where error.isCompatibilityFailure {
                guard host.state.operationOwner.isCurrent(ownerEpoch),
                      host.state.workGeneration == gen
                else { return }
                host.state.phase = .protocolIncompatible
                host.state.globalError = error.localizedDescription
                host.state.socketState = .idle
            } catch {
                guard host.state.operationOwner.isCurrent(ownerEpoch),
                      host.state.workGeneration == gen
                else { return }
                if error is CancellationError { return }
                host.state.globalError = error.localizedDescription
                await connectAndStart(generation: gen, ownerEpoch: ownerEpoch)
            }
        }
        installToken = host.bootstrapNetworkTask.install(task)
        await task.value
    }

    func connectAndStart(generation gen: Int, ownerEpoch: Int? = nil) async {
        guard let api = host.state.api else { return }
        if let ownerEpoch {
            guard host.state.operationOwner.isCurrent(ownerEpoch),
                  gen == host.state.workGeneration
            else { return }
        } else {
            guard gen == host.state.workGeneration else { return }
        }
        guard host.state.phase != .protocolIncompatible,
              host.state.phase != .localStoreInconsistent
        else { return }
        guard host.state.canRead else {
            host.state.phase = .sessionExpired
            host.state.globalError = "This token cannot read the remote session."
            return
        }
        if host.state.liveLifecycle.isInBackground {
            _ = host.state.liveLifecycle.decideSocketStart()
            return
        }
        // Paths that arrive without current-epoch capability authority (host
        // switch, durable reconcile, retry after a failed read) fetch it once
        // through the shared funnel. Current-epoch authority — resolved or in
        // flight — short-circuits, so this is never a per-retry or per-action
        // request; a failed or cancelled read leaves the slot unknown
        // (absence is never inferred from a network error), and every fresh
        // socket `.online` is owned by the reconnect funnel in
        // AppSession.recordSocketState.
        if let connectionID = host.state.selectedConnectionId {
            host.refreshBrowserForwardAuthority(for: connectionID)
        }
        host.state.projectsLoadState = .loading
        let endpoint = await api.httpEndpoint
        // A fresh connection attempt always starts a new bounded walk
        // generation: no cursor, paint proof or pass survives it.
        host.catalog.beginAttempt()
        // Open the boundary buffer before the fetch so a frame delivered while the
        // snapshot is in flight is replayed into the committed state, not dropped.
        let captured = host.beginReplayInstall(apiEndpoint: endpoint)
        do {
            let fetchStatuses: @MainActor @Sendable () async -> SessionAgentStatuses? = {
                try? await AgentStatusHydration.fetch(api: api)
            }
            async let statuses = fetchStatuses()
            let boundedPage = try await host.catalog.fetchFirstPage()
            // The shell snapshot carries no agent statuses and the host's
            // bounded replay window may have already evicted the per-agent
            // history, so a fresh client fetches the authoritative base while
            // the install buffer is open: live frames buffered during either
            // fetch reapply on top of the base at commit and can never be
            // masked by it.
            let agentBase = await statuses
            try Task.checkCancellation()
            if let ownerEpoch {
                guard host.state.operationOwner.isCurrent(ownerEpoch),
                      gen == host.state.workGeneration
                else {
                    host.abortReplayInstall(captured)
                    return
                }
            } else {
                guard gen == host.state.workGeneration else {
                    host.abortReplayInstall(captured)
                    return
                }
            }
            let installed: Bool
            switch boundedPage {
            case nil:
                // No bounded surface at all (pre-B4 API): assembled legacy path.
                let snap = try await api.snapshot()
                try Task.checkCancellation()
                installed = await applyShellSnapshot(
                    snap,
                    captured: captured,
                    currentAPIEndpoint: endpoint,
                    agentBase: agentBase
                )
            case .legacy(let snap):
                // Absent echo on the first response: a genuine older host.
                // This full snapshot came from the same request, so no second
                // read is issued.
                installed = await applyShellSnapshot(
                    snap,
                    captured: captured,
                    currentAPIEndpoint: endpoint,
                    agentBase: agentBase
                )
                if installed { host.catalog.noteLegacyHost() }
            case .bounded(let page):
                installed = await applyBoundedShellPage(
                    page,
                    captured: captured,
                    currentAPIEndpoint: endpoint,
                    agentBase: agentBase
                )
            }
            guard installed else { return }
            host.state.phase = .ready
            await startWebSocket(api: api, generation: gen)
        } catch is CancellationError {
            // Cancellation is not a network failure: abandon, never retry here.
            host.abortReplayInstall(captured)
            return
        } catch let error as RemoteClientError where error.isEnvironmentIdentityChanged {
            // Snapshot-path identity refusal is terminal too: no socket start,
            // no generic retry.
            host.abortReplayInstall(captured)
            guard gen == host.state.workGeneration else { return }
            host.state.phase = .protocolIncompatible
            host.state.socketState = .idle
            host.state.globalError = error.localizedDescription
        } catch let error as RemoteClientError where error.isUnauthorized {
            host.abortReplayInstall(captured)
            guard gen == host.state.workGeneration else { return }
            await host.handleAuthenticatedFailure(
                error,
                message: "Session expired. Pair again.",
                generation: gen
            )
        } catch {
            host.abortReplayInstall(captured)
            guard gen == host.state.workGeneration else { return }
            if error is CancellationError { return }
            // WS7 P1-16: the 0 sentinel is only correct for a fresh bootstrap
            // (nothing installed yet). On a session-expired recovery the
            // retained snapshot/transcript already consumed the older
            // frames — resetting to 0 would replay them as duplicated
            // deltas onto live state.
            if host.state.snapshot == nil {
              host.state.lastSeenSeq = 0
              host.state.lastSeenEpoch = nil
            }
            host.state.projectsLoadState = .failed(error.localizedDescription)
            host.state.phase = .ready
            host.state.globalError = error.localizedDescription
            await startWebSocket(api: api, generation: gen)
        }
    }

    func startWebSocket(api: any SessionRemoteAPI, generation gen: Int) async {
        guard gen == host.state.workGeneration else { return }
        guard host.state.canRead else { return }
        switch host.state.liveLifecycle.decideSocketStart() {
        case .deferUntilForeground:
            return
        case .startNow:
            break
        }
        // The bounded shell page has already committed on every connect path
        // that reaches here, so a capable host's first upgrade declares the
        // catalog-change signal on the same connection the walk uses.
        await host.declareBoundedCatalogChangesIfReady()
        await host.sessionPool.startForCurrentHost(api: api, workGeneration: gen)
        guard gen == host.state.workGeneration, let socket = host.state.webSocket else { return }
        let socketID = ObjectIdentifier(socket as AnyObject)
        let desired = host.state.interestCoordinator.latestDesired
        let update = host.state.interestCoordinator.enqueue(
            threadIds: desired,
            socketObjectID: socketID
        )
        if host.state.interestCoordinator.shouldApply(update, activeSocketObjectID: socketID) {
            await socket.setThreadItemInterests(update.threadIds)
        }
        await flushGitStateInterests(generation: gen)
    }

    func refreshSnapshot() async {
        guard host.state.canRead else { return }
        // Bootstrap owns the authoritative snapshot while connecting. A Home/task
        // refresh racing it can supersede the replay install and prevent socket start.
        guard host.state.phase != .connecting else { return }
        guard let api = host.state.api else { return }
        let gen = host.state.workGeneration
        let endpoint = await api.httpEndpoint
        var installToken: UInt64 = 0
        let task = Task { @MainActor in
            defer { host.snapshotTask.clearIfCurrent(installToken) }
            // A refresh is an authoritative read: it restarts the bounded walk
            // generation so no pre-refresh page or gate reply can publish.
            host.catalog.beginAttempt()
            let captured = host.beginReplayInstall(apiEndpoint: endpoint)
            do {
                let boundedPage = try await host.catalog.fetchFirstPage()
                try Task.checkCancellation()
                guard gen == host.state.workGeneration else {
                    host.abortReplayInstall(captured)
                    return
                }
                let currentEndpoint: String?
                if let active = host.state.api {
                    currentEndpoint = await active.httpEndpoint
                } else {
                    currentEndpoint = nil
                }
                guard currentEndpoint == endpoint else {
                    host.abortReplayInstall(captured)
                    return
                }
                let installed: Bool
                switch boundedPage {
                case nil:
                    let snap = try await api.snapshot()
                    try Task.checkCancellation()
                    installed = await applyShellSnapshot(
                        snap,
                        captured: captured,
                        currentAPIEndpoint: currentEndpoint
                    )
                case .legacy(let snap):
                    installed = await applyShellSnapshot(
                        snap,
                        captured: captured,
                        currentAPIEndpoint: currentEndpoint
                    )
                    if installed { host.catalog.noteLegacyHost() }
                case .bounded(let page):
                    installed = await applyBoundedShellPage(
                        page,
                        captured: captured,
                        currentAPIEndpoint: currentEndpoint
                    )
                }
                guard installed else { return }
                guard gen == host.state.workGeneration else { return }
            } catch is CancellationError {
                host.abortReplayInstall(captured)
                return
            } catch let error as RemoteClientError where error.isEnvironmentIdentityChanged {
                host.abortReplayInstall(captured)
                guard !Task.isCancelled, gen == host.state.workGeneration else { return }
                host.state.phase = .protocolIncompatible
                host.state.socketState = .idle
                host.state.globalError = error.localizedDescription
            } catch let error as RemoteClientError {
                host.abortReplayInstall(captured)
                guard !Task.isCancelled, gen == host.state.workGeneration else { return }
                await host.handleAuthenticatedFailure(
                    error,
                    message: error.environmentRepairMessage ?? "Session expired. Pair again.",
                    generation: gen
                )
            } catch {
                host.abortReplayInstall(captured)
                guard !Task.isCancelled, gen == host.state.workGeneration else { return }
                host.state.globalError = error.localizedDescription
            }
        }
        installToken = host.snapshotTask.install(task)
        await task.value
    }

    func scheduleShellRefresh() {
        host.scheduleShellRefresh(delayNs: shellRefreshDebounceNs)
    }

    /// Transactional shell install: decode the additive Git fields first, re-check
    /// foreground / work generation / API + socket identity, then replace shell
    /// lists, replayed Git state, and (when allowed) the cursor in one commit.
    ///
    /// `agentBase` (bootstrap only) installs the authoritative agent-status
    /// base into the prepared replay *before* the boundary buffer applies, so
    /// buffered live events land on top of it.
    ///
    /// Returns false when nothing was installed — no partial state, no cursor move.
    @discardableResult
    func applyShellSnapshot(
        _ snap: RemoteShellSnapshot,
        captured: ReplayInstallIdentity,
        currentAPIEndpoint: String?,
        agentBase: SessionAgentStatuses? = nil
    ) async -> Bool {
        let coordinator = ShellInstallCoordinator(host: host)
        let prepared: PreparedReplayInstall
        do {
            prepared = try coordinator.prepare(shell: snap, policy: .replace)
        } catch {
            // Malformed additive field: reject the whole install.
            host.abortReplayInstall(captured)
            host.state.globalError = error.localizedDescription
            return false
        }
        // A shell refresh always advances the global cursor: the legacy
        // open-thread surface that used to hold it back is gone, and the
        // RichChat transcript tracks its own snapshot sequence.
        let advanceCursor = true
        guard
            let commit = coordinator.commit(
                prepared,
                shell: snap,
                captured: captured,
                currentAPIEndpoint: currentAPIEndpoint,
                advanceCursor: advanceCursor,
                agentBase: agentBase
            )
        else { return false }
        await coordinator.publish(commit, advanceCursor: advanceCursor)
        return true
    }

    /// B4 bounded page-1 install. The catalog controller owns the transactional
    /// install (same coordinator as the legacy path, page-sliced git-summary
    /// merge) plus the walk-generation open.
    @discardableResult
    func applyBoundedShellPage(
        _ page: RemoteBoundedShellPage,
        captured: ReplayInstallIdentity,
        currentAPIEndpoint: String?,
        agentBase: SessionAgentStatuses? = nil
    ) async -> Bool {
        await host.catalog.installFirstPage(
            page: page,
            captured: captured,
            currentAPIEndpoint: currentAPIEndpoint,
            agentBase: agentBase
        )
    }

    func threads(for projectId: String) -> [RemoteThread] {
        guard host.state.canRead else { return [] }
        return ThreadPresentationFilter.visibleThreads(
            from: host.state.snapshot?.threads ?? [],
            projectId: projectId
        )
        .sorted { lhs, rhs in
            if lhs.isStarred != rhs.isStarred { return lhs.isStarred && !rhs.isStarred }
            return lhs.updatedAt > rhs.updatedAt
        }
    }
}

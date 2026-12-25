import SwiftUI

struct RemoteIntegrationsResultsView: View {
  @Environment(\.dismiss) private var dismiss
  @Bindable var session: AppSession
  @Bindable var controller: RemoteIntegrationsAutomationsController
  let canOperate: Bool
  @State private var loadedQuery: [String]?

  var body: some View {
    NavigationStack {
      VStack(spacing: 0) {
        Picker(RemoteAutomationsStrings.results, selection: $controller.filter) {
          Text(RemoteAutomationsStrings.unread).tag("unread")
          Text(RemoteIntegrationsStrings.filterAll).tag("all")
          Text(RemoteAutomationsStrings.archived).tag("archived")
        }
        .pickerStyle(.segmented)
        .padding()
        .poracodeReadableWidth(740)
        content
      }
      .navigationTitle(RemoteAutomationsStrings.results)
      .navigationBarTitleDisplayMode(.inline)
      .searchable(text: $controller.search, prompt: RemoteAutomationsStrings.searchResults)
      .toolbar {
        ToolbarItem(placement: .cancellationAction) {
          Button(RemoteIntegrationsStrings.dismiss, systemImage: "xmark") { dismiss() }
        }
      }
      .refreshable { await controller.load() }
    }
    .tint(Color.primary)
    .task(id: [controller.filter, controller.search, String(session.scheduleRevision), String(controller.busy)]) {
      guard !controller.busy else { return }
      let query = [controller.filter, controller.search]
      do { try await Task.sleep(for: .milliseconds(250)) } catch { return }
      await controller.load(reset: loadedQuery != query, supersede: true)
      if !Task.isCancelled { loadedQuery = query }
    }
  }

  @ViewBuilder
  private var content: some View {
    switch controller.state {
    case .idle, .loading: RemoteIntegrationsLoadingView()
    case .failed(let failure):
      RemoteIntegrationsUnavailableView(failure: failure) { Task { await controller.load() } }
    case .loaded:
      List {
        if controller.runs.isEmpty {
          ContentUnavailableView(RemoteAutomationsStrings.noResults, systemImage: "tray")
            .listRowBackground(Color.clear)
        }
        ForEach(controller.runs) { run in
          NavigationLink {
            RemoteIntegrationsResultDetails(session: session, run: run, controller: controller, canOperate: canOperate)
          } label: {
            VStack(alignment: .leading, spacing: 5) {
              HStack {
                Text(controller.schedules.first(where: { $0.id == run.scheduleId })?.name ?? RemoteAutomationsStrings.result)
                  .font(.headline)
                if run.unread { Image(systemName: "circle.fill").font(.system(size: 7)).accessibilityLabel(RemoteAutomationsStrings.unread) }
                Spacer()
                Text(RemoteIntegrationsPresentation.scheduleRunStatus(run.status)).font(.caption).foregroundStyle(.secondary)
              }
              if let summary = run.displaySummary {
                Text(summary).lineLimit(3).font(.subheadline).privacySensitive()
              }
              Text(RemoteIntegrationsPresentation.formattedDate(run.startedAt) ?? run.startedAt)
                .font(.caption).foregroundStyle(.secondary)
            }
          }
          .swipeActions(allowsFullSwipe: false) {
            Button(run.archived ? RemoteAutomationsStrings.restore : RemoteAutomationsStrings.archive) {
              Task { await controller.mark(run, archived: !run.archived) }
            }.disabled(controller.busy || !canOperate)
            Button(run.unread ? RemoteAutomationsStrings.markRead : RemoteAutomationsStrings.markUnread) {
              Task { await controller.mark(run, unread: !run.unread) }
            }.disabled(controller.busy || !canOperate)
          }
          .poracodeRowActions {
            if canOperate {
              Button(
                run.unread ? RemoteAutomationsStrings.markRead : RemoteAutomationsStrings.markUnread,
                systemImage: run.unread ? "envelope.open" : "envelope.badge"
              ) {
                Task { await controller.mark(run, unread: !run.unread) }
              }
              .disabled(controller.busy)
              Button(
                run.archived ? RemoteAutomationsStrings.restore : RemoteAutomationsStrings.archive,
                systemImage: run.archived ? "arrow.uturn.backward" : "archivebox"
              ) {
                Task { await controller.mark(run, archived: !run.archived) }
              }
              .disabled(controller.busy)
            }
          }

        }
        if controller.hasMore {
          Button(RemoteAutomationsStrings.loadMore) { Task { await controller.load(more: true) } }
            .disabled(controller.busy)
        }
        if let failure = controller.mutationFailure {
          RemoteIntegrationsUnavailableView(failure: failure)
        }
      }
      .poracodeGroupedListTheme()
      .poracodeReadableListMargins(740)
    }
  }
}

struct RemoteIntegrationsResultDetails: View {
  @Bindable var session: AppSession
  let run: RemoteIntegrationsScheduleRun
  let controller: RemoteIntegrationsAutomationsController?
  var canOperate = false

  private var currentRun: RemoteIntegrationsScheduleRun {
    controller?.latestRunStates[run.id] ?? controller?.runs.first(where: { $0.id == run.id }) ?? run
  }

  var body: some View {
    let run = currentRun
    List {
      Section {
        LabeledContent(RemoteAutomationsStrings.status, value: RemoteIntegrationsPresentation.scheduleRunStatus(run.status))
        LabeledContent(RemoteAutomationsStrings.attempts, value: String(run.attempt))
        LabeledContent(RemoteAutomationsStrings.iteration, value: String(run.iteration))
        if run.hasError {
          Text(run.isShell ? RemoteAutomationsStrings.commandFailed : RemoteAutomationsStrings.safeError)
            .foregroundStyle(.red)
        }
        if let summary = run.displaySummary {
          if run.isShell {
            RemoteIntegrationsCommandOutput(text: summary)
          } else {
            Text(summary).privacySensitive()
          }
        } else if run.isShell, run.completedAt != nil {
          Text(RemoteAutomationsStrings.commandNoOutput).foregroundStyle(.secondary)
        }
        if let reason = run.stopReason, let label = RemoteAutomationsStrings.stopReason(reason) { Text(label).font(.footnote).foregroundStyle(.secondary) }
      }
      if let evaluation = run.result?["completionEvaluation"] {
        Section(RemoteAutomationsStrings.stopCondition) {
          if let condition = evaluation["condition"]?.stringValue { Text(condition).privacySensitive() }
          if let reason = evaluation["reason"]?.stringValue { Text(reason).privacySensitive() }
          if let confidence = evaluation["confidence"]?.scheduleNumber {
            LabeledContent(RemoteAutomationsStrings.confidence) { Text(confidence, format: .percent) }
          }
        }
      }
      let files = run.result?["changedFiles"]?.scheduleStrings ?? []
      if !files.isEmpty {
        Section(RemoteAutomationsStrings.changedFiles) { ForEach(files, id: \.self) { Text($0).font(.footnote.monospaced()).privacySensitive() } }
      }
      if let thread = session.richChatThread(id: run.threadId) {
        NavigationLink(RemoteAutomationsStrings.openConversation) {
          RichChatThreadView(session: session, threadID: thread.id, title: thread.title)
        }
      }
      if let controller, canOperate {
        if let failure = controller.mutationFailure {
          RemoteIntegrationsUnavailableView(failure: failure)
        }
        Section {
          if let schedule = controller.schedules.first(where: { $0.id == run.scheduleId }), schedule.lastStatus != .running && schedule.lastStatus != .waiting {
            Button(RemoteAutomationsStrings.runAgain) { Task { await controller.runAgain(schedule.id) } }
          }
          if run.canCancel { Button(RemoteAutomationsStrings.cancelRun, role: .destructive) { Task { await controller.cancel(run) } } }
          Button(run.unread ? RemoteAutomationsStrings.markRead : RemoteAutomationsStrings.markUnread) { Task { await controller.mark(run, unread: !run.unread) } }
          Button(run.archived ? RemoteAutomationsStrings.restore : RemoteAutomationsStrings.archive) { Task { await controller.mark(run, archived: !run.archived) } }
        }.disabled(controller.busy)
      }
    }
    .poracodeGroupedListTheme()
    .poracodeReadableListMargins(740)
    .navigationTitle(RemoteAutomationsStrings.result)
    .navigationBarTitleDisplayMode(.inline)
    .task(id: run.id) {
      if run.unread, canOperate, let controller { await controller.mark(run, unread: false) }
    }
    .task(id: session.scheduleRevision) {
      guard currentRun.canCancel, let controller else { return }
      do { try await Task.sleep(for: .milliseconds(100)) } catch { return }
      await controller.refreshRun(run)
    }
  }
}

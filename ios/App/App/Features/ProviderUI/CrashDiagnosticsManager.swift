import Foundation
import MetricKit
import SwiftUI
import UIKit

/// Scrubbed local-only crash diagnostic report following `docs/BACKLOG.md` policy:
/// keeps timestamps, app version/build, OS version, device model, categorical
/// exception/signal/termination fields, and binary image + offset frames; drops
/// messages, paths, host names, locale/region, and thread/session/user identifiers.
struct ScrubbedCrashReport: Codable, Identifiable, Equatable, Sendable {
  struct Frame: Codable, Equatable, Sendable {
    let binary: String
    let offset: UInt64
  }

  let id: String
  let timestampEpochMs: Int64
  let kind: String
  let appVersion: String
  let appBuild: String
  let osVersion: String
  let deviceModel: String
  let exceptionType: Int?
  let exceptionCode: Int?
  let signal: Int?
  let terminationReason: String?
  let frames: [Frame]
}

@MainActor
@Observable
final class CrashDiagnosticsStore: NSObject {
  static let shared = CrashDiagnosticsStore()
  nonisolated static let maxReports = 20
  nonisolated static let maxAgeDays = 30
  private static let enabledKey = "poracode.crash-diagnostics.enabled.v1"

  private(set) var reports: [ScrubbedCrashReport] = []
  var captureEnabled: Bool {
    didSet {
      UserDefaults.standard.set(captureEnabled, forKey: Self.enabledKey)
      if captureEnabled {
        registerSubscriberIfAllowed()
      } else {
        unregisterSubscriber()
        deleteAllReports()
      }
    }
  }

  private let directoryURL: URL
  @ObservationIgnored private var started = false
  @ObservationIgnored private var loadRevision: UInt64 = 0
  @ObservationIgnored private var reloadTask: Task<Void, Never>?

  override init() {
    let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
      ?? FileManager.default.temporaryDirectory
    self.directoryURL = base.appendingPathComponent("Diagnostics", isDirectory: true)
    if UserDefaults.standard.object(forKey: Self.enabledKey) == nil {
      self.captureEnabled = true
    } else {
      self.captureEnabled = UserDefaults.standard.bool(forKey: Self.enabledKey)
    }
    super.init()
  }

  func startIfNeeded() {
    guard !started else { return }
    started = true
    if captureEnabled {
      registerSubscriberIfAllowed()
    }
    reloadReportsAsync()
  }

  func reloadReportsAsync() {
    reloadTask?.cancel()
    loadRevision &+= 1
    let revision = loadRevision
    let dir = directoryURL
    reloadTask = Task.detached(priority: .utility) { [weak self] in
      let loaded = Self.pruneAndLoadReports(in: dir)
      await MainActor.run {
        guard let self, !Task.isCancelled, self.loadRevision == revision, self.captureEnabled else {
          return
        }
        self.reports = loaded
      }
    }
  }

  func reloadReports() {
    reloadTask?.cancel()
    reloadTask = nil
    loadRevision &+= 1
    reports = Self.pruneAndLoadReports(in: directoryURL)
  }

  private nonisolated static func ensurePrivateNoBackupDirectory(at directoryURL: URL) {
    try? FileManager.default.createDirectory(at: directoryURL, withIntermediateDirectories: true)
    var mutableURL = directoryURL
    var values = URLResourceValues()
    values.isExcludedFromBackup = true
    try? mutableURL.setResourceValues(values)
  }

  private nonisolated static func pruneAndLoadReports(in directoryURL: URL) -> [ScrubbedCrashReport] {
    ensurePrivateNoBackupDirectory(at: directoryURL)

    let cutoffMs = Int64((Date().timeIntervalSince1970 - Double(maxAgeDays * 86_400)) * 1000)
    let files = (try? FileManager.default.contentsOfDirectory(at: directoryURL, includingPropertiesForKeys: nil))?
      .filter { $0.pathExtension == "json" } ?? []
    let decoder = JSONDecoder()
    var valid: [(url: URL, report: ScrubbedCrashReport)] = []
    for file in files {
      if let data = try? Data(contentsOf: file),
        let parsed = try? decoder.decode(ScrubbedCrashReport.self, from: data),
        parsed.timestampEpochMs >= cutoffMs
      {
        valid.append((file, parsed))
      } else {
        try? FileManager.default.removeItem(at: file)
      }
    }
    valid.sort { $0.report.timestampEpochMs > $1.report.timestampEpochMs }
    if valid.count > maxReports {
      for excess in valid.dropFirst(maxReports) {
        try? FileManager.default.removeItem(at: excess.url)
      }
      valid = Array(valid.prefix(maxReports))
    }
    return valid.map(\.report)
  }

  func deleteAllReports() {
    reloadTask?.cancel()
    reloadTask = nil
    loadRevision &+= 1
    let files = (try? FileManager.default.contentsOfDirectory(at: directoryURL, includingPropertiesForKeys: nil)) ?? []
    for file in files { try? FileManager.default.removeItem(at: file) }
    reports = []
  }

  func exportJSON() -> String {
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
    guard let data = try? encoder.encode(reports), let text = String(data: data, encoding: .utf8) else {
      return "[]"
    }
    return text
  }

  func record(_ report: ScrubbedCrashReport) {
    guard captureEnabled else { return }
    Self.ensurePrivateNoBackupDirectory(at: directoryURL)
    let url = directoryURL.appendingPathComponent("\(report.timestampEpochMs)-\(report.id).json")
    if let data = try? JSONEncoder().encode(report) {
      try? data.write(to: url, options: [.atomic])
    }
    reloadReports()
  }

  private func registerSubscriberIfAllowed() {
    #if !PORACODE_DISABLE_CRASH_DIAGNOSTICS
    MXMetricManager.shared.add(self)
    #endif
  }

  private func unregisterSubscriber() {
    #if !PORACODE_DISABLE_CRASH_DIAGNOSTICS
    MXMetricManager.shared.remove(self)
    #endif
  }

  nonisolated static func scrubTerminationReason(_ raw: String?) -> String? {
    guard let raw, !raw.isEmpty else { return nil }
    // Keep only short categorical prefix without file paths, URLs, or tokens.
    let firstLine = raw.components(separatedBy: .newlines).first ?? ""
    if firstLine.contains("/") || firstLine.contains("Bearer ") || firstLine.contains("token=") {
      return "redacted"
    }
    return String(firstLine.prefix(64))
  }
}

#if !PORACODE_DISABLE_CRASH_DIAGNOSTICS
extension CrashDiagnosticsStore: MXMetricManagerSubscriber {
  nonisolated func didReceive(_ payloads: [MXDiagnosticPayload]) {
    let appVersion = Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "0"
    let appBuild = Bundle.main.infoDictionary?["CFBundleVersion"] as? String ?? "0"
    let osVersion = ProcessInfo.processInfo.operatingSystemVersionString
    var uts = utsname()
    uname(&uts)
    let model = withUnsafePointer(to: &uts.machine) {
      $0.withMemoryRebound(to: CChar.self, capacity: 1) { String(validatingCString: $0) ?? "iOS" }
    }
    var captured: [ScrubbedCrashReport] = []
    for payload in payloads {
      let ts = Int64(payload.timeStampEnd.timeIntervalSince1970 * 1000)
      for crash in payload.crashDiagnostics ?? [] {
        captured.append(ScrubbedCrashReport(
          id: UUID().uuidString.lowercased(),
          timestampEpochMs: ts,
          kind: "crash",
          appVersion: appVersion,
          appBuild: appBuild,
          osVersion: osVersion,
          deviceModel: model,
          exceptionType: crash.exceptionType?.intValue,
          exceptionCode: crash.exceptionCode?.intValue,
          signal: crash.signal?.intValue,
          terminationReason: CrashDiagnosticsStore.scrubTerminationReason(crash.terminationReason),
          frames: []
        ))
      }
      for _ in payload.hangDiagnostics ?? [] {
        captured.append(ScrubbedCrashReport(
          id: UUID().uuidString.lowercased(),
          timestampEpochMs: ts,
          kind: "hang",
          appVersion: appVersion,
          appBuild: appBuild,
          osVersion: osVersion,
          deviceModel: model,
          exceptionType: nil,
          exceptionCode: nil,
          signal: nil,
          terminationReason: "hang",
          frames: []
        ))
      }
      for _ in payload.cpuExceptionDiagnostics ?? [] {
        captured.append(ScrubbedCrashReport(
          id: UUID().uuidString.lowercased(),
          timestampEpochMs: ts,
          kind: "cpu_exception",
          appVersion: appVersion,
          appBuild: appBuild,
          osVersion: osVersion,
          deviceModel: model,
          exceptionType: nil,
          exceptionCode: nil,
          signal: nil,
          terminationReason: "cpu_exception",
          frames: []
        ))
      }
      for _ in payload.diskWriteExceptionDiagnostics ?? [] {
        captured.append(ScrubbedCrashReport(
          id: UUID().uuidString.lowercased(),
          timestampEpochMs: ts,
          kind: "disk_write_exception",
          appVersion: appVersion,
          appBuild: appBuild,
          osVersion: osVersion,
          deviceModel: model,
          exceptionType: nil,
          exceptionCode: nil,
          signal: nil,
          terminationReason: "disk_write_exception",
          frames: []
        ))
      }
    }
    Task { @MainActor in
      for item in captured {
        CrashDiagnosticsStore.shared.record(item)
      }
    }
  }
}
#endif

struct CrashDiagnosticsSettingsView: View {
  @State private var store = CrashDiagnosticsStore.shared
  @State private var isConfirmingDeleteAll = false

  var body: some View {
    List {
      Section {
        Toggle(SettingsUIStrings.diagnosticsCapture, isOn: $store.captureEnabled)
          .poracodeSwitchStyle()
      } footer: {
        Text(SettingsUIStrings.diagnosticsCaptureFooter)
      }
      Section(SettingsUIStrings.diagnosticsStoredReports(store.reports.count)) {
        if store.reports.isEmpty {
          Text(SettingsUIStrings.diagnosticsEmpty)
            .font(.footnote)
            .foregroundStyle(.secondary)
        } else {
          ForEach(store.reports) { report in
            VStack(alignment: .leading, spacing: 3) {
              Text("\(report.kind.uppercased()) · v\(report.appVersion) (\(report.appBuild))")
                .font(.footnote.weight(.medium))
              Text(Date(timeIntervalSince1970: Double(report.timestampEpochMs) / 1000).formatted())
                .font(.caption2)
                .foregroundStyle(.secondary)
              if let reason = report.terminationReason {
                Text(reason).font(.caption2).foregroundStyle(.secondary)
              }
            }
          }
        }
      }
      if !store.reports.isEmpty {
        Section {
          ShareLink(
            item: store.exportJSON(),
            subject: Text(SettingsUIStrings.diagnosticsExportSubject)
          ) {
            Label(SettingsUIStrings.diagnosticsShare, systemImage: "square.and.arrow.up")
          }
          Button(SettingsUIStrings.diagnosticsDeleteAll, role: .destructive) {
            isConfirmingDeleteAll = true
          }
        }
      }
    }
    .poracodeGroupedListTheme()
    .poracodeReadableListMargins(740)
    .navigationTitle(SettingsUIStrings.diagnosticsTitle)
    .navigationBarTitleDisplayMode(.inline)
    .confirmationDialog(
      SettingsUIStrings.diagnosticsDeleteAllConfirmTitle,
      isPresented: $isConfirmingDeleteAll,
      titleVisibility: .visible
    ) {
      Button(SettingsUIStrings.diagnosticsDeleteAll, role: .destructive) {
        store.deleteAllReports()
      }
      Button(SettingsUIStrings.cancel, role: .cancel) {}
    } message: {
      Text(SettingsUIStrings.diagnosticsDeleteAllConfirmMessage)
    }
    .onAppear { store.reloadReports() }
  }
}

import SwiftUI

/// Add / pair another host. The one-time token is a SecureField and is never logged.
struct AddHostSheet: View {
  @Bindable var session: AppSession
  @Environment(\.dismiss) private var dismiss
  @State private var pairingLink = ""
  @State private var baseURL = ""
  @State private var token = ""
  @State private var isSubmitting = false
  @State private var pairingError: String?
  @State private var savedNotice: String?
  @State private var isShowingScanner = false
  /// mDNS discovery (V5 plan item P4): an explicit affordance; manual entry
  /// stays. Discovery only ever fills the endpoint — the one-time credential
  /// still comes from the desktop.
  @State private var hostBrowser: PoracodeHostBrowser?
  @FocusState private var focusedField: OnboardingField?

  var body: some View {
    NavigationStack {
      ScrollViewReader { scroll in
        ScrollView {
          VStack(alignment: .leading, spacing: 20) {
            Text(HostStrings.addSubtitle)
              .font(.subheadline)
              .foregroundStyle(.secondary)
            if let pairingError {
              PoracodeNoticeBanner(
                message: pairingError,
                tone: .error,
                onDismiss: { self.pairingError = nil }
              )
              .accessibilityLabel(OnboardingStrings.errorAccessibility(pairingError))
              .accessibilityIdentifier("native-e2e.add-host.error")
              .id("add-host-error")
            }
            if let savedNotice {
              PoracodeNoticeBanner(
                message: savedNotice,
                systemImage: "checkmark.circle",
                tone: .neutral,
                actionTitle: StateViewStrings.done,
                action: { dismiss() }
              )
              .id("add-host-saved")
            }
            Button {
              focusedField = nil
              isShowingScanner = true
            } label: {
              Label(OnboardingStrings.scanAction, systemImage: "qrcode.viewfinder")
                .frame(maxWidth: .infinity)
            }
            .poracodeProminentButtonStyle()
            .controlSize(.large)
            .accessibilityIdentifier("native-e2e.add-host.scan")
            OnboardingPairingLinkSection(
              pairingLink: $pairingLink,
              focusedField: $focusedField,
              title: HostStrings.pairingLink,
              placeholder: HostStrings.pairingLinkPlaceholder,
              lineLimit: 3...6
            )
            OnboardingRouteDivider()
            nearbyHostsSection
            OnboardingRouteDivider()
            OnboardingManualSection(
              baseURL: $baseURL,
              token: $token,
              focusedField: $focusedField,
              showsHeader: false
            )
            if looksLikeCleartextLan {
              OnboardingCleartextHint(message: HostStrings.cleartextHint)
            }
          }
          .padding(20)
          .poracodeReadableWidth(560)
        }
        .scrollDismissesKeyboard(.interactively)
        .onChange(of: pairingError) { _, error in
          if error != nil {
            scroll.scrollTo("add-host-error", anchor: .top)
          }
        }
      }
      .navigationTitle(HostStrings.addHost)
      #if os(iOS)
        .navigationBarTitleDisplayMode(.inline)
      #endif
      .toolbar {
        ToolbarItem(placement: .cancellationAction) {
          Button(HostStrings.cancel, systemImage: "xmark") { dismiss() }
        }
        ToolbarItem(placement: .confirmationAction) {
          Button {
            Task { await submit() }
          } label: {
            if isSubmitting {
              ProgressView()
            } else {
              Label(HostStrings.connect, systemImage: "checkmark")
            }
          }
          .disabled(isSubmitting)
          .accessibilityLabel(HostStrings.connect)
          .accessibilityIdentifier("native-e2e.pair.submit")
        }
      }
    }
    .tint(Color.primary)
    .poracodeFormSheetSizing()
    .onDisappear { hostBrowser?.stop() }
    .fullScreenCover(isPresented: $isShowingScanner) {
      PairingScannerView(
        onCandidate: applyScannedCandidate,
        onUsePairingLink: {},
        onUseManualEntry: {}
      )
    }
  }

  private var nearbyHostsSection: some View {
    VStack(alignment: .leading, spacing: 8) {
      HStack {
        Text(HostStrings.nearbyHosts)
          .font(.headline)
        Spacer()
        Button {
          toggleBrowsing()
        } label: {
          Text(hostBrowser?.isBrowsing == true ? HostStrings.stopDiscovering : HostStrings.discoverHosts)
        }
        .poracodeSurfaceButtonStyle()
        .controlSize(.small)
        .accessibilityIdentifier("native-e2e.add-host.discover")
      }
      if let browser = hostBrowser, browser.isBrowsing {
        if browser.hosts.isEmpty {
          Text(HostStrings.discoveringHosts)
            .font(.footnote)
            .foregroundStyle(.secondary)
        } else {
          ForEach(browser.hosts) { host in
            Button {
              Task {
                if let endpoint = await browser.resolveEndpoint(host) {
                  baseURL = endpoint
                  focusedField = .token
                }
              }
            } label: {
              VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 6) {
                  Text(host.name)
                  Text(HostStrings.unverifiedDiscovery)
                    .font(.caption2)
                    .foregroundStyle(.secondary)
                }
                if let endpoint = host.endpoint {
                  Text(endpoint)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                }
              }
              .frame(maxWidth: .infinity, alignment: .leading)
            }
            .poracodeSurfaceButtonStyle()
            .controlSize(.small)
          }
        }
      }
    }
  }

  private func toggleBrowsing() {
    if let browser = hostBrowser {
      if browser.isBrowsing {
        browser.stop()
      } else {
        browser.start()
      }
    } else {
      let browser = PoracodeHostBrowser()
      hostBrowser = browser
      browser.start()
    }
  }

  private var looksLikeCleartextLan: Bool {
    PairingURL.isCleartextLanURL(resolvedEndpointCandidate())
  }

  private func resolvedEndpointCandidate() -> String {
    let pasted = pairingLink.trimmingCharacters(in: .whitespacesAndNewlines)
    if !pasted.isEmpty {
      return (try? PairingURL.normalizeEndpoint(pasted)) ?? pasted
    }
    let base = baseURL.trimmingCharacters(in: .whitespacesAndNewlines)
    return (try? PairingURL.normalizeEndpoint(base)) ?? base
  }

  private func applyScannedCandidate(_ candidate: PairingURL.PairingCandidate) {
    pairingLink = candidate.pairingURLOrEmpty
    baseURL = candidate.manualBaseURL
    token = candidate.manualToken
    Task { await submit() }
  }

  private func submit() async {
    guard !isSubmitting else { return }
    focusedField = nil
    pairingError = nil
    savedNotice = nil
    isSubmitting = true
    defer { isSubmitting = false }
    let outcome = await session.submitPairing(
      with: .init(
        pairingURLOrEmpty: pairingLink,
        manualBaseURL: baseURL,
        manualToken: token
      )
    )
    switch outcome {
    case .installedLive:
      dismiss()
    case .failed(let message):
      pairingError = message
    case .durableAppliedNotInstalled:
      savedNotice = HostStrings.savedSecondaryNotice
    case .notApplied:
      break
    }
  }
}

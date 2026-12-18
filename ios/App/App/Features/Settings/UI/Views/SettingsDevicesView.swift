import SwiftUI

struct SettingsDevicesView: View {
  @Bindable var controller: SettingsHostInformationController
  let refresh: () -> Void

  var body: some View {
    SettingsHostInformationState(
      state: controller.devicesState,
      value: controller.profileDevices,
      refresh: refresh
    ) { devices in
      List(devices.devices, id: \.id) { device in
        HStack(spacing: 12) {
          Image(systemName: "desktopcomputer")
            .foregroundStyle(.secondary)
            .accessibilityHidden(true)
          VStack(alignment: .leading, spacing: 3) {
            Text(device.label)
              .font(.body.weight(.medium))
            Text(device.platform)
              .font(.caption)
              .foregroundStyle(.secondary)
            if let lastActiveAt = device.lastActiveAt {
              Text(date(lastActiveAt), format: .dateTime.year().month().day().hour().minute())
                .font(.caption2)
                .foregroundStyle(.tertiary)
            }
          }
          Spacer()
          if device.isCurrent == true || device.id == devices.currentDeviceId {
            Text(SettingsUIStrings.currentDevice)
              .font(.caption)
              .foregroundStyle(.secondary)
          }
        }
        .accessibilityElement(children: .combine)
      }
      .overlay {
        if devices.devices.isEmpty {
          ContentUnavailableView(SettingsUIStrings.noData, systemImage: "desktopcomputer")
        }
      }
      .poracodeGroupedListTheme()
      .poracodeReadableListMargins(740)
      .refreshable { await controller.refresh(.devices) }
    }
  }

  private func date(_ milliseconds: Int64) -> Date {
    Date(timeIntervalSince1970: Double(milliseconds) / 1_000)
  }
}

struct SettingsHostInformationState<Value, Content: View>: View {
  let state: SettingsLoadState
  let value: Value?
  let refresh: () -> Void
  @ViewBuilder let content: (Value) -> Content

  var body: some View {
    if let value {
      content(value)
        .overlay(alignment: .bottom) {
          if case .failed(let failure) = state {
            SettingsRefreshFailureBanner(failure: failure, retry: refresh)
              .padding()
          }
        }
    } else {
      switch state {
      case .idle, .loading, .loaded:
        SettingsLoadingView()
      case .failed(let failure):
        SettingsUnavailableView(failure: failure, retry: refresh)
      }
    }
  }
}

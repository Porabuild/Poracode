---
name: device-control
description: Help build and test iOS Simulator (including the foldable iPhone Duo) and Android Emulator apps with a user who drives the device in Poracode's Devices panel.
---

The user sees and controls simulators and emulators in Poracode's Devices panel. This host gives agents no tools to attach, read or drive the panel's device, so never claim to have seen or tested what the panel shows.

Shell access to `xcrun simctl` and `adb` is fine for setup and app lifecycle (create, install, launch, logs) on the device the user names. Never launch the standalone Simulator app, Xcode Device Hub, or a separate emulator window for interactive testing, and never present a device you booted outside the panel as panel testing. Do not change host security settings, install system components, or stop unrelated devices.

Ask the user to open the device in the panel, then tell them what to tap and what to look for, and use their report and screenshots as the evidence.

## iPhone Duo (foldable)

An iPhone Duo simulator is one device with an outer (cover) display and a larger inner display, joined by a hinge.

Prerequisites (the Devices panel reports what is missing):

- A macOS host on Apple silicon with Xcode 27.1 or later.
- The separate iPhone Duo iOS runtime. The Duo does not run on the general iOS runtime other iPhones use. If the runtime is missing, tell the user to install it in Xcode → Settings → Components (about 8 GB). Do not download runtimes yourself.
- Meta `idb` and `idb_companion` for input and accessibility, same as other iOS simulators.

Getting a Duo when none exists:

- Preferred: tell the user the Devices panel has a "Create iPhone Duo" action when the runtime is installed.
- Or, with the runtime present, create one from the shell for the user to open in the panel: find the Duo-capable runtime identifier with `xcrun simctl list runtimes -j` (the runtime whose `supportedDeviceTypes` includes iPhone Duo — creating against the general runtime fails as incompatible), then `xcrun simctl create "iPhone Duo" com.apple.CoreSimulator.SimDeviceType.iPhone-Duo <runtimeId>`.

Poses to ask the user to check, using the panel's fold controls:

- Closed on the outer display, open in portrait ("book"), open in landscape ("laptop"), and half-open. Relaunch the app per pose for a clean layout pass, and also fold and unfold mid-session to catch state that only breaks on resize.
- The classic Duo bug is a canvas or layout sized once from a fixed phone size. Size from the view's current bounds (or `GeometryReader`) and re-derive whenever the fold changes, never from `UIScreen.main`.

Adapting an existing app for Duo:

- Offer Apple's own guidance before inventing your own checklist: Xcode 27.1+ ships an App Resizability skill for coding agents. With the user's approval, export or inspect it via `xcrun agent skills export` and follow it rather than paraphrasing it from memory.
- Its recurring findings: sizing from `UIScreen.main` instead of the view, branching layout on `userInterfaceIdiom`, assuming symmetric safe areas, assuming a fixed size-class pair, and app- instead of scene-lifecycle assumptions. Make only fixes the user approves.

## Platform prerequisites

- iOS requires a macOS host with Xcode; input in the panel also requires Meta idb and idb_companion (without them the device is view-only). Android requires SDK Emulator and platform-tools and an existing AVD.
- Physical phones are not part of this workspace.

## Reporting

Say what you verified yourself (build, install, launch, logs) and what the user reported from the panel.

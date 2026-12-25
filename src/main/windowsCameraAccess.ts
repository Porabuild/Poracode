interface CommandLineLike {
  appendSwitch(switchName: string, value?: string): void;
}

/**
 * Keep Chromium away from physical cameras on Windows.
 *
 * `enumerateDevices()` and `devicechange` listeners cover microphones and
 * cameras together, and Chromium opens each camera to read its formats even when
 * our permission handlers deny media. Windows then shows a camera consent prompt
 * for Poracode, triggered by Audio settings or any site in the in-app browser.
 *
 * No desktop feature captures video (QR pairing is compact-layout only), so limit
 * the capture service to virtual devices, of which there are none. Microphones are
 * unaffected. Remove this switch if a desktop feature ever needs the camera.
 */
export function disableWindowsCameraAccess(
  commandLine: CommandLineLike,
  platform: NodeJS.Platform = process.platform,
): void {
  if (platform !== "win32") return;
  commandLine.appendSwitch("video-capture-use-virtual-devices-only");
}

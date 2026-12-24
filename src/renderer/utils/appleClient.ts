/** The keyboard in front of the user, which a remote host's platform does not tell. */
export function isAppleClient(): boolean {
  return typeof navigator !== "undefined" && /Mac|iPhone|iPad/i.test(navigator.platform);
}

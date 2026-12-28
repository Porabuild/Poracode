// Only actual browser permission exceptions are actionable denials.
// A device that disappeared or a worker error needs different recovery.
export function microphoneFailure(error) {
  if (typeof DOMException !== "undefined" && error instanceof DOMException) {
    if (error.name === "NotAllowedError" || error.name === "SecurityError") return "denied";
    if (error.name === "NotFoundError" || error.name === "DevicesNotFoundError") return "missing";
  }
  return "failure";
}

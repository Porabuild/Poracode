const DOCS_URL = "https://github.com/anomalyco/hex#readme";
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

export function speechSetup(port, randomId = () => crypto.randomUUID()) {
  let closed = false;
  return {
    frame() {
      if (closed) return;
      const flags = port.speechSetupPending();
      if (!flags) return;
      if ((flags & 1) !== 0) {
        const url = port.speechSetupExternalUrl();
        if (url === DOCS_URL) window.open(url, "_blank", "noopener,noreferrer");
      }
      if ((flags & 2) !== 0) {
        const id = randomId();
        if (typeof id === "string" && UUID_V4.test(id)) port.speechSetupJobId(id);
      }
    },
    close() {
      closed = true;
    },
  };
}

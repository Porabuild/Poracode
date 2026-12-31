// Blood already verified the host, forward identity and enter path. The
// DOM adapter owns only the browser action and its asynchronous result.
export async function performPortAction(effect, env = window) {
  let tab;
  try {
    if (effect.copy) {
      await env.navigator.clipboard.writeText(effect.value);
      return true;
    }
    const url = new URL(effect.value);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.hash)
      return false;
    // noopener in windowFeatures also returns null on success. Open an
    // empty document first so a blocked popup has a real failure result.
    tab = env.open("about:blank", "_blank");
    if (!tab || tab.closed) return false;
    tab.opener = null;
    const meta = tab.document.createElement("meta");
    meta.name = "referrer";
    meta.content = "no-referrer";
    tab.document.head.append(meta);
    tab.location.replace(url.href);
    return true;
  } catch {
    // No browser exception string may leak a ticket into a toast.
    try {
      tab?.close();
    } catch {
      return false;
    }
    return false;
  }
}

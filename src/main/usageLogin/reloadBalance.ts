import type { WebContents } from "electron";

/** Reload only the confirmed tab. Do not follow top-level redirects or open a login. */
export function reloadBalance<T>(
  contents: WebContents,
  signal: AbortSignal,
  read: (page: WebContents) => Promise<T | undefined>,
): Promise<T | undefined> {
  if (signal.aborted || contents.isDestroyed() || contents.isLoadingMainFrame())
    return Promise.resolve(undefined);
  const url = contents.getURL();
  return new Promise((resolve) => {
    let done = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    function finish(value?: T) {
      if (done) return;
      done = true;
      clearTimeout(timeout);
      clearTimeout(retry);
      signal.removeEventListener("abort", cancel);
      contents.off("will-redirect", redirect);
      contents.off("will-navigate", cancelNavigation);
      contents.off("did-fail-load", failed);
      contents.off("did-finish-load", loaded);
      contents.off("destroyed", cancel);
      resolve(value);
    }
    function cancel() {
      finish();
    }
    function redirect(event: Electron.Event<Electron.WebContentsWillRedirectEventParams>) {
      if (!event.isMainFrame) return;
      event.preventDefault();
      cancel();
    }
    function cancelNavigation(event: Electron.Event) {
      event.preventDefault();
      cancel();
    }
    function failed(_event: unknown, _code: number, _reason: string, _url: string, main: boolean) {
      if (main) cancel();
    }
    async function inspect() {
      if (done || contents.isDestroyed() || contents.getURL() !== url) return cancel();
      const value = await read(contents);
      if (done || contents.isDestroyed() || contents.getURL() !== url) return cancel();
      if (value !== undefined) return finish(value);
      // The embedded payment widget can render after the main document finishes.
      retry = setTimeout(loaded, 1000);
    }
    function loaded() {
      void inspect().catch(cancel);
    }
    const timeout = setTimeout(cancel, 30_000);
    signal.addEventListener("abort", cancel, { once: true });
    contents.on("will-redirect", redirect);
    contents.on("will-navigate", cancelNavigation);
    contents.on("did-fail-load", failed);
    contents.once("did-finish-load", loaded);
    contents.once("destroyed", cancel);
    try {
      contents.reload();
    } catch {
      cancel();
    }
  });
}

// Browser layout is independent of pointer type and native window size.
// Only a real keyboard occlusion adjusts the visible editing area.
export function mobilePlatform(nav) {
  const agent = nav.userAgent ?? "";
  if (/Windows/i.test(agent)) return "windows";
  if (/Android/i.test(agent)) return "android";
  if (/iPad|iPhone|iPod/i.test(agent) || (nav.platform === "MacIntel" && nav.maxTouchPoints > 1))
    return "ios";
  if (/Macintosh|Mac OS X/i.test(agent)) return "macos";
  return "web";
}

export function observeViewport(
  surface,
  env = window,
  root = document.documentElement,
  build = "web",
) {
  const view = env.visualViewport;
  const width = env.matchMedia("(max-width: 767px)");
  const coarse = env.matchMedia("(hover: none), (pointer: coarse)");
  const sidebar =
    build === "extension" ||
    new URL(env.location.href).searchParams.get("surface") === "chat-sidebar";
  const nav = env.navigator ?? {};
  root.dataset.mobilePlatform = mobilePlatform(nav);
  root.toggleAttribute(
    "data-touch-device",
    nav.maxTouchPoints > 0 || env.matchMedia("(any-pointer: coarse)").matches,
  );
  root.toggleAttribute(
    "data-mobile-standalone",
    nav.standalone === true || env.matchMedia("(display-mode: standalone)").matches,
  );
  root.toggleAttribute("data-sidebar-client", sidebar);
  const doc = root.ownerDocument;
  let compact, touch, keyboard, height, offset;
  function refresh() {
    if (doc.visibilityState === "hidden") return;
    const narrow = !sidebar && width.matches;
    if (compact !== narrow) {
      compact = narrow;
      root.toggleAttribute("data-compact-layout", compact);
      root.dataset.poracodeLayout = compact ? "mobile-pwa" : "desktop-pwa";
    }
    if (touch !== coarse.matches) {
      touch = coarse.matches;
      root.toggleAttribute("data-coarse-input", touch);
    }
    const h = Math.max(0, Math.round(view?.height ?? env.innerHeight));
    const top = Math.max(0, Math.round(view?.offsetTop ?? 0));
    const open =
      compact &&
      !!view &&
      (env.innerHeight - h > 80 || Math.max(env.innerHeight, root.clientHeight) - h - top > 80);
    if (keyboard !== open) {
      keyboard = open;
      root.toggleAttribute("data-visual-keyboard-open", open);
    }
    if (open) {
      if (height !== h) {
        height = h;
        root.style.setProperty("--m-visual-viewport-height", h + "px");
        surface.style.height = "var(--m-visual-viewport-height)";
      }
      if (offset !== top) {
        offset = top;
        root.style.setProperty("--m-visual-viewport-top", top + "px");
        surface.style.top = "var(--m-visual-viewport-top)";
      }
    } else if (height !== undefined || offset !== undefined) {
      root.style.removeProperty("--m-visual-viewport-height");
      root.style.removeProperty("--m-visual-viewport-top");
      surface.style.removeProperty("height");
      surface.style.removeProperty("top");
      offset = height = undefined;
    }
  }
  const sources = [
    [width, "change"],
    [coarse, "change"],
    [env, "resize"],
    [env, "orientationchange"],
    [env, "pageshow"],
    [doc, "visibilitychange"],
    [view, "resize"],
    [view, "scroll"],
  ];
  for (const [target, key] of sources) target?.addEventListener(key, refresh);
  refresh();
  return () => {
    for (const [target, key] of sources) target?.removeEventListener(key, refresh);
  };
}

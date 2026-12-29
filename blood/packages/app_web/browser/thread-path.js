function invalidPathText(value) {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 32 || code === 127) return true;
  }
  return /[\\?#]/u.test(value);
}

// Notification navigation is a one-time document input. Resolve against
// the application bundle's mount, including a reverse proxy's subpath.
export function parsePushThreadPath(pathname) {
  if (
    typeof pathname !== "string" ||
    pathname.length > 4096 ||
    !pathname.startsWith("/") ||
    pathname.startsWith("//") ||
    invalidPathText(pathname)
  )
    return null;
  const match = /^(.*?)\/thread\/([^/?#]+)\/?$/u.exec(pathname);
  if (!match) return null;
  let threadId;
  try {
    threadId = decodeURIComponent(match[2]);
  } catch {
    return null;
  }
  if (
    !threadId ||
    threadId.length > 512 ||
    threadId === "." ||
    threadId === ".." ||
    threadId.includes("/") ||
    invalidPathText(threadId)
  )
    return null;
  return { threadId, homePath: match[1] + "/" };
}

export function documentTarget(address, base) {
  const page = new URL(address);
  const scope = new URL(base);
  if (
    page.origin !== scope.origin ||
    page.username ||
    page.password ||
    page.searchParams.has("host")
  )
    return null;
  const target = parsePushThreadPath(page.pathname);
  return target && target.homePath === scope.pathname ? { ...target, path: page.pathname } : null;
}

export function finishThreadTarget(target, win) {
  if (target && win.location.pathname === target.path)
    win.history.replaceState(win.history.state ?? null, "", target.homePath);
}

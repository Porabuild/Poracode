// The list of locally installed families stays in memory in this window.
// A browser permission prompt can follow only a user-initiated load.

export const DESKTOP_FONT_ACCESS_PROMPT_DISMISSAL_KEY = "poracode.desktop-font-access-prompt.v1";
const DESKTOP_FONT_ACCESS_PROMPT_DISMISSED = "dismissed";

export function supportsDesktopFontAccess(browser = globalThis) {
  return typeof browser?.queryLocalFonts === "function";
}

export async function queryDesktopFontPermission(browser = globalThis) {
  if (!supportsDesktopFontAccess(browser)) return null;
  const query = browser?.navigator?.permissions?.query;
  if (typeof query !== "function") return null;
  try {
    const result = await query.call(browser.navigator.permissions, { name: "local-fonts" });
    return typeof result?.state === "string" ? result.state : null;
  } catch {
    return null;
  }
}

function resolveStorage(browser) {
  try {
    const storage = browser?.localStorage;
    if (storage && typeof storage.getItem === "function" && typeof storage.setItem === "function") {
      return storage;
    }
  } catch {
    /* ignore unavailable storage */
  }
  return null;
}

export function hasDesktopFontAccessPromptBeenDeclined(browser = globalThis) {
  const storage = resolveStorage(browser);
  if (!storage) return false;
  try {
    return (
      storage.getItem(DESKTOP_FONT_ACCESS_PROMPT_DISMISSAL_KEY) ===
      DESKTOP_FONT_ACCESS_PROMPT_DISMISSED
    );
  } catch {
    return false;
  }
}

export function declineDesktopFontAccessPrompt(browser = globalThis) {
  const storage = resolveStorage(browser);
  if (!storage) return;
  try {
    storage.setItem(DESKTOP_FONT_ACCESS_PROMPT_DISMISSAL_KEY, DESKTOP_FONT_ACCESS_PROMPT_DISMISSED);
  } catch {
    /* ignore storage quota failures */
  }
}

async function readFontFamilies(browser) {
  const families = new Set();
  for (const row of await browser.queryLocalFonts()) {
    if (typeof row.family === "string" && row.family.length > 0 && row.family.length <= 256)
      families.add(row.family);
    if (families.size > 8192) throw new RangeError();
  }
  return [...families];
}

function permissionCode(state) {
  if (state === "prompt") return 2;
  if (state === "granted") return 3;
  if (state === "denied") return 4;
  return 1;
}

export function installedFonts(port, redraw, browser = globalThis) {
  const available = supportsDesktopFontAccess(browser);
  const hasPrompt = typeof port.fontPromptPoll === "function";
  let observed = false,
    epoch = 0,
    requested = 0n,
    promptProbed = false,
    promptRequested = 0n,
    closed = false;
  port.terminalFontsMode(available ? 1 : 0);
  if (hasPrompt && typeof port.fontPromptConfigure === "function") {
    port.fontPromptConfigure(available, hasDesktopFontAccessPromptBeenDeclined(browser));
  }
  async function permission(turn) {
    try {
      const result = await browser.navigator.permissions?.query({ name: "local-fonts" });
      if (
        !closed &&
        turn === epoch &&
        !requested &&
        result?.state === "granted" &&
        port.terminalFontsMode(2)
      )
        redraw();
    } catch {
      /* An explicit load remains available if permission state cannot be queried. */
    }
  }
  async function load(id, turn) {
    let names = [],
      ok = false;
    try {
      names = await readFontFamilies(browser);
      ok = true;
    } catch {
      /* Rejection must not reset a manually entered font. */
    }
    if (!closed && turn === epoch && port.terminalFontsReply(id, ok, names)) redraw();
  }
  async function probePrompt() {
    const state = await queryDesktopFontPermission(browser);
    if (!closed && port.fontPromptPermission?.(permissionCode(state))) redraw();
  }
  async function loadPrompt(id) {
    let names = [],
      ok = false;
    try {
      names = await readFontFamilies(browser);
      ok = true;
    } catch {
      /* Prompt closes cleanly if the browser refuses access. */
    }
    if (!closed && port.fontPromptReply?.(id, ok, names)) redraw();
  }
  return {
    frame() {
      if (closed) return;
      if (hasPrompt && port.fontPromptTakeDecline?.()) {
        declineDesktopFontAccessPrompt(browser);
      }
      if (!available) return;
      if (hasPrompt) {
        const promptId = port.fontPromptPoll();
        if (promptId === 1n && !promptProbed) {
          promptProbed = true;
          void probePrompt();
        } else if (promptId > 1n && promptRequested !== promptId) {
          promptRequested = promptId;
          void loadPrompt(promptId);
        }
      }
      const id = port.terminalFontsRequest();
      if (!id) {
        if (observed) {
          observed = false;
          epoch++;
          requested = 0n;
          port.terminalFontsMode(1);
        }
        return;
      }
      if (!observed) {
        observed = true;
        epoch++;
        if (id === 1n) void permission(epoch);
      }
      if (id > 1n && requested !== id) {
        requested = id;
        void load(id, epoch);
      }
    },
    close() {
      closed = true;
      epoch++;
    },
  };
}

// Document-level PWA boot screen & stale-build recovery controller.
// Runs before/alongside the Blood web bundle so a removed entry asset, Safari
// dynamic-import failure, hung startup, or resumed iOS standalone document
// recovers cleanly without stranding an installed PWA or interfering with Electron.

const RELOAD_KEY = "poracode:stale-build-reload";
const STALE_IMPORT_RE =
  /Failed to fetch dynamically imported module|error loading dynamically imported module|Importing a module script failed|Unable to preload CSS/;

export const DEFAULT_BOOT_MESSAGES = {
  en: ["Loading…", "Checking for updates…", "Failed to load", "Reload"],
  de: ["Laden…", "Suche nach Updates…", "Laden fehlgeschlagen", "Neu laden"],
  es: ["Cargando…", "Buscando actualizaciones…", "Error al cargar", "Recargar"],
  fr: ["Chargement…", "Recherche de mises à jour…", "Échec du chargement", "Recharger"],
  ja: ["読み込み中…", "アップデートを確認中…", "読み込みに失敗しました", "再読み込み"],
  ko: ["불러오는 중…", "업데이트 확인 중…", "불러오지 못했습니다", "다시 로드"],
  "pt-BR": ["Carregando…", "Verificando atualizações…", "Falha ao carregar", "Recarregar"],
  ru: ["Загрузка…", "Проверка обновлений…", "Не удалось загрузить", "Перезагрузить"],
  "zh-CN": ["加载中…", "正在检查更新…", "加载失败", "重新加载"],
};

export function resolveBootLanguage(messages, rawLocale, storage) {
  let locale = typeof rawLocale === "string" && rawLocale.length > 0 ? rawLocale : "en";
  try {
    const raw = storage?.getItem?.("poracode-shared-settings");
    const settings = raw ? JSON.parse(raw) : null;
    if (settings && typeof settings.locale === "string" && settings.locale !== "system") {
      locale = settings.locale;
    }
  } catch {
    // Malformed or denied storage falls back to browser locale.
  }
  const lower = String(locale || "en").toLowerCase();
  const keys = Object.keys(messages);
  return (
    keys.find((key) => key.toLowerCase() === lower) ||
    keys.find((key) => key.split("-")[0] === lower.split("-")[0]) ||
    "en"
  );
}

export function isStaleBuildError(error) {
  const message = typeof error === "string" ? error : (error && error.message) || "";
  return STALE_IMPORT_RE.test(message);
}

/**
 * Installs document-level PWA boot recovery on the given browser environment.
 * Leaves Electron (`window.poracodeHost`), non-HTTP(S) origins, and the
 * `surface=chat-sidebar` iframe untouched.
 */
export function installPwaBootRecovery(env = {}) {
  const win = env.window ?? (typeof window !== "undefined" ? window : null);
  const doc = env.document ?? (typeof document !== "undefined" ? document : null);
  const nav = env.navigator ?? (typeof navigator !== "undefined" ? navigator : null);
  const loc = env.location ?? (typeof location !== "undefined" ? location : null);
  const ls = env.localStorage ?? (typeof localStorage !== "undefined" ? localStorage : null);
  const ss = env.sessionStorage ?? (typeof sessionStorage !== "undefined" ? sessionStorage : null);
  const hist = env.history ?? (typeof history !== "undefined" ? history : null);
  const MutationObs =
    env.MutationObserver ?? (typeof MutationObserver !== "undefined" ? MutationObserver : null);
  const nowFn = env.now ?? (() => Date.now());
  const setTimer = env.setTimeout ?? setTimeout;
  const clearTimer = env.clearTimeout ?? clearTimeout;
  const messages = env.messages ?? DEFAULT_BOOT_MESSAGES;
  const workerEnabled = env.workerEnabled !== false;
  const observeRoot = env.observeRoot !== false;

  if (!win || !doc || !loc) return null;
  if (win.poracodeHost || !/^https?:$/.test(loc.protocol || "")) return null;
  if (new URLSearchParams(loc.search || "").get("surface") === "chat-sidebar") return null;

  const screen = doc.getElementById?.("poracode-boot");
  const status = doc.getElementById?.("poracode-boot-status");
  const retry = doc.getElementById?.("poracode-boot-retry");
  const root = doc.getElementById?.("root") ?? doc.getElementById?.("surface");
  if (!screen || !status || !retry || !root) return null;

  const language = resolveBootLanguage(messages, nav?.language, ls);
  const labels = messages[language] || messages.en;
  const versionMeta = doc.querySelector?.('meta[name="poracode-build-version"]');
  const version = versionMeta?.content || "";

  let recovering = false;
  let ready = false;
  let registration = null;
  let recoveryTimer = null;
  let bootTimer = null;

  function show(state) {
    screen.hidden = false;
    if (screen.dataset) screen.dataset.state = state;
    screen.setAttribute?.("aria-busy", String(state !== "failed"));
    status.textContent = labels[state === "failed" ? 2 : state === "updating" ? 1 : 0];
    retry.hidden = state !== "failed";
  }

  function finish() {
    if ((observeRoot && !root.firstElementChild) || recovering) return;
    ready = true;
    clearTimer(bootTimer);
    screen.hidden = true;
    const url = new URL(loc.href);
    if (url.searchParams.has("__poracode_reload")) {
      url.searchParams.delete("__poracode_reload");
      hist?.replaceState?.(hist.state ?? null, "", url);
    }
  }

  function settle() {
    ready = true;
    clearTimer(bootTimer);
    if (!recovering) screen.hidden = true;
  }

  function reload() {
    const url = new URL(loc.href);
    url.searchParams.set("__poracode_reload", String(nowFn()));
    loc.replace(url.href);
  }

  function recover(manual) {
    if (recovering) return;
    let last = Number(new URL(loc.href).searchParams.get("__poracode_reload"));
    try {
      const stored = Number(ss?.getItem?.(RELOAD_KEY));
      if (Number.isFinite(stored)) last = Number.isFinite(last) ? Math.max(last, stored) : stored;
    } catch {
      // Storage may be denied in WebKit private browsing; URL param still bounds reloads.
    }
    if (!manual && Number.isFinite(last) && nowFn() - last < 60000) {
      show("failed");
      return;
    }
    try {
      ss?.setItem?.(RELOAD_KEY, String(nowFn()));
    } catch {
      // Best-effort storage stamp.
    }
    recovering = true;
    show("updating");
    clearTimer(bootTimer);
    recoveryTimer = setTimer(reload, 8000);
    if (registration && typeof registration.update === "function") {
      Promise.resolve(registration.update()).catch(() => {});
    } else if (!workerEnabled || !nav || !("serviceWorker" in nav)) {
      clearTimer(recoveryTimer);
      recoveryTimer = setTimer(reload, 0);
    }
  }

  show("loading");
  retry.textContent = labels[3];
  retry.addEventListener("click", () => recover(true));

  if (observeRoot && MutationObs) {
    new MutationObs(finish).observe(root, { childList: true });
  }
  bootTimer = setTimer(() => {
    if (!ready) show("failed");
  }, 20000);

  win.addEventListener("poracode:recover-stale-build", (event) => {
    event.preventDefault?.();
    recover(false);
  });
  win.addEventListener("vite:preloadError", (event) => {
    event.preventDefault?.();
    recover(false);
  });
  win.addEventListener(
    "error",
    (event) => {
      const target = event?.target;
      if (target && (target.tagName === "SCRIPT" || target.tagName === "LINK")) {
        const url = target.src || target.href || "";
        if (url.indexOf("/assets/") !== -1) recover(false);
      } else if (isStaleBuildError(event?.error || event?.message)) {
        event.preventDefault?.();
        recover(false);
      } else if (!ready) {
        show("failed");
      }
    },
    true,
  );
  win.addEventListener("unhandledrejection", (event) => {
    if (isStaleBuildError(event?.reason)) {
      event.preventDefault?.();
      recover(false);
    } else if (!ready) {
      show("failed");
    }
  });

  if (!workerEnabled || !nav || !("serviceWorker" in nav) || win.isSecureContext === false) {
    return { finish, settle, recover, show };
  }

  const manifest = doc.querySelector?.('link[rel="manifest"]');
  const base = new URL("./", manifest?.href || loc.href);
  nav.serviceWorker.addEventListener?.("message", (event) => {
    if (event?.data && event.data.type === "poracode-build-activated" && event.ports?.[0]) {
      if (event.data.version !== version) {
        recovering = true;
        show("updating");
        clearTimer(bootTimer);
        clearTimer(recoveryTimer);
        recoveryTimer = setTimer(reload, 8000);
      }
      event.ports[0].postMessage({ version });
    }
  });

  function activateWaiting() {
    if (registration?.waiting) registration.waiting.postMessage({ type: "activate-build" });
  }
  function watchInstalling() {
    if (registration?.installing) {
      registration.installing.addEventListener?.("statechange", activateWaiting);
    }
    activateWaiting();
  }
  function checkActiveBuild() {
    activateWaiting();
    if (
      registration?.active &&
      !registration.installing &&
      !registration.waiting &&
      version &&
      !version.startsWith("__")
    ) {
      registration.active.postMessage({ type: "check-build", version });
    }
  }
  function check() {
    if (doc.visibilityState === "hidden" || nav.onLine === false) return;
    if (registration) {
      activateWaiting();
      Promise.resolve(registration.update?.())
        .then(checkActiveBuild)
        .catch(() => {});
      return;
    }
    Promise.resolve(nav.serviceWorker.getRegistration?.(base.href))
      .then((existing) => {
        return (
          existing ||
          nav.serviceWorker.register(new URL("service-worker.js", base).href, {
            scope: base.pathname,
            updateViaCache: "none",
          })
        );
      })
      .then((value) => {
        registration = value;
        registration?.addEventListener?.("updatefound", watchInstalling);
        watchInstalling();
        return Promise.resolve(registration?.update?.())
          .then(checkActiveBuild)
          .catch(() => {});
      })
      .catch(() => {});
  }

  win.addEventListener("pageshow", check);
  win.addEventListener("online", check);
  doc.addEventListener?.("visibilitychange", check);
  check();

  return { finish, settle, recover, show, check };
}

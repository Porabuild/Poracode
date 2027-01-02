import { recoveryTimer } from "./recovery.js";
import { pictureSurfaces } from "./surface-image.js";
import { jsonFiles, applyTheme } from "./themes.js";
import { selectedFiles, isValidTransferUploadRequest } from "./files.js";
import { liveNotifications } from "./live-notifications.js";
import { performPortAction } from "./port-actions.js";
import { dictation } from "./dictation.js";
import { panelStorage } from "./panel-storage.js";
import { deviceSettings } from "./device-settings.js";
import { sidebarMemory } from "./sidebar-memory.js";
import { workspaceWindow } from "./workspace-window.js";
import { terminalMetrics } from "./terminal-measure.js";
import { pushBridge } from "./push-bridge.js";
import { pairingDevice } from "./pairing.js";
import { installedFonts } from "./font-access.js";
import { releases } from "./releases.js";
import { newsLine } from "./news.js";
import { unsentDrafts } from "./unsent-drafts.js";
import { metadataCache } from "./metadata-cache.js";
import { browserKeybindings } from "./keybindings.js";
import { feedbackBridge } from "./feedback.js";
import { speechSetup } from "./speech-setup.js";
import { finishThreadTarget } from "./thread-path.js";
import { compactHistory } from "./compact-history.js";
import { sessionCustody, SessionSuperseded } from "./session-custody.js";
const limit = 64 * 1024 * 1024;
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

export function bridge(exports, handle, guard, reserve) {
  function transfer(bytes, callback) {
    return guard(() => {
      const ptr = reserve(Math.max(1, bytes.byteLength));
      const buffer = () => new Uint8Array(exports.memory.buffer, ptr, bytes.byteLength);
      buffer().set(bytes);
      try {
        return callback(ptr, bytes.byteLength);
      } finally {
        buffer().fill(0);
      }
    });
  }
  function readText(fn, capacity) {
    return guard(() => {
      const ptr = reserve(capacity);
      const n = fn(handle, ptr, capacity) >>> 0;
      if (!n || n > capacity) return "";
      const bytes = new Uint8Array(exports.memory.buffer, ptr, n);
      try {
        return decoder.decode(bytes);
      } finally {
        bytes.fill(0);
      }
    });
  }
  return {
    pictureStamp(source, lease) {
      return guard(() => exports.poracode_picture_stamp(handle, source, lease ? 1 : 0));
    },
    pictureData(source) {
      const n = guard(() => exports.poracode_picture_data(handle, source, 0, 0) >>> 0);
      if (!n || n > 16777216) return "";
      return readText((ctx, ptr, size) => exports.poracode_picture_data(ctx, source, ptr, size), n);
    },
    restoreSplit(percent) {
      return !!guard(() => exports.poracode_split_restore(handle, percent));
    },
    splitChange() {
      return guard(() => exports.poracode_split_change(handle));
    },
    configure(dark, seed) {
      const platform = document.documentElement.dataset.mobilePlatform;
      const os = platform === "ios" || platform === "macos" ? 4 : platform === "windows" ? 8 : 0;
      const microphone = !globalThis.isSecureContext
        ? 16
        : !globalThis.navigator?.mediaDevices?.getUserMedia ||
            !(globalThis.AudioContext ?? globalThis.webkitAudioContext)
          ? 32
          : 0;
      return transfer(encoder.encode(seed), (ptr, n) =>
        exports.poracode_configure(
          handle,
          (dark ? 1 : 0) |
            os |
            microphone |
            (document.documentElement.hasAttribute("data-sidebar-client") ? 2 : 0),
          ptr,
          n,
        ),
      );
    },
    pairs(values) {
      return guard(() => {
        const ptr = reserve(values.byteLength);
        new Float32Array(exports.memory.buffer, ptr, values.length).set(values);
        return exports.poracode_pairs(handle, ptr, values.length);
      });
    },
    tabular(values) {
      return guard(() => {
        const ptr = reserve(values.byteLength);
        new Float32Array(exports.memory.buffer, ptr, values.length).set(values);
        return exports.poracode_tabular(handle, ptr, values.length);
      });
    },
    advances(widths) {
      return guard(() => {
        const ptr = reserve(widths.byteLength);
        new Float32Array(exports.memory.buffer, ptr, widths.length).set(widths);
        return exports.poracode_advances(handle, ptr, widths.length);
      });
    },
    hold(x, y, activate) {
      return guard(() => exports.poracode_hold(handle, x, y, activate));
    },
    key(code, mods, text = "") {
      return transfer(encoder.encode(text), (ptr, n) =>
        exports.poracode_key(handle, code, mods, ptr, n),
      );
    },
    shortcut(key, flags) {
      return transfer(encoder.encode(key), (ptr, n) =>
        exports.poracode_shortcut(handle, flags, ptr, n),
      );
    },
    shortcuts(text) {
      return transfer(encoder.encode(text), (ptr, n) => exports.poracode_shortcuts(handle, ptr, n));
    },
    shortcutFile() {
      return guard(() => {
        const n = exports.poracode_shortcut_file(handle, 0, 0) >>> 0;
        if (!n || n > 4194304) throw Error("Invalid shortcut document");
        const ptr = reserve(n);
        if (exports.poracode_shortcut_file(handle, ptr, n) !== n)
          throw Error("Unstable shortcut document");
        const input = new Uint8Array(exports.memory.buffer, ptr, n);
        try {
          return decoder.decode(input);
        } finally {
          input.fill(0);
        }
      });
    },
    keybindingsSave() {
      return guard(() => {
        const n = exports.poracode_keybindings_save(handle, 0, 0) >>> 0;
        if (!n || n > 4194304) return null;
        const ptr = reserve(n);
        if (exports.poracode_keybindings_save(handle, ptr, n) !== n) return null;
        const bytes = new Uint8Array(exports.memory.buffer, ptr, n);
        try {
          return JSON.parse(decoder.decode(bytes));
        } finally {
          bytes.fill(0);
        }
      });
    },
    keybindingsSaveResult(revision, ok, json) {
      return transfer(encoder.encode(json), (ptr, n) =>
        exports.poracode_keybindings_save_result(handle, BigInt(revision), ok, ptr, n),
      );
    },
    feedbackPending() {
      return guard(() => exports.poracode_feedback_pending(handle) >>> 0);
    },
    feedbackEffects() {
      return guard(() => {
        const n = exports.poracode_feedback_effects(handle, 0, 0) >>> 0;
        if (!n || n > 1048576) return [];
        const ptr = reserve(n);
        if (exports.poracode_feedback_effects(handle, ptr, n) !== n) return [];
        const bytes = new Uint8Array(exports.memory.buffer, ptr, n);
        try {
          return JSON.parse(decoder.decode(bytes));
        } finally {
          bytes.fill(0);
        }
      });
    },
    feedbackUploadGrant(requestId) {
      return guard(() => {
        const n = exports.poracode_feedback_upload_grant(handle, BigInt(requestId), 0, 0) >>> 0;
        if (!n || n > 16384) return null;
        const ptr = reserve(n);
        if (exports.poracode_feedback_upload_grant(handle, BigInt(requestId), ptr, n) !== n)
          return null;
        const bytes = new Uint8Array(exports.memory.buffer, ptr, n);
        try {
          return JSON.parse(decoder.decode(bytes));
        } finally {
          bytes.fill(0);
        }
      });
    },
    feedbackFilePick() {
      return !!guard(() => exports.poracode_feedback_file_pick(handle));
    },
    feedbackAddFiles(files) {
      return !!transfer(encoder.encode(JSON.stringify(files)), (ptr, n) =>
        exports.poracode_feedback_add_files(handle, ptr, n),
      );
    },
    feedbackActiveHandles() {
      return guard(() => {
        const n = exports.poracode_feedback_active_handles(handle, 0, 0) >>> 0;
        if (!n || n > 4096) return [];
        const ptr = reserve(n);
        if (exports.poracode_feedback_active_handles(handle, ptr, n) !== n) return [];
        const bytes = new Uint8Array(exports.memory.buffer, ptr, n);
        try {
          return JSON.parse(decoder.decode(bytes));
        } finally {
          bytes.fill(0);
        }
      });
    },
    feedbackExternalUrl() {
      return readText(exports.poracode_feedback_external_url, 2048);
    },
    feedbackConfigReply(requestId, status, bytes) {
      return !!transfer(bytes, (ptr, n) =>
        exports.poracode_feedback_config_reply(handle, BigInt(requestId), status, ptr, n),
      );
    },
    feedbackReply(requestId, status, bytes) {
      return !!transfer(bytes, (ptr, n) =>
        exports.poracode_feedback_reply(
          handle,
          BigInt(requestId),
          status,
          BigInt(Math.floor(performance.now())),
          ptr,
          n,
        ),
      );
    },
    feedbackUploadDone(requestId, ok, message) {
      return !!transfer(encoder.encode(message), (ptr, n) =>
        exports.poracode_feedback_upload_done(
          handle,
          BigInt(requestId),
          ok,
          BigInt(Math.floor(performance.now())),
          ptr,
          n,
        ),
      );
    },
    speechSetupPending() {
      return guard(() => exports.poracode_speech_setup_pending(handle) >>> 0);
    },
    speechSetupExternalUrl() {
      return readText(exports.poracode_speech_setup_external_url, 2048);
    },
    speechSetupJobId(id) {
      return !!transfer(encoder.encode(id), (ptr, n) =>
        exports.poracode_speech_setup_job_id(handle, ptr, n),
      );
    },
    fileAction() {
      return guard(() => Number(exports.poracode_file_action(handle)));
    },
    fileGrant() {
      return guard(() => exports.poracode_file_grant(handle) >>> 0);
    },
    stageFile(grant, meta) {
      return transfer(encoder.encode(JSON.stringify(meta)), (ptr, n) =>
        exports.poracode_stage_file(handle, grant, ptr, n),
      );
    },
    voiceCommand() {
      return guard(() => Number(exports.poracode_voice(handle)));
    },
    voiceAudio(serial, samples) {
      const size = samples.byteLength;
      if (size < 4 || size > 19200000) return false;
      const data = new Uint8Array(36 + size);
      data.set(encoder.encode(crypto.randomUUID()));
      data.set(new Uint8Array(samples.buffer, samples.byteOffset, size), 36);
      try {
        return transfer(data, (ptr, n) =>
          exports.poracode_voice_audio(
            handle,
            serial,
            BigInt(Math.floor(performance.now())),
            ptr,
            n,
          ),
        );
      } finally {
        data.fill(0);
        samples.fill(0);
      }
    },
    voiceSettings() {
      return guard(() => {
        const n = exports.poracode_voice_settings(handle, 0, 0) >>> 0;
        if (!n || n > 65536) return null;
        const ptr = reserve(n);
        if (exports.poracode_voice_settings(handle, ptr, n) !== n) return null;
        const data = new Uint8Array(exports.memory.buffer, ptr, n);
        try {
          return JSON.parse(decoder.decode(data));
        } finally {
          data.fill(0);
        }
      });
    },
    voiceResult(serial, kind, text = "") {
      if (text.length > 1048576) {
        kind = 9;
        text = "";
      }
      return transfer(encoder.encode(text), (ptr, n) =>
        exports.poracode_voice_result(
          handle,
          serial,
          kind,
          BigInt(Math.floor(performance.now())),
          ptr,
          n,
        ),
      );
    },
    portAction() {
      return guard(() => {
        const capacity = exports.poracode_port_action(handle, 0, 0) >>> 0;
        if (!capacity) return null;
        if (capacity !== 32768) throw Error("Invalid port action capacity");
        const ptr = reserve(capacity);
        const size = exports.poracode_port_action(handle, ptr, capacity) >>> 0;
        const input = new Uint8Array(exports.memory.buffer, ptr, capacity);
        try {
          if (!size) return null;
          if (size < 10 || size > capacity || input[8] > 1) throw Error("Invalid port action");
          return {
            serial: new DataView(input.buffer, ptr, size).getBigUint64(0),
            copy: input[8] === 1,
            value: decoder.decode(input.subarray(9, size)),
          };
        } finally {
          input.fill(0);
        }
      });
    },
    portResult(serial, copy, ok) {
      guard(() => exports.poracode_port_result(handle, serial, (copy ? 2 : 0) | (ok ? 1 : 0)));
    },
    copy() {
      return guard(() => {
        const n = exports.poracode_copy(handle, 0, 0) >>> 0;
        if (!n) return null;
        if (n < 9 || n > limit + 8) throw Error("Invalid copy size");
        const ptr = reserve(n);
        if (exports.poracode_copy(handle, ptr, n) !== n) throw Error("Stale copy request");
        const input = new Uint8Array(exports.memory.buffer, ptr, n);
        try {
          return {
            serial: new DataView(input.buffer, ptr, n).getBigUint64(0),
            text: decoder.decode(input.subarray(8)),
          };
        } finally {
          input.fill(0);
        }
      });
    },
    copied(serial, ok) {
      guard(() => exports.poracode_copied(handle, serial, ok));
    },
    restoreWorkspace(source) {
      return transfer(encoder.encode(source), (ptr, n) =>
        exports.poracode_workspace_restore(handle, ptr, n),
      );
    },
    workspaceSnapshot() {
      if (!guard(() => exports.poracode_workspace_save(handle, 0, 0))) return "";
      return readText(exports.poracode_workspace_save, 4194304);
    },
    restoreSidebar(source) {
      return transfer(encoder.encode(source), (ptr, n) =>
        exports.poracode_sidebar_restore(handle, ptr, n),
      );
    },
    sidebarSnapshot() {
      if (!guard(() => exports.poracode_sidebar_save(handle, 0, 0))) return "";
      return readText(exports.poracode_sidebar_save, 1048576);
    },
    preferences(text) {
      return transfer(encoder.encode(text), (ptr, n) =>
        exports.poracode_preferences(handle, ptr, n),
      );
    },
    deviceZone(zone) {
      return transfer(encoder.encode(zone), (ptr, n) =>
        exports.poracode_device_zone(handle, ptr, n),
      );
    },
    externalUrl(signIn = false) {
      return guard(() => {
        const urlCapacity = signIn ? 16384 : 2048;
        const ptr = reserve(urlCapacity);
        const read = signIn
          ? exports.poracode_servers_authorization
          : exports.poracode_external_url;
        const size = read(handle, ptr, urlCapacity) >>> 0;
        if (!size || size > urlCapacity) return "";
        const data = new Uint8Array(exports.memory.buffer, ptr, size);
        try {
          const url = new URL(decoder.decode(data));
          const loopback =
            signIn &&
            url.protocol === "http:" &&
            ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
          return (url.protocol === "https:" || loopback) && !url.username && !url.password
            ? url.href
            : "";
        } catch {
          return "";
        } finally {
          data.fill(0);
        }
      });
    },
    serverDocument() {
      return guard(() => exports.poracode_servers_job(handle));
    },
    serverLimit() {
      return guard(() => exports.poracode_servers_limit()) >>> 0;
    },
    serverImport(id, status, bytes) {
      return transfer(bytes, (ptr, n) =>
        exports.poracode_servers_import(handle, id, status, ptr, n),
      );
    },
    serverExport() {
      const count = guard(() => exports.poracode_servers_export(handle, 0, 0)) >>> 0;
      if (!count || count > limit) return "";
      return readText(exports.poracode_servers_export, count);
    },
    themeJob() {
      return guard(() => exports.poracode_theme_job(handle));
    },
    themeLimit() {
      return guard(() => exports.poracode_theme_limit()) >>> 0;
    },
    themeImport(id, status, bytes) {
      return transfer(bytes, (ptr, n) => exports.poracode_theme_import(handle, id, status, ptr, n));
    },
    themeExport(capacity) {
      return readText(exports.poracode_theme_export, capacity);
    },
    theme() {
      const text = readText(exports.poracode_theme, 16384);
      return text ? JSON.parse(text) : null;
    },
    terminalMetric(agent, panel, a, p) {
      return guard(() => exports.poracode_terminal_metric(handle, agent, panel, a, p));
    },
    terminalFontsMode(mode) {
      return guard(() => exports.poracode_terminal_fonts_mode(handle, mode));
    },
    terminalFontsRequest() {
      return guard(() => exports.poracode_terminal_fonts_request(handle));
    },
    terminalFontsReply(id, ok, names) {
      return transfer(encoder.encode(JSON.stringify(names)), (ptr, n) =>
        exports.poracode_terminal_fonts_reply(handle, id, ok, ptr, n),
      );
    },
    fontPromptConfigure(supported, declined) {
      return guard(() =>
        exports.poracode_font_prompt_configure(handle, supported ? 1 : 0, declined ? 1 : 0),
      );
    },
    fontPromptPermission(code) {
      return guard(() => exports.poracode_font_prompt_permission(handle, code));
    },
    fontPromptPoll() {
      return guard(() => exports.poracode_font_prompt_poll(handle));
    },
    fontPromptReply(id, ok, names) {
      return transfer(encoder.encode(JSON.stringify(names)), (ptr, n) =>
        exports.poracode_font_prompt_reply(handle, id, ok ? 1 : 0, ptr, n),
      );
    },
    fontPromptTakeDecline() {
      return guard(() => !!exports.poracode_font_prompt_take_decline(handle));
    },
    devicePatch() {
      return guard(() => {
        const n = exports.poracode_device_patch(handle, 0, 0) >>> 0;
        if (!n) return null;
        if (n > 4194304) throw Error("Invalid device setting");
        const ptr = reserve(n);
        if (exports.poracode_device_patch(handle, ptr, n) !== n)
          throw Error("Stale device setting");
        const data = new Uint8Array(exports.memory.buffer, ptr, n);
        try {
          return JSON.parse(decoder.decode(data));
        } finally {
          data.fill(0);
        }
      });
    },
    deviceReply(revision, ok, data) {
      return transfer(encoder.encode(data), (ptr, n) =>
        exports.poracode_device_reply(handle, BigInt(revision), ok, ptr, n),
      );
    },
    preferred(locale) {
      const explicit =
        typeof locale === "string" && locale.length <= 64 && locale !== "system" ? [locale] : [];
      const input = encoder.encode(JSON.stringify([...explicit, ...navigator.languages]));
      return guard(() => {
        if (input.length > 4096) return "en";
        const ptr = reserve(4160);
        new Uint8Array(exports.memory.buffer, ptr, input.length).set(input);
        const length = exports.poracode_preferred(ptr, input.length, ptr + 4096, 64);
        if (!length || length > 64) throw Error("No matching language");
        return decoder.decode(new Uint8Array(exports.memory.buffer, ptr + 4096, length));
      });
    },
    displayScale(scale) {
      return guard(() => exports.poracode_display_scale(handle, scale));
    },
    appearance(dark, wrap, fontSize, coarse, hover, reducedMotion) {
      return guard(() =>
        exports.poracode_appearance(
          handle,
          (dark ? 1 : 0) |
            (wrap ? 2 : 0) |
            (coarse ? 4 : 0) |
            (hover ? 8 : 0) |
            (reducedMotion ? 16 : 0) |
            (fontSize << 8),
        ),
      );
    },
    visible(visible) {
      return guard(() =>
        exports.poracode_visibility(handle, visible, BigInt(Math.floor(performance.now()))),
      );
    },
    newsKey() {
      return guard(() =>
        exports.poracode_news_input(handle, 3, 0, BigInt(Math.floor(performance.now())), 0, 0),
      );
    },
    newsInput(mode, seed, bytes) {
      return transfer(bytes, (ptr, n) =>
        exports.poracode_news_input(handle, mode, seed, BigInt(Date.now()), ptr, n),
      );
    },
    newsOutput(mode) {
      return guard(() => {
        const n = exports.poracode_news_output(handle, mode, 0, 0) >>> 0;
        if (!mode || !n) return n;
        if (n > 2097152) throw Error("Invalid news storage size");
        const ptr = reserve(n);
        if (exports.poracode_news_output(handle, mode, ptr, n) !== n)
          throw Error("Stale news update");
        const bytes = new Uint8Array(exports.memory.buffer, ptr, n);
        try {
          return JSON.parse(decoder.decode(bytes));
        } finally {
          bytes.fill(0);
        }
      });
    },
    draftsInput(mode, value) {
      const bytes = encoder.encode(typeof value === "string" ? value : JSON.stringify(value));
      return transfer(bytes, (ptr, n) => exports.poracode_drafts_input(handle, mode, ptr, n));
    },
    draftsWanted() {
      return guard(() => exports.poracode_drafts_output(handle, 0, 0, 0)) === 1;
    },
    draftChanges() {
      return guard(() => {
        const n = exports.poracode_drafts_output(handle, 1, 0, 0) >>> 0;
        if (!n) return [];
        const ptr = reserve(n);
        if (exports.poracode_drafts_output(handle, 1, ptr, n) !== n) return [];
        const bytes = new Uint8Array(exports.memory.buffer, ptr, n);
        try {
          return JSON.parse(decoder.decode(bytes));
        } finally {
          bytes.fill(0);
        }
      });
    },
    metadataCacheAvailable(ok) {
      return !!guard(() => exports.poracode_metadata_cache_available(handle, ok));
    },
    metadataCacheEffects() {
      return guard(() => {
        const n = exports.poracode_metadata_cache_effects(handle, 0, 0) >>> 0;
        if (!n || n > 16777216) return [];
        const ptr = reserve(n);
        if (exports.poracode_metadata_cache_effects(handle, ptr, n) !== n) return [];
        const bytes = new Uint8Array(exports.memory.buffer, ptr, n);
        try {
          return JSON.parse(decoder.decode(bytes));
        } finally {
          bytes.fill(0);
        }
      });
    },
    metadataCacheReply(mode, effectId, value) {
      const bytes =
        mode === 5
          ? new Uint8Array()
          : encoder.encode(typeof value === "string" ? value : JSON.stringify(value));
      return !!transfer(bytes, (ptr, n) =>
        exports.poracode_metadata_cache_reply(handle, mode, BigInt(effectId), ptr, n),
      );
    },
    metadataCachePump(host, name) {
      const hostBytes = encoder.encode(host);
      const nameBytes = encoder.encode(name);
      return !!guard(() => {
        const total = hostBytes.byteLength + nameBytes.byteLength;
        const ptr = reserve(Math.max(1, total));
        const view = () => new Uint8Array(exports.memory.buffer, ptr, total);
        view().set(hostBytes, 0);
        view().set(nameBytes, hostBytes.byteLength);
        try {
          return exports.poracode_metadata_cache_pump(
            handle,
            ptr,
            hostBytes.byteLength,
            ptr + hostBytes.byteLength,
            nameBytes.byteLength,
          );
        } finally {
          view().fill(0);
        }
      });
    },
    releaseDocument(mode, bytes) {
      return transfer(bytes, (ptr, n) => exports.poracode_release_document(handle, mode, ptr, n));
    },
    reloadReleases() {
      return guard(() => exports.poracode_refresh_releases(handle));
    },
    releaseMarker() {
      return guard(() => {
        const n = exports.poracode_release_marker(handle, 0, 0) >>> 0;
        if (!n || n > 65536) return null;
        const ptr = reserve(n);
        if (exports.poracode_release_marker(handle, ptr, n) !== n) return null;
        return JSON.parse(decoder.decode(new Uint8Array(exports.memory.buffer, ptr, n)));
      });
    },
    fileMarks(bytes) {
      return transfer(bytes, (ptr, n) => exports.poracode_file_marks(handle, ptr, n));
    },
    artwork(bytes) {
      return transfer(bytes, (ptr, n) => exports.poracode_artwork(handle, ptr, n));
    },
    providerCommands(bytes) {
      return transfer(bytes, (ptr, n) => exports.poracode_provider_commands(handle, ptr, n));
    },
    contract(bytes) {
      return transfer(bytes, (ptr, n) => exports.poracode_contract(handle, ptr, n));
    },
    catalog(bytes) {
      return transfer(bytes, (ptr, n) => exports.poracode_catalog(handle, ptr, n));
    },
    noticePolicy(policy) {
      guard(() => exports.poracode_notice_policy(handle, policy));
    },
    noticeEffect() {
      if (!guard(() => exports.poracode_notice_effect(handle, 0, 0))) return null;
      const text = readText(exports.poracode_notice_effect, 2 * 1024 * 1024);
      return text ? JSON.parse(text) : null;
    },
    noticeAction(id, mode) {
      return !!guard(() => exports.poracode_notice_action(handle, BigInt(id), mode));
    },
    notificationTarget(id) {
      return transfer(encoder.encode(id), (ptr, n) =>
        exports.poracode_notification_thread(handle, ptr, n),
      );
    },
    notificationOpened() {
      return guard(() => exports.poracode_notification_opened(handle));
    },
    resumeSession(bytes) {
      return transfer(bytes, (ptr, n) => exports.poracode_resume_session(handle, ptr, n));
    },
    adoptRotation(req, bytes) {
      return transfer(bytes, (ptr, n) =>
        exports.poracode_adopt_rotation(handle, BigInt(req.epoch), BigInt(req.serial), ptr, n),
      );
    },
    shouldDeferTicket(epoch, serial, code) {
      return !!guard(() =>
        exports.poracode_should_defer_ticket(handle, BigInt(epoch), BigInt(serial), code),
      );
    },
    holdsStream(epoch, serial) {
      return !!guard(() => exports.poracode_holds_stream(handle, BigInt(epoch), BigInt(serial)));
    },
    retireExchange(req) {
      return guard(() =>
        exports.poracode_retire_exchange(handle, BigInt(req.epoch), BigInt(req.serial)),
      );
    },
    grantRejected(status, bytes) {
      return !!transfer(bytes, (ptr, n) => exports.poracode_grant_rejected(status, ptr, n));
    },
    sessionDocument() {
      return guard(() => {
        const capacity = 65536;
        const ptr = reserve(capacity);
        const n = exports.poracode_session_document(handle, ptr, capacity) >>> 0;
        if (!n || n > capacity) return null;
        const buffer = new Uint8Array(exports.memory.buffer, ptr, n);
        try {
          return buffer.slice();
        } finally {
          buffer.fill(0);
        }
      });
    },
    pairDevice(paste, install, ios) {
      return guard(() =>
        exports.poracode_pair_device(handle, (paste ? 1 : 0) | (install ? 2 : 0) | (ios ? 4 : 0)),
      );
    },
    pairControls() {
      return guard(() => exports.poracode_pair_controls(handle));
    },
    pairPhoto() {
      return guard(() => exports.poracode_pair_photo(handle));
    },
    pairLabel(which) {
      return readText((id, ptr, len) => exports.poracode_pair_label(id, which, ptr, len), 512);
    },
    pairAction() {
      return guard(() => exports.poracode_pair_action(handle));
    },
    pairResult(serial, kind, text) {
      const bytes = encoder.encode(text);
      try {
        return transfer(bytes, (ptr, n) =>
          exports.poracode_pair_result(handle, serial, kind, ptr, n),
        );
      } finally {
        bytes.fill(0);
      }
    },
    pairVideo() {
      return guard(() => {
        const ptr = reserve(16);
        if (!exports.poracode_pair_video(handle, ptr, 4)) return null;
        return [...new Float32Array(exports.memory.buffer, ptr, 4)];
      });
    },
    pair(link) {
      return transfer(encoder.encode(link), (ptr, n) => exports.poracode_pair(handle, ptr, n));
    },
    pushDisclosure(generation, finished) {
      return guard(() => exports.poracode_push_disclosure(handle, BigInt(generation), finished));
    },
    notificationPermission(code) {
      return guard(() => exports.poracode_notification_permission(handle, code));
    },
    pushPermission() {
      return guard(() => Number(exports.poracode_push_permission(handle)));
    },
    pushEvent() {
      const row = readText(exports.poracode_push_event, 65536);
      return row ? JSON.parse(row) : null;
    },
    pushRequest(generation, id, op, body) {
      return transfer(encoder.encode(body), (ptr, n) =>
        exports.poracode_push_request(handle, BigInt(generation), id, op, ptr, n),
      );
    },
    next() {
      return guard(() => {
        let ptr = reserve(4096);
        const size = exports.poracode_next(handle, ptr, 4096) >>> 0;
        if (!size) return null;
        if (size > limit) throw Error("Oversized network command");
        if (size > 4096) {
          ptr = reserve(size);
          if (exports.poracode_next(handle, ptr, size) >>> 0 !== size)
            throw Error("Unstable command");
        }
        const buffer = new Uint8Array(exports.memory.buffer, ptr, size);
        try {
          return JSON.parse(decoder.decode(buffer));
        } finally {
          buffer.fill(0);
        }
      });
    },
    historyNext() {
      const row = readText(exports.poracode_history_next, 256);
      return row ? JSON.parse(row) : null;
    },
    historyPop(generation, marker) {
      return !!guard(() =>
        exports.poracode_history_pop(
          handle,
          BigInt(generation),
          !!marker,
          BigInt(marker?.depth ?? 0),
          BigInt(marker?.seq ?? 0),
        ),
      );
    },
    historyExpired(generation) {
      guard(() => exports.poracode_history_expired(handle, BigInt(generation)));
    },
    deadline() {
      return guard(() => Number(exports.poracode_deadline(handle)));
    },
    tick() {
      guard(() => exports.poracode_tick_reads(handle, BigInt(Math.floor(performance.now()))));
    },
    receive(req, code, body) {
      const accepted = transfer(body, (ptr, n) =>
        exports.poracode_receive(
          handle,
          BigInt(req.epoch),
          BigInt(req.serial),
          req.method === "WS",
          code,
          BigInt(Math.floor(performance.now())),
          BigInt(Date.now()),
          ptr,
          n,
        ),
      );
      if (accepted)
        guard(() => {
          const n = exports.poracode_times(handle, 0, 0) >>> 0;
          if (!n || n > 100000) return;
          const ptr = reserve(n * 8);
          if (exports.poracode_times(handle, ptr, n) !== n) return;
          const data = new DataView(exports.memory.buffer, ptr, n * 8);
          for (let i = 0; i < n; i++) {
            const time = new Date(Number(data.getBigInt64(i * 8, true)));
            data.setInt32(i * 4, -60 * time.getTimezoneOffset(), true);
          }
          const now = new Date();
          exports.poracode_localize(
            handle,
            BigInt(now.getTime()),
            -60 * now.getTimezoneOffset(),
            ptr,
            n,
          );
        });
      return accepted;
    },
  };
}

async function bounded(response, maxBytes = limit) {
  if (Number(response.headers.get("content-length")) > maxBytes)
    throw Error("Oversized host response");
  if (!response.body) return new Uint8Array();
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel();
        throw Error("Oversized host response");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

export async function transport(port, redraw, options) {
  const keys = new Map(
    Object.entries({
      Tab: 9,
      Enter: 13,
      Escape: 27,
      Backspace: 127,
      ArrowUp: 63232,
      ArrowDown: 63233,
      ArrowLeft: 63234,
      ArrowRight: 63235,
      Insert: 63271,
      Delete: 63272,
      Home: 63273,
      End: 63275,
      PageUp: 63276,
      PageDown: 63277,
    }),
  );
  function editing(e) {
    return (
      e.defaultPrevented ||
      e.isComposing ||
      e.target instanceof HTMLInputElement ||
      e.target instanceof HTMLTextAreaElement ||
      e.target?.isContentEditable
    );
  }
  function keydown(e) {
    if (closed || !e.key || e.isComposing || e.keyCode === 229 || e.defaultPrevented) return;
    const mods = (e.shiftKey ? 2 : 0) | (e.altKey ? 4 : 0) | (e.ctrlKey ? 8 : 0);
    const field = editing(e);
    if (!field && e.key === "F10" && mods === 2 && !e.metaKey && port.key(63245, mods)) {
      e.preventDefault();
      e.stopPropagation();
      redraw();
      return;
    }
    if (
      !field &&
      e.repeat &&
      e.target?.hasAttribute?.("data-request-control") &&
      (/^[1-9]$/u.test(e.key) || e.key === "Enter" || e.key === " ")
    ) {
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    if (
      field &&
      e.target instanceof HTMLTextAreaElement &&
      e.target.hasAttribute("data-composer") &&
      port.newsKey()
    )
      redraw();
    if (
      e.key === "Enter" &&
      (e.ctrlKey || e.metaKey) &&
      !e.shiftKey &&
      !e.altKey &&
      e.target instanceof HTMLTextAreaElement &&
      document.activeElement === e.target &&
      !e.target.disabled &&
      !e.target.readOnly &&
      !e.repeat &&
      port.key(13, mods | (e.metaKey ? 1 : 0))
    ) {
      e.preventDefault();
      e.stopPropagation();
      redraw();
      return;
    }
    if (
      (!field || e.metaKey || e.ctrlKey || e.altKey || e.key === "Tab" || /^F\d+$/u.test(e.key)) &&
      port.shortcut(e.key, mods | (e.metaKey ? 1 : 0) | (field ? 16 : 0))
    ) {
      e.preventDefault();
      e.stopPropagation();
      redraw();
      return;
    }
    if (
      field &&
      (e.target?.role === "combobox" ||
        e.target?.hasAttribute?.("data-request") ||
        e.target?.hasAttribute?.("data-project-icon-search")) &&
      !e.altKey &&
      !e.ctrlKey &&
      !e.metaKey &&
      ["Escape", "Enter", "ArrowUp", "ArrowDown"].includes(e.key)
    ) {
      if (port.key(e.key === "Enter" ? 13 : e.key === "Escape" ? 27 : keys.get(e.key), mods)) {
        e.preventDefault();
        redraw();
      }
      return;
    }
    if (field || e.metaKey || (e.ctrlKey && e.key.toLowerCase() === "v")) return;
    const char = [...e.key].length === 1;
    const code = keys.get(e.key) ?? (char && (e.ctrlKey || e.altKey) ? e.key.codePointAt(0) : 0);
    if (!code && !char) return;
    if (port.key(code, mods, code ? "" : e.key)) {
      e.preventDefault();
      redraw();
    }
  }
  function paste(e) {
    if (closed || e.defaultPrevented || editing(e)) return;
    const text = e.clipboardData?.getData("text/plain");
    if (text && port.key(0, 0, text)) {
      e.preventDefault();
      redraw();
    }
  }
  let socket;
  let closed = false;
  let scheduled = false;
  let exchanging = null;
  const custody = sessionCustody(port, {
    disabled: document.documentElement.hasAttribute("data-sidebar-client"),
  });
  let epoch = 0;
  let streamSerial = 0;
  const recovery = recoveryTimer(deliver, port.shouldDeferTicket);
  const active = new Set();

  const notices = liveNotifications(port, redraw);
  function send(req, code, bytes = new Uint8Array()) {
    if (closed || req.epoch !== epoch) return;
    if (recovery.defer(req, code)) return;
    return deliver(req, code, bytes);
  }
  function deliver(req, code, bytes) {
    if (closed || req.epoch !== epoch) return;
    if (req.method === "WS") notices.prepare();
    const accepted = port.receive(req, code, bytes);
    if (accepted && req.operation === "token-exchange" && code === 200) options.links?.paired();
    notices.drain();
    if (!accepted && socket && !port.holdsStream(epoch, streamSerial)) stopSocket();
    redraw();
    return accepted;
  }
  function stopSocket() {
    recovery.cancel();
    if (!socket) return;
    socket.onclose = socket.onmessage = null;
    socket.close();
    socket = null;
  }
  function open(req) {
    stopSocket();
    const current = new WebSocket(req.endpoint.replace(/^http/u, "ws") + req.path);
    socket = current;
    streamSerial = req.serial;
    current.onmessage = (event) => {
      if (current !== socket) return;
      if (typeof event.data !== "string" || event.data.length > 16 * 1024 * 1024) {
        current.close();
        return;
      }
      if (send(req, 101, encoder.encode(event.data))) recovery.reset();
    };
    current.onclose = () => {
      if (closed || current !== socket) return;
      current.onclose = current.onmessage = null;
      socket = null;
      send(req, 0);
    };
  }
  async function execute(req) {
    if (req.epoch !== epoch) {
      stopSocket();
      for (const controller of active) controller.abort();
      epoch = req.epoch;
    }
    // Browser fetch and WebSocket do not expose the TLS leaf to script.
    // Never exchange a QR-asserted secret if its pin cannot be verified.
    if (req.pin) {
      send(req, 0);
      return;
    }
    if (req.operation === "environment") recovery.reset();
    if (req.method === "WS") {
      open(req);
      return;
    }
    if (req.method === "SEND") {
      if (socket?.readyState === WebSocket.OPEN && socket.bufferedAmount < 4 * 1024 * 1024) {
        try {
          socket.send(req.body);
          if (req.operation === "terminal-input") send(req, 202);
        } catch {
          if (req.operation === "terminal-input") send(req, 599);
          socket.close();
        }
      } else {
        if (req.operation === "terminal-input") send(req, 599);
        socket?.close();
      }
      return;
    }
    const isTransferUpload = Boolean(req.upload && req.upload.transfer === true);
    if (req.operation === "thread-transfer-upload" && !isTransferUpload) {
      send(req, 400);
      return;
    }
    if (isTransferUpload) {
      if (!isValidTransferUploadRequest(req)) {
        send(req, 400);
        return;
      }
      if (typeof localFiles.readTransfer !== "function") {
        send(req, 501);
        return;
      }
    }
    if (req.project_command_result) {
      if (
        req.operation !== "project-command" ||
        !req.command ||
        req.project_command_result !== "bounded-v1"
      ) {
        send(req, 400);
        return;
      }
    }
    const controller = new AbortController();
    active.add(controller);
    const timer = setTimeout(() => controller.abort(), req.upload ? 120000 : 30000);
    try {
      const headers = { "x-poracode-protocol-version": String(options.version) };
      if (req.bearer) headers.Authorization = "Bearer " + req.bearer;
      if (req.command) headers["x-poracode-command-id"] = req.command;
      if (req.project_command_result) {
        headers["x-poracode-project-command-result"] = "bounded-v1";
      }
      const body = req.upload
        ? isTransferUpload
          ? localFiles.readTransfer(req, controller)
          : localFiles.read(req, controller)
        : req.body;
      if (body)
        headers["content-type"] = req.upload ? "application/octet-stream" : "application/json";
      const perform = async () => {
        const response = await fetch(req.endpoint + req.path, {
          method: req.method,
          headers,
          cache: "no-store",
          credentials: "omit",
          referrerPolicy: "no-referrer",
          redirect: "error",
          signal: controller.signal,
          ...(body ? { body } : {}),
        });
        const bytes = await bounded(response);
        try {
          const status = response.status;
          const grantRejected =
            req.operation === "token-exchange" &&
            (status === 400 || status === 401) &&
            port.grantRejected(status, bytes);
          return { ok: send(req, status, bytes), status, grantRejected };
        } finally {
          if (req.operation === "token-exchange") bytes.fill(0);
        }
      };
      if (req.operation === "token-exchange") {
        exchanging = req;
        try {
          await custody.exchange(
            req,
            controller.signal,
            () => !closed && req.epoch === epoch,
            perform,
          );
        } finally {
          if (exchanging === req) exchanging = null;
          if (!closed) redraw();
        }
      } else await perform();
    } catch (error) {
      if (error instanceof SessionSuperseded) {
        if (!closed && req.epoch === epoch && port.retireExchange(req)) {
          stopSocket();
          redraw();
        }
      } else send(req, 0);
    } finally {
      clearTimeout(timer);
      if (isTransferUpload) localFiles.finishTransfer?.(req, controller);
      else localFiles.finish(req, controller);
      active.delete(controller);
    }
  }
  const seed = Array.from(crypto.getRandomValues(new Uint8Array(16)), (n) =>
    n.toString(16).padStart(2, "0"),
  ).join("");
  if (!port.configure(options.dark, seed)) throw Error("Could not initialize the application");
  port.deviceZone(Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC");
  const ink = document.createElement("canvas").getContext("2d");
  const measures = terminalMetrics(ink, document.fonts, (agent, panel, a, p) => {
    if (!closed && port.terminalMetric(agent, panel, a, p)) redraw();
  });
  const remeasure = () => {
    if (!closed) void measures.select(port.theme(), true);
  };
  let watchFonts = false;
  const themeIO = jsonFiles(
    {
      job: port.themeJob,
      limit: port.themeLimit,
      receive: port.themeImport,
      exportFile: port.themeExport,
    },
    redraw,
    "poracode-theme.json",
  );
  const serverIO = jsonFiles(
    {
      job: port.serverDocument,
      limit: port.serverLimit,
      receive: port.serverImport,
      exportFile: port.serverExport,
    },
    redraw,
    "poracode-mcp-servers.json",
  );
  const layout = matchMedia("(width < 768px)");
  let compact = layout.matches;
  const pointer = matchMedia("(pointer: coarse)");
  let density;
  function refreshScale() {
    if (closed) return;
    density?.removeEventListener("change", refreshScale);
    const scale = window.devicePixelRatio || 1;
    density = matchMedia("(resolution: " + scale + "dppx)");
    density.addEventListener("change", refreshScale);
    if (port.displayScale(scale)) redraw();
  }
  const hover = matchMedia("(hover: hover)");
  // UPSTREAM(blood/reduced-motion-host): forward the media query and its changes to the surface.
  const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");
  function applyAppearance() {
    const { dark, wrap, fontSize } = options.appearance();
    return port.appearance(
      dark,
      wrap,
      fontSize,
      pointer.matches,
      hover.matches,
      reducedMotion.matches,
    );
  }
  function appearance() {
    if (closed) return;
    const changed = applyAppearance();
    if (applyTheme(port, ink, measures) || changed) redraw();
  }
  applyAppearance();
  let languageRequest = 0;
  async function loadLanguage(locale) {
    const n = ++languageRequest;
    const lang = port.preferred(locale);
    if (lang === document.documentElement.lang) return;
    try {
      const response = await fetch(new URL("./locales/" + lang + ".json", import.meta.url), {
        redirect: "error",
        credentials: "omit",
      });
      if (!response.ok) return;
      const bytes = await bounded(response, 4194304);
      if (!closed && n === languageRequest && port.catalog(bytes)) {
        document.documentElement.lang = lang;
        redraw();
      }
    } catch {
      /* Keep the previous complete dictionary offline. */
    }
  }
  const workspaces = workspaceWindow(port);
  const sidebar = sidebarMemory(port);
  const settings = deviceSettings(port, redraw, appearance, loadLanguage);
  const flushSplit = panelStorage(port);
  const fonts = installedFonts(port, redraw);
  applyTheme(port, ink, measures);
  const keybindings = browserKeybindings(port, redraw);
  const language = port.preferred(settings.initial);
  const [changes, contract, response, art, commands, files] = await Promise.all([
    fetch(new URL("./changelog.json", import.meta.url), { redirect: "error", credentials: "omit" }),
    fetch(new URL("./contract.json", import.meta.url), { redirect: "error", credentials: "omit" }),
    fetch(new URL("./locales/" + language + ".json", import.meta.url), {
      redirect: "error",
      credentials: "omit",
    }),
    fetch(new URL("./artwork.json", import.meta.url), { redirect: "error", credentials: "omit" }),
    fetch(new URL("./provider-commands.json", import.meta.url), {
      redirect: "error",
      credentials: "omit",
    }),
    fetch(new URL("./file-marks.pack", import.meta.url), {
      redirect: "error",
      credentials: "omit",
    }),
  ]);
  if (!art.ok || !port.artwork(await bounded(art, 1048576))) throw Error("Invalid local artwork");
  if (!commands.ok || !port.providerCommands(await bounded(commands, 262144)))
    throw Error("Invalid provider commands");
  if (!files.ok || !port.fileMarks(await bounded(files, 8388608)))
    throw Error("Invalid file icons");
  if (!contract.ok || !port.contract(await bounded(contract)))
    throw Error("Invalid local protocol contract");
  if (!response.ok || !port.catalog(await bounded(response)))
    throw Error("Invalid message catalog");
  if (!changes.ok || !port.releaseDocument(1, await bounded(changes, 8388608)))
    throw Error("Invalid packaged changelog");
  const updates = releases(port, redraw, bounded);
  const news = newsLine(port, redraw, bounded);
  const drafts = unsentDrafts(port, redraw);
  const metadata = metadataCache(port, redraw);
  const feedback = feedbackBridge(port, redraw, bounded);
  const speech = speechSetup(port);
  const localFiles = selectedFiles(port, redraw);
  const pictures = pictureSurfaces(port, document.getElementById("surface"));
  const voice = dictation(
    (serial, kind, text) => {
      if (closed) return;
      const code =
        {
          recording: 1,
          transcribing: 2,
          preview: 3,
          result: 4,
          empty: 5,
          denied: 6,
          insecure: 7,
          unavailable: 8,
          failure: 9,
          missing: 12,
        }[kind] ?? 9;
      if (port.voiceResult(serial, code, text)) redraw();
    },
    (serial, samples) => {
      if (closed) return false;
      const accepted = port.voiceAudio(serial, samples);
      if (accepted) redraw();
      return accepted;
    },
  );
  document.documentElement.lang = language;
  const linked = options.links?.listen((link) => {
    if (!port.pair(link)) return;
    // The superseded exchange must not block dispatch of the new discovery
    // or commit a late grant while waiting for the next render.
    epoch = 0;
    exchanging = null;
    stopSocket();
    for (const controller of active) controller.abort();
    redraw();
  });
  if (!linked && !new URL(location.href).searchParams.has("host")) {
    await custody.restore();
  }
  const target = options.target;
  let checkingThread = !!target && !!port.notificationTarget(target.threadId);
  const navigation = compactHistory(port, redraw);
  const push = pushBridge(port, redraw);
  const pairing = pairingDevice(port, redraw);
  let pendingRead = 0;
  let wake;
  function scheduleRead() {
    const due = closed || document.visibilityState === "hidden" ? 0 : port.deadline();
    if (pendingRead === due) return;
    clearTimeout(wake);
    pendingRead = due;
    if (!due) return;
    wake = setTimeout(
      () => {
        if (closed) return;
        pendingRead = 0;
        port.tick();
        redraw();
      },
      Math.max(1, Math.ceil(due - performance.now())),
    );
  }
  function visibility() {
    scheduleRead();
    if (!closed && port.visible(document.visibilityState === "visible")) redraw();
  }
  options.system.addEventListener("change", appearance);
  refreshScale();
  pointer.addEventListener("change", appearance);
  hover.addEventListener("change", appearance);
  reducedMotion.addEventListener("change", appearance);
  // A preference can change during the startup fetches, before anything listened.
  appearance();
  document.addEventListener("visibilitychange", visibility);
  window.addEventListener("keydown", keydown, true);
  window.addEventListener("paste", paste);
  async function copy(offer) {
    let ok = false;
    try {
      await navigator.clipboard.writeText(offer.text);
      ok = true;
    } catch {
      // Preserve the message and expose a retryable failure.
    }
    if (!closed) {
      port.copied(offer.serial, ok);
      redraw();
    }
  }
  return {
    frame(frame) {
      if (closed) return;
      // Run after the shared surface consumed EV_RESIZE so CSS overlays
      // switch in the same frame and an idle viewport never polls Wasm.
      if (compact !== layout.matches) {
        compact = layout.matches;
        applyTheme(port, ink, measures);
      }
      if (!watchFonts) {
        watchFonts = true;
        document.fonts?.addEventListener?.("loadingdone", remeasure);
      }
      pairing.frame();
      push.frame();
      fonts.frame();
      localFiles.frame(frame);
      pictures.frame(frame);
      themeIO.frame();
      serverIO.frame();
      scheduleRead();
      updates.frame();
      news.frame();
      drafts.frame();
      metadata.frame();
      keybindings.frame();
      feedback.frame();
      speech.frame();
      workspaces.frame();
      sidebar.frame();
      if (checkingThread && port.notificationOpened()) {
        checkingThread = false;
        finishThreadTarget(target, window);
      }
      navigation.frame();
      const link = port.externalUrl(true) || port.externalUrl();
      if (link) window.open(link, "_blank", "noopener,noreferrer");
      flushSplit();
      const patch = port.devicePatch();
      if (patch) settings.commit(patch);
      const cmd = port.voiceCommand();
      if (cmd) {
        const id = Math.floor(cmd / 8);
        const op = ["", "start", "stop", "cancel", "begin", "remote"][cmd % 8];
        if (op === "start" || op === "remote") {
          const prefs = port.voiceSettings();
          if (prefs && prefs.transcriptionBackend === (op === "remote" ? "hex" : "transformers"))
            voice.command(id, "start", prefs);
          else if (port.voiceResult(id, 8)) redraw();
        } else if (op === "begin") {
          if (port.voiceResult(id, 10, crypto.randomUUID())) redraw();
        } else if (op) voice.command(id, op);
        else if (port.voiceResult(id, 8)) redraw();
      }
      const effect = port.portAction();
      if (effect) {
        const { serial, copy: toClipboard } = effect;
        void performPortAction(effect).then((ok) => {
          if (!closed) {
            port.portResult(serial, toClipboard, ok);
            redraw();
          }
        });
      }
      const offer = port.copy();
      if (offer) void copy(offer);
      if (scheduled || exchanging) return;
      scheduled = true;
      queueMicrotask(() => {
        scheduled = false;
        if (closed || exchanging) return;
        for (let req = port.next(); req; req = port.next()) {
          void execute(req).catch(() => send(req, 0));
        }
      });
    },
    registerTransfer(handle, bytes) {
      return closed ? false : localFiles.registerTransfer(handle, bytes);
    },
    releaseTransfer(handle) {
      localFiles.releaseTransfer(handle);
    },
    close() {
      closed = true;
      options.links?.close();
      drafts.close();
      metadata.close();
      notices.close();
      navigation.close();
      push.close();
      pairing.close();
      voice.close();
      localFiles.close();
      pictures.close();
      themeIO.close();
      serverIO.close();
      updates.close();
      news.close();
      keybindings.close();
      feedback.close();
      speech.close();
      clearTimeout(wake);
      options.system.removeEventListener("change", appearance);
      density?.removeEventListener("change", refreshScale);
      pointer.removeEventListener("change", appearance);
      hover.removeEventListener("change", appearance);
      reducedMotion.removeEventListener("change", appearance);
      settings.close();
      fonts.close();
      measures.close();
      document.fonts?.removeEventListener?.("loadingdone", remeasure);
      document.removeEventListener("visibilitychange", visibility);
      window.removeEventListener("keydown", keydown, true);
      window.removeEventListener("paste", paste);
      stopSocket();
      for (const controller of active) controller.abort();
    },
  };
}

import { strict as assert } from "node:assert";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import {
  DESKTOP_FONT_ACCESS_PROMPT_DISMISSAL_KEY,
  declineDesktopFontAccessPrompt,
  hasDesktopFontAccessPromptBeenDeclined,
  installedFonts,
  queryDesktopFontPermission,
  supportsDesktopFontAccess,
} from "../packages/app_web/browser/font-access.js";

function memoryStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => {
      map.set(k, String(v));
    },
    removeItem: (k) => {
      map.delete(k);
    },
  };
}

// localFontAccess.test.ts#1
await test("queries the browser's persisted local-fonts decision", async () => {
  const queries = [];
  const browser = {
    queryLocalFonts: async () => [],
    navigator: {
      permissions: {
        async query(descriptor) {
          queries.push(descriptor);
          return { state: "prompt" };
        },
      },
    },
  };
  assert.equal(await queryDesktopFontPermission(browser), "prompt");
  assert.deepEqual(queries, [{ name: "local-fonts" }]);
});

// localFontAccess.test.ts#2
await test("treats unsupported enumeration and permission queries as unavailable", async () => {
  assert.equal(supportsDesktopFontAccess({}), false);
  assert.equal(await queryDesktopFontPermission({}), null);

  const withoutPerms = { queryLocalFonts: async () => [], navigator: {} };
  assert.equal(supportsDesktopFontAccess(withoutPerms), true);
  assert.equal(await queryDesktopFontPermission(withoutPerms), null);
});

// localFontAccess.test.ts#3
await test("treats an unrecognized permission name as undecided", async () => {
  const browser = {
    queryLocalFonts: async () => [],
    navigator: {
      permissions: {
        async query() {
          throw new Error("unknown permission");
        },
      },
    },
  };
  assert.equal(await queryDesktopFontPermission(browser), null);
});

// localFontAccess.test.ts#4
await test("persists only an exact v1 dismissal", () => {
  const localStorage = memoryStorage();
  const browser = { localStorage };
  assert.equal(hasDesktopFontAccessPromptBeenDeclined(browser), false);

  declineDesktopFontAccessPrompt(browser);
  assert.equal(hasDesktopFontAccessPromptBeenDeclined(browser), true);
  assert.equal(localStorage.getItem(DESKTOP_FONT_ACCESS_PROMPT_DISMISSAL_KEY), "dismissed");

  localStorage.setItem(DESKTOP_FONT_ACCESS_PROMPT_DISMISSAL_KEY, "future-shape");
  assert.equal(hasDesktopFontAccessPromptBeenDeclined(browser), false);
});

await test("installedFonts bridges startup font prompt probe, grant, refusal, and permanent decline", async () => {
  const localStorage = memoryStorage();
  const configured = [];
  const permissions = [];
  const replies = [];
  let promptState = 1n;
  let declinePending = false;
  let paints = 0;

  const port = {
    terminalFontsMode: () => true,
    terminalFontsRequest: () => 0n,
    terminalFontsReply: () => true,
    fontPromptConfigure: (supported, declined) => {
      configured.push([supported, declined]);
      return true;
    },
    fontPromptPermission: (code) => {
      permissions.push(code);
      return true;
    },
    fontPromptPoll: () => promptState,
    fontPromptReply: (id, ok, names) => {
      replies.push([id, ok, names]);
      return true;
    },
    fontPromptTakeDecline: () => {
      const value = declinePending;
      declinePending = false;
      return value;
    },
  };

  let failNext = false;
  const browser = {
    localStorage,
    navigator: {
      permissions: {
        async query({ name }) {
          assert.equal(name, "local-fonts");
          return { state: "prompt" };
        },
      },
    },
    async queryLocalFonts() {
      if (failNext) throw new Error("denied");
      return [{ family: "Menlo" }, { family: "Menlo" }];
    },
  };

  const fonts = installedFonts(port, () => paints++, browser);
  assert.deepEqual(configured, [[true, false]]);
  fonts.frame();
  await setImmediate();
  assert.deepEqual(permissions, [2]);

  promptState = 2n;
  fonts.frame();
  await setImmediate();
  assert.deepEqual(replies, [[2n, true, ["Menlo"]]]);

  failNext = true;
  promptState = 3n;
  fonts.frame();
  await setImmediate();
  assert.deepEqual(replies[1], [3n, false, []]);

  declinePending = true;
  promptState = 0n;
  fonts.frame();
  assert.equal(hasDesktopFontAccessPromptBeenDeclined(browser), true);
  assert.ok(paints >= 3);
  fonts.close();
});

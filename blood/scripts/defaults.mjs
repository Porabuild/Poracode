// Pin portable defaults to the same released source as both renderer shells.
// No renderer entry, platform API or profile is initialized by this generator.
import { buildSync } from "esbuild";
import { fileURLToPath } from "node:url";
import {
  PROJECT_MONOGRAM_PALETTE,
  PROJECT_MONOGRAM_VARIANTS,
} from "../../src/shared/projectMonogram.ts";
import { DISCOVERABLE_FEATURE_IDS } from "../../src/shared/featureDiscovery.ts";
import {
  AI_LANGUAGE_VALUES,
  LOCALE_ENGLISH_NAMES,
  LOCALE_SETTING_VALUES,
} from "../../src/shared/locale.ts";
import { readFileSync, writeFileSync } from "node:fs";
import {
  BACKFILL_COMMAND_IDS,
  DEFAULT_KEYBINDINGS,
  TOGGLE_FAST_DEFAULT,
  TOGGLE_FAST_LEGACY_DEFAULT,
} from "../../src/shared/keybindings.ts";

const output = new URL("../packages/protocol/defaults.blood", import.meta.url);
// Pin Intl's short forms once. The adapters supply local civil time for
// each timestamp so historical DST offsets stay specific to the message.
function patterns(locale) {
  function formatter(options) {
    return new Intl.DateTimeFormat(locale, { timeZone: "UTC", ...options });
  }
  const time = { hour: "numeric", minute: "2-digit" };
  const sample = (day, hour = 9) => new Date(Date.UTC(2024, 0, day, hour, 5));
  const weekday = formatter({ weekday: "short", ...time });
  const dayPart = (date, name) =>
    weekday.formatToParts(date).find((part) => part.type === name)?.value ?? "";
  function style(fmt) {
    const { hour12 } = fmt.resolvedOptions();
    const parts = fmt.formatToParts(sample(1));
    return parts
      .map(({ type, value }) => {
        if (type === "literal") return value.replaceAll("\u202f", " ");
        if (type === "year") return value.length === 2 ? "{yy}" : "{year}";
        if (type === "month") return value.length === 2 ? "{mm}" : "{month}";
        if (type === "day") return value.length === 2 ? "{dd}" : "{day}";
        if (type === "hour") return hour12 ? "{twelve}" : value.length === 2 ? "{hh}" : "{hour}";
        if (type === "minute") return "{minute}";
        if (type === "weekday") return "{weekday}";
        if (type === "dayPeriod") return "{period}";
        throw Error("Unhandled date field " + type);
      })
      .join("");
  }
  return {
    today: style(formatter(time)),
    week: style(weekday),
    older: style(formatter({ dateStyle: "short", timeStyle: "short" })),
    weekdays: Array.from({ length: 7 }, (_, i) => dayPart(sample(i + 1), "weekday")),
    morning: dayPart(sample(1), "dayPeriod"),
    afternoon: dayPart(sample(1, 20), "dayPeriod"),
    units: ["second", "minute", "hour"].map((unit) =>
      new Intl.NumberFormat(locale, {
        style: "unit",
        unit,
        unitDisplay: "narrow",
      })
        .formatToParts(1)
        .map((part) => (part.type === "integer" ? "{n}" : part.value))
        .join(""),
    ),
  };
}
const locales = Object.keys(
  JSON.parse(readFileSync(new URL("../parity/message-catalogs.json", import.meta.url), "utf8"))
    .locales,
);
const MESSAGE_TIMES = Object.fromEntries(
  [...locales, "en-GB"].map((locale) => [locale, patterns(locale)]),
);

// Month names depend on their grammatical context. Extract them from
// the full localized date, including its locale-specific day and year.
function longCalendarDate(locale) {
  const format = new Intl.DateTimeFormat(locale, {
    weekday: "long",
    year: "numeric",
    month: "long",
    day: "numeric",
    timeZone: "UTC",
  });
  const parts = (month, day) => format.formatToParts(new Date(Date.UTC(2024, month, day)));
  const part = (type, month, day) => parts(month, day).find((p) => p.type === type).value;
  return {
    pattern: parts(0, 1)
      .map(({ type, value }) => (type === "literal" ? value : "{" + type + "}"))
      .join(""),
    weekdays: Array.from({ length: 7 }, (_, i) => part("weekday", 0, i + 1)),
    months: Array.from({ length: 12 }, (_, i) => part("month", i, 1)),
  };
}
const CALENDAR_DATES = Object.fromEntries(
  [...locales, "en-GB"].map((locale) => [locale, longCalendarDate(locale)]),
);

// Bundle only pure renderer/shared data in memory. Keep the entrypoints
// separate from any renderer startup, browser storage or desktop bridge.
async function dataModule(path) {
  const [outputFile] = buildSync({
    entryPoints: [fileURLToPath(new URL(path, import.meta.url))],
    bundle: true,
    format: "esm",
    platform: "node",
    write: false,
  }).outputFiles;
  return import(
    "data:text/javascript;base64," + Buffer.from(outputFile.contents).toString("base64")
  );
}
const { THEME_SPECS, DEFAULT_THEME_ID } = await dataModule(
  "../../src/renderer/theme/themePresets.ts",
);
const { BUILT_IN_MCP_SERVER_IDS, BUILT_IN_MCP_SERVER_NAMES, BUILT_IN_MCP_SERVER_TOOL_NAMES } =
  await dataModule("../../src/shared/contracts/mcpServer.ts");
const mcpLabels = {
  browser: "Browser",
  crossagents: "Crossagents",
  chrome: "Chrome",
  "computer-use": "Computer Use",
  "app-controls": "Poracode",
};
const BUILT_IN_MCP_CATALOG = BUILT_IN_MCP_SERVER_IDS.map((id) => {
  if (!mcpLabels[id]) throw Error("Missing built-in MCP label for " + id);
  return {
    id,
    name: BUILT_IN_MCP_SERVER_NAMES[id],
    label: mcpLabels[id],
    tools: BUILT_IN_MCP_SERVER_TOOL_NAMES[id],
  };
});
const declarations = {
  BUILT_IN_MCP_CATALOG,
  THEME_SPECS,
  DISCOVERABLE_FEATURE_IDS,
  AI_LANGUAGE_VALUES,
  LOCALE_ENGLISH_NAMES,
  LOCALE_SETTING_VALUES,
  MESSAGE_TIMES,
  CALENDAR_DATES,
  DEFAULT_KEYBINDINGS,
  BACKFILL_COMMAND_IDS,
  TOGGLE_FAST_DEFAULT,
  TOGGLE_FAST_LEGACY_DEFAULT,
};
// UPSTREAM(blood/unicode-properties): The defaults generator preserves full uppercase mappings for localized labels.
// Blood uses simple Unicode case conversion. Browser labels use the
// ECMAScript full conversion of the initial UTF-16 code unit. Preserve
// expansions across every BMP character, including multi-letter ligatures.
const expansions = [];
for (let point = 0; point < 65536; point++) {
  const upper = String.fromCharCode(point).toUpperCase();
  if (upper.length > 1) expansions.push("        " + point + " => " + JSON.stringify(upper));
}
const generated = [
  "// Generated by node blood/scripts/defaults.mjs --write",
  "namespace protocol",
  "pub const DEFAULT_THEME_ID: str = " + JSON.stringify(DEFAULT_THEME_ID),
  "",
  ...Object.entries(declarations).map(([name, value]) => {
    const data = JSON.stringify(value).replaceAll("#", "\\u0023");
    if (data.includes('"#')) throw Error("Raw string requires a longer delimiter");
    return "pub const " + name + ': str = r#"' + data + '"#';
  }),
  "",
  "pub fn badge_colors(slot:u64) -> (u32,u32) {",
  "    match slot {",
  ...PROJECT_MONOGRAM_VARIANTS.map((variant, index) => {
    const { bg, border } = PROJECT_MONOGRAM_PALETTE[variant];
    const [r, g, b, a] = border.slice(5, -1).split(",").map(Number);
    const stroke = [r, g, b, Math.round(a * 255)]
      .map((n) => n.toString(16).padStart(2, "0"))
      .join("");
    return (
      "        " +
      (variant === "gray" ? "_" : index) +
      " => (0x" +
      bg.slice(1) +
      "ff,0x" +
      stroke +
      ")"
    );
  }),
  "    }",
  "}",
  "",
  "priv fn expanded_upper(point: u32) -> str {",
  "    match point {",
  ...expansions,
  '        _ => ""',
  "    }",
  "}",
  "",
].join("\n");
if (process.argv.includes("--write")) writeFileSync(output, generated);
else if (readFileSync(output, "utf8") !== generated) {
  throw Error("Blood client defaults have changed. Run node blood/scripts/defaults.mjs --write.");
}

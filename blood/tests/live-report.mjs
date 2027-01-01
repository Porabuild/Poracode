// uidiff invocation and failure evidence shared by the live checkers.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import sharp from "sharp";

sharp.concurrency(2);
sharp.cache(false);

// The places ui-diff.mjs looks, then PATH. Windows installs npm tools as a `.cmd`
// shim that cannot be spawned directly, so run the script behind it with Node.
export function findUidiff({
  platform = process.platform,
  home = homedir(),
  path = process.env.PATH ?? "",
  exists = existsSync,
} = {}) {
  const suffix = platform === "win32" ? ".exe" : "";
  for (const name of ["uidiff", "ui-diff"]) {
    const file = join(home, ".local", "bin", name + suffix);
    if (exists(file)) return [file];
  }
  if (platform === "win32")
    for (const dir of path.split(";").filter(Boolean)) {
      const script = join(dir, "node_modules", "@porabuild", "uidiff", "bin", "uidiff.mjs");
      if (exists(join(dir, "uidiff.cmd")) && exists(script)) return [process.execPath, script];
    }
  return ["uidiff"];
}

let uidiff;
function spawnUidiff(args, options) {
  uidiff ??= findUidiff();
  const [command, ...prefix] = uidiff;
  return spawnSync(command, [...prefix, ...args], { encoding: "utf8", ...options });
}

const failure = (what, result, output) =>
  what +
  " failed (status " +
  result.status +
  ", signal " +
  result.signal +
  "): " +
  (result.error?.message ?? (output ?? "").trim().slice(0, 300));

export function uidiffVersion(spawn = spawnUidiff) {
  // `--version` exits 1, so the first help line carries the version.
  const result = spawn(["--help"]);
  const line = result.stdout?.split("\n")[0].trim() ?? "";
  if (result.error || result.status !== 0 || !/^uidiff\b/u.test(line))
    throw Error(
      "uidiff is required (npm install -g @porabuild/uidiff). " +
        failure("uidiff --help", result, result.stderr || result.stdout),
    );
  return line;
}

// uidiff exits 0 on a pass and 2 on findings. Anything else is a tool failure.
export function uidiffJson(args, spawn = spawnUidiff) {
  const result = spawn(args, { maxBuffer: 32 * 1024 * 1024 });
  if (result.error || (result.status !== 0 && result.status !== 2))
    throw Error(failure("uidiff " + args[0], result, result.stderr));
  try {
    return JSON.parse(result.stdout);
  } catch (error) {
    throw Error(failure("uidiff " + args[0] + " JSON.parse", result, result.stdout), {
      cause: error,
    });
  }
}

// Playwright colors its messages on a TTY, and XML cannot carry those bytes.
export const plainText = (text) =>
  text
    // oxlint-disable-next-line no-control-regex
    .replace(/\x1b\[[0-9;]*m/gu, "")
    // oxlint-disable-next-line no-control-regex
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/gu, "");

// The first line of a Playwright timeout and what it was waiting for.
export function formatUnreachable(error) {
  const lines = plainText(error.message).split("\n");
  const waiting = lines.find((line) => line.includes("waiting for"));
  return [lines[0], waiting?.trim()].filter(Boolean).join(" ").slice(0, 300);
}

// Cuts at a word boundary and marks the cut.
export function fitLine(text, max) {
  if (text.length <= max) return text;
  const cut = text.slice(0, max - 1);
  const space = cut.lastIndexOf(" ");
  return (space > max / 2 ? cut.slice(0, space) : cut) + "…";
}

const ENTITIES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" };
const escape = (text) => plainText(text).replace(/[&<>"']/gu, (c) => ENTITIES[c]);

// A thumbnail per failing capture with its first findings. Null without cards.
export async function contactGrid(
  file,
  cards,
  { limit = 24, columns = 4, cardWidth = 420, imageHeight = 320 } = {},
) {
  const shown = cards.slice(0, limit);
  if (!shown.length) return null;
  const caption = 110;
  const across = Math.min(shown.length, columns);
  // Helvetica averages a little over half an em per character.
  const chars = (size) => Math.floor((cardWidth - 12) / (size * 0.56));
  const layers = await Promise.all(
    shown.map(async (card, i) => {
      const left = (i % across) * cardWidth;
      const top = Math.floor(i / across) * (imageHeight + caption);
      const { data, info } = await sharp(card.file)
        .resize(cardWidth - 8, imageHeight, { fit: "contain", background: "#30303a" })
        .raw()
        .toBuffer({ resolveWithObject: true });
      const rows = [card.title, ...card.lines.slice(0, 4)].map((line, row) => {
        const size = row ? 12 : 15;
        return (
          '<text x="6" y="' +
          (18 + row * 21) +
          '" font-size="' +
          size +
          '" fill="' +
          (row ? "#ffd291" : "#a4ccff") +
          '">' +
          escape(fitLine(plainText(line), chars(size))) +
          "</text>"
        );
      });
      const text = Buffer.from(
        '<svg xmlns="http://www.w3.org/2000/svg" width="' +
          cardWidth +
          '" height="' +
          caption +
          '"><g font-family="Helvetica, sans-serif">' +
          rows.join("") +
          "</g></svg>",
      );
      const { width, height, channels } = info;
      return [
        { input: data, raw: { width, height, channels }, left: left + 4, top: top + caption },
        { input: text, left, top },
      ];
    }),
  );
  await mkdir(dirname(file), { recursive: true });
  await sharp({
    create: {
      width: across * cardWidth,
      height: Math.ceil(shown.length / across) * (imageHeight + caption),
      channels: 3,
      background: "#141620",
    },
  })
    .composite(layers.flat())
    .png()
    .toFile(file);
  return file;
}

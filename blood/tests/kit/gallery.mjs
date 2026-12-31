// Static local review index. Only allow-listed summary fields and relative
// links leave the raw reports, which can include absolute filesystem paths.
import { readFile, readdir, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { shots } from "./server.mjs";

function escapeText(text) {
  return String(text)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}
async function pictures(path) {
  const links = [];
  for (const [name, component] of [
    ["Strict UI", "strict-ui"],
    ["RGB", ""],
    ["Tolerant", "render-tolerant"],
  ]) {
    const base = join(path, "uidiff", component);
    const files = (await readdir(base))
      .filter((n) => /^(?:boxes|crops(?:-\d+)?)\.png$/u.test(n))
      .sort();
    const images = files.map(
      (f) =>
        '<a href="' +
        escapeText(relative(shots, join(base, f))) +
        '">' +
        escapeText(f.slice(0, -4)) +
        "</a>",
    );
    links.push("<span>" + name + " " + images.join(" · ") + "</span>");
  }
  return links.join(" ");
}

async function* receipts(root, depth = 0) {
  if (depth === 6) {
    try {
      const data = await readFile(join(root, "gate.json"), "utf8");
      yield [root, JSON.parse(data)];
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    return;
  }
  const names = await readdir(root, { withFileTypes: true });
  for (const name of names.sort((a, b) => a.name.localeCompare(b.name))) {
    if (name.isDirectory() && /^[a-z0-9-]+$/u.test(name.name))
      yield* receipts(join(root, name.name), depth + 1);
  }
}

export async function publishIndex() {
  const sections = new Map();
  for await (const [dir, data] of receipts(shots)) {
    const scene = data.scene;
    const pass = data.visualExit === 0 && data.stateExit === 0 && !data.unknownReferenceFailure;
    const name = [
      data.reviewedEdge?.reason,
      data.variant === "main" ? "" : data.variant,
      data.surface,
      data.theme,
      data.width + "×" + data.height,
      data.dpr + "×",
      data.backend,
    ]
      .filter(Boolean)
      .join(" · ");
    const file = escapeText(relative(shots, dir));
    const states = data.states?.filter((it) => it.source === "blood").length ?? 0;
    const line =
      "<article><header><strong>" +
      escapeText(name) +
      '</strong><b class="' +
      (pass ? "ok" : "review") +
      '">' +
      (pass ? "Pass" : "Review") +
      "</b></header>" +
      '<a href="' +
      file +
      '/comparison.png"><img alt="' +
      escapeText(name) +
      '" src="' +
      file +
      '/comparison.png" loading="lazy"></a>' +
      "<footer><span>Foreground overlap " +
      (100 * data.iou).toFixed(2) +
      "%</span>" +
      '<a href="' +
      file +
      '/uidiff/tokens-summary.json">Colors</a>' +
      '<a href="' +
      file +
      '/gate.json">' +
      (states ? states + " state targets" : "Report") +
      "</a>" +
      (data.referenceStateExit ? "<span>Reference issue recorded</span>" : "") +
      '<a href="' +
      file +
      '/comparison.png">Full resolution ↗</a></footer>' +
      "<nav>" +
      (data.details ?? [])
        .map(
          (part) =>
            '<a href="' +
            file +
            "/" +
            escapeText(part.file) +
            '">' +
            escapeText(part.label) +
            "</a>",
        )
        .join(" ") +
      (await pictures(dir)) +
      "</nav></article>";
    if (!sections.has(scene)) sections.set(scene, []);
    sections.get(scene).push(line);
  }
  const links = [...sections.keys()]
    .map((k) => '<a href="#' + escapeText(k) + '">' + escapeText(k) + "</a>")
    .join("");
  const content = [...sections]
    .map(
      ([key, parts]) =>
        '<section id="' +
        escapeText(key) +
        '"><h2>' +
        escapeText(key) +
        "</h2>" +
        parts.join("") +
        "</section>",
    )
    .join("");
  await writeFile(
    join(shots, "index.html"),
    '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Blood UI kit comparisons</title>' +
      "<style>html{font:16px/1.5 system-ui;color-scheme:dark;background:#0b0b11;color:#fafafa}body{max-width:1480px;margin:auto;padding:2vw}h1{font-size:clamp(23px,3vw,38px)}section{padding-top:2rem}article{margin:0 0 2rem;background:#1b1b20;border-radius:.75rem;padding:1rem}header,footer,nav{display:flex;align-items:center;gap:1em;flex-wrap:wrap}header{justify-content:space-between}a{color:#bfcbff;text-decoration:none}a:hover{text-decoration:underline}img{margin-block:1.2rem;width:100%;height:auto;display:block;border-radius:.5rem}nav,footer{font-size:.875rem;line-height:2;color:#b9b9be}nav span{margin-right:1em}.ok{color:#80ddab}.review{color:#edce8b}</style>" +
      "<body><h1>Blood UI kit comparisons</h1><nav>" +
      links +
      "</nav>" +
      content +
      "</body></html>",
  );
}

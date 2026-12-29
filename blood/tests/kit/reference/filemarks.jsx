import { ContentSurface } from "../../../../src/renderer/components/common/ContentSurface";
import { getEntryIconUrl } from "../../../../src/renderer/components/common/fileIcons";
import { FILE_MARK_ASSETS } from "./filemarks-assets";

const ENTRIES = [
  { name: "guide.md", directory: false, label: "guide.md" },
  { name: "README.md", directory: false, label: "README.md" },
  { name: "app.js", directory: false, label: "app.js" },
  { name: "main.ts", directory: false, label: "main.ts" },
  { name: "scratch", directory: true, label: "scratch" },
  { name: "notes.unknown", directory: false, label: "notes.unknown" },
];
const SIZES = [12, 14, 16];
const STRIPS = ["strip-12", "strip-14", "strip-16"];

export function resolvedAsset(name, directory) {
  const url = getEntryIconUrl(name, directory);
  const file = decodeURIComponent(url.split("/").pop() ?? "");
  const key = file.replace(/\.svg$/u, "");
  const svg = FILE_MARK_ASSETS[key];
  if (!svg) throw Error("Missing installed reference asset " + key);
  return "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg);
}

function rowsOf(entries) {
  const rows = [];
  for (let i = 0; i < entries.length; i += 2) rows.push(entries.slice(i, i + 2));
  return rows;
}

export function FileMarks({ compact }) {
  const width = compact ? 344 : 528;
  const cell = compact ? 156 : 248;
  const rows = rowsOf(ENTRIES);
  return (
    <section className="filemarks" style={{ width, display: "grid", gap: 12 }}>
      {SIZES.map((size, index) => (
        <ContentSurface
          key={STRIPS[index]}
          data-strip={STRIPS[index]}
          style={{ padding: "10px 12px" }}
        >
          <div style={{ display: "grid", gap: 4 }}>
            {rows.map((row, rowIndex) => (
              <div
                key={rowIndex}
                style={{ display: "flex", gap: 6, height: 20, alignItems: "center" }}
              >
                {row.map((entry) => (
                  <div
                    key={entry.name}
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: 6,
                      width: cell,
                      height: 20,
                      minWidth: 0,
                    }}
                  >
                    <img
                      src={resolvedAsset(entry.name, entry.directory)}
                      alt=""
                      width={size}
                      height={size}
                      style={{ width: size, height: size, flex: "0 0 auto", display: "block" }}
                    />
                    <span
                      className="truncate text-xs text-muted"
                      style={{ minWidth: 0, flex: "1 1 auto" }}
                    >
                      {entry.label}
                    </span>
                  </div>
                ))}
              </div>
            ))}
          </div>
        </ContentSurface>
      ))}
    </section>
  );
}

const rows = [
  ["Window", "background"],
  ["Content", "content-background"],
  ["Surface", "surface"],
  ["Secondary", "surface-secondary"],
  ["Card", "content-surface-fill"],
  ["Overlay", "overlay"],
  ["Sidebar", "sidebar-background"],
  ["Sidebar panel", "sidebar-panel-background"],
  ["Right panel", "right-panel-sheet-bg"],
  ["Composer", "composer-surface"],
  ["Field", "field-background"],
  ["Default", "default"],
  ["Foreground", "foreground"],
  ["Muted", "muted"],
  ["Placeholder", "field-placeholder"],
  ["Field border", "field-border"],
  ["Border", "border"],
  ["Separator", "separator"],
  ["Accent", "accent"],
  ["Accent ink", "accent-foreground"],
  ["Danger", "danger"],
  ["Warning", "warning"],
  ["Success", "success"],
  ["Info", "info"],
  ["Soft", "hairline-soft"],
  ["Hairline", "hairline"],
  ["Strong", "hairline-strong"],
  ["Hover", "row-hover"],
  ["Active", "row-active"],
  ["Selected", "sidebar-row-active"],
  ["Button", "button-bg"],
  ["Hovered", "button-bg-hover"],
  ["Pressed", "button-bg-pressed"],
  ["Ghost hover", "ghost"],
  ["Switch", "switch-control-bg"],
  ["Backdrop", "backdrop"],
];

function paint(key) {
  if (key === "info") return "var(--info, var(--accent))";
  if (key === "ghost") return "var(--button-bg-hover)";
  return "var(--" + key + ")";
}
function classes(key) {
  if (key === "right-panel-sheet-bg") return "poracode-right-panel-sheet";
  if (key === "ghost") return "button--ghost";
  if (key === "switch-control-bg") return "switch";
  if (key.startsWith("button-")) return "button--primary";
  return "";
}

export function Tokens({ compact }) {
  const count = compact ? 3 : 6;
  const gap = compact ? 8 : 16;
  const width = Math.floor(
    Math.min(compact ? 112 : 172, (innerWidth - 32 - gap * (count - 1)) / count),
  );
  return (
    <section className="text-xs" style={{ display: "grid", gap }}>
      <div
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(" + count + ", " + width + "px)",
          gap,
        }}
      >
        {rows.map(([name, key]) => (
          <div key={name}>
            <div
              data-kit-swatch={key}
              className={classes(key)}
              style={{
                width: "100%",
                height: compact ? 28 : 60,
                background: paint(key),
                borderRadius: "var(--content-surface-radius)",
                marginBottom: 4,
                border: "none",
                boxShadow: "none",
              }}
            />
            <span>{name}</span>
          </div>
        ))}
      </div>
      <div style={{ display: "flex", justifyContent: "center", gap }}>
        {["Danger", "Warning", "Success", "Info"].map((name) => (
          <span
            key={name}
            className={"inline-alert--" + name.toLowerCase()}
            style={{
              display: "grid",
              placeItems: "center",
              width: 74,
              height: 24,
              borderRadius: "var(--content-surface-radius)",
              background: "var(--inline-alert-bg)",
              color: "var(--inline-alert-fg)",
            }}
          >
            {name}
          </span>
        ))}
      </div>
    </section>
  );
}

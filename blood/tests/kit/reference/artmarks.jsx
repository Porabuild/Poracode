// Actual registered provider artwork through the production icon components.
// The generated asset registry keeps provider ids out of this fixture.
import { providerMarks } from "./artmarks-assets";

const SIZES = [12, 14, 16, 20, 24, 32];

function Mark({ mark, size }) {
  const Icon = mark.Icon;
  return (
    <span
      style={{
        width: size,
        height: size,
        display: "inline-flex",
        alignItems: "center",
        justifyContent: "center",
      }}
    >
      {mark.provider ? (
        <Icon tone="inactive" className="size-full" />
      ) : (
        <Icon className="poracode-provider-icon__svg" />
      )}
    </span>
  );
}

export function Artmarks({ compact }) {
  const cols = compact ? 6 : 9;
  const gridWidth = cols * 40 + (cols - 1) * 8;
  const cell = { width: 40, height: 40, display: "grid", placeItems: "center" };
  return (
    <section
      className="kit-artmarks"
      style={{ display: "grid", gap: 12, width: gridWidth, justifyItems: "center" }}
    >
      <div
        style={{
          display: "grid",
          gridTemplateColumns: `repeat(${cols}, 40px)`,
          gap: 8,
        }}
      >
        {providerMarks.map((mark) => (
          <div key={mark.kind} style={cell}>
            <Mark mark={mark} size={16} />
          </div>
        ))}
      </div>
      <div style={{ display: "flex", gap: 8, alignItems: "center", height: 40 }}>
        {providerMarks.length
          ? SIZES.map((size) => (
              <div key={size} style={cell}>
                <Mark mark={providerMarks[0]} size={size} />
              </div>
            ))
          : null}
      </div>
    </section>
  );
}

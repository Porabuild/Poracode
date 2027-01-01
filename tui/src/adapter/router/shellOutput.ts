import { stripAnsiPreservingLayout } from "@/shared/ansi";

const cap = 64 * 1024;

// Parse controls before trimming the tail. A PTY chunk can end in the
// middle of a CSI or OSC, and OSC payloads can exceed the whole buffer.
export function shellOutput() {
  let text = "";
  let truncated = false;
  let state: "plain" | "escape" | "csi" | "osc" | "terminator" = "plain";
  let csi = "";
  const compact = () => {
    if (text.length <= cap) return;
    truncated = true;
    let start = text.length - cap;
    const code = text.charCodeAt(start);
    if (code >= 0xdc00 && code <= 0xdfff) start++;
    text = text.slice(start);
  };
  return {
    append(chunk: string) {
      let start = 0;
      for (let i = 0; i < chunk.length; i++) {
        if (state === "plain") {
          const esc = chunk.indexOf("\x1b", i);
          if (esc === -1) break;
          text += chunk.slice(start, esc);
          i = esc;
          state = "escape";
        } else {
          const ch = chunk[i]!;
          if (state === "escape") {
            if (ch === "]") state = "osc";
            else if (ch === "[") {
              state = "csi";
              csi = "\x1b[";
            } else state = "plain";
          } else if (state === "csi") {
            if (ch >= "@" && ch <= "~") {
              if (csi.length < 64) text += stripAnsiPreservingLayout(csi + ch);
              state = "plain";
            } else if (csi.length < 64) csi += ch;
          } else if (ch === "\x07" || (state === "terminator" && ch === "\\")) state = "plain";
          else state = ch === "\x1b" ? "terminator" : "osc";
        }
        start = i + 1;
      }
      if (state === "plain") text += chunk.slice(start);
      if (text.length > cap * 2) compact();
    },
    finish() {
      compact();
      return { text: truncated ? "[earlier shell output omitted]\n" + text : text, truncated };
    },
  };
}

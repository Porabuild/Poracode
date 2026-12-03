import { describe, it, expect } from "vitest";
import { extractOscEvents, extractOscEventsFromPtyStream, parseOsc7501Body } from "./osc";

describe("extractOscEvents", () => {
  it("returns empty arrays and unchanged data when no OSC sequences present", () => {
    const data = "hello world\x1b[32mgreen text\x1b[0m";
    expect(extractOscEvents(data)).toEqual({
      cleaned: "hello world\x1b[32mgreen text\x1b[0m",
      notifications: [],
      titles: [],
      shell: [],
      programStatus: [],
    });
  });

  // ── OSC 9 ──────────────────────────────────────────────

  describe("OSC 9 (simple notify)", () => {
    it("extracts OSC 9 with BEL terminator", () => {
      const data = "before\x1b]9;Build complete\x07after";
      expect(extractOscEvents(data)).toEqual({
        cleaned: "beforeafter",
        notifications: [{ code: 9, title: "", body: "Build complete", payload: undefined }],
        titles: [],
        shell: [],
        programStatus: [],
      });
    });

    it("extracts OSC 9 with ST (ESC \\) terminator", () => {
      const data = "\x1b]9;Done\x1b\\rest";
      expect(extractOscEvents(data)).toEqual({
        cleaned: "rest",
        notifications: [{ code: 9, title: "", body: "Done", payload: undefined }],
        titles: [],
        shell: [],
        programStatus: [],
      });
    });

    it("parses JSON body in OSC 9", () => {
      const json = '{"event":"stop","agent":"claude"}';
      const data = `\x1b]9;${json}\x07`;
      expect(extractOscEvents(data)).toEqual({
        cleaned: "",
        notifications: [
          {
            code: 9,
            title: "",
            body: '{"event":"stop","agent":"claude"}',
            payload: { event: "stop", agent: "claude" },
          },
        ],
        titles: [],
        shell: [],
        programStatus: [],
      });
    });
  });

  // ── OSC 777 ────────────────────────────────────────────

  describe("OSC 777 (RXVT notify)", () => {
    it("extracts OSC 777 with title and body", () => {
      const data = "\x1b]777;notify;Claude Code;Session complete\x07";
      expect(extractOscEvents(data)).toEqual({
        cleaned: "",
        notifications: [
          {
            code: 777,
            title: "Claude Code",
            body: "Session complete",
            payload: undefined,
          },
        ],
        titles: [],
        shell: [],
        programStatus: [],
      });
    });

    it("extracts OSC 777 with JSON body", () => {
      const json = '{"event":"idle_prompt","agent":"claude","v":1}';
      const data = `prefix\x1b]777;notify;warp://cli-agent;${json}\x07suffix`;
      expect(extractOscEvents(data)).toEqual({
        cleaned: "prefixsuffix",
        notifications: [
          {
            code: 777,
            title: "warp://cli-agent",
            body: '{"event":"idle_prompt","agent":"claude","v":1}',
            payload: { event: "idle_prompt", agent: "claude", v: 1 },
          },
        ],
        titles: [],
        shell: [],
        programStatus: [],
      });
    });

    it("extracts OSC 777 with ST terminator", () => {
      const data = "\x1b]777;notify;Title;Body\x1b\\";
      expect(extractOscEvents(data)).toEqual({
        cleaned: "",
        notifications: [{ code: 777, title: "Title", body: "Body", payload: undefined }],
        titles: [],
        shell: [],
        programStatus: [],
      });
    });

    it("handles empty body in OSC 777", () => {
      const data = "\x1b]777;notify;Alert;\x07";
      expect(extractOscEvents(data)).toEqual({
        cleaned: "",
        notifications: [{ code: 777, title: "Alert", body: "", payload: undefined }],
        titles: [],
        shell: [],
        programStatus: [],
      });
    });
  });

  // ── OSC 99 ─────────────────────────────────────────────

  describe("OSC 99 (Kitty notify)", () => {
    it("extracts title payload", () => {
      const data = "\x1b]99;i=1;e=1;d=0;p=title:Build Complete\x1b\\";
      expect(extractOscEvents(data)).toEqual({
        cleaned: "",
        notifications: [
          {
            code: 99,
            title: "Build Complete",
            body: "",
            payload: undefined,
          },
        ],
        titles: [],
        shell: [],
        programStatus: [],
      });
    });

    it("extracts body payload", () => {
      const data = "\x1b]99;i=1;d=1;p=body:All tests passed\x07";
      expect(extractOscEvents(data)).toEqual({
        cleaned: "",
        notifications: [
          {
            code: 99,
            title: "",
            body: "All tests passed",
            payload: undefined,
          },
        ],
        titles: [],
        shell: [],
        programStatus: [],
      });
    });

    it("handles subtitle as body", () => {
      const data = "\x1b]99;i=1;p=subtitle:Project X\x07";
      expect(extractOscEvents(data)).toEqual({
        cleaned: "",
        notifications: [{ code: 99, title: "", body: "Project X", payload: undefined }],
        titles: [],
        shell: [],
        programStatus: [],
      });
    });
  });

  // ── OSC 0 / 1 / 2 — window/icon title ─────────────────

  describe("OSC 0/1/2 (window/icon title)", () => {
    it("extracts OSC 0 title with BEL terminator", () => {
      const data = "before\x1b]0;My Window Title\x07after";
      expect(extractOscEvents(data)).toEqual({
        cleaned: "beforeafter",
        notifications: [],
        titles: [{ code: 0, text: "My Window Title" }],
        shell: [],
        programStatus: [],
      });
    });

    it("extracts OSC 2 title with ST terminator", () => {
      const data = "\x1b]2;Pure window title\x1b\\";
      expect(extractOscEvents(data)).toEqual({
        cleaned: "",
        notifications: [],
        titles: [{ code: 2, text: "Pure window title" }],
        shell: [],
        programStatus: [],
      });
    });

    it("extracts OSC 1 icon name", () => {
      const data = "\x1b]1;IconName\x07";
      expect(extractOscEvents(data)).toEqual({
        cleaned: "",
        notifications: [],
        titles: [{ code: 1, text: "IconName" }],
        shell: [],
        programStatus: [],
      });
    });

    it("extracts Claude-style braille-spinner title", () => {
      const data = "\x1b]0;⠂ Add jump to bottom button\x07";
      expect(extractOscEvents(data)).toEqual({
        cleaned: "",
        notifications: [],
        titles: [{ code: 0, text: "⠂ Add jump to bottom button" }],
        shell: [],
        programStatus: [],
      });
    });

    it("extracts multiple titles from one chunk", () => {
      const data = "\x1b]0;first\x07middle\x1b]0;second\x07";
      expect(extractOscEvents(data)).toEqual({
        cleaned: "middle",
        notifications: [],
        titles: [
          { code: 0, text: "first" },
          { code: 0, text: "second" },
        ],
        shell: [],
        programStatus: [],
      });
    });

    it("does NOT match OSC 7 (cwd) as a title", () => {
      const data = "\x1b]7;file:///home\x07";
      expect(extractOscEvents(data)).toEqual({
        cleaned: data,
        notifications: [],
        titles: [],
        shell: [],
        programStatus: [],
      });
    });

    it("does NOT match unrelated multi-digit codes 11 / 1337 as titles", () => {
      const data = "\x1b]11;rgb:ff/ff/ff\x07\x1b]1337;something\x07";
      expect(extractOscEvents(data)).toEqual({
        cleaned: data,
        notifications: [],
        titles: [],
        shell: [],
        programStatus: [],
      });
    });
  });

  // ── OSC 633 (VS Code shell integration) ──────────────

  describe("OSC 633 (VS Code shell integration)", () => {
    it("extracts marker A (prompt-start) with BEL terminator", () => {
      const data = "before\x1b]633;A\x07after";
      expect(extractOscEvents(data)).toEqual({
        cleaned: "beforeafter",
        notifications: [],
        titles: [],
        shell: [{ code: 633, kind: "prompt-start" }],
        programStatus: [],
      });
    });

    it("extracts marker B (prompt-end) with ST terminator", () => {
      const data = "\x1b]633;B\x1b\\rest";
      expect(extractOscEvents(data)).toEqual({
        cleaned: "rest",
        notifications: [],
        titles: [],
        shell: [{ code: 633, kind: "prompt-end" }],
        programStatus: [],
      });
    });

    it("extracts marker C (command-pre-exec)", () => {
      const data = "\x1b]633;C\x07";
      expect(extractOscEvents(data)).toEqual({
        cleaned: "",
        notifications: [],
        titles: [],
        shell: [{ code: 633, kind: "command-pre-exec" }],
        programStatus: [],
      });
    });

    it("extracts marker D with exit code 0", () => {
      const data = "\x1b]633;D;0\x07";
      expect(extractOscEvents(data)).toEqual({
        cleaned: "",
        notifications: [],
        titles: [],
        shell: [{ code: 633, kind: "command-finished", exitCode: 0 }],
        programStatus: [],
      });
    });

    it("extracts marker D with non-zero exit code", () => {
      const data = "\x1b]633;D;137\x07";
      expect(extractOscEvents(data)).toEqual({
        cleaned: "",
        notifications: [],
        titles: [],
        shell: [{ code: 633, kind: "command-finished", exitCode: 137 }],
        programStatus: [],
      });
    });

    it("extracts marker D without exit code", () => {
      const data = "\x1b]633;D\x07";
      expect(extractOscEvents(data)).toEqual({
        cleaned: "",
        notifications: [],
        titles: [],
        shell: [{ code: 633, kind: "command-finished", exitCode: undefined }],
        programStatus: [],
      });
    });

    it("treats non-numeric exit code as undefined", () => {
      const data = "\x1b]633;D;abc\x07";
      expect(extractOscEvents(data)).toEqual({
        cleaned: "",
        notifications: [],
        titles: [],
        shell: [{ code: 633, kind: "command-finished", exitCode: undefined }],
        programStatus: [],
      });
    });

    it("extracts marker E with command line and no nonce", () => {
      const data = "\x1b]633;E;echo hello\x07";
      expect(extractOscEvents(data)).toEqual({
        cleaned: "",
        notifications: [],
        titles: [],
        shell: [
          {
            code: 633,
            kind: "command-line",
            command: "echo hello",
            nonce: undefined,
          },
        ],
        programStatus: [],
      });
    });

    it("extracts marker E with command line and nonce", () => {
      const data = "\x1b]633;E;echo hello;abc123\x07";
      expect(extractOscEvents(data)).toEqual({
        cleaned: "",
        notifications: [],
        titles: [],
        shell: [
          {
            code: 633,
            kind: "command-line",
            command: "echo hello",
            nonce: "abc123",
          },
        ],
        programStatus: [],
      });
    });

    it("decodes \\\\ to literal backslash in command line", () => {
      // Input bytes: OSC 633 ; E ; echo \\ BEL
      const data = "\x1b]633;E;echo \\\\\x07";
      expect(extractOscEvents(data)).toEqual({
        cleaned: "",
        notifications: [],
        titles: [],
        shell: [
          {
            code: 633,
            kind: "command-line",
            command: "echo \\",
            nonce: undefined,
          },
        ],
        programStatus: [],
      });
    });

    it("decodes \\xNN hex escapes in command line (e.g. \\x3b → ;)", () => {
      // Input represents: echo a;b — with the inner ; encoded as \x3b so it
      // doesn't terminate the command argument.
      const data = "\x1b]633;E;echo a\\x3bb\x07";
      expect(extractOscEvents(data)).toEqual({
        cleaned: "",
        notifications: [],
        titles: [],
        shell: [
          {
            code: 633,
            kind: "command-line",
            command: "echo a;b",
            nonce: undefined,
          },
        ],
        programStatus: [],
      });
    });

    it("extracts marker P with Cwd property", () => {
      const data = "\x1b]633;P;Cwd=/home/user/project\x07";
      expect(extractOscEvents(data)).toEqual({
        cleaned: "",
        notifications: [],
        titles: [],
        shell: [
          {
            code: 633,
            kind: "property",
            key: "Cwd",
            value: "/home/user/project",
          },
        ],
        programStatus: [],
      });
    });

    it("decodes \\xNN escapes in property value", () => {
      // Cwd containing an encoded space (\x20).
      const data = "\x1b]633;P;Cwd=/path/with\\x20space\x07";
      expect(extractOscEvents(data)).toEqual({
        cleaned: "",
        notifications: [],
        titles: [],
        shell: [
          {
            code: 633,
            kind: "property",
            key: "Cwd",
            value: "/path/with space",
          },
        ],
        programStatus: [],
      });
    });

    it("ignores unknown markers", () => {
      const data = "before\x1b]633;Z;ignored\x07after";
      expect(extractOscEvents(data)).toEqual({
        cleaned: "beforeafter",
        notifications: [],
        titles: [],
        shell: [],
        programStatus: [],
      });
    });

    it("ignores malformed body with no marker", () => {
      const data = "before\x1b]633;\x07after";
      expect(extractOscEvents(data)).toEqual({
        cleaned: "beforeafter",
        notifications: [],
        titles: [],
        shell: [],
        programStatus: [],
      });
    });

    it("ignores marker P without `=` separator", () => {
      const data = "\x1b]633;P;NoEqualsHere\x07";
      expect(extractOscEvents(data)).toEqual({
        cleaned: "",
        notifications: [],
        titles: [],
        shell: [],
        programStatus: [],
      });
    });

    it("does NOT match unrelated codes 633x / 6330", () => {
      const data = "\x1b]6330;A\x07\x1b]633A;A\x07";
      expect(extractOscEvents(data)).toEqual({
        cleaned: data,
        notifications: [],
        titles: [],
        shell: [],
        programStatus: [],
      });
    });

    it("interleaves OSC 633 events with OSC 9 notifications and titles", () => {
      const data =
        "\x1b]0;Window\x07" +
        "\x1b]633;A\x07" +
        "\x1b]633;E;ls\x07" +
        "\x1b]633;C\x07" +
        "\x1b]9;ping\x07" +
        "\x1b]633;D;0\x07";
      expect(extractOscEvents(data)).toEqual({
        cleaned: "",
        notifications: [{ code: 9, title: "", body: "ping", payload: undefined }],
        titles: [{ code: 0, text: "Window" }],
        shell: [
          { code: 633, kind: "prompt-start" },
          {
            code: 633,
            kind: "command-line",
            command: "ls",
            nonce: undefined,
          },
          { code: 633, kind: "command-pre-exec" },
          { code: 633, kind: "command-finished", exitCode: 0 },
        ],
        programStatus: [],
      });
    });
  });

  // ── OSC 133 (FinalTerm/iTerm2 shell integration) ─────

  describe("OSC 133 (FinalTerm/iTerm2 shell integration)", () => {
    it("extracts marker A (prompt-start)", () => {
      const data = "before\x1b]133;A\x07after";
      expect(extractOscEvents(data)).toEqual({
        cleaned: "beforeafter",
        notifications: [],
        titles: [],
        shell: [{ code: 133, kind: "prompt-start" }],
        programStatus: [],
      });
    });

    it("extracts marker B (prompt-end) with ST terminator", () => {
      const data = "\x1b]133;B\x1b\\rest";
      expect(extractOscEvents(data)).toEqual({
        cleaned: "rest",
        notifications: [],
        titles: [],
        shell: [{ code: 133, kind: "prompt-end" }],
        programStatus: [],
      });
    });

    it("extracts marker C (command-pre-exec) — Copilot turn-start signal", () => {
      const data = "\x1b]133;C\x07";
      expect(extractOscEvents(data)).toEqual({
        cleaned: "",
        notifications: [],
        titles: [],
        shell: [{ code: 133, kind: "command-pre-exec" }],
        programStatus: [],
      });
    });

    it("extracts marker D with exit code", () => {
      const data = "\x1b]133;D;0\x07";
      expect(extractOscEvents(data)).toEqual({
        cleaned: "",
        notifications: [],
        titles: [],
        shell: [{ code: 133, kind: "command-finished", exitCode: 0 }],
        programStatus: [],
      });
    });

    it("extracts marker D without exit code — Copilot turn-end signal", () => {
      const data = "\x1b]133;D\x07";
      expect(extractOscEvents(data)).toEqual({
        cleaned: "",
        notifications: [],
        titles: [],
        shell: [{ code: 133, kind: "command-finished", exitCode: undefined }],
        programStatus: [],
      });
    });

    it("ignores unknown markers (E/P are 633-only)", () => {
      const data = "\x1b]133;E;echo\x07\x1b]133;P;Cwd=/tmp\x07";
      expect(extractOscEvents(data)).toEqual({
        cleaned: "",
        notifications: [],
        titles: [],
        shell: [],
        programStatus: [],
      });
    });

    it("does NOT match unrelated codes 1330 / 13", () => {
      const data = "\x1b]1330;A\x07\x1b]13;A\x07";
      expect(extractOscEvents(data)).toEqual({
        cleaned: data,
        notifications: [],
        titles: [],
        shell: [],
        programStatus: [],
      });
    });

    it("coexists with OSC 9 progress and OSC 0 titles in a real Copilot turn", () => {
      // Approximation of what a Copilot turn looks like on the wire.
      const data =
        "\x1b]0;GitHub Copilot\x07" +
        "\x1b]133;C\x07" +
        "\x1b]9;4;3;0\x07" +
        "\x1b]9;4;0;0\x07" +
        "\x1b]133;D\x07";
      expect(extractOscEvents(data)).toEqual({
        cleaned: "",
        notifications: [
          { code: 9, title: "", body: "4;3;0", payload: undefined },
          { code: 9, title: "", body: "4;0;0", payload: undefined },
        ],
        titles: [{ code: 0, text: "GitHub Copilot" }],
        shell: [
          { code: 133, kind: "command-pre-exec" },
          { code: 133, kind: "command-finished", exitCode: undefined },
        ],
        programStatus: [],
      });
    });
  });

  // ── OSC 7501 (Program Status Protocol) ────────────────

  describe("OSC 7501 (Program Status Protocol)", () => {
    it("extracts the idle state", () => {
      const data = "\x1b]7501;state=idle:app=demo\x1b\\";
      expect(extractOscEvents(data)).toEqual({
        cleaned: "",
        notifications: [],
        titles: [],
        shell: [],
        programStatus: [{ code: 7501, state: "idle", kind: undefined, app: "demo" }],
      });
    });

    it("extracts the working state", () => {
      const data = "\x1b]7501;state=working:app=demo\x1b\\";
      expect(extractOscEvents(data)).toEqual({
        cleaned: "",
        notifications: [],
        titles: [],
        shell: [],
        programStatus: [{ code: 7501, state: "working", kind: undefined, app: "demo" }],
      });
    });

    it("extracts the blocked state", () => {
      const data = "\x1b]7501;state=blocked:app=demo\x1b\\";
      expect(extractOscEvents(data)).toEqual({
        cleaned: "",
        notifications: [],
        titles: [],
        shell: [],
        programStatus: [{ code: 7501, state: "blocked", kind: undefined, app: "demo" }],
      });
    });

    it("extracts the done state", () => {
      const data = "\x1b]7501;state=done:app=demo\x1b\\";
      expect(extractOscEvents(data)).toEqual({
        cleaned: "",
        notifications: [],
        titles: [],
        shell: [],
        programStatus: [{ code: 7501, state: "done", kind: undefined, app: "demo" }],
      });
    });

    it("extracts the error state", () => {
      const data = "\x1b]7501;state=error:app=demo\x1b\\";
      expect(extractOscEvents(data)).toEqual({
        cleaned: "",
        notifications: [],
        titles: [],
        shell: [],
        programStatus: [{ code: 7501, state: "error", kind: undefined, app: "demo" }],
      });
    });

    it("extracts the clear state", () => {
      const data = "\x1b]7501;state=clear:app=demo\x1b\\";
      expect(extractOscEvents(data)).toEqual({
        cleaned: "",
        notifications: [],
        titles: [],
        shell: [],
        programStatus: [{ code: 7501, state: "clear", kind: undefined, app: "demo" }],
      });
    });

    it("extracts blocked with permission kind and ignores the message field", () => {
      const data =
        "\x1b]7501;state=blocked:kind=permission:app=demo:msg=UnVuIG5wbSB0ZXN0Pw==\x1b\\";
      expect(extractOscEvents(data)).toEqual({
        cleaned: "",
        notifications: [],
        titles: [],
        shell: [],
        programStatus: [
          {
            code: 7501,
            state: "blocked",
            kind: "permission",
            app: "demo",
          },
        ],
      });
    });

    it("extracts blocked with question kind", () => {
      const data = "\x1b]7501;state=blocked:kind=question:app=demo\x07";
      expect(extractOscEvents(data)).toEqual({
        cleaned: "",
        notifications: [],
        titles: [],
        shell: [],
        programStatus: [
          {
            code: 7501,
            state: "blocked",
            kind: "question",
            app: "demo",
          },
        ],
      });
    });

    it("accepts a BEL terminator", () => {
      const data = "before\x1b]7501;state=working:app=demo\x07after";
      expect(extractOscEvents(data)).toEqual({
        cleaned: "beforeafter",
        notifications: [],
        titles: [],
        shell: [],
        programStatus: [{ code: 7501, state: "working", kind: undefined, app: "demo" }],
      });
    });

    it("ignores an unknown state but still removes the sequence", () => {
      const data = "before\x1b]7501;state=sleeping:app=demo\x07after";
      expect(extractOscEvents(data)).toEqual({
        cleaned: "beforeafter",
        notifications: [],
        titles: [],
        shell: [],
        programStatus: [],
      });
    });

    it("ignores unknown extra keys", () => {
      const data = "\x1b]7501;state=done:app=demo:extra=ignored:another=1\x1b\\";
      expect(extractOscEvents(data)).toEqual({
        cleaned: "",
        notifications: [],
        titles: [],
        shell: [],
        programStatus: [{ code: 7501, state: "done", kind: undefined, app: "demo" }],
      });
    });
  });

  // ── Multiple notifications ────────────────────────────

  describe("multiple notifications", () => {
    it("extracts multiple OSC sequences from a single data chunk", () => {
      const data = "line1\x1b]777;notify;A;First\x07line2\x1b]9;Second\x07line3";
      expect(extractOscEvents(data)).toEqual({
        cleaned: "line1line2line3",
        notifications: [
          { code: 777, title: "A", body: "First", payload: undefined },
          { code: 9, title: "", body: "Second", payload: undefined },
        ],
        titles: [],
        shell: [],
        programStatus: [],
      });
    });

    it("interleaves titles and notifications", () => {
      const data = "\x1b]0;Title A\x07mid\x1b]9;Notify\x07\x1b]0;Title B\x07";
      expect(extractOscEvents(data)).toEqual({
        cleaned: "mid",
        notifications: [{ code: 9, title: "", body: "Notify", payload: undefined }],
        titles: [
          { code: 0, text: "Title A" },
          { code: 0, text: "Title B" },
        ],
        shell: [],
        programStatus: [],
      });
    });
  });

  // ── Edge cases ────────────────────────────────────────

  describe("edge cases", () => {
    it("handles malformed JSON body gracefully", () => {
      const data = "\x1b]777;notify;Title;{broken json\x07";
      expect(extractOscEvents(data)).toEqual({
        cleaned: "",
        notifications: [
          {
            code: 777,
            title: "Title",
            body: "{broken json",
            payload: undefined,
          },
        ],
        titles: [],
        shell: [],
        programStatus: [],
      });
    });

    it("handles empty data", () => {
      expect(extractOscEvents("")).toEqual({
        cleaned: "",
        notifications: [],
        titles: [],
        shell: [],
        programStatus: [],
      });
    });

    it("does not parse JSON arrays as payload", () => {
      const data = "\x1b]777;notify;T;[1,2,3]\x07";
      expect(extractOscEvents(data)).toEqual({
        cleaned: "",
        notifications: [
          {
            code: 777,
            title: "T",
            body: "[1,2,3]",
            payload: undefined,
          },
        ],
        titles: [],
        shell: [],
        programStatus: [],
      });
    });
  });
});

describe("extractOscEventsFromPtyStream", () => {
  it("reconstructs OSC 633 split across two PTY chunks", () => {
    const a = "before\x1b]633;D";
    const b = ";0\x07after";
    const r1 = extractOscEventsFromPtyStream("", a);
    expect(r1).toEqual({
      carryOut: "\x1b]633;D",
      notifications: [],
      titles: [],
      shell: [],
      programStatus: [],
      cleaned: "before",
    });
    const r2 = extractOscEventsFromPtyStream(r1.carryOut, b);
    expect(r2).toEqual({
      carryOut: "",
      notifications: [],
      titles: [],
      shell: [{ code: 633, kind: "command-finished", exitCode: 0 }],
      programStatus: [],
      cleaned: "after",
    });
  });

  it("reconstructs OSC 133 split across two PTY chunks", () => {
    const a = "before\x1b]133;D";
    const b = "\x07after";
    const r1 = extractOscEventsFromPtyStream("", a);
    expect(r1).toEqual({
      carryOut: "\x1b]133;D",
      notifications: [],
      titles: [],
      shell: [],
      programStatus: [],
      cleaned: "before",
    });
    const r2 = extractOscEventsFromPtyStream(r1.carryOut, b);
    expect(r2).toEqual({
      carryOut: "",
      notifications: [],
      titles: [],
      shell: [{ code: 133, kind: "command-finished", exitCode: undefined }],
      programStatus: [],
      cleaned: "after",
    });
  });

  it("reconstructs OSC 7501 split across two PTY chunks", () => {
    const a = "before\x1b]7501;state=working:app=demo";
    const b = "\x1b\\after";
    const r1 = extractOscEventsFromPtyStream("", a);
    expect(r1).toEqual({
      carryOut: "\x1b]7501;state=working:app=demo",
      notifications: [],
      titles: [],
      shell: [],
      programStatus: [],
      cleaned: "before",
    });
    const r2 = extractOscEventsFromPtyStream(r1.carryOut, b);
    expect(r2).toEqual({
      carryOut: "",
      notifications: [],
      titles: [],
      shell: [],
      programStatus: [{ code: 7501, state: "working", kind: undefined, app: "demo" }],
      cleaned: "after",
    });
  });

  it("reconstructs OSC 9 split across two PTY chunks (carry buffer)", () => {
    const a = "before\x1b]9;agent-tur";
    const b = "n-complete\x07after";
    const r1 = extractOscEventsFromPtyStream("", a);
    expect(r1).toEqual({
      carryOut: "\x1b]9;agent-tur",
      notifications: [],
      titles: [],
      shell: [],
      programStatus: [],
      cleaned: "before",
    });
    const r2 = extractOscEventsFromPtyStream(r1.carryOut, b);
    expect(r2).toEqual({
      carryOut: "",
      notifications: [{ code: 9, title: "", body: "agent-turn-complete", payload: undefined }],
      titles: [],
      shell: [],
      programStatus: [],
      cleaned: "after",
    });
  });

  it("reconstructs OSC 0 title split across two PTY chunks", () => {
    const a = "before\x1b]0;⠂ Add jump to";
    const b = " bottom\x07after";
    const r1 = extractOscEventsFromPtyStream("", a);
    expect(r1).toEqual({
      carryOut: "\x1b]0;⠂ Add jump to",
      notifications: [],
      titles: [],
      shell: [],
      programStatus: [],
      cleaned: "before",
    });
    const r2 = extractOscEventsFromPtyStream(r1.carryOut, b);
    expect(r2).toEqual({
      carryOut: "",
      notifications: [],
      titles: [{ code: 0, text: "⠂ Add jump to bottom" }],
      shell: [],
      programStatus: [],
      cleaned: "after",
    });
  });

  it("keeps a 65535-character carry below the cap", () => {
    const incompleteOsc = "\x1b]9;agent-tur";
    const carryIn = "p".repeat(65535 - incompleteOsc.length) + incompleteOsc;
    expect(extractOscEventsFromPtyStream(carryIn, "n-complete\x07after")).toEqual({
      carryOut: "",
      notifications: [
        {
          code: 9,
          title: "",
          body: "agent-turn-complete",
          payload: undefined,
        },
      ],
      titles: [],
      shell: [],
      programStatus: [],
      cleaned: "p".repeat(65535 - incompleteOsc.length) + "after",
    });
  });

  it("keeps a 65536-character carry at the cap", () => {
    const incompleteOsc = "\x1b]9;agent-tur";
    const carryIn = "p".repeat(65536 - incompleteOsc.length) + incompleteOsc;
    expect(extractOscEventsFromPtyStream(carryIn, "n-complete\x07after")).toEqual({
      carryOut: "",
      notifications: [
        {
          code: 9,
          title: "",
          body: "agent-turn-complete",
          payload: undefined,
        },
      ],
      titles: [],
      shell: [],
      programStatus: [],
      cleaned: "p".repeat(65536 - incompleteOsc.length) + "after",
    });
  });

  it("drops a 65537-character carry above the cap", () => {
    const incompleteOsc = "\x1b]9;agent-tur";
    const carryIn = "p".repeat(65537 - incompleteOsc.length) + incompleteOsc;
    expect(extractOscEventsFromPtyStream(carryIn, "n-complete\x07after")).toEqual({
      carryOut: "",
      notifications: [],
      titles: [],
      shell: [],
      programStatus: [],
      cleaned: "n-complete\x07after",
    });
  });
});

describe("parseOsc7501Body", () => {
  it("an empty body", () => {
    expect(parseOsc7501Body("")).toBeNull();
  });

  it("a body without a state field", () => {
    expect(parseOsc7501Body("kind=permission:app=demo")).toBeNull();
  });

  it("an empty state value", () => {
    expect(parseOsc7501Body("state=:app=demo")).toBeNull();
  });

  it("an unrecognized state", () => {
    expect(parseOsc7501Body("state=sleeping:app=demo")).toBeNull();
  });

  it("fields without a key or equals sign are ignored", () => {
    expect(parseOsc7501Body("state=working:=orphan:plainword:app=demo")).toEqual({
      code: 7501,
      state: "working",
      kind: undefined,
      app: "demo",
    });
  });

  it("empty kind and app values become undefined", () => {
    expect(parseOsc7501Body("state=blocked:kind=:app=")).toEqual({
      code: 7501,
      state: "blocked",
      kind: undefined,
      app: undefined,
    });
  });

  it("splits each field at the first equals sign", () => {
    expect(parseOsc7501Body("state=working:app=a=b")).toEqual({
      code: 7501,
      state: "working",
      kind: undefined,
      app: "a=b",
    });
  });

  it("a fully populated body", () => {
    expect(parseOsc7501Body("state=blocked:kind=permission:app=demo")).toEqual({
      code: 7501,
      state: "blocked",
      kind: "permission",
      app: "demo",
    });
  });
});

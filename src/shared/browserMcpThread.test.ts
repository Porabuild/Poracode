import { describe, expect, it } from "vitest";
import { decodeThreadIdentity, encodeThreadQuery, threadGroupColor } from "./browserMcpThread";

describe("MCP endpoint identity", () => {
  it("preserves restrictions on provider-level endpoints without a thread id", () => {
    const url = encodeThreadQuery("http://localhost/mcp?existing=value", {
      disabledTools: ["create_thread", "send_to_thread"],
    });
    expect(decodeThreadIdentity(url)).toEqual({
      disabledTools: ["create_thread", "send_to_thread"],
    });
    expect(new URL(url).searchParams.get("existing")).toBe("value");
  });

  it("round-trips existing thread identity and restrictions", () => {
    const identity = {
      threadId: "thread & one",
      title: "A title & query?",
      disabledTools: ["read_thread"],
      deviceProof: "proof+value",
    };
    expect(decodeThreadIdentity(encodeThreadQuery("http://localhost/mcp", identity))).toEqual(
      identity,
    );
  });

  it("round-trips pooled mode cleanly", () => {
    const encoded = encodeThreadQuery("http://localhost/mcp", {
      pooled: true,
      threadId: "ignored-in-pooled",
      disabledTools: ["click"],
    });
    expect(encoded).toContain("pooled=1");
    expect(encoded).toContain("disable=click");
    expect(decodeThreadIdentity(encoded)).toEqual({
      pooled: true,
      disabledTools: ["click"],
    });
  });
});

describe("encodeThreadQuery", () => {
  it("an empty identity leaves the base URL unchanged", () => {
    expect(encodeThreadQuery("http://localhost/mcp", {})).toBe("http://localhost/mcp");
  });

  it("an undefined identity leaves the base URL unchanged", () => {
    expect(encodeThreadQuery("http://localhost/mcp", undefined)).toBe("http://localhost/mcp");
  });

  it("appends restrictions to a URL with a pre-existing query", () => {
    expect(
      encodeThreadQuery("http://localhost/mcp?existing=value", {
        disabledTools: ["create_thread", "send_to_thread"],
      }),
    ).toBe("http://localhost/mcp?existing=value&disable=create_thread&disable=send_to_thread");
  });

  it("omits a title when the thread id is missing", () => {
    expect(encodeThreadQuery("http://localhost/mcp", { title: "  Some title  " })).toBe(
      "http://localhost/mcp",
    );
  });

  it("encodes a thread id without a title", () => {
    expect(encodeThreadQuery("http://localhost/mcp", { threadId: "t1" })).toBe(
      "http://localhost/mcp?thread=t1",
    );
  });

  it("trims a title before encoding", () => {
    expect(encodeThreadQuery("http://localhost/mcp", { threadId: "t1", title: "  hello  " })).toBe(
      "http://localhost/mcp?thread=t1&title=hello",
    );
  });

  it("keeps a 79-character title", () => {
    expect(
      encodeThreadQuery("http://localhost/mcp", { threadId: "t", title: "a".repeat(79) }),
    ).toBe(`http://localhost/mcp?thread=t&title=${"a".repeat(79)}`);
  });

  it("keeps an 80-character title", () => {
    expect(
      encodeThreadQuery("http://localhost/mcp", { threadId: "t", title: "a".repeat(80) }),
    ).toBe(`http://localhost/mcp?thread=t&title=${"a".repeat(80)}`);
  });

  it("truncates an 81-character title to 80", () => {
    expect(
      encodeThreadQuery("http://localhost/mcp", { threadId: "t", title: "a".repeat(81) }),
    ).toBe(`http://localhost/mcp?thread=t&title=${"a".repeat(80)}`);
  });

  it("writes pooled identity without thread, title, or deviceProof", () => {
    expect(
      encodeThreadQuery("http://localhost/mcp", {
        pooled: true,
        threadId: "ignored",
        title: "ignored",
        deviceProof: "p",
        disabledTools: ["click"],
      }),
    ).toBe("http://localhost/mcp?pooled=1&disable=click");
  });
});

describe("decodeThreadIdentity", () => {
  it("an empty URL", () => {
    expect(decodeThreadIdentity("")).toEqual({});
  });

  it("an undefined URL", () => {
    expect(decodeThreadIdentity(undefined)).toEqual({});
  });

  it("a malformed URL", () => {
    expect(decodeThreadIdentity("http://[")).toEqual({});
  });

  it("a URL with only restrictions", () => {
    expect(decodeThreadIdentity("http://localhost/mcp?disable=click&disable=read_thread")).toEqual({
      disabledTools: ["click", "read_thread"],
    });
  });

  it("a URL with empty disable values keeps only the named tools", () => {
    expect(decodeThreadIdentity("http://localhost/mcp?disable=&disable=click&disable=")).toEqual({
      disabledTools: ["click"],
    });
  });

  it("a URL with a pre-existing query and restrictions", () => {
    expect(
      decodeThreadIdentity(
        "http://localhost/mcp?existing=value&disable=create_thread&disable=send_to_thread",
      ),
    ).toEqual({ disabledTools: ["create_thread", "send_to_thread"] });
  });

  it("a pooled URL with every parameter", () => {
    expect(
      decodeThreadIdentity(
        "http://localhost/mcp?pooled=1&thread=x&title=Some+title&deviceProof=p&disable=click",
      ),
    ).toEqual({
      pooled: true,
      threadId: "x",
      title: "Some title",
      disabledTools: ["click"],
      deviceProof: "p",
    });
  });
});

describe("threadGroupColor", () => {
  it("an empty thread id", () => {
    expect(threadGroupColor("")).toBe("orange");
  });

  it("the single letter a", () => {
    expect(threadGroupColor("a")).toBe("yellow");
  });

  it("the word xyz", () => {
    expect(threadGroupColor("xyz")).toBe("red");
  });

  it("the single letter z", () => {
    expect(threadGroupColor("z")).toBe("blue");
  });

  it("the single letter b", () => {
    expect(threadGroupColor("b")).toBe("purple");
  });

  it("the single letter c", () => {
    expect(threadGroupColor("c")).toBe("green");
  });

  it("a thread id with a digit", () => {
    expect(threadGroupColor("thread-1")).toBe("cyan");
  });
});

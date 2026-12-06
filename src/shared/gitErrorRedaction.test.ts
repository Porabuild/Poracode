import { describe, expect, it } from "vitest";
import { attachErrorDetails } from "@/shared/messages";
import { formatGitErrorForLog } from "./gitErrorRedaction";

describe("formatGitErrorForLog", () => {
  it("replaces URLs, including query tokens and userinfo credentials", () => {
    const logged = formatGitErrorForLog(
      new Error(
        "unable to access https://example.com/repo.git?token=SECRET123 and https://user:pw@example.com/x",
      ),
    );

    expect(logged).toBe("unable to access <url> and <url>");
    expect(logged).not.toContain("SECRET123");
    expect(logged).not.toContain("user:pw");
  });

  it("accepts a non-Error value", () => {
    expect(formatGitErrorForLog("remote hung up")).toBe("remote hung up");
  });

  it("redacts forge tokens outside URLs", () => {
    const token = `ghp_${"A1b2C3d4E5".repeat(4).slice(0, 36)}`;
    const logged = formatGitErrorForLog(new Error(`remote rejected ${token} as invalid`));

    expect(logged).toBe("remote rejected <redacted> as invalid");
    expect(logged).not.toContain(token);
  });

  it("redacts fine-grained and GitLab tokens", () => {
    const logged = formatGitErrorForLog(
      new Error(`a github_pat_${"x".repeat(30)} b glpat-${"y".repeat(24)} c`),
    );

    expect(logged).toBe("a <redacted> b <redacted> c");
  });

  it.each([
    ["token=abc123", "token=<redacted>"],
    ["password: hunter2", "password: <redacted>"],
    ["Authorization: Bearer xyz", "Authorization: <redacted>"],
    ["Authorization: Basic dXNlcjpwdw==", "Authorization: <redacted>"],
    ["api_key = k-9", "api_key = <redacted>"],
    ['"access_token": "abc123"', '"access_token": "<redacted>"'],
    ["'refresh_token'='abc'", "'refresh_token'='<redacted>'"],
    ["access_token=abc", "access_token=<redacted>"],
    ["client_secret: abc", "client_secret: <redacted>"],
    ['{"password":"hunter2"}', '{"password":"<redacted>"}'],
    ["X-Api-Key: abc", "X-Api-Key: <redacted>"],
    ["x-apikey=abc", "x-apikey=<redacted>"],
    ["AWS_SECRET_ACCESS_KEY=abc", "AWS_SECRET_ACCESS_KEY=<redacted>"],
    ["db_credentials: abc", "db_credentials: <redacted>"],
    ["PASSWD=abc", "PASSWD=<redacted>"],
    ['"authorization": "Bearer xyz"', '"authorization": "<redacted>"'],
  ])("redacts the credential assignment in %j", (input, expected) => {
    expect(formatGitErrorForLog(new Error(`fatal: ${input} rejected`))).toBe(
      `fatal: ${expected} rejected`,
    );
  });

  it("redacts every credential in a JSON object and ends each value at its quote or comma", () => {
    const logged = formatGitErrorForLog(
      new Error('response {"access_token":"a1","refresh_token":"b2","scope":"repo"} rejected'),
    );

    expect(logged).toBe(
      'response {"access_token":"<redacted>","refresh_token":"<redacted>","scope":"repo"} rejected',
    );
  });

  it("redacts a quoted value through its closing quote, spaces and escapes included", () => {
    const logged = formatGitErrorForLog(
      new Error('"password": "correct horse \\"battery\\" staple" and password: "unterminated'),
    );

    expect(logged).toBe('"password": "<redacted>" and password: "<redacted>');
    expect(logged).not.toContain("horse");
    expect(logged).not.toContain("staple");
    expect(logged).not.toContain("unterminated");
  });

  it.each([
    ["Authorization: Token my-short-secret-123", "Authorization: <redacted>"],
    ['authorization=Digest username="u", response="abc"', "authorization=<redacted>"],
    ['{"Authorization": "Token abc123"}', '{"Authorization": "<redacted>"}'],
    ["Authorization: Bearer xyz", "Authorization: <redacted>"],
  ])("redacts the whole Authorization value in %j", (input, expected) => {
    const logged = formatGitErrorForLog(new Error(`fatal: ${input}`));

    expect(logged).toBe(`fatal: ${expected}`);
    expect(logged).not.toContain("my-short-secret");
    expect(logged).not.toContain("abc");
    expect(logged).not.toContain("<redacted> <redacted>");
  });

  it("ends an Authorization value at the end of its line", () => {
    const logged = formatGitErrorForLog(
      new Error("fatal: x\nAuthorization: Negotiate YII=\nnext line"),
    );

    expect(logged).toBe("fatal: x Authorization: <redacted> next line");
    expect(logged).not.toContain("YII");
  });

  it("redacts a bare bearer credential", () => {
    expect(formatGitErrorForLog(new Error("sent Bearer abc.def-ghi header"))).toBe(
      "sent Bearer <redacted> header",
    );
  });

  it.each([
    "fatal: could not read Username",
    "Permission denied (publickey).",
    "fatal: Could not read from remote repository.",
    "remote: Invalid username or password.",
    "the token expired and the secret rotated",
    "fatal: Authentication failed",
    "error: key_exchange failed: no matching host key type",
  ])("leaves ordinary prose unchanged: %j", (message) => {
    expect(formatGitErrorForLog(new Error(message))).toBe(message);
  });

  it("scans a very long run of word characters in linear time", () => {
    const started = performance.now();
    const logged = formatGitErrorForLog(new Error(`${"a-".repeat(150_000)} token=abc`));

    expect(logged.length).toBeLessThanOrEqual(301);
    expect(performance.now() - started).toBeLessThan(2000);
  });

  it("still redacts a URL whose scheme is preceded by a long word-character run", () => {
    const logged = formatGitErrorForLog(new Error(`${"a".repeat(80)}://user:pw@host/x end`));

    expect(logged).not.toContain("user:pw");
    expect(logged).toContain("<url>");
  });

  it("redacts opaque runs of 40 or more characters", () => {
    const hex = "0123456789abcdef".repeat(4);
    const logged = formatGitErrorForLog(new Error(`bad object ${hex} in pack`));

    expect(logged).toBe("bad object <redacted> in pack");
    expect(logged).not.toContain(hex);
  });

  it("keeps ordinary words and short identifiers", () => {
    expect(formatGitErrorForLog(new Error("couldn't resolve host 'example.com' (abc1234)"))).toBe(
      "couldn't resolve host 'example.com' (abc1234)",
    );
  });

  it("collapses whitespace and newlines to single spaces", () => {
    expect(formatGitErrorForLog(new Error("  fatal:\n\tcould not\r\n\r\nfetch   origin \n"))).toBe(
      "fatal: could not fetch origin",
    );
  });

  it("caps long messages at 300 characters plus an ellipsis", () => {
    const logged = formatGitErrorForLog(new Error("word ".repeat(200)));

    expect(logged).toHaveLength(301);
    expect(logged.endsWith("…")).toBe(true);
    expect(formatGitErrorForLog(new Error("x".repeat(30)))).toBe("x".repeat(30));
  });

  it("does not cap a message of exactly 300 characters", () => {
    const text = `${"ab ".repeat(99)}ab`;

    expect(text).toHaveLength(299);
    expect(formatGitErrorForLog(new Error(`${text}c`))).toHaveLength(300);
    expect(formatGitErrorForLog(new Error(`${text}cd`))).toHaveLength(301);
  });

  it("drops the attached details block and leaves no NUL character", () => {
    const logged = formatGitErrorForLog(
      attachErrorDetails("Git fetch failed", "fatal: stderr line one\nstderr line two"),
    );

    expect(logged).toBe("Git fetch failed");
    expect(logged).not.toContain("\0");
  });

  it("falls back to the details when the summary is empty", () => {
    const logged = formatGitErrorForLog(attachErrorDetails("", "fatal: only details"));

    // attachErrorDetails returns the details after a sentinel even for an empty summary.
    expect(logged).toBe("fatal: only details");
    expect(logged).not.toContain("\0");
  });
});

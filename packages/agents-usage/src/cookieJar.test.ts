import { describe, expect, it } from "vitest";
import {
  applySetCookies,
  CookieJar,
  parseCookieHeader,
  parseSetCookie,
  serializeCookieHeader,
} from "./cookieJar";

describe("parseCookieHeader", () => {
  it("keeps insertion order and tolerates padding and empty segments", () => {
    expect([...parseCookieHeader(" a=1;; b = 2 ; c=3 ")]).toEqual([
      ["a", "1"],
      ["b", "2"],
      ["c", "3"],
    ]);
  });

  it("skips segments with no name", () => {
    expect([...parseCookieHeader("=orphan; a=1")]).toEqual([["a", "1"]]);
  });

  it("keeps a value containing '=' intact", () => {
    expect(parseCookieHeader("t=abc==").get("t")).toBe("abc==");
  });

  it("an empty header produces an empty map", () => {
    expect([...parseCookieHeader("")]).toEqual([]);
  });

  it("a repeated name overwrites the value without moving its slot", () => {
    expect([...parseCookieHeader("a=1; b=2; a=3")]).toEqual([
      ["a", "3"],
      ["b", "2"],
    ]);
  });
});

describe("serializeCookieHeader", () => {
  it("joins name/value pairs in insertion order", () => {
    expect(
      serializeCookieHeader(
        new Map<string, string>([
          ["a", "1"],
          ["b", "2"],
        ]),
      ),
    ).toBe("a=1; b=2");
  });

  it("an empty map produces an empty header", () => {
    expect(serializeCookieHeader(new Map<string, string>())).toBe("");
  });

  it("keeps a value containing '=' intact", () => {
    expect(serializeCookieHeader(new Map<string, string>([["t", "abc=="]]))).toBe("t=abc==");
  });
});

describe("parseSetCookie", () => {
  it("reads the name/value pair and ignores attributes", () => {
    expect(parseSetCookie("login_aliyunid_ticket=fresh; Path=/; HttpOnly; Secure")).toEqual({
      name: "login_aliyunid_ticket",
      value: "fresh",
      deleted: false,
    });
  });

  it("an empty value is a deletion", () => {
    expect(parseSetCookie("sid=; Path=/")).toEqual({ name: "sid", value: "", deleted: true });
  });

  it("Max-Age=0 is a deletion", () => {
    expect(parseSetCookie("sid=x; Max-Age=0")).toEqual({ name: "sid", value: "x", deleted: true });
  });

  it("a lowercase max-age=-1 is a deletion", () => {
    expect(parseSetCookie("sid=x; max-age=-1")).toEqual({ name: "sid", value: "x", deleted: true });
  });

  it("Max-Age=3600 is not a deletion", () => {
    expect(parseSetCookie("sid=x; Max-Age=3600")).toEqual({
      name: "sid",
      value: "x",
      deleted: false,
    });
  });

  it("a line with no '=' is rejected", () => {
    expect(parseSetCookie("novalue")).toBeUndefined();
  });

  it("a line with an empty name is rejected", () => {
    expect(parseSetCookie("=orphan")).toBeUndefined();
  });

  it("an empty line is rejected", () => {
    expect(parseSetCookie("")).toBeUndefined();
  });

  it("matches Max-Age case-insensitively", () => {
    expect(parseSetCookie("sid=x; MAX-AGE=0")).toEqual({
      name: "sid",
      value: "x",
      deleted: true,
    });
  });

  it("uses the first Max-Age when it deletes and a later one is positive", () => {
    expect(parseSetCookie("sid=x; Max-Age=0; Max-Age=3600")).toEqual({
      name: "sid",
      value: "x",
      deleted: true,
    });
  });

  it("uses the first Max-Age when it is positive and a later one deletes", () => {
    expect(parseSetCookie("sid=x; Max-Age=3600; Max-Age=0")).toEqual({
      name: "sid",
      value: "x",
      deleted: false,
    });
  });

  it("ignores a non-numeric Max-Age", () => {
    expect(parseSetCookie("sid=x; Max-Age=abc")).toEqual({
      name: "sid",
      value: "x",
      deleted: false,
    });
  });
});

describe("applySetCookies", () => {
  it("reports no change when the server repeats the value it was sent", () => {
    const cookies = parseCookieHeader("a=1");
    expect(applySetCookies(cookies, ["a=1; Path=/"])).toBe(false);
    expect([...cookies]).toEqual([["a", "1"]]);
  });

  it("adds, replaces, and removes without disturbing untouched cookies", () => {
    const cookies = parseCookieHeader("a=1; b=2");
    expect(applySetCookies(cookies, ["b=3", "c=4", "a=; Max-Age=0"])).toBe(true);
    expect([...cookies]).toEqual([
      ["b", "3"],
      ["c", "4"],
    ]);
  });

  it("ignores a deletion for a cookie it never held", () => {
    const cookies = parseCookieHeader("a=1");
    expect(applySetCookies(cookies, ["gone=; Max-Age=0"])).toBe(false);
    expect([...cookies]).toEqual([["a", "1"]]);
  });

  it("replacing a cookie keeps its original slot", () => {
    const cookies = parseCookieHeader("a=1; b=2");
    expect(applySetCookies(cookies, ["a=9"])).toBe(true);
    expect([...cookies]).toEqual([
      ["a", "9"],
      ["b", "2"],
    ]);
  });

  it("a Max-Age deletion removes a cookie even with a value", () => {
    const cookies = parseCookieHeader("a=1; b=2");
    expect(applySetCookies(cookies, ["a=gone; Max-Age=0"])).toBe(true);
    expect([...cookies]).toEqual([["b", "2"]]);
  });

  it("ignores a malformed Set-Cookie line", () => {
    const cookies = parseCookieHeader("a=1");
    expect(applySetCookies(cookies, ["novalue"])).toBe(false);
    expect([...cookies]).toEqual([["a", "1"]]);
  });

  it("an empty list of Set-Cookie lines changes nothing", () => {
    const cookies = parseCookieHeader("a=1");
    expect(applySetCookies(cookies, [])).toBe(false);
    expect([...cookies]).toEqual([["a", "1"]]);
  });
});

describe("CookieJar", () => {
  it("starts unrotated and round-trips the captured header", () => {
    const jar = new CookieJar("login_aliyunid_ticket=old; cna=anon");
    expect(jar.rotated).toBe(false);
    expect(jar.header).toBe("login_aliyunid_ticket=old; cna=anon");
  });

  it("absorbs a rotated ticket and reports it, leaving other cookies in place", () => {
    const jar = new CookieJar("login_aliyunid_ticket=old; cna=anon");
    jar.absorb({ setCookies: ["login_aliyunid_ticket=new; Path=/; HttpOnly"] });
    expect(jar.rotated).toBe(true);
    expect(jar.header).toBe("login_aliyunid_ticket=new; cna=anon");
  });

  it("absorb(undefined) is a no-op", () => {
    const jar = new CookieJar("a=1");
    jar.absorb(undefined);
    expect(jar.rotated).toBe(false);
    expect(jar.header).toBe("a=1");
  });

  it("absorb({}) is a no-op", () => {
    const jar = new CookieJar("a=1");
    jar.absorb({});
    expect(jar.rotated).toBe(false);
    expect(jar.header).toBe("a=1");
  });

  it("absorb({ setCookies: [] }) is a no-op", () => {
    const jar = new CookieJar("a=1");
    jar.absorb({ setCookies: [] });
    expect(jar.rotated).toBe(false);
    expect(jar.header).toBe("a=1");
  });

  it('absorb({ setCookies: ["a=1"] }) is a no-op for an echoed value', () => {
    const jar = new CookieJar("a=1");
    jar.absorb({ setCookies: ["a=1"] });
    expect(jar.rotated).toBe(false);
    expect(jar.header).toBe("a=1");
  });

  it("stays rotated once a later response changes nothing", () => {
    const jar = new CookieJar("a=1");
    jar.absorb({ setCookies: ["a=2"] });
    jar.absorb({ setCookies: ["a=2"] });
    expect(jar.rotated).toBe(true);
    expect(jar.header).toBe("a=2");
  });

  it("absorb(null) is a no-op", () => {
    const jar = new CookieJar("a=1");
    jar.absorb(null);
    expect(jar.rotated).toBe(false);
    expect(jar.header).toBe("a=1");
  });
});

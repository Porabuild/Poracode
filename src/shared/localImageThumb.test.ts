import { describe, expect, it } from "vitest";
import {
  localImageThumbUrl,
  MAX_LOCAL_IMAGE_THUMB_PX,
  readLocalImageThumbPx,
} from "./localImageThumb";

const local = "poracode-local://local/C:/Users/me/shot%201.png";

describe("localImageThumbUrl", () => {
  it("local, 55.2", () => {
    expect(localImageThumbUrl("poracode-local://local/C:/Users/me/shot%201.png", 55.2)).toBe(
      "poracode-local://local/C:/Users/me/shot%201.png?thumb=56",
    );
  });

  it("lightcode-local://local/tmp/a.png, 64", () => {
    expect(localImageThumbUrl("lightcode-local://local/tmp/a.png", 64)).toBe(
      "lightcode-local://local/tmp/a.png?thumb=64",
    );
  });

  it("`${local}?v=3`, 64", () => {
    expect(localImageThumbUrl("poracode-local://local/C:/Users/me/shot%201.png?v=3", 64)).toBe(
      "poracode-local://local/C:/Users/me/shot%201.png?v=3&thumb=64",
    );
  });

  it("blob:http://x/1, 64", () => {
    expect(localImageThumbUrl("blob:http://x/1", 64)).toBeNull();
  });

  it("https://host/image?path=/a.png, 64", () => {
    expect(localImageThumbUrl("https://host/image?path=/a.png", 64)).toBeNull();
  });

  it("local, 0", () => {
    expect(localImageThumbUrl("poracode-local://local/C:/Users/me/shot%201.png", 0)).toBeNull();
  });

  it("local, Number.NaN", () => {
    expect(
      localImageThumbUrl("poracode-local://local/C:/Users/me/shot%201.png", Number.NaN),
    ).toBeNull();
  });

  it("caps the requested size", () => {
    expect(localImageThumbUrl(local, 99_999)).toBe(`${local}?thumb=${MAX_LOCAL_IMAGE_THUMB_PX}`);
  });
});

describe("readLocalImageThumbPx", () => {
  it("round-trips the builder and rejects anything else", () => {
    expect(readLocalImageThumbPx(localImageThumbUrl(`${local}?v=3`, 64)!)).toBe(64);
    expect(readLocalImageThumbPx(local)).toBeNull();
    expect(readLocalImageThumbPx(`${local}?thumb=0`)).toBeNull();
    expect(readLocalImageThumbPx(`${local}?thumb=12px`)).toBeNull();
    expect(readLocalImageThumbPx(`${local}?thumb=${MAX_LOCAL_IMAGE_THUMB_PX + 1}`)).toBeNull();
  });
});

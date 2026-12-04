// @vitest-environment node

import { describe, expect, it } from "vitest";
import { shouldDownloadFilePathOnClick } from "./filePathChipActions";

describe("shouldDownloadFilePathOnClick", () => {
  it.each<[string, boolean]>([
    ["/tmp/report.pdf", false],
    ["/tmp/report.csv", false],
    ["/tmp/report.png", false],
    ["/tmp/report.docx", true],
    ["/tmp/report.xlsx", true],
  ])("%s returns %s", (path, expected) => {
    expect(shouldDownloadFilePathOnClick(path)).toBe(expected);
  });
});

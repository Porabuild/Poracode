import { expect, it } from "vitest";
import { writerResponseLines } from "./writerResponseLines";

it("delivers complete writer replies across fragmented and coalesced reads", () => {
  const lines: string[] = [];
  const read = writerResponseLines((line) => lines.push(line));
  const large = JSON.stringify({ id: 1, text: "é".repeat(512 * 1024) });
  for (let offset = 0; offset < large.length; offset += 4096) {
    read(large.slice(offset, offset + 4096));
  }
  expect(lines).toEqual([]);
  read('\n \r\n{"id":2}\n{"id":');
  expect(lines).toEqual([large, '{"id":2}']);
  read("3}\n");
  expect(lines.at(-1)).toBe('{"id":3}');
});

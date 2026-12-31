import assert from "node:assert/strict";
import { hash } from "node:crypto";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { dir } from "./runtime.mjs";

// A fixed, public replay. Downloads are opt-in and confined to the caller's
// output directory. Neither package performs any I/O at runtime.
async function input(name, url) {
  const file = join(dir, name);
  if (existsSync(file)) return readFileSync(file);
  const response = await fetch(url, { signal: AbortSignal.timeout(45000) });
  if (!response.ok) throw new Error(url + " returned " + response.status);
  const data = Buffer.from(await response.arrayBuffer());
  writeFileSync(file, data, { flag: "wx" });
  return data;
}

const spec = await input("commonmark.json", "https://spec.commonmark.org/0.31.2/spec.json");
assert.equal(
  hash("sha256", spec),
  "d431b29d97b6f73e69d547109cf5081578fac931e72afe95639ebe766c1b2a20",
);
const chats = await input(
  "chat.json",
  "https://datasets-server.huggingface.co/rows?dataset=HuggingFaceH4%2Fultrachat_200k&config=default&split=test_sft&offset=0&length=80",
);
const { rows } = JSON.parse(chats);
const indexes = [55, 63, 77, 32, ...Array.from({ length: 32 }, (_, i) => i)];
const replies = indexes.map((i) => {
  assert.equal(rows[i].row_idx, i);
  assert.deepEqual(rows[i].truncated_cells, []);
  return rows[i].row.messages
    .filter((m) => m.role === "assistant")
    .map((m) => m.content)
    .join("\n\n");
});
const transcript = Buffer.from(replies.join("\n\n")).subarray(0, 51200);
assert.equal(
  hash("sha256", transcript),
  "0412ed4970ce3288f9101743bae6d6f050a183867227cd7d051215dc5d2f1ec5",
);
writeFileSync(join(dir, "transcript.md"), transcript);
console.log(
  JSON.parse(spec).length +
    " CommonMark examples and " +
    transcript.length +
    " bytes of public assistant output",
);

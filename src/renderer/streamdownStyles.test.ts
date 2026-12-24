// @vitest-environment node

import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const renderer = dirname(fileURLToPath(import.meta.url));
const dist = join(renderer, "../../node_modules/streamdown/dist");

it("generates the direction-aware spacing utilities Streamdown's markup relies on", () => {
  const markup = readdirSync(dist)
    .filter((file) => file.endsWith(".js"))
    .map((file) => readFileSync(join(dist, file), "utf8"))
    .join("\n");
  const used = new Set(
    [...markup.matchAll(/(?<=["' ])(?:ps|pe|ms|me|start|end)-\d+(?=["' ])/g)].map(([name]) => name),
  );
  const inline = /@source inline\("([^"]+)"\)/.exec(
    readFileSync(join(renderer, "tailwind.css"), "utf8"),
  );

  // `ms-1` comes from scanning our own source; `start-2` has never been styled here.
  expect([...used].sort()).toEqual([...inline![1]!.split(" "), "ms-1", "start-2"].sort());
});

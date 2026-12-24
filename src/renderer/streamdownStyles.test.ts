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
    [
      ...markup.matchAll(
        /(?<=["'` ])(?:[^\s"'`]+:)?-?(?:ps|pe|ms|me|start|end|border-s|border-e|rounded-s|rounded-e)-[\w.]+(?=["'` ])/g,
      ),
    ].map(([name]) => name),
  );
  const inline = /@source inline\("([^"]+)"\)/.exec(
    readFileSync(join(renderer, "tailwind.css"), "utf8"),
  );

  // Streamdown also uses these, but the app has never styled them.
  const unstyled = ["start-2", "border-s-4", "[li_&]:ps-6"];
  expect([...used].sort()).toEqual([...inline![1]!.split(" "), ...unstyled].sort());
});

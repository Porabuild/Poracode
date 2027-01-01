import { readFile, writeFile, copyFile } from "node:fs/promises";
import { join } from "node:path";
import { assignOwners, ownersFor } from "./owners.mjs";
import { inspectPairedState } from "../ui-diff.mjs";

// Only referenceFinding in states.mjs verifies original-frame identity
// and gesture ownership. A diagnosis applies only to its failed gestures.
const gestures = {
  HOVER_LIVENESS: "hover",
  KEYBOARD_FOCUS_VISIBLE: "focus",
  PRESS_LIVENESS: "pressed",
  PRESS_DISTINCT_FROM_HOVER: "pressed",
};

export function referenceNoop(states, name, state) {
  const ref = states.find((row) => row.source === "ref" && row.label === name);
  const blood = states.find((row) => row.source === "blood" && row.label === name);
  if (
    !ref?.referenceIssue ||
    ref.status !== 2 ||
    blood?.status !== 0 ||
    blood.passed !== 7 ||
    blood.failed.length
  )
    return null;
  return ref.failed.some((check) => gestures[check] === state) ? ref.referenceIssue : null;
}

export async function pairedStates(job, spec) {
  const owners = ownersFor(spec, job.surface);
  const sources = ["ref", "blood"];
  const trees = await Promise.all(
    [job.ref, job.after].map(async (file) =>
      JSON.parse(await readFile(file.replace(/\.png$/u, ".json"), "utf8")),
    ),
  );
  const slots = trees.map((tree, i) => assignOwners(owners, tree, sources[i]));
  const reports = [];
  for (const [index, { name }] of owners.entries()) {
    const slug = name.toLowerCase().replaceAll(" ", "-");
    const targets = slots.map((rows) => rows[index].control);
    const states = ["hover", "focus", "pressed"];
    // Only selection-changing controls have a selected frame. Other buttons
    // have a release frame, already audited by uidiff states.
    if (
      job.scene === "kit-inputs" &&
      ["Collapsed", "Enable alerts", "Include changes"].includes(name)
    )
      states.push("selected");
    for (const state of states) {
      const files = [];
      for (const [i, source] of sources.entries()) {
        const dir = join(job.dir, "states", source, slug);
        const file = join(dir, state + ".png");
        if (state === "selected") await copyFile(join(dir, "click-after.png"), file);
        // Geometry belongs to the mounted owner. A changed select has its own
        // post-click export, including the new accessible name.
        const tree =
          state === "selected" && name === "Collapsed"
            ? JSON.parse(await readFile(join(dir, "click-after.json"), "utf8"))
            : trees[i];
        // Native replay exports a fresh control tree on every gesture.
        if (source === "ref" || job.surface !== "electron" || state === "selected")
          await writeFile(join(dir, state + ".json"), JSON.stringify(tree) + "\n");
        files.push(file);
      }
      const out = join(job.dir, "states", "paired", slug, state);
      const raw = await inspectPairedState(files, out, job.dpr, state, targets);
      const issue = referenceNoop(job.states, name, state);
      reports.push({ name, ...raw, ...(issue ? { referenceNoop: issue } : {}) });
    }
  }
  return reports;
}

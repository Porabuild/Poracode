// Live runner for `visual_parity.py --verify-motion`.
//   node blood/tests/motion-run.mjs '{"scenes":[],"themes":[],"compareReference":false}'
import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { repo } from "./host.mjs";
import { liveApp, requireBuilds } from "./live-app.mjs";
import { contactGrid, uidiffJson, uidiffVersion } from "./live-report.mjs";
import {
  GROUPS,
  IDLE_STATES,
  TRANSITIONS,
  capture,
  differingShare,
  idleProbe,
  observeIdle,
} from "./motion-capture.mjs";
import {
  LIMITS,
  analyzeIdle,
  analyzeReduced,
  analyzeTransition,
  classify,
  exitCode,
  metrics,
  referenceDrift,
  summarize,
} from "./motion-check.mjs";

const OUT = join(repo, "tmp/pr-shots/blood/motion");
const VIEWPORT = { width: 1280, height: 800, dpr: 1 };
const RUNTIME_PROBE = "dialog-open";

const options = {
  scenes: [],
  themes: [],
  compareReference: false,
  strictTeleports: false,
  keep: false,
  ...JSON.parse(process.argv[2] ?? "{}"),
};
const themes = options.themes.length ? options.themes : ["dark"];
const groups = options.scenes.length ? options.scenes : GROUPS;
const unknown = groups.filter((group) => !GROUPS.includes(group));
if (unknown.length) throw Error("Unknown motion scene: " + unknown.join(", "));
const transitions = TRANSITIONS.filter((t) => groups.includes(t.group));
const idleStates = IDLE_STATES.filter((s) => groups.includes(s.group));
if (!idleStates.length) idleStates.push(IDLE_STATES[0]);

const path = (file) => relative(repo, file);
const entries = [];
const failingCards = [];

function report(entry, card) {
  entries.push(entry);
  const label = [entry.check, entry.id, entry.theme].join(" ");
  console.log((entry.violations.length ? "FAIL " : "pass ") + label);
  for (const v of entry.violations) console.log("  " + v.kind + ": " + v.detail);
  if (entry.violations.length && card)
    failingCards.push({
      file: card,
      title: label,
      lines: entry.violations.map((v) => v.kind + ": " + v.detail),
    });
}

const describe = (shot) => ({ metrics: metrics(shot.summary), keyframes: path(shot.keyframes) });

// A control that cannot be reached is a finding about the client, and the other
// checks still run. Anything else is a harness error.
async function shoot(client, transition, check, theme, dir, extra = {}) {
  try {
    return await capture(client, transition, dir, { ...options, ...extra });
  } catch (error) {
    if (error.name !== "TimeoutError") throw error;
    const file = dir + "-unreachable.png";
    await mkdir(dirname(file), { recursive: true });
    await client.page.screenshot({ path: file });
    const lines = error.message.split("\n");
    const waiting = lines.find((line) => line.includes("waiting for"));
    const detail = [lines[0], waiting?.trim()].filter(Boolean).join(" ").slice(0, 300);
    report(
      { check, id: transition.id, theme, violations: [{ kind: "unreachable", detail }] },
      file,
    );
    return null;
  }
}

async function checkTransition(clients, transition, theme) {
  const dir = (variant) => join(OUT, theme, transition.id, variant);

  const normal = await shoot(clients.blood, transition, "transition", theme, dir("blood"));
  if (!normal) return;
  report(
    {
      check: "transition",
      id: transition.id,
      theme,
      expected: transition.expected,
      endState: normal.endState,
      ...describe(normal),
      violations: analyzeTransition(normal.summary, {
        expected: transition.expected,
        changed: normal.changed,
        endState: normal.endState,
        strictTeleports: options.strictTeleports,
      }),
    },
    normal.keyframes,
  );

  const reduced = await shoot(
    clients.bloodReduced,
    transition,
    "reduced-motion",
    theme,
    dir("blood-reduced"),
  );
  if (reduced) await checkReduced(transition, theme, normal, reduced);
  if (options.compareReference) await checkReference(clients, transition, theme, normal, dir);
  await normal.discard();
  await reduced?.discard();
}

async function checkReduced(transition, theme, normal, reduced) {
  const endDiff = await differingShare(normal.final, reduced.final);
  report(
    {
      check: "reduced-motion",
      id: transition.id,
      theme,
      endState: reduced.endState,
      endDiff,
      ...describe(reduced),
      violations: analyzeReduced(reduced.summary, {
        changed: reduced.changed,
        endState: reduced.endState,
        endDiff,
      }),
    },
    reduced.keyframes,
  );
}

async function checkReference(clients, transition, theme, normal, dir) {
  const reference = await shoot(clients.reference, transition, "reference", theme, dir("react"));
  if (!reference) return;
  const drift = referenceDrift(transition.expected, reference.summary);
  // Frame-by-frame overlap across two renderers is informative, not a gate.
  const sequence = uidiffJson([
    "sequence",
    reference.framesDir,
    normal.framesDir,
    "--normalize-progress",
    "--fps",
    String(LIMITS.fps),
    "--min-iou",
    "0.90",
    "--json",
    "--no-images",
  ]);
  report(
    {
      check: "reference",
      id: transition.id,
      theme,
      classification: classify(reference.summary),
      endState: reference.endState,
      ...describe(reference),
      sequence: {
        status: sequence.status,
        mean_iou: sequence.mean_iou,
        settle_iou: sequence.settle_iou,
        duration_ratio: sequence.duration_ratio,
        max_after_step_jump: sequence.max_after_step_jump,
      },
      violations: [
        ...(drift ? [{ kind: "expectation-drift", detail: drift }] : []),
        ...(reference.endState
          ? []
          : [{ kind: "wrong-end-state", detail: "the reference did not reach the state" }]),
      ],
    },
    reference.keyframes,
  );
  await reference.discard();
}

// The media preference can change while the app is running.
async function checkRuntimeToggle(clients, theme) {
  const transition = TRANSITIONS.find((t) => t.id === RUNTIME_PROBE);
  const subjects = [
    ["blood", clients.blood],
    ...(clients.reference ? [["react", clients.reference]] : []),
  ];
  for (const [name, client] of subjects) {
    const shot = await shoot(
      client,
      transition,
      "reduced-motion-runtime",
      theme,
      join(OUT, theme, "runtime-toggle", name),
      { beforeTrigger: (page) => page.emulateMedia({ reducedMotion: "reduce" }) },
    );
    await client.page.emulateMedia({ reducedMotion: "no-preference" });
    if (!shot) continue;
    report(
      {
        check: "reduced-motion-runtime",
        id: name + "-" + transition.id,
        theme,
        ...describe(shot),
        violations: analyzeReduced(shot.summary, {
          changed: shot.changed,
          endState: shot.endState,
        }),
      },
      shot.keyframes,
    );
    await shot.discard();
  }
}

await requireBuilds({ reference: options.compareReference });
const version = uidiffVersion();
await rm(OUT, { recursive: true, force: true });
await mkdir(OUT, { recursive: true });
await liveApp(async ({ open }) => {
  for (const theme of themes) {
    const base = { ...VIEWPORT, theme };
    const clients = {
      blood: await open({ ...base, clock: true }),
      bloodReduced: await open({ ...base, clock: true, reducedMotion: "reduce" }),
      reference: options.compareReference
        ? await open({ ...base, clock: true, reference: true })
        : null,
    };
    for (const transition of transitions) await checkTransition(clients, transition, theme);
    await checkRuntimeToggle(clients, theme);
    // The fake clock would hide real frame scheduling, so idle gets its own page.
    const idle = await open({ ...base, init: idleProbe });
    for (const state of idleStates) {
      const observed = await observeIdle(idle, state);
      report({
        check: "idle",
        id: state.id,
        theme,
        ...observed,
        violations: analyzeIdle(observed),
      });
    }
    for (const client of [clients.blood, clients.bloodReduced, clients.reference, idle])
      if (client?.failures.length)
        report({
          check: "page-error",
          id: "client",
          theme,
          violations: client.failures.map((detail) => ({ kind: "page-error", detail })),
        });
  }
});

const summary = summarize(entries);
const contact = failingCards.length
  ? path(await contactGrid(join(OUT, "motion-contact.png"), failingCards, { columns: 2 }))
  : null;
const reportFile = join(OUT, "motion-report.json");
await writeFile(
  reportFile,
  JSON.stringify(
    {
      schema: 1,
      uidiff: version,
      viewport: VIEWPORT,
      themes,
      limits: LIMITS,
      strictTeleports: options.strictTeleports,
      compareReference: options.compareReference,
      contact,
      summary,
      results: entries,
    },
    null,
    2,
  ) + "\n",
);
if (summary.status === "empty") throw Error("No motion checks ran");
console.log(
  "motion " +
    summary.status +
    " " +
    summary.failed +
    "/" +
    summary.checked +
    " failing " +
    JSON.stringify(summary.byKind) +
    " report " +
    path(reportFile),
);
process.exitCode = exitCode(summary);

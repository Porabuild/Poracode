// Live runner for `visual_parity.py --verify-motion`.
//   node blood/tests/motion-run.mjs '{"scenes":[],"themes":[],"compareReference":false}'
import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { repo } from "./host.mjs";
import { liveApp, requireBuilds } from "./live-app.mjs";
import { contactGrid, formatUnreachable, uidiffJson, uidiffVersion } from "./live-report.mjs";
import { exitCode, restoreAfter, summarize } from "./live-rules.mjs";
import {
  GROUPS,
  IDLE_STATES,
  TRANSITIONS,
  capture,
  captureDiff,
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
  metrics,
  referenceDrift,
} from "./motion-check.mjs";

const OUT = join(repo, "tmp/pr-shots/blood/motion");
const VIEWPORT = { width: 1280, height: 800, dpr: 1 };
const RUNTIME_PROBE = "dialog-open";
const RUNTIME_CHECK = "reduced-motion-runtime";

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
async function unreachable(error, client, entry, file) {
  if (error.name !== "TimeoutError") throw error;
  await mkdir(dirname(file), { recursive: true });
  await client.page.screenshot({ path: file });
  const violations = [{ kind: "unreachable", detail: formatUnreachable(error) }];
  report({ ...entry, violations }, file);
}

async function shoot(client, transition, check, theme, dir, { id = transition.id, ...extra } = {}) {
  try {
    return await capture(client, transition, dir, { keep: options.keep, ...extra });
  } catch (error) {
    await unreachable(error, client, { check, id, theme }, dir + "-unreachable.png");
    return null;
  }
}

async function checkTransition(clients, transition, theme) {
  const dir = (variant) => join(OUT, theme, transition.id, variant);

  const normal = await shoot(clients.blood, transition, "transition", theme, dir("blood"));
  if (!normal) return;
  try {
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
    if (reduced)
      try {
        await checkReduced(transition, theme, normal, reduced);
      } finally {
        await reduced.discard();
      }
    if (options.compareReference) await checkReference(clients, transition, theme, normal, dir);
  } finally {
    await normal.discard();
  }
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
  try {
    reportReference(transition, theme, normal, reference);
  } finally {
    await reference.discard();
  }
}

function reportReference(transition, theme, normal, reference) {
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
}

// The media preference can change while the app is running.
async function checkRuntimeToggle(clients, theme) {
  const transition = TRANSITIONS.find((t) => t.id === RUNTIME_PROBE);
  const subjects = [
    ["blood", clients.blood],
    ...(clients.reference ? [["react", clients.reference]] : []),
  ];
  for (const [name, client] of subjects) {
    const dir = join(OUT, theme, "runtime-toggle", name);
    const id = name + "-" + transition.id;
    // Earlier transitions leave the app on other pages, so the result to match is
    // captured from the same state, right before.
    const full = await shoot(client, transition, RUNTIME_CHECK, theme, dir + "-full", { id });
    if (!full) continue;
    try {
      await checkToggled(client, id, transition, theme, full, dir);
    } finally {
      await full.discard();
    }
  }
}

async function checkToggled(client, id, transition, theme, full, dir) {
  let shot;
  let captured = false;
  try {
    shot = await shoot(client, transition, RUNTIME_CHECK, theme, dir, {
      id,
      beforeTrigger: (page) => page.emulateMedia({ reducedMotion: "reduce" }),
    });
    captured = true;
  } finally {
    await restoreAfter(captured, () =>
      client.page.emulateMedia({ reducedMotion: "no-preference" }),
    );
  }
  if (!shot) return;
  try {
    // The two captures can already differ before the trigger, as the reference's
    // text smoothing does, and that is not the transition's doing.
    const { startDiff, endDiff } = await captureDiff(full, shot);
    report(
      {
        check: RUNTIME_CHECK,
        id,
        theme,
        endState: shot.endState,
        startDiff,
        endDiff,
        ...describe(shot),
        violations: analyzeReduced(shot.summary, {
          changed: shot.changed,
          endState: shot.endState,
          startDiff,
          endDiff,
        }),
      },
      shot.keyframes,
    );
  } finally {
    await shot.discard();
  }
}

// Reports what the page threw while it was checked, then closes it.
async function retire(client, name, theme) {
  if (!client) return;
  if (client.failures.length)
    report({
      check: "page-error",
      id: name,
      theme,
      violations: client.failures.map((detail) => ({ kind: "page-error", detail })),
    });
  await client.close();
}

// The fake clock would hide real frame scheduling, so idle gets its own page.
async function checkIdle(open, base, theme) {
  const idle = await open({ ...base, init: idleProbe });
  for (const state of idleStates) {
    const entry = { check: "idle", id: state.id, theme };
    await idle.reset();
    try {
      await state.reach(idle.page);
    } catch (error) {
      const file = join(OUT, theme, "idle-" + state.id + "-unreachable.png");
      await unreachable(error, idle, entry, file);
      continue;
    }
    const observed = await observeIdle(idle);
    report({ ...entry, ...observed, violations: analyzeIdle(observed) });
  }
  await retire(idle, "idle", theme);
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
    await retire(clients.blood, "blood", theme);
    await retire(clients.bloodReduced, "blood-reduced", theme);
    await retire(clients.reference, "reference", theme);
    await checkIdle(open, base, theme);
  }
});

const summary = summarize(entries.map((entry) => entry.violations));
const sheet = await contactGrid(join(OUT, "motion-contact.png"), failingCards, {
  columns: 2,
  cardWidth: 640,
  imageHeight: 220,
});
const contact = sheet && path(sheet);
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

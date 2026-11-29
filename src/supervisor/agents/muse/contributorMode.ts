import { MODEL_TRAINING_AGENT_SETTING_KEY } from "@/shared/agents/modelTrainingSetting";

/**
 * Contributor-mode policy for Muse Code.
 *
 * Contributor mode is an opt-in Meta program: opted-in accounts can submit
 * model training data and may select `-contributor` model variants. Poracode
 * defaults it OFF — the CLI's own default follows the account, and a thread
 * must never start training-eligible work just because the user signed up.
 * The host setting is the generic, provider-agnostic `allowModelTraining`
 * agent setting (read strictly as `true`); absence, legacy rows, and
 * malformed values all mean OFF.
 *
 * Model support is tri-state. The verified list ships a contributor variant;
 * ids Meta documents as Standard-only (Ember 1.0, Spark 1.1) never do; ids
 * outside both tables are *unknown* — a newer official model may or may not
 * accept contributor mode. Only the GUI structured runtime, which can retry a
 * rejected request safely, lets an unknown model try Contributor; the
 * terminal TUI has no safe retry boundary and stays Standard, as do utility
 * runs.
 *
 * The override is carried as the per-process `MUSE_CONTRIBUTOR_MODE` env var
 * rather than a flag: Meta documents it as a per-run override, and a Muse
 * binary that predates it ignores the variable instead of failing to parse
 * argv.
 */

/** Per-process (never persisted) contributor-mode override variable. */
export const MUSE_CONTRIBUTOR_MODE_ENV = "MUSE_CONTRIBUTOR_MODE";

const MUSE_CONTRIBUTOR_SUFFIX = "-contributor";
const MUSE_MODEL_ID_PREFIX = "muse-";

/** Official base model ids that ship a contributor variant. */
const MUSE_CONTRIBUTOR_COMPATIBLE_MODEL_IDS: ReadonlySet<string> = new Set([
  "muse-spark-1.3",
  "muse-spark-1.2",
  "muse-wonder-1.0",
  "muse-wonder-full-1.0",
]);

/** Official ids Meta documents as Standard-only; they never contribute. */
export const MUSE_STANDARD_ONLY_MODEL_IDS: ReadonlySet<string> = new Set([
  "muse-ember-1.0",
  "muse-spark-1.1",
]);

/**
 * Strip the `-contributor` alias suffix from a Muse id. Other ids are returned
 * untouched: a custom or third-party model whose name happens to end in
 * `-contributor` is a real model, not one of Muse's aliases.
 */
export function museStandardBaseModelId(modelId: string): string {
  return modelId.startsWith(MUSE_MODEL_ID_PREFIX) && modelId.endsWith(MUSE_CONTRIBUTOR_SUFFIX)
    ? modelId.slice(0, -MUSE_CONTRIBUTOR_SUFFIX.length)
    : modelId;
}

/**
 * Whether the user opted into contributor mode. Only a literal `true` counts:
 * old settings files without the key, string carriers, and malformed values
 * all read as NOT opted in.
 */
export function museContributorModeOptedIn(
  agentSettings: Record<string, boolean | string> | undefined,
): boolean {
  return agentSettings?.[MODEL_TRAINING_AGENT_SETTING_KEY] === true;
}

/**
 * Declared contributor support for a model id: `true` for the verified
 * contributor-capable list, `false` for non-Muse ids and the documented
 * Standard-only list, `undefined` for an official id neither table knows.
 */
export function museContributorSupport(model: string): boolean | undefined {
  const base = museStandardBaseModelId(model);
  if (!base.startsWith(MUSE_MODEL_ID_PREFIX)) return false;
  if (MUSE_CONTRIBUTOR_COMPATIBLE_MODEL_IDS.has(base)) return true;
  if (MUSE_STANDARD_ONLY_MODEL_IDS.has(base)) return false;
  return undefined;
}

/**
 * Whether a launch may attempt contributor mode for an unknown official id.
 * That needs the strict opt-in and an id neither table decides; known ids and
 * everything non-Muse keep their declared mode. The GUI runtime can retry a
 * rejection in Standard, so it opts in here; the terminal lane does not.
 */
export function museContributorAttemptCandidate(
  model: string,
  agentSettings: Record<string, boolean | string> | undefined,
): boolean {
  return museContributorModeOptedIn(agentSettings) && museContributorSupport(model) === undefined;
}

/**
 * Effective contributor mode for a model: opted in AND the model is supported.
 * `attemptUnknown` lets the GUI lane try an unverified official id; it is
 * ignored for ids the tables already decide, and must be false wherever a
 * rejection cannot be retried safely (terminal, utility runs).
 */
export function museEffectiveContributorMode(
  model: string,
  agentSettings: Record<string, boolean | string> | undefined,
  attemptUnknown = false,
): boolean {
  if (!museContributorModeOptedIn(agentSettings)) return false;
  return museContributorSupport(model) ?? attemptUnknown;
}

/**
 * Model id to send to the provider. With contributor mode off (the default,
 * and for every unsupported id), a saved `-contributor` alias is downgraded to
 * its Standard base so old selections can never reach a Standard host.
 */
export function museEffectiveModelId(
  model: string,
  agentSettings: Record<string, boolean | string> | undefined,
  attemptUnknown = false,
): string {
  return museEffectiveContributorMode(model, agentSettings, attemptUnknown)
    ? model
    : museStandardBaseModelId(model);
}

/**
 * The launch env for a Muse process. Always carries an explicit value, so an
 * inherited `MUSE_CONTRIBUTOR_MODE=1` (shell, CI, or a previous lane) can
 * never opt a thread in on the user's behalf.
 */
export function museContributorModeEnv(
  model: string,
  agentSettings: Record<string, boolean | string> | undefined,
  baseEnv?: Record<string, string>,
  attemptUnknown = false,
): Record<string, string> {
  return {
    ...baseEnv,
    [MUSE_CONTRIBUTOR_MODE_ENV]: museEffectiveContributorMode(model, agentSettings, attemptUnknown)
      ? "1"
      : "0",
  };
}

/** Standard-mode env for lanes that must never contribute (observers, utility runs). */
export function museStandardModeEnv(baseEnv?: Record<string, string>): Record<string, string> {
  return { ...baseEnv, [MUSE_CONTRIBUTOR_MODE_ENV]: "0" };
}

/**
 * The posture a Muse process was actually launched with. Contributor mode is a
 * per-process env value, so a submission whose requested mode differs needs a
 * fresh process — compared against the mode this handle *actually* launched
 * with, never against a table lookup for the requested model.
 */
export interface MuseLaunchPosture {
  /** Standard base id of the launch model. */
  readonly baseModelId: string;
  /** Whether the user was opted in at launch. */
  readonly optedIn: boolean;
  /** Contributor mode this handle actually launched with. */
  readonly contributorMode: boolean;
  /**
   * The one model pinned to Standard for this handle's lifetime after a
   * rejected Contributor attempt. The user's preference is untouched.
   */
  readonly forcedStandardModelId?: string;
}

/**
 * Whether a submission needs a fresh Muse process for this config. A model
 * pinned to Standard after a fallback accepts Standard requests without a
 * restart; anything else restarts only when the requested mode differs from
 * the mode this process actually launched with.
 */
export function museLaunchRequiresRestart(
  launch: MuseLaunchPosture,
  model: string,
  agentSettings: Record<string, boolean | string> | undefined,
): boolean {
  if (launch.forcedStandardModelId !== undefined) {
    if (museStandardBaseModelId(model) === launch.forcedStandardModelId) return false;
  }
  const requested = museEffectiveContributorMode(model, agentSettings, true);
  return requested !== launch.contributorMode;
}

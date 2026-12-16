import {
  dbPreflightExperimentIntent,
  dbApplyExperimentIntent,
  type DbExperimentIntentCommand,
} from "./experimentIntents";

// Database tests have no live runtimes. Exercise both native phases.
export async function applyIdleExperiment(command: DbExperimentIntentCommand) {
  const plan = await dbPreflightExperimentIntent(command);
  return plan.status === "plan" ? dbApplyExperimentIntent(command, plan) : plan;
}

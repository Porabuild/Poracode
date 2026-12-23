// Only metadata from GitHub is read. Never download PR artifacts or restore PR caches on master.
const sha = /^[0-9a-f]{40}$/u;
const positive = (n) => Number.isSafeInteger(n) && n > 0;
const passed = (item) => item?.status === "completed" && item.conclusion === "success";

async function github(repository, path, token) {
  const response = await fetch(`https://api.github.com/repos/${repository}/${path}`, {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(10000),
    redirect: "error",
  });
  if (!response.ok) throw new Error(`GitHub returned ${response.status}`);
  return response.json();
}

// A newer push replaces a master run that is still waiting, so each run covers every
// commit since the last one that passed. Reruns only consider runs older than themselves.
export async function lastGreenMaster({ repository, workflow, runNumber }, token) {
  try {
    const { workflow_runs: runs } = await github(
      repository,
      `actions/workflows/${workflow}.yml/runs?branch=master&event=push&status=success&per_page=100`,
      token,
    );
    const [latest] = runs
      .filter(
        (run) =>
          passed(run) &&
          run.event === "push" &&
          run.head_branch === "master" &&
          run.head_repository?.full_name === repository &&
          sha.test(run.head_sha) &&
          positive(run.run_number) &&
          run.run_number < Number(runNumber),
      )
      .sort((a, b) => b.run_number - a.run_number);
    return latest?.head_sha ?? null;
  } catch (error) {
    console.warn(`::warning::Cannot find the last green master run. ${error.message}`);
    return null;
  }
}

export async function matchingPrRun({ repository, before, after, tree, workflow }, request) {
  if (!["ci", "native-ci"].includes(workflow)) return null;
  const native = workflow === "native-ci";
  if (![before, after, tree].every((id) => sha.test(id) && id !== "0".repeat(40))) return null;
  const pulls = await request(`commits/${after}/pulls`);
  if (pulls.length !== 1) return null;
  const [pr] = pulls;
  if (
    !pr.merged_at ||
    pr.merge_commit_sha !== after ||
    !positive(pr.number) ||
    pr.base?.ref !== "master" ||
    pr.base.repo?.full_name !== repository ||
    pr.head?.repo?.full_name !== repository ||
    !sha.test(pr.head.sha)
  )
    return null;

  const runs = await request(
    `actions/workflows/${workflow}.yml/runs?event=pull_request&head_sha=${pr.head.sha}&per_page=100`,
  );
  if (runs.total_count !== runs.workflow_runs.length) return null;
  if (runs.workflow_runs.some((run) => !positive(run.run_number))) return null;
  const [run] = runs.workflow_runs.sort((a, b) => b.run_number - a.run_number);
  if (
    !passed(run) ||
    !positive(run.id) ||
    !positive(run.run_attempt) ||
    run.path !== `.github/workflows/${workflow}.yml` ||
    run.event !== "pull_request" ||
    run.head_sha !== pr.head.sha ||
    run.head_repository?.full_name !== repository ||
    run.repository?.full_name !== repository
  )
    return null;

  const gateFor = async (candidate) => {
    const attempt = await request(
      `actions/runs/${candidate.id}/attempts/${candidate.run_attempt}/jobs?per_page=100`,
    );
    if (attempt.total_count !== attempt.jobs.length) return null;
    const gates = attempt.jobs.filter(
      (job) => job.name === (native ? "Native required gate" : "Test"),
    );
    const [gate] = gates;
    if (gates.length !== 1 || !passed(gate) || gate.head_sha !== candidate.head_sha) return null;
    return gate.steps?.filter(passed).map((step) => step.name);
  };
  // A squash changes the commit ID. Only a full gate for the exact base and
  // checked tree can qualify a push. A quick PR gate alone never qualifies.
  const prefix = `Require ${native ? "native build evidence" : "all core checks"}`;
  const steps = await gateFor(run);
  if (steps?.includes(`${prefix} #${pr.number} ${before} ${tree}`)) return run.id;
  if (!steps?.includes(`${prefix} preflight #${pr.number}`)) return null;
  const groups = await request(
    `actions/workflows/${workflow}.yml/runs?event=merge_group&per_page=100`,
  );
  const entries = groups.workflow_runs.filter((entry) =>
    entry.head_branch?.startsWith(`gh-readonly-queue/master/pr-${pr.number}-`),
  );
  if (entries.some((entry) => !positive(entry.run_number))) return null;
  const [group] = entries.sort((a, b) => b.run_number - a.run_number);
  if (
    !passed(group) ||
    !positive(group.id) ||
    !positive(group.run_attempt) ||
    group.event !== "merge_group" ||
    group.path !== run.path ||
    group.repository?.full_name !== repository ||
    group.head_repository?.full_name !== repository ||
    !sha.test(group.head_sha)
  )
    return null;
  const qualified = await gateFor(group);
  return qualified?.includes(`${prefix} queue ${before} ${tree}`) ? group.id : null;
}

export async function previousPrRun(context, token) {
  try {
    return await matchingPrRun(context, (path) => github(context.repository, path, token));
  } catch (error) {
    console.warn(`::warning::Cannot confirm PR evidence. Running checks. ${error.message}`);
    return null;
  }
}

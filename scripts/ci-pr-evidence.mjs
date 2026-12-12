// Only metadata from GitHub is read. Never download PR artifacts or restore PR caches on master.
const sha = /^[0-9a-f]{40}$/u;
const positive = (n) => Number.isSafeInteger(n) && n > 0;
const passed = (item) => item?.status === "completed" && item.conclusion === "success";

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

  const attempt = await request(
    `actions/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=100`,
  );
  if (attempt.total_count !== attempt.jobs.length) return null;
  const gates = attempt.jobs.filter(
    (job) => job.name === (native ? "Native required gate" : "Test"),
  );
  const [gate] = gates;
  // A squash merge changes the commit ID. Both the base and the complete tree
  // must match the diff qualified by this exact PR's successful gate.
  const marker = `Require ${native ? "native build evidence" : "all core checks"} #${pr.number} ${before} ${tree}`;
  if (
    gates.length !== 1 ||
    !passed(gate) ||
    gate.head_sha !== pr.head.sha ||
    !gate.steps?.some((step) => step.name === marker && passed(step))
  )
    return null;
  return run.id;
}

export async function previousPrRun(context, token) {
  try {
    return await matchingPrRun(context, async (path) => {
      const response = await fetch(`https://api.github.com/repos/${context.repository}/${path}`, {
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(10000),
        redirect: "error",
      });
      if (!response.ok) throw new Error(`GitHub returned ${response.status}`);
      return response.json();
    });
  } catch (error) {
    console.warn(`::warning::Cannot confirm PR evidence. Running checks. ${error.message}`);
    return null;
  }
}

// Rules shared by the responsive and motion checkers. No dependencies, so the
// pure rule tests stay free of a browser.

export const isCompact = (width) => width < 768;

// `lists` holds the problems of every check, empty when it passed.
export function summarize(lists) {
  const byKind = {};
  let failed = 0;
  for (const list of lists) {
    if (list.length) failed++;
    for (const { kind } of list) byKind[kind] = (byKind[kind] ?? 0) + 1;
  }
  return {
    checked: lists.length,
    failed,
    byKind,
    status: failed ? "fail" : lists.length ? "pass" : "empty",
  };
}

export const exitCode = (summary) => (summary.status === "pass" ? 0 : 2);

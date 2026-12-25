import { createResource, For, Show } from "solid-js";
import type { Plugin } from "@opencode/plugin/tui";
import type { Adapter } from "../adapter";
import type { RepositoryStatus } from "../adapter/router/repositories";

export function repositoryDetail(repository: RepositoryStatus) {
  if (repository.changedFiles === undefined) return "unavailable";
  const files =
    repository.changedFiles === 0
      ? "no changes"
      : `${repository.changedFiles} changed file${repository.changedFiles === 1 ? "" : "s"}`;
  return `${repository.branch ?? "detached"} · ${files}`;
}

export function RepositoriesStatus(props: {
  context: Plugin.Context;
  adapter: Pick<Adapter, "threadRepositories">;
  sessionID: string;
}) {
  const [repositories] = createResource(
    () => props.sessionID,
    (session) =>
      props.adapter.threadRepositories(session).then(
        (rows) => ({ rows, failed: false }),
        () => ({ rows: undefined, failed: true }),
      ),
  );
  const theme = () => props.context.theme.text;
  return (
    <>
      <Show when={repositories()?.failed}>
        <text fg={theme().muted}>Repositories unavailable</text>
      </Show>
      <Show when={repositories()?.rows}>
        {(rows) => (
          <box>
            <text fg={theme().base}>{rows().length} repositories</text>
            <For each={rows()}>
              {(repository) => (
                <box flexDirection="row" gap={1}>
                  <text flexShrink={0} fg={theme().muted}>
                    •
                  </text>
                  <text fg={theme().base} wrapMode="word">
                    <b>{repository.name}</b>{" "}
                    <span style={{ fg: theme().muted }}>{repositoryDetail(repository)}</span>
                  </text>
                </box>
              )}
            </For>
          </box>
        )}
      </Show>
    </>
  );
}

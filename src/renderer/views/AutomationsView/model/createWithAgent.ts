import { msg } from "@lingui/core/macro";
import { isHomeProject } from "@/shared/homeScope";
import { i18n } from "@/renderer/i18n/i18n";
import { isRemoteSession } from "@/renderer/bridge";
import { ensureHomeScopeProject } from "@/renderer/actions/projectActions";
import { getCurrentProjectId } from "@/renderer/actions/currentProject";
import { useAppStore } from "@/renderer/state/appStore";

/** Opens a composer seeded to create an automation on `hostKey`; throws a readable error. */
export async function createAutomationWithAgent(hostKey: string | undefined): Promise<void> {
  const store = useAppStore.getState();
  const currentProjectId = getCurrentProjectId();
  const candidates = store.projects.filter(
    (project) => !isHomeProject(project) && (!hostKey || project.remoteServerId === hostKey),
  );
  const listed = candidates.find((project) => project.id === currentProjectId) ?? candidates[0];
  // The conversation has to run on the host that will own the automation.
  const project = hostKey || isRemoteSession() ? listed : await ensureHomeScopeProject();
  if (!project) {
    throw new Error(
      hostKey
        ? i18n._(msg`Add a project on this environment to start`)
        : i18n._(msg`Add a project to start`),
    );
  }
  store.setComposerSeed(
    project.id,
    i18n._(
      msg`Help me create an automation. Ask for any missing details, then use the Poracode schedule controls to create it for me.`,
    ),
  );
  store.openDraft(project.id);
}

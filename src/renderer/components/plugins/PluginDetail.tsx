import { ArrowLeft, ArrowRight, Box, Copy, Download, Plug, Sparkles } from "lucide-react";
import { Trans, useLingui } from "@lingui/react/macro";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Button, ToggleSwitch } from "@/renderer/components/common";
import { ConfirmDialog } from "@/renderer/components/common/ConfirmDialog";
import { ContentSurface } from "@/renderer/components/common/ContentSurface";
import { CountBadge } from "@/renderer/components/common/CountBadge";
import { IconButton } from "@/renderer/components/common/IconButton";
import { InlineAlert } from "@/renderer/components/common/InlineAlert";
import { openSystemBrowserUrl } from "@/renderer/utils/openSystemBrowserUrl";
import { useCopyValue } from "@/renderer/views/SettingsOverlay/parts/useCopyValue";
import type { PluginInstallation } from "@/shared/contracts/pluginCatalog";
import { ensureHomeScopeProject } from "@/renderer/actions/projectActions";
import { newThreadFromText } from "@/renderer/actions/notesActions";
import { usePanelStore } from "@/renderer/state/panelStore";
import { runRendererAction, useRendererActionStore } from "@/renderer/state/rendererActionStore";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";
import type {
  BuiltInMcpServerDisabled,
  InstalledPlugins,
  LoadedPlugin,
  PluginSkillRef,
} from "@/shared/contracts";
import {
  canDisablePlugin,
  canUninstallPlugin,
  isPluginMcpServerEnabled,
  isPluginSkillEnabled,
  isPluginSupportedOnHost,
  getPluginCoreSkill,
  resolveInstalledPluginState,
} from "@/shared/plugins/catalog";
import { PluginExternalLink } from "./PluginExternalLink";
import { PluginIcon } from "./PluginIcon";
import { PluginTag } from "./PluginTag";
import {
  usePluginHostDisabledBuiltInMcpServers,
  usePluginHostInstalledPlugins,
  usePluginHostTransport,
} from "./PluginHostContext";
import { usePluginOauth } from "./usePluginOauth";
import { PluginServiceAccounts } from "./PluginServiceAccounts";
import { ComputerUsePluginSettings } from "./ComputerUsePluginSettings";
import { useLocalizedPluginDiagnostic, type LocalizedPlugin } from "./pluginCopy";

/** Removes Windows verbatim `\\?\` / `\\?\UNC\` prefixes for clean display. */
export function formatDisplayPluginPath(rawPath: string): string {
  if (rawPath.startsWith("\\\\?\\UNC\\")) {
    return `\\\\${rawPath.slice("\\\\?\\UNC\\".length)}`;
  }
  if (rawPath.startsWith("\\\\?\\")) {
    return rawPath.slice("\\\\?\\".length);
  }
  return rawPath;
}

function canTryPluginNow(input: {
  plugin: LoadedPlugin;
  coreSkill: PluginSkillRef | undefined;
  hostPlatform: NodeJS.Platform;
  installedPlugins: InstalledPlugins;
  disabledBuiltInMcpServers: BuiltInMcpServerDisabled;
}): boolean {
  const state = resolveInstalledPluginState(input.plugin, input.installedPlugins);
  return Boolean(
    isPluginSupportedOnHost(input.plugin, input.hostPlatform) &&
    state &&
    input.coreSkill &&
    isPluginSkillEnabled(input.plugin, state, input.coreSkill.folder) &&
    input.plugin.mcpServers.every((server) =>
      isPluginMcpServerEnabled(input.plugin, state, server.name),
    ) &&
    input.plugin.poracode.builtInMcpServerIds.every(
      (id) => input.disabledBuiltInMcpServers[id] !== true,
    ),
  );
}

export function PluginDetail(props: {
  plugin: LocalizedPlugin;
  hostPlatform: NodeJS.Platform;
  onBack: () => void;
  catalogPackage?: {
    receipt: PluginInstallation;
    busy: boolean;
    error: boolean;
    /** Category published by the source entry, when the source is still known. */
    entryCategory?: string;
    onReview: () => void;
    onRemove: () => Promise<void>;
  };
}) {
  const { t } = useLingui();
  const copyValue = useCopyValue();
  const plugin = props.plugin.plugin;
  const displayCategory = props.catalogPackage?.entryCategory ?? props.plugin.category;
  const displayLocation = formatDisplayPluginPath(plugin.root);
  const host = usePluginHostTransport();
  const installedPlugins = usePluginHostInstalledPlugins();
  const disabledBuiltInMcpServers = usePluginHostDisabledBuiltInMcpServers();
  const {
    installPlugin,
    enablePlugin,
    uninstallPlugin,
    setPluginEnabled,
    setPluginSkillEnabled,
    setPluginMcpServerEnabled,
  } = host;
  const state = resolveInstalledPluginState(plugin, installedPlugins);
  const supported = isPluginSupportedOnHost(plugin, props.hostPlatform);
  const backButtonRef = useRef<HTMLButtonElement>(null);
  const titleId = useId();
  const pluginToggleLabelId = useId();
  const author = plugin.manifest.author?.name;
  const examplePrompt = plugin.poracode.examplePrompt;
  const coreSkill = getPluginCoreSkill(plugin);
  const canTryNow = canTryPluginNow({
    plugin,
    coreSkill,
    hostPlatform: props.hostPlatform,
    installedPlugins,
    disabledBuiltInMcpServers,
  });
  const closeSettings = usePanelStore((panel) => panel.closeSettings);
  const oauth = usePluginOauth(plugin);
  const tryActionKey = `plugin:try:${plugin.name}`;
  const trying = useRendererActionStore((actionState) => !!actionState.pending[tryActionKey]);
  const describeDiagnostic = useLocalizedPluginDiagnostic();
  // Warnings are tolerated by the loader; errors mean something was dropped.
  const problems = plugin.diagnostics;
  const [removing, setRemoving] = useState(false);
  const catalogPackage = props.catalogPackage;

  // Seeds a draft composer rather than sending anything, so the user still
  // reviews the prompt and picks a model before the thread starts.
  const tryNow = async () => {
    if (!examplePrompt || !coreSkill || !canTryNow || host.isRemote) return;
    const project = await ensureHomeScopeProject();
    const latestSettings = useSharedSettings.getState();
    if (
      !canTryPluginNow({
        plugin,
        coreSkill,
        hostPlatform: props.hostPlatform,
        installedPlugins: latestSettings.installedPlugins,
        disabledBuiltInMcpServers: latestSettings.disabledBuiltInMcpServers,
      })
    ) {
      return;
    }
    newThreadFromText(project.id, `/${coreSkill.folder} ${examplePrompt}`, {
      bindLeadingSkill: true,
      leadingSkillPluginId: plugin.name,
      ...(plugin.poracode.builtInMcpServerIds.length > 0
        ? { enableMcpServerIds: plugin.poracode.builtInMcpServerIds }
        : {}),
    });
    closeSettings();
  };

  useEffect(() => {
    backButtonRef.current?.focus();
  }, []);

  return (
    <div className="mx-auto min-h-full max-w-[920px] space-y-5 pb-10">
      <div>
        <Button
          ref={backButtonRef}
          size="sm"
          variant="ghost"
          className="-ms-2 mb-4 gap-2 px-2 text-muted"
          onPress={props.onBack}
          isDisabled={catalogPackage?.busy ?? false}
        >
          <ArrowLeft className="size-4" />
          <Trans>Back to plugins</Trans>
        </Button>

        {/* Horizontal hero header: icon beside identity and actions. */}
        <div className="flex flex-col gap-4 sm:flex-row sm:items-start">
          <div className="flex size-14 shrink-0 items-center justify-center rounded-4xl border border-[var(--hairline-soft)] bg-surface-secondary/80 text-foreground">
            <PluginIcon
              pluginId={plugin.name}
              pluginRoot={plugin.root}
              pluginSource={plugin.source}
              className="size-8"
            />
          </div>
          <div className="min-w-[10rem] flex-1">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="min-w-[10rem] flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <h1 id={titleId} className="break-words text-lg font-semibold text-foreground">
                    {props.plugin.name}
                  </h1>
                  {!catalogPackage && supported && state && !canUninstallPlugin(plugin) ? (
                    <PluginTag>
                      <Trans>Built-in</Trans>
                    </PluginTag>
                  ) : null}
                  {plugin.poracode.communityMaintained ? (
                    <PluginTag>
                      <Trans>Community</Trans>
                    </PluginTag>
                  ) : null}
                  {plugin.source === "project" ? (
                    <PluginTag>
                      <Trans>Project</Trans>
                    </PluginTag>
                  ) : null}
                </div>
                <p className="mt-1 text-[13px] leading-relaxed text-muted">
                  {props.plugin.description}
                </p>
                <div className="mt-2 flex flex-wrap items-center gap-1.5 text-xs text-muted/80">
                  <span>{author ?? plugin.name}</span>
                  <span aria-hidden="true">·</span>
                  <span>{displayCategory}</span>
                  {plugin.manifest.version ? (
                    <>
                      <span aria-hidden="true">·</span>
                      <span className="tabular-nums">v{plugin.manifest.version}</span>
                    </>
                  ) : null}
                </div>
              </div>
              <div className="flex max-w-full shrink-0 flex-wrap items-center gap-1.5">
                {plugin.source === "bundled" && plugin.name === "chrome-tools" ? (
                  <Button
                    size="sm"
                    variant="secondary"
                    onPress={() => {
                      const url =
                        "https://chromewebstore.google.com/detail/poracode/idhpcefbiobbcccipohielcldnhobcgm";
                      void openSystemBrowserUrl(url);
                    }}
                  >
                    <Download className="size-4" />
                    <Trans>Install Chrome extension</Trans>
                  </Button>
                ) : null}
                {/* "Try now" opens a home-scope thread on this client. It
                    cannot see a project package, and a remote host's package is
                    not available to a local thread at all. */}
                {examplePrompt && coreSkill && plugin.source !== "project" && !host.isRemote ? (
                  <Button
                    size="sm"
                    variant="tertiary"
                    isDisabled={!canTryNow || trying}
                    isPending={trying}
                    onPress={() => void runRendererAction(tryActionKey, tryNow)}
                  >
                    <Sparkles className="size-4" />
                    <Trans>Try now</Trans>
                  </Button>
                ) : null}
                {catalogPackage ? (
                  <>
                    {!state && supported ? (
                      <Button
                        size="sm"
                        variant="tertiary"
                        isDisabled={catalogPackage.busy}
                        onPress={() => void enablePlugin(plugin)}
                      >
                        <Trans>Enable plugin</Trans>
                      </Button>
                    ) : null}
                    <Button
                      size="sm"
                      variant="tertiary"
                      isDisabled={catalogPackage.busy}
                      onPress={catalogPackage.onReview}
                    >
                      <Trans>Review update</Trans>
                    </Button>
                  </>
                ) : !supported ? (
                  // Host support is independent of install state: a built-in
                  // tool plugin still ships installed where it cannot run.
                  <Button size="sm" isDisabled>
                    <Trans>Unavailable on this device</Trans>
                  </Button>
                ) : !state ? (
                  <Button size="sm" variant="tertiary" onPress={() => void installPlugin(plugin)}>
                    <Trans>Install</Trans>
                  </Button>
                ) : canUninstallPlugin(plugin) ? (
                  <Button
                    size="sm"
                    variant="danger-soft"
                    onPress={() => void uninstallPlugin(plugin)}
                  >
                    <Trans>Uninstall</Trans>
                  </Button>
                ) : null}
              </div>
            </div>
          </div>
        </div>
      </div>

      {!supported ? (
        <InlineAlert tone="warning" className="text-xs">
          <p>
            <Trans>Unavailable on this device</Trans>
          </p>
        </InlineAlert>
      ) : null}

      {examplePrompt && coreSkill && plugin.source !== "project" && !host.isRemote ? (
        <Button
          variant="tertiary"
          isDisabled={!canTryNow || trying}
          isPending={trying}
          className="group flex !h-auto min-h-10 w-full min-w-0 max-w-full items-center gap-3 overflow-hidden content-surface-row !px-3.5 !py-2.5 text-left hover:border-[var(--hairline-strong)] focus-visible:border-[var(--hairline-strong)]"
          onPress={() => void runRendererAction(tryActionKey, tryNow)}
        >
          <span className="shrink-0 text-muted">
            <PluginIcon
              pluginId={plugin.name}
              pluginRoot={plugin.root}
              pluginSource={plugin.source}
              className="size-4"
            />
          </span>
          <span
            className="min-w-0 flex-1 truncate text-[13px] font-medium text-foreground"
            title={examplePrompt}
          >
            {examplePrompt}
          </span>
          <ArrowRight className="size-4 shrink-0 text-muted transition-transform group-hover:translate-x-0.5" />
        </Button>
      ) : null}

      {problems.length > 0 ? (
        <InlineAlert tone="warning" className="text-xs">
          <div className="space-y-1">
            <h2 className="font-semibold">
              <Trans>Some contributions could not be loaded</Trans>
            </h2>
            <ul className="space-y-0.5 text-muted">
              {problems.map((diagnostic, index) => (
                <li key={`${diagnostic.code}-${diagnostic.target ?? index}`}>
                  {describeDiagnostic(diagnostic)}
                </li>
              ))}
            </ul>
          </div>
        </InlineAlert>
      ) : null}

      {plugin.poracode.communityMaintained ? (
        <InlineAlert tone="info" className="text-xs">
          <p>
            <Trans>
              The server this plugin launches is maintained by a third party, not by the service it
              connects to. Review the source before enabling it.
            </Trans>
          </p>
        </InlineAlert>
      ) : null}

      {state && canDisablePlugin(plugin) ? (
        <ContentSurface className="flex items-center justify-between gap-4 px-4 py-3">
          <div>
            <h2 id={pluginToggleLabelId} className="text-[13px] font-medium text-foreground">
              <Trans>Enable plugin</Trans>
            </h2>
            <p className="mt-0.5 text-xs text-muted">
              <Trans>Enable this plugin's skills and servers for new threads.</Trans>
            </p>
          </div>
          <ToggleSwitch
            aria-labelledby={`${titleId} ${pluginToggleLabelId}`}
            isSelected={state.enabled}
            isDisabled={!supported}
            onChange={(enabled) => void setPluginEnabled(plugin, enabled)}
          />
        </ContentSurface>
      ) : null}

      {plugin.source === "bundled" &&
      plugin.name === "computer-use" &&
      host.canManageLocalHelpers ? (
        <ComputerUsePluginSettings />
      ) : null}

      {props.plugin.mcpServers.length > 0 ? (
        <ContributionSection
          icon={<Plug className="size-4" />}
          title={t`MCP servers`}
          count={props.plugin.mcpServers.length}
          {...(plugin.mcpServers.length > 0
            ? {
                description: t`Servers this plugin declares in mcp.json. Poracode passes them to every supported agent.`,
              }
            : {})}
        >
          {props.plugin.mcpServers.map((server) => {
            const declared = plugin.mcpServers.some((candidate) => candidate.name === server.id);
            const enabled =
              state && declared ? isPluginMcpServerEnabled(plugin, state, server.id) : true;
            const labelId = `${titleId}-server-${server.id}`;
            const badgeId = `${labelId}-kind`;
            return (
              <ContributionRow
                key={server.id}
                labelId={labelId}
                badgeId={badgeId}
                name={server.name}
                icon={<Plug className="size-3.5" />}
                {...(server.description ? { description: server.description } : {})}
                badge={t`MCP`}
                control={
                  state && declared ? (
                    <div className="flex items-center gap-2">
                      {oauth.isRemoteServer(server.id) &&
                      (oauth.canBegin || oauth.stateFor(server.id) === "connected") ? (
                        <ConnectControl
                          state={oauth.stateFor(server.id)}
                          isPending={oauth.isPending(server.id)}
                          isDisabled={oauth.isBusy}
                          ariaLabelledBy={`${labelId} ${badgeId}`}
                          onConnect={() => void oauth.connect(server.id)}
                          onDisconnect={() => void oauth.disconnect(server.id)}
                        />
                      ) : null}
                      <ToggleSwitch
                        aria-labelledby={`${labelId} ${badgeId}`}
                        isSelected={enabled}
                        isDisabled={!supported || !state.enabled}
                        onChange={(next) => void setPluginMcpServerEnabled(plugin, server.id, next)}
                      />
                    </div>
                  ) : undefined
                }
              />
            );
          })}
        </ContributionSection>
      ) : null}

      {oauth.error ? (
        <InlineAlert tone="warning" role="alert" className="text-xs">
          <p>{oauth.error}</p>
        </InlineAlert>
      ) : null}

      {state ? <PluginServiceAccounts plugin={plugin} oauth={oauth} /> : null}

      {props.plugin.skills.length > 0 ? (
        <ContributionSection
          icon={<Box className="size-4" />}
          title={t`Skills`}
          count={props.plugin.skills.length}
          description={t`Reusable guidance delivered across supported agents.`}
        >
          {props.plugin.skills.map((skill) => {
            const enabled = state ? isPluginSkillEnabled(plugin, state, skill.id) : true;
            const labelId = `${titleId}-skill-${skill.id}`;
            const badgeId = `${labelId}-kind`;
            return (
              <ContributionRow
                key={skill.id}
                labelId={labelId}
                badgeId={badgeId}
                name={skill.name}
                icon={<Box className="size-3.5" />}
                {...(skill.description ? { description: skill.description } : {})}
                badge={t`Skill`}
                control={
                  state && canDisablePlugin(plugin) ? (
                    <ToggleSwitch
                      aria-labelledby={`${labelId} ${badgeId}`}
                      isSelected={enabled}
                      isDisabled={!supported || !state.enabled}
                      onChange={(next) => void setPluginSkillEnabled(plugin, skill.id, next)}
                    />
                  ) : undefined
                }
              />
            );
          })}
        </ContributionSection>
      ) : null}

      {catalogPackage ? (
        <section className="space-y-2.5">
          <h2 className="text-xs font-semibold text-foreground">
            <Trans>Plugin source</Trans>
          </h2>
          <ContentSurface className="space-y-3 px-4 py-3.5 text-xs">
            <dl className="grid grid-cols-[minmax(0,120px)_minmax(0,1fr)] items-baseline gap-x-4 gap-y-2">
              <dt className="text-muted">
                <Trans>Marketplace</Trans>
              </dt>
              <dd className="break-words text-foreground">{catalogPackage.receipt.catalogName}</dd>
              <dt className="text-muted">
                <Trans>Marketplace source</Trans>
              </dt>
              <dd className="break-all text-foreground">
                {catalogPackage.receipt.catalogSource.type === "git"
                  ? catalogPackage.receipt.catalogSource.url
                  : catalogPackage.receipt.catalogSource.path}
                {catalogPackage.receipt.catalogSource.type === "git" &&
                catalogPackage.receipt.catalogSource.ref
                  ? ` (${catalogPackage.receipt.catalogSource.ref})`
                  : ""}
              </dd>
              {catalogPackage.receipt.packageSource.type === "git" ? (
                <>
                  <dt className="text-muted">
                    <Trans>Repository</Trans>
                  </dt>
                  <dd className="break-all text-foreground">
                    {catalogPackage.receipt.packageSource.url}
                  </dd>
                  <dt className="text-muted">
                    <Trans>Reference</Trans>
                  </dt>
                  <dd className="break-all text-foreground">
                    {catalogPackage.receipt.packageSource.ref ?? "HEAD"}
                  </dd>
                  <dt className="text-muted">
                    <Trans>Path</Trans>
                  </dt>
                  <dd className="break-all text-foreground">
                    {catalogPackage.receipt.packageSource.path}
                  </dd>
                </>
              ) : catalogPackage.receipt.packageSource.type === "path" ? (
                <>
                  <dt className="text-muted">
                    <Trans>Path</Trans>
                  </dt>
                  <dd className="break-all text-foreground">
                    {catalogPackage.receipt.packageSource.path}
                  </dd>
                </>
              ) : null}
            </dl>
            <p className="break-all font-mono text-[11px] text-muted">
              {t`Installed`}: {catalogPackage.receipt.revision} · {catalogPackage.receipt.digest}
            </p>
            {catalogPackage.error ? (
              <InlineAlert tone="warning" role="alert" className="text-xs">
                <p>
                  <Trans>
                    Could not manage this plugin or marketplace. Check the source, compatibility,
                    and local file changes, then try again.
                  </Trans>
                </p>
              </InlineAlert>
            ) : null}
            <div>
              <Button
                size="sm"
                variant="danger-soft"
                isDisabled={catalogPackage.busy}
                onPress={() => setRemoving(true)}
              >
                <Trans>Remove plugin</Trans>
              </Button>
            </div>
          </ContentSurface>
        </section>
      ) : null}

      <section className="space-y-2.5">
        <h2 className="text-xs font-semibold text-foreground">
          <Trans>Information</Trans>
        </h2>
        <ContentSurface className="px-4 py-3.5">
          <dl className="grid grid-cols-[minmax(0,120px)_minmax(0,1fr)] items-baseline gap-x-4 gap-y-2.5 text-xs">
            <dt className="text-muted">
              <Trans>Identifier</Trans>
            </dt>
            <dd className="break-all font-mono text-[11px] text-foreground">{plugin.name}</dd>
            {author ? (
              <>
                <dt className="text-muted">
                  <Trans>Author</Trans>
                </dt>
                <dd className="text-foreground">{author}</dd>
              </>
            ) : null}
            <dt className="text-muted">
              <Trans>Category</Trans>
            </dt>
            <dd className="text-foreground">{displayCategory}</dd>
            {plugin.manifest.version ? (
              <>
                <dt className="text-muted">
                  <Trans>Version</Trans>
                </dt>
                <dd className="tabular-nums text-foreground">{plugin.manifest.version}</dd>
              </>
            ) : null}
            {plugin.manifest.license ? (
              <>
                <dt className="text-muted">
                  <Trans>License</Trans>
                </dt>
                <dd className="text-foreground">{plugin.manifest.license}</dd>
              </>
            ) : null}
            {plugin.manifest.homepage ? (
              <>
                <dt className="text-muted">
                  <Trans>Homepage</Trans>
                </dt>
                <dd className="break-all text-foreground">
                  <PluginExternalLink url={plugin.manifest.homepage} />
                </dd>
              </>
            ) : null}
            {plugin.manifest.repository ? (
              <>
                <dt className="text-muted">
                  <Trans>Repository</Trans>
                </dt>
                <dd className="break-all text-foreground">
                  <PluginExternalLink url={plugin.manifest.repository} />
                </dd>
              </>
            ) : null}
            <dt className="text-muted">
              <Trans>Location</Trans>
            </dt>
            <dd className="flex min-w-0 items-center gap-1.5">
              <span className="min-w-0 flex-1 break-all font-mono text-[11px] text-foreground">
                {displayLocation}
              </span>
              <IconButton
                iconSize="xs"
                tone="muted"
                aria-label={t`Copy location`}
                onPress={() =>
                  void copyValue(
                    displayLocation,
                    t`Location`,
                    t`Could not copy location to clipboard.`,
                  )
                }
              >
                <Copy className="size-3" />
              </IconButton>
            </dd>
          </dl>
        </ContentSurface>
      </section>

      <ConfirmDialog
        isOpen={removing}
        title={t`Remove plugin`}
        body={t`Remove this plugin and its service accounts from Poracode?`}
        confirmLabel={t`Remove plugin`}
        isPending={catalogPackage?.busy ?? false}
        onClose={() => {
          if (!catalogPackage?.busy) setRemoving(false);
        }}
        onConfirm={() => void catalogPackage?.onRemove().then(() => setRemoving(false))}
      />
    </div>
  );
}

function ConnectControl(props: {
  state: "unknown" | "connected" | "disconnected" | "connecting";
  ariaLabelledBy: string;
  onConnect: () => void;
  onDisconnect: () => void;
  isPending: boolean;
  isDisabled: boolean;
}) {
  const connected = props.state === "connected";
  const connecting = props.state === "connecting";
  return (
    <Button
      size="sm"
      variant="tertiary"
      aria-labelledby={props.ariaLabelledBy}
      isPending={props.isPending}
      isDisabled={props.isDisabled}
      onPress={connected ? props.onDisconnect : props.onConnect}
    >
      {connected ? <span className="size-1.5 rounded-full bg-success" aria-hidden="true" /> : null}
      {connecting ? (
        <Trans>Connecting...</Trans>
      ) : connected ? (
        <Trans>Connected</Trans>
      ) : (
        <Trans>Connect</Trans>
      )}
    </Button>
  );
}

function ContributionSection(props: {
  icon: ReactNode;
  title: string;
  count: number;
  description?: string;
  children: ReactNode;
}) {
  return (
    <section className="space-y-2.5">
      <div className="flex items-start gap-2">
        <span className="mt-0.5 text-muted">{props.icon}</span>
        <div className="min-w-[10rem] flex-1">
          <div className="flex items-center gap-2">
            <h2 className="text-xs font-semibold text-foreground">{props.title}</h2>
            <CountBadge>{props.count}</CountBadge>
          </div>
          {props.description ? (
            <p className="mt-0.5 text-xs text-muted">{props.description}</p>
          ) : null}
        </div>
      </div>
      <ContentSurface variant="group" className="divide-y divide-[var(--hairline-soft)]">
        {props.children}
      </ContentSurface>
    </section>
  );
}

function ContributionRow(props: {
  labelId: string;
  badgeId: string;
  name: string;
  icon: ReactNode;
  description?: string;
  badge: string;
  control?: ReactNode;
}) {
  return (
    <div className="flex min-h-12 flex-wrap items-center gap-x-3 gap-y-2 px-3.5 py-2.5">
      <span
        className="flex size-8 shrink-0 items-center justify-center rounded-3xl border border-[var(--hairline-soft)] bg-surface-secondary/70 text-muted"
        aria-hidden="true"
      >
        {props.icon}
      </span>
      <div className="min-w-[10rem] flex-1">
        <div className="flex items-center gap-1.5">
          <span id={props.labelId} className="truncate text-[13px] font-medium text-foreground">
            {props.name}
          </span>
          <span id={props.badgeId} className="sr-only">
            {props.badge}
          </span>
        </div>
        {props.description ? (
          <p className="mt-0.5 truncate text-xs text-muted" title={props.description}>
            {props.description}
          </p>
        ) : null}
      </div>
      {props.control}
    </div>
  );
}

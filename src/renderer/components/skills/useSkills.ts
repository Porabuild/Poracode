import { useEffect, useEffectEvent, useRef, useState } from "react";
import type {
  AgentSlashCommand,
  InstalledPlugins,
  ProjectLocation,
  ScanSkillsPayload,
  SkillScanResult,
  ThreadPresentationMode,
} from "@/shared/contracts";
import { readBridge } from "@/renderer/bridge";
import { scanSkillsForHost } from "./skillHostBridge";
import {
  resolveLocalizedPluginSkill,
  useLocalizedPluginCatalog,
  type LocalizedPlugin,
} from "@/renderer/components/plugins/pluginCopy";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";
import { usePlugins } from "@/renderer/state/pluginsStore";
import type { PluginMentionItem } from "@/renderer/components/composer/MentionInput";
import {
  getPluginCoreSkill,
  isPluginSkillEnabled,
  isPluginSupportedForProject,
  resolveInstalledPluginState,
} from "@/shared/plugins/catalog";
import { formatSkillInvocation } from "@/shared/promptContent";

const scanCache = new Map<string, SkillScanResult>();
const pendingScans = new Map<string, Promise<SkillScanResult>>();
let scanCacheRevision: number | undefined;

// Document-local results from older plugin revisions cannot serve a current scan.
function currentScanCache(revision: number): ReadonlyMap<string, SkillScanResult> {
  if (scanCacheRevision !== revision) {
    scanCacheRevision = revision;
    scanCache.clear();
    pendingScans.clear();
  }
  return scanCache;
}

function pluginSkillScanKey(installedPlugins: InstalledPlugins): string {
  return JSON.stringify(
    Object.entries(installedPlugins)
      .toSorted(([left], [right]) => left.localeCompare(right))
      .map(([id, state]) => [id, state.version, state.enabled, state.disabledSkillIds.toSorted()]),
  );
}

/** Stable key for project/thread plugin switches, which change which plugin skills are enabled. */
function pluginOverridesScanKey(overrides: Readonly<Record<string, boolean>> | undefined): string {
  return overrides
    ? JSON.stringify(
        Object.entries(overrides).toSorted(([left], [right]) => left.localeCompare(right)),
      )
    : "";
}

function requestSkillScan(
  requestKey: string,
  payload: ScanSkillsPayload,
  reusePending: boolean,
  connectionKey?: string,
): Promise<SkillScanResult> {
  const pending = pendingScans.get(requestKey);
  if (reusePending && pending) return pending;

  const request = scanSkillsForHost(connectionKey, payload).then((result) => {
    if (pendingScans.get(requestKey) === request) scanCache.set(requestKey, result);
    return result;
  });
  pendingScans.set(requestKey, request);
  const clearPending = () => {
    if (pendingScans.get(requestKey) === request) pendingScans.delete(requestKey);
  };
  void request.then(clearPending, clearPending);
  return request;
}

export function useSkills(
  projectLocation?: ProjectLocation,
  agentKind?: string,
  wslDistro?: string,
  presentationMode?: ThreadPresentationMode,
  pluginOverrides?: Readonly<Record<string, boolean>>,
  connectionKey?: string,
) {
  const installedPlugins = useSharedSettings((state) => state.installedPlugins);
  const pluginRevision = usePlugins((state) => state.revision);
  const requestKey = `${connectionKey ?? ""}\0${agentKind ?? ""}\0${wslDistro ?? ""}\0${presentationMode ?? ""}\0${projectLocation ? JSON.stringify(projectLocation) : ""}\0${pluginSkillScanKey(installedPlugins)}\0${pluginRevision}\0${pluginOverridesScanKey(pluginOverrides)}`;
  const cachedScan = currentScanCache(pluginRevision).get(requestKey);
  const [scanState, setScanState] = useState<
    | {
        requestKey: string;
        result: SkillScanResult;
      }
    | undefined
  >(cachedScan ? { requestKey, result: cachedScan } : undefined);
  const [loading, setLoading] = useState(!cachedScan);
  const [error, setError] = useState<unknown>();
  const runRef = useRef(0);

  const runSkillScan = (reusePending: boolean, run: number, key: string) => {
    let pending: Promise<SkillScanResult>;
    try {
      pending = requestSkillScan(
        key,
        {
          ...(projectLocation ? { projectLocation } : {}),
          ...(wslDistro ? { wslDistro } : {}),
          ...(agentKind ? { agentKind } : {}),
          ...(presentationMode ? { presentationMode } : {}),
          ...(pluginOverrides ? { pluginOverrides: { ...pluginOverrides } } : {}),
        },
        reusePending,
        connectionKey,
      );
    } catch (nextError) {
      pending = Promise.reject(nextError);
    }
    return pending
      .then((result) => {
        if (runRef.current === run) setScanState({ requestKey: key, result });
      })
      .catch((nextError: unknown) => {
        if (runRef.current === run) setError(nextError);
      })
      .finally(() => {
        if (runRef.current === run) setLoading(false);
      });
  };

  const reload = () => {
    const run = ++runRef.current;
    setLoading(true);
    setError(undefined);
    return runSkillScan(false, run, requestKey);
  };

  const loadSkillsForScope = useEffectEvent((key: string) => {
    const run = ++runRef.current;
    const cached = scanCache.get(key);
    void Promise.resolve().then(() => {
      if (runRef.current !== run) return;
      if (cached) setScanState({ requestKey: key, result: cached });
      setLoading(true);
      setError(undefined);
    });
    void runSkillScan(true, run, key);
  });

  useEffect(() => {
    loadSkillsForScope(requestKey);
  }, [requestKey]);

  return {
    scan:
      scanState?.requestKey === requestKey ? scanState.result : (scanCache.get(requestKey) ?? null),
    loading,
    error,
    reload,
  };
}

export function useSkillSlashCommands(
  projectLocation: ProjectLocation,
  agentKind: string,
  presentationMode?: ThreadPresentationMode,
  pluginOverrides?: Readonly<Record<string, boolean>>,
): AgentSlashCommand[] {
  return useSkillSlashCommandState(projectLocation, agentKind, presentationMode, pluginOverrides)
    .commands;
}

/** `pluginOverrides` are the launch's effective switches (project beneath thread). */
export function useSkillSlashCommandState(
  projectLocation: ProjectLocation,
  agentKind: string,
  presentationMode?: ThreadPresentationMode,
  pluginOverrides?: Readonly<Record<string, boolean>>,
) {
  const { scan, loading, error } = useSkills(
    projectLocation,
    agentKind,
    undefined,
    presentationMode,
    pluginOverrides,
  );
  const localizedPlugins = useLocalizedPluginCatalog(projectLocation);
  return {
    commands: buildSkillSlashCommands(scan, localizedPlugins),
    resolved: !loading && (scan !== null || error !== undefined),
  };
}

export function buildSkillSlashCommands(
  scan: SkillScanResult | null,
  localizedPlugins: readonly LocalizedPlugin[] = [],
): AgentSlashCommand[] {
  const invocation = scan?.invocation;
  if (!invocation) return [];
  const effective = new Set(scan.effectiveSkillIds);
  return scan.skills.flatMap((skill) => {
    if (!effective.has(skill.id)) return [];
    return [buildSkillSlashCommand(skill, invocation, localizedPlugins)];
  });
}

function buildSkillSlashCommand(
  skill: SkillScanResult["skills"][number],
  invocationKind: NonNullable<SkillScanResult["invocation"]>,
  localizedPlugins: readonly LocalizedPlugin[],
): AgentSlashCommand {
  const { localizedPlugin, localizedSkill } = resolveLocalizedPluginSkill(localizedPlugins, skill);
  const displayName = localizedSkill?.name ?? skill.name;
  const description = localizedSkill?.description ?? skill.description;
  // A skill's own frontmatter can override the provider-wide form.
  const invocation = formatSkillInvocation(skill.invocation ?? invocationKind, skill.name);
  return {
    id: skill.name,
    label: description ? `${displayName} — ${description}` : displayName,
    ...(description ? { description } : {}),
    section: "skills",
    skillName: skill.name,
    skillPath: skill.skillFilePath,
    skillInvocation: invocation,
    skillProvider: localizedPlugin?.name ?? skill.providerLabel,
    skillScope: skill.scope,
    ...(skill.pluginId ? { pluginId: skill.pluginId } : {}),
    // No `pluginName`: it marks an @-mention of the whole plugin, which
    // usePluginMentionItems adds; a slash-picked plugin skill shows its own name.
  };
}

/** Installed plugins represented as one composer mention backed by their core skill. */
export function usePluginMentionItems(
  projectLocation: ProjectLocation,
  agentKind: string,
  presentationMode?: ThreadPresentationMode,
  pluginOverrides?: Readonly<Record<string, boolean>>,
): PluginMentionItem[] {
  const { scan } = useSkills(
    projectLocation,
    agentKind,
    undefined,
    presentationMode,
    pluginOverrides,
  );
  const localizedPlugins = useLocalizedPluginCatalog(projectLocation);
  const installedPlugins = useSharedSettings((state) => state.installedPlugins);
  const disabledBuiltIns = useSharedSettings((state) => state.disabledBuiltInMcpServers);
  const invocation = scan?.invocation;
  if (!invocation) return [];

  return localizedPlugins.flatMap((localized): PluginMentionItem[] => {
    const plugin = localized.plugin;
    const state = resolveInstalledPluginState(
      plugin,
      installedPlugins,
      pluginOverrides ? { ...pluginOverrides } : undefined,
    );
    const core = getPluginCoreSkill(plugin);
    if (
      !state?.enabled ||
      !core ||
      !isPluginSkillEnabled(plugin, state, core.folder) ||
      !isPluginSupportedForProject(plugin, readBridge().platform, projectLocation) ||
      plugin.poracode.builtInMcpServerIds.some((id) => disabledBuiltIns[id] === true)
    ) {
      return [];
    }
    const skill = scan.skills.find(
      (candidate) =>
        candidate.pluginId === plugin.name &&
        candidate.folderName === core.folder &&
        candidate.enabled &&
        candidate.valid,
    );
    if (!skill) return [];
    const command = buildSkillSlashCommand(skill, invocation, localizedPlugins);
    return [
      {
        id: plugin.name,
        name: localized.name,
        // Manifest keywords double as mention aliases so a package still
        // answers to what it does ("@pane" → Terminal), not only to
        // its display name.
        ...(plugin.manifest.keywords?.length ? { searchAliases: plugin.manifest.keywords } : {}),
        command: { ...command, pluginId: plugin.name, pluginName: localized.name },
        ...(plugin.poracode.builtInMcpServerIds.length > 0
          ? { enablesMcpServerIds: plugin.poracode.builtInMcpServerIds }
          : {}),
      },
    ];
  });
}

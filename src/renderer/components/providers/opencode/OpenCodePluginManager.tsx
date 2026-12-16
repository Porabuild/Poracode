import { useEffect, useEffectEvent, useState } from "react";
import { Button, Input, Label, TextField } from "@heroui/react";
import { Trans, useLingui } from "@lingui/react/macro";
import type { AgentPluginPackage, ManageAgentPluginsPayload } from "@/shared/contracts";
import { agentEnvKey, type AgentEnv } from "@/shared/machines";
import { ConfirmDialog, PixelLoader } from "@/renderer/components/common";
import { LightballTabs } from "@/renderer/components/common/LightballTabs";
import { readBridge } from "@/renderer/bridge";
import { useAgentSettingsHost } from "@/renderer/components/providers/settings/AgentSettingsHostContext";
import { OpenCodePluginRow } from "./OpenCodePluginCards";

type PluginAction = ManageAgentPluginsPayload["action"];
/** The single in-flight operation, so only its own button shows a spinner. */
type PendingAction = { action: PluginAction; target?: string };

export function OpenCodePluginManager({ agentKind, env }: { agentKind: string; env: AgentEnv }) {
  const { t } = useLingui();
  const settingsHost = useAgentSettingsHost();
  const [packages, setPackages] = useState<AgentPluginPackage[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [pending, setPending] = useState<PendingAction | undefined>();
  const [error, setError] = useState<string | undefined>();
  const [target, setTarget] = useState("");
  const [changed, setChanged] = useState(false);
  const [upToDate, setUpToDate] = useState(false);
  const [removing, setRemoving] = useState<AgentPluginPackage | undefined>();
  const [tab, setTab] = useState<"installed" | "discover">("installed");
  const environmentKey = agentEnvKey(env);
  const busy = pending !== undefined;
  const disabled = busy || !settingsHost.isOnline;
  const isPending = (action: PluginAction, packageTarget?: string) =>
    pending?.action === action && pending.target === packageTarget;

  const loadPlugins = useEffectEvent(
    (_hostKey: string, isOnline: boolean, kind: string, _envKey: string) => {
      let current = true;
      void Promise.resolve().then(() => {
        if (!current) return;
        if (!isOnline) {
          setPending(undefined);
          return;
        }
        setPending({ action: "list" });
        void settingsHost
          .callProcedure("manageAgentPlugins", { agentKind: kind, env, action: "list" })
          .then((result) => {
            if (current) {
              setPackages(result.packages);
              setLoaded(true);
              setError(undefined);
            }
          })
          .catch(() => {
            if (current) setError(t`Couldn't load plugins.`);
          })
          .finally(() => {
            if (current) setPending(undefined);
          });
      });
      return () => {
        current = false;
      };
    },
  );

  useEffect(
    () => loadPlugins(settingsHost.key, settingsHost.isOnline, agentKind, environmentKey),
    [settingsHost.key, settingsHost.isOnline, agentKind, environmentKey],
  );

  const run = async (action: PluginAction, packageTarget?: string) => {
    if (!settingsHost.isOnline) return;
    setPending({ action, ...(packageTarget ? { target: packageTarget } : {}) });
    setError(undefined);
    setUpToDate(false);
    try {
      const result = await settingsHost.callProcedure("manageAgentPlugins", {
        agentKind,
        env,
        action,
        ...(packageTarget ? { target: packageTarget } : {}),
      });
      setPackages(result.packages);
      setLoaded(true);
      if (action !== "list" && action !== "check") setChanged(true);
      // Nothing moves on screen when every package is current, so say so.
      if (action === "check") setUpToDate(!result.packages.some((pkg) => pkg.outdated));
      if (action === "install") {
        setTarget("");
        setTab("installed");
      }
    } catch {
      // A failed read is a different problem from a failed package change —
      // telling the user to check a package name they never typed is noise.
      setError(
        action === "list" || action === "check"
          ? t`Couldn't load plugins.`
          : t`Couldn't manage plugins. Check the package name, OpenCode version, and network connection, then retry.`,
      );
    } finally {
      setPending(undefined);
    }
  };
  const removingTarget = removing?.target ?? "";
  const anyUpdating = packages.some((pkg) => pkg.updating);

  // An update started elsewhere (or outliving the host's wait) keeps its
  // `updating` flag until the server finishes; poll quietly so the row's
  // spinner resolves into the new version without a manual refresh. `list`
  // carries no latestVersion, so preserve the one a `check` resolved.
  const startUpdatePoll = useEffectEvent(
    (
      updating: boolean,
      isBusy: boolean,
      _hostKey: string,
      isOnline: boolean,
      kind: string,
      _envKey: string,
    ) => {
      if (!updating || isBusy || !isOnline) return undefined;
      let active = true;
      let inFlight = false;
      const tick = () => {
        if (!active || inFlight) return;
        inFlight = true;
        void settingsHost
          .callProcedure("manageAgentPlugins", { agentKind: kind, env, action: "list" })
          .then((result) => {
            if (!active) return;
            setPackages((previous) =>
              result.packages.map((pkg) => {
                if (pkg.latestVersion) return pkg;
                const latestVersion = previous.find(
                  (entry) => entry.target === pkg.target,
                )?.latestVersion;
                return latestVersion ? { ...pkg, latestVersion } : pkg;
              }),
            );
          })
          .catch(() => undefined)
          .finally(() => {
            inFlight = false;
          });
      };
      const timer = setInterval(tick, 3000);
      return () => {
        active = false;
        clearInterval(timer);
      };
    },
  );

  useEffect(
    () =>
      startUpdatePoll(
        anyUpdating,
        busy,
        settingsHost.key,
        settingsHost.isOnline,
        agentKind,
        environmentKey,
      ),
    [anyUpdating, busy, settingsHost.key, settingsHost.isOnline, agentKind, environmentKey],
  );

  return (
    <div className="space-y-4" data-plugin-manager>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <LightballTabs
          ariaLabel={t`Plugin views`}
          active={tab}
          onChange={(next) => {
            setError(undefined);
            setTab(next);
          }}
          tabs={[
            { id: "installed", label: <Trans>Installed</Trans> },
            { id: "discover", label: <Trans>Discover</Trans> },
          ]}
        />
        {tab === "installed" ? (
          <div className="flex flex-wrap items-center justify-end gap-1">
            {upToDate ? (
              <p role="status" className="mr-1 text-[11px] text-muted">
                <Trans>All plugins are up to date.</Trans>
              </p>
            ) : null}
            <Button
              size="sm"
              variant="tertiary"
              className="h-7 min-h-7 px-2 text-xs"
              isDisabled={disabled}
              isPending={isPending("list")}
              onPress={() => void run("list")}
            >
              {isPending("list") ? <PixelLoader size="xs" /> : null}
              <Trans>Refresh</Trans>
            </Button>
            <Button
              size="sm"
              variant="tertiary"
              className="h-7 min-h-7 px-2 text-xs"
              isDisabled={disabled || !loaded}
              isPending={isPending("check")}
              aria-label={t`Check agent plugin updates`}
              onPress={() => void run("check")}
            >
              {isPending("check") ? <PixelLoader size="xs" /> : null}
              <Trans>Check for updates</Trans>
            </Button>
          </div>
        ) : null}
      </div>
      {error ? (
        <div
          role="alert"
          className="rounded-xl border border-danger/40 bg-danger/10 px-3 py-2 text-xs text-danger"
        >
          {error}
        </div>
      ) : null}
      {tab === "installed" ? (
        <div role="tabpanel" aria-label={t`Installed`} className="space-y-3">
          {!loaded && busy ? (
            <div
              role="status"
              className="flex min-h-24 items-center justify-center gap-2 text-sm text-muted"
            >
              <PixelLoader size="xs" />
              <Trans>Loading plugins…</Trans>
            </div>
          ) : null}
          {loaded && packages.length === 0 ? (
            <div className="space-y-3 py-6 text-center">
              <p className="text-sm text-muted">
                <Trans>No package plugins installed.</Trans>
              </p>
              <Button size="sm" variant="secondary" onPress={() => setTab("discover")}>
                <Trans>Browse plugins</Trans>
              </Button>
            </div>
          ) : null}
          <div className="divide-y divide-border/10">
            {packages.map((pkg) => (
              <OpenCodePluginRow
                key={pkg.target}
                pkg={pkg}
                busy={disabled || anyUpdating}
                updating={isPending("update", pkg.target)}
                removing={isPending("remove", pkg.target)}
                onUpdate={() => void run("update", pkg.target)}
                onRemove={() => setRemoving(pkg)}
              />
            ))}
          </div>
        </div>
      ) : (
        <div role="tabpanel" aria-label={t`Discover`} className="space-y-4">
          <div className="flex items-center justify-end">
            <Button
              size="sm"
              variant="tertiary"
              className="h-7 min-h-7 px-2 text-xs"
              onPress={() => void readBridge().openExternal("https://opencode.ai/docs/ecosystem/")}
            >
              <Trans>Browse ecosystem</Trans>
            </Button>
          </div>

          <form
            className="flex items-end gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              if (!disabled && target.trim()) void run("install", target.trim());
            }}
          >
            <TextField
              className="min-w-0 flex-1"
              value={target}
              onChange={setTarget}
              isDisabled={disabled}
            >
              <Label>
                <Trans>Package name or Git URL</Trans>
              </Label>
              <Input placeholder={t`@scope/plugin@version`} />
            </TextField>
            <Button
              type="submit"
              size="sm"
              variant="secondary"
              isDisabled={disabled || !target.trim()}
              isPending={isPending("install", target.trim())}
            >
              {isPending("install", target.trim()) ? <PixelLoader size="xs" /> : null}
              <Trans>Install</Trans>
            </Button>
          </form>
          <p className="text-xs text-muted">
            <Trans>
              Plugins run code with your account's access. Install packages from authors you trust.
            </Trans>
          </p>
        </div>
      )}
      {changed ? (
        <p role="status" className="border-t border-border/10 pt-3 text-xs text-muted">
          <Trans>
            OpenCode reloads watched configuration automatically. Reopen your thread to refresh
            plugin commands; terminal-only changes may need a new terminal session.
          </Trans>
        </p>
      ) : null}
      <ConfirmDialog
        isOpen={removing !== undefined}
        title={t`Remove plugin`}
        body={
          <Trans>
            Remove “{removingTarget}” from OpenCode? You can install it again from Discover.
          </Trans>
        }
        confirmLabel={t`Remove`}
        onConfirm={() => {
          const pkg = removing;
          setRemoving(undefined);
          if (pkg) void run("remove", pkg.target);
        }}
        onClose={() => setRemoving(undefined)}
      />
    </div>
  );
}

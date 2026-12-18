import { resolveRemoteAccessBind } from "@/shared/host/remote/config";
import { isComputerUseBackendAvailable } from "@/shared/host/computer-use/drivers/helperBinary";
import { readHostOwnerRecord } from "@/shared/hostOwnership/hostOwnerLease";
import { resolveServerResourceDirs, type ServerInstallLayout } from "./serverInstallLayout";
import { describeUpgradeJournalRemediation } from "./serverUpgradeJournal";
import type {
  CredentialSnapshot,
  LeaseKernelLockProbe,
  ServerDoctorCheck,
  ServerDoctorReport,
} from "./serverDoctorTypes";
import { isPidAlive } from "./serverDoctorIo";
import { buildWin32Checks, type Win32DoctorInput } from "./serverDoctorWin32";

export function describeHostServices(input: {
  readonly env: NodeJS.ProcessEnv;
  readonly layout: ServerInstallLayout | { readonly error: string };
  readonly liveStatus: ServerDoctorReport["remoteAccess"]["liveStatus"];
}): ServerDoctorReport["hostServices"] {
  let agentPluginsDir: string | undefined;
  let computerUseHelperRoot: string | undefined;
  if (!("error" in input.layout)) {
    try {
      const dirs = resolveServerResourceDirs({ env: input.env, layout: input.layout });
      agentPluginsDir = dirs.agentPluginsDir;
      computerUseHelperRoot = dirs.computerUseHelperRoot;
    } catch {
      // Layout without required wsl-helpers still reports host-service absence.
    }
  }
  const layoutSsh = describeStagedCapability(
    "SSH agent-plugins",
    agentPluginsDir,
    "PORACODE_AGENT_PLUGINS_DIR",
  );
  const layoutComputerUse = describeComputerUseCapability(computerUseHelperRoot);
  if (input.liveStatus.reachable) {
    return {
      ssh: {
        enabled: input.liveStatus.capabilities.ssh,
        reason: input.liveStatus.capabilities.ssh
          ? `Live owner declares ssh: true (${layoutSsh.reason})`
          : `Live owner declares ssh: false (${layoutSsh.reason})`,
      },
      computerUse: {
        enabled: input.liveStatus.capabilities.computerUse,
        reason: input.liveStatus.capabilities.computerUse
          ? `Live owner declares computerUse: true (${layoutComputerUse.reason})`
          : `Live owner declares computerUse: false (${layoutComputerUse.reason})`,
      },
    };
  }
  return { ssh: layoutSsh, computerUse: layoutComputerUse };
}

function describeComputerUseCapability(helperRoot: string | undefined): {
  readonly enabled: boolean;
  readonly reason: string;
} {
  if (helperRoot === undefined) {
    return describeStagedCapability(
      "computer-use helper",
      undefined,
      "PORACODE_COMPUTER_USE_HELPER_ROOT",
    );
  }
  if (isComputerUseBackendAvailable(helperRoot)) {
    return { enabled: true, reason: `computer-use backend available at ${helperRoot}` };
  }
  return {
    enabled: false,
    reason: `computer-use helper has no runnable target for ${process.platform}-${process.arch} at ${helperRoot}`,
  };
}

function describeStagedCapability(
  label: string,
  dir: string | undefined,
  envName: string,
): { readonly enabled: boolean; readonly reason: string } {
  if (dir !== undefined) {
    return { enabled: true, reason: `${label} staged at ${dir}` };
  }
  return {
    enabled: false,
    reason: `${label} is absent from the install layout; set ${envName} or ship resources/${
      envName === "PORACODE_AGENT_PLUGINS_DIR" ? "agent-plugins" : "computer-use-helper"
    } so the capability can enable`,
  };
}

export function buildChecks(input: {
  dataRootPresent: boolean;
  rootManifest: { source: string; activation: string; createdAt: string } | null;
  stateDatabasePresent: boolean;
  credentials: CredentialSnapshot;
  ownerRecord: ReturnType<typeof readHostOwnerRecord>;
  kernelLock: LeaseKernelLockProbe;
  bind: ReturnType<typeof resolveRemoteAccessBind>;
  discovery: { port: number; ownerGeneration: string } | null;
  discoveryError: string | null;
  liveStatus: ServerDoctorReport["remoteAccess"]["liveStatus"];
  layout: ServerInstallLayout | { readonly error: string };
  hostServices: ServerDoctorReport["hostServices"];
  migrations: ServerDoctorReport["migrations"];
  upgradeJournal: ServerDoctorReport["upgradeJournal"];
  logSource: string | null;
  /** Windows-only audits (owner-acl, conpty, path-length); inert off win32. */
  win32?: Win32DoctorInput;
}): ServerDoctorCheck[] {
  const checks: ServerDoctorCheck[] = [];

  checks.push(
    !("error" in input.layout)
      ? {
          name: "install-layout",
          status: "ok",
          detail: `Resolved ${input.layout.kind} layout at ${input.layout.root}.`,
        }
      : { name: "install-layout", status: "error", detail: input.layout.error },
  );

  checks.push({
    name: "ssh-capability",
    status: input.hostServices.ssh.enabled ? "ok" : "warn",
    detail: input.hostServices.ssh.reason,
  });
  checks.push({
    name: "computer-use-capability",
    status: input.hostServices.computerUse.enabled ? "ok" : "warn",
    detail: input.hostServices.computerUse.reason,
  });

  // Names the effective exposure mode (Gate 6 item 4.1) and warns on every
  // plaintext exposure beyond loopback; a refused bind is an error.
  {
    const bind = input.bind;
    const exposure =
      bind.mode === "lan"
        ? `plaintext LAN (bound to ${bind.host})`
        : bind.mode === "tailnet"
          ? `plaintext tailnet (bound to ${bind.host})`
          : `loopback (bound to ${bind.host})`;
    checks.push(
      bind.refusalReason !== null
        ? {
            name: "bind-exposure",
            status: "error",
            detail: bind.refusalReason,
          }
        : {
            name: "bind-exposure",
            status: bind.mode === "loopback" ? "ok" : "warn",
            detail:
              bind.mode === "loopback"
                ? `Remote access exposure: ${exposure}.`
                : `Remote access exposure: ${exposure}${
                    bind.plaintextLanAcknowledged && bind.mode === "lan"
                      ? " — plaintext LAN exposure acknowledged (PORACODE_ALLOW_PLAINTEXT_LAN=1); TLS is not configured yet."
                      : " over plaintext; TLS is not configured yet."
                  }`,
          },
    );
  }

  if (!input.dataRootPresent) {
    checks.push({
      name: "owned-root",
      status: "warn",
      detail: "The owned root has not been created yet; the profile was never started.",
    });
  } else if (input.rootManifest === null) {
    checks.push({
      name: "owned-root",
      status: "error",
      detail: "The owned root exists but its host-root manifest is missing or unreadable.",
    });
  } else {
    checks.push({
      name: "owned-root",
      status: "ok",
      detail: `Owned root present (${input.rootManifest.source}, ${input.rootManifest.activation})${
        input.stateDatabasePresent ? " with its database." : " without a database."
      }`,
    });
  }

  const lease = input.ownerRecord;
  const pidAlive = lease !== null && isPidAlive(lease.pid);
  if (lease === null) {
    checks.push({
      name: "owner-lease",
      status: input.kernelLock.state === "locked" ? "error" : "ok",
      detail:
        input.kernelLock.state === "locked"
          ? "The kernel lock is held but no owner record matches this profile."
          : "No owner holds this profile.",
    });
  } else if (pidAlive && input.kernelLock.state === "locked") {
    checks.push({
      name: "owner-lease",
      status: "ok",
      detail: `Live ${lease.kind} owner (phase ${lease.phase}, pid ${lease.pid}).`,
    });
  } else if (pidAlive && input.kernelLock.state === "skipped-same-process") {
    checks.push({
      name: "owner-lease",
      status: "ok",
      detail: `Owner record is this process (pid ${lease.pid}, phase ${lease.phase}); lock probe skipped.`,
    });
  } else if (input.kernelLock.state === "locked") {
    checks.push({
      name: "owner-lease",
      status: "warn",
      detail: `The kernel lock is held although recorded pid ${lease.pid} is not running; the lock belongs to another process or was orphaned.`,
    });
  } else {
    checks.push({
      name: "owner-lease",
      status: "warn",
      detail: `Stale owner record from ${lease.startedAt}; recorded pid ${lease.pid} is not running.`,
    });
  }

  if (input.credentials.error !== null) {
    checks.push({ name: "credentials", status: "error", detail: input.credentials.error });
  } else if (input.liveStatus.reachable && input.liveStatus.mode === "desktop") {
    checks.push({
      name: "credentials",
      status: "ok",
      detail:
        "Credential storage is managed by the authenticated desktop owner. " +
        "Its native key and persistent-credential availability were not inspected by this command.",
    });
  } else if (input.credentials.mode === null) {
    checks.push({
      name: "credentials",
      status: "warn",
      detail: "Credential key is not initialized for this profile.",
    });
  } else {
    checks.push({
      name: "credentials",
      status: input.credentials.mode === "session-only" ? "warn" : "ok",
      detail:
        input.credentials.mode === "session-only"
          ? "Session-only key: persistent credentials are unavailable across restarts."
          : `Credential mode ${input.credentials.mode} (fingerprint ${
              input.credentials.fingerprintPrefix ?? "none"
            }…).`,
    });
  }

  if (input.liveStatus.reachable) {
    checks.push({
      name: "remote-access",
      status: "ok",
      detail: `Authenticated describe answered: ${input.liveStatus.state} at ${
        input.liveStatus.endpoint ?? "no endpoint"
      }.`,
    });
    // Authenticated liveness does not establish release identity or lifecycle admission.
    const live = input.liveStatus;
    if (live.mode === "desktop") {
      checks.push({
        name: "upgrade-identity",
        status: "ok",
        detail:
          "Lifecycle is managed by the desktop app; CLI server drain/upgrade operations do not apply. " +
          "This command does not verify the desktop release build identity.",
      });
    } else if (live.statusSupported && live.build) {
      checks.push({
        name: "upgrade-identity",
        status: live.admission === "held" ? "warn" : "ok",
        detail:
          `Authenticated status reports build ${live.build.version} ` +
          `(entrypoint ${live.build.entrypointSha256?.slice(0, 16) ?? "unreadable"}…, ` +
          `admission ${live.admission ?? "unknown"}).`,
      });
    } else {
      checks.push({
        name: "upgrade-identity",
        status: "warn",
        detail:
          "The server build identity was not verified. Status may be unsupported or unavailable; " +
          "this does not establish owner age or permission to drain/upgrade it. " +
          "An upgrade candidate must prove its own exact build before admission.",
      });
    }
  } else if (input.discovery !== null) {
    checks.push({
      name: "remote-access",
      status: "warn",
      detail: `Discovery records port ${input.discovery.port} but the owner did not answer: ${input.liveStatus.error}`,
    });
  } else {
    checks.push({
      name: "remote-access",
      status: "warn",
      detail: input.discoveryError ?? "No control discovery published; the owner is not running.",
    });
  }

  {
    const migrations = input.migrations;
    checks.push(
      migrations.forwardOnly.length === 0
        ? {
            name: "migration-policy",
            status: "ok",
            detail:
              `Schema ${migrations.latestSchemaVersion}; every migration is ` +
              "rollback-compatible, so a code-only rollback is data-safe.",
          }
        : {
            name: "migration-policy",
            status: "warn",
            detail:
              `Schema ${migrations.latestSchemaVersion}; forward-only migration(s) ` +
              `${migrations.forwardOnly.map((entry) => entry.version).join(", ")} ` +
              `(rollback-compatible through ${migrations.rollbackCompatibleThrough}). ` +
              "An upgrade past them requires a consistent backup before the candidate runs, " +
              "and the backup must never be restored over accepted newer writes.",
          },
    );
  }

  {
    const journal = input.upgradeJournal;
    checks.push(
      journal.state === "absent"
        ? {
            name: "upgrade-journal",
            status: "ok",
            detail: "No interrupted upgrade journal; no staged admission hold.",
          }
        : journal.state === "ok"
          ? journal.terminal
            ? {
                name: "upgrade-journal",
                status: "ok",
                detail:
                  `The last upgrade (${journal.releaseId}) is terminal (${journal.phase}); ` +
                  "the next upgrade replaces the journal.",
              }
            : {
                name: "upgrade-journal",
                status: "warn",
                detail:
                  `An upgrade of this prefix did not finish (phase ${journal.phase}, release ` +
                  `${journal.releaseId}, updated ${journal.updatedAt}` +
                  (journal.expectedVersion !== null
                    ? `, expected version ${journal.expectedVersion}`
                    : "") +
                  (journal.forwardOnlyMigration
                    ? "; a forward-only migration was pending, so a backup is required before " +
                      "retrying"
                    : "") +
                  (journal.backupPath !== null ? `, backup ${journal.backupPath}` : "") +
                  "). " +
                  describeUpgradeJournalRemediation({
                    prefix: journal.prefix,
                    phase: journal.phase,
                    releaseDir: journal.releaseDir,
                  }),
              }
          : {
              name: "upgrade-journal",
              status: "error",
              detail:
                `The upgrade journal at ${journal.path} is present but ${journal.state} ` +
                `(${journal.reason}). Releases under the prefix stay non-admitting until it is ` +
                "resolved; inspect it, then use `poracode-server upgrade --resume` or " +
                "`poracode-server upgrade --abandon-journal --confirm` after verifying nothing " +
                "is running.",
            },
    );
  }

  if (input.win32 !== undefined) checks.push(...buildWin32Checks(input.win32, input.layout));

  checks.push(
    input.logSource === null
      ? {
          name: "recent-errors",
          status: "warn",
          detail: "No log file passed; rerun with --log-file <path> to include a redacted tail.",
        }
      : { name: "recent-errors", status: "ok", detail: `Redacted tail of ${input.logSource}.` },
  );
  return checks;
}

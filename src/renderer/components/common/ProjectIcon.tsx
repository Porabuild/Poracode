import { useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import { House } from "lucide-react";
import type { Project, ProjectLocation } from "@/shared/contracts";
import { isHomeProject } from "@/shared/homeScope";
import {
  isValidProjectIconDataUrl,
  parseProjectIcon,
  projectSupportsFileIcons,
  resolveProjectIconPath,
} from "@/shared/projectIcon";
import {
  PROJECT_MONOGRAM_PALETTE,
  projectMonogramInitial,
  projectMonogramVariant,
} from "@/shared/projectMonogram";
import { resolveLocalImageDisplayUrl } from "@/shared/localImageDisplay";
import { toLocalFileUrl } from "@/shared/promptContent";
import { getProjectFsPath } from "@/shared/wsl";
import { isRemoteSession, readBridge } from "@/renderer/bridge";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";
import { findProjectIcon } from "@/renderer/utils/projectIcons";
import { resolveProjectIconColor } from "@/renderer/utils/projectIconColors";

type ProjectIconSource = Pick<
  Project,
  "id" | "icon" | "iconDataUrl" | "location" | "remoteServerId"
> & {
  readonly name?: string | undefined;
};

// ── `auto` resolution cache ─────────────────────────────────────────
// Fallback local probe for Electron desktop before the host-cached
// `iconDataUrl` arrives; results are cached per project + folder.

const autoIconResults = new Map<string, string | null>();
const autoIconInFlight = new Set<string>();
const autoIconListeners = new Set<() => void>();

function subscribeAutoIcons(listener: () => void): () => void {
  autoIconListeners.add(listener);
  return () => {
    autoIconListeners.delete(listener);
  };
}

function notifyAutoIcons(): void {
  for (const listener of autoIconListeners) listener();
}

/**
 * Keyed by project + folder so relocating a project re-runs detection.
 * Undefined whenever the local probe cannot run at all (remote/PWA/home).
 */
function autoIconKey(project: ProjectIconSource): string | undefined {
  if (isHomeProject(project) || !projectSupportsFileIcons(project) || isRemoteSession()) {
    return undefined;
  }
  const rootPath = getProjectFsPath(project.location);
  return rootPath ? `${project.id}|${rootPath}` : undefined;
}

/** Probe the folder once per key; both a hit and a failure are cached. */
function startAutoIconDetection(key: string, location: ProjectLocation): void {
  if (autoIconResults.has(key) || autoIconInFlight.has(key)) return;
  const detect = readBridge()?.detectProjectIcon;
  if (typeof detect !== "function") {
    autoIconResults.set(key, null);
    return;
  }
  autoIconInFlight.add(key);
  detect({ projectLocation: location })
    .then((path) => {
      autoIconResults.set(key, path);
    })
    .catch(() => {
      autoIconResults.set(key, null);
    })
    .finally(() => {
      autoIconInFlight.delete(key);
      notifyAutoIcons();
    });
}

function useAutoIconPath(project: ProjectIconSource | undefined): string | null | undefined {
  const key = project ? autoIconKey(project) : undefined;
  const location = project?.location;
  useEffect(() => {
    if (!key || !location) return;
    startAutoIconDetection(key, location);
  }, [key, location]);
  return useSyncExternalStore(subscribeAutoIcons, () =>
    key ? (autoIconResults.get(key) ?? undefined) : undefined,
  );
}

/**
 * Renderable URL for an image stored relative to the project folder, or null
 * when the path escapes the root. Exported for the picker, which previews the
 * icon files discovered inside the project.
 */
export function projectIconImageUrl(
  project: ProjectIconSource,
  relativePath: string,
): string | null {
  const rootPath = getProjectFsPath(project.location);
  if (!rootPath) return null;
  const absolutePath = resolveProjectIconPath(rootPath, relativePath);
  if (!absolutePath) return null;
  return resolveLocalImageDisplayUrl(toLocalFileUrl(absolutePath));
}

/**
 * Resolve a project's icon to a renderable node, or null when no custom glyph
 * or discovered image exists and the caller should render its own fallback.
 *
 * Resolution order:
 * 1. Explicit Lucide glyph (`lucide:<name>[:<color>]`)
 * 2. Explicit opt-out (`none`) -> null
 * 3. Host-cached `iconDataUrl` (works on Electron, web/PWA, remote hosts)
 * 4. Local Electron `file:<path>` or default auto-discovery probe
 */
export function useProjectIconNode(
  project: ProjectIconSource,
  className?: string | undefined,
  roundedClassName?: string | undefined,
): ReactNode | null {
  const spec = parseProjectIcon(project.icon);
  const isMalformed = project.icon !== undefined && spec === undefined;
  const hostDataUrl =
    !isMalformed &&
    spec?.kind !== "lucide" &&
    spec?.kind !== "none" &&
    isValidProjectIconDataUrl(project.iconDataUrl)
      ? project.iconDataUrl
      : undefined;
  // Auto-detect by default when `icon` is unset or `"auto"` and no host data URL
  // has been attached yet. Malformed stored icon strings stay inert.
  const wantsLocalAuto = !isMalformed && !hostDataUrl && (!spec || spec.kind === "auto");
  const autoPath = useAutoIconPath(wantsLocalAuto ? project : undefined);

  const [imageFailed, setImageFailed] = useState(false);
  const relativePath =
    isMalformed || hostDataUrl || spec?.kind === "lucide" || spec?.kind === "none"
      ? undefined
      : spec?.kind === "file"
        ? spec.path
        : (autoPath ?? undefined);
  const localImageUrl =
    !hostDataUrl && projectSupportsFileIcons(project) && relativePath
      ? projectIconImageUrl(project, relativePath)
      : undefined;
  const imageUrl = hostDataUrl ?? localImageUrl;

  const [prevImageUrl, setPrevImageUrl] = useState(imageUrl);
  if (prevImageUrl !== imageUrl) {
    setPrevImageUrl(imageUrl);
    setImageFailed(false);
  }

  if (isMalformed || spec?.kind === "none") return null;
  if (spec?.kind === "lucide") {
    const entry = findProjectIcon(spec.name);
    if (!entry) return null;
    const color = resolveProjectIconColor(spec.color);
    return (
      <entry.Icon
        className={`${className ?? "size-4"} shrink-0`}
        aria-hidden="true"
        {...(color ? { style: { color } } : {})}
      />
    );
  }
  if (!imageUrl || imageFailed) return null;
  return (
    <span
      className={`${className ?? "size-4"} relative inline-flex shrink-0 items-center justify-center overflow-hidden ${roundedClassName ?? "rounded-[4px]"} bg-[var(--content-surface-fill)] shadow-[inset_0_0_0_0.5px_var(--hairline-strong)]`}
      aria-hidden="true"
    >
      <img
        src={imageUrl}
        alt=""
        draggable={false}
        onError={() => setImageFailed(true)}
        className="size-full object-cover"
      />
    </span>
  );
}

const AVATAR_SIZE_DEFAULTS = {
  md: {
    className: "size-4",
    roundedClassName: "rounded-[4px]",
    textClassName: "text-[10px]",
  },
  xs: {
    className: "size-2.5",
    roundedClassName: "rounded-[3px]",
    textClassName: "text-[7px]",
  },
} as const;

export type ProjectAvatarSize = keyof typeof AVATAR_SIZE_DEFAULTS;

/** Standalone form for surfaces that render one project's icon (or nothing). */
export function ProjectIcon(props: {
  project: ProjectIconSource;
  className?: string | undefined;
  roundedClassName?: string | undefined;
}) {
  return useProjectIconNode(props.project, props.className, props.roundedClassName);
}

/**
 * 4px-rounded monogram badge used when a project has no discovered/custom image
 * and no Lucide glyph. Renders a quiet theme-derived neutral tile by default, or
 * a deterministic tinted badge when `colorfulProjectBadges` is enabled.
 */
export function ProjectMonogramBadge(props: {
  seed: string;
  name: string;
  className?: string | undefined;
  textClassName?: string | undefined;
  roundedClassName?: string | undefined;
}) {
  const colorful = useSharedSettings((s) => s.colorfulProjectBadges);
  const variant = projectMonogramVariant(props.seed);
  const palette = PROJECT_MONOGRAM_PALETTE[variant];
  const initial = projectMonogramInitial(props.name);
  const sizeClass = props.className ?? "size-4";
  const radiusClass = props.roundedClassName ?? "rounded-[4px]";
  const textClass = props.textClassName ?? "text-[10px]";
  return (
    <span
      data-project-monogram={colorful ? variant : "neutral"}
      aria-hidden="true"
      className={`${sizeClass} inline-flex shrink-0 select-none items-center justify-center ${radiusClass} font-semibold leading-none ${
        colorful ? "text-white" : "text-foreground"
      } ${textClass}`}
      style={
        colorful
          ? {
              backgroundImage:
                "linear-gradient(180deg, rgba(255, 255, 255, 0.16) 0%, rgba(255, 255, 255, 0) 100%)",
              backgroundColor: palette.bg,
              boxShadow: `inset 0 0 0 0.5px ${palette.border}`,
              textShadow: "0 0 4px rgba(0, 0, 0, 0.25)",
            }
          : {
              backgroundColor: "color-mix(in oklab, var(--foreground) 9%, transparent)",
              boxShadow: "inset 0 0 0 0.5px var(--hairline-strong)",
            }
      }
    >
      {initial}
    </span>
  );
}

/**
 * Always-present project avatar: renders the resolved project icon (Lucide
 * glyph or discovered/custom image tile), `<House>` for the built-in Home
 * project, or a monogram badge as fallback (neutral by default, or tinted
 * when enabled in Appearance settings).
 */
export function ProjectAvatar(props: {
  project?: ProjectIconSource | undefined;
  projectId?: string | undefined;
  fallbackName?: string | undefined;
  size?: ProjectAvatarSize | undefined;
  className?: string | undefined;
  textClassName?: string | undefined;
  roundedClassName?: string | undefined;
}) {
  const defaults = AVATAR_SIZE_DEFAULTS[props.size ?? "md"];
  const className = props.className ?? defaults.className;
  const textClassName = props.textClassName ?? defaults.textClassName;
  const roundedClassName = props.roundedClassName ?? defaults.roundedClassName;
  if (props.project) {
    return (
      <ProjectAvatarResolved
        project={props.project}
        fallbackName={props.fallbackName}
        className={className}
        textClassName={textClassName}
        roundedClassName={roundedClassName}
      />
    );
  }
  const name = props.fallbackName ?? "";
  return (
    <ProjectMonogramBadge
      seed={props.projectId ?? name}
      name={name}
      className={className}
      textClassName={textClassName}
      roundedClassName={roundedClassName}
    />
  );
}

function ProjectAvatarResolved(props: {
  project: ProjectIconSource;
  fallbackName: string | undefined;
  className: string;
  textClassName: string;
  roundedClassName: string;
}) {
  const resolved = useProjectIconNode(props.project, props.className, props.roundedClassName);
  if (resolved) return resolved;
  if (isHomeProject(props.project)) {
    return <House className={`${props.className} shrink-0 text-muted`} aria-hidden="true" />;
  }
  const name = props.project.name ?? props.fallbackName ?? "";
  return (
    <ProjectMonogramBadge
      seed={props.project.id}
      name={name}
      className={props.className}
      textClassName={props.textClassName}
      roundedClassName={props.roundedClassName}
    />
  );
}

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
  className?: string,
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
      className={`${className ?? "size-4"} relative inline-flex shrink-0 items-center justify-center overflow-hidden rounded-[4px] bg-[var(--content-surface-fill)] shadow-[inset_0_0_0_0.5px_var(--hairline-strong)]`}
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

/** Standalone form for surfaces that render one project's icon (or nothing). */
export function ProjectIcon(props: { project: ProjectIconSource; className?: string }) {
  return useProjectIconNode(props.project, props.className);
}

/**
 * Tinted 4px-rounded monogram badge (OpenCode-style) used when a project has
 * no discovered/custom image and no Lucide glyph.
 */
export function ProjectMonogramBadge(props: {
  seed: string;
  name: string;
  className?: string;
  textClassName?: string;
}) {
  const variant = projectMonogramVariant(props.seed);
  const palette = PROJECT_MONOGRAM_PALETTE[variant];
  const initial = projectMonogramInitial(props.name);
  return (
    <span
      data-project-monogram={variant}
      aria-hidden="true"
      className={`${props.className ?? "size-4"} inline-flex shrink-0 select-none items-center justify-center rounded-[4px] font-semibold leading-none text-white ${props.textClassName ?? "text-[10px]"}`}
      style={{
        backgroundImage: `linear-gradient(180deg, rgba(255, 255, 255, 0.16) 0%, rgba(255, 255, 255, 0) 100%)`,
        backgroundColor: palette.bg,
        boxShadow: `inset 0 0 0 0.5px ${palette.border}`,
        textShadow: "0 0 4px rgba(0, 0, 0, 0.25)",
      }}
    >
      {initial}
    </span>
  );
}

/**
 * Always-present project avatar: renders the resolved project icon (Lucide
 * glyph or discovered/custom image tile), `<House>` for the built-in Home
 * project, or a deterministic tinted monogram badge as fallback.
 */
export function ProjectAvatar(props: {
  project?: ProjectIconSource | undefined;
  projectId?: string | undefined;
  fallbackName?: string | undefined;
  className?: string | undefined;
  textClassName?: string | undefined;
}) {
  const { project, className = "size-4", textClassName } = props;
  if (project) {
    return (
      <ProjectAvatarResolved
        project={project}
        fallbackName={props.fallbackName}
        className={className}
        textClassName={textClassName}
      />
    );
  }
  const name = props.fallbackName ?? "";
  return (
    <ProjectMonogramBadge
      seed={props.projectId ?? name}
      name={name}
      className={className}
      {...(textClassName ? { textClassName } : {})}
    />
  );
}

function ProjectAvatarResolved(props: {
  project: ProjectIconSource;
  fallbackName?: string | undefined;
  className: string;
  textClassName?: string | undefined;
}) {
  const resolved = useProjectIconNode(props.project, props.className);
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
      {...(props.textClassName ? { textClassName: props.textClassName } : {})}
    />
  );
}

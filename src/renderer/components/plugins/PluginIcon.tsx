import { useEffect, useEffectEvent, useRef, useState } from "react";
import { usePlugins } from "@/renderer/state/pluginsStore";
import type { LoadedPlugin } from "@/shared/contracts";
import type { PluginArtworkTarget } from "@/shared/contracts/pluginCatalog";
import { Globe, Monitor, Network, Smartphone, TerminalSquare } from "lucide-react";
import { usePluginHostTransport } from "./PluginHostContext";
import {
  getCachedPluginArtwork,
  invalidatePluginArtworkEntry,
  loadPluginArtwork,
  usePluginArtworkGeneration,
} from "./pluginArtworkCache";
import { renderPluginBrandIcon } from "./pluginBrandIcons";
import appIcon from "../../../../build/icon.png";

const BUNDLED_LOCAL_ICON_IDS = new Set([
  "app-controls",
  "terminal",
  "devices",
  "browser-tools",
  "chrome-tools",
  "computer-use",
  "subagent-delegation",
]);

/**
 * A plugin's identity mark.
 *
 * The wrapper is the icon box and the only thing callers size. Artwork fills
 * that box and carries a proportional corner radius so an authored square logo
 * reads as an app icon rather than a pasted bitmap; transparent marks keep
 * their own shape. Curated vector brand marks render immediately on frame 0
 * while host-resolved artwork loads through a bounded, deduplicated cache.
 */
export function PluginIcon(props: {
  pluginId: string;
  className?: string;
  target?: PluginArtworkTarget;
  pluginRoot?: string;
  pluginSource?: LoadedPlugin["source"];
}) {
  const anchor = useRef<HTMLSpanElement>(null);
  const { isRemote, hostKey, projectFsPath, pluginCatalog } = usePluginHostTransport();
  const artworkGeneration = usePluginArtworkGeneration();
  // Built-in bundled Poracode plugins ship local vector/bitmap marks and never
  // carry third-party artwork on disk, so skip redundant host artwork IPCs.
  const skipHostArtwork =
    !props.target &&
    (props.pluginSource === "bundled" ||
      (!props.pluginRoot && BUNDLED_LOCAL_ICON_IDS.has(props.pluginId)));
  const needsLocalScopeLookup =
    !skipHostArtwork &&
    !props.target &&
    !isRemote &&
    Boolean(props.pluginRoot) &&
    props.pluginSource !== "user";
  const localScope = usePlugins((state) => {
    if (!needsLocalScopeLookup || !props.pluginRoot) return undefined;
    for (const scopeKey of Object.keys(state.pluginsByScope)) {
      if (!scopeKey) continue;
      const plugins = state.pluginsByScope[scopeKey];
      if (
        plugins?.some(
          (plugin) => plugin.name === props.pluginId && plugin.root === props.pluginRoot,
        )
      ) {
        return scopeKey;
      }
    }
    return undefined;
  });
  const scope = isRemote ? (props.pluginRoot ? projectFsPath : undefined) : localScope;
  const target: PluginArtworkTarget = props.target ?? {
    type: "plugin",
    pluginName: props.pluginId,
    ...(scope ? { projectFsPath: scope } : {}),
  };
  const targetKey = JSON.stringify(target);
  const cacheKey = `${isRemote ? `remote:${hostKey ?? ""}:${projectFsPath ?? ""}` : "local"}:${targetKey}`;
  const renderKey = `${artworkGeneration}:${cacheKey}`;
  const cachedImage = skipHostArtwork ? undefined : getCachedPluginArtwork(cacheKey);
  const [artwork, setArtwork] = useState<{ key: string; dataUrl: string | undefined }>();

  const requestArtwork = useEffectEvent(() => loadPluginArtwork(cacheKey, target, pluginCatalog));

  useEffect(() => {
    if (skipHostArtwork) return;
    if (getCachedPluginArtwork(cacheKey) !== undefined) return;
    let active = true;
    const load = async () => {
      const dataUrl = await requestArtwork();
      if (active && dataUrl) {
        setArtwork({ key: renderKey, dataUrl });
      }
    };
    const observer =
      typeof IntersectionObserver === "undefined"
        ? undefined
        : new IntersectionObserver(
            (entries) => {
              if (entries.some((entry) => entry.isIntersecting)) {
                observer?.disconnect();
                void load();
              }
            },
            { rootMargin: "120px" },
          );
    if (observer && anchor.current) observer.observe(anchor.current);
    else void load();
    return () => {
      active = false;
      observer?.disconnect();
    };
  }, [cacheKey, renderKey, skipHostArtwork]);

  const resolvedImage =
    artwork?.key === renderKey
      ? artwork.dataUrl
      : typeof cachedImage === "string"
        ? cachedImage
        : undefined;

  return (
    <span
      ref={anchor}
      aria-hidden="true"
      style={{ containerType: "size" }}
      className={`${props.className ?? "size-5"} inline-flex shrink-0 items-center justify-center`}
    >
      {resolvedImage ? (
        <img
          src={resolvedImage}
          alt=""
          draggable={false}
          decoding="async"
          className="size-full rounded-[15%] object-contain"
          onError={() => {
            invalidatePluginArtworkEntry(cacheKey);
            setArtwork({ key: renderKey, dataUrl: undefined });
          }}
        />
      ) : (
        <PluginIconFallback
          pluginId={props.pluginId}
          {...(props.className ? { className: props.className } : {})}
        />
      )}
    </span>
  );
}

function PluginIconFallback(props: { pluginId: string; className?: string }) {
  const className = props.className ?? "size-5";
  switch (props.pluginId) {
    case "app-controls":
      return <img src={appIcon} alt="" className={`${className} rounded-[15%]`} />;
    case "terminal":
      return <TerminalSquare className={className} />;
    case "devices":
      return <Smartphone className={className} />;
    case "browser-tools":
      return <Globe className={className} />;
    case "chrome-tools":
      return (
        <svg aria-hidden="true" viewBox="0 0 24 24" className={className} fill="#4285f4">
          <path d="M12 0C8.21 0 4.831 1.757 2.632 4.501l3.953 6.848A5.454 5.454 0 0 1 12 6.545h10.691A12 12 0 0 0 12 0zM1.931 5.47A11.943 11.943 0 0 0 0 12c0 6.012 4.42 10.991 10.189 11.864l3.953-6.847a5.45 5.45 0 0 1-6.865-2.29zm13.342 2.166a5.446 5.446 0 0 1 1.45 7.09l.002.001h-.002l-5.344 9.257c.206.01.413.016.621.016 6.627 0 12-5.373 12-12 0-1.54-.29-3.011-.818-4.364zM12 16.364a4.364 4.364 0 1 1 0-8.728 4.364 4.364 0 0 1 0 8.728Z" />
        </svg>
      );
    case "computer-use":
      return <Monitor className={className} />;
    case "subagent-delegation":
      return <Network className={className} />;
    case "github":
      return (
        <svg aria-hidden="true" viewBox="0 0 24 24" className={className} fill="currentColor">
          <path d="M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12" />
        </svg>
      );
    default: {
      const brand = renderPluginBrandIcon(props.pluginId, className);
      if (brand) return brand;
      return (
        <span
          className="inline-flex size-full items-center justify-center font-semibold uppercase leading-none tracking-tight text-foreground/65"
          style={{ fontSize: "42cqi" }}
        >
          {props.pluginId
            .split(/[.-]/u)
            .map((part) => part[0])
            .slice(0, 2)
            .join("")}
        </span>
      );
    }
  }
}

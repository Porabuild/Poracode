import { Tabs, Tooltip } from "@heroui/react";
import { Plural, Trans, useLingui } from "@lingui/react/macro";
import { FolderOpen, Search, Settings2, X } from "lucide-react";
import { useDeferredValue, useRef, useState, type ReactNode } from "react";
import { Button, OptionMenu, PixelLoader } from "@/renderer/components/common";
import { CountBadge } from "@/renderer/components/common/CountBadge";
import { EmptyState } from "@/renderer/components/common/EmptyState";
import { iconButtonClass } from "@/renderer/components/common/IconButton";
import { InlineAlert } from "@/renderer/components/common/InlineAlert";
import { Input } from "@/renderer/components/common/Input";
import { isPluginSupportedOnHost, resolveInstalledPluginState } from "@/shared/plugins/catalog";
import {
  canonicalPluginCategory,
  PLUGIN_CATEGORY_OTHER,
  pluginCategorySortOrder,
  type PluginCategorySectionId,
} from "@/shared/plugins/categories";
import type { PluginCatalogSnapshot } from "@/shared/contracts/pluginCatalog";
import { PluginIcon } from "./PluginIcon";
import { usePluginHostInstalledPlugins, usePluginHostTransport } from "./PluginHostContext";
import { usePluginCategoryLabel } from "./pluginCategories";
import type { LocalizedPlugin } from "./pluginCopy";
import { PluginCatalogBrowser } from "./PluginCatalogBrowser";
import {
  catalogEntryKey,
  useDelayedLoading,
  type PluginCatalogController,
  type PluginCatalogTarget,
} from "./usePluginCatalog";

/** Rows rendered per category before its inline "Show more". */
const SECTION_ROWS = 8;

type BrowseRow =
  | {
      kind: "loaded";
      key: string;
      group: string;
      entry: LocalizedPlugin;
      sourceName: string | undefined;
      isCatalogInstalled: boolean;
    }
  | {
      kind: "catalog";
      key: string;
      group: string;
      target: PluginCatalogTarget;
      name: string;
      description: string;
      sourceName: string;
      installed: boolean;
    };

interface BrowseSection {
  key: string;
  label: string;
  order: number;
  rows: BrowseRow[];
}

export function PluginMarketplace(props: {
  plugins: readonly LocalizedPlugin[];
  hostPlatform: NodeJS.Platform;
  catalog: PluginCatalogController;
  onOpen: (pluginId: string) => void;
  onOpenCatalog: (target: PluginCatalogTarget) => void;
}) {
  const { t } = useLingui();
  const [query, setQuery] = useState("");
  const deferredQuery = useDeferredValue(query);
  const [installedOnly, setInstalledOnly] = useState(false);
  const [sourceId, setSourceId] = useState("all");
  const [categoryFilter, setCategoryFilter] = useState("all");
  const [sourcesOpen, setSourcesOpen] = useState(false);
  const [expandedSections, setExpandedSections] = useState<Record<string, boolean>>({});
  const searchInputRef = useRef<HTMLInputElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const categoryLabel = usePluginCategoryLabel();

  const clearSearch = () => {
    setQuery("");
    setCategoryFilter("all");
    setExpandedSections({});
    searchInputRef.current?.focus();
  };

  const toggleSectionExpanded = (sectionKey: string, expanded: boolean) => {
    setExpandedSections((previous) => ({ ...previous, [sectionKey]: expanded }));
    queueMicrotask(() => {
      const target = [
        ...(containerRef.current?.querySelectorAll<HTMLElement>("[data-section-toggle]") ?? []),
      ].find((element) => element.dataset.sectionToggle === sectionKey);
      target?.focus();
    });
  };
  const { openPluginsFolder } = usePluginHostTransport();
  const installedPlugins = usePluginHostInstalledPlugins();
  const { catalogs, installations } = props.catalog.result;
  const showCatalogLoading = useDelayedLoading(props.catalog.busy);
  const selectedSource = catalogs.some((item) => item.id === sourceId) ? sourceId : "all";
  const normalizedQuery = deferredQuery.trim().toLowerCase();

  const receiptByPluginName = new Map(
    installations.map((item) => [item.pluginName, item] as const),
  );
  const receiptByCatalogKey = new Map(
    installations.map((item) => [`${item.catalogId}\0${item.entryName}`, item] as const),
  );
  const loadedUserNames = new Set(
    props.plugins.filter((item) => item.plugin.source === "user").map((item) => item.plugin.name),
  );
  const catalogById = new Map(catalogs.map((catalog) => [catalog.id, catalog] as const));

  const receiptFor = (entry: LocalizedPlugin) =>
    entry.plugin.source === "user" ? receiptByPluginName.get(entry.plugin.name) : undefined;

  const installed = props.plugins.filter(
    (entry) => receiptFor(entry) || resolveInstalledPluginState(entry.plugin, installedPlugins),
  );

  const loadedMatches = props.plugins.filter((entry) => {
    const receipt = receiptFor(entry);
    return (
      (selectedSource === "all" || receipt?.catalogId === selectedSource) &&
      (!installedOnly || receipt || resolveInstalledPluginState(entry.plugin, installedPlugins)) &&
      (!normalizedQuery ||
        [
          entry.name,
          entry.description,
          entry.category,
          ...(entry.plugin.manifest.keywords ?? []),
          ...entry.skills.map((skill) => skill.name),
          ...entry.mcpServers.map((server) => server.name),
          receipt?.catalogName ?? "",
        ]
          .join(" ")
          .toLowerCase()
          .includes(normalizedQuery))
    );
  });

  const catalogMatches = catalogs.flatMap((catalog) => {
    if (selectedSource !== "all" && selectedSource !== catalog.id) return [];
    return catalog.entries.flatMap((entry) => {
      const receipt = receiptByCatalogKey.get(`${catalog.id}\0${entry.name}`);
      if (receipt && loadedUserNames.has(receipt.pluginName)) return [];
      if (installedOnly && !receipt) return [];
      if (
        normalizedQuery &&
        !`${entry.name} ${entry.description} ${entry.category ?? ""} ${catalog.name}`
          .toLowerCase()
          .includes(normalizedQuery)
      ) {
        return [];
      }
      return [
        {
          target: { catalogId: catalog.id, entryName: entry.name },
          catalogId: catalog.id,
          name: entry.name,
          description: entry.description,
          category: entry.category,
          sourceName: catalog.name,
          installed: !!receipt,
        },
      ];
    });
  });

  const orphanMatches = installations.flatMap((receipt) => {
    if (loadedUserNames.has(receipt.pluginName)) return [];
    const catalog = catalogById.get(receipt.catalogId);
    const listed = catalog?.entries.some((entry) => entry.name === receipt.entryName) ?? false;
    if (listed) return [];
    if (selectedSource !== "all" && selectedSource !== receipt.catalogId) return [];
    if (
      normalizedQuery &&
      !`${receipt.pluginName} ${receipt.catalogName}`.toLowerCase().includes(normalizedQuery)
    ) {
      return [];
    }
    return [
      {
        target: { catalogId: receipt.catalogId, entryName: receipt.entryName },
        name: receipt.pluginName,
        description: t`This plugin is no longer listed in a registered source.`,
        sourceName: receipt.catalogName,
        installed: true,
      },
    ];
  });

  const total = loadedMatches.length + catalogMatches.length + orphanMatches.length;

  // Catalogs that publish no category at all fall back to their source name
  // instead of dumping hundreds of rows into "Other".
  const categorylessCatalogs = new Set(
    catalogs
      .filter(
        (catalog) =>
          catalog.entries.length > 0 &&
          catalog.entries.every((entry) => canonicalPluginCategory(entry.category) === undefined),
      )
      .map((catalog) => catalog.id),
  );

  const browseRows: BrowseRow[] = [
    ...loadedMatches.map((entry): BrowseRow => {
      const receipt = receiptFor(entry);
      // An installed catalog package keeps the category its source published;
      // the package manifest is the fallback for bundled/manual plugins.
      const catalogEntry = receipt
        ? catalogById
            .get(receipt.catalogId)
            ?.entries.find((candidate) => candidate.name === receipt.entryName)
        : undefined;
      const authoredCategory = canonicalPluginCategory(catalogEntry?.category);
      return {
        kind: "loaded",
        key: `plugin:${entry.plugin.name}`,
        group: authoredCategory
          ? `category:${authoredCategory}`
          : receipt && categorylessCatalogs.has(receipt.catalogId)
            ? `source:${receipt.catalogId}`
            : `category:${
                canonicalPluginCategory(entry.plugin.poracode.category) ?? PLUGIN_CATEGORY_OTHER
              }`,
        entry,
        sourceName: receipt?.catalogName,
        isCatalogInstalled: !!receipt,
      };
    }),
    ...catalogMatches.map((entry): BrowseRow => ({
      kind: "catalog",
      key: catalogEntryKey(entry.target),
      group: categorylessCatalogs.has(entry.catalogId)
        ? `source:${entry.catalogId}`
        : `category:${canonicalPluginCategory(entry.category) ?? PLUGIN_CATEGORY_OTHER}`,
      target: entry.target,
      name: entry.name,
      description: entry.description,
      sourceName: entry.sourceName,
      installed: entry.installed,
    })),
    ...orphanMatches.map((entry): BrowseRow => ({
      kind: "catalog",
      key: catalogEntryKey(entry.target),
      group: `category:${PLUGIN_CATEGORY_OTHER}`,
      target: entry.target,
      name: entry.name,
      description: entry.description,
      sourceName: entry.sourceName,
      installed: entry.installed,
    })),
  ];

  const allSections = buildBrowseSections(browseRows, catalogs, categoryLabel, t`Other`);
  const activeCategory = allSections.some((section) => section.key === categoryFilter)
    ? categoryFilter
    : "all";
  const visibleSections =
    activeCategory === "all"
      ? allSections
      : allSections.filter((section) => section.key === activeCategory);

  const showQuickInstalled =
    installed.length > 0 &&
    !normalizedQuery &&
    selectedSource === "all" &&
    !installedOnly &&
    activeCategory === "all";

  return (
    <div ref={containerRef} className="mx-auto min-h-full max-w-[920px] pb-10">
      {/* Header mirrors AgentsHeader: title + inline Tabs + right actions cluster. */}
      <div className="mb-5 space-y-3">
        <div>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex min-w-0 flex-wrap items-center gap-3">
              <h1 className="settings-page__title text-lg font-semibold text-foreground">
                <Trans>Plugins</Trans>
              </h1>
              <Tabs
                selectedKey={installedOnly ? "installed" : "all"}
                onSelectionChange={(key) => {
                  if (key === "all" || key === "installed") {
                    setInstalledOnly(key === "installed");
                    setCategoryFilter("all");
                    setExpandedSections({});
                  }
                }}
              >
                <Tabs.ListContainer className="form-tablist form-tablist-inline w-fit max-w-full shrink-0">
                  <Tabs.List aria-label={t`Filter plugins`}>
                    <Tabs.Tab id="all" className="whitespace-nowrap">
                      <Trans>All plugins</Trans>
                      <Tabs.Indicator />
                    </Tabs.Tab>
                    <Tabs.Tab id="installed" className="whitespace-nowrap">
                      <Trans>Installed</Trans>
                      {installed.length > 0 ? (
                        <span className="ml-1.5 text-[11px] tabular-nums text-muted">
                          {installed.length}
                        </span>
                      ) : null}
                      <Tabs.Indicator />
                    </Tabs.Tab>
                  </Tabs.List>
                </Tabs.ListContainer>
              </Tabs>
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              {openPluginsFolder ? (
                <Tooltip>
                  <Tooltip.Trigger>
                    <Button
                      isIconOnly
                      size="sm"
                      variant="tertiary"
                      aria-label={t`Plugin folder`}
                      onPress={() => void openPluginsFolder()}
                    >
                      <FolderOpen className="size-4" />
                    </Button>
                  </Tooltip.Trigger>
                  <Tooltip.Content>
                    <Trans>Plugin folder</Trans>
                  </Tooltip.Content>
                </Tooltip>
              ) : null}
              <Button size="sm" variant="tertiary" onPress={() => setSourcesOpen(true)}>
                <Settings2 className="size-4" />
                <Trans>Marketplace sources</Trans>
                {catalogs.length > 0 ? (
                  <CountBadge className="ml-0.5">{catalogs.length}</CountBadge>
                ) : null}
              </Button>
            </div>
          </div>
          <p className="mt-1.5 text-xs text-muted">
            <Trans>Discover skills and MCP servers from your marketplace sources.</Trans>
          </p>
        </div>

        {/* Search + source filter in one aligned toolbar row. */}
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative min-w-[200px] flex-1">
            <Search className="pointer-events-none absolute left-3 top-1/2 z-10 size-4 -translate-y-1/2 text-muted" />
            <Input
              ref={searchInputRef}
              size="sm"
              aria-label={t`Search plugins`}
              className={`w-full pl-9 ${query ? "pr-8" : ""}`}
              placeholder={t`Search plugins, skills, and servers...`}
              value={query}
              onChange={(event) => {
                setQuery(event.target.value);
                setExpandedSections({});
              }}
            />
            {query ? (
              <button
                type="button"
                aria-label={t`Clear search`}
                className={`absolute right-1.5 top-1/2 z-10 -translate-y-1/2 ${iconButtonClass({
                  iconSize: "xs",
                  tone: "muted",
                })}`}
                onClick={clearSearch}
              >
                <X className="size-3.5" />
              </button>
            ) : null}
          </div>
          {catalogs.length > 0 ? (
            <OptionMenu
              value={selectedSource}
              placeholder={t`Marketplace source`}
              options={[
                { id: "all", label: t`All sources` },
                ...catalogs.map((catalog) => ({ id: catalog.id, label: catalog.name })),
              ]}
              onChange={(value) => {
                setSourceId(value);
                setCategoryFilter("all");
                setExpandedSections({});
              }}
            />
          ) : null}
        </div>

        {/* Category filter pills for fast navigation across large marketplaces. */}
        {!installedOnly && allSections.length > 1 ? (
          <div
            role="group"
            aria-label={t`Categories`}
            className="-mx-1 flex items-center gap-1 overflow-x-auto px-1 pb-0.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
          >
            <CategoryPill
              active={activeCategory === "all"}
              label={t`All`}
              count={total}
              onPress={() => {
                setCategoryFilter("all");
                setExpandedSections({});
              }}
            />
            {allSections.map((section) => (
              <CategoryPill
                key={section.key}
                active={activeCategory === section.key}
                label={section.label}
                count={section.rows.length}
                onPress={() => {
                  setCategoryFilter(section.key);
                  setExpandedSections({});
                }}
              />
            ))}
          </div>
        ) : null}
      </div>

      {/* Quick access strip for installed plugins: framed icon tiles with instant tooltips. */}
      {showQuickInstalled ? (
        <section className="mb-6">
          <div className="mb-2.5 flex items-center gap-2">
            <h2 className="text-xs font-semibold text-foreground">
              <Trans>Your plugins</Trans>
            </h2>
            <CountBadge>{installed.length}</CountBadge>
          </div>
          <div className="flex flex-wrap gap-2">
            {installed.map((entry) => (
              <Tooltip key={entry.plugin.name} delay={150}>
                <Tooltip.Trigger>
                  <Button
                    isIconOnly
                    size="sm"
                    variant="ghost"
                    aria-label={t`Open ${entry.name}`}
                    data-plugin-shortcut-id={entry.plugin.name}
                    className="content-surface-row size-10 rounded-4xl p-0 text-foreground transition-colors hover:border-[var(--hairline)] hover:bg-[var(--row-hover)]"
                    onPress={() => props.onOpen(entry.plugin.name)}
                  >
                    <PluginIcon
                      pluginId={entry.plugin.name}
                      pluginRoot={entry.plugin.root}
                      pluginSource={entry.plugin.source}
                      className="size-5"
                    />
                  </Button>
                </Tooltip.Trigger>
                <Tooltip.Content>{entry.name}</Tooltip.Content>
              </Tooltip>
            ))}
          </div>
        </section>
      ) : null}

      {showCatalogLoading ? (
        <div role="status" className="mb-4 flex items-center gap-2 text-xs text-muted">
          <PixelLoader size="xs" aria-hidden />
          <Trans>Loading plugins and marketplaces…</Trans>
        </div>
      ) : null}

      {props.catalog.error && !sourcesOpen ? (
        <InlineAlert
          tone="warning"
          role="alert"
          className="mb-4 text-xs"
          action={
            <Button
              size="sm"
              variant="tertiary"
              isDisabled={props.catalog.busy}
              onPress={() => void props.catalog.run({ action: "list" })}
            >
              <Trans>Retry</Trans>
            </Button>
          }
        >
          <p>
            <Trans>
              Could not manage this plugin or marketplace. Check the source, compatibility, and
              local file changes, then try again.
            </Trans>
          </p>
        </InlineAlert>
      ) : null}

      {!total ? (
        <EmptyState
          framed
          icon={<Search className="size-5" />}
          title={
            installedOnly && !normalizedQuery ? (
              <Trans>No installed plugins yet.</Trans>
            ) : (
              <Trans>No plugins match your search.</Trans>
            )
          }
          action={
            normalizedQuery ? (
              <Button size="sm" variant="tertiary" onPress={clearSearch}>
                <Trans>Clear search</Trans>
              </Button>
            ) : undefined
          }
        />
      ) : null}

      {visibleSections.map((section) => {
        const forceExpanded = activeCategory !== "all" || normalizedQuery.length > 0;
        const expanded = forceExpanded || expandedSections[section.key] === true;
        const visible = expanded ? section.rows : section.rows.slice(0, SECTION_ROWS);
        const hidden = section.rows.length - visible.length;
        return (
          <section key={section.key} className="mb-6 last:mb-0">
            <div className="mb-2.5 flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <h2 className="text-xs font-semibold text-foreground">{section.label}</h2>
                <CountBadge>{section.rows.length}</CountBadge>
              </div>
              {!forceExpanded && expanded && section.rows.length > SECTION_ROWS ? (
                <Button
                  size="sm"
                  variant="ghost"
                  data-section-toggle={section.key}
                  className="h-6 px-2 text-[11px] text-muted hover:text-foreground"
                  onPress={() => toggleSectionExpanded(section.key, false)}
                >
                  <Trans>Show less</Trans>
                </Button>
              ) : null}
            </div>
            <div className="grid grid-cols-1 gap-2.5 md:grid-cols-2">
              {visible.map((row) =>
                row.kind === "loaded" ? (
                  <PluginRow
                    key={row.key}
                    entry={row.entry}
                    hostPlatform={props.hostPlatform}
                    sourceName={row.sourceName}
                    isCatalogInstalled={row.isCatalogInstalled}
                    onOpen={props.onOpen}
                  />
                ) : (
                  <CatalogRow key={row.key} entry={row} onOpen={props.onOpenCatalog} />
                ),
              )}
            </div>
            {hidden > 0 ? (
              <div className="mt-2">
                <Button
                  size="sm"
                  variant="ghost"
                  data-section-toggle={section.key}
                  className="h-7 px-2.5 text-xs text-muted hover:text-foreground"
                  aria-label={`${t`Show more`}: ${section.label}`}
                  onPress={() => toggleSectionExpanded(section.key, true)}
                >
                  <Trans>Show more</Trans>
                  <span className="ml-1 tabular-nums text-muted/80">+{hidden}</span>
                </Button>
              </div>
            ) : null}
          </section>
        );
      })}

      <PluginCatalogBrowser
        controller={props.catalog}
        isOpen={sourcesOpen}
        onClose={() => setSourcesOpen(false)}
      />
    </div>
  );
}

function CategoryPill(props: {
  active: boolean;
  label: string;
  count: number;
  onPress: () => void;
}) {
  return (
    <button
      type="button"
      aria-pressed={props.active}
      aria-label={`${props.label} (${props.count})`}
      onClick={props.onPress}
      className={`inline-flex h-7 shrink-0 items-center gap-1.5 rounded-3xl border px-2.5 text-xs font-medium transition-colors ${
        props.active
          ? "border-[var(--hairline-strong)] bg-[var(--row-active)] text-foreground"
          : "border-transparent bg-transparent text-muted hover:bg-[var(--row-hover)] hover:text-foreground"
      }`}
    >
      <span className="whitespace-nowrap">{props.label}</span>
      <span className="text-[11px] tabular-nums text-muted/80" aria-hidden="true">
        {props.count}
      </span>
    </button>
  );
}

function buildBrowseSections(
  rows: BrowseRow[],
  catalogs: readonly PluginCatalogSnapshot[],
  categoryLabel: (id: PluginCategorySectionId) => string,
  otherLabel: string,
): BrowseSection[] {
  const byKey = new Map<string, BrowseSection>();
  const catalogOrder = new Map(catalogs.map((catalog, index) => [catalog.id, index]));
  for (const row of rows) {
    let section = byKey.get(row.group);
    if (!section) {
      if (row.group.startsWith("source:")) {
        const catalogId = row.group.slice("source:".length);
        section = {
          key: row.group,
          label: catalogs.find((catalog) => catalog.id === catalogId)?.name ?? otherLabel,
          order: 100,
          rows: [],
        };
      } else {
        const id = row.group.slice("category:".length) as PluginCategorySectionId;
        section = {
          key: row.group,
          label: categoryLabel(id),
          order: pluginCategorySortOrder(id),
          rows: [],
        };
      }
      byKey.set(row.group, section);
    }
    section.rows.push(row);
  }
  return [...byKey.values()].sort((left, right) => {
    if (left.order !== right.order) return left.order - right.order;
    if (left.key.startsWith("source:") && right.key.startsWith("source:")) {
      return (
        (catalogOrder.get(left.key.slice("source:".length)) ?? 0) -
        (catalogOrder.get(right.key.slice("source:".length)) ?? 0)
      );
    }
    return left.label.localeCompare(right.label);
  });
}

function MarketplaceRowCard(props: {
  icon: ReactNode;
  titleId?: string;
  pluginId?: string;
  marketplaceId: string;
  title: string;
  description?: string;
  meta: ReactNode;
  onOpen: () => void;
  action: ReactNode;
}) {
  return (
    <article
      data-plugin-row
      className="content-surface flex min-w-0 items-center gap-3 p-3 transition-colors hover:border-[var(--hairline)] hover:bg-[var(--row-hover)] focus-within:border-[var(--hairline)]"
    >
      <div className="flex size-10 shrink-0 items-center justify-center rounded-4xl border border-[var(--hairline-soft)] bg-surface-secondary/70 text-foreground">
        {props.icon}
      </div>
      <div className="min-w-0 flex-1">
        <Button
          {...(props.titleId ? { id: props.titleId } : {})}
          {...(props.pluginId ? { "data-plugin-id": props.pluginId } : {})}
          data-marketplace-id={props.marketplaceId}
          size="sm"
          variant="ghost"
          className="h-auto min-h-0 max-w-full justify-start truncate !bg-transparent !p-0 text-[13px] font-semibold leading-snug text-foreground hover:underline"
          onPress={props.onOpen}
        >
          {props.title}
        </Button>
        {props.description ? (
          <p
            className="mt-0.5 line-clamp-2 text-xs leading-relaxed text-muted"
            title={props.description}
          >
            {props.description}
          </p>
        ) : null}
        <p className="mt-1 truncate text-[11px] leading-none text-muted/75">{props.meta}</p>
      </div>
      {props.action}
    </article>
  );
}

function CatalogRow(props: {
  entry: Extract<BrowseRow, { kind: "catalog" }>;
  onOpen: (target: PluginCatalogTarget) => void;
}) {
  const { t } = useLingui();
  const entry = props.entry;
  return (
    <MarketplaceRowCard
      icon={
        <PluginIcon
          pluginId={entry.name}
          target={{ type: "catalog", ...entry.target }}
          className="size-6"
        />
      }
      marketplaceId={catalogEntryKey(entry.target)}
      title={entry.name}
      {...(entry.description ? { description: entry.description } : {})}
      meta={entry.sourceName}
      onOpen={() => props.onOpen(entry.target)}
      action={
        <Button
          size="sm"
          variant={entry.installed ? "ghost" : "tertiary"}
          className="max-w-32 shrink-0"
          aria-label={t`Review ${entry.name} from ${entry.sourceName}`}
          onPress={() => props.onOpen(entry.target)}
        >
          {entry.installed ? <Trans>Manage</Trans> : <Trans>Review</Trans>}
        </Button>
      }
    />
  );
}

function PluginRow(props: {
  entry: LocalizedPlugin;
  hostPlatform: NodeJS.Platform;
  sourceName: string | undefined;
  isCatalogInstalled: boolean;
  onOpen: (name: string) => void;
}) {
  const { installPlugin } = usePluginHostTransport();
  const installedPlugins = usePluginHostInstalledPlugins();
  const { entry } = props;
  const plugin = entry.plugin;
  const installed =
    props.isCatalogInstalled || resolveInstalledPluginState(plugin, installedPlugins) !== undefined;
  const supported = isPluginSupportedOnHost(plugin, props.hostPlatform);
  const serverCount = entry.mcpServers.length;
  const titleId = `plugin-${plugin.name}-title`;
  const actionId = `plugin-${plugin.name}-action`;
  return (
    <MarketplaceRowCard
      icon={
        <PluginIcon
          pluginId={plugin.name}
          pluginRoot={plugin.root}
          pluginSource={plugin.source}
          className="size-6"
        />
      }
      titleId={titleId}
      pluginId={plugin.name}
      marketplaceId={`plugin:${plugin.name}`}
      title={entry.name}
      {...(entry.description ? { description: entry.description } : {})}
      meta={
        <>
          {props.sourceName ??
            (plugin.source === "project" ? (
              <Trans>Project</Trans>
            ) : plugin.source === "user" ? (
              <Trans>External</Trans>
            ) : (
              <Trans>Built-in</Trans>
            ))}
          {" · "}
          <Plural value={entry.skills.length} one="# skill" other="# skills" />
          {" · "}
          <Plural value={serverCount} one="# server" other="# servers" />
        </>
      }
      onOpen={() => props.onOpen(plugin.name)}
      action={
        <Button
          size="sm"
          variant={installed ? "ghost" : "tertiary"}
          className="h-auto min-h-8 max-w-32 shrink-0 whitespace-normal py-1"
          isDisabled={!supported}
          aria-labelledby={`${titleId} ${actionId}`}
          onPress={() => {
            if (!installed) void installPlugin(plugin);
            props.onOpen(plugin.name);
          }}
        >
          <span id={actionId}>
            {!supported ? (
              <Trans>Unavailable on this device</Trans>
            ) : installed ? (
              <Trans>Manage</Trans>
            ) : (
              <Trans>Install</Trans>
            )}
          </span>
        </Button>
      }
    />
  );
}

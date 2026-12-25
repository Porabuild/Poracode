# UI Patterns & Component Reuse

Component decomposition and store-subscription rules (identifier props, per-entity hooks, no prop drilling) are in [Editing & React Patterns](editing-rules.md#store-subscriptions--render-isolation). Provider UI registration is in [Agent Adapter Rules](agent-adapters.md#plugin-architecture).

## Component Reuse

Before creating a new component, check whether an existing one handles the use case.

- **`ThreadComposer`** supports an `inputContent` prop that replaces the textarea with custom content (prompt options, approval panels). Use it for any agent interaction that replaces the text input — do not create separate panels.
- **`ThreadRuntimeRequestPanel`** handles structured server requests. Terminal-mode prompts use `inputContent` on the composer instead.
- **`StatusIcon`** is the shared animated icon wrapper. Provider icons are thin wrappers that pass their SVG path — do not duplicate animation logic.
- **`getStatusTone()`** maps thread status/attention to icon tone for all providers. Do not create per-provider tone mappers.
- **`ProviderIcon`** renders the correct icon by agent kind and tone from the registry. Use it rather than importing provider icons directly.
- **`BranchSelector`** handles branch picking and worktree creation in `ThreadDraftView`. Reuse it for any branch-related UI.
- **`OptionMenu`** is the dropdown for model/effort/permission selections. It supports custom label formatters via the provider registry.
- **`Input` and `TextArea`** (imported directly from `components/common/Input` and `components/common/TextArea`, not `@heroui/react`) keep single-line inputs on the shared responsive height scale (`data-control-size`, matching adjacent `Button` heights and compact mobile 44px tap targets) and support `autoSize` on textareas.
- **`InlineAlert`** (`components/common/InlineAlert`) is the shared boxed callout for inline errors, warnings, success, and info notices (`tone="danger" | "warning" | "success" | "info"`, Soft hairline 8px radius, semantic hairline border and soft tint, automatic `role="alert"` / `role="status"`). Do not hand-roll `rounded-* border-danger/* bg-danger/*` callout boxes.
- **`EmptyState`** (`components/common/EmptyState`) is the shared centered empty state for lists, sections, overlays, and pickers (`density="compact" | "default" | "spacious"`, optional `framed` Soft hairline dashed border, icon, title, description, and action).
- **`PixelLoader`** (`components/common/PixelLoader`) is the single loading indicator across the renderer — never import `Loader2` / `LoaderCircle` from `lucide-react` or `Spinner` from `@heroui/react`. Pass `aria-hidden` when adjacent text already describes the loading state.
- **Form tabs** use HeroUI’s standard `Tabs`, `Tabs.List`, `Tabs.Tab`, `Tabs.Indicator`, and `Tabs.Panel` when a choice switches between groups of fields. Keep the default tab styling and keyboard navigation. The connection tabs in `AgentProfileDialog` are an example.

### Dialogs

Every modal and confirmation dialog in the renderer uses the shared base primitives from `components/common` (`Modal`, `ConfirmDialog`, and `AlertModal`) — do not import `Modal` or `AlertDialog` directly from `@heroui/react` (enforced by `dialogHeaderIconContract.test.tsx`; `BottomSheet` and `CommandPalette` are the only specialized non-dialog surfaces exempt).

- **Standard / form / viewer modals:** use `Modal` (`src/renderer/components/common/Modal.tsx`). It standardizes the HeroUI `Modal.Backdrop` → `Modal.Container` (`placement="center"`, `scroll="inside"`) → `Modal.Dialog` shell, close trigger (with desktop and compact header right clearance), header/body spacing (`gap: 0.25rem` header, `1rem` header-to-body gap, flush body alignment with no extra `p-4` double padding), direct-icon grid contract (`data-direct-modal-icon=""` when `icon` is provided), and compact mobile back-stack dismissal.
- **Standardized width presets (`size`):** `sm` (`460px`, default), `md` (`560px`), `lg` (`680px`), `xl` (`760px`), `2xl` (`880px`), `cover` (large workspace modals), `full` (edge-to-edge full-screen visual expansions).
- **Footer buttons:** use `<Modal.CancelButton />` (muted ghost with `slot="close"`) and `<Modal.ActionButton>` (neutral `variant="tertiary"`, inheriting `--button-fg: var(--foreground)` in dark and light modes). Do not use `variant="primary"` or hardcoded `text-white` / `!text-white` overrides on dialog confirm actions.
- **Destructive / confirmation dialogs:** use `ConfirmDialog` (`src/renderer/components/common/ConfirmDialog.tsx`) for standard confirms (`confirmVariant="danger"` or `"tertiary"`, muted ghost Cancel), or `AlertModal` from the same module for multi-phase or multi-button alert dialogs.
- **Phone-width (compact) layout:** every `Modal` and `AlertDialog` fills the viewport — header and footer stay pinned, the body scrolls, corners are square — through the one shared rule in `src/renderer/components/common/mobileModals.css`. It reaches any `Dialog` that is a direct child of its `Container`, whatever desktop size or width cap the dialog passes, so add no compact sizing, padding, or radius classes to an individual dialog. Pinned by `mobileModals.chromium.test.tsx` (`bun run test:browser`).
- That rule follows the compact-layout marker (`html[data-compact-layout]`), not the viewport width. Electron never enters the compact layout, so a narrow desktop window keeps the centered card, and emulating phone metrics on the Electron app proves nothing about phones: check compact behavior in a web or PWA client at a phone width.
- Keep dialog body height stable — avoid controls that appear/disappear as the user types (fold previews into an existing control rather than adding a conditional line).

## Code Organization (Renderer)

`src/renderer/components/` holds reusable building blocks grouped by domain (`thread/`, `composer/`, `terminal/`, `diff/`, `providers/`, `layout/`, …); `common/` is for generic, provider-agnostic components such as `OptionMenu`, `BranchSelector`, and `ProviderModelMenu`. `src/renderer/views/` holds feature screens and overlays (`MainView/` for the app shell, sidebar, and right panel; `SettingsOverlay/`, `GitReviewOverlay/`, and the other `*Overlay` / `*View` folders). List those directories to find the right home for new code; other top-level renderer folders include `state/` (Zustand stores), `hooks/` (cross-cutting hooks and selectors such as `uiSelectors.ts`), `actions/`, `commands/`, `theme/`, `lsp/`, `workers/`, and `utils/`.

## Theme System

Three modes: light, dark, system. Resolved via the `useResolvedAppearance()` hook in `components/ui/provider.tsx`. Theme is applied as a class on the root element and synced to Electron window chrome via IPC. The xterm.js terminal theme reads CSS variables for background/foreground/cursor colors.

### Content surfaces

Use **Soft hairline** for in-flow cards, framed content, and lists throughout the renderer. Its 8px corners, flat, theme-derived fill, and 1px edge at 3% foreground are shared by Electron, web, and compact PWA.

| Content                 | Use                                                                         | Examples                                                     |
| ----------------------- | --------------------------------------------------------------------------- | ------------------------------------------------------------ |
| Card or bounded section | `ContentSurface`, or the default HeroUI `Card` for compound content         | Provider usage, dictation test, profile totals, tool results |
| Standalone compact row  | `<ContentSurface variant="row">`                                            | User messages, agent order, profile highlights               |
| Group of rows           | `<ContentSurface variant="group">` around sibling rows with shared dividers | Workspaces, search exclusions, shortcut categories           |

Panels, grouped lists, read-only output, sent messages, and the main composer share the opaque `--content-surface-fill` (the composer still honors an explicitly configured theme `composer` color). Rows differ in layout only. Use `--field-background` for editable text and `--field-placeholder` for its hint. `--field-background` is a translucent foreground wash (`color-mix(in oklab, var(--foreground) 6.5%, transparent)` in dark mode, `7.5%` in light mode), so fields stay quiet on the plain content canvas and automatically step brighter (dark) or darker (light) over any raised surface (`ContentSurface`, `Card`, modals, popovers, drawers, sidebars, and nested composer inputs) without per-container overrides. Pointer and initial/programmatic focus show no focus rings or outlines anywhere. Keyboard navigation (`html[data-keyboard-navigation]`) renders a quiet 1px inset translucent grey ring/outline via `--focus`, and increased-contrast mode uses a 2px `--foreground` outline. Use the shared Input, TextArea, or Select, or apply `form-field` to a raw field or its visible wrapper.

Import `ContentSurface` from `components/common/ContentSurface`. It renders a div and forwards its DOM props, including refs. For an existing semantic element, a HeroUI Surface with a variant context, or an interactive root such as Disclosure, put `content-surface`, `content-surface-row`, or `content-surface-group` directly on that element. Set padding, overflow and layout at the call site. Keep keyboard focus rings, selection, drag feedback, and semantic status colors on their existing controls. Loading placeholders use the same frame as loaded content. Floating chrome, text fields and unframed settings rows have their own treatments.

### Popovers & hover cards

- Never add small-text interaction hints ("Click to scroll…", "Click to open…", "Hover to…") to popovers, hover cards, tooltips, or cards. Affordance belongs on the interactive control itself and its accessible label, not as footer micro-copy.
- Use `PopoverSurface` (from `components/common/PopoverSurface`, or `floatingPopoverSurfaceClass` / `.poracode-popover-surface` when a semantic non-`div` element is required) for custom portaled popovers, hover cards, and detached menus — never hand-roll bespoke border, background, radius, or shadow classes on floating cards. Popovers, hover cards, dropdowns, selects, mention popovers, and tooltips all share one borderless surface (`--popover-surface`, `--popover-radius` 8px, `--overlay-shadow`, frosted backdrop blur). Reserve `floatingGlassSurfaceClass` for persistent glass controls over content (`FindBar`, composer bubbles, side tool rail, image viewer bars).

### Radius and hairline scale

`src/renderer/styles.css` sets a sharp global `--radius: 0.125rem` (2px), and HeroUI derives the Tailwind `rounded-xs`…`rounded-4xl` scale from it, so those classes render much smaller than Tailwind's defaults: `rounded-xl` = 3px, `rounded-2xl` = 4px, `rounded-3xl` = 6px, `rounded-4xl` = 8px. Pick radii by matching the existing surface, not by the class name:

- **Floating panels** (`FindBar`, thread side tool rail, image viewer bars): `rounded-4xl` / `var(--radius-4xl)`. Floating controls over content share the `floatingGlassSurfaceClass` material (`components/layout/floatingGlass.ts`). Small floating pills, selectors, and icon buttons (composer bubbles, the usage host picker) build on `floatingBubblePillClass` / `floatingBubbleIconClass` from the same file and add only padding, tone, and placement; don't hand-roll border, background, or shadow for a new bubble.
- **Buttons inside them:** `rounded-3xl`, the HeroUI `Button` default.

The desktop composer uses the content frame at rest and the stronger hairline while focused. Quick Composer and compact floating docks retain their own geometry.

Hairline borders are foreground mixes: `--hairline-soft` (3%, barely visible: the tool rail edge, quiet cards), `--hairline` (9%, default dividers), `--hairline-strong` (15%, focused composer and emphasized controls).

## Layout

- **AppShell** (`views/MainView/parts/AppShell/`): collapsible sidebar (collapses to an icon rail) + main content + optional right panel, with drag-to-resize and persisted widths.
- **SplitPaneContainer**: recursive horizontal/vertical multi-pane tree for side-by-side threads (unbounded pane count, equal initial distribution, minimum share per pane).
- Resizable panels use local state only (not Zustand) to avoid resize lag.

## Module Loading

Vite 8 (Rolldown) splits renderer output into manual chunks (`xterm`, `git-diff`, `monaco`, `shiki`, `ui`, `framework`, `vendor`). Keep heavy code that is not needed at startup out of the initial chunk:

1. **Deferred features** — overlays and other heavy surfaces are wrapped with `preloadable()` (`utils/preloadable.tsx`, a `React.lazy` wrapper with an explicit `preload()`) in `src/renderer/deferredFeatures.ts`, and rendered inside a `<Suspense>` boundary (see `views/MainView/parts/AppOverlays.tsx`). Add new deferred surfaces there rather than calling `lazy()` ad hoc.
2. **Static imports within lazy boundaries** — child modules of a deferred surface use normal static imports; they load with the parent chunk.
3. **Idle-deferred hydration** — non-urgent startup work is scheduled via `requestIdleCallback` (with a `setTimeout` fallback) in `hooks/useAppHydration.ts`, keeping first paint cheap.

## Drag-and-Drop

- The sidebar reorders projects and threads via the native drag API.
- Threads can be dragged from the sidebar to the pane area to open side by side.
- `src/renderer/state/reorder.ts` provides the reordering helpers (`reorderIds`, `reorderThreadsInProject`, `reorderThreadBlockInProject`).

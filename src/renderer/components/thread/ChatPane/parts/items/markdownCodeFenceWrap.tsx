import {
  createContext,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";

interface MarkdownCodeFenceOrdinalCache {
  ordinalFor(host: HTMLDivElement | null, fence: HTMLElement | null): number | null;
  clear(): void;
}

interface MarkdownCodeFenceWrapChoice {
  text: string;
  wrapped: boolean;
}

interface MarkdownCodeFenceWrapState {
  /**
   * Fence ordinals, in rendered order, whose reader explicitly overrode the
   * default wrapping preference, with the source text at the time of the choice.
   */
  wrapped: Map<number, MarkdownCodeFenceWrapChoice>;
  /** Ordinal of a rendered fence card, rebuilding the shared map on a miss. */
  ordinalFor(fence: HTMLElement | null): number | null;
}

function createOrdinalCache(): MarkdownCodeFenceOrdinalCache {
  let ordinalByFence: WeakMap<HTMLElement, number> | undefined;
  return {
    ordinalFor(host, fence) {
      if (!fence) return null;
      let ordinal = ordinalByFence?.get(fence);
      // A remounted or regrouped card misses the cached order. Rebuild once so
      // its siblings in the same commit reuse the map.
      if (ordinal === undefined) {
        if (!host) return null;
        const ordinals = new WeakMap<HTMLElement, number>();
        host.querySelectorAll<HTMLElement>(".lc-chat-code-fence").forEach((candidate, index) => {
          ordinals.set(candidate, index);
        });
        ordinalByFence = ordinals;
        ordinal = ordinals.get(fence);
      }
      return ordinal ?? null;
    },
    clear() {
      // Drop the commit's map; the next request rebuilds it once, lazily.
      ordinalByFence = undefined;
    },
  };
}

const MarkdownCodeFenceWrapContext = createContext<MarkdownCodeFenceWrapState | null>(null);

/**
 * Message-scoped wrap choices. Streamdown groups markdown into blocks and
 * remounts fence children when a trailing reference definition or footnote
 * collapses those blocks; ordinals keyed to the rendered fence order keep each
 * choice on its own fence without persistence or a global store.
 *
 * This scope renders the host element itself, for messages and standalone
 * markdown with no outer scope. `MarkdownCodeFenceWrapSurface` uses the
 * enclosing scope instead of nesting another one.
 */
export function MarkdownCodeFenceWrapScope({
  className,
  children,
}: {
  className: string;
  children: ReactNode;
}) {
  const hostRef = useRef<HTMLDivElement>(null);
  const [wrapped] = useState(() => new Map<number, MarkdownCodeFenceWrapChoice>());
  const [ordinals] = useState(createOrdinalCache);
  const state = useMemo<MarkdownCodeFenceWrapState>(
    () => ({
      wrapped,
      ordinalFor: (fence) => ordinals.ordinalFor(hostRef.current, fence),
    }),
    [wrapped, ordinals, hostRef],
  );
  // Fence layout effects run before this one. Drop the commit's shared map
  // afterwards so the next commit rebuilds at most once, on the first request.
  useLayoutEffect(() => {
    ordinals.clear();
  });
  return (
    <MarkdownCodeFenceWrapContext value={state}>
      <div ref={hostRef} className={className}>
        {children}
      </div>
    </MarkdownCodeFenceWrapContext>
  );
}

/**
 * The markdown host. Inside an enclosing scope it only renders the styled
 * element; standalone markdown still owns its own scope and choices.
 */
export function MarkdownCodeFenceWrapSurface({
  className,
  children,
}: {
  className: string;
  children: ReactNode;
}) {
  const state = useMarkdownCodeFenceWrap();
  return state ? (
    <div className={className}>{children}</div>
  ) : (
    <MarkdownCodeFenceWrapScope className={className}>{children}</MarkdownCodeFenceWrapScope>
  );
}

export function useMarkdownCodeFenceWrap(): MarkdownCodeFenceWrapState | null {
  return useContext(MarkdownCodeFenceWrapContext);
}

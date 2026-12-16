import { useEffect, useRef, useState } from "react";
import type { ProjectLocation } from "@/shared/contracts";
import { createEditorMediaSource, type EditorMediaSource } from "./fileMediaSource";
import { closeImageLightboxForSource } from "@/renderer/components/composer/ImageLightbox";

const RENEW_MARGIN_MS = 30_000;
const RETRY_DELAYS_MS = [5_000, 10_000, 20_000];

interface ActiveMediaGrant {
  coordinate: string;
  scope: string;
  reload: number;
  source: EditorMediaSource;
  controller: AbortController;
  expiry: number;
  expiryTimer: ReturnType<typeof setTimeout> | undefined;
  renewTimer: ReturnType<typeof setTimeout> | undefined;
}

function retireGrant(grant: ActiveMediaGrant) {
  grant.controller.abort();
  clearTimeout(grant.expiryTimer);
  clearTimeout(grant.renewTimer);
  closeImageLightboxForSource(grant.source.url);
  void grant.source.release().catch(() => undefined);
}

/** One coordinate owns one live grant/URL; same-file reloads swap in place after resolving. */
export function useFileMediaSource(
  location: ProjectLocation | null,
  path: string,
  version: number,
  reload: number,
) {
  const coordinate = JSON.stringify([location, path]);
  const scope = JSON.stringify([location, path, version, reload]);
  const [loaded, setLoaded] = useState<{ coordinate: string; source: EditorMediaSource } | null>(
    null,
  );
  const [failedScope, setFailedScope] = useState<string | null>(null);
  const activeRef = useRef<ActiveMediaGrant | null>(null);

  useEffect(() => {
    return () => {
      if (activeRef.current) {
        retireGrant(activeRef.current);
        activeRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    const retireActive = () => {
      if (activeRef.current) {
        retireGrant(activeRef.current);
        activeRef.current = null;
      }
    };

    if (activeRef.current && activeRef.current.coordinate !== coordinate) {
      retireActive();
    }

    if (
      activeRef.current &&
      activeRef.current.coordinate === coordinate &&
      activeRef.current.reload === reload &&
      version <= activeRef.current.source.modifiedAtMs
    ) {
      activeRef.current.scope = scope;
      return;
    }

    const loadController = new AbortController();

    async function load() {
      if (!location) {
        retireActive();
        setLoaded(null);
        setFailedScope(scope);
        return;
      }
      try {
        const source = await createEditorMediaSource(location, path, loadController.signal);
        if (loadController.signal.aborted) {
          void source.release().catch(() => undefined);
          return;
        }
        const initialExpiry = Date.parse(source.expiresAt);
        if (!Number.isFinite(initialExpiry) || initialExpiry <= Date.now()) {
          retireActive();
          closeImageLightboxForSource(source.url);
          void source.release().catch(() => undefined);
          setLoaded(null);
          setFailedScope(scope);
          return;
        }

        retireActive();
        const grant: ActiveMediaGrant = {
          coordinate,
          scope,
          reload,
          source,
          controller: new AbortController(),
          expiry: initialExpiry,
          expiryTimer: undefined,
          renewTimer: undefined,
        };
        activeRef.current = grant;

        const expire = () => {
          if (activeRef.current !== grant || grant.controller.signal.aborted) return;
          retireGrant(grant);
          activeRef.current = null;
          setLoaded(null);
          setFailedScope(grant.scope);
        };

        const renew = async (attempt: number) => {
          const currentSource = grant.source;
          if (activeRef.current !== grant || grant.controller.signal.aborted) return;
          try {
            const result = await currentSource.renew(grant.controller.signal);
            if (activeRef.current !== grant || grant.controller.signal.aborted) return;
            const nextExpiry = Date.parse(result.expiresAt);
            if (
              result.ticket !== currentSource.ticket ||
              !Number.isFinite(nextExpiry) ||
              nextExpiry <= Date.now()
            )
              throw new Error("Invalid media renewal.");
            if (nextExpiry <= grant.expiry) {
              // Honor a shorter authoritative deadline without retrying at the session limit.
              grant.expiry = nextExpiry;
              if (result.expiresAt !== currentSource.expiresAt) {
                grant.source = { ...currentSource, expiresAt: result.expiresAt };
                setLoaded({ coordinate, source: grant.source });
              }
              clearTimeout(grant.expiryTimer);
              grant.expiryTimer = setTimeout(expire, Math.max(0, grant.expiry - Date.now()));
              return;
            }
            grant.expiry = nextExpiry;
            grant.source = { ...currentSource, expiresAt: result.expiresAt };
            setLoaded({ coordinate, source: grant.source });
            schedule();
          } catch {
            if (activeRef.current !== grant || grant.controller.signal.aborted) return;
            const delay = RETRY_DELAYS_MS[attempt];
            if (delay !== undefined && Date.now() + delay < grant.expiry)
              grant.renewTimer = setTimeout(() => void renew(attempt + 1), delay);
            // The independent expiry timer remains authoritative, including on an older host.
          }
        };

        const schedule = () => {
          clearTimeout(grant.expiryTimer);
          clearTimeout(grant.renewTimer);
          grant.expiryTimer = setTimeout(expire, Math.max(0, grant.expiry - Date.now()));
          // A short or session-limited lease can expire honestly without a tight retry loop.
          if (grant.expiry - Date.now() > RENEW_MARGIN_MS)
            grant.renewTimer = setTimeout(
              () => void renew(0),
              grant.expiry - Date.now() - RENEW_MARGIN_MS,
            );
        };

        setFailedScope(null);
        setLoaded({ coordinate, source });
        schedule();
      } catch {
        if (!loadController.signal.aborted) {
          retireActive();
          setLoaded(null);
          setFailedScope(scope);
        }
      }
    }

    void load();
    return () => {
      loadController.abort();
    };
  }, [coordinate, location, path, reload, scope, version]);

  return {
    source: loaded?.coordinate === coordinate && failedScope !== scope ? loaded.source : null,
    failed: failedScope === scope,
  };
}

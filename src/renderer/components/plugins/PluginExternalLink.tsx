import { ExternalLink } from "lucide-react";
import { openSystemBrowserUrl } from "@/renderer/utils/openSystemBrowserUrl";

export function isSafeHttpsUrl(value: string): boolean {
  try {
    return new URL(value).protocol === "https:";
  } catch {
    return false;
  }
}

/**
 * Renders an HTTPS metadata URL as a button that opens in the system browser,
 * or plain text when the value is not a safe `https:` URL.
 */
export function PluginExternalLink(props: { url: string; label?: string }) {
  const display = props.label ?? props.url;
  if (!isSafeHttpsUrl(props.url)) {
    return <>{display}</>;
  }
  return (
    <button
      type="button"
      className="inline-flex items-center gap-1 text-left text-foreground hover:underline"
      onClick={() => void openSystemBrowserUrl(props.url)}
    >
      <span>{display}</span>
      <ExternalLink className="size-3 shrink-0 text-muted" aria-hidden="true" />
    </button>
  );
}

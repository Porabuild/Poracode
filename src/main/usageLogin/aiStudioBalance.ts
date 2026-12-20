import type { WebContents, WebFrameMain } from "electron";

export function billingUrl(raw: string): string | undefined {
  try {
    const url = new URL(raw);
    if (
      url.origin !== "https://aistudio.google.com" ||
      !/^\/(?:u\/\d+\/)?billing\/?$/.test(url.pathname) ||
      !/^[a-f\d]{6}-[a-f\d]{6}-[a-f\d]{6}$/i.test(url.searchParams.get("billing") ?? "") ||
      url.searchParams.getAll("billing").length !== 1
    )
      return undefined;
    return url.href;
  } catch {
    return undefined;
  }
}

function paymentFrame(frame: WebFrameMain): boolean {
  try {
    const url = new URL(frame.url);
    return (
      frame.name === "payments-widget-containerIframe" &&
      url.origin === "https://payments.google.com" &&
      /^\/payments\/(?:u\/\d+\/)?embedded_landing_page\/?$/.test(url.pathname)
    );
  } catch {
    return false;
  }
}

export function parseAiStudioCents(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const match = /^\$((?:0|[1-9]\d*|[1-9]\d{0,2}(?:,\d{3})+))\.(\d{2})$/.exec(value.trim());
  if (!match) return undefined;
  const cents = Number(match[1]!.replaceAll(",", "") + match[2]);
  return Number.isSafeInteger(cents) && cents >= 0 ? String(cents) : undefined;
}

export function parseAiStudioGcpCents(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const match =
    /^\$((?:0|[1-9]\d*|[1-9]\d{0,2}(?:,\d{3})+))(?:\.(\d{1,2}))?\s+eligible GCP credits$/i.exec(
      value.trim(),
    );
  if (!match) return undefined;
  return parseAiStudioCents(`$${match[1]}.${(match[2] ?? "").padEnd(2, "0")}`);
}

/** Read only the prepaid balance displayed by the selected AI Studio billing account. */
export async function readAiStudioBalance(
  contents: WebContents,
): Promise<{ cents: number; gcpCents: number; account: string } | undefined> {
  try {
    if (contents.isDestroyed()) return undefined;
    const outer = billingUrl(contents.getURL());
    if (!outer) return undefined;
    const account = new URL(outer).searchParams.get("billing");
    if (!account) return undefined;
    const frames = contents.mainFrame.framesInSubtree.filter(paymentFrame);
    if (frames.length !== 1) return undefined;
    const frame = frames[0]!;
    const frameUrl = frame.url;
    const gcp: unknown = await contents.mainFrame.executeJavaScript(`(() => {
      const elements = [...document.querySelectorAll(".view-credits-button")].filter(e =>
        e.getClientRects().length && getComputedStyle(e).visibility !== "hidden");
      return elements.length === 1 ? elements[0].innerText.trim() : null;
    })()`);
    const value: unknown = await frame.executeJavaScript(`(() => {
      const visible = e => !!(e && e.getClientRects().length && getComputedStyle(e).visibility !== "hidden");
      const cards = [...document.querySelectorAll(".b3-balance-card.b3id-plp-balance-card")].filter(visible);
      if (cards.length !== 1) return null;
      const card = cards[0];
      const titles = [...card.querySelectorAll(".b3-balance-card-title")].filter(visible);
      const amounts = [...card.querySelectorAll(".b3-balance-card-headline")].filter(visible);
      if (titles.length !== 1 || amounts.length !== 1 ||
          titles[0].innerText.trim() !== "Credit balance" ||
          !/(^|\\s)Prepay(\\s|$)/.test(card.innerText)) return null;
      const ids = [...document.body.innerText.matchAll(/Cloud Prepay\\s+([A-F0-9]{6}-[A-F0-9]{6}-[A-F0-9]{6})/gi)];
      if (ids.some(match => match[1].toUpperCase() !== ${JSON.stringify(account.toUpperCase())})) return null;
      return amounts[0].innerText.trim();
    })()`);
    if (
      contents.isDestroyed() ||
      billingUrl(contents.getURL()) !== outer ||
      !paymentFrame(frame) ||
      frame.url !== frameUrl ||
      !contents.mainFrame.framesInSubtree.includes(frame)
    )
      return undefined;
    const cents = parseAiStudioCents(value);
    if (cents === undefined || typeof gcp !== "string") return undefined;
    const gcpCents = parseAiStudioGcpCents(gcp);
    if (gcpCents === undefined) return undefined;
    return { cents: Number(cents), gcpCents: Number(gcpCents), account };
  } catch {
    return undefined;
  }
}

import { afterEach, expect, it, vi } from "vitest";
import {
  buildHtmlVisualDocument,
  readHtmlVisualHeight,
  type HtmlVisualTheme,
} from "@/shared/htmlVisuals";

const theme: HtmlVisualTheme = { appearance: "dark", variables: {} };
const mounted: Array<() => void> = [];

afterEach(() => {
  for (const dispose of mounted.splice(0)) dispose();
});

/** Hosts the real bootstrapped document and applies each reported height, like the app. */
async function mount(html: string, height = 80) {
  const frame = document.createElement("iframe");
  frame.style.cssText = `display:block;border:0;width:500px;height:${height}px`;
  const reports: number[] = [];
  const onMessage = (event: MessageEvent) => {
    if (event.source !== frame.contentWindow) return;
    const next = readHtmlVisualHeight(event.data);
    if (next === undefined) return;
    reports.push(next);
    frame.style.height = `${next}px`;
  };
  const loaded = new Promise<void>((resolve) =>
    frame.addEventListener("load", () => resolve(), { once: true }),
  );
  window.addEventListener("message", onMessage);
  const dispose = () => {
    window.removeEventListener("message", onMessage);
    frame.remove();
  };
  mounted.push(dispose);
  document.body.append(frame);
  frame.srcdoc = buildHtmlVisualDocument(html, theme);
  await loaded;
  return { frame, reports, dispose };
}

/** Waits for the applied height, then rejects a later report or bounce. */
async function settle(
  frame: HTMLIFrameElement,
  reports: number[],
  expected: number,
  timeout = 3000,
) {
  await vi.waitFor(() => expect(parseFloat(frame.style.height)).toBe(expected), { timeout });
  const count = reports.length;
  await new Promise((resolve) => setTimeout(resolve, 200));
  expect(parseFloat(frame.style.height)).toBe(expected);
  expect(reports.length).toBe(count);
}

const measured = (frame: HTMLIFrameElement) => {
  const document = frame.contentDocument!;
  const root = document.documentElement;
  return {
    root,
    body: document.body,
    rootScroll: root.scrollHeight,
    rootClient: root.clientHeight,
  };
};

it("keeps fixed overflow stable across host resize, growth, and shrink", async () => {
  // In-flow card plus a positioned tooltip reproduces the 284/205 artifact:
  // the root box is shorter than the body's scrollable content.
  const { frame, reports } = await mount(`
    <style>
      #card{position:relative;height:250px;background:#222}
      #tip{position:absolute;top:calc(100% + 8px);height:20px;width:80px}
      @media (max-width:399px){#card{height:330px}}
    </style>
    <div id="card"><span id="tip"></span></div>`);
  await settle(frame, reports, 290);
  expect(reports).toEqual([290]);
  expect(measured(frame).body.scrollHeight).toBe(290);

  frame.style.width = "320px"; // host resize changes the in-flow card height
  await settle(frame, reports, 370);

  frame.style.width = "500px";
  await settle(frame, reports, 290);

  // Real in-flow growth and shrink, detected by the page's ResizeObserver.
  const card = frame.contentDocument!.getElementById("card") as HTMLElement;
  card.style.height = "310px";
  await settle(frame, reports, 350);

  card.style.height = "250px";
  await settle(frame, reports, 290);
  expect(reports).toEqual([290, 370, 290, 350, 290]);
  const { rootScroll, rootClient } = measured(frame);
  expect(rootClient).toBe(290);
  expect(rootScroll).toBe(290);
});

it("does not feed a viewport-sized body scroller back into the host", async () => {
  const { frame, reports } = await mount(`
    <style>
      html{height:100%;overflow:hidden}
      body{box-sizing:border-box;height:100%;margin:0;padding:0;overflow:auto}
      #content{height:calc(100% + 50px)}
    </style><div id="content">scrolls internally</div>`);
  await new Promise((resolve) => setTimeout(resolve, 300));
  expect(reports).toEqual([80]);
  expect(parseFloat(frame.style.height)).toBe(80);
  expect(measured(frame).body.scrollHeight).toBe(130);
});

it.each([
  ["auto", 200],
  ["hidden", 0],
] as const)("keeps author-confined %s overflow at its box height", async (overflow, scrollTop) => {
  const { frame, reports } = await mount(
    `<style>
      html{height:120px;overflow:hidden}
      body{box-sizing:border-box;height:100px;margin:0;padding:0;overflow:${overflow};border:10px solid}
      #content{height:500px}
    </style><div id="content">confined</div>`,
    120,
  );
  await new Promise((resolve) => setTimeout(resolve, 300));
  expect(reports).toEqual([120]);
  expect(parseFloat(frame.style.height)).toBe(120);
  const { body } = measured(frame);
  expect(body.clientHeight).toBe(80);
  expect(body.scrollHeight).toBe(500);
  body.scrollTop = scrollTop;
  expect(body.scrollTop).toBe(scrollTop);
});

it("keeps root-level positioned overflow as the document extent", async () => {
  // The document-scroll branch stays authoritative when html itself overflows.
  const { reports } = await mount(
    `<style>
      html{height:100px;position:relative}
      body{margin:0;padding:0}
      #content{position:absolute;top:0;height:400px;width:100px}
    </style><div id="content"></div>`,
    100,
  );
  await vi.waitFor(() => expect(reports.length).toBeGreaterThan(0));
  expect(reports[0]).toBe(400);
});

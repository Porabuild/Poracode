import { cleanup } from "@testing-library/react";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import "@/renderer/tailwind.css";
import { browserInput } from "@/renderer/testUtils/browserInput";
import { renderWithI18n as render } from "@/renderer/testUtils/i18n";
import {
  LARGE_DROPDOWN_VIRTUALIZATION_THRESHOLD,
  SELECT_DROPDOWN_ROW_HEIGHT,
} from "./dropdownVirtualization";
import { MultiSelect } from "./MultiSelect";
import { OptionMenu } from "./OptionMenu";
import { Select, type SelectOption } from "./Select";

const layout = vi.hoisted(() => ({ compact: false }));

vi.mock("@/renderer/adaptiveLayout", () => ({
  isCompactLayoutViewport: () => layout.compact,
  useCompactLayout: () => layout.compact,
}));

let hadProcess = false;
let previousProcess: unknown;
let previousEnv: Record<string, string | undefined> | undefined;
let hadVirtOn = false;
let previousVirtOn: string | undefined;

beforeAll(() => {
  hadProcess = "process" in globalThis;
  previousProcess = (globalThis as { process?: unknown }).process;
  // React Stately's Virtualizer reads `process.env.NODE_ENV` and `VIRT_ON` at layout time.
  // Enable real measurement without wiping Vitest's browser `process` shim.
  const existing = (globalThis as { process?: { env?: Record<string, string | undefined> } })
    .process;
  if (existing && typeof existing === "object") {
    previousEnv = existing.env;
    if (existing.env && typeof existing.env === "object") {
      hadVirtOn = "VIRT_ON" in existing.env;
      previousVirtOn = existing.env.VIRT_ON;
      existing.env.VIRT_ON = "1";
    } else {
      existing.env = { NODE_ENV: "test", VIRT_ON: "1" };
    }
  } else {
    (globalThis as { process?: { env: Record<string, string> } }).process = {
      env: { NODE_ENV: "test", VIRT_ON: "1" },
    };
  }
});

afterAll(() => {
  if (!hadProcess) {
    Reflect.deleteProperty(globalThis, "process");
    return;
  }
  const existing = (globalThis as { process?: { env?: Record<string, string | undefined> } })
    .process;
  if (existing && typeof existing === "object" && existing === previousProcess) {
    if (previousEnv === undefined) {
      Reflect.deleteProperty(existing, "env");
    } else if (hadVirtOn) {
      previousEnv.VIRT_ON = previousVirtOn;
    } else {
      Reflect.deleteProperty(previousEnv, "VIRT_ON");
    }
    return;
  }
  (globalThis as { process?: unknown }).process = previousProcess;
});

afterEach(() => {
  cleanup();
  layout.compact = false;
  document.documentElement.removeAttribute("data-compact-layout");
});

describe("dropdown layout containment and crew tooltips", () => {
  it("keeps virtualized plain and rich Selects matched to their trigger width without growing across frames", async () => {
    const { page } = await browserInput();
    await page.viewport(1024, 700);
    const onChange = vi.fn<(value: string) => void>();
    const options: SelectOption[] = [
      { id: "default", label: "Repository default branch" },
      ...Array.from(
        { length: LARGE_DROPDOWN_VIRTUALIZATION_THRESHOLD + 10 },
        (_, index): SelectOption => ({
          id: `branch-${index}`,
          label: `feature/SIT-${2200 + index}-worktree-branch-name`,
        }),
      ),
    ];

    const view = render(
      <div className="flex justify-end p-8">
        <Select
          aria-label="Default worktree base"
          className="w-[320px] shrink-0"
          options={options}
          value="default"
          onChange={onChange}
        />
      </div>,
    );

    await page.elementLocator(view.getByLabelText("Default worktree base")).click();

    let popover: HTMLElement | null = null;
    let listBox: HTMLElement | null = null;
    await vi.waitFor(() => {
      popover = document.querySelector<HTMLElement>(".select__popover");
      listBox =
        popover?.querySelector<HTMLElement>('[data-slot="list-box"][data-virtualized="true"]') ??
        null;
      expect(popover).not.toBeNull();
      expect(listBox).not.toBeNull();
    });

    expect(getComputedStyle(listBox!).paddingLeft).toBe("0px");
    const initialRect = popover!.getBoundingClientRect();
    expect(initialRect.width).toBeGreaterThanOrEqual(318);
    expect(initialRect.width).toBeLessThanOrEqual(322);
    expect(initialRect.left).toBeGreaterThanOrEqual(0);
    expect(initialRect.right).toBeLessThanOrEqual(window.innerWidth);

    // Wait past several ResizeObserver / animation frames to prove the width does not creep.
    await new Promise((resolve) => setTimeout(resolve, 250));
    const settledRect = popover!.getBoundingClientRect();
    expect(settledRect.width).toBeLessThanOrEqual(322);
    expect(settledRect.right).toBeLessThanOrEqual(window.innerWidth);

    const firstRow = listBox!.querySelector<HTMLElement>('[role="option"]');
    expect(firstRow).not.toBeNull();
    expect(firstRow!.getBoundingClientRect().height).toBeLessThanOrEqual(40);

    const targetOption = listBox!.querySelectorAll<HTMLElement>('[role="option"]')[1];
    expect(targetOption).toBeDefined();
    await page.elementLocator(targetOption!).click();
    expect(onChange).toHaveBeenCalledWith("branch-0");

    cleanup();

    const richOptions: SelectOption[] = Array.from(
      { length: LARGE_DROPDOWN_VIRTUALIZATION_THRESHOLD + 5 },
      (_, index): SelectOption => ({
        id: `proj-${index}`,
        label: `Very long project title segment ${index} ${"extra-".repeat(12)}`,
        icon: <span className="size-3 shrink-0 rounded-full bg-accent" />,
        detail: `/Users/example/work/repositories/${index}/${"nested/".repeat(6)}`,
      }),
    );

    const richView = render(
      <div className="flex justify-end p-8">
        <Select
          aria-label="Rich virtualized select"
          className="w-[300px] shrink-0"
          options={richOptions}
          value="proj-0"
          onChange={() => {}}
        />
      </div>,
    );

    await page.elementLocator(richView.getByLabelText("Rich virtualized select")).click();

    let richPopover: HTMLElement | null = null;
    await vi.waitFor(() => {
      richPopover = document.querySelector<HTMLElement>(".select__popover");
      expect(
        richPopover?.querySelector('[data-slot="list-box"][data-virtualized="true"]'),
      ).not.toBeNull();
    });

    const richRow = richPopover!.querySelector<HTMLElement>('[role="option"]');
    expect(richRow).not.toBeNull();
    expect(richRow!.getBoundingClientRect().height).toBeLessThanOrEqual(SELECT_DROPDOWN_ROW_HEIGHT);
    const richLabel = richRow!.querySelector<HTMLElement>('[data-slot="label"]');
    const richIndicator = richRow!.querySelector<HTMLElement>(".list-box-item__indicator");
    expect(richLabel!.scrollWidth).toBeGreaterThan(richLabel!.clientWidth);
    expect(richLabel!.getBoundingClientRect().right).toBeLessThanOrEqual(
      richIndicator!.getBoundingClientRect().left + 1,
    );
  });

  it("clamps non-virtualized Select (plain and rich) and MultiSelect popovers with long labels inside the viewport", async () => {
    const { page } = await browserInput();
    await page.viewport(800, 600);
    const veryLongLabel = `long-${"segment-".repeat(40)}end`;
    const veryLongDetail = `/Users/example/work/${"directory-".repeat(25)}repo`;

    const selectView = render(
      <div className="flex justify-end p-8">
        <Select
          aria-label="Long select"
          className="w-[260px]"
          options={[
            { id: "short", label: "Short" },
            { id: "long", label: veryLongLabel },
          ]}
          value="short"
          onChange={() => {}}
        />
      </div>,
    );

    await page.elementLocator(selectView.getByLabelText("Long select")).click();
    let selectPopover: HTMLElement | null = null;
    await vi.waitFor(() => {
      selectPopover = document.querySelector<HTMLElement>(".select__popover");
      expect(selectPopover).not.toBeNull();
    });
    const selectRect = selectPopover!.getBoundingClientRect();
    expect(selectRect.width).toBeLessThanOrEqual(window.innerWidth - 30);
    expect(selectRect.left).toBeGreaterThanOrEqual(0);
    expect(selectRect.right).toBeLessThanOrEqual(window.innerWidth);

    const longOption = Array.from(
      selectPopover!.querySelectorAll<HTMLElement>('[role="option"]'),
    ).find((option) => option.textContent?.includes("long-segment-"));
    expect(longOption).toBeDefined();
    const longLabelSpan = longOption!.querySelector<HTMLElement>(".truncate");
    const longIndicator = longOption!.querySelector<HTMLElement>(".list-box-item__indicator");
    expect(longLabelSpan).not.toBeNull();
    expect(longIndicator).not.toBeNull();
    expect(longLabelSpan!.scrollWidth).toBeGreaterThan(longLabelSpan!.clientWidth);
    expect(longLabelSpan!.getBoundingClientRect().right).toBeLessThanOrEqual(
      longIndicator!.getBoundingClientRect().left + 1,
    );

    cleanup();

    const richSelectView = render(
      <div className="flex justify-end p-8">
        <Select
          aria-label="Long rich select"
          className="w-[260px]"
          options={[
            {
              id: "short",
              label: "Short",
              icon: <span className="size-3 shrink-0 rounded-full bg-accent" />,
              detail: "/short",
            },
            {
              id: "rich-long",
              label: veryLongLabel,
              icon: <span className="size-3 shrink-0 rounded-full bg-accent" />,
              detail: veryLongDetail,
            },
          ]}
          value="short"
          onChange={() => {}}
        />
      </div>,
    );

    await page.elementLocator(richSelectView.getByLabelText("Long rich select")).click();
    let richSelectPopover: HTMLElement | null = null;
    await vi.waitFor(() => {
      richSelectPopover = document.querySelector<HTMLElement>(".select__popover");
      expect(richSelectPopover).not.toBeNull();
    });
    const richSelectRect = richSelectPopover!.getBoundingClientRect();
    expect(richSelectRect.width).toBeLessThanOrEqual(window.innerWidth - 30);
    expect(richSelectRect.right).toBeLessThanOrEqual(window.innerWidth);

    const longRichOption = Array.from(
      richSelectPopover!.querySelectorAll<HTMLElement>('[role="option"]'),
    ).find((option) => option.textContent?.includes("long-segment-"));
    expect(longRichOption).toBeDefined();
    const richLabel = longRichOption!.querySelector<HTMLElement>('[data-slot="label"]');
    const richDetail = longRichOption!.querySelector<HTMLElement>('[data-slot="description"]');
    const richIndicator = longRichOption!.querySelector<HTMLElement>(".list-box-item__indicator");
    expect(richLabel).not.toBeNull();
    expect(richDetail).not.toBeNull();
    expect(richIndicator).not.toBeNull();
    expect(richLabel!.scrollWidth).toBeGreaterThan(richLabel!.clientWidth);
    expect(richDetail!.scrollWidth).toBeGreaterThan(richDetail!.clientWidth);
    expect(richLabel!.getBoundingClientRect().right).toBeLessThanOrEqual(
      richIndicator!.getBoundingClientRect().left + 1,
    );

    cleanup();

    const multiView = render(
      <div className="flex justify-end p-8">
        <MultiSelect
          aria-label="Long multi"
          className="w-[260px]"
          options={[
            { id: "short", label: "Short" },
            { id: "long", label: veryLongLabel },
          ]}
          value={["short"]}
          summary="Short"
          onChange={() => {}}
        />
      </div>,
    );

    await page.elementLocator(multiView.getByLabelText("Long multi")).click();
    let multiPopover: HTMLElement | null = null;
    await vi.waitFor(() => {
      multiPopover = document.querySelector<HTMLElement>(".select__popover");
      expect(multiPopover).not.toBeNull();
    });
    const multiRect = multiPopover!.getBoundingClientRect();
    expect(multiRect.width).toBeLessThanOrEqual(window.innerWidth - 30);
    expect(multiRect.left).toBeGreaterThanOrEqual(0);
    expect(multiRect.right).toBeLessThanOrEqual(window.innerWidth);

    const multiLongOption = Array.from(
      multiPopover!.querySelectorAll<HTMLElement>('[role="option"]'),
    ).find((option) => option.textContent?.includes("long-segment-"));
    const multiLabelSpan = multiLongOption!.querySelector<HTMLElement>(".truncate");
    expect(multiLabelSpan!.scrollWidth).toBeGreaterThan(multiLabelSpan!.clientWidth);
  });

  it("keeps a virtualized OptionMenu open at usable width without collapsing or growing", async () => {
    const { page } = await browserInput();
    await page.viewport(900, 600);
    const onChange = vi.fn<(value: string) => void>();
    const options = Array.from(
      { length: LARGE_DROPDOWN_VIRTUALIZATION_THRESHOLD + 10 },
      (_, index) => ({
        id: `opt-${index}`,
        label: `Option ${index}`,
      }),
    );

    render(
      <div className="flex justify-center p-8">
        <OptionMenu
          value="opt-0"
          placeholder="Many options"
          options={options}
          onChange={onChange}
        />
      </div>,
    );

    await page.elementLocator(document.querySelector('button[aria-label="Many options"]')!).click();

    let popover: HTMLElement | null = null;
    await vi.waitFor(() => {
      popover = document.querySelector<HTMLElement>(".popover");
      expect(popover).not.toBeNull();
      expect(popover!.querySelector('[role="listbox"]')).not.toBeNull();
    });

    const initialRect = popover!.getBoundingClientRect();
    expect(initialRect.width).toBeGreaterThanOrEqual(200);
    expect(initialRect.width).toBeLessThanOrEqual(window.innerWidth - 30);
    expect(initialRect.left).toBeGreaterThanOrEqual(0);
    expect(initialRect.right).toBeLessThanOrEqual(window.innerWidth);

    await new Promise((resolve) => setTimeout(resolve, 200));
    const settledRect = popover!.getBoundingClientRect();
    expect(Math.abs(settledRect.width - initialRect.width)).toBeLessThanOrEqual(2);

    const secondOption = popover!.querySelectorAll<HTMLElement>('[role="option"]')[1];
    expect(secondOption).toBeDefined();
    await page.elementLocator(secondOption!).click();
    expect(onChange).toHaveBeenCalledWith("opt-1");
  });

  it("keeps crew descriptions out of visible OptionMenu rows and shows accessible hover and keyboard tooltips", async () => {
    const { page, userEvent } = await browserInput();
    await page.viewport(1024, 600);
    const onChange = vi.fn<(value: string) => void>();
    const firstDescription =
      "The lead plans and reviews; a cheaper sidekick explores, builds and verifies.";
    const secondDescription =
      "A scout maps the code, a builder implements and verifies, and a reviewer checks the diff; the lead plans and decides.";

    render(
      <div className="flex justify-center p-12">
        <OptionMenu
          value="ship"
          placeholder="New crew"
          options={[
            { id: "pair", label: "Lead + Sidekick", description: firstDescription },
            { id: "ship", label: "Ship crew", description: secondDescription },
          ]}
          onChange={onChange}
        />
      </div>,
    );

    await page.elementLocator(document.querySelector('button[aria-label="New crew"]')!).click();

    let popover: HTMLElement | null = null;
    let listbox: HTMLElement | null = null;
    await vi.waitFor(() => {
      popover = document.querySelector<HTMLElement>(".popover");
      listbox = popover?.querySelector<HTMLElement>('[role="listbox"]') ?? null;
      expect(popover).not.toBeNull();
      expect(listbox).not.toBeNull();
    });

    const popoverWidth = popover!.getBoundingClientRect().width;
    expect(popoverWidth).toBeGreaterThan(120);
    expect(popoverWidth).toBeLessThan(320);

    const options = Array.from(listbox!.querySelectorAll<HTMLElement>('[role="option"]'));
    expect(options).toHaveLength(2);
    expect(options[0]!.querySelector('[data-slot="label"]')?.textContent).toBe("Lead + Sidekick");
    expect(options[1]!.querySelector('[data-slot="label"]')?.textContent).toBe("Ship crew");
    // Row height stays compact (28px single-line desktop row) even when described.
    expect(options[0]!.getBoundingClientRect().height).toBeLessThanOrEqual(30);
    expect(options[0]!.getBoundingClientRect().height).toBeGreaterThanOrEqual(26);

    await page.elementLocator(options[0]!).hover();
    await vi.waitFor(
      () => {
        const tooltip = document.querySelector<HTMLElement>('[role="tooltip"]');
        expect(tooltip).not.toBeNull();
        expect(tooltip!.textContent).toBe(firstDescription);
        expect(tooltip!.closest('[inert], [aria-hidden="true"]')).toBeNull();
        const rect = tooltip!.getBoundingClientRect();
        expect(rect.left).toBeGreaterThanOrEqual(0);
        expect(rect.right).toBeLessThanOrEqual(window.innerWidth);
        expect(rect.top).toBeGreaterThanOrEqual(0);
        expect(rect.bottom).toBeLessThanOrEqual(window.innerHeight);
        expect(getComputedStyle(tooltip!).wordBreak).toBe("normal");
      },
      { timeout: 2000 },
    );

    // Moving onto the trailing indicator zone keeps the tooltip open cleanly.
    const secondIndicator = options[1]!.querySelector<HTMLElement>(".list-box-item__indicator");
    expect(secondIndicator).not.toBeNull();
    expect(getComputedStyle(secondIndicator!).pointerEvents).toBe("none");
    await page.elementLocator(options[1]!).hover();
    await vi.waitFor(
      () => {
        const tooltip = document.querySelector<HTMLElement>('[role="tooltip"]');
        expect(tooltip?.textContent).toBe(secondDescription);
        expect(tooltip?.closest('[inert], [aria-hidden="true"]')).toBeNull();
      },
      { timeout: 2000 },
    );

    await page.elementLocator(options[0]!).click();
    expect(onChange).toHaveBeenCalledWith("pair");
    await vi.waitFor(() => {
      expect(document.querySelector(".popover")).toBeNull();
      expect(document.querySelector('[role="tooltip"]')).toBeNull();
    });

    // Keyboard navigation reveals tooltips on focused rows and Escape closes the tooltip first.
    const trigger = document.querySelector<HTMLButtonElement>('button[aria-label="New crew"]')!;
    trigger.focus();
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() => {
      expect(document.querySelector(".popover [role='listbox']")).not.toBeNull();
    });
    if (!document.activeElement?.closest('[role="listbox"]')) {
      await userEvent.keyboard("{Tab}");
    }
    await userEvent.keyboard("{ArrowDown}");
    await vi.waitFor(() => {
      const tooltip = document.querySelector<HTMLElement>('[role="tooltip"]');
      expect(tooltip).not.toBeNull();
      expect(tooltip!.closest('[inert], [aria-hidden="true"]')).toBeNull();
    });

    await userEvent.keyboard("{Escape}");
    await vi.waitFor(() => {
      expect(document.querySelector('[role="tooltip"]')).toBeNull();
    });
    expect(document.querySelector(".popover")).not.toBeNull();

    await userEvent.keyboard("{Escape}");
    await vi.waitFor(() => {
      expect(document.querySelector(".popover")).toBeNull();
    });
  });

  it("renders OptionMenu descriptions as a wrapped second line in the compact mobile drawer", async () => {
    layout.compact = true;
    document.documentElement.setAttribute("data-compact-layout", "");
    const { page } = await browserInput();
    await page.viewport(390, 844);
    const description =
      "A scout maps the code, a builder implements and verifies, and a reviewer checks the diff; the lead plans and decides.";

    render(
      <div className="p-4">
        <OptionMenu
          value=""
          placeholder="New crew"
          options={[{ id: "ship", label: "Ship crew", description }]}
          onChange={() => {}}
        />
      </div>,
    );

    await page.elementLocator(document.querySelector('button[aria-label="New crew"]')!).click();

    let sheet: HTMLElement | null = null;
    await vi.waitFor(() => {
      sheet = document.querySelector<HTMLElement>('[role="dialog"]');
      expect(sheet).not.toBeNull();
    });

    const row = Array.from(
      sheet!.querySelectorAll<HTMLButtonElement>("button.m-sheet-action"),
    ).find((button) => button.textContent?.includes("Ship crew"));
    expect(row).toBeDefined();
    expect(row!.textContent).toContain(description);
    expect(sheet!.scrollWidth).toBeLessThanOrEqual(sheet!.clientWidth);
  });
});

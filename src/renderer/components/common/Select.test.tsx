import { fireEvent, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderWithI18n as render } from "@/renderer/testUtils/i18n";
import { LARGE_DROPDOWN_VIRTUALIZATION_THRESHOLD } from "./dropdownVirtualization";
import { Select, type SelectOption } from "./Select";

const responsiveMenuState = vi.hoisted(() => ({ mobile: false }));

vi.mock("@/renderer/bridge", () => ({
  isRemoteSession: () => responsiveMenuState.mobile,
}));

vi.mock("./ResponsiveMenuSurface", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./ResponsiveMenuSurface")>()),
  useResponsiveMenu: () => ({ mobile: responsiveMenuState.mobile }),
}));

const options: SelectOption[] = [
  {
    id: "alpha",
    label: "Alpha",
    icon: <span data-testid="alpha-icon" />,
    detail: "C:\\Alpha",
  },
  {
    id: "beta",
    label: "Beta",
    icon: <span data-testid="beta-icon" />,
    detail: "C:\\Beta",
  },
];

describe("Select rich options", () => {
  beforeEach(() => {
    responsiveMenuState.mobile = false;
  });

  it.each([false, true])("uses HeroUI trigger slots and variants with mobile=%s", (mobile) => {
    responsiveMenuState.mobile = mobile;
    render(
      <Select
        aria-label="Project"
        className="w-70"
        variant="secondary"
        fullWidth
        options={options}
        value="alpha"
        onChange={vi.fn<(value: string) => void>()}
      />,
    );

    const trigger = screen.getByLabelText("Project");
    expect(trigger).toHaveClass("select__trigger", "select__trigger--full-width");
    expect(trigger.closest(".select")).toHaveClass("select--secondary", "w-70");
    expect(trigger.querySelector(".select__value")).toHaveClass("min-w-0");
    expect(trigger.querySelector('[data-slot="select-default-indicator"]')).toHaveClass(
      "select__indicator",
    );
    expect(trigger.querySelector('[data-testid="alpha-icon"]')).not.toBeNull();
  });

  it("preserves placeholder and disabled styling, then opens the sheet by keyboard", async () => {
    responsiveMenuState.mobile = true;
    const onChange = vi.fn<(value: string) => void>();
    const { rerender } = render(
      <Select
        label="Project"
        placeholder="Choose project"
        options={options}
        isDisabled
        onChange={onChange}
      />,
    );
    const trigger = screen.getByRole("button", { name: "Project" });
    expect(trigger).toBeDisabled();
    expect(trigger.querySelector('.select__value[data-placeholder="true"]')).toHaveTextContent(
      "Choose project",
    );
    fireEvent.click(trigger);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

    rerender(<Select label="Project" options={options} onChange={onChange} />);
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    const beta = await screen.findByRole("button", { name: /Beta/u });
    expect(trigger).toHaveAttribute("aria-haspopup", "dialog");
    expect(trigger).toHaveAttribute("aria-expanded", "true");
    expect(trigger.querySelector(".select__indicator")).toHaveAttribute("data-open", "true");
    fireEvent.click(beta);
    expect(onChange).toHaveBeenCalledWith("beta");
    expect(trigger).toHaveAttribute("aria-expanded", "false");
  });

  it("renders icon in the desktop trigger and selects a rich option with detail", async () => {
    const onChange = vi.fn<(value: string) => void>();
    render(<Select aria-label="Project" options={options} value="alpha" onChange={onChange} />);

    const trigger = screen.getByLabelText("Project");
    expect(trigger).toHaveTextContent("Alpha");
    expect(trigger.querySelector('[data-testid="alpha-icon"]')).not.toBeNull();

    fireEvent.click(trigger);
    const beta = await screen.findByRole("option", { name: /Beta/u });
    expect(beta).toHaveTextContent("C:\\Beta");
    expect(beta.querySelector('[data-testid="beta-icon"]')).not.toBeNull();
    fireEvent.click(beta);

    expect(onChange).toHaveBeenCalledWith("beta");
  });

  it("keeps a disabled option listed but unselectable in the desktop list", async () => {
    const onChange = vi.fn<(value: string) => void>();
    render(
      <Select
        aria-label="Project"
        options={[options[0]!, { ...options[1]!, isDisabled: true }]}
        value="alpha"
        onChange={onChange}
      />,
    );

    fireEvent.click(screen.getByLabelText("Project"));
    const beta = await screen.findByRole("option", { name: /Beta/u });
    expect(beta).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(beta);
    expect(onChange).not.toHaveBeenCalled();
  });

  it("lets a long selected label shrink inside the trigger so it truncates", () => {
    render(
      <Select
        aria-label="Project"
        options={[
          { id: "long", label: "A very long option label that must not push past the trigger" },
        ]}
        value="long"
        onChange={vi.fn<(value: string) => void>()}
      />,
    );

    const trigger = screen.getByLabelText("Project");
    expect(trigger.querySelector(".select__value")).toHaveClass("min-w-0");
    expect(trigger.querySelector(".truncate")).toHaveTextContent("A very long option label");
  });

  it("renders and selects rich options in the mobile drawer", async () => {
    responsiveMenuState.mobile = true;
    const onChange = vi.fn<(value: string) => void>();
    render(<Select aria-label="Project" options={options} value="alpha" onChange={onChange} />);

    const trigger = screen.getByRole("button", { name: "Project" });
    expect(trigger).toHaveTextContent("Alpha");
    fireEvent.click(trigger);

    const beta = await screen.findByRole("button", { name: /Beta/u });
    expect(beta).toHaveTextContent("C:\\Beta");
    fireEvent.click(beta);

    expect(onChange).toHaveBeenCalledWith("beta");
  });

  it("renders rich rows when the desktop list is virtualized", async () => {
    const virtualizedOptions = Array.from(
      { length: LARGE_DROPDOWN_VIRTUALIZATION_THRESHOLD + 1 },
      (_, index): SelectOption => ({
        id: `project-${index}`,
        label: `Project ${index}`,
        icon: <span data-testid={`project-${index}-icon`} />,
        detail: `C:\\Project ${index}`,
      }),
    );
    render(
      <Select
        aria-label="Project"
        options={virtualizedOptions}
        value="project-0"
        onChange={() => {}}
      />,
    );

    fireEvent.click(screen.getByLabelText("Project"));

    const listbox = await screen.findByRole("listbox");
    expect(listbox).toHaveAttribute("data-virtualized", "true");
    expect(listbox.className).toContain("p-0");
    expect(listbox.className).toContain("overflow-x-hidden");
    const first = await screen.findByRole("option", { name: /Project 0/u });
    expect(first).toHaveTextContent("C:\\Project 0");
    expect(first.querySelector('[data-testid="project-0-icon"]')).not.toBeNull();
  });

  it("wraps plain option labels in a truncating span so long labels stay inside the menu", async () => {
    render(
      <Select
        aria-label="Branch"
        options={[{ id: "long", label: "feature/very-long-branch-name-that-truncates" }]}
        value="long"
        onChange={() => {}}
      />,
    );

    fireEvent.click(screen.getByLabelText("Branch"));

    const option = await screen.findByRole("option", {
      name: "feature/very-long-branch-name-that-truncates",
    });
    const labelSpan = option.querySelector("span.truncate");
    expect(labelSpan).not.toBeNull();
    expect(labelSpan).toHaveClass("min-w-0", "flex-1", "truncate");
    expect(labelSpan).toHaveTextContent("feature/very-long-branch-name-that-truncates");
  });

  it("virtualizes 300 options and leaves short 3-option lists unvirtualized", async () => {
    const manyOptions = Array.from({ length: 300 }, (_, index): SelectOption => ({
      id: `opt-${index}`,
      label: `Model ${index + 1}`,
    }));
    const { rerender } = render(
      <Select aria-label="Guide model" options={manyOptions} value="opt-0" onChange={() => {}} />,
    );

    fireEvent.click(screen.getByLabelText("Guide model"));
    const virtualListbox = await screen.findByRole("listbox");
    expect(virtualListbox).toHaveAttribute("data-virtualized", "true");
    expect(virtualListbox).toHaveClass("max-h-60", "overflow-y-auto", "overflow-x-hidden", "p-0");

    fireEvent.keyDown(virtualListbox, { key: "Escape" });

    const shortOptions: SelectOption[] = [
      { id: "s1", label: "Small 1" },
      { id: "s2", label: "Small 2" },
      { id: "s3", label: "Small 3" },
    ];
    rerender(
      <Select aria-label="Guide model" options={shortOptions} value="s1" onChange={() => {}} />,
    );
    fireEvent.click(screen.getByLabelText("Guide model"));
    const shortListbox = await screen.findByRole("listbox");
    expect(shortListbox).not.toHaveAttribute("data-virtualized");
    expect(shortListbox.querySelectorAll('[role="option"]')).toHaveLength(3);
  });
});

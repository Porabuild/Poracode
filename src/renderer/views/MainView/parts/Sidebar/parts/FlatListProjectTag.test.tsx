import { cleanup } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderWithI18n as render } from "@/renderer/testUtils/i18n";
import type { Project } from "@/shared/contracts";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";
import { FlatListProjectTag } from "./FlatListProjectTag";

vi.mock("@/renderer/bridge", () => ({
  readBridge: () => ({}),
  isRemoteSession: () => true,
}));

function makeProject(overrides: Partial<Project> = {}): Project {
  return {
    id: "project-alpha",
    name: "alpha-widgets",
    location: { kind: "posix", path: "/workspace/alpha-widgets" },
    createdAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

describe("FlatListProjectTag", () => {
  beforeEach(() => {
    useSharedSettings.setState({ colorfulProjectBadges: false });
  });

  afterEach(() => {
    cleanup();
    useSharedSettings.setState({ colorfulProjectBadges: false });
  });

  it("renders a compact 10px neutral avatar aligned with the project tag by default", () => {
    const { container } = render(
      <FlatListProjectTag
        project={makeProject()}
        remote={{ isRemote: false, serverName: undefined, status: undefined }}
        stacked
      />,
    );

    const badge = container.querySelector("[data-project-monogram]");
    expect(badge).toHaveAttribute("data-project-monogram", "neutral");
    expect(badge).toHaveTextContent("A");
    expect(badge?.className).toContain("size-2.5");
    expect(badge?.className).toContain("rounded-[3px]");
    expect(badge?.className).toContain("text-[7px]");
    expect(badge?.className).not.toContain("rounded-[4px]");
  });

  it("renders discovered image avatars at the same compact 10px scale", () => {
    const { container } = render(
      <FlatListProjectTag
        project={makeProject({ iconDataUrl: "data:image/png;base64,iVBORw0KGgo=" })}
        remote={{ isRemote: false, serverName: undefined, status: undefined }}
        stacked={false}
      />,
    );

    expect(container.querySelector("img")).not.toBeNull();
    const wrapper = container.querySelector("img")?.parentElement;
    expect(wrapper?.className).toContain("size-2.5");
    expect(wrapper?.className).toContain("rounded-[3px]");
    expect(wrapper?.className).not.toContain("rounded-[4px]");
  });

  it("switches the badge to deterministic color when colorfulProjectBadges is enabled", () => {
    useSharedSettings.setState({ colorfulProjectBadges: true });
    const { container } = render(
      <FlatListProjectTag
        project={makeProject()}
        remote={{ isRemote: false, serverName: undefined, status: undefined }}
        stacked={false}
      />,
    );

    const badge = container.querySelector("[data-project-monogram]");
    expect(badge?.getAttribute("data-project-monogram")).not.toBe("neutral");
    expect(badge?.className).toContain("size-2.5");
  });
});

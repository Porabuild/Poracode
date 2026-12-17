import { useState } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { fireEvent, screen } from "@testing-library/react";
import { renderWithI18n as render } from "@/renderer/testUtils/i18n";
import { useMobileBackHandler } from "@/renderer/components/common/mobileSheetStack";
import { usePanelStore } from "@/renderer/state/panelStore";
import { MobileTopLevelPage } from "./MobileTopLevelPage";

function MockSettingsOverlay(props: { onBack?: () => void }) {
  const [inSection, setInSection] = useState(true);
  useMobileBackHandler(inSection, () => {
    setInSection(false);
    return true;
  });
  return (
    <div>
      <span>{inSection ? "Settings section" : "Settings index"}</span>
      <button type="button" onClick={props.onBack}>
        Settings back
      </button>
    </div>
  );
}

vi.mock("@/renderer/deferredFeatures", () => ({
  DeferredGitHubActionsView: () => null,
  DeferredMobileWorkspacePage: () => (
    <button type="button" onClick={() => usePanelStore.getState().closeMobileUtilityPage()}>
      Close Git and Files
    </button>
  ),
  DeferredSettingsOverlay: MockSettingsOverlay,
  DeferredProjectSettingsOverlay: (props: { projectId: string; onClose: () => void }) => (
    <button type="button" onClick={props.onClose}>
      Project settings for {props.projectId}
    </button>
  ),
}));

afterEach(() => {
  usePanelStore.setState({ mobileUtilityPage: null, projectSettingsId: null });
  vi.restoreAllMocks();
});

it("consumes internal mobile back handlers before closing Settings", () => {
  usePanelStore.setState({
    mobileUtilityPage: "settings",
    settingsSection: "usage",
  });

  render(<MobileTopLevelPage />);

  expect(screen.getByText("Settings section")).toBeInTheDocument();

  fireEvent.click(screen.getByRole("button", { name: "Settings back" }));

  expect(screen.getByText("Settings index")).toBeInTheDocument();
  expect(usePanelStore.getState().mobileUtilityPage).toBe("settings");

  fireEvent.click(screen.getByRole("button", { name: "Settings back" }));

  expect(usePanelStore.getState().mobileUtilityPage).toBeNull();
});

it("renders compact project settings and closes the page through its back action", () => {
  usePanelStore.setState({
    mobileUtilityPage: "projectSettings",
    projectSettingsId: "proj-1",
  });

  render(<MobileTopLevelPage />);

  fireEvent.click(screen.getByRole("button", { name: "Project settings for proj-1" }));
  expect(usePanelStore.getState()).toMatchObject({
    mobileUtilityPage: null,
    projectSettingsId: null,
  });
});

it("renders Git and Files as a top-level mobile page and closes it", () => {
  usePanelStore.setState({ mobileUtilityPage: "workspace" });

  render(<MobileTopLevelPage />);

  fireEvent.click(screen.getByRole("button", { name: "Close Git and Files" }));
  expect(usePanelStore.getState().mobileUtilityPage).toBeNull();
});

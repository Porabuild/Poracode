import { act, fireEvent, screen } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { renderWithI18n } from "@/renderer/testUtils/i18n";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";
import { MuseContributorModeSettings } from "./MuseContributorModeSettings";

const flush = vi.hoisted(() => vi.fn<() => Promise<void>>());
const error = vi.hoisted(() => vi.fn<(message: string) => void>());
vi.mock("@/renderer/state/sharedSettingsStore", async (original) => ({
  ...(await original<typeof import("@/renderer/state/sharedSettingsStore")>()),
  flushSharedSettings: flush,
}));
vi.mock("@heroui/react", async (original) => ({
  ...(await original<typeof import("@heroui/react")>()),
  toast: { danger: error },
}));
beforeEach(() => {
  useSharedSettings.setState({ agentSettings: {} });
  flush.mockReset().mockResolvedValue(undefined);
  error.mockReset();
});

it("is off by default and only an explicit true selects it", () => {
  renderWithI18n(<MuseContributorModeSettings agentKind="muse" />);
  expect(screen.getByRole("switch", { name: "Contributor mode" })).not.toBeChecked();
});

it("saves the opt-in for the selected host only", async () => {
  useSharedSettings.setState({ agentSettings: { muse: { unrelated: true } } });
  renderWithI18n(<MuseContributorModeSettings agentKind="muse:fixture" />);
  const toggle = screen.getByRole("switch", { name: "Contributor mode" });
  expect(toggle).not.toBeChecked();
  await act(async () => fireEvent.click(toggle));
  expect(useSharedSettings.getState().agentSettings["muse:fixture"]?.allowModelTraining).toBe(true);
  expect(useSharedSettings.getState().agentSettings.muse?.allowModelTraining).toBeUndefined();
  expect(toggle).toBeChecked();
  expect(flush).toHaveBeenCalledWith({ requireSuccess: true });
});

it("restores the previous choice when confirmed persistence fails", async () => {
  useSharedSettings.setState({ agentSettings: { muse: { allowModelTraining: true } } });
  flush.mockRejectedValueOnce(new Error("disk write failed"));
  renderWithI18n(<MuseContributorModeSettings agentKind="muse" />);
  const toggle = screen.getByRole("switch", { name: "Contributor mode" });
  expect(toggle).toBeChecked();
  await act(async () => fireEvent.click(toggle));
  expect(useSharedSettings.getState().agentSettings.muse?.allowModelTraining).toBe(true);
  expect(toggle).toBeChecked();
  expect(error).toHaveBeenCalledOnce();
});

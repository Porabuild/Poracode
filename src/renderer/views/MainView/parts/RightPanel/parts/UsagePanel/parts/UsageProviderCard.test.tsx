import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import type { UsageSnapshot } from "@poracode/agents-usage/types";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderWithI18n as render } from "@/renderer/testUtils/i18n";
import { UsageProviderCard } from "./UsageProviderCard";

const { sortableHandleRef, useSortableMock } = vi.hoisted(() => ({
  sortableHandleRef: vi.fn<(element: HTMLElement | null) => void>(),
  useSortableMock: vi.fn<(input: unknown) => void>(),
}));

const loginState = vi.hoisted(() => ({
  canBrowserSignIn: false,
  canApiKeySignIn: false,
  canSignOut: false,
  optionalBrowserSignIn: true,
  apiKey: "",
  setApiKey: vi.fn<(value: string) => void>(),
  handleSignIn: vi.fn<() => void>(),
  handleSubmitApiKey: vi.fn<() => void>(),
  handleSignOut: vi.fn<() => void>(),
  snapshot: undefined as UsageSnapshot | undefined,
}));
beforeEach(() => {
  loginState.canBrowserSignIn = false;
  loginState.canApiKeySignIn = false;
  loginState.canSignOut = false;
  loginState.optionalBrowserSignIn = true;
  loginState.apiKey = "";
  loginState.snapshot = undefined;
  loginState.setApiKey.mockReset();
  loginState.handleSignIn.mockReset();
  loginState.handleSubmitApiKey.mockReset();
  loginState.handleSignOut.mockReset();
});

vi.mock("@dnd-kit/react/sortable", () => ({
  useSortable: (input: unknown) => {
    useSortableMock(input);
    return {
      ref: vi.fn<(element: HTMLElement | null) => void>(),
      handleRef: sortableHandleRef,
      isDragging: false,
    };
  },
}));

vi.mock("@/renderer/components/providers/ProviderIcon", () => ({
  ProviderIcon: () => <span data-testid="provider-icon" />,
}));

vi.mock("@/renderer/components/providers/UsageWindowBars", () => ({
  UsageWindowBars: ({ windows }: { windows: UsageSnapshot["windows"] }) => (
    <div>{windows.map((window) => `${window.label}: ${window.usedPercent}%`)}</div>
  ),
}));

vi.mock("@/renderer/components/providers/usageProviders", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/renderer/components/providers/usageProviders")>()),
  browserSessionAddsDetails: () => loginState.optionalBrowserSignIn,
}));

vi.mock("@/renderer/components/providers/useProviderUsageRefresh", () => ({
  useProviderUsageRefresh: () => ({ refreshing: false, refresh: vi.fn<() => void>() }),
}));

vi.mock("@/renderer/components/providers/useUsageProviderLogin", () => ({
  useUsageProviderLogin: () => ({
    canBrowserSignIn: loginState.canBrowserSignIn,
    canApiKeySignIn: loginState.canApiKeySignIn,
    canSignOut: loginState.canSignOut,
    signingIn: false,
    signingOut: false,
    apiKey: loginState.apiKey,
    setApiKey: loginState.setApiKey,
    handleSignIn: loginState.handleSignIn,
    handleSubmitApiKey: loginState.handleSubmitApiKey,
    handleSignOut: loginState.handleSignOut,
  }),
}));

vi.mock("@/renderer/state/providerUsageStore", () => ({
  useProviderUsage: () => loginState.snapshot,
}));

function renderCard(compact: boolean, draggable = true) {
  return render(
    <UsageProviderCard
      id="claude"
      label="Claude"
      index={0}
      compact={compact}
      collapsed={false}
      draggable={draggable}
      onToggleCollapse={vi.fn<(id: string) => void>()}
    />,
  );
}

describe("UsageProviderCard", () => {
  it("keeps both balances without the capture date or older host token count", () => {
    loginState.snapshot = {
      providerId: "gemini",
      status: "ok",
      windows: [],
      fetchedAt: 1,
      credits: {
        balance: 1.23,
        currency: "USD",
        label: "Gemini API prepay",
        capturedAt: 1000,
        additional: [{ balance: 4.56, currency: "USD", label: "Eligible GCP credits" }],
      },
      localActivity: { tokens: 123 },
    };
    render(
      <UsageProviderCard
        id="gemini"
        label="Gemini"
        index={0}
        compact={false}
        collapsed={false}
        draggable={false}
        onToggleCollapse={() => {}}
      />,
    );
    expect(screen.getByText("$1.23")).toBeVisible();
    expect(screen.getByText("$4.56")).toBeVisible();
    expect(screen.queryByText(/tokens|1970|1969|Usage not supported/i)).toBeNull();
  });

  it("shows optional browser sign-in as a header icon alongside working meters", () => {
    loginState.canBrowserSignIn = true;
    loginState.snapshot = {
      providerId: "claude",
      status: "ok",
      windows: [{ id: "weekly", label: "Weekly", usedPercent: 20 }],
      fetchedAt: 1,
    };
    const { container } = renderCard(false);
    const signIn = screen.getByRole("button", { name: "Browser sign-in" });
    expect(container.firstElementChild?.firstElementChild).toContainElement(signIn);
    expect(signIn).toHaveClass("button--ghost", "size-6", "rounded-3xl");
    expect(signIn).not.toHaveClass("rounded-md");
    expect(signIn.textContent).toBe("");
    fireEvent.click(signIn);
    expect(loginState.handleSignIn).toHaveBeenCalledOnce();
  });

  it("renders themed ghost buttons and sized input for credential sign-in", () => {
    loginState.canApiKeySignIn = true;
    loginState.canBrowserSignIn = true;
    loginState.optionalBrowserSignIn = false;
    loginState.apiKey = "secret-key";

    renderCard(false);

    const input = screen.getByLabelText("Claude API key");
    expect(input).toHaveClass("input");
    expect(input).toHaveAttribute("data-control-size", "sm");

    const submit = screen.getByRole("button", { name: "Sign in" });
    expect(submit).toHaveClass("button--ghost", "button--sm");
    fireEvent.submit(input.closest("form")!);
    expect(loginState.handleSubmitApiKey).toHaveBeenCalledOnce();

    const browserSignIn = screen.getByRole("button", { name: "Browser sign-in" });
    expect(browserSignIn).toHaveClass("button--ghost", "button--sm");
    fireEvent.click(browserSignIn);
    expect(loginState.handleSignIn).toHaveBeenCalledOnce();
  });

  it("renders themed ghost button for sign-out action", () => {
    loginState.canSignOut = true;
    renderCard(false);

    const signOut = screen.getByRole("button", { name: "Sign out Claude" });
    expect(signOut).toHaveClass("button--ghost", "size-6", "rounded-3xl");
    expect(signOut).not.toHaveClass("rounded-md");
    fireEvent.click(signOut);
    expect(loginState.handleSignOut).toHaveBeenCalledOnce();
  });

  it("uses finger-sized card actions and header drag target in compact layout", () => {
    const { container } = renderCard(true);

    expect(screen.queryByRole("button", { name: "Reorder Claude" })).not.toBeInTheDocument();
    const headerButton = screen
      .getAllByRole("button", { name: "Collapse Claude" })
      .find((button) => !button.classList.contains("button"));
    expect(headerButton).toHaveClass("min-h-11", "cursor-grab");
    expect(sortableHandleRef).toHaveBeenCalledWith(headerButton);
    expect(screen.getByRole("button", { name: "Refresh Claude" })).toHaveClass(
      "button--ghost",
      "size-11",
      "rounded-3xl",
    );
    expect(
      screen
        .getAllByRole("button", { name: "Collapse Claude" })
        .find((button) => button.classList.contains("size-11")),
    ).toHaveClass("rounded-3xl");
    expect(container.firstElementChild?.firstElementChild).toHaveClass("min-h-[3.25rem]");
  });

  it("uses standard icon buttons in the desktop panel", () => {
    renderCard(false);

    expect(screen.queryByRole("button", { name: "Reorder Claude" })).not.toBeInTheDocument();
    const headerButton = screen
      .getAllByRole("button", { name: "Collapse Claude" })
      .find((button) => !button.classList.contains("button"));
    expect(headerButton).toHaveClass("cursor-grab");
    expect(headerButton).not.toHaveClass("min-h-11");
    expect(sortableHandleRef).toHaveBeenCalledWith(headerButton);
    const refreshButton = screen.getByRole("button", { name: "Refresh Claude" });
    expect(refreshButton).toHaveClass("button--ghost", "size-6", "rounded-3xl");
    expect(refreshButton).not.toHaveClass("rounded-md");
    const collapseButton = screen
      .getAllByRole("button", { name: "Collapse Claude" })
      .find((button) => button.classList.contains("button"));
    expect(collapseButton).toHaveClass("button--ghost", "size-6", "rounded-3xl");
    expect(collapseButton).not.toHaveClass("rounded-md");
  });

  it("disables dragging without making static cards focusable", () => {
    sortableHandleRef.mockClear();
    const { container } = renderCard(true, false);

    expect(screen.queryByRole("button", { name: "Reorder Claude" })).not.toBeInTheDocument();
    expect(sortableHandleRef).not.toHaveBeenCalled();
    expect(useSortableMock).toHaveBeenLastCalledWith(expect.objectContaining({ disabled: true }));
    const surface = container.querySelector<HTMLElement>('[data-usage-provider-id="claude"]')!;
    expect(surface).not.toHaveAttribute("role", "button");
    expect(surface).not.toHaveAttribute("tabindex");
  });

  it.each(["error", "rate-limited", "auth-missing"] as const)(
    "warns about %s in the header while displaying the last successful usage",
    async (status) => {
      loginState.snapshot = {
        providerId: "claude",
        status,
        windows: [{ id: "weekly", label: "Weekly", usedPercent: 56 }],
        fetchedAt: 1_700_000_000_000,
        ...(status === "error" ? { error: "HTTP 503" } : {}),
      };
      const { container } = renderCard(false);

      const warning = screen.getByRole("button", { name: "Usage refresh failed" });
      expect(container.firstElementChild?.firstElementChild).toContainElement(warning);
      expect(screen.getByText("Weekly: 56%")).toBeInTheDocument();
      fireEvent.keyDown(document.body, { key: "Tab" });
      act(() => warning.focus());
      await waitFor(() => expect(screen.getByRole("tooltip")).toBeInTheDocument());
      expect(screen.getByRole("tooltip")).toHaveTextContent("Showing last successful usage from");
      expect(screen.getByRole("tooltip")).toHaveTextContent(
        status === "error"
          ? "HTTP 503"
          : status === "rate-limited"
            ? "Rate limited. Try again shortly."
            : "Authentication is unavailable or the token could not be renewed.",
      );
    },
  );

  it("does not warn for a successful refresh or an account with no previous usage", () => {
    loginState.snapshot = {
      providerId: "claude",
      status: "ok",
      windows: [{ id: "weekly", label: "Weekly", usedPercent: 56 }],
      fetchedAt: 1,
    };
    const { unmount } = renderCard(false);
    expect(screen.queryByRole("button", { name: "Usage refresh failed" })).not.toBeInTheDocument();
    unmount();

    loginState.snapshot = { ...loginState.snapshot, status: "auth-missing", windows: [] };
    renderCard(false);
    expect(screen.queryByRole("button", { name: "Usage refresh failed" })).not.toBeInTheDocument();
  });
});

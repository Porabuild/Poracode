// The app-wide typecheck stubs the browser provider to avoid matcher conflicts.
export async function browserInput() {
  return (await import("vitest/browser")) as unknown as {
    page: {
      viewport: (width: number, height: number) => Promise<void>;
      elementLocator: (element: Element) => {
        hover: () => Promise<void>;
        click: (options?: { button?: "left" | "right" | "middle" }) => Promise<void>;
      };
      getByRole: (role: string, options: { name: string }) => { click: () => Promise<void> };
    };
    userEvent: { keyboard: (keys: string) => Promise<void> };
  };
}

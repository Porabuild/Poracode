import { Modal } from "@heroui/react";
import { cleanup, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import "@/renderer/tailwind.css";
import { i18n } from "@/renderer/i18n/i18n";
import { renderWithI18n as render } from "@/renderer/testUtils/i18n";
import { MentionInput } from "@/renderer/components/composer/MentionInput";
import { ThreadComposer } from "./ThreadComposer";

vi.mock("@/renderer/bridge", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/renderer/bridge")>()),
  isCompactClientSurface: () => false,
  readBridge: () => ({ getDroppedFilePaths: () => [] }),
}));

beforeEach(async () => {
  i18n.loadAndActivate({ locale: "en", messages: {} });
  document.documentElement.setAttribute("data-compact-layout", "");
  const { page } = (await import("vitest/browser")) as unknown as {
    page: { viewport: (width: number, height: number) => Promise<void> };
  };
  await page.viewport(390, 800);
});

afterEach(() => {
  cleanup();
  document.documentElement.removeAttribute("data-compact-layout");
});

const LONG_TEXT = Array.from({ length: 80 }, (_, line) => `Line ${line}`).join("\n");

function TextareaComposer(props: { prompt: string }) {
  const [prompt, setPrompt] = useState(props.prompt);
  return (
    <ThreadComposer
      compact
      fillHeight
      variant="draft"
      hideSubmitButton
      controls={[]}
      placeholder="Tell the agent what to do next"
      prompt={prompt}
      submitDisabled
      submitLabel="Move"
      onPromptChange={setPrompt}
      onSubmit={() => undefined}
    />
  );
}

function MentionComposer() {
  return (
    <ThreadComposer
      compact
      fillHeight
      variant="draft"
      hideSubmitButton
      controls={[]}
      inputContent={
        <MentionInput
          compact
          placeholder="Tell the agent what to do next"
          projectLocation={undefined}
          onTextChange={() => undefined}
          onSubmit={() => undefined}
        />
      }
      placeholder="Tell the agent what to do next"
      prompt=""
      submitDisabled
      submitLabel="Switch"
      onPromptChange={() => undefined}
      onSubmit={() => undefined}
    />
  );
}

/** The compact handoff dialog shape: toggle row, composer filling the rest, caption, footer. */
function CompactDialog(props: { children: React.ReactNode }) {
  return (
    <Modal.Backdrop isOpen>
      <Modal.Container>
        <Modal.Dialog aria-label="Handoff">
          <Modal.Header>
            <Modal.Heading>Handoff</Modal.Heading>
          </Modal.Header>
          <Modal.Body className="flex min-h-0 flex-1 flex-col px-5 pb-5 pt-2">
            <div className="flex min-h-0 flex-1 flex-col gap-1.5">
              <div className="flex items-center justify-end">Toggle</div>
              <div className="relative flex min-h-0 flex-1 flex-col gap-1.5">{props.children}</div>
              <p className="text-xs text-muted">Caption</p>
            </div>
          </Modal.Body>
          <Modal.Footer>Footer</Modal.Footer>
        </Modal.Dialog>
      </Modal.Container>
    </Modal.Backdrop>
  );
}

function box(selector: string): HTMLElement {
  const element = document.querySelector<HTMLElement>(selector);
  if (!element) throw new Error(`missing ${selector}`);
  return element;
}

async function assertFillsBody(editorSelector: string) {
  // Bounding rectangles include the modal's entrance transform. Compare
  // short and long content only once the dialog has reached its final size.
  await waitFor(() => expect(box(".modal__body").closest('[data-entering="true"]')).toBeNull());
  await document.fonts.ready;
  const body = box(".modal__body");
  const shell = box(".poracode-composer-shell");
  const host = box("[data-composer-input-anchor]");
  const editor = box(editorSelector);
  const toolbar = box(".poracode-composer-toolbar");
  const caption = screen.getByText("Caption");
  // The card takes the free height of the body instead of its one-line pill height.
  expect(shell.getBoundingClientRect().height).toBeGreaterThan(body.clientHeight * 0.5);
  expect(shell.getBoundingClientRect().bottom).toBeLessThanOrEqual(
    caption.getBoundingClientRect().top,
  );
  // The caption sits right below the card, so no empty band is left above the footer.
  expect(caption.getBoundingClientRect().top - shell.getBoundingClientRect().bottom).toBeLessThan(
    16,
  );
  // The toolbar stays at the card's bottom.
  expect(
    shell.getBoundingClientRect().bottom - toolbar.getBoundingClientRect().bottom,
  ).toBeLessThan(16);
  // The input fills the space above the toolbar.
  expect(editor.getBoundingClientRect().height).toBeGreaterThanOrEqual(
    host.getBoundingClientRect().height - 2,
  );
  expect(host.getBoundingClientRect().height).toBeGreaterThan(150);
  expect(body.scrollHeight).toBeLessThanOrEqual(body.clientHeight + 1);
}

it("fills the compact dialog body with a textarea composer and scrolls long text inside it", async () => {
  const view = render(
    <CompactDialog>
      <TextareaComposer prompt="" />
    </CompactDialog>,
  );
  await screen.findByPlaceholderText("Tell the agent what to do next");
  await assertFillsBody("textarea");
  const before = box(".poracode-composer-shell").getBoundingClientRect().height;
  view.rerender(
    <CompactDialog>
      <TextareaComposer prompt={LONG_TEXT} />
    </CompactDialog>,
  );
  const textarea = box("textarea") as HTMLTextAreaElement;
  textarea.value = LONG_TEXT;
  await waitFor(() => expect(textarea.scrollHeight).toBeGreaterThan(textarea.clientHeight));
  expect(box(".poracode-composer-shell").getBoundingClientRect().height).toBeCloseTo(before, 0);
  expect(box(".modal__body").scrollHeight).toBeLessThanOrEqual(
    box(".modal__body").clientHeight + 1,
  );
});

it("fills the compact dialog body with a MentionInput composer and scrolls long text inside it", async () => {
  render(
    <CompactDialog>
      <MentionComposer />
    </CompactDialog>,
  );
  await waitFor(() => box(".poracode-mention-input"));
  await assertFillsBody(".poracode-mention-input");
  const before = box(".poracode-composer-shell").getBoundingClientRect().height;
  const editor = box(".poracode-mention-input");
  editor.textContent = LONG_TEXT.replaceAll("\n", " / ").repeat(12);
  await waitFor(() => {
    const host = box("[data-composer-input-anchor]");
    expect(host.scrollHeight).toBeGreaterThan(host.clientHeight);
  });
  expect(box(".poracode-composer-shell").getBoundingClientRect().height).toBeCloseTo(before, 0);
  expect(box(".modal__body").scrollHeight).toBeLessThanOrEqual(
    box(".modal__body").clientHeight + 1,
  );
});

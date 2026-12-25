// @vitest-environment jsdom
import { fireEvent, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { renderWithI18n as render } from "@/renderer/testUtils/i18n";
import { EndDateRow } from "./EndDateRow";

describe("EndDateRow", () => {
  it("keeps the date field while a part of the date is being retyped", () => {
    const onChange = vi.fn<(endsOn: string) => void>();
    render(<EndDateRow value="2030-05-04" onChange={onChange} />);
    // Browsers report an incomplete date as empty, which would mean "never ends".
    fireEvent.change(screen.getByLabelText("Last day"), { target: { value: "" } });
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText("Last day"), { target: { value: "2030-06-04" } });
    expect(onChange).toHaveBeenCalledExactlyOnceWith("2030-06-04");
  });
});

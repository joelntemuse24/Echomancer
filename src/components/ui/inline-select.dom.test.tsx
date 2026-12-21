/**
 * @vitest-environment jsdom
 */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { InlineSelect } from "./inline-select";

afterEach(() => {
  cleanup();
});

const OPTIONS = [
  { value: "drew", label: "Drew" },
  { value: "heart", label: "Esther" },
  { value: "george", label: "George" },
];

describe("InlineSelect", () => {
  it("opens a listbox, picks with arrows, and closes on Escape", () => {
    const onChange = vi.fn();
    render(
      <InlineSelect label="Voice" value="drew" options={OPTIONS} onChange={onChange} serif />
    );

    const trigger = screen.getByRole("button", { name: "Voice" });
    fireEvent.click(trigger);
    expect(screen.getByRole("listbox", { name: "Voice" })).toBeTruthy();

    fireEvent.keyDown(document, { key: "ArrowDown" });
    fireEvent.keyDown(document, { key: "Enter" });
    expect(onChange).toHaveBeenCalledWith("heart");

    fireEvent.click(trigger);
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("does not open when disabled", () => {
    render(
      <InlineSelect
        label="Voice"
        value="drew"
        options={OPTIONS}
        onChange={() => undefined}
        disabled
      />
    );
    fireEvent.click(screen.getByRole("button", { name: "Voice" }));
    expect(screen.queryByRole("listbox")).toBeNull();
  });
});

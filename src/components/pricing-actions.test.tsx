/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BillingButton } from "@/components/pricing-actions";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("BillingButton", () => {
  it("shows the server message for NO_BILLING_ACCOUNT instead of reloading", async () => {
    const request = vi.fn(async () => new Response(
      JSON.stringify({ error: "Choose a plan to set up billing.", code: "NO_BILLING_ACCOUNT" }),
      { status: 400, headers: { "content-type": "application/json" } },
    ));
    vi.stubGlobal("fetch", request);
    render(<BillingButton action="portal" label="Manage subscription" className="cta" />);
    const button = screen.getByRole("button", { name: "Manage subscription" }) as HTMLButtonElement;
    fireEvent.click(button);
    expect((await screen.findByRole("alert")).textContent).toBe("Choose a plan to set up billing.");
    expect(button.disabled).toBe(false);
    expect(request).toHaveBeenCalledWith("/api/billing/portal", expect.objectContaining({ method: "POST" }));
  });
});

/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AccountSettings } from "@/components/account-settings";

vi.mock("@/components/clone-account-list", () => ({ CloneAccountList: () => null }));

function identity(hasBillingCustomer?: boolean) {
  return {
    signedIn: true as const,
    googleEnabled: true,
    emailEnabled: false,
    name: "Ada",
    email: "ada@example.com",
    image: null,
    planId: "go",
    hasBillingCustomer,
  };
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("AccountSettings billing", () => {
  it("shows a single Manage billing portal button for a Stripe customer", async () => {
    const request = vi.fn(async () => new Response(
      JSON.stringify({ error: "Retry Manage billing" }),
      { status: 503, headers: { "content-type": "application/json" } },
    ));
    vi.stubGlobal("fetch", request);
    render(<AccountSettings identity={identity(true)} />);
    const button = screen.getByRole("button", { name: "Manage billing" }) as HTMLButtonElement;
    fireEvent.click(button);
    expect(request).toHaveBeenCalledWith("/api/billing/portal", expect.objectContaining({
      method: "POST",
      body: JSON.stringify({}),
    }));
    expect(await screen.findByText("Retry Manage billing")).toBeTruthy();
    await waitFor(() => expect(button.disabled).toBe(false));
  });

  it("shows no billing button without a Stripe customer", () => {
    render(<AccountSettings identity={identity(false)} />);
    expect(screen.queryByRole("button", { name: "Manage billing" })).toBeNull();
  });

  it("shows no billing button when the flag is absent", () => {
    render(<AccountSettings identity={identity()} />);
    expect(screen.queryByRole("button", { name: "Manage billing" })).toBeNull();
  });
});

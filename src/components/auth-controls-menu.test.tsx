/** @vitest-environment jsdom */
import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AuthControls } from "@/components/auth-controls";
import { ThemeProvider } from "@/components/theme-provider";

describe("account menu", () => {
  beforeEach(() => {
    vi.stubGlobal(
      "matchMedia",
      (query: string) => ({
        matches: false,
        media: query,
        addEventListener: () => {},
        removeEventListener: () => {},
        dispatchEvent: () => false,
        addListener: () => {},
        removeListener: () => {},
      })
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("is a plain list and links plans and billing to pricing", () => {
    render(
      <ThemeProvider attribute="class" defaultTheme="dark" enableSystem={false}>
        <AuthControls
          identity={{
            signedIn: true,
            googleEnabled: true,
            emailEnabled: true,
            name: "Ada",
            email: "ada@example.com",
            image: null,
          }}
        />
      </ThemeProvider>
    );
    fireEvent.click(screen.getByRole("button", { name: "Ada", expanded: false }));
    const menu = screen.getByRole("menu");
    expect(menu.className).toContain("bg-transparent");
    expect(menu.className).toContain("border-0");
    expect(menu.className).not.toContain("bg-secondary");
    const billing = screen.getByRole("menuitem", { name: "Plans and billing" });
    expect(billing.getAttribute("href")).toBe("/pricing");
    expect(screen.getByRole("menuitem", { name: "Settings" }).getAttribute("href")).toBe(
      "/dashboard/account"
    );
    expect(screen.getByRole("menuitem", { name: "Sign out" })).toBeTruthy();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
  });
});

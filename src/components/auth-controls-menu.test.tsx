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

  it("covers the page with the background and lists Studio beside Voices", () => {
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
    expect(menu.className).toContain("bg-background");
    expect(menu.className).toContain("border-foreground/15");
    expect(menu.className).toContain("z-50");
    expect(menu.className).not.toContain("bg-transparent");
    expect(menu.className).not.toContain("bg-secondary");
    const billing = screen.getByRole("menuitem", { name: "Plans and billing" });
    expect(billing.getAttribute("href")).toBe("/pricing");
    expect(screen.getByRole("menuitem", { name: "Settings" }).getAttribute("href")).toBe(
      "/dashboard/account"
    );
    expect(screen.getByRole("menuitem", { name: "Voices" }).getAttribute("href")).toBe(
      "/dashboard/voice"
    );
    expect(screen.getByRole("menuitem", { name: "Library" }).getAttribute("href")).toBe(
      "/dashboard/queue"
    );
    expect(screen.getByRole("menuitem", { name: "Studio" }).getAttribute("href")).toBe(
      "/dashboard/studio"
    );
    expect(screen.getByRole("menuitem", { name: "Sign out" })).toBeTruthy();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("hides Studio from the signed-out menu while the flag is off", () => {
    const previous = process.env.NEXT_PUBLIC_STUDIO_ENABLED;
    delete process.env.NEXT_PUBLIC_STUDIO_ENABLED;
    try {
      render(
        <ThemeProvider attribute="class" defaultTheme="dark" enableSystem={false}>
          <AuthControls
            identity={{
              signedIn: false,
              googleEnabled: true,
              emailEnabled: true,
            }}
          />
        </ThemeProvider>
      );
      fireEvent.click(screen.getByRole("button", { name: "Sign in", expanded: false }));
      expect(screen.queryByRole("menuitem", { name: "Studio" })).toBeNull();
      expect(screen.getByRole("menuitem", { name: "Library" })).toBeTruthy();
    } finally {
      if (previous === undefined) delete process.env.NEXT_PUBLIC_STUDIO_ENABLED;
      else process.env.NEXT_PUBLIC_STUDIO_ENABLED = previous;
    }
  });

  it("hides Studio from the account menu while the flag is off", () => {
    const previous = process.env.NEXT_PUBLIC_STUDIO_ENABLED;
    delete process.env.NEXT_PUBLIC_STUDIO_ENABLED;
    try {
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
      expect(screen.queryByRole("menuitem", { name: "Studio" })).toBeNull();
      expect(screen.getByRole("menuitem", { name: "Library" })).toBeTruthy();
    } finally {
      if (previous === undefined) delete process.env.NEXT_PUBLIC_STUDIO_ENABLED;
      else process.env.NEXT_PUBLIC_STUDIO_ENABLED = previous;
    }
  });
});

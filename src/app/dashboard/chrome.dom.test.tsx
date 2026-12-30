/** @vitest-environment jsdom */
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ThemeProvider } from "@/components/theme-provider";
import { DashboardChrome } from "./chrome";

vi.mock("next/navigation", () => ({
  usePathname: () => "/dashboard/queue",
}));

vi.mock("next/link", () => ({
  default: ({
    children,
    href,
    className,
    "aria-label": ariaLabel,
  }: {
    children?: React.ReactNode;
    href: string;
    className?: string;
    "aria-label"?: string;
  }) => (
    <a href={href} className={className} aria-label={ariaLabel}>
      {children}
    </a>
  ),
}));

vi.mock("@/components/viewer-identity", () => ({
  useViewerIdentity: () => ({
    signedIn: true,
    googleEnabled: true,
    emailEnabled: true,
    name: "Ada",
    email: "ada@example.com",
    image: null,
  }),
  publishAuthChangeFromHere: () => undefined,
}));

const previous = process.env.NEXT_PUBLIC_STUDIO_ENABLED;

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
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(JSON.stringify({ jobs: [] }), { status: 200 }))
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  if (previous === undefined) delete process.env.NEXT_PUBLIC_STUDIO_ENABLED;
  else process.env.NEXT_PUBLIC_STUDIO_ENABLED = previous;
});

describe("dashboard chrome", () => {
  it("hides Studio from the header and mobile tabs while the flag is off", () => {
    delete process.env.NEXT_PUBLIC_STUDIO_ENABLED;
    render(
      <ThemeProvider attribute="class" defaultTheme="dark" enableSystem={false}>
        <DashboardChrome>
          <p>Library</p>
        </DashboardChrome>
      </ThemeProvider>
    );
    expect(screen.queryByRole("link", { name: "Studio" })).toBeNull();
    expect(screen.getAllByRole("link", { name: "Library" }).length).toBeGreaterThan(0);
    expect(screen.getAllByRole("link", { name: "Voices" }).length).toBeGreaterThan(0);
  });

  it("puts the home symbol in the fixed top-left corner, outside the centred container", () => {
    render(
      <ThemeProvider attribute="class" defaultTheme="dark" enableSystem={false}>
        <DashboardChrome>
          <p>Library</p>
        </DashboardChrome>
      </ThemeProvider>
    );
    expect(screen.getAllByRole("link", { name: "Sonalit home" })).toHaveLength(1);
    const home = screen.getByRole("link", { name: "Sonalit home" });
    expect(home.getAttribute("href")).toBe("/");
    // `fixed left-4 top-4` is x=16, y=16 against the viewport at every
    // width; inside the centred `container` it drifted to ~208px at 1920px.
    expect(home.className).toContain("fixed");
    expect(home.className).toContain("left-4");
    expect(home.className).toContain("top-4");
    expect(home.closest(".container")).toBeNull();
  });
});

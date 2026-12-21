import { afterEach, describe, expect, it, vi } from "vitest";
import { LIBRARY_HREF } from "@/lib/nav/routes";

const redirect = vi.fn((href: string) => {
  throw new Error(`REDIRECT:${href}`);
});

vi.mock("next/navigation", () => ({
  redirect: (href: string) => redirect(href),
}));

vi.mock("./studio-workspace", () => ({
  default: () => null,
}));

const previous = process.env.NEXT_PUBLIC_STUDIO_ENABLED;

afterEach(() => {
  redirect.mockClear();
  if (previous === undefined) delete process.env.NEXT_PUBLIC_STUDIO_ENABLED;
  else process.env.NEXT_PUBLIC_STUDIO_ENABLED = previous;
});

describe("/dashboard/studio", () => {
  it("redirects to the library while Studio is off", async () => {
    delete process.env.NEXT_PUBLIC_STUDIO_ENABLED;
    const { default: StudioPage } = await import("./page");
    expect(() => StudioPage()).toThrow(`REDIRECT:${LIBRARY_HREF}`);
    expect(redirect).toHaveBeenCalledWith(LIBRARY_HREF);
  });
});

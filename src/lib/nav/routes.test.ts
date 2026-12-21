import { afterEach, describe, expect, it } from "vitest";
import {
  CREATE_HREF,
  DASHBOARD_NAV,
  LIBRARY_HREF,
  PREFETCH_SCREEN,
  STUDIO_HREF,
  VOICES_HREF,
  dashboardNavItems,
} from "./routes";

const previousStudio = process.env.NEXT_PUBLIC_STUDIO_ENABLED;

afterEach(() => {
  if (previousStudio === undefined) delete process.env.NEXT_PUBLIC_STUDIO_ENABLED;
  else process.env.NEXT_PUBLIC_STUDIO_ENABLED = previousStudio;
});

describe("app nav routes", () => {
  it("sends new audiobook to home and keeps that route out of the interior nav", () => {
    expect(CREATE_HREF).toBe("/");
    expect(DASHBOARD_NAV.map((item) => item.href)).toEqual([
      VOICES_HREF,
      LIBRARY_HREF,
      STUDIO_HREF,
    ]);
    expect(DASHBOARD_NAV.some((item) => item.href === CREATE_HREF)).toBe(false);
    expect(PREFETCH_SCREEN).toBe(true);
  });

  it("hides Studio from the interior nav while the flag is off", () => {
    delete process.env.NEXT_PUBLIC_STUDIO_ENABLED;
    expect(dashboardNavItems().map((item) => item.href)).toEqual([
      VOICES_HREF,
      LIBRARY_HREF,
    ]);
  });
});

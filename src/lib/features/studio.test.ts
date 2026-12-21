import { afterEach, describe, expect, it } from "vitest";
import { isStudioEnabled } from "./studio";

const previous = process.env.NEXT_PUBLIC_STUDIO_ENABLED;

afterEach(() => {
  if (previous === undefined) delete process.env.NEXT_PUBLIC_STUDIO_ENABLED;
  else process.env.NEXT_PUBLIC_STUDIO_ENABLED = previous;
});

describe("isStudioEnabled", () => {
  it("is off unless the public flag is exactly true", () => {
    delete process.env.NEXT_PUBLIC_STUDIO_ENABLED;
    expect(isStudioEnabled()).toBe(false);
    process.env.NEXT_PUBLIC_STUDIO_ENABLED = "1";
    expect(isStudioEnabled()).toBe(false);
    process.env.NEXT_PUBLIC_STUDIO_ENABLED = "TRUE";
    expect(isStudioEnabled()).toBe(false);
    process.env.NEXT_PUBLIC_STUDIO_ENABLED = "true";
    expect(isStudioEnabled()).toBe(true);
  });
});

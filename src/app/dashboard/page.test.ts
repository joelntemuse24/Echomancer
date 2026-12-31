/**
 * Checkout sends a new subscriber to `/dashboard?upgraded=1`. The dashboard
 * is only a redirect to Voices, so the flag has to ride along or the
 * confirmation it carries never arrives.
 */

import { describe, expect, it } from "vitest";
import { VOICES_HREF } from "@/lib/nav/routes";
import DashboardPage from "./page";

/** `redirect()` throws; the destination is on the error it throws. */
async function destination(searchParams: Promise<{ upgraded?: string }>) {
  try {
    await DashboardPage({ searchParams });
  } catch (error) {
    const digest = (error as { digest?: string }).digest;
    expect(digest).toMatch(/^NEXT_REDIRECT/);
    return digest ?? "";
  }
  throw new Error("DashboardPage did not redirect");
}

describe("/dashboard", () => {
  it("goes to Voices", async () => {
    expect(await destination(Promise.resolve({}))).toContain(VOICES_HREF);
  });

  it("keeps the upgraded flag from a checkout return", async () => {
    const digest = await destination(Promise.resolve({ upgraded: "1" }));
    expect(digest).toContain(`${VOICES_HREF}?upgraded=1`);
  });

  it("does not invent a flag when there is none", async () => {
    expect(await destination(Promise.resolve({}))).not.toContain("upgraded");
  });
});

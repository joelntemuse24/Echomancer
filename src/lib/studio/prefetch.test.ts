import { afterEach, describe, expect, it, vi } from "vitest";
import {
  invalidateStudioPrefetch,
  peekStudioPrefetch,
  prefetchStudio,
} from "@/lib/studio/prefetch";

describe("prefetchStudio", () => {
  afterEach(() => {
    invalidateStudioPrefetch("book-1");
    vi.unstubAllGlobals();
  });

  it("reuses one in-flight Studio metadata read", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/studio")) {
        return new Response(JSON.stringify({ entitled: true, sections: [] }), { status: 200 });
      }
      if (url.includes("/voices")) {
        return new Response(JSON.stringify({ voices: [] }), { status: 200 });
      }
      return new Response(JSON.stringify({ entries: [], suggestions: [] }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const first = prefetchStudio("book-1");
    const second = prefetchStudio("book-1");
    expect(second).toBe(first);
    expect(peekStudioPrefetch("book-1")).toBe(first);
    await first;
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });
});

import { describe, expect, it } from "vitest";
import {
  autoplayIntentKey,
  consumeAutoplayIntent,
  markAutoplayIntent,
} from "@/lib/player/autoplay-intent";

/** The smallest session-storage stand-in the intent module needs. */
function fakeStorage(initial: Record<string, string> = {}) {
  const rows = new Map(Object.entries(initial));
  return {
    rows,
    getItem: (key: string) => rows.get(key) ?? null,
    setItem: (key: string, value: string) => {
      rows.set(key, value);
    },
    removeItem: (key: string) => {
      rows.delete(key);
    },
  };
}

describe("autoplay intent", () => {
  it("is consumed exactly once for the job it was marked for", () => {
    const storage = fakeStorage();
    expect(markAutoplayIntent("job-a", storage)).toBe(true);
    expect(storage.rows.get(autoplayIntentKey("job-a"))).toBe("1");
    expect(consumeAutoplayIntent("job-a", storage)).toBe(true);
    expect(storage.rows.has(autoplayIntentKey("job-a"))).toBe(false);
    // A second read — a remount, a later library open — finds nothing.
    expect(consumeAutoplayIntent("job-a", storage)).toBe(false);
  });

  it("does not spend another job's mark", () => {
    const storage = fakeStorage();
    markAutoplayIntent("job-a", storage);
    expect(consumeAutoplayIntent("job-b", storage)).toBe(false);
    expect(storage.rows.has(autoplayIntentKey("job-a"))).toBe(true);
    expect(consumeAutoplayIntent("job-a", storage)).toBe(true);
  });

  it("ignores a stored value that is not the mark", () => {
    const storage = fakeStorage({ [autoplayIntentKey("job-a")]: "yes" });
    expect(consumeAutoplayIntent("job-a", storage)).toBe(false);
    expect(storage.rows.has(autoplayIntentKey("job-a"))).toBe(false);
  });

  it("refuses an empty job id", () => {
    const storage = fakeStorage();
    expect(markAutoplayIntent("", storage)).toBe(false);
    expect(consumeAutoplayIntent("", storage)).toBe(false);
    expect(storage.rows.size).toBe(0);
  });

  it("stays quiet when storage is unavailable or throws", () => {
    expect(markAutoplayIntent("job-a", null)).toBe(false);
    expect(consumeAutoplayIntent("job-a", null)).toBe(false);
    const throwing = {
      getItem: () => {
        throw new Error("denied");
      },
      setItem: () => {
        throw new Error("denied");
      },
      removeItem: () => {
        throw new Error("denied");
      },
    };
    expect(markAutoplayIntent("job-a", throwing)).toBe(false);
    expect(consumeAutoplayIntent("job-a", throwing)).toBe(false);
  });
});

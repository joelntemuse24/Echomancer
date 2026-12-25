/** @vitest-environment jsdom */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  APP_VERIFIER_STORAGE_KEY,
  hasNativeGoogleSignIn,
  NATIVE_SIGN_IN_START_ERROR,
  startNativeGoogleSignIn,
} from "@/lib/auth/app-sign-in-native";

type StrictBridge = {
  openSignIn(this: unknown, url: string): void;
};

function installStrictBridge(calledWith: string[]): StrictBridge {
  const bridge: StrictBridge = {
    openSignIn(this: unknown, url: string) {
      if (this !== bridge) throw new TypeError("Illegal invocation");
      calledWith.push(url);
    },
  };
  window.EchomancerNative = bridge;
  return bridge;
}

afterEach(() => {
  delete window.EchomancerNative;
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("hasNativeGoogleSignIn", () => {
  it("is false when the native bridge is absent", () => {
    delete window.EchomancerNative;
    expect(hasNativeGoogleSignIn()).toBe(false);
  });

  it("is true when openSignIn is a function on the bridge", () => {
    installStrictBridge([]);
    expect(hasNativeGoogleSignIn()).toBe(true);
  });
});

describe("startNativeGoogleSignIn", () => {
  it("calls openSignIn on the bridge receiver and stores the verifier", async () => {
    const calledWith: string[] = [];
    installStrictBridge(calledWith);

    const result = await startNativeGoogleSignIn("/dashboard/queue");

    expect(result).toEqual({ ok: true });
    expect(calledWith).toHaveLength(1);
    expect(calledWith[0]).toContain(`${window.location.origin}/auth/app-start?`);
    expect(calledWith[0]).toContain("challenge=");
    expect(calledWith[0]).toContain(`next=${encodeURIComponent("/dashboard/queue")}`);
    const stored = JSON.parse(localStorage.getItem(APP_VERIFIER_STORAGE_KEY) ?? "null") as {
      v?: string;
      ts?: number;
    } | null;
    expect(typeof stored?.v).toBe("string");
    expect(typeof stored?.ts).toBe("number");
  });

  it("returns a start error when crypto.subtle is missing", async () => {
    const calledWith: string[] = [];
    installStrictBridge(calledWith);
    vi.stubGlobal("crypto", {
      getRandomValues: crypto.getRandomValues.bind(crypto),
    });

    const result = await startNativeGoogleSignIn("/dashboard/queue");

    expect(result).toEqual({ ok: false, error: NATIVE_SIGN_IN_START_ERROR });
    expect(calledWith).toEqual([]);
    expect(localStorage.getItem(APP_VERIFIER_STORAGE_KEY)).toBeNull();
  });

  it("returns a start error when crypto.subtle.digest throws", async () => {
    const calledWith: string[] = [];
    installStrictBridge(calledWith);
    vi.spyOn(crypto.subtle, "digest").mockRejectedValue(new Error("digest failed"));

    const result = await startNativeGoogleSignIn("/dashboard/queue");

    expect(result).toEqual({ ok: false, error: NATIVE_SIGN_IN_START_ERROR });
    expect(calledWith).toEqual([]);
    expect(localStorage.getItem(APP_VERIFIER_STORAGE_KEY)).toBeNull();
  });

  it("does not open the Custom Tab when localStorage.setItem throws", async () => {
    const calledWith: string[] = [];
    installStrictBridge(calledWith);
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("quota");
    });

    const result = await startNativeGoogleSignIn("/dashboard/queue");

    expect(result).toEqual({ ok: false, error: NATIVE_SIGN_IN_START_ERROR });
    expect(calledWith).toEqual([]);
  });

  it("returns a start error when openSignIn throws", async () => {
    const bridge: StrictBridge = {
      openSignIn(this: unknown) {
        if (this !== bridge) throw new TypeError("Illegal invocation");
        throw new Error("native failed");
      },
    };
    window.EchomancerNative = bridge;

    const result = await startNativeGoogleSignIn("/dashboard/queue");

    expect(result).toEqual({ ok: false, error: NATIVE_SIGN_IN_START_ERROR });
  });

  it("returns a start error when the native bridge is absent", async () => {
    delete window.EchomancerNative;
    const result = await startNativeGoogleSignIn("/dashboard/queue");
    expect(result).toEqual({ ok: false, error: NATIVE_SIGN_IN_START_ERROR });
  });
});

/** @vitest-environment jsdom */
import { afterEach, describe, expect, it } from "vitest";
import type { EchomancerNativeBridge } from "@/lib/auth/app-sign-in-native";
import {
  clearNativeMediaSession,
  hasNativeMediaSession,
  installNativeMediaActions,
  nativeArtworkUrl,
  publishNativeMediaMetadata,
  publishNativeMediaPlaybackState,
  publishNativeMediaPositionState,
  resetNativeMediaSessionForTests,
  shouldPushNativePosition,
} from "@/lib/player/native-media-session";

type Call = { method: string; args: unknown[] };

function installStrictBridge(calls: Call[]): EchomancerNativeBridge {
  const bridge: EchomancerNativeBridge = {
    setMediaMetadata(this: unknown, title, artist, album, artworkUrl) {
      if (this !== bridge) throw new TypeError("Illegal invocation");
      calls.push({ method: "setMediaMetadata", args: [title, artist, album, artworkUrl] });
    },
    setMediaPlaybackState(this: unknown, state) {
      if (this !== bridge) throw new TypeError("Illegal invocation");
      calls.push({ method: "setMediaPlaybackState", args: [state] });
    },
    setMediaPositionState(this: unknown, duration, position, rate) {
      if (this !== bridge) throw new TypeError("Illegal invocation");
      calls.push({ method: "setMediaPositionState", args: [duration, position, rate] });
    },
    clearMediaSession(this: unknown) {
      if (this !== bridge) throw new TypeError("Illegal invocation");
      calls.push({ method: "clearMediaSession", args: [] });
    },
  };
  window.EchomancerNative = bridge;
  return bridge;
}

afterEach(() => {
  delete window.EchomancerNative;
  delete window.__echomancerMediaAction;
  delete window.__echomancerNativeMediaActive;
  resetNativeMediaSessionForTests();
});

describe("native media session bridge", () => {
  it("is a no-op on a plain browser and on an older APK", () => {
    expect(hasNativeMediaSession()).toBe(false);
    publishNativeMediaMetadata({ title: "Book" });
    publishNativeMediaPlaybackState("playing");
    publishNativeMediaPositionState({ duration: 10, position: 1, playbackRate: 1 });
    clearNativeMediaSession();

    window.EchomancerNative = { openSignIn() {} };
    expect(hasNativeMediaSession()).toBe(false);
    publishNativeMediaMetadata({ title: "Book" });
    clearNativeMediaSession();
  });

  it("calls each method on the EchomancerNative receiver", () => {
    const calls: Call[] = [];
    installStrictBridge(calls);
    expect(hasNativeMediaSession()).toBe(true);
    Object.defineProperty(window, "location", {
      configurable: true,
      value: { origin: "https://echomancer.xyz" },
    });

    publishNativeMediaMetadata({
      title: "Harbor Lights",
      artist: "Drew",
      album: "Drew",
      artwork: "/icon-512.png",
    });
    publishNativeMediaMetadata({
      title: "Harbor Lights",
      artist: "Drew",
      album: "Drew",
      artwork: "/icon-512.png",
    });
    publishNativeMediaPlaybackState("playing");
    publishNativeMediaPositionState({
      duration: 120,
      position: 4.2,
      playbackRate: 1,
      force: true,
    });
    clearNativeMediaSession();

    expect(calls.map((call) => call.method)).toEqual([
      "setMediaMetadata",
      "setMediaPlaybackState",
      "setMediaPositionState",
      "clearMediaSession",
    ]);
    expect(calls[0]?.args[3]).toBe("https://echomancer.xyz/icon-512.png");
  });

  it("resolves relative artwork to https and drops other schemes", () => {
    expect(nativeArtworkUrl("/icon-512.png", "https://echomancer.xyz")).toBe(
      "https://echomancer.xyz/icon-512.png"
    );
    expect(nativeArtworkUrl("https://cdn.example/art.png", "https://echomancer.xyz")).toBe(
      "https://cdn.example/art.png"
    );
    expect(nativeArtworkUrl("/icon-512.png", "http://localhost:3000")).toBe("");
    expect(nativeArtworkUrl("http://echomancer.xyz/icon-512.png", "https://echomancer.xyz")).toBe(
      ""
    );
  });

  it("ignores invalid position states and throttles routine updates", () => {
    expect(
      shouldPushNativePosition({ duration: 0, position: 1, playbackRate: 1, now: 1000 })
    ).toBe(false);
    expect(
      shouldPushNativePosition({
        duration: Number.NaN,
        position: 1,
        playbackRate: 1,
        now: 1000,
      })
    ).toBe(false);

    const calls: Call[] = [];
    installStrictBridge(calls);
    publishNativeMediaPositionState({
      duration: 100,
      position: 1.1,
      playbackRate: 1,
      now: 1000,
    });
    publishNativeMediaPositionState({
      duration: 100,
      position: 1.4,
      playbackRate: 1,
      now: 1200,
    });
    publishNativeMediaPositionState({
      duration: 100,
      position: 2.0,
      playbackRate: 1,
      now: 1300,
    });
    publishNativeMediaPositionState({
      duration: 100,
      position: 2.2,
      playbackRate: 1.25,
      now: 1400,
    });
    expect(calls.filter((call) => call.method === "setMediaPositionState")).toHaveLength(3);
  });

  it("routes native actions and removes the handler on cleanup", () => {
    const seen: Array<{ action: string; detail: unknown }> = [];
    const uninstall = installNativeMediaActions((action, detail) => {
      seen.push({ action, detail });
    });
    expect(typeof window.__echomancerMediaAction).toBe("function");
    window.__echomancerMediaAction?.("play", {});
    window.__echomancerMediaAction?.("seekto", { seekTime: 42 });
    window.__echomancerMediaAction?.("seekforward", { seekOffset: 15 });
    window.__echomancerMediaAction?.("unknown", {});
    expect(seen).toEqual([
      { action: "play", detail: {} },
      { action: "seekto", detail: { seekTime: 42 } },
      { action: "seekforward", detail: { seekOffset: 15 } },
    ]);
    uninstall();
    expect(window.__echomancerMediaAction).toBeUndefined();
    expect(window.__echomancerNativeMediaActive).toBe(false);
  });
});

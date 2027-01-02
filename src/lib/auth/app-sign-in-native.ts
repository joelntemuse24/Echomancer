/**
 * Capacitor WebView Google sign-in: PKCE verifier stays in this WebView,
 * Custom Tab runs Auth.js, and the one-time code returns through the app.
 */

export const APP_VERIFIER_STORAGE_KEY = "ec_app_verifier";

export const NATIVE_SIGN_IN_START_ERROR = "Could not start sign-in. Try again.";

export type EchomancerNativeBridge = {
  openSignIn?: (url: string) => void;
  setMediaMetadata?: (
    title: string,
    artist: string,
    album: string,
    artworkUrl: string
  ) => void;
  setMediaPlaybackState?: (state: "playing" | "paused" | "none") => void;
  setMediaPositionState?: (
    durationSec: number,
    positionSec: number,
    playbackRate: number
  ) => void;
  clearMediaSession?: () => void;
};

export type NativeGoogleSignInResult =
  | { ok: true }
  | { ok: false; error: string };

declare global {
  interface Window {
    EchomancerNative?: EchomancerNativeBridge;
    SonalitReaderNative?: { postMessage(command: "settings"): void };
  }
}

function base64UrlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export function hasNativeGoogleSignIn(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.EchomancerNative?.openSignIn === "function"
  );
}

export async function startNativeGoogleSignIn(
  callbackUrl: string
): Promise<NativeGoogleSignInResult> {
  if (!hasNativeGoogleSignIn()) {
    return { ok: false, error: NATIVE_SIGN_IN_START_ERROR };
  }

  try {
    const bridge = window.EchomancerNative;
    if (!bridge || typeof bridge.openSignIn !== "function") {
      return { ok: false, error: NATIVE_SIGN_IN_START_ERROR };
    }
    if (
      typeof crypto?.getRandomValues !== "function" ||
      typeof crypto?.subtle?.digest !== "function"
    ) {
      return { ok: false, error: NATIVE_SIGN_IN_START_ERROR };
    }

    const bytes = new Uint8Array(32);
    crypto.getRandomValues(bytes);
    const verifier = base64UrlEncode(bytes);
    const digest = await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(verifier)
    );
    const challenge = base64UrlEncode(new Uint8Array(digest));

    try {
      localStorage.setItem(
        APP_VERIFIER_STORAGE_KEY,
        JSON.stringify({ v: verifier, ts: Date.now() })
      );
    } catch {
      return { ok: false, error: NATIVE_SIGN_IN_START_ERROR };
    }

    const next = callbackUrl.startsWith("/") ? callbackUrl : "/dashboard/queue";
    const url =
      `${window.location.origin}/auth/app-start` +
      `?challenge=${encodeURIComponent(challenge)}` +
      `&next=${encodeURIComponent(next)}`;
    // Android WebView JavascriptInterface methods require the bridge receiver.
    // Detaching `openSignIn` and calling it bare throws TypeError.
    bridge.openSignIn(url);
    return { ok: true };
  } catch {
    return { ok: false, error: NATIVE_SIGN_IN_START_ERROR };
  }
}

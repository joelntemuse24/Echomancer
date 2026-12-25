/**
 * Capacitor WebView Google sign-in: PKCE verifier stays in this WebView,
 * Custom Tab runs Auth.js, and the one-time code returns through the app.
 */

export const APP_VERIFIER_STORAGE_KEY = "ec_app_verifier";

export type EchomancerNativeBridge = {
  openSignIn?: (url: string) => void;
};

declare global {
  interface Window {
    EchomancerNative?: EchomancerNativeBridge;
  }
}

function base64UrlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export function nativeOpenSignIn(): ((url: string) => void) | null {
  if (typeof window === "undefined") return null;
  const open = window.EchomancerNative?.openSignIn;
  return typeof open === "function" ? open : null;
}

export async function startNativeGoogleSignIn(callbackUrl: string): Promise<boolean> {
  const openSignIn = nativeOpenSignIn();
  if (!openSignIn) return false;

  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  const verifier = base64UrlEncode(bytes);
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(verifier)
  );
  const challenge = base64UrlEncode(new Uint8Array(digest));
  localStorage.setItem(
    APP_VERIFIER_STORAGE_KEY,
    JSON.stringify({ v: verifier, ts: Date.now() })
  );
  const next = callbackUrl.startsWith("/") ? callbackUrl : "/dashboard/queue";
  const url =
    `${window.location.origin}/auth/app-start` +
    `?challenge=${encodeURIComponent(challenge)}` +
    `&next=${encodeURIComponent(next)}`;
  openSignIn(url);
  return true;
}

export const ANDROID_COMPANION_ID = "xyz.echomancer.app";
export const ANDROID_COMPANION_CALLBACK = "https://sonalit.io/auth/companion/android-return";

export const COMPANION_CODE_TTL_MS = 120_000;

export function companionPlatform(clientId: string) {
  return clientId === ANDROID_COMPANION_ID ? "Android" : "Chrome and Edge";
}

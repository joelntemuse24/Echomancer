const origin = "https://sonalit.io";
const local = chrome.storage.local;
export const ready = local.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" });

function encode(bytes: Uint8Array) {
  return btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

let generation = 0;
let removing = false;
async function exchange(body: object, epoch: number, persist = true) {
  const response = await fetch(`${origin}/api/auth/companion/token`, {
    method: "POST", credentials: "omit", redirect: "error", cache: "no-store",
    headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  if (!response.ok) {
    if (persist && epoch === generation && response.status === 401) await local.remove("credentials");
    throw Error("Connect to Sonalit");
  }
  const { accessToken, refreshToken, expiresIn } = await response.json();
  if (!accessToken || !refreshToken || !(expiresIn > 0)) throw Error("Connect to Sonalit");
  if (epoch !== generation) throw Error("Connection changed");
  if (persist) await local.set({ credentials: { accessToken, refreshToken, expiry: Date.now() + expiresIn * 1000 } });
  return accessToken as string;
}

export async function connect() {
  await ready;
  if (removing) throw Error("Disconnecting");
  const epoch = generation;
  const state = encode(crypto.getRandomValues(new Uint8Array(32)));
  const verifier = encode(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  const clientId = chrome.runtime.id;
  const redirectUri = chrome.identity.getRedirectURL();
  const query = new URLSearchParams({ client_id: clientId, redirect_uri: redirectUri, state,
    code_challenge: encode(new Uint8Array(challenge)), code_challenge_method: "S256" });
  const result = await chrome.identity.launchWebAuthFlow({ interactive: true, url: `${origin}/auth/companion?${query}` });
  if (!result) throw Error("Not connected");
  const callback = new URL(result);
  const code = callback.searchParams.get("code");
  if (callback.origin + callback.pathname !== redirectUri || callback.username || callback.password || callback.hash ||
      callback.searchParams.get("state") !== state || !code) throw Error("Not connected");
  await exchange({ grantType: "authorization_code", clientId, redirectUri, state, code, verifier }, epoch);
}

// The service worker is the only writer. A simultaneous 401 joins rotation.
let rotation: Promise<string | null> | undefined;
export function token(rejected?: string): Promise<string | null> {
  const epoch = generation;
  if (removing) return Promise.resolve(null);
  return rotation ??= (async () => {
    await ready;
    const { credentials } = await local.get<{ credentials?: { expiry: number; accessToken: string; refreshToken: string } }>("credentials");
    if (!credentials) return null;
    if (credentials.expiry > Date.now() && credentials.accessToken !== rejected) return credentials.accessToken as string;
    return exchange({ grantType: "refresh_token", refreshToken: credentials.refreshToken }, epoch);
  })().finally(() => { if (generation === epoch) rotation = undefined; });
}

export async function disconnect() {
  removing = true;
  const epoch = ++generation;
  rotation = undefined;
  const { credentials } = await local.get<{ credentials?: { expiry: number; accessToken: string; refreshToken: string } }>("credentials");
  await local.remove("credentials");
  removing = false;
  if (!credentials) return false;
  let access = credentials.accessToken;
  if (credentials.expiry <= Date.now()) {
    access = await exchange({ grantType: "refresh_token", refreshToken: credentials.refreshToken }, epoch, false);
  }
  const result = await fetch(`${origin}/api/reader/connection`, {
    method: "DELETE", headers: { Authorization: `Bearer ${access}` }, credentials: "omit", redirect: "error",
  });
  return result.ok;
}

export async function request(path: string, method = "GET", body?: object, signal?: AbortSignal) {
  let rejected: string | undefined;
  for (;;) {
    const token = await chrome.runtime.sendMessage({ action: "token", rejected });
    if (!token || typeof token !== "string") throw Error("Connect to Sonalit");
    const response = await fetch(`https://sonalit.io/api/reader/${path}`, {
      method, signal, credentials: "omit", redirect: "error", cache: "no-store",
      headers: {
        Authorization: `Bearer ${token}`, "Content-Type": "application/json",
        ...(method === "POST" ? { "X-Reader-Delivery": "prefix" } : {}),
      },
      body: JSON.stringify(body),
    });
    if (response.ok) return response;
    if (response.status === 401) {
      if (rejected) throw Error("Connect to Sonalit");
      rejected = token;
      continue;
    }
    const detail = await response.json().catch(() => ({}));
    throw Error(detail.code === "PLAN_HOURS_EXHAUSTED" ? "Monthly hours exhausted" : detail.error || "Could not read. Try again.");
  }
}

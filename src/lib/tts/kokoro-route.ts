/**
 * Kokoro routing. The configured `*_URL` is the endpoint that voice already
 * uses (Modal, or the loopback server when `KOKORO_LOCAL=1`).
 *
 * `KOKORO_PRIMARY_URL` is tried first. A 429, a 5xx, a timeout, or a network
 * error spills to the configured URL. Unset, the primary is skipped and the
 * call is the one this process makes today.
 */

import { remoteCallRefusal, remoteFetch } from "@/lib/remote/http";
import { kokoroLocalEnabled } from "@/lib/tts/kokoro-local";
import { kokoroStreamsPerContainer } from "@/lib/tts/kokoro-pool";

export const KOKORO_PRIMARY_LANES_CEILING = 128;
export const KOKORO_PRIMARY_TIMEOUT_DEFAULT_MS = 120_000;

export type KokoroVoiceLabel = "Drew" | "Sowell" | "George" | "Heart";
export type KokoroRole = "primary" | "configured";

export type KokoroTarget = {
  url: string;
  token: string;
  role: KokoroRole;
};

export class KokoroRouteError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "KokoroRouteError";
  }
}

export function kokoroSpilloverEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.KOKORO_SPILLOVER?.trim().toLowerCase() ?? "";
  if (!raw) return true;
  return raw !== "0" && raw !== "false" && raw !== "off";
}

function absoluteOrigin(raw: string, name: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new KokoroRouteError(`${name} must be an absolute URL.`);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new KokoroRouteError(`${name} must be http or https.`);
  }
  if (url.pathname !== "/" && url.pathname !== "") {
    throw new KokoroRouteError(`${name} is the endpoint host, with no path.`);
  }
  return url.origin;
}

function loopbackBlocked(origin: string, env: NodeJS.ProcessEnv): boolean {
  if (env.WORKER !== "1" || kokoroLocalEnabled(env)) return false;
  const host = new URL(origin).hostname.toLowerCase();
  return host === "localhost" || host === "127.0.0.1" || host === "::1";
}

/** The primary origin, or null when the env is unset. A bad value throws. */
export function kokoroPrimaryOrigin(env: NodeJS.ProcessEnv = process.env): string | null {
  const raw = env.KOKORO_PRIMARY_URL?.trim() || "";
  if (!raw) return null;
  const origin = absoluteOrigin(raw, "KOKORO_PRIMARY_URL");
  if (loopbackBlocked(origin, env)) {
    throw new KokoroRouteError("Kokoro primary on the take-home VM is refused.");
  }
  return origin;
}

/**
 * Lanes the worker may open against the primary, or null to keep today's cap.
 * Set this with the primary URL. A solo book then fans out across Cloud Run
 * instead of the local five lanes or the Modal container count.
 */
export function kokoroPrimaryLanes(env: NodeJS.ProcessEnv = process.env): number | null {
  if (!env.KOKORO_PRIMARY_URL?.trim()) return null;
  const raw = env.KOKORO_PRIMARY_LANES?.trim();
  if (!raw) return null;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return null;
  return Math.max(1, Math.min(KOKORO_PRIMARY_LANES_CEILING, Math.floor(parsed)));
}

export function kokoroPrimaryTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.KOKORO_PRIMARY_TIMEOUT_MS?.trim();
  const parsed = raw ? Number(raw) : KOKORO_PRIMARY_TIMEOUT_DEFAULT_MS;
  const n = Number.isFinite(parsed) ? Math.floor(parsed) : KOKORO_PRIMARY_TIMEOUT_DEFAULT_MS;
  return Math.max(1_000, Math.min(300_000, n));
}

/**
 * Stream count for `planKokoroBookLanes`. A primary lane budget is a flat
 * pool of calls, the same shape as the local server, so the per-container
 * audio cap does not shrink it. Unset primary lanes keep the Modal plan.
 */
export function kokoroPlannerStreams(env: NodeJS.ProcessEnv = process.env): number {
  if (kokoroLocalEnabled(env) || kokoroPrimaryLanes(env) != null) return 0;
  return kokoroStreamsPerContainer(env);
}

export function kokoroTargets(
  configuredUrl: string,
  configuredToken: string,
  env: NodeJS.ProcessEnv = process.env
): KokoroTarget[] {
  const configured: KokoroTarget = {
    url: configuredUrl,
    token: configuredToken,
    role: "configured",
  };
  const primary = kokoroPrimaryOrigin(env);
  if (!primary) return [configured];
  const token = env.KOKORO_PRIMARY_TOKEN?.trim() || configuredToken;
  const first: KokoroTarget = { url: primary, token, role: "primary" };
  if (!kokoroSpilloverEnabled(env) || primary === configuredUrl) return [first];
  return [first, configured];
}

export type KokoroPost = (opts: {
  url: string;
  token: string;
  body: string;
  signal?: AbortSignal;
  jobId?: string;
  section: string;
}) => Promise<Response>;

export type KokoroAttempt = {
  attempt: number;
  status: number;
  headerMs: number;
  role: KokoroRole;
};

function defaultPost(opts: Parameters<KokoroPost>[0]): Promise<Response> {
  return remoteFetch({
    provider: "kokoro",
    jobId: opts.jobId,
    section: opts.section,
    estCostUsd: 0.01,
    url: opts.url,
    init: {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "audio/wav",
        authorization: `Bearer ${opts.token}`,
      },
      body: opts.body,
      signal: opts.signal,
    },
  });
}

function spillableStatus(status: number): boolean {
  return status === 429 || status >= 500;
}

function withTimeout(caller: AbortSignal | undefined, ms: number): AbortSignal | undefined {
  if (ms <= 0) return caller;
  const timer = AbortSignal.timeout(ms);
  if (!caller) return timer;
  return AbortSignal.any([caller, timer]);
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return "endpoint";
  }
}

/**
 * One section POST. Four tries on a 429, then the next target. A 4xx other
 * than 429 fails on the host that returned it.
 */
export async function fetchKokoroSection(opts: {
  label: KokoroVoiceLabel;
  configuredUrl: string;
  configuredToken: string;
  body: string;
  jobId?: string;
  section: string;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
  post?: KokoroPost;
  sleep?: (ms: number) => Promise<void>;
  onResponse?: (info: KokoroAttempt) => void;
}): Promise<{ response: Response; attempt: number; headerMs: number }> {
  const env = opts.env ?? process.env;
  const targets = kokoroTargets(opts.configuredUrl, opts.configuredToken, env);
  const post = opts.post ?? defaultPost;
  const sleep = opts.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
  let lastBody = "";

  for (const [index, target] of targets.entries()) {
    const lastTarget = index === targets.length - 1;
    const timeoutMs = target.role === "primary" ? kokoroPrimaryTimeoutMs(env) : 0;
    for (let attempt = 0; attempt < 4; attempt++) {
      if (opts.signal?.aborted) {
        throw new DOMException("The operation was aborted.", "AbortError");
      }
      const sent = Date.now();
      let res: Response;
      try {
        res = await post({
          url: target.url,
          token: target.token,
          body: opts.body,
          jobId: opts.jobId,
          section: opts.section,
          signal: withTimeout(opts.signal, timeoutMs),
        });
      } catch (err) {
        if (opts.signal?.aborted || remoteCallRefusal(err)) throw err;
        if (lastTarget) throw err;
        console.info(
          `[kokoro] ${opts.label} primary unreachable; spilling to the configured endpoint`
        );
        break;
      }
      const headerMs = Date.now() - sent;
      opts.onResponse?.({ attempt, status: res.status, headerMs, role: target.role });
      if (res.status === 429 && attempt < 3) {
        await sleep(40);
        continue;
      }
      if (res.ok) return { response: res, attempt, headerMs };
      lastBody = await res.text().catch(() => "");
      if (spillableStatus(res.status) && !lastTarget) {
        console.info(
          `[kokoro] ${opts.label} ${res.status} from ${hostOf(target.url)}; spilling to the configured endpoint`
        );
        break;
      }
      throw new Error(`${opts.label} TTS ${res.status}: ${lastBody.slice(0, 300)}`);
    }
  }
  throw new Error(`${opts.label} TTS 429: ${lastBody}`);
}

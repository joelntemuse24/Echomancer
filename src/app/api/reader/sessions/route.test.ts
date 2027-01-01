import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { computePkceChallenge } from "@/lib/auth/app-handoff";
import { exchangeCode, issueCode } from "@/lib/auth/companion";
import { audioHoursForChars, CHARS_PER_AUDIO_HOUR, PLANS } from "@/lib/billing/plans";
import { monthlyUsage } from "@/lib/billing/store";
import { recordTakehomeUsage } from "@/lib/billing/usage";
import { execute, query } from "@/lib/turso";
import { buildRequest, fakeMp3, resetDatabase, routeParams, SIGNED_IN_A, SIGNED_IN_B } from "@/test/harness";
import { POST } from "./route";
import { DELETE } from "./[id]/route";
import { POST as seek } from "./[id]/seek/route";

const path = "/api/reader/sessions";
const userId = SIGNED_IN_A;
const clientId = "a".repeat(32);
const verifier = "x".repeat(43);
const binding = { clientId, redirectUri: `https://${clientId}.chromiumapp.org/`, state: "s".repeat(43) };
const audio = fakeMp3();
const response = (bytes = audio) => new Response(Uint8Array.from(bytes), {
  headers: { "content-type": "audio/mpeg", "x-audio-duration-seconds": "1.5" },
});
const worker = vi.fn<typeof fetch>();
let headers: { authorization: string };
async function connect(owner: string) {
  const code = await issueCode({ ...binding, userId: owner, challenge: computePkceChallenge(verifier) });
  const tokens = await exchangeCode({ ...binding, code, verifier });
  return { authorization: `Bearer ${tokens!.accessToken}` };
}
async function start(text = "Hello", idempotencyKey = randomUUID()) {
  return POST(await buildRequest(path, { headers, body: { idempotencyKey, text } }));
}
async function next(id: string, auth = headers) {
  return seek(await buildRequest(`${path}/${id}/seek`, {
    headers: auth, body: { text: "World.", start: 6, sentenceIndex: 1 },
  }), routeParams({ id }));
}
async function stop(id: string, auth = headers) {
  return DELETE(await buildRequest(`${path}/${id}`, { method: "DELETE", headers: auth }), routeParams({ id }));
}
function sessionId(raw: string) {
  return JSON.parse(raw.split("\r\n\r\n")[1]!.split("\r\n")[0]!).sessionId as string;
}

beforeEach(async () => {
  await resetDatabase();
  vi.stubEnv("COMPANION_EXTENSION_IDS", clientId);
  vi.stubEnv("WORKER_URL", "https://worker.example");
  vi.stubEnv("WORKER_SECRET", "worker-test");
  for (const voice of ["DREW", "HEART"]) {
    vi.stubEnv(`${voice}_ENABLED`, "1");
    vi.stubEnv(`${voice}_URL`, "https://speech.example");
    vi.stubEnv(`${voice}_TOKEN`, "test");
  }
  await execute("INSERT INTO users (id, google_sub) VALUES (?, 'a'), (?, 'b')", [userId, SIGNED_IN_B]);
  headers = await connect(userId);
  vi.stubGlobal("fetch", worker.mockReset().mockImplementation(async () => response()));
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

it("streams a single word, replays bytes without charging, and pins the voice until the next read", async () => {
  const key = randomUUID();
  const result = await start("Hello", key);
  expect(result.headers.get("cache-control")).toContain("no-store");
  expect(result.headers.get("content-type")).toMatch(/^multipart\/mixed; boundary=/);
  const raw = Buffer.from(await result.arrayBuffer());
  expect(raw.includes(audio)).toBe(true);
  const id = sessionId(raw.toString());
  expect(raw.toString()).toContain('"type":"completed"');
  expect(await (await start("Hello", key)).text()).toContain('"type":"audio"');
  expect(worker).toHaveBeenCalledTimes(1);
  await execute("UPDATE users SET reading_voice_id = 'heart' WHERE id = ?", [userId]);
  const second = await (await next(id)).text();
  expect(second).toContain('"start":6,"end":12');
  expect(second).toContain('"voice":"Drew"');
  expect((await monthlyUsage(userId)).hours).toBe(audioHoursForChars(11));
  expect(await (await start()).text()).toContain('"voice":"Esther"');
  expect((await next(id)).status).toBe(409);
  expect(JSON.stringify(await query("SELECT * FROM reader_sessions"))).not.toContain("Hello");
});

it("denies cookie requests, foreign sessions and stopped reads", async () => {
  expect((await POST(await buildRequest(path, { userId, body: {} }))).status).toBe(401);
  const id = sessionId(await (await start()).text());
  const other = await connect(SIGNED_IN_B);
  expect((await next(id, other)).status).toBe(404);
  expect((await stop(id, other)).status).toBe(404);
  expect((await stop(id)).status).toBe(204);
  expect((await next(id)).status).toBe(409);
  expect(worker).toHaveBeenCalledTimes(1);
});

it("does not charge failed speech, leak provider errors or spend beyond the remaining quota", async () => {
  const key = randomUUID();
  worker.mockResolvedValueOnce(response(Buffer.alloc(4096))).mockRejectedValueOnce(new Error("private text"));
  expect(await (await start("Hello", key)).text()).toContain('"type":"failed"');
  expect(await (await start("Hello", key)).text()).not.toContain("private text");
  expect(await monthlyUsage(userId)).toEqual({ hours: 0 });
  await recordTakehomeUsage({ userId, jobId: "book", charsProcessed: PLANS.standard.monthlyHours! * CHARS_PER_AUDIO_HOUR - 5 });
  const id = sessionId(await (await start("Hello", key)).text());
  expect(await (await next(id)).text()).toContain("PLAN_HOURS_EXHAUSTED");
  expect(worker).toHaveBeenCalledTimes(3);
});

it("flushes metadata before worker audio and aborts synthesis on stop", async () => {
  let signal: AbortSignal | undefined;
  worker.mockImplementationOnce((_, init) => new Promise((_, reject) => {
    signal = init?.signal ?? undefined;
    signal?.addEventListener("abort", () => reject(signal?.reason));
  }));
  const result = await start();
  const reader = result.body!.getReader();
  let data = "";
  const decoder = new TextDecoder();
  while (!data.includes('"sessionId"')) data += decoder.decode((await reader.read()).value);
  await vi.waitFor(() => expect(signal).toBeDefined());
  await stop(sessionId(data));
  let chunk = await reader.read();
  while (!chunk.done) { data += decoder.decode(chunk.value); chunk = await reader.read(); }
  expect(signal?.aborted).toBe(true);
  expect(data).toContain('"type":"cancelled"');
  expect(await monthlyUsage(userId)).toEqual({ hours: 0 });
});

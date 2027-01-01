import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { computePkceChallenge } from "@/lib/auth/app-handoff";
import { exchangeCode, issueCode, listCompanions, revokeCompanion } from "@/lib/auth/companion";
import { audioHoursForChars, CHARS_PER_AUDIO_HOUR, PLANS } from "@/lib/billing/plans";
import { monthlyUsage } from "@/lib/billing/store";
import { recordTakehomeUsage } from "@/lib/billing/usage";
import { JOB_POLL_FIRST_AUDIO_MS } from "@/lib/player/poll-schedule";
import * as store from "@/lib/reader/session-store";
import * as turso from "@/lib/turso";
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
let headers: { authorization: string; "X-Reader-Delivery"?: string };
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
  headers = { ...await connect(userId), "X-Reader-Delivery": "prefix" };
  vi.stubGlobal("fetch", worker.mockReset().mockImplementation(async () => response()));
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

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


it("retries a lost opening sentence via seek at its offset after leading whitespace", async () => {
  const selection = "  \n Hello.";
  const text = selection.trimStart();
  const start = selection.length - text.length;
  const lost = await POST(await buildRequest(path, { headers, body: { idempotencyKey: randomUUID(), start, text } }));
  const reader = lost.body!.getReader();
  let metadata = "";
  while (!metadata.includes('"sessionId"')) metadata += new TextDecoder().decode((await reader.read()).value);
  const id = sessionId(metadata);
  await vi.waitFor(async () => expect(await query("SELECT session_id FROM reader_retries")).toEqual([{ session_id: id }]));
  await reader.cancel();
  const replay = await seek(await buildRequest(`${path}/${id}/seek`, {
    headers, body: { sentenceIndex: 0, start, text },
  }), routeParams({ id }));
  const raw = Buffer.from(await replay.arrayBuffer());
  expect(raw.includes(audio)).toBe(true);
  expect(raw.toString()).toContain('"start":4,"end":10');
  expect(raw.toString()).toContain('"type":"completed"');
  expect(worker).toHaveBeenCalledTimes(1);
  expect((await monthlyUsage(userId)).hours).toBe(audioHoursForChars(text.length));
});

it("replays a lost partial response on a fresh instance at the original UTF-16 offsets", async () => {
  await recordTakehomeUsage({ userId, jobId: "book", charsProcessed: PLANS.standard.monthlyHours! * CHARS_PER_AUDIO_HOUR - 6 });
  const body = { idempotencyKey: randomUUID(), start: 41, text: "Hello\u{1F600} world" };
  const lost = await POST(await buildRequest(path, { headers, body }));
  await vi.waitFor(async () => expect(await query("SELECT chars FROM reader_retries")).toEqual([{ chars: 5 }]));
  await lost.body!.cancel();
  expect(JSON.parse(String(worker.mock.calls[0]![1]!.body)).text).toBe("Hello");

  // Fresh route/module state, sharing only the harness's in-memory database.
  vi.resetModules();
  vi.doMock("@/lib/turso", () => turso);
  try {
    const fresh = await vi.importActual<{ POST: typeof POST }>("./route");
    const replay = await fresh.POST(await buildRequest(path, { headers, body }));
    const raw = Buffer.from(await replay.arrayBuffer());
    expect(raw.includes(audio)).toBe(true);
    expect(raw.toString()).toContain('"start":41,"end":46');
    expect(raw.indexOf("PLAN_HOURS_EXHAUSTED")).toBeGreaterThan(raw.indexOf(audio));
    expect(raw.toString()).not.toContain('"type":"completed"');
    const changed = await fresh.POST(await buildRequest(path, { headers, body: { ...body, text: "Hello different" } }));
    expect(await changed.text()).toContain("ALREADY_GENERATED");
  } finally { vi.doUnmock("@/lib/turso"); }
  expect(worker).toHaveBeenCalledTimes(1);
  expect(await query("SELECT chars_processed FROM usage_logs WHERE action = 'reader_generated'")).toEqual([{ chars_processed: 5 }]);
});

it("does not trust expired audio without a receipt from the original charge", async () => {
  const key = randomUUID();
  await (await start("Hello", key)).text();
  await execute("UPDATE reader_retries SET expires_at = 0");
  await execute("DELETE FROM reader_range_receipts");
  expect(await (await start("Hello", key)).text()).toContain("ALREADY_GENERATED");
  await store.sweepReaderRetries();
  expect(await query("SELECT * FROM reader_retries")).toHaveLength(0);
  expect(worker).toHaveBeenCalledTimes(1);
});

it.each(["stop", "revoke"])("fences a remote %s at the last instant before commit", async (operation) => {
  const commit = store.commitAudio;
  vi.spyOn(store, "commitAudio").mockImplementationOnce(async (...args) => {
    await execute(operation === "stop" ? "UPDATE reader_sessions SET stopped = 1" : "DELETE FROM companion_families");
    return commit(...args);
  });
  expect(await (await start()).text()).toContain('"type":"cancelled"');
  expect(worker).toHaveBeenCalledTimes(1);
  expect(await query("SELECT * FROM reader_retries")).toHaveLength(0);
  expect(await query("SELECT * FROM usage_logs")).toHaveLength(0);
});

it("rolls the charge back if the private copy cannot be written", async () => {
  const id = sessionId(await (await start()).text());
  await execute(`CREATE TRIGGER fail_copy BEFORE INSERT ON reader_retries BEGIN SELECT RAISE(ABORT, 'full'); END`);
  expect(await (await next(id)).text()).toContain('"type":"failed"');
  expect((await monthlyUsage(userId)).hours).toBe(audioHoursForChars(5));
  expect(await query("SELECT * FROM usage_logs WHERE action = 'reader_reserved'")).toHaveLength(0);
});

it("checks again after reservation and before dispatch", async () => {
  const find = store.findSession;
  vi.spyOn(store, "findSession").mockImplementationOnce(async (...args) => {
    await execute("DELETE FROM companion_families");
    return find(...args);
  });
  expect(await (await start()).text()).toContain('"type":"cancelled"');
  expect(worker).not.toHaveBeenCalled();
  expect(await query("SELECT * FROM usage_logs")).toHaveLength(0);
});

it.each(["replace", "disconnect", "remote revoke"])("aborts outstanding work on %s", async (operation) => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  let notify!: (signal: AbortSignal) => void;
  const dispatched = new Promise<AbortSignal>((resolve) => { notify = resolve; });
  worker.mockImplementationOnce((_, init) => new Promise((_, reject) => {
    const signal = init!.signal!;
    signal.addEventListener("abort", () => reject(signal.reason));
    notify(signal);
  }));
  const pending = await start();
  const signal = await dispatched;
  if (operation === "replace") {
    expect(await (await start("New")).text()).toContain('"type":"completed"');
  } else if (operation === "disconnect") {
    await revokeCompanion(userId, (await listCompanions(userId))[0]!.familyId);
  } else {
    await execute("DELETE FROM companion_families");
    await vi.advanceTimersByTimeAsync(JOB_POLL_FIRST_AUDIO_MS);
  }
  expect(signal.aborted).toBe(true);
  expect(await pending.text()).toContain('"type":"cancelled"');
  expect((await monthlyUsage(userId)).hours).toBe(audioHoursForChars(operation === "replace" ? 3 : 0));
});

it("fails closed on seek when the counter is unavailable", async () => {
  const id = sessionId(await (await start()).text());
  await execute("DROP TABLE rate_limits");
  expect((await next(id)).status).toBe(429);
  expect(worker).toHaveBeenCalledTimes(1);
});


function prefix(end: string, bytes = audio) {
  const result = response(bytes);
  result.headers.set("x-reader-source-end", end);
  return result;
}

function audioEvents(raw: string) {
  return raw.split("\r\n").filter(line => line.startsWith('{"type":"audio"')).map(line => JSON.parse(line));
}

it("flushes a measured prefix while the suffix is held and replays both in source order", async () => {
  const id = sessionId(await (await start()).text());
  const second = Buffer.from(audio);
  second[second.length - 1] = second[second.length - 1]! ^ 1;
  let resolve!: (res: Response) => void;
  const pending = new Promise<Response>(done => { resolve = done; });
  worker.mockResolvedValueOnce(prefix("3")).mockImplementationOnce(() => pending);
  const reader = (await next(id)).body!.getReader();
  let raw = "";
  while (!raw.includes(audio.toString())) {
    const chunk = await reader.read();
    if (chunk.done) throw new Error("No opening audio");
    raw += Buffer.from(chunk.value).toString();
  }
  expect(audioEvents(raw)).toMatchObject([{ sentenceIndex: 1, sequence: 1, start: 6, end: 9, more: true }]);
  expect(await monthlyUsage(userId)).toEqual({ hours: audioHoursForChars(8), reservedHours: audioHoursForChars(3) });
  expect(await (await next(id)).text()).toContain("IN_PROGRESS");
  resolve(prefix("3", second));
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    raw += Buffer.from(chunk.value).toString();
  }
  expect(raw).toContain('"type":"completed"');
  expect(audioEvents(raw)[1]).toMatchObject({ sentenceIndex: 1, sequence: 2, start: 9, end: 12, more: false });
  expect(worker.mock.calls.map(([, init]) => JSON.parse(String(init!.body)).text)).toEqual(["Hello", "World.", "ld."]);
  for (const [, init] of worker.mock.calls) expect(new Headers(init!.headers).get("X-Reader-Delivery")).toBe("prefix");
  const replay = Buffer.from(await (await next(id)).arrayBuffer());
  expect(replay.indexOf(audio)).toBeGreaterThan(0);
  expect(replay.indexOf(second)).toBeGreaterThan(replay.indexOf(audio));
  expect(audioEvents(replay.toString())).toEqual(audioEvents(raw));
  expect(await monthlyUsage(userId)).toEqual({ hours: audioHoursForChars(11) });
  expect(worker).toHaveBeenCalledTimes(3);
  expect(await query("SELECT source_offset, chars, duration_seconds FROM reader_prefix_retries ORDER BY source_offset"))
    .toEqual([0, 3].map(source_offset => ({ source_offset, chars: 3, duration_seconds: 1.5 })));
  await stop(id);
  expect(await query("SELECT * FROM reader_prefix_retries")).toHaveLength(0);
});

it("keeps only the audible prefix on failure and resumes the untouched UTF-16 suffix once", async () => {
  const key = randomUUID();
  const text = "A\u{1F600} next word";
  worker.mockResolvedValueOnce(prefix("4")).mockRejectedValueOnce(new Error("interrupted"));
  const failed = await (await start(text, key)).text();
  expect(failed).toContain('"type":"failed"');
  expect(audioEvents(failed)).toMatchObject([{ start: 0, end: 4, more: true }]);
  expect(await monthlyUsage(userId)).toEqual({ hours: audioHoursForChars(4) });
  expect(await (await start("different", key)).text()).toContain("ALREADY_GENERATED");
  worker.mockResolvedValueOnce(prefix("5"));
  const recovered = await (await start(text, key)).text();
  expect(audioEvents(recovered)).toMatchObject([
    { start: 0, end: 4, more: true }, { start: 4, end: 9, more: true }, { start: 9, end: 13, more: false },
  ]);
  expect(recovered).toContain('"type":"completed"');
  expect(audioEvents(await (await start(text, key)).text())).toEqual(audioEvents(recovered));
  expect(worker.mock.calls.map(([, init]) => JSON.parse(String(init!.body)).text)).toEqual([text, "next word", "next word", "word"]);
  expect(await monthlyUsage(userId)).toEqual({ hours: audioHoursForChars(text.length) });
});

it("cancels the suffix on disconnect without discarding the prefix charge", async () => {
  let notify!: () => void;
  const started = new Promise<void>(done => { notify = done; });
  worker.mockResolvedValueOnce(prefix("2")).mockImplementationOnce((_, init) => new Promise((_, reject) => {
    init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason));
    notify();
  }));
  const key = randomUUID();
  const result = await start("Hello", key);
  await started;
  await execute("UPDATE reader_prefix_retries SET expires_at = 0");
  await store.sweepReaderRetries();
  expect(await query("SELECT source_offset FROM reader_prefix_retries")).toEqual([{ source_offset: 0 }]);
  await result.body!.cancel();
  await vi.waitFor(async () => expect(await monthlyUsage(userId)).toEqual({ hours: audioHoursForChars(2) }));
  expect(audioEvents(await (await start("Hello", key)).text())).toMatchObject([{ end: 2, more: true }, { end: 5, more: false }]);
  expect(worker).toHaveBeenCalledTimes(3);
});

it("reports quota only after the last admitted prefix, including on retry", async () => {
  await recordTakehomeUsage({ userId, jobId: "book", charsProcessed: PLANS.standard.monthlyHours! * CHARS_PER_AUDIO_HOUR - 4 });
  const key = randomUUID();
  worker.mockResolvedValueOnce(prefix("2"));
  for (let i = 0; i < 2; i++) {
    const raw = await (await start("Hello", key)).text();
    expect(audioEvents(raw)).toMatchObject([{ end: 2, more: true }, { end: 4, more: false }]);
    expect(raw.indexOf("quota_reached")).toBeGreaterThan(raw.lastIndexOf(audio.toString()));
    expect(raw).not.toContain('"type":"completed"');
  }
  expect(worker).toHaveBeenCalledTimes(2);
});

it.each(["0", "-1", "1.5", "2", "6", "1e0", ""])("rejects invalid prefix count %s without charging", async end => {
  worker.mockResolvedValueOnce(prefix(end));
  const raw = await (await start("A\u{1F600} B")).text();
  expect(raw).toContain('"type":"failed"');
  expect(audioEvents(raw)).toHaveLength(0);
  expect(await monthlyUsage(userId)).toEqual({ hours: 0 });
});

it("marks a replayed prefix final if the released suffix no longer fits", async () => {
  const key = randomUUID();
  worker.mockResolvedValueOnce(prefix("2")).mockRejectedValueOnce(new Error("interrupted"));
  expect(await (await start("Hello", key)).text()).toContain('"type":"failed"');
  await recordTakehomeUsage({ userId, jobId: "book", charsProcessed: PLANS.standard.monthlyHours! * CHARS_PER_AUDIO_HOUR - 2 });
  const raw = await (await start("Hello", key)).text();
  expect(audioEvents(raw)).toMatchObject([{ start: 0, end: 2, more: false }]);
  expect(raw).toContain("quota_reached");
  expect(worker).toHaveBeenCalledTimes(2);
});

it("keeps legacy POST and seek single-part, even on a retry of an opted-in request", async () => {
  const legacy = { authorization: headers.authorization };
  const key = randomUUID();
  const post = () => postWithHeaders(legacy, key);
  const raw = await (await post()).text();
  expect(audioEvents(raw)).toMatchObject([{ more: false, end: 5 }]);
  expect(audioEvents(raw)[0]).not.toHaveProperty("resumeToken");
  expect(audioEvents(await (await next(sessionId(raw), legacy)).text())).toMatchObject([{ more: false, end: 12 }]);
  for (const [, init] of worker.mock.calls) expect(new Headers(init!.headers).has("x-reader-delivery")).toBe(false);
  worker.mockResolvedValueOnce(prefix("2"));
  const unexpected = await (await postWithHeaders(legacy, randomUUID())).text();
  expect(audioEvents(unexpected)).toHaveLength(0);
  expect(unexpected).toContain('"type":"failed"');
  const multipartKey = randomUUID();
  worker.mockResolvedValueOnce(prefix("2"));
  expect(audioEvents(await (await start("Hello", multipartKey)).text())).toHaveLength(2);
  expect(audioEvents(await (await postWithHeaders(legacy, multipartKey)).text())).toHaveLength(0);
  expect(worker).toHaveBeenCalledTimes(5);
});

async function postWithHeaders(auth: typeof headers, idempotencyKey: string) {
  return POST(await buildRequest(path, { headers: auth, body: { text: "Hello", idempotencyKey } }));
}

async function interruptedRead() {
  const body = { start: 17, text: "A\u{1F600} next word", sentenceIndex: 0 };
  worker.mockResolvedValueOnce(prefix("4")).mockResolvedValueOnce(prefix("5")).mockRejectedValueOnce(new Error("lost"));
  const raw = await (await POST(await buildRequest(path, { headers, body: { ...body, idempotencyKey: randomUUID() } }))).text();
  const id = sessionId(raw);
  const events = audioEvents(raw);
  expect(events).toMatchObject([{ more: true, end: 21, resumeToken: expect.any(String) },
    { more: true, end: 26, resumeToken: expect.any(String) }]);
  await execute("UPDATE reader_prefix_retries SET expires_at = 0");
  await store.sweepReaderRetries();
  expect(await query("SELECT * FROM reader_prefix_retries")).toHaveLength(0);
  const resume = async (overrides: Record<string, unknown> = {}, auth = headers) =>
    seek(await buildRequest(`${path}/${id}/seek`, { headers: auth,
      body: { ...body, resumeOffset: 9, resumeToken: events[1].resumeToken, ...overrides },
    }), routeParams({ id }));
  return { resume, events };
}

it("resumes after swept prefixes using the original UTF-16 text and proof, charging only the missing suffix", async () => {
  const { resume } = await interruptedRead();
  for (let i = 0; i < 2; i++) {
    const raw = await (await resume()).text();
    expect(audioEvents(raw)).toMatchObject([{ start: 26, end: 30, more: false, sequence: 2 }]);
    expect(raw).toContain('"type":"completed"');
  }
  expect(worker).toHaveBeenCalledTimes(4);
  expect(JSON.parse(String(worker.mock.calls[3]![1]!.body)).text).toBe("word");
  expect(await monthlyUsage(userId)).toEqual({ hours: audioHoursForChars(13) });
});

it("rejects mismatched proofs and missing committed ranges before claiming a suffix", async () => {
  const { resume, events } = await interruptedRead();
  for (const resumeOffset of [undefined, 0, -1, 2, 4, 8, 9.5, 10, 13, 14]) {
    expect((await resume({ resumeOffset })).status).toBe(400);
  }
  for (const overrides of [{ resumeToken: undefined }, { resumeToken: events[0].resumeToken },
    { resumeToken: events[1].resumeToken + "x" }, { start: 18 }, { sentenceIndex: 1 }, { text: "different content" }]) {
    expect((await resume(overrides)).status).toBe(400);
  }
  expect((await resume({}, { authorization: headers.authorization })).status).toBe(400);
  expect((await resume({}, { ...headers, ...await connect(userId) })).status).toBe(404);
  await execute("DELETE FROM usage_logs WHERE chars_processed = 4 AND action = 'reader_generated'");
  expect((await resume()).status).toBe(400);
  expect(worker).toHaveBeenCalledTimes(3);
  expect(await query("SELECT id FROM usage_logs WHERE action = 'reader_reserved'")).toHaveLength(0);
});

it.each([0, 2])("limits a proven resume to the remaining %i source units", async remaining => {
  const { resume } = await interruptedRead();
  await recordTakehomeUsage({ userId, jobId: "book", charsProcessed: PLANS.standard.monthlyHours! * CHARS_PER_AUDIO_HOUR - 9 - remaining });
  const raw = await (await resume()).text();
  expect(raw).toContain('"type":"quota_reached"');
  expect(audioEvents(raw)).toMatchObject(remaining ? [{ start: 26, end: 28, more: false }] : []);
  expect(worker).toHaveBeenCalledTimes(remaining ? 4 : 3);
});

it("keeps the signed original admission even when more hours become available", async () => {
  await recordTakehomeUsage({ userId, jobId: "book", charsProcessed: PLANS.standard.monthlyHours! * CHARS_PER_AUDIO_HOUR - 11 });
  const { resume } = await interruptedRead();
  await execute("UPDATE users SET plan_id = 'premium', plan_renews_at = unixepoch() + 3600 WHERE id = ?", [userId]);
  const raw = await (await resume()).text();
  expect(audioEvents(raw)).toMatchObject([{ start: 26, end: 28, more: false }]);
  expect(raw).toContain('"type":"quota_reached"');
  expect(JSON.parse(String(worker.mock.calls[3]![1]!.body)).text).toBe("wo");
});

async function expireAudio() {
  await execute("UPDATE reader_retries SET expires_at = 0");
  await execute("UPDATE reader_prefix_retries SET expires_at = 0");
  await store.sweepReaderRetries();
  expect(await query("SELECT * FROM reader_retries")).toHaveLength(0);
  expect(await query("SELECT * FROM reader_prefix_retries")).toHaveLength(0);
}

it("repairs an opening lost before metadata without extending audio retention or changing its charge", async () => {
  const key = randomUUID();
  const lost = await start("Hello", key);
  await vi.waitFor(async () => expect(await query("SELECT chars FROM reader_range_receipts")).toEqual([{ chars: 5 }]));
  await lost.body!.cancel();
  const ledger = await query("SELECT * FROM usage_logs");
  await expireAudio();
  expect(await (await start("Hallo", key)).text()).toContain("ALREADY_GENERATED");
  const moved = await POST(await buildRequest(path, { headers, body: { idempotencyKey: key, start: 1, text: "Hello" } }));
  expect(await moved.text()).toContain("ALREADY_GENERATED");
  expect(worker).toHaveBeenCalledTimes(1);
  expect(audioEvents(await (await start("Hello", key)).text())).toMatchObject([{ start: 0, end: 5, more: false }]);
  expect(worker).toHaveBeenCalledTimes(2);
  expect(await query("SELECT * FROM usage_logs")).toEqual(ledger);
  expect(await query("SELECT * FROM reader_retries")).toHaveLength(0);
  expect(JSON.stringify(await query("SELECT * FROM reader_range_receipts"))).not.toContain("Hello");
});

it("repairs a missing paid suffix from the previous proof at quota without repeating the buffered head", async () => {
  await recordTakehomeUsage({ userId, jobId: "book", charsProcessed: PLANS.standard.monthlyHours! * CHARS_PER_AUDIO_HOUR - 4 });
  worker.mockResolvedValueOnce(prefix("2"));
  const raw = await (await start("Hello")).text();
  const id = sessionId(raw);
  const { resumeToken } = audioEvents(raw)[0];
  await expireAudio();
  const ledger = await query("SELECT * FROM usage_logs");
  const result = await seek(await buildRequest(`${path}/${id}/seek`, {
    headers, body: { sentenceIndex: 0, text: "Hello", resumeOffset: 2, resumeToken },
  }), routeParams({ id }));
  const repaired = await result.text();
  expect(audioEvents(repaired)).toMatchObject([{ start: 2, end: 4, sequence: 1, more: false }]);
  expect(repaired).toContain("quota_reached");
  expect(worker).toHaveBeenCalledTimes(3);
  const init = worker.mock.calls[2]![1]!;
  expect(JSON.parse(String(init.body)).text).toBe("ll");
  expect(new Headers(init.headers).has("X-Reader-Delivery")).toBe(false);
  expect(await query("SELECT * FROM usage_logs")).toEqual(ledger);
  expect(await query("SELECT * FROM reader_prefix_retries")).toHaveLength(0);
});

it("serializes concurrent repairs and aborts on stop without changing billed usage", async () => {
  const key = randomUUID();
  const id = sessionId(await (await start("Hello", key)).text());
  await expireAudio();
  let notify!: (signal: AbortSignal) => void;
  const started = new Promise<AbortSignal>(resolve => { notify = resolve; });
  worker.mockImplementationOnce((_, init) => new Promise((_, reject) => {
    const signal = init!.signal!;
    signal.addEventListener("abort", () => reject(signal.reason));
    notify(signal);
  }));
  const repair = await start("Hello", key);
  const signal = await started;
  expect(await (await start("Hello", key)).text()).toContain("IN_PROGRESS");
  expect(worker).toHaveBeenCalledTimes(2);
  await stop(id);
  expect(signal.aborted).toBe(true);
  expect(await repair.text()).toContain('"type":"cancelled"');
  expect(await query("SELECT * FROM reader_range_receipts")).toHaveLength(0);
  expect(await monthlyUsage(userId)).toEqual({ hours: audioHoursForChars(5) });
});

it("does not synthesize with tampered admission or a failed repair limiter", async () => {
  const key = randomUUID();
  await (await start("Hello", key)).text();
  await expireAudio();
  await execute("UPDATE reader_range_receipts SET admitted = 4");
  expect(await (await start("Hello", key)).text()).toContain("ALREADY_GENERATED");
  await execute("UPDATE reader_range_receipts SET admitted = 5");
  await execute(`CREATE TRIGGER reject_repair BEFORE INSERT ON rate_limits WHEN NEW.key LIKE 'reader-repair:%'
    BEGIN SELECT RAISE(ABORT, 'unavailable'); END`);
  expect(await (await start("Hello", key)).text()).toContain("RATE_LIMITED");
  expect(worker).toHaveBeenCalledTimes(1);
  expect(await query("SELECT repair_token FROM reader_range_receipts")).toEqual([{ repair_token: null }]);
});

it("rolls back both charge and audio when the receipt write fails", async () => {
  const id = sessionId(await (await start()).text());
  await execute(`CREATE TRIGGER reject_receipt BEFORE INSERT ON reader_range_receipts BEGIN SELECT RAISE(ABORT, 'failed'); END`);
  worker.mockResolvedValueOnce(prefix("3"));
  expect(await (await next(id)).text()).toContain('"type":"failed"');
  expect(await query("SELECT * FROM reader_prefix_retries")).toHaveLength(0);
  expect(await monthlyUsage(userId)).toEqual({ hours: audioHoursForChars(5) });
});

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveReadingVoice } from "@/lib/reader/voice";
import { execute } from "@/lib/turso";
import { insertClonedVoice } from "@/lib/turso/cloned-voices";
import { resetSchemaMigrationCache } from "@/lib/tts/schema-migrate";
import { buildRequest, resetDatabase, SIGNED_IN_A, SIGNED_IN_B, USER_A } from "@/test/harness";
import { GET, PUT } from "./route";

const url = "/api/account/reading-voice";
const origin = "http://localhost";
const userId = SIGNED_IN_A;

async function get(id = userId) {
  return GET(await buildRequest(url, { userId: id }));
}

async function put(catalogVoiceId: string, onlyIfUnset = false, id = userId) {
  return PUT(await buildRequest(url, {
    method: "PUT", userId: id, headers: { origin },
    body: { userId: id, catalogVoiceId, onlyIfUnset },
  }));
}

describe("account reading voice", () => {
  beforeEach(async () => {
    await resetDatabase();
    await execute("INSERT INTO users (id, google_sub) VALUES (?, 'a'), (?, 'b')", [userId, SIGNED_IN_B]);
  });
  afterEach(() => { vi.unstubAllEnvs(); });

  it("upgrades an existing account without recording a default pick", async () => {
    await execute("ALTER TABLE users DROP COLUMN reading_voice_id");
    resetSchemaMigrationCache();
    const result = await get();
    expect(result.headers.get("cache-control")).toContain("no-store");
    expect(await result.json()).toEqual({ userId, catalogVoiceId: null });
    vi.stubEnv("DREW_ENABLED", "1");
    vi.stubEnv("DREW_URL", "https://drew.example.com");
    vi.stubEnv("DREW_TOKEN", "test");
    expect((await resolveReadingVoice(userId)).voice.id).toBe("drew");
    expect((await (await get()).json()).catalogVoiceId).toBeNull();
  });

  it("requires a signed-in account and rejects stale tabs and cross-site writes", async () => {
    expect((await get(USER_A)).status).toBe(401);
    expect((await put("drew", false, USER_A)).status).toBe(401);
    const body = { userId, catalogVoiceId: "drew" };
    for (const headers of [{}, { origin: "https://other.example" }, { origin, "sec-fetch-site": "cross-site" }]) {
      expect((await PUT(await buildRequest(url, { userId, method: "PUT", headers, body }))).status).toBe(403);
    }
    const stale = await buildRequest(url, { method: "PUT", userId: SIGNED_IN_B, headers: { origin }, body });
    expect((await PUT(stale)).status).toBe(409);
    expect((await (await get(SIGNED_IN_B)).json()).catalogVoiceId).toBeNull();
  });

  it("returns the winning migration to both browsers, then accepts explicit changes", async () => {
    const results = await Promise.all([put("standard", true), put("ryan", true)]);
    const saved = await (await get()).json();
    expect(["drew", "arthur"]).toContain(saved.catalogVoiceId);
    for (const result of results) expect(await result.json()).toEqual(saved);
    expect(await (await put("walter")).json()).toEqual({ userId, catalogVoiceId: "sowell" });
    expect((await (await put("ava", true)).json()).catalogVoiceId).toBe("sowell");
    await expect(resolveReadingVoice(userId)).rejects.toMatchObject({ code: "VOICE_UNAVAILABLE" });
  });

  it("applies conditional retirements on later reads", async () => {
    expect((await (await put("clara")).json()).catalogVoiceId).toBe("libby");
    vi.stubEnv("HEART_ENABLED", "1");
    vi.stubEnv("HEART_URL", "https://heart.example.com");
    vi.stubEnv("HEART_TOKEN", "test");
    expect((await (await get()).json()).catalogVoiceId).toBe("heart");
  });

  it("rejects invalid picks without resetting the current choice", async () => {
    await put("arthur");
    for (const id of [" ", "or:unknown", "clone:", "__proto__", "not-listed"]) {
      expect((await put(id)).status).toBe(400);
    }
    const bad = await buildRequest(url, { userId, method: "PUT", headers: { origin },
      body: { userId, catalogVoiceId: "drew", onlyIfUnset: "false" } });
    expect((await PUT(bad)).status).toBe(400);
    expect((await (await get()).json()).catalogVoiceId).toBe("arthur");
  });

  it("rechecks clone ownership and engine availability at read start without switching voices", async () => {
    const clone = await insertClonedVoice({ userId, fishVoiceId: "omni:mine", title: "Mine",
      state: "trained", model: "omnivoice", sampleStoragePath: "clones/mine/source.wav" });
    const id = `clone:${clone.id}`;
    expect((await put(id, false, SIGNED_IN_B)).status).toBe(404);
    expect(await (await put(id)).json()).toEqual({ userId, catalogVoiceId: id });
    await expect(resolveReadingVoice(userId)).rejects.toMatchObject({ code: "VOICE_UNAVAILABLE" });
    vi.stubEnv("OMNIVOICE_TTS_URL", "https://omni.example.com");
    vi.stubEnv("OMNIVOICE_TOKEN", "test");
    expect(await resolveReadingVoice(userId)).toMatchObject({ voice: { id }, providerPin: "omnivoice" });
    await execute("UPDATE cloned_voices SET deleted_at = 1 WHERE id = ?", [clone.id]);
    expect((await put(id)).status).toBe(404);
    expect((await (await get()).json()).catalogVoiceId).toBe(id);
    await expect(resolveReadingVoice(userId)).rejects.toMatchObject({
      code: "VOICE_NOT_FOUND", details: { settingsUrl: "/dashboard/voice" },
    });
  });
});

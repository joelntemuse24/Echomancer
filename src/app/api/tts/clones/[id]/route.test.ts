import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as storage from "@/lib/storage";
import { fileExists, uploadFile } from "@/lib/storage";
import { execute, queryOne } from "@/lib/turso";
import { insertPendingCloneUpload } from "@/lib/turso/clone-uploads";
import { insertClonedVoice } from "@/lib/turso/cloned-voices";
import { USER_A, USER_B, buildRequest, resetDatabase, routeParams } from "@/test/harness";

const CLONE_ID = "11111111-1111-4111-8111-111111111111";

beforeEach(async () => {
  await resetDatabase();
  await insertClonedVoice({
    id: CLONE_ID,
    userId: USER_A,
    fishVoiceId: "fish-shauna",
    title: "Shauna",
    state: "trained",
    model: "s2.1-pro-free",
  });
});

describe("PATCH /api/tts/clones/[id]", () => {
  it("relabels an existing clone to British without retraining", async () => {
    const { PATCH } = await import("@/app/api/tts/clones/[id]/route");
    const response = await PATCH(
      await buildRequest(`/api/tts/clones/clone:${CLONE_ID}`, {
        method: "PATCH",
        userId: USER_A,
        body: { accent: "british" },
      }),
      routeParams({ id: `clone:${CLONE_ID}` })
    );
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(body.clone.displayName).toBe("Shauna");
    expect(body.clone.locale).toBe("en-GB");
    expect(body.clone.accent).toBe("british");
    expect(body.clone.accentHint).toBe("british");
    expect(body.clone.catalogVoiceId).toBe(`clone:${CLONE_ID}`);
  });

  it("renames a clone and leaves the stored accent", async () => {
    const { PATCH } = await import("@/app/api/tts/clones/[id]/route");
    const response = await PATCH(
      await buildRequest(`/api/tts/clones/clone:${CLONE_ID}`, {
        method: "PATCH",
        userId: USER_A,
        body: { title: "Henry Kissinger" },
      }),
      routeParams({ id: `clone:${CLONE_ID}` })
    );
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(body.clone.displayName).toBe("Henry Kissinger");
    expect(body.clone.accent).toBe("american");
  });

  it("reports another session's clone as 404", async () => {
    const { PATCH } = await import("@/app/api/tts/clones/[id]/route");
    const response = await PATCH(
      await buildRequest(`/api/tts/clones/${CLONE_ID}`, {
        method: "PATCH",
        userId: USER_B,
        body: { accent: "british" },
      }),
      routeParams({ id: CLONE_ID })
    );
    expect(response.status).toBe(404);
    expect((await response.json()).code).toBe("NOT_FOUND");
  });

  it("rejects an unknown accent", async () => {
    const { PATCH } = await import("@/app/api/tts/clones/[id]/route");
    const response = await PATCH(
      await buildRequest(`/api/tts/clones/${CLONE_ID}`, {
        method: "PATCH",
        userId: USER_A,
        body: { accent: "martian" },
      }),
      routeParams({ id: CLONE_ID })
    );
    expect(response.status).toBe(400);
    expect((await response.json()).code).toBe("INVALID_BODY");
  });
});

const DEL_ID = "22222222-2222-4222-8222-222222222222";
const DEL_ID_2 = "33333333-3333-4333-8333-333333333333";
const DEL_ID_3 = "55555555-5555-4555-8555-555555555555";
const OTHER_ID = "66666666-6666-4666-8666-666666666666";
const JOB_ID = "77777777-7777-4777-8777-777777777777";

async function putObject(storagePath: string) {
  const slash = storagePath.lastIndexOf("/");
  await uploadFile(
    storagePath.slice(0, slash),
    storagePath.slice(slash + 1),
    Buffer.from("voice-bytes"),
    "audio/wav"
  );
}

async function makeDeletableClone(id: string, sampleStoragePath: string) {
  return insertClonedVoice({
    id,
    userId: USER_A,
    fishVoiceId: `omni:${id}`,
    title: "Disposable",
    sampleStoragePath,
    state: "trained",
    model: "omnivoice",
  });
}

async function deleteRequest(id: string, userId: string) {
  return buildRequest(`/api/tts/clones/${id}`, { method: "DELETE", userId });
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("DELETE /api/tts/clones/[id]", () => {
  it("removes the clone's objects and keeps the soft-deleted row and other objects", async () => {
    const previewPath = `previews/clones/${DEL_ID}/0123456789abcdef0123456789abcdef.mp3`;
    await makeDeletableClone(DEL_ID, `clones/${DEL_ID}/sample.wav`);
    await execute(
      `UPDATE cloned_voices SET preview_storage_path = ? WHERE id = ?`,
      [previewPath, DEL_ID]
    );
    await insertPendingCloneUpload({
      id: DEL_ID,
      userId: USER_A,
      sampleStoragePath: `clones/${DEL_ID}/sample.wav`,
      fileName: "sample.wav",
      contentType: "audio/wav",
      byteSize: 11,
    });
    const owned = [
      `clones/${DEL_ID}/sample.wav`,
      `clones/${DEL_ID}/omnivoice-ref-v6.mp3`,
      `clones/${DEL_ID}/reference-task-attempt.json`,
      `clones/${DEL_ID}/reference-task-attempt.mp3`,
      previewPath,
      `clone-remastered/${DEL_ID}.wav`,
      `reference-quality/${DEL_ID}.json`,
    ];
    const decoys = [
      `clones/${OTHER_ID}/sample.wav`,
      `previews/clones/${OTHER_ID}/0123456789abcdef0123456789abcdef.mp3`,
      `audiobooks/${JOB_ID}/full.mp3`,
    ];
    for (const path of [...owned, ...decoys]) await putObject(path);

    const { DELETE, GET } = await import("@/app/api/tts/clones/[id]/route");
    const response = await DELETE(await deleteRequest(DEL_ID, USER_A), routeParams({ id: DEL_ID }));
    expect(response.status).toBe(200);
    expect((await response.json()).ok).toBe(true);

    for (const path of owned) {
      expect(await fileExists(path), path).toBe(false);
    }
    // Finished-book audio and other voices' objects are not the clone's.
    for (const path of decoys) {
      expect(await fileExists(path), path).toBe(true);
    }

    const row = await queryOne<{ deleted_at: number | null }>(
      `SELECT deleted_at FROM cloned_voices WHERE id = ?`,
      [DEL_ID]
    );
    expect(row?.deleted_at).not.toBeNull();
    const gone = await GET(
      await buildRequest(`/api/tts/clones/${DEL_ID}`, { userId: USER_A }),
      routeParams({ id: DEL_ID })
    );
    expect(gone.status).toBe(404);

    const again = await DELETE(await deleteRequest(DEL_ID, USER_A), routeParams({ id: DEL_ID }));
    expect(again.status).toBe(404);
  });

  it("removes a YouTube clip sample recorded on the clone row", async () => {
    const samplePath = `clips/${USER_A}/${DEL_ID_2}.wav`;
    await makeDeletableClone(DEL_ID_2, samplePath);
    await putObject(samplePath);
    await putObject(`clones/${DEL_ID_2}/omnivoice-ref-v6.mp3`);

    const { DELETE } = await import("@/app/api/tts/clones/[id]/route");
    const response = await DELETE(await deleteRequest(DEL_ID_2, USER_A), routeParams({ id: DEL_ID_2 }));
    expect(response.status).toBe(200);
    expect(await fileExists(samplePath)).toBe(false);
    expect(await fileExists(`clones/${DEL_ID_2}/omnivoice-ref-v6.mp3`)).toBe(false);
  });

  it("leaves a recorded sample that does not belong to this clone", async () => {
    const foreign = `clips/${USER_A}/someone-else.wav`;
    await makeDeletableClone(DEL_ID_3, foreign);
    await putObject(foreign);
    await putObject(`clones/${DEL_ID_3}/sample.wav`);

    const { DELETE } = await import("@/app/api/tts/clones/[id]/route");
    const response = await DELETE(await deleteRequest(DEL_ID_3, USER_A), routeParams({ id: DEL_ID_3 }));
    expect(response.status).toBe(200);
    expect(await fileExists(`clones/${DEL_ID_3}/sample.wav`)).toBe(false);
    expect(await fileExists(foreign)).toBe(true);
  });

  it("reports another session's clone as 404 and deletes nothing", async () => {
    await makeDeletableClone(DEL_ID, `clones/${DEL_ID}/sample.wav`);
    await putObject(`clones/${DEL_ID}/sample.wav`);

    const { DELETE } = await import("@/app/api/tts/clones/[id]/route");
    const response = await DELETE(await deleteRequest(DEL_ID, USER_B), routeParams({ id: DEL_ID }));
    expect(response.status).toBe(404);
    expect(await fileExists(`clones/${DEL_ID}/sample.wav`)).toBe(true);
    const row = await queryOne<{ deleted_at: number | null }>(
      `SELECT deleted_at FROM cloned_voices WHERE id = ?`,
      [DEL_ID]
    );
    expect(row?.deleted_at).toBeNull();
  });

  it("still deletes when one storage listing fails", async () => {
    const previewPath = `previews/clones/${DEL_ID}/0123456789abcdef0123456789abcdef.mp3`;
    await makeDeletableClone(DEL_ID, `clones/${DEL_ID}/sample.wav`);
    await putObject(`clones/${DEL_ID}/sample.wav`);
    await putObject(previewPath);
    vi.spyOn(storage, "listFiles").mockRejectedValueOnce(new Error("list down"));

    const { DELETE } = await import("@/app/api/tts/clones/[id]/route");
    const response = await DELETE(await deleteRequest(DEL_ID, USER_A), routeParams({ id: DEL_ID }));
    expect(response.status).toBe(200);
    // The remembered/explicit sample path and the preview listing still ran.
    expect(await fileExists(`clones/${DEL_ID}/sample.wav`)).toBe(false);
    expect(await fileExists(previewPath)).toBe(false);
    const row = await queryOne<{ deleted_at: number | null }>(
      `SELECT deleted_at FROM cloned_voices WHERE id = ?`,
      [DEL_ID]
    );
    expect(row?.deleted_at).not.toBeNull();
  });

  it("retries per key when the batched delete fails", async () => {
    await makeDeletableClone(DEL_ID, `clones/${DEL_ID}/sample.wav`);
    await putObject(`clones/${DEL_ID}/sample.wav`);
    await putObject(`previews/clones/${DEL_ID}/0123456789abcdef0123456789abcdef.mp3`);
    const del = vi
      .spyOn(storage, "deleteFiles")
      .mockRejectedValueOnce(new Error("batch down"));

    const { DELETE } = await import("@/app/api/tts/clones/[id]/route");
    const response = await DELETE(await deleteRequest(DEL_ID, USER_A), routeParams({ id: DEL_ID }));
    expect(response.status).toBe(200);
    expect(await fileExists(`clones/${DEL_ID}/sample.wav`)).toBe(false);
    expect(
      await fileExists(`previews/clones/${DEL_ID}/0123456789abcdef0123456789abcdef.mp3`)
    ).toBe(false);
    expect(del.mock.calls.length).toBeGreaterThan(1);
  });
});

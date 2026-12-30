import { beforeEach, describe, expect, it } from "vitest";
import { ownsStoragePath } from "@/lib/auth/guard";
import { execute } from "@/lib/turso";
import { insertPendingCloneUpload } from "@/lib/turso/clone-uploads";
import { insertClonedVoice } from "@/lib/turso/cloned-voices";
import { USER_A, USER_B, resetDatabase } from "@/test/harness";

const CLONE_ID = "96a74157-aaaa-4bbb-8ccc-ddddeeeeffff";
const PENDING_ID = "pending-clone-1";

beforeEach(async () => {
  await resetDatabase();
});

async function makeClone(userId = USER_A) {
  return insertClonedVoice({
    id: CLONE_ID,
    userId,
    fishVoiceId: "fish-ref-wolfe",
    title: "Tom Wolfe",
    sampleStoragePath: `clones/${CLONE_ID}/sample.wav`,
    state: "trained",
    model: "omnivoice",
  });
}

describe("ownsStoragePath for clones/<id>/…", () => {
  it("serves a live clone's sample to its owner only", async () => {
    await makeClone();
    const path = `clones/${CLONE_ID}/sample.wav`;
    expect(await ownsStoragePath(USER_A, path)).toBe(true);
    expect(await ownsStoragePath(USER_B, path)).toBe(false);
  });

  it("refuses a deleted clone's sample even to its owner", async () => {
    await makeClone();
    await execute(
      `UPDATE cloned_voices SET deleted_at = unixepoch() WHERE id = ?`,
      [CLONE_ID]
    );
    expect(await ownsStoragePath(USER_A, `clones/${CLONE_ID}/sample.wav`)).toBe(
      false
    );
    expect(await ownsStoragePath(USER_A, `clones/${CLONE_ID}/omnivoice-ref-v6.mp3`)).toBe(
      false
    );
  });

  it("lets a deleted row win over a pending upload with the same id", async () => {
    await makeClone();
    await insertPendingCloneUpload({
      id: CLONE_ID,
      userId: USER_A,
      sampleStoragePath: `clones/${CLONE_ID}/sample.wav`,
      fileName: "sample.wav",
      contentType: "audio/wav",
      byteSize: 123,
    });
    await execute(
      `UPDATE cloned_voices SET deleted_at = unixepoch() WHERE id = ?`,
      [CLONE_ID]
    );
    expect(await ownsStoragePath(USER_A, `clones/${CLONE_ID}/sample.wav`)).toBe(
      false
    );
  });

  it("serves a pending upload's object to its owner while no voice row exists", async () => {
    await insertPendingCloneUpload({
      id: PENDING_ID,
      userId: USER_A,
      sampleStoragePath: `clones/${PENDING_ID}/sample.wav`,
      fileName: "sample.wav",
      contentType: "audio/wav",
      byteSize: 123,
    });
    expect(await ownsStoragePath(USER_A, `clones/${PENDING_ID}/sample.wav`)).toBe(true);
    expect(await ownsStoragePath(USER_B, `clones/${PENDING_ID}/sample.wav`)).toBe(false);
  });

  it("refuses an unknown clone id", async () => {
    expect(await ownsStoragePath(USER_A, `clones/${CLONE_ID}/sample.wav`)).toBe(false);
  });
});

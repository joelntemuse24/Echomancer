/**
 * The picker plays a signed URL. The signature names the object, but the
 * bytes route also requires the owner's session and a live (not deleted)
 * clone, and answers private/no-store. A forwarded URL alone gets nothing.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { uploadFile } from "@/lib/storage";
import * as storage from "@/lib/storage";
import { execute } from "@/lib/turso";
import { insertClonedVoice } from "@/lib/turso/cloned-voices";
import {
  clonePreviewMediaUrl,
  signClonePreviewMediaToken,
  verifyClonePreviewMediaToken,
} from "@/lib/tts/clone-preview-media";
import { clonePreviewPathEtag } from "@/lib/tts/clone-preview-stream";
import { USER_A, USER_B, buildRequest, resetDatabase, routeParams } from "@/test/harness";

const CLONE_ID = "96a74157-aaaa-4bbb-8ccc-ddddeeeeffff";
const PATH = `previews/clones/${CLONE_ID}/0123456789abcdef0123456789abcdef.mp3`;

function mp3(): Buffer {
  const bytes = Buffer.alloc(4096, 9);
  bytes[0] = 0xff;
  bytes[1] = 0xfb;
  return bytes;
}

async function put(bytes: Buffer) {
  const slash = PATH.lastIndexOf("/");
  await uploadFile(PATH.slice(0, slash), PATH.slice(slash + 1), bytes, "audio/mpeg");
}

async function makeClone(userId = USER_A) {
  return insertClonedVoice({
    id: CLONE_ID,
    userId,
    fishVoiceId: "fish-ref-wolfe",
    title: "Tom Wolfe",
    state: "trained",
    model: "s2.1-pro-free",
  });
}

function ownerRequest(token: string, userId: string = USER_A, headers?: Record<string, string>) {
  return buildRequest(`/api/tts/clone-preview/${encodeURIComponent(token)}`, {
    userId,
    method: "GET",
    headers,
  });
}

beforeEach(async () => {
  await resetDatabase();
  await makeClone();
});

describe("clone preview media token", () => {
  it("signs only a preview object path", () => {
    const token = signClonePreviewMediaToken(PATH);
    expect(token).toBeTruthy();
    expect(verifyClonePreviewMediaToken(token!)).toBe(PATH);
    expect(signClonePreviewMediaToken("audiobooks/job/full.mp3")).toBeNull();
    expect(signClonePreviewMediaToken("../previews/clones/a/b.mp3")).toBeNull();
    const flipped = token!.slice(0, -1) + (token!.endsWith("a") ? "b" : "a");
    expect(verifyClonePreviewMediaToken(flipped)).toBeNull();
    expect(verifyClonePreviewMediaToken(`${token}~extra`)).toBeNull();
    const other =
      "previews/clones/other-row/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.mp3";
    const swapped = `${Buffer.from(other, "utf8").toString("base64url")}~${token!.slice(token!.indexOf("~") + 1)}`;
    expect(verifyClonePreviewMediaToken(swapped)).toBeNull();
  });

  it("builds a URL with no clone id and no query", () => {
    const url = clonePreviewMediaUrl(PATH);
    expect(url.startsWith("/api/tts/clone-preview/")).toBe(true);
    expect(url).not.toContain(CLONE_ID);
    expect(url).not.toContain("?");
  });
});

describe("GET /api/tts/clone-preview/[token]", () => {
  it("streams the object to the owner with private no-store caching", async () => {
    const bytes = mp3();
    await put(bytes);
    const download = vi.spyOn(storage, "downloadFile");
    const token = signClonePreviewMediaToken(PATH)!;
    const { GET } = await import("@/app/api/tts/clone-preview/[token]/route");
    const res = await GET(await ownerRequest(token), routeParams({ token }));

    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(res.headers.get("cdn-cache-control")).toBe("no-store");
    expect(res.headers.get("vercel-cdn-cache-control")).toBe("no-store");
    expect(res.headers.get("vary")).toBe("Range, Cookie");
    expect(res.headers.get("etag")).toBe(clonePreviewPathEtag(PATH));
    expect(res.headers.get("x-echomancer-preview-resolve")).toBe("stored");
    expect(res.headers.get("server-timing")).toMatch(/open;dur=\d/);
    expect(Buffer.from(await res.arrayBuffer()).equals(bytes)).toBe(true);
    expect(download).not.toHaveBeenCalled();
  });

  it("refuses a request with no session and never reads storage", async () => {
    await put(mp3());
    const opened = vi.spyOn(storage, "openStoredBody");
    const download = vi.spyOn(storage, "downloadFile");
    const token = signClonePreviewMediaToken(PATH)!;
    const { GET } = await import("@/app/api/tts/clone-preview/[token]/route");
    const res = await GET(
      await buildRequest(`/api/tts/clone-preview/${encodeURIComponent(token)}`, {
        method: "GET",
      }),
      routeParams({ token })
    );

    expect(res.status).toBe(401);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(res.headers.get("cdn-cache-control")).toBe("no-store");
    expect((await res.arrayBuffer()).byteLength).toBe(0);
    expect(opened).not.toHaveBeenCalled();
    expect(download).not.toHaveBeenCalled();
  });

  it("refuses another user's session", async () => {
    await put(mp3());
    const opened = vi.spyOn(storage, "openStoredBody");
    const token = signClonePreviewMediaToken(PATH)!;
    const { GET } = await import("@/app/api/tts/clone-preview/[token]/route");
    const res = await GET(await ownerRequest(token, USER_B), routeParams({ token }));

    expect(res.status).toBe(404);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect((await res.arrayBuffer()).byteLength).toBe(0);
    expect(opened).not.toHaveBeenCalled();
  });

  it("refuses a deleted clone even while its preview object remains", async () => {
    await put(mp3());
    await execute(
      `UPDATE cloned_voices SET deleted_at = unixepoch() WHERE id = ?`,
      [CLONE_ID]
    );
    const opened = vi.spyOn(storage, "openStoredBody");
    const token = signClonePreviewMediaToken(PATH)!;
    const { GET } = await import("@/app/api/tts/clone-preview/[token]/route");
    const res = await GET(await ownerRequest(token), routeParams({ token }));

    expect(res.status).toBe(404);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect((await res.arrayBuffer()).byteLength).toBe(0);
    expect(opened).not.toHaveBeenCalled();
  });

  it("answers 206 for a closed range and 304 for the path etag, still private no-store", async () => {
    const bytes = mp3();
    await put(bytes);
    const token = signClonePreviewMediaToken(PATH)!;
    const { GET } = await import("@/app/api/tts/clone-preview/[token]/route");
    const partial = await GET(
      await ownerRequest(token, USER_A, { range: "bytes=0-99" }),
      routeParams({ token })
    );
    expect(partial.status).toBe(206);
    expect(partial.headers.get("content-range")).toBe(`bytes 0-99/${bytes.length}`);
    expect(partial.headers.get("content-length")).toBe("100");
    expect(partial.headers.get("cache-control")).toBe("private, no-store");
    expect(partial.headers.get("cdn-cache-control")).toBe("no-store");
    expect(partial.headers.get("vary")).toBe("Range, Cookie");
    expect((await partial.arrayBuffer()).byteLength).toBe(100);

    const openEnded = await GET(
      await ownerRequest(token, USER_A, { range: "bytes=0-" }),
      routeParams({ token })
    );
    expect(openEnded.status).toBe(200);
    expect(openEnded.headers.get("cache-control")).toBe("private, no-store");
    expect(openEnded.headers.get("content-range")).toBeNull();
    expect(Buffer.from(await openEnded.arrayBuffer()).equals(bytes)).toBe(true);

    const probe = await GET(
      await ownerRequest(token, USER_A, { range: "bytes=0-1" }),
      routeParams({ token })
    );
    expect(probe.status).toBe(206);
    expect(probe.headers.get("content-range")).toBe(`bytes 0-1/${bytes.length}`);
    expect(probe.headers.get("content-length")).toBe("2");
    expect(Buffer.from(await probe.arrayBuffer()).equals(bytes.subarray(0, 2))).toBe(true);

    const tail = await GET(
      await ownerRequest(token, USER_A, { range: `bytes=-32` }),
      routeParams({ token })
    );
    expect(tail.status).toBe(206);
    expect(tail.headers.get("content-length")).toBe("32");
    expect(tail.headers.get("cache-control")).toBe("private, no-store");
    expect(tail.headers.get("cdn-cache-control")).toBe("no-store");

    const unsatisfiable = await GET(
      await ownerRequest(token, USER_A, { range: "bytes=999999-999999" }),
      routeParams({ token })
    );
    expect(unsatisfiable.status).toBe(416);
    expect(unsatisfiable.headers.get("content-range")).toBe(`bytes */${bytes.length}`);
    expect(unsatisfiable.headers.get("cache-control")).toBe("private, no-store");

    const cached = await GET(
      await ownerRequest(token, USER_A, { "if-none-match": clonePreviewPathEtag(PATH) }),
      routeParams({ token })
    );
    expect(cached.status).toBe(304);
    expect(cached.headers.get("cache-control")).toBe("private, no-store");
    expect(cached.headers.get("cdn-cache-control")).toBe("no-store");
    expect((await cached.arrayBuffer()).byteLength).toBe(0);

    const starred = await GET(
      await ownerRequest(token, USER_A, { "if-none-match": "*" }),
      routeParams({ token })
    );
    expect(starred.status).toBe(200);
    expect(Buffer.from(await starred.arrayBuffer()).equals(bytes)).toBe(true);

    const rangedMatch = await GET(
      await ownerRequest(token, USER_A, {
        range: "bytes=0-1",
        "if-none-match": clonePreviewPathEtag(PATH),
      }),
      routeParams({ token })
    );
    expect(rangedMatch.status).toBe(206);
    expect(Buffer.from(await rangedMatch.arrayBuffer()).equals(bytes.subarray(0, 2))).toBe(true);
  });

  it("refuses a zero-filled object instead of caching silence", async () => {
    await put(Buffer.alloc(4096, 0));
    const token = signClonePreviewMediaToken(PATH)!;
    const { GET } = await import("@/app/api/tts/clone-preview/[token]/route");
    const res = await GET(await ownerRequest(token), routeParams({ token }));
    expect(res.status).toBe(404);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(res.headers.get("cdn-cache-control")).toBe("no-store");
  });

  it("rejects a bad token without reading storage", async () => {
    const download = vi.spyOn(storage, "downloadFile");
    const { GET } = await import("@/app/api/tts/clone-preview/[token]/route");
    const res = await GET(
      await buildRequest("/api/tts/clone-preview/not-a-token", { userId: USER_A }),
      routeParams({ token: "not-a-token" })
    );
    expect(res.status).toBe(404);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(download).not.toHaveBeenCalled();
  });
});

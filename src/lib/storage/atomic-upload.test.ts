import { describe, expect, it } from "vitest";
import { downloadFile, listFiles, uploadFile } from "@/lib/storage";

describe("local uploadFile", () => {
  it("never exposes an empty object while a rewrite is in flight", async () => {
    const key = "audiobooks/atomic-playlist/live.m3u8";
    const first = Buffer.from("#EXTM3U\n#ECH-PARTS:section\nlive/0000.mp3\n");
    await uploadFile("audiobooks/atomic-playlist", "live.m3u8", first, "application/vnd.apple.mpegurl");

    let empty = 0;
    let reads = 0;
    const stop = Date.now() + 400;
    const writer = (async () => {
      let n = 0;
      while (Date.now() < stop) {
        n += 1;
        const body = Buffer.from(`#EXTM3U\n#ECH-PARTS:section\n# rewrite ${n}\nlive/0000.mp3\n`);
        await uploadFile(
          "audiobooks/atomic-playlist",
          "live.m3u8",
          body,
          "application/vnd.apple.mpegurl"
        );
      }
    })();
    const reader = (async () => {
      while (Date.now() < stop) {
        const text = (await downloadFile(key)).toString("utf8");
        reads += 1;
        if (text.length === 0 || !text.includes("live/0000.mp3")) empty += 1;
      }
    })();
    await Promise.all([writer, reader]);

    expect(reads).toBeGreaterThan(0);
    expect(empty).toBe(0);
    expect(await listFiles("audiobooks/atomic-playlist")).toEqual([key]);
  });
});

/**
 * Modal extract returns as soon as the container accepts. The drain still
 * has to move when that read finishes, on the same wake the local child uses.
 */

import { createServer, type Server } from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { acceptDocumentExtract } from "@/lib/cpu/extract-dispatch";
import { completeCpuTask, getCpuTask } from "@/lib/cpu/tasks";
import { resetDatabase } from "@/test/harness";

function listen(): Promise<{ server: Server; url: string; posts: () => number }> {
  let posts = 0;
  const server = createServer((req, res) => {
    req.on("data", () => {});
    req.on("end", () => {
      posts += 1;
      res.writeHead(202, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, accepted: true }));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      resolve({ server, url: `http://127.0.0.1:${port}/`, posts: () => posts });
    });
  });
}

async function close(server: Server): Promise<void> {
  server.closeAllConnections?.();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

describe("modal extract wake", () => {
  let server: Server | null = null;

  beforeEach(async () => {
    await resetDatabase();
    delete process.env.CPU_RUNNER;
    delete process.env.MODAL_CPU_URL;
  });

  afterEach(async () => {
    if (server) await close(server);
    server = null;
    delete process.env.CPU_RUNNER;
    delete process.env.MODAL_CPU_URL;
  });

  it("wakes once the accepted Modal extract row finishes", async () => {
    const live = await listen();
    server = live.server;
    process.env.CPU_RUNNER = "modal";
    process.env.MODAL_CPU_URL = live.url;
    const wakes: string[] = [];
    const accepted = await acceptDocumentExtract("upload-modal", () => {
      wakes.push("upload-modal");
    });
    expect(accepted).toEqual({ started: true, queued: true });
    expect(wakes).toEqual([]);
    await vi.waitFor(async () => {
      const row = await getCpuTask("extract:upload-modal");
      expect(row?.status).toBe("claimed");
      expect(row?.owner_token).toBeTruthy();
    });
    const row = await getCpuTask("extract:upload-modal");
    expect(await completeCpuTask(row!.id, row!.owner_token!)).toBe(true);
    await vi.waitFor(() => {
      expect(wakes).toEqual(["upload-modal"]);
    });
    expect(live.posts()).toBe(1);
  });
});

/**
 * Document extract child. The parent keeps a warm process and sends
 * `{ type: "extract", uploadId, requestId }` over IPC. Heavy imports load
 * once, before the child reports ready, so a tiny file does not pay Node
 * startup again.
 */

import "@/worker/load-env";

interface ExtractCommand {
  type: "extract";
  uploadId: string;
  requestId: number;
}

type Inbound = ExtractCommand | { type: "shutdown" };

let loaded = false;
let running = false;
let pending: ExtractCommand | null = null;

function send(message: unknown): boolean {
  if (typeof process.send !== "function") return false;
  try {
    return process.send(message) !== false;
  } catch {
    return false;
  }
}

async function runExtract(command: ExtractCommand): Promise<void> {
  running = true;
  try {
    const { extractUploadedDocument } = await import("@/lib/uploads/extract");
    const view = await extractUploadedDocument(command.uploadId, {
      host: "node",
    });
    const heapMb = Math.round(process.memoryUsage().heapUsed / (1024 * 1024));
    send({
      type: "done",
      requestId: command.requestId,
      status: view.status,
      charCount: view.charCount,
      heapMb,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[extract] ${command.uploadId} crashed`, err);
    send({ type: "error", requestId: command.requestId, message });
  } finally {
    running = false;
  }
}

function onMessage(msg: Inbound): void {
  if (!msg || typeof msg !== "object") return;
  if (msg.type === "shutdown") {
    process.exit(0);
  }
  if (msg.type !== "extract") return;
  if (!loaded || running) {
    pending = msg;
    return;
  }
  void runExtract(msg);
}

async function warm(): Promise<void> {
  await import("@/lib/uploads/extract");
  loaded = true;
  send({ type: "ready" });
  if (pending && !running) {
    const command = pending;
    pending = null;
    await runExtract(command);
  }
}

const oneShot = process.argv[2] || "";
if (oneShot && typeof process.send !== "function") {
  void runExtract({ type: "extract", uploadId: oneShot, requestId: 1 }).then(
    () => process.exit(0)
  );
} else if (!oneShot && typeof process.send !== "function") {
  console.error("[extract] uploadId required");
  process.exit(2);
} else {
  process.on("message", (msg) => onMessage(msg as Inbound));
  void warm().catch((err) => {
    console.error("[extract] child failed to load", err);
    process.exit(1);
  });
}

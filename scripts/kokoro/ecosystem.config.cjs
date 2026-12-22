/**
 * pm2 app file for the self-hosted Kokoro voice server.
 *
 *   pm2 start scripts/kokoro/ecosystem.config.cjs
 *   pm2 save
 *
 * Binds 127.0.0.1 only: `server.py` refuses any other host, and this file
 * never passes one. Nothing here is reachable from the internet; the
 * take-home worker on the same box is the only client.
 *
 * `PORT` and the model paths are overridable from the shell that starts pm2,
 * so a second install does not need the file edited. Export `KOKORO_TOKEN`
 * in the shell before `pm2 start`, or keep it in the pm2 save environment.
 * The default is empty so an unset token fails closed (every request 401)
 * rather than accepting anonymous calls.
 *
 * Fleet vs opener mode follows `KOKORO_LOCAL`. The take-home worker loads
 * that flag from `.env.worker`; this file reads the same key when the pm2
 * shell did not export it, so a rollback to local-fleet mode boots five
 * one-thread lanes instead of the opener's one lane of four threads.
 */
const fs = require("node:fs");
const path = require("node:path");

const repoRoot = path.resolve(__dirname, "../..");

function dotenvValue(file, name) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return "";
  }
  for (const line of text.split(/\r?\n/)) {
    let stripped = line.trim();
    if (!stripped || stripped.startsWith("#")) continue;
    if (stripped.startsWith("export ")) stripped = stripped.slice(7).trim();
    const eq = stripped.indexOf("=");
    if (eq < 0) continue;
    if (stripped.slice(0, eq).trim() !== name) continue;
    return stripped
      .slice(eq + 1)
      .trim()
      .replace(/^['"]|['"]$/g, "");
  }
  return "";
}

function kokoroLocalFlag() {
  const fromProcess = String(process.env.KOKORO_LOCAL || "").trim();
  if (fromProcess) return fromProcess;
  const file = process.env.WORKER_ENV_FILE || path.join(repoRoot, ".env.worker");
  return dotenvValue(file, "KOKORO_LOCAL");
}

const localFleet = kokoroLocalFlag() === "1";

module.exports = {
  apps: [
    {
      name: "echomancer-kokoro",
      cwd: repoRoot,
      script: "scripts/kokoro/server.py",
      // The serving venv from docs/kokoro-local-runbook.md. It has no torch.
      interpreter: process.env.KOKORO_PYTHON || "/opt/echomancer/venv/bin/python",
      instances: 1,
      exec_mode: "fork",
      autorestart: true,
      max_restarts: 20,
      min_uptime: "20s",
      kill_timeout: 20000,
      listen_timeout: 120000,
      exp_backoff_restart_delay: 2000,
      time: true,
      env: {
        PYTHONUNBUFFERED: "1",
        // Loopback only. server.py exits non-zero on anything else.
        KOKORO_HOST: "127.0.0.1",
        KOKORO_PORT: process.env.KOKORO_PORT || "8794",
        // Opener mode (Modal stays the fleet): one lane, four ORT threads.
        // The worker only ever sends one section-0 request, so the spare
        // cores speed that forward. `KOKORO_LOCAL=1` is the whole-book
        // fleet: five one-thread lanes, matching the worker default.
        // Explicit env overrides always win.
        KOKORO_LOCAL: localFleet ? "1" : "",
        KOKORO_LOCAL_CONCURRENCY:
          process.env.KOKORO_LOCAL_CONCURRENCY || (localFleet ? "5" : "1"),
        KOKORO_ONNX_THREADS:
          process.env.KOKORO_ONNX_THREADS || (localFleet ? "1" : "4"),
        // Model directories. See docs/kokoro-local-runbook.md.
        KOKORO_ONNX_DIR:
          process.env.KOKORO_ONNX_DIR || "/opt/echomancer/models/kokoro",
        DREW_ONNX_DIR: process.env.DREW_ONNX_DIR || "/opt/echomancer/models/drew",
        ARTHUR_ONNX_DIR: process.env.ARTHUR_ONNX_DIR || "/opt/echomancer/models/arthur",
        // Shared bearer token. The worker sends it as DREW_TOKEN,
        // ARTHUR_TOKEN, SOWELL_TOKEN, and HEART_TOKEN.
        KOKORO_TOKEN: process.env.KOKORO_TOKEN || "",
        FFMPEG_BIN: process.env.FFMPEG_BIN || "/usr/bin/ffmpeg",
        // espeak-ng ships its own data; HF_HOME only matters for a stray
        // download, and there should not be one at runtime.
        HF_HOME: process.env.HF_HOME || "/opt/echomancer/models/.hf",
        HF_HUB_DISABLE_TELEMETRY: "1",
      },
    },
  ],
};

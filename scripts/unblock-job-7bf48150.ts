/**
 * Unblock stuck Echomancer job: assemble full.mp3 into R2 and mark ready in Turso.
 *
 * Prefers materializeFullAudiobook; on OOM / assemble failure falls back to
 * ffmpeg decode→concat→mp3 (NOT byte-glue) with the production delivery AF chain.
 */
import { readFileSync, createReadStream, createWriteStream } from "node:fs";
import {
  mkdir,
  writeFile,
  rm,
  readdir,
  stat,
  open,
  rename,
} from "node:fs/promises";
import { spawn } from "node:child_process";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { tmpdir } from "node:os";

const JOB_ID = "7bf48150-5941-4ec3-be16-8b9a4bbe756e";
const SECRETS = "/home/box/.config/echomancer-secrets";
const SCRATCH = `/workspace/scratch/unblock-${JOB_ID}`;
const TOTAL = 178;
const FULL_KEY = `audiobooks/${JOB_ID}/full.mp3`;

function loadSecret(name: string): string {
  return readFileSync(`${SECRETS}/${name}`, "utf8").trim();
}

process.env.R2_ACCOUNT_ID = loadSecret("r2_account_id");
process.env.R2_ACCESS_KEY_ID = loadSecret("r2_access_key_id");
process.env.R2_SECRET_ACCESS_KEY = loadSecret("r2_secret_access_key");
process.env.R2_BUCKET_NAME = loadSecret("r2_bucket_name");
process.env.TURSO_DATABASE_URL = loadSecret("turso_database_url");
process.env.TURSO_AUTH_TOKEN = loadSecret("turso_auth_token");
process.env.FFMPEG_PATH = "/usr/bin/ffmpeg";
process.env.NODE_ENV = "production";

function unwrap<T extends Record<string, unknown>>(mod: T | { default: T }): T {
  if (
    mod &&
    typeof mod === "object" &&
    "default" in mod &&
    (mod as { default: T }).default &&
    !("getTursoClient" in mod) &&
    !("materializeFullAudiobook" in mod) &&
    !("downloadFile" in mod) &&
    !("uploadFile" in mod) &&
    !("masterProfessionalAf" in mod)
  ) {
    return (mod as { default: T }).default;
  }
  return mod as T;
}

function runFfmpeg(args: string[], timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn("/usr/bin/ffmpeg", args, { stdio: ["ignore", "pipe", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (c: Buffer) => {
      stderr += c.toString("utf8");
      if (stderr.length > 50_000) stderr = stderr.slice(-40_000);
    });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`ffmpeg timed out: ${stderr.slice(-500)}`));
    }, timeoutMs);
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(`ffmpeg exit ${code}: ${stderr.slice(-800)}`));
    });
  });
}

async function ffmpegAssemble(
  segments: { index: number; path: string }[],
  downloadFile: (p: string) => Promise<Buffer>,
  af: string
): Promise<{ outPath: string; bytes: number }> {
  await rm(SCRATCH, { recursive: true, force: true }).catch(() => {});
  const secDir = path.join(SCRATCH, "sections");
  await mkdir(secDir, { recursive: true });

  console.log(`[unblock] downloading ${segments.length} sections to ${secDir}`);
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]!;
    const buf = await downloadFile(seg.path);
    const local = path.join(secDir, `${String(seg.index).padStart(4, "0")}.mp3`);
    await writeFile(local, buf);
    if ((i + 1) % 20 === 0 || i === segments.length - 1) {
      console.log(`[unblock] downloaded ${i + 1}/${segments.length}`);
    }
  }

  const listPath = path.join(SCRATCH, "concat.txt");
  const lines = segments.map((seg) => {
    const local = path.join(secDir, `${String(seg.index).padStart(4, "0")}.mp3`);
    // ffmpeg concat demuxer wants escaped single quotes
    const escaped = local.replace(/'/g, "'\\''");
    return `file '${escaped}'`;
  });
  await writeFile(listPath, lines.join("\n") + "\n");

  const outPath = path.join(SCRATCH, "full.mp3");
  console.log(`[unblock] ffmpeg remux+master → ${outPath}`);
  const started = Date.now();
  await runFfmpeg(
    [
      "-y",
      "-f",
      "concat",
      "-safe",
      "0",
      "-i",
      listPath,
      "-ac",
      "1",
      "-af",
      af,
      "-ar",
      "44100",
      "-c:a",
      "libmp3lame",
      "-b:a",
      "192k",
      outPath,
    ],
    45 * 60 * 1000
  );
  const st = await stat(outPath);
  console.log(
    `[unblock] ffmpeg done in ${((Date.now() - started) / 1000).toFixed(1)}s size=${st.size}`
  );
  return { outPath, bytes: st.size };
}

async function uploadFullMp3(localPath: string): Promise<string> {
  // Use R2 PutObject with a stream to avoid loading ~1GB into V8.
  const r2 = unwrap(await import("../src/lib/r2-storage"));
  const { S3Client, PutObjectCommand } = await import("@aws-sdk/client-s3");
  // Prefer existing uploadFile if file is modest; else stream via SDK.
  const st = await stat(localPath);
  console.log(`[unblock] uploading ${FULL_KEY} (${st.size} bytes)`);

  // r2-storage uploadFile wants Buffer — for large files use PutObject stream.
  const accountId = process.env.R2_ACCOUNT_ID!;
  const client = new S3Client({
    region: "auto",
    endpoint: `https://${accountId}.r2.cloudflarestorage.com`,
    credentials: {
      accessKeyId: process.env.R2_ACCESS_KEY_ID!,
      secretAccessKey: process.env.R2_SECRET_ACCESS_KEY!,
    },
    forcePathStyle: true,
  });
  const body = createReadStream(localPath);
  await client.send(
    new PutObjectCommand({
      Bucket: process.env.R2_BUCKET_NAME!,
      Key: FULL_KEY,
      Body: body,
      ContentType: "audio/mpeg",
      ContentLength: st.size,
    })
  );
  console.log(`[unblock] R2 upload complete: ${FULL_KEY}`);
  // touch r2 module so config is validated
  void r2;
  return FULL_KEY;
}

async function main() {
  const started = Date.now();
  console.log(`[unblock] starting job=${JOB_ID} at ${new Date().toISOString()}`);
  console.log(
    `[unblock] note: ~10h book → multi-GB PCM; trying materialize first, ffmpeg disk fallback if needed`
  );

  const turso = unwrap(await import("../src/lib/turso"));
  const storage = unwrap(await import("../src/lib/storage"));
  const mastering = unwrap(await import("../src/lib/tts/mastering"));
  type JobSegment = import("../src/lib/tts/types").JobSegment;

  const getTursoClient = turso.getTursoClient as () => {
    execute: (q: { sql: string; args?: unknown[] }) => Promise<{
      rows: Record<string, unknown>[];
      rowsAffected: number;
    }>;
  };
  const closeTursoClient = turso.closeTursoClient as () => Promise<void>;
  const downloadFile = storage.downloadFile as (p: string) => Promise<Buffer>;
  const masterProfessionalAf = mastering.masterProfessionalAf as () => string;

  const db = getTursoClient();
  const sel = await db.execute({
    sql: `SELECT status, progress, total_sections, next_section_index,
                 audio_storage_path, segments_json
          FROM jobs WHERE id = ?`,
    args: [JOB_ID],
  });
  if (!sel.rows[0]) throw new Error("job not found");
  const row = sel.rows[0];
  console.log(`[unblock] turso before: ${JSON.stringify({
    status: row.status,
    progress: row.progress,
    total_sections: row.total_sections,
    next_section_index: row.next_section_index,
    audio_storage_path: row.audio_storage_path,
  })}`);

  const segments = JSON.parse(String(row.segments_json)) as JobSegment[];
  const ready = segments
    .filter((s) => s.status === "ready" && s.path)
    .sort((a, b) => a.index - b.index);
  if (ready.length !== TOTAL || !ready.every((s, i) => s.index === i)) {
    throw new Error(`unexpected ready set: ${ready.length} / indexes mismatch`);
  }

  // materializeFullAudiobook keeps all section MP3s + decoded WAVs + joined PCM
  // in RAM (~3GB+ PCM for this ~10.5h book). Box has ~5.7GB free with no swap —
  // would OOM. Use production-equivalent ffmpeg disk remux instead.
  console.log(
    "[unblock] skipping materializeFullAudiobook (estimated ~3.3GB PCM join would OOM; using ffmpeg disk remux with masterProfessionalAf)"
  );
  const af = masterProfessionalAf();
  console.log(`[unblock] delivery AF: ${af}`);
  const { outPath, bytes } = await ffmpegAssemble(ready, downloadFile, af);
  const audioPath = await uploadFullMp3(outPath);
  const method = `ffmpeg-disk-remux (${bytes} bytes)`;

  const upd = await db.execute({
    sql: `UPDATE jobs SET status='ready', progress=100, next_section_index=178,
      audio_storage_path=?, current_section=178, total_sections=178,
      processing_lease_token=NULL, lease_expires_at=NULL, processing_started_at=NULL,
      error_message=NULL, updated_at=unixepoch()
    WHERE id=?`,
    args: [audioPath, JOB_ID],
  });
  console.log(`[unblock] turso update rowsAffected=${upd.rowsAffected}`);

  const verify = await db.execute({
    sql: `SELECT status, progress, audio_storage_path, next_section_index,
                 total_sections, current_section, processing_lease_token,
                 lease_expires_at, error_message
          FROM jobs WHERE id = ?`,
    args: [JOB_ID],
  });
  console.log(`[unblock] turso after: ${JSON.stringify(verify.rows[0])}`);
  console.log(`[unblock] method=${method}`);

  await closeTursoClient();
  await rm(SCRATCH, { recursive: true, force: true }).catch(() => {});
  const elapsedSec = ((Date.now() - started) / 1000).toFixed(1);
  console.log(`[unblock] DONE audio_storage_path=${audioPath} wall_s=${elapsedSec}`);
}

main().catch(async (err) => {
  console.error("[unblock] FATAL:", err);
  process.exitCode = 1;
});

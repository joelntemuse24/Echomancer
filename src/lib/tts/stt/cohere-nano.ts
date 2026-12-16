/**
 * Cohere Transcribe 2 Nano word timestamps for the OmniVoice clone reference,
 * via scripts/cohere-nano/cohere-reference.py.
 *
 * Same child-process shape as local-whisper.ts: audio on stdin, one JSON
 * object on stdout. Section QA stays on Whisper (local-whisper.ts).
 *
 * Node-only, like the Whisper sidecar.
 */

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import type { WhisperResult, WhisperWord } from "@/lib/tts/stt/local-whisper";

const SCRIPT_PATH = ["scripts", "cohere-nano", "cohere-reference.py"];

/** Overridable for tests and for an unusual deployment layout. */
export function cohereNanoScriptPath(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.TTS_COHERE_NANO_SCRIPT?.trim();
  if (explicit) return explicit;
  return path.join(process.cwd(), ...SCRIPT_PATH);
}

/** The interpreter the Whisper sidecar uses, so one setting covers both. */
function cohereNanoPython(env: NodeJS.ProcessEnv = process.env): string {
  return env.TTS_QA_WHISPER_PYTHON?.trim() || "python3";
}

export function transcribeReferenceWithCohereNano(
  audio: Buffer,
  env: NodeJS.ProcessEnv = process.env,
  waitMs = 30_000
): Promise<WhisperResult> {
  const script = cohereNanoScriptPath(env);
  if (!existsSync(script)) {
    return Promise.resolve({ ok: false, error: "cohere sidecar not found" });
  }

  return new Promise<WhisperResult>((resolve) => {
    let settled = false;
    const finish = (value: WhisperResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.kill("SIGKILL");
      resolve(value);
    };

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(cohereNanoPython(env), [script], {
        stdio: ["pipe", "pipe", "pipe"],
        env,
      });
    } catch (err) {
      resolve({ ok: false, error: err instanceof Error ? err.message : String(err) });
      return;
    }

    const out: Buffer[] = [];
    const errOut: Buffer[] = [];
    child.stdout?.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr?.on("data", (chunk: Buffer) => {
      errOut.push(chunk);
      if (errOut.length > 32) errOut.shift();
    });
    child.on("error", (err) => finish({ ok: false, error: err.message }));
    child.on("close", () => {
      const raw = Buffer.concat(out).toString("utf8").trim();
      if (!raw) {
        const tail = Buffer.concat(errOut).toString("utf8").trim().slice(-300);
        finish({ ok: false, error: tail || "cohere produced no output" });
        return;
      }
      try {
        const parsed = JSON.parse(raw) as {
          ok?: boolean;
          text?: string;
          error?: string;
          audioSec?: number;
          sttSec?: number;
          model?: string;
          words?: unknown;
        };
        if (parsed.ok && typeof parsed.text === "string") {
          const words: WhisperWord[] = Array.isArray(parsed.words)
            ? parsed.words.flatMap((item) => {
                if (!item || typeof item !== "object") return [];
                const row = item as { word?: unknown; start?: unknown; end?: unknown };
                if (typeof row.word !== "string") return [];
                if (typeof row.start !== "number" || typeof row.end !== "number") return [];
                return [{ word: row.word, start: row.start, end: row.end }];
              })
            : [];
          finish({
            ok: true,
            text: parsed.text,
            audioSec: typeof parsed.audioSec === "number" ? parsed.audioSec : null,
            sttSec: typeof parsed.sttSec === "number" ? parsed.sttSec : null,
            model: typeof parsed.model === "string" ? parsed.model : null,
            words,
          });
          return;
        }
        finish({ ok: false, error: parsed.error || "cohere failed" });
      } catch {
        finish({ ok: false, error: "cohere output was not JSON" });
      }
    });

    const timer = setTimeout(
      () => finish({ ok: false, error: "cohere budget" }),
      Math.max(1_000, waitMs)
    );

    child.stdin?.on("error", () => {
      /* EPIPE when the child dies early; the close handler reports it. */
    });
    child.stdin?.end(audio);
  });
}

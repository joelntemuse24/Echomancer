"use client";

import { useEffect, useState, useRef } from "react";
import { Upload, Loader2 } from "lucide-react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { AuthControls } from "@/components/auth-controls";
import { useViewerIdentity } from "@/components/viewer-identity";
import { PublicFooter } from "@/components/public-footer";
import { SonalitStackedLockup } from "@/components/sonalit-logo";
import {
  SUPPORTED_DOCUMENT_ACCEPT,
} from "@/lib/document-formats";
import {
  validateBookFilePick,
  type FilePickResult,
} from "@/lib/file-pick";
import { PASTE_MAX_CHARS, PASTE_MIN_CHARS } from "@/lib/paste-limits";
import { bookTitleFromFileName } from "@/lib/book-title";
import { checkPublicHttpUrl } from "@/lib/public-url";
import {
  requestKokoroPageWarm,
  requestKokoroPrewarm,
  requestOmniVoicePageWarm,
  requestOmniVoicePrewarm,
} from "@/lib/capacity/client";
import { useReadingVoice } from "@/hooks/use-reading-voice";
import { networkOrParseError, uploadBookFile } from "@/lib/upload-client";
import { warmJobs } from "@/lib/nav/screen-cache";
import { LANDING } from "@/lib/ux-copy";

type IntakeMode = "document" | "paste";
type PasteKind = "text" | "url";

export function LandingPage() {
  const router = useRouter();
  const identity = useViewerIdentity();
  const { ready, error, catalogVoiceId } = useReadingVoice();
  const [mode, setMode] = useState<IntakeMode>("document");
  const [bookFile, setBookFile] = useState<File | null>(null);
  const [bookReading, setBookReading] = useState(false);
  const [bookUploadPct, setBookUploadPct] = useState<number | null>(null);
  const [bookUploadReading, setBookUploadReading] = useState(false);
  const [pasteKind, setPasteKind] = useState<PasteKind>("text");
  const [pastedText, setPastedText] = useState("");
  const [pasteTitle, setPasteTitle] = useState("");
  const [pasteUrl, setPasteUrl] = useState("");
  const [isDraggingBook, setIsDraggingBook] = useState(false);
  const [isUploading, setIsUploading] = useState(false);
  const dragCounter = useRef(0);

  useEffect(() => {
    warmJobs();
  }, []);

  useEffect(() => {
    if (!ready || error) return;
    // A signed-in saved clone starts its GPU while the file is still being
    // chosen. The hold is the short page-open one. Upload lengthens it.
    if (catalogVoiceId?.startsWith("clone:")) {
      if (identity?.signedIn) requestOmniVoicePageWarm(catalogVoiceId, true);
      return;
    }
    // Stock Kokoro, including the Drew default when nothing is saved.
    requestKokoroPageWarm(catalogVoiceId ?? null);
  }, [identity?.signedIn, ready, error, catalogVoiceId]);

  const pasteLen = pastedText.trim().length;
  const urlCheck = checkPublicHttpUrl(pasteUrl);
  const canSubmitDocument = Boolean(bookFile) && !bookReading;
  const canSubmitPaste =
    pasteKind === "url"
      ? pasteUrl.trim().length > 0 && urlCheck.ok
      : pasteLen >= PASTE_MIN_CHARS && pasteLen <= PASTE_MAX_CHARS;
  const canSubmit =
    mode === "document" ? canSubmitDocument : canSubmitPaste;

  const handleBookFile = async (file: File | undefined) => {
    if (!file) return;
    // A silent bail here is what a Drive pick looked like on Android:
    // nothing happened at all. Every path below ends in a message or a
    // set state, and the file itself is read right now, while the pick
    // is still fresh.
    setBookReading(true);
    try {
      const verdict: FilePickResult = await validateBookFilePick(file);
      if (!verdict.ok) {
        toast.error(verdict.message);
        return;
      }
      setBookFile(file);
      setMode("document");
    } catch (error: unknown) {
      // The pick-time read itself failed (Drive file not downloadable).
      toast.error(networkOrParseError(error));
    } finally {
      setBookReading(false);
    }
  };

  const handleBookDrop = (e: React.DragEvent) => {
    e.preventDefault();
    dragCounter.current = 0;
    setIsDraggingBook(false);
    if (!isUploading && !bookReading) void handleBookFile(e.dataTransfer.files[0]);
  };

  const goToVoice = (data: {
    storagePath?: string;
    fileName?: string;
    charCount?: number;
    chars?: number;
    uploadId?: string;
  }) => {
    const chars = data.charCount ?? data.chars ?? 0;
    const q = new URLSearchParams({
      pdfPath: data.storagePath || "",
      pdfName: bookTitleFromFileName(data.fileName),
    });
    if (chars) q.set("charCount", String(chars));
    if (data.uploadId) q.set("uploadId", data.uploadId);
    router.push(`/dashboard/voice?${q.toString()}`);
  };

  const handleSubmitDocument = async () => {
    if (!bookFile) {
      toast.error("Choose a book first.");
      return;
    }
    setIsUploading(true);
    setBookUploadReading(true);
    setBookUploadPct(null);
    try {
      const data = await uploadBookFile(bookFile, {
        background: true,
        onPhase: (phase) => setBookUploadReading(phase === "reading"),
        onProgress: (fraction) =>
          setBookUploadPct(Math.max(1, Math.round(fraction * 100))),
      });
      // The row exists; the bytes and the read continue in the background.
      goToVoice(data);
    } catch (error: unknown) {
      toast.error(networkOrParseError(error));
    } finally {
      setIsUploading(false);
      setBookUploadReading(false);
      setBookUploadPct(null);
    }
  };

  const handleSubmitPaste = async () => {
    const title = pasteTitle.trim() || undefined;
    let payload: { text?: string; url?: string; title?: string };

    if (pasteKind === "url") {
      const checked = checkPublicHttpUrl(pasteUrl);
      if (!checked.ok) {
        toast.error(checked.message);
        return;
      }
      payload = { url: checked.url.href, title };
    } else {
      const text = pastedText.trim();
      if (text.length < PASTE_MIN_CHARS) {
        toast.error(`Paste at least ${PASTE_MIN_CHARS} characters.`);
        return;
      }
      if (text.length > PASTE_MAX_CHARS) {
        toast.error(
          `Too long. Maximum is ${PASTE_MAX_CHARS.toLocaleString()} characters.`
        );
        return;
      }
      payload = { text, title };
    }

    setIsUploading(true);
    try {
      const res = await fetch("/api/text/upload", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Couldn't save that. Try again.");
      goToVoice(data);
    } catch (error: unknown) {
      toast.error(
        error instanceof Error ? error.message : "Couldn't save that. Try again."
      );
    } finally {
      setIsUploading(false);
    }
  };

  const handleSubmit = async () => {
    // Upload is an explicit start. It lengthens a page-open warm to the
    // full hold. Drew and the other stock voices do not.

    if (catalogVoiceId?.startsWith("clone:")) {
      requestOmniVoicePrewarm(catalogVoiceId);
    } else {
      requestKokoroPrewarm(catalogVoiceId ?? "", "action");
    }
    // A file, pasted text, and a link all confirm on this page, then open
    // the voice step. Paste does not skip a review the others have.
    if (mode === "paste") await handleSubmitPaste();
    else await handleSubmitDocument();
  };

  const handleDragEnter = (e: React.DragEvent) => {
    e.preventDefault();
    dragCounter.current += 1;
    setIsDraggingBook(true);
  };

  const handleDragLeave = (e: React.DragEvent) => {
    e.preventDefault();
    dragCounter.current -= 1;
    if (dragCounter.current === 0) {
      setIsDraggingBook(false);
    }
  };

  const chooseHint = (() => {
    if (isUploading || canSubmit) return null;
    if (mode === "document") return null;
    if (pasteKind === "url") {
      return pasteUrl.trim() ? null : LANDING.needLink;
    }
    return pasteLen > 0 ? null : `At least ${PASTE_MIN_CHARS} characters.`;
  })();

  const ctaLabel = isUploading
    ? mode === "paste"
      ? pasteKind === "url"
        ? "Reading…"
        : "Saving…"
      : bookUploadReading
        ? "Reading…"
        : bookUploadPct != null
          ? `Uploading… ${bookUploadPct}%`
          : "Uploading…"
    : LANDING.createCta;

  return (
    <div className="min-h-screen text-foreground font-serif flex flex-col">
      <nav className="relative z-50 flex items-center justify-end gap-6 px-8 py-8 font-sans">
        <AuthControls identity={identity} callbackUrl="/" />
      </nav>

      <main className="px-5 pb-20 pt-14 sm:px-8 sm:pt-24">
        <div className="mx-auto max-w-lg space-y-10 sm:space-y-14 text-center">
          <div>
            <h1>
              <SonalitStackedLockup className="text-5xl sm:text-6xl" />
              <span className="sr-only"> — document to audiobook</span>
            </h1>
          </div>

          <div className="space-y-5 font-sans">
            <div className="flex justify-center gap-10 text-sm">
              <button
                type="button"
                onClick={() => setMode("document")}
                aria-pressed={mode === "document"}
                disabled={isUploading}
                className={`tap pb-1 transition-colors ${
                  mode === "document"
                    ? "border-b border-copper text-foreground"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                {LANDING.uploadTab}
              </button>
              <button
                type="button"
                onClick={() => setMode("paste")}
                aria-pressed={mode === "paste"}
                disabled={isUploading}
                className={`tap pb-1 transition-colors ${
                  mode === "paste"
                    ? "border-b border-copper text-foreground"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                {LANDING.pasteTab}
              </button>
            </div>

            {mode === "document" ? (
              <div
                onDrop={handleBookDrop}
                onDragOver={(e) => e.preventDefault()}
                onDragEnter={handleDragEnter}
                onDragLeave={handleDragLeave}
                className={`group relative rounded-xl px-5 py-8 transition-colors has-[:focus-visible]:outline has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-4 has-[:focus-visible]:outline-foreground ${
                  isDraggingBook ? "bg-accent" : "bg-background"
                }`}
              >
                <input
                  type="file"
                  accept={SUPPORTED_DOCUMENT_ACCEPT}
                  aria-label={bookFile ? "Change file" : "Choose a file"}
                  aria-describedby={bookFile ? "book-pick-name" : "book-formats"}
                  disabled={isUploading || bookReading}
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    // Reset so picking the same Drive file again still fires.
                    e.target.value = "";
                    void handleBookFile(file);
                  }}
                  className="absolute inset-0 h-full w-full cursor-pointer opacity-0 disabled:cursor-wait"
                />
                <div className="text-center space-y-3">
                  <Upload
                    aria-hidden="true"
                    className="w-5 h-5 mx-auto text-muted-foreground group-hover:text-foreground transition-colors"
                  />
                  <div id="book-pick-name" className="break-all text-sm font-medium" data-testid="book-pick-state" role="status">
                    {bookReading ? "Checking file…" : bookFile?.name ?? "Choose a file"}
                  </div>
                  {bookFile ? (
                    <span className="text-sm text-muted-foreground underline underline-offset-4">Change file</span>
                  ) : (
                    <p id="book-formats" className="text-xs text-muted-foreground">
                      PDF, EPUB, Word, text, and Kindle files
                    </p>
                  )}
                </div>
              </div>
            ) : (
              <div className="text-left space-y-3">
                <div className="flex gap-6 text-xs">
                  <button
                    type="button"
                    onClick={() => setPasteKind("text")}
                    aria-pressed={pasteKind === "text"}
                    className={`tap pb-1 transition-colors ${
                      pasteKind === "text"
                        ? "border-b border-copper text-foreground"
                        : "text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    {LANDING.pasteTextOption}
                  </button>
                  <button
                    type="button"
                    onClick={() => setPasteKind("url")}
                    aria-pressed={pasteKind === "url"}
                    className={`tap pb-1 transition-colors ${
                      pasteKind === "url"
                        ? "border-b border-copper text-foreground"
                        : "text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    {LANDING.pasteUrlOption}
                  </button>
                </div>
                <input
                  value={pasteTitle}
                  onChange={(e) => setPasteTitle(e.target.value)}
                  placeholder="Title"
                  maxLength={200}
                  className="w-full h-11 px-3 bg-secondary text-sm outline-none focus:bg-accent"
                  aria-label="Title"
                />
                {pasteKind === "url" ? (
                  <>
                    <input
                      value={pasteUrl}
                      onChange={(e) => setPasteUrl(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          e.preventDefault();
                          void handleSubmit();
                        }
                      }}
                      placeholder={LANDING.pasteUrlPlaceholder}
                      inputMode="url"
                      autoCapitalize="off"
                      autoCorrect="off"
                      spellCheck={false}
                      className="w-full h-11 px-3 bg-secondary text-sm outline-none focus:bg-accent"
                      aria-label="Link"
                    />
                    {pasteUrl.trim() && !urlCheck.ok ? (
                      <div className="text-[11px] text-muted-foreground">
                        {urlCheck.message}
                      </div>
                    ) : null}
                  </>
                ) : (
                  <>
                    <textarea
                      value={pastedText}
                      onChange={(e) => setPastedText(e.target.value)}
                      placeholder="Paste text"
                      rows={10}
                      className="w-full min-h-[220px] px-3 py-2 bg-secondary text-sm leading-relaxed resize-y outline-none focus:bg-accent"
                      aria-label="Text"
                    />
                    {pasteLen > 0 &&
                    (pasteLen < PASTE_MIN_CHARS ||
                      pasteLen > PASTE_MAX_CHARS * 0.9) ? (
                      <div
                        className="text-[11px] text-muted-foreground"
                        role={pasteLen > PASTE_MAX_CHARS ? "alert" : undefined}
                      >
                        <span>
                          {pasteLen.toLocaleString()} /{" "}
                          {PASTE_MAX_CHARS.toLocaleString()}
                        </span>
                        {pasteLen < PASTE_MIN_CHARS ? (
                          <span> · At least {PASTE_MIN_CHARS}</span>
                        ) : null}
                      </div>
                    ) : null}
                  </>
                )}
              </div>
            )}

            {mode === "paste" || bookFile || isUploading ? (
              <button
                type="button"
                onClick={handleSubmit}
                disabled={isUploading || !canSubmit}
                className="inline-flex min-h-11 min-w-24 items-center justify-center gap-2 rounded-full px-6 py-2.5 text-sm bg-foreground text-background hover:bg-foreground/85 transition-colors disabled:cursor-not-allowed disabled:bg-muted disabled:text-muted-foreground"
              >
                {isUploading ? (
                  <Loader2 className="w-4 h-4 animate-spin" />
                ) : null}
                {ctaLabel}
              </button>
            ) : null}
            <span className="sr-only" role="status">{isUploading ? ctaLabel : ""}</span>
            {chooseHint ? (
              <p className="text-xs text-muted-foreground">{chooseHint}</p>
            ) : null}
          </div>
        </div>
      </main>

      <PublicFooter />
    </div>
  );
}

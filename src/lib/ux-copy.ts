/**
 * Customer-facing product language.
 * Prefer these over internal terms (stream / takehome / budget).
 */

export const UX = {
  /** Per-voice play control: short stock demo, not the uploaded book. */
  preview: "Play",
  /** Voice-step primary. Visible label on the continue control. */
  makeAudiobook: "Create",

  liveListenStop: "Stop",
  saveFullBook: "Save the book",
  fullBookStarted: "Saving the book…",

  listening: "Listening",
  ready: "Ready",
  generating: "Generating",
  starting: "Generating",
  failed: "Failed",
  /** A book the listener stopped. Deleted books are not in the library. */
  cancelled: "Stopped",
  readyToPlay: "Ready to play",

  listeningPaused: "This listen stops here. Save the book.",
  /** iOS opens the file so Share → Save to Files can keep it. */
  downloadOpened: "Save it from the share menu.",
} as const;

/** One quiet line under the waiting dots. */
export const WAIT = {
  ingest: ["Reading your book"],
  queued: ["Waiting to start"],
  generating: ["Making the audiobook"],
  startingEngine: ["Starting the clone voice…"],
} as const;

/**
 * One word per real stage. These are the words a listener sees while the
 * book is being made, so each names what the machine is actually doing:
 * `Reading` the file, `Queued` behind another book, `Rendering` speech,
 * `Mastering` the loudness pass, `Joining` the finished file.
 */
export const STAGE = {
  reading: "Reading",
  queued: "Queued",
  rendering: "Rendering",
  mastering: "Mastering",
  joining: "Joining",
  ready: "Ready",
} as const;

export type StageId = keyof typeof STAGE;

/**
 * Shown when the control endpoint keeps answering 5xx and no section exists.
 * A processing clone book with no section otherwise stays on
 * {@link WAIT.startingEngine}, which is what hid this for minutes.
 */
export const CLONE_ENGINE_FAILED = "The voice engine didn't start. Try again.";

/**
 * A clone book that has been claimed and has not produced a section yet.
 * Extract (`waiting`, or `waiting_for_text`) is a different wait.
 */
export function voiceEngineStarting(job: {
  catalog_voice_id?: string | null;
  status?: string | null;
  waiting_for_text?: boolean | null;
  generation_started_at?: number | null;
  first_section_at?: number | null;
  audio_url?: string | null;
  segments?: Array<{ path?: string | null; status?: string | null }> | null;
}): boolean {
  if (job.waiting_for_text) return false;
  if (job.status !== "processing" && !(job.status === "queued" && job.generation_started_at)) return false;
  const voice = job.catalog_voice_id ?? "";
  if (!voice.startsWith("clone:")) return false;
  if (job.first_section_at) return false;
  if (job.audio_url) return false;
  if ((job.segments ?? []).some((segment) => segment.status === "ready" && segment.path)) {
    return false;
  }
  return true;
}

/**
 * The line under the title on the main player and in focus mode.
 * A clone with no section yet says the engine is starting; otherwise the
 * narration line (including Stopped) is the same on both surfaces.
 */
export function playerStatusLine(
  job: Parameters<typeof voiceEngineStarting>[0],
  narrationLine: string | null
): string | null {
  if (voiceEngineStarting(job)) return WAIT.startingEngine[0];
  return narrationLine;
}

/** Voice step. Stock names stay on screen; clone is a row under them. */
export const VOICE_PATH = {
  title: "Voice",
  cloneTitle: "Clone a voice",
  yourVoices: "Your voices",
  /** Visible mark on a `clone:` row in the main list and the clone panel. */
  cloneMark: "Your clone",
  cloneUnavailable: "Cloning isn't available right now.",
  stockUnavailable: "Voices aren't available right now.",
} as const;

/** Landing + chrome verbs. Keep these dry — no immersion copy. */
export const LANDING = {
  createCta: "Choose a voice",
  needBook: "Upload a book to choose a voice.",
  needLink: "Paste a full http or https link.",
  signInCta: "Sign in",
  uploadTab: "Upload",
  pasteTab: "Paste",
  pasteTextOption: "Text",
  pasteUrlOption: "Link",
  pasteUrlPlaceholder: "https://",
} as const;

/** /sign-in controls and the emailed-link confirm page. */
export const SIGN_IN = {
  title: "Sign in",
  google: "Google",
  emailPlaceholder: "you@example.com",
  emailCta: "Email a link",
  emailSending: "Sending…",
  sentTitle: "Check your inbox",
  sentBody: "A link is coming. Once, for 15 minutes.",
  sentRetry: "Different address",
  divider: "or",
  expired: "That link expired. Request a new one.",
  invalid: "Sign-in didn't finish. Request a new link.",
  confirmTitle: "Sign in",
  confirmCta: "Sign in",
  confirmMissing: "This link is incomplete. Request a new one.",
  unavailable: "Sign-in isn't available right now.",
} as const;

/** Signed-in account menu. Provider names stay out of the trigger label. */
export const NAV = {
  account: "Account",
  settings: "Settings",
  voices: "Voices",
  library: "Library",
  darkMode: "Dark mode",
  signOut: "Sign out",
  /** Header plus. Accessible name, tooltip, and visible label. */
  newBook: "New book",
} as const;

/**
 * Public /privacy statement. Facts only: what the product actually stores.
 */
export const PRIVACY = {
  title: "Privacy",
  intro:
    "Echomancer turns a book, pasted text, or a link into an audiobook.",
  accounts:
    "A cookie on this browser holds your library until you sign in. It is not an account. Google stores your name, email, and photo. Email stores your address and one link, sent by Resend. One address is one account. Signing in moves those books. Signing out starts a new cookie.",
  books:
    "We keep the file and its text until you delete the book. Deleting removes the audio. The file goes when nothing else of yours uses it.",
  processing:
    "We send the text out to clean it, suggest a narrator, and speak it.",
  audio:
    "A short listen is not saved in full. The finished book is, so you can play and download it. A clone also sends that voice.",
  clones: "A voice sample is only for your clone. Not for anyone else's books.",
  storage:
    "Audio and files are on Cloudflare (R2). Title, voice, and progress are in Turso. No ad profile.",
  selling: "We don't sell your data, books, voice, or email.",
  retention:
    "Books, audio, and samples stay until you delete them. No expiry. Google details stay while you are signed in.",
  review: "We may review anonymized text to improve narration.",
  contact: "Questions: ntemusejoel@gmail.com",
} as const;

export type LibraryStatus =
  | "ready"
  | "generating"
  | "starting"
  | "failed"
  | "cancelled"
  | "ready_to_play"
  | "listening";

export function libraryStatus(job: {
  status: string;
  job_kind?: string | null;
  segments?: Array<{ status: string }> | null;
}): { id: LibraryStatus; label: string } {
  // A stopped book is distinct from `failed`: nothing went wrong, so
  // offering "Retry" for it would misread the listener's intent.
  if (job.status === "cancelled") {
    return { id: "cancelled", label: UX.cancelled };
  }
  if (job.status === "failed") return { id: "failed", label: UX.failed };
  if (job.status === "ready") return { id: "ready", label: UX.ready };
  if (job.job_kind === "stream") {
    return { id: "listening", label: UX.listening };
  }
  if (
    (job.status === "processing" ||
      job.status === "queued" ||
      job.status === "waiting") &&
    job.segments?.some((s) => s.status === "ready")
  ) {
    return { id: "ready_to_play", label: UX.readyToPlay };
  }
  if (
    job.status === "queued" ||
    job.status === "waiting" ||
    job.status === "processing"
  ) {
    return { id: "generating", label: UX.generating };
  }
  return { id: "generating", label: UX.generating };
}

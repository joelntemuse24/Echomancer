/**
 * One Studio audition at a time. Playing a preview pauses the book, and
 * starting the book stops the preview.
 */

type StopFn = () => void;

let activeStop: StopFn | null = null;
let previewAudio: HTMLAudioElement | null = null;
let mixBed: HTMLAudioElement | null = null;
let mixVoice: HTMLAudioElement | null = null;
let mixContext: AudioContext | null = null;
let mixBedGain: GainNode | null = null;

export function dbToGain(db: number): number {
  if (!Number.isFinite(db)) return 1;
  return Math.min(4, Math.max(0, 10 ** (db / 20)));
}

function releasePreviewAudio(): void {
  if (!previewAudio) return;
  previewAudio.pause();
  previewAudio.src = "";
  previewAudio = null;
}

function releaseMixGraph(): void {
  if (mixVoice) {
    mixVoice.pause();
    mixVoice.src = "";
    mixVoice = null;
  }
  if (mixBed) {
    mixBed.pause();
    mixBed.src = "";
    mixBed = null;
  }
  mixBedGain = null;
  if (mixContext) {
    void mixContext.close().catch(() => undefined);
    mixContext = null;
  }
}

export function stopStudioAudition(): void {
  const stop = activeStop;
  activeStop = null;
  stop?.();
  releasePreviewAudio();
  releaseMixGraph();
}

export function pauseMainPlayer(audio: HTMLAudioElement | null | undefined): void {
  audio?.pause();
}

export async function playStudioBlob(
  blob: Blob,
  opts?: { playbackRate?: number; volumeDb?: number; onEnded?: () => void }
): Promise<HTMLAudioElement> {
  stopStudioAudition();
  const url = URL.createObjectURL(blob);
  const audio = new Audio(url);
  previewAudio = audio;
  audio.playbackRate = opts?.playbackRate && opts.playbackRate > 0 ? opts.playbackRate : 1;
  audio.volume = Math.min(1, dbToGain(opts?.volumeDb ?? 0));
  let finished = false;
  const finish = (notify: boolean) => {
    if (finished) return;
    finished = true;
    URL.revokeObjectURL(url);
    if (previewAudio === audio) previewAudio = null;
    if (activeStop === stop) activeStop = null;
    if (notify) opts?.onEnded?.();
  };
  const stop = () => {
    audio.pause();
    finish(true);
  };
  activeStop = stop;
  audio.addEventListener("ended", () => finish(true), { once: true });
  try {
    await audio.play();
  } catch (error) {
    audio.pause();
    finish(false);
    throw error;
  }
  return audio;
}

export async function playStudioUrl(
  url: string,
  opts?: { playbackRate?: number; volumeDb?: number; onEnded?: () => void }
): Promise<HTMLAudioElement> {
  stopStudioAudition();
  const audio = new Audio(url);
  previewAudio = audio;
  audio.playbackRate = opts?.playbackRate && opts.playbackRate > 0 ? opts.playbackRate : 1;
  audio.volume = Math.min(1, dbToGain(opts?.volumeDb ?? 0));
  let finished = false;
  const finish = (notify: boolean) => {
    if (finished) return;
    finished = true;
    if (previewAudio === audio) previewAudio = null;
    if (activeStop === stop) activeStop = null;
    if (notify) opts?.onEnded?.();
  };
  const stop = () => {
    audio.pause();
    finish(true);
  };
  activeStop = stop;
  audio.addEventListener("ended", () => finish(true), { once: true });
  try {
    await audio.play();
  } catch (error) {
    audio.pause();
    finish(false);
    throw error;
  }
  return audio;
}

export function setMusicBedGain(volumeDb: number): void {
  if (mixBedGain) {
    mixBedGain.gain.value = dbToGain(volumeDb);
  } else if (mixBed) {
    mixBed.volume = Math.min(1, dbToGain(volumeDb));
  }
}

export async function playMusicMix(input: {
  narrationUrl: string;
  bedUrl: string;
  bedVolumeDb: number;
  onEnded?: () => void;
}): Promise<void> {
  stopStudioAudition();
  const voice = new Audio(input.narrationUrl);
  const bed = new Audio(input.bedUrl);
  mixVoice = voice;
  mixBed = bed;
  bed.loop = true;
  try {
    const context = new AudioContext();
    mixContext = context;
    const voiceNode = context.createMediaElementSource(voice);
    const bedNode = context.createMediaElementSource(bed);
    const gain = context.createGain();
    mixBedGain = gain;
    gain.gain.value = dbToGain(input.bedVolumeDb);
    voiceNode.connect(context.destination);
    bedNode.connect(gain);
    gain.connect(context.destination);
    if (context.state === "suspended") await context.resume();
  } catch {
    mixBedGain = null;
    if (mixContext) {
      void mixContext.close().catch(() => undefined);
      mixContext = null;
    }
    bed.volume = Math.min(1, dbToGain(input.bedVolumeDb));
  }
  let finished = false;
  const finish = (notify: boolean) => {
    if (finished) return;
    finished = true;
    voice.pause();
    bed.pause();
    if (mixVoice === voice) mixVoice = null;
    if (mixBed === bed) mixBed = null;
    mixBedGain = null;
    if (mixContext) {
      void mixContext.close().catch(() => undefined);
      mixContext = null;
    }
    if (activeStop === stop) activeStop = null;
    if (notify) input.onEnded?.();
  };
  const stop = () => finish(true);
  activeStop = stop;
  voice.addEventListener("ended", () => finish(true), { once: true });
  try {
    await Promise.all([voice.play(), bed.play()]);
  } catch (error) {
    finish(false);
    throw error;
  }
}

export function studioAuditionPlaying(): boolean {
  return Boolean(
    (previewAudio && !previewAudio.paused) ||
      (mixVoice && !mixVoice.paused) ||
      (mixBed && !mixBed.paused)
  );
}

/** Test helper: current Web Audio bed gain, or null when the fallback path is active. */
export function studioMixBedGainValue(): number | null {
  return mixBedGain ? mixBedGain.gain.value : null;
}

/** Test helper: whether a mix AudioContext is still open. */
export function studioMixContextOpen(): boolean {
  return mixContext != null;
}

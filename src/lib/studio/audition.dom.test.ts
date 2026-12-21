/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  playMusicMix,
  playStudioBlob,
  setMusicBedGain,
  stopStudioAudition,
  studioMixBedGainValue,
  studioMixContextOpen,
} from "@/lib/studio/audition";

class FakeAudio {
  src: string;
  playbackRate = 1;
  volume = 1;
  paused = true;
  loop = false;
  private listeners = new Map<string, Set<() => void>>();
  playImpl: () => Promise<void> = async () => {
    this.paused = false;
  };

  constructor(src = "") {
    this.src = src;
    createdAudio.push(this);
  }

  play(): Promise<void> {
    return this.playImpl();
  }

  pause(): void {
    this.paused = true;
  }

  addEventListener(type: string, listener: () => void): void {
    const set = this.listeners.get(type) ?? new Set();
    set.add(listener);
    this.listeners.set(type, set);
  }

  dispatch(type: string): void {
    for (const listener of this.listeners.get(type) ?? []) listener();
  }
}

class FakeGain {
  gain = { value: 1 };
  connect(): void {}
}

class FakeContext {
  state = "running";
  destination = {};
  closed = false;
  gain = new FakeGain();
  createMediaElementSource(): { connect: () => void } {
    return { connect() {} };
  }
  createGain(): FakeGain {
    lastGain = this.gain;
    return this.gain;
  }
  resume(): Promise<void> {
    return Promise.resolve();
  }
  close(): Promise<void> {
    this.closed = true;
    return Promise.resolve();
  }
}

const createdAudio: FakeAudio[] = [];
let lastGain: FakeGain | null = null;

beforeEach(() => {
  createdAudio.length = 0;
  lastGain = null;
  vi.stubGlobal("Audio", FakeAudio);
  vi.stubGlobal("AudioContext", FakeContext);
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:studio-preview");
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
});

afterEach(() => {
  stopStudioAudition();
  vi.unstubAllGlobals();
});

describe("studio audition lifecycle", () => {
  it("applies bed gain once when Web Audio is active", async () => {
    await playMusicMix({
      narrationUrl: "/voice.mp3",
      bedUrl: "/bed.mp3",
      bedVolumeDb: -12,
    });
    expect(studioMixBedGainValue()).toBeCloseTo(10 ** (-12 / 20), 5);
    expect(createdAudio[1]?.volume).toBe(1);
    setMusicBedGain(-12);
    expect(lastGain?.gain.value).toBeCloseTo(10 ** (-12 / 20), 5);
    expect(createdAudio[1]?.volume).toBe(1);
  });

  it("cleans the mix graph when narration ends and notifies once", async () => {
    const onEnded = vi.fn();
    await playMusicMix({
      narrationUrl: "/voice.mp3",
      bedUrl: "/bed.mp3",
      bedVolumeDb: -6,
      onEnded,
    });
    expect(studioMixContextOpen()).toBe(true);
    createdAudio[0]?.dispatch("ended");
    expect(studioMixContextOpen()).toBe(false);
    expect(onEnded).toHaveBeenCalledTimes(1);
    createdAudio[0]?.dispatch("ended");
    stopStudioAudition();
    expect(onEnded).toHaveBeenCalledTimes(1);
  });

  it("revokes a blob URL when play() rejects", async () => {
    vi.stubGlobal(
      "Audio",
      class extends FakeAudio {
        override playImpl = async () => {
          throw new Error("play blocked");
        };
      }
    );
    await expect(playStudioBlob(new Blob(["clip"]))).rejects.toThrow(/play blocked/);
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:studio-preview");
  });
});

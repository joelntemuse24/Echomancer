/**
 * Chapter anchoring for a long book. The walk is CPU on the speakable text
 * and must not run on the take-home worker's event loop.
 */
import { parentPort, workerData } from "node:worker_threads";
import {
  anchorChapterTree,
  type PlaybackSourceChapter,
} from "@/lib/player/playback-chapters";

const input = workerData as { chapters: PlaybackSourceChapter[]; text: string };
parentPort?.postMessage(anchorChapterTree(input.chapters, input.text));

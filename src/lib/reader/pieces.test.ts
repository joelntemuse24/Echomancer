import { expect, it } from "vitest";
import { readerPieceSpans, splitReaderSpeech } from "./pieces";
import { OMNIVOICE_SECTION_CHARS_MIN } from "../tts/section-size";

it("keeps ordinary sentences, abbreviations, paragraphs and source offsets", () => {
  const text = "  Dr. King speaks.\n\nHello!  ";
  expect(readerPieceSpans(text)).toEqual([{ start: 2, end: 18 }, { start: 20, end: 26 }]);
  expect(readerPieceSpans("  \n")).toEqual([]);
});

it("gives independently dispatchable spans for an overlong sentence", () => {
  const text = "A. " + "long word ".repeat(500) + "end. Next.";
  const pieces = readerPieceSpans(text).map(({ start, end }) => text.slice(start, end));
  expect(pieces.length).toBeGreaterThan(3);
  expect(pieces.join(" ")).toBe(text);
  expect(pieces.every((piece) => piece.length <= OMNIVOICE_SECTION_CHARS_MIN)).toBe(true);
  expect(pieces.at(-1)).toBe("Next.");
});

it("never tears a surrogate pair in an unbroken source or expanded speech", () => {
  const text = "a" + "🌍".repeat(1200);
  const pieces = readerPieceSpans(text).map(({ start, end }) => text.slice(start, end));
  expect(pieces.join("")).toBe(text);
  expect(pieces.every((part) => !/[\uD800-\uDFFF]/u.test(part))).toBe(true);
  expect(splitReaderSpeech(text, OMNIVOICE_SECTION_CHARS_MIN)).toEqual(pieces);
});

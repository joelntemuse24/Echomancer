import { describe, expect, it } from "vitest";
import {
  chapterHeadingOrdinal,
  isChapterHeading,
  playbackHeadingFlags,
  toSpeakableText,
} from "./speakable-text";

/**
 * Typical first-page extract of Vaswani et al. (Attention Is All You Need):
 * title, author/affiliation/email stack, conference header, then the Abstract.
 * Mirrors what unpdf + normalizeExtractedText emit (soft wraps already joined).
 */
export const ATTENTION_PAGE_1_FIXTURE = `
Attention Is All You Need

Ashish Vaswani∗
Google Brain
avaswani@google.com

Noam Shazeer∗
Google Brain
noam@google.com

Niki Parmar∗
Google Research
niki@google.com

Jakob Uszkoreit∗
Google Research
usz@google.com

Llion Jones∗
Google Research
llion@google.com

Aidan N. Gomez∗†
University of Toronto
aidan@cs.toronto.edu

Łukasz Kaiser∗
Google Brain
lukaszkaiser@google.com

Illia Polosukhin∗‡
illia.polosukhin@gmail.com

31st Conference on Neural Information Processing Systems (NIPS 2017), Long Beach, CA, USA.

Abstract

The dominant sequence transduction models are based on complex recurrent or convolutional neural networks that include an encoder and a decoder. The best performing models also connect the encoder and decoder through an attention mechanism. We propose a new simple network architecture, the Transformer, based solely on attention mechanisms, dispensing with recurrence and convolutions entirely.

1 Introduction

Recurrent neural networks, long short-term memory and gated recurrent neural networks in particular, have been firmly established as state of the art approaches in sequence modeling and transduction problems such as language modeling and machine translation.

https://arxiv.org/abs/1706.03762
arXiv:1706.03762
doi:10.5555/3295222.3295349
ISSN 1049-5258
© 2017 Neural Information Processing Systems Foundation, Inc. All rights reserved.
`.trim();

/** Same page after PDF line-wrap join — title, authors, and emails in one block. */
export const ATTENTION_PAGE_1_GLUED = [
  "Attention Is All You Need Ashish Vaswani∗ Google Brain avaswani@google.com Noam Shazeer∗ Google Brain noam@google.com Niki Parmar∗ Google Research niki@google.com Jakob Uszkoreit∗ Google Research usz@google.com Llion Jones∗ Google Research llion@google.com Aidan N. Gomez∗† University of Toronto aidan@cs.toronto.edu Łukasz Kaiser∗ Google Brain lukaszkaiser@google.com Illia Polosukhin∗‡ illia.polosukhin@gmail.com 31st Conference on Neural Information Processing Systems (NIPS 2017), Long Beach, CA, USA.",
  "Abstract",
  "The dominant sequence transduction models are based on complex recurrent or convolutional neural networks that include an encoder and a decoder. We propose a new simple network architecture, the Transformer, based solely on attention mechanisms.",
].join("\n\n");

/**
 * 4-page academic PDF after extract joined the whole file into one paragraph
 * (no blank lines). Production Trigger 20260902.4 still fed Fish this shape:
 * copyright grant, mashed title/authors, Equal contribution bios, dangling
 * "Work performed while at .", then a conference line that must not delete
 * Abstract + Introduction + later sections through EOF.
 */
export const ATTENTION_GLUED_FOUR_PAGE = [
  "Provided proper attribution is provided, Google hereby grants permission to reproduce the tables and figures in this paper solely for use in journalistic or scholarly works.",
  "Attention Is All You Need",
  "Ashish Vaswani∗ Google Brain avaswani@google.com",
  "Noam Shazeer∗ Google Brain noam@google.com",
  "Niki Parmar∗ Google Research niki@google.com",
  "Jakob Uszkoreit∗ Google Research usz@google.com",
  "Llion Jones∗ Google Research llion@google.com",
  "Aidan N. Gomez∗† University of Toronto aidan@cs.toronto.edu",
  "Łukasz Kaiser∗ Google Brain lukaszkaiser@google.com",
  "Illia Polosukhin∗‡ illia.polosukhin@gmail.com",
  "Equal contribution. Listing order is random. Jakob proposed replacing RNNs with self-attention and started the effort to evaluate this idea. Ashish, with Illia, designed and implemented the first Transformer models and have been crucial to the initial and ongoing work of this paper. Noam proposed scaled dot-product attention, multi-head attention and the parameter-free position representation and became the other person involved in nearly every detail. Niki designed, implemented, tuned and evaluated countless model variants in our original codebase and tensor2tensor. Llion also experimented with novel model variants, was responsible for our initial codebase, and efficient inference and visualizations. Lukasz and Aidan spent countless long days designing various parts of and implementing tensor2tensor, replacing our earlier codebase, greatly improving results and massively accelerating our research.",
  "† Work performed while at Google Brain. ‡ Work performed while at Google Research.",
  "31st Conference on Neural Information Processing Systems (NIPS 2017), Long Beach, CA, USA.",
  "Abstract",
  "The dominant sequence transduction models are based on complex recurrent or convolutional neural networks that include an encoder and a decoder. The best performing models also connect the encoder and decoder through an attention mechanism. We propose a new simple network architecture, the Transformer, based solely on attention mechanisms, dispensing with recurrence and convolutions entirely. Experiments on two machine translation tasks show these models to be superior in quality while being more parallelizable and requiring significantly less time to train.",
  "1 Introduction",
  "Recurrent neural networks, long short-term memory and gated recurrent neural networks in particular, have been firmly established as state of the art approaches in sequence modeling and transduction problems such as language modeling and machine translation. In this work we propose the Transformer, a model architecture eschewing recurrence and instead relying entirely on an attention mechanism to draw global dependencies between input and output.",
  "2 Background",
  "The goal of reducing sequential computation also forms the foundation of the Extended Neural GPU, ByteNet and ConvS2S, all of which use convolutional neural networks as basic building block, computing hidden representations in parallel for all input and output positions.",
  "https://arxiv.org/abs/1706.03762 arXiv:1706.03762 doi:10.5555/3295222.3295349 ISSN 1049-5258",
].join(" ");

describe("toSpeakableText", () => {
  it("speaks typographic ligatures as their letters", () => {
    const spoken = toSpeakableText("The ﬁrst diﬀerent ﬂag stayed in the oﬃce.");
    expect(spoken).toContain("first");
    expect(spoken).toContain("different");
    expect(spoken).toContain("flag");
    expect(spoken).toContain("office");
    expect(spoken).not.toMatch(/[\uFB00-\uFB06]/);
  });

  it("drops emails, URLs, and identifiers from Attention page-1 while keeping the abstract", () => {
    const spoken = toSpeakableText(ATTENTION_PAGE_1_FIXTURE);

    expect(spoken).toMatch(/Attention Is All You Need/);
    expect(spoken).toMatch(/Abstract/);
    expect(spoken).toMatch(/dominant sequence transduction/);
    expect(spoken).toMatch(/Transformer/);
    expect(spoken).toMatch(/1 Introduction/);
    expect(spoken).toMatch(/Recurrent neural networks/);

    expect(spoken).not.toMatch(/@/);
    expect(spoken).not.toMatch(/avaswani/i);
    expect(spoken).not.toMatch(/google\.com/i);
    expect(spoken).not.toMatch(/toronto\.edu/i);
    expect(spoken).not.toMatch(/gmail\.com/i);
    expect(spoken).not.toMatch(/https?:\/\//i);
    expect(spoken).not.toMatch(/arxiv/i);
    expect(spoken).not.toMatch(/doi:\s*10/i);
    expect(spoken).not.toMatch(/ISSN/i);
    expect(spoken).not.toMatch(/©/);
    expect(spoken).not.toMatch(/copyright/i);
    expect(spoken).not.toMatch(/\bpunct\b/i);
  });

  it("does not leave email fragments that TTS would spell letter-by-letter", () => {
    const spoken = toSpeakableText(ATTENTION_PAGE_1_FIXTURE);
    expect(spoken.toLowerCase()).not.toContain("google.com");
    expect(spoken).not.toMatch(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/);
    // Domain leftovers after stripping @ (Fish spells these and says "punct" for ".")
    expect(spoken).not.toMatch(/\bgoogle\s*\.\s*com\b/i);
  });

  it("skips academic cover metadata when body prose follows", () => {
    const spoken = toSpeakableText(ATTENTION_PAGE_1_FIXTURE);
    expect(spoken).not.toMatch(/31st Conference/i);
    expect(spoken).not.toMatch(/Proceedings of/i);
    expect(spoken).not.toMatch(/Google Brain/i);
    expect(spoken).not.toMatch(/Google Research/i);
    expect(spoken).not.toMatch(/University of Toronto/i);
    expect(spoken).not.toMatch(/Ashish Vaswani/i);
    expect(spoken).not.toMatch(/Noam Shazeer/i);
  });

  it("cleans a glued title-page paragraph the same way", () => {
    const spoken = toSpeakableText(ATTENTION_PAGE_1_GLUED);
    expect(spoken).toMatch(/Attention Is All You Need/);
    expect(spoken).toMatch(/Abstract/);
    expect(spoken).toMatch(/dominant sequence transduction/);
    expect(spoken).not.toMatch(/@/);
    expect(spoken).not.toMatch(/google\.com/i);
    expect(spoken).not.toMatch(/31st Conference/i);
    expect(spoken).not.toMatch(/Google Brain/i);
    expect(spoken).not.toMatch(/Ashish Vaswani/i);
  });

  it("does not wipe Abstract and Introduction from a glued four-page Attention extract", () => {
    expect(ATTENTION_GLUED_FOUR_PAGE.includes("\n\n")).toBe(false);

    const spoken = toSpeakableText(ATTENTION_GLUED_FOUR_PAGE);

    expect(spoken).toMatch(/Attention Is All You Need/);
    expect(spoken).toMatch(/Abstract/);
    expect(spoken).toMatch(/dominant sequence transduction/);
    expect(spoken).toMatch(/Transformer/);
    expect(spoken).toMatch(/1 Introduction|Introduction/);
    expect(spoken).toMatch(/Recurrent neural networks/);
    expect(spoken).toMatch(/2 Background|Extended Neural GPU/);

    // Conference/venue tails must not delete from "31st Conference" through EOF.
    expect(spoken).toMatch(/eschewing recurrence/);
    expect(spoken).toMatch(/ByteNet and ConvS2S/);
    expect(toSpeakableText(spoken)).toBe(spoken);
  });

  it("drops leftover copyright, author-credit, and dangling affiliation footnotes from the glued extract", () => {
    const spoken = toSpeakableText(ATTENTION_GLUED_FOUR_PAGE);

    expect(spoken).not.toMatch(/Provided proper attribution/i);
    expect(spoken).not.toMatch(/grants permission to reproduce/i);
    expect(spoken).not.toMatch(/journalistic or scholarly/i);
    expect(spoken).not.toMatch(/Equal contribution/i);
    expect(spoken).not.toMatch(/Listing order is random/i);
    expect(spoken).not.toMatch(/Jakob proposed replacing RNNs/i);
    expect(spoken).not.toMatch(/Work performed while at/i);
    expect(spoken).not.toMatch(/31st Conference/i);
    expect(spoken).not.toMatch(/@/);
    expect(spoken).not.toMatch(/avaswani/i);
    expect(spoken).not.toMatch(/google\.com/i);
    expect(spoken).not.toMatch(/toronto\.edu/i);
    expect(spoken).not.toMatch(/gmail\.com/i);
    expect(spoken).not.toMatch(/https?:\/\//i);
    expect(spoken).not.toMatch(/arxiv/i);
    expect(spoken).not.toMatch(/doi:\s*10/i);
    expect(spoken).not.toMatch(/ISSN/i);
    expect(spoken).not.toMatch(/\bGoogle Brain\b/i);
    expect(spoken).not.toMatch(/Ashish Vaswani/i);
  });

  it("does not drop a glued paper because a proceedings phrase appears mid-document", () => {
    const glued = [
      "Attention Is All You Need avaswani@google.com Google Brain",
      "Proceedings of the 31st Conference on Neural Information Processing Systems (NIPS 2017), Long Beach, CA, USA.",
      "Abstract The dominant sequence transduction models are based on complex recurrent or convolutional neural networks that include an encoder and a decoder.",
      "1 Introduction Recurrent neural networks have been firmly established as state of the art approaches in sequence modeling.",
    ].join(" ");

    const spoken = toSpeakableText(glued);
    expect(spoken).toMatch(/Abstract/);
    expect(spoken).toMatch(/dominant sequence transduction/);
    expect(spoken).toMatch(/Introduction/);
    expect(spoken).toMatch(/Recurrent neural networks/);
    expect(spoken).not.toMatch(/Proceedings of/i);
  });

  it("does not glue section headings into the following sentence", () => {
    const spoken = toSpeakableText(ATTENTION_GLUED_FOUR_PAGE);
    expect(spoken).not.toMatch(/Abstract The dominant/i);
    expect(spoken).not.toMatch(/Introduction Recurrent/i);
    expect(spoken).not.toMatch(/Background The goal/i);
    expect(spoken).toMatch(/Abstract\n\nThe dominant/);
    expect(spoken).toMatch(/Introduction\n\nRecurrent neural networks/);
  });

  it("restores paragraph breaks in a glued academic block", () => {
    const spoken = toSpeakableText(ATTENTION_GLUED_FOUR_PAGE);
    const paragraphs = spoken.split(/\n\s*\n/).filter(Boolean);
    expect(paragraphs.length).toBeGreaterThanOrEqual(5);
    expect(spoken.includes("\n\n")).toBe(true);
  });

  it("does not eat the paragraph after a broken spaced email", () => {
    const spoken = toSpeakableText(
      "Write to ada @ harbor.\n\nThe lamps were lit along the quay and the night was long enough to count as prose."
    );
    expect(spoken).toMatch(/The lamps were lit along the quay/);
    expect(spoken).toMatch(/ada @ harbor/);
  });

  it("strips spaced emails so dots are not spoken as punct", () => {
    const spoken = toSpeakableText(
      "Hello there.\n\ncontact @ google . com\n\nThe river was wide and the night was long enough to count as prose for a narrator."
    );
    expect(spoken).not.toMatch(/@/);
    expect(spoken).not.toMatch(/google/i);
    expect(spoken).toMatch(/river was wide/);
  });

  it("drops proceedings, doi, ISSN, and copyright lines anywhere", () => {
    const spoken = toSpeakableText(
      [
        "Chapter One",
        "It was a dark and stormy night, and the rain had not let up for hours as the ship crossed the bay.",
        "Proceedings of the 31st Conference on Neural Information Processing Systems",
        "doi:10.1145/example.1234",
        "ISSN 1049-5258",
        "Copyright © 2017 ACM",
      ].join("\n\n")
    );
    expect(spoken).toMatch(/dark and stormy night/);
    expect(spoken).not.toMatch(/Proceedings of/i);
    expect(spoken).not.toMatch(/doi:/i);
    expect(spoken).not.toMatch(/ISSN/i);
    expect(spoken).not.toMatch(/Copyright/i);
  });

  it("collapses repeated whitespace and keeps real sentences", () => {
    const spoken = toSpeakableText(
      "Hello    world.\n\n\n\nNext   paragraph   here, with a proper sentence."
    );
    expect(spoken).toBe("Hello world.\n\nNext paragraph here, with a proper sentence.");
  });

  it("does not treat a sentence that cites a chapter as a heading", () => {
    expect(
      isChapterHeading("Chapter 3 shows that the duel continues and the sacred follows.")
    ).toBe(false);
    expect(chapterHeadingOrdinal("Chapter 3: Duel and Reciprocity")).toBe(3);
    expect(chapterHeadingOrdinal("Chapter One")).toBe(1);
    expect(chapterHeadingOrdinal("Chapter Twenty-One")).toBe(21);
    expect(chapterHeadingOrdinal("Chapter Twenty-Two")).toBe(22);
    expect(chapterHeadingOrdinal("Chapter 1. Loomings.")).toBe(1);
    expect(
      chapterHeadingOrdinal("Chapter 3 shows that the duel continues and the sacred follows.")
    ).toBeNull();
  });

  it("does not carve a citation sentence into its own chapter", () => {
    const spoken = toSpeakableText(
      "Preface. Chapter 3 shows that the duel continues and the sacred follows after the rain."
    );
    expect(spoken).toMatch(/Chapter 3 shows that the duel continues/);
    expect(spoken).not.toMatch(/Chapter 3\n\nshows that/);
  });

  it("keeps a novel chapter including a single byline", () => {
    const spoken = toSpeakableText(
      [
        "Moby Dick",
        "Herman Melville",
        "Chapter 1. Loomings.",
        "Call me Ishmael. Some years ago—never mind how long precisely—having little or no money in my purse, I thought I would sail about a little and see the watery part of the world.",
      ].join("\n\n")
    );
    expect(spoken).toMatch(/Moby Dick/);
    expect(spoken).toMatch(/Herman Melville/);
    expect(spoken).toMatch(/Call me Ishmael/);
  });

  it("does not drop a long prose paragraph that mentions proceedings", () => {
    const spoken = toSpeakableText(
      [
        "Chapter One",
        "The librarian read aloud from the Proceedings of the Royal Society, then closed the volume because the rain had not let up for hours as the ship crossed the bay toward the harbor lights and the crew began to sing.",
      ].join("\n\n")
    );
    expect(spoken).toMatch(/librarian read aloud/);
    expect(spoken).toMatch(/ship crossed the bay/);
  });

  it("keeps paragraph-broken prose as separate paragraphs", () => {
    const spoken = toSpeakableText(
      [
        "Call me Ishmael. Some years ago I thought I would sail about a little and see the watery part of the world.",
        "It is a way I have of driving off the spleen and regulating the circulation.",
      ].join("\n\n")
    );
    expect(spoken).toBe(
      "Call me Ishmael. Some years ago I thought I would sail about a little and see the watery part of the world.\n\nIt is a way I have of driving off the spleen and regulating the circulation."
    );
  });

  it("keeps the word Google in body prose that is not an email", () => {
    const spoken = toSpeakableText(
      "Abstract\n\nThe authors later joined Google to continue the work on attention, and they published further results the next year."
    );
    expect(spoken).toMatch(/joined Google/);
  });

  it("is idempotent", () => {
    const once = toSpeakableText(ATTENTION_PAGE_1_FIXTURE);
    expect(toSpeakableText(once)).toBe(once);
  });

  it("returns empty string for blank input", () => {
    expect(toSpeakableText("")).toBe("");
    expect(toSpeakableText("   \n\n  ")).toBe("");
  });

  it("does not split a measurement or a decimal citation into a heading", () => {
    const measured = toSpeakableText(
      "The house sat at 32.5 White House conversations continued after dark and the staff stayed late."
    );
    expect(measured).not.toMatch(/\n\n5 White/);
    const year = toSpeakableText(
      "In that year.5 The Spanish fleet turned north and the weather closed in for days."
    );
    expect(year).not.toMatch(/\n\n5 The/);
    const paper = toSpeakableText("1 Introduction\n\nRecurrent models remain the baseline for this task and the results hold.");
    expect(paper).toMatch(/1 Introduction/);
  });

  it("does not treat a roman fragment or a one-word scrap as a chapter", () => {
    expect(isChapterHeading("XIV.")).toBe(false);
    expect(isChapterHeading("IV")).toBe(true);
    expect(isChapterHeading("PEOPLE")).toBe(false);
    expect(isChapterHeading("PREFACE.")).toBe(true);
    expect(isChapterHeading("Preface.")).toBe(true);
    expect(isChapterHeading("II., III., IV., V.,")).toBe(false);
    expect(isChapterHeading("1 Introduction")).toBe(true);
    expect(isChapterHeading("30 When")).toBe(true);
    expect(isChapterHeading("IX. THE ADVENTURE OF THE ENGINEER’S THUMB")).toBe(true);
    expect(isChapterHeading("CHAPTERXXVII.")).toBe(true);
    expect(isChapterHeading("Chapterxxvii.")).toBe(true);
    expect(isChapterHeading("3.1 Routing")).toBe(true);
    expect(isChapterHeading("4.1 Setup")).toBe(true);
    expect(isChapterHeading("2.1 Subscriptions")).toBe(true);
    expect(isChapterHeading("5 Training")).toBe(true);
  });
});

/** The flags `chaptersFromHeadingLines` would use, as block texts. */
function flagged(blocks: string[]): string[] {
  const flags = playbackHeadingFlags(blocks);
  return blocks.filter((_, i) => flags[i]);
}

/** A paragraph long enough that the heading above it owns real text. */
function prose(seed: string): string {
  return `${seed} However little known the feelings or views of such a person may be on first entering a neighbourhood, the truth is so well fixed in the minds of the surrounding families that it is treated as settled.`;
}

describe("a title page that reads like a heading list", () => {
  // Pride and Prejudice opens with publisher and address lines that are short
  // and title-cased, so they were flagged as chapters and appeared above the
  // Preface. Any non-chapter line before the first numbered chapter is front
  // matter.
  const blocks = [
    "GEORGE ALLEN PUBLISHER",
    "156 CHARING CROSS ROAD LONDON",
    "RUSKIN HOUSE ]",
    "PRIDE AND PREJUDICE",
    "PREFACE.",
    prose("Walt Whitman has somewhere a fine and just distinction between loving by allowance and loving with personal love."),
    "CHAPTER I.",
    prose("It is a truth universally acknowledged, that a single man in possession of a good fortune must be in want of a wife."),
    "CHAPTER II.",
    prose("Mr. Bennet was among the earliest of those who waited on Mr. Bingley."),
  ];

  it("keeps the preface and the chapters, and drops the publisher lines", () => {
    expect(flagged(blocks)).toEqual(["PREFACE.", "CHAPTER I.", "CHAPTER II."]);
  });

  it("does not demote a part label that opens the body", () => {
    const withPart = [
      "A TALE OF TWO CITIES",
      "CONTENTS",
      "Book the First--Recalled to Life",
      "Book the Second--the Golden Thread",
      "Book the First--Recalled to Life",
      "CHAPTER I. The Period",
      prose("It was the best of times, it was the worst of times, it was the age of wisdom, it was the age of foolishness."),
      "Book the Second--the Golden Thread",
      "CHAPTER II. The Mail",
      prose("It was the Dover road that lay, on a Friday night late in November, before the first of the persons with whom this history has business."),
    ];
    const kept = flagged(withPart);
    expect(kept).not.toContain("A TALE OF TWO CITIES");
    // The body's own part heading survives; the contents copy does not.
    expect(kept.filter((b) => b === "Book the First--Recalled to Life")).toHaveLength(1);
    expect(kept.filter((b) => b === "Book the Second--the Golden Thread")).toHaveLength(1);
  });

  it("leaves a book with no numbered chapters untouched", () => {
    const unnumbered = [
      "THE BOY WHO LIVED",
      prose("Mr. and Mrs. Dursley, of number four, Privet Drive, were proud to say that they were perfectly normal."),
      "THE VANISHING GLASS",
      prose("Nearly ten years had passed since the Dursleys had woken up to find their nephew on the front step."),
    ];
    expect(flagged(unnumbered)).toHaveLength(2);
  });
});

describe("a chapter title immediately above its own scene heading", () => {
  // Moby-Dick chapter 40 reads:
  //   CHAPTER 40. Midnight, Forecastle.
  //   HARPOONEERS AND SAILORS.
  //   (_Foresail rises ..._)
  // The title owns no text of its own, so the contents-row test could not tell
  // it from the contents entry for the same chapter — and that entry survived,
  // listing CHAPTER 40 before CHAPTER 1. A heading directly above another
  // heading that does own text is a body placement.
  it("treats a title followed by a heading as body, not as a contents row", () => {
    const blocks = [
      "CONTENTS",
      "CHAPTER 1. Loomings.",
      "CHAPTER 40. Midnight, Forecastle.",
      "CHAPTER 41. Moby Dick.",
      "CHAPTER 1. Loomings.",
      prose("Call me Ishmael. Some years ago, never mind how long precisely, I thought I would sail about a little."),
      "CHAPTER 40. Midnight, Forecastle.",
      "HARPOONEERS AND SAILORS.",
      prose("Farewell and adieu to you, Spanish ladies, for we have received orders to sail for old England."),
      "CHAPTER 41. Moby Dick.",
      prose("I, Ishmael, was one of that crew, and my shouts had gone up with the rest as the whale was sighted."),
    ];
    const kept = flagged(blocks);
    expect(kept[0]).toBe("CHAPTER 1. Loomings.");
    expect(kept.filter((b) => b.startsWith("CHAPTER 40"))).toHaveLength(1);
    expect(kept.findIndex((b) => b.startsWith("CHAPTER 40"))).toBeGreaterThan(
      kept.findIndex((b) => b.startsWith("CHAPTER 1"))
    );
  });
});

describe("a contents list whose rows are part labels", () => {
  // A Tale of Two Cities prints "Book the First / Book the Second / Book the
  // Third" in its contents, then "Book the First" again as the body heading
  // over CHAPTER I. The body copy of each part is far below its contents row.
  const blocks = [
    "A TALE OF TWO CITIES",
    "CONTENTS",
    "Book the First--Recalled to Life",
    "Book the Second--the Golden Thread",
    "Book the Third--the Track of a Storm",
    "Book the First--Recalled to Life",
    "CHAPTER I. The Period",
    prose("It was the best of times, it was the worst of times, it was the age of wisdom."),
    "CHAPTER II. The Mail",
    prose("It was the Dover road that lay, on a Friday night late in November, before the first of the persons with whom this history has business."),
  ];

  it("keeps one occurrence of each part label, in body order", () => {
    const kept = flagged(blocks);
    expect(kept.filter((b) => b.startsWith("Book the First"))).toHaveLength(1);
    expect(kept.findIndex((b) => b.startsWith("Book the First"))).toBeLessThan(
      kept.findIndex((b) => b.startsWith("CHAPTER I."))
    );
  });
});

describe("a numbered section title before the first labelled heading", () => {
  // "30 When" is a real section title that happens to precede "Chapter C".
  // Publisher addresses share its shape, so the discriminator is what follows:
  // a section title is followed by a sentence, a title-page line is not.
  it("keeps a numbered heading that is followed by prose", () => {
    const blocks = [
      "30 When",
      prose("the tide turned the boats were still along the quay."),
      "Chapter C",
      prose("The harbour stayed quiet and the crew kept the watch through the night."),
    ];
    expect(flagged(blocks)).toContain("30 When");
  });

  it("drops a numbered address that is followed by another short line", () => {
    const blocks = [
      "156 CHARING CROSS ROAD LONDON",
      "RUSKIN HOUSE ]",
      "PREFACE.",
      prose("Walt Whitman has somewhere a fine and just distinction between the two kinds of love."),
      "CHAPTER I.",
      prose("It is a truth universally acknowledged, that a single man in possession of a good fortune must be in want of a wife."),
    ];
    const kept = flagged(blocks);
    expect(kept).not.toContain("156 CHARING CROSS ROAD LONDON");
    expect(kept).toContain("PREFACE.");
  });
});

describe("a lowercase sentence that begins with a label word", () => {
  // Found by running the corpus: Moby-Dick's prose contains "part of the
  // foot-board of the bed and a line of the wall, but no" and "chapter of
  // sounds. Yet, for all his hardy sobriety and fortitude". Both start with a
  // label word and were treated as headings, adding junk chapters.
  it("does not treat a lowercase continuation as a chapter heading", () => {
    expect(isChapterHeading("part of the foot-board of the bed and a line of the wall, but no")).toBe(false);
    expect(isChapterHeading("chapter of sounds. Yet, for all his hardy sobriety and fortitude")).toBe(false);
    expect(isChapterHeading("section of the crew that had gone below came up again")).toBe(false);
  });

  it("still accepts real headings that begin with the same words", () => {
    expect(isChapterHeading("PART ONE")).toBe(true);
    expect(isChapterHeading("Part Two: the Golden Thread")).toBe(true);
    expect(isChapterHeading("Chapter the Last")).toBe(true);
    // A numbered label keeps its own rules: a title may be lowercase.
    expect(isChapterHeading("Chapter 1: in which we meet the crew")).toBe(true);
  });
});

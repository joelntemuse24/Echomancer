import { relocateSections } from "@/lib/tts/section-clock";
import { afterEach, describe, expect, it } from "vitest";
import {
  anchorChapterTree,
  anchorChapterTreeYielding,
  chapterSpansFromSections,
  playbackChaptersFromSections,
  playbackChaptersWithTimes,
  setChapterAnchorPauseForTests,
  timePlaybackTree,
} from "./playback-chapters";

describe("playbackChaptersFromSections", () => {
  it("collapses later windows of a chapter onto the heading", () => {
    const chapters = playbackChaptersFromSections(
      [
        {
          index: 0,
          chapterIndex: 0,
          chapterTitle: "Chapter One",
          charStart: 0,
          charEnd: 100,
        },
        {
          index: 1,
          chapterIndex: 0,
          chapterTitle: null,
          charStart: 100,
          charEnd: 200,
        },
        {
          index: 2,
          chapterIndex: 1,
          chapterTitle: "Chapter Two",
          charStart: 200,
          charEnd: 280,
        },
      ],
      [
        { index: 0, durationSeconds: 30 },
        { index: 1, durationSeconds: 40 },
        { index: 2, durationSeconds: 20 },
      ]
    );

    expect(chapters).toEqual([
      { index: 0, title: "Chapter One", startFraction: 0 },
      { index: 1, title: "Chapter Two", startFraction: 0.7778 },
    ]);
  });

  it("stays empty when the book has no chapter titles", () => {
    expect(
      playbackChaptersFromSections(
        [
          {
            index: 0,
            chapterIndex: 0,
            chapterTitle: null,
            charStart: 0,
            charEnd: 50,
          },
        ],
        [{ index: 0, durationSeconds: 10 }]
      )
    ).toEqual([]);
  });

  it("keeps every titled chapter when no duration was stored", () => {
    const chapters = playbackChaptersFromSections(
      [
        {
          index: 0,
          chapterIndex: 0,
          chapterTitle: "Chapter One",
          charStart: 0,
          charEnd: 40,
        },
        {
          index: 1,
          chapterIndex: 0,
          chapterTitle: null,
          charStart: 40,
          charEnd: 80,
        },
        {
          index: 2,
          chapterIndex: 1,
          chapterTitle: "Chapter Two",
          charStart: 80,
          charEnd: 100,
        },
      ],
      [{ index: 0, durationSeconds: 12 }]
    );
    expect(chapters).toEqual([
      { index: 0, title: "Chapter One", startFraction: 0 },
      { index: 1, title: "Chapter Two", startFraction: 0.8 },
    ]);
  });

  it("places chapters from character offsets when a section duration is missing", () => {
    const chapters = playbackChaptersFromSections(
      [
        {
          index: 0,
          chapterIndex: 0,
          chapterTitle: "Opening",
          charStart: 0,
          charEnd: 25,
        },
        {
          index: 1,
          chapterIndex: 1,
          chapterTitle: "Later",
          charStart: 50,
          charEnd: 100,
        },
      ],
      []
    );
    expect(chapters).toEqual([
      { index: 0, title: "Opening", startFraction: 0 },
      { index: 1, title: "Later", startFraction: 0.5 },
    ]);
  });
});

describe("chapterSpansFromSections", () => {
  it("groups consecutive windows of one chapter onto its first section", () => {
    const spans = chapterSpansFromSections([
      { index: 0, chapterIndex: 0, chapterTitle: "Chapter One", charStart: 0, charEnd: 50 },
      { index: 1, chapterIndex: 0, chapterTitle: null, charStart: 50, charEnd: 90 },
      { index: 2, chapterIndex: 1, chapterTitle: "Chapter Two", charStart: 90, charEnd: 120 },
      { index: 3, chapterIndex: 1, chapterTitle: "Chapter Two", charStart: 120, charEnd: 150 },
    ]);
    expect(spans).toEqual([
      { title: "Chapter One", sectionIndex: 0 },
      { title: "Chapter Two", sectionIndex: 2 },
    ]);
  });

  it("skips untitled runs so a book without chapters stays a Section list", () => {
    expect(
      chapterSpansFromSections([
        { index: 0, chapterIndex: 0, chapterTitle: null, charStart: 0, charEnd: 50 },
      ])
    ).toEqual([]);
  });
});

describe("playbackChaptersWithTimes", () => {
  it("writes measured start and end seconds from the finished file", () => {
    const chapters = playbackChaptersWithTimes(
      [
        { title: "Chapter One", sectionIndex: 0 },
        { title: "Chapter Two", sectionIndex: 2 },
      ],
      [0, 30, 65.25],
      120
    );
    expect(chapters).toEqual([
      {
        index: 0,
        title: "Chapter One",
        startFraction: 0,
        startSeconds: 0,
        endSeconds: 65.25,
      },
      {
        index: 1,
        title: "Chapter Two",
        startFraction: 0.5438,
        startSeconds: 65.25,
        endSeconds: 120,
      },
    ]);
  });

  it("skips a chapter whose section was never timed", () => {
    const chapters = playbackChaptersWithTimes(
      [
        { title: "Chapter One", sectionIndex: 0 },
        { title: "Ghost", sectionIndex: 5 },
        { title: "Chapter Two", sectionIndex: 1 },
      ],
      [0, 40],
      80
    );
    expect(chapters.map((chapter) => chapter.title)).toEqual(["Chapter One", "Chapter Two"]);
    expect(chapters[1]).toMatchObject({ startSeconds: 40, endSeconds: 80 });
  });

  it("places a heading absorbed into a section from its text offset", () => {
    const chapters = playbackChaptersWithTimes(
      [
        { title: "Preface", sectionIndex: 0, charOffset: 400, sectionChars: 800 },
        { title: "Chapter One", sectionIndex: 1 },
      ],
      [0, 60],
      120
    );
    expect(chapters[0]).toMatchObject({ startSeconds: 30, endSeconds: 60 });
    expect(chapters[1]).toMatchObject({ startSeconds: 60, endSeconds: 120 });
  });

  it("places a heading from the speakable paragraph instead of the raw offset", () => {
    const text = `${"https://example.com/not-spoken ".repeat(20)}Intro.\n\nPart Three\n\n${"word ".repeat(40)}`;
    const offset = text.indexOf("Part Three");
    const chapters = timePlaybackTree(
      [{ index: 0, title: "Part Three", startFraction: 0, charStart: offset }],
      [{ charStart: 0, charEnd: text.length, text }],
      [0],
      100
    );
    const raw = (offset / text.length) * 100;
    expect(chapters[0]?.startSeconds).toBeLessThan(raw - 10);
  });

  it("stays empty without a total", () => {
    expect(
      playbackChaptersWithTimes([{ title: "Chapter One", sectionIndex: 0 }], [0], 0)
    ).toEqual([]);
  });
});

describe("anchorChapterTree", () => {
  it("keeps the body heading when the contents page repeats the label", () => {
    const body = [
      "CONTENTS",
      "PART ONE",
      "The Missouri Compromise",
      "PART ONE",
      "The creation of the United States is a long adventure that runs well past a short contents line. A second sentence makes this narration and the settlers stayed on the coast.",
    ].join("\n\n");
    const at = body.lastIndexOf("PART ONE");
    const anchored = anchorChapterTree(
      [{ title: "Part One", match: "PART ONE", charStart: 0 }],
      body
    );
    expect(anchored[0]?.charStart).toBe(at);
  });

  it("keeps a topic offset that already sits inside the part", () => {
    const text = "PART ONE\n\nThe jamestown foothold held through the winter and the settlers stayed.";
    const topicAt = text.toLowerCase().indexOf("jamestown");
    const anchored = anchorChapterTree(
      [
        {
          title: "Part One",
          match: "PART ONE",
          charStart: 0,
          children: [
            { title: "Jamestown: The First Permanent Foothold", charStart: topicAt },
          ],
        },
      ],
      text
    );
    expect(anchored[0]?.children?.[0]?.charStart).toBe(topicAt);
  });

  it("yields between chapters and still matches the synchronous tree", async () => {
    const chapters = Array.from({ length: 12 }, (_, index) => ({
      title: `Chapter ${index + 1}`,
      match: `Chapter ${index + 1}`,
      charStart: index * 200,
      ...(index === 0
        ? {
            children: [
              { title: "Opening scene", match: "Opening scene", charStart: 40 },
            ],
          }
        : {}),
    }));
    const text = chapters
      .map((chapter) => {
        const child = chapter.children?.[0]?.title;
        return `${chapter.title}\n\n${child ? `${child}\n\n` : ""}The body of ${chapter.title} continues for a full paragraph of narration.`;
      })
      .join("\n\n");
    let pauses = 0;
    let resolved = false;
    setChapterAnchorPauseForTests(async () => {
      pauses += 1;
      await new Promise((resolve) => setImmediate(resolve));
    });
    const pending = anchorChapterTreeYielding(chapters, text).then((anchored) => {
      resolved = true;
      return anchored;
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(resolved).toBe(false);
    expect(pauses).toBeGreaterThan(0);
    const anchored = await pending;
    expect(anchored).toEqual(anchorChapterTree(chapters, text));
    expect(anchored.length).toBe(chapters.length);
    expect(anchored[0]?.children?.[0]?.title).toBe("Opening scene");
  });

  it("anchors the same tree on a worker thread", async () => {
    const chapters = [
      { title: "Chapter 1", match: "Chapter 1", charStart: 0 },
      { title: "Chapter 2", match: "Chapter 2", charStart: 80 },
    ];
    const text =
      "Chapter 1\n\nThe opening continues for a paragraph.\n\nChapter 2\n\nThe next chapter continues.";
    const previous = process.env.VITEST;
    process.env.VITEST = "";
    try {
      const anchored = await anchorChapterTreeYielding(chapters, text);
      expect(anchored).toEqual(anchorChapterTree(chapters, text));
    } finally {
      process.env.VITEST = previous;
    }
  });
});

afterEach(() => {
  setChapterAnchorPauseForTests(null);
});

describe("timePlaybackTree with relocated sections", () => {
  const bodies = Array.from(
    { length: 40 },
    (_, i) => `Section ${i} opens here. ${"Spoken words follow the opening. ".repeat(20)}`.trim()
  );
  const speakable = bodies.join("\n\n");
  let running = 0;
  const packed = bodies.map((text) => {
    const section = { charStart: running, charEnd: running + text.length, text };
    running += text.length;
    return section;
  });
  const starts = bodies.map((_, i) => i * 100);
  const heading = speakable.indexOf("Section 35 opens");
  const tree = [{ index: 0, title: "Late", startFraction: 0, charStart: heading }];

  it("lands a late heading at its own section start", () => {
    const [chapter] = timePlaybackTree(tree, relocateSections(packed, speakable), starts, 4000);
    expect(chapter?.startSeconds).toBe(3500);
  });

  it("drifts into an earlier section with the packed offsets", () => {
    const [chapter] = timePlaybackTree(tree, packed, starts, 4000);
    expect(chapter!.startSeconds!).toBeGreaterThan(3500);
  });

  it("times a heading that sits in the break between two sections", () => {
    const sections = relocateSections(packed, speakable);
    const gap = sections[10]!.charEnd + 1;
    const [chapter] = timePlaybackTree(
      [{ index: 0, title: "Gap", startFraction: 0, charStart: gap }],
      sections,
      starts,
      4000
    );
    expect(chapter?.startSeconds).toBe(1100);
  });
});

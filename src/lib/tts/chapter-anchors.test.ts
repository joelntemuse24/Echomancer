import { describe, expect, it, vi } from "vitest";
import {
  anchorsToPlaybackChapters,
  batchSectionPackets,
  buildChapterAnchorPrompt,
  buildSectionPackets,
  chapterAnchorConfig,
  detectChapterAnchors,
  parseAnchorResponse,
  resolveAnchorTimes,
  resolveChapterAnchors,
  sanitizeAnchorRow,
  sectionStartsFromDurations,
  type AnchorSection,
} from "@/lib/tts/chapter-anchors";

const SECTIONS: AnchorSection[] = [
  {
    index: 0,
    charStart: 0,
    charEnd: 120,
    text: "Copyright 2026 by Example Press. ISBN 978-1-2345-6789-0.\n\nChapter One\n\nThe lamps were lit along the quay before midnight.",
  },
  {
    index: 1,
    charStart: 130,
    charEnd: 260,
    text: "The tide turned under the boats while a ferry sounded in the fog.\n\nChapter Two\n\nNight settled over the harbor and the water grew still.",
  },
  {
    index: 2,
    charStart: 270,
    charEnd: 400,
    text: "Chapter Two\n\nMorning came slowly across the roofs and the gulls began to call.",
  },
];

describe("sectionStartsFromDurations", () => {
  it("subtracts the clamped crossfade at each join", () => {
    const clock = sectionStartsFromDurations([10, 10, 10]);
    expect(clock.overlaps).toEqual([0, 0.12, 0.12]);
    expect(clock.sectionStarts[0]).toBe(0);
    expect(clock.sectionStarts[1]).toBeCloseTo(9.88, 6);
    expect(clock.sectionStarts[2]).toBeCloseTo(19.76, 6);
    // Last section keeps its full duration after the second join overlap.
    expect(clock.totalSeconds).toBeCloseTo(29.76, 6);
  });

  it("uses the micro fade for a mid-paragraph join", () => {
    const clock = sectionStartsFromDurations([10, 10], {
      joinKinds: ["chapter", "mid-paragraph"],
      crossfadeMs: 120,
    });
    expect(clock.overlaps[1]).toBeCloseTo(0.012, 6);
    expect(clock.sectionStarts[1]).toBeCloseTo(9.988, 6);
    expect(clock.totalSeconds).toBeCloseTo(19.988, 6);
  });

  it("never overlaps past the shorter section and honours crossfade 0", () => {
    const short = sectionStartsFromDurations([0.05, 1], { crossfadeMs: 120 });
    expect(short.overlaps[1]).toBeCloseTo(0.05, 6);
    expect(short.sectionStarts[1]).toBeCloseTo(0, 6);
    const hard = sectionStartsFromDurations([10, 10], { crossfadeMs: 0 });
    expect(hard.overlaps[1]).toBe(0);
    expect(hard.sectionStarts[1]).toBe(10);
    expect(hard.totalSeconds).toBe(20);
  });

  it("scales the timeline to end on the measured joined file", () => {
    const clock = sectionStartsFromDurations([10, 10], {
      crossfadeMs: 120,
      totalSeconds: 20,
    });
    const natural = 19.88;
    expect(clock.totalSeconds).toBe(20);
    expect(clock.sectionStarts[1]).toBeCloseTo((9.88 / natural) * 20, 6);
  });

  it("handles missing or invalid durations without NaN", () => {
    const clock = sectionStartsFromDurations([5, Number.NaN, -2, 5]);
    expect(clock.sectionStarts.every((start) => Number.isFinite(start))).toBe(true);
    expect(clock.totalSeconds).toBeGreaterThan(0);
  });
});

describe("resolveAnchorTimes", () => {
  const anchors = resolveChapterAnchors(
    [
      { title: "Chapter One", sectionIndex: 0, matchQuote: "Chapter One", kind: "chapter" },
      { title: "Chapter Two", sectionIndex: 1, matchQuote: "Chapter Two", kind: "chapter" },
    ],
    SECTIONS
  );

  it("times anchors deterministically from measured section starts", () => {
    const clock = sectionStartsFromDurations([10, 20, 30], { crossfadeMs: 120 });
    const timed = resolveAnchorTimes(anchors, {
      sectionStarts: clock.sectionStarts,
      totalSeconds: clock.totalSeconds,
      sections: SECTIONS.map((section) => ({
        index: section.index,
        charStart: section.charStart,
        charEnd: section.charEnd,
        text: section.text,
      })),
    });
    expect(timed).toHaveLength(2);
    // Chapter One sits after the copyright block inside section 0.
    expect(timed[0]!.startSeconds).toBeGreaterThanOrEqual(0);
    expect(timed[0]!.startSeconds).toBeLessThan(clock.sectionStarts[1]!);
    // Chapter Two sits mid-way through section 1's opening, after its first paragraph.
    expect(timed[1]!.startSeconds).toBeGreaterThan(clock.sectionStarts[1]!);
    expect(timed[1]!.startSeconds).toBeLessThan(clock.sectionStarts[1]! + 20);
    expect(timed[0]!.endSeconds).toBe(timed[1]!.startSeconds);
    expect(timed[1]!.endSeconds).toBeCloseTo(clock.totalSeconds, 3);
    const rows = anchorsToPlaybackChapters(timed);
    expect(rows[1]!.startFraction).toBeGreaterThan(rows[0]!.startFraction);
  });

  it("snaps to a measured alignment point inside the tolerance window", () => {
    const clock = sectionStartsFromDurations([10, 20], { crossfadeMs: 120 });
    const sectionStart = clock.sectionStarts[1]!;
    const timed = resolveAnchorTimes(anchors, {
      sectionStarts: clock.sectionStarts,
      totalSeconds: clock.totalSeconds,
      sections: SECTIONS.map((section) => ({
        index: section.index,
        charStart: section.charStart,
        charEnd: section.charEnd,
        text: section.text,
      })),
    }, {
      alignment: [{ sectionIndex: 1, charOffset: 63, atSeconds: sectionStart + 4.2 }],
      alignmentToleranceChars: 80,
    });
    expect(timed[1]!.startSeconds).toBeCloseTo(sectionStart + 4.2, 3);
  });

  it("nests subchapters under chapters, and chapters under parts when parts exist", () => {
    const clock = sectionStartsFromDurations([10, 20, 30], { crossfadeMs: 0 });
    const sections = SECTIONS.map((section) => ({
      index: section.index,
      charStart: section.charStart,
      charEnd: section.charEnd,
      text: section.text,
    }));
    const timed = resolveAnchorTimes([...anchors], {
      sectionStarts: clock.sectionStarts,
      totalSeconds: clock.totalSeconds,
      sections,
    });
    expect(timed.map((anchor) => anchor.level)).toEqual([1, 1]);

    const partSections: AnchorSection[] = [
      {
        ...SECTIONS[0]!,
        text: "Part One\n\nThe lamps were lit along the quay before midnight and the tide was turning.\n\nChapter One\n\nThe harbour bells rang once.",
      },
      SECTIONS[1]!,
      SECTIONS[2]!,
    ];
    const partAnchors = resolveChapterAnchors(
      [
        { title: "Part One", sectionIndex: 0, matchQuote: "Part One", kind: "part" },
        { title: "Chapter One", sectionIndex: 0, matchQuote: "Chapter One", kind: "chapter" },
        { title: "Chapter Two", sectionIndex: 1, matchQuote: "Chapter Two", kind: "subchapter" },
      ],
      partSections
    );
    const withPart = resolveAnchorTimes(partAnchors, {
      sectionStarts: clock.sectionStarts,
      totalSeconds: clock.totalSeconds,
      sections: partSections,
    });
    expect(withPart.map((anchor) => anchor.level)).toEqual([1, 2, 3]);
  });

  it("never returns non-monotonic times", () => {
    const clock = sectionStartsFromDurations([10, 10], { crossfadeMs: 0 });
    const timed = resolveAnchorTimes(
      [
        resolveChapterAnchors(
          [{ title: "Alpha", sectionIndex: 0, matchQuote: "Chapter One", kind: "chapter" }],
          SECTIONS
        )[0]!,
        resolveChapterAnchors(
          [{ title: "Beta", sectionIndex: 0, matchQuote: "Chapter One", kind: "chapter" }],
          SECTIONS
        )[0]!,
      ],
      {
        sectionStarts: clock.sectionStarts,
        totalSeconds: clock.totalSeconds,
        sections: SECTIONS.map((section) => ({
          index: section.index,
          charStart: section.charStart,
          charEnd: section.charEnd,
          text: section.text,
        })),
      }
    );
    // The exact same spot is deduped before timing, so at most one survives.
    expect(timed.length).toBeLessThanOrEqual(1);
  });
});

describe("noise filtering and validation", () => {
  it("drops contents, copyright, running headers, page numbers and cataloging rows", () => {
    const rows = [
      { title: "Contents", sectionIndex: 0, matchQuote: "Chapter One", kind: "contents" },
      { title: "Copyright", sectionIndex: 0, matchQuote: "Copyright 2026", kind: "copyright" },
      { title: "Running Header", sectionIndex: 0, matchQuote: "Chapter One", kind: "running_header" },
      { title: "42", sectionIndex: 0, matchQuote: "Chapter One", kind: "chapter" },
      { title: "ISBN 978-1-2345-6789-0", sectionIndex: 0, matchQuote: "Chapter One", kind: "chapter" },
      { title: "Chapter One", sectionIndex: 0, matchQuote: "Chapter One", kind: "chapter" },
    ];
    const resolved = resolveChapterAnchors(rows, SECTIONS);
    expect(resolved.map((row) => row.title)).toEqual(["Chapter One"]);
  });

  it("rejects a quote that cannot be anchored in its section", () => {
    const resolved = resolveChapterAnchors(
      [
        { title: "Ghost", sectionIndex: 0, matchQuote: "words that are not printed here", kind: "chapter" },
      ],
      SECTIONS
    );
    expect(resolved).toEqual([]);
  });

  it("sanitizes untrusted rows", () => {
    expect(sanitizeAnchorRow(null)).toBeNull();
    expect(sanitizeAnchorRow({ title: "", sectionIndex: 0, matchQuote: "x", kind: "chapter" })).toBeNull();
    expect(sanitizeAnchorRow({ title: "Chapter", sectionIndex: -1, matchQuote: "abc", kind: "chapter" })).toBeNull();
    expect(sanitizeAnchorRow({ title: "Chapter", sectionIndex: 0, matchQuote: "abc", kind: "weird" })).toBeNull();
    expect(sanitizeAnchorRow({ title: "Chapter", sectionIndex: 0, matchQuote: "abc", kind: "chapter" })).toEqual({
      title: "Chapter",
      sectionIndex: 0,
      matchQuote: "abc",
      kind: "chapter",
    });
    expect(sanitizeAnchorRow({ title: "II.", sectionIndex: 0, matchQuote: "II.", kind: "chapter" })).toEqual({
      title: "II.",
      sectionIndex: 0,
      matchQuote: "II.",
      kind: "chapter",
    });
  });

  it("keeps a roman heading and restores a dropped chapter prefix from the heading line", () => {
    const sections: AnchorSection[] = [
      {
        index: 0,
        charStart: 0,
        charEnd: 180,
        text: "II.\n\nThe sergeant leaned over the table.\n\nCHAPTER III. The Rabbit Sends in a Little Bill\n\nThe rabbit hopped away.",
      },
    ];
    const resolved = resolveChapterAnchors(
      [
        { title: "II.", sectionIndex: 0, matchQuote: "II.", kind: "chapter" },
        {
          title: "The Rabbit Sends in a Little Bill",
          sectionIndex: 0,
          matchQuote: "The rabbit hopped away.",
          kind: "chapter",
        },
      ],
      sections
    );
    expect(resolved.map((row) => row.title)).toEqual([
      "II.",
      "CHAPTER III. The Rabbit Sends in a Little Bill",
    ]);
  });

  it("does not snap a bare roman title onto a longer heading that merely contains the letter", () => {
    const sections: AnchorSection[] = [
      {
        index: 0,
        charStart: 0,
        charEnd: 80,
        text: "Introduction\n\nThe night was cold and wet.",
      },
    ];
    const resolved = resolveChapterAnchors(
      [{ title: "I.", sectionIndex: 0, matchQuote: "The night was cold", kind: "chapter" }],
      sections
    );
    expect(resolved).toEqual([]);
  });

  it("drops an anchor that only matches a body sentence", () => {
    const sections: AnchorSection[] = [
      {
        index: 0,
        charStart: 0,
        charEnd: 120,
        text: "3. Deep Residual Learning\n\nThe experiments on ImageNet showed a clear gain.",
      },
    ];
    const resolved = resolveChapterAnchors(
      [{ title: "Experiments", sectionIndex: 0, matchQuote: "experiments on ImageNet", kind: "chapter" }],
      sections
    );
    expect(resolved).toEqual([]);
  });
});

describe("dedup and ordering", () => {
  it("dedupes a chapter returned twice by overlapping packets and keeps order monotonic", () => {
    const rows = [
      { title: "Chapter Two", sectionIndex: 2, matchQuote: "Chapter Two", kind: "chapter" },
      { title: "Chapter One", sectionIndex: 0, matchQuote: "Chapter One", kind: "chapter" },
      { title: "Chapter Two", sectionIndex: 1, matchQuote: "Chapter Two", kind: "chapter" },
      { title: "Chapter Two", sectionIndex: 2, matchQuote: "Chapter Two", kind: "chapter" },
    ];
    const resolved = resolveChapterAnchors(rows, SECTIONS);
    expect(resolved.map((row) => row.title)).toEqual(["Chapter One", "Chapter Two"]);
    expect(resolved.map((row) => row.sectionIndex)).toEqual([0, 1]);
    for (let i = 1; i < resolved.length; i++) {
      expect(resolved[i]!.charStart).toBeGreaterThan(resolved[i - 1]!.charStart);
    }
  });

  it("keeps the same title when it is far apart, like a book of numbered parts", () => {
    const sections: AnchorSection[] = [
      { index: 0, charStart: 0, charEnd: 4000, text: `${"Chapter One\n\n"}${"word ".repeat(800)}` },
      { index: 1, charStart: 4100, charEnd: 8100, text: `${"word ".repeat(800)}\n\nChapter One\n\n${"more ".repeat(600)}` },
    ];
    const resolved = resolveChapterAnchors(
      [
        { title: "Chapter One", sectionIndex: 0, matchQuote: "Chapter One", kind: "chapter" },
        { title: "Chapter One", sectionIndex: 1, matchQuote: "Chapter One", kind: "chapter" },
      ],
      sections
    );
    expect(resolved).toHaveLength(2);
  });
});

describe("detectChapterAnchors", () => {
  it("returns null when OPENROUTER_API_KEY is unset or the feature is disabled", async () => {
    expect(chapterAnchorConfig({} as NodeJS.ProcessEnv)).toBeNull();
    expect(chapterAnchorConfig({ OPENROUTER_API_KEY: "sk-or-test" } as NodeJS.ProcessEnv)?.model).toBe("qwen/qwen4-35b-a3b");
    expect(
      chapterAnchorConfig({
        OPENROUTER_API_KEY: "sk-or-test",
        CHAPTER_ANCHOR_ENABLED: "0",
      } as NodeJS.ProcessEnv)
    ).toBeNull();
    await expect(
      detectChapterAnchors(SECTIONS, { env: {} as NodeJS.ProcessEnv, allowInVitest: true })
    ).resolves.toBeNull();
  });

  it("sends a compact packet request and parses structured anchors", async () => {
    let requestBody: Record<string, unknown> | null = null;
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      requestBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  chapters: [
                    { title: "Chapter One", sectionIndex: 0, matchQuote: "Chapter One", kind: "chapter" },
                    { title: "Contents", sectionIndex: 0, matchQuote: "Chapter One", kind: "contents" },
                  ],
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    });
    const detected = await detectChapterAnchors(SECTIONS, {
      env: { OPENROUTER_API_KEY: "sk-or-test" } as NodeJS.ProcessEnv,
      fetch: fetchMock as unknown as typeof fetch,
      allowInVitest: true,
    });
    expect(detected).not.toBeNull();
    expect(detected!.model).toBeTruthy();
    expect(detected!.anchors.map((anchor) => anchor.title)).toEqual(["Chapter One"]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const body = requestBody as unknown as {
      response_format?: { type?: string; json_schema?: unknown };
      messages?: Array<{ role: string; content: string }>;
    };
    expect(body.response_format?.type).toBe("json_schema");
    expect((body.response_format as { json_schema?: unknown })?.json_schema).toBeTruthy();
    const prompt = body.messages?.find((m) => m.role === "user")?.content ?? "";
    expect(prompt).toContain("\"sectionIndex\":0");
    // Only the bounded opening snippet and heading-shaped lines travel.
    expect(prompt).toContain("The tide turned under the boats");
    expect(prompt).toContain("\"headings\":[\"Chapter One\"]");
    // The model is never asked for a timestamp; timestamps come from audio.
    expect(prompt).toContain("Never guess timestamps");
  });

  it("falls back with null on a failed request or an unusable reply", async () => {
    const failFetch = vi.fn(async () => new Response("nope", { status: 500 }));
    await expect(
      detectChapterAnchors(SECTIONS, {
        env: { OPENROUTER_API_KEY: "sk-or-test", CHAPTER_ANCHOR_RETRY_MS: "0" } as NodeJS.ProcessEnv,
        fetch: failFetch as unknown as typeof fetch,
        allowInVitest: true,
      })
    ).resolves.toBeNull();

    const garbageFetch = vi.fn(
      async () =>
        new Response(JSON.stringify({ choices: [{ message: { content: "not json" } }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        })
    );
    await expect(
      detectChapterAnchors(SECTIONS, {
        env: { OPENROUTER_API_KEY: "sk-or-test" } as NodeJS.ProcessEnv,
        fetch: garbageFetch as unknown as typeof fetch,
        allowInVitest: true,
      })
    ).resolves.toBeNull();
  });

  it("builds compact section packets and batches them", () => {
    const packets = buildSectionPackets(SECTIONS);
    expect(packets).toHaveLength(3);
    expect(packets[0]!.snippet.length).toBeLessThanOrEqual(400);
    expect(packets[0]!.headings).toContain("Chapter One");
    expect(packets[0]!.headings?.some((line) => /ISBN/.test(line))).toBe(false);
    const longText = `Chapter Nine\n\n${"The harbor was quiet after the rain. ".repeat(100)}`;
    const [longPacket] = buildSectionPackets([
      { index: 4, charStart: 0, charEnd: longText.length, text: longText },
    ]);
    expect(longPacket!.snippet.length).toBeLessThanOrEqual(320);
    expect(longPacket!.snippet.length).toBeLessThan(longText.length / 4);
    const batches = batchSectionPackets(packets, 600);
    expect(batches.length).toBeGreaterThan(1);
    expect(batches.flat().length).toBe(packets.length);
    expect(buildChapterAnchorPrompt(packets.slice(0, 1), 3)).toContain("There are 3 sections");
  });

  it("returns null when any batch fails instead of writing a partial overlay", async () => {
    const longText = `Chapter One\n\n${"The harbor was quiet after the rain. ".repeat(400)}`;
    const sections: AnchorSection[] = [
      { index: 0, charStart: 0, charEnd: longText.length, text: longText },
      { index: 1, charStart: longText.length, charEnd: longText.length * 2, text: `Chapter Two\n\n${longText}` },
    ];
    let calls = 0;
    const fetchMock = vi.fn(async () => {
      calls += 1;
      if (calls === 1) {
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    chapters: [{ title: "Chapter One", sectionIndex: 0, matchQuote: "Chapter One", kind: "chapter" }],
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      return new Response("nope", { status: 500 });
    });
    const detected = await detectChapterAnchors(sections, {
      env: {
        OPENROUTER_API_KEY: "sk-or-test",
        CHAPTER_ANCHOR_RETRY_MS: "0",
      } as NodeJS.ProcessEnv,
      maxPacketChars: 501,
      fetch: fetchMock as unknown as typeof fetch,
      allowInVitest: true,
    });
    expect(calls).toBeGreaterThan(1);
    expect(detected).toBeNull();
  });

  it.each(["invalid JSON", "{}", '{"chapters":null}'])("rejects a malformed later batch %s", async (content) => {
    const text = "Chapter One\n\n" + "The harbor was quiet after the rain. ".repeat(50);
    const sections = [0, 1].map((index) => ({
      index, charStart: index * text.length, charEnd: (index + 1) * text.length, text,
    }));
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ choices: [{ message: {
        content: JSON.stringify({ chapters: [{ title: "Chapter One", sectionIndex: 0, matchQuote: "Chapter One", kind: "chapter" }] }),
      } }] })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ choices: [{ message: { content } }] })));
    const result = await detectChapterAnchors(sections, {
      env: { OPENROUTER_API_KEY: "test" }, fetch: fetchMock, maxPacketChars: 501,
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(result).toBeNull();
  });

  it("parses array and fenced JSON replies defensively", () => {
    expect(
      parseAnchorResponse('```json\n{"chapters":[{"title":"Chapter One","sectionIndex":0,"matchQuote":"Chapter One","kind":"chapter"}]}\n```')
    ).toHaveLength(1);
    expect(parseAnchorResponse("[{\"title\":\"Chapter One\",\"sectionIndex\":0,\"matchQuote\":\"Chapter One\",\"kind\":\"chapter\"}]")).toHaveLength(1);
    expect(parseAnchorResponse("{}")).toBeNull();
    expect(parseAnchorResponse("]")).toBeNull();
    expect(parseAnchorResponse('{"chapters":[]}')).toEqual([]);
  });
});

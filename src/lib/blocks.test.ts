import { describe, expect, it } from "vitest";
import { htmlRegionToBlocks } from "@/lib/html-blocks";
import { speakableFromBlocks, locateBlockStarts, placeOutlineTitles, blocksToSourceText } from "@/lib/block-projection";
import {
  chaptersFromBlockOutline,
  chooseOutline,
  filterTocEntries,
  tocDistinctRatio,
  trimTrailingChapterLabel,
} from "@/lib/block-chapters";
import {
  isFurnitureHeading,
  stripGutenbergFurniture,
  type BookBlock,
} from "@/lib/blocks";

const PROSE =
  "The lamps were lit along the quay before the tide turned, and she closed the ledger.";

const ARTICLE = `<html><head><title>Harbour</title></head><body><article>
<h1>The Quay at Dusk</h1>
<p>${PROSE}</p>
<h2>Working the tide</h2>
<p>They rowed out to the point and waited for the wind to shift. It never did.</p>
<h2>The ledger</h2>
<p>Every entry was written in the same hand, and the ink had faded by spring.</p>
</article></body></html>`;

describe("HTML headings become blocks", () => {
  it("keeps h1-h6 as heading blocks with their level", () => {
    const blocks = htmlRegionToBlocks(ARTICLE);
    const headings = blocks.filter((block) => block.kind === "heading");
    expect(headings.map((block) => [block.level, block.text])).toEqual([
      [1, "The Quay at Dusk"],
      [2, "Working the tide"],
      [2, "The ledger"],
    ]);
    expect(blocks.filter((block) => block.kind === "para")).toHaveLength(3);
  });

  it("drops nav rows, trending rails, and scripts", () => {
    const blocks = htmlRegionToBlocks(`<body>
      <div class="links"><a href="/">Home</a><a href="/b">Blog</a><a href="/a">About</a></div>
      <article><h1>Field note</h1><p>${PROSE}</p></article>
      <div class="trending"><h3>More from the blog</h3><ul><li>Notes on rope</li></ul></div>
      <script>const secret = "supercalifragilistic";</script>
    </body>`);
    const text = blocks.map((block) => block.text).join("\n");
    expect(text).toContain("Field note");
    expect(text).toContain(PROSE);
    expect(text).not.toContain("More from the blog");
    expect(text).not.toContain("supercalifragilistic");
  });

  it("reads a table row as a comma list and keeps a layout table's paragraphs", () => {
    const table = htmlRegionToBlocks(
      `<table><tr><th>Name</th><th>Year</th></tr><tr><td>Moby-Dick</td><td>1851</td></tr></table>`
    );
    expect(table.filter((block) => block.kind === "table").map((block) => block.text)).toEqual([
      "Name, Year",
      "Moby-Dick, 1851",
    ]);
    const layout = htmlRegionToBlocks(
      `<table><tr><td><p>${PROSE}</p><p>Second paragraph of body text.</p></td></tr></table>`
    );
    expect(layout.every((block) => block.kind === "para")).toBe(true);
  });

  it("keeps an empty TOC anchor on the next paragraph", () => {
    const blocks = htmlRegionToBlocks(
      `<body><a id="filepos0000000175"></a><p>Letter 1. The harbour lights were already burning.</p></body>`
    );
    expect(blocks[0]?.source?.id).toBe("filepos0000000175");
    expect(blocks[0]?.text).toMatch(/Letter 1/);
  });

  it("keeps a named anchor on the next paragraph", () => {
    const blocks = htmlRegionToBlocks(
      `<body><a name="filepos0000001009"></a><p>Chapter Two. Night settled over the harbour.</p></body>`
    );
    expect(blocks[0]?.source?.id).toBe("filepos0000001009");
    expect(blocks[0]?.text).toMatch(/Chapter Two/);
  });
});

describe("block projection", () => {
  const blocks: BookBlock[] = [
    { kind: "heading", level: 1, text: "Chapter One" },
    { kind: "para", text: PROSE },
    { kind: "heading", level: 1, text: "Chapter Two" },
    { kind: "para", text: "Night settled over the harbour and the boats were still." },
  ];

  it("produces the shared whole-document narration text", () => {
    const { text } = speakableFromBlocks(blocks);
    expect(text).toBe(blocksToSourceText(blocks));
    expect(text.startsWith("Chapter One\n\n")).toBe(true);
  });

  it("records each block's offset so a marker needs no search", () => {
    const { text, blockStart } = speakableFromBlocks(blocks);
    expect(blockStart).toHaveLength(blocks.length);
    for (let i = 0; i < blocks.length; i++) {
      const head = blocks[i]!.text.slice(0, 12).replace(/\s+$/, "");
      expect(text.slice(blockStart[i]!, blockStart[i]! + head.length)).toBe(head);
    }
  });

  it("leaves a block the narrator dropped unresolved", () => {
    const starts = locateBlockStarts("Surviving paragraph.", [
      { kind: "para", text: "https://example.com/only-a-link" },
      { kind: "para", text: "Surviving paragraph." },
    ]);
    expect(starts[0]).toBe(-1);
    expect(starts[1]).toBe(0);
  });

  it("locates a page heading even when split blocks are out of narration order", () => {
    // Column splitting can emit a page's lines out of narration order. The
    // forward cursor then stalls, the short search window misses the heading,
    // and a one-word lead matches an earlier "7" in a results table.
    const filler = "The residual path keeps the earlier table rows in order. ".repeat(12);
    const text = [
      "Contents",
      "Opening paragraph of the paper.",
      filler + "7 Transformer rows sit in the results table.",
      "7 Conclusion",
      "In this work we presented the model.",
    ].join("\n\n");
    const pageStarts = [0, text.indexOf("Opening paragraph")];
    const blocks: BookBlock[] = [
      { kind: "para", text: "Contents", source: { page: 0 } },
      { kind: "para", text: "Opening paragraph of the paper.", source: { page: 1 } },
      {
        kind: "para",
        text: "A split fragment that does not appear in the narration.",
        source: { page: 1 },
      },
      { kind: "heading", level: 1, text: "7 Conclusion", source: { page: 1 } },
      { kind: "para", text: "In this work we presented the model.", source: { page: 1 } },
    ];
    const starts = locateBlockStarts(text, blocks, pageStarts);
    const headingAt = text.indexOf("7 Conclusion");
    expect(starts[3]).toBe(headingAt);
    expect(text.slice(starts[3]!, starts[3]! + "7 Conclusion".length)).toBe("7 Conclusion");
  });

  it("starts an outline marker on the heading line, not an earlier mention of the title", () => {
    const text = [
      "The model architecture eschewing recurrence is discussed below.",
      "Attention mechanisms have become an integral part of sequence models.",
      "4 Why Self-Attention",
      "In this section we compare various aspects of the model.",
      "7 Conclusion",
      "In this work we presented the model.",
    ].join("\n\n");
    const pageStarts = [0];
    const blocks: BookBlock[] = [
      { kind: "para", text: "The model architecture eschewing recurrence is discussed below.", source: { page: 0 } },
      { kind: "heading", level: 1, text: "4 Why Self-Attention", source: { page: 0 } },
      { kind: "heading", level: 1, text: "7 Conclusion", source: { page: 0 } },
    ];
    const starts = locateBlockStarts(text, blocks, pageStarts);
    const placed = placeOutlineTitles(
      text,
      [
        { title: "Why Self-Attention", level: 1, blockIndex: 1 },
        { title: "Conclusion", level: 1, blockIndex: 2 },
        { title: "Model Architecture", level: 1, blockIndex: 0 },
      ],
      blocks,
      pageStarts,
      starts
    );
    expect(text.slice(placed[0]!.charStart!, placed[0]!.charStart! + 20)).toBe("4 Why Self-Attention");
    expect(text.slice(placed[1]!.charStart!, placed[1]!.charStart! + 12)).toBe("7 Conclusion");
    expect(placed[2]!.charStart).toBeUndefined();
  });

  it("moves a marker onto a body heading the outline block does not contain", () => {
    const text = [
      "1.2 TARGET AUDIENCE ........................ 3",
      "Finally, the controls are independent of the process employed to select those controls.",
      "1.2 TARGET AUDIENCE",
      "This publication is intended to serve a diverse audience.",
    ].join("\n\n");
    const pageStarts = [0, text.indexOf("Finally")];
    const blocks: BookBlock[] = [
      { kind: "para", text: "1.2 TARGET AUDIENCE ........................ 3", source: { page: 0 } },
      {
        kind: "para",
        text: "Finally, the controls are independent of the process employed to select those controls.",
        source: { page: 1 },
      },
    ];
    const starts = locateBlockStarts(text, blocks, pageStarts);
    const placed = placeOutlineTitles(
      text,
      [{ title: "1.2 TARGET AUDIENCE", level: 1, blockIndex: 1 }],
      blocks,
      pageStarts,
      starts
    );
    expect(placed[0]!.charStart).toBe(text.indexOf("1.2 TARGET AUDIENCE\n"));
    expect(text.slice(placed[0]!.charStart!)).toMatch(/^1\.2 TARGET AUDIENCE\n/);
  });

  it("starts a chapter on a heading that narration glued to the previous sentence", () => {
    const text = [
      "References: SP 800-37. CA-6 AUTHORIZATION Control: Assign a senior official.",
      "The next control follows.",
    ].join("\n\n");
    const blocks: BookBlock[] = [
      { kind: "para", text: "References: SP 800-37.", source: { page: 0 } },
    ];
    const placed = placeOutlineTitles(
      text,
      [{ title: "CA-6 AUTHORIZATION", level: 1, blockIndex: 0 }],
      blocks,
      [0],
      [-1]
    );
    expect(placed[0]!.charStart).toBe(text.indexOf("CA-6 AUTHORIZATION"));
  });

  it("does not start a later marker on a control-summary row", () => {
    const text = [
      "PS-1 POLICY AND PROCEDURES",
      "Develop the personnel policy.",
      "PS-9 POSITION DESCRIPTIONS",
      "Describe the personnel roles.",
      "PS-1 Policy and Procedures O PS-2 Position Risk Designation O",
    ].join("\n\n");
    const blocks: BookBlock[] = [
      { kind: "heading", level: 2, text: "PS-1 POLICY AND PROCEDURES", source: { page: 0 } },
      { kind: "heading", level: 2, text: "PS-9 POSITION DESCRIPTIONS", source: { page: 0 } },
    ];
    const placed = placeOutlineTitles(
      text,
      [
        { title: "PS-9 POSITION DESCRIPTIONS", level: 2, blockIndex: 1 },
        { title: "PS-1 POLICY AND PROCEDURES", level: 2, blockIndex: 0 },
      ],
      blocks,
      [0],
      [text.indexOf("PS-1 POLICY AND PROCEDURES"), text.indexOf("PS-9 POSITION DESCRIPTIONS")]
    );
    expect(placed[1]!.charStart).toBeUndefined();
    expect(text.slice(placed[0]!.charStart!)).toMatch(/^PS-9 POSITION DESCRIPTIONS\n/);
  });

  it("keeps a section heading that shares a line with later model names", () => {
    // Narration can glue a heading to the paragraph under it, and that
    // paragraph can cite GPT-3 more than once. Those names are not control ids,
    // and the line still opens on the section heading.
    const text = [
      "3.3 Translation",
      "The model matches the prior state of the art.",
      "3.4 Winograd-Style Tasks The challenge is a classical task. GPT-3 Zero-Shot 88.3 GPT-3 One-Shot 89.7 GPT-3 Few-Shot 88.6.",
      "3.5 Common Sense Reasoning Next we consider three datasets.",
    ].join("\n\n");
    const blocks: BookBlock[] = [
      { kind: "heading", level: 2, text: "3.3 Translation", source: { page: 0 } },
      { kind: "heading", level: 2, text: "3.4 Winograd-Style Tasks", source: { page: 0 } },
      { kind: "heading", level: 2, text: "3.5 Common Sense Reasoning", source: { page: 0 } },
    ];
    const starts = locateBlockStarts(text, blocks, [0]);
    const placed = placeOutlineTitles(
      text,
      [
        { title: "3.3 Translation", level: 2, blockIndex: 0 },
        { title: "3.4 Winograd-Style Tasks", level: 2, blockIndex: 1 },
        { title: "3.5 Common Sense Reasoning", level: 2, blockIndex: 2 },
      ],
      blocks,
      [0],
      starts
    );
    expect(placed[1]!.charStart).toBe(text.indexOf("3.4 Winograd-Style Tasks"));
    expect(placed[2]!.charStart).toBe(text.indexOf("3.5 Common Sense Reasoning"));
    const doc = chaptersFromBlockOutline(text, starts, placed, "pdf-outline", { blocks });
    const titles = doc.chapters.flatMap((chapter) => [
      chapter.title,
      ...(chapter.children ?? []).map((child) => child.title),
    ]);
    expect(titles).toEqual([
      "3.3 Translation",
      "3.4 Winograd-Style Tasks",
      "3.5 Common Sense Reasoning",
    ]);
  });

  it("starts a glued heading even when the line cites another control", () => {
    const text = "Related Controls: OMB A-130, CA-2. PS-1 POLICY AND PROCEDURES Control: Assign an owner.";
    const blocks: BookBlock[] = [
      { kind: "para", text: "Related Controls: OMB A-130, CA-2.", source: { page: 0 } },
    ];
    const placed = placeOutlineTitles(
      text,
      [{ title: "PS-1 POLICY AND PROCEDURES", level: 2, blockIndex: 0 }],
      blocks,
      [0],
      [-1]
    );
    expect(placed[0]!.charStart).toBe(text.indexOf("PS-1 POLICY AND PROCEDURES"));
  });

  it("starts a wrapped heading on its first line", () => {
    const text = [
      "3.15 PERSONALLY IDENTIFIABLE INFORMATION PROCESSING AND",
      "TRANSPARENCY Quick link to the summary table.",
      "PT-1 POLICY AND PROCEDURES",
    ].join("\n");
    const blocks: BookBlock[] = [
      {
        kind: "heading",
        level: 1,
        text: "3.15 PERSONALLY IDENTIFIABLE INFORMATION PROCESSING AND",
        source: { page: 0 },
      },
    ];
    const placed = placeOutlineTitles(
      text,
      [
        {
          title: "3.15 PERSONALLY IDENTIFIABLE INFORMATION PROCESSING AND TRANSPARENCY",
          level: 1,
          blockIndex: 0,
        },
      ],
      blocks,
      [0],
      [0]
    );
    expect(placed[0]!.charStart).toBe(0);
    expect(text.slice(placed[0]!.charStart!)).toMatch(/^3\.15 PERSONALLY/);
  });

  it("starts an appendix heading that prints its letter before the title", () => {
    const text = ["APPENDIX A GLOSSARY", "Assignment: an organization-defined value."].join("\n\n");
    const blocks: BookBlock[] = [
      { kind: "heading", level: 1, text: "APPENDIX A GLOSSARY", source: { page: 0 } },
    ];
    const placed = placeOutlineTitles(
      text,
      [{ title: "GLOSSARY", level: 1, blockIndex: 0 }],
      blocks,
      [0],
      [0]
    );
    expect(placed[0]!.charStart).toBe(0);
    expect(text.slice(placed[0]!.charStart!)).toMatch(/^APPENDIX A GLOSSARY/);
  });

  it("starts a glued appendix heading and keeps a square-root heading line", () => {
    const glossary = "Available free of charge from: APPENDIX A GLOSSARY";
    const glossaryPlaced = placeOutlineTitles(
      glossary,
      [{ title: "GLOSSARY", level: 1, blockIndex: 0 }],
      [{ kind: "heading", level: 1, text: "GLOSSARY", source: { page: 0 } }],
      [0],
      [-1]
    );
    expect(glossaryPlaced[0]!.charStart).toBe(glossary.indexOf("APPENDIX A GLOSSARY"));

    const attention =
      '3.2.1 Scaled Dot-Product Attention We divide each score by √dk before the softmax.';
    const attentionPlaced = placeOutlineTitles(
      attention,
      [{ title: "Scaled Dot-Product Attention", level: 3, blockIndex: 0 }],
      [{ kind: "heading", level: 3, text: "3.2.1 Scaled Dot-Product Attention", source: { page: 0 } }],
      [0],
      [-1]
    );
    expect(attentionPlaced[0]!.charStart).toBe(0);
  });

  it("does not start References on a References: field label", () => {
    const text = ["References: None.", "REFERENCES", "Laws and executive orders."].join("\n\n");
    const placed = placeOutlineTitles(
      text,
      [{ title: "REFERENCES", level: 1, blockIndex: 0 }],
      [{ kind: "heading", level: 1, text: "REFERENCES", source: { page: 0 } }],
      [0],
      [-1]
    );
    expect(placed[0]!.charStart).toBe(text.indexOf("\n\nREFERENCES") + 2);
  });

  it("starts an outline heading on the spoken line after an affiliation phrase is dropped", () => {
    // Narration drops "Microsoft Research" from the heading, so the spoken
    // line is shorter than the outline title and the heading block.
    const text = [
      "4.4 Large Scale Parallel Training of Models",
      "The models were trained on a large corpus.",
      "4.5 Sentence Completion Challenge The Microsoft Sentence Completion Challenge has been recently introduced.",
      "5 Examples of the Learned Relationships",
      "Table 8 shows words that follow from the vectors.",
    ].join("\n\n");
    const blocks: BookBlock[] = [
      { kind: "heading", level: 2, text: "4.4 Large Scale Parallel Training of Models", source: { page: 0 } },
      {
        kind: "heading",
        level: 2,
        text: "4.5 Microsoft Research Sentence Completion Challenge",
        source: { page: 0 },
      },
      { kind: "heading", level: 2, text: "5 Examples of the Learned Relationships", source: { page: 0 } },
    ];
    const starts = locateBlockStarts(text, blocks, [0]);
    const headingAt = text.indexOf("4.5 Sentence Completion Challenge");
    expect(starts[1]).toBe(headingAt);
    const placed = placeOutlineTitles(
      text,
      [
        { title: "4.4 Large Scale Parallel Training of Models", level: 2, blockIndex: 0 },
        { title: "4.5 Microsoft Research Sentence Completion Challenge", level: 2, blockIndex: 1 },
        { title: "5 Examples of the Learned Relationships", level: 2, blockIndex: 2 },
      ],
      blocks,
      [0],
      starts
    );
    expect(placed[1]!.charStart).toBe(headingAt);
    const doc = chaptersFromBlockOutline(text, starts, placed, "pdf-outline", { blocks });
    const markers = doc.chapters.flatMap((chapter) => [chapter, ...(chapter.children ?? [])]);
    const challenge = markers.find((chapter) => chapter.title.includes("Sentence Completion"));
    expect(challenge?.charStart).toBe(headingAt);
    expect(text.slice(challenge!.charStart)).toMatch(/^4\.5 Sentence Completion Challenge/);
  });
});

describe("chapters from a block outline", () => {
  const blocks: BookBlock[] = [
    { kind: "heading", level: 1, text: "Contents" },
    { kind: "heading", level: 1, text: "Chapter One" },
    { kind: "para", text: PROSE },
    { kind: "heading", level: 1, text: "Chapter Two" },
    { kind: "para", text: "Night settled over the harbour and the boats were still." },
  ];
  const { text, blockStart } = speakableFromBlocks(blocks);

  it("drops a contents marker and keeps both chapters", () => {
    const doc = chaptersFromBlockOutline(
      text,
      blockStart,
      [
        { title: "Contents", level: 1, blockIndex: 0 },
        { title: "Chapter One", level: 1, blockIndex: 1 },
        { title: "Chapter Two", level: 1, blockIndex: 3 },
      ],
      "epub-spine"
    );
    expect(doc.source).toBe("epub-spine");
    expect(doc.chapters.map((chapter) => chapter.title)).toEqual([
      "Chapter One",
      "Chapter Two",
    ]);
    expect(text.slice(doc.chapters[1]!.charStart)).toMatch(/^Chapter Two/);
  });

  it("starts an outline chapter on the body heading named by the marker", () => {
    const spoken = [
      "1.2 Target Audience ........................ 3",
      "Earlier prose from the previous section.",
      "1.2 TARGET AUDIENCE",
      "This publication is intended to serve a diverse audience.",
    ].join("\n\n");
    const doc = chaptersFromBlockOutline(
      spoken,
      [0, spoken.indexOf("Earlier prose"), spoken.indexOf("This publication"), -1],
      [
        {
          title: "1.2 TARGET AUDIENCE",
          level: 1,
          blockIndex: 1,
          charStart: spoken.indexOf("1.2 TARGET AUDIENCE"),
        },
        {
          title: "Next Section",
          level: 1,
          blockIndex: 2,
        },
      ],
      "pdf-outline"
    );
    expect(doc.chapters[0]!.charStart).toBe(spoken.indexOf("1.2 TARGET AUDIENCE"));
    expect(spoken.slice(doc.chapters[0]!.charStart)).toMatch(/^1\.2 TARGET AUDIENCE/);
  });

  it("snaps a marker on a dropped block forward to the next narrated one", () => {
    const doc = chaptersFromBlockOutline(
      text,
      [-1, blockStart[1]!, blockStart[2]!, blockStart[3]!, blockStart[4]!],
      [
        { title: "Chapter One", level: 1, blockIndex: 0 },
        { title: "Chapter Two", level: 1, blockIndex: 3 },
      ],
      "epub-spine"
    );
    expect(doc.chapters[0]!.charStart).toBe(blockStart[1]);
  });

  it("nests by the source's own levels", () => {
    const nested = speakableFromBlocks([
      { kind: "heading", level: 1, text: "Part One" },
      { kind: "heading", level: 2, text: "Chapter One" },
      { kind: "para", text: PROSE },
      { kind: "heading", level: 2, text: "Chapter Two" },
      { kind: "para", text: "Night settled over the harbour and the boats were still." },
    ]);
    const doc = chaptersFromBlockOutline(
      nested.text,
      nested.blockStart,
      [
        { title: "Part One", level: 1, blockIndex: 0 },
        { title: "Chapter One", level: 2, blockIndex: 1 },
        { title: "Chapter Two", level: 2, blockIndex: 3 },
      ],
      "epub-spine"
    );
    expect(doc.chapters).toHaveLength(1);
    expect(doc.chapters[0]!.children?.map((chapter) => chapter.title)).toEqual([
      "Chapter One",
      "Chapter Two",
    ]);
  });
});

describe("TOC quality gates", () => {
  it("prefers the heading outline when a TOC loses chapters", () => {
    const toc = [
      { title: "One", level: 1, blockIndex: 0 },
      { title: "Two", level: 1, blockIndex: 0 },
    ];
    const headings = [0, 1, 2].map((blockIndex) => ({
      title: `Chapter ${blockIndex + 1}`,
      level: 1,
      blockIndex,
    }));
    const start = [0, 100, 200];
    expect(chooseOutline(toc, headings, start)).toBe(headings);
    expect(tocDistinctRatio(toc, start)).toBe(0.5);
  });

  it("trims a contents line that swallowed the chapter label", () => {
    expect(trimTrailingChapterLabel("I hope Mr. Bingley will like it. CHAPTER II.")).toBe(
      "CHAPTER II."
    );
    expect(trimTrailingChapterLabel("Chapter Two")).toBe("Chapter Two");
  });

  it("keeps a book whose only entry is furniture", () => {
    expect(filterTocEntries([{ title: "Contents" }])).toHaveLength(1);
    expect(
      filterTocEntries([{ title: "Contents" }, { title: "Chapter One" }]).map((e) => e.title)
    ).toEqual(["Chapter One"]);
  });
});

describe("book furniture", () => {
  it("recognises packaging labels but not real parts", () => {
    for (const label of ["Contents", "Imprint", "Colophon", "Uncopyright", "Titlepage", "Cover"]) {
      expect(isFurnitureHeading(label), label).toBe(true);
    }
    for (const label of ["Chapter One", "Preface", "Dedication", "Epilogue", "The Whale"]) {
      expect(isFurnitureHeading(label), label).toBe(false);
    }
  });

  it("drops Project Gutenberg's header and footer, wrapped banner and all", () => {
    const raw = [
      "The Project Gutenberg eBook of X",
      "",
      "Title: X",
      "",
      "*** START OF THE PROJECT GUTENBERG EBOOK X",
      "***",
      "",
      "Chapter One",
      "",
      PROSE,
      "",
      "*** END OF THE PROJECT GUTENBERG EBOOK X ***",
      "",
      "Section 1. General Terms of Use",
    ].join("\n");
    expect(stripGutenbergFurniture(raw)).toBe(`Chapter One\n\n${PROSE}`);
  });

  it("leaves a file with no banner alone", () => {
    expect(stripGutenbergFurniture(PROSE)).toBe(PROSE);
  });
});

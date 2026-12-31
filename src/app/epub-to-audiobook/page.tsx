import type { Metadata } from "next";
import { LandingArticle } from "@/components/landing-article";
import { publicPageMetadata, type FaqItem } from "@/lib/seo";

export const metadata: Metadata = publicPageMetadata({
  title: "EPUB to audiobook · Sonalit",
  description:
    "Upload a DRM-free EPUB and turn it into a natural-sounding audiobook. Start listening within seconds while the rest is generated, with chapters from the book's table of contents.",
  path: "/epub-to-audiobook",
});

const FAQS: readonly FaqItem[] = [
  {
    question: "Can Sonalit read a DRM-protected EPUB?",
    answer:
      "No. DRM-protected copies cannot be read and will not upload. If your copy opens in an ordinary reader without asking you to authorise it, it is the kind Sonalit needs.",
  },
  {
    question: "Does the book's table of contents become chapters?",
    answer:
      "Yes. The EPUB's own table of contents becomes the audiobook's chapters, so you can move between them by ear.",
  },
  {
    question: "Are pictures in the book described?",
    answer:
      "No. Sonalit reads the text and leaves covers and artwork behind, so text-led books make better audiobooks than picture books.",
  },
];

export default function EpubToAudiobookPage() {
  return (
    <LandingArticle
      path="/epub-to-audiobook"
      title="Turn an EPUB into an audiobook"
      lead={[
        "An EPUB is an ebook made of structured text, which makes it a natural starting point for an audiobook. Upload your EPUB to Sonalit, choose a voice, and you can start listening within seconds while the rest of the book is generated in the background. When it is finished, the complete audiobook is yours to download.",
        "Sonalit reads the book the way your ebook reader does — chapter by chapter, in order — so novels, non-fiction, and textbooks all carry over well.",
      ]}
      sections={[
        {
          id: "what-works",
          heading: "What works well",
          paragraphs: [
            "DRM-free EPUB files work best, including EPUBs bought without digital locks or downloaded from libraries and publishers that offer them openly. The book's own table of contents becomes the audiobook's chapters, so you can move between chapters as easily by ear as on the page.",
            "Pictures, covers, and decorative images are part of the ebook file, not the narration: Sonalit reads the text and leaves the artwork behind. Books whose meaning lives mainly in images — picture books, heavily illustrated art books, and fixed-layout editions — will therefore make poorer audiobooks than text-led ones.",
            "Long books are where this earns its keep. You are listening to the opening within seconds and the later chapters arrive while you listen, so the wait never sits in front of you.",
          ],
        },
        {
          id: "before-upload",
          heading: "Before you upload",
          paragraphs: [
            "DRM-protected EPUB copies cannot be read and will not upload successfully. If your copy opens in an ordinary reader without asking you to authorise it, it is the DRM-free kind Sonalit needs.",
            "Only upload EPUBs you are entitled to convert, and use the audiobook for your own listening.",
          ],
        },
      ]}
      steps={[
        "Upload your EPUB from the home page.",
        "Choose a narrator voice, or clone your own.",
        "Listen in your browser as the audiobook is generated, then download the complete file when it is ready.",
      ]}
      formats={[
        "DRM-free EPUB",
        "Other document formats: PDF, DOCX, DOC, TXT, and RTF",
        "DRM-free Kindle files: MOBI, AZW, and AZW3",
      ]}
      faqs={FAQS}
      ctaLabel="Turn an EPUB into an audiobook"
      related={[
        { href: "/kindle-to-audiobook", label: "Turn a Kindle file into an audiobook" },
        { href: "/pdf-to-audiobook", label: "Turn a PDF into an audiobook" },
        { href: "/read-along-audiobook", label: "Read along while you listen" },
        { href: "/clone-your-voice-audiobook", label: "Clone your voice for your audiobooks" },
      ]}
    />
  );
}

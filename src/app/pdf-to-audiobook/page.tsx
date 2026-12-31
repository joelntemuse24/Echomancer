import type { Metadata } from "next";
import { LandingArticle } from "@/components/landing-article";
import { publicPageMetadata, type FaqItem } from "@/lib/seo";

export const metadata: Metadata = publicPageMetadata({
  title: "PDF to audiobook · Sonalit",
  description:
    "Upload a PDF and turn it into a natural-sounding audiobook. Start listening within seconds while the rest is generated. Works with text-based books, reports, and articles.",
  path: "/pdf-to-audiobook",
});

const FAQS: readonly FaqItem[] = [
  {
    question: "Can Sonalit read a scanned PDF?",
    answer:
      "No. Scanned pages have no text to read until they are recognised, and results from them are often poor. Look for a version with selectable text, or add a text layer first.",
  },
  {
    question: "Are page numbers and running headers read aloud?",
    answer:
      "Where they can be detected, they are left out of the narration.",
  },
  {
    question: "Do PDF bookmarks become chapters?",
    answer:
      "Yes. Where the PDF has an outline, Sonalit uses it as chapters; otherwise clear chapter headings in the text are used.",
  },
];

export default function PdfToAudiobookPage() {
  return (
    <LandingArticle
      path="/pdf-to-audiobook"
      title="Turn a PDF into an audiobook"
      lead={[
        "If a book, report, or article exists for you as a PDF, Sonalit can turn it into an audiobook you listen to in your browser. Upload the PDF, choose a voice, and the opening starts playing within seconds — the rest of the book is generated while you listen, and the finished audiobook is yours to download as a single file.",
        "That makes Sonalit a good fit for the reading that never gets an audiobook edition: the out-of-print book on your drive, the long report you need to get through on a walk, the manual you would rather hear than skim.",
      ]}
      sections={[
        {
          id: "what-works",
          heading: "What works well",
          paragraphs: [
            "PDFs with a real text layer work best — most books, articles, reports, and documents exported from a word processor qualify. If you can select and copy the text in your PDF reader, Sonalit can read it too.",
            "Where the PDF carries an outline or bookmarks, Sonalit uses them as chapters, so you can jump around the audiobook the way you would jump around the document. Where there is no outline, clear chapter headings in the text are used instead.",
          ],
        },
        {
          id: "before-upload",
          heading: "Before you upload",
          paragraphs: [
            "Scanned pages and photographs of pages have no text to read until they are recognised. If your PDF is a scan, look for a version with selectable text, or use a tool you trust to add a text layer first.",
            "Large PDFs are fine. Long books simply take longer to finish generating, but you will be listening to the opening while the rest is made.",
            "Only upload PDFs you are entitled to convert, and use the audiobook for your own listening.",
          ],
        },
      ]}
      steps={[
        "Upload your PDF from the home page.",
        "Choose a narrator voice, or clone your own.",
        "Listen in your browser as the audiobook is generated, then download the complete file when it is ready.",
      ]}
      formats={[
        "PDF files with a text layer",
        "Other document formats: EPUB, DOCX, DOC, TXT, and RTF",
        "DRM-free Kindle files: MOBI, AZW, and AZW3",
      ]}
      faqs={FAQS}
      ctaLabel="Turn a PDF into an audiobook"
      related={[
        { href: "/listen-to-pdfs", label: "Listen to your PDFs" },
        { href: "/epub-to-audiobook", label: "Turn an EPUB into an audiobook" },
        { href: "/docx-to-audiobook", label: "Turn a Word document into an audiobook" },
        { href: "/read-along-audiobook", label: "Read along while you listen" },
      ]}
    />
  );
}

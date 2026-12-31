import type { Metadata } from "next";
import { LandingArticle } from "@/components/landing-article";
import { publicPageMetadata, type FaqItem } from "@/lib/seo";

export const metadata: Metadata = publicPageMetadata({
  title: "Listen to PDFs · Sonalit",
  description:
    "Listen to PDF books, reports, papers, and articles instead of reading them. Upload a text-based PDF and hear it in a natural voice within seconds.",
  path: "/listen-to-pdfs",
});

const FAQS: readonly FaqItem[] = [
  {
    question: "Will Sonalit read a scanned PDF?",
    answer:
      "No. Scanned pages and photographs of pages have no text layer to read. Use a version with selectable text, or add a text layer with a tool you trust first.",
  },
  {
    question: "Are page numbers and running headers read aloud?",
    answer:
      "Where Sonalit can detect them, page numbers and running headers are left out of the narration, so they are not repeated every few pages.",
  },
  {
    question: "Can I listen to a PDF on my phone?",
    answer:
      "Yes. Sonalit runs in the browser on your phone as well as on a computer, and you can also download the finished audiobook to listen offline.",
  },
];

export default function ListenToPdfsPage() {
  return (
    <LandingArticle
      path="/listen-to-pdfs"
      title="Listen to your PDFs"
      lead={[
        "A PDF is easy to save and hard to get through. Reports, papers, manuals, out-of-print books, and long articles sit on drives waiting for a free afternoon. Sonalit lets you listen to them instead: upload the PDF, choose a voice, and start hearing it within seconds.",
        "It is the same reading you already have, turned into something you can take on a walk, a commute, or a drive. The finished audiobook downloads as a single file when it is ready.",
      ]}
      sections={[
        {
          id: "what-you-can-listen-to",
          heading: "What you can listen to",
          paragraphs: [
            "PDFs with a real text layer work best. Most books, reports, papers, and documents exported from a word processor qualify. If you can select and copy the text in your PDF reader, Sonalit can read it too.",
            "Where the PDF has bookmarks or an outline, those become the audiobook's chapters. Where there is no outline, clear headings in the text are used instead, so you can move around by ear as easily as by page.",
          ],
        },
        {
          id: "before-upload",
          heading: "Before you upload",
          paragraphs: [
            "Scanned pages and photographs of pages have no text to read until they are recognised, and results from them are often poor. Large PDFs are fine: a long book simply takes longer to finish, while you listen to the opening.",
            "Only upload PDFs you are entitled to convert, and use the audiobook for your own listening.",
          ],
        },
      ]}
      steps={[
        "Upload your PDF from the home page.",
        "Choose a built-in voice, or clone your own.",
        "Listen in your browser while the rest is generated, then download the complete audiobook.",
      ]}
      formats={[
        "PDF with a selectable text layer",
        "EPUB, DOCX, DOC, TXT, and RTF documents",
        "DRM-free Kindle files: MOBI, AZW, and AZW3",
        "Public web article links",
      ]}
      faqs={FAQS}
      ctaLabel="Listen to a PDF"
      related={[
        { href: "/pdf-to-audiobook", label: "Turn a PDF into an audiobook" },
        { href: "/read-along-audiobook", label: "Read along while you listen" },
        { href: "/epub-to-audiobook", label: "Turn an EPUB into an audiobook" },
        { href: "/kindle-to-audiobook", label: "Turn a Kindle file into an audiobook" },
      ]}
    />
  );
}

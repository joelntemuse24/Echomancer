import type { Metadata } from "next";
import { LandingArticle } from "@/components/landing-article";
import { publicPageMetadata, type FaqItem } from "@/lib/seo";

export const metadata: Metadata = publicPageMetadata({
  title: "Word to audiobook · Sonalit",
  description:
    "Turn a Word document (DOCX or DOC) into a natural-sounding audiobook. Upload the file, choose a voice, and start listening within seconds.",
  path: "/docx-to-audiobook",
});

const FAQS: readonly FaqItem[] = [
  {
    question: "Can I upload a Google Doc?",
    answer:
      "Google Docs cannot be uploaded directly. In Drive, download the document as DOCX or PDF, then pick that file in Sonalit.",
  },
  {
    question: "Does Sonalit read images or charts in my document?",
    answer:
      "No. The narration reads the text. Pictures, charts, and embedded objects are left out of the audio.",
  },
  {
    question: "Can I start listening before the whole document is finished?",
    answer:
      "Yes. The opening plays within seconds, and the remaining chapters are generated while you listen.",
  },
];

export default function DocxToAudiobookPage() {
  return (
    <LandingArticle
      path="/docx-to-audiobook"
      title="Turn a Word document into an audiobook"
      lead={[
        "Word documents are where a lot of useful reading lives: drafts, reports, manuals, essays, and manuscripts that were never published as an ebook. Upload a DOCX or DOC file to Sonalit, choose a voice, and listen to the document as a natural-sounding audiobook in your browser.",
        "The opening starts playing within seconds. The rest is generated in the background while you listen, and when the whole document is ready you can download it as a single audio file.",
      ]}
      sections={[
        {
          id: "what-works",
          heading: "What works well",
          paragraphs: [
            "Text-led documents work best. Reports, proposals, long articles, training manuals, dissertations, and novel drafts all carry over well because the value is in the words.",
            "Headings in the document help shape the chapters, so you can move between sections by ear the way you would jump between headings on the page. Paragraphs are read in order, with a natural pause between them.",
          ],
        },
        {
          id: "before-upload",
          heading: "Before you upload",
          paragraphs: [
            "Sonalit reads the text of the document, so documents whose meaning lives mainly in images, charts, or scanned pages will make poorer audiobooks. If you have a scanned document, look for the original Word file or add a text layer first.",
            "Only upload documents you are entitled to convert, and use the audiobook for your own listening.",
          ],
        },
      ]}
      steps={[
        "Upload your DOCX or DOC file from the home page.",
        "Choose a built-in narrator voice, or clone your own.",
        "Listen in your browser as the audiobook is made, then download the finished file.",
      ]}
      formats={[
        "Word documents: DOCX and DOC",
        "Other document formats: PDF, EPUB, TXT, and RTF",
        "DRM-free Kindle files: MOBI, AZW, and AZW3",
      ]}
      faqs={FAQS}
      ctaLabel="Turn a Word document into an audiobook"
      related={[
        { href: "/pdf-to-audiobook", label: "Turn a PDF into an audiobook" },
        { href: "/epub-to-audiobook", label: "Turn an EPUB into an audiobook" },
        { href: "/text-to-audiobook", label: "Turn text or an article into audio" },
        { href: "/read-along-audiobook", label: "Read along while you listen" },
      ]}
    />
  );
}

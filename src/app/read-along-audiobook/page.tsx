import type { Metadata } from "next";
import { LandingArticle } from "@/components/landing-article";
import { publicPageMetadata, type FaqItem } from "@/lib/seo";

export const metadata: Metadata = publicPageMetadata({
  title: "Read-along audiobook · Sonalit",
  description:
    "Listen to your document while following the highlighted words on screen. Sonalit turns PDFs, EPUBs, Word files, and more into read-along audiobooks.",
  path: "/read-along-audiobook",
});

const FAQS: readonly FaqItem[] = [
  {
    question: "Is the highlight word by word or sentence by sentence?",
    answer:
      "The current sentence is highlighted as the audio reaches it, and the view moves with you through the text.",
  },
  {
    question: "Does every document get a transcript?",
    answer:
      "Yes. Any document with readable text gets a transcript alongside its audio, and you can open it in focus mode for a full-screen reading view.",
  },
  {
    question: "Can I jump to a different passage by tapping it?",
    answer:
      "Yes. In the read-along transcript, select a passage to move playback to that point in the audio.",
  },
];

export default function ReadAlongAudiobookPage() {
  return (
    <LandingArticle
      path="/read-along-audiobook"
      title="Read along while you listen"
      lead={[
        "Sometimes listening alone is not enough. You want to follow a name, a formula, a sentence you would like to remember, or the shape of a chapter on the page. Sonalit pairs the audiobook with a read-along transcript that moves with the narration.",
        "Upload a document as usual and open the transcript beside the player. The sentence being spoken is highlighted, the view follows it, and you can switch to focus mode for a calmer, full-screen reading surface.",
      ]}
      sections={[
        {
          id: "how-read-along-works",
          heading: "How read-along works",
          paragraphs: [
            "Sonalit keeps the document's text as a transcript next to the audio. As the narrator reaches each sentence, that sentence is highlighted and the transcript scrolls to keep it in view. You can pause, seek, or change speed and the highlight stays with the audio.",
            "Selecting a passage moves playback there, so you can skip back to re-read a paragraph or jump ahead to a section. Focus mode gives the transcript the whole screen, which suits reading on a phone or following along at a desk.",
          ],
        },
        {
          id: "what-you-can-read-along-with",
          heading: "What you can read along with",
          paragraphs: [
            "Read-along works with the same documents you can turn into an audiobook: text-based PDFs, DRM-free EPUBs, Word files, plain text, RTF, and DRM-free Kindle files. Because the transcript comes from the document itself, headings and paragraphs keep their structure.",
            "Only upload documents you are entitled to convert, and use the transcript and audio for your own listening and reading.",
          ],
        },
      ]}
      steps={[
        "Upload your document from the home page and choose a voice.",
        "Open the read-along transcript beside the player as it plays.",
        "Use focus mode for a full-screen view, or select a passage to move playback there.",
      ]}
      formats={[
        "PDF with a selectable text layer",
        "EPUB without DRM",
        "Word documents: DOCX and DOC",
        "Plain text and RTF",
        "DRM-free Kindle files: MOBI, AZW, and AZW3",
      ]}
      faqs={FAQS}
      ctaLabel="Make a read-along audiobook"
      related={[
        { href: "/listen-to-pdfs", label: "Listen to your PDFs" },
        { href: "/text-to-audiobook", label: "Turn text or an article into audio" },
        { href: "/epub-to-audiobook", label: "Turn an EPUB into an audiobook" },
        { href: "/docx-to-audiobook", label: "Turn a Word document into an audiobook" },
      ]}
    />
  );
}

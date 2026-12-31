import type { Metadata } from "next";
import { LandingArticle } from "@/components/landing-article";
import { publicPageMetadata, type FaqItem } from "@/lib/seo";

export const metadata: Metadata = publicPageMetadata({
  title: "Clone your voice audiobook · Sonalit",
  description:
    "Clone a voice from a short recording and have your documents read aloud in it. Sonalit turns PDFs, EPUBs, Word files, and text into audiobooks in your own voice.",
  path: "/clone-your-voice-audiobook",
});

const FAQS: readonly FaqItem[] = [
  {
    question: "Which sample formats can I use?",
    answer:
      "WAV, MP3, M4A, AAC, FLAC, Opus, OGG, WebM, MP4, M4V, and MOV files are accepted, up to 32 MB. Video files work because their audio track is used.",
  },
  {
    question: "Do I need permission to clone a voice?",
    answer:
      "Yes. You must have the right to use the voice, and the speaker must have agreed to it being cloned. Sonalit asks you to confirm this before a clone is created.",
  },
  {
    question: "Where does my cloned voice appear?",
    answer:
      "Your clone appears under Your voices in the voice picker. Choose it when you upload a document and the audiobook is narrated in that voice.",
  },
];

export default function CloneYourVoiceAudiobookPage() {
  return (
    <LandingArticle
      path="/clone-your-voice-audiobook"
      title="Clone your voice for your audiobooks"
      lead={[
        "Some documents sound different in your own voice: a letter, a family history, a set of notes for yourself, or a manuscript you want to hear the way you would read it. Sonalit can clone a voice from a short recording and narrate your documents in it.",
        "Upload a sample in the voice picker, confirm that you have the right to use the voice, and your clone appears under Your voices. From there it works like any other narrator when you make an audiobook.",
      ]}
      sections={[
        {
          id: "what-you-need",
          heading: "What you need",
          paragraphs: [
            "A clean recording of one speaker works best: a voice memo, a quiet room, and a minute or two of ordinary speech. You can upload audio files or video files whose audio track holds the voice.",
            "Samples can be WAV, MP3, M4A, AAC, FLAC, Opus, OGG, WebM, MP4, M4V, or MOV, up to 32 MB. You must have the right to use the voice, and the speaker must have agreed to it being cloned.",
          ],
        },
        {
          id: "before-you-clone",
          heading: "Before you clone",
          paragraphs: [
            "Only clone your own voice, or a voice you have clear permission to use. Do not use a recording of someone else without their consent, and keep the audiobooks you make for your own listening.",
            "Cloning a voice is separate from the document you narrate with it. You can bring a PDF, EPUB, Word file, text, RTF, or DRM-free Kindle file and choose the cloned voice at the voice step.",
          ],
        },
      ]}
      steps={[
        "Open the voice picker and choose Clone a voice.",
        "Upload a short sample and confirm you have the right to use the voice.",
        "Upload your document, choose your clone under Your voices, and listen.",
      ]}
      formats={[
        "Voice samples: WAV, MP3, M4A, AAC, FLAC, Opus, OGG, WebM, MP4, M4V, MOV",
        "Documents: PDF, EPUB, DOCX, DOC, TXT, RTF",
        "DRM-free Kindle files: MOBI, AZW, and AZW3",
        "Pasted text and public web article links",
      ]}
      faqs={FAQS}
      ctaLabel="Clone a voice and make an audiobook"
      related={[
        { href: "/read-along-audiobook", label: "Read along while you listen" },
        { href: "/text-to-audiobook", label: "Turn text or an article into audio" },
        { href: "/docx-to-audiobook", label: "Turn a Word document into an audiobook" },
        { href: "/pdf-to-audiobook", label: "Turn a PDF into an audiobook" },
      ]}
    />
  );
}

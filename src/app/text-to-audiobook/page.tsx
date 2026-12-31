import type { Metadata } from "next";
import { LandingArticle } from "@/components/landing-article";
import { publicPageMetadata, type FaqItem } from "@/lib/seo";

export const metadata: Metadata = publicPageMetadata({
  title: "Text and articles to audio · Sonalit",
  description:
    "Turn pasted text, a TXT file, or a web article into a natural-sounding audiobook. Paste a link or some text and start listening within seconds.",
  path: "/text-to-audiobook",
});

const FAQS: readonly FaqItem[] = [
  {
    question: "How long does pasted text need to be?",
    answer:
      "Paste at least 50 characters. Longer pieces, up to 500,000 characters, are read as a single piece of audio.",
  },
  {
    question: "Can I listen to a link behind a login or paywall?",
    answer:
      "No. Sonalit fetches public pages only. If an article is behind a sign-in or paywall, paste the text you can read instead.",
  },
  {
    question: "Does Sonalit read the navigation and ads on a web page?",
    answer:
      "No. For a link, Sonalit extracts the main article text and leaves menus, sidebars, and adverts out of the narration.",
  },
];

export default function TextToAudiobookPage() {
  return (
    <LandingArticle
      path="/text-to-audiobook"
      title="Turn text or an article into audio"
      lead={[
        "Not everything worth listening to arrives as a book. A long article, a newsletter, a speech, a set of notes, or a plain text file can all become audio you listen to while you walk, drive, or tidy up.",
        "Paste text or a public link on the Sonalit home page, or upload a TXT or RTF file. Choose a voice, and the opening starts playing within seconds while the rest is prepared in the background.",
      ]}
      sections={[
        {
          id: "what-works",
          heading: "What works well",
          paragraphs: [
            "Essays, long-form journalism, newsletters, lecture notes, and public-domain texts all work well. Pasted text is read in order, and a web link is fetched and reduced to the article's main text so menus, adverts, and sidebars stay out of the narration.",
            "Plain text and RTF files are read from start to finish. Clear titles and section headings give the audio a natural shape and make it easier to move around.",
          ],
        },
        {
          id: "before-upload",
          heading: "Before you upload",
          paragraphs: [
            "Pasted text needs at least 50 characters and can be up to 500,000 characters long. Links must be public web pages that can be fetched without signing in.",
            "Only convert text and articles you have the right to use, and keep the audio for your own listening.",
          ],
        },
      ]}
      steps={[
        "Paste text or a link on the home page, or upload a TXT or RTF file.",
        "Choose a narrator voice, or clone your own.",
        "Listen in your browser as the audio is made, then save the finished file.",
      ]}
      formats={[
        "Pasted text, up to 500,000 characters",
        "Public web article links",
        "Plain text: TXT",
        "Rich text: RTF",
        "Documents: PDF, EPUB, DOCX, and DRM-free Kindle files",
      ]}
      faqs={FAQS}
      ctaLabel="Turn text into audio"
      related={[
        { href: "/pdf-to-audiobook", label: "Turn a PDF into an audiobook" },
        { href: "/docx-to-audiobook", label: "Turn a Word document into an audiobook" },
        { href: "/read-along-audiobook", label: "Read along while you listen" },
        { href: "/clone-your-voice-audiobook", label: "Clone your voice for your audiobooks" },
      ]}
    />
  );
}

import type { Metadata } from "next";
import { LandingArticle } from "@/components/landing-article";
import { publicPageMetadata, type FaqItem } from "@/lib/seo";

export const metadata: Metadata = publicPageMetadata({
  title: "Kindle to audiobook · Sonalit",
  description:
    "Turn a DRM-free Kindle file (MOBI, AZW, or AZW3) into a natural-sounding audiobook. DRM-protected Kindle purchases and KFX files are not supported.",
  path: "/kindle-to-audiobook",
});

const FAQS: readonly FaqItem[] = [
  {
    question: "Do Kindle store purchases work?",
    answer:
      "No. DRM-protected Kindle store purchases are locked to your Kindle account and reader. Uploading one will fail with a message explaining that the file is DRM-protected.",
  },
  {
    question: "Does Sonalit read KFX files?",
    answer:
      "No. KFX is a newer Kindle format that Sonalit does not read. Look for the same book in a DRM-free MOBI, AZW, or AZW3 edition, or in EPUB or PDF.",
  },
  {
    question: "How do I know which Kindle file I have?",
    answer:
      "Check the file extension. A file ending in .mobi, .azw, or .azw3 is supported as long as that copy carries no DRM.",
  },
];

export default function KindleToAudiobookPage() {
  return (
    <LandingArticle
      path="/kindle-to-audiobook"
      title="Turn a DRM-free Kindle file into an audiobook"
      lead={[
        "If you have a Kindle book in a DRM-free MOBI, AZW, or AZW3 file, Sonalit can turn it into an audiobook. Upload the file, choose a voice, and the opening starts playing within seconds while the rest is generated. The finished audiobook is yours to keep and download.",
        "This covers the Kindle files people most often already have on hand: personal documents, public-domain books, and editions sold by publishers without digital locks.",
      ]}
      sections={[
        {
          id: "which-work",
          heading: "Which Kindle files work",
          bullets: [
            "MOBI files without DRM.",
            "AZW files without DRM.",
            "AZW3 files without DRM.",
          ],
          paragraphs: [
            "Where the file's table of contents is present, it becomes the audiobook's chapters, so moving around by ear works the way it does on your reader.",
            "Files you wrote yourself, converted from your own documents, or downloaded as public-domain or DRM-free editions are the usual examples that work.",
          ],
        },
        {
          id: "which-dont",
          heading: "Which ones do not",
          paragraphs: [
            "DRM-protected Kindle store purchases do not work. Those files are locked to your Kindle account and reader, and Sonalit cannot read them — uploading one will fail with a message explaining that the file is DRM-protected.",
            "KFX files do not work either. If your copy is KFX, look for the same book in a DRM-free MOBI, AZW, or AZW3 edition — publishers and the authors' own stores often sell one — or in EPUB or PDF.",
            "Only upload Kindle files you are entitled to convert, and use the audiobook for your own listening.",
          ],
        },
      ]}
      steps={[
        "Upload your DRM-free Kindle file from the home page.",
        "Choose a narrator voice, or clone your own.",
        "Listen in your browser as the audiobook is generated, then download the complete file when it is ready.",
      ]}
      formats={[
        "DRM-free Kindle files: MOBI, AZW, and AZW3",
        "Other document formats: PDF, EPUB, DOCX, DOC, TXT, and RTF",
        "Not supported: DRM-protected Kindle purchases and KFX",
      ]}
      faqs={FAQS}
      ctaLabel="Turn a Kindle file into an audiobook"
      related={[
        { href: "/epub-to-audiobook", label: "Turn an EPUB into an audiobook" },
        { href: "/pdf-to-audiobook", label: "Turn a PDF into an audiobook" },
        { href: "/listen-to-pdfs", label: "Listen to your PDFs" },
        { href: "/docx-to-audiobook", label: "Turn a Word document into an audiobook" },
      ]}
    />
  );
}
